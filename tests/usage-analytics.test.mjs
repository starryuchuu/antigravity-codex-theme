import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { CACHE_SCHEMA_VERSION, createUsageAnalyticsReader } from '../core/daemon/usage-analytics.mjs';
import { createSshRemoteController, REMOTE_PY_EXTRACTOR } from '../core/daemon/ssh-remote.mjs';
import { createBundleController, sanitizeConfigPatch } from '../core/daemon/paths.mjs';
import { createCdpManager } from '../core/daemon/cdp-bridge.mjs';

const localNoon = day => new Date(2026, 10, day, 12).getTime();
const nowMs = localNoon(30);
const id = n => 'aaaaaaaa-1234-1234-abcd-' + String(n).padStart(12, '0');
const model = 'Gemini 4 Neon (XHigh)';
const label = 'Gemini 4 Neon (Extra High)';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-usage-analytics-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function varint(n) {
  const bytes = [];
  while (n >= 128) {
    bytes.push(n % 128 + 128);
    n = Math.floor(n / 128);
  }
  return Buffer.from([...bytes, n]);
}

function proto(fields) {
  return Buffer.concat(fields.flatMap(([num, value]) => {
    if (typeof value === 'number') return [varint(num * 8), varint(value)];
    const bytes = Buffer.from(value);
    return [varint(num * 8 + 2), varint(bytes.length), bytes];
  }));
}

function timestamp(ms) {
  return proto([[1, Math.floor(ms / 1000)], [2, (ms % 1000) * 1000000]]);
}

// Per unit: 100 fresh input, 60 cache reads, 10 cache writes, 30 output
// (including 12 thinking), one second to first token and three seconds streaming.
function generation(step, name = model, units = 1) {
  const usage = proto([[2, 100 * units], [3, 30 * units], [4, 10 * units],
    [5, 60 * units], [9, 12 * units], [10, 18 * units]]);
  return proto([[2, step], [1, proto([
    [4, usage], [9, proto([[10, proto([[4, 1000]])]])], [11, proto([[1, 1]])],
    [12, proto([[1, 3]])], [21, name]
  ])]]);
}

function createDb(dir, dbId, { created, project = 'workspace', steps = [], rows = [],
  trajectoryType, root, parent, kind, refs } = {}) {
  const file = path.join(dir, dbId + '.db');
  const db = new DatabaseSync(file);
  try {
    // No payload column: accidentally querying step_payload must break these assertions.
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);' +
      'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);' +
      'CREATE TABLE trajectory_metadata_blob (data BLOB)');
    if (trajectoryType !== undefined) {
      db.exec('CREATE TABLE trajectory_meta (trajectory_type INTEGER)');
      db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(trajectoryType);
    }
    if (refs) {
      db.exec('CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB)');
      const insert = db.prepare('INSERT INTO parent_references VALUES (?, ?)');
      refs.forEach(([ref, step], i) => insert.run(i, proto([[2, step], [6, ref]])));
    }
    if (created) db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?)')
      .run(proto([[2, timestamp(created)], [18, project], [5, parent], [6, root], [17, kind]]
        .filter(([, value]) => value !== undefined)));
    const insertStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?)');
    for (const [idx, type, ms] of steps) insertStep.run(idx, type, ms ? proto([[1, timestamp(ms)]]) : null);
    const insertRow = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    rows.forEach((row, idx) => insertRow.run(idx, row));
  } finally {
    db.close();
  }
  return file;
}

function reader(cacheFile = null, Db = DatabaseSync) {
  return createUsageAnalyticsReader({ getDatabaseSync: () => Db, cacheFile });
}

