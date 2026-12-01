<img width="1280" height="640" alt="Code_Generated_Image" src="https://github.com/user-attachments/assets/356306a5-ad13-46c4-8159-d59d938f3bee" />

# antigravity-quota-guard (`agy-guard`)

> Local-first **Quota Autopsy**, **Cold-Start Config Auditor**, and **zero-dependency lifecycle hooks** to curb Google Antigravity Orchestrator cache-miss burn.

**Node.js >= 20 · Zero npm dependencies · Zero MCP token overhead · Zero network calls · Fail-open by design.**

---

## Why Orchestrator Mode Drains Quota Faster Than Expected

Measured across 107 real Antigravity sessions (4,023 modern turns with per-turn model telemetry):

| Pattern | Measured Sample (`n = 4,023` turns) | Why It Hurts Quota |
| :--- | :--- | :--- |
| **Model-Swap KV Cache Misses** | Same-model turns (`3,721`): **90.6%** cache hit (18.9K avg uncached) vs. model-swap turns (`195`): **30.4%** cache hit (192.9K avg, **0.0%** median) | Every swap re-processes active context as uncached input (**~10.2x spike**) |
| **Frontier Return Penalty** | Returning from executor to planner (`hydrogen -> neon`, `flash-worker -> orch-neon`) at 150K–590K context | Higher-tier models absorb the cold-cache hit disproportionately |
| **High-Context × Ping-Pong** | 78.5% of swaps occurred above 150K context; 34.4% occurred `<= 3` turns apart | Context bloat multiplies every swap penalty by 5–10x |
| **Serial Turns & Repeated Reads** | 53.0% single-tool turns + repeated identical read requests in the same compaction epoch | Extra turns inflate context and create more swap points |
| **Hidden Cold-Start Tax** | Legacy `~/.gemini/GEMINI.md` + current `~/.gemini/config/GEMINI.md` both loaded + heavy active MCP & skill indexes | Paid on turn 1 **and** re-paid on every 0%-cache model swap |

---

## What `antigravity-quota-guard` Does (and Does Not Do)

**Honest engineering boundary:** Antigravity hooks cannot directly override server-side Orchestrator model routing. Instead, `agy-guard` gives you hard telemetry and controls the multipliers you *can* fix:

1. **Read-Only First: `agy-guard autopsy`**
   - Scans local Antigravity `transcript.jsonl` files (`antigravity`, `antigravity-cli`, `antigravity-ide`).
   - Filters `--days N` at both file and event-timestamp level (`--days 0` or `--all` for full history).
   - Separates **raw uncached input tokens** from **estimated weighted quota impact** and highlights **frontier-return swaps**.
   - **Privacy-safe by default:** Anonymizes session IDs (`session-#1`) and workspace names (`project-#1`) for safe screenshot/text sharing (pass `--verbose` for local IDs/names).
2. **Cold-Start Auditor: `agy-guard audit`**
   - Detects duplicated legacy (`~/.gemini/GEMINI.md`) vs. current (`~/.gemini/config/GEMINI.md`) global rules (`>= 40%` line overlap).
   - Distinguishes configured/active MCP schemas (global, workspace `.agents/mcp_config.json`, enabled plugins) from cached/inactive schema directories on disk.
   - Ranks the **top 5 plugin/user skill-description token sources** so you know exactly which plugins inflate `<skills>`.
