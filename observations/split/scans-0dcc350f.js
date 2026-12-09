import {s as select,n as node,m as minuteText,a as actionLabel,b as button,l as label,c as api,p as phaseLabel,d as listTable}from'./overview-b722b7f6.js';// 值班组扫码草稿的本机会话模型。
// 断线时保留原组（站点、业务分钟、全部扫码行）与原确认编号；
// 状态只在拿到服务端明确结论或传输失败时迁移，绝不凭猜测把整组拆成单独交接。

const SESSION_KEY = 'cargo-handoff-session-v2';
const LEGACY_KEY = 'cargo-handoff-draft-v1';

const PHASES = Object.freeze({
  DRAFT: 'draft',       // 已扫码，尚未形成可确认的核对请求
  READY: 'ready',       // 预览通过，持有 proof 与 requestId，但确认尚未发出
  UNKNOWN: 'unknown',   // 确认已发出，未收到可判定的响应（断线/超时/响应丢失）
  CONFLICT: 'conflict', // 服务端明确返回 409：旧稿货态已变化，需人工核对
  DONE: 'done',         // 已拿到正式凭证（含同编号重试找回的原回执）
});

// 界面三大类 + 冲突待核：data-state 取值。
const VIEW_STATES = Object.freeze({
  [PHASES.DRAFT]: 'unsent',
  [PHASES.READY]: 'unsent',
  [PHASES.UNKNOWN]: 'unknown',
  [PHASES.CONFLICT]: 'conflict',
  [PHASES.DONE]: 'confirmed',
});

const BARCODE = /^C\d{5}$/;
const ACTIONS = new Set(['load', 'receive', 'hold', 'release']);
const REQUEST_ID = /^[a-z][a-z0-9-]{0,47}$/;
const PROOF = /^[a-f0-9]{64}$/;

function memoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: key => void map.delete(key),
  };
}

// 优先 localStorage（关面板、甚至误刷新后仍在），其次 sessionStorage，最后内存。
function resolveStorage(global = globalThis) {
  for (const name of ['localStorage', 'sessionStorage']) {
    try {
      const area = global[name];
      const probe = '__cargo_storage_probe__';
      area.setItem(probe, '1');
      area.removeItem(probe);
      return area;
    } catch {
      // 隐私模式或被策略禁止时继续降级。
    }
  }
  return memoryStorage();
}

function validLine(line) {
  return line && typeof line === 'object' && BARCODE.test(line.barcode) &&
    ACTIONS.has(line.action) && typeof line.reason === 'string' &&
    (line.action === 'hold' ? ['damage', 'document'].includes(line.reason)
      : line.action === 'release' ? line.reason === 'cleared' : line.reason === '');
}

function validCommand(command) {
  if (!command || typeof command !== 'object') return false;
  if (!REQUEST_ID.test(command.requestId ?? '')) return false;
  if (!PROOF.test(command.proof ?? '')) return false;
  const draft = command.draft;
  return draft && typeof draft.station === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(draft.station) &&
    Number.isInteger(draft.at) && draft.at >= 0 && draft.at <= 10080 &&
    Array.isArray(draft.lines) && draft.lines.length >= 1 && draft.lines.length <= 16 &&
    draft.lines.every(validLine);
}

function isValidRecord(raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== 2) return false;
  if (typeof raw.station !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(raw.station)) return false;
  if (!Number.isInteger(raw.at) || raw.at < 0 || raw.at > 10080) return false;
  if (!Array.isArray(raw.lines) || raw.lines.length > 16 || !raw.lines.every(validLine)) return false;
  if (!Object.values(PHASES).includes(raw.phase)) return false;
  if (raw.command != null && !validCommand(raw.command)) return false;
  if (raw.flight != null && (typeof raw.flight !== 'object' || !REQUEST_ID.test(raw.flight.requestId ?? ''))) {
    return false;
  }
  if (raw.receipt != null && (typeof raw.receipt !== 'object' ||
    !/^handoff-\d+$/.test(raw.receipt.number ?? ''))) return false;
  if (raw.annotations != null && (typeof raw.annotations !== 'object' || Array.isArray(raw.annotations))) {
    return false;
  }
  return true;
}