test('SSH analytics reads filtered SQLite snapshots, reuses unchanged rollups and invalidates a removed fork parent', async t => {
  if (spawnSync('python3', ['--version']).status !== 0) return t.skip('python3 not installed');
  const home = tempDir(t);
  const dir = path.join(home, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(home, 'metrics_reader.py');
  fs.writeFileSync(script, REMOTE_PY_EXTRACTOR);
  const secret = 'private-error-and-prompt';
  const parent = createDb(dir, id(1), { created: nowMs, rows: [generation(0)] });
  const fork = createDb(dir, id(2), {
    created: nowMs, project: 'remote-project', refs: [[id(1), 0]],
    steps: [[1, 15, nowMs]],
    rows: [generation(0), Buffer.concat([generation(2), proto([[99, secret]])])]
  });
  const db = new DatabaseSync(fork);
  db.exec('ALTER TABLE steps ADD COLUMN step_payload BLOB');
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(3, 14, null, proto([[19, proto([[2, secret]])]]));
  db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(2, proto([[2, 4], [1, proto([
    [4, proto([[2, 5]])], [17, proto([[3, secret]])], [21, model]
  ])]]));
  db.close();

  let connections = 0;
  const ctrl = createSshRemoteController({ spawnImpl() {
    connections++;
    return spawn('python3', ['-u', script, '--serve'], { env: { ...process.env, HOME: home } });
  } });
  t.after(() => ctrl.stop());
  const cfg = { enabled: true, modules: { sshRemote: true }, sshHosts: ['test-host'] };
  assert.equal(ctrl.requestUsage('unlisted', { usage: 'list' }, cfg), null);
  assert.equal(ctrl.requestUsage('test-host', { usage: 'list' }, { ...cfg, modules: {} }), null);
  assert.equal(connections, 0);
  const request = async req => {
    const response = await ctrl.requestUsage('test-host', req, cfg);
    assert.doesNotMatch(JSON.stringify(response), new RegExp(Buffer.from(secret).toString('hex')));
    return response;
  };
  const get = reader().getRemoteUsageAnalytics;
  const opts = { nowMs, range: '7d' };
  const first = await get('test-host', request, opts);
  assert.equal(first.scanStats.parsedDbs, 2);
  assert.equal(first.kpis.totalTok, 405);
  assert.equal(first.kpis.userTurns, 1);
  assert.equal(first.logs.errorCount, 1);
  assert.equal(first.logs.items.find(item => item.errMsg).errMsg, 'Request failed');
  assert.ok(first.logs.items.every(item => !item.fallbackTitle));
  assert.ok(first.filterOptions.projects.includes('remote-project'));
  const cached = await get('test-host', request, { ...opts, logFilter: 'error' });
  assert.equal(cached.scanStats.cachedDbs, 2);
  assert.equal(cached.logs.totalMatched, 1);
  fs.unlinkSync(parent);
  const updated = await get('test-host', request, opts);
  assert.equal(updated.scanStats.parsedDbs, 1);
  assert.equal(updated.kpis.totalTok, 405);
  assert.equal(connections, 1);
});

test('SSH analytics preserves completed batches after mid-scan failure, isolates bad snapshots, reuses cached snapshots and evicts removed hosts', async () => {
  const analytics = reader();
  const dbs = Array.from({ length: 18 }, (_, i) => [id(i + 1), `sig-${i + 1}:100|0:0`, nowMs]);
  const validSnapshot = {
    trajectoryType: 4,
    metadata: proto([[2, proto([[1, Math.floor(nowMs / 1000)]])], [18, 'remote-proj']]).toString('hex'),
    parentRefs: [],
    steps: [[1, 15, proto([[1, proto([[1, Math.floor(nowMs / 1000)]])]]).toString('hex')]],
    generations: [[0, generation(1).toString('hex')]]
  };
  let readAttempts = 0;
  let listCalls = 0;
  const readBatches = [];
  const request = async req => {
    if (req.usage === 'list') {
      listCalls++;
      return { dbs };
    }
    readAttempts++;
    readBatches.push(req.cids);
    if (readAttempts === 2) return null; // Fail batch 2 on first scan
    return {
      snapshots: req.cids.map(cid => (cid === id(2) ? { trajectoryType: 4, parentRefs: null } : validSnapshot))
    };
  };

  await assert.rejects(() => analytics.getRemoteUsageAnalytics('edge-host', request, { nowMs, range: '7d' }), /ssh-unavailable/);
  assert.deepEqual(readBatches.map(b => b.length), [16, 2]);

  // Retry should skip the 15 valid DBs parsed in batch 1 and only re-read the 1 bad DB + 2 remaining DBs.
  const recovered = await analytics.getRemoteUsageAnalytics('edge-host', request, { nowMs, range: '7d' });
  assert.equal(readBatches.length, 3);
  assert.equal(readBatches[2].length, 3);
  assert.equal(recovered.scanStats.cachedDbs, 15);
  assert.equal(recovered.scanStats.parsedDbs, 2);
  assert.equal(recovered.scanStats.failedDbs, 1);

  // Filter/page reuse skips SSH list/read completely once a full snapshot exists.
  const listBeforeReuse = listCalls;
  const readsBeforeReuse = readAttempts;
  const reused = await analytics.getRemoteUsageAnalytics('edge-host', request, { nowMs, range: '30d', reuseRemoteSnapshot: true });
  assert.equal(listCalls, listBeforeReuse);
  assert.equal(readAttempts, readsBeforeReuse);
  assert.equal(reused.scanStats.cachedDbs, 17);
  assert.equal(reused.scanStats.failedDbs, 1);

  // Removing the host evicts cached entries and snapshots.
  analytics.syncRemoteHosts([]);
  await analytics.getRemoteUsageAnalytics('edge-host', request, { nowMs, range: '7d', reuseRemoteSnapshot: true });
  assert.equal(listCalls, listBeforeReuse + 1);
  assert.equal(readAttempts, readsBeforeReuse + 2);
});

test('real SQLite generation and step metadata produce day-level KPI, model, effort and workspace totals', async t => {
  const dir = tempDir(t);
  const first = localNoon(23);
  const last = localNoon(30) + 321;
  createDb(dir, id(1), {
    created: first, project: 'project-1',
    steps: [[2, 15, first], [3, 14, last], [4, 101, last], [5, 132, last],
      [6, 23, last], [7, 17, last], [8, 15, last]],
    rows: [generation(1, 'Old model', 4), generation(8), generation(9), Buffer.alloc(0)]
  });
  createDb(dir, id(2), {
    created: localNoon(24), project: 'project-2', rows: [generation(4, 'Second (Low)', 2)]
  });
  const get = reader().getUsageAnalytics;
  const opts = { nowMs };
  const result = await get(dir, opts);
  assert.equal(result.ok, true);
  assert.equal(result.sqliteAvailable, true);
  assert.equal(result.window.startDay, '2026-11-24');
  assert.equal(result.window.endDay, '2026-11-30');
  const k = result.kpis;
  for (const [key, val] of Object.entries({
    calls: 3, activeChats: 2, userTurns: 1, compactions: 1, toolCalls: 2,
    inTok: 400, cacheRead: 240, cacheWrite: 40, outTok: 120, thinkTok: 48,
    respTok: 72, totalTok: 800, effectiveTok: 560, durSec: 12, avgTtftSec: 1,
    prevPeriodTotalTok: 800, prevPeriodEffectiveTok: 560, prevPeriodCalls: 1, prevPeriodDurSec: 4
  })) assert.equal(k[key], val, key);
  assert.ok(Math.abs(k.avgTps - 120 / 9) < 0.01);
  assert.ok(Math.abs(k.cacheHitRate - 100 * 240 / 680) < 0.01);
  assert.equal(k.peakCtxPct, 34);
  const chat = result.topChats.find(c => c.id === id(1));
  assert.equal(chat.projectId, 'project-1');
  assert.equal(chat.createdMs, first);
  assert.equal(chat.lastActiveMs, last);
  assert.equal(chat.byModel[label].totalTok, 400);
  assert.equal(chat.byEffort.xhigh.calls, 2);
  assert.equal(chat.peakCtxTokens, 170);
  assert.equal(chat.peakCtxLimit, 1000);
  assert.equal(chat.sharePct, 50);
  assert.equal(result.history.days[0].detail.chats, 1);
  assert.equal(result.history.days[6].detail.calls, 2);

  for (const breakdown of ['model', 'effort', 'tokenType', 'project']) {
    for (const [metric, expected] of Object.entries({ totalTok: 800, effectiveTok: 560, calls: 3, durSec: 12 })) {
      const { history } = await get(dir, { nowMs, metric, breakdown });
      assert.equal(history.grandTotal, expected, breakdown + '/' + metric);
      assert.equal(history.days.length, 7);
      assert.ok(Math.abs(history.series.reduce((n, s) => n + s.total, 0) - expected) < 1e-8);
      for (const day of history.days) {
        assert.ok(Math.abs(Object.values(day.breakdown).reduce((a, b) => a + b, 0) - day.total) < 1e-8);
      }
      if (breakdown === 'tokenType' && ['totalTok', 'effectiveTok'].includes(metric)) {
        const totals = Object.fromEntries(history.series.map(s => [s.key, s.total]));
        assert.equal(totals.inTok, 400);
        assert.equal(totals.cacheRead || 0, metric === 'totalTok' ? 240 : 0);
        assert.equal(totals.cacheWrite, 40);
        assert.equal(totals.outTok, 120);
      }
      if (metric === 'totalTok' && breakdown !== 'tokenType') {
        const keys = { model: [label, 'Second (Low)'], effort: ['xhigh', 'low'], project: ['project-1', 'project-2'] };
        assert.deepEqual(new Set(history.series.map(s => s.key)), new Set(keys[breakdown]));
      }
    }
  }
});

test('calendar windows, previous periods, day pin and all-time scope keep chat counts separate from history', async t => {
  const dir = tempDir(t);
  for (const [index, day] of [30, 25, 20, 1, -20, -100].entries()) {
    createDb(dir, id(index), { created: localNoon(day), rows: [generation(0, '', index + 1)] });
  }
  const get = reader().getUsageAnalytics;
  for (const [days, activeChats] of [[7, 2], [30, 4], [90, 5]]) {
    const result = await get(dir, { nowMs, days });
    assert.equal(result.window.dayKeys.length, days);
    assert.equal(result.kpis.activeChats, activeChats);
    assert.equal(result.topChats.length, activeChats);
    assert.equal(result.topChats[0].id, id(activeChats - 1));
    assert.ok(result.topChats[0].byModel.Unknown);
    assert.equal(result.topChats[0].byEffort.standard.calls, 1);
  }
  const prev = await get(dir, { nowMs, days: 7, offsetDays: 7 });
  assert.equal(prev.window.endDay, '2026-11-23');
  assert.equal(prev.kpis.calls, 1);
  const all = await get(dir, { nowMs, chatScope: 'all' });
  assert.equal(all.topChats.length, 6);
  assert.equal(all.kpis.calls, 2);
  for (const chatScope of ['all', 'period']) {
    const pinned = await get(dir, { nowMs, selectedDay: '2026-11-25', chatScope });
    assert.deepEqual(pinned.topChats.map(chat => chat.id), [id(1)]);
    assert.equal(pinned.history.grandTotal, 600);
  }
});

test('cache survives restart, skips unchanged and empty DBs, reparses WAL changes and prunes removed files', async t => {
  const dir = tempDir(t);
  const cache = path.join(dir, 'private-cache', 'cache.json');
  const dbFile = createDb(dir, id(1), { created: nowMs, rows: [generation(0)] });
  createDb(dir, id(2));
  createDb(dir, 'not-a-uuid');
  const opens = [];
  class CountedDb extends DatabaseSync {
    constructor(pathname, opts) {
      opens.push({ pathname, opts });
      super(pathname, opts);
    }
  }
  const writer = new DatabaseSync(dbFile);
  try {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    writer.exec('UPDATE gen_metadata SET data = data WHERE idx = 0');
    writer.prepare('INSERT INTO gen_metadata VALUES (-1, ?)').run(Buffer.alloc(0));
    const first = reader(cache, CountedDb);
    const query = instance => instance.getUsageAnalytics(dir, { nowMs });
    const cold = await query(first);
    assert.equal(cold.scanStats.totalDbs, 2);
    assert.equal(cold.scanStats.parsedDbs, 2);
    assert.equal(opens.length, 2);
    assert.ok(opens.every(o => o.opts.readOnly && o.opts.timeout === 150));
    assert.ok(fs.existsSync(cache));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.dirname(cache)).mode & 0o777, 0o700);
      assert.equal(fs.statSync(cache).mode & 0o777, 0o600);
    }
    assert.equal((await query(first)).scanStats.cachedDbs, 2);
    const restart = reader(cache, CountedDb);
    assert.equal((await query(restart)).scanStats.cachedDbs, 2);
    assert.equal(opens.length, 2);
    // Each transaction grows the WAL without changing the main database file.
    for (const idx of [1, 2]) {
      const before = fs.statSync(dbFile);
      writer.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(idx, generation(0));
      const after = fs.statSync(dbFile);
      assert.equal(after.mtimeMs, before.mtimeMs);
      assert.equal(after.size, before.size);
      const changed = await query(restart);
      assert.equal(changed.scanStats.parsedDbs, 1);
      assert.equal(changed.kpis.calls, idx + 1);
    }
    fs.unlinkSync(path.join(dir, id(2) + '.db'));
    assert.equal((await query(restart)).scanStats.totalDbs, 1);
    assert.ok(!fs.readFileSync(cache, 'utf8').includes(id(2)));
  } finally {
    writer.close();
  }
});

