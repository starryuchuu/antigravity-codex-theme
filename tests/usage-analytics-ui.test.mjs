import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const runtime = name => fs.readFileSync(new URL('../core/runtime/' + name, import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const chatId = '035704af-8d85-426c-a929-e5d85fe893e3';
const day = '2026-11-29';

class Element {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this.children = [];
    this.attrs = new Map();
    this.listeners = [];
    this.className = this.id = this.innerHTML = this.textContent = '';
    this.style = { removeProperty() {}, setProperty() {} };
    this.dataset = {};
    this.classList = { contains: k => this.className.split(' ').includes(k), toggle() {}, add() {}, remove() {} };
  }
  getBoundingClientRect() { return { left: 20, top: 20, right: 100, bottom: 100, width: 80, height: 80 }; }
  get firstElementChild() { return this.children[0]; }
  get lastElementChild() { return this.children.at(-1); }
  get nextElementSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1]; }
  get isConnected() { return this.tagName === 'DOCUMENT' || Boolean(this.parentNode?.isConnected); }
  contains(el) { return el === this || this.children.some(c => c.contains(el)); }
  appendChild(el) { return this.insertBefore(el, null); }
  append(...els) { for (const el of els) this.appendChild(el); }
  insertBefore(el, ref) {
    el.remove();
    this.children.splice(ref ? this.children.indexOf(ref) : this.children.length, 0, el);
    el.parentNode = el.parentElement = this;
    return el;
  }
  remove() {
    if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = this.parentElement = null;
  }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
    if (k === 'class') this.className = String(v);
    if (k === 'id') this.id = String(v);
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
  }
  getAttribute(k) { return k === 'id' ? this.id : this.attrs.get(k) ?? null; }
  removeAttribute(k) { this.attrs.delete(k); }
  hasAttribute(k) { return this.attrs.has(k); }
  matches(sel) {
    return sel.split(',').some(s => {
      s = s.trim();
      if (s === '*' || s === 'body *') return true;
      if (s.startsWith('#')) return this.id === s.slice(1);
      if (s.startsWith('.')) return s.slice(1).split('.').every(k => this.classList.contains(k));
      const m = s.match(/^([a-z]+)?\[([\w-]+)(?:(\^?=)["']?([^"'\]]+)["']?)?\]$/i);
      if (m) {
        if (m[1] && !this.matches(m[1])) return false;
        const v = this.getAttribute(m[2]);
        return v != null && (!m[3] || (m[3] === '^=' ? v.startsWith(m[4]) : v === m[4]));
      }
      return this.tagName.toLowerCase() === s;
    });
  }
  closest(sel) { return this.matches(sel) ? this : this.parentNode?.closest(sel); }
  querySelectorAll(sel) {
    return this.children.flatMap(c => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)]);
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  addEventListener(type, fn, opts) { this.listeners.push({ type, fn, capture: opts === true || !!opts?.capture }); }
  removeEventListener(type, fn) { this.listeners = this.listeners.filter(l => l.type !== type || l.fn !== fn); }
  click() { this.dispatch('click'); }
  dispatchEvent(event) { this.dispatch(event.type); }
  dispatch(type) {
    let stopped = false;
    const ev = { target: this, type, preventDefault() {}, stopPropagation() { stopped = true; } };
    const ancestors = [];
    for (let el = this; el; el = el.parentNode) ancestors.push(el);
    for (const capture of [true, false]) {
      for (const el of capture ? [...ancestors].reverse() : ancestors) {
        for (const l of [...el.listeners]) if (l.type === type && l.capture === capture) l.fn(ev);
        if (stopped) return;
      }
    }
  }
}

