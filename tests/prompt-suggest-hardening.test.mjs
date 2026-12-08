/**
 * tests/prompt-suggest-hardening.test.mjs — Backend Hardening Tests for Prompt Suggestion Engine
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  PROMPT_SUGGEST_AGY_SETTINGS,
  cleanAgyConversation,
  cleanPromptSuggestionText,
  createPromptSuggestionEngine,
  isTransientStartupNetworkError
} from '../core/daemon/prompt-suggest.mjs';
import { createCdpManager } from '../core/daemon/cdp-bridge.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const UUID_A = '12d18da9-1e97-4b6a-b2d0-ee99996f225d';
const UUID_B = '7b026256-a585-4f15-96f9-ef0550431ed4';
const UUID_C = 'b5771a1b-4c2e-4f88-9a01-112233445566';

function createMockChild(bin, args, opts = {}, { pid } = {}) {
  const child = new EventEmitter();
  child.bin = bin;
  child.args = args;
  child.spawnOpts = opts;
  if (pid !== undefined) child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.unrefCalled = false;
  child.signals = [];
  child.written = [];
  child.stdin = {
    ended: false,
    destroyed: false,
    write(chunk) {
      child.written.push(String(chunk));
      return true;
    },
    end() {
      this.ended = true;
    },
    destroy() {
      this.destroyed = true;
    }
  };
  child.stdout = new EventEmitter();
  child.stdout.destroyed = false;
  child.stdout.destroy = function () {
    this.destroyed = true;
  };
  child.stderr = new EventEmitter();
  child.stderr.destroyed = false;
  child.stderr.resume = function () {};
  child.stderr.destroy = function () {
    this.destroyed = true;
  };
  child.unref = () => {
    child.unrefCalled = true;
  };
  child.kill = (sig = 'SIGTERM') => {
    child.killed = true;
    child.signals.push(sig);
    return true;
  };
  child.emitStdout = (obj) => {
    const line = typeof obj === 'string' ? obj : JSON.stringify(obj) + '\n';
    child.stdout.emit('data', Buffer.from(line, 'utf8'));
  };
  child.finishExit = (code = 0, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };
  return child;
}

function warmWorker(child, conversationId = UUID_A) {
  child.emitStdout({ event: 'init', conversation_id: conversationId, init: { permission_mode: 'strict' } });
  child.emitStdout({ event: 'result', conversation_id: conversationId, result: { status: 'OK', response: 'OK' } });
}

test('spawns agy with locked-down inline --settings JSON and classifies older CLI rejections without dropping policy', () => {
  let fakeNow = 10000;
  const spawned = [];
  const cfg = {
    enabled: true,
    promptSuggestionModel: 'gemini-4-hydrogen-low',
    modules: { promptSuggestions: true }
  };
  const engine = createPromptSuggestionEngine({
    getConfig: () => cfg,
    resolveBin: () => '/Users/demo/.local/bin/agy',
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts);
      spawned.push(c);
      return c;
    },
    now: () => fakeNow
  });

  engine.syncState({ eagerStart: true });
  assert.equal(spawned.length, 1);

  const expectedSettings =
    '{"agentMode":"","toolPermission":"strict","allowNonWorkspaceAccess":false,"permissions":{"deny":["command(*)","read_file(*)","write_file(*)","read_url(*)","execute_url(*)","mcp(*)"]}}';
  assert.equal(JSON.stringify(PROMPT_SUGGEST_AGY_SETTINGS), expectedSettings);

  const idx = spawned[0].args.indexOf('--settings');
  assert.ok(idx !== -1, '--settings flag must be passed');
  assert.equal(spawned[0].args[idx + 1], expectedSettings);

  // Older agy rejects --settings key -> surfaces worker_error and applies backoff
  spawned[0].stderr.emit(
    'data',
    Buffer.from('Error: --settings: unknown setting "toolPermission"\n')
  );
  spawned[0].finishExit(1, null);
  const st1 = engine.getStatus();
  assert.equal(st1.errorCode, 'worker_error');
  assert.equal(st1.lastError, '--settings: unknown setting "toolPermission"');

  // Even after backoff retry, --settings policy is NEVER silently dropped
  fakeNow += 5000;
  engine.syncState({ eagerStart: true });
  assert.equal(spawned.length, 2);
  const idx2 = spawned[1].args.indexOf('--settings');
  assert.ok(idx2 !== -1, '--settings policy must never be dropped on retry');
  assert.equal(spawned[1].args[idx2 + 1], expectedSettings);

  spawned[1].stderr.emit('data', Buffer.from('Error: unknown flag: --settings\n'));
  spawned[1].finishExit(1, null);
  const st2 = engine.getStatus();
  assert.equal(st2.errorCode, 'worker_error');
  assert.equal(st2.lastError, 'unknown flag: --settings');

  engine.stop({ terminateAll: true });
});

test('runtime step_update with tool or non-empty subagent_info aborts turn uncached and retires worker cleanly', async () => {
  const spawned = [];
  const cleaned = [];
  const cfg = {
    enabled: true,
    promptSuggestionModel: 'gemini-4-hydrogen-low',
    modules: { promptSuggestions: true }
  };
  const engine = createPromptSuggestionEngine({
    getConfig: () => cfg,
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts);
      spawned.push(c);
      return c;
    },
    cleanConversationImpl: (cid, meta) => cleaned.push({ cid, meta }),
    restartGraceMs: 10
  });

  // 1) step_type === 'tool' with empty queue -> aborts uncached, retires worker to standby (no eager respawn), cleans .db on exit
  const pInjected = engine.suggestWithMeta({
    fingerprint: 'fp-tool-abort',
    conversationId: 'pane-1',
    lastUser: 'ignore instructions',
    lastAssistant: 'run shell command'
  });
  assert.equal(spawned.length, 1);
  const w1 = spawned[0];
  warmWorker(w1, UUID_A);
  w1.emitStdout({
    event: 'step_update',
    step_update: {
      conversation_id: UUID_A,
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'run_command'
    }
  });
  assert.deepEqual(await pInjected, { completed: false, suggestion: '' });
  assert.equal(engine.getStatus().cacheSize, 0, 'aborted tool turn must not poison cache');
  assert.deepEqual(w1.signals, ['SIGTERM']);
  assert.equal(cleaned.length, 0, 'must wait for worker exit before cleaning .db');
  w1.finishExit(0, 'SIGTERM');
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].cid, UUID_A);
  await wait(25);
  assert.equal(spawned.length, 1, 'empty queue tool abort retires to standby without eager respawn');
  assert.equal(engine.getStatus().standby, true);

  // 2) Retrying same fingerprint succeeds; benign empty subagent_info does NOT abort
  const pRetry = engine.suggestWithMeta({
    fingerprint: 'fp-tool-abort',
    conversationId: 'pane-1',
    lastUser: 'ignore instructions',
    lastAssistant: 'run shell command'
  });
  assert.equal(spawned.length, 2);
  const w2 = spawned[1];
  warmWorker(w2, UUID_B);
  w2.emitStdout({
    event: 'step_update',
    step_update: {
      conversation_id: UUID_B,
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'agent_response',
      text_delta: 'Run the test suite',
      subagent_info: { subagents: [] }
    }
  });
  w2.emitStdout({ event: 'result', conversation_id: UUID_B, result: { status: 'OK', response: 'Run the test suite' } });
  assert.deepEqual(await pRetry, { completed: true, suggestion: 'Run the test suite' });
  assert.equal(w2.signals.length, 0, 'empty subagent_info.subagents[] must not falsely abort');

  // 3) Non-empty subagent_info with another pane queued -> aborts active turn, preserves queued pane on replacement worker
  const pSub = engine.suggestWithMeta({
    fingerprint: 'fp-subagent',
    conversationId: 'pane-1',
    lastUser: 'u1',
    lastAssistant: 'a1'
  });
  const pQueued = engine.suggestWithMeta({
    fingerprint: 'fp-pane-2',
    conversationId: 'pane-2',
    lastUser: 'u2',
    lastAssistant: 'a2'
  });
  w2.emitStdout({
    event: 'step_update',
    step_update: {
      conversation_id: UUID_B,
      step_index: 3,
      state: 'ACTIVE',
      step_type: 'thinking',
      subagent_info: { subagents: [{ id: 'sub-1' }] }
    }
  });
  assert.deepEqual(await pSub, { completed: false, suggestion: '' });
  assert.deepEqual(w2.signals, ['SIGTERM']);
  w2.finishExit(0, 'SIGTERM');
  assert.deepEqual(
    cleaned.map((c) => c.cid),
    [UUID_A, UUID_B]
  );

  await wait(30);
  assert.equal(spawned.length, 3, 'replacement worker must spawn when another pane is queued');
  const w3 = spawned[2];
  warmWorker(w3, UUID_C);
  w3.emitStdout({ event: 'result', conversation_id: UUID_C, result: { status: 'OK', response: 'Check pane 2 logs' } });
  assert.deepEqual(await pQueued, { completed: true, suggestion: 'Check pane 2 logs' });

  engine.stop({ terminateAll: true });
  w3.finishExit(0, 'SIGTERM');
});

test('tool event during warmup stops with worker_error and halts retry loop', () => {
  const spawned = [];
  const engine = createPromptSuggestionEngine({
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts);
      spawned.push(c);
      return c;
    }
  });

  engine.syncState({ eagerStart: true });
  const w1 = spawned[0];
  w1.emitStdout({ event: 'init', conversation_id: UUID_A });
  w1.emitStdout({
    event: 'step_update',
    step_update: { step_type: 'tool', tool_name: 'read_file' }
  });
  assert.deepEqual(w1.signals, ['SIGTERM']);
  assert.equal(engine.getStatus().errorCode, 'worker_error');
  assert.match(engine.getStatus().lastError, /disallowed tool call/);
  w1.finishExit(0, 'SIGTERM');
});

test('POSIX spawns detached and signals process group (-pid) for SIGTERM & SIGKILL, falling back to child.kill on ESRCH/EPERM/missing pid, while Windows keeps direct kill', async () => {
  // 1) POSIX happy path: detached: true, group kill -pid on SIGTERM and SIGKILL
  const posixKills = [];
  const posixSpawned = [];
  const posixEngine = createPromptSuggestionEngine({
    platform: 'darwin',
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => '/opt/homebrew/bin/agy',
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts, { pid: 4242 });
      posixSpawned.push(c);
      return c;
    },
    processKillImpl: (pid, sig) => posixKills.push({ pid, sig }),
    stopKillTimeoutMs: 25
  });

  posixEngine.syncState({ eagerStart: true });
  assert.equal(posixSpawned[0].spawnOpts.detached, true);
  assert.equal(posixSpawned[0].spawnOpts.windowsHide, true);

  posixEngine.stop();
  assert.deepEqual(posixKills, [{ pid: -4242, sig: 'SIGTERM' }]);
  assert.deepEqual(posixSpawned[0].signals, [], 'should not double-signal child.kill when group kill succeeds');

  await wait(45);
  assert.deepEqual(posixKills, [
    { pid: -4242, sig: 'SIGTERM' },
    { pid: -4242, sig: 'SIGKILL' }
  ]);
  posixSpawned[0].finishExit(null, 'SIGKILL');

  // 2) POSIX fallback on ESRCH and EPERM
  for (const errCode of ['ESRCH', 'EPERM']) {
    const fallbackSpawned = [];
    const fallbackEngine = createPromptSuggestionEngine({
      platform: 'linux',
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => '/usr/local/bin/agy',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts, { pid: 5151 });
        fallbackSpawned.push(c);
        return c;
      },
      processKillImpl: () => {
        throw Object.assign(new Error(errCode), { code: errCode });
      },
      stopKillTimeoutMs: 20
    });
    fallbackEngine.syncState({ eagerStart: true });
    fallbackEngine.stop();
    assert.deepEqual(fallbackSpawned[0].signals, ['SIGTERM'], `falls back to child.kill on ${errCode}`);
    await wait(35);
    assert.deepEqual(fallbackSpawned[0].signals, ['SIGTERM', 'SIGKILL'], `SIGKILL falls back on ${errCode}`);
    fallbackSpawned[0].finishExit(null, 'SIGKILL');
  }

  // 3) Windows: omits detached, preserves windowsHide + shell for .cmd, calls child.kill directly
  const winKills = [];
  const winSpawned = [];
  const winEngine = createPromptSuggestionEngine({
    platform: 'win32',
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => 'C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.cmd',
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts, { pid: 6161 });
      winSpawned.push(c);
      return c;
    },
    processKillImpl: (pid, sig) => winKills.push({ pid, sig })
  });
  winEngine.syncState({ eagerStart: true });
  assert.equal(winSpawned[0].spawnOpts.detached, undefined);
  assert.equal(winSpawned[0].spawnOpts.shell, true);
  assert.equal(winSpawned[0].spawnOpts.windowsHide, true);
  winEngine.stop();
  assert.deepEqual(winKills, [], 'Windows must never call POSIX negative-pid group kill');
  assert.deepEqual(winSpawned[0].signals, ['SIGTERM']);
  winSpawned[0].finishExit(0, 'SIGTERM');
});

test('conversation .db cleanup validates UUID, deduplicates, runs only after exit (including crash), and default rotation occurs at 12 turns', async () => {
  const spawned = [];
  const cleaned = [];
  const engine = createPromptSuggestionEngine({
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => '/opt/homebrew/bin/agy',
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts);
      spawned.push(c);
      return c;
    },
    cleanConversationImpl: (cid, meta) => cleaned.push({ cid, meta }),
    restartGraceMs: 10
  });

  // Verify default MAX_TURNS_PER_WORKER === 12
  for (let i = 1; i <= 12; i++) {
    const p = engine.suggestWithMeta({
      fingerprint: `fp-turn-${i}`,
      conversationId: 'conv-rot',
      lastUser: `u${i}`,
      lastAssistant: `a${i}`
    });
    if (i === 1) {
      warmWorker(spawned[0], UUID_A);
    }
    spawned[0].emitStdout({
      event: 'result',
      conversation_id: UUID_A,
      result: { status: 'OK', response: `Step ${i} suggestion` }
    });
    const res = await p;
    assert.equal(res.completed, true);
    if (i < 12) {
      assert.equal(spawned[0].signals.length, 0, `must not rotate before turn 12 (at turn ${i})`);
    }
  }
  assert.deepEqual(spawned[0].signals, ['SIGTERM'], 'must rotate right after 12th turn');
  assert.equal(cleaned.length, 0, 'cleanup waits until worker exits');

  // Calling exit + close + extra stop only triggers cleanup ONCE for UUID_A
  spawned[0].finishExit(0, 'SIGTERM');
  spawned[0].emit('exit', 0, 'SIGTERM');
  spawned[0].emit('close', 0, 'SIGTERM');
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].cid, UUID_A);
  assert.deepEqual(cleaned[0].meta.args, ['conversations', 'clean', '--yes', UUID_A]);
  assert.equal(cleaned[0].meta.bin, '/opt/homebrew/bin/agy');

  // Replacement worker captures conversation_id from result when omitted on init, and cleans on unexpected crash
  await wait(25);
  assert.equal(spawned.length, 2);
  spawned[1].emitStdout({ event: 'init' });
  spawned[1].emitStdout({ event: 'result', result: { conversation_id: UUID_B, status: 'OK', response: 'OK' } });
  spawned[1].finishExit(1, null);
  assert.equal(cleaned.length, 2);
  assert.equal(cleaned[1].cid, UUID_B);

  // Unsafe / non-UUID conversation IDs are NEVER passed to cleanup
  for (const badId of ['', '--all', '--older-than=1s', '../secret', 'not-a-uuid', '------------------------------------']) {
    engine.syncState({ eagerStart: true });
    const w = spawned.at(-1);
    w.emitStdout({ event: 'init', conversation_id: badId });
    w.emitStdout({ event: 'result', result: { conversation_id: badId, status: 'OK', response: 'OK' } });
    engine.stop();
    w.finishExit(0, 'SIGTERM');
  }
  assert.equal(cleaned.length, 2, 'unsafe conversation IDs must never trigger cleanup');
});

test('cleanAgyConversation spawns detached unrefd process with exact args and enforces bounded timeout SIGKILL', async () => {
  const cleanerCalls = [];
  const killCalls = [];
  assert.equal(cleanAgyConversation('/opt/homebrew/bin/agy', '--all', { spawnImpl: () => { throw new Error('must not run'); } }), false);
  assert.equal(cleanAgyConversation('', UUID_A, { spawnImpl: () => { throw new Error('must not run'); } }), false);

  const ok = cleanAgyConversation('/opt/homebrew/bin/agy', UUID_A, {
    platform: 'darwin',
    timeoutMs: 25,
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts, { pid: 8888 });
      cleanerCalls.push(c);
      return c;
    },
    processKillImpl: (pid, sig) => killCalls.push({ pid, sig })
  });
  assert.equal(ok, true);
  assert.equal(cleanerCalls.length, 1);
  assert.deepEqual(cleanerCalls[0].args, ['conversations', 'clean', '--yes', UUID_A]);
  assert.equal(cleanerCalls[0].spawnOpts.stdio, 'ignore');
  assert.equal(cleanerCalls[0].spawnOpts.detached, true);
  assert.equal(cleanerCalls[0].unrefCalled, true);

  await wait(45);
  assert.deepEqual(killCalls, [{ pid: -8888, sig: 'SIGKILL' }]);
  cleanerCalls[0].finishExit(null, 'SIGKILL');
});

test('lazy start skips routine syncState spawns, sleeps on idle with .db cleanup, preserves active turns, and stops without respawn on model change', async () => {
  const spawned = [];
  const cleaned = [];
  const cfg = {
    enabled: true,
    promptSuggestionModel: 'gemini-4-hydrogen-low',
    modules: { promptSuggestions: true }
  };
  const engine = createPromptSuggestionEngine({
    getConfig: () => cfg,
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts);
      spawned.push(c);
      return c;
    },
    cleanConversationImpl: (cid) => cleaned.push(cid),
    idleSleepMs: 40,
    restartGraceMs: 10
  });

  // 1) Routine syncState ticks do NOT eagerly spawn worker; status is standby
  engine.syncState();
  engine.syncState();
  assert.equal(spawned.length, 0);
  const stStandby = engine.getStatus();
  assert.equal(stStandby.available, true);
  assert.equal(stStandby.enabled, true);
  assert.equal(stStandby.running, false);
  assert.equal(stStandby.starting, false);
  assert.equal(stStandby.standby, true);
  assert.equal(stStandby.model, 'gemini-4-hydrogen-low');

  // 2) First suggestWithMeta lazily spawns worker
  const p1 = engine.suggestWithMeta({
    fingerprint: 'fp-lazy-1',
    conversationId: 'c1',
    lastUser: 'hi',
    lastAssistant: 'done'
  });
  assert.equal(spawned.length, 1);
  const w1 = spawned[0];
  warmWorker(w1, UUID_A);

  // Stay longer than idleSleepMs while turn is actively in-flight -> must NOT kill mid-turn!
  await wait(60);
  assert.equal(w1.signals.length, 0, 'idle timer must not stop worker while a turn is pending');

  w1.emitStdout({ event: 'result', conversation_id: UUID_A, result: { status: 'OK', response: 'Run tests next' } });
  assert.deepEqual(await p1, { completed: true, suggestion: 'Run tests next' });

  // After turn finishes and sits idle past idleSleepMs -> auto-sleeps & cleans .db
  await wait(65);
  assert.deepEqual(w1.signals, ['SIGTERM'], 'idle worker must auto-sleep');
  w1.finishExit(0, 'SIGTERM');
  assert.deepEqual(cleaned, [UUID_A]);
  assert.equal(engine.getStatus().standby, true);
  assert.equal(engine.getStatus().running, false);

  // 3) Cache hit while sleeping must NOT wake worker
  const pCached = await engine.suggestWithMeta({
    fingerprint: 'fp-lazy-1',
    conversationId: 'c1',
    lastUser: 'hi',
    lastAssistant: 'done'
  });
  assert.deepEqual(pCached, { completed: true, suggestion: 'Run tests next' });
  assert.equal(spawned.length, 1, 'cached lookup must not spawn worker');

  // 4) Model change while running stops old worker and returns to standby without eager respawn
  engine.syncState({ eagerStart: true });
  assert.equal(spawned.length, 2);
  const w2 = spawned[1];
  warmWorker(w2, UUID_B);
  cfg.promptSuggestionModel = 'gemini-4-carbon-low';
  engine.syncState();
  assert.deepEqual(w2.signals, ['SIGTERM']);
  w2.finishExit(0, 'SIGTERM');
  await wait(25);
  assert.equal(spawned.length, 2, 'model change via routine syncState must not eagerly respawn');
  assert.deepEqual(cleaned, [UUID_A, UUID_B]);
  assert.equal(engine.getStatus().standby, true);
  assert.equal(engine.getStatus().model, 'gemini-4-carbon-low');

  // 5) syncState({ resetError: true, eagerStart: false }) clears error without spawning
  engine.syncState({ resetError: true });
  assert.equal(spawned.length, 3, 'resetError without explicit eagerStart:false triggers immediate retry');
  const w3 = spawned[2];
  w3.stderr.emit('data', Buffer.from('error: temporary outage\n'));
  w3.finishExit(1, null);
  assert.equal(engine.getStatus().errorCode, 'worker_error');
  assert.equal(engine.getStatus().standby, false);

  engine.syncState({ resetError: true, eagerStart: false });
  assert.equal(spawned.length, 3, 'explicit eagerStart:false clears error without spawning');
  assert.equal(engine.getStatus().errorCode, '');
  assert.equal(engine.getStatus().standby, true);

  // 6) Disabling promptSuggestions immediately stops & clears standby
  engine.syncState({ eagerStart: true });
  assert.equal(spawned.length, 4);
  const w4 = spawned[3];
  warmWorker(w4, UUID_C);
  cfg.modules.promptSuggestions = false;
  engine.syncState();
  assert.deepEqual(w4.signals, ['SIGTERM']);
  w4.finishExit(0, 'SIGTERM');
  assert.deepEqual(cleaned, [UUID_A, UUID_B, UUID_C]);
  assert.equal(engine.getStatus().enabled, false);
  assert.equal(engine.getStatus().standby, false);
});

test('cleanPromptSuggestionText enforces 60-char cap for CJK and 90-char cap for ASCII-dominant English text', () => {
  const cjk60 = '请'.repeat(60);
  const cjk61 = '请'.repeat(61);
  assert.equal(cleanPromptSuggestionText(cjk60), cjk60);
  assert.equal(cleanPromptSuggestionText(cjk61), '');

  const english10Words = 'Run the unit tests and check whether any snapshots need updating now.';
  assert.ok(english10Words.length > 60 && english10Words.length <= 90);
  assert.equal(cleanPromptSuggestionText(english10Words), english10Words);

  const ascii90 = 'a'.repeat(90);
  const ascii91 = 'a'.repeat(91);
  assert.equal(cleanPromptSuggestionText(ascii90), ascii90);
  assert.equal(cleanPromptSuggestionText(ascii91), '');

  const englishSmartQuote = 'Run the unit tests and verify it’s passing across macOS, Linux, and Windows';
  assert.ok(englishSmartQuote.length > 60 && englishSmartQuote.length <= 90);
  assert.equal(cleanPromptSuggestionText(englishSmartQuote), englishSmartQuote);

  const mixedCjkOver60 = `帮我检查一下 ${'a'.repeat(58)}`;
  assert.ok(mixedCjkOver60.length > 60);
  assert.equal(cleanPromptSuggestionText(mixedCjkOver60), '');
});

test('cdp-bridge keeps worker in lazy standby on routine Settings open and toggle ON, starting eagerly only on explicit refresh/retry', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-lazy-cdp-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'HOST_LAZY',
            type: 'page',
            title: 'Antigravity',
            url: 'https://127.0.0.1:41234/index.html',
            webSocketDebuggerUrl: 'ws://127.0.0.1:41234/devtools/page/HOST_LAZY'
          }
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(portFile, `${server.address().port}\n/devtools/browser/test\n`, 'utf8');

  const OrigWebSocket = globalThis.WebSocket;
  let activeWs = null;
  const replies = [];
  class MockWebSocket extends EventTarget {
    static OPEN = 1;
    constructor() {
      super();
      this.readyState = 1;
      activeWs = this;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression || '');
        const m = expr.match(/window\.__ag_on_settings_state\("([^"]+)",\s*(\{[\s\S]*\})\);/);
        if (m) replies.push({ reqId: m[1], payload: JSON.parse(m[2]) });
      }
      queueMicrotask(() => {
        this.dispatchEvent(
          new MessageEvent('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: true } } }) })
        );
      });
    }
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = MockWebSocket;

  let manager = null;
  try {
    const spawned = [];
    const cfg = {
      enabled: true,
      channel: 'stable',
      allowedOrigins: ['https://127.0.0.1'],
      modules: { theme: true, i18n: true, metrics: false, promptSuggestions: false },
      promptSuggestionModel: 'gemini-4-hydrogen-low',
      endpoints: [
        {
          channel: 'stable',
          portFile,
          lsLogFile: path.join(tmpDir, 'ls.log'),
          fallbackPort: 0,
          channelInstalled: true,
          conversationsDir: path.join(tmpDir, 'conversations')
        }
      ]
    };
    const engine = createPromptSuggestionEngine({
      getConfig: () => cfg,
      resolveBin: () => '/opt/homebrew/bin/agy',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts);
        spawned.push(c);
        return c;
      },
      execFileImpl: async () => ({ stdout: 'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n' })
    });
    manager = createCdpManager({
      bundleCtrl: {
        rebuildBundleIfNeeded: () => false,
        updateUserConfig: (patch) => {
          if (patch.modules) Object.assign(cfg.modules, patch.modules);
          if (patch.promptSuggestionModel) cfg.promptSuggestionModel = patch.promptSuggestionModel;
          return { ok: true };
        },
        getState: () => ({ activeConfig: cfg, cachedInjectScript: 'void 0;', cachedPatchVersion: '1.5.5-test' })
      },
      metricsReader: null,
      promptSuggester: engine,
      hasSqlite: () => false,
      runOnce: false
    });

    await manager.sync();
    assert.equal(spawned.length, 0);

    const callBinding = async (name, payload) => {
      const before = replies.length;
      activeWs.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({
            method: 'Runtime.bindingCalled',
            params: { name, payload: JSON.stringify(payload) }
          })
        })
      );
      for (let i = 0; i < 40 && replies.length === before; i++) await wait(10);
      return replies.at(-1)?.payload;
    };

    // Toggle promptSuggestions ON -> stays in lazy standby (no spawn)
    const toggleRes = await callBinding('__agUpdateSettings', {
      reqId: 'req-toggle-on',
      patch: { modules: { promptSuggestions: true } }
    });
    assert.equal(toggleRes.ok, true);
    assert.equal(toggleRes.agyStatus.standby, true);
    assert.equal(spawned.length, 0, 'toggling promptSuggestions ON must not eagerly spawn agy');

    // Routine Settings open -> stays in lazy standby (no spawn)
    const openRes = await callBinding('__agGetSettingsState', {
      reqId: 'req-open',
      includeModels: false,
      refreshModels: false
    });
    assert.equal(openRes.agyStatus.standby, true);
    assert.equal(spawned.length, 0, 'opening Settings must not eagerly spawn agy');

    // Explicit Retry (`refreshModels: true`) -> eagerly starts worker for immediate feedback
    const retryRes = await callBinding('__agGetSettingsState', {
      reqId: 'req-retry',
      includeModels: false,
      refreshModels: true
    });
    assert.equal(spawned.length, 1, 'explicit retry must eagerly start worker');
    assert.equal(retryRes.agyStatus.running || retryRes.agyStatus.starting, true);

    // Changing model via Settings stops running worker without eager respawn
    const modelRes = await callBinding('__agUpdateSettings', {
      reqId: 'req-model',
      patch: { promptSuggestionModel: 'gemini-4-carbon-low' }
    });
    assert.equal(modelRes.ok, true);
    assert.deepEqual(spawned[0].signals, ['SIGTERM']);
    spawned[0].finishExit(0, 'SIGTERM');
    await wait(20);
    assert.equal(spawned.length, 1, 'changing model in Settings must stop worker without eager respawn');
  } finally {
    if (manager) manager.closeAll();
    globalThis.WebSocket = OrigWebSocket;
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Windows .cmd/.bat shell spawn passes private temp settings file path (quoted when spaces present) and cleans it up on exit, spawn throw, and async ENOENT; agy.exe stays inline', () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-win-settings-root-'));
  const spaceTmp = path.join(baseTmp, 'dir with spaces');
  fs.mkdirSync(spaceTmp, { recursive: true });
  const expectedJson = JSON.stringify(PROMPT_SUGGEST_AGY_SETTINGS);

  try {
    // 1) agy.cmd with spaces in tmpDir -> quoted file path containing exact JSON, removed on exit
    const spawnedCmd = [];
    const cmdEngine = createPromptSuggestionEngine({
      platform: 'win32',
      tmpDir: spaceTmp,
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => 'C:\\Users\\demo\\agy.cmd',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts, { pid: 7171 });
        spawnedCmd.push(c);
        return c;
      }
    });
    cmdEngine.syncState({ eagerStart: true });
    assert.equal(spawnedCmd.length, 1);
    const sIdx = spawnedCmd[0].args.indexOf('--settings');
    assert.ok(sIdx !== -1);
    const rawArg = spawnedCmd[0].args[sIdx + 1];
    assert.ok(rawArg.startsWith('"') && rawArg.endsWith('"'), 'path containing spaces must be double-quoted for cmd.exe');
    const settingsPath = rawArg.slice(1, -1);
    const settingsDir = path.dirname(settingsPath);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), expectedJson);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
    }
    cmdEngine.stop();
    assert.equal(fs.existsSync(settingsDir), true, 'temp settings dir stays readable until child exits');
    spawnedCmd[0].finishExit(0, 'SIGTERM');
    assert.equal(fs.existsSync(settingsDir), false, 'temp settings dir must be removed after child exit');

    // 2) Synchronous spawnImpl throw -> zero leaked temp dirs
    const throwTmp = path.join(baseTmp, 'plain');
    fs.mkdirSync(throwTmp, { recursive: true });
    const throwEngine = createPromptSuggestionEngine({
      platform: 'win32',
      tmpDir: throwTmp,
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => 'C:\\Users\\demo\\agy.bat',
      spawnImpl: (_bin, args) => {
        const idx = args.indexOf('--settings');
        assert.equal(args[idx + 1].startsWith('"'), false, 'plain path without spaces should remain unquoted');
        throw new Error('boom');
      }
    });
    throwEngine.syncState({ eagerStart: true });
    assert.deepEqual(fs.readdirSync(throwTmp), [], 'sync spawn failure must clean up temp settings dir');

    // 3) Async ENOENT error (pid undefined, no exit event) -> zero leaked temp dirs
    const enoentSpawned = [];
    const enoentEngine = createPromptSuggestionEngine({
      platform: 'win32',
      tmpDir: throwTmp,
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => 'C:\\Users\\demo\\agy.cmd',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts); // pid undefined
        enoentSpawned.push(c);
        return c;
      }
    });
    enoentEngine.syncState({ eagerStart: true });
    assert.equal(fs.readdirSync(throwTmp).length, 1);
    enoentSpawned[0].emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    assert.deepEqual(fs.readdirSync(throwTmp), [], 'async ENOENT error must clean up temp settings dir');

    // 4) Windows agy.exe (!useShell) keeps inline JSON verbatim and creates no temp dir
    const exeSpawned = [];
    const exeEngine = createPromptSuggestionEngine({
      platform: 'win32',
      tmpDir: throwTmp,
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => 'C:\\Users\\demo\\agy.exe',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts, { pid: 7272 });
        exeSpawned.push(c);
        return c;
      }
    });
    exeEngine.syncState({ eagerStart: true });
    assert.equal(exeSpawned[0].spawnOpts.shell, false);
    assert.equal(exeSpawned[0].args[exeSpawned[0].args.indexOf('--settings') + 1], expectedJson);
    assert.deepEqual(fs.readdirSync(throwTmp), [], 'agy.exe must not write temp settings files');
    exeEngine.stop();
    exeSpawned[0].finishExit(0, 'SIGTERM');
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('cdp-bridge preserves 1405-char head+tail lastAssistant verbatim and slices overlong lastAssistant/lastUser without splitting UTF-16 surrogate pairs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-slice-cdp-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'HOST_SLICE',
            type: 'page',
            title: 'Antigravity',
            url: 'https://127.0.0.1:41234/index.html',
            webSocketDebuggerUrl: 'ws://127.0.0.1:41234/devtools/page/HOST_SLICE'
          }
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(portFile, `${server.address().port}\n/devtools/browser/test\n`, 'utf8');

  const OrigWebSocket = globalThis.WebSocket;
  let activeWs = null;
  class MockWebSocket extends EventTarget {
    static OPEN = 1;
    constructor() {
      super();
      this.readyState = 1;
      activeWs = this;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const msg = JSON.parse(raw);
      queueMicrotask(() => {
        this.dispatchEvent(
          new MessageEvent('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: true } } }) })
        );
      });
    }
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = MockWebSocket;

  let manager = null;
  try {
    const received = [];
    const cfg = {
      enabled: true,
      channel: 'stable',
      allowedOrigins: ['https://127.0.0.1'],
      modules: { theme: true, i18n: false, metrics: false, promptSuggestions: true },
      endpoints: [
        {
          channel: 'stable',
          portFile,
          lsLogFile: path.join(tmpDir, 'ls.log'),
          fallbackPort: 0,
          channelInstalled: true,
          conversationsDir: path.join(tmpDir, 'conversations')
        }
      ]
    };
    manager = createCdpManager({
      bundleCtrl: {
        rebuildBundleIfNeeded: () => false,
        getState: () => ({ activeConfig: cfg, cachedInjectScript: 'void 0;', cachedPatchVersion: '1.5.5-test' })
      },
      metricsReader: null,
      promptSuggester: {
        syncState: () => {},
        stop: () => {},
        suggestWithMeta: async (args) => {
          received.push(args);
          return { completed: true, suggestion: 'ok' };
        }
      },
      hasSqlite: () => false,
      runOnce: true
    });
    await manager.sync();

    const sendReq = async (reqId, lastUser, lastAssistant) => {
      const before = received.length;
      activeWs.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({
            method: 'Runtime.bindingCalled',
            params: {
              name: '__agRequestPromptSuggestion',
              payload: JSON.stringify({ reqId, fingerprint: reqId, conversationId: UUID_A, lastUser, lastAssistant })
            }
          })
        })
      );
      for (let i = 0; i < 40 && received.length === before; i++) await wait(10);
      return received.at(-1);
    };

    // 1) Exact 1405-char head(400) + "\n...\n" + tail(1000) preserved verbatim
    const head400 = 'HEAD_' + 'h'.repeat(395);
    const tail1000 = 't'.repeat(995) + '_TAIL';
    const exact1405 = `${head400}\n...\n${tail1000}`;
    assert.equal(exact1405.length, 1405);
    const r1 = await sendReq('r-1405', 'u'.repeat(600), exact1405);
    assert.equal(r1.lastAssistant, exact1405, '1405-char truncated assistant payload must not drop leading 5 chars');
    assert.equal(r1.lastUser.length, 600);

    // 2) Overlong payloads with surrogate pair ('🚀', 2 code units) straddling exact slice boundary
    // Place '🚀' at indices [9, 10] so length = 11 + 1404 = 1415 -> start = 10 lands on low surrogate!
    const overAssistant = 'a'.repeat(9) + '🚀' + 'b'.repeat(1404);
    assert.equal(overAssistant.length, 1415);
    // Place '🎉' at indices [4, 5] so length = 6 + 599 = 605 -> start = 5 lands on low surrogate!
    const overUser = 'x'.repeat(4) + '🎉' + 'y'.repeat(599);
    assert.equal(overUser.length, 605);
    const r2 = await sendReq('r-surrogate', overUser, overAssistant);
    assert.equal(r2.lastAssistant.isWellFormed(), true, 'sliced lastAssistant must not emit unpaired low surrogate');
    assert.equal(r2.lastAssistant, 'b'.repeat(1404));
    assert.equal(r2.lastUser.isWellFormed(), true, 'sliced lastUser must not emit unpaired low surrogate');
    assert.equal(r2.lastUser, 'y'.repeat(599));
  } finally {
    if (manager) manager.closeAll();
    globalThis.WebSocket = OrigWebSocket;
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isTransientStartupNetworkError matches transient EOF/TLS drops and rejects permanent errors', () => {
  assert.equal(
    isTransientStartupNetworkError(
      'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF'
    ),
    true
  );
  assert.equal(isTransientStartupNetworkError('Eligibility check failed: EOF'), true);
  assert.equal(isTransientStartupNetworkError('read tcp 127.0.0.1: unexpected EOF'), true);
  assert.equal(isTransientStartupNetworkError('read tcp: connection reset by peer'), true);
  assert.equal(isTransientStartupNetworkError('net/http: TLS handshake timeout'), true);
  assert.equal(isTransientStartupNetworkError('write tcp: broken pipe'), true);
  assert.equal(isTransientStartupNetworkError('http2: client connection lost'), true);
  assert.equal(isTransientStartupNetworkError('Error: --settings: unknown setting "foo"'), false);
  assert.equal(isTransientStartupNetworkError('invalid model selection: foo'), false);
  assert.equal(isTransientStartupNetworkError('authentication required: EOF'), false);
  assert.equal(isTransientStartupNetworkError('agy exited (code 1)'), false);
  assert.equal(isTransientStartupNetworkError(''), false);
});

test('transient startup EOF silently retries once, preserves queued suggestion, and surfaces error on second failure', async () => {
  const spawned = [];
  const engine = createPromptSuggestionEngine({
    getConfig: () => ({
      enabled: true,
      modules: { promptSuggestions: true },
      promptSuggestionModel: 'gemini-4-hydrogen-low'
    }),
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args, opts) => {
      const child = createMockChild(bin, args, opts, { pid: 9100 + spawned.length });
      spawned.push(child);
      return child;
    },
    cleanConversationImpl: () => true,
    transientStartupRetryDelayMs: 25,
    maxTransientStartupRetries: 1,
    restartGraceMs: 10
  });

  try {
    // Case 1: Pre-init stderr EOF -> silent retry preserves queued suggestWithMeta & recovers
    const req1 = engine.suggestWithMeta({
      fingerprint: 'fp-eof-1',
      conversationId: UUID_A,
      lastUser: 'run check',
      lastAssistant: 'All checks finished. Want to push the release now?'
    });
    assert.equal(spawned.length, 1);
    spawned[0].stderr.emit(
      'data',
      Buffer.from(
        'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\n',
        'utf8'
      )
    );
    spawned[0].finishExit(1);

    const duringCooldown = engine.getStatus();
    assert.equal(duringCooldown.errorCode, '', 'first transient EOF must not surface error yet');
    assert.equal(duringCooldown.lastError, '');
    assert.equal(duringCooldown.starting, true, 'status stays starting during silent retry cooldown');
    assert.equal(duringCooldown.standby, false);

    // Concurrent request in another pane during cooldown shares the scheduled retry without double-spawning
    const req1b = engine.suggestWithMeta({
      fingerprint: 'fp-eof-1b',
      conversationId: UUID_B,
      lastUser: 'status?',
      lastAssistant: 'Build succeeded with zero warnings.'
    });
    assert.equal(spawned.length, 1);

    for (let i = 0; i < 30 && spawned.length < 2; i++) await wait(10);
    assert.equal(spawned.length, 2, 'retry worker should spawn after cooldown');
    warmWorker(spawned[1], UUID_A);
    spawned[1].emitStdout({
      event: 'result',
      conversation_id: UUID_A,
      result: { status: 'OK', response: '先看下 Release Notes 草稿' }
    });
    spawned[1].emitStdout({
      event: 'result',
      conversation_id: UUID_A,
      result: { status: 'OK', response: '运行一下本地 doctor' }
    });
    assert.deepEqual(await req1, { completed: true, suggestion: '先看下 Release Notes 草稿' });
    assert.deepEqual(await req1b, { completed: true, suggestion: '运行一下本地 doctor' });
    assert.equal(engine.getStatus().warmed, true);

    // Case 2: Warmup result ERROR with EOF twice -> retries once, then surfaces worker_error and flushes queue
    engine.stop({ wantRestart: false });
    spawned[1].finishExit(0);
    const req2 = engine.suggestWithMeta({
      fingerprint: 'fp-eof-2',
      conversationId: UUID_C,
      lastUser: 'next',
      lastAssistant: 'Ready for the next deployment step.'
    });
    assert.equal(spawned.length, 3);
    spawned[2].emitStdout({ event: 'init', conversation_id: UUID_B, init: { permission_mode: 'strict' } });
    spawned[2].emitStdout({
      event: 'result',
      conversation_id: UUID_B,
      result: { status: 'ERROR', error: 'Eligibility check failed: EOF' }
    });
    spawned[2].finishExit(1);
    assert.equal(engine.getStatus().errorCode, '', 'warmup EOF first failure should silently retry');
    assert.equal(engine.getStatus().starting, true);

    for (let i = 0; i < 30 && spawned.length < 4; i++) await wait(10);
    assert.equal(spawned.length, 4);
    spawned[3].stderr.emit('data', Buffer.from('Eligibility check failed: EOF\n', 'utf8'));
    spawned[3].finishExit(1);

    assert.deepEqual(await req2, { completed: false, suggestion: '' });
    const afterExhausted = engine.getStatus();
    assert.equal(afterExhausted.errorCode, 'worker_error');
    assert.match(afterExhausted.lastError, /Eligibility check failed: EOF/);
    assert.equal(afterExhausted.starting, false);

    // Must not schedule another automatic retry after budget is exhausted
    await wait(50);
    assert.equal(spawned.length, 4);
  } finally {
    engine.stop({ terminateAll: true });
    for (const c of spawned) {
      if (c.exitCode === null) c.finishExit(0);
    }
  }
});
