import path from 'node:path';
import { loadConfig } from './config.mjs';
import { canonicalizePath, discoverTranscriptFiles } from './paths.mjs';
import { classifyModelTransition, getModelWeight, shortModelName } from './pricing.mjs';
import { isImplicitCompaction, scanTranscriptFile } from './transcript.mjs';

const READ_TOOLS = new Set(['read_file', 'view_file']);
const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);

const IDLE_BUCKETS = [
  { label: '<2m', minMs: 0, maxMs: 2 * 60_000 },
  { label: '2-5m', minMs: 2 * 60_000, maxMs: 5 * 60_000 },
  { label: '5-15m', minMs: 5 * 60_000, maxMs: 15 * 60_000 },
  { label: '15-30m', minMs: 15 * 60_000, maxMs: 30 * 60_000 },
  { label: '30-60m', minMs: 30 * 60_000, maxMs: 60 * 60_000 },
  { label: '60m+', minMs: 60 * 60_000, maxMs: Infinity },
];

function sanitizeLabel(str) {
  return String(str || '').replace(/[\x00-\x1f\x7f]/g, '');
}

function fmtNum(n) {
  return Math.round(n).toLocaleString('en-US');
}

function fmtTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function median(arr) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function inferProjectTag(firstPath) {
  if (!firstPath || typeof firstPath !== 'string') return '';
  const cleaned = firstPath.replace(/\\/g, '/');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length >= 2) {
    const ignore = new Set(['users', 'home', 'c:', 'd:', 'src', 'lib', 'app', '.gemini']);
    for (let i = parts.length - 2; i >= 0; i--) {
      if (!ignore.has(parts[i].toLowerCase())) return sanitizeLabel(parts[i]);
    }
  }
  return sanitizeLabel(path.basename(path.dirname(firstPath)) || '');
}

function createEmptySwapCategory() {
  return { count: 0, rawUncached: 0, weightedUncached: 0, cacheRead: 0, totalInput: 0 };
}

function finalizeSwapCategory(cat, totalSwapRaw, totalSwapWeighted) {
  return {
    count: cat.count,
    rawUncached: cat.rawUncached,
    weightedUncached: Math.round(cat.weightedUncached),
    avgUncached: cat.count > 0 ? Math.round(cat.rawUncached / cat.count) : 0,
    cacheHitPct: cat.totalInput > 0 ? (cat.cacheRead / cat.totalInput) * 100 : 0,
    swapRawSharePct: totalSwapRaw > 0 ? (cat.rawUncached / totalSwapRaw) * 100 : 0,
    swapWeightedSharePct:
      totalSwapWeighted > 0 ? (cat.weightedUncached / totalSwapWeighted) * 100 : 0,
  };
}

function finalizeSessionGroup(grp) {
  return {
    sessions: grp.sessions,
    turns: grp.turns,
    avgUncachedPerTurn: grp.turns > 0 ? Math.round(grp.rawUncached / grp.turns) : 0,
    avgContextTokens: grp.ctxTurns > 0 ? Math.round(grp.ctxSum / grp.ctxTurns) : 0,
    cacheHitPct: grp.totalInput > 0 ? (grp.cacheRead / grp.totalInput) * 100 : 0,
  };
}

