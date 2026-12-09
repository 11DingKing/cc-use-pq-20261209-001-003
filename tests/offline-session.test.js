import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  SESSION_KEY, PHASES, loadSession, saveSession, newRecord, migrateLegacy,
  markReady, markUnknown, markConfirmed, markConflict, bannerFor,
  isTransportFailure, resolveStorage,
} from '../ui/session.js';
import {custody} from '../desk/ledger.js';
import {demoNetwork} from '../journey/demo.js';
import {assemble} from '../delivery/build.js';
import {launch} from '../desk/http.js';

function mapStorage(initial = new Map()) {
  return {
    getItem: key => (initial.has(key) ? initial.get(key) : null),
    setItem: (key, value) => void initial.set(key, String(value)),
    removeItem: key => void initial.delete(key),
  };
}

const line = (barcode, action = 'load', reason = '') => ({barcode, action, reason});
const draft = (lines, station = 'cgo', at = 60) => ({station, at, lines});

test('会话记录往返保留三态字段，非法记录被拒绝', () => {
  const storage = mapStorage();
  const record = newRecord(draft([line('C10001'), line('C10002')]));
  markReady(record, {
    requestId: 'op-abc-123',
    draft: draft([line('C10001'), line('C10002')]),
    proof: 'a'.repeat(64),
  });
  markUnknown(record);
  saveSession(storage, record);
  const restored = loadSession(storage);
  assert.equal(restored.phase, PHASES.UNKNOWN);
  assert.equal(restored.command.requestId, 'op-abc-123');
  assert.equal(restored.flight.attempts, 1);
  assert.deepEqual(restored.lines.map(row => row.barcode), ['C10001', 'C10002']);

  const raw = JSON.parse(storage.getItem(SESSION_KEY));
  raw.version = 1;
  storage.setItem(SESSION_KEY, JSON.stringify(raw));
  assert.equal(loadSession(storage), null);

  const bad = mapStorage(new Map([[SESSION_KEY, JSON.stringify({version: 2, station: 'cgo', at: 60,
    lines: [{barcode: 'X1', action: 'load', reason: ''}], phase: 'draft'})]]));
  assert.equal(loadSession(bad), null);
});

test('状态迁移：不明保留原编号，确认只存原回执，冲突保留原组与受影响标记', () => {
  const record = newRecord(draft([line('C10001'), line('C10002')]));
  markReady(record, {requestId: 'op-original', draft: draft([line('C10001'), line('C10002')]), proof: 'b'.repeat(64)});
  markUnknown(record);
  assert.equal(record.command.requestId, 'op-original');

  const conflictDetail = {
    draft: draft([line('C10001'), line('C10002')]),
    ready: false, proof: null,
    events: [{barcode: 'C10002', id: 'lot-002', action: 'load', after: {phase: 'waiting'}}],
    failures: [{index: 0, barcode: 'C10001', code: 'PHASE', message: '货件当前不可装机', detail: {}}],
    changes: [
      {barcode: 'C10001', phase: 'airborne', revision: 1, lastReceipt: 'handoff-1'},
      {barcode: 'C10002', phase: 'waiting', revision: 0, lastReceipt: null},
    ],
  };
  markConflict(record, conflictDetail);
  assert.equal(record.phase, PHASES.CONFLICT);
  assert.deepEqual(record.lines.map(row => row.barcode), ['C10001', 'C10002']);
  assert.equal(record.annotations.C10001.tone, 'affected');
  assert.equal(record.annotations.C10001.receipt, 'handoff-1');
  assert.equal(record.annotations.C10002.tone, 'clear');
  const banner = bannerFor(record, new Map([['cgo', '郑州货站']]));
  assert.equal(banner.state, 'conflict');
  assert.match(banner.title, /人工核对/);

  const confirmed = newRecord(draft([line('C10001')]));
  markReady(confirmed, {requestId: 'op-r', draft: draft([line('C10001')]), proof: 'c'.repeat(64)});
  markConfirmed(confirmed, {number: 'handoff-7', repeated: true, station: 'cgo', at: 60,
    events: [{barcode: 'C10001', action: 'load', reason: ''}]});
  assert.equal(confirmed.phase, PHASES.DONE);
  assert.equal(confirmed.receipt.number, 'handoff-7');
  assert.equal(confirmed.receipt.repeated, true);
  assert.deepEqual(confirmed.lines, []);
  assert.equal(bannerFor(confirmed).state, 'confirmed');
  assert.match(bannerFor(confirmed).title, /handoff-7/);

  assert.equal(bannerFor(newRecord()).state, 'unsent');
  const unknown = newRecord();
  unknown.phase = PHASES.UNKNOWN;
  assert.equal(bannerFor(unknown).state, 'unknown');
  assert.match(bannerFor(unknown).title, /结果不明/);
});

