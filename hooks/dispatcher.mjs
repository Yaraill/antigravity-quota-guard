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

const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const STDIN_CHUNK_BYTES = 16 * 1024;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

function readStdinSync() {
  const chunks = [];
  let size = 0;
  let retries = 0;
  while (size <= MAX_STDIN_BYTES) {
    const toRead = Math.min(STDIN_CHUNK_BYTES, MAX_STDIN_BYTES + 1 - size);
    const chunk = Buffer.allocUnsafe(toRead);
    let n;
    try {
      n = fs.readSync(0, chunk, 0, toRead, null);
      retries = 0;
    } catch (err) {
      if (err?.code === 'EAGAIN' && retries < 20) {
        retries += 1;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        continue;
      }
      throw err;
    }
    if (!n) {
      return chunks.length === 1
        ? chunks[0].toString('utf8')
        : Buffer.concat(chunks, size).toString('utf8');
    }
    chunks.push(n === toRead ? chunk : chunk.subarray(0, n));
    size += n;
  }
  throw new RangeError('Hook input too large');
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

    const now = Date.now();
    const shouldPrune = now - state.lastPrunedAt >= PRUNE_INTERVAL_MS;
    if (shouldPrune) state.lastPrunedAt = now;
    const saved = saveStateAtomic(statePath, state);

    // Release per-session lock before stats persistence so recordStatsDelta never runs inside the session critical section.
    releaseSessionLock(lockPath);
    lockPath = null;

    if (saved && shouldPrune) pruneExpiredStateFiles(getStateDir());

    // Decisions and their counters are valid only if the session state was persisted.
    if (!saved) result = failOpenResponse(eventName);

    // Best-effort anonymous counter persistence outside the session lock (lock-free append-only log).
    try {
      recordStatsDelta(saved ? statsDelta : { hookInvocations: 1 });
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
