import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAudit } from './audit.mjs';
import { getUserConfigPath, loadConfigWithDiagnostics } from './config.mjs';
import { getGeminiRoot } from './paths.mjs';

function formatBackupTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

export function makeBackupPath(originalPath, date = new Date()) {
  const base = `${originalPath}.bak.${formatBackupTimestamp(date)}`;
  if (!fs.existsSync(base)) return base;
  return `${base}.${crypto.randomBytes(2).toString('hex')}`;
}

function writePrettyJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function runDoctor({
  homeDir = os.homedir(),
  cwd = process.cwd(),
  usageDays = 30,
  fix = false,
} = {}) {
  const geminiRoot = getGeminiRoot(homeDir);
  const userCfgPath = getUserConfigPath(homeDir);
  const legacyRulePath = path.join(geminiRoot, 'GEMINI.md');
  const currentRulePath = path.join(geminiRoot, 'config', 'GEMINI.md');
  const installedManifest = path.join(
    geminiRoot,
    'config',
    'plugins',
    'antigravity-quota-guard',
    'plugin.json'
  );

  const audit = runAudit({ homeDir, cwd, usageDays });
  const globalDiag = loadConfigWithDiagnostics({ configPath: userCfgPath, cwd: null, homeDir });
  const effectiveDiag = loadConfigWithDiagnostics({ configPath: userCfgPath, cwd, homeDir });
  const workspaceWarnings = effectiveDiag.warnings.slice(globalDiag.warnings.length);

  const findings = [];

  if (audit.rules.duplicateGlobalRule) {
    const dup = audit.rules.duplicateGlobalRule;
    findings.push({
      id: 'duplicate-global-rule',
      severity: 'warn',
      fixable: dup.safeToAutoArchive,
      title: `Duplicate global GEMINI.md (${dup.similarityPct}% overlap, ~${dup.wastedTokensEst.toLocaleString('en-US')} est. tok)`,
      details: [`Both ${legacyRulePath} and ${currentRulePath} exist on disk.`],
      recommendation: dup.safeToAutoArchive
        ? 'Archive ~/.gemini/GEMINI.md to ~/.gemini/GEMINI.md.bak.<timestamp> (run `agy-guard doctor --fix --yes`).'
        : `${dup.uniqueLegacyLineCount} unique line(s) in ~/.gemini/GEMINI.md are not in ~/.gemini/config/GEMINI.md. Review and merge manually before archiving.`,
    });
  } else if (audit.rules.coexistingGlobalRules) {
    const co = audit.rules.coexistingGlobalRules;
    findings.push({
      id: 'coexisting-global-rules',
      severity: 'info',
      fixable: false,
      title: `Legacy and current global GEMINI.md both exist (${co.similarityPct}% overlap)`,
      details: ['Content differs (<40% overlap), so doctor leaves both untouched.'],
      recommendation: 'Review manually and merge into ~/.gemini/config/GEMINI.md if unintended.',
    });
  }

  if (globalDiag.configParseError || globalDiag.configReadError) {
    findings.push({
      id: 'unreadable-user-config',
      severity: 'warn',
      fixable: false,
      title: globalDiag.configParseError
        ? 'Invalid JSON syntax in global agy-guard.json'
        : 'Cannot read global agy-guard.json',
      details: globalDiag.warnings,
      recommendation: 'Check the file and correct it manually. Safe defaults are in use.',
    });
  } else if (globalDiag.userConfigExists && globalDiag.warnings.length > 0) {
    findings.push({
      id: 'invalid-user-config',
      severity: 'warn',
      fixable: true,
      title: `Invalid global agy-guard.json values (${globalDiag.warnings.length} issue(s))`,
      details: globalDiag.warnings,
      recommendation:
        'Back up ~/.gemini/config/agy-guard.json and rewrite valid defaults (run `agy-guard doctor --fix --yes`).',
    });
  }

  if (workspaceWarnings.length > 0) {
    findings.push({
      id: 'invalid-workspace-config',
      severity: 'warn',
      fixable: false,
      title: `Invalid workspace .agy-guard.json (${workspaceWarnings.length} issue(s))`,
      details: workspaceWarnings,
      recommendation: 'Fix invalid keys manually in the workspace .agy-guard.json file.',
    });
  }

  if (audit.mcp.unusedActive.length > 0) {
    const unusedTok = audit.mcp.unusedActive.reduce((s, m) => s + m.estIndexTokens, 0);
    findings.push({
      id: 'unused-active-mcp',
      severity: 'warn',
      fixable: false,
      title: `${audit.mcp.unusedActive.length} active MCP server(s) had 0 calls in last ${usageDays}d (~${unusedTok.toLocaleString('en-US')} est. index tok)`,
      details: audit.mcp.unusedActive.map(
        (m) => `${m.server}: ${m.toolCount} tools (~${m.estIndexTokens} index tok, source: ${m.source})`
      ),
      recommendation:
        'Disable unused plugins (`agy plugin disable <name>`) or remove unneeded entries from ~/.gemini/config/mcp_config.json (doctor never edits MCP configs automatically).',
    });
  }

  const unusedNames = new Set(audit.mcp.unusedActive.map((m) => m.server));
  const heavyUsedMcps = audit.mcp.active.filter(
    (m) => m.toolCount >= 50 && !unusedNames.has(m.server)
  );
  if (heavyUsedMcps.length > 0) {
    findings.push({
      id: 'heavy-active-mcp',
      severity: 'info',
      fixable: false,
      title: `${heavyUsedMcps.length} heavy active MCP server(s) (>= 50 tools)`,
      details: heavyUsedMcps.map((m) => `${m.server}: ${m.toolCount} tools (~${m.estIndexTokens} index tok)`),
      recommendation: 'Keep large MCP servers disabled in workflows that do not need them.',
    });
  }

  if (!fs.existsSync(installedManifest)) {
    findings.push({
      id: 'plugin-not-installed',
      severity: 'info',
      fixable: false,
      title: 'antigravity-quota-guard plugin is not installed in ~/.gemini/config/plugins/',
      details: [],
      recommendation: 'Run `agy-guard install` to activate hooks, rules, and skills.',
    });
  }

  const appliedFixes = [];
  const fixErrors = [];

  if (fix) {
    const hasDupRule = findings.some((f) => f.id === 'duplicate-global-rule' && f.fixable);
    if (hasDupRule && fs.existsSync(legacyRulePath) && fs.existsSync(currentRulePath)) {
      try {
        const backupPath = makeBackupPath(legacyRulePath);
        fs.renameSync(legacyRulePath, backupPath);
        appliedFixes.push({
          id: 'duplicate-global-rule',
          action: 'archived-legacy-rule',
          originalPath: legacyRulePath,
          backupPath,
          rollback: `mv "${backupPath}" "${legacyRulePath}"`,
        });
      } catch (err) {
        fixErrors.push({ id: 'duplicate-global-rule', error: err?.message || String(err) });
      }
    }

    const hasBadCfg = findings.some((f) => f.id === 'invalid-user-config');
    if (hasBadCfg && fs.existsSync(userCfgPath)) {
      try {
        const backupPath = makeBackupPath(userCfgPath);
        fs.copyFileSync(userCfgPath, backupPath);
        writePrettyJsonAtomic(userCfgPath, globalDiag.config);
        appliedFixes.push({
          id: 'invalid-user-config',
          action: 'repaired-user-config',
          originalPath: userCfgPath,
          backupPath,
          rollback: `mv "${backupPath}" "${userCfgPath}"`,
        });
      } catch (err) {
        fixErrors.push({ id: 'invalid-user-config', error: err?.message || String(err) });
      }
    }
  }

  const fixableCount = findings.filter((f) => f.fixable).length;
  return {
    schemaVersion: 1,
    command: 'doctor',
    mode: fix ? 'fix' : 'check',
    findings,
    fixableCount,
    appliedFixes,
    fixErrors,
    auditSummary: {
      estTotalColdStartTokens: audit.estTotalColdStartTokens,
      activeMcpCount: audit.mcp.active.length,
      unusedMcpCount: audit.mcp.unusedActive.length,
    },
  };
}