function harness({ enabled = true, zh = false } = {}) {
  const document = new Element('document');
  function add(parent, tag, attrs = {}) {
    const el = new Element(tag);
    Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
    return parent.appendChild(el);
  }
  document.documentElement = add(document, 'html');
  document.body = add(document.documentElement, 'body');
  document.createElement = tag => new Element(tag);
  document.getElementById = id => document.querySelector('#' + id);
  const toolbar = add(document.body, 'div');
  const settingsButton = add(toolbar, 'button', { 'data-testid': 'settings-button' });
  const dialog = add(document.body, 'div', { class: 'settings-modal-container', role: 'dialog' });
  const split = add(dialog, 'div', { class: 'relative flex w-full h-full' });
  const sidebar = add(split, 'div', { 'data-testid': 'settings-sidebar' });
  const list = add(add(sidebar, 'div'), 'div');
  const native = add(list, 'button', { 'data-testid': 'settings-nav-item-General' });
  add(split, 'div');
  const timers = new Map(), observers = new Set(), requests = [], routes = [];
  let timerSeq = 0;
  const state = {
    trajectorySummaries: { summaries: { [chatId]: { summary: 'Plan the migration', title: 'Plan the migration', projectId: 'proj' } } },
    sidebarProjects: { projects: [{ id: 'proj', name: 'Moonshot' }] }
  };
  const store = { getState: () => state, subscribe() {}, dispatch() {} };
  const router = { routesByPath: {}, navigate: options => routes.push(options) };
  const quota = {
    retrieveUserQuotaSummary: async () => ({
      response: {
        groups: [{
          displayName: 'Gemini Models', description: 'Models within this group: Gemini Neon',
          buckets: [{ bucketId: 'pool-5h', window: '5h', remaining: { case: 'remainingFraction', value: 0.42 }, resetTime: { seconds: 2000000000 } }]
        }]
      }
    })
  };
  const fiber = { memoizedProps: { value: { store, core: { cloudCodeService: quota } } }, return: { memoizedProps: { value: router } } };
  for (const el of [document.body, toolbar, settingsButton, sidebar, native]) el.__reactFiber$fixture = fiber;
  const modules = { usageAnalytics: enabled, i18n: zh, quota: true, quotaSidebar: true };
  const allocateTimer = (fn, ms) => { timers.set(++timerSeq, { fn, ms }); return timerSeq; };
  const windowEvents = new Element('window');
  const sandbox = {
    console, document, ENABLED: true, IS_SWARM_PLUGIN_FRAME: false, MODULES: modules, boot: { modules, userConfig: { modules } },
    SELECTORS: {}, CORE_HASH: 'fixture', DAEMON_BOOT_ID: 'test', BUNDLE_BOOT_SEQ: 1, PATCH_VERSION: '1.4.5', DEFAULT_PRESET: 'codex-pure-white', __ag_cleanup_fns: [],
    KeyboardEvent: class { constructor(type) { this.type = type; } }, location: { pathname: '/', search: '?settingsOpen=true' }, navigator: { platform: 'MacIntel' }, URL, URLSearchParams,
    setTimeout: allocateTimer, setInterval: allocateTimer, clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id),
    requestAnimationFrame: fn => allocateTimer(fn, 16), cancelAnimationFrame: id => timers.delete(id),
    MutationObserver: class { constructor(fn) { this.fn = fn; } observe() { observers.add(this); } disconnect() { observers.delete(this); } },
    __agRequestUsageAnalytics(raw) { requests.push(JSON.parse(raw)); },
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents)
  };
  sandbox.window = sandbox.top = sandbox;
  vm.createContext(sandbox);
  function run(code) { return vm.runInContext(code, sandbox); }
  function load(name) { run(runtime(name)); }
  function cleanup() { sandbox.__ag_cleanup_fns.splice(0).forEach(fn => fn()); }
  return { windowEvents, document, dialog, native, sidebar, list, toolbar, settingsButton, store, router, routes, requests, timers, observers, sandbox, state, run, load, cleanup };
}

const totals = {
  calls: 3, totalTok: 120, effectiveTok: 60, inTok: 20, cacheWrite: 10, cacheRead: 60, outTok: 30,
  thinkTok: 8, respTok: 22, durSec: 4, cacheHitRate: 66.67, avgTps: 10, avgTtftSec: 1, peakCtxPct: 20,
  peakCtxTokens: 200, peakCtxLimit: 1000, userTurns: 2, toolCalls: 1, compactions: 0
};

