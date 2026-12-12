# Tasks: Verification Evidence Phase 2

Ticket TRP-97. Rules: test first (see it fail), then code; no existing test edited;
`run_and_watch` behavior and result shape unchanged; reuse stays off. No task starts before
the owner approves this spec and answers the design section 12 questions.

## Phase A: Policy (gate met 2026-12-12: the policy layer confirmed tier V0-V4, the 12 category names with unknown names rejected, origin enum local/ci/reviewer with V2-V3 needing ci and V4 never reusing, and the file path)
- [x] A1. JSON Schema `schemas/verification-policy.schema.json` plus fixtures (valid, invalid, unknown major, oversize). Test: `tests/unit/evidence/policy.test.ts`.
- [x] A2. `src/evidence/policy.ts` parse and validate; closed reason codes in `src/constants/evidence.ts`. Tests as above.
- [x] A3. `src/evidence/policy-source.ts`: locate file, tracked and clean check against HEAD. Real-git test `tests/integration/evidence/policy-source.test.ts` (untracked, modified, staged, symlink, oversize).

## Phase B: Index and decision (gate: A done)
- [x] B1. Optional `policy_digest` on records (open question 5). Test in `types-v2`-style new file.
- [x] B2. `src/evidence/index.ts` in-memory index, flake flag, 50 per key; store open returns index data. Tests incl. 10 000-record lookup under 200 ms.
- [x] B3. `src/evidence/decide.ts`, one test per rule 1 to 19 plus a rule-order test and an exception-to-`fresh_required` test: `tests/unit/evidence/decide.test.ts`.
- [x] B4. Property test: for random records and mutations, `valid_reusable` never appears when any required category differs.

## Phase C: Tool (gate: B done)
- [x] C1. `src/tools/get-verification-evidence.ts` and registration with the read-only annotations. Tests: no spawn, no write (spy on fs and child_process), path-escape rejection, privacy scan.
- [x] C2. Annotation test and tool description; add to the gateway cluster inventory test only by a new test file.
- [x] C3. `impact_hint` accepted and ignored (`hint_used: false`). Test.

## Phase D: Shadow mode (gate: C done)
- [x] D1. `src/evidence/shadow.ts` and the recorder hook behind `TRACEPULSE_EVIDENCE_SHADOW=on`. Tests: verdicts, failure isolation, result unchanged.
- [x] D2. Telemetry `verification` section and `verification.decision` event. Test.
- [x] D3. Whole-path overhead benchmark with shadow on (extends Experiment 2c, new bench file).

## Phase E: Benchmark and gate (gate: D done)
- [x] E1. Harness skeleton: repo templates, scenario runner, scorer with the two error types and the upper bound. Self-test: a deliberately broken `decide` must be caught.
- [x] E2. Scenario families F1 to F9, irrelevant change, policy change, analyzer change, storage failure, concurrency, nondeterminism, expiry (at least 20 each).
- [x] E3. Run, write method and results to `docs/research/experiments-index.md`.
- [x] E4. Security review (threat list in design section 9) and independent verification of any HIGH finding.
  - Phase E note: harness in `tests/benchmarks/evidence-shadow/`; full run 730 decisions, 0 validity and 0 outcome misses, upper bound 0.43% (Experiment 2e); security review `docs/audits/security/EVIDENCE-REUSE-REVIEW-2026-12-12.md` (no High findings; independent verification not run; S-2 ticketed as TRP-100). Known limits that need an owner decision before reuse: A-B-A during a run, forged self-consistent records, wrong hermetic claims.

## Phase F: Handoffs and docs
- [ ] F1. Publish schema and fixtures to the policy layer; confirm their conformance run.
- [ ] F2. Receipt summary mapping and event schema to the ticket system, Agent Usage and Rails Profiler.
- [ ] F3. Roadmap, changelog, plan doc, README tool list (tool count changes).
- [ ] F4. Owner decision on enabling Phase 3. This is the end of Phase 2.

Note: Phase A built test-first on `feat/trp-97-policy-schema`. The JSON Schema is generated from the parser's zod schema (a test keeps them equal); the 25 fixtures in `schemas/fixtures/verification-policy/` are the full conformance contract because JSON Schema cannot express the tier and uniqueness rules. `schemas` was added to the package `files` list so the schema ships.

Note: Phase B built test-first on `feat/trp-97-phase-b`. Additions beyond the design: reason `clock_skew` (a record finished in the future); `not_applicable` satisfies a required category; `absent` only when the profile lists it in `allow_absent`; extra args beyond the profile prefix mean `filtered_scope` unless `allow_filters`; tier V4 returns `tier_never_reuses`. B4 uses a seeded generator and an independent oracle (no new dependency); a deliberate break of rule 15 made 15 tests fail, so the properties can fail.

Note: Phase C built test-first on `feat/trp-97-phase-c`. The tool is registered in the tp_watch cluster (so clustered mode still shows 7 gateways + 2 standalone) and the tool count in docs moved 45 to 46. The tool opens the store lazily and skips the fingerprint when the policy is unusable. End-to-end tests prove a real recorded run becomes `valid_reusable`, that a tracked edit invalidates it, that an edited uncommitted policy is refused, and that a repeat `run_and_watch` still runs.

Note: Phase D built test-first on `feat/trp-97-phase-d`. Refinements to the design, all conservative: `validity_miss` is a tripwire (reusable while a REQUIRED category differs, the same comparison the engine uses), because real traffic cannot see inputs the fingerprint misses; the mutation harness (Phase E) is the validity proof. Added `needless_refusal` (a refusal where everything was identical and passed) as a usefulness signal. The shadow log is a separate append-only file with a 5 MB cap. D2 defines the sanitized rollup and event but does not wire them to the journal or a consumer: that waits for the consumers' interface (handoff). Recorder writes `policy_digest` and the profile summary only in shadow mode (the policy is loaded only then), which closes gap G3 for shadow runs.
