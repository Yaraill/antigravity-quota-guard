# Contributing

Use Node.js 20 or newer and its built-in modules. Lifecycle hooks have a four-second timeout. Keep them fail-open on errors and lock contention, and keep transcript history scans in commands that run on demand.

Use synthetic transcripts and an isolated temporary home for tests. Keep prompts, absolute paths, and raw commands out of telemetry and out of default reports that anonymize local data.

Run the tests and package verification from the repository root.

```bash
node --test
node scripts/verify-package.mjs
```

The package check creates a tarball, installs it offline in a temporary directory, and runs both installed CLI aliases. CI checks Node.js 20, 22, and 24 on Linux, macOS, and Windows.
