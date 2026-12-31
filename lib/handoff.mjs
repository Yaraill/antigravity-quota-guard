import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverTranscriptFiles, resolveProjectRoot } from './paths.mjs';
import { shortModelName } from './pricing.mjs';
import { normalizeCallId, normalizeObject, parseTimestampMs, scanTranscriptRawObjects } from './transcript.mjs';

const EDIT_ACTIONS = new Map([
  ['edit_file', 'edited'],
  ['replace_file_content', 'edited'],
  ['multi_replace_file_content', 'edited'],
  ['write_file', 'written'],
  ['write_to_file', 'written'],
]);

const VERIFY_CMD_RE =
  /\b(test|build|lint|analyze|check|tsc|vitest|jest|pytest|cargo|go\s+test|flutter|dart|npm\s+run|npm\s+test|npm\s+pack|git\s+diff)\b/i;

function sanitizeText(str) {
  return String(str || '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

/**
 * Redacts API keys, OAuth/Bearer tokens, `.env`-style secrets, private keys,
 * CLI secret flags, and embedded URL credentials from handoff text.
 */
export function redactSecrets(input) {
  let out = sanitizeText(input);
  if (!out) return '';

  // PEM private keys
  out = out.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    '[REDACTED]'
  );

  // Embedded URL credentials: https://user:pass@host
  out = out.replace(/(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, '$1[REDACTED]:[REDACTED]@');

  // Common provider keys & JWTs
  out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]');
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED]');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]');
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]');
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]');
  out = out.replace(/\bnpm_[A-Za-z0-9]{20,}\b/g, '[REDACTED]');
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    '[REDACTED]'
  );

  // Authorization header values
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');

  // .env / config secret assignments (KEY=value or KEY: value)
  out = out.replace(
    /((["']?)\b[A-Za-z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|SERVICE_ROLE|ACCESS_KEY|AUTH_KEY|DSN)[A-Za-z0-9_]*\2\s*[=:]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"',;}{]+)/gi,
    (_, prefix, keyQuote, value) => {
      const quote = /^["']/.test(value) ? value[0] : '';
      return prefix + quote + '[REDACTED]' + quote;
    }
  );

  // CLI secret flags (--token xyz, --api-key=xyz, etc.)
  out = out.replace(
    /(--(?:token|api-key|apikey|password|passwd|secret|auth)[=\s]+)(['"]?)[^\s"']+\2/gi,
    '$1[REDACTED]'
  );

  return out;
}

function formatDisplayPath(rawPath, homeDir) {
  const cleaned = sanitizeText(rawPath).trim();
  if (!cleaned) return '';
  const norm = cleaned.replace(/\\/g, '/');
  if (homeDir) {
    const normHome = String(homeDir).replace(/\\/g, '/').replace(/\/+$/, '');
    const matchHome =
      process.platform === 'win32'
        ? norm.toLowerCase().startsWith(normHome.toLowerCase() + '/')
        : norm.startsWith(normHome + '/');
    if (matchHome) {
      return `~/${norm.slice(normHome.length + 1)}`;
    }
  }
  return norm;
}

function extractUserRequestText(rawContent) {
  let txt = String(rawContent || '');
  const reqMatch = txt.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) {
    txt = reqMatch[1];
  } else {
    txt = txt
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ');
  }
  const redacted = redactSecrets(txt).replace(/\s+/g, ' ').trim();
  if (!redacted) return '';
  return redacted.length > 220 ? `${redacted.slice(0, 217)}...` : redacted;
}

function fmtTokens(n) {
  if (!n || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function resolveHandoffTranscript({ homeDir = os.homedir(), session = null } = {}) {
  if (session) {
    const asPath = path.resolve(session);
    try {
      if (fs.existsSync(asPath) && fs.statSync(asPath).isFile()) {
        return {
          conversationId: path.basename(path.dirname(asPath)) || 'custom-transcript',
          filePath: asPath,
          mtimeMs: fs.statSync(asPath).mtimeMs,
        };
      }
    } catch {
      // fall through to session ID lookup
    }
  }

  const files = discoverTranscriptFiles({ homeDir });
  if (files.length === 0) {
    throw new Error('No Antigravity transcript.jsonl files found on this machine.');
  }

  if (!session) {
    return files[0];
  }

  const query = String(session).trim().toLowerCase();
  const exact = files.find((f) => f.conversationId.toLowerCase() === query);
  if (exact) return exact;

  const prefixMatches = files.filter((f) => f.conversationId.toLowerCase().startsWith(query));
  if (prefixMatches.length === 1) return prefixMatches[0];
  if (prefixMatches.length > 1) {
    throw new Error(
      `Session prefix "${session}" matched multiple sessions: ${prefixMatches
        .slice(0, 4)
        .map((m) => m.conversationId.slice(0, 12))
        .join(', ')}.`
    );
  }

  const recentHints = files
    .slice(0, 3)
    .map((f) => f.conversationId.slice(0, 8))
    .join(', ');
  throw new Error(
    `No transcript found matching session "${session}". Recent session prefixes: ${recentHints}.`
  );
}

function readGitSnapshotSafe(targetDir) {
  if (!targetDir || !fs.existsSync(targetDir)) return null;
  const runGit = (args) => {
    const argv = ['-C', targetDir].concat(args);
    return execFileSync('git', argv, {
      encoding: 'utf8',
      timeout: 1500,
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  };

  try {
    const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
    const head = runGit(['rev-parse', '--short', 'HEAD']);
    const statusRaw = runGit(['status', '--porcelain']);
    let modified = 0;
    let untracked = 0;
    if (statusRaw) {
      for (const line of statusRaw.split(/\r?\n/)) {
        if (!line) continue;
        if (line.startsWith('??')) untracked += 1;
        else modified += 1;
      }
    }
    return {
      repo: path.basename(targetDir),
      branch: sanitizeText(branch),
      head: sanitizeText(head),
      modified,
      untracked,
    };
  } catch {
    return null;
  }
}

export function extractHandoffData(
  filePath,
  { homeDir = os.homedir(), conversationId = '', cwd = null, nowMs = Date.now(), includeGit = true } = {}
) {
  let latestUserRequest = '';
  const modifiedFiles = new Map();
  let firstRawModifiedPath = '';
  const allCommands = [];
  const pendingCommands = new Map();
  const pendingEdits = new Map();

  function commitEdit(edit) {
    if (!firstRawModifiedPath) firstRawModifiedPath = edit.rawPath;
    const prior = modifiedFiles.get(edit.disp);
    modifiedFiles.delete(edit.disp);
    modifiedFiles.set(edit.disp, prior === 'written' ? prior : edit.action);
    pendingEdits.delete(edit.key);
  }

  function finishTurn() {
    // Some transcript formats only emit failed edits.
    for (const edit of pendingEdits.values()) commitEdit(edit);
    pendingCommands.clear();
  }

  function matchResult(obj, rawType) {
    const id = normalizeCallId(obj.tool_call_id ?? obj.toolCallId ?? obj.call_id ??
      obj.callId ?? obj.tool_use_id);
    const status = String(obj.status || '').toUpperCase();
    const failed = rawType === 'ERROR_MESSAGE' || obj.is_error === true || obj.isError === true ||
      status === 'ERROR' || Boolean(obj.error && String(obj.error).trim());
    const text = String(obj.content ?? obj.output ?? obj.error ?? '');
    const exit = text.match(/(?:Command exited with code|exit status|exited with code)\s+(-?\d+)/i);
    const code = obj.exit_code ?? obj.exitCode ?? exit?.[1];
    const tool = String(obj.tool_name ?? obj.toolName ?? '').toLowerCase();
    const commandResult = code != null || tool === 'run_command';
    if (!id && tool && !commandResult && !EDIT_ACTIONS.has(tool)) return;

    let edit = pendingEdits.get(id);
    // Some logs attach the ID only to the result. Never steal a keyed command's result.
    if (!edit && !commandResult && pendingEdits.size &&
        (!id || (!pendingCommands.has(id) && (!pendingCommands.size || EDIT_ACTIONS.has(tool))))) {
      const unkeyed = [...pendingEdits.values()].filter((e) => typeof e.key === 'symbol');
      if (unkeyed.length === 1) edit = unkeyed[0];
      else if (!id && pendingEdits.size === 1) edit = pendingEdits.values().next().value;
      if (!id && !edit && failed) {
        // Multiple unkeyed edits and no way to tell which failed.
        for (const candidate of unkeyed) pendingEdits.delete(candidate.key);
      }
    }
    if (edit && (id || !pendingCommands.size || EDIT_ACTIONS.has(tool))) {
      if (failed) pendingEdits.delete(edit.key);
      else if (id || rawType === 'TOOL_RESULT' || EDIT_ACTIONS.has(tool)) commitEdit(edit);
      return;
    }
    if (!id && EDIT_ACTIONS.has(tool)) return;

    const terminal = rawType === 'TOOL_RESULT' || status === 'DONE' || status === 'SUCCESS';
    if (!pendingCommands.size || (!failed && code == null && !terminal)) return;
    if (!id && (pendingCommands.size > 1 || edit)) {
      // Keep IDs available for later explicit results, but never guess by order.
      if (failed && edit) pendingEdits.delete(edit.key);
      for (const command of pendingCommands.values()) command.status = 'UNKNOWN';
      return;
    }
    const key = id ?? pendingCommands.keys().next().value;
    const command = pendingCommands.get(key);
    if (!command || (!id && command.status === 'UNKNOWN')) return;
    if (code != null && Number.isInteger(Number(code)) && Number(code) !== 0) {
      command.status = `FAIL (exit ${Number(code)})`;
    } else {
      command.status = failed ? 'FAIL' : 'PASS';
    }
    pendingCommands.delete(key);
  }

  let turns = 0;
  let swaps = 0;
  let compactions = 0;
  let prevModel = null;
  let lastModel = 'UNKNOWN';
  let activeContextTokens = 0;
  let lastEventAtMs = null;

  const scanMeta = scanTranscriptRawObjects(filePath, (obj) => {
    const evTs = parseTimestampMs(obj.created_at ?? obj.createdAt ?? obj.timestamp);
    if (evTs !== null && (lastEventAtMs === null || evTs > lastEventAtMs)) {
      lastEventAtMs = evTs;
    }

    const rawType = String(obj.type ?? obj.stepType ?? obj.step_type ?? '').toUpperCase();

    if (rawType === 'USER_INPUT' || rawType === 'USER_MESSAGE') {
      finishTurn();
      const content = obj.content ?? obj.text ?? obj.message ?? '';
      const extracted = extractUserRequestText(content);
      if (extracted) latestUserRequest = extracted;
      return;
    }

    if (rawType === 'GENERIC' || rawType === 'TOOL_RESULT' || rawType === 'ERROR_MESSAGE') {
      matchResult(obj, rawType);
      return;
    }

    const ev = normalizeObject(obj);
    if (!ev) return;

    if (ev.kind === 'compaction') {
      compactions += 1;
      finishTurn();
      return;
    }

    if (ev.kind !== 'planner') return;

    finishTurn();
    turns += 1;

    const model = ev.model && ev.model !== 'UNKNOWN' ? ev.model : lastModel;
    if (prevModel && model !== 'UNKNOWN' && model !== prevModel && ev.totalInput > 0) {
      swaps += 1;
    }
    if (model && model !== 'UNKNOWN') {
      prevModel = model;
      lastModel = model;
    }
    if (ev.totalInput > 0) {
      activeContextTokens = ev.totalInput;
    }

    for (const tc of ev.toolCalls || []) {
      const tname = String(tc.name || '').toLowerCase();
      if (EDIT_ACTIONS.has(tname)) {
        const rawPath =
          tc.args?.Path ?? tc.args?.TargetFile ?? tc.args?.AbsolutePath ?? tc.args?.path ?? '';
        const disp = formatDisplayPath(rawPath, homeDir);
        if (disp) {
          const key = tc.id ?? Symbol();
          pendingEdits.set(key, { key, rawPath: String(rawPath).trim(), disp, action: EDIT_ACTIONS.get(tname) });
        }
      } else if (tname === 'run_command') {
        const rawCmd = String(tc.args?.CommandLine ?? tc.args?.command ?? '').trim();
        if (rawCmd) {
          const cleanCmd = redactSecrets(rawCmd).replace(/\s+/g, ' ').trim();
          const clipped = cleanCmd.length > 96 ? `${cleanCmd.slice(0, 93)}...` : cleanCmd;
          const command = {
            cmd: clipped,
            isVerify: VERIFY_CMD_RE.test(cleanCmd),
            status: 'RUN',
          };
          allCommands.push(command);
          pendingCommands.set(tc.id ?? Symbol(), command);
        }
      }
    }
  });

  finishTurn();
  const verifyCommands = allCommands.filter((c) => c.isVerify);
  const selectedCommands = (verifyCommands.length > 0 ? verifyCommands : allCommands).slice(-5);

  // Best-effort read-only git summary from modified file's repo root or explicit cwd.
  let gitSnapshot = null;
  const gitHint = firstRawModifiedPath || cwd;
  if (includeGit && gitHint) {
    const proj = resolveProjectRoot(gitHint);
    if (proj && proj.isGit && proj.rootPath) {
      gitSnapshot = readGitSnapshotSafe(proj.rootPath);
    }
  }

  let effectiveLastMs = lastEventAtMs;
  if (effectiveLastMs === null) {
    try {
      effectiveLastMs = fs.statSync(filePath).mtimeMs;
    } catch {
      effectiveLastMs = null;
    }
  }
  const staleHours =
    effectiveLastMs !== null && nowMs > effectiveLastMs
      ? (nowMs - effectiveLastMs) / 3_600_000
      : 0;

  return {
    sessionId: conversationId ? conversationId.slice(0, 8) : 'unknown',
    generatedAt: new Date(nowMs).toISOString(),
    lastEventAt: effectiveLastMs !== null ? new Date(effectiveLastMs).toISOString() : null,
    staleHours: Math.round(staleHours * 10) / 10,
    isStale: staleHours >= 24,
    git: gitSnapshot,
    turns,
    swaps,
    compactions,
    lastModel: lastModel !== 'UNKNOWN' ? shortModelName(lastModel) : 'unknown',
    activeContextTokens,
    latestUserRequest: latestUserRequest || '(no user prompt captured)',
    modifiedFiles: [...modifiedFiles.entries()].map(([filePathDisp, action]) => ({
      path: filePathDisp,
      action,
    })),
    recentCommands: selectedCommands,
    telemetryGap: Boolean(scanMeta?.telemetryGap),
  };
}

export function formatHandoffMarkdown(data) {
  const lines = [];
  lines.push('# Session Handoff (Zero-Token Local Extract)');
  lines.push(
    `- **Session:** \`${data.sessionId}\` | **Model:** \`${data.lastModel}\` | **Context:** ${fmtTokens(data.activeContextTokens)} tok | **Turns/Swaps:** ${data.turns}/${data.swaps}`
  );
  if (data.git) {
    const dirtySummary =
      data.git.modified === 0 && data.git.untracked === 0
        ? 'clean'
        : `${data.git.modified} modified, ${data.git.untracked} untracked`;
    lines.push(
      `- **Git:** \`${data.git.branch}\` @ \`${data.git.head}\` (${dirtySummary})`
    );
  }
  if (data.generatedAt) {
    const genShort = data.generatedAt.slice(0, 16).replace('T', ' ') + ' UTC';
    const staleTag = data.isStale
      ? ` *(stale: last activity ${Math.round(data.staleHours)}h ago — verify disk state)*`
      : '';
    lines.push(`- **Generated:** ${genShort}${staleTag}`);
  }
  lines.push(`- **Last Request:** ${data.latestUserRequest}`);
  lines.push('');
  lines.push('## Modified Files');
  if (data.modifiedFiles.length === 0) {
    lines.push('- None recorded.');
  } else {
    const shown = data.modifiedFiles.slice(-8);
    for (const f of shown) {
      lines.push(`- \`${f.path}\` (${f.action})`);
    }
    if (data.modifiedFiles.length > shown.length) {
      lines.push(`- ... (+${data.modifiedFiles.length - shown.length} earlier file(s))`);
    }
  }

  lines.push('');
  lines.push('## Recent Commands / Checks');
  if (data.recentCommands.length === 0) {
    lines.push('- None recorded.');
  } else {
    for (const c of data.recentCommands.slice(-5)) {
      lines.push(`- [${c.status}] \`${c.cmd}\``);
    }
  }

  if (data.telemetryGap) {
    lines.push('');
    lines.push('> Note: transcript contained >4 MB line(s) or read errors; verify disk state.');
  }

  lines.push('');
  lines.push('## Next Steps');
  lines.push(
    'Continue from the files and latest request above without re-reading unchanged files already summarized.'
  );

  // Hard cap <= 35 lines
  return lines.map((line) => line.replace(/[\r\n]+/g, ' ')).slice(0, 35).join('\n');
}

export function runHandoff({
  homeDir = os.homedir(),
  session = null,
  outFile = null,
  cwd = null,
  nowMs = Date.now(),
  includeGit = true,
  anonymize = false,
} = {}) {
  const target = resolveHandoffTranscript({ homeDir, session });
  const data = extractHandoffData(target.filePath, {
    homeDir,
    conversationId: target.conversationId,
    cwd,
    nowMs,
    includeGit: includeGit && !anonymize,
  });
  if (anonymize) {
    data.sessionId = 'session-#1';
    data.latestUserRequest = '[hidden]';
    data.modifiedFiles = data.modifiedFiles.map(({ action }, i) => ({ path: `file-#${i + 1}`, action }));
    data.recentCommands = data.recentCommands.map(({ status, isVerify }, i) =>
      ({ cmd: `command-#${i + 1}`, status, isVerify }));
  }
  const markdown = formatHandoffMarkdown(data);

  let resolvedOut = null;
  if (outFile) {
    resolvedOut = path.resolve(outFile);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, markdown + '\n', 'utf8');
  }

  return {
    schemaVersion: 1,
    command: 'handoff',
    sessionId: data.sessionId,
    filePath: anonymize ? null : target.filePath,
    outFile: anonymize ? null : resolvedOut,
    lineCount: markdown.split('\n').length,
    data,
    markdown,
  };
}