test('step-only chats contribute daily activity without inventing generation usage', async t => {
  const dir = tempDir(t);
  createDb(dir, id(1), { created: localNoon(29), steps: [
    [0, 14, nowMs], [1, 15, null], [2, 17, nowMs]
  ] });
  const { kpis, topChats, history } = await reader().getUsageAnalytics(dir, { nowMs });
  for (const record of [kpis, topChats[0]]) {
    assert.equal(record.userTurns, 1);
    assert.equal(record.errorSteps, 1);
    assert.equal(record.modelSteps, 1);
    assert.equal(record.calls, 0);
    assert.equal(record.totalTok, 0);
  }
  assert.equal(topChats[0].id, id(1));
  assert.equal(kpis.activeChats, 1);
  assert.equal(history.days.at(-1).detail.chats, 1);
  assert.equal(history.days.at(-2).detail.chats, 1);
});

test('missing SQLite yields a usable empty analytics response', async t => {
  const result = await reader(null, null).getUsageAnalytics(tempDir(t), { nowMs });
  assert.equal(result.ok, true);
  assert.equal(result.sqliteAvailable, false);
  assert.equal(result.window.days, 7);
  assert.equal(result.kpis.totalTok, 0);
  assert.deepEqual(result.topChats, []);
});

test('more than eight series merge the remaining keys into Other and cap the ranking at fifty chats', async t => {
  const dir = tempDir(t);
  for (let i = 1; i <= 51; i++) createDb(dir, id(i), {
    created: nowMs, rows: [generation(0, 'Model ' + i, i)]
  });
  const { history, topChats } = await reader().getUsageAnalytics(dir, { nowMs });
  assert.equal(history.series.length, 8);
  assert.equal(history.series.find(s => s.key === 'Other').total, 44 * 45 / 2 * 200);
  assert.equal(topChats.length, 50);
  assert.equal(topChats[0].id, id(51));
  assert.equal(topChats.at(-1).id, id(2));
});

