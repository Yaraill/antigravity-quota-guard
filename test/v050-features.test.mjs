import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installPlugin } from '../bin/agy-guard.mjs';
import { handlePostToolUse } from '../hooks/post-tool-use.mjs';
import { handlePreInvocation } from '../hooks/pre-invocation.mjs';
import { buildSearchHash, handlePreToolUse } from '../hooks/pre-tool-use.mjs';
import { runAudit, formatAuditReport } from '../lib/audit.mjs';
import { runAutopsy, runBurn, runUsage, formatUsageReport } from '../lib/autopsy.mjs';
import { runBudgetStatus, formatBudgetReport } from '../lib/budget.mjs';
import { runCompare } from '../lib/compare.mjs';
import { DEFAULT_CONFIG, getUserConfigPath, loadConfigWithDiagnostics } from '../lib/config.mjs';
import { runDoctor } from '../lib/doctor.mjs';
import { runExport } from '../lib/export.mjs';
import { extractHandoffData, formatHandoffMarkdown } from '../lib/handoff.mjs';
import { createInitialState } from '../lib/state.mjs';
import { scanTranscriptRawObjects } from '../lib/transcript.mjs';

const cli = fileURLToPath(new URL('../bin/agy-guard.mjs', import.meta.url));
const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const cap = 4 * 1024 * 1024;
const hour = 3_600_000;
const planner = (fields) => ({ type: 'PLANNER_RESPONSE', model: 'neon', ...fields });

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v050-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

function transcript(home, name, rows) {
  const file = path.join(home, '.gemini', 'antigravity', 'brain', name, 'transcript.jsonl');
  return write(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

function invoke(home, ...args) {
  const argv = [cli].concat(args);
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home };
  const child = spawnSync(process.execPath, argv, {
    shell: false,
    cwd: home, encoding: 'utf8',
    env,
  });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  return child;
}

function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map((name) => {
    const file = path.join(dir, name);
    const st = fs.statSync(file);
    return [name, st.mode, st.mtimeMs, st.isFile() ? fs.readFileSync(file, 'utf8') : null];
  });
}

test('mode reloads restricted settings and explain reports origins without touching files', (t) => {
  const home = tempHome(t);
  write(getUserConfigPath(home), { commandOverwrite: false, trustedWorkspaces: [path.join(home, 'other')] });
  const mode = invoke(home, 'mode', 'saver', '--workspace');
  assert.match(mode.stdout, /Workspace trust restricted/);
  assert.match(mode.stdout, /commandOverwrite=false.*hardLoopLimit=0/);
  assert.match(mode.stderr, /untrusted workspace/);
  const before = snapshot(home);
  const text = invoke(home, 'explain', '--cwd', home).stdout;
  assert.match(text, /Command overwrite.*disabled.*global policy/);
  assert.match(text, /Hard loop limit.*disabled.*global policy/);
  const out = invoke(home, 'explain', '--json').stdout;
  assert.doesNotMatch(out, /agy-v050-/);
  const diag = JSON.parse(out);
  assert.equal(diag.workspaceStatus, 'untrusted');
  assert.equal(diag.sources.mode, 'workspace');
  assert.equal(diag.sources.commandOverwrite, 'global');
  assert.equal(diag.sources.hardLoopLimit, 'default');
  assert.equal(diag.sources['searchGuard.windowTurns'], 'workspace');
  assert.deepEqual(diag.rejectedOverrides.map(({ key, requested, kept }) => [key, requested, kept]),
    [['commandOverwrite', true, false], ['hardLoopLimit', 5, 0]]);
  assert.equal(JSON.parse(invoke(home, 'explain', '--verbose', '--json').stdout).userConfigPath, getUserConfigPath(home));
  assert.deepEqual(snapshot(home), before);
  write(getUserConfigPath(home), { trustedWorkspaces: [home] });
  const trusted = JSON.parse(invoke(home, 'explain', '--json').stdout);
  assert.equal(trusted.workspaceStatus, 'trusted');
  assert.equal(trusted.config.commandOverwrite, true);
  assert.deepEqual(trusted.rejectedOverrides, []);
});

