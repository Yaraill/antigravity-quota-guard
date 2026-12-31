import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseFlags } from '../bin/agy-guard.mjs';
import { formatCompareReport, resolveSplitTimestamp, runCompare } from '../lib/compare.mjs';
import { formatDoctorReport, runDoctor } from '../lib/doctor.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI = path.resolve(__dirname, '..', 'bin', 'agy-guard.mjs');

test('runCompare splits before/after windows accurately, formats side-by-side table, and stays anonymized', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-cmp-'));
  try {
    const brainDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain');
    const sessBeforeDir = path.join(brainDir, 'secret-before-1111', '.system_generated', 'logs');
    const sessAfterDir = path.join(brainDir, 'secret-after-2222', '.system_generated', 'logs');
    fs.mkdirSync(sessBeforeDir, { recursive: true });
    fs.mkdirSync(sessAfterDir, { recursive: true });

    const splitIso = '2026-11-20T00:00:00.000Z';
    const splitMs = Date.parse(splitIso);
    const beforeT1 = new Date(splitMs - 2 * 86_400_000).toISOString();
    const afterT1 = new Date(splitMs + 2 * 86_400_000).toISOString();
    const nowMs = splitMs + 5 * 86_400_000;

    // Before: high ctx (200K), 0% swap cache hit, ping-pong swap (gap=1), duplicate read (1/2)
    const beforeRecords = [
      {
        type: 'PLANNER_RESPONSE',
        created_at: beforeT1,
        model: 'gemini-4-neon-high',
        input_tokens: 100_000,
        cache_read_tokens: 100_000,
        tool_calls: [{ name: 'read_file', args: { Path: '/Users/dev/secret-proj/a.js', StartLine: 1, EndLine: 50 } }],
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: beforeT1,
        model: 'gemini-4-hydrogen-high',
        input_tokens: 200_000,
        cache_read_tokens: 0,
        tool_calls: [{ name: 'read_file', args: { Path: '/Users/dev/secret-proj/a.js', StartLine: 1, EndLine: 50 } }],
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: beforeT1,
        model: 'gemini-4-neon-high',
        input_tokens: 200_000,
        cache_read_tokens: 0,
        tool_calls: [],
      },
    ];
    fs.writeFileSync(
      path.join(sessBeforeDir, 'transcript.jsonl'),
      beforeRecords.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );

    // After: lower ctx (50K), 90% same-model cache hit, 0 duplicates, 100% same-model
    const afterRecords = [
      {
        type: 'PLANNER_RESPONSE',
        created_at: afterT1,
        model: 'gemini-4-neon-high',
        input_tokens: 5_000,
        cache_read_tokens: 45_000,
        tool_calls: [{ name: 'read_file', args: { Path: '/Users/dev/secret-proj/b.js', StartLine: 1, EndLine: 50 } }],
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: afterT1,
        model: 'gemini-4-neon-high',
        input_tokens: 5_000,
        cache_read_tokens: 45_000,
        tool_calls: [],
      },
    ];
    fs.writeFileSync(
      path.join(sessAfterDir, 'transcript.jsonl'),
      afterRecords.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );

    const res = runCompare({ homeDir: tmpHome, days: 7, since: splitIso, nowMs });
    assert.equal(res.meta.splitSource, 'custom (--since)');
    assert.equal(res.before.totalModernTurns, 3);
    assert.equal(res.before.swapTurns, 2);
    assert.equal(res.before.duplicateReadPct, 50);

    assert.equal(res.after.totalModernTurns, 2);
    assert.equal(res.after.sameModelTurns, 1);
    assert.equal(res.after.sameModelCacheHitPct, 90);
    assert.equal(res.after.duplicateReadPct, 0);

    assert.equal(res.deltas.avgContextTokens, -150_000);
    assert.equal(res.deltas.duplicateReadPct, -50);
    assert.equal(res.deltas.swapRawSharePct, -80);
    assert.equal(res.deltas.swapCacheHitPct, null, 'after had 0 swaps -> swap delta must be null (n/a)');

    const text = formatCompareReport(res);
    assert.match(text, /Before\s+After\s+Delta/);
    assert.match(text, /-50\.0 pp/);
    assert.match(text, /Swap share of raw uncached\s+80\.0%\s+0\.0%\s+-80\.0 pp/);
    assert.ok(!text.includes('secret-proj'), 'compare report must stay privacy-safe');
    assert.ok(!text.includes('secret-before-1111'));

    // Auto split resolution picks earliest timestamp from stats/plugin
    const cfgDir = path.join(tmpHome, '.gemini', 'config');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, 'agy-guard-stats.json'),
      JSON.stringify({
        version: 1,
        firstEventAt: '2026-11-18T12:00:00.000Z',
        lastEventAt: '2026-11-19T12:00:00.000Z',
        totals: { hookInvocations: 1 },
      }),
      'utf8'
    );
    const autoSplit = resolveSplitTimestamp({ homeDir: tmpHome, days: 7, nowMs });
    assert.equal(autoSplit.splitSource, 'first hook event');
    assert.equal(autoSplit.splitMs, Date.parse('2026-11-18T12:00:00.000Z'));

    // Flag validation
    assert.throws(() => parseFlags('compare', ['--days', '0']), /must be >= 1/);
    assert.throws(() => parseFlags('compare', ['--since', 'not-a-date']), /Invalid `--since`/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('compare leaves swap share undefined when all input is cached despite a swap', (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-cmp-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const filePath = path.join(tmpHome, 'transcript.jsonl');
  const turn = { type: 'PLANNER_RESPONSE', cache_read_tokens: 100, model: 'gemini-4-neon-high' };
  const records = [
    { ...turn, created_at: '2026-11-18', model: 'gemini-4-hydrogen-high', input_tokens: 100 },
    { ...turn, created_at: '2026-11-19', input_tokens: 100 },
    { ...turn, created_at: '2026-11-20', model: 'gemini-4-hydrogen-high', input_tokens: 0 },
  ];
  fs.writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n');

  const res = runCompare({ homeDir: tmpHome, since: '2026-11-20', transcriptFiles: [{ filePath }] });
  assert.equal(res.after.swapTurns, 1);
  assert.equal(res.deltas.swapRawSharePct, null);
  assert.match(formatCompareReport(res), /Swap share of raw uncached\s+50\.0%\s+n\/a\s+n\/a/);
});

test('runDoctor archives duplicate legacy GEMINI.md and repairs invalid global config safely with backups & rollback', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-doc-'));
  try {
    const geminiDir = path.join(tmpHome, '.gemini');
    const cfgDir = path.join(geminiDir, 'config');
    const mcpDir = path.join(geminiDir, 'antigravity', 'mcp');
    const logDir = path.join(geminiDir, 'antigravity', 'brain', 'doc-s1', '.system_generated', 'logs');
    const wsDir = path.join(tmpHome, 'workspace');

    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(path.join(mcpDir, 'rea'), { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    const legacyContent = '# Global Rules\nLine one rule text\nLine two rule text\n';
    const currentContent = '# Global Rules\nLine one rule text\nLine two rule text\n';
    const legacyPath = path.join(geminiDir, 'GEMINI.md');
    const currentPath = path.join(cfgDir, 'GEMINI.md');
    fs.writeFileSync(legacyPath, legacyContent, 'utf8');
    fs.writeFileSync(currentPath, currentContent, 'utf8');

    const badUserCfg = {
      contextWarnStepTokens: 0,
      duplicateReadWindowTurns: -3,
      modelTierWeights: { custom_test: 3.2 },
    };
    const userCfgPath = path.join(cfgDir, 'agy-guard.json');
    const badRaw = JSON.stringify(badUserCfg, null, 2);
    fs.writeFileSync(userCfgPath, badRaw, 'utf8');

    // Workspace override must NOT leak into repaired global agy-guard.json!
    fs.writeFileSync(path.join(wsDir, '.agy-guard.json'), JSON.stringify({ observeOnly: true }), 'utf8');

    const mcpCfgPath = path.join(cfgDir, 'mcp_config.json');
    const mcpRaw = JSON.stringify({ mcpServers: { rea: { command: 'echo' } } });
    fs.writeFileSync(mcpCfgPath, mcpRaw, 'utf8');
    fs.writeFileSync(path.join(mcpDir, 'rea', 'tool1.json'), '{"name":"t1"}', 'utf8');

    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: new Date().toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        tool_calls: [],
      }) + '\n',
      'utf8'
    );

    // 1. Read-only check touches zero files
    const check = runDoctor({ homeDir: tmpHome, cwd: wsDir, usageDays: 30, fix: false });
    assert.equal(check.fixableCount, 2);
    assert.equal(fs.existsSync(legacyPath), true);
    assert.equal(fs.readFileSync(userCfgPath, 'utf8'), badRaw);
    assert.ok(check.findings.some((f) => f.id === 'unused-active-mcp' && f.fixable === false));

    // 2. Non-TTY CLI `doctor --fix` without `--yes` refuses with exit code 1 and mutates NOTHING
    let refused = false;
    const childEnv = { ...process.env, USERPROFILE: tmpHome, HOME: tmpHome };
    try {
      execFileSync(process.execPath, [CLI, 'doctor', '--fix', '--cwd', wsDir], {
        shell: false,
        env: childEnv,
        stdio: 'pipe',
      });
    } catch (err) {
      refused = err.status === 1;
    }
    assert.equal(refused, true, 'non-interactive doctor --fix without --yes must refuse');
    assert.equal(fs.existsSync(legacyPath), true, 'must not rename legacy file without --yes');
    assert.equal(fs.readFileSync(userCfgPath, 'utf8'), badRaw, 'must not modify config without --yes');

    // 3. Verbose JSON provides the absolute backup paths used for rollback below.
    const fixOut = execFileSync(
      process.execPath,
      [CLI, 'doctor', '--fix', '--yes', '--cwd', wsDir, '--json', '--verbose'],
      {
        shell: false,
        env: childEnv,
        encoding: 'utf8',
      }
    );
    const fixed = JSON.parse(fixOut);
    assert.equal(fixed.appliedFixes.length, 2);
    assert.equal(fs.existsSync(legacyPath), false, 'legacy rule must be moved to backup');
    assert.equal(fs.existsSync(currentPath), true, 'current rule must stay intact');
    assert.equal(fs.readFileSync(mcpCfgPath, 'utf8'), mcpRaw, 'MCP config must never be altered');

    const repairedCfg = JSON.parse(fs.readFileSync(userCfgPath, 'utf8'));
    assert.equal(repairedCfg.contextWarnStepTokens, 50_000);
    assert.equal(repairedCfg.duplicateReadWindowTurns, 12);
    assert.equal(repairedCfg.modelTierWeights.custom_test, 3.2);
    assert.equal(repairedCfg.observeOnly, false, 'workspace override must not leak into global config');

    // 4. Verify backups exist and rollback restores byte-for-byte original contents
    const ruleFix = fixed.appliedFixes.find((a) => a.id === 'duplicate-global-rule');
    const cfgFix = fixed.appliedFixes.find((a) => a.id === 'invalid-user-config');
    assert.equal(fs.readFileSync(ruleFix.backupPath, 'utf8'), legacyContent);
    assert.equal(fs.readFileSync(cfgFix.backupPath, 'utf8'), badRaw);

    fs.renameSync(ruleFix.backupPath, ruleFix.originalPath);
    fs.renameSync(cfgFix.backupPath, cfgFix.originalPath);
    assert.equal(fs.readFileSync(legacyPath, 'utf8'), legacyContent);
    assert.equal(fs.readFileSync(userCfgPath, 'utf8'), badRaw);

    // 5. Formatted report renders cleanly
    assert.match(formatDoctorReport(fixed), /APPLIED FIXES/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('runDoctor does not archive legacy GEMINI.md when overlap is below threshold (<40%)', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-doc-disjoint-'));
  try {
    const geminiDir = path.join(tmpHome, '.gemini');
    const cfgDir = path.join(geminiDir, 'config');
    fs.mkdirSync(cfgDir, { recursive: true });

    const legacyPath = path.join(geminiDir, 'GEMINI.md');
    const currentPath = path.join(cfgDir, 'GEMINI.md');
    fs.writeFileSync(legacyPath, '# Legacy unique instructions\nAlpha beta\n', 'utf8');
    fs.writeFileSync(currentPath, '# Current unique instructions\nGamma delta\n', 'utf8');

    const res = runDoctor({ homeDir: tmpHome, cwd: tmpHome, fix: true });
    assert.equal(res.appliedFixes.length, 0);
    assert.equal(fs.existsSync(legacyPath), true, 'disjoint legacy file must never be archived automatically');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
