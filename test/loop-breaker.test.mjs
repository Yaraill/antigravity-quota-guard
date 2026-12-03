import assert from 'node:assert/strict';
import test from 'node:test';
import { handlePostToolUse, safeCommandLabel } from '../hooks/post-tool-use.mjs';
import { handlePreInvocation } from '../hooks/pre-invocation.mjs';
import { DEFAULT_CONFIG } from '../lib/config.mjs';
import { createInitialState } from '../lib/state.mjs';

test('safeCommandLabel strips secrets, arguments, and paths', () => {
  const lbl = safeCommandLabel('run_command', {
    CommandLine: 'curl -H "Authorization: Bearer sk-secret123" https://api.example.com',
  });
  assert.equal(lbl, 'run_command (curl)');
  assert.ok(!lbl.includes('sk-secret'));
});

test('loop breaker ignores normal TDD progress, warns on unprogressed repeats, and never blocks next user prompt after hard terminate', () => {
  const state = createInitialState('conv-loop');
  const failCall = {
    toolCall: { name: 'run_command', args: { CommandLine: 'npm test -- --token secret' } },
    error: 'exit status 1: AssertionError at test.js:42:10',
  };

  // Failure 1 -> edit -> Failure 2 -> edit -> Failure 3 (normal TDD, must NOT warn)
  state.turnCount = 1;
  handlePostToolUse(failCall, state, DEFAULT_CONFIG);
  handlePostToolUse({ toolCall: { name: 'edit_file', args: { Path: '/a.js' } } }, state, DEFAULT_CONFIG);
  state.turnCount = 2;
  handlePostToolUse(failCall, state, DEFAULT_CONFIG);
  handlePostToolUse({ toolCall: { name: 'edit_file', args: { Path: '/a.js' } } }, state, DEFAULT_CONFIG);
  state.turnCount = 3;
  handlePostToolUse(failCall, state, DEFAULT_CONFIG);

  const tddCheck = handlePreInvocation({ lastUserInput: 'Fix tests' }, state, DEFAULT_CONFIG);
  assert.equal(tddCheck.injectSteps, undefined);

  // 3 consecutive identical failures with NO file edits -> user_markdown warning (no secret echoed)
  state.turnCount = 4;
  handlePostToolUse(failCall, state, DEFAULT_CONFIG);
  state.turnCount = 5;
  handlePostToolUse(failCall, state, DEFAULT_CONFIG);

  const warnRes = handlePreInvocation({ lastUserInput: 'Fix tests' }, state, DEFAULT_CONFIG);
  assert.equal(warnRes.injectSteps.length, 1);
  assert.equal(warnRes.injectSteps[0].systemMessage.systemMessage, '');
  const md = warnRes.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md, /Loop warning/);
  assert.ok(!md.includes('secret'), 'loop warning must never leak command args');

  // With opt-in hardLoopLimit = 4, 4th repeat terminates AND consumes streak so next prompt runs cleanly
  state.turnCount = 6;
  handlePostToolUse(failCall, state, DEFAULT_CONFIG);
  const hardCfg = { ...DEFAULT_CONFIG, hardLoopLimit: 4 };
  const hardRes = handlePreInvocation({ lastUserInput: 'Fix tests' }, state, hardCfg);
  assert.equal(hardRes.terminationBehavior, 'terminate');

  const nextPromptRes = handlePreInvocation({ lastUserInput: 'Try a different approach' }, state, hardCfg);
  assert.equal(nextPromptRes.terminationBehavior, undefined);
});

test('PreInvocation emits user_markdown warnings on context threshold and heavy frontier return swap', () => {
  const state = createInitialState('conv-ctx');
  state.turnCount = 10;
  state.lastTotalInput = 152_000;
  state.totalUncached = 320_000;
  state.swapCount = 3;
  state.totalSwapUncached = 240_000;
  state.lastSwapEvent = {
    turn: 10,
    fromModel: 'gemini-4-hydrogen-high',
    toModel: 'gemini-4-neon-high',
    uncachedInput: 118_000,
    totalInput: 152_000,
    cacheHitPct: 22.3,
  };

  const res = handlePreInvocation({}, state, DEFAULT_CONFIG);
  assert.equal(res.injectSteps.length, 2);
  for (const step of res.injectSteps) {
    assert.equal(step.systemMessage.systemMessage, '');
  }
  assert.match(res.injectSteps[0].systemMessage.metadata.user_markdown, /152K tokens/);
  assert.match(res.injectSteps[1].systemMessage.metadata.user_markdown, /frontier return/);

  // Re-invoking on same turn without crossing next 50K bucket emits nothing
  const res2 = handlePreInvocation({}, state, DEFAULT_CONFIG);
  assert.deepEqual(res2, {});
});

test('sessionWarnUncachedTokens fires across compactions and observeOnly records without interrupting', () => {
  const state = createInitialState('conv-budget');
  state.turnCount = 20;
  state.lastTotalInput = 40_000; // below contextWarnTokens
  state.totalUncached = 520_000; // crosses 500K session budget

  const delta1 = {};
  const res1 = handlePreInvocation({}, state, DEFAULT_CONFIG, delta1);
  assert.equal(res1.injectSteps.length, 1);
  assert.match(res1.injectSteps[0].systemMessage.metadata.user_markdown, /Session uncached budget reached/);
  assert.equal(delta1.sessionBudgetWarnings, 1);

  // Even if compaction resets context bucket, session budget bucket stays at 500K until 1M
  state.epoch += 1;
  state.lastWarnedCtxBucket = 0;
  state.totalUncached = 750_000;
  assert.deepEqual(handlePreInvocation({}, state, DEFAULT_CONFIG), {});

  state.totalUncached = 1_050_000;
  const res2 = handlePreInvocation({}, state, DEFAULT_CONFIG);
  assert.equal(res2.injectSteps.length, 1);
  assert.match(res2.injectSteps[0].systemMessage.metadata.user_markdown, /1\.05M tokens/);

  // observeOnly suppresses terminationBehavior & injectSteps while incrementing statsDelta
  state.recentErrors = [
    { sig: 'err1', tool: 'run_command', label: 'run_command (npm)', turn: 21, lastEditTurn: -1 },
    { sig: 'err1', tool: 'run_command', label: 'run_command (npm)', turn: 22, lastEditTurn: -1 },
    { sig: 'err1', tool: 'run_command', label: 'run_command (npm)', turn: 23, lastEditTurn: -1 },
  ];
  state.lastCodeEditTurn = -1;
  state.totalUncached = 1_600_000;
  const obsCfg = { ...DEFAULT_CONFIG, observeOnly: true, hardLoopLimit: 3 };
  const obsDelta = {};
  const obsRes = handlePreInvocation({ lastUserInput: 'Fix build' }, state, obsCfg, obsDelta);
  assert.deepEqual(obsRes, {});
  assert.equal(obsDelta.sessionBudgetWarnings, 1);
  assert.equal(obsDelta.loopTerminationsObserved, 1);
  assert.equal(obsDelta.observeOnlyEvents, 2);
});
