import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, getUserConfigPath, loadConfigWithDiagnostics } from '../lib/config.mjs';
import { runDoctor } from '../lib/doctor.mjs';
import { handlePostToolUse, safeCommandLabel } from '../hooks/post-tool-use.mjs';
import { handlePreInvocation } from '../hooks/pre-invocation.mjs';
import { createInitialState, pruneExpiredStateFiles, syncStateWithTranscript } from '../lib/state.mjs';
import { formatAutopsyReport, runAutopsy, runBurn } from '../lib/autopsy.mjs';
import { runCompare, formatCompareReport } from '../lib/compare.mjs';
import { runBudgetStatus, formatBudgetReport } from '../lib/budget.mjs';
import { normalizeObject } from '../lib/transcript.mjs';
import { createEmptyStats, getStatsPath, loadStats, recordStatsDelta, resetStats } from '../lib/stats.mjs';
import { redactSecrets, runHandoff } from '../lib/handoff.mjs';

const cli = fileURLToPath(new URL('../bin/agy-guard.mjs', import.meta.url));

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-v041-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.dirname(getUserConfigPath(home)), { recursive: true });
  return home;
}

function runNode(home, args, input) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home };
  const child = spawnSync(process.execPath, args, {
    shell: false,
    cwd: home, encoding: 'utf8', input,
    env,
  });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  return child.stdout;
}

test('B05: linked CLI runs help, importing it stays silent', (t) => {
  const home = tempHome(t);
  const link = path.join(home, 'linked');
  // A junction exercises realpath resolution without Windows symlink privileges.
  const windows = process.platform === 'win32';
  fs.symlinkSync(windows ? path.dirname(cli) : cli, link, windows ? 'junction' : 'file');
  assert.match(runNode(home, [windows ? path.join(link, path.basename(cli)) : link, 'help']), /Usage:/);
  const url = new URL('../bin/agy-guard.mjs', import.meta.url);
  assert.equal(runNode(home, ['--input-type=module', '-e', 'import ' + JSON.stringify(url)]), '');
});

test('B02: only trusted workspaces can toggle enabled and observeOnly in either direction', (t) => {
  const cwd = tempHome(t);
  const configPath = getUserConfigPath(cwd);
  for (const key of ['enabled', 'observeOnly']) {
    for (const value of [true, false]) {
      fs.writeFileSync(path.join(cwd, '.agy-guard.json'), JSON.stringify({ [key]: !value }));
      for (const trusted of [false, true]) {
        fs.writeFileSync(configPath, JSON.stringify({ [key]: value, trustedWorkspaces: trusted ? [cwd] : [] }));
        const diag = loadConfigWithDiagnostics({ configPath, cwd, homeDir: cwd });
        assert.equal(diag.config[key], trusted ? !value : value);
        assert.equal(diag.warnings.some((w) => w.includes(key) && w.includes('untrusted')), !trusted);
      }
    }
  }
});

test('B11: doctor distinguishes broken global JSON from a missing file and leaves it intact', (t) => {
  const homeDir = tempHome(t);
  const configPath = getUserConfigPath(homeDir);
  assert.equal(loadConfigWithDiagnostics({ configPath }).userConfigExists, false);
  fs.writeFileSync(configPath, '{"enabled":');
  const diag = loadConfigWithDiagnostics({ configPath });
  assert.equal(diag.userConfigExists, true);
  assert.ok(diag.configParseError);
  const report = runDoctor({ homeDir, cwd: homeDir, fix: true });
  assert.ok(report.findings.some((f) => /JSON syntax/i.test(f.title) && !f.fixable));
  assert.equal(fs.readFileSync(configPath, 'utf8'), '{"enabled":');
});