3. **Zero-Dependency Live Hooks (`hooks.json`)**
   - **`PreInvocation` (`metadata.user_markdown`):** Uses Antigravity's official `systemMessage: ""` + `metadata.user_markdown` contract to surface inline notices when context crosses 100K/150K/200K, when a heavy model swap fires, or when an unprogressed error loop repeats.
   - **`PreToolUse` + `PostToolUse` Duplicate Read Guard:** Tracks only **confirmed-successful** reads (including `ByteOffset`, `StartLine..EndLine`, `mtime`, `size`, and `payload.cwd` path resolution), automatically resets on `CHECKPOINT`/implicit compaction and after 12 turns, and includes an **automatic retry escape hatch** so the model never resorts to `cat` workarounds.
   - **`PreToolUse` Narrow Read-Only Command Allowlist (`overwrite`):** Adds `--stat` / `-n 20 --oneline` only to bare `git diff`, `git log`, and `git show <ref>` calls with zero pipes/redirects (never appends `| head` or breaks exit codes; disable anytime via `"commandOverwrite": false`).
   - **`PreToolUse` Swarm Gate:** Uses `decision: "ask"` (respecting Antigravity's permission cache) before spawning `>= 2` parallel `/swarm` workers.
   - **`PostToolUse` Progress-Aware Loop Tracker:** Resets error streaks on file edits, passing commands, and new user prompts—never interrupting normal TDD cycles.

---

## Quick Start

### 1. Run Read-Only Diagnosis First (Zero Changes to Antigravity)

```bash
git clone https://github.com/Yaraill/antigravity-quota-guard.git
cd antigravity-quota-guard

# Last 7 days (anonymized for sharing)
node ./bin/agy-guard.mjs autopsy --days 7

# Full history
node ./bin/agy-guard.mjs autopsy --all

# Inspect cold-start rule, MCP & top skill-source bloat
node ./bin/agy-guard.mjs audit
```

### 2. Install as a Native Antigravity Plugin

```bash
# Curated staged install into ~/.gemini/config/plugins/antigravity-quota-guard/
node ./bin/agy-guard.mjs install

# Check install & Antigravity enabled status
node ./bin/agy-guard.mjs status

# Cleanly remove anytime (preserves user config if created)
node ./bin/agy-guard.mjs uninstall
```

Restart Antigravity (or reload plugins) to activate hooks, the ultra-lean `rules/AGENTS.md` (< 450 tokens), and the `quota-autopsy` / `quota-diet` skills.

### 3. Customize Thresholds & Relative Tier Weights

```bash
node ./bin/agy-guard.mjs config --init
```

Edits live in `~/.gemini/config/agy-guard.json` (e.g., set `"commandOverwrite": false` to disable bare `git diff`/`git log` flag rewriting, or `"hardLoopLimit": 5` to opt into automatic loop termination).

---

## Metric Transparency (`lib/pricing.mjs`)

Google does not publish official internal quota multipliers per model. Accordingly:
- **`autopsy` always reports exact raw uncached input tokens first.**
- **Weighted quota impact** is explicitly labeled as a **relative tier estimate** driven by customizable `modelTierWeights` in `~/.gemini/config/agy-guard.json` (defaults: `carbon/opus: 4.0`, `argon: 2.5`, `orchestrator: 2.2`, `neon/sonnet/pro: 2.0`, `hydrogen: 0.75`, `flash: 0.5`). Adjust these weights anytime to match your plan and observations.

---

## Security & Performance Architecture (2-Minute Audit)

- **Zero dependencies & zero network calls:** Uses only Node.js built-ins (`node:fs`, `node:os`, `node:path`, `node:crypto`).
- **Private session cache:** Stored in a per-user `0700` directory inside `os.tmpdir()` with `0600` files, auto-expiring after 24h. Stores only **SHA-256 path hashes** and **argument-free executable labels**—never raw file paths, command arguments, or secrets.
- **Serialized + atomic writes:** Uses a per-session lockfile (`wx` with stale-lock recovery) plus `<file>.<pid>.<rand>.tmp` + `renameSync` (with short Windows `EBUSY` retries).
- **Bounded incremental parsing:** Tracks file identity + byte offset with a 4 MB cap per delta read so 100 MB+ transcripts stay well within the 5-second hook timeout.
- **Strict fail-open:** Any error, lock contention, or failed state persistence returns `{"decision":"allow"}` (`PreToolUse`) or `{}` and exits `0`.

---

## Running Tests

```bash
npm test
# or
node --test
```

## License

[MIT](./LICENSE)
