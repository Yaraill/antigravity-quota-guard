import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hashCanonicalPath } from '../lib/paths.mjs';

const READ_TOOLS = new Set(['read_file', 'view_file']);
export const SEARCH_TOOLS = new Set(['grep_search', 'find_by_name']);

// Reject any command containing pipes, redirections, chaining, subshells, or newlines.
const SHELL_META_RE = /[|><;&`\r\n$()]/;

/**
 * Narrow, read-only command allowlist for safe PreToolUse overwrite.
 * Never appends `| head` or `| tail` so exit codes and cross-platform shells stay intact.
 */
export function rewriteReadOnlyCommand(cmdLine) {
  if (typeof cmdLine !== 'string') return null;
  const trimmed = cmdLine.trim();
  if (!trimmed || SHELL_META_RE.test(trimmed)) return null;

  if (/^git\s+diff(?:\s+(?:--cached|--staged))?$/.test(trimmed)) {
    return `${trimmed} --stat`;
  }
  if (/^git\s+log$/.test(trimmed)) {
    return 'git log -n 20 --oneline';
  }
  const showMatch = trimmed.match(/^git\s+show\s+([A-Za-z0-9._/~^-]+)$/);
  if (showMatch && !showMatch[1].startsWith('-')) {
    return `git show --stat ${showMatch[1]}`;
  }
  return null;
}

export function resolveToolFilePath(rawPath, payloadCwd) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  return path.isAbsolute(rawPath)
    ? path.normalize(rawPath)
    : path.resolve(payloadCwd || process.cwd(), rawPath);
}

export function getFileStatsSafe(resolvedPath) {
  try {
    const st = fs.statSync(resolvedPath);
    if (!st.isFile()) return null;
    return { mtimeMs: Math.trunc(st.mtimeMs), size: st.size };
  } catch {
    return null;
  }
}

export function toLineBound(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

export function toByteOffset(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

/**
 * Computes a privacy-safe SHA-256 hash for a grep_search / find_by_name call
 * covering tool name, resolved search directory, query/pattern, and filter options.
 */
export function buildSearchHash(toolName, args, payloadCwd) {
  const rawDir =
    args.SearchPath ??
    args.SearchDirectory ??
    args.DirectoryPath ??
    args.Path ??
    args.path ??
    payloadCwd ??
    '';
  const dirHash = rawDir ? hashCanonicalPath(String(rawDir), payloadCwd) : 'cwd';
  const query = String(args.Query ?? args.Pattern ?? args.query ?? args.pattern ?? '');
  if (query.length === 0) return '';
  const includes = Array.isArray(args.Includes)
    ? [...args.Includes].map(String).sort().join(',')
    : String(args.Includes ?? args.Extensions ?? '');
  const flags = [
    Boolean(args.IsRegex),
    Boolean(args.CaseInsensitive),
    Boolean(args.FixedStrings),
    Boolean(args.MatchPerLine),
    String(args.Type ?? ''),
    String(args.MaxDepth ?? ''),
  ].join('|');
  const rawKey = `${toolName}|${dirHash}|${query}|${includes}|${flags}`;
  return crypto.createHash('sha256').update(rawKey).digest('hex').slice(0, 24);
}

function addStat(statsDelta, key, amount = 1) {
  if (!statsDelta || typeof statsDelta !== 'object') return;
  statsDelta[key] = (statsDelta[key] || 0) + amount;
}

function estimateReadTokens(fileSize, reqStart, reqEnd, hasExplicitEnd) {
  const bytes = !hasExplicitEnd
    ? Math.min(fileSize, 46_080)
    : Math.min(fileSize, Math.min(46_080, Math.max(1, reqEnd - reqStart + 1) * 45));
  return Math.max(1, Math.round(bytes / 4));
}

export function handlePreToolUse(payload, state, config, statsDelta = null) {
  if (!config.enabled) return { decision: 'allow' };

  const toolCall = payload?.toolCall || {};
  const toolName = String(toolCall.name || '').toLowerCase();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const payloadCwd = typeof payload?.cwd === 'string' ? payload.cwd : process.cwd();

  if (READ_TOOLS.has(toolName) || SEARCH_TOOLS.has(toolName)) {
    for (const key of ['deniedReads', 'deniedSearches']) {
      if (!state[key] || typeof state[key] !== 'object' || Array.isArray(state[key])) {
        state[key] = {};
      }
      const denied = state[key];
      for (const [id, entry] of Object.entries(denied)) {
        if (!entry || entry.epoch !== state.epoch ||
            state.turnCount - entry.turn > config.duplicateReadEscapeWindowTurns) {
          delete denied[id];
        }
      }
    }
  }

  // 1. Duplicate Read Blocker
  //    - Checks only reads confirmed successful in PostToolUse
  //    - Scoped to current compaction epoch, recent turn window, ByteOffset, and file mtime/size
  //    - Respects potentially truncated reads so continuation slices are never falsely blocked
  //    - Includes automatic retry escape hatch so the agent never resorts to `cat`
  if (READ_TOOLS.has(toolName)) {
    const rawPath = args.Path ?? args.AbsolutePath ?? args.path ?? args.file_path ?? '';
    if (!rawPath || typeof rawPath !== 'string') return { decision: 'allow' };

    const resolved = resolveToolFilePath(rawPath, payloadCwd);
    const stats = getFileStatsSafe(resolved);
    if (!stats) return { decision: 'allow' };

    const pathHash = hashCanonicalPath(resolved, payloadCwd);
    const reqStart = toLineBound(args.StartLine ?? args.startLine ?? args.start_line, 1);
    const rawEndArg = args.EndLine ?? args.endLine ?? args.end_line;
    const hasExplicitEnd =
      rawEndArg !== undefined &&
      rawEndArg !== null &&
      Number.isFinite(Number(rawEndArg)) &&
      Number(rawEndArg) > 0;
    const reqEnd = hasExplicitEnd
      ? toLineBound(rawEndArg, Number.MAX_SAFE_INTEGER)
      : Number.MAX_SAFE_INTEGER;
    const reqByteOffset = toByteOffset(args.ByteOffset ?? args.byteOffset ?? args.byte_offset);

    const turnNow = state.turnCount;
    const windowTurns = config.duplicateReadWindowTurns;
    const dupKey = `${pathHash}:${reqStart}:${hasExplicitEnd ? reqEnd : 'EOF'}:${reqByteOffset}:${stats.mtimeMs}:${stats.size}`;

    // Prune stale read records outside current compaction epoch or turn window.
    state.recentReads = state.recentReads.filter(
      (r) => r.epoch === state.epoch && turnNow - r.turn <= windowTurns
    );

    const matchingRead = state.recentReads.find((r) => {
      if (
        r.pathHash !== pathHash ||
        r.mtimeMs !== stats.mtimeMs ||
        r.size !== stats.size ||
        (r.byteOffset ?? 0) !== reqByteOffset
      ) {
        return false;
      }
      if (r.truncated || r.endLine === null) {
        if (r.endLine === null) {
          return !hasExplicitEnd && r.startLine === reqStart;
        }
        return hasExplicitEnd && r.startLine === reqStart && r.endLine === reqEnd;
      }
      return r.startLine <= reqStart && r.endLine >= reqEnd;
    });

    if (matchingRead) {
      const estTokens = estimateReadTokens(stats.size, reqStart, reqEnd, hasExplicitEnd);
      if (config.observeOnly) {
        addStat(statsDelta, 'observeOnlyEvents', 1);
        addStat(statsDelta, 'duplicateReadsObserved', 1);
        addStat(statsDelta, 'estObservedReadTokens', estTokens);
        return { decision: 'allow' };
      }

      const prevDenial = state.deniedReads[dupKey];
      const escapeActive =
        prevDenial &&
        prevDenial.epoch === state.epoch &&
        turnNow - prevDenial.turn <= config.duplicateReadEscapeWindowTurns;

      if (escapeActive) {
        delete state.deniedReads[dupKey];
        matchingRead.turn = turnNow;
        addStat(statsDelta, 'duplicateReadOverrides', 1);
        return { decision: 'allow' };
      }

      state.deniedReads[dupKey] = { turn: turnNow, epoch: state.epoch };
      addStat(statsDelta, 'duplicateReadsBlocked', 1);
      addStat(statsDelta, 'estSavedReadTokens', estTokens);
      const turnsAgo = Math.max(0, turnNow - matchingRead.turn);
      return {
        decision: 'deny',
        reason:
          `[agy-guard] Duplicate read skipped: this exact file slice was already read ` +
          `${turnsAgo === 0 ? 'this turn' : `${turnsAgo} turn(s) ago`} and the file has not changed. ` +
          `Reuse the content already in context, or repeat the same read_file call once to override.`,
      };
    }

    return { decision: 'allow' };
  }

  // 1b. Observe-First Duplicate Search Guard (grep_search / find_by_name)
  //     - Matches only confirmed PostToolUse searches in the same epoch with no intervening file edits
  //     - Defaults to observeOnly: true (measures duplicate searches without blocking)
  //     - Opt-in blocking supports the same single-retry escape hatch
  if (SEARCH_TOOLS.has(toolName) && config.searchGuard?.enabled) {
    const searchHash = buildSearchHash(toolName, args, payloadCwd);
    if (!searchHash) return { decision: 'allow' };

    const turnNow = state.turnCount;
    const windowTurns = config.searchGuard.windowTurns ?? 8;
    state.recentSearches = (state.recentSearches || []).filter(
      (s) =>
        s.epoch === state.epoch &&
        s.lastEditTurn === state.lastCodeEditTurn &&
        turnNow - s.turn <= windowTurns
    );

    const matchingSearch = state.recentSearches.find((s) => s.searchHash === searchHash);
    if (matchingSearch) {
      const observeMode = Boolean(config.observeOnly || config.searchGuard.observeOnly);
      if (observeMode) {
        if (config.observeOnly) addStat(statsDelta, 'observeOnlyEvents', 1);
        addStat(statsDelta, 'duplicateSearchesObserved', 1);
        return { decision: 'allow' };
      }

      const prevDenial = state.deniedSearches[searchHash];
      const escapeActive =
        prevDenial &&
        prevDenial.epoch === state.epoch &&
        turnNow - prevDenial.turn <= config.duplicateReadEscapeWindowTurns;

      if (escapeActive) {
        delete state.deniedSearches[searchHash];
        matchingSearch.turn = turnNow;
        addStat(statsDelta, 'duplicateSearchOverrides', 1);
        return { decision: 'allow' };
      }

      state.deniedSearches[searchHash] = { turn: turnNow, epoch: state.epoch };
      addStat(statsDelta, 'duplicateSearchesBlocked', 1);
      const turnsAgo = Math.max(0, turnNow - matchingSearch.turn);
      return {
        decision: 'deny',
        reason:
          `[agy-guard] Duplicate ${toolName} skipped: this exact search ran ` +
          `${turnsAgo === 0 ? 'this turn' : `${turnsAgo} turn(s) ago`} with no file edits since. ` +
          `Reuse the prior search results, or repeat the same call once to override.`,
      };
    }

    return { decision: 'allow' };
  }

  // 2. Narrow Read-Only Command Allowlist Overwrite (opt-in via commandOverwrite: true)
  if (toolName === 'run_command' && config.commandOverwrite) {
    const cmdKey =
      'CommandLine' in args ? 'CommandLine' : 'command' in args ? 'command' : 'CommandLine';
    const cmdVal = args[cmdKey];
    const rewritten = rewriteReadOnlyCommand(cmdVal);
    if (rewritten && rewritten !== cmdVal) {
      if (config.observeOnly) {
        addStat(statsDelta, 'observeOnlyEvents', 1);
        addStat(statsDelta, 'commandOverwritesObserved', 1);
        return { decision: 'allow' };
      }
      addStat(statsDelta, 'commandOverwritesApplied', 1);
      return {
        decision: 'allow',
        overwrite: { [cmdKey]: rewritten },
      };
    }
    return { decision: 'allow' };
  }

  // 3. Swarm Multi-Worker Cost Gate
  if (toolName === 'swarm' && config.swarmGuard) {
    const action = String(args.action || '').toLowerCase();
    if (action === 'add') {
      const workerCount = Array.isArray(args.tasks)
        ? args.tasks.length
        : Math.max(1, Number(args.n) || 1);
      if (workerCount >= config.swarmAskMinWorkers) {
        if (config.observeOnly) {
          addStat(statsDelta, 'observeOnlyEvents', 1);
          addStat(statsDelta, 'swarmGatesObserved', 1);
          return { decision: 'allow' };
        }
        addStat(statsDelta, 'swarmGatesPrompted', 1);
        return {
          decision: 'ask',
          reason: `[agy-guard] Swarm requests spawning ${workerCount} parallel workers (each consumes shared quota). Confirm to proceed.`,
        };
      }
    }
  }

  return { decision: 'allow' };
}