function result() {
  const hourly = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ tok: 0, calls: 0 })));
  hourly[0][14] = { tok: 120, calls: 3 };
  return {
    ok: true,
    sqliteAvailable: true,
    generatedAtMs: new Date(2026, 10, 30, 12).getTime(),
    range: '7d',
    isHourly: false,
    window: { days: 7, offsetDays: 0, startDay: '2026-11-24', endDay: '2026-11-30', dayKeys: [day] },
    kpis: {
      ...totals,
      activeChats: 1,
      prevPeriodTotalTok: 100,
      prevPeriodInTok: 15,
      prevPeriodOutTok: 20,
      prevPeriodCacheRead: 50,
      prevPeriodCacheHitRate: 60
    },
    filterOptions: { models: ['Gemini 4 Neon', 'Claude Opus 5.5'], projects: ['proj'], efforts: ['xhigh', 'medium'] },
    history: {
      days: [{ date: day, total: 120, breakdown: { Neon: 100, Flash: 20 }, detail: { ...totals, chats: 1 } }],
      hours: [],
      series: [{ key: 'Neon', label: 'Neon', total: 100, share: 83.33 }, { key: 'Flash', label: 'Flash', total: 20, share: 16.67 }],
      grandTotal: 120
    },
    heatmap: {
      hourly,
      calendar: {
        days: [{ date: day, tok: 120, calls: 3 }],
        activeDays: 1,
        maxStreak: 1,
        currentStreak: 1
      }
    },
    distributions: {
      model: [
        { key: 'Gemini 4 Neon', label: 'Gemini 4 Neon', totalTok: 100, calls: 2, shareTok: 83.33, shareCalls: 66.67 },
        { key: 'Claude Opus 5.5', label: 'Claude Opus 5.5', totalTok: 20, calls: 1, shareTok: 16.67, shareCalls: 33.33 }
      ],
      project: [{ key: 'proj', label: 'proj', totalTok: 120, calls: 3, shareTok: 100, shareCalls: 100 }],
      effort: [{ key: 'xhigh', label: 'xhigh', totalTok: 120, calls: 3, shareTok: 100, shareCalls: 100 }],
      tokenType: [
        { key: 'cacheRead', label: 'cacheRead', totalTok: 60, calls: 0, shareTok: 50, shareCalls: 0 },
        { key: 'outTok', label: 'respTok', totalTok: 22, calls: 0, shareTok: 18.3, shareCalls: 0 }
      ],
      source: [
        { key: 'main', label: 'main', totalTok: 100, calls: 2, shareTok: 83.33, shareCalls: 66.67 },
        { key: 'subagent', label: 'subagent', totalTok: 20, calls: 1, shareTok: 16.67, shareCalls: 33.33 }
      ]
    },
    logs: {
      items: [
        {
          id: chatId + ':1', chatId, projectId: 'proj', fallbackTitle: 'Fallback <title>', isSubagent: false,
          ms: new Date(2026, 10, 29, 14, 26).getTime(), day, step: 14, model: 'Gemini 4 Neon', fullModel: 'Gemini 4 Neon (Extra High)', effort: 'xhigh',
          inTok: 20, cacheRead: 60, cacheWrite: 10, outTok: 30, thinkTok: 8, respTok: 22, ctx: 90, maxCtx: 1000, ctxPct: 9,
          cacheHitRate: 66.67, ttft: 1.2, stream: 2.8, durSec: 4, tps: 10.7, errCode: 0, errMsg: ''
        },
        {
          id: chatId + ':2', chatId, projectId: 'proj', fallbackTitle: '', isSubagent: true,
          ms: new Date(2026, 10, 29, 14, 10).getTime(), day, step: 12, model: 'Claude Opus 5.5', fullModel: 'Claude Opus 5.5 (Medium)', effort: 'medium',
          inTok: 12, cacheRead: 40, cacheWrite: 0, outTok: 0, thinkTok: 0, respTok: 0, ctx: 52, maxCtx: 200, ctxPct: 26,
          cacheHitRate: 76.92, ttft: 1.9, stream: 0, durSec: 1.9, tps: 0, errCode: 429, errMsg: 'RESOURCE_EXHAUSTED'
        }
      ],
      totalMatched: 2,
      totalAll: 2,
      errorCount: 1,
      slowCount: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1
    },
    topChats: [{ ...totals, id: chatId, projectId: 'proj', sharePct: 100, byModel: { Neon: totals }, byEffort: { high: totals } }]
  };
}

function control(root, attribute, key, value, event = 'click') {
  const tags = [...root.innerHTML.matchAll(/<[a-zA-Z][^>]*>/g)].map(m => m[0]);
  const tag = tags.find(t => t.includes(attribute + '="' + key + '"') &&
    (value == null || t.includes('data-ua-value="' + value + '"')));
  assert.ok(tag, 'Rendered control ' + key + ' / ' + value);
  const el = new Element(tag.match(/^<(\w+)/)[1]);
  for (const m of tag.matchAll(/([\w-]+)="([^"]*)"/g)) el.setAttribute(m[1], m[2]);
  root.appendChild(el);
  el.dispatch(event);
  el.remove();
  return el;
}

test('disabled analytics allocates no UI, observers, listeners or timers', () => {
  const h = harness({ enabled: false });
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  assert.equal(h.document.getElementById('ag-analytics-nav-btn'), null);
  assert.equal(h.document.getElementById('ag-analytics-pane'), null);
  assert.equal(h.observers.size + h.timers.size + h.document.listeners.length + h.windowEvents.listeners.length, 0);
  assert.equal(h.sandbox.__ag_open_usage_analytics, undefined);
  assert.equal(h.sandbox.__ag_cleanup_fns.length, 0);
});

