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

2. Run the cold-start config auditor to inspect duplicate global `GEMINI.md` files, configured vs. cached MCP tool schemas, and top skill-description token sources:
   ```bash
   agy-guard audit
   ```

3. Present the key findings clearly:
   - Separate **raw uncached input tokens** from **estimated weighted quota impact** (explicitly noting that weights are configurable relative tier heuristics, not official billing multipliers).
   - Call out **frontier-return swaps** (e.g., `hydrogen-high -> neon-high`, `flash-worker-agy -> orch-neon`), **high-context swaps (>150K)**, **duplicate global rules**, **oversized active MCP servers**, and **top skill-description token sources**.
   - Offer concrete next steps (`/compact`, disabling unused heavy MCP servers/plugins, consolidating duplicate global `GEMINI.md`, or tuning `~/.gemini/config/agy-guard.json`).
