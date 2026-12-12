# Tasks: Verification Evidence Phase 1.5

Rule: test first (see it fail), then code. No existing test is edited. `run_and_watch`
behavior and result shape do not change. Needs design review by the operator before task 1
because it changes the record schema (bump `schema_version`).

- [x] **1. Design + ADR-006.** Approved by the operator 2026-12-12 (all four open questions as recommended). Record schema v2 (`coverage`, `analyzer_version`, `stable`,
  `eligibility_hint`), migration rule: readers treat v1 records as `not_eligible`.
  Deliverable: `design.md`, `docs/decisions/ADR-006-evidence-coverage-manifest.md`.
- [x] **2. Types.** Extend `src/evidence/types.ts`; constant `EVIDENCE_ANALYZER_VERSION = 1`
  in `src/constants/evidence.ts`. Test: `tests/unit/evidence/types.test.ts`.
- [x] **3. Coverage computation.** Pure function `computeCoverage(fingerprint parts)` in
  `src/evidence/coverage.ts`. Tests: `tests/unit/evidence/coverage.test.ts`. Cases: large
  file gives `metadata_only`; `.env` gives `metadata_only`; no installed-dependency hash gives
  `unobservable`; secrets declared gives `not_eligible` hint.
- [x] **4. Stable flag.** Store the existing pre/post content comparison in the record.
  Test: recorder unit test with a mutation during the run.
- [x] **5. Wire into recorder.** Test: `tests/integration/evidence/run-and-watch-evidence.test.ts`
  gets new assertions in a new file, not edits to existing tests.
- [x] **6. Mutation suite additions.** Real-git cases for F1 to F9 from the review that can be
  observed now; the rest recorded as `unobservable`.
- [x] **7. Overhead benchmark.** Whole recording path, on and off (review section 6).
  Record in `docs/research/experiments-index.md`. Budget 300 ms added per run.
- [x] **8. Docs.** Roadmap, changelog, plan doc.
- [x] **9. Security checkpoint.** Extend the privacy test: coverage fields hold no paths or values.

Note 2026-12-12: tasks 2 to 5 built test-first on `feat/trp-95-coverage-manifest`. The `observations` field on the fingerprint (untracked_unobserved, submodules, env_file_present) was added in task 4 as the design (section 7) requires. Existing tests untouched; new tests are in `types-v2`, `coverage`, `fingerprint-observations` and `recorder-v2`.

Note: tasks 6 to 9 done on `feat/trp-95-mutations-bench`. Task 6 tests live in `tests/integration/evidence/coverage-mutations.test.ts`; `buildCoverageFacts` is now exported from the recorder for it. Task 7 found a first-run store-open cost at 10 000 records (follow-up TRP-96).