test('usageAnalytics is opt-in for legacy configs, accepts only boolean settings and changes the bundle version', t => {
  const dir = tempDir(t);
  assert.equal(JSON.parse(fs.readFileSync(new URL('../user/config.json', import.meta.url))).modules.usageAnalytics, false);
  const ctrl = createBundleController({ userDir: dir, hasSqlite: false });
  ctrl.rebuildBundleIfNeeded(true);
  const initial = ctrl.getState();
  assert.equal(initial.activeConfig.modules.usageAnalytics, false);
  const base = { modules: { theme: true, usageAnalytics: false } };
  assert.deepEqual(sanitizeConfigPatch(base, { modules: { usageAnalytics: 'true' } }), base);
  assert.deepEqual(sanitizeConfigPatch(base, { modules: { usageAnalytics: true } }).modules,
    { theme: true, usageAnalytics: true });
  assert.equal(ctrl.updateUserConfig({ modules: { usageAnalytics: true } }).ok, true);
  const enabled = ctrl.getState();
  assert.equal(enabled.activeConfig.modules.usageAnalytics, true);
  assert.notEqual(enabled.cachedPatchVersion, initial.cachedPatchVersion);
  assert.equal(ctrl.updateUserConfig({ modules: { usageAnalytics: false } }).ok, true);
  assert.equal(ctrl.getState().activeConfig.modules.usageAnalytics, false);
});

