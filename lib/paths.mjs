import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getGeminiRoot(homeDir = os.homedir()) {
  return path.join(homeDir, '.gemini');
}

export function getSurfaceRoots(homeDir = os.homedir()) {
  const gemini = getGeminiRoot(homeDir);
  return [
    { surface: 'antigravity', dir: path.join(gemini, 'antigravity') },
    { surface: 'antigravity-cli', dir: path.join(gemini, 'antigravity-cli') },
    { surface: 'antigravity-ide', dir: path.join(gemini, 'antigravity-ide') },
  ];
}

/**
 * Discovers transcript.jsonl files across Antigravity surfaces (app, cli, ide).
 * Supports both `.system_generated/logs/transcript.jsonl` and direct `transcript.jsonl`.
 */
export function discoverTranscriptFiles({ homeDir = os.homedir(), sinceMs = 0 } = {}) {
  const results = [];
  const seen = new Set();

  for (const { surface, dir } of getSurfaceRoots(homeDir)) {
    const brainDir = path.join(dir, 'brain');
    if (!fs.existsSync(brainDir)) continue;

    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const convDir = path.join(brainDir, entry.name);
      const candidates = [
        path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl'),
        path.join(convDir, 'transcript.jsonl'),
      ];
      for (const filePath of candidates) {
        if (seen.has(filePath)) continue;
        try {
          const stat = fs.statSync(filePath);
          if (!stat.isFile() || stat.size === 0) continue;
          if (sinceMs > 0 && stat.mtimeMs < sinceMs) continue;
          seen.add(filePath);
          results.push({
            surface,
            conversationId: entry.name,
            filePath,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
          });
          break;
        } catch {
          // Skip unreadable or missing candidate.
        }
      }
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

/**
 * Resolves a file path against an explicit base directory (e.g. payload.cwd)
 * and applies platform-appropriate case normalization (case-insensitive on
 * Windows, case-sensitive on POSIX).
 */
export function canonicalizePath(filePath, baseCwd = process.cwd()) {
  if (!filePath || typeof filePath !== 'string') return '';
  const resolved = path.isAbsolute(filePath)
    ? path.normalize(filePath)
    : path.resolve(baseCwd || process.cwd(), filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function hashCanonicalPath(filePath, baseCwd = process.cwd()) {
  const canon = canonicalizePath(filePath, baseCwd);
  if (!canon) return '';
  return crypto.createHash('sha256').update(canon).digest('hex').slice(0, 24);
}
