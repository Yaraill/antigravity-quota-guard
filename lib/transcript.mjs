import fs from 'node:fs';

const COMPACTION_TYPES = new Set([
  'CHECKPOINT',
  'CONVERSATION_HISTORY',
  'COMPACT',
  'COMPACTION',
  'SUMMARY',
]);

const USER_INPUT_TYPES = new Set(['USER_INPUT', 'USER_MESSAGE']);

const DEFAULT_MAX_DELTA_BYTES = 4 * 1024 * 1024; // 4 MB cap per hook invocation
const MAX_LINE_BYTES = 4 * 1024 * 1024; // guard against unbounded single-line OOM

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function toOptionalNonNegInt(val) {
  if (typeof val !== 'number' && !(typeof val === 'string' && val.trim())) return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

export function unwrapArgValue(v) {
  if (typeof v === 'string' && v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      const parsed = JSON.parse(v);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // keep raw string if not valid JSON
    }
  }
  return v;
}

function unwrapArgsObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = unwrapArgValue(v);
  }
  return out;
}

function parseArgs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return unwrapArgsObject(raw);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? unwrapArgsObject(parsed)
        : {};
    } catch {
      return {};
    }
  }
  return {};
}

export function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val > 1e12 ? val : val * 1000;
  }
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export function normalizeCallId(value) {
  return String(value ?? '').trim() || null;
}

export function normalizeObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  const rawType = String(obj.type ?? obj.stepType ?? obj.step_type ?? '').toUpperCase();
  const usage = obj.usage && typeof obj.usage === 'object' ? obj.usage : {};
  const createdAt = obj.created_at ?? obj.createdAt ?? obj.timestamp ?? null;
  const createdAtMs = parseTimestampMs(createdAt);

  if (COMPACTION_TYPES.has(rawType)) {
    return {
      kind: 'compaction',
      type: rawType,
      stepIndex: toNonNegInt(obj.step_index ?? obj.stepIndex),
      createdAt,
      createdAtMs,
    };
  }

  if (USER_INPUT_TYPES.has(rawType)) {
    return {
      kind: 'user',
      type: rawType,
      stepIndex: toNonNegInt(obj.step_index ?? obj.stepIndex),
      createdAt,
      createdAtMs,
    };
  }

  if (rawType === 'PLANNER_RESPONSE' || rawType === 'MODEL_RESPONSE') {
    const rawCalls = obj.tool_calls ?? obj.toolCalls ?? [];
    const toolCalls = Array.isArray(rawCalls)
      ? rawCalls.map((tc) => ({
          id: normalizeCallId(tc?.id ?? tc?.call_id ?? tc?.callId ?? tc?.tool_call_id),
          name: String(tc?.name ?? tc?.tool ?? tc?.function?.name ?? 'unknown'),
          args: parseArgs(tc?.args ?? tc?.arguments ?? tc?.input ?? tc?.function?.arguments),
        }))
      : [];

    const uncachedInputRaw = toOptionalNonNegInt(
      obj.input_tokens ?? obj.inputTokens ?? usage.input_tokens ?? usage.inputTokens
    );
    const cacheReadRaw = toOptionalNonNegInt(
      obj.cache_read_tokens ??
        obj.cacheReadTokens ??
        obj.cache_read_input_tokens ??
        obj.cacheReadInputTokens ??
        usage.cache_read_tokens ??
        usage.cacheReadTokens ??
        usage.cache_read_input_tokens ??
        usage.cacheReadInputTokens
    );
    const outputTokensRaw = toOptionalNonNegInt(
      obj.output_tokens ?? obj.outputTokens ?? usage.output_tokens ?? usage.outputTokens
    );

    const hasTokenTelemetry = uncachedInputRaw !== null || cacheReadRaw !== null;
    const uncachedInput = uncachedInputRaw ?? 0;
    const cacheRead = cacheReadRaw ?? 0;
    const outputTokens = outputTokensRaw ?? 0;

    return {
      kind: 'planner',
      type: rawType,
      stepIndex: toNonNegInt(obj.step_index ?? obj.stepIndex),
      createdAt,
      createdAtMs,
      model: String(obj.model ?? obj.modelName ?? obj.model_name ?? 'UNKNOWN'),
      hasTokenTelemetry,
      hasCacheTelemetry: cacheReadRaw !== null,
      hasCompleteInput: uncachedInputRaw !== null && cacheReadRaw !== null,
      hasOutputTelemetry: outputTokensRaw !== null,
      uncachedInputRaw,
      cacheReadRaw,
      outputTokensRaw,
      uncachedInput,
      cacheRead,
      totalInput: hasTokenTelemetry ? uncachedInput + cacheRead : 0,
      outputTokens,
      toolCalls,
    };
  }

  return {
    kind: 'other',
    type: rawType || 'UNKNOWN',
    stepIndex: toNonNegInt(obj.step_index ?? obj.stepIndex),
    createdAt,
    createdAtMs,
  };
}