test('B03: labels, error state and loop notices retain only the executable', () => {
  for (const [command, expected] of [
    ['API_TOKEN=MARKER node test.mjs', 'node'],
    ['env -i -u VAR SECRET="space MARKER" npm test', 'npm'],
    ["sudo -u user nohup time -p cross-env KEY='two MARKER' /bin/tool", 'tool'],
    ['env SECRET=MARKER', null],
    ['API_TOKEN="one MARKER"', null],
    ['bad-name=MARKER', null],
  ]) {
    const args = { command };
    const label = safeCommandLabel('run_command', args);
    if (expected) assert.equal(label, 'run_command (' + expected + ')');
    assert.doesNotMatch(label, /MARKER|=/);
    const state = createInitialState();
    for (let i = 0; i < 3; i++) {
      handlePostToolUse({ toolCall: { name: 'run_command', args }, error: 'failed' }, state, DEFAULT_CONFIG);
    }
    const notice = handlePreInvocation({}, state, DEFAULT_CONFIG);
    assert.match(JSON.stringify(notice), /Loop warning/);
    assert.doesNotMatch(JSON.stringify([state.recentErrors, notice]), /MARKER/);
  }
});

test('B03: handoff redacts quoted and plain secret assignments without hiding file paths', (t) => {
  const homeDir = tempHome(t);
  const session = path.join(homeDir, 'transcript.jsonl');
  const content = '{"api_key": "one \\"MARKER\\""} \'client_secret\': \'two MARKER\' token: MARKER api_key=abc src/token.js';
  const command = 'env SECRET="two MARKER" npm test';
  fs.writeFileSync(session, JSON.stringify({ type: 'USER_INPUT', content }) + '\n' +
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { command } }] }));
  const { markdown } = runHandoff({ homeDir, session });
  assert.doesNotMatch(markdown, /MARKER|abc\b/);
  assert.match(markdown, /src\/token\.js/);
  assert.match(markdown, /npm test/);
  assert.equal(JSON.parse(redactSecrets('{"secret_token":"abc"}')).secret_token, '[REDACTED]');
});

const dispatcher = new URL('../hooks/dispatcher.mjs', import.meta.url);
const swarm = { toolCall: { name: 'swarm', args: { action: 'add', n: 3 } } };

function dispatch(home, event, payload, failSave = false) {
  const args = failSave
    ? ['--input-type=module', '-e', `
        import fs from 'node:fs';
        fs.renameSync = () => { throw new Error('simulated state save failure'); };
        process.argv.splice(1, 0, 'dispatcher');
        await import(${JSON.stringify(dispatcher)});
      `, event]
    : [fileURLToPath(dispatcher), event];
  return JSON.parse(runNode(home, args, JSON.stringify(payload)));
}

test('B01: failed state saves discard deny, ask, overwrite and terminate with all action counters', (t) => {
  const home = tempHome(t);
  fs.writeFileSync(getUserConfigPath(home), JSON.stringify({ commandOverwrite: true, hardLoopLimit: 3 }));
  const read = { toolCall: { name: 'read_file', args: { Path: 'sample.txt' } } };
  const command = { toolCall: { name: 'run_command', args: { CommandLine: 'git diff' } } };
  fs.writeFileSync(path.join(home, 'sample.txt'), 'sample');
  dispatch(home, 'PostToolUse', read);
  for (let i = 0; i < 3; i++) dispatch(home, 'PostToolUse', { ...command, error: 'failed' });
  for (const payload of [read, swarm, command]) {
    assert.deepEqual(dispatch(home, 'PreToolUse', payload, true), { decision: 'allow' });
  }
  assert.deepEqual(dispatch(home, 'PreInvocation', {}, true), {});
  assert.deepEqual(loadStats(getStatsPath(home)).totals, { ...createEmptyStats().totals, hookInvocations: 8 });

  assert.equal(dispatch(home, 'PreToolUse', read).decision, 'deny');
  assert.equal(dispatch(home, 'PreToolUse', swarm).decision, 'ask');
  assert.equal(dispatch(home, 'PreToolUse', command).overwrite.CommandLine, 'git diff --stat');
  assert.equal(dispatch(home, 'PreInvocation', {}).terminationBehavior, 'terminate');
});

test('B19: stdin accepts 2 MiB, then fails open without processing larger payloads', (t) => {
  const home = tempHome(t);
  const payload = { ...swarm, padding: '' };
  payload.padding = 'x'.repeat(2 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(payload)));
  assert.equal(dispatch(home, 'PreToolUse', payload).decision, 'ask');
  payload.padding += 'x';
  assert.deepEqual(dispatch(home, 'PreToolUse', payload), { decision: 'allow' });
  for (const event of ['PreInvocation', 'PostToolUse']) assert.deepEqual(dispatch(home, event, payload), {});
  assert.equal(loadStats(getStatsPath(home)).totals.hookInvocations, 1);
});

