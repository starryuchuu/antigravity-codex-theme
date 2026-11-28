/**
 * tests/theme-disable-idempotency.test.mjs — H7: Clean enabled:false teardown & re-enable idempotency
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const RUNTIME_DIR = path.join(ROOT_DIR, 'core', 'runtime');

function readRuntimeBundle(parts = ['00-head.js', '20-theme-sync.js', '90-tail.js']) {
  return parts.map((name) => fs.readFileSync(path.join(RUNTIME_DIR, name), 'utf8')).join('\n');
}

function createFakeBrowserEnv({ ownLocalStorageMethods = false } = {}) {
  const docAttrs = new Map();
  const bodyClasses = new Set();
  const headChildren = [];
  const store = new Map();
  const titleBarCalls = [];
  const observers = [];
  let nextTimerId = 1;
  const timers = new Map();

  function FakeStorage() {}
  FakeStorage.prototype.getItem = function getItem(key) {
    return store.has(key) ? store.get(key) : null;
  };
  FakeStorage.prototype.setItem = function setItem(key, val) {
    store.set(String(key), String(val));
  };

  let origGetItem;
  let origSetItem;
  let localStorage;
  if (ownLocalStorageMethods) {
    origGetItem = function getItem(key) {
      return store.has(key) ? store.get(key) : null;
    };
    origSetItem = function setItem(key, val) {
      store.set(String(key), String(val));
    };
    localStorage = { getItem: origGetItem, setItem: origSetItem };
  } else {
    localStorage = new FakeStorage();
    origGetItem = FakeStorage.prototype.getItem;
    origSetItem = FakeStorage.prototype.setItem;
  }

  const headEl = {
    appendChild(el) {
      const idx = headChildren.indexOf(el);
      if (idx !== -1) headChildren.splice(idx, 1);
      el.parentNode = headEl;
      headChildren.push(el);
      return el;
    },
    insertBefore(el, ref) {
      const prevIdx = headChildren.indexOf(el);
      if (prevIdx !== -1) headChildren.splice(prevIdx, 1);
      el.parentNode = headEl;
      const refIdx = headChildren.indexOf(ref);
      if (refIdx === -1) headChildren.push(el);
      else headChildren.splice(refIdx, 0, el);
      return el;
    }
  };

  const bodyEl = {
    classList: {
      contains: (c) => bodyClasses.has(c),
      add: (c) => bodyClasses.add(c),
      remove: (c) => bodyClasses.delete(c)
    },
    style: { removeProperty() {} }
  };

  const documentElement = {
    style: { colorScheme: 'light', removeProperty() {} },
    setAttribute: (k, v) => docAttrs.set(k, String(v)),
    getAttribute: (k) => (docAttrs.has(k) ? docAttrs.get(k) : null),
    removeAttribute: (k) => docAttrs.delete(k),
    hasAttribute: (k) => docAttrs.has(k)
  };

  const fakeDocument = {
    head: headEl,
    body: bodyEl,
    hidden: false,
    documentElement,
    getElementById(id) {
      return headChildren.find((el) => el.id === id) || null;
    },
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        id: '',
        textContent: '',
        parentNode: null,
        style: {},
        get nextElementSibling() {
          const idx = headChildren.indexOf(el);
          return idx !== -1 && idx + 1 < headChildren.length ? headChildren[idx + 1] : null;
        },
        setAttribute() {},
        getAttribute: () => null,
        removeAttribute() {},
        hasAttribute: () => false,
        addEventListener() {},
        querySelector: () => null,
        remove() {
          const idx = headChildren.indexOf(el);
          if (idx !== -1) headChildren.splice(idx, 1);
          el.parentNode = null;
        }
      };
      return el;
    },
    getElementsByTagName: (t) => (t === 'head' ? [headEl] : []),
    querySelector: () => null,
    querySelectorAll: () => [],
    createTreeWalker: () => ({ nextNode: () => false }),
    addEventListener() {},
    removeEventListener() {}
  };

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(target, opts) {
      this.observed.push({ target, opts });
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger() {
      if (!this.disconnected) this.cb([]);
    }
  }

  const sandbox = {
    location: { pathname: '/', href: 'http://127.0.0.1/', search: '', protocol: 'http:', hostname: '127.0.0.1' },
    navigator: { platform: 'Win32', onLine: true },
    history: { pushState() {}, replaceState() {} },
    document: fakeDocument,
    localStorage,
    Storage: FakeStorage,
    MutationObserver: FakeMutationObserver,
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
    getComputedStyle: () => ({
      getPropertyValue: (prop) => {
        if (prop === '--sidebar') return bodyClasses.has('dark') || store.get('theme-mode') === 'dark' ? '#232323' : '#F9F9F9';
        if (prop === '--foreground') return bodyClasses.has('dark') || store.get('theme-mode') === 'dark' ? '#FFFFFF' : '#0D0D0D';
        return '';
      }
    }),
    electronNative: {
      setTitleBarOverlay(cfg) {
        titleBarCalls.push(cfg);
      }
    },
    addEventListener() {},
    removeEventListener() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    requestAnimationFrame: () => 1
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  vm.createContext(sandbox);

  const bundleCode = readRuntimeBundle();

  function inject(overrides = {}) {
    const boot = Object.assign(
      {
        version: '1.4.4-test',
        platform: 'win32',
        enabled: true,
        preset: 'codex-pure-white',
        cssText: 'body { color: #0D0D0D; }',
        customCss: '',
        themeVars: { '--ag-chat-font-size': '15px' },
        fonts: { mode: 'global', global: 'Inter', ui: '', chat: '', code: '' },
        i18nDict: {},
        modules: {
          theme: true,
          i18n: false,
          metrics: false,
          quota: false,
          quotaSidebar: false,
          promptSuggestions: false,
          deadlockHealer: false,
          zoomShortcuts: false,
          customCss: false,
          customJs: false
        },
        selectors: {},
        userConfig: { modules: { theme: true } },
        customJs: ''
      },
      overrides
    );
    sandbox.__AG_BOOT_PAYLOAD__ = boot;
    vm.runInContext(`(() => { const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${bundleCode}\n})();`, sandbox);
  }

  function flushTimers() {
    const pending = Array.from(timers.entries());
    timers.clear();
    for (const [, entry] of pending) {
      entry.fn();
    }
  }

  return {
    sandbox,
    docAttrs,
    bodyClasses,
    headChildren,
    store,
    titleBarCalls,
    observers,
    timers,
    origGetItem,
    origSetItem,
    inject,
    flushTimers
  };
}

test('enabled:true -> enabled:false -> enabled:true maintains clean teardown and avoids double-wrapping localStorage', () => {
  const env = createFakeBrowserEnv({ ownLocalStorageMethods: false });

  // 1. Initial boot with enabled: true
  env.inject({ version: '1.4.4-v1', enabled: true });
  assert.equal(env.docAttrs.get('data-ag-preset'), 'codex-pure-white');
  assert.equal(env.docAttrs.get('data-ag-theme-mode'), 'light');
  assert.equal(env.sandbox.__ag_theme_sync_active, true);
  assert.equal(typeof env.sandbox.__ag_sync_preset_fn, 'function');
  assert.equal(typeof env.sandbox.__ag_set_host_theme_mode, 'function');
  assert.ok(env.sandbox.__AG_CODEX_CTX__);
  assert.ok(env.headChildren.some((el) => el.id === 'ag-codex-theme'));
  assert.equal(env.titleBarCalls.length, 1);

  // localStorage.setItem('theme-mode', 'dark') triggers theme sync
  env.sandbox.localStorage.setItem('theme-mode', 'dark');
  env.flushTimers();
  assert.equal(env.docAttrs.get('data-ag-preset'), 'codex-dark');
  assert.equal(env.docAttrs.get('data-ag-theme-mode'), 'dark');
  assert.equal(env.titleBarCalls.length, 2);

  // Verify custom preset sanitization works while enabled
  env.sandbox.localStorage.setItem('theme-preset-light', 'codex-pure-white');
  assert.equal(env.store.get('theme-preset-light'), 'Default Light');
  env.flushTimers();

  const titleCallsBeforeDisable = env.titleBarCalls.length;
  const activeObserversBeforeDisable = env.observers.slice();

  // 2. Hot-reload with enabled: false
  env.inject({ version: '1.4.4-v2', enabled: false });

  assert.equal(env.docAttrs.has('data-ag-preset'), false);
  assert.equal(env.docAttrs.has('data-ag-theme-mode'), false);
  assert.equal(env.docAttrs.has('data-ag-os'), false);
  assert.equal(env.headChildren.length, 0, 'all injected style tags must be removed');
  assert.equal(env.sandbox.__ag_theme_sync_active, false);
  assert.equal(env.sandbox.__ag_sync_preset_fn, null);
  assert.equal(env.sandbox.__ag_set_host_theme_mode, null);
  assert.equal(env.sandbox.__ag_apply_user_fonts, null);
  assert.equal(env.sandbox.__AG_CODEX_CTX__, null);
  assert.equal(env.sandbox.__ag_preset_hook_installed, false);
  assert.equal(
    Object.prototype.hasOwnProperty.call(env.sandbox.localStorage, 'getItem'),
    false,
    'prototype-inherited localStorage.getItem shadow must be removed'
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(env.sandbox.localStorage, 'setItem'),
    false,
    'prototype-inherited localStorage.setItem shadow must be removed'
  );
  assert.equal(env.sandbox.localStorage.getItem, env.origGetItem);
  assert.equal(env.sandbox.localStorage.setItem, env.origSetItem);
  for (const obs of activeObserversBeforeDisable) {
    assert.equal(obs.disconnected, true, 'all theme MutationObservers must be disconnected');
  }

  // Subsequent localStorage writes MUST NOT re-apply theme attrs or call setTitleBarOverlay
  env.sandbox.localStorage.setItem('theme-mode', 'light');
  env.sandbox.localStorage.setItem('theme-mode', 'dark');
  env.flushTimers();
  assert.equal(env.docAttrs.has('data-ag-preset'), false);
  assert.equal(env.docAttrs.has('data-ag-theme-mode'), false);
  assert.equal(env.titleBarCalls.length, titleCallsBeforeDisable);

  // 3. Hot-reload back to enabled: true
  env.inject({ version: '1.4.4-v3', enabled: true });
  assert.equal(env.sandbox.__ag_theme_sync_active, true);
  assert.equal(env.sandbox.__ag_preset_hook_installed, true);
  assert.equal(env.docAttrs.get('data-ag-preset'), 'codex-dark');
  assert.equal(env.docAttrs.get('data-ag-theme-mode'), 'dark');
  assert.equal(
    env.sandbox.__ag_preset_ls_hook_state.rawOrigSet,
    env.origSetItem,
    're-enable must wrap original localStorage.setItem, not a previous wrapper'
  );
  assert.equal(
    env.sandbox.__ag_preset_ls_hook_state.rawOrigGet,
    env.origGetItem,
    're-enable must wrap original localStorage.getItem, not a previous wrapper'
  );

  // Switch back to light via localStorage -> works cleanly again
  env.sandbox.localStorage.setItem('theme-mode', 'light');
  env.flushTimers();
  assert.equal(env.docAttrs.get('data-ag-preset'), 'codex-pure-white');
  assert.equal(env.docAttrs.get('data-ag-theme-mode'), 'light');

  // 4. Consecutive enabled:true hot-reload must also NOT double-wrap localStorage
  env.inject({ version: '1.4.4-v4', enabled: true });
  assert.equal(env.sandbox.__ag_preset_ls_hook_state.rawOrigSet, env.origSetItem);
  assert.equal(env.sandbox.__ag_preset_ls_hook_state.rawOrigGet, env.origGetItem);
});

test('own-property localStorage methods and pending sync timers are cleanly restored on disable', () => {
  const env = createFakeBrowserEnv({ ownLocalStorageMethods: true });

  env.inject({ version: '1.4.4-v1', enabled: true });
  assert.notEqual(env.sandbox.localStorage.setItem, env.origSetItem);
  assert.equal(env.sandbox.__ag_preset_ls_hook_state.hadOwnSet, true);

  // Queue a pending 50ms sync timer via localStorage.setItem, then disable BEFORE it fires
  env.sandbox.localStorage.setItem('theme-mode', 'dark');
  assert.equal(env.timers.size, 1);

  const callsBeforeDisable = env.titleBarCalls.length;
  env.inject({ version: '1.4.4-v2', enabled: false });

  // Pending timer must be cancelled and own-property methods restored
  assert.equal(env.timers.size, 0);
  assert.equal(env.sandbox.localStorage.getItem, env.origGetItem);
  assert.equal(env.sandbox.localStorage.setItem, env.origSetItem);

  env.flushTimers();
  assert.equal(env.docAttrs.has('data-ag-preset'), false);
  assert.equal(env.docAttrs.has('data-ag-theme-mode'), false);
  assert.equal(env.titleBarCalls.length, callsBeforeDisable);
});

test('disabling modules.theme while enabled:true tears down localStorage hook and stops syncing', () => {
  const env = createFakeBrowserEnv({ ownLocalStorageMethods: false });

  env.inject({ version: '1.4.4-v1', enabled: true, modules: { theme: true } });
  assert.equal(env.docAttrs.get('data-ag-preset'), 'codex-pure-white');
  assert.equal(env.sandbox.__ag_preset_hook_installed, true);

  const callsBeforeOff = env.titleBarCalls.length;
  env.inject({ version: '1.4.4-v2', enabled: true, modules: { theme: false } });

  assert.equal(env.sandbox.__ag_theme_sync_active, false);
  assert.equal(env.sandbox.__ag_preset_hook_installed, false);
  assert.equal(env.docAttrs.has('data-ag-preset'), false);
  assert.equal(env.docAttrs.has('data-ag-theme-mode'), false);
  assert.equal(env.sandbox.localStorage.setItem, env.origSetItem);

  env.sandbox.localStorage.setItem('theme-mode', 'dark');
  env.flushTimers();
  assert.equal(env.docAttrs.has('data-ag-preset'), false);
  assert.equal(env.titleBarCalls.length, callsBeforeOff);
});

test('enabled:false neutralizes legacy stale closures even when __ag_cleanup_fns was empty', () => {
  const env = createFakeBrowserEnv({ ownLocalStorageMethods: false });

  // Simulate a legacy bundle leaving globals behind without a cleanup hook
  let staleCalled = false;
  env.sandbox.__ag_sync_preset_fn = () => {
    staleCalled = true;
    env.docAttrs.set('data-ag-preset', 'codex-dark');
  };
  env.sandbox.__ag_set_host_theme_mode = () => {
    staleCalled = true;
  };
  env.sandbox.__AG_CODEX_CTX__ = { version: 'legacy' };
  env.sandbox.__ag_cleanup_fns = [];

  env.inject({ version: '1.4.4-disable', enabled: false });

  assert.equal(env.sandbox.__ag_sync_preset_fn, null);
  assert.equal(env.sandbox.__ag_set_host_theme_mode, null);
  assert.equal(env.sandbox.__AG_CODEX_CTX__, null);
  assert.equal(staleCalled, false);
  assert.equal(env.docAttrs.has('data-ag-preset'), false);
});
