---
name: quota-autopsy
description: Runs local zero-token Quota Autopsy and Cold-Start Config Audit on Google Antigravity transcripts and config files using `agy-guard`. Use when the user asks why their Antigravity quota or Orchestrator mode is draining fast, wants a token/cache-hit breakdown, or wants to audit duplicate rules and MCP/skill bloat.
---

# Quota Autopsy & Cold-Start Audit (`agy-guard`)

Diagnose why Antigravity sessions burn quota without spending extra model tokens reading raw transcripts.

## Procedure

1. Run the read-only transcript autopsy (anonymized by default; pass `--all` or `--days 0` for full history, or `--days N` for a custom window):
   ```bash
   agy-guard autopsy --days 7
   ```
   *(If `agy-guard` is not on PATH, run `node ~/.gemini/config/plugins/antigravity-quota-guard/bin/agy-guard.mjs autopsy --days 7`.)*

2. Run the cold-start config auditor to inspect duplicate global `GEMINI.md` files, configured vs. cached/unused MCP tool schemas, and top skill-description token sources:
   ```bash
   agy-guard audit
   ```

3. Run optional read-only deep-dive commands when the user's question calls for them:
   - Project & heaviest-task breakdown: `agy-guard usage --project`
   - Local 1h/5h/24h/7d pace & token budget status: `agy-guard budget status`
   - Rolling 5-hour burn-rate: `agy-guard burn`
   - Before/after guard comparison: `agy-guard compare --days 7`
   - Anonymized report export: `agy-guard export --format csv|json|md`

4. Present the key findings clearly:
   - Separate **raw uncached input tokens** from **estimated weighted quota impact** (explicitly noting that weights are configurable relative tier heuristics, not official billing multipliers, and local budget/pace figures are transcript estimates rather than official quota snapshots).
   - Break down swaps across **frontier-return** (e.g., `hydrogen-high -> neon-high`, `flash-worker-agy -> orch-neon`), **thinking-tier-shift**, **lateral-swap**, and **delegation**, plus **high-context swaps (>150K)**, **empirical idle-gap KV cache TTL** drop-offs, **duplicate global rules**, **unused/oversized active MCP servers**, and **top skill-description token sources**.
   - Note **data quality** transparently whenever `dataQuality` reports `missingTelemetryTurns` (excluded from token/cache-hit averages) or telemetry gaps.
   - Offer concrete next steps (`/compact`, zero-token `agy-guard handoff`, disabling unused heavy MCP servers/plugins, consolidating duplicate global `GEMINI.md`, or tuning `~/.gemini/config/agy-guard.json`).
