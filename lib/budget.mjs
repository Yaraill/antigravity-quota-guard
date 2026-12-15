import os from 'node:os';
import { runBurn } from './autopsy.mjs';
import { loadConfig } from './config.mjs';
import { discoverTranscriptFiles } from './paths.mjs';

function fmtTokens(n) {
  if (!n || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function fmtHours(h) {
  if (h === null || !Number.isFinite(h)) return 'n/a';
  if (h <= 0) return '0.0h (reached)';
  if (h >= 24) return `${(h / 24).toFixed(1)}d`;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}m`;
  return `${h.toFixed(1)}h`;
}

function evaluateBudgetWindow(usedUncached, limitTokens, rate5hPerHour, rate1hPerHour) {
  if (!limitTokens || limitTokens <= 0) {
    return {
      configured: false,
      usedUncached,
      limitTokens: 0,
      usedPct: null,
      remainingTokens: null,
      status: 'unconfigured',
      estHoursAt5hPace: null,
      estHoursAt1hPace: null,
    };
  }

  const usedPct = (usedUncached / limitTokens) * 100;
  const remainingTokens = Math.max(0, limitTokens - usedUncached);
  const status = usedPct >= 100 ? 'exceeded' : usedPct >= 80 ? 'warn' : 'ok';

  const estHoursAt5hPace =
    remainingTokens === 0 ? 0 : rate5hPerHour > 0 ? remainingTokens / rate5hPerHour : null;
  const estHoursAt1hPace =
    remainingTokens === 0 ? 0 : rate1hPerHour > 0 ? remainingTokens / rate1hPerHour : null;

  return {
    configured: true,
    usedUncached,
    limitTokens,
    usedPct,
    remainingTokens,
    status,
    estHoursAt5hPace,
    estHoursAt1hPace,
  };
}

/**
 * Evaluates opt-in local daily/weekly uncached token budgets against rolling 1h/5h burn rates.
 * IMPORTANT: Tracks user-defined local token budgets only — NOT official Antigravity quota percentages.
 */
export function runBudgetStatus({
  homeDir = os.homedir(),
  config = loadConfig(),
  nowMs = Date.now(),
  transcriptFiles = null,
} = {}) {
  const weekStartMs = nowMs - 7 * 86_400_000;
  const files = transcriptFiles || discoverTranscriptFiles({ homeDir, sinceMs: weekStartMs });

  const burn1h = runBurn({ homeDir, hours: 1, nowMs, config, transcriptFiles: files });
  const burn5h = runBurn({ homeDir, hours: 5, nowMs, config, transcriptFiles: files });
  const burn24h = runBurn({ homeDir, hours: 24, nowMs, config, transcriptFiles: files });
  const burn7d = runBurn({ homeDir, hours: 24 * 7, nowMs, config, transcriptFiles: files });

  const daily = evaluateBudgetWindow(
    burn24h.rawUncached,
    config.dailyUncachedBudgetTokens || 0,
    burn5h.rawUncachedPerHour,
    burn1h.rawUncachedPerHour
  );
  const weekly = evaluateBudgetWindow(
    burn7d.rawUncached,
    config.weeklyUncachedBudgetTokens || 0,
    burn5h.rawUncachedPerHour,
    burn1h.rawUncachedPerHour
  );

  const burnSpike =
    burn1h.rawUncachedPerHour >= 20_000 &&
    (burn5h.rawUncachedPerHour === 0 || burn1h.rawUncachedPerHour > burn5h.rawUncachedPerHour * 1.5);

  return {
    meta: {
      evaluatedAt: new Date(nowMs).toISOString(),
      source: 'local-transcript-tokens',
      officialQuotaAvailable: false,
    },
    pace: {
      last1hRawUncached: burn1h.rawUncached,
      last1hRatePerHour: burn1h.rawUncachedPerHour,
      last5hRawUncached: burn5h.rawUncached,
      last5hRatePerHour: burn5h.rawUncachedPerHour,
      last5hWeightedPerHour: burn5h.weightedScorePerHour,
      last5hCacheHitPct: burn5h.cacheHitPct,
      burnSpike,
    },
    daily,
    weekly,
    disclaimer:
      'Local user-defined token budget estimate from transcript logs — NOT an official Antigravity subscription quota percentage.',
  };
}

export function formatBudgetReport(report) {
  const { pace, daily, weekly } = report;
  const lines = [];
  lines.push('====================================================================');
  lines.push('  agy-guard budget status  |  Local Token Budgets & Pace Estimate');
  lines.push('====================================================================');
  lines.push(`Evaluated at   : ${report.meta.evaluatedAt}`);
  lines.push(
    `Rolling pace   : 1h = ${fmtTokens(pace.last1hRatePerHour)}/hr  |  5h avg = ${fmtTokens(pace.last5hRatePerHour)}/hr  (5h cache hit: ${pace.last5hCacheHitPct.toFixed(1)}%)`
  );
  if (pace.burnSpike) {
    lines.push('Spike notice   : Last-1h burn rate is >1.5x above your 5h average.');
  }

  lines.push('');
  lines.push('1. DAILY UNCACHED BUDGET (Last 24h)');
  if (!daily.configured) {
    lines.push(
      `   Used: ${fmtTokens(daily.usedUncached)} raw uncached  |  Limit: not configured`
    );
    lines.push(
      '   Set "dailyUncachedBudgetTokens" in ~/.gemini/config/agy-guard.json (e.g. 500000) to enable tracking.'
    );
  } else {
    lines.push(
      `   Status    : [${daily.status.toUpperCase()}]  ${fmtTokens(daily.usedUncached)} / ${fmtTokens(daily.limitTokens)} (${daily.usedPct.toFixed(1)}%)  |  Remaining: ${fmtTokens(daily.remainingTokens)}`
    );
    lines.push(
      `   Est. ETA  : ${fmtHours(daily.estHoursAt5hPace)} at 5h pace  |  ${fmtHours(daily.estHoursAt1hPace)} at 1h pace`
    );
  }

  lines.push('');
  lines.push('2. WEEKLY UNCACHED BUDGET (Last 7d)');
  if (!weekly.configured) {
    lines.push(
      `   Used: ${fmtTokens(weekly.usedUncached)} raw uncached  |  Limit: not configured`
    );
    lines.push(
      '   Set "weeklyUncachedBudgetTokens" in ~/.gemini/config/agy-guard.json (e.g. 3000000) to enable tracking.'
    );
  } else {
    lines.push(
      `   Status    : [${weekly.status.toUpperCase()}]  ${fmtTokens(weekly.usedUncached)} / ${fmtTokens(weekly.limitTokens)} (${weekly.usedPct.toFixed(1)}%)  |  Remaining: ${fmtTokens(weekly.remainingTokens)}`
    );
    lines.push(
      `   Est. ETA  : ${fmtHours(weekly.estHoursAt5hPace)} at 5h pace  |  ${fmtHours(weekly.estHoursAt1hPace)} at 1h pace`
    );
  }

  lines.push('');
  lines.push(`* ${report.disclaimer}`);
  return lines.join('\n');
}
