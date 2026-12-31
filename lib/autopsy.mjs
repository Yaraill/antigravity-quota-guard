import path from 'node:path';
import { loadConfig } from './config.mjs';
import { canonicalizePath, discoverTranscriptFiles, resolveProjectRoot } from './paths.mjs';
import { classifyModelTransition, getModelWeight, shortModelName } from './pricing.mjs';
import {
  dataQualityFor, isImplicitCompaction, NO_LOGS_HINT, recordScanQuality, scanTranscriptFile,
} from './transcript.mjs';

const READ_TOOLS = new Set(['read_file', 'view_file']);
const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);
const PATH_HINT_TOOLS = new Set([
  'read_file',
  'view_file',
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'grep_search',
  'find_by_name',
  'list_dir',
]);

const IDLE_BUCKETS = [
  { label: '<2m', minMs: 0, maxMs: 2 * 60_000 },
  { label: '2-5m', minMs: 2 * 60_000, maxMs: 5 * 60_000 },
  { label: '5-15m', minMs: 5 * 60_000, maxMs: 15 * 60_000 },
  { label: '15-30m', minMs: 15 * 60_000, maxMs: 30 * 60_000 },
  { label: '30-60m', minMs: 30 * 60_000, maxMs: 60 * 60_000 },
  { label: '60m+', minMs: 60 * 60_000, maxMs: Infinity },
];
const HIGH_CONTEXT_TOKENS = 80_000;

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

function fmtCacheHit(data) {
  return data.hasCacheHit ? `${data.cacheHitPct.toFixed(1)}%` : 'n/a';
}

function median(arr) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function suggestIdleWarning(allBuckets, highBuckets, config) {
  const empty = { suggestedWarnMinutes: null, suggestionBasis: null, suggestionReason: null };
  if (config.idleColdCacheWarnMinutes === 0) return empty;

  const minSamples = 5;
  const useHighContext = highBuckets[0].n >= minSamples &&
    highBuckets.slice(1).some((b) => b.n >= minSamples);
  const buckets = useHighContext ? highBuckets : allBuckets;
  const reference = buckets[0];
  if (reference.n < minSamples || reference.medianCacheHitPct < 70) return empty;

  const medianThreshold = reference.medianCacheHitPct - 25;
  const candidateIndex = buckets.findIndex((b, i) => i > 0 && b.n >= minSamples &&
    b.medianCacheHitPct <= medianThreshold && b.avgCacheHitPct <= reference.avgCacheHitPct - 20);
  if (candidateIndex < 0) return empty;
  const preceding = buckets[candidateIndex - 1];
  if (preceding.n < minSamples || preceding.medianCacheHitPct <= medianThreshold) return empty;
  if (buckets.slice(candidateIndex + 1).some((b) =>
    b.n >= minSamples && b.medianCacheHitPct >= reference.medianCacheHitPct - 10)) return empty;

  const minutes = IDLE_BUCKETS[candidateIndex].minMs / 60_000;
  if (config.idleColdCacheWarnMinutes === minutes) return empty;
  const candidate = buckets[candidateIndex];
  return {
    suggestedWarnMinutes: minutes,
    suggestionBasis: useHighContext ? 'high-context' : 'all-context',
    suggestionReason: `Consider setting "idleColdCacheWarnMinutes": ${minutes}. Median cache hit fell from ` +
      `${reference.medianCacheHitPct.toFixed(1)}% (<2m) to ${candidate.medianCacheHitPct.toFixed(1)}% ` +
      `at ${candidate.label} (n=${candidate.n}, ${useHighContext ? 'high-context >=80k' : 'all-context'}).`,
  };
}

function extractPathArg(args) {
  if (!args || typeof args !== 'object') return '';
  return String(
    args.Path ??
      args.TargetFile ??
      args.AbsolutePath ??
      args.SearchPath ??
      args.SearchDirectory ??
      args.DirectoryPath ??
      args.path ??
      args.file_path ??
      ''
  ).trim();
}

function selectPrimaryProject(projectVotes) {
  if (!projectVotes || projectVotes.size === 0) return null;
  let best = null;
  for (const entry of projectVotes.values()) {
    if (!best) {
      best = entry;
      continue;
    }
    // Prefer real `.git` roots over non-git fallbacks, then highest touch count.
    if (entry.isGit !== best.isGit) {
      if (entry.isGit) best = entry;
      continue;
    }
    if (entry.count > best.count) {
      best = entry;
    }
  }
  return best;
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
    hasCacheHit: cat.totalInput > 0,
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
    avgUncachedPerTurn: grp.uncachedTurns > 0 ? Math.round(grp.rawUncached / grp.uncachedTurns) : 0,
    avgContextTokens: grp.ctxTurns > 0 ? Math.round(grp.ctxSum / grp.ctxTurns) : 0,
    hasCacheHit: grp.ctxSum > 0,
    cacheHitPct: grp.ctxSum > 0 ? (grp.cacheRead / grp.ctxSum) * 100 : 0,
  };
}

