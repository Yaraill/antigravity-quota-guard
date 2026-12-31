import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAutopsy } from './autopsy.mjs';
import { loadConfig } from './config.mjs';

const VALID_FORMATS = new Set(['csv', 'json', 'md', 'markdown']);

/**
 * RFC-4180 CSV cell escaping with spreadsheet formula-injection protection.
 */
export function csvCell(value) {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsv(sessions) {
  const headers = [
    'session_id',
    'project',
    'is_git_project',
    'turns',
    'tasks',
    'swaps',
    'raw_uncached',
    'cache_read',
    'output_tokens',
    'cache_hit_pct',
    'weighted_score',
    'avg_context_tokens',
    'telemetry_gap',
  ];
  const lines = [headers.join(',')];
  for (const s of sessions) {
    lines.push(
      [
        csvCell(s.id),
        csvCell(s.project),
        csvCell(Boolean(s.isGitProject)),
        csvCell(s.turns),
        csvCell(s.tasks ?? 0),
        csvCell(s.swaps),
        csvCell(s.rawUncached),
        csvCell(s.cacheRead ?? 0),
        csvCell(s.outputTokens ?? 0),
        csvCell(Number(s.cacheHitPct || 0).toFixed(2)),
        csvCell(s.weightedUncached ?? 0),
        csvCell(s.avgContextTokens ?? 0),
        csvCell(Boolean(s.telemetryGap)),
      ].join(',')
    );
  }
  return lines.join('\n') + '\n';
}

function buildMarkdown(report) {
  const { meta, cacheAndSwaps: cs, projects, sessions, dataQuality } = report;
  const scopeLabel = meta.days ? `Last ${meta.days} days` : 'All time';
  const lines = [];
  lines.push(`# Antigravity Quota Guard Export (${scopeLabel})`);
  lines.push('');
  lines.push(
    `- **Privacy mode:** ${meta.verbose ? 'verbose (local names shown)' : 'anonymized (safe to share)'}`
  );
  lines.push(
    `- **Sessions / Modern Turns:** ${meta.modernSessions} / ${meta.totalModernTurns} (Swaps: ${cs.swapTurns})`
  );
  lines.push(
    `- **Raw Uncached Input:** ${cs.totalRawUncached.toLocaleString('en-US')} | **Est. Weighted Score:** ~${cs.totalWeightedModern.toLocaleString('en-US')} *(relative tier estimate, not official quota)*`
  );
  lines.push(
    `- **Telemetry Coverage:** ${dataQuality.telemetryCoveragePct.toFixed(1)}% (missing token turns: ${dataQuality.missingTelemetryTurns}, gap sessions: ${dataQuality.telemetryGapSessions})`
  );
  for (const [key, label] of [
    ['partialTelemetryTurns', 'Partial telemetry turns'],
    ['unreadableFiles', 'Unreadable files'],
    ['oversizedLinesSkipped', 'Oversized lines skipped'],
  ]) {
    if (dataQuality[key]) lines.push(`- ${label}: ${dataQuality[key]}`);
  }
  lines.push('');
  lines.push('## Projects');
  lines.push('');
  lines.push('| Project | Sessions | Turns | Swaps | Raw Uncached | Cache Hit% | Est. Weighted |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const p of projects) {
    lines.push(
      `| ${p.project.replace(/\|/g, '\\|')} | ${p.sessions} | ${p.turns} | ${p.swaps} | ${p.rawUncached.toLocaleString('en-US')} | ${p.cacheHitPct.toFixed(1)}% | ~${p.weightedScore.toLocaleString('en-US')} |`
    );
  }
  lines.push('');
  lines.push('## Sessions');
  lines.push('');
  lines.push('| Session | Project | Turns | Swaps | Raw Uncached | Cache Hit% | Avg Context |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const s of sessions) {
    lines.push(
      `| ${s.id.replace(/\|/g, '\\|')} | ${s.project.replace(/\|/g, '\\|')} | ${s.turns} | ${s.swaps} | ${s.rawUncached.toLocaleString('en-US')} | ${s.cacheHitPct.toFixed(1)}% | ${s.avgContextTokens.toLocaleString('en-US')} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

export function runExport({
  homeDir = os.homedir(),
  format = 'csv',
  days = 30,
  all = false,
  verbose = false,
  outFile = null,
  config = loadConfig(),
  transcriptFiles = null,
  nowMs = Date.now(),
} = {}) {
  const normFmt = String(format || 'csv').trim().toLowerCase();
  if (!VALID_FORMATS.has(normFmt)) {
    throw new Error(`Unsupported export format "${format}". Expected one of: csv, json, md.`);
  }

  const report = runAutopsy({
    homeDir,
    days,
    all,
    verbose,
    config,
    transcriptFiles,
    nowMs,
  });

  let content;
  const canonicalFormat = normFmt === 'markdown' ? 'md' : normFmt;
  if (canonicalFormat === 'csv') {
    content = buildCsv(report.sessions || []);
  } else if (canonicalFormat === 'json') {
    content =
      JSON.stringify(
        {
          schemaVersion: 1,
          command: 'export',
          exportedAt: new Date(nowMs).toISOString(),
          anonymized: !verbose,
          meta: report.meta,
          dataQuality: report.dataQuality,
          cacheAndSwaps: report.cacheAndSwaps,
          projects: report.projects,
          sessions: report.sessions,
          pricingDisclaimer: report.pricingDisclaimer,
        },
        null,
        2
      ) + '\n';
  } else {
    content = buildMarkdown(report);
  }

  let resolvedOut = null;
  if (outFile) {
    resolvedOut = path.resolve(outFile);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, content, 'utf8');
  }

  return {
    format: canonicalFormat,
    dataQuality: report.dataQuality,
    anonymized: !verbose,
    rowCount: (report.sessions || []).length,
    projectCount: (report.projects || []).length,
    outFile: resolvedOut,
    content,
  };
}