test('deep streaming mutations perform no DOM queries or timer allocations', t => {
  const h = harness();
  h.dialog.remove();
  h.sandbox.location.search = '';
  const stream = h.toolbar.appendChild(new Element());
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  const query = t.mock.method(Element.prototype, 'querySelector');
  const timer = t.mock.method(h.sandbox, 'setTimeout');
  const [observer] = h.observers;
  for (let i = 0; i < 10; i++) {
    observer.fn([{ target: stream, addedNodes: [stream.appendChild(new Element('span'))] }]);
  }
  assert.equal(query.mock.callCount(), 0);
  assert.equal(timer.mock.callCount(), 0);
  h.cleanup();
});

for (const source of ['settings-button', 'open()', 'body portal', 'settingsOpen=true']) {
  test('analytics mounts from a closed dialog via ' + source, () => {
    const h = harness();
    h.dialog.remove();
    h.sandbox.location.search = source === 'settingsOpen=true' ? '?settingsOpen=true' : '';
    h.load('68-usage-analytics.js');
    h.run('mountUsageAnalytics()');
    const [observer] = h.observers;
    if (source === 'settings-button') {
      h.settingsButton.appendChild(new Element('span')).click();
      assert.deepEqual([...h.timers.values()].map(timer => timer.ms), [40, 160]);
      for (const [id, timer] of h.timers) {
        h.timers.delete(id);
        timer.fn();
      }
    }
    if (source === 'open()') h.sandbox.__ag_open_usage_analytics();
    const parent = source === 'body portal' ? h.document.body : h.toolbar;
    parent.appendChild(h.dialog);
    observer.fn([{ target: h.toolbar, addedNodes: [] }, { target: parent, addedNodes: [h.dialog] }]);
    if (source === 'open()') {
      assert.equal(h.dialog.getAttribute('data-ag-analytics-open'), '1');
    } else {
      assert.equal(h.timers.size, 1);
      const [[id, timer]] = h.timers;
      h.timers.delete(id);
      timer.fn();
    }
    assert.ok(h.document.getElementById('ag-analytics-nav-btn'));
    assert.ok(h.document.getElementById('ag-analytics-pane'));
    h.cleanup();
    assert.equal(h.document.listeners.length + h.observers.size + h.timers.size, 0);
  });
}

test('analytics and Codex Theme share a native Settings dialog and release pending requests on cleanup', async () => {
  const h = harness();
  h.load('75-settings-ui.js');
  h.load('68-usage-analytics.js');
  h.run('mountCodexSettingsUi(); mountUsageAnalytics()');
  const theme = h.document.getElementById('ag-settings-nav-btn');
  const nav = h.document.getElementById('ag-analytics-nav-btn');
  assert.equal(nav.parentNode, theme.parentNode.parentNode);
  assert.match(h.document.getElementById('ag-settings-pane').innerHTML, /data-bind-mod="usageAnalytics"/);
  theme.click();
  assert.equal(h.dialog.getAttribute('data-ag-codex-settings-open'), '1');
  nav.click();
  assert.equal(h.dialog.getAttribute('data-ag-analytics-open'), '1');
  assert.equal(h.dialog.getAttribute('data-ag-codex-settings-open'), null);
  theme.click();
  assert.equal(h.dialog.getAttribute('data-ag-analytics-open'), null);
  h.sandbox.__ag_open_usage_analytics();
  h.native.click();
  assert.equal(h.dialog.getAttribute('data-ag-analytics-open'), null);
  assert.equal(h.dialog.getAttribute('data-ag-codex-settings-open'), null);
  assert.ok(h.requests.length);
  const lateReply = h.sandbox.__ag_on_usage_analytics;
  h.cleanup();
  lateReply(h.requests[0].reqId, result());
  await flush();
  assert.equal(h.document.getElementById('ag-analytics-nav-btn'), null);
  assert.equal(h.document.getElementById('ag-analytics-pane'), null);
  assert.equal(h.sandbox.__ag_on_usage_analytics, undefined);
  assert.equal(h.sandbox.__ag_open_usage_analytics, undefined);
  assert.equal(h.observers.size + h.timers.size, 0);
  assert.equal(h.sidebar.listeners.length + h.document.listeners.length + h.windowEvents.listeners.length, 0);
});