test('B19: pruning is bounded and a transcript-free session does not prune on each hook', (t) => {
  const home = tempHome(t);
  dispatch(home, 'PreToolUse', {});
  const dir = path.join(home, fs.readdirSync(home).find((name) => name.startsWith('agy-guard-')));
  const stale = path.join(dir, 'stale.json');
  fs.writeFileSync(stale, '{}');
  fs.utimesSync(stale, 1, 1);
  dispatch(home, 'PreToolUse', {});
  assert.ok(fs.existsSync(stale));
  const clutter = fs.mkdtempSync(path.join(home, 'clutter-'));
  for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(clutter, i + '.tmp'), '');
  pruneExpiredStateFiles(clutter, Date.now() + 2 * 86_400_000, 3);
  assert.equal(fs.readdirSync(clutter).length, 7);
});

test('B06: compare and stats leave oversized logs, snapshot, mtimes and parent mode untouched', (t) => {
  const home = tempHome(t);
  const file = getStatsPath(home);
  const dir = path.dirname(file);
  fs.writeFileSync(file, JSON.stringify(createEmptyStats()));
  fs.writeFileSync(file + '.log', '{"hookInvocations":1}\n'.repeat(4000));
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o755);
  const fingerprint = () => [dir, ...fs.readdirSync(dir).map((f) => path.join(dir, f))].map((f) => {
    const { mode, mtimeMs, size } = fs.statSync(f);
    return [f, mode, mtimeMs, size, f === dir ? null : fs.readFileSync(f, 'utf8')];
  });
  const before = fingerprint();
  runNode(home, [cli, 'compare', '--json']);
  runNode(home, [cli, 'stats', '--json']);
  assert.deepEqual(fingerprint(), before);
  const chmod = t.mock.method(fs, 'chmodSync');
  assert.equal(recordStatsDelta({ loopWarnings: 1 }, file), true);
  assert.equal(chmod.mock.callCount(), 0);
  assert.equal(fs.statSync(dir).mode, before[0][1]);
});

test('B18: interrupted rotations and failed cleanup fold each generation exactly once', (t) => {
  const file = getStatsPath(tempHome(t));
  const base = createEmptyStats();
  base.totals.hookInvocations = 10;
  fs.writeFileSync(file, JSON.stringify(base));
  const log = file + '.log';
  fs.writeFileSync(log + '.123.deadbeef.compact', '{"hookInvocations":2}\n');
  fs.writeFileSync(log, '{"hookInvocations":3}\n');
  const count = () => loadStats(file).totals.hookInvocations;
  assert.equal(count(), 15);
  assert.equal(count(), 15);
  const rename = fs.renameSync;
  const failure = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) {
      fs.writeFileSync(log, '{"hookInvocations":4}\n');
      throw new Error('snapshot failed after rotation');
    }
    return rename(from, to);
  });
  fs.appendFileSync(log, '\n'.repeat(65536));
  assert.ok(recordStatsDelta({ hookInvocations: 1 }, file));
  failure.mock.restore();
  assert.equal(count(), 20);
  const unlink = fs.unlinkSync;
  const cleanup = t.mock.method(fs, 'unlinkSync', (p) => {
    if (p.endsWith('.compact')) throw new Error('cleanup interrupted');
    return unlink(p);
  });
  fs.appendFileSync(log, '\n'.repeat(65536));
  assert.ok(recordStatsDelta({ hookInvocations: 1 }, file));
  cleanup.mock.restore();
  assert.equal(JSON.parse(fs.readFileSync(file)).totals.hookInvocations, 21);
  assert.equal(count(), 21);
  fs.appendFileSync(log, '\n'.repeat(65536));
  assert.ok(recordStatsDelta({ hookInvocations: 1 }, file));
  assert.equal(count(), 22);
  assert.equal(fs.readdirSync(path.dirname(file)).some((f) => f.endsWith('.compact')), false);
  fs.writeFileSync(log + '.compact', '{"hookInvocations":5}\n');
  assert.ok(resetStats(file));
  assert.equal(count(), 0);
});