export function runAutopsy({
  homeDir,
  days = 7,
  all = false,
  verbose = false,
  config = loadConfig(),
  transcriptFiles = null,
  sinceMs: explicitSinceMs = null,
  untilMs: explicitUntilMs = null,
  nowMs = Date.now(),
} = {}) {
  const sinceMs =
    explicitSinceMs !== null
      ? explicitSinceMs
      : !all && days > 0
        ? nowMs - days * 86_400_000
        : 0;
  const untilMs = explicitUntilMs !== null ? explicitUntilMs : 0;
  const burnWindowStartMs = nowMs - 5 * 3_600_000;
  const files = transcriptFiles || discoverTranscriptFiles({ homeDir, sinceMs });

  const weights = config.modelTierWeights;

  const summary = {
    days: all || days === 0 ? null : days,
    sessionsScanned: 0,
    modernSessions: 0,
    legacyUnknownSessions: 0,
    totalModernTurns: 0,
    totalLegacyTurns: 0,
    totalContextSum: 0,
    totalContextTurns: 0,
    sameModelTurns: 0,
    sameModelUncached: 0,
    sameModelCacheRead: 0,
    swapTurns: 0,
    swapUncached: 0,
    swapCacheRead: 0,
    swapWeightedTotal: 0,
    frontierReturnWeightedTotal: 0,
    frontierReturnCount: 0,
    totalUncachedModern: 0,
    totalCacheReadModern: 0,
    totalWeightedModern: 0,
    totalOutputModern: 0,
    pingPongSwaps: 0,
    highCtxSwaps: 0,
    maxSingleSwapUncached: 0,
    swapUncachedSamples: [],
    swapCacheHitSamples: [],
    swapGapSamples: [],
    singleToolTurns: 0,
    parallelToolTurns: 0,
    totalReads: 0,
    repeatedReadRequests: 0,
    compactionsDetected: 0,
    telemetryGapSessions: 0,
  };

  const swapCategories = {
    'thinking-tier-shift': createEmptySwapCategory(),
    'frontier-return': createEmptySwapCategory(),
    delegation: createEmptySwapCategory(),
  };

  const idleBuckets = IDLE_BUCKETS.map((b) => ({
    label: b.label,
    minMs: b.minMs,
    maxMs: b.maxMs,
    hitSamples: [],
    uncachedSum: 0,
    cacheReadSum: 0,
    totalInputSum: 0,
  }));

  const groupSingle = { sessions: 0, turns: 0, rawUncached: 0, cacheRead: 0, totalInput: 0, ctxSum: 0, ctxTurns: 0 };
  const groupMulti = { sessions: 0, turns: 0, rawUncached: 0, cacheRead: 0, totalInput: 0, ctxSum: 0, ctxTurns: 0 };

  const burn5h = {
    sessions: 0,
    turns: 0,
    swaps: 0,
    rawUncached: 0,
    cacheRead: 0,
    weightedScore: 0,
  };

  const transitionMap = new Map();
  const sessions = [];
  const projectAliasMap = new Map();

  function getProjectLabel(rawHint) {
    if (!rawHint) return 'workspace-unknown';
    if (verbose) return sanitizeLabel(rawHint);
    if (!projectAliasMap.has(rawHint)) {
      projectAliasMap.set(rawHint, `project-#${projectAliasMap.size + 1}`);
    }
    return projectAliasMap.get(rawHint);
  }

  for (const fileInfo of files) {
    summary.sessionsScanned += 1;

    let prevModel = null;
    let prevTotalInput = 0;
    let prevTurnCreatedAtMs = null;
    let compactedSincePrev = false;
    let lastSwapTurn = -1;
    let turnIdx = 0;
    let modernTurns = 0;
    let legacyTurns = 0;
    let sessUncached = 0;
    let sessCache = 0;
    let sessWeighted = 0;
    let sessOut = 0;
    let sessSwaps = 0;
    let sessSwapUncached = 0;
    let sessCtxSum = 0;
    let sessCtxTurns = 0;
    let sawBurn5hTurn = false;
    let firstFileHint = '';
    const modelsInSession = new Set();
    let seenReadsInEpoch = new Map();

    const scanMeta = scanTranscriptFile(fileInfo.filePath, (ev) => {
      const evMs = ev.createdAtMs !== null ? ev.createdAtMs : fileInfo.mtimeMs || null;
      if (ev.kind === 'compaction') {
        const inRange =
          (!sinceMs || evMs === null || evMs >= sinceMs) &&
          (!untilMs || evMs === null || evMs < untilMs);
        if (inRange) {
          summary.compactionsDetected += 1;
        }
        if (!untilMs || evMs === null || evMs < untilMs) {
          seenReadsInEpoch = new Map();
          compactedSincePrev = true;
          prevTurnCreatedAtMs = null;
        }
        return;
      }
      if (ev.kind !== 'planner') return;

      // Respect --days / bounded window at event level when timestamps are available.
      if (sinceMs > 0 && evMs !== null && evMs < sinceMs) {
        if (ev.model && ev.model !== 'UNKNOWN') prevModel = ev.model;
        if (ev.totalInput > 0) prevTotalInput = ev.totalInput;
        prevTurnCreatedAtMs = ev.createdAtMs;
        compactedSincePrev = false;
        return;
      }
      if (untilMs > 0 && evMs !== null && evMs >= untilMs) {
        return;
      }

      const model = ev.model || 'UNKNOWN';
      if (model === 'UNKNOWN') {
        legacyTurns += 1;
        summary.totalLegacyTurns += 1;
        return;
      }

      // Check implicit compaction BEFORE checking repeated reads or idle-gap TTL in the new turn.
      if (isImplicitCompaction(prevTotalInput, ev.totalInput)) {
        summary.compactionsDetected += 1;
        seenReadsInEpoch = new Map();
        compactedSincePrev = true;
      }
      if (ev.totalInput > 0) prevTotalInput = ev.totalInput;

      // Track tool patterns for modern sessions so all metrics share the same denominator.
      const tcs = ev.toolCalls || [];
      if (tcs.length === 1) summary.singleToolTurns += 1;
      else if (tcs.length > 1) summary.parallelToolTurns += 1;

      for (const tc of tcs) {
        const tname = String(tc.name || '').toLowerCase();
        if (EDIT_TOOLS.has(tname)) {
          const ep = String(
            tc.args?.Path ?? tc.args?.TargetFile ?? tc.args?.AbsolutePath ?? tc.args?.path ?? ''
          );
          if (ep) {
            seenReadsInEpoch.delete(canonicalizePath(ep));
          }
          continue;
        }
        if (READ_TOOLS.has(tname)) {
          const p = String(
            tc.args?.Path ?? tc.args?.AbsolutePath ?? tc.args?.path ?? tc.args?.file_path ?? ''
          );
          if (p) {
            if (!firstFileHint) firstFileHint = inferProjectTag(p);
            summary.totalReads += 1;
            const normPath = canonicalizePath(p);
            const byteOff = Number(tc.args?.ByteOffset ?? tc.args?.byteOffset ?? 0) || 0;
            const sliceKey = `${tc.args?.StartLine ?? 1}:${tc.args?.EndLine ?? -1}:${byteOff}`;
            let sliceSet = seenReadsInEpoch.get(normPath);
            if (!sliceSet) {
              sliceSet = new Set();
              seenReadsInEpoch.set(normPath, sliceSet);
            }
            if (sliceSet.has(sliceKey)) {
              summary.repeatedReadRequests += 1;
            } else {
              sliceSet.add(sliceKey);
            }
          }
        }
      }

      modernTurns += 1;
      turnIdx += 1;
      summary.totalModernTurns += 1;
      modelsInSession.add(model);

      const weight = getModelWeight(model, weights);
      const weightedUnc = ev.uncachedInput * weight;

      sessUncached += ev.uncachedInput;
      sessCache += ev.cacheRead;
      sessWeighted += weightedUnc;
      sessOut += ev.outputTokens;
      summary.totalUncachedModern += ev.uncachedInput;
      summary.totalCacheReadModern += ev.cacheRead;
      summary.totalWeightedModern += weightedUnc;
      summary.totalOutputModern += ev.outputTokens;
      if (ev.totalInput > 0) {
        summary.totalContextSum += ev.totalInput;
        summary.totalContextTurns += 1;
        sessCtxSum += ev.totalInput;
        sessCtxTurns += 1;
      }

      const inBurn5h = evMs !== null && evMs >= burnWindowStartMs && evMs <= nowMs;
      if (inBurn5h) {
        sawBurn5hTurn = true;
        burn5h.turns += 1;
        burn5h.rawUncached += ev.uncachedInput;
        burn5h.cacheRead += ev.cacheRead;
        burn5h.weightedScore += weightedUnc;
      }

      if (prevModel !== null && ev.totalInput > 0) {
        if (model === prevModel) {
          summary.sameModelTurns += 1;
          summary.sameModelUncached += ev.uncachedInput;
          summary.sameModelCacheRead += ev.cacheRead;

          // Empirical idle-gap KV cache TTL tracking (same model + same tier, excluding compactions)
          if (!compactedSincePrev && prevTurnCreatedAtMs !== null && ev.createdAtMs !== null) {
            const gapMs = ev.createdAtMs - prevTurnCreatedAtMs;
            if (gapMs >= 0) {
              const bucket = idleBuckets.find((b) => gapMs >= b.minMs && gapMs < b.maxMs);
              if (bucket) {
                bucket.hitSamples.push((ev.cacheRead / ev.totalInput) * 100);
                bucket.uncachedSum += ev.uncachedInput;
                bucket.cacheReadSum += ev.cacheRead;
                bucket.totalInputSum += ev.totalInput;
              }
            }
          }
        } else {
          sessSwaps += 1;
          sessSwapUncached += ev.uncachedInput;
          summary.swapTurns += 1;
          summary.swapUncached += ev.uncachedInput;
          summary.swapCacheRead += ev.cacheRead;
          summary.swapWeightedTotal += weightedUnc;
          if (inBurn5h) burn5h.swaps += 1;

          const category = classifyModelTransition(prevModel, model, weights);
          const catStats = swapCategories[category];
          catStats.count += 1;
          catStats.rawUncached += ev.uncachedInput;
          catStats.weightedUncached += weightedUnc;
          catStats.cacheRead += ev.cacheRead;
          catStats.totalInput += ev.totalInput;

          const frontierRet = category === 'frontier-return';
          if (frontierRet) {
            summary.frontierReturnCount += 1;
            summary.frontierReturnWeightedTotal += weightedUnc;
          }

          const hitPct = (ev.cacheRead / ev.totalInput) * 100;
          summary.swapUncachedSamples.push(ev.uncachedInput);
          summary.swapCacheHitSamples.push(hitPct);
          if (ev.uncachedInput > summary.maxSingleSwapUncached) {
            summary.maxSingleSwapUncached = ev.uncachedInput;
          }
          if (ev.totalInput > 150_000) {
            summary.highCtxSwaps += 1;
          }
          if (lastSwapTurn !== -1) {
            const gap = turnIdx - lastSwapTurn;
            summary.swapGapSamples.push(gap);
            if (gap <= 3) summary.pingPongSwaps += 1;
          }
          lastSwapTurn = turnIdx;

          const pairKey = `${prevModel} -> ${model}`;
          const prevRec = transitionMap.get(pairKey) || {
            from: prevModel,
            to: model,
            category,
            count: 0,
            rawUncached: 0,
            weightedUncached: 0,
            frontierReturn: frontierRet,
          };
          prevRec.count += 1;
          prevRec.rawUncached += ev.uncachedInput;
          prevRec.weightedUncached += weightedUnc;
          transitionMap.set(pairKey, prevRec);
        }
      }

      compactedSincePrev = false;
      prevTurnCreatedAtMs = ev.createdAtMs;
      prevModel = model;
    });

    if (sawBurn5hTurn) {
      burn5h.sessions += 1;
    }

    if (modernTurns > 0) {
      summary.modernSessions += 1;
      const tot = sessUncached + sessCache;
      const grp = sessSwaps <= 1 ? groupSingle : groupMulti;
      grp.sessions += 1;
      grp.turns += modernTurns;
      grp.rawUncached += sessUncached;
      grp.cacheRead += sessCache;
      grp.totalInput += tot;
      grp.ctxSum += sessCtxSum;
      grp.ctxTurns += sessCtxTurns;

      sessions.push({
        _rawId: sanitizeLabel(fileInfo.conversationId),
        surface: fileInfo.surface,
        _rawProjectHint: firstFileHint,
        turns: modernTurns,
        swaps: sessSwaps,
        rawUncached: sessUncached,
        swapUncached: sessSwapUncached,
        weightedUncached: Math.round(sessWeighted),
        cacheHitPct: tot > 0 ? (sessCache / tot) * 100 : 0,
        outputTokens: sessOut,
        models: [...modelsInSession].map(shortModelName),
      });
    } else if (legacyTurns > 0) {
      summary.legacyUnknownSessions += 1;
    }

    if (scanMeta?.telemetryGap) {
      summary.telemetryGapSessions += 1;
    }
  }

  const sameTot = summary.sameModelUncached + summary.sameModelCacheRead;
  const swapTot = summary.swapUncached + summary.swapCacheRead;
  const sameAvgUnc =
    summary.sameModelTurns > 0 ? summary.sameModelUncached / summary.sameModelTurns : 0;
  const swapAvgUnc = summary.swapTurns > 0 ? summary.swapUncached / summary.swapTurns : 0;

  const swapBreakdown = {
    thinkingTierShift: finalizeSwapCategory(
      swapCategories['thinking-tier-shift'],
      summary.swapUncached,
      summary.swapWeightedTotal
    ),
    frontierReturn: finalizeSwapCategory(
      swapCategories['frontier-return'],
      summary.swapUncached,
      summary.swapWeightedTotal
    ),
    delegation: finalizeSwapCategory(
      swapCategories.delegation,
      summary.swapUncached,
      summary.swapWeightedTotal
    ),
  };

  const finalizedIdleBuckets = idleBuckets.map((b) => {
    const n = b.hitSamples.length;
    return {
      label: b.label,
      n,
      lowSample: n > 0 && n < 3,
      avgCacheHitPct: b.totalInputSum > 0 ? (b.cacheReadSum / b.totalInputSum) * 100 : 0,
      medianCacheHitPct: median(b.hitSamples),
      avgUncached: n > 0 ? Math.round(b.uncachedSum / n) : 0,
    };
  });

  const baselineIdle = finalizedIdleBuckets.find((b) => b.n >= 3);
  let idleCliffSummary = null;
  if (baselineIdle) {
    const baselineIdx = finalizedIdleBuckets.indexOf(baselineIdle);
    const laterStable = finalizedIdleBuckets.slice(baselineIdx + 1).filter((b) => b.n >= 3);
    const medDrop = laterStable.find(
      (b) => b.medianCacheHitPct <= baselineIdle.medianCacheHitPct - 25
    );
    const avgDrop = laterStable.find(
      (b) => b.avgCacheHitPct <= baselineIdle.avgCacheHitPct - 25
    );
    if (medDrop) {
      idleCliffSummary =
        `Observed drop-off: median cache hit falls from ${baselineIdle.medianCacheHitPct.toFixed(1)}% (${baselineIdle.label}) ` +
        `to ${medDrop.medianCacheHitPct.toFixed(1)}% at ${medDrop.label} (n=${medDrop.n}).`;
    } else if (avgDrop) {
      idleCliffSummary =
        `Observed drop-off: avg cache hit falls from ${baselineIdle.avgCacheHitPct.toFixed(1)}% (${baselineIdle.label}) ` +
        `to ${avgDrop.avgCacheHitPct.toFixed(1)}% at ${avgDrop.label} (n=${avgDrop.n}).`;
    }
  }

  const burnTot = burn5h.rawUncached + burn5h.cacheRead;
  const rollingBurn5h = {
    hours: 5,
    sessions: burn5h.sessions,
    turns: burn5h.turns,
    swaps: burn5h.swaps,
    rawUncached: burn5h.rawUncached,
    cacheRead: burn5h.cacheRead,
    cacheHitPct: burnTot > 0 ? (burn5h.cacheRead / burnTot) * 100 : 0,
    weightedScore: Math.round(burn5h.weightedScore),
    rawUncachedPerHour: Math.round(burn5h.rawUncached / 5),
    weightedScorePerHour: Math.round(burn5h.weightedScore / 5),
  };

  const transitions = [...transitionMap.values()]
    .map((t) => ({
      from: shortModelName(t.from),
      to: shortModelName(t.to),
      ...(verbose ? { fromRaw: t.from, toRaw: t.to } : {}),
      category: t.category,
      count: t.count,
      rawUncached: t.rawUncached,
      weightedUncached: Math.round(t.weightedUncached),
      frontierReturn: t.frontierReturn,
      estSwapImpactPct:
        summary.swapWeightedTotal > 0
          ? (t.weightedUncached / summary.swapWeightedTotal) * 100
          : 0,
    }))
    .sort((a, b) => b.weightedUncached - a.weightedUncached);

  sessions.sort((a, b) => b.rawUncached - a.rawUncached);
  sessions.forEach((s, i) => {
    s.id = verbose ? s._rawId : `session-#${i + 1}`;
    s.project = getProjectLabel(s._rawProjectHint);
    delete s._rawId;
    delete s._rawProjectHint;
  });

  return {
    meta: {
      days: summary.days,
      verbose,
      sessionsScanned: summary.sessionsScanned,
      modernSessions: summary.modernSessions,
      legacyUnknownSessions: summary.legacyUnknownSessions,
      totalModernTurns: summary.totalModernTurns,
      totalLegacyTurns: summary.totalLegacyTurns,
      telemetryGapSessions: summary.telemetryGapSessions,
    },
    cacheAndSwaps: {
      avgContextTokens:
        summary.totalContextTurns > 0
          ? Math.round(summary.totalContextSum / summary.totalContextTurns)
          : 0,
      sameModelTurns: summary.sameModelTurns,
      sameModelAvgUncached: Math.round(sameAvgUnc),
      sameModelCacheHitPct: sameTot > 0 ? (summary.sameModelCacheRead / sameTot) * 100 : 0,
      swapTurns: summary.swapTurns,
      swapAvgUncached: Math.round(swapAvgUnc),
      swapMedianUncached: Math.round(median(summary.swapUncachedSamples)),
      swapCacheHitPct: swapTot > 0 ? (summary.swapCacheRead / swapTot) * 100 : 0,
      swapMedianCacheHitPct: median(summary.swapCacheHitSamples),
      penaltyMultiplier: sameAvgUnc > 0 ? swapAvgUnc / sameAvgUnc : 0,
      totalSwapRawUncached: summary.swapUncached,
      totalRawUncached: summary.totalUncachedModern,
      totalCacheReadModern: summary.totalCacheReadModern,
      totalWeightedModern: Math.round(summary.totalWeightedModern),
      swapRawSharePct:
        summary.totalUncachedModern > 0
          ? (summary.swapUncached / summary.totalUncachedModern) * 100
          : 0,
      swapWeightedSharePct:
        summary.totalWeightedModern > 0
          ? (summary.swapWeightedTotal / summary.totalWeightedModern) * 100
          : 0,
      frontierReturnCount: summary.frontierReturnCount,
      frontierReturnWeightedSharePct:
        summary.swapWeightedTotal > 0
          ? (summary.frontierReturnWeightedTotal / summary.swapWeightedTotal) * 100
          : 0,
      swapBreakdown,
    },
    transitions: transitions.slice(0, 8),
    wastePatterns: {
      pingPongSwaps: summary.pingPongSwaps,
      pingPongPct:
        summary.swapGapSamples.length > 0
          ? (summary.pingPongSwaps / summary.swapGapSamples.length) * 100
          : 0,
      medianSwapGapTurns: median(summary.swapGapSamples),
      highCtxSwaps: summary.highCtxSwaps,
      highCtxSwapPct:
        summary.swapTurns > 0 ? (summary.highCtxSwaps / summary.swapTurns) * 100 : 0,
      maxSingleSwapUncached: summary.maxSingleSwapUncached,
      serialToolPct:
        summary.singleToolTurns + summary.parallelToolTurns > 0
          ? (summary.singleToolTurns / (summary.singleToolTurns + summary.parallelToolTurns)) * 100
          : 0,
      totalReads: summary.totalReads,
      duplicateReads: summary.repeatedReadRequests,
      duplicateReadPct:
        summary.totalReads > 0 ? (summary.repeatedReadRequests / summary.totalReads) * 100 : 0,
      compactionsDetected: summary.compactionsDetected,
    },
    sessionComparison: {
      singleModel: finalizeSessionGroup(groupSingle),
      multiSwap: finalizeSessionGroup(groupMulti),
    },
    idleGapTtl: {
      buckets: finalizedIdleBuckets,
      cliffSummary: idleCliffSummary,
      disclaimer:
        'Empirical drop-off observed from your local logs (same model+tier, compactions excluded) — NOT an official Google cache TTL.',
    },
    rollingBurn5h,
    heaviestSessions: sessions.slice(0, 8),
    pricingDisclaimer:
      'Weighted quota impact uses configurable relative tier estimates (not official billing multipliers). Customize modelTierWeights in ~/.gemini/config/agy-guard.json.',
  };
}

