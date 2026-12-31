#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { formatAuditReport, runAudit } from '../lib/audit.mjs';
import {
  formatAutopsyReport,
  formatBurnReport,
  formatUsageReport,
  runAutopsy,
  runBurn,
  runUsage,
} from '../lib/autopsy.mjs';
import { formatBudgetReport, runBudgetStatus } from '../lib/budget.mjs';
import { formatCompareReport, runCompare } from '../lib/compare.mjs';
import {
  applyConfigProfile,
  CONFIG_PROFILES,
  DEFAULT_CONFIG,
  getUserConfigPath,
  loadConfigWithDiagnostics,
} from '../lib/config.mjs';
import { formatDoctorReport, runDoctor } from '../lib/doctor.mjs';
import { runExport } from '../lib/export.mjs';
import { formatHandoffMarkdown, runHandoff } from '../lib/handoff.mjs';
import { getStateDir } from '../lib/state.mjs';
import { formatStatsReport, getStatsPath, loadStats, resetStats } from '../lib/stats.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function readVersion(manifest) {
  try {
    const { version } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    return typeof version === 'string' && /^[\w.+-]+$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

const CLI_VERSION = readVersion(path.join(PLUGIN_ROOT, 'package.json'));

// Strict curated allowlist copied during `agy-guard install` (never copies .env, .git, test/, etc.).
const INSTALL_FILES = ['plugin.json', 'hooks.json', 'package.json', 'README.md', 'LICENSE'];
const INSTALL_DIRS = ['bin', 'hooks', 'lib', 'rules', 'skills'];

const ALLOWED_FLAGS = new Map([
  ['autopsy', new Set(['--days', '--all', '--verbose', '-v', '--json'])],
  ['usage', new Set(['--project', '--days', '--all', '--verbose', '-v', '--json'])],
  ['budget', new Set(['--json'])],
  ['export', new Set(['--format', '--days', '--all', '--verbose', '-v', '--out'])],
  ['burn', new Set(['--hours', '--json'])],
  ['handoff', new Set(['--session', '--out', '--json', '--verbose'])],
  ['audit', new Set(['--cwd', '--days', '--json'])],
  ['compare', new Set(['--days', '--since', '--json'])],
  ['doctor', new Set(['--fix', '--yes', '--cwd', '--days', '--json'])],
  ['stats', new Set(['--json', '--reset'])],
  ['mode', new Set(['--workspace'])],
  ['status', new Set(['--cwd', '--json', '--verbose'])],
  ['explain', new Set(['--cwd', '--json', '--verbose'])],
  ['config', new Set(['--init', '--cwd', '--verbose'])],
  ['install', new Set([])],
  ['uninstall', new Set([])],
  ['help', new Set([])],
]);

export function parseFlags(subcommand, args) {
  const allowed = ALLOWED_FLAGS.get(subcommand);
  if (!allowed) {
    throw new Error(`Unknown command "${subcommand}". Run \`agy-guard help\` for usage.`);
  }

  if (args.includes('--help') || args.includes('-h')) return { help: true };
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (subcommand === 'mode' && !a.startsWith('-')) {
      if (flags.profile) {
        throw new Error(`Unexpected extra argument "${a}" for \`agy-guard mode\`.`);
      }
      if (!Object.prototype.hasOwnProperty.call(CONFIG_PROFILES, a)) {
        throw new Error(
          `Unknown profile "${a}". Expected one of: ${Object.keys(CONFIG_PROFILES).join(', ')}.`
        );
      }
      flags.profile = a;
      continue;
    }

    if (subcommand === 'budget' && !a.startsWith('-')) {
      if (flags.action) {
        throw new Error(`Unexpected extra argument "${a}" for \`agy-guard budget\`.`);
      }
      if (a !== 'status') {
        throw new Error(`Unknown budget subcommand "${a}". Expected: status.`);
      }
      flags.action = a;
      continue;
    }

    if (!allowed.has(a)) {
      throw new Error(`Unknown or unsupported flag "${a}" for \`agy-guard ${subcommand}\`.`);
    }

    if (a === '--json') flags.json = true;
    else if (a === '--verbose' || a === '-v') flags.verbose = true;
    else if (a === '--all') flags.all = true;
    else if (a === '--project') {
      const value = args[i + 1];
      flags.project = value && !value.startsWith('-') ? args[++i] : true;
    } else if (a === '--init') flags.init = true;
    else if (a === '--reset') flags.reset = true;
    else if (a === '--workspace') flags.workspace = true;
    else if (a === '--fix') flags.fix = true;
    else if (a === '--yes') flags.yes = true;
    else if (a === '--days') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Flag `--days` requires a non-negative number (use 0 or `--all` for all time).');
      }
      const n = Number(next);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(`Invalid \`--days\` value "${next}". Expected a non-negative number.`);
      }
      if (subcommand === 'compare' && n < 1) {
        throw new Error('Flag `--days` for `agy-guard compare` must be >= 1.');
      }
      flags.days = n;
      i += 1;
    } else if (a === '--since') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Flag `--since` requires a date/timestamp (e.g. 2026-11-25).');
      }
      if (!Number.isFinite(Date.parse(next))) {
        throw new Error(`Invalid \`--since\` date/timestamp "${next}". Use ISO format like 2026-11-25.`);
      }
      flags.since = next;
      i += 1;
    } else if (a === '--cwd') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Flag `--cwd` requires a directory path.');
      }
      flags.cwd = next;
      i += 1;
    } else if (a === '--hours') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Flag `--hours` requires a positive number (e.g. 5).');
      }
      const n = Number(next);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid \`--hours\` value "${next}". Expected a positive number.`);
      }
      flags.hours = n;
      i += 1;
    } else if (a === '--session') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Flag `--session` requires a conversation ID prefix or transcript path.');
      }
      flags.session = next;
      i += 1;
    } else if (a === '--out') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Flag `--out` requires an output file path.');
      }
      flags.out = next;
      i += 1;
    } else if (a === '--format') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Flag `--format` requires one of: csv, json, md.');
      }
      const fmt = next.toLowerCase();
      if (!['csv', 'json', 'md', 'markdown'].includes(fmt)) {
        throw new Error(`Invalid \`--format\` value "${next}". Expected one of: csv, json, md.`);
      }
      flags.format = fmt;
      i += 1;
    }
  }
  return flags;
}