test('untrusted workspace cannot weaken global safety or hide bounded threshold sources', (t) => {
  const homeDir = tempHome(t);
  write(getUserConfigPath(homeDir), { hardLoopLimit: 5, searchGuard: { observeOnly: true } });
  write(path.join(homeDir, '.agy-guard.json'), {
    enabled: false, observeOnly: true, swarmGuard: false, swarmAskMinWorkers: 10,
    loopWarnThreshold: 12, hardLoopLimit: 13,
    searchGuard: { observeOnly: false, enabled: false, windowTurns: 13 },
  });
  const d = loadConfigWithDiagnostics({ homeDir, cwd: homeDir });
  assert.deepEqual(d.rejectedOverrides.map((r) => r.key).sort(), [
    'enabled', 'observeOnly', 'swarmGuard', 'swarmAskMinWorkers', 'hardLoopLimit',
    'searchGuard.observeOnly', 'searchGuard.enabled', 'loopWarnThreshold',
  ].sort());
  assert.equal(d.config.loopWarnThreshold, 5);
  assert.equal(d.sources.loopWarnThreshold, 'global');
  assert.equal(d.sources['searchGuard.observeOnly'], 'global');
  assert.equal(d.sources['searchGuard.enabled'], 'default');
  assert.equal(d.sources['searchGuard.windowTurns'], 'workspace');
});

test('4 MiB is a byte limit across aligned, unaligned and split CRLF boundaries', (t) => {
  const file = path.join(tempHome(t), 'transcript.jsonl');
  const json = '{"tag":"é"}';
  for (const prefix of ['', '  \n', ' '.repeat(512 * 1024 - 2) + '\n']) {
    for (const extra of [-10, -1, 0, 1]) {
      const line = json + ' '.repeat(cap + extra - Buffer.byteLength(json));
      write(file, prefix + line + '\r\n{"tag":"next"}');
      const tags = [];
      const scan = scanTranscriptRawObjects(file, (obj) => tags.push(obj.tag));
      assert.deepEqual(tags, extra > 0 ? ['next'] : ['é', 'next']);
      assert.deepEqual(scan, { readError: false, telemetryGap: extra > 0, oversizedLinesSkipped: Number(extra > 0) });
    }
  }
  write(file, '{}'.padEnd(cap + 1) + '\n' + '{}'.padEnd(cap + 600_000) + '\n{}\n' + '{}'.padEnd(cap + 1));
  let count = 0;
  assert.equal(scanTranscriptRawObjects(file, () => count++).oversizedLinesSkipped, 3);
  assert.equal(count, 1);
});

test('all six reports share measured, partial, missing and scan gap counts', (t) => {
  const homeDir = tempHome(t);
  const nowMs = Date.now();
  const timestamp = nowMs - hour;
  const filePath = transcript(homeDir, 'quality', [
    planner({ timestamp, input_tokens: 10, cache_read_tokens: 70 }),
    planner({ timestamp, input_tokens: 0 }),
    planner({ timestamp, cache_read_tokens: 40 }),
    planner({ timestamp }),
  ]);
  fs.appendFileSync(filePath, '{}'.padEnd(cap + 1) + '\n');
  const opts = { homeDir, nowMs, config: DEFAULT_CONFIG,
    transcriptFiles: [{ filePath, conversationId: 'q' }, { filePath: path.join(homeDir, 'missing') }] };
  const budget = runBudgetStatus(opts);
  const compare = runCompare({ ...opts, since: new Date(nowMs - 2 * hour).toISOString() });
  const exp = runExport({ ...opts, format: 'json' });
  const expected = {
    measuredTurns: 3, partialTelemetryTurns: 2, missingTelemetryTurns: 1,
    unreadableFiles: 1, oversizedLinesSkipped: 1, telemetryGapSessions: 2, coveragePct: 25,
  };
  for (const report of [runAutopsy(opts), runUsage(opts), budget, runBurn(opts),
    compare.after, exp, JSON.parse(exp.content)]) {
    for (const [key, value] of Object.entries(expected)) assert.equal(report.dataQuality[key], value, key);
    assert.equal(report.dataQuality.telemetryCoveragePct, 25);
  }
  assert.equal(compare.before.dataQuality.measuredTurns, 0);
  assert.equal(compare.after.avgContextTokens, 80);
  assert.equal(compare.deltas.avgContextTokens, null);
  assert.match(formatBudgetReport(budget), /1 oversized.*\n.*1 unreadable/);
  assert.match(runExport({ ...opts, format: 'md' }).content,
    /Partial telemetry turns: 2.*\n.*Unreadable files: 1.*\n.*Oversized lines skipped: 1/);
});

