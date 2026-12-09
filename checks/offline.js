import {strict as assert} from 'node:assert';
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {assemble} from '../delivery/build.js';
import {launch} from '../desk/http.js';
import {browser,openPage,draft,preview,confirm} from './workload.js';

const RECOVERY_DETECTED = 'recovery-detected';
const RECOVERY_VISIBLE = 'recovery-visible';
const MANUAL_READY = 'manual-check-ready';
const SESSION_KEY = 'cargo-handoff-session-v2';
const CHROMIUM_PATH = process.env.CARGO_CHROMIUM ?? '/ms-playwright/chromium-1194/chrome-linux/chrome';
const RECOVERY_BUDGET_MS = 5000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const round = value => Math.round(value * 10) / 10;

async function emulate(cdp, offline) {
  await cdp.send('Network.emulateNetworkConditions', offline ? {
    offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  } : {
    offline: false, latency: 15, downloadThroughput: 700000, uploadThroughput: 350000,
  });
}

async function readTiming(page) {
  return page.evaluate(() => {
    const marks = {};
    for (const mark of performance.getEntriesByType('mark')) marks[mark.name] = mark.startTime;
    const resources = performance.getEntriesByType('resource').map(entry => ({
      path: new URL(entry.name).pathname,
      at: entry.startTime, end: entry.responseEnd,
      bytes: entry.transferSize, encoded: entry.encodedBodySize, decoded: entry.decodedBodySize,
      status: typeof entry.responseStatus === 'number' ? entry.responseStatus : null,
    }));
    const navigation = performance.getEntriesByType('navigation')[0] ?? null;
    return {marks, resources, navType: navigation?.type ?? null,
      navCount: performance.getEntriesByType('navigation').length, online: navigator.onLine};
  });
}

function recoveryWindow(timing) {
  const start = timing.marks[RECOVERY_DETECTED];
  const end = timing.marks[RECOVERY_VISIBLE];
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new Error('缺少恢复或结果可见标记');
  }
  return {
    detectedAt: round(start), visibleAt: round(end), recoveryToVisibleMs: round(end - start),
    requests: timing.resources
      .filter(row => row.path.startsWith('/api/') && row.at >= start && row.at <= end)
      .map(row => ({path: row.path, startedAt: round(row.at - start), durationMs: round(row.end - row.at),
        status: row.status, wireBytes: row.bytes, encodedBytes: row.encoded, decodedBytes: row.decoded})),
  };
}

function apiTraffic(service) {
  return service.traffic
    .filter(row => row.path.startsWith('/api/'))
    .map(row => ({method: row.method, path: row.path, status: row.status, bytes: row.bytes}));
}

function pageSession(page) {
  return page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null'), SESSION_KEY);
}

function trackNavigations(page) {
  const navigations = [];
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) navigations.push(new Date().toISOString());
  });
  return navigations;
}