function loadSession(storage) {
  try {
    const raw = JSON.parse(storage.getItem(SESSION_KEY) ?? 'null');
    if (!isValidRecord(raw)) return null;
    return {
      version: 2,
      station: raw.station,
      at: raw.at,
      lines: raw.lines.map(line => ({...line})),
      phase: raw.phase,
      command: raw.command ? structuredClone(raw.command) : null,
      flight: raw.flight ? {...raw.flight} : null,
      receipt: raw.receipt ? {...raw.receipt} : null,
      conflict: raw.conflict ? structuredClone(raw.conflict) : null,
      group: raw.group ? structuredClone(raw.group) : null,
      annotations: {...(raw.annotations ?? {})},
      updatedAt: raw.updatedAt ?? 0,
    };
  } catch {
    return null;
  }
}

function saveSession(storage, record) {
  try {
    record.updatedAt = Date.now();
    storage.setItem(SESSION_KEY, JSON.stringify(record));
    return true;
  } catch {
    // 存储被禁用或配额满时，当前面板内的状态机仍可工作。
    return false;
  }
}

function newRecord({station = 'cgo', at = 60, lines = []} = {}) {
  return {
    version: 2,
    station, at,
    lines: lines.map(line => ({...line})),
    phase: PHASES.DRAFT,
    command: null,
    flight: null,
    receipt: null,
    conflict: null,
    group: null,
    annotations: {},
    updatedAt: 0,
  };
}

// 旧版（v1）只保存 {station,at,lines,pending}，pending 即预览通过的确认请求。
function migrateLegacy(storage) {
  try {
    const raw = JSON.parse(storage.getItem(LEGACY_KEY) ?? 'null');
    if (!raw || !Array.isArray(raw.lines) || raw.lines.length > 16) return null;
    if (!raw.lines.every(validLine) || !Number.isInteger(raw.at) || raw.at < 0 || raw.at > 10080) return null;
    const record = newRecord({station: raw.station, at: raw.at, lines: raw.lines});
    if (validCommand(raw.pending)) {
      record.command = structuredClone(raw.pending);
      record.phase = PHASES.READY;
      record.group = {station: raw.station, at: raw.at, lines: raw.lines.map(line => ({...line}))};
    }
    return record;
  } catch {
    return null;
  }
}

function markReady(record, command) {
  record.command = structuredClone(command);
  record.phase = PHASES.READY;
  record.conflict = null;
  record.annotations = {};
  record.group = {
    station: command.draft.station,
    at: command.draft.at,
    lines: command.draft.lines.map(line => ({...line})),
  };
  return record;
}

// 确认请求已交给网络，但没有拿到可判定响应。保留原 requestId，恢复时原样重放。
function markUnknown(record) {
  if (!record.command) return record;
  record.phase = PHASES.UNKNOWN;
  record.flight = {
    requestId: record.command.requestId,
    attempts: (record.flight?.attempts ?? 0) + 1,
    since: Date.now(),
  };
  return record;
}

function annotationsFromReport(report) {
  const annotations = {};
  for (const event of report.events ?? []) {
    annotations[event.barcode] = {
      tone: 'saved',
      text: '已保存于 ' + report.number,
      receipt: report.number,
    };
  }
  return annotations;
}

function markConfirmed(record, report) {
  record.phase = PHASES.DONE;
  record.receipt = {number: report.number, repeated: Boolean(report.repeated)};
  record.annotations = annotationsFromReport(report);
  record.group = {
    station: report.station ?? record.station,
    at: report.at ?? record.at,
    lines: (report.events ?? []).map(event => ({
      barcode: event.barcode, action: event.action, reason: event.reason ?? '',
    })),
  };
  record.lines = [];
  record.command = null;
  record.flight = null;
  record.conflict = null;
  return record;
}

// 409 明细同时带 inspectDraft 视图与按原组顺序排列的 changes（含其他班组凭证号）。
function annotationsFromConflict(detail) {
  const annotations = {};
  const changes = detail?.changes ?? [];
  for (const failure of detail?.failures ?? []) {
    const change = changes[failure.index] ?? changes.find(item => item.barcode === failure.barcode);
    annotations[failure.barcode] = {
      tone: 'affected',
      text: failure.message,
      code: failure.code,
      receipt: change?.lastReceipt ?? null,
      phase: change?.phase ?? null,
    };
  }
  for (const event of detail?.events ?? []) {
    if (annotations[event.barcode]) continue;
    annotations[event.barcode] = {
      tone: 'clear',
      text: '服务端仍可办理，不会自动提交',
      receipt: null,
      phase: event.after?.phase ?? null,
    };
  }
  return annotations;
}

