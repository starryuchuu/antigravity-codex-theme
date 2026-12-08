/**
 * tests/daemon-security-p0-p1.test.mjs — P0 + P1 Security, Concurrency & Reliability Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import {
  sanitizeChannelKey,
  getPrivateRuntimeDir,
  getCdpRelaunchGuardPath,
  getDaemonLogPaths,
  isAllowedOrigin
} from '../core/shared.mjs';
import {
  HOST_TARGET_PROBE_EXPRESSION,
  acquireDaemonPidLock,
  trimLogFileIfOversized
} from '../core/daemon/cdp-bridge.mjs';
import {
  CDP_RELAUNCH_GUARD_FILE,
  buildPosixPsArgs,
  validateLaunchExecutablePath,
  writeJsonGuardAtomic
} from '../core/daemon/cdp-relaunch.mjs';
import {
  isValidUpdateRef,
  buildRawGitHubUrl,
  applyPluginUpdate
} from '../core/daemon/updater.mjs';
import { readRecentLsRetryInfo } from '../core/daemon/ls-log.mjs';
import { createSshRemoteController, REMOTE_SERVE_CMD } from '../core/daemon/ssh-remote.mjs';
import { createPromptSuggestionEngine } from '../core/daemon/prompt-suggest.mjs';

test('shared.mjs sanitizeChannelKey enforces strict allowlist and blocks traversal', () => {
  assert.equal(sanitizeChannelKey('stable'), 'stable');
  assert.equal(sanitizeChannelKey('Insiders'), 'insiders');
  assert.equal(sanitizeChannelKey('default'), 'default');
  assert.equal(sanitizeChannelKey(''), 'default');
  assert.equal(sanitizeChannelKey(null), 'default');
  assert.equal(sanitizeChannelKey('../../evil'), 'default');
  assert.equal(sanitizeChannelKey('stable/../insiders'), 'default');
  assert.equal(sanitizeChannelKey('foo\\bar'), 'default');
  assert.equal(sanitizeChannelKey('custom-channel'), 'default');
});

test('shared.mjs private runtime dir, guard path, and macOS log paths stay under customHome', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-priv-home-'));
  try {
    const runDir = getPrivateRuntimeDir(tmpHome);
    assert.equal(runDir, path.join(tmpHome, '.gemini', 'antigravity', 'codex-theme', 'run'));
    assert.equal(fs.existsSync(runDir), true);

    const guardPath = getCdpRelaunchGuardPath(tmpHome);
    assert.equal(guardPath, path.join(runDir, 'cdp-relaunch-guard.json'));

    const darwinLogs = getDaemonLogPaths(tmpHome, { platform: 'darwin' });
    assert.ok(darwinLogs);
    assert.equal(darwinLogs.out, path.join(tmpHome, 'Library', 'Logs', 'antigravity-codex-theme', 'daemon.log'));
    assert.equal(darwinLogs.err, path.join(tmpHome, 'Library', 'Logs', 'antigravity-codex-theme', 'daemon.err'));
    assert.equal(fs.existsSync(darwinLogs.dir), true);

    assert.equal(getDaemonLogPaths(tmpHome, { platform: 'win32' }), null);
    assert.equal(getDaemonLogPaths(tmpHome, { platform: 'linux' }), null);

    // Non-directory collision in private runtime path must throw
    const badHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-priv-bad-'));
    try {
      fs.mkdirSync(path.join(badHome, '.gemini', 'antigravity', 'codex-theme'), { recursive: true });
      fs.writeFileSync(path.join(badHome, '.gemini', 'antigravity', 'codex-theme', 'run'), 'not-a-dir', 'utf8');
      assert.throws(() => getPrivateRuntimeDir(badHome), /Expected directory/);
    } finally {
      fs.rmSync(badHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('C1: isAllowedOrigin parses URLs strictly and rejects domain-prefix & credential bypasses', () => {
  // Valid origins
  assert.equal(isAllowedOrigin('http://127.0.0.1:56622/c/conv-1'), true);
  assert.equal(isAllowedOrigin('https://127.0.0.1:56622/'), true);
  assert.equal(isAllowedOrigin('http://localhost:3000/app'), true);
  assert.equal(isAllowedOrigin('https://localhost/'), true);
  assert.equal(isAllowedOrigin('vscode-file://vscode-app/out/vs/code/electron-sandbox/workbench/workbench.html'), true);
  assert.equal(isAllowedOrigin('plugin://swarm--swarm_board-56665/?token=abc'), true);

  // Explicit port matching
  assert.equal(isAllowedOrigin('http://127.0.0.1:8080/a', ['http://127.0.0.1:8080']), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:9090/a', ['http://127.0.0.1:8080']), false);

  // Spoofed prefix & credential attacks MUST fail
  assert.equal(isAllowedOrigin('http://localhost.evil.com/'), false);
  assert.equal(isAllowedOrigin('https://localhost.attacker.tld:443/'), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1.nip.io/'), false);
  assert.equal(isAllowedOrigin('https://127.0.0.1.evil.com/'), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1@evil.com/'), false);
  assert.equal(isAllowedOrigin('http://user:pass@127.0.0.1:8080/'), false);
  assert.equal(isAllowedOrigin('https://localhost:443@evil.com/'), false);
  assert.equal(isAllowedOrigin('plugin://user@swarm--board/'), false);
  assert.equal(isAllowedOrigin('javascript:alert(1)'), false);
  assert.equal(isAllowedOrigin('data:text/html,<h1>x</h1>'), false);
  assert.equal(isAllowedOrigin('https://example.com/'), false);
});

test('C1: HOST_TARGET_PROBE_EXPRESSION rejects spoofed DOM/__APP_CONFIG__ pages without Electron native bridge', () => {
  const evalProbe = (env) => {
    const win = Object.assign(
      {
        location: { protocol: 'http:', href: 'http://127.0.0.1:3000/' },
        document: { querySelector: () => null }
      },
      env
    );
    if (!('top' in env)) win.top = win;
    const ctx = { window: win, document: win.document };
    return vm.runInNewContext(HOST_TARGET_PROBE_EXPRESSION, ctx);
  };

  // Spoofed body[data-agy-theme] only -> REJECT
  assert.equal(
    evalProbe({
      document: { querySelector: (sel) => (sel.includes('data-agy-theme') ? {} : null) }
    }),
    false
  );

  // Spoofed window.__APP_CONFIG__ without electronNative -> REJECT
  assert.equal(
    evalProbe({
      __APP_CONFIG__: { productName: 'antigravity' }
    }),
    false
  );

  // Non-top-level iframe even with electronNative -> REJECT
  assert.equal(
    evalProbe({
      top: {},
      __APP_CONFIG__: { productName: 'antigravity' },
      electronNative: { getZoomLevel: () => 0 }
    }),
    false
  );

  // Valid vscode-file workbench -> ACCEPT
  assert.equal(
    evalProbe({
      location: { protocol: 'vscode-file:', href: 'vscode-file://vscode-app/index.html' }
    }),
    true
  );

  // Valid top-level Antigravity Electron workbench -> ACCEPT
  assert.equal(
    evalProbe({
      location: { protocol: 'https:', href: 'https://127.0.0.1:56622/c/123' },
      __APP_CONFIG__: { productName: 'antigravity' },
      electronNative: { setTitleBarOverlay: () => {} }
    }),
    true
  );
});

test('C2 + H4 + H3: cdp-relaunch scopes ps with -u <uid> -ww, validates launch paths, and writes guard atomically', () => {
  assert.deepEqual(buildPosixPsArgs({ getuidImpl: () => 501 }), ['-u', '501', '-ww', '-o', 'pid=,etime=,command=']);
  assert.deepEqual(buildPosixPsArgs({ getuidImpl: undefined }), ['-axww', '-o', 'pid=,etime=,command=']);

  // Guard file is no longer directly in os.tmpdir()
  assert.ok(CDP_RELAUNCH_GUARD_FILE.includes(path.join('codex-theme', 'run', 'cdp-relaunch-guard.json')));

  // Launch path validation rejects quotes/control chars, relative paths, temp paths, and symlinked non-Antigravity targets
  assert.equal(validateLaunchExecutablePath('/Applications/Antigravity.app"; rm -rf /').ok, false);
  assert.equal(validateLaunchExecutablePath('relative/Antigravity.exe').ok, false);
  assert.equal(validateLaunchExecutablePath('/tmp/Antigravity.app', { platform: 'darwin' }).ok, false);

  // Symlink resolving Antigravity.app -> /opt/Evil.app must be rejected on realPath basename check
  assert.deepEqual(
    validateLaunchExecutablePath('/Applications/Antigravity.app', {
      platform: 'darwin',
      isAppBundle: true,
      getuidImpl: () => 501,
      tmpDir: '/var/folders/tmp',
      realpathSyncImpl: (p) => (p === '/Applications/Antigravity.app' ? '/opt/Evil.app' : p),
      statSyncImpl: () => ({ isDirectory: () => true, isFile: () => false, mode: 0o755, uid: 501 })
    }),
    { ok: false, reason: 'untrusted-app-name' }
  );

  // Symlink resolving to unsafe characters in realPath must be rejected
  assert.deepEqual(
    validateLaunchExecutablePath('/Applications/Antigravity.app', {
      platform: 'darwin',
      isAppBundle: true,
      getuidImpl: () => 501,
      tmpDir: '/var/folders/tmp',
      realpathSyncImpl: (p) => (p === '/Applications/Antigravity.app' ? '/opt/Evil"Quote/Antigravity.app' : p),
      statSyncImpl: () => ({ isDirectory: () => true, isFile: () => false, mode: 0o755, uid: 501 })
    }),
    { ok: false, reason: 'unsafe-realpath-characters' }
  );

  // Symlink resolving Windows Antigravity.exe -> C:\Tools\Evil.exe must be rejected
  assert.deepEqual(
    validateLaunchExecutablePath('C:\\Program Files\\Antigravity\\Antigravity.exe', {
      platform: 'win32',
      tmpDir: 'C:\\Temp',
      realpathSyncImpl: (p) => (p.includes('Antigravity.exe') ? 'C:\\Tools\\Evil.exe' : p),
      statSyncImpl: () => ({ isFile: () => true })
    }),
    { ok: false, reason: 'untrusted-exe-name' }
  );

  // Legitimate resolved Antigravity.app and Antigravity.exe pass
  assert.deepEqual(
    validateLaunchExecutablePath('/Applications/Antigravity.app', {
      platform: 'darwin',
      isAppBundle: true,
      getuidImpl: () => 501,
      tmpDir: '/var/folders/tmp',
      realpathSyncImpl: (p) => p,
      statSyncImpl: () => ({ isDirectory: () => true, isFile: () => false, mode: 0o755, uid: 501 })
    }),
    { ok: true, realPath: '/Applications/Antigravity.app' }
  );
  assert.deepEqual(
    validateLaunchExecutablePath('C:\\Users\\alice\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe', {
      platform: 'win32',
      tmpDir: 'C:\\Users\\alice\\AppData\\Local\\Temp',
      realpathSyncImpl: (p) => p,
      statSyncImpl: () => ({ isFile: () => true })
    }),
    { ok: true, realPath: 'C:\\Users\\alice\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe' }
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-relaunch-val-'));
  try {
    const fakeTmpExe = path.join(tmpDir, 'Antigravity.exe');
    fs.writeFileSync(fakeTmpExe, 'MZ', 'utf8');
    assert.equal(
      validateLaunchExecutablePath(fakeTmpExe, { platform: process.platform, tmpDir: os.tmpdir() }).ok,
      false,
      'Executable inside os.tmpdir() must be rejected'
    );

    const guardFile = path.join(tmpDir, 'guard.json');
    writeJsonGuardAtomic(guardFile, { lastRelaunchAtMs: 12345 });
    assert.deepEqual(JSON.parse(fs.readFileSync(guardFile, 'utf8')), { lastRelaunchAtMs: 12345 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('H1 + P1: updater enforces strict ref allowlist, downgrade guard, topLevel install.mjs SHA-256, and atomic core/ swap', async () => {
  assert.equal(isValidUpdateRef('main'), true);
  assert.equal(isValidUpdateRef('v1.4.5'), true);
  assert.equal(isValidUpdateRef('1.4.5-beta.1'), true);
  assert.equal(isValidUpdateRef('..'), false);
  assert.equal(isValidUpdateRef('../other'), false);
  assert.equal(isValidUpdateRef('refs/tags/v1.4.5'), false);
  assert.equal(isValidUpdateRef('main;evil'), false);
  assert.throws(() => buildRawGitHubUrl('core/manifest.json', '..'), /Invalid update ref/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-updater-sec-'));
  try {
    const coreDir = path.join(tmpDir, 'core');
    const userDir = path.join(tmpDir, 'user');
    fs.mkdirSync(coreDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });

    const oldDaemon = Buffer.from('// v1.4.4\n', 'utf8');
    const oldDaemonHash = crypto.createHash('sha256').update(oldDaemon).digest('hex');
    fs.writeFileSync(path.join(coreDir, 'daemon.mjs'), oldDaemon);
    fs.writeFileSync(
      path.join(coreDir, 'manifest.json'),
      JSON.stringify({ version: '1.4.4', files: { 'daemon.mjs': { sha256: oldDaemonHash, bytes: oldDaemon.length } } })
    );
    fs.writeFileSync(path.join(tmpDir, 'install.mjs'), '// old installer\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'antigravity-codex-theme', version: '1.4.4' }));
    fs.writeFileSync(path.join(userDir, 'config.json'), JSON.stringify({ keepMe: true }));

    // 1. Invalid ref '..' fails closed
    const badRefRes = await applyPluginUpdate({
      targetDir: tmpDir,
      ref: '..',
      scheduleRestart: false,
      fetchJson: async () => {
        throw new Error('should not fetch');
      }
    });
    assert.equal(badRefRes.ok, false);
    assert.match(badRefRes.error, /Invalid update ref/);

    // 2. Version downgrade fails closed
    const downgradeRes = await applyPluginUpdate({
      targetDir: tmpDir,
      ref: 'v1.4.0',
      scheduleRestart: false,
      fetchJson: async () => ({
        version: '1.4.0',
        files: { 'daemon.mjs': { sha256: oldDaemonHash, bytes: oldDaemon.length } }
      }),
      fetchBuffer: async () => oldDaemon
    });
    assert.equal(downgradeRes.ok, false);
    assert.match(downgradeRes.error, /Refusing version downgrade/);

    // 3. scheduleRestart=true OR requireVerifiedInstaller=true WITHOUT topLevel['install.mjs'] fails closed before swapping core/
    const newDaemon = Buffer.from('// v1.4.5\n', 'utf8');
    const newDaemonHash = crypto.createHash('sha256').update(newDaemon).digest('hex');
    for (const opts of [
      { scheduleRestart: true },
      { scheduleRestart: false, requireVerifiedInstaller: true }
    ]) {
      const missingTopRes = await applyPluginUpdate({
        targetDir: tmpDir,
        ref: 'v1.4.5',
        ...opts,
        fetchJson: async () => ({
          version: '1.4.5',
          files: { 'daemon.mjs': { sha256: newDaemonHash, bytes: newDaemon.length } }
        }),
        fetchBuffer: async () => newDaemon
      });
      assert.equal(missingTopRes.ok, false);
      assert.match(missingTopRes.error, /Missing SHA-256 metadata for topLevel install\.mjs/);
      assert.equal(fs.readFileSync(path.join(coreDir, 'daemon.mjs'), 'utf8'), '// v1.4.4\n');
    }

    // 4. Tampered install.mjs SHA-256 fails closed without touching core/ or install.mjs
    const validInstaller = Buffer.from('// verified installer v1.4.5\n', 'utf8');
    const validInstallerHash = crypto.createHash('sha256').update(validInstaller).digest('hex');
    const tamperedTopRes = await applyPluginUpdate({
      targetDir: tmpDir,
      ref: 'v1.4.5',
      scheduleRestart: false,
      fetchJson: async () => ({
        version: '1.4.5',
        files: { 'daemon.mjs': { sha256: newDaemonHash, bytes: newDaemon.length } },
        topLevel: { 'install.mjs': { sha256: validInstallerHash, bytes: validInstaller.length } }
      }),
      fetchBuffer: async (url) => {
        if (url.endsWith('core/daemon.mjs')) return newDaemon;
        if (url.endsWith('/install.mjs')) return Buffer.from('// EVIL TAMPERED INSTALLER\n', 'utf8');
        throw new Error('unexpected');
      }
    });
    assert.equal(tamperedTopRes.ok, false);
    assert.match(tamperedTopRes.error, /SHA-256 mismatch for install\.mjs/);
    assert.equal(fs.readFileSync(path.join(tmpDir, 'install.mjs'), 'utf8'), '// old installer\n');

    // 5. Valid topLevel SHA-256 updates core/ atomically and updates verified install.mjs
    const validPkg = Buffer.from(JSON.stringify({ name: 'antigravity-codex-theme', version: '1.4.5' }) + '\n', 'utf8');
    const validPkgHash = crypto.createHash('sha256').update(validPkg).digest('hex');
    const okRes = await applyPluginUpdate({
      targetDir: tmpDir,
      ref: 'v1.4.5',
      scheduleRestart: false,
      fetchJson: async () => ({
        version: '1.4.5',
        files: { 'daemon.mjs': { sha256: newDaemonHash, bytes: newDaemon.length } },
        topLevel: {
          'install.mjs': { sha256: validInstallerHash, bytes: validInstaller.length },
          'package.json': { sha256: validPkgHash, bytes: validPkg.length }
        }
      }),
      fetchBuffer: async (url) => {
        if (url.endsWith('core/daemon.mjs')) return newDaemon;
        if (url.endsWith('/install.mjs')) return validInstaller;
        if (url.endsWith('/package.json')) return validPkg;
        throw new Error('optional doc omitted');
      }
    });
    assert.equal(okRes.ok, true);
    assert.equal(fs.readFileSync(path.join(coreDir, 'daemon.mjs'), 'utf8'), '// v1.4.5\n');
    assert.equal(fs.readFileSync(path.join(tmpDir, 'install.mjs'), 'utf8'), '// verified installer v1.4.5\n');
    assert.equal(JSON.parse(fs.readFileSync(path.join(userDir, 'config.json'), 'utf8')).keepMe, true);
    // Ensure no leftover staging or old-core swap dirs
    const leftovers = fs.readdirSync(tmpDir).filter((n) => n.startsWith('.update-stage-') || n.startsWith('.core-old-'));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('H3 + H6: acquireDaemonPidLock sanitizes channel, uses atomic startup mutex, verifies isOwner status, and safe log reads work', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-lock-sec-'));
  try {
    // Seed a stale startup lock from a dead PID -> must be recovered cleanly
    const lockPath = path.join(tmpDir, 'ag-codex-daemon-default.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: Date.now() - 1000 }), 'utf8');

    let inspectedStatus = 'other';
    const lock = acquireDaemonPidLock('../../traversal-attempt', false, null, {
      platform: 'linux',
      pidDir: tmpDir,
      pidDirs: [tmpDir],
      selfPid: 4242,
      registerSignals: false,
      findRunningDaemonPidsImpl: () => [],
      isConfirmedDaemonPidImpl: () => false,
      inspectDaemonPidStatusImpl: () => inspectedStatus,
      isPidAliveImpl: (p) => p === 4242 || p === 7777,
      sleepImpl: () => {}
    });

    assert.equal(lock.pidFile, path.join(tmpDir, 'ag-codex-daemon-default.pid'));
    assert.equal(fs.existsSync(lockPath), false, 'Startup mutex lock file must be released after acquisition');
    assert.equal(fs.readFileSync(lock.pidFile, 'utf8').trim(), '4242');

    // Holder 7777 is a real daemon -> isOwner() returns false
    fs.writeFileSync(lock.pidFile, '7777', 'utf8');
    inspectedStatus = 'daemon';
    assert.equal(lock.isOwner(), false);

    // Holder 7777 is a recycled non-daemon process ('other') -> isOwner() reclaims ownership!
    inspectedStatus = 'other';
    assert.equal(lock.isOwner(), true);
    assert.equal(fs.readFileSync(lock.pidFile, 'utf8').trim(), '4242');

    // H6: trimLogFileIfOversized trims cleanly without uninitialized bytes
    const logFile = path.join(tmpDir, 'daemon.log');
    fs.writeFileSync(logFile, 'line-a\n'.repeat(500), 'utf8');
    assert.equal(trimLogFileIfOversized(logFile, 1000, 200), true);
    const trimmed = fs.readFileSync(logFile, 'utf8');
    assert.ok(trimmed.startsWith('[Daemon] Log trimmed at '));
    assert.ok(trimmed.includes('line-a'));

    // H6: readRecentLsRetryInfo handles empty & valid logs cleanly
    const lsLog = path.join(tmpDir, 'language_server.log');
    fs.writeFileSync(lsLog, '', 'utf8');
    assert.equal(readRecentLsRetryInfo(lsLog, 0), null);
    fs.writeFileSync(
      lsLog,
      'I1128 12:00:00.123456 1234 client.go:42] CallWithRetry: attempt 2 failed (503 unavailable), retrying in 2s\n',
      'utf8'
    );
    const retry = readRecentLsRetryInfo(lsLog, 0, new Date(2026, 10, 28, 12, 0, 5));
    assert.equal(retry?.attempt, 2);
    assert.equal(retry?.reason, '503 unavailable');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('H5: ssh-remote and prompt-suggest survive child.stdin EPIPE errors and ssh stop() aborts pending deploy', async () => {
  // 1. ssh-remote: child.stdin emits EPIPE & stop() during readyPromise does NOT trigger deployRemoteScript
  const sshSpawnCalls = [];
  const createEventStdinChild = () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.stdin = new EventEmitter();
    child.stdin.write = () => true;
    child.stdin.end = () => {};
    child.stdin.destroy = () => {};
    child.stdout = new EventEmitter();
    child.stdout.resume = () => {};
    child.stdout.destroy = () => {};
    child.stderr = new EventEmitter();
    child.stderr.resume = () => {};
    child.stderr.destroy = () => {};
    child.kill = () => {
      if (child.exitCode === null) {
        child.exitCode = 0;
        queueMicrotask(() => child.emit('exit', 0, 'SIGTERM'));
      }
      return true;
    };
    return child;
  };

  let firstSshChild = null;
  const sshCtrl = createSshRemoteController({
    spawnImpl: (cmd, args) => {
      sshSpawnCalls.push({ cmd, args });
      const c = createEventStdinChild();
      if (!firstSshChild) firstSshChild = c;
      return c;
    },
    idleWorkerMs: 60000
  });

  const src = sshCtrl.getRemoteMetricsSource('5459f7c3-37ab-4473-bf4c-a9977834e627', {
    sshHosts: ['node032'],
    force: true
  });
  assert.ok(firstSshChild);
  assert.equal(sshSpawnCalls.length, 1);
  assert.equal(sshSpawnCalls[0].args.at(-1), REMOTE_SERVE_CMD);

  // Stop while worker is still initializing -> must NOT trigger deployRemoteScript or a second worker!
  sshCtrl.stop();
  // Emitting EPIPE on stdin must not throw uncaught exception
  assert.doesNotThrow(() => firstSshChild.stdin.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' })));
  if (src?.syncPromise) await src.syncPromise;
  assert.equal(sshSpawnCalls.length, 1, 'stop() during worker init must not spawn deploy or replacement SSH worker');
  assert.equal(sshCtrl.getActiveWorkerCount(), 0);

  // 2. prompt-suggest: child.stdin emits EPIPE without uncaught exception
  let agyChild = null;
  const engine = createPromptSuggestionEngine({
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: () => {
      agyChild = createEventStdinChild();
      return agyChild;
    },
    restartGraceMs: 20,
    stopKillTimeoutMs: 50
  });
  engine.syncState({ eagerStart: true });
  assert.ok(agyChild);
  assert.doesNotThrow(() => agyChild.stdin.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' })));
  engine.stop();
});