test('host selector switches the analytics query and keeps local chat links and quota in the local view', async () => {
  const h = harness({ zh: true });
  h.sandbox.MODULES.sshRemote = true;
  h.sandbox.boot.userConfig.sshHosts = ['node032', 'node033'];
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  h.document.getElementById('ag-analytics-nav-btn').click();
  const pane = h.document.getElementById('ag-analytics-pane');
  const localRequest = h.requests.at(-1);
  assert.equal(localRequest.host, '');
  assert.match(pane.innerHTML, /<option value="">本机<\/option>/);
  assert.match(pane.innerHTML, /<option value="node033">node033<\/option>/);

  const select = pane.appendChild(new Element('select'));
  select.setAttribute('data-ua-control', 'host');
  select.value = 'node032';
  select.dispatch('change');
  const remoteRequest = h.requests.at(-1);
  assert.equal(remoteRequest.host, 'node032');
  h.sandbox.__ag_on_usage_analytics(localRequest.reqId, result());
  h.sandbox.__ag_on_usage_analytics(remoteRequest.reqId, result());
  await flush();
  assert.match(pane.innerHTML, /对话 035704af/);
  assert.match(pane.innerHTML, /<option value="proj">Moonshot<\/option>/);
  assert.match(pane.innerHTML, /data-ua-value="project:proj"[^>]*><span class="ag-ua-d-l">.*?title="Moonshot">Moonshot/);
  assert.match(pane.innerHTML, /Moonshot · 对话 035704af/);
  assert.doesNotMatch(pane.innerHTML, /ag-ua-quota-strip|Plan the migration/);

  const expand = pane.appendChild(new Element('button'));
  expand.setAttribute('data-ua-action', 'expand-log');
  expand.setAttribute('data-ua-value', result().logs.items[0].id);
  expand.click();
  assert.match(pane.innerHTML, /只看此对话请求/);
  assert.doesNotMatch(pane.innerHTML, /data-ua-action="open"/);

  select.value = '';
  select.dispatch('change');
  const next = h.requests.at(-1);
  assert.equal(next.host, '');
  h.sandbox.__ag_on_usage_analytics(next.reqId, result());
  await flush();
  assert.match(pane.innerHTML, /ag-ua-quota-strip|Plan the migration/);
  h.cleanup();
});

test('host selector deduplicates/validates sshHosts and sets reuseRemoteSnapshot only for filter/page interactions', async () => {
  const h = harness({ zh: true });
  h.sandbox.MODULES.sshRemote = true;
  h.sandbox.boot.userConfig.sshHosts = ['node032', ' node032 ', '-badflag', 'bad host', 'node033'];
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  h.document.getElementById('ag-analytics-nav-btn').click();
  const pane = h.document.getElementById('ag-analytics-pane');
  assert.equal((pane.innerHTML.match(/<option value="node032">/g) || []).length, 1);
  assert.match(pane.innerHTML, /<option value="node033">node033<\/option>/);
  assert.doesNotMatch(pane.innerHTML, /-badflag|bad host/);

  const select = pane.appendChild(new Element('select'));
  select.setAttribute('data-ua-control', 'host');
  select.value = 'node032';
  select.dispatch('change');
  const switchReq = h.requests.at(-1);
  assert.equal(switchReq.host, 'node032');
  assert.equal(switchReq.reuseRemoteSnapshot, false);
  h.sandbox.__ag_on_usage_analytics(switchReq.reqId, result());
  await flush();

  const rangeBtn = pane.appendChild(new Element('button'));
  rangeBtn.setAttribute('data-ua-action', 'range');
  rangeBtn.setAttribute('data-ua-value', '30d');
  rangeBtn.click();
  const filterReq = h.requests.at(-1);
  assert.equal(filterReq.host, 'node032');
  assert.equal(filterReq.reuseRemoteSnapshot, true);

  const refreshBtn = pane.appendChild(new Element('button'));
  refreshBtn.setAttribute('data-ua-action', 'refresh');
  refreshBtn.click();
  const refreshReq = h.requests.at(-1);
  assert.equal(refreshReq.host, 'node032');
  assert.equal(refreshReq.reuseRemoteSnapshot, false);
  h.cleanup();
});