function transcript(homeDir, name, records) {
  const filePath = path.join(homeDir, name + '.jsonl');
  fs.writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { filePath, conversationId: name };
}

const planner = { type: 'PLANNER_RESPONSE', model: 'pro' };

test('B09: budget reports unreadable transcripts alongside known spend', (t) => {
  const homeDir = tempHome(t);
  const file = transcript(homeDir, 'budget', [{ ...planner, input_tokens: 15_000 }]);
  const config = { ...DEFAULT_CONFIG, dailyUncachedBudgetTokens: 100_000 };
  const report = runBudgetStatus({ homeDir, config, transcriptFiles: [file, { filePath: file.filePath + '.gone' }] });
  assert.equal(report.daily.usedUncached, 15_000);
  assert.equal(report.unreadableFiles, 1);
  assert.match(formatBudgetReport(report), /warning.*1 unreadable/i);
  assert.doesNotMatch(formatBudgetReport(report), /\[OK\]/);
});

test('B10: checkpoint clears stale context and absorbs its drop even across a telemetry gap', (t) => {
  const homeDir = tempHome(t);
  const high = { ...planner, input_tokens: 20_000, cache_read_tokens: 130_000 };
  const low = { ...planner, input_tokens: 10_000, cache_read_tokens: 0 };
  const file = transcript(homeDir, 'checkpoint', [high, { type: 'CHECKPOINT' }, planner]);
  const state = createInitialState();
  syncStateWithTranscript(state, file.filePath);
  assert.equal(state.epoch, 1);
  assert.equal(state.lastTotalInput, 0);
  assert.deepEqual(handlePreInvocation({}, state, DEFAULT_CONFIG), {});
  const count = () => runAutopsy({ homeDir, config: DEFAULT_CONFIG, transcriptFiles: [file] }).wastePatterns.compactionsDetected;
  fs.appendFileSync(file.filePath, JSON.stringify(low) + '\n');
  syncStateWithTranscript(state, file.filePath);
  assert.equal(state.epoch, 1);
  assert.equal(count(), 1);
  assert.equal(state.totalUncached, 30_000);
  fs.appendFileSync(file.filePath, JSON.stringify(high) + '\n' + JSON.stringify(low) + '\n');
  syncStateWithTranscript(state, file.filePath);
  assert.equal(state.epoch, 2);
  assert.equal(count(), 2);
});

test('B07: session groups and projects weight measured turns across sessions', (t) => {
  const homeDir = tempHome(t);
  const small = { ...planner, input_tokens: 10_000, cache_read_tokens: 10_000 };
  const large = { ...planner, input_tokens: 10_000, cache_read_tokens: 70_000 };
  const transcriptFiles = [
    transcript(homeDir, 'one', [small, planner, small]),
    transcript(homeDir, 'two', [large]),
  ];
  const rep = runAutopsy({ homeDir, config: DEFAULT_CONFIG, transcriptFiles });
  assert.equal(rep.sessionComparison.singleModel.turns, 4);
  assert.equal(rep.sessionComparison.singleModel.avgUncachedPerTurn, 10_000);
  assert.equal(rep.sessionComparison.singleModel.avgContextTokens, 40_000);
  assert.equal(rep.projects[0].avgContextTokens, 40_000);
  assert.equal(rep.projects[0].cacheHitPct, 75);
});

