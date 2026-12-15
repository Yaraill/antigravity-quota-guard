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
5. **Clean handoff before compaction:** When finishing a milestone in a >100K context thread, prefer generating a zero-token local handoff first via `agy-guard handoff` (or `npx antigravity-quota-guard handoff`). Only if the CLI is unavailable, write a `<= 8` bullet summary covering modified files, verified commands & results, and the next concrete step before `/compact` or a fresh thread.
6. **Guard against post-idle cold cache:** After a long idle gap (`>= 20m`) in a high-context thread, assume KV cache may have cooled and consider running `/compact` or a fresh `agy-guard handoff` before starting a new major task.