// 场景一：本组整组确认已在服务端登记，但确认响应在断线中丢失。
// 恢复后用同一 requestId 重放，必须只拿回原回执 handoff-1，不得产生第二份凭证。
async function scenarioUnknownReceipt(engine, directory) {
  const errors = [];
  const work = await mkdtemp(join(tmpdir(), 'cargo-offline-unknown-'));
  const filename = join(work, 'custody.json');
  const gate = {dropping: false};
  let commitResolve;
  const committed = new Promise(resolve => { commitResolve = resolve; });
  const service = await launch(directory, {
    filename,
    confirmGate: async () => {
      if (!gate.dropping) return 'respond';
      commitResolve?.(); // 闸门回调发生在 durable commit 之后
      return 'drop';     // 丢弃浏览器侧响应，模拟回执丢失
    },
  });
  const duty = await openPage(engine, service.url, 'desktop', errors);
  const {page, cdp} = duty;
  const navigations = trackNavigations(page);
  const responses = [];
  page.on('response', response => {
    if (response.url().includes('/api/')) responses.push({path: new URL(response.url()).pathname, status: response.status()});
  });
  try {
    await draft(page, [
      {barcode: 'C10001', action: 'load'},
      {barcode: 'C10002', action: 'load'},
    ], {station: 'cgo', at: 60});
    const previewData = await preview(page);
    assert.equal(previewData.events.length, 2);

    gate.dropping = true;
    await page.locator('#confirm').click();
    await committed;
    await page.locator('#draft-state[data-state="unknown"]').waitFor({timeout: 30000});
    const savedUnknown = await pageSession(page);
    assert.equal(savedUnknown.phase, 'unknown');
    const requestId = savedUnknown.command.requestId;
    assert.match(requestId, /^op-[a-z0-9-]+$/);

    // 真实断线区间：浏览器网络仿真离线，随后恢复。
    await emulate(cdp, true);
    await sleep(700);
    gate.dropping = false;

    const wallStart = Date.now();
    await emulate(cdp, false);
    await page.locator('#completed[data-receipt="handoff-1"]').waitFor({timeout: 25000});
    await page.locator('#recovery-badge').filter({hasText: '原回执'}).waitFor({timeout: 5000});
    const nodeRestoreToVisibleMs = Date.now() - wallStart;
    await page.locator('#queue[data-revision="1"]').waitFor({timeout: 10000});

    // 恢复后两组都做一次人工核查。
    await page.locator('#manual-verify').click();
    await page.locator('#manual-check[data-ok="true"]').waitFor({timeout: 15000});
    const manualText = await page.locator('#manual-check').textContent();
    assert.match(manualText, /C10001/);
    assert.match(manualText, /C10002/);
    assert.match(manualText, /一致/);

    const timing = await readTiming(page);
    const window = recoveryWindow(timing);
    assert.equal(window.requests.filter(row => row.path === '/api/confirm').length, 1);
    const retry = window.requests.find(row => row.path === '/api/confirm');
    assert.equal(retry.status, 200);
    assert.ok(retry.wireBytes > 0);
    assert.ok(Number.isFinite(timing.marks[MANUAL_READY]));

    // 业务真值：服务端只有一份两票凭证，队列版本 1。
    assert.equal(service.ledger.state().revision, 1);
    const receipt = await service.ledger.receipt('handoff-1');
    assert.deepEqual(receipt.events.map(event => event.barcode), ['C10001', 'C10002']);
    assert.equal((await service.ledger.journal('cgo', 20)).length, 1);
    const savedDone = await pageSession(page);
    assert.equal(savedDone.phase, 'done');
    assert.equal(savedDone.receipt.number, 'handoff-1');
    assert.equal(savedDone.receipt.repeated, true);
    assert.equal(await page.locator('#completed').count(), 1);
    assert.equal(navigations.length, 0);
    assert.equal(timing.navType, 'navigate');
    assert.deepEqual(errors, []);

    const confirmTraffic = apiTraffic(service).filter(row => row.path === '/api/confirm');
    return {
      id: 'unknown-receipt',
      title: '未收到确认响应后重连：同编号重放只显示原回执',
      station: 'cgo', groupBarcodes: ['C10001', 'C10002'], requestId,
      outageDwellMs: 700,
      measurement: {
        method: '浏览器 Performance 时间线：online 事件写入 recovery-detected，原回执渲染并双帧后写入 recovery-visible',
        recoveryToVisibleMs: window.recoveryToVisibleMs,
        nodeRestoreToVisibleMs,
        budgetMs: RECOVERY_BUDGET_MS,
        withinBudget: window.recoveryToVisibleMs <= RECOVERY_BUDGET_MS,
        reconcileUploadBytes: Buffer.byteLength(JSON.stringify(savedUnknown.command)),
        marks: {
          detected: timing.marks[RECOVERY_DETECTED], visible: timing.marks[RECOVERY_VISIBLE],
          reconcileRequest: timing.marks['reconcile-request'], reconcileResponse: timing.marks['reconcile-response'],
          manualReady: timing.marks[MANUAL_READY],
        },
        recoveryRequests: window.requests,
        recoveryWireBytes: window.requests.reduce((sum, row) => sum + (row.wireBytes || 0), 0),
        recoveryResponseBodyBytes: window.requests.reduce((sum, row) => sum + (row.encodedBytes || 0), 0),
      },
      requests: apiTraffic(service),
      pageResponses: responses,
      pageErrors: errors,
      reloadAvoided: {mainFrameNavigationsAfterLoad: navigations.length, navigationType: timing.navType},
      manualCheck: {clicked: true, resultOk: true, evidence: manualText.replace(/\s+/g, ' ').slice(0, 400)},
      outcome: {saved: true, receipt: 'handoff-1', receiptKind: 'original-via-idempotent-replay',
        events: 2, queueRevision: 1, duplicateReceipts: 0, neverSucceeded: false},
      assertions: ['原组两票同一份 handoff-1', '重试响应 200 repeated', '界面仅一个 #completed 凭证',
        '队列 revision=1 与服务一致', '人工核查通过', '未刷新整页', '无页面脚本错误'],
    };
  } finally {
    await duty.context.close();
    await service.close();
    await rm(work, {recursive: true, force: true});
  }
}

