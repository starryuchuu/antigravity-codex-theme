/**
 * tests/settings-ui.test.mjs — Settings UI Model Grouping & Config Patch Sanitization Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  deriveEffortFromModelId,
  parseAgyModelsOutput
} from '../core/daemon/prompt-suggest.mjs';
import {
  DAEMON_BOOT_ID,
  createBundleController,
  sanitizeConfigPatch
} from '../core/daemon/paths.mjs';
import {
  ALLOWED_EXTERNAL_LINKS,
  createCdpManager,
  openAllowlistedExternalLink
} from '../core/daemon/cdp-bridge.mjs';
import {
  compareSemver,
  isSafeManifestRelPath,
  checkForUpdates,
  applyPluginUpdate
} from '../core/daemon/updater.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const SAMPLE_AGY_MODELS_RAW = [
  '\x1b[?25l⠋ Loading models...\r⠙ Loading models...\r\x1b[2K\x1b[?25h',
  'gemini-4-neon-low              Gemini 4 Neon (Low)',
  'gemini-4-neon-medium           Gemini 4 Neon (Medium)',
  'gemini-4-neon-high             Gemini 4 Neon (High)',
  'gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)',
  'gemini-pro-orchestrator-neon   Orchestrator (Neon)',
  'gemini-3.8-flash-high          Gemini 3.8 Flash (High)',
  'gemini-3.8-flash-low           Gemini 3.8 Flash (Low)',
  'gemini-3.8-flash-medium        Gemini 3.8 Flash (Medium)',
  'gpt-oss-120b-medium            GPT-OSS 120B (Medium)',
  'claude-sonnet-5-5-medium       Claude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-low          Claude Sonnet 5.5 (Low)'
].join('\n');

test('parseAgyModelsOutput strips ANSI/spinner frames, groups by base model, sorts efforts, and pins Gemini 3.8 Flash', () => {
  const families = parseAgyModelsOutput(SAMPLE_AGY_MODELS_RAW);
  assert.equal(families.length, 4, 'Orchestrator should be filtered out, leaving 4 model families');

  // Gemini 3.8 Flash pinned first as recommended with sorted efforts
  assert.equal(families[0].name, 'Gemini 3.8 Flash');
  assert.equal(families[0].recommended, true);
  assert.equal(families[0].defaultEffort, 'Low');
  assert.deepEqual(
    families[0].efforts.map((e) => [e.label, e.id]),
    [
      ['Low', 'gemini-3.8-flash-low'],
      ['Medium', 'gemini-3.8-flash-medium'],
      ['High', 'gemini-3.8-flash-high']
    ]
  );

  // XHigh maps cleanly to Extra High
  const neon = families.find((f) => f.name === 'Gemini 4 Neon');
  assert.ok(neon);
  assert.deepEqual(
    neon.efforts.map((e) => e.label),
    ['Low', 'Medium', 'High', 'Extra High']
  );

  // Single-tier model collapses to singleId
  const oss = families.find((f) => f.key === 'gpt-oss-120b');
  assert.ok(oss);
  assert.equal(oss.singleId, 'gpt-oss-120b-medium');
  assert.equal(oss.name, 'GPT-OSS 120B (Medium)');
  assert.deepEqual(oss.efforts, []);

  assert.deepEqual(parseAgyModelsOutput(''), []);
});

test('parseAgyModelsOutput parses Antigravity 2.36.0+ single-tab columns, filters all Orchestrator variants, and ignores banner prose', () => {
  const raw236 = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gemini-pro-orchestrator\tOrchestrator (Carbon)',
    'gemini-pro-orchestrator-argon\tOrchestrator (Argon)',
    'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
    'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
    'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
    'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)'
  ].join('\n');

  const families = parseAgyModelsOutput(raw236);
  assert.equal(families.length, 3, 'All three Orchestrator variants and banner line must be excluded');
  assert.equal(families[0].name, 'Gemini 3.8 Flash');
  assert.equal(families[0].recommended, true);
  assert.deepEqual(
    families[0].efforts.map((e) => e.id),
    ['gemini-3.8-flash-low', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-high']
  );

  const neon = families.find((f) => f.name === 'Gemini 4 Neon');
  assert.ok(neon);
  assert.deepEqual(
    neon.efforts.map((e) => e.label),
    ['Low', 'Medium', 'High', 'Extra High']
  );

  const oss = families.find((f) => f.key === 'gpt-oss-120b');
  assert.ok(oss);
  assert.equal(oss.singleId, 'gpt-oss-120b-medium');
});

test('deriveEffortFromModelId maps model ID suffixes to valid agy --effort flags', () => {
  assert.equal(deriveEffortFromModelId('gemini-3.8-flash-low'), 'low');
  assert.equal(deriveEffortFromModelId('gemini-4-neon-medium'), 'medium');
  assert.equal(deriveEffortFromModelId('claude-opus-5-5-high'), 'high');
  assert.equal(deriveEffortFromModelId('gemini-4-neon-xhigh'), 'xhigh');
  assert.equal(deriveEffortFromModelId('custom-model-max'), 'max');
  assert.equal(deriveEffortFromModelId('unknown-model'), 'low');
});

test('sanitizeConfigPatch validates whitelisted fields and preserves untouched config keys', () => {
  const baseCfg = {
    enabled: true,
    preset: 'codex-pure-white',
    telemetryLayout: 'compact',
    telemetryCacheMode: 'session',
    promptSuggestionModel: 'gemini-3.8-flash-low',
    sshHosts: ['existing-node'],
    themeVars: { '--ag-chat-font-size': '14px' },
    modules: {
      theme: true,
      i18n: true,
      metrics: true,
      promptSuggestions: false,
      sshRemote: false
    }
  };

  const next = sanitizeConfigPatch(baseCfg, {
    telemetryLayout: 'detailed',
    telemetryCacheMode: 'invalid-mode',
    promptSuggestionModel: 'gemini-4-neon-xhigh',
    sshHosts: ['node032', '  node032  ', '-oProxyCommand=evil', 'bad host', 'gpu@10.0.0.1'],
    modules: {
      promptSuggestions: true,
      sshRemote: true,
      theme: 0,
      injectedUnknownModule: true
    }
  });

  assert.equal(next.preset, 'codex-pure-white');
  assert.deepEqual(next.themeVars, { '--ag-chat-font-size': '14px' });
  assert.equal(next.telemetryLayout, 'detailed');
  assert.equal(next.telemetryCacheMode, 'session', 'invalid cache mode should be ignored');
  assert.equal(next.promptSuggestionModel, 'gemini-4-neon-xhigh');
  assert.deepEqual(next.sshHosts, ['node032', 'gpu@10.0.0.1']);
  assert.equal(next.modules.promptSuggestions, true);
  assert.equal(next.modules.sshRemote, true);
  assert.equal(next.modules.theme, true, 'non-boolean module values should be ignored');
  assert.equal(next.modules.injectedUnknownModule, undefined);

  // Reject unsafe model IDs
  const rejected = sanitizeConfigPatch(next, {
    promptSuggestionModel: '--evil; rm -rf /'
  });
  assert.equal(rejected.promptSuggestionModel, 'gemini-4-neon-xhigh');
});

test('openAllowlistedExternalLink only opens hardcoded github, feedback, and agyDocs URLs', () => {
  const calls = [];
  const fakeExec = (cmd, args) => calls.push({ cmd, args });

  const gh = openAllowlistedExternalLink('github', { execFileFn: fakeExec, platform: 'darwin' });
  assert.equal(gh.ok, true);
  assert.equal(gh.url, ALLOWED_EXTERNAL_LINKS.github);
  assert.deepEqual(calls[0], { cmd: 'open', args: [ALLOWED_EXTERNAL_LINKS.github] });

  const fb = openAllowlistedExternalLink('feedback', { execFileFn: fakeExec, platform: 'win32' });
  assert.equal(fb.ok, true);
  assert.equal(fb.url, ALLOWED_EXTERNAL_LINKS.feedback);
  assert.deepEqual(calls[1], {
    cmd: 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', ALLOWED_EXTERNAL_LINKS.feedback]
  });

  const docs = openAllowlistedExternalLink('agyDocs', { execFileFn: fakeExec, platform: 'linux' });
  assert.equal(docs.ok, true);
  assert.equal(docs.url, ALLOWED_EXTERNAL_LINKS.agyDocs);
  assert.deepEqual(calls[2], { cmd: 'xdg-open', args: [ALLOWED_EXTERNAL_LINKS.agyDocs] });

  for (const bad of ['https://evil.example', 'toString', '__proto__', '']) {
    const res = openAllowlistedExternalLink(bad, { execFileFn: fakeExec, platform: 'darwin' });
    assert.equal(res.ok, false);
  }
  assert.equal(calls.length, 3, 'non-allowlisted keys must never invoke OS launcher');
});

test('60-i18n-engine translates dynamic quota-exhausted banners while preserving model names', () => {
  const i18nDict = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'i18n.json'), 'utf8'));
  const code = ['00-head.js', '60-i18n-engine.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', f), 'utf8'))
    .join('\n');

  const textNodes = [
    "Your plan's baseline quota will refresh on 11/23/2026, 3:00:00 PM. To continue using this model now, enable AI Credit overages.",
    "You need at least 50 AI Credits to send messages. To continue using Gemini 4 Neon now, purchase more AI Credits. Your plan's baseline quota will refresh on 23.11.2026, 15:00:00.",
    'Your quota for Gemini 4 Neon will reset on 11/23/2026, 3:00:00 PM. Switch to another available model to continue.',
    'Your quota for this model has been reached. Switch to another available model to continue.',
    'Too many requests, please try again in a bit!',
    'See plans'
  ].map((s) => ({
    nodeType: 3,
    nodeValue: s,
    parentElement: {
      tagName: 'SPAN',
      closest: () => null,
      getAttribute: () => null,
      hasAttribute: () => false,
      querySelectorAll: () => []
    }
  }));

  let walkIdx = -1;
  const headChildren = [];
  const headEl = { appendChild(el) { el.parentNode = headEl; headChildren.push(el); } };
  const fakeDoc = {
    head: headEl,
    body: {
      nodeType: 1,
      tagName: 'BODY',
      classList: { contains: () => false },
      style: { removeProperty() {} },
      closest: () => null,
      matches: () => false,
      hasAttribute: () => false,
      getAttribute: () => null,
      querySelectorAll: () => []
    },
    hidden: false,
    documentElement: { style: { removeProperty() {} }, setAttribute() {}, getAttribute: () => null, removeAttribute() {} },
    getElementById: (id) => headChildren.find((e) => e.id === id) || null,
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      id: '',
      textContent: '',
      style: {},
      setAttribute() {},
      removeAttribute() {},
      remove() {}
    }),
    getElementsByTagName: (t) => (t === 'head' ? [headEl] : []),
    querySelector: () => null,
    querySelectorAll: () => [],
    createTreeWalker: () => ({
      currentNode: null,
      nextNode() {
        walkIdx += 1;
        if (walkIdx >= textNodes.length) return false;
        this.currentNode = textNodes[walkIdx];
        return true;
      }
    }),
    addEventListener() {},
    removeEventListener() {}
  };

  const sandbox = {
    location: { pathname: '/', href: 'http://127.0.0.1/', search: '' },
    navigator: { platform: 'MacIntel', onLine: true },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    requestAnimationFrame: () => 1,
    document: fakeDoc,
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
    MutationObserver: class { observe() {} disconnect() {} },
    __AG_BOOT_PAYLOAD__: {
      version: '1.2.1-test',
      platform: 'darwin',
      enabled: true,
      cssText: '',
      customCss: '',
      themeVars: {},
      i18nDict,
      modules: { theme: false, i18n: true, metrics: false, promptSuggestions: false, deadlockHealer: false, zoomShortcuts: false },
      selectors: {},
      userConfig: { modules: { i18n: true } },
      customJs: ''
    }
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${code}`, sandbox);

  assert.equal(
    textNodes[0].nodeValue,
    '当前方案的基础配额将于 11/23/2026, 3:00:00 PM 刷新。如需立即继续使用该模型，请开启 AI 点数超额抵扣。'
  );
  assert.equal(
    textNodes[1].nodeValue,
    '发送消息需要至少 50 AI 点数。如需立即继续使用 Gemini 4 Neon，请购买更多 AI 点数。当前方案的基础配额将于 23.11.2026, 15:00:00 刷新。'
  );
  assert.equal(
    textNodes[2].nodeValue,
    'Gemini 4 Neon 的配额将于 11/23/2026, 3:00:00 PM 重置。请切换至其他可用模型继续。'
  );
  assert.equal(
    textNodes[3].nodeValue,
    '该模型的配额已用尽。请切换至其他可用模型继续。'
  );
  assert.equal(textNodes[4].nodeValue, '请求过于频繁，请稍后再试！');
  assert.equal(textNodes[5].nodeValue, '查看套餐');
});

test('60-i18n-engine handles Antigravity 2.35.1 sentence-case labels, Thinking for Ns, Your plan, and running-state aria labels', () => {
  const i18nDict = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'i18n.json'), 'utf8'));
  const code = ['00-head.js', '60-i18n-engine.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', f), 'utf8'))
    .join('\n');

  const mkEl = (attrs = {}, closestHit = null) => {
    const map = new Map(Object.entries(attrs));
    return {
      nodeType: 1,
      tagName: 'BUTTON',
      closest: (sel) => (closestHit && String(sel).includes(closestHit) ? {} : null),
      matches: () => false,
      getAttribute: (k) => (map.has(k) ? map.get(k) : null),
      setAttribute: (k, v) => map.set(k, String(v)),
      removeAttribute: (k) => map.delete(k),
      hasAttribute: (k) => map.has(k),
      querySelectorAll: () => []
    };
  };

  const textNodes = [
    'Prevent sleep',
    'Keep in menu bar',
    'Enable notifications for agent',
    'Enable AI credit overages',
    'Open links in',
    'Delete all Remote Agents data',
    'This computer',
    'Thinking for 3s',
    'Your plan: Google AI Ultra',
    'Input Box',
    'Choose which key sends a message in the chat composer.',
    'Quote',
    'Low',
    'Extra High'
  ].map((s) => ({
    nodeType: 3,
    nodeValue: s,
    parentElement: mkEl()
  }));
  textNodes.push(
    { nodeType: 3, nodeValue: 'Active', parentElement: mkEl({}, 'branch-pill-trigger') },
    { nodeType: 3, nodeValue: 'Commit', parentElement: mkEl({}, 'project-selector-trigger') },
    { nodeType: 3, nodeValue: 'Select branch', parentElement: mkEl({}, 'branch-pill-trigger') },
    { nodeType: 3, nodeValue: 'Ready', parentElement: mkEl({}, 'project-header') },
    { nodeType: 3, nodeValue: 'Standalone', parentElement: mkEl({}, 'project-header') },
    { nodeType: 3, nodeValue: 'Share', parentElement: mkEl({}, 'breadcrumb-segment') }
  );

  const attrEls = [
    mkEl({ 'aria-label': 'Model, current: Gemini 4 Neon Extra High, Model cannot be changed while the agent is running' }),
    mkEl({ 'aria-label': 'Permission mode: Turbo (Permissions cannot be changed while the agent is running)' }),
    mkEl({ placeholder: 'Search shortcuts...' }),
    mkEl({ 'aria-label': 'Where the agent runs, current: This computer' })
  ];
  const allWalkNodes = [...attrEls, ...textNodes];

  let walkIdx = -1;
  const headChildren = [];
  const headEl = { appendChild(el) { el.parentNode = headEl; headChildren.push(el); } };
  const fakeDoc = {
    head: headEl,
    body: {
      nodeType: 1,
      tagName: 'BODY',
      classList: { contains: () => false },
      style: { removeProperty() {} },
      closest: () => null,
      matches: () => false,
      hasAttribute: () => false,
      getAttribute: () => null,
      querySelectorAll: () => []
    },
    hidden: false,
    documentElement: { style: { removeProperty() {} }, setAttribute() {}, getAttribute: () => null, removeAttribute() {} },
    getElementById: (id) => headChildren.find((e) => e.id === id) || null,
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      id: '',
      textContent: '',
      style: {},
      setAttribute() {},
      removeAttribute() {},
      remove() {}
    }),
    getElementsByTagName: (t) => (t === 'head' ? [headEl] : []),
    querySelector: () => null,
    querySelectorAll: () => [],
    createTreeWalker: (_root, _what, filter) => ({
      currentNode: null,
      nextNode() {
        while (walkIdx + 1 < allWalkNodes.length) {
          walkIdx += 1;
          const n = allWalkNodes[walkIdx];
          const verdict = filter && filter.acceptNode ? filter.acceptNode(n) : 1;
          if (verdict === 1) {
            this.currentNode = n;
            return true;
          }
        }
        return false;
      }
    }),
    addEventListener() {},
    removeEventListener() {}
  };

  const sandbox = {
    location: { pathname: '/', href: 'http://127.0.0.1/', search: '' },
    navigator: { platform: 'MacIntel', onLine: true },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    requestAnimationFrame: () => 1,
    document: fakeDoc,
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
    MutationObserver: class { observe() {} disconnect() {} },
    __AG_BOOT_PAYLOAD__: {
      version: '1.4.0-test',
      platform: 'darwin',
      enabled: true,
      cssText: '',
      customCss: '',
      themeVars: {},
      i18nDict,
      modules: { theme: false, i18n: true, metrics: false, promptSuggestions: false, deadlockHealer: false, zoomShortcuts: false },
      selectors: {},
      userConfig: { modules: { i18n: true } },
      customJs: ''
    }
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${code}`, sandbox);

  assert.equal(textNodes[0].nodeValue, '防止电脑休眠');
  assert.equal(textNodes[1].nodeValue, '保持在系统菜单栏');
  assert.equal(textNodes[2].nodeValue, '启用智能体系统通知');
  assert.equal(textNodes[3].nodeValue, '启用 AI 点数超额抵扣');
  assert.equal(textNodes[4].nodeValue, '默认打开链接方式');
  assert.equal(textNodes[5].nodeValue, '删除所有远程智能体数据');
  assert.equal(textNodes[6].nodeValue, '本机');
  assert.equal(textNodes[7].nodeValue, '正在思考 3s');
  assert.equal(textNodes[8].nodeValue, '当前套餐：Google AI Ultra');
  assert.equal(textNodes[9].nodeValue, '输入框');
  assert.equal(textNodes[10].nodeValue, '选择在聊天输入框中发送消息的快捷键。');
  assert.equal(textNodes[11].nodeValue, '引用');
  assert.equal(textNodes[12].nodeValue, 'Low');
  assert.equal(textNodes[13].nodeValue, 'Extra High');

  assert.equal(
    attrEls[0].getAttribute('aria-label'),
    '模型，当前：Gemini 4 Neon Extra High（智能体运行期间无法切换模型）'
  );
  assert.equal(
    attrEls[1].getAttribute('aria-label'),
    '权限模式：全自动放行 (Turbo)（智能体运行期间无法更改权限）'
  );
  assert.equal(attrEls[2].getAttribute('placeholder'), '搜索快捷键...');
  assert.equal(attrEls[3].getAttribute('aria-label'), '智能体运行位置，当前：本机');

  // Verify Electron native right-click context menu (ogb/showContextMenu) translation & safe scoping
  const desc = vm.runInContext('Object.getOwnPropertyDescriptor(Array.prototype, "map")', sandbox);
  assert.equal(desc.enumerable, false, 'Array.prototype.map must stay non-enumerable');
  assert.equal(vm.runInContext('Array.prototype.map.length', sandbox), 1, 'Array.prototype.map.length must stay 1 per ECMAScript spec');

  const nativeMenuResult = vm.runInContext(
    `(() => {
      function ogb(items, mapObj, prefix = 'cmi') {
        return items.map((d, idx) => {
          const id = d.id || prefix + '-' + idx;
          if (d.onClick) mapObj.set(id, d.onClick);
          const out = {
            id,
            label: d.label,
            type: d.type && d.type !== 'item' && d.type !== 'label' ? d.type : 'normal',
            checked: d.checked,
            disabled: d.type === 'label' ? true : d.disabled,
            accelerator: d.accelerator
          };
          if (d.items && d.items.length > 0) out.submenu = ogb(d.items, mapObj, id + '-sub');
          return out;
        });
      }
      const handlers = new Map();
      return ogb([
        { id: 'rename', label: 'Rename', onClick: () => {} },
        { id: 'pin', label: 'Pin', accelerator: 'Alt+Shift+P', onClick: () => {} },
        { id: 'mark-read', label: 'Mark Unread', onClick: () => {} },
        { type: 'separator' },
        {
          id: 'copy',
          type: 'submenu',
          label: 'Copy',
          items: [
            { id: 'copy-0', label: 'Conversation Name', onClick: () => {} },
            { id: 'copy-1', label: 'Workspace Name', onClick: () => {} }
          ]
        },
        {
          id: 'split',
          type: 'submenu',
          label: 'Split',
          items: [
            { id: 'split-0', label: 'Split Right', onClick: () => {} },
            { id: 'split-1', label: 'Split Down', onClick: () => {} }
          ]
        },
        {
          id: 'move-to-project',
          type: 'submenu',
          label: 'Move to Project',
          items: [
            { id: 'project-user123', label: 'Code', type: 'checkbox', checked: true, onClick: () => {} },
            { id: 'workspace-user456', label: 'Active', type: 'checkbox', checked: false, onClick: () => {} },
            { id: 'project-new', label: 'New Project...', onClick: () => {} },
            { id: 'project-remove', label: 'Remove from Project', onClick: () => {} }
          ]
        },
        { type: 'separator' },
        { id: 'archive', label: 'Archive', accelerator: 'Alt+Ctrl+A', onClick: () => {} },
        { id: 'delete', label: 'Delete', onClick: () => {} },
        { id: 'open-def', label: 'Side Panel (Default)', onClick: () => {} }
      ], handlers);
    })()`,
    sandbox
  );

  assert.equal(nativeMenuResult[0].label, '重命名');
  assert.equal(nativeMenuResult[1].label, '置顶');
  assert.equal(nativeMenuResult[1].accelerator, 'Alt+Shift+P');
  assert.equal(nativeMenuResult[2].label, '标为未读');
  assert.equal(nativeMenuResult[4].label, '复制');
  assert.equal(nativeMenuResult[4].submenu[0].label, '对话名称');
  assert.equal(nativeMenuResult[4].submenu[1].label, '工作区名称');
  assert.equal(nativeMenuResult[5].label, '分屏');
  assert.equal(nativeMenuResult[5].submenu[0].label, '向右分屏');
  assert.equal(nativeMenuResult[5].submenu[1].label, '向下分屏');
  assert.equal(nativeMenuResult[6].label, '移至项目');
  assert.equal(nativeMenuResult[6].submenu[0].label, 'Code', 'User project names must never be translated');
  assert.equal(nativeMenuResult[6].submenu[1].label, 'Active', 'User workspace names must never be translated');
  assert.equal(nativeMenuResult[6].submenu[2].label, '新建项目...');
  assert.equal(nativeMenuResult[6].submenu[3].label, '从项目移除');
  assert.equal(nativeMenuResult[8].label, '归档');
  assert.equal(nativeMenuResult[9].label, '删除');
  assert.equal(nativeMenuResult[10].label, '右侧边栏（默认）');

  // Verify branch/project pills, project headers, and project breadcrumbs preserve single-word names while translating built-ins
  assert.equal(textNodes[14].nodeValue, 'Active', 'Single-word Git branch name must not be mistranslated');
  assert.equal(textNodes[15].nodeValue, 'Commit', 'Single-word project name must not be mistranslated');
  assert.equal(textNodes[16].nodeValue, '选择分支', 'Multi-word branch placeholder should still translate');
  assert.equal(textNodes[17].nodeValue, 'Ready', 'Single-word sidebar project-header name must not be mistranslated');
  assert.equal(textNodes[18].nodeValue, '独立会话', 'Built-in Standalone project-header must still translate');
  assert.equal(textNodes[19].nodeValue, 'Share', 'Single-word project breadcrumb must not be mistranslated');

  // Verify patchedArrayMap fast-exits on class instances, frozen entries & custom Symbol.species non-Array results
  const edgeCases = vm.runInContext(
    `(() => {
      class CustomModel {
        constructor() {
          this.label = 'Rename';
          this.accelerator = '';
          this.checked = false;
          this.disabled = false;
        }
      }
      const clsMapped = [1].map(() => new CustomModel());
      const frozenMapped = [1].map(() => Object.freeze({ id: 'rename', label: 'Rename', accelerator: '', checked: false, disabled: false }));
      class NonArraySpecies extends Array {
        static get [Symbol.species]() {
          return function () { return { custom: true }; };
        }
      }
      const sp = new NonArraySpecies(1);
      sp[0] = { label: 'Rename', accelerator: '', checked: false, disabled: false };
      const spMapped = sp.map((x) => x);
      return { clsLabel: clsMapped[0].label, frozenLabel: frozenMapped[0].label, spCustom: spMapped.custom === true };
    })()`,
    sandbox
  );
  assert.equal(edgeCases.clsLabel, 'Rename', 'Class instances must bypass native menu translation');
  assert.equal(edgeCases.frozenLabel, 'Rename', 'Frozen matching entries must not throw inside patchedArrayMap');
  assert.equal(edgeCases.spCustom, true, 'Custom Symbol.species returning non-Array must not throw');

  // Cleanup must restore original Array.prototype.map
  for (const fn of sandbox.__ag_cleanup_fns) fn();
  assert.equal(
    vm.runInContext('Boolean(Array.prototype.map.__agPatchedArrayMap)', sandbox),
    false,
    'Cleanup must restore original native Array.prototype.map'
  );
});

test('updater validates semver/paths, verifies SHA-256, backs up core/, and preserves user/', async () => {
  assert.equal(compareSemver('1.2.2', '1.2.1'), 1);
  assert.equal(compareSemver('v1.2.1', '1.2.1'), 0);
  assert.equal(compareSemver('1.2.0', '1.2.1'), -1);
  assert.equal(isSafeManifestRelPath('daemon/updater.mjs'), true);
  assert.equal(isSafeManifestRelPath('../evil.mjs'), false);
  assert.equal(isSafeManifestRelPath('/etc/passwd'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-updater-test-'));
  try {
    const coreDir = path.join(tmpDir, 'core');
    const userDir = path.join(tmpDir, 'user');
    fs.mkdirSync(path.join(coreDir, 'daemon'), { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });

    const oldContent = Buffer.from('// old daemon v1.2.1\n', 'utf8');
    const oldHash = crypto.createHash('sha256').update(oldContent).digest('hex');
    fs.writeFileSync(path.join(coreDir, 'daemon.mjs'), oldContent);
    fs.writeFileSync(
      path.join(coreDir, 'manifest.json'),
      JSON.stringify({ version: '1.2.1', files: { 'daemon.mjs': { sha256: oldHash, bytes: oldContent.length } } })
    );
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'antigravity-codex-theme', version: '1.2.1' }));
    fs.writeFileSync(path.join(userDir, 'config.json'), JSON.stringify({ preset: 'codex-dark', customFlag: 42 }));

    const newContent = Buffer.from('// new daemon v1.2.2\n', 'utf8');
    const newHash = crypto.createHash('sha256').update(newContent).digest('hex');
    const remoteManifest = {
      name: 'antigravity-codex-theme',
      version: '1.2.2',
      files: { 'daemon.mjs': { sha256: newHash, bytes: newContent.length } }
    };

    const chk = await checkForUpdates({
      targetDir: tmpDir,
      fetchJson: async (url) => {
        if (url.includes('manifest.json')) return remoteManifest;
        return { tag_name: 'v1.2.2', html_url: 'https://github.com/nkjDSLcvanv/antigravity-codex-theme/releases/tag/v1.2.2' };
      }
    });
    assert.equal(chk.ok, true);
    assert.equal(chk.status, 'update_available');
    assert.equal(chk.updateAvailable, true);
    assert.equal(chk.latestVersion, '1.2.2');

    // Tampered SHA-256 must abort without touching existing core/
    const badApply = await applyPluginUpdate({
      targetDir: tmpDir,
      ref: 'v1.2.2',
      scheduleRestart: false,
      fetchJson: async () => remoteManifest,
      fetchBuffer: async () => Buffer.from('// tampered bytes\n', 'utf8')
    });
    assert.equal(badApply.ok, false);
    assert.match(badApply.error, /SHA-256 mismatch/);
    assert.equal(fs.readFileSync(path.join(coreDir, 'daemon.mjs'), 'utf8'), '// old daemon v1.2.1\n');

    // Valid SHA-256 updates core/, creates core.prev + backups/, and preserves user/config.json
    const goodApply = await applyPluginUpdate({
      targetDir: tmpDir,
      ref: 'v1.2.2',
      scheduleRestart: false,
      fetchJson: async () => remoteManifest,
      fetchBuffer: async (url) => {
        if (url.endsWith('core/daemon.mjs')) return newContent;
        if (url.endsWith('package.json')) return Buffer.from(JSON.stringify({ name: 'antigravity-codex-theme', version: '1.2.2' }));
        throw new Error('optional doc omitted');
      }
    });
    assert.equal(goodApply.ok, true);
    assert.equal(goodApply.version, '1.2.2');
    assert.equal(fs.readFileSync(path.join(coreDir, 'daemon.mjs'), 'utf8'), '// new daemon v1.2.2\n');
    assert.equal(fs.readFileSync(path.join(tmpDir, 'core.prev', 'daemon.mjs'), 'utf8'), '// old daemon v1.2.1\n');
    assert.equal(JSON.parse(fs.readFileSync(path.join(userDir, 'config.json'), 'utf8')).customFlag, 42);

    // Stale raw.githubusercontent.com CDN cache serving an older manifest version must not offer main_diff downgrade
    const staleCdnChk = await checkForUpdates({
      targetDir: tmpDir,
      fetchJson: async (url) => {
        if (url.includes('manifest.json')) {
          return {
            name: 'antigravity-codex-theme',
            version: '1.2.1',
            files: { 'daemon.mjs': { sha256: oldHash, bytes: oldContent.length } }
          };
        }
        return { tag_name: 'v1.2.2', html_url: 'https://github.com/nkjDSLcvanv/antigravity-codex-theme/releases/tag/v1.2.2' };
      }
    });
    assert.equal(staleCdnChk.ok, true);
    assert.equal(staleCdnChk.status, 'up_to_date');
    assert.equal(staleCdnChk.canSyncMain, false);

    // If package.json fetch fails transiently during applyPluginUpdate, local package.json version still syncs to remoteManifest.version
    const remoteV123 = {
      name: 'antigravity-codex-theme',
      version: '1.2.3',
      files: { 'daemon.mjs': { sha256: newHash, bytes: newContent.length } }
    };
    const fallbackPkgApply = await applyPluginUpdate({
      targetDir: tmpDir,
      ref: 'v1.2.3',
      scheduleRestart: false,
      fetchJson: async () => remoteV123,
      fetchBuffer: async (url) => {
        if (url.endsWith('core/daemon.mjs')) return newContent;
        throw new Error('simulated transient error for top-level files');
      }
    });
    assert.equal(fallbackPkgApply.ok, true);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')).version,
      '1.2.3',
      'Local package.json version must stay synced with remoteManifest.version to prevent manifest downgrade loops'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('75-settings-ui clears stale status=applied update cache after hot-reloading to updated bundle (Issue #14)', () => {
  const code = ['00-head.js', '75-settings-ui.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', f), 'utf8'))
    .join('\n');

  const runSettingsMount = (bootVersion, initialCache, existingBootSeq = 0) => {
    const headEl = { appendChild() {} };
    const fakeDoc = {
      head: headEl,
      body: {
        nodeType: 1,
        tagName: 'BODY',
        classList: { contains: () => false },
        style: { removeProperty() {} },
        closest: () => null,
        querySelectorAll: () => []
      },
      hidden: false,
      documentElement: { style: { removeProperty() {} }, setAttribute() {}, getAttribute: () => null, removeAttribute() {} },
      getElementById: () => null,
      createElement: (tag) => ({
        tagName: tag.toUpperCase(),
        id: '',
        textContent: '',
        style: {},
        setAttribute() {},
        removeAttribute() {},
        remove() {}
      }),
      getElementsByTagName: (t) => (t === 'head' ? [headEl] : []),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {}
    };

    const sandbox = {
      location: { pathname: '/', href: 'http://127.0.0.1/', search: '' },
      navigator: { platform: 'MacIntel', onLine: true },
      history: { pushState() {}, replaceState() {} },
      addEventListener() {},
      removeEventListener() {},
      setInterval: () => 1,
      clearInterval() {},
      setTimeout: () => 1,
      clearTimeout() {},
      requestAnimationFrame: () => 1,
      document: fakeDoc,
      MutationObserver: class { observe() {} disconnect() {} },
      __ag_bundle_boot_seq: existingBootSeq,
      __ag_settings_update_cache: initialCache,
      __AG_BOOT_PAYLOAD__: {
        version: bootVersion,
        platform: 'darwin',
        enabled: true,
        cssText: '',
        customCss: '',
        themeVars: {},
        i18nDict: {},
        modules: { theme: false, i18n: false, metrics: false, promptSuggestions: false, deadlockHealer: false, zoomShortcuts: false },
        selectors: {},
        userConfig: { modules: { theme: false, i18n: false } },
        customJs: ''
      }
    };
    sandbox.window = sandbox;
    sandbox.top = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${code}`, sandbox);
    for (const fn of sandbox.__ag_cleanup_fns || []) fn();
    return sandbox.__ag_settings_update_cache;
  };

  // Case 1: Hot-reloaded to new bundle (v1.4.0 -> v1.4.2): stale "applied" must transition to "up_to_date"
  const afterReload = runSettingsMount('1.4.2-stable-new', {
    phase: 'applied',
    status: 'applied',
    currentVersion: '1.4.2',
    latestVersion: '1.4.2',
    appliedFromPatchVersion: '1.4.0-stable-old',
    appliedAtBootSeq: 1
  }, 1);
  assert.equal(afterReload.status, 'up_to_date');
  assert.equal(afterReload.phase, 'done');
  assert.equal(afterReload.currentVersion, '1.4.2');

  // Case 2: Hot-reloaded from older 1.4.0 bundle without appliedAtBootSeq/appliedFromPatchVersion: matching live semver still resolves
  const afterLegacyReload = runSettingsMount('1.4.2-stable-new', {
    phase: 'applied',
    status: 'applied',
    currentVersion: '1.4.2',
    latestVersion: '1.4.2'
  });
  assert.equal(afterLegacyReload.status, 'up_to_date');
  assert.equal(afterLegacyReload.phase, 'done');

  // Case 3: Still on old bundle (hot-reload hasn't arrived yet): keep status=applied
  const beforeReload = runSettingsMount('1.4.0-stable-old', {
    phase: 'applied',
    status: 'applied',
    currentVersion: '1.4.2',
    latestVersion: '1.4.2',
    appliedFromPatchVersion: '1.4.0-stable-old',
    appliedAtBootSeq: 2
  }, 1);
  assert.equal(beforeReload.status, 'applied');
  assert.equal(beforeReload.phase, 'applied');

  // Case 4: Same-version main_diff sync BEFORE hot-reload must NOT prematurely flip to up_to_date
  const sameVerBeforeReload = runSettingsMount('1.4.2-stable-same', {
    phase: 'applied',
    status: 'applied',
    currentVersion: '1.4.2',
    latestVersion: '1.4.2',
    appliedFromPatchVersion: '1.4.2-stable-same',
    appliedAtBootSeq: 3
  }, 2);
  assert.equal(sameVerBeforeReload.status, 'applied', 'Same-version main_diff must wait until a newer bundle actually injects');

  // Case 5: Daemon-only same-version main_diff AFTER re-injection (identical PATCH_VERSION, higher boot seq) MUST resolve to up_to_date
  const daemonOnlyAfterReload = runSettingsMount('1.4.2-stable-same', {
    phase: 'applied',
    status: 'applied',
    currentVersion: '1.4.2',
    latestVersion: '1.4.2',
    appliedFromPatchVersion: '1.4.2-stable-same',
    appliedAtBootSeq: 3
  }, 3);
  assert.equal(daemonOnlyAfterReload.status, 'up_to_date', 'Daemon-only re-injection increments boot seq and must resolve applied state');
  assert.equal(daemonOnlyAfterReload.phase, 'done');
});

function createSettingsUiHarness({ initialCache, existingBootSeq = 0 } = {}) {
  const code = ['00-head.js', '75-settings-ui.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', f), 'utf8'))
    .join('\n');

  const elementsById = new Map();
  let nextTimerId = 1;
  const activeTimers = new Map();
  const clearedTimers = [];
  const bindingCalls = [];

  const mkEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    let _id = '';
    let _innerHTML = '';
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      className: '',
      textContent: '',
      style: { removeProperty() {} },
      children: [],
      parentElement: null,
      parentNode: null,
      isConnected: true,
      scrollTop: 0,
      hidden: false,
      get id() {
        return _id;
      },
      set id(val) {
        if (_id && elementsById.get(_id) === el) elementsById.delete(_id);
        _id = String(val || '');
        if (_id) elementsById.set(_id, el);
      },
      get innerHTML() {
        return _innerHTML;
      },
      set innerHTML(val) {
        _innerHTML = String(val || '');
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      appendChild(child) {
        if (child.parentElement && child.parentElement.children) {
          const i = child.parentElement.children.indexOf(child);
          if (i >= 0) child.parentElement.children.splice(i, 1);
        }
        child.parentElement = el;
        child.parentNode = el;
        child.isConnected = el.isConnected;
        el.children.push(child);
        if (child.id) elementsById.set(child.id, child);
        return child;
      },
      remove() {
        if (el.parentElement && el.parentElement.children) {
          const i = el.parentElement.children.indexOf(el);
          if (i >= 0) el.parentElement.children.splice(i, 1);
        }
        el.parentElement = null;
        el.parentNode = null;
        el.isConnected = false;
        if (_id && elementsById.get(_id) === el) elementsById.delete(_id);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch(type, ev) {
        for (const fn of (listeners.get(type) || []).slice()) fn(ev);
      },
      closest(sel) {
        if (sel === '.settings-modal-container' || sel === '[role="dialog"]') return dlg;
        if (sel === '.relative.flex.w-full.h-full') return splitRow;
        return null;
      },
      querySelector(sel) {
        if (sel === '.ag-s-nav-label') return navLabelStub;
        if (sel === '.ag-s-nav-ver') return navVerStub;
        if (sel === '[data-testid^="settings-nav-item-"]') return existingNavItem;
        if (sel === '.relative.flex.w-full.h-full') return splitRow;
        return null;
      },
      querySelectorAll: () => [],
      classList: { contains: () => false, toggle() {} }
    };
    return el;
  };

  const navLabelStub = { textContent: '' };
  const navVerStub = { textContent: '' };
  const existingNavItem = mkEl('button');
  const firstNavGroup = mkEl('div');
  firstNavGroup.appendChild(existingNavItem);
  const listRoot = mkEl('div');
  listRoot.appendChild(firstNavGroup);
  const sidebar = mkEl('div');
  sidebar.firstElementChild = listRoot;
  const rightPane = mkEl('div');
  const splitRow = mkEl('div');
  splitRow.appendChild(sidebar);
  splitRow.appendChild(rightPane);
  const dlg = mkEl('div');
  dlg.appendChild(splitRow);
  const headEl = mkEl('head');
  const bodyEl = mkEl('body');
  bodyEl.appendChild(dlg);

  const fakeDoc = {
    head: headEl,
    body: bodyEl,
    hidden: false,
    documentElement: { style: { removeProperty() {} }, setAttribute() {}, getAttribute: () => null, removeAttribute() {} },
    getElementById: (id) => elementsById.get(id) || null,
    createElement: (tag) => mkEl(tag),
    getElementsByTagName: (t) => (t === 'head' ? [headEl] : []),
    querySelector: (sel) => (sel === '[data-testid="settings-sidebar"]' ? sidebar : null),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {}
  };

  const sandbox = {
    location: { pathname: '/', href: 'http://127.0.0.1/', search: '?settingsOpen=true' },
    navigator: { platform: 'MacIntel', onLine: true },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      activeTimers.set(id, { id, fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      if (activeTimers.has(id)) {
        clearedTimers.push({ id, ms: activeTimers.get(id).ms });
        activeTimers.delete(id);
      }
    },
    requestAnimationFrame: () => 1,
    document: fakeDoc,
    MutationObserver: class { observe() {} disconnect() {} },
    __ag_bundle_boot_seq: existingBootSeq,
    __ag_settings_tab_open: true,
    __ag_settings_update_cache: initialCache,
    __agCheckPluginUpdate: (raw) => {
      bindingCalls.push({ name: '__agCheckPluginUpdate', payload: JSON.parse(raw) });
    },
    __agApplyPluginUpdate: (raw) => {
      bindingCalls.push({ name: '__agApplyPluginUpdate', payload: JSON.parse(raw) });
    },
    __agGetSettingsState: (raw) => {
      bindingCalls.push({ name: '__agGetSettingsState', payload: JSON.parse(raw) });
    },
    __agOpenExternalUrl: (raw) => {
      bindingCalls.push({ name: '__agOpenExternalUrl', payload: JSON.parse(raw) });
    }
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  vm.createContext(sandbox);

  const mount = (bootVersion, opts = {}) => {
    const { coreHash = '', daemonBootId = '', enabled = true, modules = {}, platform = 'darwin' } = opts;
    const mergedMods = Object.assign(
      { theme: false, i18n: false, metrics: false, promptSuggestions: false, deadlockHealer: false, zoomShortcuts: false },
      modules
    );
    sandbox.__AG_BOOT_PAYLOAD__ = {
      version: bootVersion,
      coreHash,
      daemonBootId,
      platform,
      enabled,
      cssText: '',
      customCss: '',
      themeVars: {},
      i18nDict: {},
      modules: mergedMods,
      selectors: {},
      userConfig: { modules: mergedMods },
      customJs: ''
    };
    vm.runInContext(`(() => { const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${code}\n})();`, sandbox);
  };

  const clickInPane = (selector) => {
    const pane = elementsById.get('ag-settings-pane');
    assert.ok(pane, 'settings pane must be mounted');
    pane.dispatch('click', {
      preventDefault() {},
      stopPropagation() {},
      detail: 1,
      target: { closest: (sel) => (sel === selector ? {} : null) }
    });
  };

  const cleanup = () => {
    const fns = (sandbox.__ag_cleanup_fns || []).splice(0);
    for (const fn of fns) fn();
  };

  const getPaneHtml = () => {
    const pane = elementsById.get('ag-settings-pane');
    return pane ? pane.innerHTML : '';
  };

  return {
    sandbox,
    mount,
    clickInPane,
    cleanup,
    getPaneHtml,
    getNavVersion: () => navVerStub.textContent,
    activeTimers,
    clearedTimers,
    bindingCalls
  };
}

test('75-settings-ui recovers from hot-reload during phase=checking without deadlocking buttons (Issue #17)', () => {
  // Case A: Pre-existing transient cache with status=idle -> resets cleanly to idle and enables check button
  const hIdle = createSettingsUiHarness({
    initialCache: {
      phase: 'checking',
      status: 'idle',
      currentVersion: '1.4.2',
      latestVersion: '',
      cachedPatchVersion: '1.4.2-stable-aaa'
    }
  });
  hIdle.mount('1.4.2-stable-aaa');
  assert.equal(hIdle.sandbox.__ag_settings_update_cache.phase, 'idle');
  assert.equal(hIdle.sandbox.__ag_settings_update_cache.status, 'idle');
  assert.equal(hIdle.sandbox.__ag_settings_update_cache.currentVersion, '1.4.2');
  assert.equal(hIdle.sandbox.__ag_settings_update_cache.cachedPatchVersion, '1.4.2-stable-aaa');
  assert.doesNotMatch(hIdle.getPaneHtml(), /id="ag-s-check-update"[^>]*disabled/, 'Check button must not stay disabled after hot-reload');
  hIdle.cleanup();

  // Case B: Pre-existing transient cache with prior status=update_available -> restores phase=done & enables both buttons
  const hAvail = createSettingsUiHarness({
    initialCache: {
      phase: 'checking',
      status: 'update_available',
      currentVersion: '1.4.2',
      latestVersion: '1.4.3',
      updateAvailable: true,
      targetRef: 'v1.4.3',
      cachedPatchVersion: '1.4.2-stable-aaa'
    }
  });
  hAvail.mount('1.4.2-stable-aaa');
  assert.equal(hAvail.sandbox.__ag_settings_update_cache.phase, 'done');
  assert.equal(hAvail.sandbox.__ag_settings_update_cache.status, 'update_available');
  assert.equal(hAvail.sandbox.__ag_settings_update_cache.latestVersion, '1.4.3');
  assert.doesNotMatch(hAvail.getPaneHtml(), /id="ag-s-check-update"[^>]*disabled/);
  assert.doesNotMatch(hAvail.getPaneHtml(), /id="ag-s-apply-update"[^>]*disabled/);
  hAvail.cleanup();
});

test('75-settings-ui recovers from hot-reload during phase=updating on same and upgraded versions (Issue #17)', () => {
  // Case A: Same-version hot-reload during updating -> clears busy phase and restores update_available
  const hSame = createSettingsUiHarness({
    initialCache: {
      phase: 'updating',
      status: 'update_available',
      currentVersion: '1.4.2',
      latestVersion: '1.4.3',
      updateAvailable: true,
      targetRef: 'v1.4.3',
      cachedPatchVersion: '1.4.2-stable-same'
    }
  });
  hSame.mount('1.4.2-stable-same');
  assert.equal(hSame.sandbox.__ag_settings_update_cache.phase, 'done');
  assert.equal(hSame.sandbox.__ag_settings_update_cache.status, 'update_available');
  assert.equal(hSame.sandbox.__ag_settings_update_cache.interruptedPhase, undefined);
  assert.doesNotMatch(hSame.getPaneHtml(), /id="ag-s-check-update"[^>]*disabled/);
  assert.doesNotMatch(hSame.getPaneHtml(), /id="ag-s-apply-update"[^>]*disabled/);
  hSame.cleanup();

  // Case B: Pre-fix 1.4.1 cache mid-updating hot-reloads to upgraded 1.4.2 -> converges cleanly to up_to_date
  const hUpgradedPreFix = createSettingsUiHarness({
    initialCache: {
      phase: 'updating',
      status: 'update_available',
      currentVersion: '1.4.1',
      latestVersion: '1.4.2',
      updateAvailable: true,
      targetRef: 'v1.4.2'
    }
  });
  hUpgradedPreFix.mount('1.4.2-stable-new');
  assert.equal(hUpgradedPreFix.sandbox.__ag_settings_update_cache.phase, 'done');
  assert.equal(hUpgradedPreFix.sandbox.__ag_settings_update_cache.status, 'up_to_date');
  assert.equal(hUpgradedPreFix.sandbox.__ag_settings_update_cache.currentVersion, '1.4.2');
  assert.equal(hUpgradedPreFix.sandbox.__ag_settings_update_cache.latestVersion, '1.4.2');
  assert.equal(hUpgradedPreFix.sandbox.__ag_settings_update_cache.cachedPatchVersion, '1.4.2-stable-new');
  assert.match(hUpgradedPreFix.getPaneHtml(), />v1\.4\.2</);
  assert.doesNotMatch(hUpgradedPreFix.getPaneHtml(), />v1\.4\.1</);
  hUpgradedPreFix.cleanup();

  // Case C: Live end-to-end upgrade mid-updating (1.4.1 clicks Update Now -> 1.4.2 hot-reloads before RPC replies)
  const hLiveUpgrade = createSettingsUiHarness({
    initialCache: {
      phase: 'done',
      status: 'update_available',
      currentVersion: '1.4.1',
      latestVersion: '1.4.2',
      updateAvailable: true,
      targetRef: 'v1.4.2',
      cachedPatchVersion: '1.4.1-stable-old'
    }
  });
  hLiveUpgrade.mount('1.4.1-stable-old');
  hLiveUpgrade.clickInPane('#ag-s-apply-update');
  assert.equal(hLiveUpgrade.sandbox.__ag_settings_update_cache.phase, 'updating');
  assert.match(hLiveUpgrade.getPaneHtml(), /id="ag-s-apply-update"[^>]*disabled/);
  const applyCall = hLiveUpgrade.bindingCalls.find((c) => c.name === '__agApplyPluginUpdate');
  assert.ok(applyCall, 'Clicking apply must invoke __agApplyPluginUpdate');

  // Hot-reload new 1.4.2 bundle before RPC returns (00-head.js runs old cleanup, then 75 mounts fresh)
  hLiveUpgrade.mount('1.4.2-stable-new');
  assert.equal(hLiveUpgrade.sandbox.__ag_settings_update_cache.phase, 'done');
  assert.equal(hLiveUpgrade.sandbox.__ag_settings_update_cache.status, 'up_to_date');
  assert.equal(hLiveUpgrade.sandbox.__ag_settings_update_cache.currentVersion, '1.4.2');
  assert.equal(hLiveUpgrade.sandbox.__ag_settings_update_cache.latestVersion, '1.4.2');
  assert.equal(hLiveUpgrade.sandbox.__ag_settings_update_cache.interruptedPhase, undefined);
  assert.equal(hLiveUpgrade.getNavVersion(), 'v1.4.2');
  assert.match(hLiveUpgrade.getPaneHtml(), />v1\.4\.2</);
  assert.doesNotMatch(hLiveUpgrade.getPaneHtml(), />v1\.4\.1</);
  assert.doesNotMatch(hLiveUpgrade.getPaneHtml(), /id="ag-s-check-update"[^>]*disabled/);
  // Late reply from old apply request must be ignored
  hLiveUpgrade.sandbox.__ag_on_settings_state(applyCall.payload.reqId, { ok: false, error: 'stale failure' });
  assert.equal(hLiveUpgrade.sandbox.__ag_settings_update_cache.status, 'up_to_date');
  hLiveUpgrade.cleanup();

  // Case D: Cross-version reload during updating where landed version != target latestVersion resets to idle instead of up_to_date
  const hMismatchTarget = createSettingsUiHarness({
    initialCache: {
      phase: 'updating',
      status: 'update_available',
      currentVersion: '1.4.1',
      latestVersion: '1.4.3',
      updateAvailable: true,
      targetRef: 'v1.4.3',
      cachedPatchVersion: '1.4.1-stable-old'
    }
  });
  hMismatchTarget.mount('1.4.2-stable-mid');
  assert.equal(hMismatchTarget.sandbox.__ag_settings_update_cache.phase, 'idle');
  assert.equal(hMismatchTarget.sandbox.__ag_settings_update_cache.status, 'idle');
  assert.equal(hMismatchTarget.sandbox.__ag_settings_update_cache.currentVersion, '1.4.2');
  hMismatchTarget.cleanup();
});

test('75-settings-ui invalidates cross-version stale caches and always aligns bottom version badge with live bundle (Issue #17)', () => {
  // Case A: 1.4.1 up_to_date cache (legacy without cachedPatchVersion) reloaded onto 1.4.2
  const hUpToDate = createSettingsUiHarness({
    initialCache: {
      phase: 'done',
      status: 'up_to_date',
      currentVersion: '1.4.1',
      latestVersion: '1.4.1'
    }
  });
  hUpToDate.mount('1.4.2-stable-new');
  assert.equal(hUpToDate.sandbox.__ag_settings_update_cache.phase, 'idle');
  assert.equal(hUpToDate.sandbox.__ag_settings_update_cache.status, 'idle');
  assert.equal(hUpToDate.sandbox.__ag_settings_update_cache.currentVersion, '1.4.2');
  assert.equal(hUpToDate.getNavVersion(), 'v1.4.2');
  assert.match(hUpToDate.getPaneHtml(), /<span class="ag-s-upd-pill">v1\.4\.2<\/span>/);
  assert.doesNotMatch(hUpToDate.getPaneHtml(), /v1\.4\.1/);
  hUpToDate.cleanup();

  // Case B: 1.4.1 update_available cache reloaded onto 1.4.2
  const hUpdateAvail = createSettingsUiHarness({
    initialCache: {
      phase: 'done',
      status: 'update_available',
      currentVersion: '1.4.1',
      latestVersion: '1.4.2',
      updateAvailable: true,
      targetRef: 'v1.4.2',
      cachedPatchVersion: '1.4.1-stable-old'
    }
  });
  hUpdateAvail.mount('1.4.2-stable-new');
  assert.equal(hUpdateAvail.sandbox.__ag_settings_update_cache.phase, 'idle');
  assert.equal(hUpdateAvail.sandbox.__ag_settings_update_cache.status, 'idle');
  assert.equal(hUpdateAvail.sandbox.__ag_settings_update_cache.updateAvailable, false);
  assert.equal(hUpdateAvail.sandbox.__ag_settings_update_cache.currentVersion, '1.4.2');
  assert.match(hUpdateAvail.getPaneHtml(), /<span class="ag-s-upd-pill">v1\.4\.2<\/span>/);
  assert.doesNotMatch(hUpdateAvail.getPaneHtml(), /v1\.4\.1/);
  assert.doesNotMatch(hUpdateAvail.getPaneHtml(), /id="ag-s-apply-update"/);
  hUpdateAvail.cleanup();

  // Case C: Same-semver hotfix (different PATCH_VERSION hash) invalidates stale main_diff cache
  const hHotfix = createSettingsUiHarness({
    initialCache: {
      phase: 'done',
      status: 'main_diff',
      currentVersion: '1.4.2',
      latestVersion: '1.4.2',
      canSyncMain: true,
      changedCount: 2,
      cachedPatchVersion: '1.4.2-stable-hash1'
    }
  });
  hHotfix.mount('1.4.2-stable-hash2');
  assert.equal(hHotfix.sandbox.__ag_settings_update_cache.phase, 'idle');
  assert.equal(hHotfix.sandbox.__ag_settings_update_cache.status, 'idle');
  assert.equal(hHotfix.sandbox.__ag_settings_update_cache.cachedPatchVersion, '1.4.2-stable-hash2');
  hHotfix.cleanup();

  // Case D: Status=applied (before hot-reload) still displays target currentVersion in bottom pill
  const hApplied = createSettingsUiHarness({
    initialCache: {
      phase: 'applied',
      status: 'applied',
      currentVersion: '1.4.2',
      latestVersion: '1.4.2',
      appliedFromPatchVersion: '1.4.0-stable-old',
      appliedAtBootSeq: 2
    },
    existingBootSeq: 1
  });
  hApplied.mount('1.4.0-stable-old');
  assert.equal(hApplied.sandbox.__ag_settings_update_cache.status, 'applied');
  assert.match(hApplied.getPaneHtml(), /<span class="ag-s-upd-pill">v1\.4\.2<\/span>/);
  hApplied.cleanup();
});

test('75-settings-ui cleanup sanitizes transient checking/updating cache and cancels pending RPC timers (Issue #17)', () => {
  // Case A: Disposing mid-checking cancels 20s RPC timeout and reverts phase from checking
  const hCheck = createSettingsUiHarness();
  hCheck.mount('1.4.2-stable-clean');
  hCheck.clickInPane('#ag-s-check-update');
  assert.equal(hCheck.sandbox.__ag_settings_update_cache.phase, 'checking');
  assert.equal(hCheck.sandbox.__ag_settings_update_cache.cachedPatchVersion, '1.4.2-stable-clean');
  assert.ok(
    Array.from(hCheck.activeTimers.values()).some((t) => t.ms === 20000),
    'In-flight checkPluginUpdate must register a 20s timeout timer'
  );

  hCheck.cleanup();
  assert.equal(hCheck.activeTimers.size, 0, 'All pending RPC timers must be cleared on cleanup');
  assert.ok(
    hCheck.clearedTimers.some((t) => t.ms === 20000),
    'Cleanup must explicitly clearTimeout the 20s checkPluginUpdate timer'
  );
  assert.notEqual(hCheck.sandbox.__ag_settings_update_cache.phase, 'checking');
  assert.equal(hCheck.sandbox.__ag_settings_update_cache.phase, 'idle');

  // Case B: Disposing mid-updating cancels 60s RPC timeout and reverts phase from updating
  const hApply = createSettingsUiHarness({
    initialCache: {
      phase: 'done',
      status: 'update_available',
      currentVersion: '1.4.2',
      latestVersion: '1.4.3',
      updateAvailable: true,
      targetRef: 'v1.4.3',
      cachedPatchVersion: '1.4.2-stable-clean'
    }
  });
  hApply.mount('1.4.2-stable-clean');
  hApply.clickInPane('#ag-s-apply-update');
  assert.equal(hApply.sandbox.__ag_settings_update_cache.phase, 'updating');
  assert.ok(
    Array.from(hApply.activeTimers.values()).some((t) => t.ms === 60000),
    'In-flight applyPluginUpdateAction must register a 60s timeout timer'
  );

  hApply.cleanup();
  assert.equal(hApply.activeTimers.size, 0, 'All pending RPC timers must be cleared on cleanup');
  assert.ok(
    hApply.clearedTimers.some((t) => t.ms === 60000),
    'Cleanup must explicitly clearTimeout the 60s applyPluginUpdateAction timer'
  );
  assert.equal(hApply.sandbox.__ag_settings_update_cache.phase, 'done');
  assert.equal(hApply.sandbox.__ag_settings_update_cache.status, 'update_available');
});

test('paths.mjs decouples coreHash and daemonBootId from user config in bootPayload (Issue #17-A/D)', () => {
  assert.ok(typeof DAEMON_BOOT_ID === 'string' && DAEMON_BOOT_ID.length >= 8, 'DAEMON_BOOT_ID must be non-empty');

  const ctrlSafe = createBundleController({ safeMode: true, daemonBootId: 'boot-test-1' });
  ctrlSafe.rebuildBundleIfNeeded(true);
  const stSafe = ctrlSafe.getState();

  const ctrlNormal = createBundleController({ safeMode: false, daemonBootId: 'boot-test-1' });
  ctrlNormal.rebuildBundleIfNeeded(true);
  const stNormal = ctrlNormal.getState();

  assert.ok(stSafe.cachedCoreHash && stSafe.cachedCoreHash.length === 12);
  assert.equal(stSafe.daemonBootId, 'boot-test-1');
  assert.equal(
    stSafe.cachedCoreHash,
    stNormal.cachedCoreHash,
    'coreHash must remain identical regardless of user config (safeMode vs user/config.json)'
  );
  assert.ok(
    stSafe.cachedInjectScript.includes(`"coreHash":${JSON.stringify(stSafe.cachedCoreHash)}`),
    'bootPayload embedded in injected script must include coreHash'
  );
  assert.ok(
    stSafe.cachedInjectScript.includes('"daemonBootId":"boot-test-1"'),
    'bootPayload embedded in injected script must include daemonBootId'
  );

  // Separate daemon process gets a distinct daemonBootId while sharing deterministic coreHash
  const ctrlOther = createBundleController({ safeMode: true, daemonBootId: 'boot-test-2' });
  ctrlOther.rebuildBundleIfNeeded(true);
  assert.equal(ctrlOther.getState().cachedCoreHash, stSafe.cachedCoreHash);
  assert.notEqual(ctrlOther.getState().daemonBootId, stSafe.daemonBootId);
});

test('75-settings-ui preserves check results across user config toggles when coreHash & daemonBootId stay unchanged (Issue #17-A)', () => {
  for (const status of ['update_available', 'main_diff', 'up_to_date', 'ahead']) {
    const h = createSettingsUiHarness({
      initialCache: {
        phase: 'done',
        status,
        currentVersion: '1.4.2',
        latestVersion: status === 'update_available' ? '1.4.3' : '1.4.2',
        updateAvailable: status === 'update_available',
        canSyncMain: status === 'main_diff',
        changedCount: status === 'main_diff' ? 3 : 0,
        targetRef: status === 'update_available' ? 'v1.4.3' : 'main',
        cachedCoreHash: 'corehashaaaa',
        cachedDaemonBootId: 'boot-proc-1',
        cachedPatchVersion: '1.4.2-stable-cfg1'
      }
    });
    // User toggles a setting -> PATCH_VERSION changes (cfg1 -> cfg2) while coreHash & daemonBootId stay identical
    h.mount('1.4.2-stable-cfg2', { coreHash: 'corehashaaaa', daemonBootId: 'boot-proc-1' });
    assert.equal(h.sandbox.__ag_settings_update_cache.status, status, `${status} must survive config-only hot-reload`);
    assert.equal(h.sandbox.__ag_settings_update_cache.phase, 'done');
    assert.equal(h.sandbox.__ag_settings_update_cache.cachedCoreHash, 'corehashaaaa');
    assert.equal(h.sandbox.__ag_settings_update_cache.cachedDaemonBootId, 'boot-proc-1');
    assert.equal(h.sandbox.__ag_settings_update_cache.cachedPatchVersion, '1.4.2-stable-cfg2');
    h.cleanup();
  }
});

test('75-settings-ui does not falsely converge main_diff updating on user config toggle (Issue #17-B)', () => {
  const h = createSettingsUiHarness({
    initialCache: {
      phase: 'done',
      status: 'main_diff',
      currentVersion: '1.4.2',
      latestVersion: '1.4.2',
      canSyncMain: true,
      changedCount: 2,
      targetRef: 'main',
      cachedCoreHash: 'corehashaaaa',
      cachedDaemonBootId: 'boot-proc-1',
      cachedPatchVersion: '1.4.2-stable-cfg1'
    }
  });
  h.mount('1.4.2-stable-cfg1', { coreHash: 'corehashaaaa', daemonBootId: 'boot-proc-1' });
  h.clickInPane('#ag-s-apply-update');
  assert.equal(h.sandbox.__ag_settings_update_cache.phase, 'updating');

  // User toggles a setting switch mid-updating -> PATCH_VERSION changes, coreHash & daemonBootId stay unchanged
  h.mount('1.4.2-stable-cfg2', { coreHash: 'corehashaaaa', daemonBootId: 'boot-proc-1' });
  assert.equal(
    h.sandbox.__ag_settings_update_cache.status,
    'main_diff',
    'Config-only hot-reload mid-updating must NOT falsely converge to up_to_date'
  );
  assert.equal(h.sandbox.__ag_settings_update_cache.phase, 'done');
  assert.doesNotMatch(h.getPaneHtml(), /id="ag-s-apply-update"[^>]*disabled/);
  h.cleanup();
});

test('75-settings-ui status=applied ignores same-daemon config/refresh reloads and converges only on real upgrade (Issue #17-C)', () => {
  // Case A: Semver upgrade 1.4.2 -> 1.4.3 waiting for restart; user toggles setting on old 1.4.2 daemon (bootSeq increments)
  const hSemver = createSettingsUiHarness({
    initialCache: {
      phase: 'applied',
      status: 'applied',
      currentVersion: '1.4.3',
      latestVersion: '1.4.3',
      appliedFromVersion: '1.4.2',
      appliedFromCoreHash: 'core-old',
      appliedFromDaemonBootId: 'boot-old',
      appliedFromPatchVersion: '1.4.2-stable-cfg1',
      appliedAtBootSeq: 2,
      appliedAt: Date.now() - 1000
    },
    existingBootSeq: 2
  });
  // Hot-reload still on old 1.4.2 daemon (bootSeq becomes 3, PATCH_VERSION changes cfg1 -> cfg2)
  hSemver.mount('1.4.2-stable-cfg2', { coreHash: 'core-old', daemonBootId: 'boot-old' });
  assert.equal(
    hSemver.sandbox.__ag_settings_update_cache.status,
    'applied',
    'Semver upgrade must NEVER converge while still running old 1.4.2 bundle'
  );
  assert.ok(
    Array.from(hSemver.activeTimers.values()).some((t) => t.ms >= 500 && t.ms <= 20000),
    'Re-mounting while still applied with appliedAt must re-arm reload timeout'
  );

  // Now real 1.4.3 daemon restarts & injects -> converges cleanly to up_to_date
  hSemver.mount('1.4.3-stable-new', { coreHash: 'core-new', daemonBootId: 'boot-new' });
  assert.equal(hSemver.sandbox.__ag_settings_update_cache.status, 'up_to_date');
  assert.equal(hSemver.sandbox.__ag_settings_update_cache.phase, 'done');
  assert.equal(hSemver.sandbox.__ag_settings_update_cache.currentVersion, '1.4.3');
  hSemver.cleanup();

  // Case B: Same-semver main_diff applied (1.4.2 -> 1.4.2); user toggles setting on SAME daemon (bootSeq increments, coreHash & daemonBootId unchanged)
  const hSameVer = createSettingsUiHarness({
    initialCache: {
      phase: 'applied',
      status: 'applied',
      currentVersion: '1.4.2',
      latestVersion: '1.4.2',
      appliedFromVersion: '1.4.2',
      appliedFromCoreHash: 'core-old',
      appliedFromDaemonBootId: 'boot-old',
      appliedFromPatchVersion: '1.4.2-stable-cfg1',
      appliedAtBootSeq: 2
    },
    existingBootSeq: 2
  });
  hSameVer.mount('1.4.2-stable-cfg2', { coreHash: 'core-old', daemonBootId: 'boot-old' });
  assert.equal(
    hSameVer.sandbox.__ag_settings_update_cache.status,
    'applied',
    'Same-semver applied state must NOT converge on same-daemon config toggle'
  );
  hSameVer.cleanup();
});

test('75-settings-ui converges daemon-only main_diff updates via coreHash or daemonBootId change (Issue #17-D)', () => {
  // Case A: Mid-updating daemon-only main_diff (same semver 1.4.2, new coreHash from manifest.json + new daemonBootId)
  const hUpdating = createSettingsUiHarness({
    initialCache: {
      phase: 'done',
      status: 'main_diff',
      currentVersion: '1.4.2',
      latestVersion: '1.4.2',
      canSyncMain: true,
      changedCount: 1,
      targetRef: 'main',
      cachedCoreHash: 'core-before',
      cachedDaemonBootId: 'boot-before',
      cachedPatchVersion: '1.4.2-stable-same'
    }
  });
  hUpdating.mount('1.4.2-stable-same', { coreHash: 'core-before', daemonBootId: 'boot-before' });
  hUpdating.clickInPane('#ag-s-apply-update');
  assert.equal(hUpdating.sandbox.__ag_settings_update_cache.phase, 'updating');

  // New daemon injects with updated manifest coreHash and new daemonBootId (even with same semver & patch version)
  hUpdating.mount('1.4.2-stable-same', { coreHash: 'core-after', daemonBootId: 'boot-after' });
  assert.equal(hUpdating.sandbox.__ag_settings_update_cache.status, 'up_to_date');
  assert.equal(hUpdating.sandbox.__ag_settings_update_cache.phase, 'done');
  assert.equal(hUpdating.sandbox.__ag_settings_update_cache.cachedCoreHash, 'core-after');
  assert.equal(hUpdating.sandbox.__ag_settings_update_cache.cachedDaemonBootId, 'boot-after');
  hUpdating.cleanup();

  // Case B: Mid-applied daemon-only main_diff (even if coreHash unchanged in sparse install, daemonBootId change converges)
  const hAppliedDaemonOnly = createSettingsUiHarness({
    initialCache: {
      phase: 'applied',
      status: 'applied',
      currentVersion: '1.4.2',
      latestVersion: '1.4.2',
      appliedFromVersion: '1.4.2',
      appliedFromCoreHash: 'core-sparse',
      appliedFromDaemonBootId: 'boot-before',
      appliedFromPatchVersion: '1.4.2-stable-same',
      appliedAtBootSeq: 2
    },
    existingBootSeq: 2
  });
  hAppliedDaemonOnly.mount('1.4.2-stable-same', { coreHash: 'core-sparse', daemonBootId: 'boot-after' });
  assert.equal(hAppliedDaemonOnly.sandbox.__ag_settings_update_cache.status, 'up_to_date');
  assert.equal(hAppliedDaemonOnly.sandbox.__ag_settings_update_cache.phase, 'done');
  hAppliedDaemonOnly.cleanup();
});

test('75-settings-ui never leaves empty status=error when hot-reloading mid-recheck and aligns apply timeout + Zh/En quota labels (Issue #17-E & P1)', async () => {
  // Case A: Starting re-check from prior status=error resets status to idle; hot-reload mid-checking never renders empty error
  const hRecheck = createSettingsUiHarness({
    initialCache: {
      phase: 'done',
      status: 'error',
      currentVersion: '1.4.2',
      error: 'Network error',
      cachedCoreHash: 'core-1',
      cachedDaemonBootId: 'boot-1',
      cachedPatchVersion: '1.4.2-stable-cfg1'
    }
  });
  hRecheck.mount('1.4.2-stable-cfg1', { coreHash: 'core-1', daemonBootId: 'boot-1', modules: { i18n: true } });
  // Also verify Zh bilingual symmetry for Model Quota labels
  assert.match(hRecheck.getPaneHtml(), /模型额度（状态栏面板）/);
  assert.match(hRecheck.getPaneHtml(), /模型额度（侧边栏）/);

  hRecheck.clickInPane('#ag-s-check-update');
  assert.equal(hRecheck.sandbox.__ag_settings_update_cache.phase, 'checking');
  assert.equal(hRecheck.sandbox.__ag_settings_update_cache.status, 'idle');

  // Hot-reload mid-recheck (same coreHash & daemonBootId)
  hRecheck.mount('1.4.2-stable-cfg2', { coreHash: 'core-1', daemonBootId: 'boot-1', modules: { i18n: true } });
  assert.equal(hRecheck.sandbox.__ag_settings_update_cache.phase, 'idle');
  assert.equal(hRecheck.sandbox.__ag_settings_update_cache.status, 'idle');
  assert.doesNotMatch(hRecheck.getPaneHtml(), /检查失败/);
  hRecheck.cleanup();

  // Case B: Sanitizer also recovers pre-existing corrupted { phase: 'checking', status: 'error', error: '' }
  const hCorrupt = createSettingsUiHarness({
    initialCache: {
      phase: 'checking',
      status: 'error',
      currentVersion: '1.4.2',
      error: '',
      cachedCoreHash: 'core-1',
      cachedDaemonBootId: 'boot-1',
      cachedPatchVersion: '1.4.2-stable-cfg1'
    }
  });
  hCorrupt.mount('1.4.2-stable-cfg1', { coreHash: 'core-1', daemonBootId: 'boot-1' });
  assert.equal(hCorrupt.sandbox.__ag_settings_update_cache.phase, 'idle');
  assert.equal(hCorrupt.sandbox.__ag_settings_update_cache.status, 'idle');
  // En bilingual symmetry check
  assert.match(hCorrupt.getPaneHtml(), /Model Quota \(Panel\)/);
  assert.match(hCorrupt.getPaneHtml(), /Model Quota \(Sidebar\)/);
  hCorrupt.cleanup();

  // Case C: Apply timeout timer is 20000ms (aligned above backend 18000ms lock release)
  const hTimeout = createSettingsUiHarness({
    initialCache: {
      phase: 'done',
      status: 'update_available',
      currentVersion: '1.4.2',
      latestVersion: '1.4.3',
      updateAvailable: true,
      targetRef: 'v1.4.3',
      cachedCoreHash: 'core-1',
      cachedDaemonBootId: 'boot-1',
      cachedPatchVersion: '1.4.2-stable-cfg1'
    }
  });
  hTimeout.mount('1.4.2-stable-cfg1', { coreHash: 'core-1', daemonBootId: 'boot-1' });
  hTimeout.clickInPane('#ag-s-apply-update');
  const applyCall = hTimeout.bindingCalls.find((c) => c.name === '__agApplyPluginUpdate');
  assert.ok(applyCall);
  hTimeout.sandbox.__ag_on_settings_state(applyCall.payload.reqId, { ok: true, version: '1.4.3', restarting: true });
  await Promise.resolve();
  assert.equal(hTimeout.sandbox.__ag_settings_update_cache.status, 'applied');
  assert.equal(hTimeout.sandbox.__ag_settings_update_cache.appliedFromCoreHash, 'core-1');
  assert.equal(hTimeout.sandbox.__ag_settings_update_cache.appliedFromDaemonBootId, 'boot-1');
  assert.equal(hTimeout.sandbox.__ag_settings_update_cache.appliedFromVersion, '1.4.2');
  assert.ok(
    Array.from(hTimeout.activeTimers.values()).some((t) => t.ms === 20000),
    'Frontend apply reload timeout must be 20000ms to outlast backend 18000ms lock release'
  );
  hTimeout.cleanup();
});

test('75-settings-ui groups settings by domain and hides dependent sub-options for partial-enablement users', () => {
  // Partial user: only theme OFF + i18n ON + usageAnalytics ON, metrics OFF, quotaSidebar OFF
  const h = createSettingsUiHarness();
  h.mount('1.4.5-stable-partial', {
    coreHash: 'core-1',
    daemonBootId: 'boot-1',
    modules: {
      theme: false,
      i18n: true,
      metrics: false,
      quota: true,
      quotaSidebar: false,
      usageAnalytics: true,
      activityView: false,
      promptSuggestions: false,
      sshRemote: false
    }
  });
  const html = h.getPaneHtml();
  const secPos = (title) => html.indexOf('<span class="ag-s-section-title">' + title + '</span>');
  for (const heading of ['外观与语言', '额度与用量分析', '实时状态栏与统计', '效率增强', '版本与更新']) {
    assert.ok(secPos(heading) > 0, 'Settings renders domain section: ' + heading);
  }
  assert.ok(secPos('外观与语言') < secPos('额度与用量分析'));
  assert.ok(secPos('额度与用量分析') < secPos('实时状态栏与统计'));
  assert.ok(secPos('实时状态栏与统计') < secPos('效率增强'));
  assert.ok(secPos('效率增强') < secPos('版本与更新'));
  assert.match(html, /跟随 IDE 默认/, 'Font default label reflects theme:false');
  assert.match(html, /开启后可配置密度、面板额度与 SSH/, 'Metrics OFF shows collapsed hint');
  assert.match(html, /id="ag-s-sw-metrics"[\s\S]*?<div class="ag-s-sublist" hidden>/, 'Metrics dependent sub-options stay hidden when metrics is OFF');
  assert.match(html, /id="ag-s-fonts-toggle"[^>]*aria-expanded="false"/, 'Typography panel starts collapsed');
  h.clickInPane('#ag-s-fonts-toggle');
  assert.match(h.getPaneHtml(), /id="ag-s-fonts-toggle"[^>]*aria-expanded="true"/, 'Clicking toggle expands typography panel');
  h.cleanup();
});

test('75-settings-ui shows missing agy CLI pill when OFF and platform install notice with copy, docs link & re-detect when ON', async () => {
  const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

  // 1. macOS + ZH UI: switch OFF + available:false -> missing pill, banner hidden
  const hZh = createSettingsUiHarness();
  const copied = [];
  hZh.sandbox.navigator.clipboard = {
    writeText: async (txt) => {
      copied.push(txt);
    }
  };
  hZh.mount('1.5.3-stable-agy-zh', {
    platform: 'darwin',
    modules: { i18n: true, promptSuggestions: false }
  });
  const initReq = hZh.bindingCalls.find((c) => c.name === '__agGetSettingsState');
  assert.ok(initReq);
  hZh.sandbox.__ag_on_settings_state(initReq.payload.reqId, {
    ok: true,
    config: { modules: { i18n: true, promptSuggestions: false } },
    agyStatus: { available: false, running: false, starting: false, ready: false, warmed: false, activeModel: '' }
  });
  await flushMicrotasks();
  let html = hZh.getPaneHtml();
  assert.match(html, /class="ag-s-worker-pill" data-status="missing">[\s\S]*?未检测到 agy/);
  assert.doesNotMatch(html, /id="ag-s-agy-missing-banner"/, 'Install notice stays collapsed while promptSuggestions is OFF');
  assert.doesNotMatch(html, /id="ag-s-sw-suggest"[^>]*disabled/, 'Switch must remain toggleable even when agy is missing');

  // 2. Toggle switch ON + available:false -> expanded install banner with macOS/Linux command, copy, docs link & re-detect
  hZh.bindingCalls.length = 0;
  hZh.clickInPane('#ag-s-manual-refresh');
  const onReq = hZh.bindingCalls.find((c) => c.name === '__agGetSettingsState');
  assert.ok(onReq);
  hZh.sandbox.__ag_on_settings_state(onReq.payload.reqId, {
    ok: true,
    config: { modules: { i18n: true, promptSuggestions: true } },
    agyStatus: { available: false, running: false, starting: false, ready: false, warmed: false, activeModel: '' }
  });
  await flushMicrotasks();
  html = hZh.getPaneHtml();
  assert.match(html, /id="ag-s-agy-missing-banner"/);
  assert.ok(html.includes('curl -fsSL https://antigravity.google/cli/install.sh | bash'));
  assert.ok(html.includes('AGY_BIN'));
  assert.ok(html.includes('data-ext-link="agyDocs"'));
  assert.ok(html.includes('https://antigravity.google/docs/getting-started'));

  // Copy command button writes exact command and arms 1600ms reset timer
  hZh.clickInPane('#ag-s-copy-agy-cmd');
  await flushMicrotasks();
  assert.deepEqual(copied, ['curl -fsSL https://antigravity.google/cli/install.sh | bash']);
  assert.ok(
    Array.from(hZh.activeTimers.values()).some((t) => t.ms === 1600),
    'Copy feedback should arm a 1600ms reset timer'
  );

  // Docs link routes through allowlisted __agOpenExternalUrl binding
  const pane = hZh.sandbox.document.getElementById('ag-settings-pane');
  pane.dispatch('click', {
    preventDefault() {},
    stopPropagation() {},
    detail: 1,
    target: {
      closest: (sel) => (sel === 'a[data-ext-link]' ? { getAttribute: (k) => (k === 'data-ext-link' ? 'agyDocs' : null) } : null)
    }
  });
  const extCall = hZh.bindingCalls.find((c) => c.name === '__agOpenExternalUrl');
  assert.deepEqual(extCall?.payload, { key: 'agyDocs' });

  // Re-detect sends { includeModels: true, refreshModels: true } and clears banner when available becomes true
  hZh.bindingCalls.length = 0;
  hZh.clickInPane('#ag-s-recheck-agy');
  const recheckCall = hZh.bindingCalls.find((c) => c.name === '__agGetSettingsState');
  assert.equal(recheckCall?.payload?.includeModels, true);
  assert.equal(recheckCall?.payload?.refreshModels, true);
  hZh.sandbox.__ag_on_settings_state(recheckCall.payload.reqId, {
    ok: true,
    config: { modules: { i18n: true, promptSuggestions: true } },
    agyStatus: { available: true, running: true, starting: false, ready: false, warmed: false, activeModel: '' }
  });
  await flushMicrotasks();
  html = hZh.getPaneHtml();
  assert.doesNotMatch(html, /id="ag-s-agy-missing-banner"/, 'Banner must vanish once agy is detected');
  assert.match(html, /class="ag-s-worker-pill" data-status="warming">[\s\S]*?预热中…/);

  // Cleanup cancels copy feedback timer without leaks
  hZh.cleanup();
  assert.ok(
    hZh.clearedTimers.some((t) => t.ms === 1600),
    'cleanup must clear pending agyCopyTimer'
  );

  // 3. Windows + EN UI: renders PowerShell install command and English copy
  const hWin = createSettingsUiHarness();
  hWin.mount('1.5.3-stable-agy-win', {
    platform: 'win32',
    modules: { i18n: false, promptSuggestions: true }
  });
  const winReq = hWin.bindingCalls.find((c) => c.name === '__agGetSettingsState');
  hWin.sandbox.__ag_on_settings_state(winReq.payload.reqId, {
    ok: true,
    config: { modules: { i18n: false, promptSuggestions: true } },
    agyStatus: { available: false, running: false, starting: false, ready: false, warmed: false, activeModel: '' }
  });
  await flushMicrotasks();
  const winHtml = hWin.getPaneHtml();
  assert.match(winHtml, /id="ag-s-agy-missing-banner"/);
  assert.ok(winHtml.includes('irm https://antigravity.google/cli/install.ps1 | iex'));
  assert.ok(winHtml.includes('Requires Antigravity CLI'));
  assert.ok(winHtml.includes('Re-detect'));
  assert.ok(winHtml.includes('Install docs'));
  hWin.cleanup();
});

test('parseAgyModelsOutput prefers Gemini 4 Hydrogen as recommended and 75-settings-ui renders actionable error banner for invalid_model/auth', async () => {
  const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));
  const raw238 = [
    'gemini-4-neon-low              Gemini 4 Neon (Low)',
    'gemini-4-neon-high             Gemini 4 Neon (High)',
    'gemini-4-carbon-low            Gemini 4 Carbon (Low)',
    'gemini-4-hydrogen-high         Gemini 4 Hydrogen (High)',
    'gemini-4-hydrogen-low          Gemini 4 Hydrogen (Low)',
    'gemini-3.8-flash-low           Gemini 3.8 Flash (Low)'
  ].join('\n');
  const fams = parseAgyModelsOutput(raw238);
  assert.equal(fams[0].name, 'Gemini 4 Hydrogen');
  assert.equal(fams[0].recommended, true);
  assert.equal(fams[0].defaultEffort, 'Low');
  assert.equal(fams.find((f) => f.key === 'gemini-3.8-flash')?.recommended, false);

  const h = createSettingsUiHarness();
  let intervalCalls = 0;
  h.sandbox.setInterval = () => {
    intervalCalls += 1;
    return intervalCalls;
  };
  h.mount('1.5.4-stable-agy-err', {
    platform: 'darwin',
    modules: { i18n: true, promptSuggestions: true }
  });
  const initReq = h.bindingCalls.find((c) => c.name === '__agGetSettingsState');
  intervalCalls = 0;
  h.sandbox.__ag_on_settings_state(initReq.payload.reqId, {
    ok: true,
    config: {
      promptSuggestionModel: 'gemini-3.8-flash-low',
      modules: { i18n: true, promptSuggestions: true }
    },
    agyStatus: {
      available: true,
      running: false,
      starting: false,
      ready: false,
      warmed: false,
      activeModel: 'gemini-3.8-flash-low',
      errorCode: 'invalid_model',
      lastError: 'invalid model selection: model gemini-3.8-flash-low is not recognized'
    }
  });
  await flushMicrotasks();
  const html = h.getPaneHtml();
  assert.match(html, /class="ag-s-worker-pill" data-status="error">[\s\S]*?模型不可用/);
  assert.match(html, /id="ag-s-agy-error-banner"/);
  assert.ok(html.includes('gemini-3.8-flash-low'));
  assert.ok(html.includes('刷新模型'));
  assert.match(html, /class="ag-s-subrow ag-s-subrow-model"><div class="ag-s-row-info"><div class="ag-s-sub-label">预测模型/);
  assert.equal(intervalCalls, 0, 'Status polling must pause while worker is halted on invalid_model');

  // Clicking #ag-s-retry-agy on invalid_model requests fresh models & worker retry
  h.bindingCalls.length = 0;
  h.clickInPane('#ag-s-retry-agy');
  const retryCall = h.bindingCalls.find((c) => c.name === '__agGetSettingsState');
  assert.equal(retryCall?.payload?.includeModels, true);
  assert.equal(retryCall?.payload?.refreshModels, true);

  // Transient worker_error keeps polling active and retries WITHOUT blocking on agy models
  intervalCalls = 0;
  h.sandbox.__ag_on_settings_state(retryCall.payload.reqId, {
    ok: true,
    config: {
      promptSuggestionModel: 'gemini-4-hydrogen-low',
      modules: { i18n: true, promptSuggestions: true }
    },
    agyStatus: {
      available: true,
      running: false,
      starting: false,
      ready: false,
      warmed: false,
      activeModel: 'gemini-4-hydrogen-low',
      errorCode: 'worker_error',
      lastError: 'Eligibility check failed: EOF'
    }
  });
  await flushMicrotasks();
  assert.ok(intervalCalls > 0, 'Transient worker_error must keep polling so auto-recovery updates the panel');
  h.bindingCalls.length = 0;
  h.clickInPane('#ag-s-retry-agy');
  const fastRetry = h.bindingCalls.find((c) => c.name === '__agGetSettingsState');
  assert.equal(fastRetry?.payload?.includeModels, false, 'Transient worker_error retry should skip slow agy models fetch');
  assert.equal(fastRetry?.payload?.refreshModels, true);
  h.cleanup();
});

test('75-settings-ui renders neutral standby pill without polling when worker sleeps lazily, and shows transparent quota/sleep copy', async () => {
  const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

  // 1. ZH UI: enabled + available + idle worker -> neutral standby pill, zero 1.5s polling
  const hZh = createSettingsUiHarness();
  let zhIntervals = 0;
  let zhCleared = 0;
  hZh.sandbox.setInterval = () => {
    zhIntervals += 1;
    return zhIntervals;
  };
  hZh.sandbox.clearInterval = () => {
    zhCleared += 1;
  };
  hZh.mount('1.5.5-stable-standby-zh', {
    platform: 'darwin',
    modules: { i18n: true, promptSuggestions: true }
  });
  const initZh = hZh.bindingCalls.find((c) => c.name === '__agGetSettingsState');
  assert.ok(initZh);
  zhIntervals = 0;
  hZh.sandbox.__ag_on_settings_state(initZh.payload.reqId, {
    ok: true,
    config: { modules: { i18n: true, promptSuggestions: true } },
    agyStatus: {
      available: true,
      enabled: true,
      running: false,
      starting: false,
      standby: true,
      ready: false,
      warmed: false,
      activeModel: ''
    }
  });
  await flushMicrotasks();
  let html = hZh.getPaneHtml();
  assert.match(html, /class="ag-s-worker-pill" data-status="standby">[\s\S]*?按需待命/);
  assert.doesNotMatch(html, /预热中…/);
  assert.ok(html.includes('复用当前账号额度'), 'ZH subtitle should disclose account quota reuse');
  assert.ok(html.includes('按需启动'), 'ZH subtitle should disclose lazy start');
  assert.ok(html.includes('闲置 12 分钟自动休眠'), 'ZH subtitle should disclose 12-min idle sleep');
  assert.equal(zhIntervals, 0, 'Must NOT keep 1.5s status polling running while in standby');

  // Actively warming (`starting: true`) resumes warming pill + 1.5s polling
  hZh.bindingCalls.length = 0;
  hZh.clickInPane('#ag-s-refresh-models');
  const warmReq = hZh.bindingCalls.find((c) => c.name === '__agGetSettingsState');
  hZh.sandbox.__ag_on_settings_state(warmReq.payload.reqId, {
    ok: true,
    config: { modules: { i18n: true, promptSuggestions: true } },
    agyStatus: { available: true, running: false, starting: true, standby: false, ready: false, warmed: false, activeModel: '' }
  });
  await flushMicrotasks();
  assert.match(hZh.getPaneHtml(), /class="ag-s-worker-pill" data-status="warming">[\s\S]*?预热中…/);
  assert.equal(zhIntervals, 1, 'Warming state must poll status every 1.5s');

  // Transition to warmed stops polling and renders green ready pill
  hZh.bindingCalls.length = 0;
  hZh.clickInPane('#ag-s-refresh-models');
  const readyReq = hZh.bindingCalls.find((c) => c.name === '__agGetSettingsState');
  const prevCleared = zhCleared;
  hZh.sandbox.__ag_on_settings_state(readyReq.payload.reqId, {
    ok: true,
    config: { modules: { i18n: true, promptSuggestions: true } },
    agyStatus: { available: true, running: true, starting: false, standby: false, ready: true, warmed: true, activeModel: 'gemini-4-hydrogen-low' }
  });
  await flushMicrotasks();
  assert.match(hZh.getPaneHtml(), /class="ag-s-worker-pill" data-status="ready">[\s\S]*?agy 就绪/);
  assert.ok(zhCleared > prevCleared, 'Ready state must clear active status poller');
  assert.equal(zhIntervals, 1, 'Ready state must not re-arm status poller');
  hZh.cleanup();

  // 2. EN UI: standby pill + transparent English copy + optimistic toggle stays in standby without polling
  const hEn = createSettingsUiHarness();
  let enIntervals = 0;
  hEn.sandbox.setInterval = () => {
    enIntervals += 1;
    return enIntervals;
  };
  hEn.mount('1.5.5-stable-standby-en', {
    platform: 'darwin',
    modules: { i18n: false, promptSuggestions: false }
  });
  const initEn = hEn.bindingCalls.find((c) => c.name === '__agGetSettingsState');
  hEn.sandbox.__ag_on_settings_state(initEn.payload.reqId, {
    ok: true,
    config: { modules: { i18n: false, promptSuggestions: false } },
    agyStatus: { available: true, running: false, starting: false, standby: false, ready: false, warmed: false, activeModel: '' }
  });
  await flushMicrotasks();
  assert.match(hEn.getPaneHtml(), /class="ag-s-worker-pill" data-status="idle">[\s\S]*?Stopped/);

  enIntervals = 0;
  hEn.bindingCalls.length = 0;
  hEn.sandbox.__agUpdateSettings = (raw) => {
    hEn.bindingCalls.push({ name: '__agUpdateSettings', payload: JSON.parse(raw) });
  };
  const pane = hEn.sandbox.document.getElementById('ag-settings-pane');
  const mockSwitch = {
    checked: true,
    getAttribute: (k) => (k === 'data-bind-mod' ? 'promptSuggestions' : null)
  };
  pane.dispatch('change', {
    target: {
      closest: (sel) => (sel === 'input.ag-s-switch[data-bind-mod]' ? mockSwitch : null)
    }
  });
  const updCall = hEn.bindingCalls.find((c) => c.name === '__agUpdateSettings');
  assert.deepEqual(updCall?.payload?.patch, { modules: { promptSuggestions: true } });
  html = hEn.getPaneHtml();
  assert.match(html, /class="ag-s-worker-pill" data-status="standby">[\s\S]*?Standby/);
  assert.ok(html.includes('current account quota'), 'EN subtitle should disclose account quota reuse');
  assert.ok(html.includes('on demand'), 'EN subtitle should disclose lazy start');
  assert.ok(html.includes('12 min idle'), 'EN subtitle should disclose 12-min idle sleep');
  assert.equal(enIntervals, 0, 'Optimistic toggle ON must stay in standby without starting polling');
  hEn.cleanup();
});

test('00-head.js enabled:false sets exact PATCH_VERSION (no -disabled loop) and clears __ag_on_route_change (Global-A)', () => {
  const code = ['00-head.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', f), 'utf8'))
    .join('\n');

  const headEl = { appendChild() {} };
  const fakeDoc = {
    head: headEl,
    body: {
      classList: { contains: () => false },
      style: { removeProperty() {} },
      querySelectorAll: () => []
    },
    hidden: false,
    documentElement: {
      style: { removeProperty() {} },
      setAttribute() {},
      getAttribute: () => null,
      removeAttribute() {}
    },
    getElementById: () => null,
    createElement: () => ({ style: {}, setAttribute() {}, removeAttribute() {}, remove() {} }),
    getElementsByTagName: (t) => (t === 'head' ? [headEl] : []),
    querySelector: () => null,
    querySelectorAll: () => [],
    createTreeWalker: () => ({ nextNode: () => false }),
    addEventListener() {},
    removeEventListener() {}
  };

  const sandbox = {
    location: { pathname: '/', href: 'http://127.0.0.1/', search: '' },
    navigator: { platform: 'MacIntel', onLine: true },
    history: { pushState() {}, replaceState() {} },
    document: fakeDoc,
    NodeFilter: { SHOW_TEXT: 4 },
    addEventListener() {},
    removeEventListener() {},
    clearInterval() {},
    __ag_on_route_change: () => 'stale-handler',
    __AG_BOOT_PAYLOAD__: {
      version: '1.4.2-stable-disabledhash',
      coreHash: 'core12345678',
      daemonBootId: 'boot-1',
      platform: 'darwin',
      enabled: false,
      cssText: '',
      customCss: '',
      themeVars: {},
      i18nDict: {},
      modules: {},
      selectors: {},
      userConfig: { enabled: false },
      customJs: ''
    }
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${code}`, sandbox);

  assert.equal(
    sandbox.__ag_patch_version,
    '1.4.2-stable-disabledhash',
    'Disabled teardown must set window.__ag_patch_version === PATCH_VERSION so cdp-bridge heartbeat converges without re-injection loop'
  );
  assert.equal(sandbox.__ag_on_route_change, null, 'Disabled teardown must clear window.__ag_on_route_change');
  assert.equal(sandbox.__ag_body_ready, false);

  // Verify cdp-bridge heartbeat check expression evaluates to true when enabled:false
  const cachedPatchVersion = '1.4.2-stable-disabledhash';
  const activeEnabled = false;
  const hbExpr =
    '((window.__ag_last_daemon_hb = Date.now()), window.__ag_refresh_wait_ui && window.__ag_refresh_wait_ui(), window.__ag_patch_version === ' +
    JSON.stringify(cachedPatchVersion) +
    ' && (' +
    JSON.stringify(!activeEnabled) +
    ' || (window.__ag_body_ready === true && !!document.getElementById("ag-codex-theme"))))';
  assert.equal(vm.runInContext(hbExpr, sandbox), true, 'Heartbeat check must return true once disabled teardown ran');
});

test('cdp-bridge.mjs __agRequestPromptSuggestion forwards suggestWithMeta completed flag and replies on guard reject (Issue #16-B)', async () => {
  const OrigWebSocket = globalThis.WebSocket;
  const deliveredPayloads = [];
  let activeMockWs = null;

  class MockWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = MockWebSocket.OPEN;
      this._listeners = new Map();
      activeMockWs = this;
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    _emit(type, ev) {
      for (const fn of (this._listeners.get(type) || []).slice()) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'Runtime.evaluate' && typeof msg.params?.expression === 'string') {
        const m = msg.params.expression.match(/window\.__ag_on_prompt_suggestion\(([^,]+),\s*(\{[\s\S]*\})\)/);
        if (m) {
          deliveredPayloads.push({ reqId: JSON.parse(m[1]), payload: JSON.parse(m[2]) });
        }
        if (msg.params.expression.includes('const isHost = Boolean(')) {
          queueMicrotask(() =>
            this._emit('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: true } } }) })
          );
          return;
        }
      }
      queueMicrotask(() => this._emit('message', { data: JSON.stringify({ id: msg.id, result: {} }) }));
    }
    close() {
      this.readyState = MockWebSocket.CLOSED;
      this._emit('close', {});
    }
  }

  let serverPort = 0;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify([
        {
          id: 'target-1',
          type: 'page',
          title: 'Antigravity',
          url: 'http://127.0.0.1/c/11111111-1111-1111-1111-111111111111',
          webSocketDebuggerUrl: `ws://127.0.0.1:${serverPort}/devtools/page/target-1`
        }
      ])
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  serverPort = server.address().port;

  let promptSuggestionsEnabled = true;
  let suggestImpl = {
    suggestWithMeta: async () => ({ completed: false, suggestion: '' })
  };
  const promptSuggesterObj = {
    suggestWithMeta: (args) => suggestImpl.suggestWithMeta(args),
    suggest: (args) => suggestImpl.suggest(args),
    syncState: () => {},
    stop: () => {}
  };
  const bundleCtrl = {
    rebuildBundleIfNeeded: () => false,
    getState: () => ({
      activeConfig: {
        enabled: true,
        modules: { metrics: false, promptSuggestions: promptSuggestionsEnabled, sshRemote: false },
        allowedOrigins: ['http://127.0.0.1'],
        endpoints: [
          { channel: 'stable', portFile: '', fallbackPort: serverPort, channelInstalled: true, conversationsDir: '' }
        ]
      },
      cachedInjectScript: 'void 0;',
      cachedPatchVersion: '1.4.2-test'
    })
  };

  globalThis.WebSocket = MockWebSocket;

  const mgr = createCdpManager({
    bundleCtrl,
    metricsReader: { parseConversationMetrics: () => null },
    promptSuggester: promptSuggesterObj,
    hasSqlite: () => false,
    runOnce: true
  });

  try {
    await mgr.sync();
    assert.ok(activeMockWs, 'MockWebSocket should be attached');

    const fireBinding = (reqId) => {
      activeMockWs._emit('message', {
        data: JSON.stringify({
          method: 'Runtime.bindingCalled',
          params: {
            name: '__agRequestPromptSuggestion',
            payload: JSON.stringify({
              reqId,
              fingerprint: 'fp-1',
              conversationId: '11111111-1111-1111-1111-111111111111',
              lastUser: 'hi',
              lastAssistant: 'hello'
            })
          }
        })
      });
    };

    // 1. suggestWithMeta returns completed: false
    fireBinding('req-incomplete');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(deliveredPayloads.at(-1), {
      reqId: 'req-incomplete',
      payload: { ok: true, completed: false, suggestion: '' }
    });

    // 2. suggestWithMeta returns completed: true with suggestion
    suggestImpl = { suggestWithMeta: async () => ({ completed: true, suggestion: 'Run the test suite' }) };
    fireBinding('req-complete');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(deliveredPayloads.at(-1), {
      reqId: 'req-complete',
      payload: { ok: true, completed: true, suggestion: 'Run the test suite' }
    });

    // 3. suggestWithMeta throws -> ok: false, completed: false
    suggestImpl = {
      suggestWithMeta: async () => {
        throw new Error('worker crashed');
      }
    };
    fireBinding('req-error');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(deliveredPayloads.at(-1), {
      reqId: 'req-error',
      payload: { ok: false, completed: false, suggestion: '', error: 'worker crashed' }
    });

    // 4. Fallback to legacy suggest() when suggestWithMeta is absent -> completed: true
    delete promptSuggesterObj.suggestWithMeta;
    suggestImpl = { suggest: async () => 'Legacy suggestion' };
    fireBinding('req-legacy');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(deliveredPayloads.at(-1), {
      reqId: 'req-legacy',
      payload: { ok: true, completed: true, suggestion: 'Legacy suggestion' }
    });

    // 5. Guard rejection (promptSuggestions disabled) while WS open & reqId present -> immediate negative reply
    promptSuggestionsEnabled = false;
    fireBinding('req-guard-reject');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(deliveredPayloads.at(-1), {
      reqId: 'req-guard-reject',
      payload: { ok: false, completed: false, suggestion: '' }
    });
  } finally {
    mgr.closeAll();
    globalThis.WebSocket = OrigWebSocket;
    await new Promise((resolve) => server.close(resolve));
  }
});