export function maskDoctorHomePaths(report, homeDir = os.homedir()) {
  const candidates = [];
  const addCandidate = (dir) => {
    const cleaned = String(dir || '').replace(/[\\/]+$/, '');
    if (cleaned && !candidates.includes(cleaned)) candidates.push(cleaned);
  };
  addCandidate(homeDir);
  if (homeDir) {
    try {
      const linkTarget = fs.readlinkSync(homeDir);
      addCandidate(path.resolve(path.dirname(homeDir), linkTarget));
    } catch {
      // Not a direct symlink.
    }
    try {
      const real = fs.realpathSync(homeDir);
      addCandidate(real);
      if (real.startsWith('/private/')) {
        const unprefixed = real.slice('/private'.length);
        try {
          if (fs.realpathSync(unprefixed) === real) addCandidate(unprefixed);
        } catch {
          // Ignore if unprefixed alias does not exist.
        }
      }
    } catch {
      // Ignore non-existent synthetic home directories.
    }
  }
  if (!candidates.length) return report;
  // Longest prefix first so /private/var/... matches before /var/...
  candidates.sort((a, b) => b.length - a.length);
  const patterns = candidates.map((home) => {
    const escapedHome = home.split(/[\\/]/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[\\\\/]');
    return new RegExp(
      `(^|[\\s"'\`(=:])${escapedHome}(?=$|[\\\\/\\s"'\`),])`,
      process.platform === 'win32' ? 'gi' : 'g'
    );
  });
  function mask(value, replacement = '$1~') {
    if (typeof value === 'string') {
      let masked = value;
      for (const homePath of patterns) {
        masked = masked.replace(homePath, replacement);
      }
      return masked === value ? value : masked.replace(/\\/g, '/');
    }
    if (Array.isArray(value)) return value.map((item) => mask(item, replacement));
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, mask(child, key === 'rollback' ? '$1$HOME' : replacement)])
      );
    }
    return value;
  }
  const { findings, appliedFixes, fixErrors, auditSummary } = report;
  return {
    ...report,
    findings: mask(findings),
    appliedFixes: mask(appliedFixes),
    fixErrors: mask(fixErrors),
    auditSummary: mask(auditSummary),
  };
}

