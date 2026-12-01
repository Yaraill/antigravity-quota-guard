import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getGeminiRoot } from './paths.mjs';

const RULE_FILE_LIMIT_BYTES = 24_000;
const RULE_TOTAL_BUDGET_TOKENS = 20_000;
const DUPLICATE_SIMILARITY_THRESHOLD = 0.4;

function sanitizeLabel(str) {
  return String(str || '').replace(/[\x00-\x1f\x7f]/g, '');
}

function estimateTokens(bytes) {
  return Math.round(bytes / 4);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Computes Jaccard similarity on normalized non-empty lines to detect
 * duplicated legacy vs. current global rule files (even with LF/CRLF differences).
 */
export function computeLineSimilarity(textA, textB) {
  const toSet = (t) =>
    new Set(
      String(t || '')
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 3)
    );
  const a = toSet(textA);
  const b = toSet(textB);
  if (a.size === 0 || b.size === 0) return 0;
  let intersect = 0;
  for (const line of a) {
    if (b.has(line)) intersect += 1;
  }
  const union = a.size + b.size - intersect;
  return union > 0 ? intersect / union : 0;
}

function findWorkspaceRulesAndMcp(startCwd) {
  if (!startCwd) return { rules: [], workspaceMcpServers: new Set() };
  const rules = [];
  const seen = new Set();
  const workspaceMcpServers = new Set();
  let dir = path.resolve(startCwd);

  for (let depth = 0; depth < 20; depth++) {
    for (const fname of ['GEMINI.md', 'AGENTS.md']) {
      const candidate = path.join(dir, fname);
      if (!seen.has(candidate) && fs.existsSync(candidate)) {
        try {
          const st = fs.statSync(candidate);
          if (st.isFile()) {
            seen.add(candidate);
            rules.push({
              path: candidate,
              bytes: st.size,
              estTokens: estimateTokens(st.size),
              overFileCap: st.size > RULE_FILE_LIMIT_BYTES,
            });
          }
        } catch {
          // ignore
        }
      }
    }

    for (const agentsDirName of ['.agents', '.agent']) {
      const agentsRulesDir = path.join(dir, agentsDirName, 'rules');
      if (fs.existsSync(agentsRulesDir)) {
        try {
          for (const f of fs.readdirSync(agentsRulesDir)) {
            if (!f.endsWith('.md')) continue;
            const candidate = path.join(agentsRulesDir, f);
            if (seen.has(candidate)) continue;
            const st = fs.statSync(candidate);
            if (st.isFile()) {
              seen.add(candidate);
              rules.push({
                path: candidate,
                bytes: st.size,
                estTokens: estimateTokens(st.size),
                overFileCap: st.size > RULE_FILE_LIMIT_BYTES,
              });
            }
          }
        } catch {
          // ignore
        }
      }

      const wsMcpCfg = readJsonSafe(path.join(dir, agentsDirName, 'mcp_config.json'));
      if (wsMcpCfg?.mcpServers && typeof wsMcpCfg.mcpServers === 'object') {
        for (const name of Object.keys(wsMcpCfg.mcpServers)) {
          workspaceMcpServers.add(name);
        }
      }
    }

    if (fs.existsSync(path.join(dir, '.git'))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return { rules, workspaceMcpServers };
}

function resolvePluginStates(geminiRoot) {
  const configDir = path.join(geminiRoot, 'config');
  const mainConfig = readJsonSafe(path.join(configDir, 'config.json')) || {};
  const pluginConfigMap =
    mainConfig.plugins && typeof mainConfig.plugins === 'object' ? mainConfig.plugins : {};
  const pluginsDir = path.join(configDir, 'plugins');

  const plugins = new Map();
  if (!fs.existsSync(pluginsDir)) return { plugins, mainConfig };

  let entries = [];
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return { plugins, mainConfig };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirName = entry.name;
    const pluginPath = path.join(pluginsDir, dirName);
    const manifest = readJsonSafe(path.join(pluginPath, 'plugin.json')) || {};
    const cfgEntry = pluginConfigMap[dirName];

    let enabled;
    if (cfgEntry && typeof cfgEntry.enabled === 'boolean') {
      enabled = cfgEntry.enabled;
    } else if (typeof manifest.disabled === 'boolean') {
      enabled = !manifest.disabled;
    } else {
      enabled = true;
    }

    const mcpCfg = readJsonSafe(path.join(pluginPath, 'mcp_config.json'));
    const mcpServers =
      mcpCfg?.mcpServers && typeof mcpCfg.mcpServers === 'object'
        ? Object.keys(mcpCfg.mcpServers)
        : [];

    plugins.set(dirName, {
      dirName,
      name: manifest.name || dirName,
      enabled,
      pluginPath,
      mcpServers,
    });
  }

  return { plugins, mainConfig };
}

function collectSkillDescriptionBytes(skillsRoot) {
  let count = 0;
  let descBytes = 0;
  if (!fs.existsSync(skillsRoot)) return { count, descBytes };

  let entries = [];
  try {
    entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
  } catch {
    return { count, descBytes };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillMd = path.join(skillsRoot, entry.name, 'SKILL.md');
    if (!fs.existsSync(skillMd)) continue;
    try {
      const head = fs.readFileSync(skillMd, 'utf8').slice(0, 1500);
      const fm = head.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      const descLine = fm ? fm[1] : head.slice(0, 300);
      count += 1;
      descBytes += Buffer.byteLength(descLine, 'utf8') + entry.name.length + 24;
    } catch {
      // ignore
    }
  }
  return { count, descBytes };
}

export function runAudit({ homeDir = os.homedir(), cwd = process.cwd() } = {}) {
  const geminiRoot = getGeminiRoot(homeDir);
  const configDir = path.join(geminiRoot, 'config');

  // 1. Global & Workspace Rules
  const globalRuleCandidates = [
    { label: '~/.gemini/GEMINI.md', role: 'legacy', path: path.join(geminiRoot, 'GEMINI.md') },
    { label: '~/.gemini/config/GEMINI.md', role: 'current', path: path.join(configDir, 'GEMINI.md') },
    { label: '~/.gemini/config/AGENTS.md', role: 'current', path: path.join(configDir, 'AGENTS.md') },
  ];

  const globalRules = [];
  const globalContents = new Map();
  for (const c of globalRuleCandidates) {
    if (!fs.existsSync(c.path)) continue;
    try {
      const st = fs.statSync(c.path);
      if (!st.isFile()) continue;
      const text = fs.readFileSync(c.path, 'utf8');
      globalContents.set(`${c.role}:${c.label}`, text);
      globalRules.push({
        label: c.label,
        role: c.role,
        bytes: st.size,
        estTokens: estimateTokens(st.size),
        overFileCap: st.size > RULE_FILE_LIMIT_BYTES,
      });
    } catch {
      // ignore
    }
  }

  let duplicateGlobalRule = null;
  let coexistingGlobalRules = null;
  const legacyRule = globalRules.find((r) => r.label === '~/.gemini/GEMINI.md');
  const currentRule = globalRules.find((r) => r.label === '~/.gemini/config/GEMINI.md');
  if (legacyRule && currentRule) {
    const sim = computeLineSimilarity(
      globalContents.get('legacy:~/.gemini/GEMINI.md'),
      globalContents.get('current:~/.gemini/config/GEMINI.md')
    );
    const similarityPct = Math.round(sim * 100);
    if (sim >= DUPLICATE_SIMILARITY_THRESHOLD) {
      duplicateGlobalRule = {
        similarityPct,
        wastedTokensEst: Math.min(legacyRule.estTokens, currentRule.estTokens),
        files: [legacyRule.label, currentRule.label],
      };
    } else {
      coexistingGlobalRules = {
        similarityPct,
        files: [legacyRule.label, currentRule.label],
      };
    }
  }

  const { rules: workspaceRules, workspaceMcpServers } = findWorkspaceRulesAndMcp(cwd);
  const totalRuleTokens =
    globalRules.reduce((s, r) => s + r.estTokens, 0) +
    workspaceRules.reduce((s, r) => s + r.estTokens, 0);

  // 2. MCP Tool Schemas (Configured/Active vs. Cached/Inactive)
  const { plugins } = resolvePluginStates(geminiRoot);
  const userMcpCfg = readJsonSafe(path.join(configDir, 'mcp_config.json'));
  const userMcpNames = new Set([
    ...(userMcpCfg?.mcpServers && typeof userMcpCfg.mcpServers === 'object'
      ? Object.keys(userMcpCfg.mcpServers)
      : []),
    ...workspaceMcpServers,
  ]);

  const activeMcpKeys = new Set(userMcpNames);
  const disabledPluginPrefixes = [];
  const enabledPluginPrefixes = [];
  for (const p of plugins.values()) {
    const prefixes = [p.dirName, p.name].filter(Boolean);
    for (const s of p.mcpServers) {
      if (p.enabled) {
        activeMcpKeys.add(s);
        activeMcpKeys.add(`${p.dirName}_${s}`);
        activeMcpKeys.add(`${p.name}_${s}`);
      }
    }
    if (p.enabled) enabledPluginPrefixes.push(...prefixes);
    else disabledPluginPrefixes.push(...prefixes);
  }

  const mcpDir = path.join(geminiRoot, 'antigravity', 'mcp');
  const activeMcps = [];
  const inactiveMcps = [];

  if (fs.existsSync(mcpDir)) {
    let dirs = [];
    try {
      dirs = fs.readdirSync(mcpDir, { withFileTypes: true });
    } catch {
      dirs = [];
    }

    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const dirPath = path.join(mcpDir, d.name);
      let toolCount = 0;
      let schemaBytes = 0;
      try {
        for (const f of fs.readdirSync(dirPath)) {
          if (!f.endsWith('.json')) continue;
          const st = fs.statSync(path.join(dirPath, f));
          if (st.isFile()) {
            toolCount += 1;
            schemaBytes += st.size;
          }
        }
      } catch {
        continue;
      }

      const name = sanitizeLabel(d.name);
      const isUser = userMcpNames.has(d.name);
      const isDisabledPrefix = disabledPluginPrefixes.some(
        (p) => d.name === p || d.name.startsWith(`${p}_`)
      );
      const isEnabledMatch =
        isUser ||
        activeMcpKeys.has(d.name) ||
        enabledPluginPrefixes.some((p) => d.name === p || d.name.startsWith(`${p}_`));

      const entry = {
        server: name,
        toolCount,
        schemaBytes,
        estIndexTokens: toolCount * 12 + 20,
        source: isUser ? 'configured-mcp' : isEnabledMatch ? 'enabled-plugin' : 'cached-inactive',
      };

      if (isEnabledMatch && !isDisabledPrefix) {
        activeMcps.push(entry);
      } else {
        inactiveMcps.push(entry);
      }
    }
  }

  activeMcps.sort((a, b) => b.toolCount - a.toolCount);
  inactiveMcps.sort((a, b) => b.schemaBytes - a.schemaBytes);

  // 3. Installed Skills & Plugins (with per-source token breakdown)
  const skillSources = [];
  const userSkills = collectSkillDescriptionBytes(path.join(configDir, 'skills'));
  if (userSkills.count > 0) {
    skillSources.push({
      source: 'user (~/.gemini/config/skills)',
      kind: 'user',
      skillCount: userSkills.count,
      estTokens: estimateTokens(userSkills.descBytes),
    });
  }

  let pluginSkillCount = 0;
  let pluginSkillBytes = 0;
  let enabledPluginCount = 0;
  let disabledPluginCount = 0;

  for (const p of plugins.values()) {
    if (p.enabled) {
      enabledPluginCount += 1;
      const s = collectSkillDescriptionBytes(path.join(p.pluginPath, 'skills'));
      pluginSkillCount += s.count;
      pluginSkillBytes += s.descBytes;
      if (s.count > 0) {
        skillSources.push({
          source: `plugin:${sanitizeLabel(p.dirName)}`,
          kind: 'plugin',
          skillCount: s.count,
          estTokens: estimateTokens(s.descBytes),
        });
      }
    } else {
      disabledPluginCount += 1;
    }
  }

  skillSources.sort((a, b) => b.estTokens - a.estTokens);

  const totalSkills = userSkills.count + pluginSkillCount;
  const estSkillIndexTokens = estimateTokens(userSkills.descBytes + pluginSkillBytes);
  const estMcpIndexTokens = activeMcps.reduce((s, m) => s + m.estIndexTokens, 0);
  const estTotalColdStartTokens = totalRuleTokens + estMcpIndexTokens + estSkillIndexTokens;

  return {
    rules: {
      globalRules,
      workspaceRules: workspaceRules.map((r) => ({
        name: sanitizeLabel(path.basename(r.path)),
        bytes: r.bytes,
        estTokens: r.estTokens,
        overFileCap: r.overFileCap,
      })),
      duplicateGlobalRule,
      coexistingGlobalRules,
      totalRuleTokens,
      budgetTokens: RULE_TOTAL_BUDGET_TOKENS,
    },
    mcp: {
      active: activeMcps,
      activeToolTotal: activeMcps.reduce((s, m) => s + m.toolCount, 0),
      activeSchemaBytes: activeMcps.reduce((s, m) => s + m.schemaBytes, 0),
      estActiveIndexTokens: estMcpIndexTokens,
      inactiveCount: inactiveMcps.length,
      inactiveSchemaBytes: inactiveMcps.reduce((s, m) => s + m.schemaBytes, 0),
    },
    skillsAndPlugins: {
      enabledPlugins: enabledPluginCount,
      disabledPlugins: disabledPluginCount,
      totalCustomSkills: totalSkills,
      estSkillIndexTokens,
      topSkillSources: skillSources.slice(0, 5),
    },
    estTotalColdStartTokens,
  };
}

