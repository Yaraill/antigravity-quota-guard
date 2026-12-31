import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAutopsy } from './autopsy.mjs';
import { getUserConfigPath, loadConfig } from './config.mjs';
import { createDailyCounters, DAILY_RETENTION_DAYS, getStatsPath, loadStats } from './stats.mjs';

const DAY_MS = 86_400_000;

function readTimestampMsSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    const ms = st.birthtimeMs && st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
    return Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : null;
  } catch {
    return null;
  }
}

export function resolveSplitTimestamp({
  homeDir = os.homedir(),
  since = null,
  days = 7,
  nowMs = Date.now(),
  stats = null,
} = {}) {
  if (since) {
    const parsed = Date.parse(String(since).trim());
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid --since date/timestamp "${since}". Use ISO format like 2026-11-25.`);
    }
    return { splitMs: parsed, splitSource: 'custom (--since)' };
  }

  const candidates = [];

  const installedManifest = path.join(
    homeDir,
    '.gemini',
    'config',
    'plugins',
    'antigravity-quota-guard',
    'plugin.json'
  );
  const manifestMs = readTimestampMsSafe(installedManifest);
  if (manifestMs !== null && manifestMs <= nowMs) {
    candidates.push({ splitMs: manifestMs, splitSource: 'plugin install' });
  }

  const userCfgMs = readTimestampMsSafe(getUserConfigPath(homeDir));
  if (userCfgMs !== null && userCfgMs <= nowMs) {
    candidates.push({ splitMs: userCfgMs, splitSource: 'config file' });
  }

  const firstEventAt = (stats ?? loadStats(getStatsPath(homeDir))).firstEventAt;
  if (firstEventAt) {
    const firstMs = Date.parse(firstEventAt);
    if (Number.isFinite(firstMs) && firstMs > 0 && firstMs <= nowMs) {
      candidates.push({ splitMs: firstMs, splitSource: 'first hook event' });
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => a.splitMs - b.splitMs);
    return candidates[0];
  }

  return {
    splitMs: nowMs - days * DAY_MS,
    splitSource: 'rolling window (no install timestamp found)',
  };
}

function extractSideMetrics(report) {
  const { meta, cacheAndSwaps: cs, wastePatterns: wp } = report;
  return {
    dataQuality: report.dataQuality,
    modernSessions: meta.modernSessions,
    totalModernTurns: meta.totalModernTurns,
    contextTurns: cs.contextTurns,
    sameModelCacheTurns: cs.sameModelCacheTurns,
    swapCacheTurns: cs.swapCacheTurns,
    partialTelemetryTurns: meta.partialTelemetryTurns,
    avgContextTokens: cs.avgContextTokens || 0,
    sameModelTurns: cs.sameModelTurns,
    sameModelCacheHitPct: cs.sameModelCacheHitPct,
    swapTurns: cs.swapTurns,
    swapCacheHitPct: cs.swapCacheHitPct,
    swapMedianCacheHitPct: cs.swapMedianCacheHitPct,
    swapAvgUncached: cs.swapAvgUncached,
    totalRawUncached: cs.totalRawUncached,
    swapRawSharePct: cs.swapRawSharePct,
    pingPongSwaps: wp.pingPongSwaps,
    pingPongPct: wp.pingPongPct,
    totalReads: wp.totalReads,
    duplicateReads: wp.duplicateReads,
    duplicateReadPct: wp.duplicateReadPct,
    telemetryGapSessions: meta.telemetryGapSessions || 0,
    missingTelemetryTurns: meta.missingTelemetryTurns || 0,
    swapBreakdown: cs.swapBreakdown,
  };
}

function diffOrNull(afterVal, beforeVal, hasData) {
  return hasData ? afterVal - beforeVal : null;
}

function measureGuardImpact(daily, startMs, endMs, nowMs) {
  const firstFullDay = Math.ceil(startMs / DAY_MS);
  const fullDaysEnd = Math.floor(endMs / DAY_MS);
  const currentDay = Math.floor(nowMs / DAY_MS);
  const completedDaysEnd = Math.min(fullDaysEnd, currentDay);
  const fullUtcDaysInWindow = Math.max(0, completedDaysEnd - firstFullDay);
  const overlappingDays = Math.max(0, Math.ceil(endMs / DAY_MS) - Math.floor(startMs / DAY_MS));
  const excludedPartialDays = Math.max(0, overlappingDays - fullUtcDaysInWindow);

  const totals = createDailyCounters();
  let coveredDays = 0;
  for (const [date, bucket] of Object.entries(daily ?? {})) {
    const day = Date.parse(date) / DAY_MS;
    if (!Number.isInteger(day) || day < firstFullDay || day >= completedDaysEnd) continue;
    const counts = createDailyCounters(bucket);
    for (const key of Object.keys(totals)) totals[key] += counts[key];
    coveredDays += 1;
  }

  const available = coveredDays > 0;
  let note = null;
  if (!fullUtcDaysInWindow) {
    note = 'No completed full UTC day in this window.';
  } else if (coveredDays < fullUtcDaysInWindow) {
    note = `Some days have no recorded counters in the ${DAILY_RETENTION_DAYS}-day retention window.`;
  }
  return {
    available,
    coveredDays,
    fullUtcDaysInWindow,
    excludedPartialDays,
    retentionDays: DAILY_RETENTION_DAYS,
    totals: available ? totals : null,
    note,
  };
}

export function runCompare({
  homeDir = os.homedir(),
  days = 7,
  since = null,
  nowMs = Date.now(),
  config = loadConfig({ homeDir }),
  transcriptFiles = null,
  statsPath = getStatsPath(homeDir),
  stats = null,
} = {}) {
  if (!Number.isFinite(days) || days < 1) {
    throw new Error(`Invalid comparison window (${days}); expected days >= 1.`);
  }

  const hookStats = stats ?? loadStats(statsPath, { nowMs });
  const { splitMs, splitSource } = resolveSplitTimestamp({ homeDir, since, days, nowMs, stats: hookStats });
  const windowMs = days * DAY_MS;

  const beforeSince = splitMs - windowMs;
  const beforeUntil = splitMs;
  const afterSince = splitMs;
  const afterUntil = splitMs + windowMs;

  const beforeReport = runAutopsy({
    homeDir,
    days,
    verbose: false,
    config,
    transcriptFiles,
    sinceMs: beforeSince,
    untilMs: beforeUntil,
    nowMs,
  });

  const afterReport = runAutopsy({
    homeDir,
    days,
    verbose: false,
    config,
    transcriptFiles,
    sinceMs: afterSince,
    untilMs: afterUntil,
    nowMs,
  });

  const before = extractSideMetrics(beforeReport);
  const after = extractSideMetrics(afterReport);
  before.guardImpact = measureGuardImpact(hookStats.daily, beforeSince, beforeUntil, nowMs);
  after.guardImpact = measureGuardImpact(hookStats.daily, afterSince, afterUntil, nowMs);

  const bothHaveTurns = before.contextTurns > 0 && after.contextTurns > 0;
  const bothHaveSame = before.sameModelCacheTurns > 0 && after.sameModelCacheTurns > 0;
  const bothHaveSwapCache = before.swapCacheTurns > 0 && after.swapCacheTurns > 0;
  const bothHaveSwaps = before.swapTurns > 0 && after.swapTurns > 0;
  const bothHaveUncached = before.totalRawUncached > 0 && after.totalRawUncached > 0;
  const bothHaveReads = before.totalReads > 0 && after.totalReads > 0;

  const deltas = {
    modernSessions: after.modernSessions - before.modernSessions,
    totalModernTurns: after.totalModernTurns - before.totalModernTurns,
    avgContextTokens: diffOrNull(after.avgContextTokens, before.avgContextTokens, bothHaveTurns),
    sameModelCacheHitPct: diffOrNull(
      after.sameModelCacheHitPct,
      before.sameModelCacheHitPct,
      bothHaveSame
    ),
    swapCacheHitPct: diffOrNull(after.swapCacheHitPct, before.swapCacheHitPct, bothHaveSwapCache),
    swapAvgUncached: diffOrNull(after.swapAvgUncached, before.swapAvgUncached, bothHaveSwaps),
    swapRawSharePct: diffOrNull(after.swapRawSharePct, before.swapRawSharePct, bothHaveUncached),
    pingPongPct: diffOrNull(after.pingPongPct, before.pingPongPct, bothHaveSwaps),
    duplicateReadPct: diffOrNull(after.duplicateReadPct, before.duplicateReadPct, bothHaveReads),
  };

  return {
    schemaVersion: 1,
    command: 'compare',
    meta: {
      days,
      splitAt: new Date(splitMs).toISOString(),
      splitSource,
      beforeRange: {
        start: new Date(beforeSince).toISOString(),
        end: new Date(beforeUntil).toISOString(),
      },
      afterRange: {
        start: new Date(afterSince).toISOString(),
        end: new Date(afterUntil).toISOString(),
      },
    },
    before,
    after,
    deltas,
  };
}

function fmtTokens(n) {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function fmtDeltaTokens(d) {
  if (d === null) return 'n/a';
  const sign = d > 0 ? '+' : d < 0 ? '-' : '';
  return `${sign}${fmtTokens(Math.abs(d))}`;
}

function fmtDeltaPp(d) {
  if (d === null) return 'n/a';
  const sign = d > 0 ? '+' : d < 0 ? '-' : '';
  return `${sign}${Math.abs(d).toFixed(1)} pp`;
}

function fmtPctOrNa(val, hasData) {
  return hasData ? `${val.toFixed(1)}%` : 'n/a';
}

function fmtTokOrNa(val, hasData) {
  return hasData ? fmtTokens(val) : 'n/a';
}

export function formatCompareReport(result) {
  const { meta, before, after, deltas } = result;
  const splitDate = meta.splitAt.slice(0, 10);
  const lines = [];

  lines.push('====================================================================');
  lines.push(`  agy-guard compare  |  ${meta.days}d Before vs. ${meta.days}d After (${splitDate})`);
  lines.push('====================================================================');
  lines.push(`Split timestamp : ${meta.splitAt} (${meta.splitSource})`);
  lines.push(`Before window   : ${meta.beforeRange.start.slice(0, 10)} -> ${splitDate}`);
  lines.push(`After window    : ${splitDate} -> ${meta.afterRange.end.slice(0, 10)}`);
  lines.push('');

  const col1 = 30;
  const colW = 12;
  lines.push(
    `  ${'Metric'.padEnd(col1)} ${'Before'.padStart(colW)} ${'After'.padStart(colW)} ${'Delta'.padStart(colW)}`
  );
  lines.push(`  ${'-'.repeat(col1)} ${'-'.repeat(colW)} ${'-'.repeat(colW)} ${'-'.repeat(colW)}`);

  const rows = [
    [
      'Sessions / modern turns',
      `${before.modernSessions} / ${before.totalModernTurns}`,
      `${after.modernSessions} / ${after.totalModernTurns}`,
      `${deltas.totalModernTurns >= 0 ? '+' : ''}${deltas.totalModernTurns}t`,
    ],
    [
      'Avg active context',
      fmtTokOrNa(before.avgContextTokens, before.contextTurns > 0),
      fmtTokOrNa(after.avgContextTokens, after.contextTurns > 0),
      fmtDeltaTokens(deltas.avgContextTokens),
    ],
    [
      'Same-model cache hit',
      fmtPctOrNa(before.sameModelCacheHitPct, before.sameModelCacheTurns > 0),
      fmtPctOrNa(after.sameModelCacheHitPct, after.sameModelCacheTurns > 0),
      fmtDeltaPp(deltas.sameModelCacheHitPct),
    ],
    [
      'Model-swap cache hit',
      fmtPctOrNa(before.swapCacheHitPct, before.swapCacheTurns > 0),
      fmtPctOrNa(after.swapCacheHitPct, after.swapCacheTurns > 0),
      fmtDeltaPp(deltas.swapCacheHitPct),
    ],
    [
      'Avg uncached / swap',
      fmtTokOrNa(before.swapAvgUncached, before.swapTurns > 0),
      fmtTokOrNa(after.swapAvgUncached, after.swapTurns > 0),
      fmtDeltaTokens(deltas.swapAvgUncached),
    ],
    [
      'Swap share of raw uncached',
      fmtPctOrNa(before.swapRawSharePct, before.totalRawUncached > 0),
      fmtPctOrNa(after.swapRawSharePct, after.totalRawUncached > 0),
      fmtDeltaPp(deltas.swapRawSharePct),
    ],
    [
      'Ping-pong swaps (<=3 turns)',
      fmtPctOrNa(before.pingPongPct, before.swapTurns > 0),
      fmtPctOrNa(after.pingPongPct, after.swapTurns > 0),
      fmtDeltaPp(deltas.pingPongPct),
    ],
    [
      'Repeated read rate',
      fmtPctOrNa(before.duplicateReadPct, before.totalReads > 0),
      fmtPctOrNa(after.duplicateReadPct, after.totalReads > 0),
      fmtDeltaPp(deltas.duplicateReadPct),
    ],
  ];

  for (const [label, b, a, d] of rows) {
    lines.push(`  ${label.padEnd(col1)} ${b.padStart(colW)} ${a.padStart(colW)} ${d.padStart(colW)}`);
  }

  if ((before.swapTurns > 0 || after.swapTurns > 0) && before.swapBreakdown && after.swapBreakdown) {
    lines.push('');
    lines.push('  Swap Breakdown (count / raw uncached / ~est. weighted swap share):');
    const cats = [
      ['Thinking-tier shift', 'thinkingTierShift'],
      ['Frontier-return', 'frontierReturn'],
      ['Delegation', 'delegation'],
    ];
    if (
      (before.swapBreakdown.lateralSwap?.count || 0) > 0 ||
      (after.swapBreakdown.lateralSwap?.count || 0) > 0
    ) {
      cats.push(['Lateral / unknown', 'lateralSwap']);
    }
    for (const [label, key] of cats) {
      const bc = before.swapBreakdown[key];
      const ac = after.swapBreakdown[key];
      const bText = `${bc.count}x ${fmtTokens(bc.rawUncached)} (~${bc.swapWeightedSharePct.toFixed(0)}%)`;
      const aText = `${ac.count}x ${fmtTokens(ac.rawUncached)} (~${ac.swapWeightedSharePct.toFixed(0)}%)`;
      lines.push(`    - ${label.padEnd(20)} ${bText.padEnd(20)} ->  ${aText}`);
    }
  }

  lines.push('');
  if (before.totalModernTurns === 0 || after.totalModernTurns === 0) {
    const emptySide = before.totalModernTurns === 0 ? 'Before' : 'After';
    lines.push(
      `Note: ${emptySide} window has 0 modern turns with model metadata. Adjust \`--days\` or pass \`--since YYYY-MM-DD\`.`
    );
  } else if (before.modernSessions < 3 || after.modernSessions < 3) {
    lines.push(
      `Caution: small sample size (${before.modernSessions} before / ${after.modernSessions} after sessions); avoid generalizing from few runs.`
    );
  }

  const gapCount = before.telemetryGapSessions + after.telemetryGapSessions;
  if (gapCount > 0) {
    lines.push(`Note: ${gapCount} session(s) had transcript telemetry gaps (>4 MB line or read error).`);
  }
  const missingCount = (before.missingTelemetryTurns || 0) + (after.missingTelemetryTurns || 0);
  const partialCount = before.partialTelemetryTurns + after.partialTelemetryTurns;
  if (partialCount > 0) {
    lines.push(`Note: ${partialCount} partial turn(s) excluded from cache and context averages.`);
  }
  if (missingCount > 0) {
    lines.push(`Note: ${missingCount} turn(s) lacked token telemetry and were excluded from averages.`);
  }

  const impacts = [['Before', before.guardImpact], ['After', after.guardImpact]];
  if (impacts.some(([, impact]) => impact && (impact.available || impact.excludedPartialDays || impact.note))) {
    lines.push('', 'GUARD IMPACT (FULL UTC DAYS)');
    for (const [label, impact] of impacts) {
      const { coveredDays, fullUtcDaysInWindow, excludedPartialDays, totals, note } = impact;
      lines.push(`   ${label}: ${coveredDays}/${fullUtcDaysInWindow} days recorded, ${excludedPartialDays} split, partial or incomplete day(s) excluded.`);
      if (totals) {
        lines.push(`      Hooks ${totals.hookInvocations} | Read blocked ${totals.readBlocked}, retries ${totals.readRetries} | Search blocked ${totals.searchBlocked}, retries ${totals.searchRetries}`);
        lines.push(`      Command overwrites ${totals.commandOverwrites} | Swarm gates ${totals.swarmGates} | Loop warnings ${totals.loopWarnings}, stops ${totals.loopTerminations}`);
      }
      if (note) lines.push(`      ${note}`);
    }
  }

  lines.push(
    'Methodology: task complexity and model routing vary across periods. Guard retries count uses of the escape hatch.'
  );

  return lines.join('\n');
}