function printHelp(sub = null) {
  const help = `antigravity-quota-guard (agy-guard) — Local-first quota autopsy & hook guard for Google Antigravity

Usage:
  agy-guard --version | -v
      Print the CLI version. Use --help or -h after any command for its options.

  agy-guard autopsy [--days N] [--all] [--verbose] [--json]
      Analyze local Antigravity transcripts for model-swap cache misses (thinking-tier
      shift, frontier return, delegation, lateral/unknown), empirical idle-gap TTL,
      single vs multi-swap sessions, 5h burn-rate, repeated reads, and heaviest sessions.

  agy-guard usage [--project <name>] [--days N] [--all] [--verbose] [--json]
      Show token usage grouped by Git root (deduplicating worktrees) and heaviest
      user-prompt tasks. Filter by alias or folder name, ignoring case.

  agy-guard budget [status] [--json]
      Show rolling 1h/5h burn pace vs. opt-in local daily/weekly uncached token budgets
      (clearly labeled as local token budget estimates, NOT official quota percentages).

  agy-guard export [--format csv|json|md] [--days N] [--all] [--verbose] [--out <file>]
      Export anonymized session & project metrics to CSV, JSON, or Markdown (no prompts
      or secrets included; CSV cells are formula-injection safe).

  agy-guard burn [--hours N] [--json]
      Show rolling N-hour (default 5h) burn rate: sessions, turns, swaps, raw uncached
      tokens/hour, and relative weighted tier score/hour.

  agy-guard handoff [--session <id>] [--out <file>] [--json] [--verbose]
      Extract a zero-token compact Markdown session handoff (modified files, recent checks,
      secret-redacted last request, and context size) without spending model quota.
      JSON hides local details by default. Add --verbose to include them.

  agy-guard compare [--days N] [--since YYYY-MM-DD] [--json]
      Compare N-day transcript metrics before vs. after plugin install (or --since):
      avg context, same-model & swap cache hit, uncached/swap, ping-pong, and duplicate reads.

  agy-guard audit [--cwd <dir>] [--days N] [--json]
      Inspect cold-start context bloat: duplicate global GEMINI.md rules, configured vs.
      cached MCP tool schemas, 30-day unused active MCP servers, and top skill sources.

  agy-guard doctor [--fix] [--yes] [--cwd <dir>] [--days N] [--json]
      Run read-only config/MCP diagnostics with an action list. With --fix, safely archives
      legacy rules already present in the current GEMINI.md and repairs invalid global values.

  agy-guard stats [--json] [--reset]
      Show anonymous runtime hook counters (blocked/observed duplicate reads, alerts,
      telemetry gaps, and estimated avoided read tokens).

  agy-guard mode [observe|balanced|saver|performance] [--workspace]
      Show active profile or switch global ~/.gemini/config/agy-guard.json
      (or ./.agy-guard.json with --workspace) to a preset profile.

  agy-guard explain [--cwd <dir>] [--json] [--verbose]
      Show effective guards, sources, trust and rejected overrides without writing files.

  agy-guard status [--cwd <dir>] [--json] [--verbose]
      Show installation status, Antigravity config enabled state, active profile,
      workspace override, CLI/plugin version drift and session caches.

  agy-guard config [--init] [--cwd <dir>] [--verbose]
      Print effective configuration, or write defaults to ~/.gemini/config/agy-guard.json.

  agy-guard install
      Stage and install curated plugin files into ~/.gemini/config/plugins/antigravity-quota-guard/.

  agy-guard uninstall
      Remove the installed plugin from ~/.gemini/config/plugins/antigravity-quota-guard/.
`;
  const section = sub && help.split('\n\n').find((s) => s.trimStart().startsWith(`agy-guard ${sub}`));
  console.log(section ? `Usage: ${section.trim()}` : help);
}

