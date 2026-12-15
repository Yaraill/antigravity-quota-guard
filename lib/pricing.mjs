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

function buildNormalizedWeights(weights) {
  const src = weights && typeof weights === 'object' ? weights : DEFAULT_CONFIG.modelTierWeights;
  const map = new Map();
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      map.set(String(k).trim().toLowerCase(), v);
    }
  }
  return map;
}

/**
 * Resolves a model name to its relative weight and match metadata.
 * Precedence:
 *   1. Exact full model name match (e.g. `gemini-4-neon-high`)
 *   2. Parsed family match (e.g. `gemini-4-neon`)
 *   3. Known built-in tier substring (`MATCH_ORDER`)
 *   4. Custom user-defined tier substring (longest key first)
 *   5. Fallback to `weights.default ?? 1.0` (`known: false`)
 */
export function resolveModelWeightInfo(modelName, weights = DEFAULT_CONFIG.modelTierWeights) {
  const map = buildNormalizedWeights(weights);
  const fallback = map.get('default') ?? DEFAULT_CONFIG.modelTierWeights.default ?? 1.0;
  const id = parseModelIdentity(modelName);
  const lower = String(modelName || '').trim().toLowerCase();

  if (!lower || lower === 'unknown') {
    return { weight: fallback, tier: 'default', matchType: 'default', known: false };
  }

  if (lower !== 'default' && map.has(lower)) {
    return { weight: map.get(lower), tier: lower, matchType: 'exact', known: true };
  }

  if (id.family && id.family !== 'unknown' && id.family !== 'default' && map.has(id.family)) {
    return { weight: map.get(id.family), tier: id.family, matchType: 'family', known: true };
  }

  for (const key of MATCH_ORDER) {
    if (lower.includes(key) && map.has(key)) {
      return { weight: map.get(key), tier: key, matchType: 'tier', known: true };
    }
  }

  const builtInSet = new Set([...MATCH_ORDER, 'default']);
  const customKeys = [...map.keys()]
    .filter((k) => !builtInSet.has(k) && k.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const key of customKeys) {
    if (lower.includes(key)) {
      return { weight: map.get(key), tier: key, matchType: 'custom', known: true };
    }
  }

  return { weight: fallback, tier: 'default', matchType: 'default', known: false };
}

export function getModelTier(modelName, weights = DEFAULT_CONFIG.modelTierWeights) {
  return resolveModelWeightInfo(modelName, weights).tier;
}

export function getModelWeight(modelName, weights = DEFAULT_CONFIG.modelTierWeights) {
  return resolveModelWeightInfo(modelName, weights).weight;
}

/**
 * Classifies a consecutive model transition into one of:
 * - `'same-model'`
 * - `'thinking-tier-shift'` (same family, different thinking/effort suffix)
 * - `'frontier-return'` (cross-family move to higher known relative tier weight)
 * - `'delegation'` (cross-family move to lower known relative tier weight)
 * - `'lateral-swap'` (cross-family move with equal or unknown relative tier weights)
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

  const prevInfo = resolveModelWeightInfo(prevModel, weights);
  const nextInfo = resolveModelWeightInfo(nextModel, weights);
  if (!prevInfo.known || !nextInfo.known) {
    return 'lateral-swap';
  }
  if (nextInfo.weight > prevInfo.weight) {
    return 'frontier-return';
  }
  if (nextInfo.weight < prevInfo.weight) {
    return 'delegation';
  }
  return 'lateral-swap';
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
