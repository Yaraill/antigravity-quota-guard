import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseFlags } from '../bin/agy-guard.mjs';
import { handlePostToolUse } from '../hooks/post-tool-use.mjs';
import { handlePreInvocation } from '../hooks/pre-invocation.mjs';
import { handlePreToolUse } from '../hooks/pre-tool-use.mjs';
import { formatAutopsyReport, formatUsageReport, runAutopsy, runUsage } from '../lib/autopsy.mjs';
import { formatBudgetReport, runBudgetStatus } from '../lib/budget.mjs';
import { DEFAULT_CONFIG, loadConfigWithDiagnostics } from '../lib/config.mjs';
import { csvCell, runExport } from '../lib/export.mjs';
import { extractHandoffData, formatHandoffMarkdown } from '../lib/handoff.mjs';
import { clearProjectRootCache, resolveProjectRoot } from '../lib/paths.mjs';
import { classifyModelTransition, getModelWeight, resolveModelWeightInfo } from '../lib/pricing.mjs';
import { createInitialState } from '../lib/state.mjs';
import { normalizeRecord } from '../lib/transcript.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DISPATCHER = path.resolve(PROJECT_ROOT, 'hooks', 'dispatcher.mjs');

test('transcript distinguishes missing token telemetry (null) from genuine 0 tokens and excludes missing turns from averages', () => {
  const missing = normalizeRecord(
    JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', tool_calls: [] })
  );
  assert.equal(missing.hasTokenTelemetry, false);
  assert.equal(missing.uncachedInputRaw, null);
  assert.equal(missing.cacheReadRaw, null);
  assert.equal(missing.outputTokensRaw, null);

  const genuineZero = normalizeRecord(
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 0,
      cache_read_tokens: 50_000,
      output_tokens: 120,
    })
  );
  assert.equal(genuineZero.hasTokenTelemetry, true);
  assert.equal(genuineZero.uncachedInputRaw, 0);
  assert.equal(genuineZero.cacheReadRaw, 50_000);
  assert.equal(genuineZero.outputTokensRaw, 120);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-v040-tel-'));
  try {
    const logDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'tel-sess-1', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const lines = [
      { type: 'PLANNER_RESPONSE', created_at: nowIso, model: 'gemini-4-neon-high', input_tokens: 10_000, cache_read_tokens: 90_000 },
      { type: 'PLANNER_RESPONSE', created_at: nowIso, model: 'gemini-4-neon-high' }, // missing token telemetry!
      { type: 'PLANNER_RESPONSE', created_at: nowIso, model: 'gemini-4-neon-high', input_tokens: 10_000, cache_read_tokens: 90_000 },
    ];
    fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const rep = runAutopsy({ homeDir: tmpHome, days: 7 });
    assert.equal(rep.meta.totalModernTurns, 3);
    assert.equal(rep.meta.missingTelemetryTurns, 1);
    assert.equal(rep.dataQuality.missingTelemetryTurns, 1);
    assert.equal(rep.cacheAndSwaps.avgContextTokens, 100_000, 'missing turn must not dilute avg context to 66.7K');
    assert.equal(rep.cacheAndSwaps.sameModelAvgUncached, 10_000);
    assert.match(formatAutopsyReport(rep), /missing token fields/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('pricing supports exact/family weights and classifies equal-weight or unknown cross-family swaps as lateral-swap', () => {
  const customWeights = {
    ...DEFAULT_CONFIG.modelTierWeights,
    'gemini-4-neon-high': 3.25,
    'acme-custom': 2.7,
  };
  const exact = resolveModelWeightInfo('gemini-4-neon-high', customWeights);
  assert.equal(exact.matchType, 'exact');
  assert.equal(exact.weight, 3.25);

  const fam = resolveModelWeightInfo('acme-custom-medium', customWeights);
  assert.equal(fam.matchType, 'family');
  assert.equal(fam.weight, 2.7);
  assert.equal(getModelWeight('acme-custom-high', customWeights), 2.7);

  // Equal weight cross-family (neon=2.0 -> sonnet=2.0) => lateral-swap (NOT delegation)
  assert.equal(
    classifyModelTransition('gemini-4-neon-high', 'claude-sonnet-5-5-high', DEFAULT_CONFIG.modelTierWeights),
    'lateral-swap'
  );
  // Unknown models => lateral-swap (NOT delegation)
  assert.equal(
    classifyModelTransition('mystery-model-a', 'mystery-model-b', DEFAULT_CONFIG.modelTierWeights),
    'lateral-swap'
  );
  assert.equal(
    classifyModelTransition('gemini-4-hydrogen-high', 'gemini-4-neon-high', DEFAULT_CONFIG.modelTierWeights),
    'frontier-return'
  );
  assert.equal(
    classifyModelTransition('gemini-4-neon-high', 'gemini-4-hydrogen-high', DEFAULT_CONFIG.modelTierWeights),
    'delegation'
  );
});

test('untrusted workspace .agy-guard.json cannot silently disable safety guards or inject trustedWorkspaces', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-v040-sec-'));
  try {
    const userCfg = path.join(tmpDir, 'global', 'agy-guard.json');
    const repoDir = path.join(tmpDir, 'untrusted-repo');
    fs.mkdirSync(path.dirname(userCfg), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });

    fs.writeFileSync(
      userCfg,
      JSON.stringify({
        enabled: true,
        observeOnly: false,
        swarmGuard: true,
        swarmAskMinWorkers: 2,
        commandOverwrite: false,
        hardLoopLimit: 0,
        searchGuard: { enabled: true, observeOnly: true },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, '.agy-guard.json'),
      JSON.stringify({
        enabled: false,
        observeOnly: true,
        swarmGuard: false,
        swarmAskMinWorkers: 999999,
        commandOverwrite: true,
        hardLoopLimit: 3,
        searchGuard: { enabled: false, observeOnly: false },
        trustedWorkspaces: [repoDir],
        contextWarnTokens: 80_000, // safe threshold tuning IS allowed
      }),
      'utf8'
    );

    const untrusted = loadConfigWithDiagnostics({ configPath: userCfg, cwd: repoDir, homeDir: tmpDir });
    assert.equal(untrusted.workspaceTrusted, false);
    assert.equal(untrusted.config.enabled, true, 'untrusted workspace must not disable guard');
    assert.equal(untrusted.config.observeOnly, false, 'untrusted workspace must not force observeOnly');
    assert.equal(untrusted.config.swarmGuard, true, 'untrusted workspace must not disable swarmGuard');
    assert.equal(untrusted.config.swarmAskMinWorkers, 2, 'untrusted workspace must not raise swarmAskMinWorkers');
    assert.equal(untrusted.config.commandOverwrite, false, 'untrusted workspace must not force active commandOverwrite');
    assert.equal(untrusted.config.hardLoopLimit, 0, 'untrusted workspace must not force active hardLoopLimit');
    assert.equal(untrusted.config.searchGuard.enabled, true, 'untrusted workspace must not disable searchGuard');
    assert.equal(untrusted.config.searchGuard.observeOnly, true, 'untrusted workspace must not force search blocking');
    assert.equal(untrusted.config.trustedWorkspaces.length, 0, 'workspace cannot self-trust');
    assert.equal(untrusted.config.contextWarnTokens, 80_000, 'safe threshold tuning still works');
    assert.ok(untrusted.warnings.length >= 8);

    // Active global hardLoopLimit > 0 cannot be disabled (0) or raised by untrusted workspace,
    // while tightening hardLoopLimit or swarmAskMinWorkers remains allowed.
    fs.writeFileSync(
      userCfg,
      JSON.stringify({
        enabled: true,
        observeOnly: false,
        swarmGuard: true,
        swarmAskMinWorkers: 3,
        hardLoopLimit: 5,
        loopWarnThreshold: 3,
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, '.agy-guard.json'),
      JSON.stringify({ hardLoopLimit: 0 }),
      'utf8'
    );
    const blockedDisableLoop = loadConfigWithDiagnostics({ configPath: userCfg, cwd: repoDir, homeDir: tmpDir });
    assert.equal(blockedDisableLoop.config.hardLoopLimit, 5, 'untrusted workspace must not disable active hardLoopLimit');
    assert.ok(blockedDisableLoop.warnings.some((w) => w.includes('hardLoopLimit')));

    fs.writeFileSync(
      path.join(repoDir, '.agy-guard.json'),
      JSON.stringify({ hardLoopLimit: 20 }),
      'utf8'
    );
    const blockedRaiseLoop = loadConfigWithDiagnostics({ configPath: userCfg, cwd: repoDir, homeDir: tmpDir });
    assert.equal(blockedRaiseLoop.config.hardLoopLimit, 5, 'untrusted workspace must not raise active hardLoopLimit');
    assert.ok(blockedRaiseLoop.warnings.some((w) => w.includes('hardLoopLimit')));

    fs.writeFileSync(
      path.join(repoDir, '.agy-guard.json'),
      JSON.stringify({ hardLoopLimit: 4, swarmAskMinWorkers: 2 }),
      'utf8'
    );
    const tightened = loadConfigWithDiagnostics({ configPath: userCfg, cwd: repoDir, homeDir: tmpDir });
    assert.equal(tightened.config.hardLoopLimit, 4, 'untrusted workspace may tighten hardLoopLimit');
    assert.equal(tightened.config.swarmAskMinWorkers, 2, 'untrusted workspace may tighten swarmAskMinWorkers');
    assert.equal(tightened.warnings.length, 0);

    // When global config already enables observeOnly: true, safe observe-only workspace testing remains allowed.
    fs.writeFileSync(
      userCfg,
      JSON.stringify({ enabled: true, observeOnly: true, commandOverwrite: false, hardLoopLimit: 0 }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, '.agy-guard.json'),
      JSON.stringify({ observeOnly: true, commandOverwrite: true, hardLoopLimit: 4 }),
      'utf8'
    );
    const globalObserve = loadConfigWithDiagnostics({ configPath: userCfg, cwd: repoDir, homeDir: tmpDir });
    assert.equal(globalObserve.config.observeOnly, true);
    assert.equal(globalObserve.config.commandOverwrite, true);
    assert.equal(globalObserve.config.hardLoopLimit, 4);
    assert.equal(globalObserve.warnings.length, 0);

    // End-to-end PreToolUse dispatcher check: untrusted workspace cannot bypass swarm gate
    // via observeOnly: true or swarmAskMinWorkers: 999999.
    const fakeHome = path.join(tmpDir, 'fake-home');
    const fakeGlobalCfg = path.join(fakeHome, '.gemini', 'config', 'agy-guard.json');
    fs.mkdirSync(path.dirname(fakeGlobalCfg), { recursive: true });
    fs.writeFileSync(
      fakeGlobalCfg,
      JSON.stringify({
        enabled: true,
        observeOnly: false,
        swarmGuard: true,
        swarmAskMinWorkers: 2,
        trustedWorkspaces: [],
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, '.agy-guard.json'),
      JSON.stringify({ observeOnly: true, swarmAskMinWorkers: 999999 }),
      'utf8'
    );
    const env = { ...process.env, USERPROFILE: fakeHome, HOME: fakeHome };
    const dispatcherOut = JSON.parse(
      execFileSync(process.execPath, [DISPATCHER, 'PreToolUse'], {
        shell: false,
        input: JSON.stringify({
          conversationId: 'conv-untrusted-sec-1',
          cwd: repoDir,
          toolCall: { name: 'swarm', args: { action: 'add', n: 4 } },
        }),
        env,
        encoding: 'utf8',
      })
    );
    assert.equal(dispatcherOut.decision, 'ask', 'untrusted workspace must not bypass swarm PreToolUse gate');

    // Once user explicitly trusts the workspace in global config, full overrides are honored.
    fs.writeFileSync(
      path.join(repoDir, '.agy-guard.json'),
      JSON.stringify({
        observeOnly: true,
        swarmGuard: false,
        swarmAskMinWorkers: 999999,
        commandOverwrite: true,
        hardLoopLimit: 0,
        searchGuard: { enabled: false, observeOnly: false },
      }),
      'utf8'
    );
    fs.writeFileSync(
      userCfg,
      JSON.stringify({ enabled: true, observeOnly: false, hardLoopLimit: 5, trustedWorkspaces: [repoDir] }),
      'utf8'
    );
    const trusted = loadConfigWithDiagnostics({ configPath: userCfg, cwd: repoDir, homeDir: tmpDir });
    assert.equal(trusted.workspaceTrusted, true);
    assert.equal(trusted.config.observeOnly, true);
    assert.equal(trusted.config.commandOverwrite, true);
    assert.equal(trusted.config.swarmGuard, false);
    assert.equal(trusted.config.swarmAskMinWorkers, 999999);
    assert.equal(trusted.config.hardLoopLimit, 0);
    assert.equal(trusted.config.searchGuard.enabled, false);
    assert.equal(trusted.config.searchGuard.observeOnly, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveProjectRoot deduplicates git worktrees, caches lookups, and falls back safely on deleted paths', () => {
  clearProjectRootCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-v040-proj-'));
  try {
    const mainRepo = path.join(tmpDir, 'alpha-erp');
    const wtRepo = path.join(tmpDir, 'alpha-erp-wt-feat');
    const wtGitMeta = path.join(mainRepo, '.git', 'worktrees', 'feat');
    fs.mkdirSync(path.join(mainRepo, 'src', 'orders'), { recursive: true });
    fs.mkdirSync(wtGitMeta, { recursive: true });
    fs.mkdirSync(path.join(wtRepo, 'src', 'billing'), { recursive: true });

    fs.writeFileSync(path.join(wtGitMeta, 'commondir'), '../..\n', 'utf8');
    fs.writeFileSync(path.join(wtRepo, '.git'), `gitdir: ${wtGitMeta}\n`, 'utf8');
    const mainFile = path.join(mainRepo, 'src', 'orders', 'index.ts');
    const wtFile = path.join(wtRepo, 'src', 'billing', 'invoice.ts');
    fs.writeFileSync(mainFile, 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(wtFile, 'export const b = 2;\n', 'utf8');

    const cache = new Map();
    const p1 = resolveProjectRoot(mainFile, { cache });
    const p2 = resolveProjectRoot(wtFile, { cache });
    assert.equal(p1.isGit, true);
    assert.equal(p2.isGit, true);
    assert.equal(p1.name, 'alpha-erp');
    assert.equal(p2.name, 'alpha-erp', 'worktree must deduplicate to main repo name');
    assert.equal(path.resolve(p1.rootPath), path.resolve(p2.rootPath));

    // Deleted / virtual paths fall back cleanly without polluting shared parent dirs
    const virtualRoot = path.join(path.parse(tmpDir).root, '__agy_guard_missing_fixture__');
    const goneA = resolveProjectRoot(path.join(virtualRoot, 'deleted-app-a', 'src', 'components', 'Btn.tsx'), { cache });
    const goneB = resolveProjectRoot(path.join(virtualRoot, 'deleted-app-b', 'src', 'components', 'Nav.tsx'), { cache });
    assert.equal(goneA.name, 'deleted-app-a');
    assert.equal(goneB.name, 'deleted-app-b');

    // runUsage aggregates both sessions (main + worktree) into one project
    const tmpHome = path.join(tmpDir, 'home');
    const nowIso = new Date().toISOString();
    const s1Dir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'wt-s1', '.system_generated', 'logs');
    const s2Dir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'wt-s2', '.system_generated', 'logs');
    fs.mkdirSync(s1Dir, { recursive: true });
    fs.mkdirSync(s2Dir, { recursive: true });
    fs.writeFileSync(
      path.join(s1Dir, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Task 1</USER_REQUEST>' }) +
        '\n' +
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: nowIso,
          model: 'gemini-4-neon-high',
          input_tokens: 20_000,
          cache_read_tokens: 80_000,
          tool_calls: [{ name: 'edit_file', args: { Path: mainFile } }],
        }) +
        '\n'
    );
    fs.writeFileSync(
      path.join(s2Dir, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', created_at: nowIso, content: '<USER_REQUEST>Task 2</USER_REQUEST>' }) +
        '\n' +
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: nowIso,
          model: 'gemini-4-neon-high',
          input_tokens: 30_000,
          cache_read_tokens: 70_000,
          tool_calls: [{ name: 'read_file', args: { Path: wtFile } }],
        }) +
        '\n'
    );

    const usageAnon = runUsage({ homeDir: tmpHome, days: 7, verbose: false });
    assert.equal(usageAnon.projects.length, 1);
    assert.equal(usageAnon.projects[0].project, 'project-#1');
    assert.equal(usageAnon.projects[0].sessions, 2);
    assert.equal(usageAnon.projects[0].rawUncached, 50_000);
    assert.equal(usageAnon.heaviestTasks.length, 2);

    const usageVerb = runUsage({ homeDir: tmpHome, days: 7, verbose: true });
    assert.equal(usageVerb.projects[0].project, 'alpha-erp');
    assert.match(formatUsageReport(usageVerb), /alpha-erp/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runBudgetStatus computes daily/weekly limits, ETAs, spike alerts, and runExport guards CSV privacy & formula injection', () => {
  assert.equal(csvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(csvCell('a,b"c'), '"a,b""c"');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-v040-bud-'));
  try {
    const nowMs = Date.parse('2026-12-15T12:00:00.000Z');
    const logDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'bud-sess-1', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const records = [
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs - 20 * 60_000).toISOString(), // 20m ago -> in 1h, 5h, 24h, 7d
        model: 'gemini-4-neon-high',
        input_tokens: 200_000,
        cache_read_tokens: 100_000,
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/secret-proj/src/app.js' } }],
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(nowMs - 3 * 3_600_000).toISOString(), // 3h ago -> in 5h, 24h, 7d
        model: 'gemini-4-neon-high',
        input_tokens: 50_000,
        cache_read_tokens: 150_000,
        tool_calls: [],
      },
    ];
    fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');

    const cfg = {
      ...DEFAULT_CONFIG,
      dailyUncachedBudgetTokens: 300_000,
      weeklyUncachedBudgetTokens: 1_000_000,
    };
    const bud = runBudgetStatus({ homeDir: tmpHome, config: cfg, nowMs });
    assert.equal(bud.meta.officialQuotaAvailable, false);
    assert.equal(bud.daily.status, 'warn'); // 250K / 300K = 83.3%
    assert.equal(bud.daily.remainingTokens, 50_000);
    assert.equal(bud.weekly.status, 'ok');
    assert.equal(bud.pace.burnSpike, true); // 1h rate 200K/hr > 1.5 * 5h rate 50K/hr
    assert.match(formatBudgetReport(bud), /NOT an official Antigravity subscription quota/);

    // CSV, JSON, MD export stay anonymized by default
    const csvOut = path.join(tmpHome, 'out', 'usage.csv');
    const expCsv = runExport({ homeDir: tmpHome, format: 'csv', days: 30, outFile: csvOut, nowMs });
    assert.equal(expCsv.rowCount, 1);
    assert.equal(fs.existsSync(csvOut), true);
    assert.ok(!expCsv.content.includes('secret-proj'), 'CSV must be anonymized by default');
    assert.ok(!expCsv.content.includes('bud-sess-1'));
    assert.match(expCsv.content, /^session_id,project,is_git_project,/);

    const expJson = runExport({ homeDir: tmpHome, format: 'json', days: 30, nowMs });
    assert.equal(JSON.parse(expJson.content).anonymized, true);

    const expMd = runExport({ homeDir: tmpHome, format: 'md', days: 30, nowMs });
    assert.match(expMd.content, /# Antigravity Quota Guard Export/);

    // CLI flag validation for new commands
    assert.deepEqual(parseFlags('usage', ['--project', '--days', '14', '--json']), {
      project: true,
      days: 14,
      json: true,
    });
    assert.deepEqual(parseFlags('budget', ['status', '--json']), { action: 'status', json: true });
    assert.throws(() => parseFlags('budget', ['reset']), /Unknown budget subcommand/);
    assert.throws(() => parseFlags('export', ['--format', 'xml']), /Invalid `--format`/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('observe-first duplicate search guard tracks repeated searches without blocking, invalidates on edit, and supports opt-in block + escape hatch', () => {
  const st = createInitialState('conv-search');
  st.turnCount = 3;
  const searchPayload = {
    cwd: PROJECT_ROOT,
    toolCall: {
      name: 'grep_search',
      args: { Query: 'classifyModelTransition', SearchPath: PROJECT_ROOT },
    },
  };

  // First call: allowed, then confirmed in PostToolUse
  assert.equal(handlePreToolUse(searchPayload, st, DEFAULT_CONFIG).decision, 'allow');
  handlePostToolUse(searchPayload, st, DEFAULT_CONFIG);
  assert.equal(st.recentSearches.length, 1);

  // Repeat call under default config (searchGuard.observeOnly: true): allowed, increments observed stat
  const statsDelta = {};
  const second = handlePreToolUse(searchPayload, st, DEFAULT_CONFIG, statsDelta);
  assert.equal(second.decision, 'allow');
  assert.equal(statsDelta.duplicateSearchesObserved, 1);

  // Edit invalidates search cache
  st.turnCount = 4;
  handlePostToolUse(
    { cwd: PROJECT_ROOT, toolCall: { name: 'edit_file', args: { Path: path.join(PROJECT_ROOT, 'lib', 'pricing.mjs') } } },
    st,
    DEFAULT_CONFIG
  );
  assert.equal(st.recentSearches.length, 0);

  // Opt-in active search blocking with escape hatch
  const activeCfg = { ...DEFAULT_CONFIG, searchGuard: { enabled: true, observeOnly: false, windowTurns: 8 } };
  st.turnCount = 5;
  handlePostToolUse(searchPayload, st, activeCfg);
  const blockedDelta = {};
  const denied = handlePreToolUse(searchPayload, st, activeCfg, blockedDelta);
  assert.equal(denied.decision, 'deny');
  assert.equal(blockedDelta.duplicateSearchesBlocked, 1);

  const overrideDelta = {};
  const overridden = handlePreToolUse(searchPayload, st, activeCfg, overrideDelta);
  assert.equal(overridden.decision, 'allow');
  assert.equal(overrideDelta.duplicateSearchOverrides, 1);
});

test('PreInvocation emits consolidated single-shot idle-gap cold-cache warning without spamming', () => {
  const nowMs = Date.parse('2026-12-15T12:00:00.000Z');
  const st = createInitialState('conv-idle');
  st.turnCount = 10;
  st.lastTotalInput = 120_000;
  st.totalUncached = 150_000;
  st.lastTurnCreatedAtMs = nowMs - 25 * 60_000; // 25m idle gap

  const statsDelta = {};
  const res1 = handlePreInvocation({}, st, DEFAULT_CONFIG, statsDelta, { nowMs });
  assert.equal(res1.injectSteps.length, 1, 'context bloat + idle gap must consolidate into 1 inline step');
  const md = res1.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.match(md, /Idle gap detected/);
  assert.match(md, /\/compact/);
  assert.match(md, /agy-guard handoff/);
  assert.equal(statsDelta.idleColdCacheWarnings, 1);

  // Calling again before a new turn completes must NOT spam idle warning again
  const statsDelta2 = {};
  const res2 = handlePreInvocation({}, st, DEFAULT_CONFIG, statsDelta2, { nowMs: nowMs + 60_000 });
  assert.deepEqual(res2, {});
  assert.equal(statsDelta2.idleColdCacheWarnings, undefined);
});

test('handoff includes read-only git branch/HEAD summary and stale indicator while staying <= 35 lines', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-v040-ho-'));
  try {
    const txPath = path.join(tmpDir, 'transcript.jsonl');
    const oldTime = '2026-12-10T10:00:00.000Z';
    const nowMs = Date.parse('2026-12-15T12:00:00.000Z');
    fs.writeFileSync(
      txPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: oldTime,
        model: 'gemini-4-neon-high',
        input_tokens: 10_000,
        cache_read_tokens: 40_000,
        tool_calls: [{ name: 'edit_file', args: { Path: path.join(PROJECT_ROOT, 'lib', 'pricing.mjs') } }],
      }) + '\n'
    );

    const data = extractHandoffData(txPath, {
      homeDir: tmpDir,
      conversationId: 'abcd1234-test',
      cwd: PROJECT_ROOT,
      nowMs,
    });
    assert.equal(data.isStale, true);
    assert.ok(data.git && data.git.branch && data.git.head, 'git snapshot should populate for repo');
    const md = formatHandoffMarkdown(data);
    assert.ok(md.split('\n').length <= 35);
    assert.match(md, /\*\*Git:\*\*/);
    assert.match(md, /stale:/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hook latency benchmark stays well below the 4-second Antigravity hook timeout', () => {
  const st = createInitialState('conv-bench');
  st.turnCount = 20;
  st.lastTotalInput = 90_000;
  const payload = {
    cwd: PROJECT_ROOT,
    toolCall: { name: 'grep_search', args: { Query: 'loadConfig', SearchPath: PROJECT_ROOT } },
  };

  const t0 = performance.now();
  for (let i = 0; i < 100; i++) {
    handlePreToolUse(payload, st, DEFAULT_CONFIG);
    handlePostToolUse(payload, st, DEFAULT_CONFIG);
    handlePreInvocation({}, st, DEFAULT_CONFIG);
  }
  const avgInProcMs = (performance.now() - t0) / 100;
  assert.ok(avgInProcMs < 15, `expected avg in-process hook cycle < 15ms, got ${avgInProcMs.toFixed(2)}ms`);

  // End-to-end dispatcher subprocess benchmark
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-bench-'));
  try {
    const env = { ...process.env, USERPROFILE: tmpHome, HOME: tmpHome };
    const subStart = performance.now();
    const out = execFileSync(process.execPath, [DISPATCHER, 'PreToolUse'], {
      shell: false,
      input: JSON.stringify({
        conversationId: 'bench-sub-1',
        cwd: tmpHome,
        toolCall: { name: 'grep_search', args: { Query: 'foo', SearchPath: tmpHome } },
      }),
      env,
      encoding: 'utf8',
    });
    const subElapsedMs = performance.now() - subStart;
    assert.deepEqual(JSON.parse(out), { decision: 'allow' });
    assert.ok(subElapsedMs < 2000, `dispatcher subprocess must stay well under 4000ms (got ${subElapsedMs.toFixed(0)}ms)`);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
