import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  contextWarnTokens: 100_000,
  contextWarnStepTokens: 50_000,
  swapWarnUncachedTokens: 60_000,
  swapWarnMaxCacheHitPct: 35,
  duplicateReadWindowTurns: 12,
  duplicateReadEscapeWindowTurns: 3,
  commandOverwrite: true,
  swarmGuard: true,
  swarmAskMinWorkers: 2,
  loopWarnThreshold: 3,
  hardLoopLimit: 0, // 0 = disabled (warn-only by default)
  // Relative tier weights are user-customizable heuristic estimates (not official billing multipliers).
  modelTierWeights: {
    carbon: 4.0,
    opus: 4.0,
    argon: 2.5,
    orchestrator: 2.2,
    neon: 2.0,
    sonnet: 2.0,
    pro: 2.0,
    hydrogen: 0.75,
    flash: 0.5,
    lite: 0.3,
    default: 1.0,
  },
});

export function getUserConfigPath() {
  return path.join(os.homedir(), '.gemini', 'config', 'agy-guard.json');
}

export function loadConfig(configPath = getUserConfigPath()) {
  const merged = {
    ...DEFAULT_CONFIG,
    modelTierWeights: { ...DEFAULT_CONFIG.modelTierWeights },
  };
  try {
    if (!fs.existsSync(configPath)) return merged;
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return merged;

    for (const [k, v] of Object.entries(parsed)) {
      if (k === 'modelTierWeights' && v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [mk, mv] of Object.entries(v)) {
          if (typeof mv === 'number' && Number.isFinite(mv) && mv > 0) {
            merged.modelTierWeights[mk.toLowerCase()] = mv;
          }
        }
      } else if (k in DEFAULT_CONFIG) {
        const expectedType = typeof DEFAULT_CONFIG[k];
        if (typeof v === expectedType && (expectedType !== 'number' || Number.isFinite(v))) {
          merged[k] = v;
        }
      }
    }
  } catch {
    // Fail-open: fall back to safe defaults on malformed user config.
  }
  return merged;
}