test('projects with identical basenames stay distinct and filtering precedes top-eight ranking', (t) => {
  const homeDir = tempHome(t);
  for (const parent of ['a', 'b']) {
    const repo = path.join(homeDir, parent, 'app');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const task = [{ type: 'USER_INPUT' }, planner({
      input_tokens: parent === 'a' ? 500 : 7, cache_read_tokens: 3,
      tool_calls: [{ name: 'read_file', args: { Path: path.join(repo, 'index.js') } }],
    })];
    transcript(homeDir, parent, Array(parent === 'a' ? 9 : 1).fill(task).flat());
  }
  const opts = { homeDir, config: DEFAULT_CONFIG };
  const anon = runUsage(opts);
  const verbose = runUsage({ ...opts, verbose: true });
  assert.deepEqual(anon.projects.map((p) => p.project), ['project-#1', 'project-#2']);
  assert.deepEqual(verbose.projects.map((p) => p.project), ['a/app', 'b/app']);
  assert.deepEqual(anon.projects.map(({ project, ...rest }) => rest), verbose.projects.map(({ project, ...rest }) => rest));
  assert.equal(runUsage({ ...opts, project: 'APP' }).projects.length, 2);
  const filtered = invoke(homeDir, 'usage', '--project', 'b/app', '--json').stdout;
  assert.doesNotMatch(filtered, /b\/app/);
  assert.equal(JSON.parse(filtered).totals.rawUncached, 7);
  const selected = JSON.parse(invoke(homeDir, 'usage', '--project', 'B/AP', '--verbose', '--json').stdout);
  assert.equal(selected.projectFilter, 'B/AP');
  assert.equal(selected.projects.length, 1);
  assert.equal(selected.projects[0].rawSharePct, 100);
  assert.equal(selected.meta.modernSessions, 1);
  assert.equal(selected.meta.totalModernTurns, 1);
  assert.equal(selected.dataQuality.measuredTurns, 1);
  assert.deepEqual(selected.totals, { rawUncached: 7, cacheRead: 3, weightedScore: 14, tasks: 1, swaps: 0 });
  assert.deepEqual(selected.heaviestTasks.map((x) => x.project), ['b/app']);
  assert.equal(runUsage({ ...opts, projectFilter: 'PROJECT-#2' }).totals.rawUncached, 7);
  const empty = runUsage({ ...opts, project: 'absent' });
  assert.equal(empty.totals.rawUncached, 0);
  assert.deepEqual(empty.heaviestTasks, []);
  assert.match(empty.notice, /No projects match/);
  assert.match(formatUsageReport(empty), /No projects match/);
});