// 场景二：本组离线保留两票草稿；断线期间另一班组在线先办理 C10001。
// 恢复后自动重放得到 409：原组与受影响票保留，界面等待人工核对；剩余 C10002 不得自动交接。
// 操作员完成一次人工核查后，手动移除受影响票并重新核对、确认剩余一票。
async function scenarioCompetitorFirst(engine, directory) {
  const errors = [];
  const work = await mkdtemp(join(tmpdir(), 'cargo-offline-contention-'));
  const filename = join(work, 'custody.json');
  const service = await launch(directory, {filename});
  const duty = await openPage(engine, service.url, 'desktop', errors);
  const {page, cdp} = duty;
  const competitor = await openPage(engine, service.url, 'desktop', errors);
  const {page: rivalPage} = competitor;
  const navigations = trackNavigations(page);
  const responses = [];
  page.on('response', response => {
    if (response.url().includes('/api/')) responses.push({path: new URL(response.url()).pathname, status: response.status()});
  });
  try {
    await draft(page, [
      {barcode: 'C10001', action: 'load'},
      {barcode: 'C10002', action: 'load'},
    ], {station: 'cgo', at: 60});
    const dutyPreview = await preview(page);
    assert.equal(dutyPreview.events.length, 2);

    await emulate(cdp, true);
    await sleep(200);
    await page.locator('#confirm').click();
    await page.locator('#draft-state[data-state="unknown"]').waitFor({timeout: 10000});
    const savedUnknown = await pageSession(page);
    assert.equal(savedUnknown.phase, 'unknown');
    const requestId = savedUnknown.command.requestId;

    // 同一时段另一班组仍能联网，先交运其中 C10001。
    await draft(rivalPage, [{barcode: 'C10001', action: 'load'}]);
    const rivalPreview = await preview(rivalPage);
    assert.equal(rivalPreview.events.length, 1);
    const rivalReceipt = await confirm(rivalPage, 201);
    assert.equal(rivalReceipt.number, 'handoff-1');
    assert.deepEqual(rivalReceipt.events.map(event => event.barcode), ['C10001']);
    await sleep(500);

    const wallStart = Date.now();
    await emulate(cdp, false);
    await page.locator('#draft-state[data-state="conflict"]').waitFor({timeout: 20000});
    await page.locator('#conflict-box[data-state="conflict"]').waitFor({timeout: 5000});
    const nodeRestoreToVisibleMs = Date.now() - wallStart;
    await page.locator('#queue[data-revision="1"]').waitFor({timeout: 10000});

    const conflictText = await page.locator('#conflict-box').textContent();
    assert.match(conflictText, /C10001/);
    assert.match(conflictText, /C10002/);
    assert.match(conflictText, /handoff-1/);
    assert.match(conflictText, /不会被自动拆成单独交接|不会自动提交/);
    assert.equal(await page.locator('#scanned button[aria-label^="移除"]').count(), 2);
    const bannerText = await page.locator('#draft-state').textContent();
    assert.match(bannerText, /本组未成功|货态已变化/);

    // 冲突恢复时服务端只有别班的 handoff-1，本组请求未登记。
    assert.equal(service.ledger.state().revision, 1);
    assert.deepEqual((await service.ledger.journal('cgo', 20)).map(row => row.number), ['handoff-1']);
    assert.equal(service.ledger.cargo('lot-001').position.phase, 'airborne');
    assert.equal(service.ledger.cargo('lot-002').position.phase, 'waiting');

    // 恢复后人工核查（第一次，针对冲突草稿）。
    await page.locator('#manual-verify').click();
    await page.locator('#manual-check[data-ok="true"]').waitFor({timeout: 15000});
    const manualText = (await page.locator('#manual-check').textContent()).replace(/\s+/g, ' ');
    assert.match(manualText, /C10001/);
    assert.match(manualText, /C10002/);
    assert.match(manualText, /handoff-1/);
    assert.match(manualText, /一致/);
    const timingAtCheck = await readTiming(page);
    assert.ok(Number.isFinite(timingAtCheck.marks[MANUAL_READY]));

    const timing = timingAtCheck;
    const window = recoveryWindow(timing);
    const conflictRetry = window.requests.find(row => row.path === '/api/confirm');
    assert.equal(conflictRetry.status, 409);
    assert.ok(conflictRetry.wireBytes > 0);
    assert.ok(window.recoveryToVisibleMs <= RECOVERY_BUDGET_MS);
    assert.equal(navigations.length, 0);
    assert.equal(timing.navType, 'navigate');

    // 操作员核对后手动继续：移除受影响票，重新核对，再显式确认剩余 C10002。
    await page.locator('#scanned button[aria-label="移除 C10001"]').click();
    await page.locator('#draft-state[data-state="unsent"]').waitFor({timeout: 5000});
    const rePreview = await preview(page, true);
    assert.deepEqual(rePreview.events.map(event => event.barcode), ['C10002']);
    const secondReceipt = await confirm(page, 201);
    assert.equal(secondReceipt.number, 'handoff-2');
    assert.deepEqual(secondReceipt.events.map(event => event.barcode), ['C10002']);
    await page.locator('#queue[data-revision="2"]').waitFor({timeout: 10000});

    // 最终队列与凭证和服务实际状态完全对上。
    const finalJournal = await service.ledger.journal('cgo', 20);
    assert.deepEqual(finalJournal.map(row => row.number).sort(), ['handoff-1', 'handoff-2']);
    assert.equal(service.ledger.cargo('lot-001').position.phase, 'airborne');
    assert.equal(service.ledger.cargo('lot-002').position.phase, 'airborne');
    const savedDone = await pageSession(page);
    assert.equal(savedDone.phase, 'done');
    assert.equal(savedDone.receipt.number, 'handoff-2');
    assert.deepEqual(errors, []);

    const allTraffic = apiTraffic(service);
    return {
      id: 'competitor-first',
      title: '断线期间别班先交运：保留原组与受影响票，人工核对后手动继续',
      station: 'cgo', groupBarcodes: ['C10001', 'C10002'], affectedBarcode: 'C10001',
      remainingBarcode: 'C10002', requestId,
      rival: {context: '另一班组（独立 Chromium 上下文，全程联网）', receipt: 'handoff-1', barcode: 'C10001'},
      outageDwellMs: 700,
      measurement: {
        method: '浏览器 Performance 时间线：online 事件写入 recovery-detected，冲突盒渲染并双帧后写入 recovery-visible',
        recoveryToVisibleMs: window.recoveryToVisibleMs,
        nodeRestoreToVisibleMs,
        budgetMs: RECOVERY_BUDGET_MS,
        withinBudget: window.recoveryToVisibleMs <= RECOVERY_BUDGET_MS,
        reconcileUploadBytes: Buffer.byteLength(JSON.stringify(savedUnknown.command)),
        marks: {
          detected: timing.marks[RECOVERY_DETECTED], visible: timing.marks[RECOVERY_VISIBLE],
          reconcileRequest: timing.marks['reconcile-request'], reconcileResponse: timing.marks['reconcile-response'],
          manualReady: timing.marks[MANUAL_READY],
        },
        recoveryRequests: window.requests,
        recoveryWireBytes: window.requests.reduce((sum, row) => sum + (row.wireBytes || 0), 0),
        recoveryResponseBodyBytes: window.requests.reduce((sum, row) => sum + (row.encodedBytes || 0), 0),
      },
      requests: allTraffic,
      pageResponses: responses,
      pageErrors: errors,
      reloadAvoided: {mainFrameNavigationsAfterLoad: navigations.length, navigationType: timing.navType},
      manualCheck: {clicked: true, resultOk: true, evidence: manualText.slice(0, 400)},
      operatorContinuation: {
        removedAffected: 'C10001', rePreviewedRemaining: ['C10002'],
        explicitConfirmReceipt: 'handoff-2', autoSplitAvoided: true,
      },
      outcome: {
        dutyGroupNeverSucceededAtRecovery: true,
        preservedGroup: ['C10001', 'C10002'],
        affectedTicket: 'C10001', competingReceipt: 'handoff-1',
        remainingTicketHandedOnlyAfterManualAction: 'handoff-2',
        queueRevisionFinal: 2,
      },
      assertions: ['409 明细标出 C10001 与别班 handoff-1', '原组两票与移除按钮完整保留',
        '恢复窗口唯一确认请求为 409', '人工核查通过且与队列/凭证一致',
        'C10002 未被自动交接，仅在操作员移除受影响票并重新确认后成为 handoff-2',
        '最终两票 airborne、两份凭证与队列 revision=2 对齐', '未刷新整页', '无页面脚本错误'],
    };
  } finally {
    await duty.context.close();
    await competitor.context.close();
    await service.close();
    await rm(work, {recursive: true, force: true});
  }
}