export function runBurn({
  homeDir,
  hours = 5,
  nowMs = Date.now(),
  config = loadConfig(),
  transcriptFiles = null,
} = {}) {
  if (!Number.isFinite(hours) || hours <= 0) {
    throw new Error(`Invalid burn window (${hours}); expected hours > 0.`);
  }
  const sinceMs = nowMs - hours * 3_600_000;
  const rep = runAutopsy({
    homeDir,
    days: 1,
    verbose: false,
    config,
    transcriptFiles,
    sinceMs,
    untilMs: nowMs,
    nowMs,
  });
  const cs = rep.cacheAndSwaps;
  const tot = cs.totalRawUncached + cs.totalCacheReadModern;
  return {
    meta: {
      hours,
      windowStart: new Date(sinceMs).toISOString(),
      windowEnd: new Date(nowMs).toISOString(),
      telemetryGapSessions: rep.meta.telemetryGapSessions,
    },
    sessions: rep.meta.modernSessions,
    turns: rep.meta.totalModernTurns,
    swaps: cs.swapTurns,
    rawUncached: cs.totalRawUncached,
    cacheRead: cs.totalCacheReadModern,
    cacheHitPct: tot > 0 ? (cs.totalCacheReadModern / tot) * 100 : 0,
    weightedScore: cs.totalWeightedModern,
    rawUncachedPerHour: Math.round(cs.totalRawUncached / hours),
    weightedScorePerHour: Math.round(cs.totalWeightedModern / hours),
    avgContextTokens: cs.avgContextTokens,
    swapBreakdown: cs.swapBreakdown,
    pricingDisclaimer: rep.pricingDisclaimer,
  };
}