function markConflict(record, detail) {
  record.phase = PHASES.CONFLICT;
  record.conflict = {at: Date.now(), detail: structuredClone(detail)};
  record.annotations = annotationsFromConflict(detail);
  // 原组必须完整保留：若当前行被清空过则用 409 明细里的原始草稿恢复。
  const original = detail?.draft?.lines;
  if (Array.isArray(original) && original.length &&
      JSON.stringify(record.lines.map(l => l.barcode)) !== JSON.stringify(original.map(l => l.barcode))) {
    record.lines = original.map(line => ({...line}));
    record.station = detail.draft.station;
    record.at = detail.draft.at;
    record.group = {
      station: detail.draft.station, at: detail.draft.at,
      lines: original.map(line => ({...line})),
    };
  }
  record.flight = null;
  return record;
}

function bannerFor(record, stationLabels = new Map()) {
  const state = VIEW_STATES[record.phase] ?? 'unsent';
  const station = stationLabels.get(record.station) ?? record.station;
  switch (record.phase) {
    case PHASES.READY:
      return {state, title: '未发送 · 已核对，等待确认',
        detail: station + ' · ' + record.lines.length + ' 票 · 确认编号 ' + (record.command?.requestId ?? '')};
    case PHASES.UNKNOWN:
      return {state, title: '已发送但结果不明',
        detail: '确认编号 ' + (record.flight?.requestId ?? record.command?.requestId ?? '') +
          ' · 网络恢复后按原编号核对，不重复登记'};
    case PHASES.CONFLICT: {
      const affected = Object.values(record.annotations).filter(item => item.tone === 'affected').length;
      return {state, title: '本组未成功 · 货态已变化，等待人工核对',
        detail: station + ' · 原组 ' + record.lines.length + ' 票保留 · 受影响 ' + affected + ' 票'};
    }
    case PHASES.DONE:
      return {state, title: '已确认 · ' + (record.receipt?.number ?? ''),
        detail: record.receipt?.repeated ? '同编号重试找回的原回执，未重复登记' : '交接已保存，凭证可复查与下载'};
    default:
      return {state, title: '未发送 · 扫码草稿保留在本机',
        detail: record.lines.length ? station + ' · ' + record.lines.length + ' 票待核对' : '请扫描货件加入草稿'};
  }
}

function isTransportFailure(error) {
  if (!error) return false;
  // dom.api 的业务错误带数字 status 与字符串 code；DOMException 也有数字 code（如 AbortError=20），不能据此排除。
  if (error.status || typeof error.code === 'string') return false;
  return error.name === 'TypeError' || error.name === 'AbortError' ||
    /failed to fetch|networkerror|load failed|the operation was aborted/i.test(error.message ?? '');
}const CONFIRM_TIMEOUT_MS = 12000;
const RECOVERY_DETECTED = 'recovery-detected';
const RECOVERY_VISIBLE = 'recovery-visible';
const MANUAL_READY = 'manual-check-ready';

