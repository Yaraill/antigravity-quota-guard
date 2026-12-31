import os from 'node:os';
import { loadConfig } from './config.mjs';
import { discoverTranscriptFiles } from './paths.mjs';
import { getModelWeight } from './pricing.mjs';
import { dataQualityFor, NO_LOGS_HINT, recordScanQuality, scanTranscriptFile } from './transcript.mjs';

function fmtTokens(n) {
  if (!n || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function fmtHours(h, rate) {
  if (h === null && rate > 0) return 'not projected (constant pace)';
  if (h === null || !Number.isFinite(h)) return 'n/a';
  if (h <= 0) return '0.0h (reached)';
  if (h >= 24) return `${(h / 24).toFixed(1)}d`;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}m`;
  return `${h.toFixed(1)}h`;
}

// Buckets are ordered by time to expiry. Approximate consumption within each
// bucket as uniform, so both expiry and new burn are linear during the step.
function slidingEta(remaining, rate, buckets, stepHours) {
  if (remaining === 0) return 0;
  if (rate <= 0) return null;
  for (let i = 0; i < buckets.length; i++) {
    const net = rate * stepHours - buckets[i];
    if (net >= remaining) return (i + remaining / net) * stepHours;
    remaining -= net;
  }
  return null;
}

function evaluateBudgetWindow(usedUncached, limitTokens, rate5hPerHour, rate1hPerHour, buckets, stepHours) {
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

  const estHoursAt5hPace = slidingEta(remainingTokens, rate5hPerHour, buckets, stepHours);
  const estHoursAt1hPace = slidingEta(remainingTokens, rate1hPerHour, buckets, stepHours);

  return {
    configured: true,
    usedUncached,
    limitTokens,
    usedPct,
    remainingTokens,
    status,
    estHoursAt5hPace,
    estHoursAt1hPace,
    projectedToExceedAt5hPace: estHoursAt5hPace !== null,
    projectedToExceedAt1hPace: estHoursAt1hPace !== null,
  };
}

function createWindowAccumulator() {
  return { rawUncached: 0, cacheRead: 0, weightedScore: 0 };
}

function scanBudgetWindows(files, nowMs, modelTierWeights) {
  const start1h = nowMs - 3_600_000;
  const start5h = nowMs - 5 * 3_600_000;
  const start24h = nowMs - 24 * 3_600_000;
  const start7d = nowMs - 7 * 86_400_000;

  const w1h = createWindowAccumulator();
  const w5h = createWindowAccumulator();
  let context5h = 0;
  const w24h = createWindowAccumulator();
  const w7d = createWindowAccumulator();

  const weightCache = new Map();
  const getCachedWeight = (model) => {
    let w = weightCache.get(model);
    if (w === undefined) {
      w = getModelWeight(model, modelTierWeights);
      weightCache.set(model, w);
    }
    return w;
  };

  const dailyBuckets = new Float64Array(96);
  const weeklyBuckets = new Float64Array(168);
  const quality = {
    totalModernTurns: 0, partialTelemetryTurns: 0, missingTelemetryTurns: 0,
    unreadableFiles: 0, oversizedLinesSkipped: 0, telemetryGapSessions: 0,
  };
  for (const fileInfo of files) {
    const fallbackMs = fileInfo.mtimeMs || null;
    const scan = scanTranscriptFile(fileInfo.filePath, (ev) => {
      if (ev.kind !== 'planner') return;

      const evMs = ev.createdAtMs !== null ? ev.createdAtMs : fallbackMs;
      if (evMs !== null) {
        if (nowMs > 0 && evMs >= nowMs) return;
        if (start7d > 0 && evMs < start7d) return;
      }

      const model = ev.model || 'UNKNOWN';
      if (model === 'UNKNOWN') return;
      quality.totalModernTurns++;
      if (!ev.hasTokenTelemetry) {
        quality.missingTelemetryTurns++;
        return;
      }
      if (!ev.hasCompleteInput) quality.partialTelemetryTurns++;

      const uncached = ev.uncachedInput;
      const cacheRead = ev.hasCompleteInput ? ev.cacheRead : 0;
      const weightedUnc = uncached * getCachedWeight(model);

      // File mtime can scope an undated record but cannot tell us when it expires.
      if (ev.createdAtMs !== null) {
        weeklyBuckets[Math.floor((evMs - start7d) / 3_600_000)] += uncached;
        if (evMs >= start24h) dailyBuckets[Math.floor((evMs - start24h) / 900_000)] += uncached;
      }
      w7d.rawUncached += uncached;
      w7d.cacheRead += cacheRead;
      w7d.weightedScore += weightedUnc;

      if (evMs === null || start24h <= 0 || evMs >= start24h) {
        w24h.rawUncached += uncached;
        w24h.cacheRead += cacheRead;
        w24h.weightedScore += weightedUnc;

        if (evMs === null || start5h <= 0 || evMs >= start5h) {
          w5h.rawUncached += uncached;
          if (ev.hasCompleteInput) context5h += ev.totalInput;
          w5h.cacheRead += cacheRead;
          w5h.weightedScore += weightedUnc;

          if (evMs === null || start1h <= 0 || evMs >= start1h) {
            w1h.rawUncached += uncached;
            w1h.cacheRead += cacheRead;
            w1h.weightedScore += weightedUnc;
          }
        }
      }
    });
    recordScanQuality(quality, scan);
  }

  return { w1h, w5h, w24h, w7d, dailyBuckets, weeklyBuckets, dataQuality: dataQualityFor(quality), context5h };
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

  const { w1h, w5h, w24h, w7d, dailyBuckets, weeklyBuckets, dataQuality, context5h } =
    scanBudgetWindows(files, nowMs, config.modelTierWeights);
  const { unreadableFiles, oversizedLinesSkipped } = dataQuality;

  const rate1h = Math.round(w1h.rawUncached / 1);
  const rate5h = Math.round(w5h.rawUncached / 5);
  const weighted5hPerHour = Math.round(w5h.weightedScore / 5);
  const cacheHit5hPct = context5h > 0 ? (w5h.cacheRead / context5h) * 100 : 0;

  const daily = evaluateBudgetWindow(
    w24h.rawUncached,
    config.dailyUncachedBudgetTokens || 0,
    rate5h,
    rate1h,
    dailyBuckets, 0.25
  );
  const weekly = evaluateBudgetWindow(
    w7d.rawUncached,
    config.weeklyUncachedBudgetTokens || 0,
    rate5h,
    rate1h,
    weeklyBuckets, 1
  );

  const burnSpike = rate1h >= 20_000 && (rate5h === 0 || rate1h > rate5h * 1.5);
  if (unreadableFiles > 0 || oversizedLinesSkipped > 0) {
    if (daily.status === 'ok') daily.status = 'partial';
    if (weekly.status === 'ok') weekly.status = 'partial';
  }

  return {
    schemaVersion: 1,
    command: 'budget',
    unreadableFiles,
    dataQuality,
    meta: {
      etaModel: 'sliding-window-constant-pace',
      sessionsScanned: files.length,
      ...(!files.length && { hint: NO_LOGS_HINT }),
      evaluatedAt: new Date(nowMs).toISOString(),
      source: 'local-transcript-tokens',
      officialQuotaAvailable: false,
    },
    pace: {
      last1hRawUncached: w1h.rawUncached,
      last1hRatePerHour: rate1h,
      last5hRawUncached: w5h.rawUncached,
      last5hRatePerHour: rate5h,
      last5hWeightedPerHour: weighted5hPerHour,
      last5hCacheHitPct: cacheHit5hPct,
      hasCacheHit5h: context5h > 0,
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
  if (report.meta.hint) lines.push(report.meta.hint);
  lines.push('ETA assumes a constant pace as older usage leaves each rolling window.');
  if (report.dataQuality.oversizedLinesSkipped) {
    lines.push(`Warning: ${report.dataQuality.oversizedLinesSkipped} oversized line(s) skipped. Usage may be higher than shown.`);
  }
  if (report.unreadableFiles > 0) {
    lines.push(`Warning: ${report.unreadableFiles} unreadable transcript file(s). Usage may be higher than shown.`);
  }
  lines.push(
    `Rolling pace   : 1h = ${fmtTokens(pace.last1hRatePerHour)}/hr  |  5h avg = ${fmtTokens(pace.last5hRatePerHour)}/hr  (5h cache hit: ${pace.hasCacheHit5h ? `${pace.last5hCacheHitPct.toFixed(1)}%` : 'n/a'})`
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
      `   Est. ETA  : ${fmtHours(daily.estHoursAt5hPace, pace.last5hRatePerHour)} at 5h pace  |  ${fmtHours(daily.estHoursAt1hPace, pace.last1hRatePerHour)} at 1h pace`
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
      `   Est. ETA  : ${fmtHours(weekly.estHoursAt5hPace, pace.last5hRatePerHour)} at 5h pace  |  ${fmtHours(weekly.estHoursAt1hPace, pace.last1hRatePerHour)} at 1h pace`
    );
  }

  lines.push('');
  lines.push(`* ${report.disclaimer}`);
  return lines.join('\n');
}
