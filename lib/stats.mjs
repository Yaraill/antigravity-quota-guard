import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireSessionLock, releaseSessionLock, writeJsonAtomic } from './state.mjs';

const STATS_VERSION = 1;
const STATS_LOG_COMPACT_BYTES = 64 * 1024;
const DAY_MS = 86_400_000;
export const DAILY_RETENTION_DAYS = 30;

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

const DAILY_STAT_KEYS = {
  hookInvocations: 'hookInvocations',
  readBlocked: 'duplicateReadsBlocked',
  readRetries: 'duplicateReadOverrides',
  searchBlocked: 'duplicateSearchesBlocked',
  searchRetries: 'duplicateSearchOverrides',
  commandOverwrites: 'commandOverwritesApplied',
  swarmGates: 'swarmGatesPrompted',
  loopWarnings: 'loopWarnings',
  loopTerminations: 'loopTerminations',
};

function sanitizeDailyCount(value) {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

export function createDailyCounters(source) {
  return Object.fromEntries(Object.keys(DAILY_STAT_KEYS).map((key) => [key, sanitizeDailyCount(source?.[key])]));
}

function isUtcDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const ms = Date.parse(day);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

function pruneDaily(daily, nowMs = Date.now()) {
  const days = Object.keys(daily).sort();
  if (!days.length) return;
  const refMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const latestDay = Math.floor(refMs / DAY_MS) * DAY_MS;
  const earliestDay = latestDay - (DAILY_RETENTION_DAYS - 1) * DAY_MS;
  for (const day of days) {
    const ms = Date.parse(day);
    if (ms < earliestDay || ms > latestDay) delete daily[day];
  }
}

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
    daily: {},
  };
}

function readBaseSnapshot(statsPath, strict = false) {
  const base = createEmptyStats();
  try {
    const raw = fs.readFileSync(statsPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.version !== STATS_VERSION) {
      return base;
    }
    if (Array.isArray(parsed.foldedLogs)) base.foldedLogs = parsed.foldedLogs;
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
    if (parsed.daily && typeof parsed.daily === 'object') {
      for (const [day, counts] of Object.entries(parsed.daily)) {
        if (isUtcDay(day) && counts && typeof counts === 'object' && !Array.isArray(counts)) {
          base.daily[day] = createDailyCounters(counts);
        }
      }
    }
    return base;
  } catch (err) {
    if (strict && err?.code !== 'ENOENT') throw err;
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
        const day = ts.slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/.test(ts) && isUtcDay(day)) {
          const bucket = stats.daily[day] ??= createDailyCounters();
          for (const [key, statKey] of Object.entries(DAILY_STAT_KEYS)) {
            bucket[key] += sanitizeDailyCount(deltaObj[statKey]);
          }
        }
      }
    }
  }
  return stats;
}

function listRotations(statsPath) {
  const base = path.basename(statsPath);
  return fs.readdirSync(path.dirname(statsPath)).filter((name) => {
    if (!name.startsWith(base + '.')) return false;
    // Also accept the PID/random suffix used by earlier releases.
    return /^(?:\.log(?:\.\d+\.[a-f0-9]+)?)?\.compact$/.test(name.slice(base.length));
  }).sort();
}

function foldRotations(statsPath, stats, names, strict = false) {
  const folded = new Set(stats.foldedLogs);
  for (const name of names) {
    if (folded.has(name)) continue;
    try {
      foldLogContent(stats, fs.readFileSync(path.join(path.dirname(statsPath), name), 'utf8'));
    } catch (err) {
      if (strict) throw err;
    }
  }
}

function compactStatsLog(statsPath) {
  const logPath = getStatsLogPath(statsPath);
  let lockPath = null;
  try {
    if (fs.statSync(logPath).size < STATS_LOG_COMPACT_BYTES) return;
    lockPath = acquireSessionLock(statsPath);
    if (!lockPath || fs.statSync(logPath).size < STATS_LOG_COMPACT_BYTES) return;

    const merged = readBaseSnapshot(statsPath, true);
    const rand = crypto.randomBytes(4).toString('hex');
    fs.renameSync(logPath, `${logPath}.${process.pid}.${rand}.compact`);
    const names = listRotations(statsPath);
    foldRotations(statsPath, merged, names, true);
    pruneDaily(merged.daily);

    // Commit generation IDs with the counters. A crash before unlink must not
    // replay these files. Only names still on disk survive the next rotation.
    merged.foldedLogs = names;
    if (!writeJsonAtomic(statsPath, merged)) return;
    for (const name of names) {
      try {
        fs.unlinkSync(path.join(path.dirname(statsPath), name));
      } catch {
        // Remaining rotation names stay recorded in merged.foldedLogs until next compaction.
      }
    }
  } catch {
    // The append already succeeded. Uncommitted rotations remain readable.
  } finally {
    releaseSessionLock(lockPath);
  }
}

export function loadStats(statsPath = getStatsPath(), { nowMs = Date.now() } = {}) {
  const base = readBaseSnapshot(statsPath);
  try {
    foldRotations(statsPath, base, listRotations(statsPath));
  } catch {
    // The directory may be missing or unreadable.
  }
  delete base.foldedLogs;
  try {
    foldLogContent(base, fs.readFileSync(getStatsLogPath(statsPath), 'utf8'));
  } catch {
    // The live log is optional.
  }
  pruneDaily(base.daily, nowMs);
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
    compactStatsLog(statsPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') {
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
        fs.appendFileSync(logPath, line, { encoding: 'utf8', mode: 0o600 });
        compactStatsLog(statsPath);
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
    let allRotationsRemoved = true;
    for (const name of listRotations(statsPath)) {
      try {
        fs.unlinkSync(path.join(path.dirname(statsPath), name));
      } catch (err) {
        if (err?.code !== 'ENOENT') allRotationsRemoved = false;
      }
    }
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
    return allRotationsRemoved;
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

  const activeDays = Object.keys(stats.daily ?? {}).sort();
  if (activeDays.length) {
    lines.push('');
    const dayWord = activeDays.length === 1 ? 'day' : 'days';
    lines.push(`4. RECENT GUARD IMPACT (${activeDays.length} recorded UTC ${dayWord}, up to ${DAILY_RETENTION_DAYS} retained)`);
    lines.push('   UTC day      Hooks   Read blocked   Read retries   Search blocked   Search retries');
    for (const day of activeDays.slice(-7)) {
      const bucket = stats.daily[day];
      const counts = [bucket.hookInvocations, bucket.readBlocked, bucket.readRetries,
        bucket.searchBlocked, bucket.searchRetries];
      lines.push(`   ${day} ${counts.map((n, i) => String(n).padStart([8, 14, 14, 16, 16][i])).join(' ')}`);
    }
    lines.push('   Retries use the guard escape hatch. Estimated token savings are reported separately above.');
  }

  return lines.join('\n');
}