export function formatDoctorReport(report) {
  const lines = [];
  lines.push('====================================================================');
  lines.push(
    `  agy-guard doctor  |  ${report.mode === 'fix' ? 'Reversible Fix Run' : 'Read-Only Diagnostics'}  (Cold-start est: ~${report.auditSummary.estTotalColdStartTokens.toLocaleString('en-US')} tok)`
  );
  lines.push('====================================================================');
  lines.push('');

  if (report.findings.length === 0) {
    lines.push('No configuration issues detected.');
    return lines.join('\n');
  }

  for (const f of report.findings) {
    const sevTag = f.severity === 'warn' ? '[WARN]' : '[INFO]';
    const fixTag = f.fixable ? '[AUTO-FIXABLE]' : '[MANUAL]      ';
    lines.push(`${sevTag} ${fixTag} ${f.title}`);
    for (const d of f.details) {
      lines.push(`       - ${d}`);
    }
    lines.push(`       Action: ${f.recommendation}`);
  }

  if (report.mode === 'check') {
    lines.push('');
    if (report.fixableCount > 0) {
      lines.push(
        `Summary: ${report.fixableCount} safe auto-fixable item(s) found. Previewed only (no files modified).`
      );
      lines.push(
        'Run `agy-guard doctor --fix` (or `--fix --yes` non-interactively) to archive/repair with backups.'
      );
    } else {
      lines.push('Summary: 0 auto-fixable items; remaining recommendations require manual review.');
    }
  } else {
    lines.push('');
    lines.push(`APPLIED FIXES (${report.appliedFixes.length}, reversible via backup):`);
    if (report.appliedFixes.length === 0) {
      lines.push('   - No auto-fixable items applied.');
    } else {
      for (const a of report.appliedFixes) {
        lines.push(`   - [${a.action}] ${a.originalPath}`);
        lines.push(`     Backup   : ${a.backupPath}`);
        lines.push(`     Rollback : ${a.rollback}`);
      }
    }
    if (report.fixErrors.length > 0) {
      lines.push('');
      lines.push(`FIX ERRORS (${report.fixErrors.length}):`);
      for (const e of report.fixErrors) {
        lines.push(`   - [${e.id}] ${e.error}`);
      }
    }
  }

  return lines.join('\n');
}
