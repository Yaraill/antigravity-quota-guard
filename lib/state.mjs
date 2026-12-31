import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isImplicitCompaction, readTranscriptDelta } from './transcript.mjs';

const STATE_VERSION = 4;
const RETRY_DELAYS_MS = [5, 10, 20, 40];
const LOCK_RETRY_MS = [5, 10, 15, 25, 40, 60];
const STALE_LOCK_MS = 3_000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback only if Atomics.wait unavailable
    }
  }
}

function getUserScopeHash() {
  let username;
  try {
    username = os.userInfo().username;
  } catch {
    // Some sandboxed Windows accounts have no readable user profile.
  }
  const id = `${os.homedir()}::${username || process.env.USER || process.env.USERNAME || 'user'}`;
  return crypto.createHash('sha256').update(id).digest('hex').slice(0, 12);
}

/**
 * Private per-user directory inside os.tmpdir() (0700 on POSIX).
 */
export function getStateDir(baseTmpDir = os.tmpdir()) {
  return path.join(baseTmpDir, `agy-guard-${getUserScopeHash()}`);
}

export function getStateFilePath({ conversationId, transcriptPath, baseTmpDir = os.tmpdir() }) {
  const keySource = `${conversationId || 'unknown'}::${transcriptPath || 'none'}`;
  const hash = crypto.createHash('sha256').update(keySource).digest('hex').slice(0, 24);
  return path.join(getStateDir(baseTmpDir), `${hash}.json`);
}

export function createInitialState(conversationId = '') {
  return {
    version: STATE_VERSION,
    conversationIdHash: conversationId
      ? crypto.createHash('sha256').update(conversationId).digest('hex').slice(0, 16)
      : '',
    fileId: '',
    byteOffset: 0,
    epoch: 0,
    turnCount: 0,
    lastPrunedAt: 0,
    lastModel: null,
    lastTotalInput: 0,
    lastUncachedInput: 0,
    lastCacheRead: 0,
    swapCount: 0,
    totalSwapUncached: 0,
    totalUncached: 0,
    lastSwapEvent: null,
    lastSwapWarnedTurn: -1,
    lastWarnedCtxBucket: 0,
    lastWarnedSessionBudgetBucket: 0,
    lastTurnCreatedAtMs: null,
    lastIdleWarnedTurn: -1,
    lastUserInputHash: '',
    telemetryGap: false,
    telemetryGapCount: 0,
    telemetryGapBytes: 0,
    // Privacy: recentReads and recentSearches store hashed keys only (no raw paths or queries in tmp).
    recentReads: [], // [{ pathHash, startLine, endLine, truncated, byteOffset, mtimeMs, size, turn, epoch }]
    deniedReads: {}, // { [key]: { turn, epoch } }
    recentSearches: [], // [{ searchHash, tool, turn, epoch, lastEditTurn }]
    deniedSearches: {}, // { [searchHash]: { turn, epoch } }
    // Privacy: recentErrors stores safe tool/binary labels only (no command arguments/secrets).
    recentErrors: [], // [{ sig, tool, label, turn, lastEditTurn }]
    lastCodeEditTurn: -1,
    lastLoopWarnedSig: '',
    lastLoopWarnedCount: 0,
    updatedAtMs: Date.now(),
  };
}

function ensurePrivateDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Lightweight per-session lockfile using atomic `O_CREAT | O_EXCL` ('wx')
 * so concurrent parallel tool hooks serialize state read-modify-write safely.
 */
export function acquireSessionLock(stateFilePath) {
  const dir = path.dirname(stateFilePath);
  if (!ensurePrivateDir(dir)) return null;

  const lockPath = `${stateFilePath}.lock`;
  for (let attempt = 0; attempt <= LOCK_RETRY_MS.length; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, `${process.pid}:${Date.now()}`);
      } finally {
        fs.closeSync(fd);
      }
      return lockPath;
    } catch (err) {
      if (err?.code !== 'EEXIST') return null;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock disappeared; retry immediately.
        continue;
      }
      if (attempt < LOCK_RETRY_MS.length) {
        sleepSync(LOCK_RETRY_MS[attempt]);
      }
    }
  }
  return null;
}

export function releaseSessionLock(lockPath) {
  if (!lockPath) return;
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // ignore
  }
}