test('analytics CDP binding replies to disabled requests immediately and forwards enabled queries to the host endpoint', async t => {
  const dir = tempDir(t);
  const portFile = path.join(dir, 'DevToolsActivePort');
  fs.writeFileSync(portFile, '56789\n');
  const host = { id: 'analytics-host', type: 'page', title: 'Antigravity',
    url: 'http://127.0.0.1:56789/c/chat', webSocketDebuggerUrl: 'ws://localhost/host' };
  // Keep target discovery and CDP traffic in-process.
  t.mock.method(http, 'get', (_opts, callback) => {
    const req = new EventEmitter();
    queueMicrotask(() => {
      const res = new EventEmitter();
      callback(res);
      res.emit('data', JSON.stringify([host]));
      res.emit('end');
    });
    return req;
  });

  let socket;
  const replies = [];
  const binding = '__agRequestUsageAnalytics';
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    bindings = [];
    constructor() {
      super();
      socket = this;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      if (method === 'Runtime.addBinding') this.bindings.push(params.name);
      let result = {};
      if (method === 'Runtime.evaluate') {
        if (params.expression.includes('window.__ag_on_usage_analytics')) {
          assert.doesNotMatch(params.expression, /[\u2028\u2029]/);
          vm.runInNewContext(params.expression, { window: {
            __ag_on_usage_analytics: (id, value) => replies.push([id, JSON.parse(JSON.stringify(value))])
          } });
        }
        result = { result: { value: true } };
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') result = { identifier: 'inject' };
      queueMicrotask(() => this.message({ id, result }));
    }
    message(msg) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(msg) }));
    }
    request(payload) {
      this.message({ method: 'Runtime.bindingCalled', params: { name: binding, payload: JSON.stringify(payload) } });
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const config = { enabled: true, allowedOrigins: ['http://127.0.0.1'], modules: { usageAnalytics: false },
    endpoints: [{ channel: 'stable', conversationsDir: dir, portFile, channelInstalled: true }] };
  const bundleCtrl = { rebuildBundleIfNeeded: () => false, getState: () => ({
    activeConfig: config, cachedPatchVersion: 'usage-test', cachedInjectScript: 'true'
  }) };
  const invocations = [];
  const liveReader = { async getUsageAnalytics(directory, req) {
    invocations.push([directory, req]);
    return { ok: true, sqliteAvailable: true, result: 'workspace\u2028with\u2029separator' };
  } };
  for (const usageAnalyticsReader of [null, liveReader]) {
    config.enabled = true;
    config.modules.usageAnalytics = false;
    const manager = createCdpManager({ bundleCtrl, usageAnalyticsReader, hasSqlite: () => true,
      metricsReader: { parseConversationMetrics: () => null }, runOnce: true, safeMode: true });
    try {
      await manager.sync();
      assert.ok(socket.bindings.includes(binding));
      socket.request({ reqId: 'off' });
      assert.deepEqual(replies.pop(), ['off', { ok: false, sqliteAvailable: !!usageAnalyticsReader, error: 'disabled' }]);
      assert.equal(invocations.length, 0);
      if (usageAnalyticsReader) {
        config.modules.usageAnalytics = true;
        config.enabled = false;
        socket.request({ reqId: 'globally-off' });
        assert.equal(replies.pop()[1].error, 'disabled');
        assert.equal(invocations.length, 0);
        config.enabled = true;
        const req = { reqId: 'live\u2028request', days: 90, chatScope: 'all', metric: 'durSec' };
        socket.request(req);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(invocations, [[dir, req]]);
        assert.deepEqual(replies.pop(), [req.reqId, { ok: true, sqliteAvailable: true, result: 'workspace\u2028with\u2029separator' }]);
      }
    } finally {
      manager.closeAll();
    }
  }
});

test('the in-memory cache sees main-file changes and attributes older databases without timestamps to their local modification day', async t => {
  const dir = tempDir(t);
  const file = createDb(dir, id(1), { rows: [generation(0)] });
  const historical = new Date(localNoon(25));
  fs.utimesSync(file, historical, historical);
  const query = reader().getUsageAnalytics;
  const [cold, warm] = await Promise.all([query(dir, { nowMs }), query(dir, { nowMs })]);
  assert.equal(cold.history.days.find(d => d.date === '2026-11-25').total, 200);
  assert.equal(cold.scanStats.parsedDbs, 1);
  assert.equal(warm.scanStats.cachedDbs, 1);
  const db = new DatabaseSync(file);
  try {
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(generation(0, '', 2));
  } finally {
    db.close();
  }
  const nextDay = new Date(localNoon(26));
  fs.utimesSync(file, nextDay, nextDay);
  const changed = await query(dir, { nowMs });
  assert.equal(changed.scanStats.parsedDbs, 1);
  assert.equal(changed.history.days.find(d => d.date === '2026-11-26').total, 600);
  assert.deepEqual(fs.readdirSync(dir), [id(1) + '.db']);
});

test('unusable persistent cache files are rebuilt and effort tags survive decoding and serialization', async t => {
  const dir = tempDir(t);
  const cache = path.join(dir, 'usage-cache.json');
  const tags = ['High', 'Medium', 'Low', 'Minimal', 'Extra High', 'XHigh', 'Other'];
  createDb(dir, id(1), { created: nowMs, rows: tags.map(tag => generation(0, 'M (' + tag + ')')) });
  for (const invalid of ['{', '{"version":0,"entries":{}}']) {
    fs.writeFileSync(cache, invalid);
    const { scanStats, topChats } = await reader(cache).getUsageAnalytics(dir, { nowMs });
    assert.equal(scanStats.parsedDbs, 1);
    const efforts = Object.fromEntries(Object.entries(topChats[0].byEffort).map(([key, row]) => [key, row.calls]));
    assert.deepEqual(efforts, { high: 1, medium: 1, low: 1, minimal: 1, xhigh: 2, standard: 1 });
    assert.equal(JSON.parse(fs.readFileSync(cache)).version, CACHE_SCHEMA_VERSION);
  }
});

test('snapshots contribute only post-fork generations and steps to their transitive owner', async t => {
  const dir = tempDir(t);
  const prefixSteps = [[0, 14, nowMs], [1, 101, nowMs], [2, 23, nowMs], [3, 17, nowMs], [4, 15, nowMs]];
  const prefix = [generation(0), generation(4)];
  createDb(dir, id(1), { created: nowMs, trajectoryType: 4, root: id(1), steps: prefixSteps, rows: prefix });
  const firstDelta = generation(5, 'Snapshot (High)', 3);
  createDb(dir, id(2), { created: nowMs, trajectoryType: 22, refs: [[id(1), 4]],
    steps: [...prefixSteps, [5, 132, nowMs]], rows: [...prefix, firstDelta] });
  createDb(dir, id(3), { created: nowMs, trajectoryType: 22, refs: [[id(1), 4], [id(2), 5]],
    steps: [...prefixSteps, [5, 132, nowMs], [6, 14, nowMs]],
    rows: [...prefix, firstDelta, generation(6, 'Snapshot (High)', 2)] });
  createDb(dir, id(4), { created: nowMs, trajectoryType: 22, refs: [[id(1), 4]], steps: prefixSteps, rows: prefix });
  const { kpis, topChats, history } = await reader().getUsageAnalytics(dir, { nowMs });
  assert.deepEqual(topChats.map(c => c.id), [id(1)]);
  const [owner] = topChats;
  for (const record of [kpis, owner]) {
    for (const [field, expected] of Object.entries({
      totalTok: 1400, calls: 4, userTurns: 2, toolCalls: 2, compactions: 1, errorSteps: 1, modelSteps: 1,
      effectiveTok: 980, inTok: 700, cacheRead: 420, cacheWrite: 70, outTok: 210,
      thinkTok: 84, respTok: 126, durSec: 16, peakCtxTokens: 510
    })) assert.equal(record[field], expected, field);
  }
  assert.equal(owner.byModel['Snapshot (High)'].totalTok, 1000);
  assert.equal(owner.byEffort.high.calls, 2);
  assert.equal(history.grandTotal, 1400);
  assert.equal(history.days.at(-1).detail.chats, 1);
  assert.equal(kpis.activeChats, 1);
});

