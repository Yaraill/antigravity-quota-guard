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
