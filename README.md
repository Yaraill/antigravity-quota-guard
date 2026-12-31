<img width="1280" height="640" alt="Code_Generated_Image" src="https://github.com/user-attachments/assets/356306a5-ad13-46c4-8159-d59d938f3bee" />

# antigravity-quota-guard (`agy-guard`)

[![npm version](https://img.shields.io/npm/v/antigravity-quota-guard.svg)](https://www.npmjs.com/package/antigravity-quota-guard)
[![Test & Package](https://github.com/Yaraill/antigravity-quota-guard/actions/workflows/test.yml/badge.svg)](https://github.com/Yaraill/antigravity-quota-guard/actions/workflows/test.yml)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Inspect local Antigravity transcripts for cache misses and token burn, audit cold-start configuration, and activate fail-open hooks to curb duplicate tool work.

## Quick Start

With Node.js 20 or newer, run a diagnosis against the Antigravity logs already on your machine.

```bash
npx antigravity-quota-guard autopsy --days 7
npx antigravity-quota-guard audit
npx antigravity-quota-guard budget status
```

These commands read local files. The CLI uses Node.js built-ins and makes zero network calls after launch. `npx` can download the package on first use.

Install the CLI globally with `npm i -g antigravity-quota-guard`. To activate the hooks in Antigravity, install the plugin and reload Antigravity.

```bash
agy plugin install https://github.com/Yaraill/antigravity-quota-guard
```

## Synthetic Demo & Sample Output

The [synthetic transcript](examples/synthetic-transcript.jsonl) records four turns in a fictional inventory app. Autopsy counts a frontier return, one duplicate read out of two read requests and a checkpoint. The handoff shows the edited file and the passing test command.

- [Expected autopsy JSON](examples/expected-autopsy.json)
- [Expected handoff Markdown](examples/expected-handoff.md)

Try the handoff from a local clone.

```bash
node ./bin/agy-guard.mjs handoff --session examples/synthetic-transcript.jsonl
```

The expected files use a fixed evaluation time. The live command reports the current time.

## Measured Benchmarks

Measured across 107 real Antigravity sessions (4,023 modern turns with per-turn model telemetry):

| Pattern | Measured Sample (`n = 4,023` turns) | Why It Hurts Quota |
| :--- | :--- | :--- |
| **Model-Swap KV Cache Misses** | Same-model turns (`3,721`): **90.6%** cache hit (18.9K avg uncached) vs. model-swap turns (`195`): **30.4%** cache hit (192.9K avg, **0.0%** median) | Every swap re-processes active context as uncached input (**~10.2x spike**) |
| **Frontier Return Penalty** | Returning from executor to planner (`hydrogen -> neon`, `flash-worker -> orch-neon`) at 150K–590K context | Higher-tier models absorb the cold-cache hit disproportionately |
| **High-Context × Ping-Pong** | 78.5% of swaps occurred above 150K context; 34.4% occurred `<= 3` turns apart | Context bloat multiplies every swap penalty by 5–10x |
| **Serial Turns & Repeated Reads** | 53.0% single-tool turns + repeated identical read requests in the same compaction epoch | Extra turns inflate context and create more swap points |
| **Hidden Cold-Start Tax** | Legacy `~/.gemini/GEMINI.md` + current `~/.gemini/config/GEMINI.md` both loaded + heavy active MCP & skill indexes | Paid on turn 1 **and** re-paid on every 0%-cache model swap |

---

## Commands & v0.6.0 Additions

- JSON reports identify their format with `schemaVersion: 1` and their producer with `command`. Existing report fields stay at the top level. JSON exports carry the same metadata on stdout and in files. `agy-guard config` prints raw config JSON ready to save as `agy-guard.json`.
- Autopsy suggests an `idleColdCacheWarnMinutes` value when local telemetry shows a sustained drop in cache hits. Five or more samples per qualifying gap are required. The analysis prefers turns following at least 80,000 input tokens when there are enough samples. You apply any suggested value yourself.
- Stats keeps anonymous guard counters for up to 30 UTC days. Compare includes recorded, completed UTC days that fit entirely inside each window. Both show blocks and escape-hatch retries separately.
- `handoff --json --out <file>` writes the same anonymized Markdown included in the JSON. Plain Markdown remains paste-ready with local paths, redacted prompts and commands, and a Git snapshot when available.
- `stats --reset --json` shows the stats path relative to `~`. `doctor --json` masks home-directory prefixes in its findings and fixes. Add `--verbose` to either command or to JSON handoff to include local details.

### CLI command reference

Run `agy-guard --version` or `agy-guard -v` to print the CLI version. Add `--help` or `-h` after any command for its options. `agy-guard status --json` compares the installed plugin with the CLI and reports version drift. Use `--verbose` to include local paths.

`agy-guard explain` shows which settings came from defaults, global config or the workspace. It lists rejected overrides without writing files. After `mode saver --workspace`, check the effective values. Global policy can keep command rewriting and hard loop stops off. Both loop thresholds accept 2 to 16 errors. Set `hardLoopLimit` to 0 to disable stops.

| Command | Purpose | Key Flags |
| :--- | :--- | :--- |
| `agy-guard autopsy` | Cache hit, model-swap breakdown, idle-gap TTL & heaviest sessions | `--days N`, `--all`, `--verbose`, `--json` |
| `agy-guard explain` | Show effective settings and workspace trust | `--cwd <dir>`, `--json`, `--verbose` |
| `agy-guard usage` | Per-project (Git root) & heaviest user-prompt task token usage | `--project <name>`, `--days N`, `--all`, `--verbose`, `--json` |
| `agy-guard budget status` | 1h/5h pace, spike alert & opt-in local daily/weekly uncached budgets | `--json` |
| `agy-guard burn` | Rolling N-hour burn-rate (default 5h window) | `--hours N`, `--json` |
| `agy-guard handoff` | Zero-token `<= 35`-line Markdown session handoff with secret redaction | `--session <id>`, `--out <file>`, `--json`, `--verbose` |
| `agy-guard compare` | Side-by-side N-day before vs. after guard comparison | `--days N`, `--since YYYY-MM-DD`, `--json` |
| `agy-guard export` | Anonymized CSV / JSON / Markdown usage report export | `--format csv\|json\|md`, `--days N`, `--all`, `--verbose`, `--out <file>` |
| `agy-guard audit` | Duplicate global `GEMINI.md`, active/unused MCP & top skill bloat check | `--cwd <dir>`, `--days N`, `--json` |
| `agy-guard doctor` | Actionable config/rule diagnostics (opt-in safe backup & fix) | `--fix --yes`, `--cwd <dir>`, `--days N`, `--json`, `--verbose` |
| `agy-guard stats` | Anonymous hook counters, avoided read tokens & telemetry gaps | `--reset`, `--json`, `--verbose` |
| `agy-guard mode <profile>` | Apply preset (`observe`, `balanced`, `saver`, `performance`) | `--workspace` |
| `agy-guard config` | Print effective merged config or initialize global config | `--init`, `--cwd <dir>`, `--verbose` |
| `agy-guard status` | Check installation and version drift | `--cwd <dir>`, `--json`, `--verbose` |
| `agy-guard install` / `uninstall` | Install or remove the plugin | |

### Reading the reports

- `agy-guard usage --project <name>` filters projects, totals and tasks by alias or folder name. Matching ignores case and accepts substrings. Try `agy-guard usage --project "project-#2"`. With `--verbose`, separate repositories named `app` can appear as `a/app` and `b/app`. Worktrees share a project.
- `autopsy`, `usage`, `budget`, `burn`, both sides of `compare` and JSON `export` include `dataQuality`. `measuredTurns` includes `partialTelemetryTurns` with only one input field. `missingTelemetryTurns` counts modern turns with neither. `coveragePct` and `telemetryCoveragePct` count the percentage with both fields. Check `unreadableFiles`, `oversizedLinesSkipped` (over 4 MiB) and `telemetryGapSessions` for gaps across scanned files.
- Budget ETA assumes the last 1h or 5h pace continues. Older usage expires in 15-minute intervals for the last 24h and hourly intervals for the last 7 days. At a positive pace, "not projected" means the rolling total stays below the limit throughout the window.
- `handoff` matches results by call ID, skips failed edits and marks ambiguous parallel commands `UNKNOWN`. When a transcript omits edit results, a turn without an error counts as success. Review the Markdown before pasting it into another thread. `handoff --json` hides local details unless you pass `--verbose`.
- `doctor --fix` archives legacy rules only when the current file contains every distinct trimmed legacy line longer than three characters. It leaves partial matches for manual review and prints rollback instructions for archived files.

---

### Example terminal reports

```text
====================================================================
  agy-guard autopsy  |  Last 7 days  (92 modern sessions, 2,021 turns)
====================================================================

1. CACHE & MODEL-SWAP AUTOPSY (Raw Uncached Input Tokens)
   Same-model turns  (1,930):  avg  10.7K uncached  |  92.6% cache hit
   Model-swap turns  (    7):  avg  51.3K uncached  |  22.3% cache hit  (4.8x penalty)
   Swap median: 44.3K uncached  |  0.0% median cache hit
   Swap breakdown by transition type (count | raw uncached | ~est. weighted swap impact):
     * Thinking-tier shift :   5x  218.6K raw  |  29.4% cache hit  |  ~49.6%
     * Frontier-return     :   1x   81.1K raw  |  12.5% cache hit  |  ~36.9%
     * Delegation          :   1x   59.4K raw  |   0.0% cache hit  |  ~13.5%

5. EMPIRICAL IDLE-GAP KV CACHE TTL (Same Model+Tier, Compactions Excluded)
   Gap       n       Avg Hit%    Med Hit%    Avg Uncached
   <2m         1705       95.2%       96.7%           6.9K
   15-30m        13       74.0%       95.0%          32.4K
   60m+          28        3.9%        0.0%         150.1K
   -> Observed drop-off: median cache hit falls from 96.7% (<2m) to 0.0% at 60m+ (n=28).
   -> Consider setting "idleColdCacheWarnMinutes": 60. Median cache hit fell from 98.1% (<2m) to 0.0% at 60m+ (n=20, high-context >=80k).

6. LAST 5H ROLLING BURN-RATE (Antigravity 5h Window)
   - 4 sess / 59 turns (0 swaps):  661.9K raw (~132.4K/hr)  |  ~1.32M est. weighted (~264.8K/hr)
```

<details>
<summary>Sample <code>agy-guard budget status</code> output</summary>

```text
====================================================================
  agy-guard budget status  |  Local Token Budgets & Pace Estimate
====================================================================
ETA assumes a constant pace as older usage leaves each rolling window.
Rolling pace   : 1h = 418.4K/hr  |  5h avg = 132.4K/hr  (5h cache hit: 91.0%)
Spike notice   : Last-1h burn rate is >1.5x above your 5h average.

1. DAILY UNCACHED BUDGET (Last 24h)
   Used: 4.93M raw uncached  |  Limit: not configured
   Set "dailyUncachedBudgetTokens" in ~/.gemini/config/agy-guard.json (e.g. 500000) to enable tracking.

2. WEEKLY UNCACHED BUDGET (Last 7d)
   Used: 23.09M raw uncached  |  Limit: not configured
   Set "weeklyUncachedBudgetTokens" in ~/.gemini/config/agy-guard.json (e.g. 3000000) to enable tracking.

* Local user-defined token budget estimate from transcript logs — NOT an official Antigravity subscription quota percentage.
```

</details>

---

## How the guard works

**Honest engineering boundary:** Antigravity hooks cannot directly override server-side Orchestrator model routing. Instead, `agy-guard` gives you hard telemetry and controls the multipliers you *can* fix:

1. **Read-Only Telemetry (`autopsy`, `usage`, `budget`, `burn`, `compare`, `export`)**
   - Scans local Antigravity `transcript.jsonl` files (`antigravity`, `antigravity-cli`, `antigravity-ide`), distinguishing **missing token telemetry (`null`) from true `0` tokens** so incomplete rows never skew cache-hit or token averages.
   - Separates transitions into **thinking-tier shift** (same family, e.g. `neon-medium -> neon-high`), **frontier return** (lower to higher cost family), **delegation** (higher to lower family), and **lateral / unknown swap** (equal-weight or unmapped cross-family moves).
   - Computes **single-model (`<= 1 swap`) vs. multi-swap (`>= 2 swaps`)** session stats, an **empirical idle-gap KV cache TTL** table (`<2m` to `60m+`, compactions excluded — observed from your logs, not an official Google TTL), and a rolling **5-hour burn-rate**.
   - Groups usage by canonical Git repository root (deduplicating `git worktree` checkouts) via `usage --project`, tracks opt-in local daily/weekly uncached token budgets with 1h/5h pace ETAs via `budget status`, compares before/after windows via `compare`, and exports anonymized CSV/JSON/Markdown reports via `export`.
   - **Privacy-safe by default:** Anonymizes session IDs (`session-#1`) and workspace names (`project-#1`) for safe sharing (pass `--verbose` for local IDs/names).
2. **Zero-Token Session Handoff (`handoff`)**
   - Extracts a compact (`<= 35` lines) paste-ready Markdown handoff directly from `transcript.jsonl` with **0 LLM tokens spent**: modified files, recent test/build results, active context size, optional read-only Git branch/HEAD/dirty status, stale-age check (`> 24h`), and secret-redacted (`[REDACTED]`) latest request.
3. **Cold-Start & Dead-MCP Auditor (`audit`, `doctor`)**
   - `audit` detects duplicated legacy (`~/.gemini/GEMINI.md`) vs. current (`~/.gemini/config/GEMINI.md`) global rules (`>= 40%` line overlap), distinguishes active vs. cached MCP schemas, scans 30 days of transcripts to flag **0-call unused active MCP servers**, and ranks top 5 `<skills>` token sources.
   - `doctor` turns audit + config diagnostics into an actionable checklist. Read-only by default; with `--fix --yes`, safely archives duplicate legacy `~/.gemini/GEMINI.md` to `.bak.<timestamp>` and backs up/repairs invalid `agy-guard.json` (never touches MCP configs).
4. **Anonymous Guard Telemetry (`stats`, `observeOnly` Mode)**
   - Enable `"observeOnly": true` (or run `agy-guard mode observe`) to log what *would* trigger (duplicate reads, duplicate searches, swarm gates, loop stops, alerts) without blocking or modifying any tool call.
   - Run `agy-guard stats` to inspect anonymous lifecycle counters, estimated avoided read tokens, and transcript telemetry gaps (`--reset` to clear).
5. **Zero-Dependency Live Hooks (`hooks.json`)**
   - **`PreInvocation` (`metadata.user_markdown`):** Uses Antigravity's official `systemMessage: ""` + `metadata.user_markdown` contract to surface a consolidated inline notice for context thresholds, cumulative session uncached tokens (`sessionWarnUncachedTokens`, default 500K, persists across compactions), post-idle cold-cache risk (`idleColdCacheWarnMinutes`, default 20m at `>= 80K` context, once per break), heavy model swaps, and unprogressed error loops.
   - **`PreToolUse` + `PostToolUse` Duplicate Read Guard:** Tracks only confirmed-successful reads (`ByteOffset`, `StartLine..EndLine`, `mtime`, `size`, `payload.cwd`), never falsely blocks continuation slices after truncated (`> 46 KB` / `> 800` lines) unbounded reads, resets on compaction and after 12 turns, and includes an **automatic retry escape hatch**.
   - **`PreToolUse` + `PostToolUse` Observe-First Duplicate Search Guard (`grep_search` / `find_by_name`):** Enabled in `observeOnly` mode by default—records repeated identical searches within the same epoch when no file edits occurred in between, using SHA-256 query hashes only (opt-in blocking with escape hatch via `searchGuard.observeOnly: false`).
   - **`PreToolUse` Narrow Read-Only Command Allowlist (`overwrite`, opt-in):** Disabled by default (`"commandOverwrite": false`); enable manually or via `saver` mode to add `--stat` / `-n 20 --oneline` only to bare `git diff`, `git log`, and `git show <ref>` calls with zero pipes/redirects.
   - **`PreToolUse` Swarm Gate:** Uses `decision: "ask"` before spawning `>= 2` parallel `/swarm` workers (configurable per profile).
   - **`PostToolUse` Progress-Aware Loop Tracker:** Resets error streaks on file edits, passing commands, and new user prompts—never interrupting normal TDD cycles.

---

## Installation and configuration

### Local plugin installation

```bash
# Option A: Install directly via Antigravity CLI
agy plugin install https://github.com/Yaraill/antigravity-quota-guard

# Option B: Curated staged install from a local clone
node ./bin/agy-guard.mjs install

# Check install & Antigravity enabled status
node ./bin/agy-guard.mjs status

# Cleanly remove anytime (preserves user config if created)
node ./bin/agy-guard.mjs uninstall
```

Restart Antigravity (or reload plugins) to activate hooks, the ultra-lean `rules/AGENTS.md` (< 450 tokens), and the `quota-autopsy` / `quota-diet` skills.

### Profiles, thresholds and workspace overrides (`.agy-guard.json`)

```bash
# Switch preset profile globally (~/.gemini/config/agy-guard.json)
agy-guard mode observe       # dry-run counters only (never blocks)
agy-guard mode balanced      # default safe warnings + duplicate read guard
agy-guard mode saver         # tighter thresholds + opt-in commandOverwrite + hardLoop=5
agy-guard mode performance   # 200K ctx warning + swarmAsk>=4

# Or write a project-specific override in the current repo (.agy-guard.json)
agy-guard mode saver --workspace
agy-guard explain

# Inspect anonymous guard counters & estimated avoided read tokens
agy-guard stats

# Or generate default global config for manual tuning
agy-guard config --init
```

Global settings live in `~/.gemini/config/agy-guard.json`; project-level `.agy-guard.json` files (discovered upward from `cwd` to repo root) can tune thresholds safely. **Untrusted workspace safety boundary:** a repository `.agy-guard.json` cannot silently disable `enabled` / `swarmGuard` or force active `commandOverwrite` / `hardLoopLimit` / search blocking unless that directory is explicitly listed in global `trustedWorkspaces`. Invalid numeric bounds automatically emit a warning and fall back to safe defaults.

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
- **Bounded incremental parsing:** Hooks track file identity and byte offset, read up to 4 MiB per delta and have a 4-second timeout.
- **Strict fail-open:** Any error, lock contention, or failed state persistence returns `{"decision":"allow"}` (`PreToolUse`) or `{}` and exits `0`.

---

## Running Tests

```bash
node --test
node scripts/verify-package.mjs
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development guidelines and [SECURITY.md](./SECURITY.md) for privacy boundaries and vulnerability reporting.

## Related Tools

- **[agy-studio](https://github.com/Yaraill/agy-studio)** — Live pixel-art office & multi-agent monitor sidecar for Google Antigravity (Orchestrator, Swarm, Claude Code, Codex, Copilot, OpenCode, DeepSeek).

## License

[MIT](./LICENSE)