test('type 4 forks stay independent and recompute their cutoff when referenced parents appear or disappear', async t => {
  const dir = tempDir(t);
  const cache = path.join(dir, 'cache.json');
  const rows = [generation(0), generation(3), generation(6)];
  createDb(dir, id(3), { created: nowMs, trajectoryType: 4, root: id(3),
    refs: [[id(1), 0], [id(2), 3], [id(3), 80], ['invalid', 90]], rows });
  const query = () => reader(cache).getUsageAnalytics(dir, { nowMs });
  const forkTokens = result => result.topChats.find(chat => chat.id === id(3)).totalTok;
  assert.equal(forkTokens(await query()), 600);
  createDb(dir, id(1), { created: nowMs, trajectoryType: 4, rows: rows.slice(0, 1) });
  assert.equal(forkTokens(await query()), 400);
  const parentFile = createDb(dir, id(2), { created: nowMs, trajectoryType: 4,
    refs: [[id(1), 0]], rows: rows.slice(0, 2) });
  const all = await query();
  assert.equal(forkTokens(all), 200);
  assert.equal(all.kpis.activeChats, 3);
  assert.equal(all.kpis.totalTok, 600);
  assert.equal((await query()).scanStats.cachedDbs, 3);
  fs.unlinkSync(parentFile);
  const remaining = await query();
  assert.equal(forkTokens(remaining), 400);
  assert.equal(remaining.kpis.totalTok, 600);
});

test('unique swarm usage rolls into the owner even on days when only descendants run', async t => {
  const dir = tempDir(t);
  createDb(dir, id(1), { created: localNoon(20), project: 'owner workspace', trajectoryType: 4,
    root: id(1), rows: [generation(0)] });
  for (const [n, day, kind] of [[2, 25, 1], [3, 30, 4]]) {
    const when = localNoon(day);
    createDb(dir, id(n), { created: when, trajectoryType: 4, root: id(1), parent: id(n - 1), kind,
      steps: [[0, 14, when], [1, 101, when]], rows: [generation(1, 'Worker (Medium)', n)] });
  }
  const get = reader().getUsageAnalytics;
  for (const [scope, count, subagentTok, totalTok] of [
    [{}, 2, 1000, 1000], [{ chatScope: 'all' }, 2, 1000, 1200],
    [{ selectedDay: '2026-11-25' }, 1, 400, 400]
  ]) {
    const { kpis, topChats, history } = await get(dir, { nowMs, ...scope });
    assert.equal(kpis.activeChats, 1);
    assert.equal(kpis.activeSubagents, 2);
    assert.equal(kpis.prevPeriodTotalTok, 200);
    assert.equal(history.grandTotal, 1000);
    assert.deepEqual(topChats.map(chat => chat.id), [id(1)]);
    const [chat] = topChats;
    assert.equal(chat.projectId, 'owner workspace');
    assert.equal(chat.createdMs, localNoon(20));
    assert.equal(chat.subagentCount, count);
    assert.equal(chat.subagentTok, subagentTok);
    assert.equal(chat.totalTok, totalTok);
    assert.equal(chat.userTurns, count);
    assert.equal(chat.toolCalls, count);
    assert.equal(chat.byModel['Worker (Medium)'].totalTok, subagentTok);
    assert.equal(chat.byEffort.medium.calls, count);
    assert.equal(chat.ttftCount, chat.calls);
    assert.equal(chat.streamSum, 3 * chat.calls);
    assert.equal(chat.streamOutTok, chat.outTok);
    if (!scope.selectedDay) assert.equal(chat.lastActiveMs, nowMs);
  }
});

test('older cache with a matching timezone and file signature is rebuilt into current schema', async t => {
  const dir = tempDir(t);
  const cache = path.join(dir, 'cache.json');
  const file = createDb(dir, id(1), { created: nowMs, rows: [generation(0)] });
  await reader(cache).getUsageAnalytics(dir, { nowMs });
  const saved = JSON.parse(fs.readFileSync(cache));
  saved.version = CACHE_SCHEMA_VERSION - 1;
  saved.entries[file] = { sig: saved.entries[file].sig, empty: true };
  fs.writeFileSync(cache, JSON.stringify(saved));
  const result = await reader(cache).getUsageAnalytics(dir, { nowMs });
  assert.equal(result.scanStats.parsedDbs, 1);
  assert.equal(result.kpis.totalTok, 200);
  assert.equal(JSON.parse(fs.readFileSync(cache)).version, CACHE_SCHEMA_VERSION);
});

