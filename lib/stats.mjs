import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireSessionLock, releaseSessionLock, writeJsonAtomic } from './state.mjs';

const STATS_VERSION = 1;

const STAT_KEYS = [
  'hookInvocations',
  'observeOnlyEvents',
  'duplicateReadsBlocked',
  'duplicateReadsObserved',
  'duplicateReadOverrides',
  'estSavedReadTokens',
  'estObservedReadTokens',
  'duplicateSearchesObserved',
  'duplicateSearchesBlocked',
  'duplicateSearchOverrides',
  'commandOverwritesApplied',
  'commandOverwritesObserved',
  'swarmGatesPrompted',
  'swarmGatesObserved',
  'contextWarnings',
  'sessionBudgetWarnings',
  'idleColdCacheWarnings',
  'swapAlerts',
  'loopWarnings',
  'loopTerminations',
  'loopTerminationsObserved',
  'telemetryGapEvents',
  'telemetryGapBytes',
];

export function getStatsPath(homeDir = os.homedir()) {
  return path.join(homeDir, '.gemini', 'config', 'agy-guard-stats.json');
}

export function createEmptyStats() {
  const totals = {};
  for (const k of STAT_KEYS) totals[k] = 0;
  return {
    version: STATS_VERSION,
    firstEventAt: null,
    lastEventAt: null,
    totals,
  };
}

export function loadStats(statsPath = getStatsPath()) {
  const base = createEmptyStats();
  try {
    if (!fs.existsSync(statsPath)) return base;
    const raw = fs.readFileSync(statsPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.version !== STATS_VERSION) {
      return base;
    }
    base.firstEventAt = typeof parsed.firstEventAt === 'string' ? parsed.firstEventAt : null;
    base.lastEventAt = typeof parsed.lastEventAt === 'string' ? parsed.lastEventAt : null;
    if (parsed.totals && typeof parsed.totals === 'object') {
      for (const k of STAT_KEYS) {
        const val = parsed.totals[k];
        if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
          base.totals[k] = Math.trunc(val);
        }
      }
    }
    return base;
  } catch {
    return base;
  }
}

export function recordStatsDelta(delta, statsPath = getStatsPath()) {
  if (!delta || typeof delta !== 'object') return false;

  let hasPositiveDelta = false;
  for (const k of STAT_KEYS) {
    const val = delta[k];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      hasPositiveDelta = true;
      break;
    }
  }
  if (!hasPositiveDelta) return true;

  let lockPath = null;
  try {
    lockPath = acquireSessionLock(statsPath);
    if (!lockPath) return false;

    const current = loadStats(statsPath);
    const nowIso = new Date().toISOString();
    if (!current.firstEventAt) current.firstEventAt = nowIso;
    current.lastEventAt = nowIso;

    for (const k of STAT_KEYS) {
      const val = delta[k];
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        current.totals[k] += Math.trunc(val);
      }
    }

    return writeJsonAtomic(statsPath, current);
  } catch {
    return false;
  } finally {
    releaseSessionLock(lockPath);
  }
}

export function resetStats(statsPath = getStatsPath()) {
  const empty = createEmptyStats();
  let lockPath = null;
  try {
    lockPath = acquireSessionLock(statsPath);
    if (!lockPath) return false;
    return writeJsonAtomic(statsPath, empty);
  } catch {
    return false;
  } finally {
    releaseSessionLock(lockPath);
  }
}

function fmtTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function fmtBytes(bytes) {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function formatStatsReport(stats, { config = null, workspaceConfigPath = null } = {}) {
  const t = stats.totals;
  const lines = [];
  lines.push('====================================================================');
  lines.push('  agy-guard stats  |  Anonymous Hook Counters & Estimated Savings');
  lines.push('====================================================================');

  if (config) {
    const modeTag = config.observeOnly ? `${config.mode} (observeOnly: ON)` : `${config.mode} (active)`;
    lines.push(`Active profile   : ${modeTag}`);
    if (workspaceConfigPath) {
      lines.push(`Workspace config : ${workspaceConfigPath}`);
    }
  }
  lines.push(
    `Collection window: ${stats.firstEventAt ? `${stats.firstEventAt} -> ${stats.lastEventAt}` : 'no hook events recorded yet'}`
  );
  lines.push(`Hook invocations : ${t.hookInvocations.toLocaleString('en-US')}`);

  lines.push('');
  lines.push('1. ACTIVE GUARD ACTIONS');
  lines.push(
    `   - Duplicate reads blocked   : ${t.duplicateReadsBlocked}  (overrides used: ${t.duplicateReadOverrides})`
  );
  lines.push(
    `   - Est. avoided read tokens  : ~${fmtTokens(t.estSavedReadTokens)} tokens (heuristic: size/span est., not billed quota)`
  );
  lines.push(
    `   - Duplicate searches blocked: ${t.duplicateSearchesBlocked}  (overrides used: ${t.duplicateSearchOverrides})`
  );
  lines.push(`   - Read-only cmd overwrites  : ${t.commandOverwritesApplied}`);
  lines.push(`   - Swarm cost gates prompted : ${t.swarmGatesPrompted}`);
  lines.push(`   - Hard loop terminations    : ${t.loopTerminations}`);

  lines.push('');
  lines.push('2. OBSERVE-ONLY DETECTIONS (Would-Trigger Events When observeOnly=true)');
  lines.push(`   - Total observed triggers   : ${t.observeOnlyEvents}`);
  lines.push(
    `   - Duplicate reads observed  : ${t.duplicateReadsObserved}  (~${fmtTokens(t.estObservedReadTokens)} est. read tokens)`
  );
  lines.push(`   - Duplicate searches obs.   : ${t.duplicateSearchesObserved}`);
  lines.push(`   - Command overwrites obs.   : ${t.commandOverwritesObserved}`);
  lines.push(`   - Swarm gates observed      : ${t.swarmGatesObserved}`);
  lines.push(`   - Loop terminations obs.    : ${t.loopTerminationsObserved}`);

  lines.push('');
  lines.push('3. INLINE ALERTS & TELEMETRY COVERAGE');
  lines.push(`   - Context bloat warnings    : ${t.contextWarnings}`);
  lines.push(`   - Session budget warnings   : ${t.sessionBudgetWarnings}`);
  lines.push(`   - Idle cold-cache warnings  : ${t.idleColdCacheWarnings}`);
  lines.push(`   - Heavy model-swap alerts   : ${t.swapAlerts}`);
  lines.push(`   - Loop warnings             : ${t.loopWarnings}`);
  lines.push(
    `   - Transcript telemetry gaps : ${t.telemetryGapEvents}` +
      (t.telemetryGapEvents > 0 ? ` (${fmtBytes(t.telemetryGapBytes)} skipped past 4 MB delta cap)` : '')
  );

  return lines.join('\n');
}
