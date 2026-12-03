import path from 'node:path';
import { loadConfig } from './config.mjs';
import { canonicalizePath, discoverTranscriptFiles } from './paths.mjs';
import { getModelWeight, isFrontierReturn, shortModelName } from './pricing.mjs';
import { isImplicitCompaction, scanTranscriptFile } from './transcript.mjs';

const READ_TOOLS = new Set(['read_file', 'view_file']);
const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);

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

export function runAutopsy({
  homeDir,
  days = 7,
  all = false,
  verbose = false,
  config = loadConfig(),
  transcriptFiles = null,
  sinceMs: explicitSinceMs = null,
  untilMs: explicitUntilMs = null,
} = {}) {
  const sinceMs =
    explicitSinceMs !== null
      ? explicitSinceMs
      : !all && days > 0
        ? Date.now() - days * 86_400_000
        : 0;
  const untilMs = explicitUntilMs !== null ? explicitUntilMs : 0;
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
        }
        return;
      }
      if (ev.kind !== 'planner') return;

      // Respect --days / bounded window at event level when timestamps are available.
      if (sinceMs > 0 && evMs !== null && evMs < sinceMs) {
        if (ev.model && ev.model !== 'UNKNOWN') prevModel = ev.model;
        if (ev.totalInput > 0) prevTotalInput = ev.totalInput;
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

      // Check implicit compaction BEFORE checking repeated reads in the new turn.
      if (isImplicitCompaction(prevTotalInput, ev.totalInput)) {
        summary.compactionsDetected += 1;
        seenReadsInEpoch = new Map();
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
      summary.totalWeightedModern += weightedUnc;
      summary.totalOutputModern += ev.outputTokens;
      if (ev.totalInput > 0) {
        summary.totalContextSum += ev.totalInput;
        summary.totalContextTurns += 1;
      }

      if (prevModel !== null && ev.totalInput > 0) {
        if (model === prevModel) {
          summary.sameModelTurns += 1;
          summary.sameModelUncached += ev.uncachedInput;
          summary.sameModelCacheRead += ev.cacheRead;
        } else {
          sessSwaps += 1;
          sessSwapUncached += ev.uncachedInput;
          summary.swapTurns += 1;
          summary.swapUncached += ev.uncachedInput;
          summary.swapCacheRead += ev.cacheRead;
          summary.swapWeightedTotal += weightedUnc;

          const frontierRet = isFrontierReturn(prevModel, model, weights);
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

      prevModel = model;
    });

    if (modernTurns > 0) {
      summary.modernSessions += 1;
      const tot = sessUncached + sessCache;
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

  const transitions = [...transitionMap.values()]
    .map((t) => ({
      from: shortModelName(t.from),
      to: shortModelName(t.to),
      ...(verbose ? { fromRaw: t.from, toRaw: t.to } : {}),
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
    heaviestSessions: sessions.slice(0, 8),
    pricingDisclaimer:
      'Weighted quota impact uses configurable relative tier estimates (not official billing multipliers). Customize modelTierWeights in ~/.gemini/config/agy-guard.json.',
  };
}

export function formatAutopsyReport(report) {
  const { meta, cacheAndSwaps: cs, transitions, wastePatterns: wp, heaviestSessions } = report;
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
    if (cs.frontierReturnCount > 0) {
      lines.push(
        `   Frontier-return swaps (${cs.frontierReturnCount}/${cs.swapTurns}): ~${cs.frontierReturnWeightedSharePct.toFixed(1)}% of est. weighted swap impact`
      );
    }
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
      const tag = t.frontierReturn ? ' [FRONTIER RETURN]' : '';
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
  lines.push(
    `4. HEAVIEST SESSIONS (${meta.verbose ? 'verbose: local IDs & project names shown' : 'anonymized for safe sharing; pass --verbose for local IDs'})`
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
  lines.push('Next steps: run `agy-guard audit` to inspect cold-start rule, MCP & skill bloat.');
  return lines.join('\n');
}