/**
 * Schema-tolerant normalizer for a single transcript.jsonl record.
 * Returns null if the line cannot be parsed or is not an object.
 */
export function normalizeRecord(rawLine) {
  if (!rawLine || !rawLine.trim()) return null;
  try {
    return normalizeObject(JSON.parse(rawLine));
  } catch {
    return null;
  }
}

function getFileIdentity(stat) {
  // Combine inode (if non-zero) and birthtimeMs so replaced files of >= size reset the cursor.
  const ino = stat.ino ? String(stat.ino) : '0';
  const birth = Number.isFinite(stat.birthtimeMs) ? String(Math.trunc(stat.birthtimeMs)) : '0';
  return `${ino}:${birth}`;
}

/**
 * Incrementally reads newly appended bytes from transcript.jsonl with strict memory
 * bounds (`maxDeltaBytes`), file-replacement detection, and exact line-boundary
 * preservation (reading 1 extra preceding byte when tail-seeking so aligned records
 * are never dropped).
 */
export function readTranscriptDelta(
  filePath,
  byteOffset = 0,
  {
    maxInitialBytes = DEFAULT_MAX_DELTA_BYTES,
    maxDeltaBytes = DEFAULT_MAX_DELTA_BYTES,
    prevFileId = '',
  } = {}
) {
  if (!filePath) {
    return {
      events: [],
      nextOffset: byteOffset,
      reset: false,
      fileSize: 0,
      fileId: prevFileId,
      telemetryGap: false,
      skippedBytes: 0,
    };
  }

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return {
      events: [],
      nextOffset: byteOffset,
      reset: false,
      fileSize: 0,
      fileId: prevFileId,
      telemetryGap: false,
      skippedBytes: 0,
    };
  }

  const fileSize = stat.size;
  const fileId = getFileIdentity(stat);
  const replaced = Boolean(prevFileId && fileId !== prevFileId);

  if (fileSize === 0) {
    return {
      events: [],
      nextOffset: 0,
      reset: byteOffset > 0 || replaced,
      fileSize: 0,
      fileId,
      telemetryGap: false,
      skippedBytes: 0,
    };
  }

  let reset = replaced;
  let startOffset = replaced ? 0 : byteOffset;

  if (fileSize < startOffset) {
    startOffset = 0;
    reset = true;
  } else if (fileSize === startOffset && !replaced) {
    return {
      events: [],
      nextOffset: startOffset,
      reset: false,
      fileSize,
      fileId,
      telemetryGap: false,
      skippedBytes: 0,
    };
  }

  const cap = startOffset === 0 ? maxInitialBytes : maxDeltaBytes;
  let seekedIntoTail = false;
  let skippedBytes = 0;
  if (cap > 0 && fileSize - startOffset > cap) {
    skippedBytes = fileSize - cap - startOffset;
    startOffset = fileSize - cap;
    seekedIntoTail = true;
  }

  // When tail-seeking, read 1 byte earlier if possible to check if startOffset sits
  // directly after '\n' (aligned boundary) — prevents dropping a complete record.
  const probeOffset = seekedIntoTail && startOffset > 0 ? startOffset - 1 : startOffset;
  const bytesToRead = fileSize - probeOffset;
  if (bytesToRead <= 0) {
    return {
      events: [],
      nextOffset: startOffset,
      reset,
      fileSize,
      fileId,
      telemetryGap: seekedIntoTail,
      skippedBytes,
    };
  }

  let fd;
  let buf;
  try {
    fd = fs.openSync(filePath, 'r');
    buf = Buffer.allocUnsafe(bytesToRead);
    const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, probeOffset);
    buf = buf.subarray(0, bytesRead);
  } catch {
    return {
      events: [],
      nextOffset: byteOffset,
      reset: false,
      fileSize,
      fileId,
      telemetryGap: seekedIntoTail,
      skippedBytes,
    };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  const lastNewlineIdx = buf.lastIndexOf(0x0a); // '\n'
  if (lastNewlineIdx === -1) {
    // If an abnormally huge incomplete line exceeds MAX_LINE_BYTES, advance past it to stay bounded.
    const nextOffset = buf.length > MAX_LINE_BYTES ? probeOffset + buf.length : startOffset;
    return {
      events: [],
      nextOffset,
      reset,
      fileSize,
      fileId,
      telemetryGap: seekedIntoTail,
      skippedBytes,
    };
  }

  let sliceStart = 0;
  if (seekedIntoTail && startOffset > 0) {
    if (buf[0] === 0x0a) {
      // Exact line boundary: record starts right at byte index 1 (startOffset).
      sliceStart = 1;
    } else {
      // Mid-line: skip the partial fragment up to the first newline.
      const firstNewlineIdx = buf.indexOf(0x0a);
      if (firstNewlineIdx === -1 || firstNewlineIdx >= lastNewlineIdx) {
        return {
          events: [],
          nextOffset: probeOffset + lastNewlineIdx + 1,
          reset,
          fileSize,
          fileId,
          telemetryGap: seekedIntoTail,
          skippedBytes,
        };
      }
      sliceStart = firstNewlineIdx + 1;
    }
  }

  const text = buf.subarray(sliceStart, lastNewlineIdx).toString('utf8');
  const nextOffset = probeOffset + lastNewlineIdx + 1;

  const events = [];
  for (const line of text.split('\n')) {
    const rec = normalizeRecord(line);
    if (rec && (rec.kind === 'planner' || rec.kind === 'compaction')) {
      events.push(rec);
    }
  }

  return {
    events,
    nextOffset,
    reset,
    fileSize,
    fileId,
    telemetryGap: seekedIntoTail,
    skippedBytes,
  };
}