test('clicking sidebar #ag-quota directly opens Analytics from a closed Settings dialog with no hover pill', async () => {
  const h = harness({ zh: true });
  h.dialog.remove();
  h.settingsButton.addEventListener('click', () => {
    h.document.body.appendChild(h.dialog);
    for (const o of h.observers) o.fn([]);
  });
  h.load('55-quota-ui.js');
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics(); mountQuotaUi();');
  await flush();
  const snapshot = h.sandbox.__ag_get_quota_snapshot();
  assert.equal(snapshot.groups[0].fiveHour.pct, 42);
  assert.ok(snapshot.fetchedAtMs > 0);
  const quota = h.document.getElementById('ag-quota');
  assert.doesNotMatch(quota.innerHTML, /ag-quota-analytics-wrap|ag-quota-analytics/);
  assert.equal(quota.getAttribute('title'), '点击打开用量与分析');
  quota.click();
  assert.equal(h.dialog.getAttribute('data-ag-analytics-open'), '1');
  assert.ok(h.requests.length);
  h.cleanup();
  assert.equal(h.sandbox.__ag_get_quota_snapshot, undefined);
});

test('analytics-only quota stays idle until pane is opened and never installs background monitoring', async t => {
  const h = harness();
  Object.assign(h.sandbox.MODULES, { quota: false, quotaSidebar: false });
  const svc = h.toolbar.__reactFiber$fixture.memoizedProps.value.core.cloudCodeService;
  const read = t.mock.method(svc, 'retrieveUserQuotaSummary');
  h.load('55-quota-ui.js');
  h.load('68-usage-analytics.js');
  h.run('mountQuotaUi()');
  assert.equal(h.observers.size + h.timers.size + h.windowEvents.listeners.length, 0);
  assert.deepEqual(h.document.listeners.map(l => l.type), ['ag-quota-refresh']);
  h.run('mountUsageAnalytics()');
  assert.equal(read.mock.callCount(), 0);
  h.sandbox.__ag_open_usage_analytics();
  await flush();
  assert.equal(read.mock.callCount(), 1);
  assert.equal(h.sandbox.__ag_get_quota_snapshot().groups[0].fiveHour.pct, 42);
  assert.equal(svc.retrieveUserQuotaSummary, read);
  h.cleanup();
  assert.equal(h.sandbox.__ag_load_overview_quota, undefined);
  assert.equal(h.sandbox.__ag_get_quota_snapshot, undefined);
  assert.equal(h.observers.size + h.timers.size + h.document.listeners.length, 0);
});

test('percentage helper, Redux titles, workspace enrichment and fallback', () => {
  const h = harness();
  h.load('68-usage-analytics.js');
  assert.equal(h.run('usageAnalyticsShare(0.04)'), '<0.1%');
  assert.equal(h.run('usageAnalyticsShare(68.37)'), '68.4%');
  const ctx = h.run('findUsageAnalyticsContext()');
  assert.equal(ctx.store, h.store);
  assert.equal(ctx.router, h.router);
  const info = h.sandbox.usageAnalyticsChatInfo({ id: chatId }, h.state, 'Untitled chat');
  assert.equal(info.title, 'Plan the migration');
  assert.equal(info.workspace, 'Moonshot');
  assert.equal(h.sandbox.usageAnalyticsChatInfo({ id: 'missing' }, h.state, 'Untitled chat').title, 'Untitled chat');
});