export function pruneExpiredStateFiles(stateDir, nowMs = Date.now(), maxEntries = 128) {
  let dir;
  try {
    dir = fs.opendirSync(stateDir);
    for (let i = 0; i < maxEntries; i++) {
      const entry = dir.readSync();
      if (!entry) break;
      const f = entry.name;
      if (!f.endsWith('.json') && !f.endsWith('.tmp') && !f.endsWith('.lock')) continue;
      const p = path.join(stateDir, f);
      try {
        const st = fs.statSync(p);
        const ttl = f.endsWith('.lock') ? STALE_LOCK_MS * 10 : CACHE_TTL_MS;
        if (nowMs - st.mtimeMs > ttl) fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  } finally {
    try {
      dir?.closeSync();
    } catch {
      // Best-effort cleanup.
    }
  }
}

export function loadState(stateFilePath, conversationId = '') {
  try {
    if (!fs.existsSync(stateFilePath)) {
      return createInitialState(conversationId);
    }
    const raw = fs.readFileSync(stateFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.version !== STATE_VERSION) {
      return createInitialState(conversationId);
    }
    return {
      ...createInitialState(conversationId),
      ...parsed,
      recentReads: Array.isArray(parsed.recentReads) ? parsed.recentReads : [],
      deniedReads:
        parsed.deniedReads && typeof parsed.deniedReads === 'object' ? parsed.deniedReads : {},
      recentSearches: Array.isArray(parsed.recentSearches) ? parsed.recentSearches : [],
      deniedSearches:
        parsed.deniedSearches && typeof parsed.deniedSearches === 'object' ? parsed.deniedSearches : {},
      recentErrors: Array.isArray(parsed.recentErrors) ? parsed.recentErrors : [],
    };
  } catch {
    return createInitialState(conversationId);
  }
}

/**
 * Atomic write using `<file>.<pid>.<rand>.tmp` (mode 0600) + `renameSync`
 * with short Windows EBUSY/EPERM retries. Fail-open: never throws.
 */
export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  if (!ensurePrivateDir(dir)) return false;

  const rand = crypto.randomBytes(4).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${rand}.tmp`;

  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
  } catch {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    return false;
  }

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return true;
    } catch (err) {
      const code = err?.code;
      const retryable = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
      if (!retryable || attempt === RETRY_DELAYS_MS.length) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        return false;
      }
      sleepSync(RETRY_DELAYS_MS[attempt]);
    }
  }
  return false;
}

export function saveStateAtomic(stateFilePath, state) {
  state.updatedAtMs = Date.now();
  return writeJsonAtomic(stateFilePath, state);
}

function resetCompactionEpoch(state) {
  state.epoch += 1;
  state.lastTotalInput = 0;
  state.lastUncachedInput = 0;
  state.lastCacheRead = 0;
  state.recentReads = [];
  state.deniedReads = {};
  state.recentSearches = [];
  state.deniedSearches = {};
  state.lastWarnedCtxBucket = 0;
}

/**
 * Advances session state by reading only newly appended bytes of transcriptPath.
 */
export function syncStateWithTranscript(state, transcriptPath, statsDelta = null) {
  if (!transcriptPath) return state;

  const { events, nextOffset, reset, fileId, telemetryGap, skippedBytes } = readTranscriptDelta(
    transcriptPath,
    state.byteOffset,
    { prevFileId: state.fileId }
  );
  if (reset) {
    const cidHash = state.conversationIdHash;
    Object.assign(state, createInitialState(''));
    state.conversationIdHash = cidHash;
  }
  state.byteOffset = nextOffset;
  if (fileId) state.fileId = fileId;

  if (telemetryGap) {
    state.telemetryGap = true;
    state.telemetryGapCount = (state.telemetryGapCount || 0) + 1;
    state.telemetryGapBytes = (state.telemetryGapBytes || 0) + (skippedBytes || 0);
    if (statsDelta && typeof statsDelta === 'object') {
      statsDelta.telemetryGapEvents = (statsDelta.telemetryGapEvents || 0) + 1;
      statsDelta.telemetryGapBytes = (statsDelta.telemetryGapBytes || 0) + (skippedBytes || 0);
    }
  }

  for (const ev of events) {
    if (ev.kind === 'compaction') {
      resetCompactionEpoch(state);
      continue;
    }

    if (ev.kind === 'planner') {
      const hasContext = ev.hasCompleteInput && ev.totalInput > 0;
      const prevTotal = state.lastTotalInput;
      if (hasContext && isImplicitCompaction(prevTotal, ev.totalInput)) {
        resetCompactionEpoch(state);
      }

      state.turnCount += 1;
      const model = ev.model && ev.model !== 'UNKNOWN' ? ev.model : state.lastModel;

      if (ev.uncachedInputRaw !== null && state.lastModel && model && model !== state.lastModel && ev.totalInput > 0) {
        state.swapCount += 1;
        state.totalSwapUncached += ev.uncachedInput;
        const cacheHitPct = hasContext ? (ev.cacheRead / ev.totalInput) * 100 : null;
        state.lastSwapEvent = {
          turn: state.turnCount,
          fromModel: state.lastModel,
          toModel: model,
          uncachedInput: ev.uncachedInput,
          totalInput: hasContext ? ev.totalInput : null,
          cacheHitPct,
        };
      }

      if (model) state.lastModel = model;
      if (ev.createdAtMs !== null && Number.isFinite(ev.createdAtMs)) {
        state.lastTurnCreatedAtMs = ev.createdAtMs;
      }
      state.totalUncached += ev.uncachedInput;
      if (hasContext) {
        state.lastTotalInput = ev.totalInput;
        state.lastUncachedInput = ev.uncachedInput;
        state.lastCacheRead = ev.cacheRead;
      }
    }
  }

  return state;
}