function fmtKB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function formatAuditReport(audit) {
  const lines = [];
  lines.push('====================================================================');
  lines.push('  agy-guard audit  |  Cold-Start Context & Config Bloat Check');
  lines.push('====================================================================');

  lines.push('');
  lines.push(
    `1. GLOBAL & WORKSPACE RULES (Est. ${audit.rules.totalRuleTokens.toLocaleString('en-US')} / ${audit.rules.budgetTokens.toLocaleString('en-US')} token budget)`
  );
  if (audit.rules.duplicateGlobalRule) {
    const dup = audit.rules.duplicateGlobalRule;
    lines.push(
      `   [WARN] DUPLICATE GLOBAL RULE DETECTED (${dup.similarityPct}% line overlap)`
    );
    lines.push(
      `          Both ${dup.files[0]} and ${dup.files[1]} exist on disk.`
    );
    lines.push(
      `          Because they resolve to different paths, Antigravity can load both (~${dup.wastedTokensEst.toLocaleString('en-US')} tok est. overlap).`
    );
  } else if (audit.rules.coexistingGlobalRules) {
    const co = audit.rules.coexistingGlobalRules;
    lines.push(
      `   [INFO] Both legacy and current global rules exist (${co.similarityPct}% overlap) - verify both are intended.`
    );
  }
  for (const r of audit.rules.globalRules) {
    const flag = r.overFileCap ? ' [OVER 24KB CAP]' : '';
    lines.push(
      `   - ${r.label.padEnd(32)} ${fmtKB(r.bytes).padStart(8)}  (~${r.estTokens.toLocaleString('en-US')} tok) [${r.role}]${flag}`
    );
  }
  if (audit.rules.workspaceRules.length === 0) {
    lines.push('   - Workspace rules (from cwd): none found');
  } else {
    for (const r of audit.rules.workspaceRules) {
      lines.push(
        `   - workspace/${r.name.padEnd(22)} ${fmtKB(r.bytes).padStart(8)}  (~${r.estTokens.toLocaleString('en-US')} tok)`
      );
    }
  }

  lines.push('');
  lines.push(
    `2. MCP TOOL SCHEMAS (Configured/Active: ${audit.mcp.active.length} servers, ${audit.mcp.activeToolTotal} tools, ${fmtKB(audit.mcp.activeSchemaBytes)})`
  );
  if (audit.mcp.active.length === 0) {
    lines.push('   - No configured MCP server schemas detected.');
  } else {
    for (const m of audit.mcp.active) {
      const level = m.toolCount >= 50 ? '[HIGH]' : m.toolCount >= 20 ? '[MED] ' : '[OK]  ';
      lines.push(
        `   ${level} ${m.server.padEnd(30)} ${String(m.toolCount).padStart(3)} tools  ${fmtKB(m.schemaBytes).padStart(9)}  (~${m.estIndexTokens} index tok)`
      );
    }
  }
  if (audit.mcp.inactiveCount > 0) {
    lines.push(
      `   [INFO] Cached/inactive schema dirs on disk: ${audit.mcp.inactiveCount} dirs (${fmtKB(audit.mcp.inactiveSchemaBytes)})`
    );
  }

  lines.push('');
  lines.push('3. INSTALLED PLUGINS & SKILLS');
  lines.push(
    `   - Plugins: ${audit.skillsAndPlugins.enabledPlugins} enabled, ${audit.skillsAndPlugins.disabledPlugins} disabled`
  );
  lines.push(
    `   - Custom skill descriptions: ${audit.skillsAndPlugins.totalCustomSkills} (~${audit.skillsAndPlugins.estSkillIndexTokens.toLocaleString('en-US')} tok in <skills> index)`
  );
  if (audit.skillsAndPlugins.topSkillSources.length > 0) {
    lines.push('   - Top skill token sources:');
    for (const src of audit.skillsAndPlugins.topSkillSources) {
      lines.push(
        `       * ${src.source.padEnd(32)} ${String(src.skillCount).padStart(3)} skill(s)  (~${src.estTokens.toLocaleString('en-US')} tok)`
      );
    }
  }

  lines.push('');
  lines.push(
    `ESTIMATED CUSTOM COLD-START TAX: ~${audit.estTotalColdStartTokens.toLocaleString('en-US')} tokens`
  );
  lines.push(
    '  (Paid on turn 1 of every session AND re-paid on every 0%-cache Orchestrator model swap.)'
  );

  return lines.join('\n');
}