function copyDirCuratedNoSymlinks(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue; // never dereference symlinks
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirCuratedNoSymlinks(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function getInstalledPluginDir(homeDir = os.homedir()) {
  return path.join(homeDir, '.gemini', 'config', 'plugins', 'antigravity-quota-guard');
}

function getAntigravityPluginEnabledState(homeDir = os.homedir()) {
  const cfgPath = path.join(homeDir, '.gemini', 'config', 'config.json');
  try {
    if (!fs.existsSync(cfgPath)) return 'default (enabled on discovery)';
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const entry = cfg?.plugins?.['antigravity-quota-guard'];
    if (!entry || typeof entry.enabled !== 'boolean') return 'default (enabled on discovery)';
    return entry.enabled ? 'enabled in config.json' : 'DISABLED in config.json';
  } catch {
    return 'unknown';
  }
}

function emitConfigWarnings(warnings) {
  for (const w of warnings) {
    console.error(`[agy-guard config warning] ${w}`);
  }
}

function diagnostics(flags) {
  const diag = loadConfigWithDiagnostics({ cwd: flags.cwd || process.cwd() });
  if (flags.verbose) return diag;
  const mask = (paths) => Array.isArray(paths) ? paths.map(() => '[hidden]') : '[hidden]';
  diag.config.trustedWorkspaces = mask(diag.config.trustedWorkspaces);
  for (const item of diag.rejectedOverrides) {
    if (item.key === 'trustedWorkspaces') {
      item.requested = mask(item.requested);
      item.kept = mask(item.kept);
    }
  }
  diag.warnings = diag.warnings.map((w) => {
    if (diag.workspaceConfigPath && w.startsWith(diag.workspaceConfigPath)) {
      return w.replace(diag.workspaceConfigPath, '.agy-guard.json');
    }
    return w.replace(diag.userConfigPath, '~/.gemini/config/agy-guard.json');
  });
  diag.userConfigPath = '~/.gemini/config/agy-guard.json';
  if (diag.workspaceConfigPath) diag.workspaceConfigPath = '.agy-guard.json';
  return diag;
}

function cmdExplain(flags) {
  const diag = diagnostics(flags);
  if (flags.json) return console.log(JSON.stringify(diag, null, 2));
  const { config: c, sources, rejectedOverrides } = diag;
  const state = (enabled, observe = false) =>
    !c.enabled || !enabled ? 'disabled' : c.observeOnly || observe ? 'observe only' : 'active';
  function row(title, value, ...keys) {
    const origin = keys.map((k) => keys.length === 1 ? sources[k] : `${k}=${sources[k]}`).join(', ');
    const restricted = rejectedOverrides.some(({ key }) => keys.includes(key));
    console.log(`${title.padEnd(20)} ${value}  [${origin}]${restricted ? ' (restricted by global policy)' : ''}`);
  }
  row('Active profile', c.mode, 'mode');
  row('enabled', c.enabled, 'enabled');
  row('observeOnly', c.observeOnly, 'observeOnly');
  console.log(`Workspace config     ${diag.workspaceStatus}`);
  if (flags.verbose) console.log(diag.userConfigPath, diag.workspaceConfigPath || '');
  row('Duplicate reads', `${state(true)}, ${c.duplicateReadWindowTurns} turns`, 'duplicateReadWindowTurns');
  const search = c.searchGuard;
  row('Search guard', `${state(search.enabled, search.observeOnly)}, ${search.windowTurns} turns`,
    'searchGuard.enabled', 'searchGuard.observeOnly', 'searchGuard.windowTurns');
  row('Command overwrite', state(c.commandOverwrite), 'commandOverwrite');
  row('Loop warning', `${state(true)}, ${c.loopWarnThreshold} errors`, 'loopWarnThreshold');
  row('Hard loop limit', `${state(c.hardLoopLimit)}, ${c.hardLoopLimit}`, 'hardLoopLimit');
  row('Swarm guard', `${state(c.swarmGuard)}, >= ${c.swarmAskMinWorkers} workers`, 'swarmGuard', 'swarmAskMinWorkers');
  row('Idle warning', `${state(c.idleColdCacheWarnMinutes)}, ${c.idleColdCacheWarnMinutes} min`, 'idleColdCacheWarnMinutes');
  row('Context warn', `${state(true)}, ${c.contextWarnTokens} tokens`, 'contextWarnTokens');
  row('Session budget', `${state(c.sessionWarnUncachedTokens)}, ${c.sessionWarnUncachedTokens} tokens`, 'sessionWarnUncachedTokens');
  row('Daily budget', c.dailyUncachedBudgetTokens || 'disabled', 'dailyUncachedBudgetTokens');
  row('Weekly budget', c.weeklyUncachedBudgetTokens || 'disabled', 'weeklyUncachedBudgetTokens');
  for (const item of rejectedOverrides) {
    console.log(`Rejected override: ${item.key} requested ${item.requested}, kept ${item.kept}`);
  }
  emitConfigWarnings(diag.warnings);
}

function cmdStatus(flags) {
  const diag = diagnostics(flags);
  const cfg = diag.config;
  const manifest = path.join(getInstalledPluginDir(), 'plugin.json');
  const installedDir = flags.verbose ? getInstalledPluginDir() : '~/.gemini/config/plugins/antigravity-quota-guard';
  const installed = fs.existsSync(manifest);
  const installedVersion = installed ? readVersion(manifest) : null;
  const versionDrift = installed && installedVersion !== CLI_VERSION;
  const driftNotice = versionDrift
    ? `Plugin version drift: installed v${installedVersion || 'unknown'} vs CLI v${CLI_VERSION}. Run agy-guard install.`
    : null;
  const agyState = installed ? getAntigravityPluginEnabledState() : 'not installed';
  const stateDir = getStateDir();
  let stateFiles = 0;
  try {
    if (fs.existsSync(stateDir)) {
      stateFiles = fs.readdirSync(stateDir).filter((f) => f.endsWith('.json')).length;
    }
  } catch {
    // ignore
  }

  if (flags.json) {
    console.log(JSON.stringify({
      ...diag, installed, installedDir, installedVersion, cliVersion: CLI_VERSION,
      versionDrift, driftNotice, antigravityState: agyState, stateFiles,
      ...(flags.verbose && { stateDir }),
    }, null, 2));
    return;
  }
  emitConfigWarnings(diag.warnings);
  if (driftNotice) console.log(driftNotice);
  console.log(`Plugin on disk   : ${installed ? `YES (${installedDir})` : 'NO (run `agy-guard install`)'}`);
  console.log(`Antigravity state: ${agyState}`);
  console.log(`Guard config     : ${cfg.enabled ? 'ENABLED' : 'DISABLED'}`);
  console.log(`Active profile   : ${cfg.mode} (observeOnly=${cfg.observeOnly})`);
  console.log(
    `User config file : ${diag.userConfigExists ? diag.userConfigPath : `${diag.userConfigPath} (using defaults)`}`
  );
  console.log(
    `Workspace config : ${
      diag.workspaceConfigPath
        ? `${diag.workspaceConfigPath} (${diag.workspaceTrusted ? 'trusted' : 'untrusted: safety bounds enforced'})`
        : 'none (override via .agy-guard.json)'
    }`
  );
  console.log(`Session caches   : ${stateFiles} file(s)${flags.verbose ? ` in ${stateDir}` : ''}`);
  console.log(
    `Thresholds       : ctxWarn=${cfg.contextWarnTokens}, sessionBudget=${cfg.sessionWarnUncachedTokens || 'off'}, dailyBudget=${cfg.dailyUncachedBudgetTokens || 'off'}, idleWarn=${cfg.idleColdCacheWarnMinutes ? `${cfg.idleColdCacheWarnMinutes}m` : 'off'}, swapWarn=${cfg.swapWarnUncachedTokens}, dupReadWindow=${cfg.duplicateReadWindowTurns}t, searchGuard=${cfg.searchGuard?.enabled ? (cfg.searchGuard.observeOnly ? 'observe' : 'active') : 'off'}, cmdOverwrite=${cfg.commandOverwrite}, loopWarn=${cfg.loopWarnThreshold}x, hardLoop=${cfg.hardLoopLimit || 'off'}`
  );
}

function cmdConfig(flags) {
  const cfgPath = getUserConfigPath();
  if (flags.init) {
    if (fs.existsSync(cfgPath)) {
      console.log(`Config already exists at ${cfgPath} (not overwritten).`);
      return;
    }
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', 'utf8');
    console.log(`Wrote default configuration to ${cfgPath}`);
    return;
  }
  const diag = diagnostics(flags);
  emitConfigWarnings(diag.warnings);
  console.log(JSON.stringify(diag.config, null, 2));
}

function cmdStats(flags) {
  const statsPath = getStatsPath();
  if (flags.reset) {
    const ok = resetStats(statsPath);
    if (!ok) {
      console.error('Error: failed to reset stats file (lock contention or permission error).');
      process.exitCode = 1;
      return;
    }
    if (flags.json) console.log(JSON.stringify({ reset: true, path: statsPath }, null, 2));
    else console.log(`Reset anonymous hook counters at ${statsPath}.`);
    return;
  }

  const stats = loadStats(statsPath);
  const diag = diagnostics(flags);
  emitConfigWarnings(diag.warnings);
  if (flags.json) {
    console.log(JSON.stringify({ stats, mode: diag.config.mode, observeOnly: diag.config.observeOnly }, null, 2));
  } else {
    console.log(
      formatStatsReport(stats, {
        config: diag.config,
        workspaceConfigPath: diag.workspaceConfigPath,
      })
    );
  }
}

function cmdMode(flags) {
  const cwd = process.cwd();
  if (!flags.profile) {
    const diag = diagnostics(flags);
    emitConfigWarnings(diag.warnings);
    console.log(`Active mode      : ${diag.config.mode} (observeOnly=${diag.config.observeOnly})`);
    if (diag.workspaceConfigPath) {
      console.log(`Workspace config : ${diag.workspaceConfigPath}`);
    }
    console.log('\nAvailable profiles:');
    for (const [name, p] of Object.entries(CONFIG_PROFILES)) {
      const marker = diag.config.mode === name ? '*' : ' ';
      console.log(
        `  ${marker} ${name.padEnd(12)} observeOnly=${String(p.observeOnly).padEnd(5)} ctxWarn=${String(p.contextWarnTokens).padEnd(7)} sessionBudget=${String(p.sessionWarnUncachedTokens).padEnd(7)} cmdOverwrite=${String(p.commandOverwrite).padEnd(5)} swarmAsk>=${p.swarmAskMinWorkers} hardLoop=${p.hardLoopLimit || 'off'}`
      );
    }
    console.log('\nSwitch with: `agy-guard mode <profile>` (add `--workspace` for ./.agy-guard.json)');
    return;
  }

  const targetPath = flags.workspace ? path.join(cwd, '.agy-guard.json') : getUserConfigPath();
  const applied = applyConfigProfile(flags.profile, { targetPath });
  const diag = diagnostics(flags);
  const { config } = diag;
  const targetLabel = flags.workspace ? '.agy-guard.json' : '~/.gemini/config/agy-guard.json';
  console.log(`Applied profile "${flags.profile}" to ${targetLabel}`);
  emitConfigWarnings([...applied.warnings.map((w) => w.replace(targetPath, targetLabel)), ...diag.warnings]);
  if (diag.rejectedOverrides.length) {
    console.log(`Workspace trust restricted these settings: ${diag.rejectedOverrides.map((r) => r.key).join(', ')}`);
  }
  console.log(
    `Effective profile: mode=${config.mode}, enabled=${config.enabled}, observeOnly=${config.observeOnly}, ctxWarn=${config.contextWarnTokens}, sessionBudget=${config.sessionWarnUncachedTokens}, commandOverwrite=${config.commandOverwrite}, swarmGuard=${config.swarmGuard}, swarmAsk>=${config.swarmAskMinWorkers}, hardLoopLimit=${config.hardLoopLimit}`
  );
}

function cmdCompare(flags) {
  const diag = diagnostics(flags);
  emitConfigWarnings(diag.warnings);
  const result = runCompare({
    days: flags.days ?? 7,
    since: flags.since || null,
    config: diag.config,
  });
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(formatCompareReport(result));
}

function cmdBurn(flags) {
  const diag = diagnostics(flags);
  emitConfigWarnings(diag.warnings);
  const result = runBurn({
    hours: flags.hours ?? 5,
    config: diag.config,
  });
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(formatBurnReport(result));
}

function cmdHandoff(flags) {
  const res = runHandoff({
    session: flags.session || null,
    outFile: flags.out || null,
    cwd: process.cwd(),
  });
  if (flags.json) {
    if (!flags.verbose) {
      const { data } = res;
      data.sessionId = 'session-#1';
      data.git = null;
      data.latestUserRequest = '[hidden]';
      data.modifiedFiles = data.modifiedFiles.map(({ action }, i) => ({ path: `file-#${i + 1}`, action }));
      data.recentCommands = data.recentCommands.map(({ status, isVerify }, i) =>
        ({ cmd: `command-#${i + 1}`, status, isVerify }));
      const markdown = formatHandoffMarkdown(data);
      console.log(JSON.stringify({
        sessionId: data.sessionId, filePath: null, outFile: null,
        lineCount: markdown.split('\n').length, data, markdown,
      }, null, 2));
      return;
    }
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (flags.out) {
    console.log(
      `Wrote zero-token session handoff (${res.lineCount} lines, session ${res.sessionId}) to:\n  ${res.outFile}`
    );
    return;
  }
  console.log(res.markdown);
}

function cmdUsage(flags) {
  const diag = diagnostics(flags);
  emitConfigWarnings(diag.warnings);
  const result = runUsage({
    project: flags.project,
    days: flags.days ?? 7,
    all: Boolean(flags.all || flags.days === 0),
    verbose: Boolean(flags.verbose),
    config: diag.config,
  });
  if (!flags.verbose && result.projectFilter && !/^project-#\d+$/i.test(result.projectFilter)) {
    result.projectFilter = result.projects.length === 1 ? result.projects[0].project : '[hidden]';
  }
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(formatUsageReport(result));
}

function cmdBudget(flags) {
  const diag = diagnostics(flags);
  emitConfigWarnings(diag.warnings);
  const result = runBudgetStatus({
    config: diag.config,
  });
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(formatBudgetReport(result));
}

function cmdExport(flags) {
  const diag = diagnostics(flags);
  emitConfigWarnings(diag.warnings);
  const result = runExport({
    format: flags.format || 'csv',
    days: flags.days ?? 30,
    all: Boolean(flags.all || flags.days === 0),
    verbose: Boolean(flags.verbose),
    outFile: flags.out || null,
    config: diag.config,
  });
  if (flags.out) {
    console.log(
      `Exported ${result.rowCount} session(s) across ${result.projectCount} project(s) (${result.format}, ${result.anonymized ? 'anonymized' : 'verbose'}) to:\n  ${result.outFile}`
    );
    return;
  }
  process.stdout.write(result.content);
}

async function cmdDoctor(flags) {
  const cwd = flags.cwd || process.cwd();
  const usageDays = flags.days ?? 30;
  const checkReport = runDoctor({ cwd, usageDays, fix: false });

  if (!flags.fix || checkReport.fixableCount === 0) {
    if (flags.json) console.log(JSON.stringify(checkReport, null, 2));
    else console.log(formatDoctorReport(checkReport));
    return;
  }

  if (!flags.yes) {
    if (!process.stdin.isTTY || flags.json) {
      if (flags.json) {
        console.log(
          JSON.stringify(
            {
              ...checkReport,
              aborted: true,
              reason: 'Pass --yes to apply fixes non-interactively.',
            },
            null,
            2
          )
        );
      } else {
        console.log(formatDoctorReport(checkReport));
        console.error(
          '\nRefused to modify files non-interactively without `--yes`. Re-run with `agy-guard doctor --fix --yes`.'
        );
      }
      process.exitCode = 1;
      return;
    }

    console.log(formatDoctorReport(checkReport));
    console.log('');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let answer = '';
    try {
      answer = await rl.question(
        `Apply ${checkReport.fixableCount} safe, reversible fix(es) with backups? [y/N] `
      );
    } finally {
      rl.close();
    }
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log('Aborted; no files were modified.');
      return;
    }
  }

  const appliedReport = runDoctor({ cwd, usageDays, fix: true });
  if (flags.json) console.log(JSON.stringify(appliedReport, null, 2));
  else console.log(formatDoctorReport(appliedReport));
  if (appliedReport.fixErrors.length > 0) {
    process.exitCode = 1;
  }
}

function targetStat(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error(`Refusing to follow target symlink: ${file}`);
  if (stat && !stat.isDirectory() && !stat.isFile()) throw new Error(`Unsupported plugin target: ${file}`);
  return stat;
}

function checkTargetTree(dir) {
  if (!targetStat(dir)?.isDirectory()) return;
  for (const name of fs.readdirSync(dir)) checkTargetTree(path.join(dir, name));
}

// Keep watched directories in place. Prune stale descendants and file/dir conflicts.
function mirrorDirectory(source, target) {
  if (!targetStat(target)) fs.mkdirSync(target);
  for (const name of fs.readdirSync(target)) {
    const dest = path.join(target, name);
    const existing = targetStat(dest);
    const incoming = fs.lstatSync(path.join(source, name), { throwIfNoEntry: false });
    if (!incoming || existing.isDirectory() !== incoming.isDirectory()) {
      fs.rmSync(dest, { recursive: existing.isDirectory(), force: true });
    }
  }
  for (const name of fs.readdirSync(source)) {
    const src = path.join(source, name);
    const dest = path.join(target, name);
    if (targetStat(src).isDirectory()) {
      mirrorDirectory(src, dest);
    } else {
      // Unlink just before replacement to avoid writing through existing hard links.
      if (targetStat(dest)) fs.unlinkSync(dest);
      fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    }
  }
}

function syncStageIntoExisting(stageDir, dst, backupDir) {
  fs.mkdirSync(backupDir);
  let keepBackup = false;
  try {
    mirrorDirectory(dst, backupDir);
    try {
      mirrorDirectory(stageDir, dst);
    } catch (err) {
      try {
        checkTargetTree(dst);
        mirrorDirectory(backupDir, dst);
      } catch (rollback) {
        keepBackup = true;
        throw new Error(`Plugin sync failed (${err.message}). Restore failed (${rollback.message}). Backup: ${backupDir}`, { cause: err });
      }
      throw new Error(`Plugin sync failed. Previous files restored. ${err.message}`, { cause: err });
    }
  } finally {
    if (!keepBackup) fs.rmSync(backupDir, { recursive: true, force: true });
  }
}

export function installPlugin({ srcRoot = PLUGIN_ROOT, homeDir = os.homedir() } = {}) {
  const pluginsParent = path.join(homeDir, '.gemini', 'config', 'plugins');
  const dst = getInstalledPluginDir(homeDir);
  for (const name of ['plugin.json', 'hooks.json']) {
    const st = fs.lstatSync(path.join(srcRoot, name), { throwIfNoEntry: false });
    if (!st?.isFile() || st.isSymbolicLink()) {
      throw new Error(`Missing or invalid required manifest ${name}. Expected a regular non-symlink file.`);
    }
  }
  checkTargetTree(dst);
  if (targetStat(dst)?.isFile()) throw new Error('Plugin destination must be a directory.');
  fs.mkdirSync(pluginsParent, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(pluginsParent, '.antigravity-quota-guard.stage-'));
  const backupDir = stageDir + '.backup';

  try {
    for (const file of INSTALL_FILES) {
      const s = path.join(srcRoot, file);
      if (fs.existsSync(s) && !fs.lstatSync(s).isSymbolicLink()) {
        fs.copyFileSync(s, path.join(stageDir, file));
      }
    }
    for (const dir of INSTALL_DIRS) {
      const s = path.join(srcRoot, dir);
      if (fs.existsSync(s) && !fs.lstatSync(s).isSymbolicLink()) {
        copyDirCuratedNoSymlinks(s, path.join(stageDir, dir));
      }
    }

    const hadExisting = fs.existsSync(dst);
    if (!hadExisting) {
      fs.renameSync(stageDir, dst);
      return dst;
    }

    try {
      fs.renameSync(dst, backupDir);
    } catch (err) {
      const locked = err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES';
      if (!locked) throw err;
      // Fallback when host app (e.g. Antigravity on Windows) watches the plugin directory.
      syncStageIntoExisting(stageDir, dst, backupDir);
      return dst;
    }

    try {
      fs.renameSync(stageDir, dst);
      fs.rmSync(backupDir, { recursive: true, force: true });
    } catch (swapErr) {
      if (fs.existsSync(backupDir) && !fs.existsSync(dst)) {
        fs.renameSync(backupDir, dst);
      }
      throw swapErr;
    }
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  return dst;
}

function cmdInstall() {
  const dst = installPlugin();
  console.log(`Installed antigravity-quota-guard plugin (staged) to:\n  ${dst}`);
  console.log('\nRestart Antigravity (or reload plugins) to activate hooks, rules, and skills.');
  console.log('To customize thresholds or relative tier weights: `agy-guard config --init`');
  console.log('To uninstall cleanly later: `agy-guard uninstall`');
}

function cmdUninstall() {
  const dst = getInstalledPluginDir();
  if (!fs.existsSync(dst)) {
    console.log(`Plugin is not installed at ${dst}.`);
    return;
  }
  fs.rmSync(dst, { recursive: true, force: true });
  console.log(`Removed antigravity-quota-guard plugin from:\n  ${dst}`);
  console.log('Note: user config (~/.gemini/config/agy-guard.json), if created, was preserved.');
}

async function main() {
  const [sub = 'help', ...rest] = process.argv.slice(2);
  if (sub === '--version' || sub === '-v') return console.log(CLI_VERSION);
  if (sub === '--help' || sub === '-h') {
    printHelp();
    return;
  }

  let flags;
  try {
    flags = parseFlags(sub, rest);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  if (flags.help) return printHelp(sub);
  if (sub === 'explain') return cmdExplain(flags);

  if (sub === 'autopsy') {
    const diag = diagnostics(flags);
    emitConfigWarnings(diag.warnings);
    const report = runAutopsy({
      days: flags.days ?? 7,
      all: Boolean(flags.all || flags.days === 0),
      verbose: Boolean(flags.verbose),
      config: diag.config,
    });
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatAutopsyReport(report));
    return;
  }

  if (sub === 'usage') {
    cmdUsage(flags);
    return;
  }

  if (sub === 'budget') {
    cmdBudget(flags);
    return;
  }

  if (sub === 'export') {
    cmdExport(flags);
    return;
  }

  if (sub === 'compare') {
    cmdCompare(flags);
    return;
  }

  if (sub === 'burn') {
    cmdBurn(flags);
    return;
  }

  if (sub === 'handoff') {
    cmdHandoff(flags);
    return;
  }

  if (sub === 'audit') {
    const report = runAudit({
      cwd: flags.cwd || process.cwd(),
      usageDays: flags.days ?? 30,
    });
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatAuditReport(report));
    return;
  }

  if (sub === 'doctor') {
    await cmdDoctor(flags);
    return;
  }

  if (sub === 'stats') {
    cmdStats(flags);
    return;
  }

  if (sub === 'mode') {
    cmdMode(flags);
    return;
  }

  if (sub === 'status') {
    cmdStatus(flags);
    return;
  }

  if (sub === 'config') {
    cmdConfig(flags);
    return;
  }

  if (sub === 'install') {
    cmdInstall();
    return;
  }

  if (sub === 'uninstall') {
    cmdUninstall();
    return;
  }

  printHelp();
}

function resolveEntry(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

const isDirectRun = process.argv[1] && resolveEntry(process.argv[1]) === resolveEntry(__filename);
if (isDirectRun) {
  main();
}
