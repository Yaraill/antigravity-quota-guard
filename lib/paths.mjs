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

const MAX_PROJECT_ROOT_CACHE = 4096;
const defaultProjectRootCache = new Map();

const IGNORED_PATH_SEGMENTS = new Set([
  'users',
  'home',
  'c:',
  'd:',
  'e:',
  'f:',
  'var',
  'tmp',
  'temp',
  'private',
  'opt',
  'mnt',
  'volumes',
  'src',
  'lib',
  'app',
  'bin',
  'hooks',
  'test',
  'tests',
  'spec',
  'dist',
  'build',
  'out',
  'public',
  'assets',
  'components',
  'pages',
  'utils',
  'helpers',
  'services',
  'models',
  'controllers',
  'routes',
  'scripts',
  'docs',
  'config',
  'packages',
  '.gemini',
  'antigravity',
  'scratch',
  'brain',
]);

function sanitizeProjectSegment(seg) {
  return String(seg || '').replace(/[\x00-\x1f\x7f]/g, '').trim();
}

function normalizeCacheKey(dirPath) {
  const norm = path.normalize(dirPath).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

/**
 * Resolves a `.git` file (used by `git worktree` and submodules) back to the
 * primary repository root so multiple worktrees of the same repo deduplicate cleanly.
 */
function resolveGitWorktreeRoot(worktreeDir, gitFilePath) {
  try {
    const content = fs.readFileSync(gitFilePath, 'utf8').slice(0, 1024);
    const match = content.match(/^gitdir:\s*(.+)$/im);
    if (!match) return worktreeDir;
    const rawGitDir = match[1].trim();
    const resolvedGitDir = path.isAbsolute(rawGitDir)
      ? path.normalize(rawGitDir)
      : path.resolve(worktreeDir, rawGitDir);

    // Check `commondir` pointer inside the worktree's gitdir (standard Git worktree layout).
    const commonDirFile = path.join(resolvedGitDir, 'commondir');
    if (fs.existsSync(commonDirFile)) {
      const relCommon = fs.readFileSync(commonDirFile, 'utf8').trim();
      if (relCommon) {
        const commonGitDir = path.isAbsolute(relCommon)
          ? path.normalize(relCommon)
          : path.resolve(resolvedGitDir, relCommon);
        if (path.basename(commonGitDir).toLowerCase() === '.git') {
          return path.dirname(commonGitDir);
        }
        return commonGitDir;
      }
    }

    // Fallback: `<main-repo>/.git/worktrees/<name>` -> `<main-repo>`
    const normSlash = resolvedGitDir.replace(/\\/g, '/');
    const wtIdx = normSlash.toLowerCase().lastIndexOf('/.git/worktrees/');
    if (wtIdx > 0) {
      return path.normalize(normSlash.slice(0, wtIdx));
    }

    return worktreeDir;
  } catch {
    return worktreeDir;
  }
}

function inferFallbackProject(rawPath) {
  const cleaned = String(rawPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length >= 2) {
    // Walk up from parent directory, skipping generic subfolder names like `src/` or `components/`.
    for (let i = parts.length - 2; i >= 0; i--) {
      const seg = sanitizeProjectSegment(parts[i]);
      if (!seg) continue;
      if (!IGNORED_PATH_SEGMENTS.has(seg.toLowerCase())) {
        const rootPath = parts.slice(0, i + 1).join('/');
        return { rootPath, name: seg, isGit: false };
      }
    }
  }
  const fallback = sanitizeProjectSegment(path.basename(path.dirname(rawPath)) || '');
  return fallback ? { rootPath: path.dirname(rawPath), name: fallback, isGit: false } : null;
}

export function clearProjectRootCache() {
  defaultProjectRootCache.clear();
}

/**
 * Resolves a file or directory path to its canonical project root (`.git` directory
 * or worktree primary repo root) with an in-memory directory cache and fail-open
 * fallback for deleted/moved/virtual paths.
 */
export function resolveProjectRoot(filePath, { cache = defaultProjectRootCache } = {}) {
  if (!filePath || typeof filePath !== 'string') return null;
  const trimmed = filePath.trim();
  if (!trimmed) return null;

  if (cache.size > MAX_PROJECT_ROOT_CACHE) {
    cache.clear();
  }

  let startDir;
  try {
    const abs = path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(trimmed);
    let st = null;
    try {
      st = fs.statSync(abs);
    } catch {
      st = null;
    }
    if (st) {
      startDir = st.isDirectory() ? abs : path.dirname(abs);
    } else {
      // Path may have been deleted/moved or come from another host; walk up to the first existing ancestor if any.
      startDir = path.dirname(abs);
    }
  } catch {
    return inferFallbackProject(trimmed);
  }

  const startKey = normalizeCacheKey(startDir);
  if (cache.has(startKey)) {
    return cache.get(startKey);
  }

  const visited = [];
  let cur = startDir;
  let found = null;
  let sawExistingDir = false;

  for (let depth = 0; depth < 20; depth++) {
    const curKey = normalizeCacheKey(cur);
    if (cache.has(curKey)) {
      found = cache.get(curKey);
      break;
    }
    visited.push(curKey);

    let dirExists = false;
    try {
      dirExists = fs.existsSync(cur);
    } catch {
      dirExists = false;
    }

    if (dirExists) {
      sawExistingDir = true;
      const gitEntry = path.join(cur, '.git');
      try {
        const gst = fs.statSync(gitEntry);
        if (gst.isDirectory()) {
          found = {
            rootPath: cur,
            name: sanitizeProjectSegment(path.basename(cur)) || cur,
            isGit: true,
          };
          break;
        }
        if (gst.isFile()) {
          const primaryRoot = resolveGitWorktreeRoot(cur, gitEntry);
          found = {
            rootPath: primaryRoot,
            name: sanitizeProjectSegment(path.basename(primaryRoot)) || primaryRoot,
            isGit: true,
          };
          break;
        }
      } catch {
        // No .git at this level; continue upward.
      }
    }

    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const result = found || inferFallbackProject(trimmed);

  // Only propagate cached entries up the ancestor chain when backed by a real `.git` root;
  // for non-git fallbacks, cache only the leaf directory so shared parents (e.g. `D:\`, `~`) never collide.
  if (found && found.isGit) {
    for (const k of visited) {
      cache.set(k, found);
    }
  } else if (result) {
    cache.set(startKey, result);
  }
  return result;
}
