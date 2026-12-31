import crypto from 'node:crypto';
import { classifyModelTransition, shortModelName } from '../lib/pricing.mjs';

function fmtK(tokens) {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

function makeUserOnlyNotice(markdown) {
  // Official Antigravity hooks.md contract: systemMessage "" + metadata.user_markdown renders
  // inline to the user while sending empty text to the model.
  return {
    systemMessage: {
      systemMessage: '',
      metadata: {
        user_markdown: markdown,
      },
    },
  };
}

/**
 * Counts consecutive identical error signatures since the last code edit.
 */
export function computeUnprogressedErrorStreak(state) {
  const errs = state.recentErrors || [];
  if (errs.length === 0) return { count: 0, sig: '', label: '' };

  const latest = errs[errs.length - 1];
  if (latest.lastEditTurn !== state.lastCodeEditTurn) {
    return { count: 0, sig: '', label: '' };
  }

  let count = 0;
  for (let i = errs.length - 1; i >= 0; i--) {
    const e = errs[i];
    if (e.sig === latest.sig && e.lastEditTurn === state.lastCodeEditTurn) {
      count += 1;
    } else {
      break;
    }
  }
  return { count, sig: latest.sig, label: latest.label };
}

function addStat(statsDelta, key, amount = 1) {
  if (!statsDelta || typeof statsDelta !== 'object') return;
  statsDelta[key] = (statsDelta[key] || 0) + amount;
}

export function handlePreInvocation(
  payload,
  state,
  config,
  statsDelta = null,
  { nowMs = Date.now() } = {}
) {
  if (!config.enabled) return {};

  // Scope error streaks to the active user prompt so a new prompt is never blocked
  // by an earlier turn's failure streak.
  const rawUserInput = typeof payload?.lastUserInput === 'string' ? payload.lastUserInput : '';
  if (rawUserInput) {
    const inputHash = crypto.createHash('sha256').update(rawUserInput).digest('hex').slice(0, 16);
    if (state.lastUserInputHash && state.lastUserInputHash !== inputHash) {
      state.recentErrors = [];
      state.lastLoopWarnedSig = '';
      state.lastLoopWarnedCount = 0;
    }
    state.lastUserInputHash = inputHash;
  } else if (payload?.invocationNum === 1) {
    state.recentErrors = [];
    state.lastLoopWarnedSig = '';
    state.lastLoopWarnedCount = 0;
  }

  const noticeBlocks = [];

  // 1. Live Context Bloat Warning (user-only markdown)
  if (state.lastTotalInput >= config.contextWarnTokens && config.contextWarnStepTokens > 0) {
    const bucket =
      Math.floor(state.lastTotalInput / config.contextWarnStepTokens) *
      config.contextWarnStepTokens;
    if (bucket > state.lastWarnedCtxBucket) {
      state.lastWarnedCtxBucket = bucket;
      addStat(statsDelta, 'contextWarnings', 1);
      if (config.observeOnly) {
        addStat(statsDelta, 'observeOnlyEvents', 1);
      } else {
        noticeBlocks.push(
          `> **[agy-guard]** Active context reached **${fmtK(state.lastTotalInput)} tokens** ` +
            `(session uncached: ${fmtK(state.totalUncached)}, swaps: ${state.swapCount}). ` +
            `Any Orchestrator model swap at this depth can burn ~${fmtK(Math.round(state.lastTotalInput * 0.8))}+ uncached tokens in a single turn. ` +
            `Consider running \`/compact\` or starting a fresh thread at the next task boundary.`
        );
      }
    }
  }

  // 2. Cumulative Session Uncached Budget Warning (user-only markdown, persists across compactions)
  if (config.sessionWarnUncachedTokens > 0 && state.totalUncached >= config.sessionWarnUncachedTokens) {
    const budgetBucket =
      Math.floor(state.totalUncached / config.sessionWarnUncachedTokens) *
      config.sessionWarnUncachedTokens;
    if (budgetBucket > (state.lastWarnedSessionBudgetBucket || 0)) {
      state.lastWarnedSessionBudgetBucket = budgetBucket;
      addStat(statsDelta, 'sessionBudgetWarnings', 1);
      if (config.observeOnly) {
        addStat(statsDelta, 'observeOnlyEvents', 1);
      } else {
        noticeBlocks.push(
          `> **[agy-guard]** Session uncached budget reached **${fmtK(state.totalUncached)} tokens** ` +
            `(threshold step: ${fmtK(config.sessionWarnUncachedTokens)}, turns: ${state.turnCount}, swaps: ${state.swapCount}). ` +
            `Consider wrapping up this task or starting a fresh conversation.`
        );
      }
    }
  }

  // 2b. Idle-Gap Cold KV Cache Warning (once per idle break, only at meaningful context depth)
  const idleLimitMins = config.idleColdCacheWarnMinutes ?? 0;
  if (
    idleLimitMins > 0 &&
    state.lastTurnCreatedAtMs &&
    state.lastTotalInput >= 80_000 &&
    state.turnCount > (state.lastIdleWarnedTurn ?? -1)
  ) {
    const idleMs = nowMs - state.lastTurnCreatedAtMs;
    if (idleMs >= idleLimitMins * 60_000) {
      state.lastIdleWarnedTurn = state.turnCount;
      addStat(statsDelta, 'idleColdCacheWarnings', 1);
      if (config.observeOnly) {
        addStat(statsDelta, 'observeOnlyEvents', 1);
      } else {
        const idleMins = Math.round(idleMs / 60_000);
        noticeBlocks.push(
          `> **[agy-guard]** Idle gap detected (~**${idleMins}m** since last turn, active context ~**${fmtK(state.lastTotalInput)}** tok): ` +
            `your KV cache has likely cooled, so this turn may hit a cold-cache refill. ` +
            `Before continuing heavy work, consider \`/compact\` or running \`agy-guard handoff\` into a fresh chat.`
        );
      }
    }
  }

  // 3. Live Model-Swap Cache-Miss Alert (user-only markdown)
  const swap = state.lastSwapEvent;
  if (swap && swap.turn > state.lastSwapWarnedTurn) {
    const hasCacheHit = Number.isFinite(swap.cacheHitPct);
    const isHeavySwap =
      swap.uncachedInput >= config.swapWarnUncachedTokens ||
      (hasCacheHit && swap.cacheHitPct <= config.swapWarnMaxCacheHitPct && swap.uncachedInput >= 30_000);

    if (isHeavySwap) {
      state.lastSwapWarnedTurn = swap.turn;
      addStat(statsDelta, 'swapAlerts', 1);
      if (config.observeOnly) {
        addStat(statsDelta, 'observeOnlyEvents', 1);
      } else {
        const fromShort = shortModelName(swap.fromModel);
        const toShort = shortModelName(swap.toModel);
        const kind = classifyModelTransition(
          swap.fromModel,
          swap.toModel,
          config.modelTierWeights
        );

        const cacheLabel = hasCacheHit ? `${swap.cacheHitPct.toFixed(0)}% cache hit` : 'cache hit unavailable';
        let swapNotice;
        if (kind === 'thinking-tier-shift') {
          swapNotice =
            `> **[agy-guard]** Thinking-tier shift (**${fromShort} -> ${toShort}**) burned **${fmtK(swap.uncachedInput)} uncached** ` +
            `(${cacheLabel}) *(same family, thinking/effort change)*. ` +
            `Session swap total: ${state.swapCount} swap(s), ${fmtK(state.totalSwapUncached)} raw uncached.`;
        } else if (kind === 'frontier-return') {
          swapNotice =
            `> **[agy-guard]** Model swap **${fromShort} -> ${toShort}** burned **${fmtK(swap.uncachedInput)} uncached** ` +
            `(${cacheLabel}) *(frontier return - higher tier impact)*. ` +
            `Session swap total: ${state.swapCount} swap(s), ${fmtK(state.totalSwapUncached)} raw uncached.`;
        } else if (kind === 'lateral-swap') {
          swapNotice =
            `> **[agy-guard]** Lateral model swap (**${fromShort} -> ${toShort}**) burned **${fmtK(swap.uncachedInput)} uncached** ` +
            `(${cacheLabel}) *(cross-family, equal/unknown relative tier)*. ` +
            `Session swap total: ${state.swapCount} swap(s), ${fmtK(state.totalSwapUncached)} raw uncached.`;
        } else {
          swapNotice =
            `> **[agy-guard]** Delegation swap (**${fromShort} -> ${toShort}**) burned **${fmtK(swap.uncachedInput)} uncached** ` +
            `(${cacheLabel}). ` +
            `Session swap total: ${state.swapCount} swap(s), ${fmtK(state.totalSwapUncached)} raw uncached.`;
        }

        noticeBlocks.push(swapNotice);
      }
    }
  }

  // 4. Progress-Aware Loop / Thrashing Breaker
  const streak = computeUnprogressedErrorStreak(state);
  if (streak.count > 0) {
    if (config.hardLoopLimit > 0 && streak.count >= config.hardLoopLimit) {
      // Consume the triggering streak so the next user prompt can proceed normally.
      state.recentErrors = [];
      state.lastLoopWarnedSig = '';
      state.lastLoopWarnedCount = 0;
      if (config.observeOnly) {
        addStat(statsDelta, 'observeOnlyEvents', 1);
        addStat(statsDelta, 'loopTerminationsObserved', 1);
      } else {
        addStat(statsDelta, 'loopTerminations', 1);
        return {
          injectSteps: [
            {
              errorMessage: {
                userMessage:
                  `[agy-guard] Stopped potential thrashing loop: "${streak.label}" failed ` +
                  `${streak.count} consecutive times with the same error signature and no file edits in between. ` +
                  `Send a new message to continue, or adjust hardLoopLimit in ~/.gemini/config/agy-guard.json.`,
              },
            },
          ],
          terminationBehavior: 'terminate',
        };
      }
    } else if (
      streak.count >= config.loopWarnThreshold &&
      (streak.sig !== state.lastLoopWarnedSig || streak.count > state.lastLoopWarnedCount)
    ) {
      state.lastLoopWarnedSig = streak.sig;
      state.lastLoopWarnedCount = streak.count;
      addStat(statsDelta, 'loopWarnings', 1);
      if (config.observeOnly) {
        addStat(statsDelta, 'observeOnlyEvents', 1);
      } else {
        noticeBlocks.push(
          `> **[agy-guard]** Loop warning: \`${streak.label}\` failed **${streak.count}x in a row** ` +
            `with the same error signature and no intervening code edits. Interrupt if the agent is stuck.`
        );
      }
    }
  }

  if (noticeBlocks.length === 0) return {};
  return { injectSteps: [makeUserOnlyNotice(noticeBlocks.join('\n'))] };
}