export async function runOfflineScenarios(engine, splitDirectory) {
  const scenarios = [
    await scenarioUnknownReceipt(engine, splitDirectory),
    await scenarioCompetitorFirst(engine, splitDirectory),
  ];
  const summary = {
    browser: engine.version(), chromium: engine.version(), executablePath: CHROMIUM_PATH,
    metric: 'recoveryToVisibleMs 取自页面 Performance 时间线：online 事件处理中写入 recovery-detected，' +
      '结果 DOM 渲染并经过两帧后写入 recovery-visible；nodeRestoreToVisibleMs 为 Node 侧从下发恢复仿真到选择器可见的墙钟。',
    scenarios: scenarios.map(item => ({
      id: item.id, title: item.title,
      recoveryToVisibleMs: item.measurement.recoveryToVisibleMs,
      nodeRestoreToVisibleMs: item.measurement.nodeRestoreToVisibleMs,
      recoveryRequests: item.measurement.recoveryRequests.length,
      reconcileUploadBytes: item.measurement.reconcileUploadBytes,
      recoveryWireBytes: item.measurement.recoveryWireBytes,
      recoveryResponseBodyBytes: item.measurement.recoveryResponseBodyBytes,
      withinBudget: item.measurement.withinBudget,
      manualVerified: item.manualCheck.resultOk,
      reloadAvoided: item.reloadAvoided.mainFrameNavigationsAfterLoad === 0,
      pageErrors: item.pageErrors.length,
    })),
  };
  return {generatedAt: new Date().toISOString(), ...summary, scenarios};
}

export async function verifyOffline(rootDirectory) {
  await mkdir(rootDirectory, {recursive: true});
  const splitDirectory = join(rootDirectory, 'split');
  await assemble(splitDirectory, 'split');
  const engine = await browser();
  try {
    const report = await runOfflineScenarios(engine, splitDirectory);
    const filename = join(rootDirectory, 'offline.json');
    await writeFile(filename, JSON.stringify(report, null, 2) + '\n');
    for (const row of report.scenarios) {
      console.log(row.id + ' · 恢复→看清结果 ' + row.measurement.recoveryToVisibleMs.toFixed(1) +
        ' ms（Node 墙钟 ' + row.measurement.nodeRestoreToVisibleMs + ' ms）· 恢复请求 ' +
        row.measurement.recoveryRequests.length + ' 个 / ' + row.measurement.recoveryWireBytes + ' B · 人工核查通过');
    }
    console.log('断线双场景证据 ' + filename);
    return report;
  } finally {
    await engine.close();
  }
}