export function formatBurnReport(burn) {
  const lines = [];
  lines.push('====================================================================');
  lines.push(`  agy-guard burn  |  Last ${burn.meta.hours}h Rolling Window`);
  lines.push('====================================================================');
  lines.push(`Window          : ${burn.meta.windowStart} -> ${burn.meta.windowEnd}`);
  lines.push(`Activity        : ${burn.sessions} session(s), ${fmtNum(burn.turns)} turns, ${fmtNum(burn.swaps)} swaps`);
  lines.push(
    `Avg context     : ${burn.turns > 0 ? fmtTokens(burn.avgContextTokens) : 'n/a'}  |  Cache hit: ${burn.turns > 0 ? `${burn.cacheHitPct.toFixed(1)}%` : 'n/a'}`
  );
  lines.push(
    `Raw uncached    : ${fmtTokens(burn.rawUncached)} total  (~${fmtTokens(burn.rawUncachedPerHour)}/hr)`
  );
  lines.push(
    `Est. weighted   : ~${fmtTokens(burn.weightedScore)} total  (~${fmtTokens(burn.weightedScorePerHour)}/hr)  [relative tier estimate]`
  );

  if (burn.swaps > 0) {
    const sb = burn.swapBreakdown;
    lines.push('');
    lines.push('Swap categories in window:');
    lines.push(
      `  - Thinking-tier shift : ${String(sb.thinkingTierShift.count).padStart(3)}x  ${fmtTokens(sb.thinkingTierShift.rawUncached).padStart(6)} raw  (~${sb.thinkingTierShift.swapWeightedSharePct.toFixed(1)}% swap impact)`
    );
    lines.push(
      `  - Frontier return     : ${String(sb.frontierReturn.count).padStart(3)}x  ${fmtTokens(sb.frontierReturn.rawUncached).padStart(6)} raw  (~${sb.frontierReturn.swapWeightedSharePct.toFixed(1)}% swap impact)`
    );
    lines.push(
      `  - Delegation          : ${String(sb.delegation.count).padStart(3)}x  ${fmtTokens(sb.delegation.rawUncached).padStart(6)} raw  (~${sb.delegation.swapWeightedSharePct.toFixed(1)}% swap impact)`
    );
  }

  if (burn.meta.telemetryGapSessions > 0) {
    lines.push('');
    lines.push(
      `Note: ${burn.meta.telemetryGapSessions} transcript(s) had telemetry gaps (>4 MB line or read error).`
    );
  }

  lines.push('');
  lines.push(
    '* Weighted score uses configurable relative tier estimates, NOT official Antigravity quota.'
  );
  return lines.join('\n');
}

