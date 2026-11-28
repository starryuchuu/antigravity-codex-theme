/**
 * core/installer/manifest.mjs — Recursive SHA-256 Manifest Builder, Verifier & Dist Packager
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const TOP_LEVEL_MANIFEST_FILES = Object.freeze([
  'install.mjs',
  'package.json',
  'README.md',
  'SKILL.md',
  'LICENSE'
]);

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function hashBufferLfNormalized(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const text = raw.toString('utf8');
  const lfBuf = text.includes('\r\n') ? Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8') : raw;
  return {
    sha256: crypto.createHash('sha256').update(lfBuf).digest('hex'),
    bytes: lfBuf.length
  };
}

export function resolveSafeSubpath(rootDir, relPath) {
  if (typeof relPath !== 'string') return null;
  const trimmed = relPath.trim();
  if (
    !trimmed ||
    trimmed !== relPath ||
    trimmed.includes('\0') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    return null;
  }
  const parts = trimmed.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) {
    return null;
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, trimmed);
  const relBack = path.relative(resolvedRoot, resolvedTarget);
  if (!relBack || relBack.startsWith('..') || path.isAbsolute(relBack)) {
    return null;
  }
  return resolvedTarget;
}

function walkRelativeCoreFiles(coreDir, subDir = '', out = []) {
  const fullDir = subDir ? path.join(coreDir, subDir) : coreDir;
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    if (!subDir && entry.name === 'manifest.json') continue;
    const rel = subDir ? `${subDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      walkRelativeCoreFiles(coreDir, rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function readPackageMeta(baseDir) {
  try {
    const pkgPath = path.join(baseDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const raw = fs.readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, '');
      const pkg = JSON.parse(raw);
      return {
        name: pkg.name || 'antigravity-codex-theme',
        version: pkg.version || '1.0.0'
      };
    }
  } catch {}
  return { name: 'antigravity-codex-theme', version: '1.0.0' };
}

export function buildManifest(baseDir) {
  const coreDir = path.join(baseDir, 'core');
  if (!fs.existsSync(coreDir)) {
    throw new Error(`Missing core directory: ${coreDir}`);
  }
  const relFiles = walkRelativeCoreFiles(coreDir).sort((a, b) => a.localeCompare(b));
  const entries = {};
  for (const rel of relFiles) {
    const p = path.join(coreDir, rel);
    const stat = fs.statSync(p);
    entries[rel] = {
      sha256: sha256File(p),
      bytes: stat.size
    };
  }
  const topLevel = {};
  for (const topFile of TOP_LEVEL_MANIFEST_FILES) {
    const p = path.join(baseDir, topFile);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink()) continue;
    topLevel[topFile] = hashBufferLfNormalized(fs.readFileSync(p));
  }
  const meta = readPackageMeta(baseDir);
  const manifest = {
    name: meta.name,
    version: meta.version,
    minNodeVersion: '22.13.0',
    fullMetricsNodeVersion: '22.13.0',
    files: entries,
    topLevel
  };
  const manifestPath = path.join(coreDir, 'manifest.json');
  const serialized = JSON.stringify(manifest, null, 2) + '\n';
  const tmpPath = `${manifestPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  try {
    fs.renameSync(tmpPath, manifestPath);
  } catch {
    fs.writeFileSync(manifestPath, serialized, 'utf8');
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
  }
  return manifest;
}

export function verifyTopLevelFileIntegrity(baseDir, fileName, manifestObj = null) {
  const safePath = resolveSafeSubpath(baseDir, fileName);
  if (!safePath) {
    return { ok: false, reason: 'unsafe_path' };
  }
  let manifest = manifestObj;
  if (!manifest) {
    const manifestPath = path.join(baseDir, 'core', 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      return { ok: false, reason: 'missing manifest.json' };
    }
    try {
      const raw = fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
      manifest = JSON.parse(raw);
    } catch (err) {
      return { ok: false, reason: `invalid manifest.json: ${err?.message || 'parse error'}` };
    }
  }
  const expectedMeta = manifest?.topLevel && typeof manifest.topLevel === 'object' ? manifest.topLevel[fileName] : null;
  if (!expectedMeta || typeof expectedMeta.sha256 !== 'string' || !SHA256_HEX_RE.test(expectedMeta.sha256)) {
    return { ok: false, reason: `missing topLevel hash for ${fileName}` };
  }
  const st = fs.lstatSync(safePath, { throwIfNoEntry: false });
  if (!st) {
    return { ok: false, reason: 'missing' };
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    return { ok: false, reason: 'unsafe_path' };
  }
  const rawBuf = fs.readFileSync(safePath);
  const directSha = crypto.createHash('sha256').update(rawBuf).digest('hex');
  if (directSha === expectedMeta.sha256) {
    return { ok: true, sha256: directSha };
  }
  const lf = hashBufferLfNormalized(rawBuf);
  if (lf.sha256 === expectedMeta.sha256) {
    return { ok: true, sha256: lf.sha256 };
  }
  return { ok: false, reason: 'modified', expected: expectedMeta.sha256, actual: directSha };
}

export function verifyCoreIntegrity(baseDir) {
  const coreDir = path.join(baseDir, 'core');
  const manifestPath = path.join(coreDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, reason: 'missing manifest.json', modified: [] };
  }
  let manifest;
  try {
    const raw = fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
    manifest = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      reason: `invalid manifest.json: ${err?.message || 'parse error'}`,
      modified: []
    };
  }
  if (!manifest || typeof manifest !== 'object' || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    return { ok: false, reason: 'invalid manifest.json schema', modified: [] };
  }

  const modified = [];
  const expectedFiles = manifest.files;
  let realCoreDir = path.resolve(coreDir);
  try {
    realCoreDir = fs.realpathSync.native(coreDir);
  } catch {}

  for (const [rel, meta] of Object.entries(expectedFiles)) {
    if (!meta || typeof meta !== 'object' || typeof meta.sha256 !== 'string' || !SHA256_HEX_RE.test(meta.sha256)) {
      modified.push({ file: rel, status: 'invalid_meta' });
      continue;
    }
    const p = resolveSafeSubpath(coreDir, rel);
    if (!p) {
      modified.push({ file: rel, status: 'unsafe_path' });
      continue;
    }
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) {
      modified.push({ file: rel, status: 'missing' });
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      modified.push({ file: rel, status: 'unsafe_path' });
      continue;
    }
    try {
      const realTarget = fs.realpathSync.native(p);
      const relReal = path.relative(realCoreDir, realTarget);
      if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) {
        modified.push({ file: rel, status: 'unsafe_path' });
        continue;
      }
    } catch {
      modified.push({ file: rel, status: 'unsafe_path' });
      continue;
    }
    let actualHash = sha256File(p);
    if (actualHash !== meta.sha256) {
      // Strictly read-only CRLF -> LF check in memory; never mutate files on disk
      try {
        const rawText = fs.readFileSync(p, 'utf8');
        if (rawText.includes('\r\n')) {
          const lfText = rawText.replace(/\r\n/g, '\n');
          const lfHash = crypto.createHash('sha256').update(Buffer.from(lfText, 'utf8')).digest('hex');
          if (lfHash === meta.sha256) {
            actualHash = lfHash;
          }
        }
      } catch {}
    }
    if (actualHash !== meta.sha256) {
      modified.push({ file: rel, status: 'modified', expected: meta.sha256, actual: actualHash });
    }
  }

  for (const rel of walkRelativeCoreFiles(coreDir)) {
    if (!Object.prototype.hasOwnProperty.call(expectedFiles, rel)) {
      modified.push({ file: rel, status: 'untracked' });
    }
  }

  return { ok: modified.length === 0, manifest, modified };
}

export function buildDistZip(baseDir) {
  const manifest = buildManifest(baseDir);
  const distDir = path.join(baseDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  const zipName = `${manifest.name}-v${manifest.version}.zip`;
  const zipPath = path.join(distDir, zipName);
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

  const includeItems = [
    'LICENSE',
    'package.json',
    'SKILL.md',
    'README.md',
    'install.mjs',
    '.gitattributes',
    '.gitignore',
    'core',
    'user',
    'assets',
    'tests'
  ].filter((item) => fs.existsSync(path.join(baseDir, item)));

  if (process.platform === 'win32') {
    const psArgs = [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path ${includeItems.map((i) => `'${i}'`).join(',')} -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`
    ];
    const r = spawnSync('powershell', psArgs, { cwd: baseDir, stdio: 'inherit', windowsHide: true });
    if (r.status !== 0) throw new Error('Compress-Archive failed');
  } else {
    const r = spawnSync('zip', ['-r', '-q', zipPath, ...includeItems, '-x', '*.DS_Store'], {
      cwd: baseDir,
      stdio: 'inherit'
    });
    if (r.status !== 0) throw new Error('zip command failed');
    for (const [name, meta] of Object.entries(manifest.files)) {
      const uz = spawnSync('unzip', ['-p', zipPath, `core/${name}`], { maxBuffer: 20 * 1024 * 1024 });
      if (uz.status !== 0) {
        fs.unlinkSync(zipPath);
        throw new Error(`Verification failed: missing core/${name} in ${zipName}`);
      }
      const actualSha = crypto.createHash('sha256').update(uz.stdout).digest('hex');
      if (actualSha !== meta.sha256 || uz.stdout.length !== meta.bytes) {
        fs.unlinkSync(zipPath);
        throw new Error(
          `Verification failed for core/${name} in ${zipName}: expected ${meta.sha256} (${meta.bytes}B), got ${actualSha} (${uz.stdout.length}B)`
        );
      }
    }
  }
  return { zipPath, version: manifest.version, filesVerified: Object.keys(manifest.files).length };
}
