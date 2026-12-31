# Security

The CLI analyzes local Antigravity files. The CLI and plugin make zero network calls and send no telemetry. Lifecycle hooks keep bounded local state. The stats log stores timestamps and anonymous counter deltas.

Treat transcripts and plain Markdown handoffs as private. Handoffs can include a redacted prompt, file paths, Git details, and recent commands. Default JSON handoff anonymizes those details, including when you also save the Markdown with `--out`. Review output before sharing it, especially when using `--verbose`.

Report vulnerabilities privately through the repository's [GitHub Security Advisories](https://github.com/Yaraill/antigravity-quota-guard/security/advisories/new) when private reporting is available. If it is unavailable, use a [repository issue](https://github.com/Yaraill/antigravity-quota-guard/issues) to ask for a private reporting channel. Keep vulnerability details and local data out of public issues.