test('handoff retains successful edits, matches reordered IDs and avoids FIFO guesses', (t) => {
  const homeDir = tempHome(t);
  const edit = (Path, id) => ({ name: 'edit_file', id, args: { Path } });
  const command = (command, ids) => ({ name: 'run_command', args: { command }, ...ids });
  const result = (fields) => ({ type: 'TOOL_RESULT', ...fields });
  const turn = (...tool_calls) => planner({ tool_calls });
  const file = transcript(homeDir, 'private-session', [
    { type: 'USER_INPUT', content: 'private request' },
    turn(edit('saved.js', 'a'), edit('failed.js', 'b')),
    result({ tool_call_id: 'b', is_error: true }),
    result({ tool_use_id: 'a', status: 'DONE' }),
    turn(edit('saved.js', 7)), result({ callId: '7', isError: true }),
    turn(edit('bad.js')), { type: 'ERROR_MESSAGE', content: 'failed' },
    turn(edit('bad2.js')), result({ error: 'not found' }),
    turn(edit('result-id-only.js')), result({ toolCallId: 'only-on-result', status: 'ERROR' }),
    turn(edit('no-result.js')),
    turn(edit('implicit.js', 'known'), edit('rejected.js')),
    result({ is_error: true }),
    turn(command('node --test', { call_id: 1 }), command('npm run build', { callId: 2 }),
      command('npm run lint', { tool_call_id: 3 })),
    result({ toolCallId: '2', content: 'Command exited with code 8' }),
    result({ call_id: 3, status: 'error' }),
    result({ tool_call_id: '1', content: 'exit status 0' }),
    turn(command('npm test'), command('npm run check')),
    result({ content: 'exit status 0' }), result({ content: 'exit status 1' }),
  ]);
  const data = extractHandoffData(file, { homeDir });
  assert.deepEqual(data.modifiedFiles.map((f) => f.path), ['saved.js', 'no-result.js', 'implicit.js']);
  assert.deepEqual(data.recentCommands.map((c) => c.status), ['PASS', 'FAIL (exit 8)', 'FAIL', 'UNKNOWN', 'UNKNOWN']);
  assert.ok(formatHandoffMarkdown(data).split('\n').length <= 35);
  const json = invoke(homeDir, 'handoff', '--json').stdout;
  assert.doesNotMatch(json, /private|saved\.js|npm|agy-v050-/);
  assert.equal(JSON.parse(json).data.recentCommands[1].status, 'FAIL (exit 8)');
  assert.match(invoke(homeDir, 'handoff').stdout, /private request/);
  assert.match(invoke(homeDir, 'handoff', '--json', '--verbose').stdout, /saved\.js/);
});

test('loop thresholds are reachable, query whitespace is significant and denials expire', (t) => {
  const homeDir = tempHome(t);
  const cfgPath = getUserConfigPath(homeDir);
  write(cfgPath, { hardLoopLimit: 17, loopWarnThreshold: 17 });
  const invalid = loadConfigWithDiagnostics({ homeDir });
  assert.equal(invalid.warnings.length, 2);
  assert.equal(invalid.config.hardLoopLimit, 0);
  assert.equal(invalid.config.loopWarnThreshold, 3);
  write(cfgPath, { hardLoopLimit: 16, loopWarnThreshold: 16 });
  const { config, warnings } = loadConfigWithDiagnostics({ homeDir });
  assert.deepEqual(warnings, []);
  const state = createInitialState('test');
  for (let n = 1; n <= 16; n++) {
    state.turnCount = n;
    handlePostToolUse({ toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }, error: 'failed' }, state, config);
  }
  assert.equal(state.recentErrors.length, 16);
  assert.match(JSON.stringify(handlePreInvocation({}, state, { ...config, hardLoopLimit: 0 })), /Loop warning/);
  assert.equal(handlePreInvocation({}, state, config).terminationBehavior, 'terminate');
  const hash = (Query) => buildSearchHash('grep_search', { Query }, homeDir);
  assert.notEqual(hash(' foo'), hash('foo'));
  assert.notEqual(hash(' '), hash(''));
  const current = { epoch: state.epoch, turn: 13 };
  for (const key of ['deniedReads', 'deniedSearches']) {
    state[key] = { current, stale: { ...current, turn: 12 }, old: { ...current, epoch: -1 }, nil: null };
  }
  handlePreToolUse({ cwd: homeDir, toolCall: { name: 'grep_search', args: { Query: 'a' } } }, state, config);
  assert.deepEqual(state.deniedSearches, { current });
  assert.deepEqual(state.deniedReads, { current });
});

