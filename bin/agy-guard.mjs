#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatAuditReport, runAudit } from '../lib/audit.mjs';
import { formatAutopsyReport, runAutopsy } from '../lib/autopsy.mjs';
import { DEFAULT_CONFIG, getUserConfigPath, loadConfig } from '../lib/config.mjs';
import { getStateDir } from '../lib/state.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

// Strict curated allowlist copied during `agy-guard install` (never copies .env, .git, test/, etc.).
const INSTALL_FILES = ['plugin.json', 'hooks.json', 'package.json', 'README.md', 'LICENSE'];
const INSTALL_DIRS = ['bin', 'hooks', 'lib', 'rules', 'skills'];

const ALLOWED_FLAGS = new Map([
  ['autopsy', new Set(['--days', '--all', '--verbose', '-v', '--json'])],
  ['audit', new Set(['--cwd', '--json'])],
  ['status', new Set([])],
  ['config', new Set(['--init'])],
  ['install', new Set([])],
  ['uninstall', new Set([])],
  ['help', new Set([])],
]);

export function parseFlags(subcommand, args) {
  const allowed = ALLOWED_FLAGS.get(subcommand);
  if (!allowed) {
    throw new Error(`Unknown command "${subcommand}". Run \`agy-guard help\` for usage.`);
  }

  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!allowed.has(a)) {
      throw new Error(`Unknown or unsupported flag "${a}" for \`agy-guard ${subcommand}\`.`);
    }

    if (a === '--json') flags.json = true;
    else if (a === '--verbose' || a === '-v') flags.verbose = true;
    else if (a === '--all') flags.all = true;
    else if (a === '--init') flags.init = true;
    else if (a === '--days') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Flag `--days` requires a non-negative number (use 0 or `--all` for all time).');
      }
      const n = Number(next);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(`Invalid \`--days\` value "${next}". Expected a non-negative number.`);
      }
      flags.days = n;
      i += 1;
    } else if (a === '--cwd') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Flag `--cwd` requires a directory path.');
      }
      flags.cwd = next;
      i += 1;
    }
  }
  return flags;
}

function printHelp() {
  console.log(`antigravity-quota-guard (agy-guard) — Local-first quota autopsy & hook guard for Google Antigravity

Usage:
  agy-guard autopsy [--days N] [--all] [--verbose] [--json]
      Analyze local Antigravity transcripts for model-swap cache misses, ping-pong
      overhead, repeated read requests, and heaviest sessions (anonymized by default).
      Use --days 0 or --all to scan all available history.

  agy-guard audit [--cwd <dir>] [--json]
      Inspect cold-start context bloat: duplicate global GEMINI.md rules, configured vs.
      cached MCP tool schemas, and top skill-description token sources.

  agy-guard status
      Show installation status, Antigravity config enabled state, active config, and tmp caches.

  agy-guard config [--init]
      Print effective configuration, or write defaults to ~/.gemini/config/agy-guard.json.

  agy-guard install
      Stage and install curated plugin files into ~/.gemini/config/plugins/antigravity-quota-guard/.

  agy-guard uninstall
      Remove the installed plugin from ~/.gemini/config/plugins/antigravity-quota-guard/.
`);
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

function cmdStatus() {
  const cfgPath = getUserConfigPath();
  const cfg = loadConfig(cfgPath);
  const installedDir = getInstalledPluginDir();
  const installed = fs.existsSync(path.join(installedDir, 'plugin.json'));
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

  console.log(`Plugin on disk   : ${installed ? `YES (${installedDir})` : 'NO (run `agy-guard install`)'}`);
  console.log(`Antigravity state: ${agyState}`);
  console.log(`Guard config     : ${cfg.enabled ? 'ENABLED' : 'DISABLED'}`);
  console.log(`User config file : ${fs.existsSync(cfgPath) ? cfgPath : `${cfgPath} (using defaults)`}`);
  console.log(`Session caches   : ${stateFiles} file(s) in ${stateDir}`);
  console.log(
    `Thresholds       : ctxWarn=${cfg.contextWarnTokens}, swapWarn=${cfg.swapWarnUncachedTokens}, dupReadWindow=${cfg.duplicateReadWindowTurns}t, cmdOverwrite=${cfg.commandOverwrite}, loopWarn=${cfg.loopWarnThreshold}x, hardLoop=${cfg.hardLoopLimit || 'off'}`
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
  console.log(JSON.stringify(loadConfig(cfgPath), null, 2));
}

function syncStageIntoExisting(stageDir, dst) {
  // Remove files/dirs inside dst that are not present in the curated stageDir,
  // then copy staged files in place (works on Windows even when Antigravity holds a dir watcher).
  const expected = new Set(fs.readdirSync(stageDir));
  for (const entry of fs.readdirSync(dst, { withFileTypes: true })) {
    if (!expected.has(entry.name)) {
      fs.rmSync(path.join(dst, entry.name), { recursive: true, force: true });
    }
  }
  copyDirCuratedNoSymlinks(stageDir, dst);
}

export function installPlugin({ srcRoot = PLUGIN_ROOT, homeDir = os.homedir() } = {}) {
  const pluginsParent = path.join(homeDir, '.gemini', 'config', 'plugins');
  const dst = getInstalledPluginDir(homeDir);
  const stageDir = path.join(pluginsParent, `.antigravity-quota-guard.stage-${process.pid}`);
  const backupDir = path.join(pluginsParent, `.antigravity-quota-guard.bak-${process.pid}`);

  fs.mkdirSync(pluginsParent, { recursive: true });
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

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

    let movedToBackup = false;
    try {
      fs.rmSync(backupDir, { recursive: true, force: true });
      fs.renameSync(dst, backupDir);
      movedToBackup = true;
    } catch (err) {
      const locked = err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES';
      if (!locked) throw err;
      // Fallback when host app (e.g. Antigravity on Windows) watches the plugin directory.
      syncStageIntoExisting(stageDir, dst);
      return dst;
    }

    try {
      fs.renameSync(stageDir, dst);
      if (movedToBackup) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    } catch (swapErr) {
      if (movedToBackup && fs.existsSync(backupDir) && !fs.existsSync(dst)) {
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

function main() {
  const [sub = 'help', ...rest] = process.argv.slice(2);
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

  if (sub === 'autopsy') {
    const report = runAutopsy({
      days: flags.days ?? 7,
      all: Boolean(flags.all || flags.days === 0),
      verbose: Boolean(flags.verbose),
    });
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatAutopsyReport(report));
    return;
  }

  if (sub === 'audit') {
    const report = runAudit({ cwd: flags.cwd || process.cwd() });
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatAuditReport(report));
    return;
  }

  if (sub === 'status') {
    cmdStatus();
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

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main();
}
