/**
 * core/installer/cdp-launch.mjs — Antigravity 2.33.0+ Host Probe, M1 Launchers & Safe CDP Relaunch
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import {
  NON_HOST_CMD_RE,
  getCdpRelaunchGuardPath,
  isPidAlive,
  parsePosixEtimeSeconds,
  sleepSync,
  stripUtf8Bom
} from '../shared.mjs';

export const CDP_RELAUNCH_GUARD_FILE = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'codex-theme',
  'run',
  'cdp-relaunch-guard.json'
);
const MAC_LAUNCHER_BUNDLE_PREFIX = 'com.antigravity.codex-theme.launcher';
const LINUX_DESKTOP_MARKER = '# X-Antigravity-Codex-Theme=1';
const UNSAFE_TARGET_PATH_RE = /[\x00-\x1f\x7f"'`;$|&<>]/;

export function buildPosixPsArgs({ uid = typeof process.getuid === 'function' ? process.getuid() : null } = {}) {
  if (Number.isInteger(uid) && uid >= 0) {
    return ['-u', String(uid), '-ww', '-o', 'pid=,etime=,command='];
  }
  return ['-xww', '-o', 'pid=,etime=,command='];
}

export function buildMacQuitOsascriptArgs(appPath) {
  return [
    '-e',
    'on run argv',
    '-e',
    'tell application (item 1 of argv) to quit',
    '-e',
    'end run',
    '--',
    String(appPath)
  ];
}

export function isSafeLaunchTargetPath(
  targetPath,
  {
    platform = process.platform,
    kind = 'exe',
    realpathSyncImpl = fs.realpathSync,
    statSyncImpl = fs.statSync,
    getuidImpl = typeof process.getuid === 'function' ? () => process.getuid() : null,
    tmpDir = os.tmpdir()
  } = {}
) {
  if (typeof targetPath !== 'string') return null;
  const trimmed = targetPath.trim();
  if (!trimmed || trimmed !== targetPath || UNSAFE_TARGET_PATH_RE.test(trimmed)) return null;
  if (trimmed.split(/[\\/]+/).includes('..')) return null;

  const isAbs = platform === 'win32' ? /^[a-zA-Z]:[\\/]/.test(trimmed) : trimmed.startsWith('/');
  if (!isAbs) return null;

  let realPath;
  try {
    realPath = realpathSyncImpl(trimmed);
  } catch {
    return null;
  }
  if (!realPath || UNSAFE_TARGET_PATH_RE.test(realPath)) return null;

  const norm = realPath.replace(/\\/g, '/');
  const normLower = norm.toLowerCase();
  let normTmp = '';
  try {
    normTmp = realpathSyncImpl(tmpDir).replace(/\\/g, '/').replace(/\/+$/, '');
  } catch {
    normTmp = String(tmpDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
  }

  if (platform === 'win32') {
    if (normTmp && normLower.startsWith(`${normTmp.toLowerCase()}/`)) return null;
    if (/\/temp\//i.test(normLower)) return null;
  } else {
    for (const badPrefix of ['/tmp/', '/private/tmp/', '/var/tmp/', '/private/var/tmp/', '/dev/shm/']) {
      if (norm === badPrefix.slice(0, -1) || norm.startsWith(badPrefix)) return null;
    }
    if (normTmp && (norm === normTmp || norm.startsWith(`${normTmp}/`))) return null;
  }

  let st;
  try {
    st = statSyncImpl(realPath);
  } catch {
    return null;
  }
  if (!st) return null;

  if (platform !== 'win32' && typeof getuidImpl === 'function') {
    const uid = getuidImpl();
    if (Number.isInteger(st.uid) && st.uid !== 0 && st.uid !== uid) {
      return null;
    }
  }

  if (platform === 'darwin' && kind === 'app') {
    if (!st.isDirectory()) return null;
    if (!/\/Antigravity(?:\s-\sInsiders)?\.app$/.test(norm)) return null;
    const binName = /Insiders\.app$/.test(norm) ? 'Antigravity - Insiders' : 'Antigravity';
    const innerBin = path.posix.join(norm, 'Contents', 'MacOS', binName);
    try {
      const binReal = realpathSyncImpl(innerBin);
      const binSt = statSyncImpl(binReal);
      if (!binSt || !binSt.isFile()) return null;
      if (typeof getuidImpl === 'function') {
        const uid = getuidImpl();
        if (Number.isInteger(binSt.uid) && binSt.uid !== 0 && binSt.uid !== uid) return null;
      }
    } catch {
      return null;
    }
    return realPath;
  }

  if (!st.isFile()) return null;
  const baseName = path.basename(norm);
  if (platform === 'win32') {
    if (!/^antigravity(?:\s-\sinsiders)?\.exe$/i.test(baseName)) return null;
  } else if (platform === 'linux') {
    if (!/^antigravity(?:-insiders)?$/i.test(baseName)) return null;
  } else if (platform === 'darwin') {
    if (!/^antigravity(?:\s-\sinsiders)?$/i.test(baseName)) return null;
  }

  return realPath;
}

export function readCdpRelaunchGuard({ guardPath = null, customHome = undefined } = {}) {
  const target = guardPath || getCdpRelaunchGuardPath(customHome);
  const st = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!st) return {};
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing unsafe CDP relaunch guard file: ${target}`);
  }
  try {
    const parsed = JSON.parse(stripUtf8Bom(fs.readFileSync(target, 'utf8')));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function writeCdpRelaunchGuard(data, { guardPath = null, customHome = undefined } = {}) {
  const target = guardPath || getCdpRelaunchGuardPath(customHome);
  const dir = path.dirname(target);
  const dirSt = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
    throw new Error(`Refusing unsafe CDP relaunch guard directory: ${dir}`);
  }
  if (!dirSt) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`Refusing symlink or non-file at CDP relaunch guard path: ${target}`);
  }

  const tmpPath = `${target}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    const checkBeforeRename = fs.lstatSync(target, { throwIfNoEntry: false });
    if (checkBeforeRename && (checkBeforeRename.isSymbolicLink() || !checkBeforeRename.isFile())) {
      throw new Error(`Refusing symlink at CDP relaunch guard path: ${target}`);
    }
    fs.renameSync(tmpPath, target);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  return target;
}

export function readHostVersionAndProcesses(channel = 'auto') {
  const home = os.homedir();
  const allowStable = channel !== 'insiders';
  const allowInsiders = channel !== 'stable';
  let appVersion = null;
  let runningProcesses = [];
  let launcherInstalled = false;

  if (process.platform === 'darwin') {
    const appCandidates =
      channel === 'insiders'
        ? [
            '/Applications/Antigravity - Insiders.app',
            path.join(home, 'Applications', 'Antigravity - Insiders.app')
          ]
        : [
            '/Applications/Antigravity.app',
            path.join(home, 'Applications', 'Antigravity.app'),
            '/Applications/Antigravity - Insiders.app',
            path.join(home, 'Applications', 'Antigravity - Insiders.app')
          ];
    for (const appBundle of appCandidates) {
      const infoPlist = path.join(appBundle, 'Contents', 'Info.plist');
      if (!fs.existsSync(infoPlist)) continue;
      try {
        const xml = fs.readFileSync(infoPlist, 'utf8');
        const m = xml.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
        if (m && m[1]) {
          appVersion = m[1].trim();
          break;
        }
      } catch {}
    }

    const launcherApp =
      channel === 'insiders'
        ? path.join(home, 'Applications', 'Antigravity - Insiders (Codex Theme).app')
        : path.join(home, 'Applications', 'Antigravity (Codex Theme).app');
    launcherInstalled = fs.existsSync(path.join(launcherApp, 'Contents', 'MacOS', 'launcher'));

    const ps = spawnSync('ps', buildPosixPsArgs(), { encoding: 'utf8', timeout: 2500 });
    if (ps.status === 0 && ps.stdout) {
      for (const line of String(ps.stdout).split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
        if (!m) continue;
        const pid = parseInt(m[1], 10);
        const etimeRaw = m[2];
        const cmd = m[3];
        if (!pid || NON_HOST_CMD_RE.test(cmd) || /Helper(?:\s|\.|\/)/i.test(cmd)) continue;
        const appMatch = cmd.match(
          /^(\S.*?\/Antigravity(?:\s-\sInsiders)?\.app)\/Contents\/MacOS\/(Antigravity(?:\s-\sInsiders)?)(?:\s|$)/
        );
        if (!appMatch) continue;
        const safeAppPath = isSafeLaunchTargetPath(appMatch[1], { platform: 'darwin', kind: 'app' });
        if (!safeAppPath) continue;
        const ch = /Insiders/i.test(appMatch[2]) ? 'insiders' : 'stable';
        if ((ch === 'stable' && !allowStable) || (ch === 'insiders' && !allowInsiders)) continue;
        runningProcesses.push({
          pid,
          channel: ch,
          elapsedSec: parsePosixEtimeSeconds(etimeRaw),
          appPath: safeAppPath,
          exePath: `${safeAppPath}/Contents/MacOS/${appMatch[2]}`,
          hasCdpFlag: /--remote-debugging-port(?:=|\s|$)/.test(cmd),
          hasUpdatedFlag: /--updated(?:\s|$)/.test(cmd)
        });
      }
    }
  } else if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const exeCandidates =
      channel === 'insiders'
        ? [
            path.join(localAppData, 'Programs', 'Antigravity - Insiders', 'Antigravity - Insiders.exe'),
            path.join(progFiles, 'Antigravity - Insiders', 'Antigravity - Insiders.exe')
          ]
        : [
            path.join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
            path.join(progFiles, 'Antigravity', 'Antigravity.exe'),
            path.join(localAppData, 'Programs', 'Antigravity - Insiders', 'Antigravity - Insiders.exe')
          ];
    const existingExe = exeCandidates.find((p) => fs.existsSync(p)) || '';
    const psProbe = [
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$allowStable = $${allowStable ? 'true' : 'false'}`,
      `$allowInsiders = $${allowInsiders ? 'true' : 'false'}`,
      `$now = [DateTime]::UtcNow`,
      `$ver = $null`,
      existingExe ? `$ver = (Get-Item -LiteralPath '${existingExe.replace(/'/g, "''")}').VersionInfo.ProductVersion` : '',
      `$procs = @(Get-CimInstance Win32_Process -Filter "Name = 'Antigravity.exe' OR Name = 'Antigravity - Insiders.exe'" | Where-Object { $_.CommandLine -notmatch '--type=|--crashpad|--utility-sub-type=|--import=|sidecar_sdk|--ms-enable-electron-run-as-node' } | ForEach-Object { $age = if ($_.CreationDate) { [Math]::Max(0, [int][Math]::Round(($now - ([DateTime]$_.CreationDate).ToUniversalTime()).TotalSeconds)) } else { 999999 }; @{ pid = [int]$_.ProcessId; name = [string]$_.Name; exe = [string]$_.ExecutablePath; cmd = [string]$_.CommandLine; elapsedSec = $age } })`,
      `$lnkOk = $false`,
      `$wsh = New-Object -ComObject WScript.Shell`,
      `$lnkDirs = if ($env:AG_WIN32_LNK_DIRS) { $env:AG_WIN32_LNK_DIRS -split ';' } else { @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory'), (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'), (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs'), (Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar')) }`,
      `foreach ($d in $lnkDirs) { if ($d -and (Test-Path -LiteralPath $d)) { Get-ChildItem -LiteralPath $d -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue | ForEach-Object { try { $s = $wsh.CreateShortcut($_.FullName); $leaf = [IO.Path]::GetFileName([string]$s.TargetPath); $matchTarget = (($leaf -ieq 'Antigravity.exe' -and $allowStable) -or ($leaf -ieq 'Antigravity - Insiders.exe' -and $allowInsiders)); if ($matchTarget -and ($s.Arguments -match '--remote-debugging-port')) { $lnkOk = $true } } catch {} } } }`,
      `@{ appVersion = $ver; launcherInstalled = $lnkOk; procs = $procs } | ConvertTo-Json -Compress -Depth 4`
    ]
      .filter(Boolean)
      .join('\n');
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psProbe], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 6000
    });
    if (r.status === 0 && r.stdout && r.stdout.trim()) {
      try {
        const info = JSON.parse(stripUtf8Bom(r.stdout.trim()));
        if (info.appVersion) appVersion = String(info.appVersion).trim();
        launcherInstalled = Boolean(info.launcherInstalled);
        const rawProcs = Array.isArray(info.procs) ? info.procs : info.procs ? [info.procs] : [];
        runningProcesses = rawProcs
          .map((p) => {
            const ch = /insiders/i.test(p.name || p.exe || '') ? 'insiders' : 'stable';
            const cmd = String(p.cmd || '');
            return {
              pid: Number(p.pid) || 0,
              channel: ch,
              elapsedSec: Number.isFinite(Number(p.elapsedSec)) ? Number(p.elapsedSec) : Infinity,
              appPath: '',
              exePath: String(p.exe || existingExe || ''),
              hasCdpFlag: /--remote-debugging-port(?:=|\s|$)/i.test(cmd),
              hasUpdatedFlag: /--updated(?:\s|$)/i.test(cmd)
            };
          })
          .filter(
            (p) =>
              p.pid > 0 && ((p.channel === 'stable' && allowStable) || (p.channel === 'insiders' && allowInsiders))
          );
      } catch {}
    }
  } else {
    const desktopOverride = path.join(home, '.local', 'share', 'applications', 'antigravity.desktop');
    launcherInstalled =
      fs.existsSync(desktopOverride) && fs.readFileSync(desktopOverride, 'utf8').includes('--remote-debugging-port');
    const pkgCandidates = ['/usr/share/antigravity/resources/app/package.json', '/opt/Antigravity/resources/app/package.json'];
    for (const pkgPath of pkgCandidates) {
      if (fs.existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(stripUtf8Bom(fs.readFileSync(pkgPath, 'utf8')));
          if (pkg.version) {
            appVersion = String(pkg.version);
            break;
          }
        } catch {}
      }
    }
    const ps = spawnSync('ps', buildPosixPsArgs(), { encoding: 'utf8', timeout: 2500 });
    if (ps.status === 0 && ps.stdout) {
      for (const line of String(ps.stdout).split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
        if (!m) continue;
        const pid = parseInt(m[1], 10);
        const etimeRaw = m[2];
        const cmd = m[3];
        if (!pid || NON_HOST_CMD_RE.test(cmd) || /daemon\.mjs|install\.mjs/i.test(cmd)) continue;
        const binMatch = cmd.match(/^(\/\S*\/antigravity(?:-insiders)?)(?:\s|$)/i);
        if (!binMatch) continue;
        const safeExePath = isSafeLaunchTargetPath(binMatch[1], { platform: 'linux', kind: 'exe' });
        if (!safeExePath) continue;
        const ch = /insiders/i.test(safeExePath) ? 'insiders' : 'stable';
        if ((ch === 'stable' && !allowStable) || (ch === 'insiders' && !allowInsiders)) continue;
        runningProcesses.push({
          pid,
          channel: ch,
          elapsedSec: parsePosixEtimeSeconds(etimeRaw),
          appPath: '',
          exePath: safeExePath,
          hasCdpFlag: /--remote-debugging-port(?:=|\s|$)/.test(cmd),
          hasUpdatedFlag: /--updated(?:\s|$)/.test(cmd)
        });
      }
    }
  }

  return { appVersion, runningProcesses, launcherInstalled };
}

export function ensureCdpLaunchers(channel = 'auto', options = {}) {
  const home = os.homedir();
  const allowStable = channel !== 'insiders';
  const allowInsiders = channel !== 'stable';
  const withDarwinLauncher = Boolean(options && options.withLauncher);

  if (process.platform === 'darwin') {
    if (!withDarwinLauncher) {
      const cleaned = removeCdpLaunchers();
      return {
        platform: 'darwin',
        mode: 'single-icon-m2-relay',
        launchers: [],
        cleanedLegacyLaunchers: cleaned
      };
    }

    const appsDir = path.join(home, 'Applications');
    const specs = [
      allowStable
        ? {
            channel: 'stable',
            srcApp: ['/Applications/Antigravity.app', path.join(appsDir, 'Antigravity.app')].find((p) => fs.existsSync(p)),
            launcherName: 'Antigravity (Codex Theme).app',
            bundleId: MAC_LAUNCHER_BUNDLE_PREFIX,
            displayName: 'Antigravity (Codex Theme)'
          }
        : null,
      allowInsiders
        ? {
            channel: 'insiders',
            srcApp: ['/Applications/Antigravity - Insiders.app', path.join(appsDir, 'Antigravity - Insiders.app')].find(
              (p) => fs.existsSync(p)
            ),
            launcherName: 'Antigravity - Insiders (Codex Theme).app',
            bundleId: `${MAC_LAUNCHER_BUNDLE_PREFIX}.insiders`,
            displayName: 'Antigravity - Insiders (Codex Theme)'
          }
        : null
    ].filter((s) => s && s.srcApp);

    const created = [];
    for (const spec of specs) {
      try {
        const destApp = path.join(appsDir, spec.launcherName);
        const contentsDir = path.join(destApp, 'Contents');
        const macosDir = path.join(contentsDir, 'MacOS');
        const resDir = path.join(contentsDir, 'Resources');
        fs.mkdirSync(macosDir, { recursive: true });
        fs.mkdirSync(resDir, { recursive: true });

        const srcResDir = path.join(spec.srcApp, 'Contents', 'Resources');
        let iconBase = '';
        if (fs.existsSync(srcResDir)) {
          const icnsCandidate =
            ['icon.icns', 'electron.icns'].find((n) => fs.existsSync(path.join(srcResDir, n))) ||
            fs.readdirSync(srcResDir).find((n) => n.endsWith('.icns')) ||
            '';
          if (icnsCandidate) {
            fs.copyFileSync(path.join(srcResDir, icnsCandidate), path.join(resDir, 'icon.icns'));
            iconBase = 'icon';
          }
        }

        const plistXml = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
          '<plist version="1.0">',
          '<dict>',
          '  <key>CFBundleExecutable</key>',
          '  <string>launcher</string>',
          '  <key>CFBundleIdentifier</key>',
          `  <string>${spec.bundleId}</string>`,
          '  <key>CFBundleName</key>',
          `  <string>${spec.displayName}</string>`,
          '  <key>CFBundleDisplayName</key>',
          `  <string>${spec.displayName}</string>`,
          '  <key>CFBundlePackageType</key>',
          '  <string>APPL</string>',
          '  <key>CFBundleShortVersionString</key>',
          '  <string>1.5.5</string>',
          '  <key>CFBundleVersion</key>',
          '  <string>110</string>',
          ...(iconBase ? ['  <key>CFBundleIconFile</key>', `  <string>${iconBase}</string>`] : []),
          '  <key>LSMinimumSystemVersion</key>',
          '  <string>12.0</string>',
          '  <key>LSUIElement</key>',
          '  <true/>',
          '  <key>NSHighResolutionCapable</key>',
          '  <true/>',
          '</dict>',
          '</plist>',
          ''
        ].join('\n');
        fs.writeFileSync(path.join(contentsDir, 'Info.plist'), plistXml, 'utf8');

        const escapedAppPath = spec.srcApp.replace(/(["\\$`])/g, '\\$1');
        const launcherScript = [
          '#!/bin/sh',
          '# Managed by antigravity-codex-theme (Optional M1 CDP Opt-in Launcher)',
          `exec /usr/bin/open -a "${escapedAppPath}" --args --remote-debugging-port=0 "$@"`,
          ''
        ].join('\n');
        const binPath = path.join(macosDir, 'launcher');
        fs.writeFileSync(binPath, launcherScript, { encoding: 'utf8', mode: 0o755 });
        fs.chmodSync(binPath, 0o755);

        const lsreg =
          '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
        if (fs.existsSync(lsreg)) {
          spawnSync(lsreg, ['-f', destApp], { stdio: 'ignore', timeout: 4000 });
        }
        created.push(destApp);
      } catch {}
    }
    return { platform: 'darwin', mode: 'optional-m1-launcher', launchers: created };
  }

  if (process.platform === 'win32') {
    const psPatch = [
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$allowStable = $${allowStable ? 'true' : 'false'}`,
      `$allowInsiders = $${allowInsiders ? 'true' : 'false'}`,
      `$wsh = New-Object -ComObject WScript.Shell`,
      `$rawDirs = if ($env:AG_WIN32_LNK_DIRS) { $env:AG_WIN32_LNK_DIRS -split ';' } else { @(`,
      `  [Environment]::GetFolderPath('Desktop'),`,
      `  [Environment]::GetFolderPath('CommonDesktopDirectory'),`,
      `  (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'),`,
      `  (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs'),`,
      `  (Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar')`,
      `) }`,
      `$dirs = @($rawDirs | Where-Object { $_ -and (Test-Path -LiteralPath $_) })`,
      `$patched = @(); $already = @(); $skipped = @()`,
      `foreach ($d in $dirs) {`,
      `  Get-ChildItem -LiteralPath $d -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue | ForEach-Object {`,
      `    $lnkPath = $_.FullName`,
      `    try {`,
      `      $sc = $wsh.CreateShortcut($lnkPath)`,
      `      $leaf = [IO.Path]::GetFileName([string]$sc.TargetPath)`,
      `      $isStable = ($leaf -ieq 'Antigravity.exe')`,
      `      $isIns = ($leaf -ieq 'Antigravity - Insiders.exe')`,
      `      if ((-not $isStable -or -not $allowStable) -and (-not $isIns -or -not $allowInsiders)) { return }`,
      `      $argsStr = [string]$sc.Arguments`,
      `      if ($argsStr -match '--remote-debugging-port') { $already += $lnkPath; return }`,
      `      $sc.Arguments = if ($argsStr.Trim()) { "$($argsStr.Trim()) --remote-debugging-port=0" } else { '--remote-debugging-port=0' }`,
      `      $sc.Save()`,
      `      $patched += $lnkPath`,
      `    } catch { $skipped += $lnkPath }`,
      `  }`,
      `}`,
      `@{ patched = $patched; already = $already; skipped = $skipped } | ConvertTo-Json -Compress -Depth 3`
    ].join('\n');
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psPatch], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 8000
    });
    try {
      const parsed = JSON.parse(stripUtf8Bom(String(r.stdout || '').trim()) || '{}');
      const normArr = (v) => (Array.isArray(v) ? v : v ? [v] : []);
      return {
        platform: 'win32',
        mode: 'in-place-lnk',
        patched: normArr(parsed.patched),
        already: normArr(parsed.already),
        skipped: normArr(parsed.skipped)
      };
    } catch {
      return { platform: 'win32', mode: 'in-place-lnk', patched: [], already: [], skipped: [] };
    }
  }

  if (process.platform === 'linux') {
    const updated = [];
    const sysApps = '/usr/share/applications';
    const userApps = path.join(home, '.local', 'share', 'applications');
    const names = [
      allowStable ? 'antigravity.desktop' : null,
      allowInsiders ? 'antigravity-insiders.desktop' : null
    ].filter(Boolean);
    for (const name of names) {
      try {
        const srcPath = fs.existsSync(path.join(userApps, name))
          ? path.join(userApps, name)
          : path.join(sysApps, name);
        if (!fs.existsSync(srcPath)) continue;
        const raw = fs.readFileSync(srcPath, 'utf8');
        let next = raw.replace(/^(Exec=.*)$/gm, (line) =>
          /--remote-debugging-port/.test(line) ? line : `${line} --remote-debugging-port=0`
        );
        if (!next.includes(LINUX_DESKTOP_MARKER)) {
          next = `${LINUX_DESKTOP_MARKER}\n${next}`;
        }
        fs.mkdirSync(userApps, { recursive: true });
        const destPath = path.join(userApps, name);
        fs.writeFileSync(destPath, next, 'utf8');
        updated.push(destPath);
      } catch {}
    }
    return { platform: 'linux', mode: 'desktop-entry', desktopFiles: updated };
  }

  return { platform: process.platform, mode: 'unknown' };
}

export function removeCdpLaunchers() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    const appsDir = path.join(home, 'Applications');
    const lsreg =
      '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
    const removed = [];
    for (const name of ['Antigravity (Codex Theme).app', 'Antigravity - Insiders (Codex Theme).app']) {
      const appPath = path.join(appsDir, name);
      const plistPath = path.join(appPath, 'Contents', 'Info.plist');
      if (!fs.existsSync(plistPath)) continue;
      try {
        const xml = fs.readFileSync(plistPath, 'utf8');
        if (!xml.includes(MAC_LAUNCHER_BUNDLE_PREFIX)) continue;
        if (fs.existsSync(lsreg)) {
          spawnSync(lsreg, ['-u', appPath], { stdio: 'ignore', timeout: 4000 });
        }
        if (fs.existsSync('/usr/bin/trash')) {
          spawnSync('/usr/bin/trash', [appPath], { stdio: 'ignore', timeout: 4000 });
        } else {
          fs.rmSync(appPath, { recursive: true, force: true });
        }
        removed.push(appPath);
      } catch {}
    }
    return removed;
  }

  if (process.platform === 'win32') {
    const psClean = [
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$wsh = New-Object -ComObject WScript.Shell`,
      `$rawDirs = if ($env:AG_WIN32_LNK_DIRS) { $env:AG_WIN32_LNK_DIRS -split ';' } else { @(`,
      `  [Environment]::GetFolderPath('Desktop'),`,
      `  [Environment]::GetFolderPath('CommonDesktopDirectory'),`,
      `  (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'),`,
      `  (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs'),`,
      `  (Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar')`,
      `) }`,
      `$dirs = @($rawDirs | Where-Object { $_ -and (Test-Path -LiteralPath $_) })`,
      `foreach ($d in $dirs) {`,
      `  Get-ChildItem -LiteralPath $d -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue | ForEach-Object {`,
      `    try {`,
      `      $sc = $wsh.CreateShortcut($_.FullName)`,
      `      $leaf = [IO.Path]::GetFileName([string]$sc.TargetPath)`,
      `      if (($leaf -ieq 'Antigravity.exe') -or ($leaf -ieq 'Antigravity - Insiders.exe')) {`,
      `        $orig = [string]$sc.Arguments`,
      `        $clean = ($orig -replace '(^|\\s)--remote-debugging-port(=\\d+)?(\\s|$)', ' ').Trim()`,
      `        if ($clean -ne $orig.Trim()) { $sc.Arguments = $clean; $sc.Save() }`,
      `      }`,
      `    } catch {}`,
      `  }`,
      `}`
    ].join('\n');
    spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psClean], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 8000
    });
    return [];
  }

  if (process.platform === 'linux') {
    const removed = [];
    const userApps = path.join(home, '.local', 'share', 'applications');
    for (const name of ['antigravity.desktop', 'antigravity-insiders.desktop']) {
      const p = path.join(userApps, name);
      if (!fs.existsSync(p)) continue;
      try {
        const raw = fs.readFileSync(p, 'utf8');
        if (raw.includes(LINUX_DESKTOP_MARKER)) {
          fs.unlinkSync(p);
          removed.push(p);
        }
      } catch {}
    }
    return removed;
  }

  return [];
}

export function hasRecentActiveConversationWal(channel = 'auto', windowSec = 15) {
  const home = os.homedir();
  const dirs =
    channel === 'insiders'
      ? [path.join(home, '.gemini', 'antigravity-insiders', 'conversations')]
      : channel === 'stable'
      ? [path.join(home, '.gemini', 'antigravity', 'conversations')]
      : [
          path.join(home, '.gemini', 'antigravity', 'conversations'),
          path.join(home, '.gemini', 'antigravity-insiders', 'conversations')
        ];
  const now = Date.now();
  const windowMs = windowSec * 1000;
  const activeFiles = [];
  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.db-wal')) continue;
        const full = path.join(dir, name);
        const st = fs.statSync(full, { throwIfNoEntry: false });
        if (st && st.size > 4096 && now - st.mtimeMs < windowMs) {
          activeFiles.push({ file: name, ageMs: Math.round(now - st.mtimeMs), bytes: st.size });
        }
      }
    } catch {}
  }
  return activeFiles;
}

export async function relaunchAntigravityWithCdp({
  channel = 'auto',
  force = false,
  targetDir,
  detectEnvironment,
  inspectLiveWindow
}) {
  const daemonPath = path.join(targetDir, 'core', 'daemon.mjs');

  if (!force) {
    const activeWals = hasRecentActiveConversationWal(channel, 15);
    if (activeWals.length > 0) {
      return {
        exitCode: 2,
        payload: {
          ok: false,
          reason: 'active_conversation_detected',
          activeWals,
          hint: 'An Agent conversation updated its WAL within the last 15s. Wait until the turn finishes, or pass --force to relaunch anyway.'
        }
      };
    }
  }

  const hostBefore = readHostVersionAndProcesses(channel);
  const procsToStop = hostBefore.runningProcesses;
  const home = os.homedir();

  try {
    const guardPath = getCdpRelaunchGuardPath();
    const prevGuard = readCdpRelaunchGuard({ guardPath });
    const prevHandled = Array.isArray(prevGuard.handledPids) ? prevGuard.handledPids : [];
    writeCdpRelaunchGuard(
      {
        lastRelaunchAtMs: Date.now(),
        lastChannel: channel,
        reason: 'manual-cli-relaunch',
        handledPids: Array.from(new Set([...prevHandled.slice(-15), ...procsToStop.map((p) => p.pid)]))
      },
      { guardPath }
    );
  } catch {}

  let launchTarget = procsToStop[0] || null;
  if (!launchTarget) {
    if (process.platform === 'darwin') {
      const appPath =
        channel === 'insiders'
          ? '/Applications/Antigravity - Insiders.app'
          : ['/Applications/Antigravity.app', path.join(home, 'Applications/Antigravity.app')].find((p) =>
              fs.existsSync(p)
            ) || '/Applications/Antigravity.app';
      launchTarget = { channel: channel === 'insiders' ? 'insiders' : 'stable', appPath, exePath: '' };
    } else if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
      const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
      const cands =
        channel === 'insiders'
          ? [
              path.join(localAppData, 'Programs', 'Antigravity - Insiders', 'Antigravity - Insiders.exe'),
              path.join(progFiles, 'Antigravity - Insiders', 'Antigravity - Insiders.exe')
            ]
          : [
              path.join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
              path.join(progFiles, 'Antigravity', 'Antigravity.exe')
            ];
      const exePath = cands.find((p) => fs.existsSync(p)) || '';
      launchTarget = { channel: channel === 'insiders' ? 'insiders' : 'stable', appPath: '', exePath };
    } else {
      const cands =
        channel === 'insiders'
          ? ['/usr/bin/antigravity-insiders', '/usr/local/bin/antigravity-insiders', '/opt/Antigravity - Insiders/antigravity-insiders']
          : ['/usr/bin/antigravity', '/usr/local/bin/antigravity', '/opt/Antigravity/antigravity', '/usr/share/antigravity/antigravity'];
      const exePath = cands.find((p) => fs.existsSync(p)) || '';
      launchTarget = { channel: channel === 'insiders' ? 'insiders' : 'stable', appPath: '', exePath };
    }
  }

  for (const p of procsToStop) {
    if (process.platform === 'darwin' && p.appPath) {
      const safeQuitApp = isSafeLaunchTargetPath(p.appPath, { platform: 'darwin', kind: 'app' });
      if (safeQuitApp) {
        spawnSync('osascript', buildMacQuitOsascriptArgs(safeQuitApp), { stdio: 'ignore', timeout: 3000 });
        for (let i = 0; i < 25 && isPidAlive(p.pid); i++) sleepSync(100);
      }
    } else if (process.platform === 'win32') {
      const stopPs = `$gp = Get-Process -Id ${p.pid} -ErrorAction SilentlyContinue; if ($gp) { [void]$gp.CloseMainWindow(); if (-not $gp.WaitForExit(1800)) { Stop-Process -Id ${p.pid} -Force -ErrorAction SilentlyContinue } }`;
      spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', stopPs], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000
      });
    }
    if (isPidAlive(p.pid)) {
      try {
        process.kill(p.pid, 'SIGTERM');
      } catch {}
      for (let i = 0; i < 35 && isPidAlive(p.pid); i++) sleepSync(100);
    }
    if (isPidAlive(p.pid) && process.platform !== 'win32') {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {}
      for (let i = 0; i < 15 && isPidAlive(p.pid); i++) sleepSync(80);
    }
  }

  // Wait briefly for Electron SingletonLock release before launching with --remote-debugging-port=0
  sleepSync(250);

  if (process.platform === 'darwin' && launchTarget.appPath) {
    const safeLaunchApp = isSafeLaunchTargetPath(launchTarget.appPath, { platform: 'darwin', kind: 'app' });
    if (!safeLaunchApp) {
      return {
        exitCode: 1,
        payload: { ok: false, reason: 'unsafe_or_missing_launch_target' }
      };
    }
    spawnSync('/usr/bin/open', ['-a', safeLaunchApp, '--args', '--remote-debugging-port=0'], {
      stdio: 'ignore',
      timeout: 5000
    });
  } else if (launchTarget.exePath) {
    const safeLaunchExe = isSafeLaunchTargetPath(launchTarget.exePath, { platform: process.platform, kind: 'exe' });
    if (!safeLaunchExe) {
      return {
        exitCode: 1,
        payload: { ok: false, reason: 'unsafe_or_missing_launch_target' }
      };
    }
    const child = spawn(safeLaunchExe, ['--remote-debugging-port=0'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });
    child.on('error', () => {});
    child.unref();
  } else {
    return {
      exitCode: 1,
      payload: { ok: false, reason: 'executable_not_found' }
    };
  }

  let live = { reachable: false };
  for (let i = 0; i < 30; i++) {
    sleepSync(500);
    const curEnv = await detectEnvironment(launchTarget.channel || channel);
    const targetChInfo = curEnv.channels?.[launchTarget.channel || 'stable'];
    if (targetChInfo && !targetChInfo.portFileExists) continue;
    if (fs.existsSync(daemonPath)) {
      spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', daemonPath, '--once'], {
        stdio: 'ignore',
        windowsHide: true
      });
    }
    live = await inspectLiveWindow(curEnv);
    if (live.reachable && live.state?.hasStyle) break;
  }

  const ok = Boolean(live.reachable && live.state?.hasStyle);
  return {
    exitCode: ok ? 0 : 1,
    payload: {
      ok,
      stoppedPids: procsToStop.map((p) => p.pid),
      version: live.state?.version || null,
      themeStyle: Boolean(live.state?.hasStyle),
      dictCount: live.state?.dictCount || 0,
      pillMounted: Boolean(live.state?.pillMounted),
      live
    }
  };
}