test('audit reads at most 4096 bytes and closes the skill descriptor', (t) => {
  const homeDir = tempHome(t);
  const file = write(path.join(homeDir, '.gemini', 'config', 'skills', 'large', 'SKILL.md'),
    '---\ndescription: short\n---\n' + 'x'.repeat(cap));
  const { openSync, readSync, closeSync, readFileSync } = fs;
  let skillFd, bytes = 0, closed = false, fullRead = false;
  t.mock.method(fs, 'openSync', (name, ...args) => {
    const fd = openSync(name, ...args);
    if (name === file) skillFd = fd;
    return fd;
  });
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file) fullRead = true;
    return readFileSync(name, ...args);
  });
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    const n = readSync(fd, ...args);
    if (fd === skillFd) bytes += n;
    return n;
  });
  t.mock.method(fs, 'closeSync', (fd) => {
    if (fd === skillFd) { closed = true; skillFd = undefined; }
    return closeSync(fd);
  });
  const audit = runAudit({ homeDir, cwd: homeDir });
  assert.equal(audit.skillsAndPlugins.totalCustomSkills, 1);
  assert.equal(fullRead, false);
  assert.ok(bytes > 0 && bytes <= 4096 && closed);
});

test('sliding ETA removes aging consumption, interpolates early peaks and handles zero pace', (t) => {
  const homeDir = tempHome(t);
  const nowMs = Date.now();
  const evaluate = (daily, weekly, rows) => {
    const filePath = transcript(homeDir, 'pace', rows.map(([age, input_tokens]) =>
      planner({ timestamp: nowMs - age * hour, input_tokens })));
    return runBudgetStatus({
      nowMs, homeDir, transcriptFiles: [{ filePath }],
      config: { ...DEFAULT_CONFIG, dailyUncachedBudgetTokens: daily, weeklyUncachedBudgetTokens: weekly },
    });
  };
  const slow = evaluate(100_000, 300_000, [[167.9, 190_000], [23.9, 95_000], [0.5, 1000]]);
  assert.equal(slow.meta.etaModel, 'sliding-window-constant-pace');
  assert.equal(slow.daily.estHoursAt1hPace, null);
  assert.equal(slow.weekly.estHoursAt1hPace, null);
  assert.equal(slow.daily.projectedToExceedAt5hPace, false);
  assert.match(formatBudgetReport(slow), /not projected \(constant pace\)/);
  const fast = evaluate(100_000, 500_000, [[23.9, 80_000], [0.5, 8000]]);
  assert.equal(fast.daily.estHoursAt1hPace, 11.5);
  assert.equal(fast.daily.estHoursAt5hPace, null);
  const peak = evaluate(100_000, 200_000, [[15, 96_500], [0.5, 1000]]);
  assert.equal(peak.daily.estHoursAt1hPace, 2.5);
  const stopped = evaluate(10_000, 50_000, [[10, 10_000]]);
  assert.equal(stopped.daily.estHoursAt5hPace, 0);
  assert.equal(stopped.weekly.estHoursAt1hPace, null);
});

