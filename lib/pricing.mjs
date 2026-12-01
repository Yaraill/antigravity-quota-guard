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

export function isFrontierReturn(prevModel, nextModel, weights = DEFAULT_CONFIG.modelTierWeights) {
  return getModelWeight(nextModel, weights) > getModelWeight(prevModel, weights);
}

export function shortModelName(modelName) {
  const m = String(modelName || 'unknown');
  return m
    .replace(/^gemini-4-/, '')
    .replace(/^gemini-pro-orchestrator-/, 'orch-')
    .replace(/^gemini-flash-/, 'flash-')
    .replace(/^claude-/, '');
}
