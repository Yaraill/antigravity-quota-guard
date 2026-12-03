import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  observeOnly: false,
  mode: 'balanced',
  contextWarnTokens: 100_000,
  contextWarnStepTokens: 50_000,
  sessionWarnUncachedTokens: 500_000,
  swapWarnUncachedTokens: 60_000,
  swapWarnMaxCacheHitPct: 35,
  duplicateReadWindowTurns: 12,
  duplicateReadEscapeWindowTurns: 3,
  commandOverwrite: false, // opt-in by default so standard git diff output is never altered unexpectedly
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

export const CONFIG_PROFILES = Object.freeze({
  observe: Object.freeze({
    enabled: true,
    observeOnly: true,
    mode: 'observe',
    contextWarnTokens: 100_000,
    contextWarnStepTokens: 50_000,
    sessionWarnUncachedTokens: 500_000,
    swapWarnUncachedTokens: 60_000,
    swapWarnMaxCacheHitPct: 35,
    duplicateReadWindowTurns: 12,
    duplicateReadEscapeWindowTurns: 3,
    commandOverwrite: false,
    swarmGuard: true,
    swarmAskMinWorkers: 2,
    loopWarnThreshold: 3,
    hardLoopLimit: 0,
  }),
  balanced: Object.freeze({
    enabled: true,
    observeOnly: false,
    mode: 'balanced',
    contextWarnTokens: 100_000,
    contextWarnStepTokens: 50_000,
    sessionWarnUncachedTokens: 500_000,
    swapWarnUncachedTokens: 60_000,
    swapWarnMaxCacheHitPct: 35,
    duplicateReadWindowTurns: 12,
    duplicateReadEscapeWindowTurns: 3,
    commandOverwrite: false,
    swarmGuard: true,
    swarmAskMinWorkers: 2,
    loopWarnThreshold: 3,
    hardLoopLimit: 0,
  }),
  saver: Object.freeze({
    enabled: true,
    observeOnly: false,
    mode: 'saver',
    contextWarnTokens: 60_000,
    contextWarnStepTokens: 30_000,
    sessionWarnUncachedTokens: 300_000,
    swapWarnUncachedTokens: 40_000,
    swapWarnMaxCacheHitPct: 45,
    duplicateReadWindowTurns: 16,
    duplicateReadEscapeWindowTurns: 3,
    commandOverwrite: true,
    swarmGuard: true,
    swarmAskMinWorkers: 2,
    loopWarnThreshold: 3,
    hardLoopLimit: 5,
  }),
  performance: Object.freeze({
    enabled: true,
    observeOnly: false,
    mode: 'performance',
    contextWarnTokens: 200_000,
    contextWarnStepTokens: 100_000,
    sessionWarnUncachedTokens: 1_000_000,
    swapWarnUncachedTokens: 100_000,
    swapWarnMaxCacheHitPct: 25,
    duplicateReadWindowTurns: 8,
    duplicateReadEscapeWindowTurns: 2,
    commandOverwrite: false,
    swarmGuard: true,
    swarmAskMinWorkers: 4,
    loopWarnThreshold: 4,
    hardLoopLimit: 0,
  }),
});

const VALID_MODES = new Set(['observe', 'balanced', 'saver', 'performance', 'custom']);
const BOOLEAN_KEYS = new Set(['enabled', 'observeOnly', 'commandOverwrite', 'swarmGuard']);

const NUMERIC_RULES = Object.freeze({
  contextWarnTokens: { integer: true, min: 1000, allowZero: false, desc: 'integer >= 1000' },
  contextWarnStepTokens: { integer: true, min: 1000, allowZero: false, desc: 'integer >= 1000' },
  sessionWarnUncachedTokens: {
    integer: true,
    min: 1000,
    allowZero: true,
    desc: '0 (off) or integer >= 1000',
  },
  swapWarnUncachedTokens: { integer: true, min: 1000, allowZero: false, desc: 'integer >= 1000' },
  swapWarnMaxCacheHitPct: {
    integer: false,
    min: 0,
    max: 100,
    allowZero: true,
    desc: 'number between 0 and 100',
  },
  duplicateReadWindowTurns: { integer: true, min: 1, allowZero: false, desc: 'integer >= 1' },
  duplicateReadEscapeWindowTurns: { integer: true, min: 1, allowZero: false, desc: 'integer >= 1' },
  swarmAskMinWorkers: { integer: true, min: 1, allowZero: false, desc: 'integer >= 1' },
  loopWarnThreshold: { integer: true, min: 2, allowZero: false, desc: 'integer >= 2' },
  hardLoopLimit: { integer: true, min: 2, allowZero: true, desc: '0 (off) or integer >= 2' },
});

export function getUserConfigPath(homeDir = os.homedir()) {
  return path.join(homeDir, '.gemini', 'config', 'agy-guard.json');
}

/**
 * Walks upward from `cwd` looking for `.agy-guard.json` (stopping at `.git` or FS root).
 */
