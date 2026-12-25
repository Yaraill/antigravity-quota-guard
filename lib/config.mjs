import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CONFIG_VERSION = 1;

export const DEFAULT_CONFIG = Object.freeze({
  configVersion: CONFIG_VERSION,
  enabled: true,
  observeOnly: false,
  mode: 'balanced',
  contextWarnTokens: 100_000,
  contextWarnStepTokens: 50_000,
  sessionWarnUncachedTokens: 500_000,
  dailyUncachedBudgetTokens: 0, // 0 = disabled (opt-in local token budget, NOT official quota)
  weeklyUncachedBudgetTokens: 0, // 0 = disabled (opt-in local token budget, NOT official quota)
  idleColdCacheWarnMinutes: 20, // 0 = disabled; warn on likely cold KV cache after long idle gap
  swapWarnUncachedTokens: 60_000,
  swapWarnMaxCacheHitPct: 35,
  duplicateReadWindowTurns: 12,
  duplicateReadEscapeWindowTurns: 3,
  commandOverwrite: false, // opt-in by default so standard git diff output is never altered unexpectedly
  swarmGuard: true,
  swarmAskMinWorkers: 2,
  loopWarnThreshold: 3,
  hardLoopLimit: 0, // 0 = disabled (warn-only by default)
  searchGuard: Object.freeze({
    enabled: true,
    observeOnly: true, // observe-first by default: measures duplicate grep/find calls without blocking
    windowTurns: 8,
  }),
  trustedWorkspaces: Object.freeze([]),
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
    idleColdCacheWarnMinutes: 20,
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
    idleColdCacheWarnMinutes: 20,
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
    idleColdCacheWarnMinutes: 15,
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
    idleColdCacheWarnMinutes: 30,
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
  configVersion: { integer: true, min: 1, max: CONFIG_VERSION, allowZero: false, desc: `integer 1..${CONFIG_VERSION}` },
  contextWarnTokens: { integer: true, min: 1000, allowZero: false, desc: 'integer >= 1000' },
  contextWarnStepTokens: { integer: true, min: 1000, allowZero: false, desc: 'integer >= 1000' },
  sessionWarnUncachedTokens: {
    integer: true,
    min: 1000,
    allowZero: true,
    desc: '0 (off) or integer >= 1000',
  },
  dailyUncachedBudgetTokens: {
    integer: true,
    min: 10_000,
    allowZero: true,
    desc: '0 (off) or integer >= 10000',
  },
  weeklyUncachedBudgetTokens: {
    integer: true,
    min: 10_000,
    allowZero: true,
    desc: '0 (off) or integer >= 10000',
  },
  idleColdCacheWarnMinutes: {
    integer: true,
    min: 1,
    allowZero: true,
    desc: '0 (off) or integer >= 1',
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

function normalizeDirKey(dirPath) {
  try {
    const resolved = path.resolve(String(dirPath || '')).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch {
    return '';
  }
}

export function isWorkspaceTrusted(workspaceConfigPath, trustedWorkspaces = []) {
  if (!workspaceConfigPath || !Array.isArray(trustedWorkspaces) || trustedWorkspaces.length === 0) {
    return false;
  }
  const wsDir = normalizeDirKey(path.dirname(workspaceConfigPath));
  if (!wsDir) return false;
  const sep = path.sep;
  for (const entry of trustedWorkspaces) {
    const trustedDir = normalizeDirKey(entry);
    if (!trustedDir) continue;
    if (wsDir === trustedDir || wsDir.startsWith(trustedDir + sep)) {
      return true;
    }
  }
  return false;
}

function validateAndMergeConfig(
  target,
  parsed,
  sourceLabel,
  warnings,
  { isWorkspace = false, workspaceTrusted = true, globalSnapshot = null } = {}
) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    warnings.push(`${sourceLabel}: expected JSON object; ignored.`);
    return;
  }

  // Evaluate effective observeOnly before enforcing untrusted workspace safety boundaries
  // so observe-only workspace configs (e.g. testing commandOverwrite detections safely) stay allowed
  // when global config already enables observeOnly.
  const pendingObserveOnly =
    isWorkspace && !workspaceTrusted && globalSnapshot
      ? globalSnapshot.observeOnly && parsed.observeOnly !== false
      : typeof parsed.observeOnly === 'boolean'
        ? parsed.observeOnly
        : target.observeOnly;

  for (const [k, v] of Object.entries(parsed)) {
    if (k === 'trustedWorkspaces') {
      if (isWorkspace) {
        warnings.push(
          `${sourceLabel}: "trustedWorkspaces" cannot be set from a workspace .agy-guard.json; ignored.`
        );
        continue;
      }
      if (!Array.isArray(v)) {
        warnings.push(`${sourceLabel}: "trustedWorkspaces" must be an array of directory paths; ignored.`);
        continue;
      }
      const cleanPaths = [];
      for (const entry of v) {
        if (typeof entry === 'string' && entry.trim()) {
          cleanPaths.push(entry.trim());
        } else {
          warnings.push(`${sourceLabel}: invalid trustedWorkspaces entry (${JSON.stringify(entry)}); skipped.`);
        }
      }
      target.trustedWorkspaces = cleanPaths;
      continue;
    }

    if (k === 'searchGuard') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) {
        warnings.push(`${sourceLabel}: "searchGuard" must be an object; ignored.`);
        continue;
      }
      if ('enabled' in v) {
        if (typeof v.enabled === 'boolean') {
          if (
            isWorkspace &&
            !workspaceTrusted &&
            globalSnapshot?.searchGuard?.enabled === true &&
            v.enabled === false
          ) {
            warnings.push(
              `${sourceLabel}: untrusted workspace cannot disable "searchGuard.enabled"; add workspace to trustedWorkspaces in global config to allow.`
            );
          } else {
            target.searchGuard.enabled = v.enabled;
          }
        } else {
          warnings.push(`${sourceLabel}: "searchGuard.enabled" must be a boolean; kept ${target.searchGuard.enabled}.`);
        }
      }
      if ('observeOnly' in v) {
        if (typeof v.observeOnly === 'boolean') {
          if (
            isWorkspace &&
            !workspaceTrusted &&
            globalSnapshot?.searchGuard?.observeOnly === true &&
            v.observeOnly === false
          ) {
            warnings.push(
              `${sourceLabel}: untrusted workspace cannot force "searchGuard.observeOnly=false"; add workspace to trustedWorkspaces in global config to allow.`
            );
          } else {
            target.searchGuard.observeOnly = v.observeOnly;
          }
        } else {
          warnings.push(
            `${sourceLabel}: "searchGuard.observeOnly" must be a boolean; kept ${target.searchGuard.observeOnly}.`
          );
        }
      }
      if ('windowTurns' in v) {
        if (typeof v.windowTurns === 'number' && Number.isInteger(v.windowTurns) && v.windowTurns >= 1) {
          target.searchGuard.windowTurns = v.windowTurns;
        } else {
          warnings.push(
            `${sourceLabel}: invalid "searchGuard.windowTurns" (${JSON.stringify(v.windowTurns)}); expected integer >= 1, kept ${target.searchGuard.windowTurns}.`
          );
        }
      }
      continue;
    }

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
        if (isWorkspace && !workspaceTrusted && globalSnapshot) {
          if (k === 'enabled' && globalSnapshot.enabled === true && v === false) {
            warnings.push(
              `${sourceLabel}: untrusted workspace cannot disable guard ("enabled": false); add workspace to trustedWorkspaces in global config to allow.`
            );
            continue;
          }
          if (k === 'observeOnly' && globalSnapshot.observeOnly === false && v === true) {
            warnings.push(
              `${sourceLabel}: untrusted workspace cannot force "observeOnly": true; add workspace to trustedWorkspaces in global config to allow.`
            );
            continue;
          }
          if (k === 'swarmGuard' && globalSnapshot.swarmGuard === true && v === false) {
            warnings.push(
              `${sourceLabel}: untrusted workspace cannot disable "swarmGuard"; add workspace to trustedWorkspaces in global config to allow.`
            );
            continue;
          }
          if (
            k === 'commandOverwrite' &&
            globalSnapshot.commandOverwrite === false &&
            v === true &&
            !pendingObserveOnly
          ) {
            warnings.push(
              `${sourceLabel}: untrusted workspace cannot enable active "commandOverwrite"; add workspace to trustedWorkspaces in global config to allow.`
            );
            continue;
          }
        }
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
        if (isWorkspace && !workspaceTrusted && globalSnapshot) {
          if (k === 'swarmAskMinWorkers' && v > globalSnapshot.swarmAskMinWorkers) {
            warnings.push(
              `${sourceLabel}: untrusted workspace cannot raise "swarmAskMinWorkers" above global limit (${globalSnapshot.swarmAskMinWorkers}); add workspace to trustedWorkspaces in global config to allow.`
            );
            continue;
          }
          if (k === 'hardLoopLimit') {
            if (globalSnapshot.hardLoopLimit === 0 && v > 0 && !pendingObserveOnly) {
              warnings.push(
                `${sourceLabel}: untrusted workspace cannot enable active "hardLoopLimit"; add workspace to trustedWorkspaces in global config to allow.`
              );
              continue;
            }
            if (globalSnapshot.hardLoopLimit > 0 && (v === 0 || v > globalSnapshot.hardLoopLimit)) {
              warnings.push(
                `${sourceLabel}: untrusted workspace cannot disable or raise "hardLoopLimit" above global limit (${globalSnapshot.hardLoopLimit}); add workspace to trustedWorkspaces in global config to allow.`
              );
              continue;
            }
          }
        }
        target[k] = v;
      } else {
        warnings.push(
          `${sourceLabel}: invalid "${k}" (${JSON.stringify(v)}); expected ${rule.desc}, kept ${target[k]}.`
        );
      }
    }
  }

  if (target.hardLoopLimit > 0 && target.hardLoopLimit < target.loopWarnThreshold) {
    const fallbackLimit =
      isWorkspace && !workspaceTrusted && globalSnapshot?.hardLoopLimit > 0
        ? globalSnapshot.hardLoopLimit
        : DEFAULT_CONFIG.hardLoopLimit;
    warnings.push(
      `${sourceLabel}: hardLoopLimit (${target.hardLoopLimit}) < loopWarnThreshold (${target.loopWarnThreshold}); resetting hardLoopLimit to ${fallbackLimit}.`
    );
    target.hardLoopLimit = fallbackLimit;
    if (target.hardLoopLimit > 0 && target.hardLoopLimit < target.loopWarnThreshold) {
      target.loopWarnThreshold = target.hardLoopLimit;
    }
  }
}

