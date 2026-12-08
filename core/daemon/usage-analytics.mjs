/** Read-only calendar day & per-request rollups of conversation usage. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToDaemon } from 'node:timers/promises';
import { extractStepStartMs, parseGenMetadataRow, parseProto } from './protobuf.mjs';

export const CACHE_SCHEMA_VERSION = 6;
export const REQUEST_RETENTION_DAYS = 182;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_FIELDS = ['inTok', 'cacheRead', 'cacheWrite', 'outTok'];
const MODEL_FIELDS = [...TOKEN_FIELDS, 'thinkTok', 'respTok', 'totalTok', 'effectiveTok', 'calls', 'durSec', 'errCount'];
const EFFORT_FIELDS = ['calls', 'totalTok', 'effectiveTok', 'inTok', 'cacheRead', 'outTok', 'durSec'];
const SUM_FIELDS = [...MODEL_FIELDS, 'ttftSum', 'ttftCount', 'streamSum', 'streamOutTok'];
const STEP_FIELDS = ['userTurns', 'toolCalls', 'compactions', 'errorSteps', 'modelSteps'];
const DETAIL_FIELDS = [...TOKEN_FIELDS, 'thinkTok', 'calls', 'durSec', 'streamSum', 'streamOutTok'];
const STEP_NAMES = { 14: 'userTurns', 15: 'modelSteps', 17: 'errorSteps', 23: 'compactions', 101: 'toolCalls', 132: 'toolCalls' };
const SLOW_REQ_SEC = 15;
const SSH_BATCH_SIZE = 16;

const dict = () => Object.create(null);
const zeros = fields => Object.fromEntries(fields.map(field => [field, 0]));
const percent = (part, whole) => whole > 0 ? 100 * part / whole : 0;
const blankTotals = () => ({ ...zeros(SUM_FIELDS), maxCtxSeen: 0, maxCtxLimit: 0 });
const blankDay = () => ({ ...blankTotals(), ...zeros(STEP_FIELDS), byModel: dict(), byEffort: dict() });
const scanStats = () => ({ totalDbs: 0, parsedDbs: 0, cachedDbs: 0, failedDbs: 0, scanMs: 0 });
const decodeHex = hex => Buffer.from(hex ?? '', 'hex');

export function formatLocalDayKey(ms) {
  const d = new Date(ms);
  return [String(d.getFullYear()).padStart(4, '0'), String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0')].join('-');
}

function baseModelName(model) {
  return String(model || 'Unknown')
    .replace(/\s*\((?:Extra High|XHigh|High|Medium|Low|Minimal)\)\s*$/i, '')
    .trim() || 'Unknown';
}

function sanitizeErrorMsg(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s
    .replace(/file:\/\/[^\s"'`<>)]+/gi, '<path>')
    .replace(/(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp|private|opt|etc)\/)[^\s"'`<>),;:]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function localDayStartMs(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
}

function localDayEndMs(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
}

function addFields(target, source, fields) {
  for (const field of fields) target[field] += source[field] || 0;
}

function addTotals(target, source) {
  addFields(target, source, SUM_FIELDS);
  // Preserve the matching context limit from the call with the highest occupancy.
  const peak = percent(source.maxCtxSeen, source.maxCtxLimit);
  const current = percent(target.maxCtxSeen, target.maxCtxLimit);
  if (peak > current || (peak === current && source.maxCtxSeen > target.maxCtxSeen)) {
    target.maxCtxSeen = source.maxCtxSeen;
    target.maxCtxLimit = source.maxCtxLimit;
  }
}

function addSeries(target, key, source, fields) {
  if (!Object.hasOwn(target, key)) target[key] = zeros(fields);
  addFields(target[key], source, fields);
}

function addDay(target, day) {
  addTotals(target, day);
  addFields(target, day, STEP_FIELDS);
  for (const [key, data] of Object.entries(day.byModel)) addSeries(target.byModel, key, data, MODEL_FIELDS);
  for (const [key, data] of Object.entries(day.byEffort)) addSeries(target.byEffort, key, data, EFFORT_FIELDS);
}

function timestampAt(steps, idx, fallback) {
  if (!steps.length) return fallback;
  let low = 0;
  let high = steps.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (steps[mid][0] <= idx) low = mid + 1;
    else high = mid;
  }
  return steps[Math.max(0, low - 1)][1];
}

function stringField(proto, key) {
  const value = proto.get(key);
  return value instanceof Uint8Array ? Buffer.from(value).toString('utf8').trim() : '';
}

function foreignParentCutoff(refs, selfId, presentIds) {
  return refs.reduce((cutoff, ref) => ref.refCascadeId !== selfId && presentIds.has(ref.refCascadeId)
    ? Math.max(cutoff, ref.forkStepIdx) : cutoff, -1);
}

function firstUserTitle(db, cutoff) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'step_payload'").get()) return '';
  const rows = db.prepare('SELECT step_payload FROM steps WHERE step_type = 14 AND idx > ? ORDER BY idx').iterate(cutoff);
  for (const { step_payload } of rows) {
    // User input lives in field 19. Other payload fields contain IDs, attachments and system context.
    const user = parseProto(parseProto(step_payload || []).get(19) || []);
    const text = stringField(user, 2) || stringField(parseProto(user.get(3) || []), 1);
    const line = text.split(/\r?\n/, 1)[0].trim();
    if (!line || UUID.test(line) || /^\$(?:uuid\b|[0-9a-f]{8}-)/i.test(line) ||
        /^(?:<identity\b|<context_summary\b|<system[_-]|[~/]|[a-z]:[\\/]|file:\/\/|\.{1,2}\/)/i.test(line) ||
        /[\x00-\x1f\ufffd]/.test(line)) continue;
    return [...line].slice(0, 80).join('');
  }
  return '';
}

function readLocalRollup(db, sig, mtimeMs, selfId, presentIds, retentionCutoffMs) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const trajectoryType = tables.has('trajectory_meta')
    ? db.prepare('SELECT trajectory_type FROM trajectory_meta LIMIT 1').get()?.trajectory_type ?? 4 : 4;
  const metadata = tables.has('trajectory_metadata_blob')
    ? db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get()?.data : null;
  const parentRefs = tables.has('parent_references')
    ? db.prepare('SELECT data FROM parent_references ORDER BY rowid').all().map(row => row.data) : [];
  const steps = db.prepare('SELECT idx, step_type, metadata FROM steps WHERE step_type IN (14, 15, 17, 23, 101, 132) AND idx > ? ORDER BY idx');
  const generations = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx');
  return readRollup({
    trajectoryType,
    metadata,
    referenceBlobs: parentRefs,
    stepsAfter: function* (cutoff) {
      for (const { idx, step_type, metadata } of steps.iterate(cutoff)) {
        yield [idx, step_type, extractStepStartMs(metadata)];
      }
    },
    generations: generations.iterate(),
    titleAfter: cutoff => firstUserTitle(db, cutoff)
  }, sig, mtimeMs, selfId, presentIds, retentionCutoffMs);
}

function readRemoteRollup(snapshot, sig, mtimeMs, selfId, presentIds, retentionCutoffMs) {
  return readRollup({
    trajectoryType: snapshot.trajectoryType,
    metadata: decodeHex(snapshot.metadata),
    referenceBlobs: snapshot.parentRefs.map(decodeHex),
    stepsAfter: function* (cutoff) {
      for (const [idx, kind, meta] of snapshot.steps) {
        if (idx > cutoff) yield [idx, kind, extractStepStartMs(decodeHex(meta))];
      }
    },
    generations: (function* () {
      for (const [idx, data] of snapshot.generations) yield { idx, data: decodeHex(data) };
    })(),
    titleAfter: () => ''
  }, sig, mtimeMs, selfId, presentIds, retentionCutoffMs);
}

function readRollup({ trajectoryType, metadata, referenceBlobs, stepsAfter, generations, titleAfter },
  sig, mtimeMs, selfId, presentIds, retentionCutoffMs) {
  const proto = parseProto(metadata || []);
  const ts = parseProto(proto.get(2) || []);
  const createdMs = ts.get(1) > 0 ? ts.get(1) * 1000 + Math.floor((ts.get(2) || 0) / 1e6) : mtimeMs;
  const parentRefs = [];
  for (const data of referenceBlobs) {
    const ref = parseProto(data || []);
    const refCascadeId = stringField(ref, 6).toLowerCase();
    // Protobuf omits scalar zero, which is a valid fork at the first step.
    const forkStepIdx = ref.get(2) ?? 0;
    if (UUID.test(refCascadeId) && Number.isSafeInteger(forkStepIdx) && forkStepIdx >= 0)
      parentRefs.push({ refCascadeId, forkStepIdx });
  }
  const dedupCutoffStepIdx = foreignParentCutoff(parentRefs, selfId, presentIds);
  const rootCascadeId = stringField(proto, 6).toLowerCase();
  const fallbackTitle = trajectoryType === 4 && (!rootCascadeId || rootCascadeId === selfId)
    ? titleAfter(dedupCutoffStepIdx) : '';
  const identity = { sig, trajectoryType, createdMs, projectId: stringField(proto, 18),
    parentCascadeId: stringField(proto, 5).toLowerCase(), rootCascadeId, subagentKind: proto.get(17) || 0,
    parentRefs, dedupCutoffStepIdx, fallbackTitle };
  const totals = blankTotals();
  const daily = dict();
  const byModel = dict();
  const byEffort = dict();
  const counts = zeros(STEP_FIELDS);
  const requests = [];
  let lastActiveMs = 0;
  const stepTimes = [];
  const steps = [...stepsAfter(dedupCutoffStepIdx)];
  for (const [idx, kind, ms] of steps) {
    if (kind === 15 && ms > 0) stepTimes.push([idx, ms]);
    counts[STEP_NAMES[kind]]++;
  }
  function dayAt(ms) {
    lastActiveMs = Math.max(lastActiveMs, ms);
    const day = daily[formatLocalDayKey(ms)] ??= blankDay();
    day.lastActiveMs = Math.max(day.lastActiveMs || 0, ms);
    return day;
  }
  for (const row of generations) {
    const p = parseGenMetadataRow(row);
    if (p.maxStepIdx >= 0 && p.maxStepIdx <= dedupCutoffStepIdx) continue;
    if (!p.ctx && !p.outTok && !p.totDur) continue;
    const ms = timestampAt(stepTimes, p.maxStepIdx, createdMs);
    const dayKey = formatLocalDayKey(ms);
    const day = dayAt(ms);
    const model = p.modelName || 'Unknown';
    const tag = model.match(/\((Extra High|XHigh|High|Medium|Low|Minimal)\)\s*$/i)?.[1]?.toLowerCase();
    const effort = tag === 'extra high' ? 'xhigh' : tag || 'standard';
    const validStream = p.stream >= 0.5 && p.outTok > 0 && p.outTok / p.stream <= 1000;
    const data = { ...p, calls: 1, totalTok: p.ctx + p.outTok, effectiveTok: p.inTok + p.cacheWrite + p.outTok,
      durSec: p.totDur, errCount: Number(Boolean(p.errMsg || p.errCode)), ttftSum: p.ttft, ttftCount: Number(p.ttft > 0),
      streamSum: validStream ? p.stream : 0, streamOutTok: validStream ? p.outTok : 0, maxCtxSeen: p.ctx, maxCtxLimit: p.maxCtx };
    addTotals(totals, data);
    addTotals(day, data);
    for (const group of [byModel, day.byModel]) addSeries(group, model, data, MODEL_FIELDS);
    for (const group of [byEffort, day.byEffort]) addSeries(group, effort, data, EFFORT_FIELDS);
    if (ms >= retentionCutoffMs) {
      const reqItem = {
        ms,
        idx: p.idx,
        step: p.maxStepIdx,
        model,
        effort,
        inTok: p.inTok,
        cacheRead: p.cacheRead,
        outTok: p.outTok,
        respTok: p.respTok,
        maxCtx: p.maxCtx,
        ttft: Math.round(p.ttft * 100) / 100,
        stream: Math.round(p.stream * 100) / 100
      };
      if (p.cacheWrite) reqItem.cacheWrite = p.cacheWrite;
      if (p.thinkTok) reqItem.thinkTok = p.thinkTok;
      if (validStream) reqItem.tps = Math.round((p.outTok / p.stream) * 10) / 10;
      if (p.errCode) reqItem.errCode = p.errCode;
      const safeErr = sanitizeErrorMsg(p.errMsg);
      if (safeErr) reqItem.errMsg = safeErr;
      requests.push(reqItem);
    }
  }
  // Attribute each step to its timestamp, falling back to nearby model activity.
  for (const [idx, kind, ms] of steps) {
    dayAt(ms || timestampAt(stepTimes, idx, createdMs))[STEP_NAMES[kind]]++;
  }
  if (!lastActiveMs) return { ...identity, empty: true, lastActiveMs: createdMs };
  return { ...identity, lastActiveMs, ...counts, totals, byModel, byEffort, daily, requests };
}

function calendarWindow(nowMs, days, offsetDays) {
  const end = new Date(nowMs);
  end.setHours(12, 0, 0, 0);
  end.setDate(end.getDate() - offsetDays - days + 1);
  const dayKeys = [];
  for (let i = 0; i < days; i++) {
    dayKeys.push(formatLocalDayKey(end));
    end.setDate(end.getDate() + 1);
  }
  return { days, offsetDays, startDay: dayKeys[0], endDay: dayKeys.at(-1), dayKeys };
}

function dayKeysBetween(startMs, endMs) {
  const start = new Date(startMs);
  start.setHours(12, 0, 0, 0);
  const end = new Date(endMs);
  end.setHours(12, 0, 0, 0);
  const keys = [];
  while (start.getTime() <= end.getTime() && keys.length < 400) {
    keys.push(formatLocalDayKey(start));
    start.setDate(start.getDate() + 1);
  }
  return keys.length ? keys : [formatLocalDayKey(endMs)];
}

function resolveRangeWindow(nowMs, opts) {
  const rawRange = String(opts.range || '').trim().toLowerCase();
  const validRanges = new Set(['today', 'week', 'month', '24h', '7d', '30d', '90d']);
  if (!validRanges.has(rawRange)) {
    const days = [7, 30, 90].includes(opts.days) ? opts.days : 7;
    const offsetDays = Number.isSafeInteger(opts.offsetDays) && opts.offsetDays >= 0 ? Math.min(opts.offsetDays, 700000) : 0;
    const window = calendarWindow(nowMs, days, offsetDays);
    const previous = calendarWindow(nowMs, days, offsetDays + days);
    return {
      range: days + 'd',
      explicitRange: false,
      isHourly: false,
      startMs: localDayStartMs(window.startDay),
      endMs: offsetDays > 0 ? localDayEndMs(window.endDay) : nowMs,
      prevStartMs: localDayStartMs(previous.startDay),
      prevEndMs: localDayEndMs(previous.endDay),
      window,
      previous
    };
  }
  const now = new Date(nowMs);
  let startMs, endMs = nowMs, prevStartMs, prevEndMs, isHourly = false;
  if (rawRange === 'today') {
    isHourly = true;
    startMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 0, 0, 0, 0);
    prevStartMs = yest.getTime();
    prevEndMs = startMs - 1;
  } else if (rawRange === '24h') {
    isHourly = true;
    startMs = nowMs - 24 * 3600000;
    prevStartMs = startMs - 24 * 3600000;
    prevEndMs = startMs - 1;
  } else if (rawRange === 'week') {
    const dow = (now.getDay() + 6) % 7; // Mon = 0
    startMs = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow, 0, 0, 0, 0).getTime();
    const span = Math.max(1, endMs - startMs);
    prevStartMs = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow - 7, 0, 0, 0, 0).getTime();
    prevEndMs = prevStartMs + span;
  } else if (rawRange === 'month') {
    startMs = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0).getTime();
    const prevMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
    prevStartMs = prevMonthStart.getTime();
    prevEndMs = startMs - 1;
  } else {
    const days = rawRange === '90d' ? 90 : rawRange === '30d' ? 30 : 7;
    const window = calendarWindow(nowMs, days, 0);
    const previous = calendarWindow(nowMs, days, days);
    return {
      range: rawRange,
      explicitRange: true,
      isHourly: false,
      startMs: localDayStartMs(window.startDay),
      endMs: nowMs,
      prevStartMs: localDayStartMs(previous.startDay),
      prevEndMs: localDayEndMs(previous.endDay),
      window,
      previous
    };
  }
  const dayKeys = dayKeysBetween(startMs, endMs);
  const prevKeys = dayKeysBetween(prevStartMs, prevEndMs);
  return {
    range: rawRange,
    explicitRange: true,
    isHourly,
    startMs,
    endMs,
    prevStartMs,
    prevEndMs,
    window: { days: dayKeys.length, offsetDays: 0, startDay: dayKeys[0], endDay: dayKeys.at(-1), dayKeys },
    previous: { days: prevKeys.length, offsetDays: dayKeys.length, startDay: prevKeys[0], endDay: prevKeys.at(-1), dayKeys: prevKeys }
  };
}

function derived(t) {
  return { cacheHitRate: percent(t.cacheRead, t.inTok + t.cacheWrite + t.cacheRead),
    avgTps: t.streamSum > 0 ? t.streamOutTok / t.streamSum : (t.durSec > 0 ? t.outTok / t.durSec : 0),
    avgTtftSec: t.ttftCount ? t.ttftSum / t.ttftCount : 0,
    peakCtxPct: percent(t.maxCtxSeen, t.maxCtxLimit), peakCtxTokens: t.maxCtxSeen, peakCtxLimit: t.maxCtxLimit };
}

function historyBreakdown(day, projectId, breakdown, metric) {
  if (breakdown === 'project') return [[projectId || 'Unknown', day[metric]]];
  if (breakdown === 'tokenType') {
    // Calls and time belong to the whole request. They cannot be split by token type.
    if (metric === 'calls' || metric === 'durSec') return [[metric, day[metric]]];
    return TOKEN_FIELDS.filter(k => metric !== 'effectiveTok' || k !== 'cacheRead').map(k => [k, day[k]]);
  }
  return Object.entries(breakdown === 'effort' ? day.byEffort : day.byModel).map(([key, data]) => [key, data[metric]]);
}

// Type-4 forks own their post-fork activity. Only internal snapshots follow a fork reference.
function topLevelOwner(id, entries) {
  const visited = new Set();
  while (!visited.has(id)) {
    visited.add(id);
    const entry = entries.get(id);
    if (!entry) return null;
    const root = entry.rootCascadeId;
    if (root && root !== id && entries.has(root)) {
      id = root;
    } else if (entry.trajectoryType === 22) {
      const parent = entry.parentRefs?.findLast(ref => ref.refCascadeId !== id && entries.has(ref.refCascadeId));
      if (!parent) return null;
      id = parent.refCascadeId;
    } else {
      return (!entry.trajectoryType || entry.trajectoryType === 4) && (!root || root === id) ? id : null;
    }
  }
  return null;
}

function hasActivity(day) {
  return day.calls > 0 || STEP_FIELDS.some(field => day[field] > 0);
}

function rankDistribution(map, totalTok, totalCalls, maxItems = 4) {
  const entries = [...map.entries()].sort((a, b) => b[1].tok - a[1].tok || b[1].calls - a[1].calls || a[0].localeCompare(b[0]));
  if (entries.length > maxItems + 1) {
    const otherIdx = entries.findIndex(([k]) => k === 'Other');
    const existingOther = otherIdx >= 0 ? entries.splice(otherIdx, 1) : [];
    const tail = entries.splice(maxItems).concat(existingOther);
    let tok = 0, calls = 0;
    for (const [, v] of tail) { tok += v.tok; calls += v.calls; }
    entries.push(['Other', { tok, calls }]);
  }
  return entries.map(([key, v]) => ({
    key,
    label: key,
    totalTok: v.tok,
    calls: v.calls,
    shareTok: percent(v.tok, totalTok),
    shareCalls: percent(v.calls, totalCalls)
  }));
}

function requestTotalsPayload(req) {
  const inTok = req.inTok || 0;
  const cacheRead = req.cacheRead || 0;
  const cacheWrite = req.cacheWrite || 0;
  const outTok = req.outTok || 0;
  const thinkTok = req.thinkTok || 0;
  const respTok = req.respTok || 0;
  const ctx = inTok + cacheWrite + cacheRead;
  const durSec = (req.ttft || 0) + (req.stream || 0);
  const validStream = (req.tps || 0) > 0 && (req.stream || 0) >= 0.5 && outTok > 0;
  return {
    inTok,
    cacheRead,
    cacheWrite,
    outTok,
    thinkTok,
    respTok,
    totalTok: ctx + outTok,
    effectiveTok: inTok + cacheWrite + outTok,
    calls: 1,
    durSec,
    errCount: Number(Boolean(req.errMsg || req.errCode)),
    ttftSum: req.ttft || 0,
    ttftCount: Number((req.ttft || 0) > 0),
    streamSum: validStream ? req.stream : 0,
    streamOutTok: validStream ? outTok : 0,
    maxCtxSeen: ctx,
    maxCtxLimit: req.maxCtx || 0
  };
}

function summarize(entries, opts, sqliteAvailable, scanStats) {
  const nowMs = Number.isFinite(opts.nowMs) && !Number.isNaN(new Date(opts.nowMs).getTime()) ? opts.nowMs : Date.now();
  const rw = resolveRangeWindow(nowMs, opts);
  const { window, previous, range, isHourly, startMs, endMs, prevStartMs, prevEndMs } = rw;
  const metric = ['effectiveTok', 'calls', 'durSec'].includes(opts.metric) ? opts.metric : 'totalTok';
  const filters = {
    model: String(opts.filters?.model || '').trim(),
    project: String(opts.filters?.project || '').trim(),
    effort: String(opts.filters?.effort || '').trim(),
    source: String(opts.filters?.source || '').trim()
  };
  const hasFilters = Boolean(filters.model || filters.project || filters.effort || filters.source);
  const useRequestAggregation = rw.explicitRange || hasFilters;
  const selectedDay = opts.selectedDay && /^\d{4}-\d{2}-\d{2}$/.test(opts.selectedDay) ? opts.selectedDay : null;
  const selectedInWindow = selectedDay && window.dayKeys.includes(selectedDay) ? selectedDay : null;

  const totals = blankDay();
  const prev = blankTotals();
  const buckets = new Map(window.dayKeys.map(date => [date, { date, total: 0, breakdown: dict(),
    detail: { ...zeros(DETAIL_FIELDS), chats: 0 } }]));
  const seriesTotals = dict();
  const byId = new Map(entries);
  const chats = new Map();
  const activeOwners = new Set();
  const dailyOwners = new Map(window.dayKeys.map(date => [date, new Set()]));
  let activeSubagents = 0;
  let chatDenominator = 0;

  // V7 observability accumulators
  const hourlyHeatmap = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ tok: 0, calls: 0 })));
  const calWindow = calendarWindow(nowMs, 182, 0);
  const calMap = new Map(calWindow.dayKeys.map(date => [date, { date, tok: 0, calls: 0 }]));
  const filterModels = new Map();
  const filterProjects = new Map();
  const filterEfforts = new Map();
  const distModel = new Map();
  const distProject = new Map();
  const distEffort = new Map();
  const distSource = new Map([['main', { tok: 0, calls: 0 }], ['subagent', { tok: 0, calls: 0 }]]);
  const scopedLogs = [];
  const filteredActiveOwners = new Set();
  const filteredSubagents = new Set();

  // Hourly trend buckets (24 slots for 'today' or rolling '24h')
  const hourBuckets = [];
  const hourBucketIndex = new Map();
  if (isHourly) {
    const baseHour = new Date(startMs);
    baseHour.setMinutes(0, 0, 0);
    for (let i = 0; i < 24; i++) {
      const slotMs = baseHour.getTime() + i * 3600000;
      const d = new Date(slotMs);
      const label = String(d.getHours()).padStart(2, '0') + ':00';
      const slotKey = formatLocalDayKey(slotMs) + 'T' + String(d.getHours()).padStart(2, '0');
      hourBucketIndex.set(slotKey, i);
      hourBuckets.push({
        key: slotKey,
        hour: d.getHours(),
        label,
        inTok: 0,
        cacheRead: 0,
        cacheWrite: 0,
        outTok: 0,
        totalTok: 0,
        calls: 0,
        durSec: 0,
        streamSum: 0,
        streamOutTok: 0,
        cacheHitRate: 0,
        avgTps: 0
      });
    }
  }

  function addMapStat(map, key, tok, calls) {
    let cur = map.get(key);
    if (!cur) { cur = { tok: 0, calls: 0 }; map.set(key, cur); }
    cur.tok += tok;
    cur.calls += calls;
  }

  const baseModelCache = new Map();
  const resolveBaseModel = (m) => {
    let b = baseModelCache.get(m);
    if (b === undefined) { b = baseModelName(m); baseModelCache.set(m, b); }
    return b;
  };

  function matchesFilters(req, reqBaseModel, projectId, isSubagent) {
    if (filters.model && reqBaseModel !== filters.model && req.model !== filters.model) return false;
    if (filters.project && projectId !== filters.project) return false;
    if (filters.effort && req.effort !== filters.effort) return false;
    if (filters.source === 'main' && isSubagent) return false;
    if (filters.source === 'subagent' && !isSubagent) return false;
    return true;
  }

  for (const [id, entry] of entries) {
    if (entry.empty) continue;
    const ownerId = topLevelOwner(id, byId);
    const owner = byId.get(ownerId);
    const isSubagent = entry.trajectoryType !== 22 && Boolean(ownerId && ownerId !== id);
    const projectId = entry.projectId || owner?.projectId || 'Unassigned';
    const fallbackTitle = owner?.fallbackTitle || entry.fallbackTitle || '';

    // Legacy daily rollup path (exact preservation when not using range/filters)
    if (!useRequestAggregation) {
      const scoped = blankDay();
      let lastActiveMs = 0;
      let active = false;
      for (const [date, day] of Object.entries(entry.daily)) {
        const bucket = buckets.get(date);
        if (bucket) {
          addTotals(totals, day);
          addFields(totals, day, STEP_FIELDS);
          if (hasActivity(day) && (entry.trajectoryType !== 22 || entry.totals.calls)) {
            active = true;
            if (ownerId) dailyOwners.get(date).add(ownerId);
          }
          bucket.total += day[metric];
          addFields(bucket.detail, day, DETAIL_FIELDS);
          for (const [key, value] of historyBreakdown(day, entry.projectId || owner?.projectId, opts.breakdown, metric)) {
            if (!value) continue;
            bucket.breakdown[key] = (bucket.breakdown[key] || 0) + value;
            seriesTotals[key] = (seriesTotals[key] || 0) + value;
          }
        } else if (date >= previous.startDay && date <= previous.endDay) addTotals(prev, day);
        if (selectedInWindow ? selectedInWindow === date : (opts.chatScope === 'all' || bucket)) {
          addDay(scoped, day);
          lastActiveMs = Math.max(lastActiveMs, day.lastActiveMs || entry.lastActiveMs);
        }
      }
      if (active && ownerId) {
        activeOwners.add(ownerId);
        if (isSubagent) activeSubagents++;
      }
      chatDenominator += scoped[metric];
      if (owner && hasActivity(scoped) && (entry.trajectoryType !== 22 || entry.totals.calls)) {
        let chat = chats.get(ownerId);
        if (!chat) {
          chat = { id: ownerId, projectId: owner.projectId, fallbackTitle: owner.fallbackTitle || '',
            createdMs: owner.createdMs, lastActiveMs: 0, subagentCount: 0, subagentTok: 0, ...blankDay() };
          chats.set(ownerId, chat);
        }
        addDay(chat, scoped);
        chat.lastActiveMs = Math.max(chat.lastActiveMs, lastActiveMs);
        if (isSubagent) {
          chat.subagentCount++;
          chat.subagentTok += scoped.totalTok;
        }
      }
    } else {
      // Preserve step counts for unfiltered explicit ranges
      if (!hasFilters) {
        for (const [date, day] of Object.entries(entry.daily)) {
          if (buckets.has(date)) addFields(totals, day, STEP_FIELDS);
        }
      }
    }

    // Per-request stream for heatmaps, distributions, logs & filtered v7 views
    const reqs = Array.isArray(entry.requests) ? entry.requests : [];
    for (let i = 0; i < reqs.length; i++) {
      const req = reqs[i];
      const reqDay = req.day || formatLocalDayKey(req.ms);
      const reqBaseModel = req.baseModel || resolveBaseModel(req.model);
      const reqTok = (req.inTok || 0) + (req.cacheWrite || 0) + (req.cacheRead || 0) + (req.outTok || 0);
      const inCurrentRange = req.ms >= startMs && req.ms <= endMs;
      const inPrevRange = req.ms >= prevStartMs && req.ms <= prevEndMs;

      if (inCurrentRange) {
        addMapStat(filterModels, reqBaseModel, reqTok, 1);
        addMapStat(filterProjects, projectId, reqTok, 1);
        addMapStat(filterEfforts, req.effort, reqTok, 1);
      }

      if (!matchesFilters(req, reqBaseModel, projectId, isSubagent)) continue;

      const calCell = calMap.get(reqDay);
      if (calCell) {
        calCell.tok += reqTok;
        calCell.calls += 1;
      }

      if (inPrevRange && useRequestAggregation) {
        addTotals(prev, requestTotalsPayload(req));
      }

      if (!inCurrentRange) {
        // If calendar selectedDay lies outside current range, still include its requests in logs
        if (selectedDay && reqDay === selectedDay) {
          scopedLogs.push({ req, reqDay, reqBaseModel, ownerId: ownerId || id, projectId, fallbackTitle, isSubagent });
        }
        continue;
      }

      const dObj = new Date(req.ms);
      const hCell = hourlyHeatmap[dObj.getDay()][dObj.getHours()];
      hCell.tok += reqTok;
      hCell.calls += 1;

      addMapStat(distModel, reqBaseModel, reqTok, 1);
      addMapStat(distProject, projectId, reqTok, 1);
      addMapStat(distEffort, req.effort, reqTok, 1);
      addMapStat(distSource, isSubagent ? 'subagent' : 'main', reqTok, 1);

      const reqPayload = (isHourly || useRequestAggregation) ? requestTotalsPayload(req) : null;
      if (isHourly) {
        const slotKey = reqDay + 'T' + String(dObj.getHours()).padStart(2, '0');
        const hIdx = hourBucketIndex.get(slotKey);
        if (hIdx !== undefined) {
          const hb = hourBuckets[hIdx];
          hb.inTok += req.inTok || 0;
          hb.cacheRead += req.cacheRead || 0;
          hb.cacheWrite += req.cacheWrite || 0;
          hb.outTok += req.outTok || 0;
          hb.totalTok += reqTok;
          hb.calls += 1;
          hb.durSec += reqPayload.durSec;
          hb.streamSum += reqPayload.streamSum;
          hb.streamOutTok += reqPayload.streamOutTok;
        }
      }

      if (useRequestAggregation) {
        const payload = reqPayload;
        addTotals(totals, payload);
        if (ownerId) {
          filteredActiveOwners.add(ownerId);
          if (isSubagent) filteredSubagents.add(id);
        }
        const bucket = buckets.get(reqDay);
        if (bucket) {
          bucket.total += payload[metric];
          addFields(bucket.detail, payload, DETAIL_FIELDS);
          if (ownerId) dailyOwners.get(reqDay).add(ownerId);
          const bKey = opts.breakdown === 'project' ? projectId
            : opts.breakdown === 'effort' ? req.effort
            : req.model;
          bucket.breakdown[bKey] = (bucket.breakdown[bKey] || 0) + payload[metric];
          seriesTotals[bKey] = (seriesTotals[bKey] || 0) + payload[metric];
        }
      }

      if (!selectedDay || reqDay === selectedDay) {
        scopedLogs.push({ req, reqDay, reqBaseModel, ownerId: ownerId || id, projectId, fallbackTitle, isSubagent });
      }
    }
  }

  for (const [date, owners] of dailyOwners) buckets.get(date).detail.chats = owners.size;
  for (const day of buckets.values()) {
    const d = day.detail;
    d.avgTps = d.streamSum > 0 ? d.streamOutTok / d.streamSum : (d.durSec > 0 ? d.outTok / d.durSec : 0);
  }
  for (const hb of hourBuckets) {
    const inp = hb.inTok + hb.cacheWrite + hb.cacheRead;
    hb.cacheHitRate = percent(hb.cacheRead, inp);
    hb.avgTps = hb.streamSum > 0 ? hb.streamOutTok / hb.streamSum : (hb.durSec > 0 ? hb.outTok / hb.durSec : 0);
  }

  const grandTotal = totals[metric];
  const ranked = Object.entries(seriesTotals).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (ranked.length > 8) {
    // A project or model can literally be called Other. Merge it into the tail bucket too.
    const i = ranked.findIndex(([key]) => key === 'Other');
    const existingOther = i >= 0 ? ranked.splice(i, 1) : [];
    const tail = ranked.splice(7).concat(existingOther);
    ranked.push(['Other', tail.reduce((sum, [, value]) => sum + value, 0)]);
    for (const day of buckets.values()) {
      let other = 0;
      for (const [key] of tail) {
        other += day.breakdown[key] || 0;
        delete day.breakdown[key];
      }
      if (other) day.breakdown.Other = other;
    }
  }
  const series = ranked.map(([key, total]) => ({ key, label: key, total, share: percent(total, grandTotal) }));
  const topChats = [...chats.values()].sort((a, b) => b[metric] - a[metric] || b.lastActiveMs - a.lastActiveMs || a.id.localeCompare(b.id))
    .slice(0, 50).map(chat => ({ ...chat, ...derived(chat), sharePct: percent(chat[metric], chatDenominator) }));

  const prevDerived = derived(prev);
  const kpis = {
    ...Object.fromEntries([...MODEL_FIELDS, ...STEP_FIELDS].map(k => [k, totals[k]])),
    ...derived(totals),
    activeChats: useRequestAggregation ? filteredActiveOwners.size : activeOwners.size,
    activeSubagents: useRequestAggregation ? filteredSubagents.size : activeSubagents,
    prevPeriodTotalTok: prev.totalTok,
    prevPeriodEffectiveTok: prev.effectiveTok,
    prevPeriodInTok: prev.inTok,
    prevPeriodOutTok: prev.outTok,
    prevPeriodCacheRead: prev.cacheRead,
    prevPeriodCacheHitRate: prevDerived.cacheHitRate,
    prevPeriodCalls: prev.calls,
    prevPeriodDurSec: prev.durSec
  };

  // Calendar streak statistics
  const calDays = [...calMap.values()];
  let activeDays = 0, maxStreak = 0, runStreak = 0;
  for (const d of calDays) {
    if (d.calls > 0) {
      activeDays++;
      runStreak++;
      if (runStreak > maxStreak) maxStreak = runStreak;
    } else {
      runStreak = 0;
    }
  }
  let currentStreak = 0;
  for (let i = calDays.length - 1; i >= 0; i--) {
    if (calDays[i].calls > 0) currentStreak++;
    else if (i === calDays.length - 1) continue; // Today may still be quiet before first prompt
    else break;
  }

  // Distributions (4 Donut cards)
  const distTotalTok = totals.totalTok;
  const distTotalCalls = totals.calls;
  const thinkingTok = Math.min(totals.thinkTok, totals.outTok);
  const responseTok = Math.max(0, totals.outTok - thinkingTok);
  const tokPartsTotal = totals.cacheRead + totals.cacheWrite + totals.inTok + responseTok + thinkingTok;
  const distributions = {
    model: rankDistribution(distModel, distTotalTok, distTotalCalls, 4),
    project: rankDistribution(distProject, distTotalTok, distTotalCalls, 4),
    effort: rankDistribution(distEffort, distTotalTok, distTotalCalls, 5),
    tokenType: [
      ['cacheRead', totals.cacheRead],
      ['cacheWrite', totals.cacheWrite],
      ['inTok', totals.inTok],
      ['respTok', responseTok],
      ['thinkTok', thinkingTok]
    ].filter(([, v]) => v > 0).map(([key, totalTok]) => ({
      key,
      label: key,
      totalTok,
      calls: 0,
      shareTok: percent(totalTok, tokPartsTotal),
      shareCalls: 0
    })),
    source: rankDistribution(distSource, distTotalTok, distTotalCalls, 2).filter(item => item.calls > 0)
  };

  // Paginated per-request logs
  const logChatId = String(opts.logChatId || '').trim().toLowerCase();
  const logFilter = ['error', 'slow'].includes(opts.logFilter) ? opts.logFilter : 'all';
  const logSearch = String(opts.logSearch || '').trim().toLocaleLowerCase();
  const logChatIds = Array.isArray(opts.logChatIds) ? new Set(opts.logChatIds.map(s => String(s).toLowerCase())) : null;
  let errorCount = 0;
  let slowCount = 0;
  const baseLogs = logChatId ? scopedLogs.filter(item => item.ownerId === logChatId) : scopedLogs;
  for (const item of baseLogs) {
    if (item.req.errCode || item.req.errMsg) errorCount++;
    if ((item.req.ttft + item.req.stream) >= SLOW_REQ_SEC) slowCount++;
  }
  const filteredLogs = baseLogs.filter(({ req, ownerId, projectId, fallbackTitle }) => {
    if (logFilter === 'error' && !req.errCode && !req.errMsg) return false;
    if (logFilter === 'slow' && (req.ttft + req.stream) < SLOW_REQ_SEC) return false;
    if (logSearch) {
      const hitTitle = logChatIds && logChatIds.has(ownerId);
      const hay = (req.model + ' ' + projectId + ' ' + fallbackTitle + ' ' + (req.errMsg || '') + ' ' + (req.errCode || '') + ' ' + ownerId).toLocaleLowerCase();
      if (!hitTitle && !hay.includes(logSearch)) return false;
    }
    return true;
  });
  filteredLogs.sort((a, b) => b.req.ms - a.req.ms || b.req.step - a.req.step || b.req.idx - a.req.idx);
  const pageSize = Math.min(100, Math.max(5, Number(opts.logPageSize) || 20));
  const totalMatched = filteredLogs.length;
  const totalPages = Math.max(1, Math.ceil(totalMatched / pageSize));
  const page = Math.min(totalPages, Math.max(1, Number(opts.logPage) || 1));
  const offset = (page - 1) * pageSize;
  const logItems = filteredLogs.slice(offset, offset + pageSize).map(({ req, reqDay, reqBaseModel, ownerId, projectId, fallbackTitle, isSubagent }) => {
    const inTok = req.inTok || 0;
    const cacheRead = req.cacheRead || 0;
    const cacheWrite = req.cacheWrite || 0;
    const outTok = req.outTok || 0;
    const thinkTok = req.thinkTok || 0;
    const respTok = req.respTok || 0;
    const ctx = inTok + cacheWrite + cacheRead;
    return {
      id: ownerId + ':' + req.idx,
      chatId: ownerId,
      projectId,
      fallbackTitle,
      isSubagent,
      ms: req.ms,
      day: reqDay,
      step: req.step,
      model: reqBaseModel,
      fullModel: req.model,
      effort: req.effort,
      inTok,
      cacheRead,
      cacheWrite,
      outTok,
      thinkTok,
      respTok,
      ctx,
      maxCtx: req.maxCtx,
      ctxPct: percent(ctx, req.maxCtx),
      cacheHitRate: percent(cacheRead, ctx),
      ttft: req.ttft || 0,
      stream: req.stream || 0,
      durSec: Math.round(((req.ttft || 0) + (req.stream || 0)) * 100) / 100,
      tps: req.tps || 0,
      errCode: req.errCode || 0,
      errMsg: req.errMsg || ''
    };
  });

  const sortKeys = map => [...map.entries()].sort((a, b) => b[1].tok - a[1].tok || a[0].localeCompare(b[0])).map(([k]) => k);

  return {
    ok: true,
    sqliteAvailable,
    generatedAtMs: nowMs,
    scanStats,
    range,
    isHourly,
    window,
    kpis,
    filterOptions: {
      models: sortKeys(filterModels),
      projects: sortKeys(filterProjects),
      efforts: sortKeys(filterEfforts)
    },
    history: {
      days: [...buckets.values()],
      hours: hourBuckets,
      series,
      grandTotal
    },
    heatmap: {
      hourly: hourlyHeatmap,
      calendar: {
        days: calDays,
        activeDays,
        maxStreak,
        currentStreak
      }
    },
    distributions,
    logs: {
      items: logItems,
      totalMatched,
      totalAll: baseLogs.length,
      errorCount,
      slowCount,
      page,
      pageSize,
      totalPages
    },
    topChats
  };
}

export function createUsageAnalyticsReader({ getDatabaseSync, cacheFile = null }) {
  let entries;
  let cacheTimezone;
  let dirty = false;
  let queue = Promise.resolve();
  let remoteTimezone;
  const remoteEntries = new Map();
  const remoteSnapshots = new Map();
  const remoteScans = new Map();
  function syncRemoteTimezone() {
    const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (remoteTimezone === localTimezone) return;
    remoteTimezone = localTimezone;
    remoteEntries.clear();
    remoteSnapshots.clear();
  }
  function load() {
    const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (entries && cacheTimezone === localTimezone) return;
    cacheTimezone = localTimezone;
    entries = new Map();
    if (!cacheFile) return;
    try {
      const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (data.version === CACHE_SCHEMA_VERSION && data.timezone === cacheTimezone) {
        for (const [file, item] of Object.entries(data.entries)) {
          if (item?.sig && (item.empty || (item.daily && item.totals && Array.isArray(item.requests)))) entries.set(file, item);
        }
      }
    } catch { /* A missing or incomplete cache is rebuilt from the databases. */ }
  }
  async function save() {
    if (!dirty || !cacheFile) return;
    const temp = cacheFile + '.' + randomUUID() + '.tmp';
    try {
      await fs.promises.mkdir(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
      await yieldToDaemon();
      const serialized = JSON.stringify({
        version: CACHE_SCHEMA_VERSION,
        timezone: cacheTimezone,
        entries: Object.fromEntries(entries)
      });
      await fs.promises.writeFile(temp, serialized, { mode: 0o600, flag: 'wx' });
      await fs.promises.rename(temp, cacheFile);
      dirty = false;
    } catch {
      try { await fs.promises.unlink(temp); } catch {}
    }
  }
  async function query(dir, opts) {
    const start = Date.now();
    const nowMs = Number.isFinite(opts?.nowMs) && !Number.isNaN(new Date(opts.nowMs).getTime()) ? opts.nowMs : Date.now();
    const retentionCutoffMs = nowMs - REQUEST_RETENTION_DAYS * 86400000;
    const stats = scanStats();
    const DatabaseSync = getDatabaseSync?.();
    const result = [];
    if (DatabaseSync && dir) {
      load();
      const directory = path.resolve(dir);
      let files;
      try { files = fs.readdirSync(directory, { withFileTypes: true }); }
      catch (err) {
        if (err.code !== 'ENOENT') throw err;
        files = [];
      }
      const present = new Set();
      const databases = files.filter(file => file.isFile() && file.name.endsWith('.db') && UUID.test(file.name.slice(0, -3)));
      const presentIds = new Set(databases.map(file => file.name.slice(0, -3).toLowerCase()));
      for (const file of databases) {
        const id = file.name.slice(0, -3).toLowerCase();
        const filename = path.join(directory, file.name);
        present.add(filename);
        stats.totalDbs++;
        try {
          const st = fs.statSync(filename);
          const wal = fs.statSync(filename + '-wal', { throwIfNoEntry: false });
          const sig = st.mtimeMs + ':' + st.size + '|' + (wal?.mtimeMs || 0) + ':' + (wal?.size || 0);
          let entry = entries.get(filename);
          if (entry?.sig === sig && entry.dedupCutoffStepIdx === foreignParentCutoff(entry.parentRefs, id, presentIds)) {
            if (Array.isArray(entry.requests) && entry.requests.length > 0 && entry.requests[0].ms < retentionCutoffMs) {
              entry.requests = entry.requests.filter(r => r.ms >= retentionCutoffMs);
              dirty = true;
            }
            stats.cachedDbs++;
          } else {
            const db = new DatabaseSync(filename, { readOnly: true, timeout: 150 });
            try {
              db.exec('BEGIN');
              entry = readLocalRollup(db, sig, st.mtimeMs, id, presentIds, retentionCutoffMs);
            } finally { db.close(); }
            entries.set(filename, entry);
            dirty = true;
            stats.parsedDbs++;
            await yieldToDaemon();
          }
          result.push([id, entry]);
        } catch {
          stats.failedDbs++;
          /* A locked or incomplete database can be retried on the next request. */
        }
      }
      for (const filename of entries.keys()) {
        if (path.dirname(filename) === directory && !present.has(filename)) {
          entries.delete(filename);
          dirty = true;
        }
      }
      await save();
    }
    stats.scanMs = Date.now() - start;
    return summarize(result, opts, Boolean(DatabaseSync), stats);
  }

  async function scanRemote(host, request, nowMs) {
    const start = Date.now();
    syncRemoteTimezone();
    const list = await request({ usage: 'list' });
    if (!list?.dbs) throw new Error('ssh-unavailable');
    const stats = scanStats();
    stats.totalDbs = list.dbs.length;
    const previous = remoteEntries.get(host) ?? new Map();
    const current = new Map();
    const present = new Set(list.dbs.map(([cid]) => cid.toLowerCase()));
    const changed = [];
    const retentionCutoffMs = nowMs - REQUEST_RETENTION_DAYS * 86400000;
    for (const [cid, sig, mtimeMs] of list.dbs) {
      const id = cid.toLowerCase();
      const entry = previous.get(id);
      if (entry?.sig === sig && entry.dedupCutoffStepIdx === foreignParentCutoff(entry.parentRefs, id, present)) {
        if (entry.requests?.[0]?.ms < retentionCutoffMs) {
          entry.requests = entry.requests.filter(req => req.ms >= retentionCutoffMs);
        }
        current.set(id, entry);
        stats.cachedDbs++;
      } else {
        changed.push({ cid, id, sig, mtimeMs });
      }
    }
    let completed = false;
    try {
      for (let i = 0; i < changed.length; i += SSH_BATCH_SIZE) {
        const batch = changed.slice(i, i + SSH_BATCH_SIZE);
        const response = await request({ usage: 'read', cids: batch.map(({ cid }) => cid) });
        if (!response?.snapshots) throw new Error('ssh-unavailable');
        for (const [index, { id, sig, mtimeMs }] of batch.entries()) {
          const snapshot = response.snapshots[index];
          if (!snapshot) {
            stats.failedDbs++;
            continue;
          }
          try {
            current.set(id, readRemoteRollup(snapshot, sig, mtimeMs, id, present, retentionCutoffMs));
            stats.parsedDbs++;
          } catch {
            stats.failedDbs++;
          }
        }
        await yieldToDaemon();
      }
      completed = true;
    } finally {
      if (completed || stats.parsedDbs > 0) remoteEntries.set(host, current);
    }
    stats.scanMs = Date.now() - start;
    const result = { entries: [...present].flatMap(id => current.has(id) ? [[id, current.get(id)]] : []), stats };
    remoteSnapshots.set(host, result);
    return result;
  }

  return {
    getUsageAnalytics(dir, opts = {}) {
      const pending = queue.then(() => query(dir, opts || {}));
      queue = pending.catch(() => {});
      return pending;
    },
    async getRemoteUsageAnalytics(host, request, opts = {}) {
      syncRemoteTimezone();
      let pending = remoteScans.get(host);
      if (!pending && opts?.reuseRemoteSnapshot && remoteSnapshots.has(host)) {
        const cached = remoteSnapshots.get(host);
        return summarize(cached.entries, opts, true, {
          ...cached.stats,
          cachedDbs: cached.entries.length,
          parsedDbs: 0,
          scanMs: 0
        });
      }
      if (!pending) {
        const nowMs = Number.isFinite(opts?.nowMs) && !Number.isNaN(new Date(opts.nowMs).getTime()) ? opts.nowMs : Date.now();
        pending = scanRemote(host, request, nowMs).finally(() => remoteScans.delete(host));
        remoteScans.set(host, pending);
      }
      const { entries, stats } = await pending;
      return summarize(entries, opts, true, stats);
    },
    syncRemoteHosts(allowedHosts = []) {
      if (remoteEntries.size === 0 && remoteSnapshots.size === 0) return;
      const allowed = new Set(
        Array.isArray(allowedHosts) ? allowedHosts.map(h => String(h || '').trim()).filter(Boolean) : []
      );
      for (const host of [...remoteEntries.keys()]) {
        if (!allowed.has(host)) remoteEntries.delete(host);
      }
      for (const host of [...remoteSnapshots.keys()]) {
        if (!allowed.has(host)) remoteSnapshots.delete(host);
      }
    }
  };
}
