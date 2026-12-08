/**
 * core/daemon/cdp-bridge.mjs — CDP Target Discovery, Host Fingerprint Gate, Swarm Relay, M2 Cold-Start Relay & Log Hygiene
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  isAllowedOrigin as sharedIsAllowedOrigin,
  readPortFromFile,
  fetchTargetsFromPort,
  isConfirmedDaemonPid,
  inspectDaemonPidStatus,
  isPidAlive,
  findRunningDaemonPids,
  getDaemonPidCandidateDirs,
  terminateDaemonPids,
  sanitizeChannelKey,
  getPrivateRuntimeDir,
  getDaemonLogPaths,
  sleepSync
} from '../shared.mjs';
import { ROOT_DIR, scanUserInstalledFonts } from './paths.mjs';
import { createCdpRelaunchController } from './cdp-relaunch.mjs';

export const ALLOWED_EXTERNAL_LINKS = Object.freeze({
  github: 'https://github.com/nkjDSLcvanv/antigravity-codex-theme',
  feedback: 'https://x.com/shehxuhxjx66088/status/2126138218185965569?a=GTzmV7FcYi2Wj97aJ1U&s=20',
  agyDocs: 'https://antigravity.google/docs/getting-started'
});

export function openAllowlistedExternalLink(key, { execFileFn = execFile, platform = process.platform } = {}) {
  const url = Object.prototype.hasOwnProperty.call(ALLOWED_EXTERNAL_LINKS, key)
    ? ALLOWED_EXTERNAL_LINKS[key]
    : '';
  if (!url) return { ok: false, url: '' };
  try {
    if (platform === 'darwin') {
      execFileFn('open', [url], { timeout: 5000 }, () => {});
    } else if (platform === 'win32') {
      execFileFn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { timeout: 5000, windowsHide: true }, () => {});
    } else {
      execFileFn('xdg-open', [url], { timeout: 5000 }, () => {});
    }
    return { ok: true, url };
  } catch {
    return { ok: false, url };
  }
}

const __bridgeDir = path.dirname(fileURLToPath(import.meta.url));
let getLsLogSig = () => '';
let getDbSignature = () => null;
let createSshRemoteController = () => ({
  getRemoteMetricsSource: () => null,
  syncState: () => {},
  stop: () => {}
});
let checkForUpdates = async () => ({ ok: false, status: 'error', error: 'updater unavailable' });
let applyPluginUpdate = async () => ({ ok: false, applied: false, error: 'updater unavailable' });
let isValidUpdateRef = (ref) => {
  if (typeof ref !== 'string') return false;
  const s = ref.trim();
  return s === 'main' || /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(s);
};
let updateApplyInFlight = false;
if (fs.existsSync(path.join(__bridgeDir, 'ls-log.mjs'))) {
  try {
    const lsMod = await import('./ls-log.mjs');
    if (typeof lsMod.getLsLogSig === 'function') getLsLogSig = lsMod.getLsLogSig;
  } catch {}
}
if (fs.existsSync(path.join(__bridgeDir, 'sqlite-metrics.mjs'))) {
  try {
    const sqMod = await import('./sqlite-metrics.mjs');
    if (typeof sqMod.getDbSignature === 'function') getDbSignature = sqMod.getDbSignature;
  } catch {}
}
if (fs.existsSync(path.join(__bridgeDir, 'ssh-remote.mjs'))) {
  try {
    const sshMod = await import('./ssh-remote.mjs');
    if (typeof sshMod.createSshRemoteController === 'function') {
      createSshRemoteController = sshMod.createSshRemoteController;
    }
  } catch {}
}
if (fs.existsSync(path.join(__bridgeDir, 'updater.mjs'))) {
  try {
    const updMod = await import('./updater.mjs');
    if (typeof updMod.checkForUpdates === 'function') checkForUpdates = updMod.checkForUpdates;
    if (typeof updMod.applyPluginUpdate === 'function') applyPluginUpdate = updMod.applyPluginUpdate;
    if (typeof updMod.isValidUpdateRef === 'function') isValidUpdateRef = updMod.isValidUpdateRef;
  } catch {}
}

function getTargetOriginKey(urlStr) {
  try {
    const u = new URL(String(urlStr || ''));
    return `${u.protocol}//${u.host}`;
  } catch {
    return String(urlStr || '').slice(0, 64);
  }
}

function sliceTailUtf16(raw, maxChars) {
  const str = String(raw || '').trim();
  if (str.length <= maxChars) return str;
  let start = str.length - maxChars;
  const code = str.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) {
    start += 1;
  }
  return str.slice(start);
}

export const SKIPPED_TARGET_BACKOFF_MS = Object.freeze([4000, 10000, 25000]);
export const SKIPPED_TARGET_MAX_RETRIES = SKIPPED_TARGET_BACKOFF_MS.length;

export function getNextSkippedTargetEntry(prevEntry, { origin, nowMs = Date.now(), timedOut = false } = {}) {
  const sameOrigin = Boolean(prevEntry && prevEntry.origin === origin);
  if (timedOut) {
    const prevTimeouts = sameOrigin ? Number(prevEntry.timeoutCount || 0) : 0;
    const delayMs = prevTimeouts < 3 ? 3000 : 12000;
    return {
      origin,
      atMs: nowMs,
      nextRetryAtMs: nowMs + delayMs,
      attempts: sameOrigin ? Number(prevEntry.attempts || 0) : 0,
      timeoutCount: prevTimeouts + 1,
      exhausted: false
    };
  }
  const attempts = (sameOrigin ? Number(prevEntry.attempts || 0) : 0) + 1;
  if (attempts > SKIPPED_TARGET_MAX_RETRIES) {
    return {
      origin,
      atMs: nowMs,
      nextRetryAtMs: Number.POSITIVE_INFINITY,
      attempts,
      timeoutCount: 0,
      exhausted: true
    };
  }
  return {
    origin,
    atMs: nowMs,
    nextRetryAtMs: nowMs + SKIPPED_TARGET_BACKOFF_MS[attempts - 1],
    attempts,
    timeoutCount: 0,
    exhausted: false
  };
}

export function isSkippedTargetCoolingDown(entry, currentOrigin, nowMs = Date.now()) {
  if (!entry || entry.origin !== currentOrigin) return false;
  if (entry.exhausted) return true;
  return nowMs < Number(entry.nextRetryAtMs || 0);
}

export function shouldTriggerImmediateTargetDiscovery(msg, attachedTargetIds = null, options = {}) {
  if (!msg || typeof msg !== 'object') return false;
  const method = msg.method;
  const hasAttached = (id) =>
    Boolean(id && typeof attachedTargetIds?.has === 'function' && attachedTargetIds.has(id));

  if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
    const info = msg.params?.targetInfo;
    if (!info || typeof info !== 'object') return false;
    const targetId = String(info.targetId || '');
    if (!targetId || hasAttached(targetId)) return false;
    const type = String(info.type || '');
    const url = String(info.url || '');
    const title = String(info.title || '');
    if (type === 'iframe') {
      return url.startsWith('plugin://swarm--');
    }
    if (type === 'page') {
      if (!url || url.startsWith('devtools://') || title.includes('Launchpad')) return false;
      if (!sharedIsAllowedOrigin(url, options?.allowedOrigins)) return false;
      const skippedEntry = options?.skippedTargets?.get?.(targetId);
      if (skippedEntry && isSkippedTargetCoolingDown(skippedEntry, getTargetOriginKey(url), options?.nowMs)) {
        return false;
      }
      return true;
    }
    return false;
  }

  if (method === 'Page.frameNavigated') {
    const frame = msg.params?.frame;
    if (!frame || !frame.parentId) return false;
    const frameUrl = String(frame.url || '');
    if (!frameUrl.startsWith('plugin://swarm--')) return false;
    const frameId = String(frame.id || '');
    if (frameId && hasAttached(frameId)) return false;
    return true;
  }

  if (method === 'Page.frameAttached') {
    if (!msg.params?.parentFrameId) return false;
    const frameId = String(msg.params?.frameId || '');
    if (frameId && hasAttached(frameId)) return false;
    return true;
  }

  return false;
}

export function isColdStartTriggerFile(filename, portFileName = 'DevToolsActivePort') {
  if (filename == null || filename === '') return true;
  const base = path.basename(String(filename)).toLowerCase();
  const expectedPort = path.basename(String(portFileName || 'DevToolsActivePort')).toLowerCase();
  return (
    base === expectedPort ||
    base === 'singletonlock' ||
    base === 'singletonsocket' ||
    base === 'lockfile'
  );
}

const DAEMON_EXTRA_PATTERNS = ['antigravity-font-daemon.mjs', 'antigravity-codex-daemon.mjs'];
const DAEMON_PID_PREFIXES = ['ag-theme-daemon-', 'ag-codex-daemon-'];

function writeFileAtomicNonSymlink(filePath, content) {
  const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`Refusing to overwrite non-regular file: ${filePath}`);
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    const check = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (check && (check.isSymbolicLink() || !check.isFile())) {
      throw new Error(`Refusing to replace symlink: ${filePath}`);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function acquireStartupMutex(lockFile, { selfPid, isPidAliveImpl, sleepImpl = sleepSync }) {
  const MAX_WAIT_MS = 3000;
  const STALE_LOCK_MS = 15000;
  const start = Date.now();

  while (true) {
    try {
      const existing = fs.lstatSync(lockFile, { throwIfNoEntry: false });
      if (existing && existing.isSymbolicLink()) {
        return { acquired: false, release: () => {} };
      }
      fs.writeFileSync(lockFile, JSON.stringify({ pid: selfPid, at: Date.now() }), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx'
      });
      return {
        acquired: true,
        release: () => {
          try {
            const st = fs.lstatSync(lockFile, { throwIfNoEntry: false });
            if (st && !st.isSymbolicLink() && st.isFile()) {
              const raw = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
              if (raw?.pid === selfPid) fs.unlinkSync(lockFile);
            }
          } catch {}
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        return { acquired: false, release: () => {} };
      }
      let stale = false;
      try {
        const st = fs.lstatSync(lockFile, { throwIfNoEntry: false });
        if (!st) continue;
        if (st.isSymbolicLink() || !st.isFile()) {
          return { acquired: false, release: () => {} };
        }
        let holderPid = 0;
        let lockAt = st.mtimeMs || 0;
        try {
          const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
          holderPid = Number(parsed?.pid) || 0;
          if (Number.isFinite(Number(parsed?.at))) lockAt = Number(parsed.at);
        } catch {}
        const ageMs = Date.now() - lockAt;
        if (ageMs > STALE_LOCK_MS || (holderPid > 0 && holderPid !== selfPid && !isPidAliveImpl(holderPid))) {
          stale = true;
        }
      } catch {
        stale = true;
      }
      if (stale) {
        try {
          fs.unlinkSync(lockFile);
        } catch {}
        continue;
      }
      if (Date.now() - start >= MAX_WAIT_MS) {
        return { acquired: false, release: () => {} };
      }
      sleepImpl(50);
    }
  }
}

export function acquireDaemonPidLock(cliChannel = null, runOnce = false, onShutdown = null, options = {}) {
  const {
    platform = process.platform,
    pidDir = null,
    pidDirs = null,
    selfPid = process.pid,
    registerSignals = true,
    findRunningDaemonPidsImpl = findRunningDaemonPids,
    isConfirmedDaemonPidImpl = isConfirmedDaemonPid,
    inspectDaemonPidStatusImpl = null,
    terminateDaemonPidsImpl = terminateDaemonPids,
    isPidAliveImpl = isPidAlive,
    sleepImpl = sleepSync
  } = options || {};

  if (runOnce) {
    return {
      pidFile: null,
      ownerPid: selfPid,
      isOwner: () => true,
      getOwnerPid: () => selfPid,
      release: () => {}
    };
  }

  const effectivePidDir =
    pidDir ||
    (() => {
      try {
        return getPrivateRuntimeDir();
      } catch {
        return os.tmpdir();
      }
    })();

  const normalizedChannel = cliChannel ? sanitizeChannelKey(cliChannel) : null;
  const pidKey = sanitizeChannelKey(cliChannel);
  const pidFile = path.join(effectivePidDir, `ag-codex-daemon-${pidKey}.pid`);
  const startupLockFile = path.join(effectivePidDir, `ag-codex-daemon-${pidKey}.lock`);

  const scanDirs = Array.isArray(pidDirs)
    ? pidDirs
    : Array.from(new Set([effectivePidDir, ...getDaemonPidCandidateDirs({ platform, tmpDir: os.tmpdir() })]));

  const useStatusInspectorInIsOwner = Boolean(
    inspectDaemonPidStatusImpl ||
      (!options?.isPidAliveImpl && !options?.isConfirmedDaemonPidImpl)
  );
  const effectiveInspectStatus = inspectDaemonPidStatusImpl || inspectDaemonPidStatus;

  let startupMutex = { acquired: false, release: () => {} };
  try {
    fs.mkdirSync(path.dirname(pidFile), { recursive: true, mode: 0o700 });
    startupMutex = acquireStartupMutex(startupLockFile, { selfPid, isPidAliveImpl, sleepImpl });

    const oldPids = new Set();

    // 1. Collect confirmed daemon PIDs from existing .pid files across runtime + legacy temp dirs
    for (const dir of scanDirs) {
      try {
        if (!dir || !fs.existsSync(dir)) continue;
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith('.pid')) continue;
          const matchesTargetFile = normalizedChannel
            ? f === `ag-codex-daemon-${pidKey}.pid` || f.startsWith('ag-theme-daemon-')
            : DAEMON_PID_PREFIXES.some((prefix) => f.startsWith(prefix));
          if (!matchesTargetFile) continue;
          const candidatePath = path.join(dir, f);
          const candidateStat = fs.lstatSync(candidatePath, { throwIfNoEntry: false });
          if (!candidateStat || candidateStat.isSymbolicLink() || !candidateStat.isFile()) continue;
          const oldPid = parseInt(fs.readFileSync(candidatePath, 'utf8').trim(), 10);
          if (
            Number.isInteger(oldPid) &&
            oldPid > 0 &&
            oldPid !== selfPid &&
            isConfirmedDaemonPidImpl(oldPid, DAEMON_EXTRA_PATTERNS, {
              platform,
              excludePids: [selfPid],
              isAliveImpl: isPidAliveImpl,
              requireCommandLineMatch: true
            })
          ) {
            oldPids.add(oldPid);
          }
        }
      } catch {}
    }

    // 2. In default singleton mode, also sweep the real OS process table to catch orphaned daemons
    //    whose .pid files were missing, overwritten, or written to a different TEMP directory.
    if (!normalizedChannel) {
      try {
        for (const pid of findRunningDaemonPidsImpl({
          platform,
          excludePids: [selfPid],
          extraPatterns: DAEMON_EXTRA_PATTERNS
        })) {
          if (Number.isInteger(pid) && pid > 0 && pid !== selfPid) {
            oldPids.add(pid);
          }
        }
      } catch {}
    }

    if (oldPids.size > 0) {
      const termRes = terminateDaemonPidsImpl([...oldPids], {
        platform,
        excludePids: [selfPid],
        isAliveImpl: isPidAliveImpl
      });
      if (termRes?.stopped?.length > 0) {
        console.log(`[Daemon] Stopped previous daemon instance(s): ${termRes.stopped.join(', ')}`);
      }
      if (termRes?.stillAlive?.length > 0) {
        console.warn(`[Daemon] Previous daemon PID(s) still alive after termination: ${termRes.stillAlive.join(', ')}`);
      }
    }

    writeFileAtomicNonSymlink(pidFile, String(selfPid));
  } catch {} finally {
    startupMutex.release();
  }

  let shutdownRan = false;
  const runShutdown = () => {
    if (!shutdownRan) {
      shutdownRan = true;
      if (typeof onShutdown === 'function') {
        try {
          onShutdown();
        } catch {}
      }
    }
    try {
      const st = fs.lstatSync(pidFile, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isFile() && fs.readFileSync(pidFile, 'utf8').trim() === String(selfPid)) {
        fs.unlinkSync(pidFile);
      }
    } catch {}
  };

  if (registerSignals) {
    process.on('exit', runShutdown);
    process.on('SIGINT', () => {
      runShutdown();
      process.exit(0);
    });
    process.on('SIGTERM', () => {
      runShutdown();
      process.exit(0);
    });
  }

  const getOwnerPid = () => {
    try {
      const st = fs.lstatSync(pidFile, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile()) return selfPid;
      const parsed = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      return Number.isInteger(parsed) && parsed > 0 ? parsed : selfPid;
    } catch {
      return selfPid;
    }
  };

  const isOwner = () => {
    const holderPid = getOwnerPid();
    if (holderPid === selfPid) return true;
    if (useStatusInspectorInIsOwner) {
      const status = effectiveInspectStatus(holderPid, DAEMON_EXTRA_PATTERNS, {
        platform,
        excludePids: [selfPid],
        isAliveImpl: isPidAliveImpl,
        requireCommandLineMatch: true
      });
      if (status === 'daemon' || status === 'unknown') return false;
    } else if (isPidAliveImpl(holderPid)) {
      return false;
    }
    try {
      writeFileAtomicNonSymlink(pidFile, String(selfPid));
    } catch {}
    return true;
  };

  return { pidFile, lockFile: startupLockFile, ownerPid: selfPid, isOwner, getOwnerPid, release: runShutdown };
}

export function trimLogFileIfOversized(filePath, maxBytes = 256 * 1024, keepBytes = 64 * 1024) {
  try {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= maxBytes) return false;
    const readLen = Math.min(keepBytes, st.size);
    if (readLen <= 0) return false;
    const fd = fs.openSync(filePath, 'r');
    let tail;
    try {
      const buf = Buffer.alloc(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, st.size - readLen);
      if (!Number.isInteger(bytesRead) || bytesRead <= 0) return false;
      const validBuf = buf.subarray(0, bytesRead);
      const nlIdx = validBuf.indexOf(0x0a);
      tail = nlIdx !== -1 && nlIdx + 1 < validBuf.length ? validBuf.subarray(nlIdx + 1) : validBuf;
    } finally {
      fs.closeSync(fd);
    }
    const checkBeforeWrite = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!checkBeforeWrite || checkBeforeWrite.isSymbolicLink() || !checkBeforeWrite.isFile()) {
      return false;
    }
    const header = Buffer.from(`[Daemon] Log trimmed at ${new Date().toISOString()} (kept ${tail.length}B)\n`, 'utf8');
    fs.writeFileSync(filePath, Buffer.concat([header, tail]));
    return true;
  } catch {
    return false;
  }
}

export function trimDaemonLogsIfNeeded(runOnce = false, customHome = null) {
  if (runOnce || process.platform !== 'darwin') return;
  try {
    const logPaths = getDaemonLogPaths(customHome);
    if (!logPaths) return;
    trimLogFileIfOversized(logPaths.out);
    trimLogFileIfOversized(logPaths.err);
  } catch {}
}

export const HOST_TARGET_PROBE_EXPRESSION = `(() => {
  const loc = window.location;
  const isVscodeHost = Boolean(loc && loc.protocol === 'vscode-file:');
  const hasNativeBridge = Boolean(
    window.top === window &&
    window.electronNative &&
    typeof window.electronNative === 'object' &&
    (typeof window.electronNative.setTitleBarOverlay === 'function' ||
      typeof window.electronNative.getZoomLevel === 'function')
  );
  const hasAppMarker = Boolean(
    (window.__APP_CONFIG__ && window.__APP_CONFIG__.productName === 'antigravity') ||
    (typeof document !== 'undefined' && document.querySelector &&
      document.querySelector('link[href*="/jetbox.css"], [id="antigravity.agentSidePanelInputBox"]'))
  );
  const isHost = Boolean(isVscodeHost || (hasNativeBridge && hasAppMarker));
  return isHost;
})()`;

export function createCdpManager({
  bundleCtrl,
  metricsReader,
  promptSuggester = null,
  activityPreviewReader = null,
  cdpRelaunchCtrl: customRelaunchCtrl = null,
  usageAnalyticsReader = null,
  hasSqlite,
  runOnce = false,
  safeMode = false,
  pidLock = null,
  getPidLock = null,
  onSuperseded = null,
  onFastWatch = null
}) {
  const attachedTargets = new Map();
  const fallbackBackoffUntil = new Map();
  const skippedNonHostTargets = new Map();
  const targetMetaMap = new Map();
  const targetThemeModes = new Map();
  const idleLaunchWatchers = new Map();
  const cdpRelaunchCtrl = customRelaunchCtrl || createCdpRelaunchController();
  const sshRemoteCtrl = createSshRemoteController();
  let isSyncing = false;
  let superseded = false;
  let syncTickCount = 0;
  let lastTargetDiscoveryMs = 0;
  let hadAttachedTarget = false;
  let fastWatchUntilMs = 0;
  let immediateDiscoveryTimer = null;
  let pendingImmediateDiscovery = false;
  let lastFrameAttachedDiscoveryMs = 0;
  let lastLaunchWatchTriggerMs = 0;
  let closed = false;
  let lastSyncedActivityViewJson = '';
  const TARGET_DISCOVERY_INTERVAL_MS = 12500;
  const FAST_WATCH_INTERVAL_MS = 650;
  const NORMAL_SYNC_INTERVAL_MS = 2500;
  const FRAME_ATTACHED_COOLDOWN_MS = 500;
  const LAUNCH_WATCH_COOLDOWN_MS = 250;

  function clearImmediateDiscoveryTimer() {
    if (immediateDiscoveryTimer) {
      clearTimeout(immediateDiscoveryTimer);
      immediateDiscoveryTimer = null;
    }
  }

  function closeIdleLaunchWatchers() {
    for (const entry of idleLaunchWatchers.values()) {
      try {
        entry.watcher.close();
      } catch {}
    }
    idleLaunchWatchers.clear();
  }

  function syncIdleLaunchWatchers(activeConfig) {
    if (runOnce || superseded || closed || !activeConfig?.enabled || attachedTargets.size > 0) {
      closeIdleLaunchWatchers();
      return;
    }
    const desired = new Map();
    for (const ep of activeConfig.endpoints || []) {
      if (!ep?.portFile || ep.channelInstalled === false) continue;
      const dir = path.dirname(ep.portFile);
      if (!dir) continue;
      let portNames = desired.get(dir);
      if (!portNames) {
        portNames = new Set();
        desired.set(dir, portNames);
      }
      portNames.add(path.basename(ep.portFile));
    }

    for (const [dir, entry] of idleLaunchWatchers.entries()) {
      if (!desired.has(dir)) {
        try {
          entry.watcher.close();
        } catch {}
        idleLaunchWatchers.delete(dir);
      }
    }

    for (const [dir, portNames] of desired.entries()) {
      const existing = idleLaunchWatchers.get(dir);
      if (existing) {
        existing.portNames = portNames;
        continue;
      }
      try {
        if (!fs.existsSync(dir)) continue;
        const entry = { watcher: null, portNames };
        const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
          if (runOnce || superseded || closed || attachedTargets.size > 0) return;
          let matched = false;
          for (const portName of entry.portNames) {
            if (isColdStartTriggerFile(filename, portName)) {
              matched = true;
              break;
            }
          }
          if (!matched) return;
          const nowMs = Date.now();
          const minGapMs = filename ? LAUNCH_WATCH_COOLDOWN_MS : 1500;
          if (nowMs - lastLaunchWatchTriggerMs < minGapMs) return;
          lastLaunchWatchTriggerMs = nowMs;
          scheduleImmediateTargetDiscovery(20);
        });
        watcher.on('error', () => {
          if (idleLaunchWatchers.get(dir) === entry) {
            idleLaunchWatchers.delete(dir);
          }
          try {
            watcher.close();
          } catch {}
        });
        entry.watcher = watcher;
        idleLaunchWatchers.set(dir, entry);
      } catch {}
    }
  }

  function scheduleImmediateTargetDiscovery(delayMs = 60) {
    if (runOnce || superseded || closed) return;
    lastTargetDiscoveryMs = 0;
    if (isSyncing) {
      pendingImmediateDiscovery = true;
      return;
    }
    if (immediateDiscoveryTimer) return;
    const waitMs = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 60;
    immediateDiscoveryTimer = setTimeout(() => {
      immediateDiscoveryTimer = null;
      if (runOnce || superseded || closed) return;
      if (isSyncing) {
        pendingImmediateDiscovery = true;
        return;
      }
      void sync().catch(() => {});
    }, waitMs);
    immediateDiscoveryTimer.unref?.();
  }

  async function broadcastActivityPrefs(prefsObj, excludeTargetId = null) {
    const rawJson = JSON.stringify(prefsObj || {});
    lastSyncedActivityViewJson = rawJson;
    const prefJson = rawJson.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    for (const [entryId, entry] of attachedTargets.entries()) {
      if (!entry.hostConfirmed || entry.isSwarmIframe) continue;
      if (excludeTargetId && entryId === excludeTargetId) continue;
      if (typeof entry.send !== 'function') continue;
      try {
        await entry.send('Runtime.evaluate', {
          expression: `if (typeof window.__ag_on_activity_prefs_sync === 'function') { window.__ag_on_activity_prefs_sync(${prefJson}); }`,
          returnByValue: false
        });
      } catch {}
    }
  }

  function triggerFastWatch(durationMs = 30000) {
    fastWatchUntilMs = Math.max(fastWatchUntilMs, Date.now() + durationMs);
    if (typeof onFastWatch === 'function') {
      try {
        onFastWatch(FAST_WATCH_INTERVAL_MS);
      } catch {}
    }
  }

  function checkLockOwnership() {
    if (superseded) return false;
    const activeLock = typeof getPidLock === 'function' ? getPidLock() : pidLock;
    if (runOnce || !activeLock || typeof activeLock.isOwner !== 'function') return true;
    if (activeLock.isOwner()) return true;
    superseded = true;
    const newerPid = typeof activeLock.getOwnerPid === 'function' ? activeLock.getOwnerPid() : null;
    console.log(
      `[Daemon] Superseded by newer daemon${newerPid ? ` (PID ${newerPid})` : ''}; shutting down cleanly.`
    );
    closeAll();
    if (typeof onSuperseded === 'function') {
      onSuperseded(newerPid);
    } else {
      process.exit(0);
    }
    return false;
  }

  function resolveParentThemeMode(targetId, channel) {
    let curId = targetId;
    for (let depth = 0; depth < 6 && curId; depth += 1) {
      const meta = targetMetaMap.get(curId);
      const pid = meta?.parentId || null;
      if (pid && targetThemeModes.has(pid)) {
        return targetThemeModes.get(pid);
      }
      curId = pid;
    }
    for (const [id, mode] of targetThemeModes.entries()) {
      const meta = targetMetaMap.get(id);
      if (!channel || !meta?.channel || meta.channel === channel) {
        return mode;
      }
    }
    return '';
  }

  async function relayThemeModeToChildIframes(parentId, channel, mode) {
    if (mode !== 'dark' && mode !== 'light') return;
    for (const [id, entry] of attachedTargets.entries()) {
      if (!entry.isSwarmIframe || !entry.hostConfirmed) continue;
      if (channel && entry.endpoint?.channel && entry.endpoint.channel !== channel) continue;
      if (parentId && entry.parentId && entry.parentId !== parentId) {
        const resolved = resolveParentThemeMode(id, entry.endpoint?.channel);
        if (resolved && resolved !== mode) continue;
      }
      try {
        await entry.send('Runtime.evaluate', {
          expression: `window.__ag_host_theme_mode = ${JSON.stringify(mode)}; if (typeof window.__ag_set_host_theme_mode === 'function') window.__ag_set_host_theme_mode(${JSON.stringify(mode)});`,
          returnByValue: false
        });
        if (entry.updateNewDocScript) {
          await entry.updateNewDocScript();
        }
      } catch {}
    }
  }

  function attachTarget(target, endpoint) {
    const wsUrl = target.webSocketDebuggerUrl;
    if (!wsUrl) return Promise.resolve(false);
    const isSwarmIframe = target.type === 'iframe' && String(target.url || '').startsWith('plugin://swarm--');

    return new Promise((resolveAttach) => {
      let settled = false;
      const finishAttach = (ok) => {
        if (!settled) {
          settled = true;
          resolveAttach(ok);
        }
      };
      let ws = null;
      let pendingCallbacks = new Map();
      const attachTimeout = setTimeout(() => {
        if (ws) {
          try {
            ws.close();
          } catch {}
        }
        for (const [, cb] of pendingCallbacks) cb(null);
        pendingCallbacks.clear();
        attachedTargets.delete(target.id);
        targetThemeModes.delete(target.id);
        finishAttach(false);
      }, 3000);

      try {
        ws = new WebSocket(wsUrl);
        let msgId = 1;
        let activeCascadeIds = [];
        const pushedSessions = new Map();
        let evalScriptId = null;
        let hostConfirmed = isSwarmIframe;
        let currentTargetUrl = target.url || '';

        const parseCascadeIdList = (raw) => {
          const out = [];
          const pushId = (val) => {
            const s = String(val || '').trim();
            if (/^[0-9a-f-]{36}$/i.test(s) && !out.includes(s)) out.push(s);
          };
          if (Array.isArray(raw)) {
            for (const item of raw) pushId(item);
            return out.slice(0, 6);
          }
          const str = String(raw || '').trim();
          if (!str) return out;
          if (str.startsWith('[')) {
            try {
              const parsed = JSON.parse(str);
              if (Array.isArray(parsed)) {
                for (const item of parsed) pushId(item);
                return out.slice(0, 6);
              }
            } catch {}
          }
          for (const part of str.split(/[,\s]+/)) pushId(part);
          return out.slice(0, 6);
        };

        const send = (method, params = {}) =>
          new Promise((resolve) => {
            if (!ws || ws.readyState !== WebSocket.OPEN) return resolve(null);
            const id = msgId++;
            const timer = setTimeout(() => {
              pendingCallbacks.delete(id);
              resolve(null);
            }, 2500);
            pendingCallbacks.set(id, (msg) => {
              clearTimeout(timer);
              resolve(msg);
            });
            try {
              ws.send(JSON.stringify({ id, method, params }));
            } catch {
              clearTimeout(timer);
              pendingCallbacks.delete(id);
              resolve(null);
            }
          });

        const buildEffectiveScript = () => {
          const { cachedInjectScript } = bundleCtrl.getState();
          if (!isSwarmIframe) return cachedInjectScript;
          const inheritedMode = resolveParentThemeMode(target.id, endpoint.channel);
          const preamble = inheritedMode ? `window.__ag_host_theme_mode = ${JSON.stringify(inheritedMode)};\n` : '';
          return `${preamble}${cachedInjectScript}`;
        };

        const canUsePrivilegedBindings = () => {
          if (isSwarmIframe || !hostConfirmed || target.type !== 'page') return false;
          const { activeConfig } = bundleCtrl.getState();
          return sharedIsAllowedOrigin(currentTargetUrl, activeConfig.allowedOrigins);
        };

        const verifyHostTarget = async () => {
          if (isSwarmIframe) return { isHost: true, timedOut: false };
          const { activeConfig } = bundleCtrl.getState();
          if (!sharedIsAllowedOrigin(currentTargetUrl, activeConfig.allowedOrigins)) {
            return { isHost: false, timedOut: false };
          }
          const probe = await send('Runtime.evaluate', {
            expression: HOST_TARGET_PROBE_EXPRESSION,
            returnByValue: true
          });
          if (!probe) return { isHost: false, timedOut: true };
          return { isHost: probe?.result?.result?.value === true, timedOut: false };
        };

        const updateNewDocScript = async () => {
          if (!hostConfirmed) return;
          const { activeConfig } = bundleCtrl.getState();
          if (evalScriptId) {
            await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: evalScriptId });
            evalScriptId = null;
          }
          if (activeConfig.enabled) {
            const addRes = await send('Page.addScriptToEvaluateOnNewDocument', { source: buildEffectiveScript() });
            if (addRes?.result?.identifier) {
              evalScriptId = addRes.result.identifier;
            }
          }
        };

        const inject = async () => {
          if (!hostConfirmed || !checkLockOwnership()) return false;
          const { cachedPatchVersion } = bundleCtrl.getState();
          const res = await send('Runtime.evaluate', {
            expression: buildEffectiveScript(),
            returnByValue: true
          });
          if (res?.error) {
            console.error(`[Daemon] Injection error on ${target.id}:`, res.error.message || res.error);
            return false;
          }
          if (res?.result?.exceptionDetails) {
            console.error(
              `[Daemon] Injection failed on ${target.id}:`,
              res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text
            );
            return false;
          }
          console.log(
            `[Daemon] Injected (${cachedPatchVersion}) into ${isSwarmIframe ? 'swarm iframe' : 'target'} ${target.id} [${endpoint.channel}]`
          );
          return true;
        };

        const syncMetricsForSession = async (force = false) => {
          if (isSwarmIframe || !hostConfirmed) return;
          const { activeConfig } = bundleCtrl.getState();
          if (!hasSqlite() || !activeConfig.modules.metrics || !activeConfig.enabled) return;

          if (activeCascadeIds.length === 0 || force) {
            const evalRes = await send('Runtime.evaluate', {
              expression: `(function(){
                if (typeof window.__ag_get_watched_cascade_ids === 'function') {
                  const list = window.__ag_get_watched_cascade_ids();
                  if (Array.isArray(list)) return list;
                }
                const out = [];
                const add = (id) => {
                  const s = String(id || '').trim();
                  if (/^[0-9a-f-]{36}$/i.test(s) && !out.includes(s)) out.push(s);
                };
                if (window.__ag_watched_cascade_id) add(window.__ag_watched_cascade_id);
                document.querySelectorAll('[data-testid="conversation-view"]').forEach((el) => {
                  add(el.getAttribute('data-cascade-id') || el.getAttribute('data-quotable-pane-cascade-id'));
                });
                const m = window.location.pathname.match(/\\/c\\/([0-9a-f-]{36})/i);
                if (m) {
                  add(m[1]);
                } else if (!document.querySelector('[data-testid="home-greeting"], [data-testid="home-splash-content"]')) {
                  const el = document.querySelector('[data-testid=conversation-row-sidebar][data-selected=true]');
                  if (el) add(el.getAttribute('data-cascade-id'));
                }
                document.querySelectorAll('[data-testid="side-question-tab-conversation"][data-cascade-id]').forEach((el) => {
                  if (!el.querySelector('[data-testid="side-question-tab-empty"]')) {
                    add(el.getAttribute('data-cascade-id'));
                  }
                });
                return out;
              })()`,
              returnByValue: true
            });
            const detected = parseCascadeIdList(evalRes?.result?.result?.value);
            activeCascadeIds = detected;
            for (const existingCid of [...pushedSessions.keys()]) {
              if (!activeCascadeIds.includes(existingCid)) {
                pushedSessions.delete(existingCid);
              }
            }
          }
          if (activeCascadeIds.length === 0) return;

          for (const cid of activeCascadeIds) {
            const prev = pushedSessions.get(cid) || { hash: '', pendingActive: false };
            let rawSig = getDbSignature(cid, endpoint.conversationsDir);
            let remoteSource = null;
            if (!rawSig && activeConfig.modules?.sshRemote === true) {
              remoteSource = sshRemoteCtrl.getRemoteMetricsSource(cid, {
                sshHosts: activeConfig.sshHosts,
                force
              });
              if (remoteSource?.sig && typeof remoteSource.openDb === 'function') {
                rawSig = remoteSource.sig;
              }
            }
            rawSig = rawSig || 'empty';
            const isRemote = Boolean(remoteSource?.sig && typeof remoteSource.openDb === 'function');
            const lsSig = prev.pendingActive && !isRemote ? getLsLogSig(endpoint.lsLogFile) : '';
            const sessionKey = `${cid}@${rawSig}|lim:${activeConfig.manualContextLimit || 0}:${activeConfig.fallbackContextLimit || 256000}|ly:${activeConfig.telemetryLayout}:${activeConfig.telemetryCacheMode}${lsSig ? `|ls:${lsSig}` : ''}`;
            if (!force && sessionKey === prev.hash) continue;

            const payload = metricsReader.parseConversationMetrics(
              cid,
              endpoint.conversationsDir,
              isRemote
                ? {
                    cacheKey: `ssh://${remoteSource.host || 'remote'}/${cid}`,
                    rawDbSig: remoteSource.sig,
                    openDb: remoteSource.openDb,
                    lsLogFile: '',
                    lsSig: ''
                  }
                : {
                    lsLogFile: endpoint.lsLogFile,
                    lsSig
                  }
            );
            if (!payload || payload.transientError) {
              if (force && payload?.cachedPayload) {
                await send('Runtime.evaluate', {
                  expression: `(window.__ag_last_daemon_hb = Date.now(), window.__ag_render_metrics && window.__ag_render_metrics(${JSON.stringify(payload.cachedPayload)}))`,
                  returnByValue: false
                });
              }
              continue;
            }

            const nextPendingActive = Boolean(
              payload.stats &&
                (payload.stats.generatingPending || payload.stats.compactingNow || payload.stats.pendingRetrying)
            );
            await send('Runtime.evaluate', {
              expression: `(window.__ag_last_daemon_hb = Date.now(), window.__ag_render_metrics && window.__ag_render_metrics(${JSON.stringify(payload)}))`,
              returnByValue: false
            });
            pushedSessions.set(cid, { hash: sessionKey, pendingActive: nextPendingActive });
          }
        };

        const checkAndInject = async () => {
          if (!hostConfirmed || !checkLockOwnership()) return;
          try {
            const { activeConfig, cachedPatchVersion } = bundleCtrl.getState();
            const checkRes = await send('Runtime.evaluate', {
              expression:
                '((window.__ag_last_daemon_hb = Date.now()), window.__ag_refresh_wait_ui && window.__ag_refresh_wait_ui(), window.__ag_patch_version === ' +
                JSON.stringify(cachedPatchVersion) +
                ' && (' +
                JSON.stringify(!activeConfig.enabled) +
                ' || (window.__ag_body_ready === true && !!document.getElementById("ag-codex-theme"))))',
              returnByValue: true
            });
            if (checkRes?.result?.result?.value !== true) {
              await inject();
              await syncMetricsForSession(true);
            }
          } catch {}
        };

        let initialAttachDone = false;
        let navDebounceTimer = null;

        ws.addEventListener('open', async () => {
          try {
            await send('Page.enable');
            await send('Runtime.enable');

            const { isHost, timedOut } = await verifyHostTarget();
            if (!isHost) {
              const origin = getTargetOriginKey(currentTargetUrl);
              skippedNonHostTargets.set(
                target.id,
                getNextSkippedTargetEntry(skippedNonHostTargets.get(target.id), {
                  origin,
                  nowMs: Date.now(),
                  timedOut
                })
              );
              try {
                ws.close();
              } catch {}
              clearTimeout(attachTimeout);
              finishAttach(false);
              return;
            }
            skippedNonHostTargets.delete(target.id);
            hostConfirmed = true;
            const entryRef = attachedTargets.get(target.id);
            if (entryRef) entryRef.hostConfirmed = true;
            hadAttachedTarget = true;
            fastWatchUntilMs = 0;
            if (!isSwarmIframe && typeof cdpRelaunchCtrl.markCdpAttached === 'function') {
              cdpRelaunchCtrl.markCdpAttached(endpoint.channel);
            }

            console.log(
              `[Daemon] Attached ${isSwarmIframe ? 'swarm iframe' : 'target'}: ${target.id} (${target.title || 'Untitled'}) [${endpoint.channel}]`
            );
            if (!isSwarmIframe) {
              await send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
              await send('Runtime.addBinding', { name: '__agRequestMetrics' });
              await send('Runtime.addBinding', { name: '__agSyncHostThemeMode' });
              await send('Runtime.addBinding', { name: '__agRequestPromptSuggestion' });
              await send('Runtime.addBinding', { name: '__agRequestActivityPreviews' });
              await send('Runtime.addBinding', { name: '__agRequestUsageAnalytics' });
              await send('Runtime.addBinding', { name: '__agGetSettingsState' });
              await send('Runtime.addBinding', { name: '__agUpdateSettings' });
              await send('Runtime.addBinding', { name: '__agOpenExternalUrl' });
              await send('Runtime.addBinding', { name: '__agCheckPluginUpdate' });
              await send('Runtime.addBinding', { name: '__agApplyPluginUpdate' });
            }
            await updateNewDocScript();
            const ok = await inject();
            if (!isSwarmIframe) {
              const modeRes = await send('Runtime.evaluate', {
                expression: `document.documentElement ? (document.documentElement.getAttribute('data-ag-theme-mode') || '') : ''`,
                returnByValue: true
              });
              const resolvedMode = String(modeRes?.result?.result?.value || '').trim();
              if (resolvedMode === 'dark' || resolvedMode === 'light') {
                targetThemeModes.set(target.id, resolvedMode);
              }
            }
            await syncMetricsForSession(true);
            initialAttachDone = true;
            clearTimeout(attachTimeout);
            finishAttach(ok);
          } catch {
            clearTimeout(attachTimeout);
            try {
              ws.close();
            } catch {}
            finishAttach(false);
          }
        });

        ws.addEventListener('message', (event) => {
          try {
            const msg = JSON.parse(String(event.data));
            if (msg.id && pendingCallbacks.has(msg.id)) {
              const cb = pendingCallbacks.get(msg.id);
              pendingCallbacks.delete(msg.id);
              cb(msg);
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agRequestMetrics') {
              if (!canUsePrivilegedBindings()) return;
              const nextIds = parseCascadeIdList(msg.params.payload);
              activeCascadeIds = nextIds;
              for (const existingCid of [...pushedSessions.keys()]) {
                if (!activeCascadeIds.includes(existingCid)) {
                  pushedSessions.delete(existingCid);
                }
              }
              if (activeCascadeIds.length > 0) {
                for (const cid of activeCascadeIds) {
                  const prev = pushedSessions.get(cid);
                  if (prev) pushedSessions.set(cid, { hash: '', pendingActive: prev.pendingActive });
                }
                void syncMetricsForSession(true).catch(() => {});
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agSyncHostThemeMode') {
              if (!canUsePrivilegedBindings()) return;
              const nextMode = String(msg.params.payload || '').trim();
              if (nextMode === 'dark' || nextMode === 'light') {
                const prevMode = targetThemeModes.get(target.id);
                targetThemeModes.set(target.id, nextMode);
                if (prevMode !== nextMode) {
                  void relayThemeModeToChildIframes(target.id, endpoint.channel, nextMode).catch(() => {});
                }
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agRequestPromptSuggestion') {
              if (!canUsePrivilegedBindings()) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const replyPromptSuggestion = async (outObj) => {
                if (ws.readyState !== WebSocket.OPEN) return;
                const payloadJson = JSON.stringify(outObj)
                  .replace(/\u2028/g, '\\u2028')
                  .replace(/\u2029/g, '\\u2029');
                try {
                  await send('Runtime.evaluate', {
                    expression: `if (typeof window.__ag_on_prompt_suggestion === 'function') { window.__ag_on_prompt_suggestion(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                    returnByValue: false
                  });
                } catch {}
              };
              const { activeConfig } = bundleCtrl.getState();
              if (!promptSuggester || !activeConfig.enabled || !activeConfig.modules.promptSuggestions) {
                if (reqId) {
                  void replyPromptSuggestion({ ok: false, completed: false, suggestion: '' });
                }
                return;
              }
              const fingerprint = String(req?.fingerprint || '').trim();
              const conversationId = String(req?.conversationId || '').trim().slice(0, 128);
              const scopeId = conversationId || (target && target.id ? `target:${target.id}` : '');
              const lastUser = sliceTailUtf16(req?.lastUser, 600);
              const lastAssistant = sliceTailUtf16(req?.lastAssistant, 1405);
              void (async () => {
                let out;
                try {
                  if (typeof promptSuggester.suggestWithMeta === 'function') {
                    const res = await promptSuggester.suggestWithMeta({
                      fingerprint,
                      conversationId,
                      scopeId,
                      lastUser,
                      lastAssistant
                    });
                    out = {
                      ok: true,
                      completed: Boolean(res?.completed),
                      suggestion: String(res?.suggestion || '')
                    };
                  } else {
                    const suggestion = await promptSuggester.suggest({
                      fingerprint,
                      conversationId,
                      scopeId,
                      lastUser,
                      lastAssistant
                    });
                    out = { ok: true, completed: true, suggestion: String(suggestion || '') };
                  }
                } catch (err) {
                  out = {
                    ok: false,
                    completed: false,
                    suggestion: '',
                    error: err?.message || String(err || 'prompt suggestion failed')
                  };
                }
                await replyPromptSuggestion(out);
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agRequestActivityPreviews') {
              if (!canUsePrivilegedBindings()) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const replyActivityPreviews = async (outObj) => {
                if (ws.readyState !== WebSocket.OPEN) return;
                const payloadJson = JSON.stringify(outObj)
                  .replace(/\u2028/g, '\\u2028')
                  .replace(/\u2029/g, '\\u2029');
                try {
                  await send('Runtime.evaluate', {
                    expression: `if (typeof window.__ag_on_activity_previews === 'function') { window.__ag_on_activity_previews(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                    returnByValue: false
                  });
                } catch {}
              };
              const { activeConfig } = bundleCtrl.getState();
              if (!activityPreviewReader || !activeConfig.enabled || !activeConfig.modules?.activityView) {
                if (reqId) {
                  void replyActivityPreviews({
                    ok: false,
                    sqliteAvailable: Boolean(activityPreviewReader),
                    previews: {}
                  });
                }
                return;
              }
              const cascadeIds = Array.isArray(req?.cascadeIds) ? req.cascadeIds : [];
              void (async () => {
                let out;
                try {
                  out = activityPreviewReader.getActivityPreviews(cascadeIds, endpoint.conversationsDir);
                } catch (err) {
                  out = { ok: false, previews: {}, error: err?.message || String(err || 'preview read failed') };
                }
                await replyActivityPreviews(out);
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agRequestUsageAnalytics') {
              if (!canUsePrivilegedBindings() || ws.readyState !== WebSocket.OPEN) return;
              let req;
              try {
                req = JSON.parse(msg.params.payload);
              } catch {
                return;
              }
              if (typeof req?.reqId !== 'string' || !req.reqId) return;
              const reqId = req.reqId;
              const replyUsageAnalytics = async (outObj) => {
                if (ws.readyState !== WebSocket.OPEN) return;
                const args = [reqId, outObj].map((value) =>
                  JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
                );
                try {
                  await send('Runtime.evaluate', {
                    expression: `if (typeof window.__ag_on_usage_analytics === 'function') { window.__ag_on_usage_analytics(${args.join(', ')}); }`,
                    returnByValue: false
                  });
                } catch {}
              };
              const { activeConfig } = bundleCtrl.getState();
              if (!usageAnalyticsReader || !activeConfig.enabled || !activeConfig.modules?.usageAnalytics) {
                void replyUsageAnalytics({ ok: false, sqliteAvailable: Boolean(usageAnalyticsReader), error: 'disabled' });
                return;
              }
              void (async () => {
                try {
                  const host = typeof req.host === 'string' ? req.host.trim() : '';
                  const out = host
                    ? await usageAnalyticsReader.getRemoteUsageAnalytics(host, request =>
                      sshRemoteCtrl.requestUsage?.(host, request, bundleCtrl.getState().activeConfig), req)
                    : await usageAnalyticsReader.getUsageAnalytics(endpoint.conversationsDir, req);
                  await replyUsageAnalytics(out);
                } catch (err) {
                  await replyUsageAnalytics({ ok: false, error: err?.message || 'Usage scan failed' });
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agOpenExternalUrl') {
              if (!canUsePrivilegedBindings()) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const key = String(req?.key || '').trim();
              if (key) openAllowlistedExternalLink(key);
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agCheckPluginUpdate') {
              if (!canUsePrivilegedBindings()) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              void (async () => {
                let out;
                try {
                  out = await checkForUpdates({ targetDir: ROOT_DIR });
                } catch (err) {
                  out = { ok: false, status: 'error', error: err?.message || String(err || 'Check failed') };
                }
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out)
                    .replace(/\u2028/g, '\\u2028')
                    .replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_settings_state === 'function') { window.__ag_on_settings_state(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agApplyPluginUpdate') {
              if (!canUsePrivilegedBindings()) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const ref = typeof req?.ref === 'string' && req.ref.trim() ? req.ref.trim() : 'main';
              void (async () => {
                let out;
                if (!isValidUpdateRef(ref)) {
                  out = { ok: false, applied: false, error: `Invalid update ref: ${ref.slice(0, 64)}` };
                } else if (updateApplyInFlight) {
                  out = { ok: false, applied: false, error: 'Update already in progress' };
                } else {
                  updateApplyInFlight = true;
                  let keepLockForRestart = false;
                  try {
                    out = await applyPluginUpdate({ targetDir: ROOT_DIR, ref, scheduleRestart: true });
                    keepLockForRestart = Boolean(out?.ok && out?.restarting);
                  } catch (err) {
                    out = { ok: false, applied: false, error: err?.message || String(err || 'Update failed') };
                  } finally {
                    if (keepLockForRestart) {
                      setTimeout(() => {
                        updateApplyInFlight = false;
                      }, 18000).unref?.();
                    } else {
                      updateApplyInFlight = false;
                    }
                  }
                }
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out)
                    .replace(/\u2028/g, '\\u2028')
                    .replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_settings_state === 'function') { window.__ag_on_settings_state(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agGetSettingsState') {
              if (!canUsePrivilegedBindings()) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const includeModels = req?.includeModels !== false;
              const refreshModels = Boolean(req?.refreshModels);
              const forceReload = Boolean(req?.forceReload);
              void (async () => {
                if (forceReload) {
                  try {
                    bundleCtrl.rebuildBundleIfNeeded(true);
                  } catch {}
                  if (promptSuggester && typeof promptSuggester.syncState === 'function') {
                    try {
                      promptSuggester.syncState({ refreshBin: true });
                    } catch {}
                  }
                  if (sshRemoteCtrl && typeof sshRemoteCtrl.syncState === 'function') {
                    try {
                      const stCfg = bundleCtrl.getState().activeConfig;
                      sshRemoteCtrl.syncState({
                        enabled: Boolean(stCfg.enabled && stCfg.modules?.sshRemote),
                        sshHosts: stCfg.sshHosts
                      });
                    } catch {}
                  }
                  for (const entry of attachedTargets.values()) {
                    if (!entry.hostConfirmed) continue;
                    try {
                      if (entry.updateNewDocScript) await entry.updateNewDocScript();
                      if (entry.inject) await entry.inject();
                      if (entry.syncMetricsForSession) await entry.syncMetricsForSession(true);
                    } catch {}
                  }
                }
                const { activeConfig, cachedPatchVersion } = bundleCtrl.getState();
                const forceListModels = includeModels && (refreshModels || forceReload);
                if (
                  !forceListModels &&
                  promptSuggester &&
                  typeof promptSuggester.getStatus === 'function' &&
                  !promptSuggester.getStatus().available
                ) {
                  promptSuggester.getStatus({ refresh: true });
                }
                let modelsInfo = null;
                if (includeModels && promptSuggester && typeof promptSuggester.listModels === 'function') {
                  try {
                    modelsInfo = await promptSuggester.listModels({ force: refreshModels || forceReload });
                  } catch {}
                }
                let agyStatus =
                  promptSuggester && typeof promptSuggester.getStatus === 'function'
                    ? promptSuggester.getStatus({ refresh: !includeModels && (refreshModels || forceReload) })
                    : { available: false, running: false, starting: false, ready: false, warmed: false, activeModel: '' };
                if (
                  activeConfig.enabled &&
                  activeConfig.modules?.promptSuggestions &&
                  agyStatus.available &&
                  !agyStatus.running &&
                  !agyStatus.starting &&
                  (refreshModels || forceReload) &&
                  promptSuggester &&
                  typeof promptSuggester.syncState === 'function'
                ) {
                  try {
                    promptSuggester.syncState({ resetError: true, eagerStart: true });
                    agyStatus = promptSuggester.getStatus();
                  } catch {}
                }
                let installedFonts = null;
                try {
                  installedFonts = scanUserInstalledFonts({ force: forceReload });
                } catch {}
                const out = {
                  ok: true,
                  version: cachedPatchVersion,
                  config: {
                    enabled: activeConfig.enabled,
                    telemetryLayout: activeConfig.telemetryLayout,
                    telemetryCacheMode: activeConfig.telemetryCacheMode,
                    quotaStyle: activeConfig.quotaStyle,
                    quotaOtherStyle: activeConfig.quotaOtherStyle,
                    activityView: activeConfig.activityView,
                    fonts: Object.assign({ mode: 'global', global: '', ui: '', chat: '', code: '' }, activeConfig.fonts || {}),
                    promptSuggestionModel: activeConfig.promptSuggestionModel,
                    sshHosts: Array.isArray(activeConfig.sshHosts) ? activeConfig.sshHosts : [],
                    modules: Object.assign({}, activeConfig.modules)
                  },
                  agyStatus,
                  modelsInfo,
                  installedFonts
                };
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out)
                    .replace(/\u2028/g, '\\u2028')
                    .replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_settings_state === 'function') { window.__ag_on_settings_state(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agUpdateSettings') {
              if (!canUsePrivilegedBindings()) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const patch = req?.patch && typeof req.patch === 'object' ? req.patch : {};
              void (async () => {
                const writeRes =
                  typeof bundleCtrl.updateUserConfig === 'function'
                    ? bundleCtrl.updateUserConfig(patch)
                    : { ok: false, error: 'updateUserConfig unavailable' };
                if (writeRes.ok) {
                  if (promptSuggester && typeof promptSuggester.syncState === 'function') {
                    promptSuggester.syncState({
                      refreshBin: Boolean(patch?.modules?.promptSuggestions),
                      resetError: Boolean(patch?.modules?.promptSuggestions || patch?.promptSuggestionModel),
                      eagerStart: false
                    });
                  }
                  const { activeConfig } = bundleCtrl.getState();
                  if (sshRemoteCtrl && typeof sshRemoteCtrl.syncState === 'function') {
                    sshRemoteCtrl.syncState({
                      enabled: Boolean(activeConfig.enabled && activeConfig.modules?.sshRemote),
                      sshHosts: activeConfig.sshHosts
                    });
                  }
                  if (!activeConfig.enabled) {
                    targetThemeModes.clear();
                  }
                  const patchKeys = Object.keys(patch || {});
                  const isActivityPrefsOnly = patchKeys.length === 1 && patchKeys[0] === 'activityView';
                  for (const entry of attachedTargets.values()) {
                    if (!entry.hostConfirmed) continue;
                    try {
                      if (entry.updateNewDocScript) await entry.updateNewDocScript();
                      if (!isActivityPrefsOnly) {
                        if (entry.inject) await entry.inject();
                        if (entry.syncMetricsForSession) await entry.syncMetricsForSession(true);
                      }
                    } catch {}
                  }
                  if (isActivityPrefsOnly) {
                    await broadcastActivityPrefs(activeConfig.activityView, target.id);
                  } else {
                    lastSyncedActivityViewJson = JSON.stringify(activeConfig.activityView || {});
                  }
                }
                const { activeConfig, cachedPatchVersion } = bundleCtrl.getState();
                const agyStatus =
                  promptSuggester && typeof promptSuggester.getStatus === 'function'
                    ? promptSuggester.getStatus()
                    : { available: false, running: false, starting: false, ready: false, warmed: false, activeModel: '' };
                const out = {
                  ok: Boolean(writeRes.ok),
                  error: writeRes.error || '',
                  version: cachedPatchVersion,
                  config: {
                    enabled: activeConfig.enabled,
                    telemetryLayout: activeConfig.telemetryLayout,
                    telemetryCacheMode: activeConfig.telemetryCacheMode,
                    quotaStyle: activeConfig.quotaStyle,
                    quotaOtherStyle: activeConfig.quotaOtherStyle,
                    activityView: activeConfig.activityView,
                    fonts: Object.assign({ mode: 'global', global: '', ui: '', chat: '', code: '' }, activeConfig.fonts || {}),
                    promptSuggestionModel: activeConfig.promptSuggestionModel,
                    sshHosts: Array.isArray(activeConfig.sshHosts) ? activeConfig.sshHosts : [],
                    modules: Object.assign({}, activeConfig.modules)
                  },
                  agyStatus
                };
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = JSON.stringify(out)
                    .replace(/\u2028/g, '\\u2028')
                    .replace(/\u2029/g, '\\u2029');
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_settings_state === 'function') { window.__ag_on_settings_state(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (!initialAttachDone) return;
            if (!isSwarmIframe && hostConfirmed) {
              const { activeConfig } = bundleCtrl.getState();
              if (
                shouldTriggerImmediateTargetDiscovery(msg, attachedTargets, {
                  allowedOrigins: activeConfig.allowedOrigins,
                  skippedTargets: skippedNonHostTargets
                })
              ) {
                if (msg.method === 'Page.frameAttached') {
                  const nowMs = Date.now();
                  if (nowMs - lastFrameAttachedDiscoveryMs >= FRAME_ATTACHED_COOLDOWN_MS) {
                    lastFrameAttachedDiscoveryMs = nowMs;
                    scheduleImmediateTargetDiscovery(60);
                  }
                } else {
                  scheduleImmediateTargetDiscovery(60);
                }
                return;
              }
            }
            if (
              msg.method === 'Page.frameNavigated' ||
              msg.method === 'Page.loadEventFired' ||
              msg.method === 'Page.domContentEventFired'
            ) {
              if (msg.method === 'Page.frameNavigated' && msg.params?.frame && !msg.params.frame.parentId && msg.params.frame.url) {
                currentTargetUrl = String(msg.params.frame.url);
                const { activeConfig } = bundleCtrl.getState();
                if (!isSwarmIframe && !sharedIsAllowedOrigin(currentTargetUrl, activeConfig.allowedOrigins)) {
                  hostConfirmed = false;
                  const entryRef = attachedTargets.get(target.id);
                  if (entryRef) entryRef.hostConfirmed = false;
                  try {
                    ws.close();
                  } catch {}
                  return;
                }
              }
              if (!msg.params?.frame || !msg.params.frame.parentId) {
                if (navDebounceTimer) clearTimeout(navDebounceTimer);
                navDebounceTimer = setTimeout(() => {
                  navDebounceTimer = null;
                  checkAndInject();
                }, 120);
              }
            }
          } catch {}
        });

        const closeHandler = () => {
          clearTimeout(attachTimeout);
          if (navDebounceTimer) {
            clearTimeout(navDebounceTimer);
            navDebounceTimer = null;
          }
          for (const [, cb] of pendingCallbacks) cb(null);
          pendingCallbacks.clear();
          const wasAttached = attachedTargets.delete(target.id);
          targetThemeModes.delete(target.id);
          if (wasAttached && hadAttachedTarget && attachedTargets.size === 0 && !runOnce && !superseded) {
            triggerFastWatch(30000);
            syncIdleLaunchWatchers(bundleCtrl.getState().activeConfig);
          }
          finishAttach(false);
        };
        ws.addEventListener('close', closeHandler);
        ws.addEventListener('error', closeHandler);

        attachedTargets.set(target.id, {
          ws,
          send,
          updateNewDocScript,
          inject,
          checkAndInject,
          syncMetricsForSession,
          endpoint,
          isSwarmIframe,
          parentId: target.parentId || null,
          hostConfirmed,
          updateTargetUrl: (u) => {
            if (u) currentTargetUrl = u;
          }
        });
      } catch {
        clearTimeout(attachTimeout);
        finishAttach(false);
      }
    });
  }

  async function sync() {
    if (isSyncing) return;
    if (!checkLockOwnership()) return;
    closed = false;
    isSyncing = true;
    syncTickCount = (syncTickCount + 1) % 6000;
    try {
      if (syncTickCount % 24 === 1) trimDaemonLogsIfNeeded(runOnce);
      const bundleChanged = bundleCtrl.rebuildBundleIfNeeded();
      if (promptSuggester && typeof promptSuggester.syncState === 'function') {
        promptSuggester.syncState();
      }
      const { activeConfig } = bundleCtrl.getState();
      const curActivityViewJson = JSON.stringify(activeConfig.activityView || {});
      const activityPrefsChangedOnDisk = Boolean(
        bundleChanged && lastSyncedActivityViewJson && curActivityViewJson !== lastSyncedActivityViewJson
      );
      if (!lastSyncedActivityViewJson) {
        lastSyncedActivityViewJson = curActivityViewJson;
      }
      const sshEnabled = Boolean(activeConfig.enabled && activeConfig.modules?.sshRemote);
      if (sshRemoteCtrl && typeof sshRemoteCtrl.syncState === 'function') {
        sshRemoteCtrl.syncState({
          enabled: sshEnabled,
          sshHosts: activeConfig.sshHosts
        });
      }
      if (usageAnalyticsReader && typeof usageAnalyticsReader.syncRemoteHosts === 'function') {
        usageAnalyticsReader.syncRemoteHosts(sshEnabled ? activeConfig.sshHosts : []);
      }
      if (!activeConfig.enabled) {
        targetThemeModes.clear();
      }
      const shouldHeartbeatCheck = bundleChanged || syncTickCount % 6 === 1;
      const nowMs = Date.now();
      const shouldDiscoverTargets =
        runOnce ||
        bundleChanged ||
        attachedTargets.size === 0 ||
        nowMs - lastTargetDiscoveryMs >= TARGET_DISCOVERY_INTERVAL_MS;

      if (!shouldDiscoverTargets) {
        for (const entry of attachedTargets.values()) {
          if (!entry.hostConfirmed) continue;
          if (shouldHeartbeatCheck && entry.checkAndInject) await entry.checkAndInject();
          if (entry.syncMetricsForSession) await entry.syncMetricsForSession(false);
        }
        return;
      }

      lastTargetDiscoveryMs = nowMs;
      clearImmediateDiscoveryTimer();
      pendingImmediateDiscovery = false;
      const activeTargetIds = new Set();
      const seenRawTargetIds = new Set();
      const reachableChannels = new Set();
      const fallbackProbedEndpoints = [];
      const pendingPages = [];
      const pendingIframes = [];
      const probedPorts = new Set();

      for (const endpoint of activeConfig.endpoints) {
        const port = readPortFromFile(endpoint.portFile);
        let targets = [];
        let usedFallbackPort = false;
        if (port && !probedPorts.has(port)) {
          probedPorts.add(port);
          targets = await fetchTargetsFromPort(port);
        }
        if (
          targets.length === 0 &&
          endpoint.channelInstalled !== false &&
          endpoint.fallbackPort &&
          !probedPorts.has(endpoint.fallbackPort) &&
          (runOnce || nowMs >= (fallbackBackoffUntil.get(endpoint.fallbackPort) || 0))
        ) {
          probedPorts.add(endpoint.fallbackPort);
          usedFallbackPort = true;
          targets = await fetchTargetsFromPort(endpoint.fallbackPort);
          if (targets.length === 0) {
            fallbackBackoffUntil.set(endpoint.fallbackPort, nowMs + 10000);
          }
        }
        if (targets.length === 0) continue;
        if (!usedFallbackPort) {
          reachableChannels.add(endpoint.channel);
        } else {
          fallbackProbedEndpoints.push(endpoint);
        }

        for (const t of targets) {
          if (!t?.id) continue;
          seenRawTargetIds.add(t.id);
          targetMetaMap.set(t.id, { type: t.type, parentId: t.parentId || null, channel: endpoint.channel });
          const skipped = skippedNonHostTargets.get(t.id);
          if (
            skipped &&
            (!sharedIsAllowedOrigin(t.url, activeConfig.allowedOrigins) ||
              getTargetOriginKey(t.url) !== skipped.origin)
          ) {
            skippedNonHostTargets.delete(t.id);
          }
        }

        const pages = targets.filter(
          (t) =>
            (t.type === 'page' || (t.type === 'iframe' && String(t.url || '').startsWith('plugin://swarm--'))) &&
            t.webSocketDebuggerUrl &&
            !String(t.url || '').startsWith('devtools://') &&
            sharedIsAllowedOrigin(t.url, activeConfig.allowedOrigins) &&
            !String(t.title || '').includes('Launchpad') &&
            !isSkippedTargetCoolingDown(skippedNonHostTargets.get(t.id), getTargetOriginKey(t.url), nowMs)
        );

        for (const page of pages) {
          activeTargetIds.add(page.id);
          if (page.type === 'iframe') {
            pendingIframes.push({ page, endpoint });
          } else {
            pendingPages.push({ page, endpoint });
          }
        }
      }

      const syncTargetBatch = async (items) => {
        const attachPromises = [];
        for (const { page, endpoint } of items) {
          if (!attachedTargets.has(page.id)) {
            attachPromises.push(attachTarget(page, endpoint));
          } else {
            const entry = attachedTargets.get(page.id);
            entry.endpoint = endpoint;
            entry.parentId = page.parentId || entry.parentId || null;
            entry.updateTargetUrl?.(page.url);
            if (entry.hostConfirmed) {
              if (bundleChanged && entry.updateNewDocScript) {
                await entry.updateNewDocScript();
              }
              if (shouldHeartbeatCheck && entry.checkAndInject) await entry.checkAndInject();
              if (entry.syncMetricsForSession) await entry.syncMetricsForSession(bundleChanged);
            }
          }
        }
        if (attachPromises.length > 0) {
          await Promise.allSettled(attachPromises);
        }
      };

      await syncTargetBatch(pendingPages);
      await syncTargetBatch(pendingIframes);
      if (activityPrefsChangedOnDisk) {
        await broadcastActivityPrefs(activeConfig.activityView, null);
      }

      for (const [id, entry] of attachedTargets.entries()) {
        if (!activeTargetIds.has(id)) {
          try {
            entry.ws.close();
          } catch {}
          attachedTargets.delete(id);
          targetThemeModes.delete(id);
        }
      }

      const confirmedHostChannels = new Set();
      for (const entry of attachedTargets.values()) {
        if (entry.hostConfirmed && entry.endpoint?.channel) {
          confirmedHostChannels.add(entry.endpoint.channel);
          reachableChannels.add(entry.endpoint.channel);
        }
      }
      for (const ep of fallbackProbedEndpoints) {
        if (confirmedHostChannels.has(ep.channel)) {
          fallbackBackoffUntil.delete(ep.fallbackPort);
        } else {
          fallbackBackoffUntil.set(ep.fallbackPort, nowMs + 10000);
        }
      }

      if (attachedTargets.size === 0) {
        const relaunched = cdpRelaunchCtrl.maybeAutoRelaunchColdStartWithoutCdp({
          activeConfig,
          safeMode,
          runOnce,
          rootDir: ROOT_DIR,
          reachableChannels
        });
        if (relaunched) {
          triggerFastWatch(20000);
        }
      }

      if (seenRawTargetIds.size > 0) {
        for (const id of skippedNonHostTargets.keys()) {
          if (!seenRawTargetIds.has(id)) skippedNonHostTargets.delete(id);
        }
        for (const id of targetMetaMap.keys()) {
          if (!seenRawTargetIds.has(id)) targetMetaMap.delete(id);
        }
      } else if (attachedTargets.size === 0) {
        targetMetaMap.clear();
      }
    } finally {
      isSyncing = false;
      syncIdleLaunchWatchers(bundleCtrl.getState().activeConfig);
      if (pendingImmediateDiscovery && !runOnce && !superseded && !closed) {
        pendingImmediateDiscovery = false;
        lastTargetDiscoveryMs = 0;
        scheduleImmediateTargetDiscovery(30);
      }
    }
  }

  function closeAll() {
    closed = true;
    pendingImmediateDiscovery = false;
    clearImmediateDiscoveryTimer();
    closeIdleLaunchWatchers();
    if (promptSuggester && typeof promptSuggester.stop === 'function') {
      promptSuggester.stop({ terminateAll: true });
    }
    if (sshRemoteCtrl && typeof sshRemoteCtrl.stop === 'function') {
      sshRemoteCtrl.stop();
    }
    for (const [, entry] of attachedTargets.entries()) {
      try {
        entry.ws.close();
      } catch {}
    }
    attachedTargets.clear();
    targetThemeModes.clear();
  }

  function getNextSyncDelayMs() {
    if (!runOnce && attachedTargets.size === 0 && Date.now() < fastWatchUntilMs) {
      return FAST_WATCH_INTERVAL_MS;
    }
    return NORMAL_SYNC_INTERVAL_MS;
  }

  return { sync, closeAll, getNextSyncDelayMs };
}
