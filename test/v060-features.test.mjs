import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatAutopsyReport, runAutopsy } from '../lib/autopsy.mjs';
import { formatCompareReport, runCompare } from '../lib/compare.mjs';
import { DEFAULT_CONFIG } from '../lib/config.mjs';
import { maskDoctorHomePaths, runDoctor } from '../lib/doctor.mjs';
import { extractHandoffData, formatHandoffMarkdown, runHandoff } from '../lib/handoff.mjs';
import { createDailyCounters, formatStatsReport, getStatsPath, loadStats, recordStatsDelta } from '../lib/stats.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const cli = path.join(root, 'bin', 'agy-guard.mjs');
const demo = path.join(root, 'examples', 'synthetic-transcript.jsonl');
const demoNow = Date.parse('2026-06-15T12:00:00.000Z');
const dayMs = 86_400_000;

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v060-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  return file;
}

function jsonLines(rows) {
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

function invoke(home, args, { status = 0, json = true } = {}) {
  const argv = [cli].concat(args);
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home };
  const child = spawnSync(process.execPath, argv, { cwd: home, env, encoding: 'utf8', shell: false });
  assert.ifError(child.error);
  assert.equal(child.status, status, child.stderr || child.stdout);
  return json ? JSON.parse(child.stdout) : child.stdout;
}

function contract(report, command) {
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.command, command);
  assert.ok(!Object.hasOwn(report, 'data') || command === 'handoff');
  return report;
}

function fields(report, types) {
  for (const [key, type] of Object.entries(types)) {
    const value = report[key];
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    assert.equal(actual, type, key);
  }
}