function readAndMergeFile(target, filePath, label, warnings, opts = {}) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    validateAndMergeConfig(target, parsed, label, warnings, opts);
    return true;
  } catch (err) {
    warnings.push(`${label}: failed to parse JSON (${err?.message || 'invalid JSON'}); using safe values.`);
    return false;
  }
}

function createMutableDefaults() {
  return {
    ...DEFAULT_CONFIG,
    searchGuard: { ...DEFAULT_CONFIG.searchGuard },
    trustedWorkspaces: [...DEFAULT_CONFIG.trustedWorkspaces],
    modelTierWeights: { ...DEFAULT_CONFIG.modelTierWeights },
  };
}

export function loadConfigWithDiagnostics({
  configPath = getUserConfigPath(),
  cwd = null,
  homeDir = os.homedir(),
} = {}) {
  const merged = createMutableDefaults();
  const warnings = [];

  const userConfigExists = readAndMergeFile(merged, configPath, configPath, warnings, {
    isWorkspace: false,
  });
  const globalSnapshot = {
    enabled: merged.enabled,
    observeOnly: merged.observeOnly,
    swarmGuard: merged.swarmGuard,
    swarmAskMinWorkers: merged.swarmAskMinWorkers,
    commandOverwrite: merged.commandOverwrite,
    hardLoopLimit: merged.hardLoopLimit,
    searchGuard: { ...merged.searchGuard },
  };

  const workspaceConfigPath = cwd ? findWorkspaceConfigPath(cwd, homeDir) : null;
  let workspaceTrusted = false;
  if (workspaceConfigPath) {
    workspaceTrusted = isWorkspaceTrusted(workspaceConfigPath, merged.trustedWorkspaces);
    readAndMergeFile(merged, workspaceConfigPath, workspaceConfigPath, warnings, {
      isWorkspace: true,
      workspaceTrusted,
      globalSnapshot,
    });
  }

  return {
    config: merged,
    warnings,
    userConfigPath: configPath,
    userConfigExists,
    workspaceConfigPath,
    workspaceTrusted,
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
  const base = createMutableDefaults();

  if (fs.existsSync(targetPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        // Preserve valid user-level settings that profiles should not wipe out.
        validateAndMergeConfig(
          base,
          {
            modelTierWeights: existing.modelTierWeights ?? DEFAULT_CONFIG.modelTierWeights,
            dailyUncachedBudgetTokens:
              existing.dailyUncachedBudgetTokens ?? DEFAULT_CONFIG.dailyUncachedBudgetTokens,
            weeklyUncachedBudgetTokens:
              existing.weeklyUncachedBudgetTokens ?? DEFAULT_CONFIG.weeklyUncachedBudgetTokens,
            searchGuard: existing.searchGuard ?? DEFAULT_CONFIG.searchGuard,
            trustedWorkspaces: existing.trustedWorkspaces ?? DEFAULT_CONFIG.trustedWorkspaces,
          },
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
    configVersion: CONFIG_VERSION,
    searchGuard: { ...base.searchGuard },
    trustedWorkspaces: [...base.trustedWorkspaces],
    modelTierWeights: { ...base.modelTierWeights },
  };

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, JSON.stringify(nextConfig, null, 2) + '\n', 'utf8');
  return { targetPath, config: nextConfig, warnings };
}