test('doctor leaves unique legacy lines alone and safely archives a complete subset', (t) => {
  const homeDir = tempHome(t);
  const options = { homeDir, cwd: homeDir };
  const common = 'first rule\nsecond rule\n';
  const legacy = write(path.join(homeDir, '.gemini', 'GEMINI.md'), common + 'legacy only');
  const current = write(path.join(homeDir, '.gemini', 'config', 'GEMINI.md'), common + 'new rule');
  const audit = runAudit(options);
  const dup = audit.rules.duplicateGlobalRule;
  assert.equal(dup.similarityPct, 50);
  assert.equal(dup.uniqueLegacyLineCount, 1);
  assert.equal(dup.legacyContainmentPct, 67);
  assert.equal(dup.safeToAutoArchive, false);
  assert.match(formatAuditReport(audit), /merge 1 unique legacy line/);
  const partial = runDoctor({ ...options, fix: true });
  const finding = partial.findings.find((f) => f.id === 'duplicate-global-rule');
  assert.equal(finding.fixable, false);
  assert.match(finding.recommendation, /1 unique line/);
  assert.deepEqual(partial.appliedFixes, []);
  assert.equal(fs.readFileSync(legacy, 'utf8'), common + 'legacy only');
  const large = common + 'third rule\nfourth rule\nfifth rule\nsixth rule\nseventh rule';
  write(current, large);
  write(legacy, common);
  const subset = runAudit(options).rules.duplicateGlobalRule;
  assert.equal(subset.safeToAutoArchive, true);
  assert.equal(subset.uniqueLegacyLineCount, 0);
  assert.equal(subset.legacyContainmentPct, 100);
  assert.ok(subset.similarityPct < 40);
  const { appliedFixes } = runDoctor({ ...options, fix: true });
  assert.equal(appliedFixes.length, 1);
  const [fix] = appliedFixes;
  assert.ok(fix.rollback.includes(legacy) && fix.rollback.includes(fix.backupPath));
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.readFileSync(fix.backupPath, 'utf8'), common);
  fs.renameSync(fix.backupPath, fix.originalPath);
  assert.equal(fs.readFileSync(legacy, 'utf8'), common);
  assert.equal(fs.readFileSync(current, 'utf8'), large);
});

function pluginPaths(t) {
  const homeDir = tempHome(t);
  const srcRoot = path.join(homeDir, 'src');
  const dst = path.join(homeDir, '.gemini', 'config', 'plugins', 'antigravity-quota-guard');
  return { homeDir, srcRoot, dst };
}

test('install rejects absent or linked manifests, linked destination and nested junctions', (t) => {
  const options = pluginPaths(t);
  const { srcRoot, dst, homeDir } = options;
  const install = () => installPlugin(options);
  assert.throws(install, /manifest plugin\.json/);
  write(path.join(srcRoot, 'plugin.json'), {});
  assert.throws(install, /manifest hooks\.json/);
  const junction = (name) => {
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.symlinkSync(path.join(homeDir, 'outside'), name, process.platform === 'win32' ? 'junction' : 'dir');
  };
  const outside = write(path.join(homeDir, 'outside', 'keep'), 'unchanged');
  junction(path.join(srcRoot, 'hooks.json'));
  assert.throws(install, /manifest hooks\.json/);
  const second = pluginPaths(t);
  write(path.join(second.srcRoot, 'plugin.json'), {});
  write(path.join(second.srcRoot, 'hooks.json'), {});
  junction(second.dst);
  assert.throws(() => installPlugin(second), /target symlink/);
  const third = pluginPaths(t);
  junction(path.join(third.dst, 'lib', 'nested'));
  assert.throws(() => installPlugin({ ...third, srcRoot: second.srcRoot }), /target symlink/);
  assert.equal(fs.existsSync(dst), false);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'unchanged');
});