export function findWorkspaceConfigPath(cwd, homeDir = os.homedir()) {
  if (!cwd || typeof cwd !== 'string') return null;
  const userCfg = path.resolve(getUserConfigPath(homeDir));
  let dir;
  try {
    dir = path.resolve(cwd);
  } catch {
    return null;
  }

  for (let depth = 0; depth < 20; depth++) {
    const candidate = path.join(dir, '.agy-guard.json');
    if (path.resolve(candidate) !== userCfg && fs.existsSync(candidate)) {
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // ignore
      }
    }
    if (fs.existsSync(path.join(dir, '.git'))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function validateAndMergeConfig(target, parsed, sourceLabel, warnings) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    warnings.push(`${sourceLabel}: expected JSON object; ignored.`);
    return;
  }

  for (const [k, v] of Object.entries(parsed)) {
    if (k === 'modelTierWeights') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) {
        warnings.push(`${sourceLabel}: "modelTierWeights" must be an object; ignored.`);
        continue;
      }
      for (const [mk, mv] of Object.entries(v)) {
        if (typeof mv === 'number' && Number.isFinite(mv) && mv > 0 && mv <= 100) {
          target.modelTierWeights[mk.toLowerCase()] = mv;
        } else {
          warnings.push(
            `${sourceLabel}: invalid modelTierWeights["${mk}"] (${JSON.stringify(mv)}); expected number in (0, 100].`
          );
        }
      }
      continue;
    }

    if (k === 'mode') {
      if (typeof v === 'string' && VALID_MODES.has(v)) {
        target.mode = v;
      } else {
        warnings.push(
          `${sourceLabel}: invalid "mode" (${JSON.stringify(v)}); expected observe|balanced|saver|performance|custom.`
        );
      }
      continue;
    }

    if (BOOLEAN_KEYS.has(k)) {
      if (typeof v === 'boolean') {
        target[k] = v;
      } else {
        warnings.push(`${sourceLabel}: "${k}" must be a boolean; kept ${target[k]}.`);
      }
      continue;
    }

    if (k in NUMERIC_RULES) {
      const rule = NUMERIC_RULES[k];
      const isNum = typeof v === 'number' && Number.isFinite(v);
      const passesInt = !rule.integer || Number.isInteger(v);
      const passesZero = rule.allowZero && v === 0;
      const passesMin = v >= rule.min;
      const passesMax = rule.max === undefined || v <= rule.max;

      if (isNum && passesInt && (passesZero || (passesMin && passesMax))) {
        target[k] = v;
      } else {
        warnings.push(
          `${sourceLabel}: invalid "${k}" (${JSON.stringify(v)}); expected ${rule.desc}, kept ${target[k]}.`
        );
      }
    }
  }

  if (target.hardLoopLimit > 0 && target.hardLoopLimit < target.loopWarnThreshold) {
    warnings.push(
      `${sourceLabel}: hardLoopLimit (${target.hardLoopLimit}) < loopWarnThreshold (${target.loopWarnThreshold}); resetting hardLoopLimit to ${DEFAULT_CONFIG.hardLoopLimit}.`
    );
    target.hardLoopLimit = DEFAULT_CONFIG.hardLoopLimit;
  }
}

function readAndMergeFile(target, filePath, label, warnings) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    validateAndMergeConfig(target, parsed, label, warnings);
    return true;
  } catch (err) {
    warnings.push(`${label}: failed to parse JSON (${err?.message || 'invalid JSON'}); using safe values.`);
    return false;
  }
}

export function loadConfigWithDiagnostics({
  configPath = getUserConfigPath(),
  cwd = null,
  homeDir = os.homedir(),
} = {}) {
  const merged = {
    ...DEFAULT_CONFIG,
    modelTierWeights: { ...DEFAULT_CONFIG.modelTierWeights },
  };
  const warnings = [];

  const userConfigExists = readAndMergeFile(merged, configPath, configPath, warnings);
  const workspaceConfigPath = cwd ? findWorkspaceConfigPath(cwd, homeDir) : null;
  if (workspaceConfigPath) {
    readAndMergeFile(merged, workspaceConfigPath, workspaceConfigPath, warnings);
  }

  return {
    config: merged,
    warnings,
    userConfigPath: configPath,
    userConfigExists,
    workspaceConfigPath,
  };
}

export function loadConfig(arg) {
  let opts = {};
  if (typeof arg === 'string') {
    opts = { configPath: arg };
  } else if (arg && typeof arg === 'object') {
    opts = arg;
  }

  const { config, warnings } = loadConfigWithDiagnostics(opts);
  if (typeof opts.onWarning === 'function' && warnings.length > 0) {
    for (const w of warnings) opts.onWarning(w);
  }
  return config;
}

export function applyConfigProfile(profileName, { targetPath = getUserConfigPath() } = {}) {
  if (!Object.prototype.hasOwnProperty.call(CONFIG_PROFILES, profileName)) {
    throw new Error(
      `Unknown profile "${profileName}". Expected one of: ${Object.keys(CONFIG_PROFILES).join(', ')}.`
    );
  }

  const preset = CONFIG_PROFILES[profileName];
  const warnings = [];
  const base = {
    ...DEFAULT_CONFIG,
    modelTierWeights: { ...DEFAULT_CONFIG.modelTierWeights },
  };

  if (fs.existsSync(targetPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        // Preserve valid custom modelTierWeights (and any other valid base settings if desired)
        validateAndMergeConfig(
          base,
          { modelTierWeights: existing.modelTierWeights ?? DEFAULT_CONFIG.modelTierWeights },
          targetPath,
          warnings
        );
      }
    } catch {
      // ignore invalid prior file when overwriting with clean profile
    }
  }

  const nextConfig = {
    ...base,
    ...preset,
    modelTierWeights: { ...base.modelTierWeights },
  };

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, JSON.stringify(nextConfig, null, 2) + '\n', 'utf8');
  return { targetPath, config: nextConfig, warnings };
}
