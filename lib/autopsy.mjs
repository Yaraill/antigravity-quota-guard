import { loadConfig } from './config.mjs';
import { canonicalizePath, discoverTranscriptFiles, resolveProjectRoot } from './paths.mjs';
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
    missingTelemetryTurns: 0,
    totalTasks: 0,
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
    'lateral-swap': createEmptySwapCategory(),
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
  const rawTasks = [];
  const projectAliasMap = new Map();
  const projectRootCache = new Map();

  function getProjectLabel(projectInfo) {
    if (!projectInfo || !projectInfo.name) return 'workspace-unknown';
    const key = projectInfo.rootPath || projectInfo.name;
    if (verbose) return sanitizeLabel(projectInfo.name);
    if (!projectAliasMap.has(key)) {
      projectAliasMap.set(key, `project-#${projectAliasMap.size + 1}`);
    }
    return projectAliasMap.get(key);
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
            _rawSessionId: fileInfo.conversationId,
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
          prevTurnCreatedAtMs = null;
        }
        return;
      }
      if (ev.kind !== 'planner') return;

      // Respect --days / bounded window at event level when timestamps are available.
      if (sinceMs > 0 && evMs !== null && evMs < sinceMs) {
        if (ev.model && ev.model !== 'UNKNOWN') prevModel = ev.model;
        if (ev.hasTokenTelemetry && ev.totalInput > 0) prevTotalInput = ev.totalInput;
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

      const hasTokens = ev.hasTokenTelemetry !== false;

      // Check implicit compaction BEFORE checking repeated reads or idle-gap TTL in the new turn.
      if (hasTokens && isImplicitCompaction(prevTotalInput, ev.totalInput)) {
        summary.compactionsDetected += 1;
        seenReadsInEpoch = new Map();
        compactedSincePrev = true;
      }
      if (hasTokens && ev.totalInput > 0) prevTotalInput = ev.totalInput;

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
              const pKey = (proj.rootPath || proj.name).toLowerCase();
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

      if (!hasTokens) {
        summary.missingTelemetryTurns += 1;
        prevModel = model;
        prevTurnCreatedAtMs = ev.createdAtMs;
        compactedSincePrev = false;
        return;
      }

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
      if (currentTask) {
        currentTask.turns += 1;
        currentTask.rawUncached += ev.uncachedInput;
        currentTask.cacheRead += ev.cacheRead;
        currentTask.weightedScore += weightedUnc;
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
          if (currentTask) currentTask.swaps += 1;
          summary.swapTurns += 1;
          summary.swapUncached += ev.uncachedInput;
          summary.swapCacheRead += ev.cacheRead;
          summary.swapWeightedTotal += weightedUnc;
          if (inBurn5h) burn5h.swaps += 1;

          const category = classifyModelTransition(prevModel, model, weights);
          const catStats = swapCategories[category] || swapCategories['lateral-swap'];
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

    flushCurrentTask();

    if (sawBurn5hTurn) {
      burn5h.sessions += 1;
    }

    const primaryProject = selectPrimaryProject(projectVotes);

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
        _rawProjectInfo: primaryProject,
        turns: modernTurns,
        tasks: sessTasks,
        swaps: sessSwaps,
        rawUncached: sessUncached,
        cacheRead: sessCache,
        swapUncached: sessSwapUncached,
        weightedUncached: Math.round(sessWeighted),
        avgContextTokens: sessCtxTurns > 0 ? Math.round(sessCtxSum / sessCtxTurns) : 0,
        cacheHitPct: tot > 0 ? (sessCache / tot) * 100 : 0,
        outputTokens: sessOut,
        telemetryGap: Boolean(scanMeta?.telemetryGap),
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
  const sessionIdMap = new Map();
  const sessionProjMap = new Map();
  const projectAggMap = new Map();

  sessions.forEach((s, i) => {
    const rawId = s._rawId;
    const projInfo = s._rawProjectInfo;
    const label = getProjectLabel(projInfo);
    s.id = verbose ? rawId : `session-#${i + 1}`;
    s.project = label;
    s.isGitProject = Boolean(projInfo?.isGit);
    sessionIdMap.set(rawId, s.id);
    sessionProjMap.set(rawId, label);

    const pKey = label;
    let pAgg = projectAggMap.get(pKey);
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
        ctxWeightedSum: 0,
        modelCounts: new Map(),
      };
      projectAggMap.set(pKey, pAgg);
    }
    pAgg.sessions += 1;
    pAgg.turns += s.turns;
    pAgg.tasks += s.tasks;
    pAgg.swaps += s.swaps;
    pAgg.rawUncached += s.rawUncached;
    pAgg.cacheRead += s.cacheRead;
    pAgg.outputTokens += s.outputTokens;
    pAgg.weightedScore += s.weightedUncached;
    pAgg.ctxWeightedSum += s.avgContextTokens * s.turns;
    for (const m of s.models) {
      pAgg.modelCounts.set(m, (pAgg.modelCounts.get(m) || 0) + 1);
    }

    delete s._rawId;
    delete s._rawProjectInfo;
  });

  const projects = [...projectAggMap.values()]
    .map((p) => {
      const tot = p.rawUncached + p.cacheRead;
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
        cacheHitPct: tot > 0 ? (p.cacheRead / tot) * 100 : 0,
        avgContextTokens: p.turns > 0 ? Math.round(p.ctxWeightedSum / p.turns) : 0,
        weightedScore: Math.round(p.weightedScore),
        rawSharePct:
          summary.totalUncachedModern > 0
            ? (p.rawUncached / summary.totalUncachedModern) * 100
            : 0,
        topModels,
      };
    })
    .sort((a, b) => b.rawUncached - a.rawUncached);

  const heaviestTasks = rawTasks
    .sort((a, b) => b.rawUncached - a.rawUncached)
    .slice(0, 8)
    .map((t, idx) => {
      const tot = t.rawUncached + t.cacheRead;
      return {
        id: `task-#${idx + 1}`,
        sessionId: sessionIdMap.get(t._rawSessionId) || 'session-unknown',
        project: sessionProjMap.get(t._rawSessionId) || 'workspace-unknown',
        turns: t.turns,
        swaps: t.swaps,
        rawUncached: t.rawUncached,
        cacheRead: t.cacheRead,
        cacheHitPct: tot > 0 ? (t.cacheRead / tot) * 100 : 0,
        weightedScore: Math.round(t.weightedScore),
      };
    });

  const turnsWithTelemetry = Math.max(0, summary.totalModernTurns - summary.missingTelemetryTurns);
  const dataQuality = {
    missingTelemetryTurns: summary.missingTelemetryTurns,
    telemetryGapSessions: summary.telemetryGapSessions,
    legacyUnknownSessions: summary.legacyUnknownSessions,
    legacyUnknownTurns: summary.totalLegacyTurns,
    telemetryCoveragePct:
      summary.totalModernTurns > 0 ? (turnsWithTelemetry / summary.totalModernTurns) * 100 : 100,
  };

  return {
    meta: {
      days: summary.days,
      verbose,
      sessionsScanned: summary.sessionsScanned,
      modernSessions: summary.modernSessions,
      legacyUnknownSessions: summary.legacyUnknownSessions,
      totalModernTurns: summary.totalModernTurns,
      totalLegacyTurns: summary.totalLegacyTurns,
      missingTelemetryTurns: summary.missingTelemetryTurns,
      totalTasks: summary.totalTasks,
      telemetryGapSessions: summary.telemetryGapSessions,
    },
    dataQuality,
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
    projects,
    heaviestTasks,
    sessions,
    heaviestSessions: sessions.slice(0, 8),
    pricingDisclaimer:
      'Weighted quota impact uses configurable relative tier estimates (not official billing multipliers). Customize modelTierWeights in ~/.gemini/config/agy-guard.json.',
  };
}

