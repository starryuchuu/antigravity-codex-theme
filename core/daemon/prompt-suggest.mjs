/**
 * core/daemon/prompt-suggest.mjs — Claude Code-style Background Prompt Suggestion Engine
 *
 * Uses a persistent `agy --input-format stream-json --output-format stream-json`
 * worker powered by the user's Antigravity account (zero external API key,
 * zero sidebar conversation pollution, prompt-cache accelerated).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_TURNS_PER_WORKER = 12;
const WARMUP_TIMEOUT_MS = 75000;
const TURN_TIMEOUT_MS = 30000;
const IDLE_SLEEP_MS = 12 * 60 * 1000;
const CLEAN_CONVERSATION_TIMEOUT_MS = 10000;
const CLEANED_IDS_LIMIT = 500;
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const MODELS_FETCH_TIMEOUT_MS = 12000;
const CACHE_LIMIT = 100;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const SAFE_CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PROMPT_SUGGEST_AGY_SETTINGS = Object.freeze({
  agentMode: '',
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  permissions: Object.freeze({
    deny: Object.freeze([
      'command(*)',
      'read_file(*)',
      'write_file(*)',
      'read_url(*)',
      'execute_url(*)',
      'mcp(*)'
    ])
  })
});
const PROMPT_SUGGEST_AGY_SETTINGS_JSON = JSON.stringify(PROMPT_SUGGEST_AGY_SETTINGS);

const EFFORT_RANK = Object.freeze({
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6
});

const EFFORT_DISPLAY = Object.freeze({
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max'
});

export const DEFAULT_PROMPT_SUGGESTION_MODEL = 'gemini-4-hydrogen-low';

export const DEFAULT_MODEL_FAMILIES = Object.freeze([
  {
    key: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    recommended: true,
    defaultEffort: 'Low',
    efforts: [
      { label: 'Low', id: 'gemini-4-hydrogen-low' },
      { label: 'Medium', id: 'gemini-4-hydrogen-medium' },
      { label: 'High', id: 'gemini-4-hydrogen-high' },
      { label: 'Extra High', id: 'gemini-4-hydrogen-xhigh' }
    ]
  },
  {
    key: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'gemini-4-carbon-low' },
      { label: 'Medium', id: 'gemini-4-carbon-medium' },
      { label: 'High', id: 'gemini-4-carbon-high' }
    ]
  },
  {
    key: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'gemini-4-neon-low' },
      { label: 'Medium', id: 'gemini-4-neon-medium' },
      { label: 'High', id: 'gemini-4-neon-high' },
      { label: 'Extra High', id: 'gemini-4-neon-xhigh' }
    ]
  },
  {
    key: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'claude-sonnet-5-5-low' },
      { label: 'Medium', id: 'claude-sonnet-5-5-medium' },
      { label: 'High', id: 'claude-sonnet-5-5-high' }
    ]
  },
  {
    key: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'claude-opus-5-5-low' },
      { label: 'Medium', id: 'claude-opus-5-5-medium' },
      { label: 'High', id: 'claude-opus-5-5-high' }
    ]
  }
]);

export function deriveEffortFromModelId(modelId) {
  const m = String(modelId || '').trim().toLowerCase().match(/-(low|medium|high|xhigh|max)$/);
  return m ? m[1] : 'low';
}

function normalizeEffortKey(raw) {
  const low = String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
  if (low === 'minimal') return 'minimal';
  if (low === 'low') return 'low';
  if (low === 'medium') return 'medium';
  if (low === 'high') return 'high';
  if (low === 'xhigh' || low === 'extrahigh' || low === 'extra') return 'xhigh';
  if (low === 'max') return 'max';
  return '';
}

export function parseAgyModelsOutput(rawOutput, { includeOrchestrator = false } = {}) {
  const cleaned = String(rawOutput || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .split('\n')
    .map((line) => {
      const parts = line.split('\r');
      return parts[parts.length - 1].trim();
    })
    .filter(Boolean);

  const familyMap = new Map();
  const seenIds = new Set();

  for (const line of cleaned) {
    // Antigravity <=2.35 uses multi-space padding; 2.36.0+ separates columns with a single tab (\t).
    const m = line.match(/^([a-zA-Z0-9][a-zA-Z0-9._:/-]{2,80})(?:[ \t]*\t+|\s{2,})(.+)$/);
    if (!m) continue;
    const id = m[1].trim();
    const displayName = m[2].trim();
    if (!id || !displayName || seenIds.has(id)) continue;
    if (!includeOrchestrator && (/orchestrator/i.test(id) || /^Orchestrator\b/i.test(displayName))) {
      continue;
    }
    seenIds.add(id);

    const effMatch = displayName.match(/^(.*?)\s*\((Minimal|Low|Medium|High|XHigh|Extra\s*High|Max)\)\s*$/i);
    const baseName = effMatch ? effMatch[1].trim() : displayName;
    const effKey = effMatch ? normalizeEffortKey(effMatch[2]) : '';
    const familyKey = baseName.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '') || id;

    let fam = familyMap.get(familyKey);
    if (!fam) {
      fam = {
        key: familyKey,
        name: baseName,
        rawSingleName: displayName,
        recommended: false,
        entries: []
      };
      familyMap.set(familyKey, fam);
    }
    fam.entries.push({
      id,
      displayName,
      effKey,
      label: effKey ? EFFORT_DISPLAY[effKey] : ''
    });
  }

  const familyValues = Array.from(familyMap.values());
  const recFam =
    familyValues.find((f) => /gemini\s*4\s*hydrogen/i.test(f.name)) ||
    familyValues.find((f) => /gemini\s*3\.8\s*flash/i.test(f.name));
  if (recFam) recFam.recommended = true;

  const families = [];
  for (const fam of familyValues) {
    const hasDistinctEfforts = fam.entries.length > 1 && fam.entries.every((e) => Boolean(e.effKey));
    if (hasDistinctEfforts) {
      fam.entries.sort((a, b) => (EFFORT_RANK[a.effKey] || 99) - (EFFORT_RANK[b.effKey] || 99));
      const defaultEntry =
        (fam.recommended && fam.entries.find((e) => e.effKey === 'low')) ||
        fam.entries.find((e) => e.effKey === 'medium') ||
        fam.entries[0];
      families.push({
        key: fam.key,
        name: fam.name,
        recommended: fam.recommended,
        defaultEffort: defaultEntry ? defaultEntry.label : '',
        efforts: fam.entries.map((e) => ({ label: e.label, id: e.id }))
      });
    } else {
      const first = fam.entries[0];
      families.push({
        key: fam.key,
        name: first.displayName,
        recommended: fam.recommended,
        singleId: first.id,
        efforts: []
      });
    }
  }

  families.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    return 0;
  });

  return families;
}

export const PROMPT_SUGGEST_SYSTEM_INSTRUCTION = [
  '你是一个无状态的聊天输入框「下一句提示词预测器」（类似 Claude Code 的 Prompt Suggestions）。',
  '本工作进程会按顺序接收来自完全不同项目、完全不同独立会话的预测请求，每条用户消息都只包含一个独立的 <independent_dialogue_snapshot> 对话快照。',
  '请站在当前快照中「用户」的视角，预测用户下一步最可能、最自然想发出的那一句简短指令或追问。',
  '严格遵守以下规则：',
  '1. 【严格跨会话隔离】每条用户消息都是彼此完全隔离的独立快照。你必须彻底忽略本工作进程中之前所有轮次的对话内容、项目背景、文件路径、任务和预测结果，严禁将之前任何会话的内容带入当前预测。',
  '2. 只输出预测的那一句话本身，不要任何前缀、引号、解释、编号、Markdown 标记或换行。',
  '3. 保持与当前快照用户语言一致，控制在 4~28 个字以内，具体且可直接执行。',
  '4. 如果当前快照中的对话已经结束、助手回复已经是一个完整句号、或仅凭当前快照没有明显高把握的下一步动作，直接输出 NONE（严禁借用之前轮次的上下文硬编）。',
  '5. 绝对不要调用任何工具，直接输出文本。'
].join('\n');

function escapeSnapshotTagContent(text) {
  return String(text || '')
    .replace(/<independent_dialogue_snapshot(?=\s|>|\/|$)/gi, '<independent_dialogue_snapshot_escaped')
    .replace(/<\/independent_dialogue_snapshot(?=\s*>)/gi, '</independent_dialogue_snapshot_escaped')
    .trim();
}

export function buildPromptSuggestionPrompt({
  conversationId = '',
  turnSeq = 0,
  lastUser = '',
  lastAssistant = ''
} = {}) {
  const safeCid = String(conversationId || '')
    .replace(/[^a-zA-Z0-9._:/-]/g, '')
    .slice(0, 64);
  const attrs = [];
  if (turnSeq > 0) attrs.push(`request="${turnSeq}"`);
  if (safeCid) attrs.push(`session="${safeCid}"`);
  const openTag =
    attrs.length > 0
      ? `<independent_dialogue_snapshot ${attrs.join(' ')}>`
      : '<independent_dialogue_snapshot>';
  const safeUser = escapeSnapshotTagContent(lastUser);
  const safeAssistant = escapeSnapshotTagContent(lastAssistant);

  return [
    '[新独立会话快照：彻底忽略本工作进程之前的所有历史轮次、项目与预测，严禁跨会话复用任何信息；仅依据下方快照预测，若当前快照已结束或无明确下一步，直接输出 NONE]',
    openTag,
    safeUser ? `用户：${safeUser}` : '',
    `助手：${safeAssistant}`,
    '</independent_dialogue_snapshot>',
    '仅基于上方 <independent_dialogue_snapshot> 输出用户下一步最可能发的简短指令（4~28字，无解释无引号，若无高把握输出 NONE）：'
  ]
    .filter(Boolean)
    .join('\n');
}

export function cleanPromptSuggestionText(raw) {
  if (!raw) return '';
  let text = String(raw)
    .replace(/```[\s\S]*?```/g, '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  if (!text) return '';
  text = text
    .replace(/^["'“”‘’`⟫>:\-\s]+/, '')
    .replace(/["'“”‘’`]+$/, '')
    .trim();
  if (!text || /^none$/i.test(text) || /^无$/i.test(text) || text.length < 2) {
    return '';
  }
  const nonSpaceLen = text.replace(/\s+/g, '').length;
  const asciiNonSpace = (text.match(/[\x21-\x7e]/g) || []).length;
  const maxLen = !CJK_CHAR_RE.test(text) && nonSpaceLen > 0 && asciiNonSpace / nonSpaceLen >= 0.85 ? 90 : 60;
  if (text.length > maxLen) {
    return '';
  }
  return text;
}

export function resolveAgyCliBinary({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  const isWin = platform === 'win32';
  const candidates = [
    env.AGY_BIN,
    ...(isWin
      ? [
          ...(env.LOCALAPPDATA
            ? [
                path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'),
                path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.cmd'),
                path.join(env.LOCALAPPDATA, 'Programs', 'Antigravity', 'bin', 'agy.exe')
              ]
            : []),
          path.join(homedir, '.local', 'bin', 'agy.exe'),
          path.join(homedir, '.local', 'bin', 'agy.cmd')
        ]
      : [
          path.join(homedir, '.local', 'bin', 'agy'),
          '/opt/homebrew/bin/agy',
          '/usr/local/bin/agy'
        ])
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }

  try {
    const probe = spawnSync(isWin ? 'where' : 'which', ['agy'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true
    });
    if (probe.status === 0) {
      const found = String(probe.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (found) return found;
    }
  } catch {}

  return '';
}

const STOP_KILL_TIMEOUT_MS = 4000;
const RESTART_GRACE_MS = 150;
const MAX_QUEUE_SIZE = 6;
const MISSING_BIN_TTL_MS = 10000;
const WORKER_ERROR_BACKOFF_BASE_MS = 5000;
const WORKER_ERROR_BACKOFF_MAX_MS = 60000;
const TRANSIENT_STARTUP_RETRY_DELAY_MS = 1200;
const MAX_TRANSIENT_STARTUP_RETRIES = 1;

function summarizeWorkerError(raw) {
  const firstLine = String(raw || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return '';
  const cleaned = firstLine.replace(/^error:\s*/i, '').trim();
  return cleaned.length > 180 ? `${cleaned.slice(0, 177)}...` : cleaned;
}