test('B07/B08: partial input contributes to uncached spend but never to cache or context averages', (t) => {
  const homeDir = tempHome(t);
  const measured = { ...planner, input_tokens: 1_000, cache_read_tokens: 9_000 };
  const partial = { ...planner, input_tokens: 4_000 };
  const zero = { ...planner, usage: { input_tokens: 2_000, cache_read_input_tokens: 0 } };
  assert.equal(normalizeObject(partial).hasCacheTelemetry, false);
  assert.equal(normalizeObject(zero).hasCacheTelemetry, true);
  const rows = [{ type: 'USER_INPUT' }, measured, measured, partial, zero, { ...planner, cache_read_tokens: 123 }];
  const nowMs = Date.now();
  const file = transcript(homeDir, 'partial', rows.map((r) => ({ ...r, created_at: new Date(nowMs - 1000) })));
  const options = { homeDir, config: DEFAULT_CONFIG, transcriptFiles: [file], nowMs };
  const rep = runAutopsy(options);
  assert.equal(rep.dataQuality.partialTelemetryTurns, 2);
  assert.equal(rep.dataQuality.telemetryCoveragePct, 60);
  assert.equal(rep.cacheAndSwaps.avgContextTokens, 7_333);
  assert.equal(rep.sessionComparison.singleModel.avgUncachedPerTurn, 2_000);
  assert.equal(rep.cacheAndSwaps.sameModelAvgUncached, 2_333);
  assert.equal(rep.cacheAndSwaps.sameModelCacheHitPct, 75);
  assert.equal(rep.idleGapTtl.buckets[0].n, 2);
  assert.equal(rep.idleGapTtl.buckets[0].avgCacheHitPct, 75);
  assert.equal(rep.idleGapTtl.buckets[0].avgUncached, 2_333);
  for (const item of [rep.projects[0], rep.sessions[0], rep.heaviestTasks[0], rep.rollingBurn5h, runBurn(options)]) {
    assert.equal(item.rawUncached, 8_000);
    assert.ok(Math.abs(item.cacheHitPct - 81.81818) < 0.001);
  }
  assert.ok(Math.abs(runBudgetStatus(options).pace.last5hCacheHitPct - 81.81818) < 0.001);
});

test('B07/B08: compare has no context or cache delta when only uncached tokens were measured', (t) => {
  const homeDir = tempHome(t);
  const before = { ...planner, created_at: '2026-11-01', input_tokens: 100, cache_read_tokens: 100 };
  const after = { ...planner, created_at: '2026-11-03', input_tokens: 100 };
  const file = transcript(homeDir, 'compare', [
    before, before, { ...before, model: 'flash' }, after, after, { ...after, model: 'flash' },
  ]);
  const report = runCompare({ homeDir, since: '2026-11-02', config: DEFAULT_CONFIG, transcriptFiles: [file] });
  assert.equal(report.before.avgContextTokens, 200);
  assert.equal(report.deltas.avgContextTokens, null);
  assert.equal(report.deltas.sameModelCacheHitPct, null);
  assert.equal(report.deltas.swapCacheHitPct, null);
  assert.equal(report.deltas.swapAvgUncached, 0);
  assert.match(formatCompareReport(report), /Avg active context\s+200\s+n\/a\s+n\/a/);
});

test('B08/B10: partial live telemetry cannot imply a context drop or a zero cache hit', (t) => {
  const homeDir = tempHome(t);
  const file = transcript(homeDir, 'live-partial', [
    { ...planner, input_tokens: 10_000, cache_read_input_tokens: 140_000 },
    { ...planner, model: 'flash', input_tokens: 35_000 },
  ]);
  const state = syncStateWithTranscript(createInitialState(), file.filePath);
  assert.equal(state.epoch, 0);
  assert.equal(state.totalUncached, 45_000);
  assert.equal(state.lastSwapEvent.cacheHitPct, null);
  const config = { ...DEFAULT_CONFIG, contextWarnTokens: 200_000 };
  assert.deepEqual(handlePreInvocation({}, state, config), {});
  const notice = handlePreInvocation({}, state, { ...config, swapWarnUncachedTokens: 30_000 });
  assert.match(JSON.stringify(notice), /cache hit unavailable/);
});

test('B08: reports distinguish unmeasured cache rates from measured 0%', (t) => {
  const homeDir = tempHome(t);
  const turn = { ...planner, input_tokens: 300 };
  const file = transcript(homeDir, 'no-cache', [turn, turn, { ...turn, model: 'flash' }]);
  const options = { homeDir, transcriptFiles: [file], config: DEFAULT_CONFIG };
  assert.doesNotMatch(formatAutopsyReport(runAutopsy(options)), /0\.0%\s+(?:median )?cache/);
  assert.match(formatBudgetReport(runBudgetStatus(options)), /5h cache hit: n\/a/);
  const measured = { ...turn, cache_read_input_tokens: 0 };
  transcript(homeDir, 'no-cache', [measured, measured]);
  assert.match(formatAutopsyReport(runAutopsy(options)), /Same-model turns.*0\.0% cache hit/);
});