export function runUsage({
  homeDir,
  days = 7,
  all = false,
  verbose = false,
  config = loadConfig(),
  transcriptFiles = null,
  nowMs = Date.now(),
} = {}) {
  const report = runAutopsy({
    homeDir,
    days,
    all,
    verbose,
    config,
    transcriptFiles,
    nowMs,
  });
  return {
    meta: report.meta,
    dataQuality: report.dataQuality,
    totals: {
      rawUncached: report.cacheAndSwaps.totalRawUncached,
      cacheRead: report.cacheAndSwaps.totalCacheReadModern,
      weightedScore: report.cacheAndSwaps.totalWeightedModern,
      swaps: report.cacheAndSwaps.swapTurns,
      tasks: report.meta.totalTasks,
    },
    projects: report.projects,
    heaviestTasks: report.heaviestTasks,
    pricingDisclaimer: report.pricingDisclaimer,
  };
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
  if (projects.length === 0) {
    lines.push('   No project usage recorded in this window.');
  } else {
    lines.push('   Project                Sess  Turns  Swaps   Raw Unc   Share   Cache%  Avg Ctx');
    for (const p of projects.slice(0, 12)) {
      const name = (p.project.length > 20 ? `${p.project.slice(0, 17)}...` : p.project).padEnd(20);
      lines.push(
        `   ${name} ${String(p.sessions).padStart(5)} ${String(p.turns).padStart(6)} ${String(p.swaps).padStart(6)} ${fmtTokens(p.rawUncached).padStart(9)} ${`${p.rawSharePct.toFixed(1)}%`.padStart(7)} ${`${p.cacheHitPct.toFixed(1)}%`.padStart(7)} ${fmtTokens(p.avgContextTokens).padStart(8)}`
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
        `   - ${t.id.padEnd(8)} [${t.sessionId}] (${t.project})  ${String(t.turns).padStart(3)} turns  ${String(t.swaps).padStart(2)} swaps  ${fmtTokens(t.rawUncached).padStart(7)} raw unc  ${t.cacheHitPct.toFixed(1)}% cache`
      );
    }
  }

  if (dataQuality.missingTelemetryTurns > 0 || dataQuality.telemetryGapSessions > 0) {
    lines.push('');
    lines.push(
      `Data quality  : coverage ${dataQuality.telemetryCoveragePct.toFixed(1)}%` +
        (dataQuality.missingTelemetryTurns > 0
          ? ` (${dataQuality.missingTelemetryTurns} turn(s) missing token fields excluded from averages)`
          : '') +
        (dataQuality.telemetryGapSessions > 0
          ? ` | ${dataQuality.telemetryGapSessions} session(s) had >4 MB line gaps`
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
    if (sb.lateralSwap && sb.lateralSwap.count > 0) {
      lines.push(
        `     * Lateral / unknown   : ${String(sb.lateralSwap.count).padStart(3)}x  ${fmtTokens(sb.lateralSwap.rawUncached).padStart(6)} raw  |  ${sb.lateralSwap.cacheHitPct.toFixed(1)}% cache hit  |  ~${sb.lateralSwap.swapWeightedSharePct.toFixed(1)}%`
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