export function formatAutopsyReport(report) {
  const {
    meta,
    cacheAndSwaps: cs,
    transitions,
    wastePatterns: wp,
    sessionComparison: sc,
    idleGapTtl,
    rollingBurn5h,
    heaviestSessions,
  } = report;
  const scopeLabel = meta.days ? `Last ${meta.days} days` : 'All time';
  const lines = [];

  lines.push('====================================================================');
  lines.push(
    `  agy-guard autopsy  |  ${scopeLabel}  (${meta.modernSessions} modern sessions, ${fmtNum(meta.totalModernTurns)} turns)`
  );
  lines.push('====================================================================');

  if (meta.modernSessions === 0) {
    lines.push('');
    lines.push('No modern Antigravity transcripts with per-turn model metadata found in this range.');
    if (meta.legacyUnknownSessions > 0) {
      lines.push(
        `(${meta.legacyUnknownSessions} older sessions found without model tags; try --all or newer sessions.)`
      );
    }
    return lines.join('\n');
  }

  lines.push('');
  lines.push('1. CACHE & MODEL-SWAP AUTOPSY (Raw Uncached Input Tokens)');
  lines.push(
    `   Same-model turns  (${fmtNum(cs.sameModelTurns).padStart(5)}):  avg ${fmtTokens(cs.sameModelAvgUncached).padStart(6)} uncached  |  ${cs.sameModelCacheHitPct.toFixed(1)}% cache hit`
  );
  lines.push(
    `   Model-swap turns  (${fmtNum(cs.swapTurns).padStart(5)}):  avg ${fmtTokens(cs.swapAvgUncached).padStart(6)} uncached  |  ${cs.swapCacheHitPct.toFixed(1)}% cache hit` +
      (cs.penaltyMultiplier > 0 ? `  (${cs.penaltyMultiplier.toFixed(1)}x penalty)` : '')
  );
  if (cs.swapTurns > 0) {
    lines.push(
      `   Swap median: ${fmtTokens(cs.swapMedianUncached)} uncached  |  ${cs.swapMedianCacheHitPct.toFixed(1)}% median cache hit`
    );
    lines.push(
      `   Raw uncached burned on swaps: ${fmtTokens(cs.totalSwapRawUncached)} / ${fmtTokens(cs.totalRawUncached)} (${cs.swapRawSharePct.toFixed(1)}% raw | ~${cs.swapWeightedSharePct.toFixed(1)}% est. weighted)`
    );
    const sb = cs.swapBreakdown;
    lines.push('   Swap breakdown by transition type (count | raw uncached | ~est. weighted swap impact):');
    lines.push(
      `     * Thinking-tier shift : ${String(sb.thinkingTierShift.count).padStart(3)}x  ${fmtTokens(sb.thinkingTierShift.rawUncached).padStart(6)} raw  |  ${sb.thinkingTierShift.cacheHitPct.toFixed(1)}% cache hit  |  ~${sb.thinkingTierShift.swapWeightedSharePct.toFixed(1)}%`
    );
    lines.push(
      `     * Frontier-return     : ${String(sb.frontierReturn.count).padStart(3)}x  ${fmtTokens(sb.frontierReturn.rawUncached).padStart(6)} raw  |  ${sb.frontierReturn.cacheHitPct.toFixed(1)}% cache hit  |  ~${sb.frontierReturn.swapWeightedSharePct.toFixed(1)}%`
    );
    lines.push(
      `     * Delegation          : ${String(sb.delegation.count).padStart(3)}x  ${fmtTokens(sb.delegation.rawUncached).padStart(6)} raw  |  ${sb.delegation.cacheHitPct.toFixed(1)}% cache hit  |  ~${sb.delegation.swapWeightedSharePct.toFixed(1)}%`
    );
  }

  lines.push('');
  lines.push('2. ESTIMATED WEIGHTED QUOTA IMPACT BY TRANSITION (Relative Tier Estimate)');
  lines.push(
    '   * Heuristic tier weights, NOT official billing rates. Editable in ~/.gemini/config/agy-guard.json'
  );
  if (transitions.length === 0) {
    lines.push('   No model swaps detected in this window.');
  } else {
    for (const t of transitions.slice(0, 6)) {
      const pair = `${t.from} -> ${t.to}`.padEnd(36);
      const tag =
        t.category === 'thinking-tier-shift'
          ? ' [THINKING SHIFT]'
          : t.category === 'frontier-return'
            ? ' [FRONTIER RETURN]'
            : ' [DELEGATION]';
      lines.push(
        `   - ${pair} (${String(t.count).padStart(2)}x)  ${fmtTokens(t.rawUncached).padStart(6)} raw  |  ~${t.estSwapImpactPct.toFixed(0).padStart(2)}% swap impact${tag}`
      );
    }
  }

  lines.push('');
  lines.push('3. TOP WASTE PATTERNS');
  lines.push(
    `   - Ping-pong swaps (<= 3 turns apart):     ${wp.pingPongSwaps} (${wp.pingPongPct.toFixed(1)}% of consecutive swaps, median gap: ${wp.medianSwapGapTurns.toFixed(1)} turns)`
  );
  lines.push(
    `   - High-context swaps (ctx > 150K):        ${wp.highCtxSwaps} / ${cs.swapTurns} (${wp.highCtxSwapPct.toFixed(1)}%)  |  max single swap: ${fmtTokens(wp.maxSingleSwapUncached)}`
  );
  lines.push(
    `   - Serial single-tool turns:               ${wp.serialToolPct.toFixed(1)}% of tool-calling turns`
  );
  lines.push(
    `   - Repeated read requests (same epoch):    ${fmtNum(wp.duplicateReads)} / ${fmtNum(wp.totalReads)} (${wp.duplicateReadPct.toFixed(1)}%)`
  );

  lines.push('');
  lines.push('4. SINGLE-MODEL (<=1 swap) vs. MULTI-SWAP (>=2 swaps) SESSIONS');
  lines.push(
    `   - Single-model (${String(sc.singleModel.sessions).padStart(3)} sess):  avg ${fmtTokens(sc.singleModel.avgUncachedPerTurn).padStart(6)} unc/turn  |  avg ctx ${fmtTokens(sc.singleModel.avgContextTokens).padStart(6)}  |  ${sc.singleModel.cacheHitPct.toFixed(1)}% cache hit`
  );
  lines.push(
    `   - Multi-swap   (${String(sc.multiSwap.sessions).padStart(3)} sess):  avg ${fmtTokens(sc.multiSwap.avgUncachedPerTurn).padStart(6)} unc/turn  |  avg ctx ${fmtTokens(sc.multiSwap.avgContextTokens).padStart(6)}  |  ${sc.multiSwap.cacheHitPct.toFixed(1)}% cache hit`
  );

  lines.push('');
  lines.push('5. EMPIRICAL IDLE-GAP KV CACHE TTL (Same Model+Tier, Compactions Excluded)');
  lines.push(`   * ${idleGapTtl.disclaimer}`);
  lines.push('   Gap       n       Avg Hit%    Med Hit%    Avg Uncached');
  for (const b of idleGapTtl.buckets) {
    const nCol = (b.lowSample ? `${b.n} (low)` : String(b.n)).padStart(8);
    const avgHit = b.n > 0 ? `${b.avgCacheHitPct.toFixed(1)}%`.padStart(8) : 'n/a'.padStart(8);
    const medHit = b.n > 0 ? `${b.medianCacheHitPct.toFixed(1)}%`.padStart(8) : 'n/a'.padStart(8);
    const avgUnc = b.n > 0 ? fmtTokens(b.avgUncached).padStart(11) : 'n/a'.padStart(11);
    lines.push(`   ${b.label.padEnd(7)} ${nCol}    ${avgHit}    ${medHit}    ${avgUnc}`);
  }
  if (idleGapTtl.cliffSummary) {
    lines.push(`   -> ${idleGapTtl.cliffSummary}`);
  }

  lines.push('');
  lines.push('6. LAST 5H ROLLING BURN-RATE (Antigravity 5h Window)');
  lines.push(
    `   - ${rollingBurn5h.sessions} sess / ${fmtNum(rollingBurn5h.turns)} turns (${rollingBurn5h.swaps} swaps):  ${fmtTokens(rollingBurn5h.rawUncached)} raw (~${fmtTokens(rollingBurn5h.rawUncachedPerHour)}/hr)  |  ~${fmtTokens(rollingBurn5h.weightedScore)} est. weighted (~${fmtTokens(rollingBurn5h.weightedScorePerHour)}/hr)`
  );

  lines.push('');
  lines.push(
    `7. HEAVIEST SESSIONS (${meta.verbose ? 'verbose: local IDs & project names shown' : 'anonymized for safe sharing; pass --verbose for local IDs'})`
  );
  heaviestSessions.slice(0, 5).forEach((s, idx) => {
    lines.push(
      `   #${idx + 1} [${s.id}]  ${String(s.turns).padStart(4)} turns  ${String(s.swaps).padStart(3)} swaps  ${fmtTokens(s.rawUncached).padStart(6)} raw unc  ${s.cacheHitPct.toFixed(1).padStart(5)}% cache  (${s.project})`
    );
  });

  if (meta.legacyUnknownSessions > 0) {
    lines.push('');
    lines.push(
      `   Note: ${meta.legacyUnknownSessions} older sessions (${fmtNum(meta.totalLegacyTurns)} turns) had no model metadata and were excluded from swap math.`
    );
  }
  if (meta.telemetryGapSessions > 0) {
    lines.push('');
    lines.push(
      `   Note: ${meta.telemetryGapSessions} transcript(s) had telemetry gaps (oversized lines >4 MB or read errors); totals reflect readable records.`
    );
  }

  lines.push('');
  lines.push('Next steps: run `agy-guard audit` or `agy-guard burn` to inspect config bloat & live burn.');
  return lines.join('\n');
}
