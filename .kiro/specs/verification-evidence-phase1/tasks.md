# TRP-92: Verification Evidence Phase 1 — Implementation Plan

**Ticket:** TRP-92 · Satisfies REQ-1..REQ-6 (`requirements.md`), per `design.md`.
TDD throughout: RED (failing test, right reason) → GREEN (minimal) → REFACTOR.
All test/build/lint runs via TracePulse `run_and_watch`. One branch, one PR at the end.

## Phase A — Pure building blocks

- [x] **A1. Constants + types (REQ-5 AC2, design §3).** RED:
  `tests/unit/evidence/types.test.ts` — `isEvidenceRecord` accepts a well-formed fixture,
  rejects missing `execution_id`, wrong `schema`, non-object. GREEN:
  `src/constants/evidence.ts`, `src/evidence/types.ts`.
- [x] **A2. Canonical JSON + sha256 (REQ-2 AC3, REQ-3 AC6).** RED:
  `tests/unit/evidence/canonical.test.ts` — key order independence; arrays keep order;
  `undefined` dropped; nested objects; `sha256Hex("")` known vector. GREEN:
  `src/evidence/canonical.ts`.
- [x] **A3. Command normalization (REQ-2 AC1–AC4, REQ-3 AC5).** RED:
  `tests/unit/evidence/normalize-command.test.ts` — whitespace collapse; `KEY=v` prefix
  moved to declared env; filtered run ≠ unfiltered key; `timeout_seconds` not in key;
  `inherit_env` changes key; secret-shaped declared name → name only, not in digest, flag
  set; argv redacted. GREEN: `src/evidence/normalize-command.ts`.
- [x] **A4. Derived status (REQ-4 AC1–AC3).** RED: `tests/unit/evidence/status.test.ts` —
  timeout → `timed_out`; null exit no timeout → `errored`; exit 1 → `failed`; vitest exit 0
  total 0 → `incomplete`; vitest exit 0 no counts → `incomplete`; vitest 5 passed →
  `passed`; `npx tsc --noEmit` exit 0 → `passed`; `uv run pytest` recognized. GREEN:
  `src/evidence/status.ts`.

**Checkpoint A:** lint + unit tests green; commit.

## Phase B — Fingerprint (I/O behind injected deps)

- [x] **B1. Repo identity + revision (REQ-3 AC1, AC7).** RED:
  `tests/unit/evidence/fingerprint.test.ts` with a fake `git` dep — clean tree →
  `dirty:false`, digests of empty; tracked diff → `dirty:true`; untracked file → digest
  changes; git failure → nulls + `unverifiable_inputs`; ids are hashes not paths.
  GREEN: `computeRevision` in `src/evidence/fingerprint.ts`.
- [x] **B2. Dependency digest (REQ-3 AC2).** RED: fake fs — none found → `null`;
  `package-lock.json` change → digest change; cwd-level lockfile included; dedupe when cwd
  is root. GREEN: `computeDependencies`.
- [x] **B3. Toolchain + environment (REQ-3 AC3–AC5).** RED: volatile vars ignored; non-secret
  var change → digest change; secret names listed, values absent from record JSON;
  `.venv/pyvenv.cfg` version parsed. GREEN: `computeToolchain`, `computeEnvironment`.
- [x] **B4. `computeFingerprint` + `inputs_digest` (REQ-3 AC6–AC7).** RED: any null component
  → `inputs_digest` null + unverifiable; all present → stable digest across key orders.
  GREEN: compose B1–B3.
- [x] **B5. Mutation suite on a real temp git repo (gate).** RED/GREEN:
  `tests/integration/evidence/fingerprint-mutations.test.ts` — `git init` in a tmp dir;
  baseline digest; then each mutation changes `inputs_digest`: edit tracked file, staged-only
  edit, add untracked file, delete file, change lockfile, change `node_modules/.package-lock.json`,
  change declared env, change non-secret env, toggle `inherit_env` (key), commit (head
  changes); and checkout back to the original content restores the **same** content digest.
  Ignored file change does **not** change content digest.

**Checkpoint B:** commit.

## Phase C — Store

- [x] **C1. Append + chain (REQ-5 AC1–AC2, AC5).** RED: `tests/unit/evidence/store.test.ts`
  (tmp dir) — first record prev null; second prev = first hash; file mode 0600; dir 0700.
  GREEN: `src/evidence/store.ts`.