test('subprocess calls use fixed argument arrays and hooks stay bounded', () => {
  const source = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const handoff = source('lib/handoff.mjs');
  assert.match(handoff, /execFileSync\('git', argv, \{[\s\S]*?timeout: 1500,\s*shell: false/);
  assert.deepEqual([...handoff.matchAll(/runGit\((\[[^\]]+\])\)/g)].map((match) => match[1]), [
    "['rev-parse', '--abbrev-ref', 'HEAD']",
    "['rev-parse', '--short', 'HEAD']",
    "['status', '--porcelain']",
  ]);

  for (const dir of ['lib', 'hooks', 'bin', 'test', 'scripts']) {
    const dirPath = path.join(root, dir);
    if (!fs.existsSync(dirPath)) continue;
    for (const file of fs.readdirSync(dirPath).filter((name) => name.endsWith('.mjs'))) {
      const code = source(path.join(dir, file));
      if (dir === 'hooks') assert.doesNotMatch(code, /\bloadStats\s*\(/, file);
      for (const call of code.matchAll(/\b(?:execFileSync|spawnSync|execFile|spawn)\s*\(/g)) {
        const args = code.slice(call.index + call[0].length);
        // Skip quoted text and balance parentheses inside the call.
        const tokens = args.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[()]|\.\.\./g);
        let depth = 1;
        for (const [token] of tokens) {
          assert.notEqual(token, '...', `Spread in subprocess expression in ${file}`);
          if (token === '(') depth += 1;
          if (token === ')') depth -= 1;
          if (depth === 0) break;
        }
        assert.equal(depth, 0, `Unclosed subprocess expression in ${file}`);
      }
    }
  }
  const hooks = JSON.parse(source('hooks.json'))['agy-guard'];
  for (const event of Object.values(hooks).flat()) {
    for (const hook of event.hooks ?? [event]) assert.equal(hook.timeout, 4);
  }
});

test('JSON v1 keeps existing CLI report fields, nulls and optional fields', (t) => {
  const home = tempHome(t);
  write(path.join(home, '.gemini', 'antigravity', 'brain', 'demo-session-0001', 'transcript.jsonl'),
    fs.readFileSync(demo, 'utf8'));
  const json = (command, args = ['--json']) => contract(invoke(home, [command].concat(args)), command);

  const autopsy = json('autopsy', ['--all', '--json']);
  fields(autopsy, {
    meta: 'object', dataQuality: 'object', cacheAndSwaps: 'object', transitions: 'array',
    wastePatterns: 'object', idleGapTtl: 'object', rollingBurn5h: 'object', projects: 'array', sessions: 'array',
  });
  assert.equal(autopsy.cacheAndSwaps.frontierReturnCount, 1);
  assert.equal(autopsy.idleGapTtl.cliffSummary, null);

  const usage = json('usage', ['--all', '--json']);
  fields(usage, { meta: 'object', dataQuality: 'object', projects: 'array', heaviestTasks: 'array',
    projectFilter: 'null', totals: 'object' });
  assert.ok(!Object.hasOwn(usage, 'notice'));
  const filtered = json('usage', ['--all', '--json', '--project', 'absent-demo-project']);
  assert.equal(filtered.projectFilter, '[hidden]');
  assert.equal(filtered.notice, 'No projects match this filter.');

  const budget = json('budget', ['status', '--json']);
  fields(budget, { unreadableFiles: 'number', dataQuality: 'object', meta: 'object',
    pace: 'object', daily: 'object', weekly: 'object', disclaimer: 'string' });
  assert.equal(budget.daily.limitTokens, 0);
  assert.equal(budget.daily.remainingTokens, null);
  fields(json('burn'), { dataQuality: 'object', meta: 'object', rawUncached: 'number',
    cacheRead: 'number', hasCacheHit: 'boolean', rawUncachedPerHour: 'number' });

  const compare = json('compare', ['--days', '2', '--since', '2026-06-15', '--json']);
  fields(compare, { meta: 'object', before: 'object', after: 'object', deltas: 'object' });
  for (const side of [compare.before, compare.after]) {
    assert.ok(!Object.hasOwn(side, 'schemaVersion'));
    assert.ok(!Object.hasOwn(side, 'command'));
    fields(side, { dataQuality: 'object', modernSessions: 'number', guardImpact: 'object' });
    assert.equal(side.guardImpact.totals, null);
  }
  assert.equal(compare.deltas.swapAvgUncached, null);

  const status = json('status');
  fields(status, { installed: 'boolean', installedDir: 'string', installedVersion: 'null',
    cliVersion: 'string', versionDrift: 'boolean', driftNotice: 'null', stateFiles: 'number' });
  assert.ok(!Object.hasOwn(status, 'stateDir'));
  assert.equal(typeof json('status', ['--json', '--verbose']).stateDir, 'string');
  fields(json('explain'), { config: 'object', sources: 'object', rejectedOverrides: 'array',
    userConfigPath: 'string', workspaceConfigPath: 'null', warnings: 'array' });

  const stats = json('stats');
  fields(stats, { stats: 'object', mode: 'string', observeOnly: 'boolean' });
  assert.equal(stats.stats.version, 1);
  assert.deepEqual(stats.stats.daily, {});
  fields(json('audit'), { rules: 'object', mcp: 'object', skillsAndPlugins: 'object',
    estTotalColdStartTokens: 'number' });

  const exported = json('export', ['--format', 'json', '--all']);
  fields(exported, { exportedAt: 'string', anonymized: 'boolean', meta: 'object', dataQuality: 'object',
    cacheAndSwaps: 'object', projects: 'array', sessions: 'array', pricingDisclaimer: 'string' });
  const out = path.join(home, 'export.json');
  invoke(home, ['export', '--format', 'json', '--all', '--out', out], { json: false });
  const onDisk = contract(JSON.parse(fs.readFileSync(out, 'utf8')), 'export');
  assert.deepEqual({ ...onDisk, exportedAt: exported.exportedAt }, exported);

  const config = invoke(home, ['config']);
  assert.equal(config.configVersion, DEFAULT_CONFIG.configVersion);
  assert.ok(!Object.hasOwn(config, 'schemaVersion'));
  assert.ok(!Object.hasOwn(config, 'command'));
});

test('handoff anonymizes the output file before writing and preserves local Markdown', (t) => {
  const home = tempHome(t);
  const workspaceFile = path.join(home, 'local-workspace', 'src', 'demo-private-file.js');
  const session = path.join(home, 'private-session', 'transcript.jsonl');
  const demoLines = fs.readFileSync(demo, 'utf8');
  const rows = demoLines.trimEnd().split('\n').map((line) => JSON.parse(line));
  rows[0].content = '<USER_REQUEST>Review private demo note with --token dummy-fixture-value</USER_REQUEST>';
  rows[5].tool_calls[0].args.TargetFile = workspaceFile;
  rows[8].tool_calls[0].args.CommandLine = 'node --test demo-private-check.js';
  write(session, jsonLines(rows));
  const visiblePath = '~/local-workspace/src/demo-private-file.js';
  const out = path.join(home, 'out', 'handoff.md');
  const args = ['handoff', '--session', session, '--out', out, '--json'];

  const anonymous = contract(invoke(home, args), 'handoff');
  fields(anonymous, { sessionId: 'string', filePath: 'null', outFile: 'null',
    lineCount: 'number', data: 'object', markdown: 'string' });
  assert.equal(anonymous.sessionId, 'session-#1');
  assert.equal(anonymous.data.sessionId, 'session-#1');
  assert.equal(anonymous.data.git, null);
  assert.equal(anonymous.data.latestUserRequest, '[hidden]');
  assert.deepEqual(anonymous.data.modifiedFiles, [{ path: 'file-#1', action: 'edited' }]);
  assert.deepEqual(anonymous.data.recentCommands, [{ cmd: 'command-#1', isVerify: true, status: 'PASS' }]);
  assert.equal(fs.readFileSync(out, 'utf8'), anonymous.markdown + '\n');
  assert.equal(anonymous.lineCount, anonymous.markdown.split('\n').length);
  assert.doesNotMatch(JSON.stringify(anonymous), /local-workspace|private demo note|demo-private|private-session|node --test/);

  const full = contract(invoke(home, args.concat('--verbose')), 'handoff');
  assert.equal(full.filePath, session);
  assert.equal(full.outFile, out);
  assert.equal(full.data.modifiedFiles[0].path, visiblePath);
  assert.equal(full.data.recentCommands[0].cmd, 'node --test demo-private-check.js');
  assert.match(full.data.latestUserRequest, /private demo note with --token \[REDACTED\]/);
  assert.equal(fs.readFileSync(out, 'utf8'), full.markdown + '\n');
  const plain = invoke(home, ['handoff', '--session', session], { json: false });
  assert.ok(plain.includes(visiblePath));
  assert.match(plain, /private demo note with --token \[REDACTED\]/);
  assert.match(plain, /\[PASS\] `node --test demo-private-check\.js`/);
  if (full.data.git) assert.match(plain, /\*\*Git:\*\*/);
  assert.doesNotMatch(plain, /dummy-fixture-value/);
  assert.equal(runHandoff({ homeDir: home, session, cwd: root, includeGit: false }).data.git, null);
});

test('stats reset reports the masked path by default and preserves the verbose path', (t) => {
  const home = tempHome(t);
  assert.ok(recordStatsDelta({ hookInvocations: 2 }, getStatsPath(home)));
  const args = ['stats', '--reset', '--json'];
  const masked = contract(invoke(home, args), 'stats');
  assert.equal(masked.reset, true);
  assert.equal(masked.path, '~/.gemini/config/agy-guard-stats.json');
  assert.deepEqual(loadStats(getStatsPath(home)).daily, {});
  const full = contract(invoke(home, args.concat('--verbose')), 'stats');
  assert.equal(full.reset, true);
  assert.equal(full.path, getStatsPath(home));
});

test('doctor JSON check, aborted fix, and applied fix mask home paths unless verbose', (t) => {
  const home = tempHome(t);
  const legacyPath = path.join(home, '.gemini', 'GEMINI.md');
  const currentPath = path.join(home, '.gemini', 'config', 'GEMINI.md');
  const rules = 'Use synthetic examples in all reports.\nKeep test files inside the workspace.\n';
  write(legacyPath, rules);
  write(currentPath, rules);
  const args = ['doctor', '--json'];
  const check = contract(invoke(home, args), 'doctor');
  fields(check, { mode: 'string', findings: 'array', fixableCount: 'number', appliedFixes: 'array',
    fixErrors: 'array', auditSummary: 'object' });
  assert.equal(check.mode, 'check');
  assert.equal(check.fixableCount, 1);
  assert.ok(!Object.hasOwn(check, 'aborted'));
  const masked = check.findings.find((f) => f.id === 'duplicate-global-rule');
  assert.ok(masked.details[0].includes('Both ~/.gemini/GEMINI.md and ~/.gemini/config/GEMINI.md'));
  assert.ok(!JSON.stringify(check).includes('agy-v060-'));

  const details = (report) => report.findings.find((f) => f.id === 'duplicate-global-rule').details[0];
  assert.ok(details(contract(invoke(home, args.concat('--verbose')), 'doctor')).includes(legacyPath));
  assert.ok(details(runDoctor({ homeDir: home, cwd: home })).includes(legacyPath));

  const aborted = contract(invoke(home, args.concat('--fix'), { status: 1 }), 'doctor');
  assert.equal(aborted.aborted, true);
  assert.match(aborted.reason, /--yes/);
  assert.ok(!JSON.stringify(aborted).includes('agy-v060-'));
  assert.ok(fs.existsSync(legacyPath));

  const applied = contract(invoke(home, args.concat('--fix', '--yes')), 'doctor');
  assert.equal(applied.mode, 'fix');
  assert.equal(applied.appliedFixes[0].originalPath, '~/.gemini/GEMINI.md');
  assert.match(applied.appliedFixes[0].backupPath, /^~\/\.gemini\/GEMINI\.md\.bak\./);
  assert.match(applied.appliedFixes[0].rollback, /mv "\$HOME\/\.gemini/);
  assert.ok(!JSON.stringify(applied).includes('agy-v060-'));
  assert.ok(!fs.existsSync(legacyPath));

  // Verify symlinked/realpath home alias (e.g., macOS /var -> /private/var) is masked in workspace warnings too.
  const aliasParent = tempHome(t);
  const homeAlias = path.join(aliasParent, 'home-alias');
  const windows = process.platform === 'win32';
  fs.symlinkSync(home, homeAlias, windows ? 'junction' : 'dir');
  const badWs = path.join(home, 'ws-bad');
  write(path.join(badWs, '.agy-guard.json'), '{ invalid json');
  const rawDiagReport = runDoctor({ homeDir: homeAlias, cwd: badWs });
  const maskedAliasReport = maskDoctorHomePaths(rawDiagReport, homeAlias);
  assert.ok(!JSON.stringify(maskedAliasReport).includes(path.basename(home)));
  assert.ok(!JSON.stringify(maskedAliasReport).includes('home-alias'));

  write(legacyPath, rules);
  const verbose = contract(invoke(home, args.concat('--fix', '--yes', '--verbose')), 'doctor');
  assert.equal(verbose.appliedFixes[0].originalPath, legacyPath);
  assert.ok(fs.existsSync(verbose.appliedFixes[0].backupPath));
});

test('doctor masking walks nested strings, handles separator variants, and preserves sibling prefixes', () => {
  const windows = process.platform === 'win32';
  const home = windows ? 'X:\\Demo Users\\Case.Name' : '/demo users/case.name';
  const native = windows ? home.toUpperCase() + '\\.gemini\\config' : home + '/.gemini/config';
  const slash = home.replace(/\\/g, '/');
  const report = {
    findings: [{ details: [`Both ${native} and ${slash}/workspace exist.`] }],
    appliedFixes: [{ rollback: `mv "${native}" "${slash}/restore"` }],
    fixErrors: [{ error: `EACCES opening '${native}'` }],
    auditSummary: { path: slash, related: `${slash}-other/file`, count: 2, note: null },
  };
  assert.deepEqual(maskDoctorHomePaths(report, home), {
    findings: [{ details: ['Both ~/.gemini/config and ~/workspace exist.'] }],
    appliedFixes: [{ rollback: 'mv "$HOME/.gemini/config" "$HOME/restore"' }],
    fixErrors: [{ error: "EACCES opening '~/.gemini/config'" }],
    auditSummary: { path: '~', related: `${slash}-other/file`, count: 2, note: null },
  });
  assert.equal(report.auditSummary.path, slash);
});

function idleReport(home, groups, { total = 80_000, threshold = 20, paired = true } = {}) {
  let time = demoNow - dayMs;
  const turn = (hitPct) => {
    const read = Math.round(total * hitPct / 100);
    return {
      type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', created_at: new Date(time).toISOString(),
      input_tokens: total - read,
      ...(paired && { cache_read_tokens: read }),
    };
  };
  const rows = [turn(90)];
  for (const [gapMinutes, hits] of groups) {
    for (const hit of hits) {
      time += gapMinutes * 60_000;
      rows.push(turn(hit));
    }
  }
  const filePath = write(path.join(home, 'idle.jsonl'), jsonLines(rows));
  return runAutopsy({
    days: 30, nowMs: demoNow, config: { ...DEFAULT_CONFIG, idleColdCacheWarnMinutes: threshold },
    transcriptFiles: [{ filePath, conversationId: 'idle-demo' }],
  });
}

const repeated = (hit, n = 5) => Array(n).fill(hit);
const baseline = [1, repeated(90)];
const shortGap = [3, repeated(87)];
const mediumGap = [7, repeated(83)];
const cold = [18, repeated(43)];
const normalDrop = [baseline, shortGap, mediumGap, cold];

test('idle suggestion prefers >=80k context and falls back when high-context samples are scarce', (t) => {
  const home = tempHome(t);
  const report = idleReport(home, normalDrop);
  assert.equal(report.idleGapTtl.suggestedWarnMinutes, 15);
  assert.equal(report.idleGapTtl.suggestionBasis, 'high-context');
  assert.match(report.idleGapTtl.suggestionReason, /90\.0%.*43\.0%.*15-30m.*n=5.*high-context >=80k/);
  const formatted = formatAutopsyReport(report).split('\n');
  assert.equal(formatted.filter((line) => line.includes(report.idleGapTtl.suggestionReason)).length, 1);
  const fallback = idleReport(home, [baseline, [3, repeated(45)]], { total: 79_999 }).idleGapTtl;
  assert.equal(fallback.suggestedWarnMinutes, 2);
  assert.equal(fallback.suggestionBasis, 'all-context');
  assert.match(fallback.suggestionReason, /n=5, all-context/);
});

test('idle suggestion filters small samples, weak drops, gaps, prior drops, rebounds and disabled settings', (t) => {
  const home = tempHome(t);
  const cases = [
    ['baseline undersampled', [[1, repeated(90, 4)], shortGap, mediumGap, cold]],
    ['baseline below 70%', [[1, repeated(69)], shortGap, mediumGap, [18, repeated(35)]]],
    ['candidate undersampled', [baseline, shortGap, mediumGap, [18, repeated(43, 4)]]],
    ['preceding bucket undersampled', [baseline, shortGap, [7, repeated(83, 4)], cold]],
    ['preceding bucket missing', [baseline, shortGap, cold]],
    ['preceding median dropped without enough average drop', [baseline, shortGap, [7, [65, 65, 65, 100, 100]], cold]],
    ['average drop below 20 pp', [baseline, [3, [55, 55, 55, 100, 100]]]],
    ['later median rebounds within 10 pp', normalDrop.concat([[40, repeated(80)]])],
    ['disabled', normalDrop, { threshold: 0 }],
    ['already at threshold', normalDrop, { threshold: 15 }],
    ['unpaired input telemetry', normalDrop, { paired: false }],
  ];
  for (const [label, groups, options] of cases) {
    const { suggestedWarnMinutes, suggestionBasis, suggestionReason } = idleReport(home, groups, options).idleGapTtl;
    assert.deepEqual({ suggestedWarnMinutes, suggestionBasis, suggestionReason },
      { suggestedWarnMinutes: null, suggestionBasis: null, suggestionReason: null }, label);
  }
  const cliff = idleReport(home, [[1, repeated(90, 3)], [3, repeated(43, 3)]]).idleGapTtl;
  assert.equal(cliff.cliffSummary, 'Observed drop-off: median cache hit falls from 90.0% (<2m) to 43.0% at 2-5m (n=3).');
  assert.equal(cliff.suggestedWarnMinutes, null);
});

test('daily stats fold mapped deltas by UTC date and keep legacy aggregate totals', (t) => {
  const home = tempHome(t);
  const statsPath = getStatsPath(home);
  const snapshot = {
    version: 1,
    firstEventAt: '2026-04-01T00:00:00.000Z',
    totals: { hookInvocations: 100, duplicateReadsBlocked: 40 },
  };
  write(statsPath, snapshot);
  assert.equal(loadStats(statsPath).version, 1);
  assert.deepEqual(loadStats(statsPath).daily, {});

  write(statsPath, {
    ...snapshot,
    daily: {
      '2026-05-16': { hookInvocations: 1 },
      '2026-05-17': { hookInvocations: 2.75, readBlocked: -2, searchBlocked: '3', rawPath: '/synthetic' },
      '2026-02-30': { hookInvocations: 20 },
    },
  });
  write(statsPath + '.log', jsonLines([
    { ts: '2026-06-14T23:59:59.999Z', d: { hookInvocations: 1, loopWarnings: 2 } },
    { ts: '2026-06-15T00:00:00.000Z', d: {
      hookInvocations: 2, duplicateReadsBlocked: 3, duplicateReadOverrides: 1,
      duplicateSearchesBlocked: 4, duplicateSearchOverrides: 2, commandOverwritesApplied: 5,
      swarmGatesPrompted: 6, loopWarnings: 7, loopTerminations: 8, observeOnlyEvents: 9,
    } },
    { ts: '2026-06-15T17:30:00.000Z', d: { hookInvocations: 1, duplicateReadsBlocked: 2 } },
    { ts: '2026-06-16bad', d: { hookInvocations: 1000 } },
    { ts: '2026-02-30T16:00:00.000Z', d: { hookInvocations: 1000 } },
  ]));
  const stats = loadStats(statsPath, { nowMs: demoNow });
  assert.equal(stats.totals.duplicateReadsBlocked, 45);
  assert.equal(stats.totals.observeOnlyEvents, 9);
  assert.deepEqual(Object.keys(stats.daily), ['2026-05-17', '2026-06-14', '2026-06-15']);
  assert.deepEqual(stats.daily['2026-05-17'], createDailyCounters({ hookInvocations: 2 }));
  assert.deepEqual(stats.daily['2026-06-14'], createDailyCounters({ hookInvocations: 1, loopWarnings: 2 }));
  assert.deepEqual(stats.daily['2026-06-15'], {
    hookInvocations: 3, readBlocked: 5, readRetries: 1, searchBlocked: 4, searchRetries: 2,
    commandOverwrites: 5, swarmGates: 6, loopWarnings: 7, loopTerminations: 8,
  });
  const earlier = loadStats(statsPath, { nowMs: Date.parse('2026-06-14T07:00:00Z') });
  assert.deepEqual(Object.keys(earlier.daily), ['2026-05-16', '2026-05-17', '2026-06-14']);
  assert.deepEqual(loadStats(statsPath, { nowMs: Date.parse('2026-07-15T00:00:00Z') }).daily, {});
  const text = formatStatsReport(stats);
  assert.match(text, /Read blocked +Read retries +Search blocked +Search retries/);
  assert.match(text, /2026-06-15 +3 +5 +1 +4 +2/);
  const singleDayText = formatStatsReport({ ...stats, daily: { '2026-06-15': stats.daily['2026-06-15'] } });
  assert.match(singleDayText, /1 recorded UTC day, up to 30 retained/);
});

test('stats compaction prunes daily buckets without replaying folded rotations', (t) => {
  const home = tempHome(t);
  const statsPath = getStatsPath(home);
  const yesterday = new Date(Date.now() - dayMs).toISOString();
  const yesterdayDay = yesterday.slice(0, 10);
  const futureDate = new Date(Date.now() + 60 * dayMs).toISOString();
  const futureDay = futureDate.slice(0, 10);
  const log = jsonLines(
    Array(1000).fill({ ts: yesterday, d: { hookInvocations: 1, loopWarnings: 1 } })
      .concat([{ ts: futureDate, d: { hookInvocations: 1 } }])
  );
  write(statsPath, { version: 1, daily: { '2000-01-01': { hookInvocations: 1 } } });
  write(statsPath + '.log', log);
  assert.ok(recordStatsDelta({ hookInvocations: 1, duplicateReadOverrides: 1 }, statsPath));
  const disk = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
  assert.equal(disk.version, 1);
  assert.ok(!Object.hasOwn(disk.daily, '2000-01-01'));
  assert.ok(!Object.hasOwn(disk.daily, futureDay), 'future-dated entry must be pruned without wiping valid history');
  assert.equal(disk.daily[yesterdayDay].hookInvocations, 1000);
  assert.equal(disk.foldedLogs.length, 1);
  // A rotation can still be on disk if the process stops after committing the snapshot.
  write(path.join(path.dirname(statsPath), disk.foldedLogs[0]), log);
  const loaded = loadStats(statsPath);
  assert.equal(loaded.totals.hookInvocations, 1002);
  assert.equal(loaded.daily[yesterdayDay].hookInvocations, 1000);
  assert.ok(!Object.hasOwn(loaded.daily, futureDay));
  assert.equal(Object.values(loaded.daily).reduce((sum, bucket) => sum + bucket.readRetries, 0), 1);
});

test('compare uses only fully contained, completed UTC days and reads stats without writing', (t) => {
  const home = tempHome(t);
  const statsPath = path.join(home, 'custom-stats', 'counters.json');
  const logPath = statsPath + '.log';
  const rotation = logPath + '.123.deadbeef.compact';
  write(statsPath, {
    version: 1, firstEventAt: '2026-06-13T00:00:00.000Z',
    daily: { '2026-06-13': { hookInvocations: 10, readBlocked: 8, readRetries: 3 } },
  });
  write(rotation, jsonLines([
    { ts: '2026-06-15T00:00:00Z', d: { hookInvocations: 2, duplicateSearchesBlocked: 99 } },
  ]));
  write(logPath, jsonLines([
    { ts: '2026-06-16T00:00:00Z', d: { hookInvocations: 4, duplicateSearchesBlocked: 5, duplicateSearchOverrides: 1 } },
    { ts: '2026-06-17T00:00:00Z', d: { hookInvocations: 6, loopWarnings: 99 } },
  ]));
  const snapshot = () => fs.readdirSync(path.dirname(statsPath)).sort().map((name) => {
    const file = path.join(path.dirname(statsPath), name);
    return [name, fs.statSync(file).mtimeMs, fs.readFileSync(file, 'utf8')];
  });
  const beforeFiles = snapshot();
  const opts = {
    homeDir: home, statsPath, days: 2.5, since: '2026-06-15T12:00:00Z',
    nowMs: Date.parse('2026-06-17T12:00:00Z'), config: DEFAULT_CONFIG, transcriptFiles: [],
  };
  const result = runCompare(opts);
  const before = result.before.guardImpact;
  const after = result.after.guardImpact;
  assert.deepEqual(before, {
    available: true, coveredDays: 1, fullUtcDaysInWindow: 2, excludedPartialDays: 1,
    retentionDays: 30, totals: createDailyCounters({ hookInvocations: 10, readBlocked: 8, readRetries: 3 }),
    note: 'Some days have no recorded counters in the 30-day retention window.',
  });
  assert.deepEqual(after, {
    available: true, coveredDays: 1, fullUtcDaysInWindow: 1, excludedPartialDays: 2,
    retentionDays: 30, totals: createDailyCounters({ hookInvocations: 4, searchBlocked: 5, searchRetries: 1 }),
    note: null,
  });
  const text = formatCompareReport(result);
  assert.match(text, /GUARD IMPACT \(FULL UTC DAYS\)/);
  assert.match(text, /2 split, partial or incomplete day\(s\) excluded/);
  assert.match(text, /Read blocked 8, retries 3/);
  assert.match(text, /Search blocked 5, retries 1/);

  const missing = runCompare({ ...opts, stats: { daily: {} } });
  for (const side of [missing.before, missing.after]) {
    assert.equal(side.guardImpact.available, false);
    assert.equal(side.guardImpact.coveredDays, 0);
    assert.equal(side.guardImpact.totals, null);
    assert.match(side.guardImpact.note, /30-day retention/);
  }
  assert.equal(runCompare({ ...opts, since: null }).meta.splitSource, 'first hook event');

  // Future-extending after window (e.g. compare --days 7 run 2 days after install) must keep
  // fullUtcDaysInWindow + excludedPartialDays === overlappingDays without dropping future days.
  const futureAfter = runCompare({ ...opts, days: 7 }).after.guardImpact;
  assert.equal(futureAfter.fullUtcDaysInWindow, 1);
  assert.equal(futureAfter.excludedPartialDays, 7);
  assert.equal(futureAfter.coveredDays, 1);
  assert.deepEqual(snapshot(), beforeFiles);
});

test('synthetic demo matches the checked-in JSON and Markdown verbatim', () => {
  const conversationId = 'demo-session-0001';
  const report = runAutopsy({
    nowMs: demoNow, days: 30, verbose: false, config: DEFAULT_CONFIG,
    transcriptFiles: [{ filePath: demo, conversationId }],
  });
  const handoff = extractHandoffData(demo, { nowMs: demoNow, conversationId, includeGit: false, cwd: null });
  const markdown = formatHandoffMarkdown(handoff);
  assert.equal(JSON.stringify(report, null, 2) + '\n',
    fs.readFileSync(path.join(root, 'examples', 'expected-autopsy.json'), 'utf8'));
  assert.equal(markdown, fs.readFileSync(path.join(root, 'examples', 'expected-handoff.md'), 'utf8'));
  assert.ok(markdown.split('\n').length <= 35);
  assert.equal(report.cacheAndSwaps.frontierReturnCount, 1);
  assert.equal(report.wastePatterns.duplicateReads, 1);
  assert.equal(report.wastePatterns.compactionsDetected, 1);
  assert.equal(handoff.recentCommands[0].status, 'PASS');
});

test('package metadata, banner and example exclusions stay intact', () => {
  const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, JSON.parse(read('plugin.json')).version);
  assert.deepEqual(pkg.bin, {
    'agy-guard': 'bin/agy-guard.mjs',
    'antigravity-quota-guard': 'bin/agy-guard.mjs',
  });
  assert.ok(!pkg.files.some((entry) => entry.startsWith('examples')));
  assert.deepEqual(Object.keys(pkg.dependencies || {}), []);
  assert.equal(read('README.md').split(/\r?\n/, 1)[0],
    '<img width="1280" height="640" alt="Code_Generated_Image" src="https://github.com/user-attachments/assets/356306a5-ad13-46c4-8159-d59d938f3bee" />');
});
