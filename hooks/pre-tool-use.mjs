import fs from 'node:fs';
import path from 'node:path';
import { hashCanonicalPath } from '../lib/paths.mjs';

const READ_TOOLS = new Set(['read_file', 'view_file']);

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

export function handlePreToolUse(payload, state, config) {
  if (!config.enabled) return { decision: 'allow' };

  const toolCall = payload?.toolCall || {};
  const toolName = String(toolCall.name || '').toLowerCase();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const payloadCwd = typeof payload?.cwd === 'string' ? payload.cwd : process.cwd();

  // 1. Duplicate Read Blocker
  //    - Checks only reads confirmed successful in PostToolUse
  //    - Scoped to current compaction epoch, recent turn window, ByteOffset, and file mtime/size
  //    - Includes automatic retry escape hatch so the agent never resorts to `cat`
  if (READ_TOOLS.has(toolName)) {
    const rawPath = args.Path ?? args.AbsolutePath ?? args.path ?? args.file_path ?? '';
    if (!rawPath || typeof rawPath !== 'string') return { decision: 'allow' };

    const resolved = resolveToolFilePath(rawPath, payloadCwd);
    const stats = getFileStatsSafe(resolved);
    if (!stats) return { decision: 'allow' };

    const pathHash = hashCanonicalPath(resolved, payloadCwd);
    const reqStart = toLineBound(args.StartLine ?? args.startLine ?? args.start_line, 1);
    const reqEnd = toLineBound(
      args.EndLine ?? args.endLine ?? args.end_line,
      Number.MAX_SAFE_INTEGER
    );
    const reqByteOffset = toByteOffset(args.ByteOffset ?? args.byteOffset ?? args.byte_offset);

    const turnNow = state.turnCount;
    const windowTurns = config.duplicateReadWindowTurns;
    const dupKey = `${pathHash}:${reqStart}:${reqEnd}:${reqByteOffset}:${stats.mtimeMs}:${stats.size}`;

    // Prune stale read records outside current compaction epoch or turn window.
    state.recentReads = state.recentReads.filter(
      (r) => r.epoch === state.epoch && turnNow - r.turn <= windowTurns
    );

    const matchingRead = state.recentReads.find(
      (r) =>
        r.pathHash === pathHash &&
        r.mtimeMs === stats.mtimeMs &&
        r.size === stats.size &&
        (r.byteOffset ?? 0) === reqByteOffset &&
        r.startLine <= reqStart &&
        r.endLine >= reqEnd
    );

    if (matchingRead) {
      const prevDenial = state.deniedReads[dupKey];
      const escapeActive =
        prevDenial &&
        prevDenial.epoch === state.epoch &&
        turnNow - prevDenial.turn <= config.duplicateReadEscapeWindowTurns;

      if (escapeActive) {
        delete state.deniedReads[dupKey];
        matchingRead.turn = turnNow;
        return { decision: 'allow' };
      }

      state.deniedReads[dupKey] = { turn: turnNow, epoch: state.epoch };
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

  // 2. Narrow Read-Only Command Allowlist Overwrite
  if (toolName === 'run_command' && config.commandOverwrite) {
    const cmdKey =
      'CommandLine' in args ? 'CommandLine' : 'command' in args ? 'command' : 'CommandLine';
    const cmdVal = args[cmdKey];
    const rewritten = rewriteReadOnlyCommand(cmdVal);
    if (rewritten && rewritten !== cmdVal) {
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
        return {
          decision: 'ask',
          reason: `[agy-guard] Swarm requests spawning ${workerCount} parallel workers (each consumes shared quota). Confirm to proceed.`,
        };
      }
    }
  }

  return { decision: 'allow' };
}