test('title fallback skips copied prompts, IDs, system messages and paths, then limits the first user line', async t => {
  const dir = tempDir(t);
  createDb(dir, id(1), { created: nowMs, rows: [generation(0)] });
  const file = createDb(dir, id(2), { created: nowMs, refs: [[id(1), 0]], rows: [generation(0), generation(9)] });
  const title = 'Investigate why the usage graph omits conversations from this workspace and verify the monthly totals';
  const prompts = ['Copied prompt', id(3), '$' + id(3) + ' tool metadata', '<identity>Assistant</identity>',
    '<CONTEXT_SUMMARY>Internal summary</CONTEXT_SUMMARY>', '/Users/example/file', title + '\nSecond line', 'Later prompt'];
  const db = new DatabaseSync(file);
  try {
    db.exec('ALTER TABLE steps ADD COLUMN step_payload BLOB');
    const insert = db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, 14, ?)');
    prompts.forEach((prompt, i) => insert.run(i, proto([[19, proto([[2, prompt]])]])));
  } finally { db.close(); }
  const { topChats } = await reader().getUsageAnalytics(dir, { nowMs });
  assert.equal(topChats.find(chat => chat.id === id(2)).fallbackTitle, title.slice(0, 80));
});

test('orphan and cyclic snapshots retain global spend without creating top-level chats', async t => {
  const dir = tempDir(t);
  for (const [n, ref] of [[1, 2], [2, 1], [3, 99]]) {
    createDb(dir, id(n), { created: nowMs, trajectoryType: 22, refs: [[id(ref), 0]], rows: [generation(1)] });
  }
  const { history, kpis, topChats } = await reader().getUsageAnalytics(dir, { nowMs });
  assert.equal(kpis.totalTok, 600);
  assert.equal(history.grandTotal, 600);
  assert.equal(kpis.activeChats, 0);
  assert.deepEqual(topChats, []);
});

test('avgTps ignores buffered burst spikes (<0.5s or >1000 tok/s), preserves fast models, and falls back to E2E', async t => {
  const dir = tempDir(t);
  const customGen = (step, { outTok, ttftSec, ttftNano = 0, streamSec, streamNano = 0 }) => {
    const usage = proto([[2, 100], [3, outTok], [4, 0], [5, 0], [9, 0], [10, outTok]]);
    const dur = (sec, nano) => proto([[1, sec], ...(nano ? [[2, nano]] : [])]);
    return proto([[2, step], [1, proto([
      [4, usage], [9, proto([[10, proto([[4, 1000]])]])],
      [11, dur(ttftSec, ttftNano)], [12, dur(streamSec, streamNano)], [21, model]
    ])]]);
  };
  // Chat 1: fast genuine stream (1300 tok / 2s = 650 tok/s) + short-tail spike (325 tok / 0.15s) + >1000 spike (1500 tok / 1s)
  createDb(dir, id(1), {
    created: nowMs,
    rows: [
      customGen(1, { outTok: 1300, ttftSec: 4, streamSec: 2 }),
      customGen(2, { outTok: 325, ttftSec: 10, ttftNano: 900_000_000, streamSec: 0, streamNano: 150_000_000 }),
      customGen(3, { outTok: 1500, ttftSec: 10, streamSec: 1 })
    ]
  });
  // Chat 2: exclusively buffered bursts -> graceful fallback to E2E (~29.4 tok/s)
  createDb(dir, id(2), {
    created: nowMs,
    rows: [
      customGen(1, { outTok: 325, ttftSec: 10, ttftNano: 900_000_000, streamSec: 0, streamNano: 150_000_000 })
    ]
  });
  const { kpis, topChats } = await reader().getUsageAnalytics(dir, { nowMs });
  const chat1 = topChats.find(c => c.id === id(1));
  const chat2 = topChats.find(c => c.id === id(2));
  assert.ok(Math.abs(kpis.avgTps - 650) < 0.01, `Period avgTps should stay 650, got ${kpis.avgTps}`);
  assert.ok(Math.abs(chat1.avgTps - 650) < 0.01, `Chat 1 avgTps should stay 650, got ${chat1.avgTps}`);
  assert.ok(Math.abs(chat2.avgTps - 325 / 11.05) < 0.1, `Chat 2 should fall back to E2E (~29.4), got ${chat2.avgTps}`);
});