test('v7 single-page UI renders 5 KPIs, quota strip, trend/heatmap toggles, 4 donuts, and interactive request logs', async () => {
  const h = harness({ zh: true });
  h.sandbox.__ag_get_quota_snapshot = () => ({
    fetchedAtMs: Date.now(),
    activeModel: 'Claude Opus 5.5 Medium',
    groups: [
      {
        displayName: 'Gemini Models',
        models: ['Gemini 4 Neon'],
        fiveHour: { remainingFraction: 0.79, pct: 79, resetMs: Date.now() + 3600000 },
        weekly: { remainingFraction: 0.53, pct: 53, resetMs: Date.now() + 3 * 86400000 }
      },
      {
        displayName: 'Claude and GPT models',
        models: ['Claude Opus 5.5'],
        fiveHour: { remainingFraction: 0.24, pct: 24, resetMs: Date.now() + 3600000, disabled: true },
        weekly: { remainingFraction: 0, pct: 0, resetMs: Date.now() + 2 * 86400000 }
      }
    ]
  });
  h.load('55-quota-ui.js');
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  h.sandbox.__ag_open_usage_analytics();
  const pane = h.document.getElementById('ag-analytics-pane');
  const reply = async (payload = result()) => {
    h.sandbox.__ag_on_usage_analytics(h.requests.at(-1).reqId, payload);
    await flush();
  };
  await reply();

  // 5 KPI cards, quota strip (active Claude first with paused 5h + 0% 7d), trend chart, heatmap, 4 donuts, request logs
  for (const token of ['总 Token', '输入 Token', '输出 Token', '缓存 Token', '缓存命中率', '5 小时 (暂停)', '每日趋势', '分时活跃', '模型分布', '项目分布', '推理强度分布', 'Token 构成', '详细记录', 'Moonshot', 'Plan the migration', '429']) {
    assert.ok(pane.innerHTML.includes(token), 'Pane includes ' + token);
  }
  assert.ok(pane.innerHTML.indexOf('Claude 与 GPT 模型') < pane.innerHTML.indexOf('Gemini 模型'));

  // Toggle trend metric to Speed (tok/s) & verify thinking absolute + percentage KPI
  assert.match(pane.innerHTML, /含思考 8 \(27%\)/);
  control(pane, 'data-ua-action', 'trend-metric', 'tps');
  assert.match(pane.innerHTML, /data-ua-value="tps" aria-pressed="true"/);
  assert.match(pane.innerHTML, /tok\/s/);

  // Toggle heatmap hourly -> calendar & pin a day
  control(pane, 'data-ua-action', 'hm-mode', 'calendar');
  assert.match(pane.innerHTML, /日历活跃/);
  control(pane, 'data-ua-action', 'day', day);
  assert.equal(h.requests.at(-1).selectedDay, day);
  await reply();

  // Toggle donut mode & quick-filter model from donut row
  control(pane, 'data-ua-action', 'donut-mode', 'model:calls');
  assert.match(pane.innerHTML, /data-ua-value="model:calls" aria-pressed="true"/);
  control(pane, 'data-ua-action', 'toggle-filter', 'model:Gemini 4 Neon');
  assert.equal(h.requests.at(-1).filters.model, 'Gemini 4 Neon');
  await reply();

  // Top log hint sits before table, and pagination supports numbered pages + page size selection
  assert.ok(pane.innerHTML.indexOf('ag-ua-log-hint') < pane.innerHTML.indexOf('ag-ua-log-card'));
  assert.match(pane.innerHTML, /data-ua-control="log-page-size"/);
  const sizeSel = control(pane, 'data-ua-control', 'log-page-size', null, 'noop');
  sizeSel.value = '50';
  pane.appendChild(sizeSel);
  sizeSel.dispatch('change');
  sizeSel.remove();
  assert.equal(h.requests.at(-1).logPageSize, 50);
  await reply({ ...result(), logs: { ...result().logs, page: 1, pageSize: 50, totalPages: 12 } });
  assert.match(pane.innerHTML, /data-ua-control="log-jump"/);
  control(pane, 'data-ua-action', 'log-page', '5');
  assert.equal(h.requests.at(-1).logPage, 5);
  await reply();

  // Expand error request row & check raw error + navigate to chat
  control(pane, 'data-ua-action', 'expand-log', chatId + ':2');
  assert.match(pane.innerHTML, /ERROR 429[\s\S]*RESOURCE_EXHAUSTED/);
  let closed = false;
  h.dialog.addEventListener('keydown', () => { closed = true; });
  control(pane, 'data-ua-action', 'open', chatId);
  await flush();
  assert.equal(closed, true);
  assert.equal(h.routes[0].params.cascadeId, chatId);
  h.cleanup();
});

test('live quota strip remains available when SQLite is unavailable and stale replies are ignored', async () => {
  const h = harness();
  h.sandbox.__ag_get_quota_snapshot = () => ({
    fetchedAtMs: Date.now(),
    groups: [{
      displayName: 'Neon plan', models: ['Neon Pro'],
      fiveHour: { remainingFraction: 0.72, pct: 72, resetMs: Date.now() + 3600000 },
      weekly: { remainingFraction: 0.93, pct: 93, resetMs: Date.now() + 86400000 }
    }]
  });
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  h.sandbox.__ag_open_usage_analytics();
  const pane = h.document.getElementById('ag-analytics-pane');
  assert.match(pane.innerHTML, /Building local usage index/);
  const first = h.requests.at(-1);
  h.sandbox.__ag_open_usage_analytics();
  const newer = h.requests.at(-1);
  h.sandbox.__ag_on_usage_analytics(newer.reqId, { ...result(), sqliteAvailable: false });
  await flush();
  h.sandbox.__ag_on_usage_analytics(first.reqId, { ok: false });
  await flush();
  assert.match(pane.innerHTML, /22\.13/);
  assert.match(pane.innerHTML, /72%/);
  assert.match(pane.innerHTML, /93%/);
  h.cleanup();
});

