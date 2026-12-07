import { DEFAULT_CONFIG } from './config.mjs';

/**
 * Maps a raw model string to a relative quota weight estimate.
 * IMPORTANT: These are NOT official billing multipliers. They are configurable
 * relative tier heuristics (customizable via ~/.gemini/config/agy-guard.json)
 * meant to highlight why returning to a frontier model with a cold cache hurts
 * more than swapping down to a lighter executor.
 */
const MATCH_ORDER = [
  'carbon',
  'opus',
  'argon',
  'orchestrator',
  'neon',
  'sonnet',
  'pro',
  'hydrogen',
  'flash',
  'lite',
];

const THINKING_SUFFIX_RE = /(?:-(?:tiered|effort|thinking))?-(minimal|low|medium|high|xhigh|max)$/i;

/**
 * Splits a model identifier into `(family, thinkingTier)`.
 * Examples:
 * - `gemini-4-neon-medium` -> `{ family: 'gemini-4-neon', thinkingTier: 'medium' }`
 * - `gemini-4-hydrogen-tiered-high` -> `{ family: 'gemini-4-hydrogen', thinkingTier: 'high' }`
 * - `claude-sonnet-5-5-medium` -> `{ family: 'claude-sonnet-5-5', thinkingTier: 'medium' }`
 */
export function parseModelIdentity(modelName) {
  const trimmed = String(modelName || '').trim();
  const lower = trimmed.toLowerCase();
  if (!lower || lower === 'unknown') {
    return { raw: 'UNKNOWN', family: 'unknown', thinkingTier: 'default' };
  }
  const match = lower.match(THINKING_SUFFIX_RE);
  if (match) {
    return {
      raw: trimmed,
      family: lower.slice(0, match.index),
      thinkingTier: match[1].toLowerCase(),
    };
  }
  return { raw: trimmed, family: lower, thinkingTier: 'default' };
}

export function getModelTier(modelName) {
  const m = String(modelName || '').toLowerCase();
  if (!m || m === 'unknown') return 'default';
  for (const key of MATCH_ORDER) {
    if (m.includes(key)) return key;
  }
  return 'default';
}

export function getModelWeight(modelName, weights = DEFAULT_CONFIG.modelTierWeights) {
  const tier = getModelTier(modelName);
  const w = weights?.[tier];
  if (typeof w === 'number' && Number.isFinite(w) && w > 0) return w;
  return weights?.default ?? 1.0;
}

/**
 * Classifies a consecutive model transition into one of:
 * - `'same-model'`
 * - `'thinking-tier-shift'` (same family, different thinking/effort suffix)
 * - `'frontier-return'` (cross-family move to higher relative tier weight)
 * - `'delegation'` (cross-family move to lower/equal relative tier weight)
 */
export function classifyModelTransition(
  prevModel,
  nextModel,
  weights = DEFAULT_CONFIG.modelTierWeights
) {
  if (!prevModel || !nextModel || prevModel === nextModel) return 'same-model';
  const prev = parseModelIdentity(prevModel);
  const next = parseModelIdentity(nextModel);
  if (prev.family === next.family) return 'thinking-tier-shift';
  if (getModelWeight(nextModel, weights) > getModelWeight(prevModel, weights)) {
    return 'frontier-return';
  }
  return 'delegation';
}

export function isFrontierReturn(prevModel, nextModel, weights = DEFAULT_CONFIG.modelTierWeights) {
  return classifyModelTransition(prevModel, nextModel, weights) === 'frontier-return';
}

export function shortModelName(modelName) {
  const m = String(modelName || 'unknown');
  return m
    .replace(/^gemini-4-/, '')
    .replace(/^gemini-pro-orchestrator-/, 'orch-')
    .replace(/^gemini-flash-/, 'flash-')
    .replace(/^claude-/, '');
}
