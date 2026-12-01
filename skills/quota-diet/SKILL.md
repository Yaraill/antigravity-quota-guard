---
name: quota-diet
description: Activates a strict low-token working protocol for long Antigravity sessions or tight 5-hour/weekly quota windows. Use when the user asks to conserve quota, run lean, reduce Orchestrator cache-miss burn, or prepare a clean compaction handoff.
---

# Quota Diet Protocol

Use when quota is tight or context has grown past ~100K tokens.

## Rules for This Session

1. **One-shot batched discovery:** Read all needed file slices in 1–2 parallel turns instead of 6–10 sequential turns.
2. **Targeted edits only:** Never read whole files when a 40-line slice around the target symbol suffices.
3. **Scoped verification:** Run the narrowest test file or target first (`node --test test/foo.test.mjs`, `pytest path::test_name`, `flutter test test/foo_test.dart`) before full suites.
4. **No unsolicited subagents or swarms:** Stay single-threaded unless parallel exploration is explicitly requested.
5. **Clean handoff before compaction:** When finishing a milestone in a >100K context thread, summarize in <= 8 bullets:
   - Modified files
   - Verified commands & results
   - Next concrete step (so the user can run `/compact` or open a fresh thread cleanly).