/**
 * Full-file chunked reader for offline CLI analysis (`autopsy`).
 * Streams in 512KB chunks and caps single-line buffers to prevent OOM on corrupt files.
 */
function emitRawLine(line, onObject) {
  if (!line || !line.trim()) return;
  try {
    const obj = JSON.parse(line);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      onObject(obj);
    }
  } catch {
    // skip malformed JSONL line
  }
}

/**
 * Bounded full-file chunked reader yielding parsed JSON objects without loading
 * oversized lines into memory.
 */
export function scanTranscriptRawObjects(filePath, onObject) {
  let oversizedLinesSkipped = 0;
  let readError = false;
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return { telemetryGap: true, oversizedLinesSkipped: 0, readError: true };
  }

  const chunkSize = 512 * 1024;
  const buf = Buffer.allocUnsafe(chunkSize);
  let parts = [];
  let lineBytes = 0;
  let discarding = false;

  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, chunkSize, null);
      if (!bytesRead) break;
      const chunk = buf.subarray(0, bytesRead);
      for (let start = 0; start < bytesRead;) {
        const nl = chunk.indexOf(0x0a, start);
        const end = nl < 0 ? bytesRead : nl;
        if (!discarding) {
          const part = chunk.subarray(start, end);
          lineBytes += part.length;
          // A final CR can be the first half of CRLF, even across chunks.
          const last = part.length ? part.at(-1) : parts.at(-1)?.at(-1);
          if (lineBytes > MAX_LINE_BYTES + (last === 0x0d ? 1 : 0)) {
            oversizedLinesSkipped++;
            discarding = true;
            parts = [];
          } else if (nl < 0) {
            parts.push(Buffer.from(part)); // the read buffer is reused
          } else {
            const line = parts.length ? Buffer.concat([...parts, part], lineBytes) : part;
            emitRawLine(line.toString('utf8'), onObject);
          }
        }
        if (nl < 0) break;
        parts = [];
        lineBytes = 0;
        discarding = false;
        start = nl + 1;
      }
    }

    if (!discarding && lineBytes) {
      if (lineBytes > MAX_LINE_BYTES) oversizedLinesSkipped++; // bare CR at EOF
      else emitRawLine(Buffer.concat(parts, lineBytes).toString('utf8'), onObject);
    }
  } catch {
    // Fail-open on corrupt or mid-write transcript files.
    readError = true;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }

  return {
    telemetryGap: oversizedLinesSkipped > 0 || readError,
    oversizedLinesSkipped,
    readError,
  };
}

/**
 * Full-file chunked reader for offline CLI analysis (`autopsy`).
 * Streams in 512KB chunks and caps single-line buffers to prevent OOM on corrupt files.
 */
export function scanTranscriptFile(filePath, onEvent) {
  return scanTranscriptRawObjects(filePath, (obj) => {
    const rec = normalizeObject(obj);
    if (rec) onEvent(rec);
  });
}

export const NO_LOGS_HINT =
  'No Antigravity transcript logs found under ~/.gemini/antigravity/brain/ for this window. Run a session or check your log location.';

export function recordScanQuality(summary, scan) {
  if (scan.readError) summary.unreadableFiles++;
  if (scan.telemetryGap) summary.telemetryGapSessions++;
  summary.oversizedLinesSkipped += scan.oversizedLinesSkipped;
}

export function dataQualityFor({
  totalModernTurns, partialTelemetryTurns, missingTelemetryTurns,
  unreadableFiles, oversizedLinesSkipped, telemetryGapSessions,
}) {
  const measuredTurns = totalModernTurns - missingTelemetryTurns;
  const complete = measuredTurns - partialTelemetryTurns;
  const coveragePct = totalModernTurns ? (complete / totalModernTurns) * 100 : 100;
  return {
    measuredTurns, partialTelemetryTurns, missingTelemetryTurns,
    unreadableFiles, oversizedLinesSkipped, telemetryGapSessions,
    coveragePct, telemetryCoveragePct: coveragePct,
  };
}

export function isImplicitCompaction(prevTotalInput, currTotalInput) {
  return prevTotalInput > 40_000 && currTotalInput > 0 && currTotalInput < prevTotalInput * 0.6;
}
