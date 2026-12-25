import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireSessionLock, releaseSessionLock, writeJsonAtomic } from './state.mjs';

const STATS_VERSION = 1;
const STATS_LOG_COMPACT_BYTES = 64 * 1024;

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

function getStatsLogPath(statsPath = getStatsPath()) {
  return `${statsPath}.log`;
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

function readBaseSnapshot(statsPath) {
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

function foldLogContent(stats, rawContent) {
  if (!rawContent) return stats;
  const lines = rawContent.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Skip truncated or malformed NDJSON lines safely.
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const deltaObj = parsed.d && typeof parsed.d === 'object' ? parsed.d : parsed;

    let appliedAny = false;
    for (const k of STAT_KEYS) {
      const val = deltaObj[k];
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        const n = Math.trunc(val);
        if (n > 0) {
          stats.totals[k] += n;
          appliedAny = true;
        }
      }
    }

    if (appliedAny) {
      const ts = typeof parsed.ts === 'string' && parsed.ts ? parsed.ts : null;
      if (ts) {
        if (!stats.firstEventAt || ts < stats.firstEventAt) stats.firstEventAt = ts;
        if (!stats.lastEventAt || ts > stats.lastEventAt) stats.lastEventAt = ts;
      }
    }
  }
  return stats;
}

function compactStatsLog(statsPath) {
  const logPath = getStatsLogPath(statsPath);
  let lockPath = null;
  let compactPath = null;
  try {
    lockPath = acquireSessionLock(statsPath);
    if (!lockPath) return false;

    let st;
    try {
      st = fs.statSync(logPath);
    } catch {
      return true;
    }
    if (st.size < STATS_LOG_COMPACT_BYTES) return true;

    const rand = crypto.randomBytes(4).toString('hex');
    compactPath = `${logPath}.${process.pid}.${rand}.compact`;
    try {
      fs.renameSync(logPath, compactPath);
    } catch {
      compactPath = null;
      return false;
    }

    const merged = readBaseSnapshot(statsPath);
    const rawLog = fs.readFileSync(compactPath, 'utf8');
    foldLogContent(merged, rawLog);

    if (!writeJsonAtomic(statsPath, merged)) {
      try {
        if (!fs.existsSync(logPath)) fs.renameSync(compactPath, logPath);
      } catch {
        // ignore
      }
      return false;
    }

    try {
      fs.unlinkSync(compactPath);
    } catch {
      // ignore
    }
    compactPath = null;
    return true;
  } catch {
    return false;
  } finally {
    releaseSessionLock(lockPath);
  }
}

export function loadStats(statsPath = getStatsPath()) {
  const logPath = getStatsLogPath(statsPath);
  try {
    const st = fs.statSync(logPath);
    if (st.size >= STATS_LOG_COMPACT_BYTES) {
      compactStatsLog(statsPath);
    }
  } catch {
    // Log file does not exist or cannot be stat'd; proceed with base snapshot.
  }

  const base = readBaseSnapshot(statsPath);
  try {
    if (fs.existsSync(logPath)) {
      const rawLog = fs.readFileSync(logPath, 'utf8');
      foldLogContent(base, rawLog);
    }
  } catch {
    // Fail-open: return base snapshot if log cannot be read.
  }
  return base;
}

export function recordStatsDelta(delta, statsPath = getStatsPath()) {
  if (!delta || typeof delta !== 'object') return false;

  const compactDelta = {};
  let hasPositiveDelta = false;
  for (const k of STAT_KEYS) {
    const val = delta[k];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      const n = Math.trunc(val);
      if (n > 0) {
        compactDelta[k] = n;
        hasPositiveDelta = true;
      }
    }
  }
  if (!hasPositiveDelta) return true;

  const logPath = getStatsLogPath(statsPath);
  const line = `${JSON.stringify({ ts: new Date().toISOString(), d: compactDelta })}\n`;

  try {
    fs.appendFileSync(logPath, line, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') {
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
        fs.appendFileSync(logPath, line, { encoding: 'utf8', mode: 0o600 });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

export function resetStats(statsPath = getStatsPath()) {
  const empty = createEmptyStats();
  const logPath = getStatsLogPath(statsPath);
  let lockPath = null;
  try {
    lockPath = acquireSessionLock(statsPath);
    if (!lockPath) return false;
    const ok = writeJsonAtomic(statsPath, empty);
    if (!ok) return false;
    try {
      fs.unlinkSync(logPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        try {
          fs.truncateSync(logPath, 0);
        } catch {
          return false;
        }
      }
    }
    return true;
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
