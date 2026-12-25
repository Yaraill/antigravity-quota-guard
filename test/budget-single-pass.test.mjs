import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runBurn } from '../lib/autopsy.mjs';
import { formatBudgetReport, runBudgetStatus } from '../lib/budget.mjs';
import { DEFAULT_CONFIG } from '../lib/config.mjs';

test('runBudgetStatus matches four-pass runBurn totals across all windows, edge cases, and custom weights', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-budget-parity-'));
  try {
    const nowMs = Date.parse('2026-12-15T12:00:00.000Z');

    const sess1Dir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'sess-mixed', '.system_generated', 'logs');
    const sess2Dir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'sess-fallback', '.system_generated', 'logs');
    fs.mkdirSync(sess1Dir, { recursive: true });
    fs.mkdirSync(sess2Dir, { recursive: true });

    const sess1Records = [
      // Non-planner events (should be ignored)
      { type: 'USER_INPUT', created_at: new Date(nowMs - 10 * 60_000).toISOString() },
      { type: 'COMPACTION', created_at: new Date(nowMs - 15 * 60_000).toISOString() },
      { type: 'OTHER_EVENT', created_at: new Date(nowMs - 12 * 60_000).toISOString() },
      // Future / exact boundary (>= nowMs, excluded from all windows)
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 99_999,
        cache_read_tokens: 99_999,
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs + 60_000).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 88_888,
        cache_read_tokens: 88_888,
      },
      // Within 1h (counts in 1h, 5h, 24h, 7d)
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs - 25 * 60_000).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 45_000,
        cache_read_tokens: 155_000,
      },
      // Exact 1h boundary (inclusive: counts in 1h, 5h, 24h, 7d)
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs - 3_600_000).toISOString(),
        model: 'claude-sonnet-5-5-medium',
        input_tokens: 12_345,
        cache_read_tokens: 50_000,
      },
      // UNKNOWN model (excluded)
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs - 30 * 60_000).toISOString(),
        model: 'UNKNOWN',
        input_tokens: 77_777,
        cache_read_tokens: 77_777,
      },
      // Missing token telemetry (excluded)
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs - 20 * 60_000).toISOString(),
        model: 'gemini-4-neon-high',
        output_tokens: 500,
      },
      // Within 5h only (counts in 5h, 24h, 7d)
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs - 3 * 3_600_000).toISOString(),
        model: 'gemini-4-hydrogen-medium',
        input_tokens: 30_000,
        cache_read_tokens: 120_000,
      },
      // Within 24h only (counts in 24h, 7d)
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs - 14 * 3_600_000).toISOString(),
        model: 'gemini-4-carbon-high',
        input_tokens: 80_000,
        cache_read_tokens: 200_000,
      },
      // Within 7d only (counts in 7d)
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs - 4 * 86_400_000).toISOString(),
        model: 'custom-model-v1',
        input_tokens: 110_000,
        cache_read_tokens: 90_000,
      },
      // Older than 7d (excluded from all windows)
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs - 8 * 86_400_000).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 500_000,
        cache_read_tokens: 500_000,
      },
    ];

    const sess2Records = [
      // Missing created_at -> falls back to fileInfo.mtimeMs (or null if mtimeMs is falsy)
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 15_000,
        cache_read_tokens: 35_000,
      },
    ];

    const file1 = path.join(sess1Dir, 'transcript.jsonl');
    const file2 = path.join(sess2Dir, 'transcript.jsonl');
    fs.writeFileSync(file1, sess1Records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(file2, sess2Records.map((r) => JSON.stringify(r)).join('\n') + '\n');

    const cfg = {
      ...DEFAULT_CONFIG,
      dailyUncachedBudgetTokens: 250_000,
      weeklyUncachedBudgetTokens: 1_000_000,
      modelTierWeights: {
        ...DEFAULT_CONFIG.modelTierWeights,
        'custom-model-v1': 4.5,
      },
    };

    // Test both with mtimeMs fallback (2h ago -> in 5h, 24h, 7d) and null mtimeMs (in all 4 windows)
    for (const fallbackMtimeMs of [nowMs - 2 * 3_600_000, 0]) {
      const files = [
        { surface: 'antigravity', conversationId: 'sess-mixed', filePath: file1, mtimeMs: nowMs - 1_000, size: 100 },
        { surface: 'antigravity', conversationId: 'sess-fallback', filePath: file2, mtimeMs: fallbackMtimeMs, size: 100 },
      ];

      const burn1h = runBurn({ homeDir: tmpHome, hours: 1, nowMs, config: cfg, transcriptFiles: files });
      const burn5h = runBurn({ homeDir: tmpHome, hours: 5, nowMs, config: cfg, transcriptFiles: files });
      const burn24h = runBurn({ homeDir: tmpHome, hours: 24, nowMs, config: cfg, transcriptFiles: files });
      const burn7d = runBurn({ homeDir: tmpHome, hours: 24 * 7, nowMs, config: cfg, transcriptFiles: files });

      const actual = runBudgetStatus({ homeDir: tmpHome, config: cfg, nowMs, transcriptFiles: files });

      assert.equal(actual.pace.last1hRawUncached, burn1h.rawUncached);
      assert.equal(actual.pace.last1hRatePerHour, burn1h.rawUncachedPerHour);
      assert.equal(actual.pace.last5hRawUncached, burn5h.rawUncached);
      assert.equal(actual.pace.last5hRatePerHour, burn5h.rawUncachedPerHour);
      assert.equal(actual.pace.last5hWeightedPerHour, burn5h.weightedScorePerHour);
      assert.equal(actual.pace.last5hCacheHitPct, burn5h.cacheHitPct);
      assert.equal(actual.daily.usedUncached, burn24h.rawUncached);
      assert.equal(actual.weekly.usedUncached, burn7d.rawUncached);

      const expectedSpike =
        burn1h.rawUncachedPerHour >= 20_000 &&
        (burn5h.rawUncachedPerHour === 0 || burn1h.rawUncachedPerHour > burn5h.rawUncachedPerHour * 1.5);
      assert.equal(actual.pace.burnSpike, expectedSpike);

      const formatted = formatBudgetReport(actual);
      assert.match(formatted, /agy-guard budget status/);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('runBudgetStatus scans each transcript file at most once per call (no 4-pass regression)', (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-budget-single-pass-'));
  try {
    const nowMs = Date.parse('2026-12-15T12:00:00.000Z');
    const filePaths = [];

    for (let i = 0; i < 4; i++) {
      const logDir = path.join(
        tmpHome,
        '.gemini',
        'antigravity',
        'brain',
        `single-pass-sess-${i}`,
        '.system_generated',
        'logs'
      );
      fs.mkdirSync(logDir, { recursive: true });
      const filePath = path.join(logDir, 'transcript.jsonl');
      const rec = {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs - (i + 1) * 30 * 60_000).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 10_000 * (i + 1),
        cache_read_tokens: 20_000 * (i + 1),
      };
      fs.writeFileSync(filePath, JSON.stringify(rec) + '\n');
      filePaths.push(filePath);
    }

    const openCounts = new Map();
    const origOpenSync = fs.openSync;
    t.mock.method(fs, 'openSync', (targetPath, ...rest) => {
      if (typeof targetPath === 'string' && filePaths.includes(targetPath)) {
        openCounts.set(targetPath, (openCounts.get(targetPath) || 0) + 1);
      }
      return origOpenSync.call(fs, targetPath, ...rest);
    });

    const result = runBudgetStatus({ homeDir: tmpHome, config: DEFAULT_CONFIG, nowMs });

    assert.equal(result.weekly.usedUncached, 100_000);
    assert.equal(openCounts.size, filePaths.length);
    for (const fp of filePaths) {
      assert.equal(
        openCounts.get(fp),
        1,
        `Expected ${fp} to be opened exactly once, got ${openCounts.get(fp)}`
      );
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
