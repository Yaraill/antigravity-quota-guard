import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installPlugin, parseFlags } from '../bin/agy-guard.mjs';
import { formatAuditReport, runAudit } from '../lib/audit.mjs';
import { formatAutopsyReport, runAutopsy } from '../lib/autopsy.mjs';
import { applyConfigProfile, loadConfigWithDiagnostics } from '../lib/config.mjs';
import { createEmptyStats, formatStatsReport, loadStats, recordStatsDelta, resetStats } from '../lib/stats.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DISPATCHER = path.resolve(PROJECT_ROOT, 'hooks', 'dispatcher.mjs');
const CLI = path.resolve(PROJECT_ROOT, 'bin', 'agy-guard.mjs');

test('runAutopsy anonymizes session/project names by default, filters by event timestamp, and highlights frontier returns', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-autopsy-'));
  const logDir = path.join(
    tmpHome,
    '.gemini',
    'antigravity',
    'brain',
    'abcdef12-3456-7890-abcd-ef1234567890',
    '.system_generated',
    'logs'
  );
  fs.mkdirSync(logDir, { recursive: true });
  const tx = path.join(logDir, 'transcript.jsonl');

  const nowIso = new Date().toISOString();
  const oldIso = '2020-01-01T00:00:00Z';

  const records = [
    {
      type: 'PLANNER_RESPONSE',
      created_at: oldIso,
      model: 'gemini-4-neon-high',
      input_tokens: 99999,
      cache_read_tokens: 0,
      output_tokens: 100,
      tool_calls: [],
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      model: 'gemini-4-neon-high',
      input_tokens: 15000,
      cache_read_tokens: 0,
      output_tokens: 500,
      tool_calls: [{ name: 'read_file', args: { Path: '/Users/alice/secret-fintech-app/src/main.ts', StartLine: 1, EndLine: 100 } }],
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      model: 'gemini-4-hydrogen-high',
      input_tokens: 80000,
      cache_read_tokens: 10000,
      output_tokens: 400,
      tool_calls: [{ name: 'read_file', args: { Path: '/Users/alice/secret-fintech-app/src/main.ts', StartLine: 1, EndLine: 100 } }],
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      model: 'gemini-4-neon-high',
      input_tokens: 160000,
      cache_read_tokens: 15000,
      output_tokens: 600,
      tool_calls: [],
    },
  ];
  fs.writeFileSync(tx, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  // With --days 7, the 2020 event must be excluded from raw totals!
  const masked7d = runAutopsy({ homeDir: tmpHome, days: 7, verbose: false });
  assert.equal(masked7d.cacheAndSwaps.totalRawUncached, 255000);
  assert.equal(masked7d.cacheAndSwaps.swapTurns, 2);
  assert.equal(masked7d.wastePatterns.duplicateReads, 1);
  assert.equal(masked7d.heaviestSessions[0].id, 'session-#1');
  assert.equal(masked7d.heaviestSessions[0].project, 'project-#1');

  const formatted = formatAutopsyReport(masked7d);
  assert.ok(!formatted.includes('secret-fintech-app'), 'masked report must hide project names');
  assert.ok(!formatted.includes('abcdef12'), 'masked report must hide conversation IDs');
  assert.match(formatted, /FRONTIER RETURN/);
  assert.match(formatted, /Relative Tier Estimate/);

  const verboseReport = runAutopsy({ homeDir: tmpHome, all: true, verbose: true });
  assert.equal(verboseReport.heaviestSessions[0].project, 'secret-fintech-app');
  assert.equal(verboseReport.heaviestSessions[0].id, 'abcdef12-3456-7890-abcd-ef1234567890');

  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('runAudit requires >=40% overlap for duplicate warnings, reads workspace MCP config, and ranks top skill sources', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-audit-'));
  const wsDir = path.join(tmpHome, 'my-ws');
  const geminiDir = path.join(tmpHome, '.gemini');
  const cfgDir = path.join(geminiDir, 'config');
  const mcpDir = path.join(geminiDir, 'antigravity', 'mcp');
  const pluginsDir = path.join(cfgDir, 'plugins');

  fs.mkdirSync(path.join(wsDir, '.agents'), { recursive: true });
  fs.mkdirSync(path.join(mcpDir, 'rea'), { recursive: true });
  fs.mkdirSync(path.join(mcpDir, 'ws_mcp'), { recursive: true });
  fs.mkdirSync(path.join(mcpDir, 'stale_plugin_server'), { recursive: true });
  fs.mkdirSync(path.join(pluginsDir, 'stale_plugin'), { recursive: true });
  fs.mkdirSync(path.join(pluginsDir, 'heavy_plugin', 'skills', 's1'), { recursive: true });
  fs.mkdirSync(path.join(cfgDir, 'skills', 'user-skill'), { recursive: true });

  // Disjoint global rules (0% overlap) must NOT trigger duplicateGlobalRule warning!
  fs.writeFileSync(path.join(geminiDir, 'GEMINI.md'), '# Legacy unique content\nAlpha beta gamma\n', 'utf8');
  fs.writeFileSync(path.join(cfgDir, 'GEMINI.md'), '# Current different content\nDelta epsilon zeta\n', 'utf8');
  fs.writeFileSync(
    path.join(cfgDir, 'mcp_config.json'),
    JSON.stringify({ mcpServers: { rea: { command: 'echo' } } }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, '.agents', 'mcp_config.json'),
    JSON.stringify({ mcpServers: { ws_mcp: { command: 'echo' } } }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(cfgDir, 'config.json'),
    JSON.stringify({ plugins: { stale_plugin: { enabled: false }, heavy_plugin: { enabled: true } } }),
    'utf8'
  );
  fs.writeFileSync(path.join(mcpDir, 'rea', 'tool1.json'), '{"name":"t1"}', 'utf8');
  fs.writeFileSync(path.join(mcpDir, 'ws_mcp', 'tool2.json'), '{"name":"t2"}', 'utf8');
  fs.writeFileSync(path.join(mcpDir, 'stale_plugin_server', 't3.json'), '{"name":"t3"}', 'utf8');
  fs.writeFileSync(
    path.join(pluginsDir, 'heavy_plugin', 'skills', 's1', 'SKILL.md'),
    `---\nname: s1\ndescription: ${'Heavy skill description text '.repeat(25)}\n---\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(cfgDir, 'skills', 'user-skill', 'SKILL.md'),
    '---\nname: user-skill\ndescription: Short user skill\n---\n',
    'utf8'
  );

  const auditDisjoint = runAudit({ homeDir: tmpHome, cwd: wsDir });
  assert.equal(auditDisjoint.rules.duplicateGlobalRule, null);
  assert.ok(auditDisjoint.rules.coexistingGlobalRules);
  assert.equal(auditDisjoint.mcp.active.length, 2, 'must recognize both global and workspace MCP');
  assert.equal(auditDisjoint.mcp.inactiveCount, 1);
  assert.equal(auditDisjoint.skillsAndPlugins.topSkillSources[0].source, 'plugin:heavy_plugin');

  const text = formatAuditReport(auditDisjoint);
  assert.ok(!text.includes('DUPLICATE GLOBAL RULE DETECTED'));
  assert.match(text, /Top skill token sources/);
  assert.match(text, /plugin:heavy_plugin/);

  // Now make global rules identical -> must trigger DUPLICATE warning
  const dupText = '# Global Engineering Rules\nRule line one for testing similarity\nRule line two for testing similarity\n';
  fs.writeFileSync(path.join(geminiDir, 'GEMINI.md'), dupText.replace(/\n/g, '\r\n'), 'utf8');
  fs.writeFileSync(path.join(cfgDir, 'GEMINI.md'), dupText, 'utf8');
  const auditDup = runAudit({ homeDir: tmpHome, cwd: wsDir });
  assert.ok(auditDup.rules.duplicateGlobalRule);
  assert.equal(auditDup.rules.duplicateGlobalRule.similarityPct, 100);

  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('CLI flag validation rejects bad flags and installPlugin copies only curated files', () => {
  assert.throws(() => parseFlags('autopsy', ['--days', '--json']), /requires a non-negative number/);
  assert.throws(() => parseFlags('autopsy', ['--unknown']), /Unknown or unsupported flag/);
  assert.throws(() => parseFlags('bogus', []), /Unknown command/);

  // Subprocess CLI exit code 1 on bad flag
  let failed = false;
  try {
    execFileSync(process.execPath, [CLI, 'autopsy', '--days', 'abc'], { stdio: 'pipe' });
  } catch (err) {
    failed = err.status === 1;
  }
  assert.equal(failed, true);

  // Curated staged install skips test/ and untracked files
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-inst-'));
  const dst = installPlugin({ srcRoot: PROJECT_ROOT, homeDir: tmpHome });
  assert.equal(fs.existsSync(path.join(dst, 'plugin.json')), true);
  assert.equal(fs.existsSync(path.join(dst, 'hooks.json')), true);
  assert.equal(fs.existsSync(path.join(dst, 'LICENSE')), true);
  assert.equal(fs.existsSync(path.join(dst, 'test')), false, 'test/ must never be copied into installed plugin');
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('dispatcher subprocess fails open on malformed stdin for PreToolUse and PreInvocation', () => {
  const outTool = execFileSync(process.execPath, [DISPATCHER, 'PreToolUse'], {
    input: '{not valid json',
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(outTool), { decision: 'allow' });

  const outInv = execFileSync(process.execPath, [DISPATCHER, 'PreInvocation'], {
    input: '{not valid json',
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(outInv), {});
});

test('runAutopsy ignores post-edit re-reads as duplicates and reports telemetry gaps', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-autopsy-edit-'));
  try {
    const logDir = path.join(
      tmpHome,
      '.gemini',
      'antigravity',
      'brain',
      'edit-sess-01',
      '.system_generated',
      'logs'
    );
    fs.mkdirSync(logDir, { recursive: true });
    const tx = path.join(logDir, 'transcript.jsonl');
    const nowIso = new Date().toISOString();

    const records = [
      {
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 0,
        tool_calls: [
          { name: 'read_file', args: { Path: '/tmp/app/index.js', StartLine: 1, EndLine: 50 } },
          { name: 'edit_file', args: { Path: '/tmp/app/index.js' } },
          { name: 'read_file', args: { Path: '/tmp/app/index.js', StartLine: 1, EndLine: 50 } },
        ],
      },
    ];
    fs.writeFileSync(tx, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const rep = runAutopsy({ homeDir: tmpHome, days: 7 });
    assert.equal(rep.wastePatterns.totalReads, 2);
    assert.equal(rep.wastePatterns.duplicateReads, 0, 'post-edit read must not count as duplicate');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('runAudit detects unused active MCP servers from 30d transcripts and preserves used ones', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-dead-mcp-'));
  try {
    const geminiDir = path.join(tmpHome, '.gemini');
    const cfgDir = path.join(geminiDir, 'config');
    const mcpDir = path.join(geminiDir, 'antigravity', 'mcp');
    const logDir = path.join(geminiDir, 'antigravity', 'brain', 'sess-mcp-1', '.system_generated', 'logs');

    fs.mkdirSync(path.join(mcpDir, 'rea'), { recursive: true });
    fs.mkdirSync(path.join(mcpDir, 'netlify_netlify'), { recursive: true });
    fs.mkdirSync(path.join(mcpDir, 'chrome_devtools'), { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });

    fs.writeFileSync(
      path.join(cfgDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          rea: { command: 'echo' },
          netlify_netlify: { command: 'echo' },
          chrome_devtools: { command: 'echo' },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(mcpDir, 'rea', 'tool1.json'), '{"name":"t1"}', 'utf8');
    fs.writeFileSync(path.join(mcpDir, 'netlify_netlify', 'tool2.json'), '{"name":"t2"}', 'utf8');
    fs.writeFileSync(path.join(mcpDir, 'chrome_devtools', 'tool3.json'), '{"name":"t3"}', 'utf8');

    const nowIso = new Date().toISOString();
    const records = [
      {
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        tool_calls: [
          { name: 'call_mcp_tool', args: { ServerName: '"netlify_netlify"', ToolName: '"list"' } },
          { name: 'mcp_chrome_devtools_list_pages', args: {} },
        ],
      },
    ];
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );

    const audit = runAudit({ homeDir: tmpHome, cwd: tmpHome, usageDays: 30 });
    assert.equal(audit.mcp.usageWindow.sessionsScanned, 1);
    assert.equal(audit.mcp.unusedActive.length, 1);
    assert.equal(audit.mcp.unusedActive[0].server, 'rea');

    const reportText = formatAuditReport(audit);
    assert.match(reportText, /UNUSED ACTIVE MCP SERVERS/);
    assert.match(reportText, /\* rea /);
    assert.match(reportText, /netlify_netlify.*1 calls\/30d/);
    assert.match(reportText, /chrome_devtools.*1 calls\/30d/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('config bounds validation, workspace .agy-guard.json override, and applyConfigProfile work safely', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-cfg-'));
  try {
    const userCfg = path.join(tmpDir, 'global', 'agy-guard.json');
    const wsRoot = path.join(tmpDir, 'repo');
    const wsSub = path.join(wsRoot, 'packages', 'app');
    fs.mkdirSync(path.dirname(userCfg), { recursive: true });
    fs.mkdirSync(path.join(wsRoot, '.git'), { recursive: true });
    fs.mkdirSync(wsSub, { recursive: true });

    // Write invalid bounds + custom weight in global config (trusting wsRoot for observeOnly override)
    fs.writeFileSync(
      userCfg,
      JSON.stringify({
        contextWarnStepTokens: 0,
        duplicateReadWindowTurns: -5,
        loopWarnThreshold: 4,
        hardLoopLimit: 2,
        modelTierWeights: { custom_tier: 3.5, bad: -1 },
        trustedWorkspaces: [wsRoot],
      }),
      'utf8'
    );

    // Workspace config sets observeOnly and custom session budget
    const wsCfgPath = path.join(wsRoot, '.agy-guard.json');
    fs.writeFileSync(
      wsCfgPath,
      JSON.stringify({ observeOnly: true, mode: 'observe', sessionWarnUncachedTokens: 250_000 }),
      'utf8'
    );

    const diag = loadConfigWithDiagnostics({ configPath: userCfg, cwd: wsSub, homeDir: tmpDir });
    assert.equal(diag.workspaceConfigPath, wsCfgPath);
    assert.ok(diag.warnings.length >= 4, 'invalid bounds must produce diagnostics warnings');
    assert.equal(diag.config.contextWarnStepTokens, 50_000, '0 step must fall back safely');
    assert.equal(diag.config.duplicateReadWindowTurns, 12, 'negative turns must fall back safely');
    assert.equal(diag.config.hardLoopLimit, 0, 'hardLoopLimit < loopWarnThreshold must reset safely');
    assert.equal(diag.config.observeOnly, true, 'workspace .agy-guard.json must override global');
    assert.equal(diag.config.sessionWarnUncachedTokens, 250_000);
    assert.equal(diag.config.modelTierWeights.custom_tier, 3.5);

    // applyConfigProfile preserves custom modelTierWeights
    const { config: saver } = applyConfigProfile('saver', { targetPath: userCfg });
    assert.equal(saver.mode, 'saver');
    assert.equal(saver.commandOverwrite, true);
    assert.equal(saver.hardLoopLimit, 5);
    assert.equal(saver.modelTierWeights.custom_tier, 3.5);

    // Mode CLI flag validation rejects invalid profiles
    assert.throws(() => parseFlags('mode', ['turbo']), /Unknown profile/);
    assert.deepEqual(parseFlags('mode', ['saver', '--workspace']), { profile: 'saver', workspace: true });
    assert.deepEqual(parseFlags('stats', ['--reset', '--json']), { reset: true, json: true });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('stats module and dispatcher subprocess honor workspace .agy-guard.json observeOnly without polluting host stats', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-stats-sub-'));
  try {
    const statsPath = path.join(tmpHome, 'agy-guard-stats.json');
    assert.equal(recordStatsDelta({ duplicateReadsBlocked: 2, estSavedReadTokens: 1200 }, statsPath), true);
    const loaded = loadStats(statsPath);
    assert.equal(loaded.totals.duplicateReadsBlocked, 2);
    assert.match(formatStatsReport(loaded), /Duplicate reads blocked\s*: 2/);
    assert.equal(resetStats(statsPath), true);
    assert.deepEqual(loadStats(statsPath).totals, createEmptyStats().totals);

    // Subprocess dispatcher honoring trusted workspace .agy-guard.json + writing isolated stats in tmpHome
    const wsDir = path.join(tmpHome, 'proj');
    const globalCfgPath = path.join(tmpHome, '.gemini', 'config', 'agy-guard.json');
    fs.mkdirSync(path.dirname(globalCfgPath), { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(globalCfgPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    fs.writeFileSync(path.join(wsDir, '.agy-guard.json'), JSON.stringify({ observeOnly: true, commandOverwrite: true }), 'utf8');

    const env = { ...process.env, USERPROFILE: tmpHome, HOME: tmpHome };
    const out = execFileSync(process.execPath, [DISPATCHER, 'PreToolUse'], {
      shell: false,
      input: JSON.stringify({
        conversationId: 'sub-obs-1',
        cwd: wsDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'git diff' } },
      }),
      env,
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(out), { decision: 'allow' });

    const childStats = loadStats(path.join(tmpHome, '.gemini', 'config', 'agy-guard-stats.json'));
    assert.equal(childStats.totals.hookInvocations, 1);
    assert.equal(childStats.totals.commandOverwritesObserved, 1);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