test('watched plugin fallback rolls back failed copies and prunes nested stale files', (t) => {
  const options = pluginPaths(t);
  const { srcRoot, dst } = options;
  write(path.join(srcRoot, 'plugin.json'), { version: PKG_VERSION });
  write(path.join(srcRoot, 'hooks.json'), {});
  write(path.join(srcRoot, 'lib', 'new.mjs'), 'new');
  write(path.join(srcRoot, 'lib', 'nested', 'live.mjs'), 'new version');
  write(path.join(dst, 'plugin.json'), { version: '0.4.1' });
  write(path.join(dst, 'lib', 'nested', 'live.mjs'), 'old version');
  write(path.join(dst, 'lib', 'nested', 'old.mjs'), 'old');
  write(path.join(dst, 'lib', 'stale', 'old.mjs'), 'old');
  const { renameSync, copyFileSync } = fs;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (src === dst) throw Object.assign(new Error('watched'), { code: 'EBUSY' });
    return renameSync(src, dest);
  });
  let fail = true;
  t.mock.method(fs, 'copyFileSync', (src, dest, flags) => {
    if (fail && dest === path.join(dst, 'lib', 'new.mjs')) {
      fail = false;
      throw new Error('simulated copy failure');
    }
    return copyFileSync(src, dest, flags);
  });
  const contents = (dir) => snapshot(dir).map(([name, , , content]) => [name, content]);
  const original = contents(dst);
  assert.throws(() => installPlugin(options), /restored.*simulated copy failure/);
  assert.deepEqual(contents(dst), original);
  assert.equal(installPlugin(options), dst);
  assert.deepEqual(contents(dst), contents(srcRoot));
  assert.deepEqual(fs.readdirSync(path.dirname(dst)), [path.basename(dst)]);
});

test('CLI reports versions and drift, hides local paths, supports help and explains empty reports', (t) => {
  const { homeDir, dst } = pluginPaths(t);
  for (const flag of ['--version', '-v']) assert.equal(invoke(homeDir, flag).stdout.trim(), PKG_VERSION);
  for (const command of ['autopsy', 'usage', 'budget', 'burn', 'handoff', 'compare', 'doctor',
    'explain', 'audit', 'status', 'stats', 'mode', 'config', 'export']) {
    const flag = command === 'mode' ? '-h' : '--help';
    assert.ok(invoke(homeDir, command, flag).stdout.includes('Usage: agy-guard ' + command));
  }
  assert.deepEqual(fs.readdirSync(homeDir), []);
  for (const command of ['autopsy', 'usage', 'budget', 'burn']) {
    assert.match(invoke(homeDir, command).stdout, /No Antigravity transcript logs.*~\/\.gemini\/antigravity\/brain\//);
    assert.match(JSON.parse(invoke(homeDir, command, '--json').stdout).meta.hint, /No Antigravity/);
  }
  write(path.join(dst, 'plugin.json'), { version: '0.4.1' });
  write(getUserConfigPath(homeDir), { trustedWorkspaces: [homeDir] });
  write(path.join(homeDir, '.agy-guard.json'), { hardLoopLimit: 17, mode: homeDir, trustedWorkspaces: [homeDir] });
  const json = invoke(homeDir, 'status', '--json');
  assert.doesNotMatch(json.stdout + json.stderr, /agy-v050-/);
  const status = JSON.parse(json.stdout);
  assert.equal(status.cliVersion, PKG_VERSION);
  assert.equal(status.installedVersion, '0.4.1');
  assert.equal(status.versionDrift, true);
  assert.match(status.driftNotice, /agy-guard install/);
  assert.ok(invoke(homeDir, 'status').stdout.includes(`Plugin version drift: installed v0.4.1 vs CLI v${PKG_VERSION}`));
  const verbose = JSON.parse(invoke(homeDir, 'status', '--json', '--verbose').stdout);
  assert.equal(verbose.installedDir, dst);
  assert.equal(
    fs.realpathSync(verbose.workspaceConfigPath),
    fs.realpathSync(path.join(homeDir, '.agy-guard.json'))
  );
  write(path.join(dst, 'plugin.json'), { version: PKG_VERSION });
  assert.equal(JSON.parse(invoke(homeDir, 'status', '--json').stdout).versionDrift, false);
});