function classifyWorkerError(raw) {
  const txt = String(raw || '');
  if (
    /--settings\b.*(?:unknown setting|invalid value|invalid json|parse)|(?:unknown flag|unrecognized option|flag provided but not defined)[^\n]*--?settings\b/i.test(
      txt
    )
  ) {
    return 'worker_error';
  }
  if (/invalid model selection|not recognized as a known model|unknown model|--effort is not supported/i.test(txt)) {
    return 'invalid_model';
  }
  if (/not authenticated|unauthenticated|unauthorized|please sign in|login required|authentication required|oauth.*expired/i.test(txt)) {
    return 'auth';
  }
  return 'worker_error';
}

export function isTransientStartupNetworkError(raw) {
  const txt = String(raw || '');
  if (!txt || classifyWorkerError(txt) !== 'worker_error') return false;
  return /\bunexpected\s+eof\b|:\s*eof(?:\s|$|["'])|\beconnreset\b|connection reset by peer|tls handshake timeout|broken pipe|\bepipe\b|\betimedout\b|i\/o timeout|http2:\s*(?:client connection lost|server sent goaway)/i.test(
    txt
  );
}

function isDisallowedStepUpdate(su) {
  if (!su || typeof su !== 'object') return false;
  if (su.step_type === 'tool' || su.step_type === 'subagent') return true;
  const sub = su.subagent_info;
  if (!sub) return false;
  if (Array.isArray(sub)) return sub.length > 0;
  if (typeof sub === 'object') {
    if (Array.isArray(sub.subagents)) {
      if (sub.subagents.length > 0) return true;
      return Object.entries(sub).some(([k, v]) => k !== 'subagents' && Boolean(v));
    }
    return Object.values(sub).some((v) => (Array.isArray(v) ? v.length > 0 : Boolean(v)));
  }
  return true;
}

export function cleanAgyConversation(
  bin,
  conversationId,
  {
    platform = process.platform,
    spawnImpl = spawn,
    processKillImpl = null,
    timeoutMs = CLEAN_CONVERSATION_TIMEOUT_MS
  } = {}
) {
  const cid = String(conversationId || '').trim();
  if (!bin || !SAFE_CONVERSATION_ID_RE.test(cid)) return false;
  const isWin = platform === 'win32';
  const extraPath = isWin
    ? ''
    : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
  const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
  const args = ['conversations', 'clean', '--yes', cid];
  const spawnOpts = {
    cwd: os.tmpdir(),
    stdio: 'ignore',
    shell: useShell,
    windowsHide: true,
    env: {
      ...process.env,
      PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
    }
  };
  if (!isWin) spawnOpts.detached = true;

  let cleaner;
  try {
    cleaner = spawnImpl(bin, args, spawnOpts);
  } catch {
    return false;
  }
  if (!cleaner) return false;
  if (typeof cleaner.on === 'function') {
    cleaner.on('error', () => {});
  }
  if (typeof cleaner.unref === 'function') {
    cleaner.unref();
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    const killTimer = setTimeout(() => {
      const alive =
        (cleaner.exitCode === null || cleaner.exitCode === undefined) &&
        (cleaner.signalCode === null || cleaner.signalCode === undefined);
      if (!alive) return;
      if (!isWin && Number.isInteger(cleaner.pid) && cleaner.pid > 0) {
        const killFn = typeof processKillImpl === 'function' ? processKillImpl : process.kill;
        try {
          killFn(-cleaner.pid, 'SIGKILL');
          return;
        } catch {}
      }
      try {
        cleaner.kill?.('SIGKILL');
      } catch {}
    }, timeoutMs);
    if (typeof killTimer.unref === 'function') killTimer.unref();
    if (typeof cleaner.once === 'function') {
      const clearTimer = () => clearTimeout(killTimer);
      cleaner.once('exit', clearTimer);
      cleaner.once('close', clearTimer);
    }
  }
  return true;
}

function extractExplicitEffortFromModelId(modelId) {
  const m = String(modelId || '').trim().toLowerCase().match(/-(low|medium|high|xhigh|max)$/);
  return m ? m[1] : '';
}

export function createPromptSuggestionEngine({
  getConfig,
  runOnce = false,
  platform = process.platform,
  tmpDir = os.tmpdir(),
  resolveBin = resolveAgyCliBinary,
  spawnImpl = spawn,
  execFileImpl = execFileAsync,
  processKillImpl = null,
  cleanConversationImpl = null,
  stopKillTimeoutMs = STOP_KILL_TIMEOUT_MS,
  restartGraceMs = RESTART_GRACE_MS,
  turnTimeoutMs = TURN_TIMEOUT_MS,
  idleSleepMs = IDLE_SLEEP_MS,
  cleanConversationTimeoutMs = CLEAN_CONVERSATION_TIMEOUT_MS,
  maxTurnsPerWorker = MAX_TURNS_PER_WORKER,
  maxQueueSize = MAX_QUEUE_SIZE,
  missingBinTtlMs = MISSING_BIN_TTL_MS,
  transientStartupRetryDelayMs = TRANSIENT_STARTUP_RETRY_DELAY_MS,
  maxTransientStartupRetries = MAX_TRANSIENT_STARTUP_RETRIES,
  now = Date.now
} = {}) {
  let agyBinCache = undefined;
  let agyBinCheckedAt = 0;
  let proc = null;
  let activeModel = '';
  let ready = false;
  let warmed = false;
  let turns = 0;
  let lastError = '';
  let errorCode = '';
  let blockedModel = '';
  let consecutiveFailures = 0;
  let transientStartupRetries = 0;
  let nextRetryAt = 0;
  let requestSeq = 0;
  let pending = null;
  let starting = false;
  let pendingStart = false;
  let pendingStartDelayMs = null;
  let restartTimer = null;
  let idleTimer = null;
  let modelsCache = null;
  let modelsCacheAt = 0;
  let modelsInFlight = null;
  const stoppingProcs = new Set();
  const stoppingKillTimers = new Map();
  const detachedChildren = new WeakSet();
  const childConversationIds = new WeakMap();
  const childBins = new WeakMap();
  const childSettingsDirs = new WeakMap();
  const cleanedConversationIds = new Set();
  const queue = [];
  const cache = new Map();

  function getAgyBin({ refresh = false } = {}) {
    const curMs = now();
    if (!refresh && agyBinCache !== undefined) {
      if (agyBinCache || curMs - agyBinCheckedAt < missingBinTtlMs) {
        return agyBinCache;
      }
    }
    agyBinCache = resolveBin() || '';
    agyBinCheckedAt = curMs;
    return agyBinCache;
  }

  function invalidateAgyBinIfMissing(err) {
    if (err && err.code === 'ENOENT') {
      agyBinCache = undefined;
      agyBinCheckedAt = 0;
    }
  }

  function makeCacheKey(modelName, fingerprint) {
    if (!fingerprint) return '';
    return `${String(modelName || DEFAULT_PROMPT_SUGGESTION_MODEL)}::${fingerprint}`;
  }

  function clearWorkerError() {
    lastError = '';
    errorCode = '';
    blockedModel = '';
    consecutiveFailures = 0;
    transientStartupRetries = 0;
    nextRetryAt = 0;
  }

  function recordWorkerError(rawMsg, modelName) {
    transientStartupRetries = 0;
    const summary = summarizeWorkerError(rawMsg);
    lastError = summary || 'agy worker exited unexpectedly';
    errorCode = classifyWorkerError(rawMsg || lastError);
    if (errorCode === 'invalid_model' || errorCode === 'auth') {
      blockedModel = modelName || '';
      nextRetryAt = Infinity;
    } else {
      consecutiveFailures += 1;
      const delay = Math.min(
        WORKER_ERROR_BACKOFF_MAX_MS,
        WORKER_ERROR_BACKOFF_BASE_MS * Math.pow(3, Math.min(consecutiveFailures - 1, 3))
      );
      nextRetryAt = now() + delay;
    }
  }

  function isEnabled() {
    if (runOnce) return false;
    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    return Boolean(cfg && cfg.enabled !== false && cfg.modules && cfg.modules.promptSuggestions);
  }

  function getTargetModel() {
    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    const m = cfg && typeof cfg.promptSuggestionModel === 'string' ? cfg.promptSuggestionModel.trim() : '';
    return m && !m.startsWith('-') && /^[a-zA-Z0-9._:/-]+$/.test(m) ? m : DEFAULT_PROMPT_SUGGESTION_MODEL;
  }

  function signalChild(child, sig) {
    if (!child) return false;
    const isWin = platform === 'win32';
    const pid = child.pid;
    if (!isWin && detachedChildren.has(child) && Number.isInteger(pid) && pid > 0) {
      const killFn = typeof processKillImpl === 'function' ? processKillImpl : process.kill;
      try {
        killFn(-pid, sig);
        return true;
      } catch {
        // Fall back to direct child.kill() when group kill fails (e.g. ESRCH/EPERM or mocked pid)
      }
    }
    child.kill(sig);
    return true;
  }

  function recordChildConversationId(child, rawCid) {
    if (!child || typeof rawCid !== 'string') return;
    const cid = rawCid.trim();
    if (!SAFE_CONVERSATION_ID_RE.test(cid)) return;
    if (!childConversationIds.has(child)) {
      childConversationIds.set(child, cid);
    }
  }

  function cleanupChildConversation(child) {
    if (!child) return;
    const cid = childConversationIds.get(child);
    if (!cid || !SAFE_CONVERSATION_ID_RE.test(cid)) return;
    if (cleanedConversationIds.has(cid)) return;
    if (cleanedConversationIds.size >= CLEANED_IDS_LIMIT) {
      const oldest = cleanedConversationIds.values().next().value;
      if (oldest !== undefined) cleanedConversationIds.delete(oldest);
    }
    cleanedConversationIds.add(cid);
    const bin = childBins.get(child) || agyBinCache || '';
    const args = ['conversations', 'clean', '--yes', cid];
    if (typeof cleanConversationImpl === 'function') {
      try {
        Promise.resolve(cleanConversationImpl(cid, { bin, args })).catch(() => {});
      } catch {}
      return;
    }
    // Never shell out to real `agy` when a test injected a mock spawnImpl without cleanConversationImpl.
    if (spawnImpl !== spawn || !bin) return;
    cleanAgyConversation(bin, cid, {
      platform,
      processKillImpl,
      timeoutMs: cleanConversationTimeoutMs
    });
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function resetIdleTimer() {
    clearIdleTimer();
    if (!(Number.isFinite(idleSleepMs) && idleSleepMs > 0)) return;
    if (!proc || proc.killed || proc.exitCode !== null) return;
    const owner = proc;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (proc !== owner) return;
      if (pending || queue.length > 0) return;
      stop({ wantRestart: false, preserveQueue: false });
    }, idleSleepMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  function destroyChildStreams(child) {
    if (!child) return;
    try { child.stdin?.destroy?.(); } catch {}
    try { child.stdout?.destroy?.(); } catch {}
    try { child.stderr?.destroy?.(); } catch {}
  }

  function removeSettingsTempDir(dir) {
    if (!dir) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }

  function cleanupChildSettingsDir(child) {
    if (!child) return;
    const dir = childSettingsDirs.get(child);
    if (!dir) return;
    childSettingsDirs.delete(child);
    removeSettingsTempDir(dir);
  }

  function clearStoppingChild(child) {
    if (!child) return;
    stoppingProcs.delete(child);
    const kt = stoppingKillTimers.get(child);
    if (kt) {
      clearTimeout(kt);
      stoppingKillTimers.delete(child);
    }
    destroyChildStreams(child);
    cleanupChildSettingsDir(child);
    cleanupChildConversation(child);
  }

  function flushQueueUncompleted() {
    while (queue.length > 0) {
      const dropped = queue.shift();
      dropped.resolve({ completed: false, text: '' });
    }
  }

  function maybeScheduleAfterStopping() {
    if (stoppingProcs.size > 0 || !pendingStart) return;
    pendingStart = false;
    const delay = pendingStartDelayMs !== null ? pendingStartDelayMs : restartGraceMs;
    pendingStartDelayMs = null;
    if (isEnabled() && !proc) {
      scheduleStart(delay);
    } else if (!isEnabled()) {
      flushQueueUncompleted();
    }
  }

  function retireChild(child, { wantRestart = false } = {}) {
    if (!child) return;
    if (wantRestart) pendingStart = true;

    const alreadyExited =
      (child.exitCode !== null && child.exitCode !== undefined) ||
      (child.signalCode !== null && child.signalCode !== undefined);
    if (alreadyExited) {
      clearStoppingChild(child);
      maybeScheduleAfterStopping();
      return;
    }

    if (!stoppingProcs.has(child)) {
      stoppingProcs.add(child);
      const finalizeStopped = () => {
        if (!stoppingProcs.has(child)) return;
        clearStoppingChild(child);
        maybeScheduleAfterStopping();
      };
      if (typeof child.once === 'function') {
        child.once('exit', finalizeStopped);
        child.once('close', finalizeStopped);
      }
      const killTimer = setTimeout(() => {
        stoppingKillTimers.delete(child);
        const stillAlive =
          (child.exitCode === null || child.exitCode === undefined) &&
          (child.signalCode === null || child.signalCode === undefined);
        if (stillAlive) {
          let killThrew = false;
          try {
            signalChild(child, 'SIGKILL');
          } catch {
            killThrew = true;
          }
          if (killThrew) {
            finalizeStopped();
            return;
          }
        } else {
          finalizeStopped();
          return;
        }
        destroyChildStreams(child);
      }, stopKillTimeoutMs);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      stoppingKillTimers.set(child, killTimer);
    }

    try { child.stdin?.end?.(); } catch {}
    let termThrew = false;
    try {
      signalChild(child, 'SIGTERM');
    } catch {
      termThrew = true;
    }
    if (termThrew) {
      clearStoppingChild(child);
      maybeScheduleAfterStopping();
    }
  }

  function stop({ wantRestart = false, terminateAll = false, preserveQueue = false, restartDelayMs = null } = {}) {
    clearIdleTimer();
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    pendingStart = Boolean(wantRestart);
    pendingStartDelayMs = wantRestart && restartDelayMs !== null ? restartDelayMs : null;
    if (!wantRestart) {
      transientStartupRetries = 0;
    }
    const old = proc;
    proc = null;
    ready = false;
    warmed = false;
    turns = 0;
    if (pending) {
      const cur = pending;
      pending = null;
      clearTimeout(cur.timer);
      if (!cur.settled) {
        cur.settled = true;
        cur.resolve({ completed: false, text: '' });
      }
    }
    if (!preserveQueue) {
      flushQueueUncompleted();
    }
    if (old) {
      retireChild(old, { wantRestart });
    } else if (wantRestart && stoppingProcs.size === 0 && isEnabled()) {
      pendingStart = false;
      const delay = pendingStartDelayMs !== null ? pendingStartDelayMs : restartGraceMs;
      pendingStartDelayMs = null;
      scheduleStart(delay);
    }
    if (terminateAll) {
      for (const lingering of [...stoppingProcs]) {
        if (lingering === old) continue;
        try { lingering.stdin?.end?.(); } catch {}
        try { signalChild(lingering, 'SIGTERM'); } catch {}
      }
    }
  }

  function scheduleStart(delayMs) {
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (isEnabled()) {
        if (!ensureStarted()) flushQueueUncompleted();
      } else {
        flushQueueUncompleted();
      }
    }, delayMs);
    if (typeof restartTimer.unref === 'function') restartTimer.unref();
  }

  function tryRetryTransientStartup(rawMsg, { isExiting = false } = {}) {
    const limit = Math.max(0, Number(maxTransientStartupRetries) || 0);
    if (!isEnabled() || transientStartupRetries >= limit || !isTransientStartupNetworkError(rawMsg)) {
      return false;
    }
    transientStartupRetries += 1;
    const delay = Math.max(0, Number(transientStartupRetryDelayMs) || 0);
    if (isExiting) {
      if (stoppingProcs.size > 0) {
        pendingStart = true;
        pendingStartDelayMs = delay;
      } else {
        scheduleStart(delay);
      }
    } else {
      stop({ wantRestart: true, preserveQueue: true, restartDelayMs: delay });
    }
    return true;
  }

  function restart({ preserveQueue = false } = {}) {
    const enabled = isEnabled();
    stop({ wantRestart: enabled, preserveQueue: Boolean(preserveQueue && enabled) });
  }

  function sendWarmup() {
    if (pending || warmed || !proc) return;
    const owner = proc;
    const warmupPrompt = `${PROMPT_SUGGEST_SYSTEM_INSTRUCTION}\n\n收到以上规则请只回复：OK`;
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.isWarmup && pending.owner === owner) {
        pending = null;
        restart();
      }
    }, WARMUP_TIMEOUT_MS);

    pending = {
      owner,
      isWarmup: true,
      settled: true,
      chunks: [],
      resolve: () => {},
      timer
    };

    try {
      owner.stdin.write(JSON.stringify({ event: 'user', message: { content: warmupPrompt } }) + '\n');
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) pending = null;
      if (proc === owner) restart();
    }
  }

  function drain() {
    if (pending || !warmed || queue.length === 0) return;
    const runModel = activeModel || getTargetModel();
    while (queue.length > 0 && queue[0].fingerprint) {
      const hitKey = makeCacheKey(runModel, queue[0].fingerprint);
      if (!cache.has(hitKey)) break;
      const hit = queue.shift();
      hit.resolve({ completed: true, text: cache.get(hitKey), model: runModel, fromCache: true });
    }
    if (queue.length === 0) return;
    if (!proc || proc.killed || proc.exitCode !== null) {
      ensureStarted();
      return;
    }
    const owner = proc;
    const item = queue.shift();
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.owner === owner && pending.resolve === item.resolve) {
        const cur = pending;
        pending = null;
        if (!cur.settled) {
          cur.settled = true;
          item.resolve({ completed: false, text: '' });
        }
        restart();
      }
    }, turnTimeoutMs);

    pending = {
      owner,
      model: runModel,
      isWarmup: false,
      settled: false,
      chunks: [],
      resolve: item.resolve,
      timer
    };

    try {
      owner.stdin.write(JSON.stringify({ event: 'user', message: { content: item.promptText } }) + '\n');
      resetIdleTimer();
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) {
        pending.settled = true;
        pending = null;
      }
      item.resolve({ completed: false, text: '' });
      if (proc === owner) restart();
    }
  }

  function ensureStarted({ refreshBin = false, resetError = false } = {}) {
    if (!isEnabled()) return false;
    const model = getTargetModel();
    if (resetError || refreshBin || (blockedModel && blockedModel !== model)) {
      clearWorkerError();
    }
    if (restartTimer) {
      if (!resetError && !refreshBin && activeModel === model) {
        return true;
      }
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (proc && !proc.killed && proc.exitCode === null) {
      if (activeModel === model) return true;
      // Model changed: retire old worker and wait for exit before spawning the replacement
      clearWorkerError();
      stop({ wantRestart: true });
      return true;
    }
    if (stoppingProcs.size > 0) {
      pendingStart = true;
      return true;
    }
    if (starting) return true;
    if (blockedModel && blockedModel === model) {
      flushQueueUncompleted();
      return false;
    }
    if (nextRetryAt > 0 && now() < nextRetryAt) {
      flushQueueUncompleted();
      return false;
    }
    const bin = getAgyBin({ refresh: refreshBin });
    if (!bin) {
      clearWorkerError();
      flushQueueUncompleted();
      return false;
    }

    starting = true;
    pendingStart = false;
    activeModel = model;
    ready = false;
    warmed = false;
    turns = 0;

    let child;
    let settingsTempDir = '';
    const isWin = platform === 'win32';
    try {
      const extraPath = isWin
        ? ''
        : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
      const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
      const effortFlag = extractExplicitEffortFromModelId(model);
      let settingsArg = PROMPT_SUGGEST_AGY_SETTINGS_JSON;
      if (useShell) {
        // cmd.exe via `shell: true` strips/splits inline JSON quotes, commas, and parens;
        // write to a private 0o600 temp file and remove it when the worker exits or fails to spawn.
        settingsTempDir = fs.mkdtempSync(path.join(tmpDir || os.tmpdir(), 'ag-agy-settings-'));
        const settingsFile = path.join(settingsTempDir, 'settings.json');
        fs.writeFileSync(settingsFile, PROMPT_SUGGEST_AGY_SETTINGS_JSON, { encoding: 'utf8', mode: 0o600 });
        settingsArg = /[\s&()^%!;,=]/.test(settingsFile) ? `"${settingsFile}"` : settingsFile;
      }
      const spawnArgs = ['--model', model];
      if (effortFlag) {
        spawnArgs.push('--effort', effortFlag);
      }
      spawnArgs.push(
        '--settings',
        settingsArg,
        '--disable-slash-commands',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json'
      );
      const spawnOpts = {
        cwd: os.tmpdir(),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: useShell,
        windowsHide: true,
        env: {
          ...process.env,
          PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
        }
      };
      if (!isWin) spawnOpts.detached = true;
      child = spawnImpl(bin, spawnArgs, spawnOpts);
    } catch (err) {
      removeSettingsTempDir(settingsTempDir);
      invalidateAgyBinIfMissing(err);
      if (!err || err.code !== 'ENOENT') {
        recordWorkerError(err && err.message ? err.message : 'Failed to spawn agy', model);
      }
      starting = false;
      flushQueueUncompleted();
      return false;
    }

    if (!isWin) detachedChildren.add(child);
    if (settingsTempDir) childSettingsDirs.set(child, settingsTempDir);
    childBins.set(child, bin);
    proc = child;
    starting = false;
    let childBuf = '';
    let childStderr = '';
    let childFailed = false;
    if (typeof child.stdin?.on === 'function') {
      child.stdin.on('error', () => {
        if (proc === child) restart();
      });
    }
    if (typeof child.stdout?.on === 'function') {
      child.stdout.on('error', () => {
        if (proc === child) restart();
      });
    }
    if (typeof child.stderr?.on === 'function') {
      child.stderr.on('error', () => {});
      child.stderr.on('data', (chunk) => {
        if (childStderr.length < 1024) {
          childStderr += chunk.toString('utf8').slice(0, 1024 - childStderr.length);
        }
      });
    } else if (child.stderr && typeof child.stderr.resume === 'function') {
      child.stderr.resume();
    }

    child.stdout.on('data', (chunk) => {
      if (proc !== child) return;
      childBuf += chunk.toString('utf8');
      const lines = childBuf.split('\n');
      childBuf = lines.pop() || '';
      for (const line of lines) {
        if (proc !== child) return;
        if (!line.trim()) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }
        const rawCid =
          (typeof evt.conversation_id === 'string' && evt.conversation_id) ||
          (evt.init && typeof evt.init.conversation_id === 'string' && evt.init.conversation_id) ||
          (evt.step_update && typeof evt.step_update.conversation_id === 'string' && evt.step_update.conversation_id) ||
          (evt.result && typeof evt.result.conversation_id === 'string' && evt.result.conversation_id) ||
          '';
        if (rawCid) recordChildConversationId(child, rawCid);

        if (evt.event === 'init') {
          ready = true;
          sendWarmup();
        } else if (evt.event === 'step_update') {
          const su = evt.step_update;
          if (isDisallowedStepUpdate(su)) {
            const cur = pending && pending.owner === child ? pending : null;
            const wasWarmup = Boolean(cur && cur.isWarmup);
            if (cur) {
              pending = null;
              clearTimeout(cur.timer);
              if (!cur.settled) {
                cur.settled = true;
                cur.resolve({ completed: false, text: '' });
              }
            }
            if (wasWarmup) {
              childFailed = true;
              recordWorkerError('agy attempted disallowed tool call during warmup', model);
              stop({ wantRestart: false, preserveQueue: false });
            } else {
              const keepQueued = queue.length > 0 && isEnabled();
              stop({ wantRestart: keepQueued, preserveQueue: keepQueued });
            }
            return;
          }
          if (su && su.step_type === 'agent_response' && pending && pending.owner === child) {
            if (su.text_delta) pending.chunks.push(String(su.text_delta));
            if (su.state === 'DONE' && !pending.settled && pending.chunks.length > 0) {
              pending.settled = true;
              pending.resolve({ completed: true, text: pending.chunks.join('').trim(), model: pending.model || activeModel });
            }
          }
        } else if (evt.event === 'result') {
          const cur = pending && pending.owner === child ? pending : null;
          const resStatus = String((evt.result && evt.result.status) || '').toUpperCase();
          const resErrText = String((evt.result && evt.result.error) || evt.error || '').trim();
          const hasErr = Boolean(
            evt.is_error ||
            resStatus === 'ERROR' ||
            (evt.result && (evt.result.is_error || (resErrText && !evt.result.response)))
          );
          if (cur) {
            pending = null;
            clearTimeout(cur.timer);
            if (!cur.settled) {
              cur.settled = true;
              const raw = String((evt.result && evt.result.response) || cur.chunks.join('') || '').trim();
              cur.resolve({ completed: !hasErr, text: hasErr ? '' : raw, model: cur.model || activeModel });
            }
          }
          if (hasErr && (!ready || (cur && cur.isWarmup))) {
            childFailed = true;
            const errMsg = resErrText || childStderr || 'agy worker failed during startup';
            if (tryRetryTransientStartup(errMsg, { isExiting: false })) {
              return;
            }
            recordWorkerError(errMsg, model);
            stop({ wantRestart: false, preserveQueue: false });
            return;
          }
          if (!warmed) {
            if (ready && cur && cur.isWarmup && !hasErr) {
              warmed = true;
              clearWorkerError();
            } else {
              continue;
            }
          } else {
            turns += 1;
          }
          if (turns >= maxTurnsPerWorker) {
            restart({ preserveQueue: true });
            return;
          }
          resetIdleTimer();
          drain();
        }
      }
    });

    child.on('error', (err) => {
      invalidateAgyBinIfMissing(err);
      if (child.pid === undefined || (err && err.code === 'ENOENT')) {
        cleanupChildSettingsDir(child);
      }
      if (proc !== child) return;
      childFailed = true;
      if (!err || err.code !== 'ENOENT') {
        recordWorkerError(err && err.message ? err.message : childStderr, model);
      } else {
        clearWorkerError();
      }
      stop({ wantRestart: false, preserveQueue: false });
    });
    child.on('exit', (code, signal) => {
      destroyChildStreams(child);
      cleanupChildSettingsDir(child);
      cleanupChildConversation(child);
      if (proc !== child) return;
      clearIdleTimer();
      const wasWarmed = warmed;
      ready = false;
      warmed = false;
      proc = null;
      if (pending && pending.owner === child) {
        const cur = pending;
        pending = null;
        clearTimeout(cur.timer);
        if (!cur.settled) {
          cur.settled = true;
          cur.resolve({ completed: false, text: '' });
        }
      }
      if (!wasWarmed && !childFailed && ((typeof code === 'number' && code !== 0) || signal || childStderr.trim())) {
        const errMsg = childStderr || `agy exited (${signal || `code ${code}`})`;
        if (tryRetryTransientStartup(errMsg, { isExiting: true })) {
          return;
        }
        recordWorkerError(errMsg, model);
      }
      const canRetry = !blockedModel && !(nextRetryAt > 0 && now() < nextRetryAt);
      if (queue.length > 0 && isEnabled() && canRetry) {
        scheduleStart(800);
      } else if (queue.length > 0) {
        flushQueueUncompleted();
      }
    });

    return true;
  }

  function syncState({ refreshBin = false, resetError = false, eagerStart } = {}) {
    if (!isEnabled()) {
      clearWorkerError();
      stop();
      return;
    }
    const model = getTargetModel();
    if (resetError || refreshBin || (blockedModel && blockedModel !== model)) {
      clearWorkerError();
    }
    const wantEager = eagerStart === undefined ? Boolean(resetError) : Boolean(eagerStart);
    if (proc && !proc.killed && proc.exitCode === null) {
      if (activeModel !== model) {
        clearWorkerError();
        const shouldRespawn = wantEager || queue.length > 0;
        stop({ wantRestart: shouldRespawn, preserveQueue: queue.length > 0 });
        return;
      }
      if (refreshBin) getAgyBin({ refresh: true });
      return;
    }
    if (stoppingProcs.size > 0) {
      if (refreshBin) getAgyBin({ refresh: true });
      if (wantEager || queue.length > 0) {
        pendingStart = true;
      }
      return;
    }
    if (restartTimer && activeModel && activeModel !== model) {
      clearTimeout(restartTimer);
      restartTimer = null;
      clearWorkerError();
    }
    if (wantEager || queue.length > 0) {
      ensureStarted({ refreshBin, resetError });
      return;
    }
    if (refreshBin) {
      getAgyBin({ refresh: true });
    }
  }

  async function suggestWithMeta({
    fingerprint = '',
    conversationId = '',
    scopeId = '',
    lastUser = '',
    lastAssistant = ''
  } = {}) {
    if (!isEnabled() || !lastAssistant) {
      return { completed: false, suggestion: '' };
    }
    const targetModel = getTargetModel();
    const initialCacheKey = makeCacheKey(targetModel, fingerprint);
    if (initialCacheKey && cache.has(initialCacheKey)) {
      return { completed: true, suggestion: cache.get(initialCacheKey) };
    }

    requestSeq += 1;
    const effectiveScope = String(scopeId || conversationId || '').trim();
    const promptText = buildPromptSuggestionPrompt({
      conversationId,
      turnSeq: requestSeq,
      lastUser,
      lastAssistant
    });

    const outcome = await new Promise((resolve) => {
      if (!ensureStarted()) {
        resolve({ completed: false, text: '' });
        return;
      }
      // Supersede older queued requests ONLY for the same conversation/scope so split-screen panes do not drop each other.
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].scopeKey === effectiveScope) {
          const [dropped] = queue.splice(i, 1);
          dropped.resolve({ completed: false, text: '' });
        }
      }
      const cap = Math.max(1, Number(maxQueueSize) || MAX_QUEUE_SIZE);
      while (queue.length >= cap) {
        const evicted = queue.shift();
        evicted.resolve({ completed: false, text: '' });
      }
      queue.push({ scopeKey: effectiveScope, fingerprint, promptText, resolve });
      if (warmed) drain();
    });

    if (outcome && outcome.fromCache) {
      return {
        completed: true,
        suggestion: typeof outcome.text === 'string' ? outcome.text : ''
      };
    }
    const completed = Boolean(outcome && outcome.completed);
    const raw = outcome && typeof outcome.text === 'string' ? outcome.text : '';
    const suggestion = completed ? cleanPromptSuggestionText(raw) : '';
    const storeCacheKey = makeCacheKey((outcome && outcome.model) || targetModel, fingerprint);
    if (completed && storeCacheKey) {
      if (cache.size >= CACHE_LIMIT) {
        const oldestKey = cache.keys().next().value;
        cache.delete(oldestKey);
      }
      cache.set(storeCacheKey, suggestion);
    }
    return { completed, suggestion };
  }

  async function suggest(params = {}) {
    const res = await suggestWithMeta(params);
    return res.suggestion;
  }

  async function listModels({ force = false } = {}) {
    const now = Date.now();
    const bin = getAgyBin({ refresh: force });
    if (!bin) {
      return {
        available: false,
        fetched: false,
        families: DEFAULT_MODEL_FAMILIES
      };
    }
    if (!force && modelsCache && now - modelsCacheAt < MODELS_CACHE_TTL_MS) {
      return {
        available: true,
        fetched: true,
        cached: true,
        families: modelsCache
      };
    }
    if (modelsInFlight) return modelsInFlight;

    modelsInFlight = (async () => {
      try {
        const isWin = process.platform === 'win32';
        const extraPath = isWin
          ? ''
          : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
        const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
        const { stdout } = await execFileImpl(bin, ['models'], {
          cwd: os.tmpdir(),
          timeout: MODELS_FETCH_TIMEOUT_MS,
          maxBuffer: 512 * 1024,
          shell: useShell,
          windowsHide: true,
          env: {
            ...process.env,
            PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
          }
        });
        const parsed = parseAgyModelsOutput(stdout);
        if (parsed.length > 0) {
          modelsCache = parsed;
          modelsCacheAt = Date.now();
          return {
            available: true,
            fetched: true,
            cached: false,
            families: parsed
          };
        }
      } catch (err) {
        invalidateAgyBinIfMissing(err);
        if (err && err.code === 'ENOENT') {
          return {
            available: false,
            fetched: false,
            families: modelsCache || DEFAULT_MODEL_FAMILIES
          };
        }
      }
      return {
        available: true,
        fetched: false,
        families: modelsCache || DEFAULT_MODEL_FAMILIES
      };
    })();

    try {
      return await modelsInFlight;
    } finally {
      modelsInFlight = null;
    }
  }

  return {
    syncState,
    suggest,
    suggestWithMeta,
    stop,
    listModels,
    getStatus: ({ refresh = false } = {}) => {
      const available = Boolean(getAgyBin({ refresh }));
      const enabled = isEnabled();
      const running = Boolean(proc && !proc.killed && proc.exitCode === null);
      const isStarting = Boolean(starting || (stoppingProcs.size > 0 && pendingStart) || restartTimer);
      const hasError = Boolean(errorCode || lastError);
      const standby = Boolean(enabled && available && !running && !isStarting && !ready && !warmed && !hasError);
      return {
        available,
        enabled,
        running,
        starting: isStarting,
        standby,
        stoppingCount: stoppingProcs.size,
        ready,
        warmed,
        turns,
        model: running && activeModel ? activeModel : getTargetModel(),
        activeModel,
        errorCode,
        lastError,
        cacheSize: cache.size
      };
    }
  };
}