test('v7 range, global filters, dual heatmaps, 4 distributions, and paginated per-request logs', async t => {
  const dir = tempDir(t);
  const customRow = (step, name, { ttft = 2, stream = 4, errCode = 0, errMsg = '' } = {}) => {
    const usage = proto([[2, 100], [3, 30], [4, 10], [5, 60], [9, 12], [10, 18]]);
    const fields = [
      [4, usage],
      [9, proto([[10, proto([[4, 1000]])]])],
      [11, proto([[1, ttft]])],
      [12, proto([[1, stream]])],
      [21, name]
    ];
    if (errCode || errMsg) {
      const errFields = [];
      if (errMsg) errFields.push([3, errMsg]);
      if (errCode) errFields.push([5, errCode]);
      fields.push([17, proto(errFields)]);
    }
    return proto([[2, step], [1, proto(fields)]]);
  };
  const t1 = new Date(2026, 10, 30, 10, 15).getTime();
  const t2 = new Date(2026, 10, 30, 14, 30).getTime();
  const t3 = new Date(2026, 10, 29, 14, 10).getTime();
  createDb(dir, id(1), {
    created: t1,
    project: 'proj-alpha',
    steps: [[1, 15, t1], [2, 15, t2]],
    rows: [
      customRow(1, 'Gemini 4 Neon (Extra High)', { ttft: 12, stream: 8 }), // slow (20s)
      customRow(2, 'Claude Opus 5.5 (Medium)', { ttft: 1, stream: 0, errCode: 429, errMsg: 'RESOURCE_EXHAUSTED' })
    ]
  });
  createDb(dir, id(2), {
    created: t3,
    project: 'proj-beta',
    root: id(1),
    steps: [[1, 15, t3]],
    rows: [customRow(1, 'Gemini 4 Carbon (Medium)', { ttft: 2, stream: 3 })]
  });

  const get = reader().getUsageAnalytics;
  const full = await get(dir, { nowMs: new Date(2026, 10, 30, 16, 0).getTime(), range: '7d' });
  assert.equal(full.range, '7d');
  assert.equal(full.isHourly, false);
  assert.equal(full.kpis.calls, 3);
  assert.equal(full.heatmap.hourly.length, 7);
  assert.equal(full.heatmap.hourly[0].length, 24);
  assert.equal(full.heatmap.calendar.days.length, 182);
  assert.equal(full.heatmap.calendar.activeDays, 2);
  assert.equal(full.heatmap.calendar.currentStreak, 2);
  assert.deepEqual(new Set(full.filterOptions.models), new Set(['Gemini 4 Neon', 'Claude Opus 5.5', 'Gemini 4 Carbon']));
  assert.equal(full.distributions.model.length, 3);
  assert.equal(full.distributions.source.find(s => s.key === 'subagent').calls, 1);
  assert.equal(full.logs.totalAll, 3);
  assert.equal(full.logs.errorCount, 1);
  assert.equal(full.logs.slowCount, 1);
  assert.equal(full.logs.items[0].errCode, 429);

  // Hourly range ('today') produces 24 hourly buckets and filters out yesterday's subagent call
  const today = await get(dir, { nowMs: new Date(2026, 10, 30, 16, 0).getTime(), range: 'today' });
  assert.equal(today.isHourly, true);
  assert.equal(today.history.hours.length, 24);
  assert.equal(today.kpis.calls, 2);
  assert.equal(today.kpis.prevPeriodCalls, 1);
  assert.equal(today.history.hours[10].calls, 1);
  assert.equal(today.history.hours[14].calls, 1);

  // Error filter + model filter + Redux logChatIds search
  const errOnly = await get(dir, {
    nowMs: new Date(2026, 10, 30, 16, 0).getTime(),
    range: '7d',
    filters: { model: 'Claude Opus 5.5' },
    logFilter: 'error',
    logSearch: 'exhausted'
  });
  assert.equal(errOnly.kpis.calls, 1);
  assert.equal(errOnly.logs.totalMatched, 1);
  assert.equal(errOnly.logs.items[0].errMsg, 'RESOURCE_EXHAUSTED');

  const byReduxChat = await get(dir, {
    nowMs: new Date(2026, 10, 30, 16, 0).getTime(),
    range: '7d',
    logSearch: 'localized-title-only',
    logChatIds: [id(1)]
  });
  assert.equal(byReduxChat.logs.totalMatched, 3);
});

test('182-day request retention cap, compact cache serialization, errMsg path redaction, and failedDbs reporting', async t => {
  const dir = tempDir(t);
  const cache = path.join(dir, 'usage-analytics.json');
  const errRow = (step, name, errMsg) => {
    const usage = proto([[2, 100], [3, 30], [4, 0], [5, 60], [9, 0], [10, 30]]);
    return proto([[2, step], [1, proto([
      [4, usage],
      [9, proto([[10, proto([[4, 1000]])]])],
      [11, proto([[1, 2]])],
      [12, proto([[1, 3]])],
      [17, proto([[3, errMsg], [5, 500]])],
      [21, name]
    ])]]);
  };
  const recentMs = new Date(2026, 10, 30, 12, 0).getTime();
  const ancientMs = recentMs - 200 * 86400000; // > 182 days old
  const rawErr = 'Failed reading /Users/alice/private-repo/secret.ts and file:///tmp/debug.log: ' + 'x'.repeat(160);
  createDb(dir, id(1), {
    created: ancientMs,
    project: 'proj-sec',
    steps: [[1, 15, ancientMs], [2, 15, recentMs]],
    rows: [
      generation(1, 'Gemini 4 Neon (High)', 1),
      errRow(2, 'Gemini 4 Neon (High)', rawErr)
    ]
  });
  // Corrupt second DB to verify failedDbs tracking
  fs.writeFileSync(path.join(dir, id(2) + '.db'), 'not-a-valid-sqlite-database');

  const res = await reader(cache).getUsageAnalytics(dir, { nowMs: recentMs, range: '7d' });
  assert.equal(res.scanStats.totalDbs, 2);
  assert.equal(res.scanStats.failedDbs, 1);
  assert.equal(res.logs.items.length, 1);
  const logErr = res.logs.items[0].errMsg;
  assert.ok(!logErr.includes('/Users/alice'), 'Local absolute path must be redacted');
  assert.ok(!logErr.includes('file:///tmp'), 'file:// URI must be redacted');
  assert.ok(logErr.includes('<path>'));
  assert.ok(logErr.length <= 120, `errMsg should be capped at 120 chars, got ${logErr.length}`);

  const saved = JSON.parse(fs.readFileSync(cache, 'utf8'));
  assert.equal(saved.version, CACHE_SCHEMA_VERSION);
  const entry = saved.entries[path.join(dir, id(1) + '.db')];
  assert.equal(Object.keys(entry.daily).length, 2, 'Daily summaries keep both ancient and recent days');
  assert.equal(entry.requests.length, 1, 'Only requests within 182-day retention window are persisted');
  assert.equal('day' in entry.requests[0], false, 'Redundant day key must be omitted from compact cache');
  assert.equal('baseModel' in entry.requests[0], false, 'Redundant baseModel key must be omitted from compact cache');
});
