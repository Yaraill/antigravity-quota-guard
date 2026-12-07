import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseFlags } from '../bin/agy-guard.mjs';
import { handlePreInvocation } from '../hooks/pre-invocation.mjs';
import { formatAutopsyReport, formatBurnReport, runAutopsy, runBurn } from '../lib/autopsy.mjs';
import { formatCompareReport, runCompare } from '../lib/compare.mjs';
import { DEFAULT_CONFIG } from '../lib/config.mjs';
import { extractHandoffData, formatHandoffMarkdown, redactSecrets, runHandoff } from '../lib/handoff.mjs';
import { classifyModelTransition, parseModelIdentity } from '../lib/pricing.mjs';
import { createInitialState } from '../lib/state.mjs';

test('parseModelIdentity and classifyModelTransition separate thinking-tier shifts from frontier returns and delegations', () => {
  assert.deepEqual(parseModelIdentity('gemini-4-neon-medium'), {
    raw: 'gemini-4-neon-medium',
    family: 'gemini-4-neon',
    thinkingTier: 'medium',
  });
  assert.deepEqual(parseModelIdentity('gemini-4-hydrogen-tiered-high'), {
    raw: 'gemini-4-hydrogen-tiered-high',
    family: 'gemini-4-hydrogen',
    thinkingTier: 'high',
  });
  assert.deepEqual(parseModelIdentity('claude-sonnet-5-5-xhigh'), {
    raw: 'claude-sonnet-5-5-xhigh',
    family: 'claude-sonnet-5-5',
    thinkingTier: 'xhigh',
  });

  assert.equal(
    classifyModelTransition('gemini-4-neon-medium', 'gemini-4-neon-high'),
    'thinking-tier-shift'
  );
  assert.equal(
    classifyModelTransition('gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-low'),
    'thinking-tier-shift'
  );
  assert.equal(
    classifyModelTransition('gemini-4-hydrogen-high', 'gemini-4-neon-high'),
    'frontier-return'
  );
  assert.equal(
    classifyModelTransition('gemini-4-neon-high', 'gemini-4-hydrogen-high'),
    'delegation'
  );

  // Live PreInvocation notices reflect each category cleanly
  const mkSwapState = (fromModel, toModel) => {
    const st = createInitialState('conv-sw');
    st.turnCount = 5;
    st.totalUncached = 100_000;
    st.swapCount = 1;
    st.totalSwapUncached = 90_000;
    st.lastSwapEvent = {
      turn: 5,
      fromModel,
      toModel,
      uncachedInput: 90_000,
      totalInput: 100_000,
      cacheHitPct: 10,
    };
    return st;
  };

  const shiftRes = handlePreInvocation(
    {},
    mkSwapState('gemini-4-neon-medium', 'gemini-4-neon-high'),
    DEFAULT_CONFIG
  );
  assert.match(shiftRes.injectSteps[0].systemMessage.metadata.user_markdown, /Thinking-tier shift/);

  const delRes = handlePreInvocation(
    {},
    mkSwapState('gemini-4-neon-high', 'gemini-4-hydrogen-high'),
    DEFAULT_CONFIG
  );
  assert.match(delRes.injectSteps[0].systemMessage.metadata.user_markdown, /Delegation swap/);
});