test('旧版 v1 待确认请求可迁移为 ready 草稿', () => {
  const legacy = {
    station: 'cgo', at: 75,
    lines: [line('C10002', 'hold', 'damage')],
    pending: {requestId: 'op-old', draft: draft([line('C10002', 'hold', 'damage')], 'cgo', 75), proof: 'd'.repeat(64)},
  };
  const storage = mapStorage(new Map([['cargo-handoff-draft-v1', JSON.stringify(legacy)]]));
  const migrated = migrateLegacy(storage);
  assert.equal(migrated.phase, PHASES.READY);
  assert.equal(migrated.command.requestId, 'op-old');
  assert.equal(migrated.lines[0].reason, 'damage');
  assert.equal(migrateLegacy(mapStorage(new Map([['cargo-handoff-draft-v1', '{bad']]))), null);
});

test('传输错误与有 HTTP 结论的业务错误区分', () => {
  assert.equal(isTransportFailure(new TypeError('Failed to fetch')), true);
  assert.equal(isTransportFailure(new DOMException('aborted', 'AbortError')), true);
  assert.equal(isTransportFailure(Object.assign(new Error('货态变化'), {status: 409, code: 'DRAFT_CHANGED'})), false);
  assert.equal(isTransportFailure(new Error('暂时不能办理')), false);
  assert.ok(resolveStorage({}) instanceof Object); // 无任何存储时降级为内存存储
});

test('409 明细按原组顺序给出变化票与别班凭证号', async () => {
  const desk = await custody(demoNetwork());
  const staleInput = draft([line('C10001'), line('C10002')]);
  // 原组在断线前已通过预览，持有的是货态未变时的旧 proof（与浏览器持久化命令一致）。
  const originalView = desk.preview(staleInput);
  assert.equal(originalView.ready, true);
  const staleProof = originalView.proof;

  const rival = desk.preview(draft([line('C10001')]));
  await desk.commit({requestId: 'rival-shift', draft: rival.draft, proof: rival.proof});

  await assert.rejects(
    desk.commit({requestId: 'duty-group', draft: staleInput, proof: staleProof}),
    error => {
      assert.equal(error.code, 'DRAFT_CHANGED');
      assert.deepEqual(error.detail.failures.map(item => item.barcode), ['C10001']);
      assert.deepEqual(error.detail.changes.map(item => [item.barcode, item.phase, item.lastReceipt]), [
        ['C10001', 'airborne', 'handoff-1'],
        ['C10002', 'waiting', null],
      ]);
      return true;
    },
  );
  assert.equal(desk.cargo('lot-002').position.phase, 'waiting');
});

test('响应在登记后被故障闸门丢弃时，同编号重试只返回原回执', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cargo-offline-unit-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  await assemble(directory, 'split');
  const filename = join(directory, 'custody.json');
  let drops = 1;
  const service = await launch(directory, {
    filename,
    confirmGate: async () => (drops-- > 0 ? 'drop' : 'respond'),
  });
  t.after(() => service.close());

  const prepared = await fetch(service.url + '/api/preview', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(draft([line('C10001'), line('C10002')])),
  }).then(response => response.json());
  const command = {requestId: 'op-lost-response', draft: prepared.draft, proof: prepared.proof};

  await assert.rejects(fetch(service.url + '/api/confirm', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(command),
  }));
  const retry = await fetch(service.url + '/api/confirm', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(command),
  });
  assert.equal(retry.status, 200);
  const receipt = await retry.json();
  assert.equal(receipt.number, 'handoff-1');
  assert.equal(receipt.repeated, true);
  assert.equal(receipt.events.length, 2);
  assert.equal(service.ledger.state().revision, 1);
  assert.ok(service.traffic.some(row => row.path === '/api/confirm' && row.status === 200));
});