- [x] **C2. Read + verify (REQ-5 AC3).** RED: corrupt line skipped; tampered field →
  `chain_ok:false` with index; reopen continues chain from last valid line.
- [x] **C3. Retention (REQ-5 AC4).** RED: injected clock — records > 30 d dropped; > 10 000
  trimmed to newest 10 000; chain re-verified after rewrite; temp file not left behind.

**Checkpoint C:** commit.

## Phase D — Recorder + wiring

- [x] **D1. `withEvidence` (REQ-1 AC1–AC3, REQ-3 AC8, REQ-6 AC3).** RED:
  `tests/unit/evidence/recorder.test.ts` with fake handler/fingerprint/store —
  JSON result gains only `execution_id`; `isError` result unchanged + no record; store throws
  → result still has `execution_id`; fingerprint throws → record with
  `unverifiable_inputs`; post-run content digest differs → `inputs_mutated_during_run`;
  `TRACEPULSE_EVIDENCE=off` → no record, ID present.
- [~] **D2. Journal `verification` entry — DROPPED (2026-12-12).** Reason: the evidence
  record already holds execution_id, status, duration_ms and fingerprint_ms, so a journal
  entry would duplicate it; and adding a 6th `JOURNAL_ENTRY_TYPES` member breaks the
  existing inventory test `journal-types.test.ts` ("contains all 5 entry types"), which
  must not be edited without owner OK. Phase 2 metrics read `records.jsonl` directly.
- [x] **D3. Wire at registration (REQ-6 AC1).** RED: `tests/integration/evidence/run-and-watch-evidence.test.ts`
  — `createMcpServer` in a tmp git repo, call `run_and_watch("node --version")` → response
  has `execution_id`; `records.jsonl` has one record with matching id, status `passed`,
  non-null `inputs_digest`. GREEN: wrap the handler in `src/mcp/server.ts`.
- [x] **D4. Existing behaviour unchanged.** Run the full existing `run_and_watch` test files;
  golden files untouched. If a golden asserts exact keys, update is **not** allowed without
  owner OK — stop and ask.

**Checkpoint D:** commit.

## Phase R — Code-review fixes (2026-12-12, REQ-7)

Review run on the branch diff found 6 important + 4 minor issues. Tests written first (RED seen), then fixed.

- [x] **R1. Test-runner detection** (`status.ts`) — stacked launchers, flags, pm bin runs, scripts; counts fallback.
- [x] **R2. Self-invalidation** — `.tracepulse/` excluded from untracked digest; store moved to project root; `.gitignore` in evidence dir.
- [x] **R3. Retention laundering** — broken chains are never re-signed.
- [x] **R4. Retention race** — unique tmp; tail re-read, verified, carried over; abort if file shrank.
- [x] **R5. Child toolchain** — `toolchain.binaries_digest` from the child's PATH.
- [x] **R6. Ignored config** — `local_files` (`.env*`, size+mtime).
- [x] **R7. Rejected commands** — no fingerprint for empty/metachar commands. (Allowlist-rejected commands are still fingerprinted: the allowlist lives in the handler; cost ~50–100 ms.)
- [x] **R8. Secret by value** in declared env.
- [x] **R9. Dangling IDs** — `execution_id` only when a record was written.
- [~] **R10. `readOnlyHint`** — kept `true`, not changed: after R2 the only write is TracePulse's own project-local state (like the event journal other read-only tools already write); run_and_watch already ran arbitrary commands under this hint. Revisit if the MCP spec tightens the hint.

## Phase E — Verify + docs

- [x] **E1. Fingerprint benchmark (NFR-1).** `tests/benchmarks/evidence-fingerprint.bench.test.ts`
  — 20 runs on this repo; report p50/p95; record result in `docs/research/experiments-index.md`.
- [x] **E2. Security checkpoint.** Implemented as a repeatable test instead of a one-off grep:
  `tests/integration/evidence/record-privacy.test.ts` (hostile env/argv inputs; scans the raw
  JSONL for paths, env values, secrets).
- [x] **E3. Docs.** CHANGELOG; roadmap M29 row; plan doc §9 Phase 1 → status; tool
  description of `run_and_watch` mentions `execution_id`; tick tasks.
- [ ] **E4. Full local gate** (lint, build, test) once, then push + PR (one CI run).