test('runAutopsy computes 3-way swap breakdown, empirical idle-gap TTL cliff, single-vs-multi sessions, and 5h burn-rate', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-v030-autopsy-'));
  try {
    const brainDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain');
    const s1Dir = path.join(brainDir, 'sess-single-1111', '.system_generated', 'logs');
    const s2Dir = path.join(brainDir, 'sess-multi-2222', '.system_generated', 'logs');
    const s3Dir = path.join(brainDir, 'sess-multi-3333', '.system_generated', 'logs');
    fs.mkdirSync(s1Dir, { recursive: true });
    fs.mkdirSync(s2Dir, { recursive: true });
    fs.mkdirSync(s3Dir, { recursive: true });

    const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
    const iso = (offsetMs) => new Date(nowMs + offsetMs).toISOString();

    // Session 1 (0 swaps -> single-model): tests idle-gap KV cache TTL buckets
    // Gaps between consecutive same-model turns:
    //  - 3x <2m (95% cache hit)
    //  - 1x 5-15m (low sample n=1)
    //  - 3x 30-60m (10% cache hit -> clear empirical drop-off!)
    //  - 1x compaction right before a turn (MUST be excluded from idle buckets)
    let t = -4 * 3_600_000; // 4h ago (inside 5h burn window!)
    const s1 = [];
    const pushTurn = (arr, model, uncached, cacheRead, atMs) => {
      arr.push({
        type: 'PLANNER_RESPONSE',
        created_at: new Date(atMs).toISOString(),
        model,
        input_tokens: uncached,
        cache_read_tokens: cacheRead,
        tool_calls: [],
      });
    };

    let cur = nowMs - 4 * 3_600_000;
    pushTurn(s1, 'gemini-4-neon-high', 100_000, 0, cur);
    for (let i = 0; i < 3; i++) {
      cur += 30_000; // 30s -> <2m
      pushTurn(s1, 'gemini-4-neon-high', 5_000, 95_000, cur);
    }
    cur += 8 * 60_000; // 8m -> 5-15m (n=1, low sample)
    pushTurn(s1, 'gemini-4-neon-high', 20_000, 80_000, cur);
    for (let i = 0; i < 3; i++) {
      cur += 35 * 60_000; // 35m -> 30-60m (expired -> 10% hit)
      pushTurn(s1, 'gemini-4-neon-high', 90_000, 10_000, cur);
    }
    // Compaction followed immediately by turn -> must NOT count toward <2m
    cur += 10_000;
    s1.push({ type: 'CHECKPOINT', source: 'SYSTEM', created_at: new Date(cur).toISOString() });
    cur += 10_000;
    pushTurn(s1, 'gemini-4-neon-high', 80_000, 0, cur);

    fs.writeFileSync(path.join(s1Dir, 'transcript.jsonl'), s1.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    // Session 2 (3 swaps: delegation, frontier-return, thinking-tier-shift; all 2h ago)
    const s2 = [];
    pushTurn(s2, 'gemini-4-neon-high', 10_000, 90_000, nowMs - 2 * 3_600_000);
    pushTurn(s2, 'gemini-4-hydrogen-high', 60_000, 40_000, nowMs - 2 * 3_600_000 + 30_000); // delegation
    pushTurn(s2, 'gemini-4-neon-medium', 80_000, 20_000, nowMs - 2 * 3_600_000 + 60_000); // frontier-return
    pushTurn(s2, 'gemini-4-neon-high', 50_000, 50_000, nowMs - 2 * 3_600_000 + 90_000); // thinking-tier-shift
    fs.writeFileSync(path.join(s2Dir, 'transcript.jsonl'), s2.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    // Session 3 (2 swaps: old 12h ago -> outside 5h burn window, inside 7d autopsy)
    const s3 = [];
    pushTurn(s3, 'gemini-4-neon-high', 20_000, 80_000, nowMs - 12 * 3_600_000);
    pushTurn(s3, 'gemini-4-hydrogen-high', 70_000, 30_000, nowMs - 12 * 3_600_000 + 20_000); // delegation
    pushTurn(s3, 'gemini-4-neon-high', 90_000, 10_000, nowMs - 12 * 3_600_000 + 40_000); // frontier-return
    fs.writeFileSync(path.join(s3Dir, 'transcript.jsonl'), s3.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const rep = runAutopsy({ homeDir: tmpHome, days: 7, nowMs });

    // 1. 3-way swap breakdown
    const sb = rep.cacheAndSwaps.swapBreakdown;
    assert.equal(sb.thinkingTierShift.count, 1);
    assert.equal(sb.thinkingTierShift.rawUncached, 50_000);
    assert.equal(sb.frontierReturn.count, 2);
    assert.equal(sb.frontierReturn.rawUncached, 170_000);
    assert.equal(sb.delegation.count, 2);
    assert.equal(sb.delegation.rawUncached, 130_000);

    // 2. Idle-gap KV cache TTL
    const bUnder2 = rep.idleGapTtl.buckets.find((b) => b.label === '<2m');
    const b5to15 = rep.idleGapTtl.buckets.find((b) => b.label === '5-15m');
    const b30to60 = rep.idleGapTtl.buckets.find((b) => b.label === '30-60m');
    assert.equal(bUnder2.n, 3, 'compaction turn must be excluded from <2m');
    assert.equal(Math.round(bUnder2.medianCacheHitPct), 95);
    assert.equal(b5to15.n, 1);
    assert.equal(b5to15.lowSample, true);
    assert.equal(b30to60.n, 3);
    assert.equal(Math.round(b30to60.medianCacheHitPct), 10);
    assert.match(rep.idleGapTtl.cliffSummary, /30-60m/);

    // 3. Single-model (s1: 9 turns) vs Multi-swap (s2+s3: 7 turns)
    assert.equal(rep.sessionComparison.singleModel.sessions, 1);
    assert.equal(rep.sessionComparison.singleModel.turns, 9);
    assert.equal(rep.sessionComparison.multiSwap.sessions, 2);
    assert.equal(rep.sessionComparison.multiSwap.turns, 7);

    // 4. Rolling 5h burn-rate excludes 12h-old s3 (s1 uncached=485K, s2 uncached=200K => 685K)
    assert.equal(rep.rollingBurn5h.sessions, 2);
    assert.equal(rep.rollingBurn5h.turns, 13);
    assert.equal(rep.rollingBurn5h.swaps, 3);
    assert.equal(rep.rollingBurn5h.rawUncached, 685_000);
    assert.equal(rep.rollingBurn5h.rawUncachedPerHour, 137_000);

    const standaloneBurn = runBurn({ homeDir: tmpHome, hours: 5, nowMs });
    assert.equal(standaloneBurn.rawUncached, 685_000);
    assert.equal(standaloneBurn.sessions, 2);
    assert.equal(standaloneBurn.swapBreakdown.thinkingTierShift.count, 1);
    assert.match(formatBurnReport(standaloneBurn), /Last 5h Rolling Window/);

    // Compare integrates swapBreakdown cleanly
    const cmp = runCompare({
      homeDir: tmpHome,
      days: 1,
      since: iso(-6 * 3_600_000),
      nowMs,
    });
    assert.equal(cmp.before.swapBreakdown.frontierReturn.count, 1);
    assert.equal(cmp.after.swapBreakdown.thinkingTierShift.count, 1);
    assert.match(formatCompareReport(cmp), /Thinking-tier shift/);

    // Autopsy report renders all new sections
    const reportText = formatAutopsyReport(rep);
    assert.match(reportText, /SINGLE-MODEL \(<=1 swap\) vs\. MULTI-SWAP/);
    assert.match(reportText, /EMPIRICAL IDLE-GAP KV CACHE TTL/);
    assert.match(reportText, /LAST 5H ROLLING BURN-RATE/);
    assert.match(reportText, /THINKING SHIFT/);

    // CLI flag validation for burn
    assert.throws(() => parseFlags('burn', ['--hours', '0']), /positive number/);
    assert.deepEqual(parseFlags('burn', ['--hours', '8', '--json']), { hours: 8, json: true });
    assert.ok(true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('handoff extracts zero-token <=35-line summary and redacts API keys, tokens, env secrets, and URL credentials', () => {
  const sampleSecret =
    'Fix https://admin:s3cr3tPass@db.internal:5432 with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc1234567890.sig1234567890 ' +
    'and OPENAI_API_KEY=sk-proj-abcdef1234567890ABCDEF and GEMINI_KEY=AIzaSyDummySecretValue1234567890 ' +
    'and ghp_1234567890abcdefghij1234567890';
  const redacted = redactSecrets(sampleSecret);
  assert.ok(!redacted.includes('s3cr3tPass'));
  assert.ok(!redacted.includes('eyJhbGciOi'));
  assert.ok(!redacted.includes('sk-proj-'));
  assert.ok(!redacted.includes('AIzaSy'));
  assert.ok(!redacted.includes('ghp_'));
  assert.match(redacted, /\[REDACTED\]/);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-handoff-'));
  try {
    const sessId = 'feed1234-5678-90ab-cdef-111122223333';
    const logDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', sessId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const txPath = path.join(logDir, 'transcript.jsonl');

    const lines = [
      {
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\nRefactor auth with DATABASE_PASSWORD=myTopSecret99 and sk-live-secret1234567890abcdef\n</USER_REQUEST>`,
      },
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 15_000,
        cache_read_tokens: 120_000,
        tool_calls: [
          { name: 'edit_file', args: { Path: path.join(tmpHome, 'repo', 'src', 'auth.ts') } },
          { name: 'write_file', args: { Path: path.join(tmpHome, 'repo', 'test', 'auth.test.ts') } },
          { name: 'run_command', args: { CommandLine: 'node --test --token=supersecret99' } },
        ],
      },
      { type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\nAll tests pass' },
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 4_000,
        cache_read_tokens: 135_000,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run build' } }],
      },
      { type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\nBuild error' },
    ];
    fs.writeFileSync(txPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    const outPath = path.join(tmpHome, 'out', 'handoff.md');
    const res = runHandoff({ homeDir: tmpHome, session: 'feed1234', outFile: outPath });

    assert.equal(res.sessionId, 'feed1234');
    assert.ok(res.lineCount <= 35, `handoff must be <= 35 lines (got ${res.lineCount})`);
    assert.equal(fs.existsSync(outPath), true);

    assert.ok(!res.markdown.includes('myTopSecret99'), 'password must be redacted');
    assert.ok(!res.markdown.includes('sk-live-secret'), 'API key must be redacted');
    assert.ok(!res.markdown.includes('supersecret99'), 'CLI --token must be redacted');

    assert.match(res.markdown, /`~\/repo\/src\/auth\.ts` \(edited\)/);
    assert.match(res.markdown, /`~\/repo\/test\/auth\.test\.ts` \(written\)/);
    assert.match(res.markdown, /\[PASS\] `node --test --token=\[REDACTED\]`/);
    assert.match(res.markdown, /\[FAIL \(exit 1\)\] `npm run build`/);
    assert.match(res.markdown, /139\.0K tok/);

    // Verify extractHandoffData counts cleanly
    const data = extractHandoffData(txPath, { homeDir: tmpHome, conversationId: sessId });
    assert.equal(data.turns, 2);
    assert.equal(data.swaps, 0);
    assert.equal(formatHandoffMarkdown(data).split('\n').length <= 35, true);

    assert.throws(() => parseFlags('handoff', ['--session', '--out']), /requires a conversation ID/);
    assert.deepEqual(parseFlags('handoff', ['--session', 'feed1234', '--out', 'h.md']), {
      session: 'feed1234',
      out: 'h.md',
    });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
