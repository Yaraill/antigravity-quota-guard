import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  acquireSessionLock,
  createInitialState,
  loadState,
  releaseSessionLock,
  saveStateAtomic,
  syncStateWithTranscript,
} from '../lib/state.mjs';
import { normalizeRecord, readTranscriptDelta } from '../lib/transcript.mjs';

test('normalizeRecord is schema-tolerant across camelCase, snake_case, and malformed lines', () => {
  assert.equal(normalizeRecord('{bad json'), null);
  assert.equal(normalizeRecord(''), null);

  const snake = normalizeRecord(
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 4000,
      cache_read_tokens: 96000,
      output_tokens: 500,
      tool_calls: [{ name: 'read_file', args: { Path: '/a/b.js' } }],
    })
  );
  assert.equal(snake.kind, 'planner');
  assert.equal(snake.totalInput, 100000);
  assert.equal(snake.toolCalls.length, 1);

  const camel = normalizeRecord(
    JSON.stringify({
      stepType: 'MODEL_RESPONSE',
      modelName: 'gemini-4-hydrogen-high',
      usage: { inputTokens: 1200, cacheReadTokens: 8800, outputTokens: 200 },
    })
  );
  assert.equal(camel.kind, 'planner');
  assert.equal(camel.uncachedInput, 1200);
  assert.equal(camel.cacheRead, 8800);

  const cp = normalizeRecord(JSON.stringify({ type: 'CHECKPOINT', source: 'SYSTEM' }));
  assert.equal(cp.kind, 'compaction');

  // Unwrap JSON-quoted tool call arg values emitted by Antigravity transcripts
  const quoted = normalizeRecord(
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 500,
      tool_calls: [
        {
          name: 'call_mcp_tool',
          args: { ServerName: '"netlify_netlify"', Path: '"C:\\\\src\\\\app.ts"' },
        },
      ],
    })
  );
  assert.equal(quoted.toolCalls[0].args.ServerName, 'netlify_netlify');
  assert.equal(quoted.toolCalls[0].args.Path, 'C:\\src\\app.ts');
});

test('readTranscriptDelta reads incrementally, preserves aligned tail boundaries, and resets on compaction', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-t1-'));
  const tx = path.join(tmpDir, 'transcript.jsonl');

  const line1 = JSON.stringify({
    type: 'PLANNER_RESPONSE',
    model: 'gemini-4-neon-high',
    input_tokens: 10000,
    cache_read_tokens: 150000,
  });
  const partialLine2 = '{"type":"PLANNER_RESPONSE","model":"gemini-4-hydrogen-high"';
  fs.writeFileSync(tx, `${line1}\n${partialLine2}`, 'utf8');

  const state = createInitialState('conv-1');
  state.recentReads.push({ pathHash: 'abc', startLine: 1, endLine: 50, byteOffset: 0, mtimeMs: 1, size: 10, turn: 1, epoch: 0 });
  syncStateWithTranscript(state, tx);

  assert.equal(state.turnCount, 1);
  assert.equal(state.lastModel, 'gemini-4-neon-high');
  assert.equal(state.epoch, 0);
  assert.equal(state.recentReads.length, 1);

  // Finish partial line2 + append CHECKPOINT compaction step.
  const restOfLine2 = ',"input_tokens":120000,"cache_read_tokens":40000}\n';
  const line3 = JSON.stringify({ type: 'CHECKPOINT', source: 'SYSTEM' }) + '\n';
  fs.appendFileSync(tx, restOfLine2 + line3, 'utf8');

  syncStateWithTranscript(state, tx);
  assert.equal(state.turnCount, 2);
  assert.equal(state.swapCount, 1);
  assert.equal(state.lastSwapEvent.fromModel, 'gemini-4-neon-high');
  assert.equal(state.lastSwapEvent.toModel, 'gemini-4-hydrogen-high');
  assert.equal(state.epoch, 1);
  assert.equal(state.recentReads.length, 0, 'compaction must clear recentReads');

  // Aligned tail boundary test: maxInitialBytes equals exact byte length of final record -> must NOT drop it.
  const recA = JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 100 }) + '\n';
  const recB = JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high', input_tokens: 200 }) + '\n';
  const txAligned = path.join(tmpDir, 'aligned.jsonl');
  fs.writeFileSync(txAligned, recA + recB, 'utf8');
  const alignedRes = readTranscriptDelta(txAligned, 0, {
    maxInitialBytes: Buffer.byteLength(recB, 'utf8'),
  });
  assert.equal(alignedRes.events.length, 1);
  assert.equal(alignedRes.events[0].uncachedInput, 200);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('saveStateAtomic, session lock, and loadState recovery work cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-t2-'));
  const statePath = path.join(tmpDir, 'session.json');

  const lock = acquireSessionLock(statePath);
  assert.ok(lock);
  releaseSessionLock(lock);

  const st = createInitialState('conv-atomic');
  st.turnCount = 7;
  st.swapCount = 2;
  assert.equal(saveStateAtomic(statePath, st), true);

  const loaded = loadState(statePath, 'conv-atomic');
  assert.equal(loaded.turnCount, 7);
  assert.equal(loaded.swapCount, 2);

  // Corrupt JSON -> fail-open clean initial state.
  fs.writeFileSync(statePath, '{corrupted', 'utf8');
  const recovered = loadState(statePath, 'conv-atomic');
  assert.equal(recovered.turnCount, 0);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('readTranscriptDelta and syncStateWithTranscript expose telemetryGap when delta cap skips bytes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-gap-'));
  try {
    const tx = path.join(tmpDir, 'large.jsonl');
    const lineA = JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 100 }) + '\n';
    const lineB = JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 200 }) + '\n';
    const lineC = JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 300 }) + '\n';
    fs.writeFileSync(tx, lineA + lineB + lineC, 'utf8');

    const deltaRes = readTranscriptDelta(tx, 0, {
      maxInitialBytes: Buffer.byteLength(lineC, 'utf8'),
    });
    assert.equal(deltaRes.telemetryGap, true);
    assert.ok(deltaRes.skippedBytes > 0);
    assert.equal(deltaRes.events.length, 1);

    // Also test via syncStateWithTranscript + statsDelta
    const tx2 = path.join(tmpDir, 'syncgap.jsonl');
    const hugePad = 'z'.repeat(4 * 1024 * 1024 + 512);
    const bigLine = JSON.stringify({ type: 'OTHER', note: hugePad }) + '\n';
    fs.writeFileSync(tx2, bigLine + lineC, 'utf8');

    const st = createInitialState('conv-gap');
    const statsDelta = {};
    syncStateWithTranscript(st, tx2, statsDelta);
    assert.equal(st.telemetryGap, true);
    assert.equal(st.telemetryGapCount, 1);
    assert.ok(st.telemetryGapBytes > 0);
    assert.equal(statsDelta.telemetryGapEvents, 1);
    assert.ok(statsDelta.telemetryGapBytes > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
