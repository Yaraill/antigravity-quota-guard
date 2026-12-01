# Quota-Lean Execution Rules (agy-guard)

Keep context lean so Orchestrator model swaps and long sessions stay cheap:

1. **Batch independent tool calls:** Combine independent `read_file`, search, or lookup calls in a single turn instead of serial single-tool turns.
2. **Locate before reading:** For large files, search for the target symbol or heading first, then read only the needed `StartLine..EndLine` range. Never re-read unchanged files already in context.
3. **Avoid unnecessary handoffs:** Handle focused 1–3 file tasks directly without spawning subagents or multi-worker `/swarm` runs unless the user asks or the work truly fans out.
4. **Bound command output:** Prefer concise flags (`--stat`, `-n 20`, single test file/filter) over dumping full logs, diffs, or directory trees into context.
5. **Respect compaction boundaries:** When a session grows long or a major sub-task ends, briefly suggest `/compact` or a fresh thread before starting unrelated work.
