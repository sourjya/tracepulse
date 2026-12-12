# Verification Evidence — Phase 1: Record (Shadow Mode) — Requirements

**Ticket:** TRP-92 · **Parent plan:** TRP-90, `docs/research/verification-evidence-reuse.md` §9 Phase 1
**ADR:** [ADR-005](../../../docs/decisions/ADR-005-verification-evidence-store.md)

## Context

`run_and_watch` returns a structured result and keeps nothing. Phase 1 makes every
`run_and_watch` call leave one durable, redacted, integrity-chained **evidence record**
describing exactly what ran, against which inputs, and how it ended. Nothing reads the
records for decisions yet (that is Phase 2). Phase 1 is "shadow mode": record only.

## User stories

### REQ-1 — Execution ID (decision D1)
As an agent, I want each `run_and_watch` result to carry an `execution_id`, so I can cite
the exact run later.

**Acceptance Criteria**

- [ ] AC1: Every `run_and_watch` JSON result (success, failure, timeout) gains a string field
  `execution_id` (UUID v4). No other field is added, removed or changed.
- [ ] AC2: Non-JSON results (allowlist rejection, spawn error, `isError: true`) are returned
  unchanged and produce **no** evidence record (nothing ran).
- [ ] AC3: If evidence recording fails or is disabled, the original result is returned
  unchanged, **without** `execution_id` — an ID must always resolve to a record
  (changed 2026-12-12 after code review).

### REQ-2 — Normalized command
As the future decision engine, I need a stable key for "the same check".

**Acceptance Criteria**

- [ ] AC1: `argv` is the command split on whitespace (commands cannot contain shell
  metacharacters; quotes are kept literal). Leading `KEY=val` prefixes are moved into
  declared env, matching `run_and_watch`'s own check.
- [ ] AC2: `cwd_rel` is the resolved cwd relative to the worktree root (`.` for the root).
  A cwd outside any git worktree yields `cwd_rel: null` and `unverifiable_inputs: true`.
- [ ] AC3: `normalized_key` = sha256 over canonical JSON of `argv`, `cwd_rel`,
  `declared_env_digest`, `inherit_env`. Output-only params (`timeout_seconds`,
  `max_lines`) are excluded.
- [ ] AC4: A filtered run (`vitest run src/a.test.ts`, `pytest -k foo`) has a different key
  from the unfiltered run.

### REQ-3 — Input fingerprint
**Acceptance Criteria**

- [ ] AC1: `revision`: `head`, `tree` (`HEAD^{tree}`), `dirty`, `tracked_diff_digest`
  (sha256 of `git diff HEAD --binary`), `untracked_digest` (sha256 over sorted
  `path\0sha256(content)` of `git ls-files -o --exclude-standard`).
- [ ] AC2: `dependency_digest` over the lockfiles and install markers in the design table
  that exist under the worktree root and the cwd; `null` when none is found.
- [ ] AC3: `toolchain`: `node` (`process.version`); `python` (`.venv/pyvenv.cfg` `version`
  line when present). Phase 1 does not probe tool binaries (no extra spawns).
- [ ] AC4: `environment_digest` over the child environment that `run_and_watch` would build
  (via `buildExecEnv`, so secret-shaped vars are already absent), excluding volatile vars
  (list in design). `secret_env_names_present` lists names only.
- [ ] AC5: Any declared env var whose name is secret-shaped is recorded by **name only** and
  adds flag `secret_env_declared`.
- [ ] AC6: `inputs_digest` = sha256 over canonical JSON of all input components.
- [ ] AC7: Any component that cannot be computed is `null`, and the record sets
  `unverifiable_inputs: true`. Fingerprinting never throws to the caller.
- [ ] AC8: Fingerprint is taken **before** the run. The content digest is taken again **after**
  the run; if it differs, flag `inputs_mutated_during_run`.

### REQ-4 — Derived status
**Acceptance Criteria**

- [ ] AC1: `timed_out` when the summary says timed out (exit `null` + timeout text);
  `errored` when exit is `null` otherwise; `failed` when exit ≠ 0.
- [ ] AC2: For a recognized test runner (vitest, jest, pytest, cargo test, go test, mocha,
  `npm test`/`npm run test`), exit 0 is `passed` only if `test_counts.total > 0` and
  `failed == 0`; otherwise `incomplete`.
- [ ] AC3: For any other command, exit 0 is `passed`.

### REQ-5 — Evidence store
**Acceptance Criteria**

- [ ] AC1: Records append, one JSON line each, to `<project root>/.tracepulse/evidence/records.jsonl`
  (decision D3: the project's own `.tracepulse/`, even when `cwd` is another repo), created on
  first write with mode 0600 (dir 0700) plus a `.gitignore` containing `*`.
- [ ] AC2: Each record has `integrity.prev_record_hash` and `integrity.record_hash`
  (sha256 of canonical JSON of the record without `integrity`). The first record's
  `prev_record_hash` is `null`.
- [ ] AC3: `readAll()` skips lines that are not valid JSON or fail the type guard, and
  reports `chain_ok: false` with the first broken index when a hash does not verify.
- [ ] AC4: Retention: on store open, if the file has > 10 000 records or records older than
  30 days, rewrite keeping only in-window records, re-chaining from `null`. Rewrite is
  atomic (temp file + rename).
- [ ] AC5: Records never contain raw output, env values, or any text not passed through
  `redact()`.

### REQ-6 — Wiring and telemetry
**Acceptance Criteria**

- [ ] AC1: Recording is wired at the `run_and_watch` registration in `src/mcp/server.ts`;
  `src/tools/run-and-watch.ts` is not modified.
- [ ] AC2: ~~A `verification` journal entry per record~~ — dropped 2026-12-12 (see tasks.md D2):
  the evidence record itself carries `execution_id`, status, `duration_ms`, `fingerprint_ms`.
- [ ] AC3: Recording can be disabled with env `TRACEPULSE_EVIDENCE=off` (then no record, but
  `execution_id` is still returned).

### REQ-7 — Review hardening (2026-12-12)

**Acceptance Criteria**

- [x] AC1: Test-runner detection strips stacked launchers and launcher flags, and recognizes
  package-manager bin runs, `run test:*` scripts, `make test`, `tox`, `nox`. An unrecognized
  command that reported test counts is judged as a test run.
- [x] AC2: `.tracepulse/` untracked files are excluded from the content digest.
- [x] AC3: Gitignored `.env*` files at root and cwd are fingerprinted by size+mtime (content never read).
- [x] AC4: The node/python binaries the child resolves on its PATH (node_modules/.bin and .venv/bin
  first) are fingerprinted by resolved-path hash + size + mtime.
- [x] AC5: Retention never rewrites a chain that does not verify; appends made during a rewrite are
  verified and carried over; temp file names are unique per process.
- [x] AC6: Declared env vars are treated as secret by name or value.
- [x] AC7: Commands with no text or shell metacharacters are not fingerprinted.

## Non-functional

- NFR-1: Fingerprint p95 < 300 ms on this repo (measured by a benchmark test, not CI-gated).
- NFR-2: Evidence failures are logged to stderr once per failure class and never surface
  as tool errors.
- NFR-3: No new runtime dependency (`node:crypto` for hashes and UUIDs).
- NFR-4: All git calls use `execFile` with a 5 s timeout and `maxBuffer` 64 MB; on overflow
  the component is `null`.

## Out of scope

`get_verification_evidence`, policy file + schema, validity decisions, reuse, flake guard,
`verify_build` step recording, REST endpoints, cross-worktree store, HMAC, CI import,
`telemetry.json` rollup of verification entries (Phase 2).
