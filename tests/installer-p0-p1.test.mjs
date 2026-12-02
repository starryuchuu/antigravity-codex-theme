/**
 * tests/installer-p0-p1.test.mjs — Installer, Service, Manifest & CDP Launch P0/P1 Security & Safety Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  buildManifest,
  verifyCoreIntegrity,
  verifyTopLevelFileIntegrity,
  resolveSafeSubpath,
  hashBufferLfNormalized
} from '../core/installer/manifest.mjs';
import {
  CDP_RELAUNCH_GUARD_FILE,
  buildPosixPsArgs,
  buildMacQuitOsascriptArgs,
  isSafeLaunchTargetPath,
  readCdpRelaunchGuard,
  writeCdpRelaunchGuard
} from '../core/installer/cdp-launch.mjs';
import {
  SERVICE_IDS,
  escapeXml,
  escapeSystemdExecArg,
  getServicePidCandidateDirs,
  stopRunningDaemonProcesses
} from '../core/installer/service.mjs';
import { isSamePath, atomicReplaceDir, runInstall, runUninstall } from '../install.mjs';
import { getCdpRelaunchGuardPath, getDaemonLogPaths } from '../core/shared.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('H2: isSamePath detects Windows case-insensitive equivalence and symlink/inode equivalence', () => {
  // Simulated Windows drive-letter & folder casing differences
  assert.equal(
    isSamePath('C:\\Users\\Alice\\.gemini\\antigravity\\codex-theme', 'c:\\users\\alice\\.gemini\\antigravity\\codex-theme', {
      platform: 'win32',
      realpathImpl: (p) => p,
      statImpl: () => {
        throw new Error('ENOENT');
      }
    }),
    true
  );

  // Distinct Windows directories must return false
  assert.equal(
    isSamePath('C:\\Users\\Alice\\repo', 'C:\\Users\\Alice\\.gemini\\antigravity\\codex-theme', {
      platform: 'win32',
      realpathImpl: (p) => p,
      statImpl: () => {
        throw new Error('ENOENT');
      }
    }),
    false
  );

  // POSIX symlink equivalence (/var vs /private/var)
  assert.equal(
    isSamePath('/var/folders/demo/codex-theme', '/private/var/folders/demo/codex-theme', {
      platform: 'darwin',
      realpathImpl: (p) => p.replace(/^\/var\//, '/private/var/'),
      statImpl: () => {
        throw new Error('ENOENT');
      }
    }),
    true
  );

  // Fallback dev/ino match even when realpath differs
  assert.equal(
    isSamePath('/mnt/a/dir', '/mnt/b/dir', {
      platform: 'linux',
      realpathImpl: (p) => p,
      statImpl: () => ({ dev: 42n, ino: 99999n })
    }),
    true
  );

  // Real filesystem directory check
  const tmp = makeTempDir('ag-same-path-');
  try {
    assert.equal(isSamePath(tmp, path.join(tmp, '.')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('H1 + P1: buildManifest emits LF-normalized topLevel hashes and verifyTopLevelFileIntegrity detects tampering', () => {
  const tmp = makeTempDir('ag-manifest-top-');
  try {
    fs.mkdirSync(path.join(tmp, 'core'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'core', 'daemon.mjs'), 'console.log("ok");\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"antigravity-codex-theme","version":"1.4.4"}\n', 'utf8');
    // Write install.mjs with CRLF to confirm LF-normalized hash determinism
    const installContentLf = '#!/usr/bin/env node\nconsole.log("installer");\n';
    const installContentCrlf = installContentLf.replace(/\n/g, '\r\n');
    fs.writeFileSync(path.join(tmp, 'install.mjs'), installContentCrlf, 'utf8');
    fs.writeFileSync(path.join(tmp, 'README.md'), '# Readme\n', 'utf8');

    const manifest = buildManifest(tmp);
    assert.ok(manifest.topLevel && typeof manifest.topLevel === 'object', 'manifest must include topLevel object');
    const expectedInstall = hashBufferLfNormalized(Buffer.from(installContentLf, 'utf8'));
    assert.deepEqual(manifest.topLevel['install.mjs'], expectedInstall);
    assert.ok(manifest.topLevel['package.json']?.sha256);
    assert.ok(manifest.topLevel['README.md']?.sha256);

    // Verification passes for both CRLF and LF representations
    assert.equal(verifyTopLevelFileIntegrity(tmp, 'install.mjs').ok, true);
    fs.writeFileSync(path.join(tmp, 'install.mjs'), installContentLf, 'utf8');
    assert.equal(verifyTopLevelFileIntegrity(tmp, 'install.mjs').ok, true);

    // Tampered install.mjs is rejected fail-closed
    fs.writeFileSync(path.join(tmp, 'install.mjs'), 'console.log("tampered");\n', 'utf8');
    const bad = verifyTopLevelFileIntegrity(tmp, 'install.mjs');
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'modified');

    // Traversal filename rejected
    assert.equal(verifyTopLevelFileIntegrity(tmp, '../outside.mjs').ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1: verifyCoreIntegrity is strictly read-only on CRLF files, rejects traversal, and handles malformed manifests', () => {
  const tmp = makeTempDir('ag-verify-ro-');
  try {
    const coreDir = path.join(tmp, 'core');
    fs.mkdirSync(coreDir, { recursive: true });
    const lfText = 'export const x = 1;\nexport const y = 2;\n';
    const lfSha = crypto.createHash('sha256').update(Buffer.from(lfText, 'utf8')).digest('hex');

    // Write file with CRLF on disk while manifest expects LF hash
    const samplePath = path.join(coreDir, 'sample.mjs');
    const crlfBytes = Buffer.from(lfText.replace(/\n/g, '\r\n'), 'utf8');
    fs.writeFileSync(samplePath, crlfBytes);
    fs.writeFileSync(
      path.join(coreDir, 'manifest.json'),
      JSON.stringify({ name: 'test', version: '1.0.0', files: { 'sample.mjs': { sha256: lfSha, bytes: lfText.length } } }, null, 2),
      'utf8'
    );

    const res = verifyCoreIntegrity(tmp);
    assert.equal(res.ok, true);
    // File MUST remain untouched on disk (still CRLF!)
    assert.deepEqual(fs.readFileSync(samplePath), crlfBytes, 'verifyCoreIntegrity must NEVER rewrite CRLF files on disk');

    // Path traversal entries in manifest.json must be rejected without touching outside files
    const outsidePath = path.join(tmp, 'secret.txt');
    const outsideCrlf = Buffer.from('line1\r\nline2\r\n', 'utf8');
    fs.writeFileSync(outsidePath, outsideCrlf);
    const outsideLfSha = crypto.createHash('sha256').update(Buffer.from('line1\nline2\n', 'utf8')).digest('hex');
    fs.writeFileSync(
      path.join(coreDir, 'manifest.json'),
      JSON.stringify({
        name: 'test',
        version: '1.0.0',
        files: {
          'sample.mjs': { sha256: lfSha, bytes: lfText.length },
          '../secret.txt': { sha256: outsideLfSha, bytes: 12 },
          '/etc/passwd': { sha256: outsideLfSha, bytes: 12 },
          'bad\\sep.mjs': { sha256: outsideLfSha, bytes: 12 }
        }
      }),
      'utf8'
    );
    const travRes = verifyCoreIntegrity(tmp);
    assert.equal(travRes.ok, false);
    const unsafeFiles = travRes.modified.filter((m) => m.status === 'unsafe_path').map((m) => m.file);
    assert.deepEqual(unsafeFiles.sort(), ['../secret.txt', '/etc/passwd', 'bad\\sep.mjs']);
    assert.deepEqual(fs.readFileSync(outsidePath), outsideCrlf, 'outside file must remain untouched');

    // resolveSafeSubpath edge cases
    assert.equal(resolveSafeSubpath(coreDir, '../escape'), null);
    assert.equal(resolveSafeSubpath(coreDir, 'C:/Windows/System32'), null);
    assert.equal(resolveSafeSubpath(coreDir, 'sub/ok.mjs'), path.resolve(coreDir, 'sub/ok.mjs'));

    // Malformed JSON and invalid metadata must return ok:false instead of throwing
    fs.writeFileSync(path.join(coreDir, 'manifest.json'), '{not-valid-json', 'utf8');
    const corruptRes = verifyCoreIntegrity(tmp);
    assert.equal(corruptRes.ok, false);
    assert.match(corruptRes.reason || '', /invalid manifest\.json/i);

    fs.writeFileSync(
      path.join(coreDir, 'manifest.json'),
      '\uFEFF' + JSON.stringify({ files: { 'sample.mjs': null } }),
      'utf8'
    );
    const badMetaRes = verifyCoreIntegrity(tmp);
    assert.equal(badMetaRes.ok, false);
    assert.equal(badMetaRes.modified.some((m) => m.file === 'sample.mjs' && m.status === 'invalid_meta'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C2 + H4: cdp-launch scopes ps to current UID with -ww, uses safe osascript argv, and validates launch targets', () => {
  // ps args scoped to UID + -ww (never -a flag)
  const uidArgs = buildPosixPsArgs({ uid: 501 });
  assert.deepEqual(uidArgs, ['-u', '501', '-ww', '-o', 'pid=,etime=,command=']);
  assert.equal(uidArgs.some((a) => a.startsWith('-') && a.includes('a')), false);

  const fallbackArgs = buildPosixPsArgs({ uid: null });
  assert.deepEqual(fallbackArgs, ['-xww', '-o', 'pid=,etime=,command=']);
  assert.equal(fallbackArgs.some((a) => a.startsWith('-') && a.includes('a')), false);

  // osascript passes appPath strictly via argv after --, never interpolated into AppleScript code
  const maliciousPath = '/tmp/x"; do shell script "id"; "/Antigravity.app';
  const osaArgs = buildMacQuitOsascriptArgs(maliciousPath);
  assert.equal(osaArgs[osaArgs.length - 2], '--');
  assert.equal(osaArgs[osaArgs.length - 1], maliciousPath);
  const scriptParts = osaArgs.slice(0, -2).join('\n');
  assert.equal(scriptParts.includes(maliciousPath), false, 'appPath must never be interpolated into AppleScript source');
  assert.ok(scriptParts.includes('item 1 of argv'));

  // isSafeLaunchTargetPath rejects quotes, /tmp, wrong UID, and accepts valid root/self-owned install
  assert.equal(
    isSafeLaunchTargetPath(maliciousPath, {
      platform: 'darwin',
      kind: 'app',
      realpathSyncImpl: (p) => p,
      statSyncImpl: () => ({ isDirectory: () => true, isFile: () => true, uid: 501 }),
      getuidImpl: () => 501
    }),
    null
  );
  assert.equal(
    isSafeLaunchTargetPath('/tmp/evil/antigravity', {
      platform: 'linux',
      kind: 'exe',
      realpathSyncImpl: (p) => p,
      statSyncImpl: () => ({ isFile: () => true, uid: 1000 }),
      getuidImpl: () => 1000
    }),
    null
  );
  assert.equal(
    isSafeLaunchTargetPath('/opt/otheruser/antigravity', {
      platform: 'linux',
      kind: 'exe',
      realpathSyncImpl: (p) => p,
      statSyncImpl: () => ({ isFile: () => true, uid: 2000 }),
      getuidImpl: () => 1000
    }),
    null
  );
  assert.equal(
    isSafeLaunchTargetPath('/Applications/Antigravity.app', {
      platform: 'darwin',
      kind: 'app',
      realpathSyncImpl: (p) => p,
      statSyncImpl: (p) => ({
        isDirectory: () => p.endsWith('.app'),
        isFile: () => !p.endsWith('.app'),
        uid: 0
      }),
      getuidImpl: () => 501
    }),
    '/Applications/Antigravity.app'
  );
  assert.equal(
    isSafeLaunchTargetPath('/usr/bin/antigravity', {
      platform: 'linux',
      kind: 'exe',
      realpathSyncImpl: (p) => p,
      statSyncImpl: () => ({ isFile: () => true, uid: 0 }),
      getuidImpl: () => 1000
    }),
    '/usr/bin/antigravity'
  );
});

test('H3: guard file & macOS logs move out of /tmp, atomic guard write refuses symlinks, and service escaping works', () => {
  const tmpHome = makeTempDir('ag-priv-home-');
  try {
    // Guard file path lives under private runtime dir, never /tmp
    const guardPath = getCdpRelaunchGuardPath(tmpHome);
    assert.ok(guardPath.includes(path.join('.gemini', 'antigravity', 'codex-theme', 'run')));
    assert.equal(CDP_RELAUNCH_GUARD_FILE.startsWith('/tmp'), false);

    // Atomic write + read round-trip
    writeCdpRelaunchGuard({ lastRelaunchAtMs: 12345, handledPids: [42] }, { guardPath });
    const loaded = readCdpRelaunchGuard({ guardPath });
    assert.equal(loaded.lastRelaunchAtMs, 12345);
    assert.deepEqual(loaded.handledPids, [42]);

    // macOS daemon logs live under ~/Library/Logs/antigravity-codex-theme, never /tmp
    const macLogs = getDaemonLogPaths(tmpHome, { platform: 'darwin' });
    assert.ok(macLogs && macLogs.out.endsWith(path.join('Library', 'Logs', 'antigravity-codex-theme', 'daemon.log')));
    assert.equal(SERVICE_IDS.macLogOut.startsWith('/tmp'), false);
    assert.equal(SERVICE_IDS.macLogErr.startsWith('/tmp'), false);

    // XML & systemd escaping
    assert.equal(escapeXml('/Users/R&D/<node>"\''), '/Users/R&amp;D/&lt;node&gt;&quot;&apos;');
    assert.equal(escapeSystemdExecArg('/opt/100%/bin/"node"\\x\n'), '"/opt/100%%/bin/\\"node\\"\\\\x"');

    // Verify service.mjs has zero execSync calls for launchctl and does not use bare 'theme-patch'
    const serviceSrc = fs.readFileSync(new URL('../core/installer/service.mjs', import.meta.url), 'utf8');
    assert.equal(/execSync\([^)]*launchctl/.test(serviceSrc), false, 'service.mjs must not invoke launchctl via execSync shell');
    assert.equal(serviceSrc.includes("'theme-patch'"), false, 'LEGACY_EXTRA_PATTERNS must not include bare theme-patch');

    // Verify stopRunningDaemonProcesses does not pass bare 'theme-patch' to findRunningDaemonPids
    let capturedPatterns = null;
    stopRunningDaemonProcesses({
      pidDirs: [],
      findRunningDaemonPidsImpl: ({ extraPatterns }) => {
        capturedPatterns = extraPatterns;
        return [];
      },
      terminateDaemonPidsImpl: () => ({ attempted: [], stopped: [], stillAlive: [] })
    });
    assert.ok(Array.isArray(capturedPatterns));
    assert.equal(capturedPatterns.includes('theme-patch'), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('P1: atomicReplaceDir swaps atomically and rolls back intact on stage failure', () => {
  const tmp = makeTempDir('ag-atomic-swap-');
  try {
    const src = path.join(tmp, 'src-core');
    const target = path.join(tmp, 'core');
    fs.mkdirSync(src, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(src, 'daemon.mjs'), 'v2\n', 'utf8');
    fs.writeFileSync(path.join(src, 'extra.mjs'), 'prune-me\n', 'utf8');
    fs.writeFileSync(path.join(target, 'daemon.mjs'), 'v1\n', 'utf8');

    // Failure during prepareStage must leave existing target completely untouched and clean up stage dir
    assert.throws(() => {
      atomicReplaceDir(src, target, {
        prepareStage: () => {
          throw new Error('simulated stage error');
        }
      });
    }, /simulated stage error/);
    assert.equal(fs.readFileSync(path.join(target, 'daemon.mjs'), 'utf8'), 'v1\n');
    const leftoversAfterFail = fs.readdirSync(tmp).filter((n) => n.startsWith('core.next-') || n.startsWith('core.old-'));
    assert.deepEqual(leftoversAfterFail, []);

    // Successful swap replaces target and removes pruned file + temporary dirs
    atomicReplaceDir(src, target, {
      prepareStage: (stageDir) => {
        fs.rmSync(path.join(stageDir, 'extra.mjs'), { force: true });
      }
    });
    assert.equal(fs.readFileSync(path.join(target, 'daemon.mjs'), 'utf8'), 'v2\n');
    assert.equal(fs.existsSync(path.join(target, 'extra.mjs')), false);
    const leftoversAfterOk = fs.readdirSync(tmp).filter((n) => n.startsWith('core.next-') || n.startsWith('core.old-'));
    assert.deepEqual(leftoversAfterOk, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1: runUninstall always restores user/config.json in finally, enforces timeout, handles corrupt/missing config, and removes wrapper', async () => {
  const tmp = makeTempDir('ag-uninstall-safe-');
  try {
    const targetDir = path.join(tmp, 'codex-theme');
    const scriptsDir = path.join(tmp, 'scripts');
    const cacheDir = path.join(tmp, 'cache');
    fs.mkdirSync(path.join(targetDir, 'core'), { recursive: true });
    fs.mkdirSync(path.join(targetDir, 'user'), { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'usage-analytics.json'), '{}', 'utf8');

    fs.writeFileSync(path.join(targetDir, 'core', 'daemon.mjs'), '// stub daemon\n', 'utf8');
    const wrapperPath = path.join(scriptsDir, SERVICE_IDS.wrapperFileName);
    fs.writeFileSync(wrapperPath, '// wrapper\n', 'utf8');

    // Case 1: daemon --once throws -> original config.json MUST be restored via finally, and timeout passed
    const configPath = path.join(targetDir, 'user', 'config.json');
    const origConfig = '{\n  "enabled": true,\n  "preset": "codex-dark"\n}\n';
    fs.writeFileSync(configPath, origConfig, 'utf8');

    let observedDisabledDuringRun = false;
    let observedTimeout = null;
    await runUninstall({
      targetDir,
      scriptsDir,
      cacheDir,
      uninstallSystemServiceImpl: () => {},
      removeCdpLaunchersImpl: () => {},
      spawnSyncImpl: (_bin, _args, opts) => {
        observedTimeout = opts?.timeout;
        const cur = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        observedDisabledDuringRun = cur.enabled === false;
        throw new Error('simulated daemon crash');
      }
    });
    assert.equal(observedDisabledDuringRun, true);
    assert.equal(observedTimeout, 10000);
    assert.equal(fs.readFileSync(configPath, 'utf8'), origConfig, 'original config.json must be restored even if daemon throws');
    assert.equal(fs.existsSync(wrapperPath), false, 'orphan wrapper script must be removed on uninstall');
    assert.equal(fs.existsSync(cacheDir), false, 'analytics cache directory must be removed on uninstall');

    // Case 2: corrupt user/config.json -> must not crash, runs teardown, and restores exact original bytes
    const corruptRaw = '{ "enabled": true, broken }';
    fs.writeFileSync(configPath, corruptRaw, 'utf8');
    let teardownCalledOnCorrupt = false;
    await runUninstall({
      targetDir,
      scriptsDir,
      cacheDir,
      uninstallSystemServiceImpl: () => {},
      removeCdpLaunchersImpl: () => {},
      spawnSyncImpl: () => {
        teardownCalledOnCorrupt = JSON.parse(fs.readFileSync(configPath, 'utf8')).enabled === false;
        return { status: 0 };
      }
    });
    assert.equal(teardownCalledOnCorrupt, true);
    assert.equal(fs.readFileSync(configPath, 'utf8'), corruptRaw);

    // Case 3: missing user/config.json -> runs teardown with temp disabled config, then removes temp file
    fs.unlinkSync(configPath);
    let teardownCalledOnMissing = false;
    await runUninstall({
      targetDir,
      scriptsDir,
      cacheDir,
      uninstallSystemServiceImpl: () => {},
      removeCdpLaunchersImpl: () => {},
      spawnSyncImpl: () => {
        teardownCalledOnMissing = JSON.parse(fs.readFileSync(configPath, 'utf8')).enabled === false;
        return { status: 0 };
      }
    });
    assert.equal(teardownCalledOnMissing, true);
    assert.equal(fs.existsSync(configPath), false, 'temporary disabled config.json must be cleaned up when none existed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('H3 + H1 + H5 regressions: stopRunningDaemonProcesses scans private run dir, ignores symlinked .pid files, and runUpdate enforces requireVerifiedInstaller', () => {
  const tmpHome = makeTempDir('ag-pid-scan-');
  try {
    // Default candidate dirs include private run dir without creating it
    const expectedRunDir = path.join(tmpHome, '.gemini', 'antigravity', 'codex-theme', 'run');
    const dirs = getServicePidCandidateDirs({ platform: process.platform, homeDir: tmpHome });
    assert.equal(dirs[0], expectedRunDir);
    assert.equal(fs.existsSync(expectedRunDir), false, 'getServicePidCandidateDirs must not create missing run dir');

    // Create private run dir with one regular dead .pid file and one simulated symlink .pid file
    fs.mkdirSync(expectedRunDir, { recursive: true });
    const regularPidFile = path.join(expectedRunDir, 'ag-codex-daemon-default.pid');
    const symlinkPidFile = path.join(expectedRunDir, 'ag-codex-daemon-symlink.pid');
    fs.writeFileSync(regularPidFile, '54321', 'utf8');
    fs.writeFileSync(symlinkPidFile, '65432', 'utf8');

    const inspected = [];
    stopRunningDaemonProcesses({
      pidDirs: [expectedRunDir],
      findRunningDaemonPidsImpl: () => [],
      inspectDaemonPidStatusImpl: (pid) => {
        inspected.push(pid);
        return 'dead';
      },
      terminateDaemonPidsImpl: () => ({ attempted: [], stopped: [], stillAlive: [] }),
      isPidAliveImpl: () => false,
      lstatSyncImpl: (p, opts) => {
        if (p === symlinkPidFile) {
          return { isSymbolicLink: () => true, isFile: () => false };
        }
        return fs.lstatSync(p, opts);
      }
    });

    assert.deepEqual(inspected, [54321], 'symlinked .pid file must never be read or inspected');
    assert.equal(fs.existsSync(regularPidFile), false, 'dead regular .pid file in private run dir must be cleaned up');
    assert.equal(fs.existsSync(symlinkPidFile), true, 'symlinked .pid file must never be unlinked');

    // Verify install.mjs runUpdate passes requireVerifiedInstaller: true and cdp-launch attaches error handler on spawn
    const installSrc = fs.readFileSync(new URL('../install.mjs', import.meta.url), 'utf8');
    assert.match(installSrc, /applyPluginUpdate\(\{[\s\S]*requireVerifiedInstaller:\s*true/);
    const cdpLaunchSrc = fs.readFileSync(new URL('../core/installer/cdp-launch.mjs', import.meta.url), 'utf8');
    assert.match(cdpLaunchSrc, /child\.on\('error',\s*\(\)\s*=>\s*\{\}\)/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('install --manual installs core without autostart, vbs, wrapper, or shortcut patching and cleans up prior services', async () => {
  const tmp = makeTempDir('ag-manual-install-');
  try {
    const targetDir = path.join(tmp, 'codex-theme');
    const scriptsDir = path.join(tmp, 'scripts');
    fs.mkdirSync(path.join(targetDir, 'user'), { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });

    // Pre-existing user files (custom manual-restore.mjs + user config) and orphan daemon wrapper
    const customRestorePath = path.join(targetDir, 'manual-restore.mjs');
    fs.writeFileSync(customRestorePath, '// user manual restore helper\n', 'utf8');
    fs.writeFileSync(
      path.join(targetDir, 'user', 'config.json'),
      JSON.stringify({ enabled: true, preset: 'codex-dark', modules: { cdpAutoRelaunch: true, theme: true } }, null, 2),
      'utf8'
    );
    const orphanWrapper = path.join(scriptsDir, SERVICE_IDS.wrapperFileName);
    fs.writeFileSync(orphanWrapper, '// old wrapper\n', 'utf8');

    const calls = {
      argvPatched: 0,
      launchersPatched: 0,
      serviceRegistered: 0,
      serviceUninstalled: 0,
      launchersRemoved: 0,
      stoppedActive: 0,
      stoppedRunning: 0,
      daemonOnceArgs: []
    };

    const res = await runInstall({
      manual: true,
      targetDir,
      scriptsDir,
      detectEnvironmentImpl: async () => ({
        nodeMinOk: true,
        nodeVer: process.version,
        appVersion: '2.36.0.0',
        cdpStatus: 'ready',
        launcherInstalled: false
      }),
      inspectLiveWindowImpl: async () => ({ reachable: true, port: 65381 }),
      ensureArgvRemoteDebuggingImpl: () => {
        calls.argvPatched += 1;
        return [];
      },
      ensureCdpLaunchersImpl: () => {
        calls.launchersPatched += 1;
        return {};
      },
      registerSystemServiceImpl: () => {
        calls.serviceRegistered += 1;
        return {};
      },
      uninstallSystemServiceImpl: (dir) => {
        assert.equal(dir, targetDir);
        calls.serviceUninstalled += 1;
      },
      removeCdpLaunchersImpl: () => {
        calls.launchersRemoved += 1;
        return [];
      },
      stopActiveSystemServiceImpl: () => {
        calls.stoppedActive += 1;
      },
      stopRunningDaemonProcessesImpl: () => {
        calls.stoppedRunning += 1;
      },
      spawnSyncImpl: (_exec, argv) => {
        calls.daemonOnceArgs.push(argv);
        return { status: 0 };
      }
    });

    assert.equal(res.ok, true);
    assert.equal(res.manualMode, true);
    assert.equal(res.launcherMode, 'manual');
    assert.equal(res.serviceInfo.autostartMethod, 'none');
    assert.equal(res.serviceInfo.runningNow, false);
    assert.equal(calls.argvPatched, 0, '--manual must not touch argv.json');
    assert.equal(calls.launchersPatched, 0, '--manual must not patch shortcuts or launchers');
    assert.equal(calls.serviceRegistered, 0, '--manual must not register registry/task/vbs autostart');
    assert.equal(calls.serviceUninstalled, 1, '--manual must clean up any existing autostart service');
    assert.equal(calls.launchersRemoved, 1, '--manual must clean up any patched shortcuts');
    assert.equal(calls.daemonOnceArgs.length, 1);
    assert.ok(calls.daemonOnceArgs[0].includes('--once'), '--manual must only invoke daemon with --once');
    assert.equal(fs.existsSync(orphanWrapper), false, '--manual must remove existing daemon wrapper script');
    assert.equal(fs.existsSync(customRestorePath), true, '--manual must preserve user manual-restore.mjs');
    assert.equal(fs.existsSync(path.join(targetDir, 'core', 'daemon.mjs')), true, '--manual must install core/');

    const writtenCfg = JSON.parse(fs.readFileSync(path.join(targetDir, 'user', 'config.json'), 'utf8'));
    assert.equal(writtenCfg.preset, 'codex-dark', 'existing user preset must be preserved');
    assert.equal(writtenCfg.modules.cdpAutoRelaunch, false, '--manual must keep cdpAutoRelaunch disabled');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
