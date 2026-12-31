import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEmptyStats, loadStats, recordStatsDelta, resetStats } from '../lib/stats.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DISPATCHER = path.resolve(__dirname, '..', 'hooks', 'dispatcher.mjs');

function runDispatcherAsync(eventName, payload, homeDir) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
    const child = spawn(process.execPath, [DISPATCHER, eventName], {
      shell: false,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

test('loadStats folds valid NDJSON log lines into existing snapshot, ignores malformed lines, and resetStats clears both', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-stats-log-'));
  try {
    const statsPath = path.join(tmpDir, 'agy-guard-stats.json');
    const logPath = `${statsPath}.log`;

    // Seed an existing base snapshot
    const snapshot = createEmptyStats();
    snapshot.firstEventAt = '2026-11-01T10:00:00.000Z';
    snapshot.lastEventAt = '2026-11-01T12:00:00.000Z';
    snapshot.totals.hookInvocations = 5;
    snapshot.totals.duplicateReadsBlocked = 2;
    fs.writeFileSync(statsPath, JSON.stringify(snapshot), 'utf8');

    // Append valid deltas via recordStatsDelta (lock-free)
    assert.equal(
      recordStatsDelta({ hookInvocations: 1, duplicateReadsBlocked: 3, estSavedReadTokens: 900 }, statsPath),
      true
    );
    assert.equal(fs.existsSync(logPath), true);
    assert.equal(fs.existsSync(`${statsPath}.lock`), false);

    // Inject malformed, truncated, empty, and non-delta lines into the NDJSON log
    fs.appendFileSync(
      logPath,
      [
        '{"ts":"2026-11-02T00:00:00.000Z","d":{"hookInvocations":2,"loopWarnings":1}}',
        '{"ts":"2026-11-02T01:00:00.000Z","d":{"hookInvocations":', // truncated JSON
        'not valid json at all',
        '42',
        '{"ts":"2026-10-01T00:00:00.000Z","d":{}}', // empty delta should not shift firstEventAt
        '{"ts":"2026-11-03T00:00:00.000Z","d":{"commandOverwritesApplied":4,"unknownKey":99}}',
        '',
      ].join('\n'),
      'utf8'
    );

    const loaded = loadStats(statsPath);
    assert.equal(loaded.totals.hookInvocations, 8); // 5 + 1 + 2
    assert.equal(loaded.totals.duplicateReadsBlocked, 5); // 2 + 3
    assert.equal(loaded.totals.estSavedReadTokens, 900);
    assert.equal(loaded.totals.loopWarnings, 1);
    assert.equal(loaded.totals.commandOverwritesApplied, 4);
    assert.equal(loaded.firstEventAt, '2026-11-01T10:00:00.000Z');
    assert.ok(loaded.lastEventAt >= '2026-11-03T00:00:00.000Z');

    // Reset clears both snapshot and append log cleanly
    assert.equal(resetStats(statsPath), true);
    assert.equal(fs.existsSync(logPath), false);
    const afterReset = loadStats(statsPath);
    assert.deepEqual(afterReset.totals, createEmptyStats().totals);
    assert.equal(afterReset.firstEventAt, null);
    assert.equal(afterReset.lastEventAt, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('recordStatsDelta compacts a large log on write while loadStats stays read-only', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-stats-compact-'));
  try {
    const statsPath = path.join(tmpDir, 'agy-guard-stats.json');
    const logPath = `${statsPath}.log`;

    // Write > 64 KiB of valid NDJSON lines
    const lineCount = 1200;
    const lines = [];
    for (let i = 0; i < lineCount; i++) {
      lines.push(
        JSON.stringify({
          ts: '2026-12-01T00:00:00.000Z',
          d: { hookInvocations: 1, duplicateReadsObserved: 1 },
        })
      );
    }
    fs.writeFileSync(logPath, `${lines.join('\n')}\n`, 'utf8');
    assert.ok(fs.statSync(logPath).size >= 64 * 1024, 'test log must exceed 64 KiB threshold');

    const loaded = loadStats(statsPath);
    assert.equal(loaded.totals.hookInvocations, lineCount);
    assert.equal(loaded.totals.duplicateReadsObserved, lineCount);
    assert.equal(loaded.firstEventAt, '2026-12-01T00:00:00.000Z');
    assert.equal(loaded.lastEventAt, '2026-12-01T00:00:00.000Z');

    assert.equal(fs.existsSync(statsPath), false);
    assert.equal(fs.existsSync(logPath), true);
    assert.equal(recordStatsDelta({ loopWarnings: 1 }, statsPath), true);
    // Compaction should have folded totals into statsPath and removed the oversized log
    assert.equal(fs.existsSync(statsPath), true);
    assert.equal(fs.existsSync(logPath), false);
    const snapshotOnDisk = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
    assert.equal(snapshotOnDisk.totals.hookInvocations, lineCount);
    assert.equal(snapshotOnDisk.totals.duplicateReadsObserved, lineCount);
    assert.equal(snapshotOnDisk.totals.loopWarnings, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8 concurrent PreToolUse dispatcher subprocesses record exact hookInvocations without acquiring global stats lock', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-stats-conc-'));
  try {
    const statsPath = path.join(tmpHome, '.gemini', 'config', 'agy-guard-stats.json');
    const lockPath = `${statsPath}.lock`;
    const logPath = `${statsPath}.log`;

    // Phase 1: 8 concurrent hooks across distinct sessions in a clean home directory
    const firstBurst = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        runDispatcherAsync(
          'PreToolUse',
          {
            conversationId: `conc-session-a-${i}`,
            cwd: tmpHome,
            toolCall: { name: 'grep_search', args: { Query: `q-a-${i}`, SearchPath: tmpHome } },
          },
          tmpHome
        )
      )
    );

    for (const res of firstBurst) {
      assert.equal(res.code, 0);
      assert.deepEqual(JSON.parse(res.stdout), { decision: 'allow' });
    }
    assert.equal(fs.existsSync(lockPath), false, 'no global stats lockfile should exist after hook writes');
    assert.equal(fs.existsSync(logPath), true, 'append-only stats log should be created');

    const afterFirst = loadStats(statsPath);
    assert.equal(afterFirst.totals.hookInvocations, 8);

    // Every appended line must remain compact (< 1 KiB) for atomic POSIX O_APPEND writes
    for (const line of fs.readFileSync(logPath, 'utf8').trim().split('\n')) {
      assert.ok(Buffer.byteLength(line, 'utf8') < 1024, 'each NDJSON stats line must stay under 1 KiB');
    }

    // Phase 2: Pre-create a fresh sentinel stats lockfile; lock-free writes must still record all 8 hooks
    // without touching the lockfile (this fails immediately if recordStatsDelta ever acquires statsPath.lock).
    const sentinel = 'sentinel-lock-must-not-be-touched';
    fs.writeFileSync(lockPath, sentinel, 'utf8');

    const secondBurst = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        runDispatcherAsync(
          'PreToolUse',
          {
            conversationId: `conc-session-b-${i}`,
            cwd: tmpHome,
            toolCall: { name: 'grep_search', args: { Query: `q-b-${i}`, SearchPath: tmpHome } },
          },
          tmpHome
        )
      )
    );

    for (const res of secondBurst) {
      assert.equal(res.code, 0);
      assert.deepEqual(JSON.parse(res.stdout), { decision: 'allow' });
    }
    assert.equal(fs.readFileSync(lockPath, 'utf8'), sentinel, 'global stats lockfile must not be acquired or modified');
    const afterSecond = loadStats(statsPath);
    assert.equal(afterSecond.totals.hookInvocations, 16);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