function paintFrames() {
  return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

function resultRows(report) {
  const rows=report.events.map(item=>[item.barcode,actionLabel[item.action],
    phaseLabel[item.before.phase]+' → '+phaseLabel[item.after.phase],item.leg]);
  if (report.failures?.length) {
    for (const item of report.failures) rows.push([item.barcode,'待核对',item.message,'—']);
  }
  return listTable(['标签','动作','业务结果','航段'],rows);
}

function chip(annotation) {
  const element=node('span',annotation.text,{class:'chip chip-'+annotation.tone,'data-tone':annotation.tone});
  if (annotation.receipt) element.setAttribute('data-receipt',annotation.receipt);
  return element;
}

function receiptSection(view,{recovered=false}={}) {
  const piece=node('section','',{id:'completed','data-receipt':view.number});
  piece.append(node('h3','交接已保存 · '+view.number));
  if (recovered || view.repeated) {
    piece.append(node('p','原回执已找回：按同一确认编号重放，服务端只登记一次，没有产生新凭证。',
      {id:'recovery-badge',class:'recovery-badge',role:'status'}));
  }
  piece.append(resultRows(view),
    node('a','下载凭证',{href:'/api/custody/'+view.number+'.csv',download:'',id:'download'}));
  return piece;
}

function openScans(host,context) {
  const storage=resolveStorage();
  let record=loadSession(storage) ?? migrateLegacy(storage) ??
    newRecord({station:context.station || 'cgo',at:60,lines:[]});
  let lines=record.lines;

  const station=select('work-station',context.filters.stations);
  if ([...station.options].some(item=>item.value===(record.station ?? context.station))) {
    station.value=record.station ?? context.station;
  }
  const clock=node('input','',{id:'work-minute',type:'number',min:0,max:10080,value:String(record.at ?? 60)});
  const stamp=node('span',minuteText(Number(clock.value)),{id:'work-time'});
  const barcode=node('input','',{id:'barcode',maxlength:24,autocomplete:'off',placeholder:'例如 C10001'});
  const action=select('work-action',Object.entries(actionLabel).map(([id,label])=>({id,label})));
  const reason=select('work-reason',[{id:'damage',label:'包装破损'},{id:'document',label:'单据待查'}]);
  const add=button('加入草稿',addItem,{id:'scan-add'});
  const preview=button('核对交接',review,{id:'preview',class:'primary'});
  const confirm=button('确认整组交接',submit,{id:'confirm',class:'primary'});
  const reconcileNow=button('立即按原编号核对',()=>{
    performance.mark(RECOVERY_DETECTED);
    void reconcile();
  },{id:'reconcile-now'});
  const manualVerifyButton=button('人工核对服务状态',()=>void manualVerify(),{id:'manual-verify',class:'secondary'});

  const stateBar=node('div','',{id:'draft-state',class:'draft-state',role:'status','aria-live':'polite'});
  const stateTitle=node('strong','',{id:'draft-state-title'});
  const stateDetail=node('span','',{id:'draft-state-detail'});
  stateBar.append(stateTitle,stateDetail);
  const feedback=node('p','',{id:'scan-status',role:'status'});
  const selection=node('div','',{id:'scanned'});
  const panel=node('div');
  const conflictBox=node('section','',{id:'conflict-box',class:'conflict-box'});
  conflictBox.hidden=true;
  const verifyBar=node('div','',{class:'verify-bar'});
  verifyBar.append(reconcileNow,manualVerifyButton);
  const manualBox=node('div','',{id:'manual-check','aria-live':'polite'});
  const holder=node('div','',{class:'fields'});
  holder.append(label('负责站点',station),label('UTC 业务分钟',clock),stamp);

  const controller=new AbortController();
  let busy=false;
  let ended=false;
  let invalid=false;
  let reconciling=false;
  let manualBusy=false;

  function stationNames() {
    return new Map(context.filters.stations.map(item=>[item.id,item.label]));
  }

  function persist() { saveSession(storage,record); }

  function snapshot() {
    return {station:station.value,at:clock.valueAsNumber,lines:structuredClone(lines)};
  }

  function makeAttempt() {
    const attempt=new AbortController();
    const timer=setTimeout(()=>attempt.abort(),CONFIRM_TIMEOUT_MS);
    const onPanelAbort=()=>attempt.abort();
    controller.signal.addEventListener('abort',onPanelAbort,{once:true});
    return {
      signal:attempt.signal,
      cleanup() {
        clearTimeout(timer);
        controller.signal.removeEventListener('abort',onPanelAbort);
      },
    };
  }

  function renderBanner() {
    const model=bannerFor(record,stationNames());
    stateBar.dataset.state=model.state;
    stateTitle.textContent=model.title;
    stateDetail.textContent=model.detail;
    reconcileNow.disabled=busy || reconciling || record.phase!==PHASES.UNKNOWN;
    manualVerifyButton.disabled=busy || reconciling || manualBusy;
  }

  function renderTable() {
    selection.replaceChildren();
    if (!lines.length) return;
    const rows=lines.map((item,index)=>{
      const annotation=record.annotations[item.barcode];
      const statusCell=node('td');
      statusCell.append(annotation ? chip(annotation) : node('span','—',{class:'muted'}));
      const cell=node('td');
      cell.append(button('移除',()=>removeLine(index),{'aria-label':'移除 '+item.barcode}));
      return [item.barcode,actionLabel[item.action],statusCell,cell];
    });
    selection.append(listTable(['标签','动作','核对状态','操作'],rows));
  }

  function buttons() {
    if (ended) return;
    const locked=record.phase===PHASES.UNKNOWN || reconciling;
    for (const input of [station,clock,barcode,action,add,...selection.querySelectorAll('button')]) {
      input.disabled=busy || locked;
    }
    reason.disabled=busy || locked || action.value!=='hold';
    preview.disabled=busy || locked || !lines.length || invalid;
    confirm.disabled=busy || locked || record.phase!==PHASES.READY || invalid;
    renderBanner();
  }

  function render() {
    renderTable();
    buttons();
  }

  function edit() {
    const at=clock.valueAsNumber;
    invalid=!Number.isInteger(at) || at<0 || at>10080;
    stamp.textContent=invalid?'请输入有效的分钟数':minuteText(at);
    record.station=station.value;
    record.at=at;
    record.phase=PHASES.DRAFT;
    record.command=null;
    record.flight=null;
    record.conflict=null;
    record.annotations={};
    conflictBox.hidden=true;
    conflictBox.replaceChildren();
    manualBox.replaceChildren();
    panel.replaceChildren();
    feedback.textContent='草稿已变动，请重新核对';
    persist();
    render();
  }

  function addItem() {
    const normalized=barcode.value.normalize('NFKC').trim().toUpperCase();
    if (!/^C\d{5}$/.test(normalized)) {
      feedback.textContent='请扫描形如 C10001 的标签';
      return;
    }
    if (lines.length>=16 || lines.some(row=>row.barcode===normalized)) {
      feedback.textContent=lines.length>=16?'同组最多十六票':'该标签已在草稿中';
      return;
    }
    const value=action.value==='hold' ? reason.value : action.value==='release' ? 'cleared' : '';
    lines.push({barcode:normalized,action:action.value,reason:value});
    barcode.value='';
    edit();
    barcode.focus();
  }

  function removeLine(index) {
    lines.splice(index,1);
    edit();
  }

  function explain(view) {
    const result=node('section','',{id:'scan-preview','data-ready':String(view.ready)});
    result.append(resultRows(view));
    panel.replaceChildren(result);
  }

  function renderConflictBox(detail) {
    const original=detail.draft?.lines ?? lines;
    const changes=detail.changes ?? [];
    conflictBox.dataset.state='conflict';
    conflictBox.hidden=false;
    conflictBox.replaceChildren(
      node('h3','原组与受影响票已保留 · 等待人工核对'),
      node('p','本组确认未成功；以下为恢复时服务端返回的最新货态。受影响票不会被自动拆成单独交接。',
        {id:'conflict-summary'}),
    );
    const rows=original.map((line,index)=>{
      const change=changes[index] ?? changes.find(item=>item.barcode===line.barcode);
      const annotation=record.annotations[line.barcode] ?? {};
      const status=node('td');
      status.append(chip(annotation));
      const conclusion=node('td');
      if (annotation.tone==='affected') {
        const receipt=change?.lastReceipt ?? annotation.receipt;
        conclusion.textContent='该票已被其他班组改变货态（'+phaseLabel[change?.phase ?? annotation.phase] +
          (receipt ? '），凭证 '+receipt : '）');
        if (receipt) conclusion.append(' ',node('a','下载该凭证 CSV',
          {href:'/api/custody/'+receipt+'.csv',download:''}));
      } else {
        conclusion.textContent='仍为'+phaseLabel[change?.phase ?? 'waiting']+'，原动作尚未办理；需操作员核对后手动继续';
      }
      return [line.barcode,actionLabel[line.action],status,conclusion];
    });
    conflictBox.append(listTable(['标签','原动作','核对标记','服务端核对结论'],rows),
      node('p','请先点击“人工核对服务状态”对照队列与正式凭证；随后移除受影响票或调整动作，重新核对并确认剩余票。',
        {class:'conflict-note'}));
  }

  function handleConflict(detail) {
    markConflict(record,detail);
    lines=record.lines;
    persist();
    explain(detail);
    renderConflictBox(detail);
    feedback.textContent='货态已有变化，请核对后重新确认';
    render();
  }

  function handleConfirmed(view,{recovered=false}={}) {
    markConfirmed(record,view);
    lines=record.lines;
    persist();
    panel.replaceChildren(receiptSection(view,{recovered}));
    conflictBox.hidden=true;
    conflictBox.replaceChildren();
    manualBox.replaceChildren();
    feedback.textContent=view.repeated
      ? '已找回此前保存的凭证 '+view.number+'（原回执，未重复登记）'
      : '本组交接已确认 · '+view.number;
    render();
  }

  async function review() {
    busy=true;
    buttons();
    feedback.textContent='正在核对';
    performance.mark('preview-request');
    try {
      const view=await api('/api/preview',{data:snapshot(),signal:controller.signal});
      if (ended) return;
      explain(view);
      if (view.ready) {
        const command={requestId:'op-'+crypto.randomUUID(),draft:view.draft,proof:view.proof};
        markReady(record,command);
        feedback.textContent='已核对，可确认';
      } else if (record.phase===PHASES.CONFLICT) {
        const previousChanges=record.conflict?.detail?.changes ?? [];
        const detail={...view,changes:view.changes ?? previousChanges};
        record.conflict={at:Date.now(),detail:structuredClone(detail)};
        record.annotations=annotationsMerge(record.annotations,detail);
        renderConflictBox(detail);
        feedback.textContent='仍有货件不能按原稿交接，请核对后调整';
      } else {
        record.phase=PHASES.DRAFT;
        record.command=null;
        record.annotations={};
        feedback.textContent='有货件暂不能交接，请按表中原因调整';
      }
      persist();
      performance.mark('preview-ready');
    } catch (error) {
      if (!ended) feedback.textContent=error.message;
    } finally {
      busy=false;
      render();
    }
  }

  function annotationsMerge(oldAnnotations,detail) {
    const merged={...oldAnnotations};
    for (const failure of detail.failures ?? []) {
      const change=detail.changes?.[failure.index];
      merged[failure.barcode]={tone:'affected',text:failure.message,code:failure.code,
        receipt:change?.lastReceipt ?? merged[failure.barcode]?.receipt ?? null,
        phase:change?.phase ?? merged[failure.barcode]?.phase ?? null};
    }
    for (const event of detail.events ?? []) {
      merged[event.barcode] ??= {tone:'clear',text:'服务端仍可办理，不会自动提交',receipt:null,phase:event.after?.phase};
    }
    return merged;
  }

  async function submit() {
    if (record.phase!==PHASES.READY || !record.command || busy) return;
    const command=structuredClone(record.command);
    busy=true;
    buttons();
    feedback.textContent='正在保存整组';
    performance.mark('confirm-request');
    const attempt=makeAttempt();
    try {
      const view=await api('/api/confirm',{data:command,signal:attempt.signal});
      if (ended) return;
      attempt.cleanup();
      handleConfirmed(view,{recovered:false});
      await context.refresh();
      performance.mark('confirm-ready');
    } catch (error) {
      attempt.cleanup();
      if (ended) return;
      if (error?.status===409 && error.code==='DRAFT_CHANGED') {
        handleConflict(error.detail);
      } else if (isTransportFailure(error)) {
        markUnknown(record);
        record.flight.requestId=command.requestId;
        persist();
        render();
        feedback.textContent='未收到确认回执：本组已标记“已发送但结果不明”，网络恢复后按原确认编号自动核对';
      } else {
        // 明确的 HTTP/服务错误：核对命令仍有效，可按同一编号再次确认。
        record.phase=PHASES.READY;
        record.command=command;
        persist();
        render();
        feedback.textContent=error.message || '确认未完成，可重试';
      }
    } finally {
      busy=false;
      buttons();
    }
  }

  async function reconcile(source) {
    if (reconciling || ended || record.phase!==PHASES.UNKNOWN || !record.command) return;
    reconciling=true;
    renderBanner();
    performance.mark('reconcile-request');
    const command=structuredClone(record.command);
    const attempt=makeAttempt();
    try {
      const view=await api('/api/confirm',{data:command,signal:attempt.signal});
      if (ended) return;
      attempt.cleanup();
      performance.mark('reconcile-response');
      handleConfirmed(view,{recovered:true});
      await paintFrames();
      performance.mark(RECOVERY_VISIBLE);
      void context.refresh();
    } catch (error) {
      attempt.cleanup();
      if (ended) return;
      if (error?.status===409 && error.code==='DRAFT_CHANGED') {
        performance.mark('reconcile-response');
        handleConflict(error.detail);
        await paintFrames();
        performance.mark(RECOVERY_VISIBLE);
        void context.refresh();
      } else if (isTransportFailure(error)) {
        persist();
        render();
        feedback.textContent='网络仍未恢复或核对超时；重新联网后会继续按原编号核对';
      } else {
        feedback.textContent=error.message || '核对失败，可点“立即按原编号核对”';
      }
    } finally {
      reconciling=false;
      render();
    }
  }

  async function manualVerify() {
    if (manualBusy) return;
    manualBusy=true;
    renderBanner();
    manualBox.dataset.ok='';
    manualBox.replaceChildren(node('p','正在对照队列、货件与正式凭证…',{role:'status'}));
    performance.mark('manual-check-request');
    try {
      const queueData=await api('/api/queue',{signal:controller.signal});
      if (ended) return;
      const byBarcode=new Map(queueData.rows.map(row=>[row.barcode,row]));
      const numbers=new Set();
      if (record.receipt?.number) numbers.add(record.receipt.number);
      if (record.conflict?.detail?.changes) {
        for (const change of record.conflict.detail.changes) if (change.lastReceipt) numbers.add(change.lastReceipt);
      }
      for (const annotation of Object.values(record.annotations)) if (annotation.receipt) numbers.add(annotation.receipt);
      const vouchers=new Map();
      for (const number of numbers) {
        try {
          const voucher=await api('/api/custody/'+encodeURIComponent(number),{signal:controller.signal});
          vouchers.set(number,voucher);
        } catch (error) {
          if (error.name!=='AbortError') { /* 凭证暂时读不到时在结论中体现 */ }
        }
        if (ended) return;
      }
      const groupLines=record.group?.lines ?? record.conflict?.detail?.draft?.lines ?? lines;
      const names=stationNames();
      const changeByBarcode=new Map((record.conflict?.detail?.changes ?? []).map(item=>[item.barcode,item]));
      const rows=[];
      const problems=[];
      for (const line of groupLines) {
        const queueRow=byBarcode.get(line.barcode);
        const annotation=record.annotations[line.barcode] ?? {};
        let voucherHit=null;
        for (const [number,voucher] of vouchers) {
          const event=voucher.events?.find(item=>item.barcode===line.barcode);
          if (event) { voucherHit={number,event}; break; }
        }
        const current=queueRow
          ? phaseLabel[queueRow.phase]+' · '+(names.get(queueRow.pending) ?? queueRow.pending)
          : '队列中查无此标签';
        let conclusion;
        if (record.phase===PHASES.DONE && record.receipt) {
          const expected=vouchers.get(record.receipt.number)?.events?.find(item=>item.barcode===line.barcode);
          if (queueRow && expected && queueRow.phase===expected.after.phase &&
              voucherHit?.number===record.receipt.number) {
            conclusion='一致：服务货态与原回执 '+record.receipt.number+' 相同';
          } else {
            conclusion='不一致：队列或回执与本机记录不符';
            problems.push(line.barcode);
          }
        } else if (record.phase===PHASES.CONFLICT) {
          const change=changeByBarcode.get(line.barcode);
          if (annotation.tone==='affected') {
            const receipt=change?.lastReceipt ?? annotation.receipt;
            const ok=queueRow?.phase==='airborne' && voucherHit?.number===receipt &&
              voucherHit.event.after.phase===queueRow.phase;
            conclusion=ok
              ? '核对一致：该票已由其他班组凭证 '+receipt+' 办理（'+phaseLabel[queueRow.phase]+'），本组确未成功'
              : '需进一步核对：服务状态与变化线索不一致';
            if (!ok) problems.push(line.barcode);
          } else {
            const ok=queueRow?.phase===(change?.phase ?? 'waiting') && !voucherHit;
            conclusion=ok
              ? '核对一致：该票仍为'+phaseLabel[queueRow?.phase ?? 'waiting']+'，本组未保存、也未被自动交接'
              : '需进一步核对：该票已出现凭证线索，请人工确认';
            if (!ok) problems.push(line.barcode);
          }
        } else {
          conclusion='当前草稿尚未确认，服务状态：'+current;
        }
        const receiptCell=node('td');
        if (voucherHit) {
          receiptCell.append(node('a',voucherHit.number,{href:'/api/custody/'+voucherHit.number+'.csv',download:''}));
        } else receiptCell.textContent='无正式凭证';
        rows.push([line.barcode,actionLabel[line.action],node('td',current),receiptCell,node('td',conclusion)]);
      }
      const ok=problems.length===0 && groupLines.length>0;
      manualBox.dataset.ok=String(ok);
      manualBox.replaceChildren(
        node('h3','人工核查结果',{id:'manual-check-title'}),
        node('p',(ok?'核查通过：':'核查发现差异：')+'共 '+groupLines.length+' 票，队列台账版本 '+queueData.revision+
          '，对照凭证 '+vouchers.size+' 份。',{id:'manual-check-summary'}),
        listTable(['标签','原动作','队列实际货态/责任方','服务凭证','核对结论'],rows),
        node('p',ok?'队列与已完成凭证均与服务实际状态一致。':'存在差异票，请按上表继续人工处理。',
          {class:ok?'check-ok':'check-bad',role:'status'}));
      performance.mark(MANUAL_READY);
    } catch (error) {
      manualBox.dataset.ok='false';
      manualBox.replaceChildren(node('p','人工核对失败：'+error.message,{role:'alert'}));
    } finally {
      manualBusy=false;
      renderBanner();
    }
  }

  function onOnline() {
    performance.mark(RECOVERY_DETECTED);
    void reconcile();
  }
  function onOffline() { renderBanner(); }
  function onVisibility() {
    if (document.visibilityState==='visible') void reconcile();
  }
  function onFocus() { void reconcile(); }

  host.replaceChildren(stateBar,holder,label('货件扫码',barcode),label('动作',action),
    label('暂停原因',reason),add,selection,preview,confirm,feedback,panel,conflictBox,verifyBar,manualBox);
  station.addEventListener('change',edit);
  clock.addEventListener('input',edit);
  action.addEventListener('change',buttons);
  barcode.addEventListener('keydown',event=>{if (event.key==='Enter') addItem();});
  window.addEventListener('online',onOnline);
  window.addEventListener('offline',onOffline);
  window.addEventListener('focus',onFocus);
  document.addEventListener('visibilitychange',onVisibility);

  async function showPersistedReceipt() {
    const number=record.receipt?.number;
    if (!number) return;
    const placeholder=node('section','',{id:'completed','data-receipt':number});
    placeholder.append(node('h3','交接已保存 · '+number),
      node('p','本机保留了该凭证线索，正在从服务读取原回执…',{class:'muted'}));
    panel.replaceChildren(placeholder);
    try {
      const view=await api('/api/custody/'+encodeURIComponent(number),{signal:controller.signal});
      if (ended) return;
      panel.replaceChildren(receiptSection(view,{recovered:record.receipt.repeated}));
    } catch (error) {
      if (ended) return;
      placeholder.replaceChildren(node('h3','交接已保存 · '+number),
        node('p','暂时读不到凭证明细：'+error.message+'，恢复网络后可在“交接凭证”中查看。',{role:'alert'}),
        node('a','下载凭证 CSV',{href:'/api/custody/'+number+'.csv',download:'',id:'download'}));
    }
  }

  if (record.phase===PHASES.UNKNOWN) {
    feedback.textContent='检测到“已发送但结果不明”的草稿；'+(navigator.onLine?'正在按原确认编号核对':'网络恢复后将自动核对');
    if (navigator.onLine) {
      performance.mark(RECOVERY_DETECTED);
      void reconcile();
    }
  } else if (record.phase===PHASES.READY) {
    feedback.textContent='已恢复上次核对请求，可按原编号确认；若确认曾发出，请点“立即按原编号核对”';
  } else if (record.phase===PHASES.DONE && record.receipt) {
    feedback.textContent='本机保留的已确认凭证：'+record.receipt.number;
    void showPersistedReceipt();
  } else if (record.phase===PHASES.CONFLICT && record.conflict?.detail) {
    handleConflict(record.conflict.detail);
  } else {
    feedback.textContent='请扫描货件并核对';
  }
  render();
  return ()=>{
    ended=true;
    controller.abort();
    window.removeEventListener('online',onOnline);
    window.removeEventListener('offline',onOffline);
    window.removeEventListener('focus',onFocus);
    document.removeEventListener('visibilitychange',onVisibility);
  };
}export{openScans};