function projectKey(info) {
  return info?.rootPath ? canonicalizePath(info.rootPath) : '__unknown__';
}

function projectLabels(sessions, verbose) {
  const roots = new Map();
  const counts = new Map();
  for (const { _rawProjectInfo: info } of sessions) {
    const key = projectKey(info);
    if (roots.has(key)) continue;
    const name = sanitizeLabel(info?.name) || 'workspace-unknown';
    counts.set(name, (counts.get(name) || 0) + 1);
    roots.set(key, { name, parent: info?.rootPath ? sanitizeLabel(path.basename(path.dirname(info.rootPath))) : '' });
  }
  const used = new Set();
  let index = 0;
  for (const root of roots.values()) {
    const { name, parent } = root;
    const base = counts.get(name) > 1 && parent ? `${parent}/${name}` : name;
    let label = base;
    for (let n = 2; used.has(label); n++) label = `${base} #${n}`;
    used.add(label);
    root.alias = `project-#${++index}`;
    root.verboseLabel = label;
    root.label = verbose ? label : root.alias;
  }
  return roots;
}

export function runAutopsy(options = {}) {
  return analyzeTranscripts(options);
}

function analyzeTranscripts({
  homeDir,
  days = 7,
  all = false,
  verbose = false,
  config = loadConfig(),
  transcriptFiles = null,
  sinceMs: explicitSinceMs = null,
  untilMs: explicitUntilMs = null,
  nowMs = Date.now(),
}, { usageOnly = false, projectFilter = null } = {}) {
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
  const weightCache = new Map();

  const summary = {
    days: all || days === 0 ? null : days,
    sessionsScanned: 0,
    modernSessions: 0,
    legacyUnknownSessions: 0,
    totalModernTurns: 0,
    totalLegacyTurns: 0,
    missingTelemetryTurns: 0,
    partialTelemetryTurns: 0,
    totalTasks: 0,
    totalContextSum: 0,
    totalContextTurns: 0,
    pairedCacheRead: 0,
    sameModelTurns: 0,
    sameModelCacheTurns: 0,
    sameModelContext: 0,
    sameModelUncached: 0,
    sameModelCacheRead: 0,
    swapTurns: 0,
    swapContext: 0,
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
    oversizedLinesSkipped: 0,
    unreadableFiles: 0,
  };

  const swapCategories = {
    'thinking-tier-shift': createEmptySwapCategory(),
    'frontier-return': createEmptySwapCategory(),
    delegation: createEmptySwapCategory(),
    'lateral-swap': createEmptySwapCategory(),
  };

  const idleBuckets = IDLE_BUCKETS.map((b) => ({
    label: b.label,
    minMs: b.minMs,
    maxMs: b.maxMs,
    hitSamples: [],
    uncachedTurns: 0,
    uncachedSum: 0,
    cacheReadSum: 0,
    totalInputSum: 0,
  }));
  const highContextIdleBuckets = IDLE_BUCKETS.map(({ label }) => ({
    label, hitSamples: [], cacheReadSum: 0, totalInputSum: 0,
  }));

  const groupSingle = { sessions: 0, turns: 0, rawUncached: 0, cacheRead: 0, uncachedTurns: 0, ctxSum: 0, ctxTurns: 0 };
  const groupMulti = { ...groupSingle };

  const burn5h = {
    ctxSum: 0,
    pairedCacheRead: 0,
    sessions: 0,
    turns: 0,
    swaps: 0,
    rawUncached: 0,
    cacheRead: 0,
    weightedScore: 0,
  };

  const transitionMap = new Map();
  const sessions = [];
  const rawTasks = [];
  const projectRootCache = new Map();

  for (const fileInfo of files) {
    summary.sessionsScanned += 1;

    let prevModel = null;
    let prevTotalInput = 0;
    let previousPairedContext = 0;
    let prevTurnCreatedAtMs = null;
    let compactedSincePrev = false;
    let lastSwapTurn = -1;
    let turnIdx = 0;
    let modernTurns = 0;
    let missingTurns = 0;
    let legacyTurns = 0;
    let sessUncached = 0;
    let sessUncachedTurns = 0;
    let sessPairedCache = 0;
    let sessCache = 0;
    let sessWeighted = 0;
    let sessOut = 0;
    let sessSwaps = 0;
    let sessSwapUncached = 0;
    let sessCtxSum = 0;
    let sessCtxTurns = 0;
    let sessTasks = 0;
    let currentTask = null;
    let sawBurn5hTurn = false;
    const projectVotes = new Map();
    const modelsInSession = new Set();
    let seenReadsInEpoch = new Map();

    const flushCurrentTask = () => {
      if (currentTask && currentTask.turns > 0) {
        rawTasks.push(currentTask);
      }
      currentTask = null;
    };

    const scanMeta = scanTranscriptFile(fileInfo.filePath, (ev) => {
      const evMs = ev.createdAtMs !== null ? ev.createdAtMs : fileInfo.mtimeMs || null;
      if (ev.kind === 'user') {
        const inRange =
          (!sinceMs || evMs === null || evMs >= sinceMs) &&
          (!untilMs || evMs === null || evMs < untilMs);
        if (inRange) {
          flushCurrentTask();
          sessTasks += 1;
          summary.totalTasks += 1;
          currentTask = {
            ctxSum: 0,
            _sessionIndex: summary.sessionsScanned,
            turns: 0,
            swaps: 0,
            rawUncached: 0,
            cacheRead: 0,
            weightedScore: 0,
          };
        }
        return;
      }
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
          prevTotalInput = 0;
          previousPairedContext = 0;
          prevTurnCreatedAtMs = null;
        }
        return;
      }
      if (ev.kind !== 'planner') return;
      if (untilMs > 0 && evMs !== null && evMs >= untilMs) return;

      const priorPairedContext = previousPairedContext;
      previousPairedContext = ev.model && ev.model !== 'UNKNOWN' && ev.hasCompleteInput ? ev.totalInput : 0;

      // Respect --days / bounded window at event level when timestamps are available.
      if (sinceMs > 0 && evMs !== null && evMs < sinceMs) {
        if (ev.model && ev.model !== 'UNKNOWN') prevModel = ev.model;
        if (ev.hasCompleteInput && ev.totalInput > 0) prevTotalInput = ev.totalInput;
        prevTurnCreatedAtMs = ev.createdAtMs;
        compactedSincePrev = false;
        return;
      }

      const model = ev.model || 'UNKNOWN';
      if (model === 'UNKNOWN') {
        legacyTurns += 1;
        summary.totalLegacyTurns += 1;
        return;
      }

      const context = ev.hasCompleteInput ? ev.totalInput : 0;
      const pairedCache = ev.hasCompleteInput ? ev.cacheRead : 0;

      // Check implicit compaction BEFORE checking repeated reads or idle-gap TTL in the new turn.
      if (isImplicitCompaction(prevTotalInput, context)) {
        summary.compactionsDetected += 1;
        seenReadsInEpoch = new Map();
        compactedSincePrev = true;
      }
      if (context > 0) prevTotalInput = context;

      // Track tool patterns for modern sessions so all metrics share the same denominator.
      const tcs = ev.toolCalls || [];
      if (tcs.length === 1) summary.singleToolTurns += 1;
      else if (tcs.length > 1) summary.parallelToolTurns += 1;

      for (const tc of tcs) {
        const tname = String(tc.name || '').toLowerCase();
        if (PATH_HINT_TOOLS.has(tname)) {
          const hintPath = extractPathArg(tc.args);
          if (hintPath) {
            const proj = resolveProjectRoot(hintPath, { cache: projectRootCache });
            if (proj && proj.name) {
              const pKey = projectKey(proj);
              const prevVote = projectVotes.get(pKey);
              if (prevVote) {
                prevVote.count += 1;
              } else {
                projectVotes.set(pKey, { ...proj, count: 1 });
              }
            }
          }
        }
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

      if (!ev.hasTokenTelemetry) {
        summary.missingTelemetryTurns += 1;
        missingTurns++;
        prevModel = model;
        prevTurnCreatedAtMs = ev.createdAtMs;
        compactedSincePrev = false;
        return;
      }

      if (!ev.hasCompleteInput) summary.partialTelemetryTurns += 1;
      if (ev.uncachedInputRaw !== null) sessUncachedTurns += 1;
      if (!weightCache.has(model)) weightCache.set(model, getModelWeight(model, weights));
      const weight = weightCache.get(model);
      const weightedUnc = ev.uncachedInput * weight;

      sessUncached += ev.uncachedInput;
      sessCache += ev.cacheRead;
      sessWeighted += weightedUnc;
      sessOut += ev.outputTokens;
      summary.totalUncachedModern += ev.uncachedInput;
      summary.totalCacheReadModern += ev.cacheRead;
      summary.totalWeightedModern += weightedUnc;
      summary.totalOutputModern += ev.outputTokens;
      if (ev.hasCompleteInput) {
        summary.pairedCacheRead += pairedCache;
        sessPairedCache += pairedCache;
        summary.totalContextSum += context;
        summary.totalContextTurns += 1;
        sessCtxSum += context;
        sessCtxTurns += 1;
      }
      if (currentTask) {
        currentTask.turns += 1;
        currentTask.rawUncached += ev.uncachedInput;
        currentTask.cacheRead += pairedCache;
        currentTask.ctxSum += context;
        currentTask.weightedScore += weightedUnc;
      }

      const inBurn5h = evMs !== null && evMs >= burnWindowStartMs && evMs <= nowMs;
      if (inBurn5h) {
        sawBurn5hTurn = true;
        burn5h.turns += 1;
        burn5h.rawUncached += ev.uncachedInput;
        burn5h.cacheRead += ev.cacheRead;
        burn5h.pairedCacheRead += pairedCache;
        burn5h.ctxSum += context;
        burn5h.weightedScore += weightedUnc;
      }

      if (prevModel !== null && ev.uncachedInputRaw !== null) {
        if (model === prevModel) {
          summary.sameModelTurns += 1;
          summary.sameModelUncached += ev.uncachedInput;
          summary.sameModelContext += context;
          summary.sameModelCacheRead += pairedCache;
          if (context > 0) summary.sameModelCacheTurns += 1;

          // Empirical idle-gap KV cache TTL tracking (same model + same tier, excluding compactions)
          if (!compactedSincePrev && prevTurnCreatedAtMs !== null && ev.createdAtMs !== null) {
            const gapMs = ev.createdAtMs - prevTurnCreatedAtMs;
            if (gapMs >= 0) {
              const bucketIndex = idleBuckets.findIndex((b) => gapMs >= b.minMs && gapMs < b.maxMs);
              const bucket = idleBuckets[bucketIndex];
              if (bucket) {
                if (context > 0) {
                  const hitPct = (pairedCache / context) * 100;
                  bucket.hitSamples.push(hitPct);
                  if (priorPairedContext >= HIGH_CONTEXT_TOKENS) {
                    const high = highContextIdleBuckets[bucketIndex];
                    high.hitSamples.push(hitPct);
                    high.cacheReadSum += pairedCache;
                    high.totalInputSum += context;
                  }
                }
                bucket.uncachedTurns += 1;
                bucket.uncachedSum += ev.uncachedInput;
                bucket.cacheReadSum += pairedCache;
                bucket.totalInputSum += context;
              }
            }
          }
        } else {
          sessSwaps += 1;
          sessSwapUncached += ev.uncachedInput;
          if (currentTask) currentTask.swaps += 1;
          summary.swapTurns += 1;
          summary.swapUncached += ev.uncachedInput;
          summary.swapContext += context;
          summary.swapCacheRead += pairedCache;
          summary.swapWeightedTotal += weightedUnc;
          if (inBurn5h) burn5h.swaps += 1;

          const category = classifyModelTransition(prevModel, model, weights);
          const catStats = swapCategories[category] || swapCategories['lateral-swap'];
          catStats.count += 1;
          catStats.rawUncached += ev.uncachedInput;
          catStats.weightedUncached += weightedUnc;
          catStats.cacheRead += pairedCache;
          catStats.totalInput += context;

          const frontierRet = category === 'frontier-return';
          if (frontierRet) {
            summary.frontierReturnCount += 1;
            summary.frontierReturnWeightedTotal += weightedUnc;
          }

          summary.swapUncachedSamples.push(ev.uncachedInput);
          if (context > 0) summary.swapCacheHitSamples.push((pairedCache / context) * 100);
          if (ev.uncachedInput > summary.maxSingleSwapUncached) {
            summary.maxSingleSwapUncached = ev.uncachedInput;
          }
          if (context > 150_000) {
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

    flushCurrentTask();

    if (sawBurn5hTurn) {
      burn5h.sessions += 1;
    }

    const primaryProject = selectPrimaryProject(projectVotes);

    if (modernTurns > 0) {
      summary.modernSessions += 1;
      const grp = sessSwaps <= 1 ? groupSingle : groupMulti;
      grp.sessions += 1;
      grp.turns += modernTurns;
      grp.rawUncached += sessUncached;
      grp.cacheRead += sessPairedCache;
      grp.uncachedTurns += sessUncachedTurns;
      grp.ctxSum += sessCtxSum;
      grp.ctxTurns += sessCtxTurns;

      sessions.push({
        _sessionIndex: summary.sessionsScanned,
        _missing: missingTurns,
        _weighted: sessWeighted,
        _rawId: sanitizeLabel(fileInfo.conversationId),
        _ctxSum: sessCtxSum,
        _pairedCache: sessPairedCache,
        contextTurns: sessCtxTurns,
        surface: fileInfo.surface,
        _rawProjectInfo: primaryProject,
        turns: modernTurns,
        tasks: sessTasks,
        swaps: sessSwaps,
        rawUncached: sessUncached,
        cacheRead: sessCache,
        swapUncached: sessSwapUncached,
        weightedUncached: Math.round(sessWeighted),
        avgContextTokens: sessCtxTurns > 0 ? Math.round(sessCtxSum / sessCtxTurns) : 0,
        hasCacheHit: sessCtxSum > 0,
        cacheHitPct: sessCtxSum > 0 ? (sessPairedCache / sessCtxSum) * 100 : 0,
        outputTokens: sessOut,
        telemetryGap: Boolean(scanMeta?.telemetryGap),
        models: [...modelsInSession].map(shortModelName),
      });
    } else if (legacyTurns > 0) {
      summary.legacyUnknownSessions += 1;
    }

    recordScanQuality(summary, scanMeta);
  }

  const sameTot = summary.sameModelContext;
  const swapTot = summary.swapContext;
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
    lateralSwap: finalizeSwapCategory(
      swapCategories['lateral-swap'],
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
      uncachedTurns: b.uncachedTurns,
      avgUncached: b.uncachedTurns > 0 ? Math.round(b.uncachedSum / b.uncachedTurns) : 0,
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

  const finalizedHighContext = highContextIdleBuckets.map((b) => ({
    label: b.label,
    n: b.hitSamples.length,
    avgCacheHitPct: b.totalInputSum > 0 ? (b.cacheReadSum / b.totalInputSum) * 100 : 0,
    medianCacheHitPct: median(b.hitSamples),
  }));

  const burnTot = burn5h.ctxSum;
  const rollingBurn5h = {
    hours: 5,
    sessions: burn5h.sessions,
    turns: burn5h.turns,
    swaps: burn5h.swaps,
    rawUncached: burn5h.rawUncached,
    cacheRead: burn5h.cacheRead,
    cacheHitPct: burnTot > 0 ? (burn5h.pairedCacheRead / burnTot) * 100 : 0,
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
  const sessionMap = new Map();
  const projectAggMap = new Map();
  const labels = projectLabels(sessions, verbose);
  const query = projectFilter?.toLowerCase();
  const selected = new Set();
  if (query) {
    const exactAlias = [...labels.values()].some((p) => p.alias === query);
    for (const [key, p] of labels) {
      if (exactAlias ? p.alias === query :
          [p.verboseLabel, p.name, p.alias].some((v) => v.toLowerCase().includes(query))) {
        selected.add(key);
      }
    }
  }

  // File diagnostics cover the whole scan. Unreadable files have no project attribution.
  const scope = query ? {
    ...summary, modernSessions: 0, totalModernTurns: 0, totalTasks: 0,
    missingTelemetryTurns: 0, partialTelemetryTurns: 0,
    totalUncachedModern: 0, totalCacheReadModern: 0, totalWeightedModern: 0, swapTurns: 0,
  } : summary;
  sessions.forEach((s, i) => {
    const projInfo = s._rawProjectInfo;
    const internalKey = projectKey(projInfo);
    if (query && !selected.has(internalKey)) return;
    const { label } = labels.get(internalKey);
    s.id = verbose ? s._rawId : `session-#${i + 1}`;
    s.project = label;
    s.isGitProject = Boolean(projInfo?.isGit);
    sessionMap.set(s._sessionIndex, s);
    if (query) {
      scope.modernSessions++;
      scope.totalModernTurns += s.turns;
      scope.totalTasks += s.tasks;
      scope.missingTelemetryTurns += s._missing;
      scope.partialTelemetryTurns += s.turns - s._missing - s.contextTurns;
      scope.totalUncachedModern += s.rawUncached;
      scope.totalCacheReadModern += s.cacheRead;
      scope.totalWeightedModern += s._weighted;
      scope.swapTurns += s.swaps;
    }

    let pAgg = projectAggMap.get(internalKey);
    if (!pAgg) {
      pAgg = {
        project: label,
        isGit: Boolean(projInfo?.isGit),
        sessions: 0,
        turns: 0,
        tasks: 0,
        swaps: 0,
        rawUncached: 0,
        cacheRead: 0,
        outputTokens: 0,
        weightedScore: 0,
        ctxSum: 0,
        ctxTurns: 0,
        pairedCache: 0,
        modelCounts: new Map(),
      };
      projectAggMap.set(internalKey, pAgg);
    }
    pAgg.sessions += 1;
    pAgg.turns += s.turns;
    pAgg.tasks += s.tasks;
    pAgg.swaps += s.swaps;
    pAgg.rawUncached += s.rawUncached;
    pAgg.cacheRead += s.cacheRead;
    pAgg.outputTokens += s.outputTokens;
    pAgg.weightedScore += s.weightedUncached;
    pAgg.ctxSum += s._ctxSum;
    pAgg.ctxTurns += s.contextTurns;
    pAgg.pairedCache += s._pairedCache;
    for (const m of s.models) {
      pAgg.modelCounts.set(m, (pAgg.modelCounts.get(m) || 0) + 1);
    }

    delete s._rawId;
    delete s._sessionIndex;
    delete s._missing;
    delete s._weighted;
    delete s._ctxSum;
    delete s._pairedCache;
    delete s._rawProjectInfo;
  });

  const projects = [...projectAggMap.values()]
    .map((p) => {
      const topModels = [...p.modelCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([m]) => m);
      return {
        project: p.project,
        isGit: p.isGit,
        sessions: p.sessions,
        turns: p.turns,
        tasks: p.tasks,
        swaps: p.swaps,
        rawUncached: p.rawUncached,
        cacheRead: p.cacheRead,
        outputTokens: p.outputTokens,
        hasCacheHit: p.ctxSum > 0,
        cacheHitPct: p.ctxSum > 0 ? (p.pairedCache / p.ctxSum) * 100 : 0,
        avgContextTokens: p.ctxTurns > 0 ? Math.round(p.ctxSum / p.ctxTurns) : 0,
        weightedScore: Math.round(p.weightedScore),
        rawSharePct:
          scope.totalUncachedModern > 0
            ? (p.rawUncached / scope.totalUncachedModern) * 100
            : 0,
        topModels,
      };
    })
    .sort((a, b) => b.rawUncached - a.rawUncached);

  const heaviestTasks = rawTasks
    .filter((t) => sessionMap.has(t._sessionIndex))
    .sort((a, b) => b.rawUncached - a.rawUncached)
    .slice(0, 8)
    .map((t, idx) => {
      return {
        id: `task-#${idx + 1}`,
        sessionId: sessionMap.get(t._sessionIndex).id,
        project: sessionMap.get(t._sessionIndex).project,
        turns: t.turns,
        swaps: t.swaps,
        rawUncached: t.rawUncached,
        cacheRead: t.cacheRead,
        hasCacheHit: t.ctxSum > 0,
        cacheHitPct: t.ctxSum > 0 ? (t.cacheRead / t.ctxSum) * 100 : 0,
        weightedScore: Math.round(t.weightedScore),
      };
    });

  const dataQuality = {
    ...dataQualityFor(scope),
    legacyUnknownSessions: summary.legacyUnknownSessions,
    legacyUnknownTurns: summary.totalLegacyTurns,
  };
  const meta = {
    days: summary.days,
    verbose,
    sessionsScanned: summary.sessionsScanned,
    ...(!files.length && { hint: NO_LOGS_HINT }),
    modernSessions: scope.modernSessions,
    legacyUnknownSessions: summary.legacyUnknownSessions,
    totalModernTurns: scope.totalModernTurns,
    totalLegacyTurns: summary.totalLegacyTurns,
    missingTelemetryTurns: scope.missingTelemetryTurns,
    partialTelemetryTurns: scope.partialTelemetryTurns,
    totalTasks: scope.totalTasks,
    telemetryGapSessions: summary.telemetryGapSessions,
  };
  const pricingDisclaimer =
    'Weighted quota impact uses configurable relative tier estimates (not official billing multipliers). Customize modelTierWeights in ~/.gemini/config/agy-guard.json.';
  if (usageOnly) {
    return {
      schemaVersion: 1,
      command: 'usage',
      meta, dataQuality, projects, heaviestTasks, pricingDisclaimer, projectFilter,
      ...(query && !projects.length && { notice: 'No projects match this filter.' }),
      totals: {
        rawUncached: scope.totalUncachedModern,
        cacheRead: scope.totalCacheReadModern,
        weightedScore: Math.round(scope.totalWeightedModern),
        swaps: scope.swapTurns,
        tasks: scope.totalTasks,
      },
    };
  }

  return {
    schemaVersion: 1,
    command: 'autopsy',
    meta,
    dataQuality,
    cacheAndSwaps: {
      contextTurns: summary.totalContextTurns,
      hasCacheHit: summary.totalContextSum > 0,
      cacheHitPct: summary.totalContextSum > 0 ? (summary.pairedCacheRead / summary.totalContextSum) * 100 : 0,
      sameModelCacheTurns: summary.sameModelCacheTurns,
      swapCacheTurns: summary.swapCacheHitSamples.length,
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
      ...suggestIdleWarning(finalizedIdleBuckets, finalizedHighContext, config),
      disclaimer:
        'Empirical drop-off observed from your local logs (same model+tier, compactions excluded) — NOT an official Google cache TTL.',
    },
    rollingBurn5h,
    projects,
    heaviestTasks,
    sessions,
    heaviestSessions: sessions.slice(0, 8),
    pricingDisclaimer,
  };
}

export function runUsage({ project = null, projectFilter = project, ...options } = {}) {
  const filter = typeof projectFilter === 'string' ? projectFilter.trim() : '';
  return analyzeTranscripts(options, { usageOnly: true, projectFilter: filter || null });
}

export function formatUsageReport(usage) {
  const { meta, totals, projects, heaviestTasks, dataQuality } = usage;
  const scopeLabel = meta.days ? `Last ${meta.days} days` : 'All time';
  const lines = [];
  lines.push('====================================================================');
  lines.push(
    `  agy-guard usage  |  ${scopeLabel}  (${meta.modernSessions} sessions, ${fmtNum(meta.totalModernTurns)} turns)`
  );
  lines.push('====================================================================');
  lines.push(
    `Scope privacy : ${meta.verbose ? 'verbose (project names shown)' : 'anonymized (pass --verbose for local project names)'}`
  );
  lines.push(
    `Total raw unc : ${fmtTokens(totals.rawUncached)}  |  Est. weighted: ~${fmtTokens(totals.weightedScore)}  |  Tasks: ${fmtNum(totals.tasks)}`
  );

  lines.push('');
  lines.push('1. USAGE BY PROJECT (Git Roots & Worktrees Deduplicated)');
  if (meta.hint) lines.push(meta.hint);
  if (usage.projectFilter) lines.push(`   Project filter: ${sanitizeLabel(usage.projectFilter)}`);
  if (projects.length === 0) {
    lines.push(`   ${usage.notice || 'No project usage recorded in this window.'}`);
  } else {
    lines.push('   Project                Sess  Turns  Swaps   Raw Unc   Share   Cache%  Avg Ctx');
    for (const p of projects.slice(0, 12)) {
      const name = (p.project.length > 20 ? `${p.project.slice(0, 17)}...` : p.project).padEnd(20);
      lines.push(
        `   ${name} ${String(p.sessions).padStart(5)} ${String(p.turns).padStart(6)} ${String(p.swaps).padStart(6)} ${fmtTokens(p.rawUncached).padStart(9)} ${`${p.rawSharePct.toFixed(1)}%`.padStart(7)} ${fmtCacheHit(p).padStart(7)} ${fmtTokens(p.avgContextTokens).padStart(8)}`
      );
    }
    if (projects.length > 12) {
      lines.push(`   ... (+${projects.length - 12} more project(s); pass --json for full list)`);
    }
  }

  if (heaviestTasks.length > 0) {
    lines.push('');
    lines.push('2. HEAVIEST USER-PROMPT TASKS (Zero Prompt Text Stored)');
    for (const t of heaviestTasks.slice(0, 5)) {
      lines.push(
        `   - ${t.id.padEnd(8)} [${t.sessionId}] (${t.project})  ${String(t.turns).padStart(3)} turns  ${String(t.swaps).padStart(2)} swaps  ${fmtTokens(t.rawUncached).padStart(7)} raw unc  ${fmtCacheHit(t)} cache`
      );
    }
  }

  if (dataQuality.missingTelemetryTurns > 0 || dataQuality.partialTelemetryTurns > 0 || dataQuality.telemetryGapSessions > 0) {
    lines.push('');
    lines.push(
      `Data quality  : coverage ${dataQuality.telemetryCoveragePct.toFixed(1)}%` +
        (dataQuality.partialTelemetryTurns > 0 ? ` | ${dataQuality.partialTelemetryTurns} partial turn(s)` : '') +
        (dataQuality.missingTelemetryTurns > 0
          ? ` (${dataQuality.missingTelemetryTurns} turn(s) missing token fields excluded from averages)`
          : '') +
        (dataQuality.telemetryGapSessions > 0
          ? ` | ${dataQuality.telemetryGapSessions} session(s) had oversized lines or read errors`
          : '')
    );
  }

  lines.push('');
  lines.push('* Weighted score uses configurable relative tier estimates, NOT official Antigravity quota.');
  return lines.join('\n');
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
  return {
    schemaVersion: 1,
    command: 'burn',
    dataQuality: rep.dataQuality,
    meta: {
      sessionsScanned: rep.meta.sessionsScanned,
      ...(rep.meta.hint && { hint: rep.meta.hint }),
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
    hasCacheHit: cs.hasCacheHit,
    cacheHitPct: cs.cacheHitPct,
    contextTurns: cs.contextTurns,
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
  if (burn.meta.hint) lines.push(burn.meta.hint);
  lines.push(`Window          : ${burn.meta.windowStart} -> ${burn.meta.windowEnd}`);
  lines.push(`Activity        : ${burn.sessions} session(s), ${fmtNum(burn.turns)} turns, ${fmtNum(burn.swaps)} swaps`);
  lines.push(
    `Avg context     : ${burn.contextTurns > 0 ? fmtTokens(burn.avgContextTokens) : 'n/a'}  |  Cache hit: ${fmtCacheHit(burn)}`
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
    if (sb.lateralSwap && sb.lateralSwap.count > 0) {
      lines.push(
        `  - Lateral / unknown   : ${String(sb.lateralSwap.count).padStart(3)}x  ${fmtTokens(sb.lateralSwap.rawUncached).padStart(6)} raw  (~${sb.lateralSwap.swapWeightedSharePct.toFixed(1)}% swap impact)`
      );
    }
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

  if (meta.hint) lines.push(meta.hint);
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
    `   Same-model turns  (${fmtNum(cs.sameModelTurns).padStart(5)}):  avg ${fmtTokens(cs.sameModelAvgUncached).padStart(6)} uncached  |  ${cs.sameModelCacheTurns ? `${cs.sameModelCacheHitPct.toFixed(1)}%` : 'n/a'} cache hit`
  );
  lines.push(
    `   Model-swap turns  (${fmtNum(cs.swapTurns).padStart(5)}):  avg ${fmtTokens(cs.swapAvgUncached).padStart(6)} uncached  |  ${cs.swapCacheTurns ? `${cs.swapCacheHitPct.toFixed(1)}%` : 'n/a'} cache hit` +
      (cs.penaltyMultiplier > 0 ? `  (${cs.penaltyMultiplier.toFixed(1)}x penalty)` : '')
  );
  if (cs.swapTurns > 0) {
    lines.push(
      `   Swap median: ${fmtTokens(cs.swapMedianUncached)} uncached  |  ${cs.swapCacheTurns ? `${cs.swapMedianCacheHitPct.toFixed(1)}%` : 'n/a'} median cache hit`
    );
    lines.push(
      `   Raw uncached burned on swaps: ${fmtTokens(cs.totalSwapRawUncached)} / ${fmtTokens(cs.totalRawUncached)} (${cs.swapRawSharePct.toFixed(1)}% raw | ~${cs.swapWeightedSharePct.toFixed(1)}% est. weighted)`
    );
    const sb = cs.swapBreakdown;
    lines.push('   Swap breakdown by transition type (count | raw uncached | ~est. weighted swap impact):');
    lines.push(
      `     * Thinking-tier shift : ${String(sb.thinkingTierShift.count).padStart(3)}x  ${fmtTokens(sb.thinkingTierShift.rawUncached).padStart(6)} raw  |  ${fmtCacheHit(sb.thinkingTierShift)} cache hit  |  ~${sb.thinkingTierShift.swapWeightedSharePct.toFixed(1)}%`
    );
    lines.push(
      `     * Frontier-return     : ${String(sb.frontierReturn.count).padStart(3)}x  ${fmtTokens(sb.frontierReturn.rawUncached).padStart(6)} raw  |  ${fmtCacheHit(sb.frontierReturn)} cache hit  |  ~${sb.frontierReturn.swapWeightedSharePct.toFixed(1)}%`
    );
    lines.push(
      `     * Delegation          : ${String(sb.delegation.count).padStart(3)}x  ${fmtTokens(sb.delegation.rawUncached).padStart(6)} raw  |  ${fmtCacheHit(sb.delegation)} cache hit  |  ~${sb.delegation.swapWeightedSharePct.toFixed(1)}%`
    );
    if (sb.lateralSwap && sb.lateralSwap.count > 0) {
      lines.push(
        `     * Lateral / unknown   : ${String(sb.lateralSwap.count).padStart(3)}x  ${fmtTokens(sb.lateralSwap.rawUncached).padStart(6)} raw  |  ${fmtCacheHit(sb.lateralSwap)} cache hit  |  ~${sb.lateralSwap.swapWeightedSharePct.toFixed(1)}%`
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
      const tag =
        t.category === 'thinking-tier-shift'
          ? ' [THINKING SHIFT]'
          : t.category === 'frontier-return'
            ? ' [FRONTIER RETURN]'
            : t.category === 'lateral-swap'
              ? ' [LATERAL SWAP]'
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
    `   - Single-model (${String(sc.singleModel.sessions).padStart(3)} sess):  avg ${fmtTokens(sc.singleModel.avgUncachedPerTurn).padStart(6)} unc/turn  |  avg ctx ${fmtTokens(sc.singleModel.avgContextTokens).padStart(6)}  |  ${fmtCacheHit(sc.singleModel)} cache hit`
  );
  lines.push(
    `   - Multi-swap   (${String(sc.multiSwap.sessions).padStart(3)} sess):  avg ${fmtTokens(sc.multiSwap.avgUncachedPerTurn).padStart(6)} unc/turn  |  avg ctx ${fmtTokens(sc.multiSwap.avgContextTokens).padStart(6)}  |  ${fmtCacheHit(sc.multiSwap)} cache hit`
  );

  lines.push('');
  lines.push('5. EMPIRICAL IDLE-GAP KV CACHE TTL (Same Model+Tier, Compactions Excluded)');
  lines.push(`   * ${idleGapTtl.disclaimer}`);
  lines.push('   Gap       n       Avg Hit%    Med Hit%    Avg Uncached');
  for (const b of idleGapTtl.buckets) {
    const nCol = (b.lowSample ? `${b.n} (low)` : String(b.n)).padStart(8);
    const avgHit = b.n > 0 ? `${b.avgCacheHitPct.toFixed(1)}%`.padStart(8) : 'n/a'.padStart(8);
    const medHit = b.n > 0 ? `${b.medianCacheHitPct.toFixed(1)}%`.padStart(8) : 'n/a'.padStart(8);
    const avgUnc = b.uncachedTurns > 0 ? fmtTokens(b.avgUncached).padStart(11) : 'n/a'.padStart(11);
    lines.push(`   ${b.label.padEnd(7)} ${nCol}    ${avgHit}    ${medHit}    ${avgUnc}`);
  }
  if (idleGapTtl.cliffSummary) {
    lines.push(`   -> ${idleGapTtl.cliffSummary}`);
  }
  if (idleGapTtl.suggestionReason) {
    lines.push(`   -> ${idleGapTtl.suggestionReason}`);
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
      `   #${idx + 1} [${s.id}]  ${String(s.turns).padStart(4)} turns  ${String(s.swaps).padStart(3)} swaps  ${fmtTokens(s.rawUncached).padStart(6)} raw unc  ${fmtCacheHit(s).padStart(6)} cache  (${s.project})`
    );
  });

  if (meta.legacyUnknownSessions > 0) {
    lines.push('');
    lines.push(
      `   Note: ${meta.legacyUnknownSessions} older sessions (${fmtNum(meta.totalLegacyTurns)} turns) had no model metadata and were excluded from swap math.`
    );
  }
  if (meta.partialTelemetryTurns > 0) {
    lines.push(`   Note: ${meta.partialTelemetryTurns} partial turn(s) excluded from cache and context averages.`);
  }
  if (meta.missingTelemetryTurns > 0) {
    lines.push('');
    lines.push(
      `   Note: ${fmtNum(meta.missingTelemetryTurns)} modern turn(s) had missing token fields and were excluded from token/cache averages (never treated as 0).`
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
