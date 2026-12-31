import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_RECENT_ERRORS } from '../lib/config.mjs';
import { hashCanonicalPath } from '../lib/paths.mjs';
import {
  buildSearchHash,
  getFileStatsSafe,
  resolveToolFilePath,
  SEARCH_TOOLS,
  toByteOffset,
  toLineBound,
} from './pre-tool-use.mjs';

export const READ_MAX_BYTES = 46_080;
export const READ_MAX_LINES = 800;

const READ_TOOLS = new Set(['read_file', 'view_file']);

const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);

/**
 * Produces a secret-free label for loop warnings (never stores command arguments,
 * environment variables, URLs, tokens, or file paths).
 */
export function safeCommandLabel(toolName, args) {
  if (toolName !== 'run_command') return toolName;
  const raw = String(args?.CommandLine ?? args?.command ?? '').trim();
  if (!raw) return 'run_command';
  // Consume complete shell words only. Never guess past an unterminated quote.
  const word = /\s*((?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+)(?=\s|$)/y;
  let wrapper = '';
  let match;
  while ((match = word.exec(raw))) {
    const token = match[1].replace(/^["']|["']$/g, '');
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
    if (wrapper && token.startsWith('-')) {
      if (/^(?:-u|--unset|--user|-g|--group|-C|--chdir|-o|--output|-f|--format|-p|--prompt)$/.test(token)
          && !(wrapper === 'time' && token === '-p')) {
        if (!word.exec(raw)) break;
      }
      continue;
    }
    if (token.includes('=')) break;
    const base = path.win32.basename(token);
    if (/^(env|cross-env|sudo|nohup|time)$/.test(base)) {
      wrapper = base;
      continue;
    }
    if (!/^[A-Za-z0-9._-]+$/.test(base)) break;
    return `run_command (${base.slice(0, 32)})`;
  }
  return 'run_command';
}

/**
 * Normalizes noisy error messages (line/col numbers, hex addresses, timestamps)
 * into a hash signature without persisting raw command text.
 */
export function normalizeErrorSignature(toolName, args, errorText) {
  const cmd =
    toolName === 'run_command'
      ? String(args?.CommandLine ?? args?.command ?? '').trim().slice(0, 120)
      : '';
  const cleanedErr = String(errorText || '')
    .toLowerCase()
    .replace(/0x[0-9a-f]+/g, '0xHEX')
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, 'TS')
    .replace(/:\d+:\d+/g, ':L:C')
    .replace(/\bline\s+\d+/g, 'line N')
    .replace(/\b\d+ms\b/g, 'Nms')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);

  const rawKey = `${toolName}|${cmd}|${cleanedErr}`;
  return crypto.createHash('sha256').update(rawKey).digest('hex').slice(0, 16);
}

/**
 * Checks whether a read_file / view_file call may have been truncated by
 * Antigravity's per-read caps (800 lines or 46,080 bytes).
 */
export function isReadPotentiallyTruncated(
  resolvedPath,
  stats,
  startLine,
  endLine,
  hasExplicitEnd
) {
  try {
    if (!stats || stats.size > READ_MAX_BYTES) return true;
    if (hasExplicitEnd) {
      return endLine - startLine + 1 > READ_MAX_LINES;
    }
    const content = fs.readFileSync(resolvedPath, 'utf8');
    const lineCount = content.length === 0 ? 0 : content.split('\n').length;
    return lineCount - startLine + 1 > READ_MAX_LINES;
  } catch {
    return true;
  }
}

export function handlePostToolUse(payload, state, config) {
  if (!config.enabled) return {};

  const toolCall = payload?.toolCall || {};
  const toolName = String(toolCall.name || '').toLowerCase();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const errorText = typeof payload?.error === 'string' ? payload.error.trim() : '';
  const payloadCwd = typeof payload?.cwd === 'string' ? payload.cwd : process.cwd();

  // 1. Record ONLY confirmed-successful reads (with ByteOffset & hashed path).
  if (READ_TOOLS.has(toolName) && !errorText) {
    const rawPath = args.Path ?? args.AbsolutePath ?? args.path ?? args.file_path ?? '';
    if (rawPath && typeof rawPath === 'string') {
      const resolved = resolveToolFilePath(rawPath, payloadCwd);
      const stats = getFileStatsSafe(resolved);
      if (stats) {
        const pathHash = hashCanonicalPath(resolved, payloadCwd);
        const startLine = toLineBound(args.StartLine ?? args.startLine ?? args.start_line, 1);
        const rawEndArg = args.EndLine ?? args.endLine ?? args.end_line;
        const hasExplicitEnd =
          rawEndArg !== undefined &&
          rawEndArg !== null &&
          Number.isFinite(Number(rawEndArg)) &&
          Number(rawEndArg) > 0;
        const parsedEnd = hasExplicitEnd
          ? toLineBound(rawEndArg, Number.MAX_SAFE_INTEGER)
          : Number.MAX_SAFE_INTEGER;
        const truncated = isReadPotentiallyTruncated(
          resolved,
          stats,
          startLine,
          parsedEnd,
          hasExplicitEnd
        );
        // Never persist MAX_SAFE_INTEGER for unbounded reads that may have been truncated.
        const storedEndLine = truncated && !hasExplicitEnd ? null : parsedEnd;
        const byteOffset = toByteOffset(args.ByteOffset ?? args.byteOffset ?? args.byte_offset);

        // Update existing identical entry or push new bounded entry.
        const existing = state.recentReads.find(
          (r) =>
            r.epoch === state.epoch &&
            r.pathHash === pathHash &&
            r.startLine === startLine &&
            r.endLine === storedEndLine &&
            Boolean(r.truncated) === truncated &&
            (r.byteOffset ?? 0) === byteOffset &&
            r.mtimeMs === stats.mtimeMs &&
            r.size === stats.size
        );
        if (existing) {
          existing.turn = state.turnCount;
        } else {
          state.recentReads.push({
            pathHash,
            startLine,
            endLine: storedEndLine,
            truncated,
            byteOffset,
            mtimeMs: stats.mtimeMs,
            size: stats.size,
            turn: state.turnCount,
            epoch: state.epoch,
          });
          if (state.recentReads.length > 60) {
            state.recentReads = state.recentReads.slice(-60);
          }
        }
      }
    }
    return {};
  }

  // 1b. Record confirmed-successful searches (hashed key only, no raw query text persisted).
  if (SEARCH_TOOLS.has(toolName) && !errorText) {
    const searchHash = buildSearchHash(toolName, args, payloadCwd);
    if (searchHash) {
      if (!Array.isArray(state.recentSearches)) state.recentSearches = [];
      const existing = state.recentSearches.find(
        (s) =>
          s.epoch === state.epoch &&
          s.searchHash === searchHash &&
          s.lastEditTurn === state.lastCodeEditTurn
      );
      if (existing) {
        existing.turn = state.turnCount;
      } else {
        state.recentSearches.push({
          searchHash,
          tool: toolName,
          turn: state.turnCount,
          epoch: state.epoch,
          lastEditTurn: state.lastCodeEditTurn,
        });
        if (state.recentSearches.length > 40) {
          state.recentSearches = state.recentSearches.slice(-40);
        }
      }
    }
    return {};
  }

  // 2. Successful file mutation = real progress -> invalidate cached reads/searches & reset loop streak.
  if (EDIT_TOOLS.has(toolName) && !errorText) {
    state.lastCodeEditTurn = state.turnCount;
    state.recentErrors = [];
    state.recentSearches = [];
    state.deniedSearches = {};
    state.lastLoopWarnedSig = '';
    state.lastLoopWarnedCount = 0;

    const rawPath = args.Path ?? args.TargetFile ?? args.path ?? '';
    if (rawPath && typeof rawPath === 'string') {
      const resolved = resolveToolFilePath(rawPath, payloadCwd);
      const pathHash = hashCanonicalPath(resolved, payloadCwd);
      state.recentReads = state.recentReads.filter((r) => r.pathHash !== pathHash);
      for (const k of Object.keys(state.deniedReads)) {
        if (k.startsWith(`${pathHash}:`)) delete state.deniedReads[k];
      }
    }
    return {};
  }

  // 3. Track errors for progress-aware loop/thrashing detection (storing secret-free label only).
  if (errorText) {
    const sig = normalizeErrorSignature(toolName, args, errorText);
    const label = safeCommandLabel(toolName, args);

    state.recentErrors.push({
      sig,
      tool: toolName,
      label,
      turn: state.turnCount,
      lastEditTurn: state.lastCodeEditTurn,
    });
    if (state.recentErrors.length > MAX_RECENT_ERRORS) {
      state.recentErrors = state.recentErrors.slice(-MAX_RECENT_ERRORS);
    }
  } else if (toolName === 'run_command') {
    state.recentErrors = [];
    state.lastLoopWarnedSig = '';
    state.lastLoopWarnedCount = 0;
  }

  return {};
}
