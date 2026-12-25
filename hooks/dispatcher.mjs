#!/usr/bin/env node
import fs from 'node:fs';
import { loadConfig } from '../lib/config.mjs';
import {
  acquireSessionLock,
  getStateDir,
  getStateFilePath,
  loadState,
  pruneExpiredStateFiles,
  releaseSessionLock,
  saveStateAtomic,
  syncStateWithTranscript,
} from '../lib/state.mjs';
import { recordStatsDelta } from '../lib/stats.mjs';
import { handlePostToolUse } from './post-tool-use.mjs';
import { handlePreInvocation } from './pre-invocation.mjs';
import { handlePreToolUse } from './pre-tool-use.mjs';

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function failOpenResponse(eventName) {
  return eventName === 'PreToolUse' ? { decision: 'allow' } : {};
}

function main() {
  const argEvent = process.argv[2] || '';
  let lockPath = null;
  try {
    const raw = readStdinSync();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    const eventName = argEvent || payload.hookEventName || '';
    const payloadCwd = typeof payload?.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();

    const config = loadConfig({ cwd: payloadCwd });
    if (!config.enabled) {
      process.stdout.write(JSON.stringify(failOpenResponse(eventName)));
      return;
    }

    const conversationId = String(payload.conversationId || '');
    const transcriptPath = String(payload.transcriptPath || '');
    const statePath = getStateFilePath({ conversationId, transcriptPath });

    // Serialize concurrent parallel tool hooks per session.
    lockPath = acquireSessionLock(statePath);
    if (!lockPath) {
      // Could not acquire lock within bounded wait -> strict fail-open.
      process.stdout.write(JSON.stringify(failOpenResponse(eventName)));
      return;
    }

    const state = loadState(statePath, conversationId);
    const isFreshSession = state.turnCount === 0 && state.byteOffset === 0;
    const statsDelta = { hookInvocations: 1 };

    // Incrementally sync with transcript so compaction boundaries and turn counts are always fresh.
    syncStateWithTranscript(state, transcriptPath, statsDelta);

    let result;
    if (eventName === 'PreInvocation') {
      result = handlePreInvocation(payload, state, config, statsDelta);
    } else if (eventName === 'PreToolUse') {
      result = handlePreToolUse(payload, state, config, statsDelta);
    } else if (eventName === 'PostToolUse') {
      result = handlePostToolUse(payload, state, config);
    } else {
      result = {};
    }

    const saved = saveStateAtomic(statePath, state);
    if (isFreshSession) {
      pruneExpiredStateFiles(getStateDir());
    }

    // Release per-session lock before stats persistence so recordStatsDelta never runs inside the session critical section.
    releaseSessionLock(lockPath);
    lockPath = null;

    // Fail-open guarantee: never emit a PreToolUse denial if the escape-hatch state failed to persist.
    if (!saved && eventName === 'PreToolUse' && result?.decision === 'deny') {
      result = { decision: 'allow' };
      delete statsDelta.duplicateReadsBlocked;
      delete statsDelta.estSavedReadTokens;
      delete statsDelta.duplicateSearchesBlocked;
    }

    // Best-effort anonymous counter persistence outside the session lock (lock-free append-only log).
    try {
      recordStatsDelta(statsDelta);
    } catch {
      // Strict fail-open: stats write errors must never alter hook decisions.
    }

    process.stdout.write(JSON.stringify(result || failOpenResponse(eventName)));
  } catch {
    process.stdout.write(JSON.stringify(failOpenResponse(argEvent)));
  } finally {
    releaseSessionLock(lockPath);
  }
}

main();