test('tooltip appears for pointer and keyboard on chart/heatmap cells and releases on cleanup', async () => {
  const h = harness();
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  h.sandbox.__ag_open_usage_analytics();
  h.sandbox.__ag_on_usage_analytics(h.requests.at(-1).reqId, result());
  await flush();
  const pane = h.document.getElementById('ag-analytics-pane');
  const cell = new Element('button');
  cell.setAttribute('data-ua-tip', 'Sun 14:00 · 120 Token · 3 calls');
  pane.appendChild(cell);
  cell.dispatch('pointerover');
  const tooltip = () => h.document.getElementById('ag-ua-tooltip');
  assert.equal(tooltip()?.getAttribute('role'), 'tooltip');
  assert.equal(tooltip().textContent, 'Sun 14:00 · 120 Token · 3 calls');
  cell.dispatch('pointerout');
  assert.equal(tooltip(), null);
  cell.dispatch('focusin');
  assert.ok(tooltip());
  cell.dispatch('focusout');
  assert.equal(tooltip(), null);
  cell.dispatch('focusin');
  h.cleanup();
  assert.equal(tooltip(), null);
});

test('chart ceiling uses three clean tick intervals and covers all bars', () => {
  const h = harness();
  h.load('68-usage-analytics.js');
  for (const [value, expected] of [[1146300000, 1200000000], [59000000, 60000000], [60000000, 60000000]]) {
    assert.equal(h.sandbox.niceChartCeiling(value), expected);
  }
  for (const value of [0, 1, 2, 31, 9999, 7000000001]) {
    assert.ok(h.sandbox.niceChartCeiling(value) >= value);
  }
});

test('analytics nav stays placed after Codex Theme divider even when mounted before Codex Settings UI', () => {
  const h = harness();
  h.load('68-usage-analytics.js');
  h.load('75-settings-ui.js');
  h.run('mountUsageAnalytics(); mountCodexSettingsUi();');
  const nav = h.document.getElementById('ag-analytics-nav-btn');
  const wrap = h.document.getElementById('ag-settings-nav-wrap');
  const divider = h.document.getElementById('ag-settings-nav-divider');
  assert.ok(nav && wrap && divider);
  const siblings = wrap.parentNode.children;
  assert.ok(siblings.indexOf(divider) < siblings.indexOf(wrap), 'Divider must precede Codex Theme');
  assert.equal(siblings.indexOf(nav), siblings.indexOf(wrap) + 1, 'Usage & Analytics must sit directly after Codex Theme');
  h.cleanup();
});

test('degraded scanStats.failedDbs renders explicit notices and caches Fiber store across re-renders', async t => {
  const h = harness({ zh: true });
  h.load('68-usage-analytics.js');
  h.run('mountUsageAnalytics()');
  h.sandbox.__ag_open_usage_analytics();
  const pane = h.document.getElementById('ag-analytics-pane');

  // 1. All DBs failed -> renders explicit degraded schema notice
  h.sandbox.__ag_on_usage_analytics(h.requests.at(-1).reqId, {
    ...result(),
    scanStats: { totalDbs: 5, parsedDbs: 0, cachedDbs: 0, failedDbs: 5, scanMs: 12 }
  });
  await flush();
  assert.match(pane.innerHTML, /未能解析本地会话数据库（5\/5）/);

  // 2. Partial DB failure -> renders non-blocking banner alongside KPIs
  const origQuery = h.document.querySelector.bind(h.document);
  let fiberLookups = 0;
  h.document.querySelector = (sel) => {
    if (sel === '[data-testid="conversation-list-sidebar"]') fiberLookups++;
    return origQuery(sel);
  };
  control(pane, 'data-ua-action', 'refresh', null);
  h.sandbox.__ag_on_usage_analytics(h.requests.at(-1).reqId, {
    ...result(),
    scanStats: { totalDbs: 5, parsedDbs: 4, cachedDbs: 0, failedDbs: 1, scanMs: 15 }
  });
  await flush();
  assert.match(pane.innerHTML, /已跳过 1 \/ 5/);
  assert.match(pane.innerHTML, /ag-ua-kpi/);

  // 3. Repeated quota-updated re-renders reuse cached Fiber store instead of re-walking DOM
  const lookupsBefore = fiberLookups;
  h.document.dispatch('ag-quota-updated');
  h.document.dispatch('ag-quota-updated');
  assert.equal(fiberLookups, lookupsBefore, 'Cached Fiber store must avoid repeated DOM tree walks');
  h.cleanup();
});
