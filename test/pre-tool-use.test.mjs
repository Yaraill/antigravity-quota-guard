import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { handlePostToolUse } from '../hooks/post-tool-use.mjs';
import { handlePreToolUse, rewriteReadOnlyCommand } from '../hooks/pre-tool-use.mjs';
import { DEFAULT_CONFIG } from '../lib/config.mjs';
import { createInitialState } from '../lib/state.mjs';

test('duplicate read guard only caches confirmed PostToolUse reads, respects ByteOffset, payload.cwd, escape hatch, and compaction', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-read-'));
  const file = path.join(tmpDir, 'sample.js');
  fs.writeFileSync(file, 'line1\nline2\nline3\n', 'utf8');

  const state = createInitialState('conv-r');
  state.turnCount = 5;

  const relCall = {
    cwd: tmpDir,
    toolCall: { name: 'read_file', args: { Path: 'sample.js', StartLine: 1, EndLine: 50, ByteOffset: 0 } },
  };

  // First PreToolUse allowed; if PostToolUse had an error, it must NOT be cached as duplicate
  assert.equal(handlePreToolUse(relCall, state, DEFAULT_CONFIG).decision, 'allow');
  handlePostToolUse({ ...relCall, error: 'permission denied' }, state, DEFAULT_CONFIG);
  assert.equal(handlePreToolUse(relCall, state, DEFAULT_CONFIG).decision, 'allow');

  // Now simulate successful PostToolUse read
  handlePostToolUse(relCall, state, DEFAULT_CONFIG);
  assert.equal(state.recentReads.length, 1);
  assert.equal('path' in state.recentReads[0], false, 'raw file paths must never be stored in state');
  assert.ok(state.recentReads[0].pathHash);

  // Different ByteOffset must be allowed (next chunk of a large file)
  const chunk2 = {
    cwd: tmpDir,
    toolCall: { name: 'read_file', args: { Path: 'sample.js', StartLine: 1, EndLine: 50, ByteOffset: 1024 } },
  };
  assert.equal(handlePreToolUse(chunk2, state, DEFAULT_CONFIG).decision, 'allow');

  // Exact same read within window is denied
  state.turnCount = 7;
  const dup = handlePreToolUse(relCall, state, DEFAULT_CONFIG);
  assert.equal(dup.decision, 'deny');
  assert.match(dup.reason, /Duplicate read skipped/);

  // Escape hatch: repeating the same call overrides once
  assert.equal(handlePreToolUse(relCall, state, DEFAULT_CONFIG).decision, 'allow');

  // After compaction (epoch bump), same read is allowed immediately
  state.epoch += 1;
  state.recentReads = [];
  state.deniedReads = {};
  assert.equal(handlePreToolUse(relCall, state, DEFAULT_CONFIG).decision, 'allow');

  // After file mutation (different size/mtime), allowed immediately
  handlePostToolUse(relCall, state, DEFAULT_CONFIG);
  fs.writeFileSync(file, 'line1\nline2\nline3\nline4\n', 'utf8');
  assert.equal(handlePreToolUse(relCall, state, DEFAULT_CONFIG).decision, 'allow');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('rewriteReadOnlyCommand only touches narrow bare git commands without pipes or redirects', () => {
  assert.equal(rewriteReadOnlyCommand('git diff'), 'git diff --stat');
  assert.equal(rewriteReadOnlyCommand('git diff --staged'), 'git diff --staged --stat');
  assert.equal(rewriteReadOnlyCommand('git log'), 'git log -n 20 --oneline');
  assert.equal(rewriteReadOnlyCommand('git show HEAD~1'), 'git show --stat HEAD~1');

  assert.equal(rewriteReadOnlyCommand('git diff | head -n 20'), null);
  assert.equal(rewriteReadOnlyCommand('git diff > out.patch'), null);
  assert.equal(rewriteReadOnlyCommand('git diff && echo done'), null);
  assert.equal(rewriteReadOnlyCommand('git diff src/app.js'), null);
  assert.equal(rewriteReadOnlyCommand('git log -n 5'), null);
  assert.equal(rewriteReadOnlyCommand('npm test'), null);
  assert.equal(rewriteReadOnlyCommand('flutter test'), null);
});

test('swarm multi-worker gate prompts ask for >=2 workers and allows single worker', () => {
  const state = createInitialState('conv-s');
  const multi = handlePreToolUse(
    { toolCall: { name: 'swarm', args: { action: 'add', n: 3 } } },
    state,
    DEFAULT_CONFIG
  );
  assert.equal(multi.decision, 'ask');

  const single = handlePreToolUse(
    { toolCall: { name: 'swarm', args: { action: 'add', n: 1 } } },
    state,
    DEFAULT_CONFIG
  );
  assert.equal(single.decision, 'allow');
});

test('truncated unbounded read_file (>46KB or >800 lines) never blocks continuation slices', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-trunc-'));
  try {
    // Case A: Small bytes (<46KB) but >800 lines
    const manyLinesFile = path.join(tmpDir, 'many_lines.txt');
    const lines = Array.from({ length: 1200 }, (_, i) => `line ${i + 1}`).join('\n');
    fs.writeFileSync(manyLinesFile, lines, 'utf8');

    const state = createInitialState('conv-trunc');
    state.turnCount = 1;

    const unbounded = {
      cwd: tmpDir,
      toolCall: { name: 'read_file', args: { Path: 'many_lines.txt' } },
    };
    assert.equal(handlePreToolUse(unbounded, state, DEFAULT_CONFIG).decision, 'allow');
    handlePostToolUse(unbounded, state, DEFAULT_CONFIG);

    assert.equal(state.recentReads[0].truncated, true);
    assert.equal(state.recentReads[0].endLine, null, 'truncated unbounded read must not store MAX_SAFE_INTEGER');

    // Continuation slices must be allowed!
    state.turnCount = 2;
    const slice2 = {
      cwd: tmpDir,
      toolCall: { name: 'read_file', args: { Path: 'many_lines.txt', StartLine: 801, EndLine: 1200 } },
    };
    assert.equal(handlePreToolUse(slice2, state, DEFAULT_CONFIG).decision, 'allow');
    const sliceMid = {
      cwd: tmpDir,
      toolCall: { name: 'read_file', args: { Path: 'many_lines.txt', StartLine: 10, EndLine: 50 } },
    };
    assert.equal(handlePreToolUse(sliceMid, state, DEFAULT_CONFIG).decision, 'allow');

    // Exact same unbounded repeat is still caught (with escape hatch intact)
    assert.equal(handlePreToolUse(unbounded, state, DEFAULT_CONFIG).decision, 'deny');
    assert.equal(handlePreToolUse(unbounded, state, DEFAULT_CONFIG).decision, 'allow');

    // Case B: >46KB single-line/few-line file
    const bigFile = path.join(tmpDir, 'big.txt');
    fs.writeFileSync(bigFile, 'x'.repeat(50_000), 'utf8');
    const bigUnbounded = {
      cwd: tmpDir,
      toolCall: { name: 'read_file', args: { Path: 'big.txt' } },
    };
    handlePostToolUse(bigUnbounded, state, DEFAULT_CONFIG);
    assert.equal(
      handlePreToolUse(
        { cwd: tmpDir, toolCall: { name: 'read_file', args: { Path: 'big.txt', StartLine: 1, EndLine: 20 } } },
        state,
        DEFAULT_CONFIG
      ).decision,
      'allow'
    );

    // Case C: Small complete file (<=46KB & <=800 lines) still catches sub-slice reads
    const smallFile = path.join(tmpDir, 'small.txt');
    fs.writeFileSync(smallFile, 'a\nb\nc\nd\n', 'utf8');
    const smallFull = { cwd: tmpDir, toolCall: { name: 'read_file', args: { Path: 'small.txt' } } };
    handlePostToolUse(smallFull, state, DEFAULT_CONFIG);
    assert.equal(
      handlePreToolUse(
        { cwd: tmpDir, toolCall: { name: 'read_file', args: { Path: 'small.txt', StartLine: 1, EndLine: 2 } } },
        state,
        DEFAULT_CONFIG
      ).decision,
      'deny'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('commandOverwrite is opt-in by default and observeOnly logs detections without modifying or blocking', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-obs-'));
  try {
    const file = path.join(tmpDir, 'doc.md');
    fs.writeFileSync(file, 'hello\nworld\n', 'utf8');

    const state = createInitialState('conv-obs');
    state.turnCount = 3;

    // Default config: bare `git diff` is untouched
    const gitDiff = { toolCall: { name: 'run_command', args: { CommandLine: 'git diff' } } };
    const defaultGit = handlePreToolUse(gitDiff, state, DEFAULT_CONFIG);
    assert.deepEqual(defaultGit, { decision: 'allow' });

    // Opt-in config: rewrites bare `git diff`
    const saverCfg = { ...DEFAULT_CONFIG, commandOverwrite: true };
    const rewritten = handlePreToolUse(gitDiff, state, saverCfg);
    assert.deepEqual(rewritten, { decision: 'allow', overwrite: { CommandLine: 'git diff --stat' } });

    // observeOnly: allows duplicate read, git overwrite, and swarm without blocking or mutating deniedReads
    const readCall = { cwd: tmpDir, toolCall: { name: 'read_file', args: { Path: 'doc.md' } } };
    handlePostToolUse(readCall, state, DEFAULT_CONFIG);

    const obsCfg = { ...DEFAULT_CONFIG, observeOnly: true, commandOverwrite: true };
    const delta = {};

    const obsRead = handlePreToolUse(readCall, state, obsCfg, delta);
    assert.deepEqual(obsRead, { decision: 'allow' });
    assert.equal(Object.keys(state.deniedReads).length, 0);

    const obsGit = handlePreToolUse(gitDiff, state, obsCfg, delta);
    assert.deepEqual(obsGit, { decision: 'allow' });

    const obsSwarm = handlePreToolUse(
      { toolCall: { name: 'swarm', args: { action: 'add', n: 3 } } },
      state,
      obsCfg,
      delta
    );
    assert.deepEqual(obsSwarm, { decision: 'allow' });

    assert.equal(delta.duplicateReadsObserved, 1);
    assert.ok(delta.estObservedReadTokens >= 1);
    assert.equal(delta.commandOverwritesObserved, 1);
    assert.equal(delta.swarmGatesObserved, 1);
    assert.equal(delta.observeOnlyEvents, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
