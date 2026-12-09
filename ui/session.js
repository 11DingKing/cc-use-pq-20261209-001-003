// 值班组扫码草稿的本机会话模型。
// 断线时保留原组（站点、业务分钟、全部扫码行）与原确认编号；
// 状态只在拿到服务端明确结论或传输失败时迁移，绝不凭猜测把整组拆成单独交接。

export const SESSION_KEY = 'cargo-handoff-session-v2';
export const LEGACY_KEY = 'cargo-handoff-draft-v1';

export const PHASES = Object.freeze({
  DRAFT: 'draft',       // 已扫码，尚未形成可确认的核对请求
  READY: 'ready',       // 预览通过，持有 proof 与 requestId，但确认尚未发出
  UNKNOWN: 'unknown',   // 确认已发出，未收到可判定的响应（断线/超时/响应丢失）
  CONFLICT: 'conflict', // 服务端明确返回 409：旧稿货态已变化，需人工核对
  DONE: 'done',         // 已拿到正式凭证（含同编号重试找回的原回执）
});

// 界面三大类 + 冲突待核：data-state 取值。
export const VIEW_STATES = Object.freeze({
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

export function memoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: key => void map.delete(key),
  };
}

// 优先 localStorage（关面板、甚至误刷新后仍在），其次 sessionStorage，最后内存。
export function resolveStorage(global = globalThis) {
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

export function isValidRecord(raw) {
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

export function loadSession(storage) {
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

export function saveSession(storage, record) {
  try {
    record.updatedAt = Date.now();
    storage.setItem(SESSION_KEY, JSON.stringify(record));
    return true;
  } catch {
    // 存储被禁用或配额满时，当前面板内的状态机仍可工作。
    return false;
  }
}

export function clearSession(storage) {
  try { storage.removeItem(SESSION_KEY); } catch { /* 忽略 */ }
}

export function newRecord({station = 'cgo', at = 60, lines = []} = {}) {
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
export function migrateLegacy(storage) {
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

// 操作员改动草稿（站点、时刻、增删行）：旧核对结论与冲突标注作废，回到未发送。
export function markDraftEdited(record, patch) {
  if (patch.station !== undefined) record.station = patch.station;
  if (patch.at !== undefined) record.at = patch.at;
  if (patch.lines !== undefined) record.lines = patch.lines.map(line => ({...line}));
  record.phase = PHASES.DRAFT;
  record.command = null;
  record.flight = null;
  record.conflict = null;
  record.annotations = {};
  return record;
}

export function markReady(record, command) {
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
export function markUnknown(record) {
  if (!record.command) return record;
  record.phase = PHASES.UNKNOWN;
  record.flight = {
    requestId: record.command.requestId,
    attempts: (record.flight?.attempts ?? 0) + 1,
    since: Date.now(),
  };
  return record;
}

export function annotationsFromReport(report) {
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

export function markConfirmed(record, report) {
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
export function annotationsFromConflict(detail) {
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

export function markConflict(record, detail) {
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

export function bannerFor(record, stationLabels = new Map()) {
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

export function isTransportFailure(error) {
  if (!error) return false;
  // dom.api 的业务错误带数字 status 与字符串 code；DOMException 也有数字 code（如 AbortError=20），不能据此排除。
  if (error.status || typeof error.code === 'string') return false;
  return error.name === 'TypeError' || error.name === 'AbortError' ||
    /failed to fetch|networkerror|load failed|the operation was aborted/i.test(error.message ?? '');
}
