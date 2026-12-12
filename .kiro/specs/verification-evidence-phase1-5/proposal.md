# Proposal: Verification Evidence Phase 1.5 (coverage manifest, recording only)

**Ticket:** TRP-95 · **Review:** `docs/research/verification-evidence-phase2-safety-review.md`
(sections 2 to 4, 10) · **Builds on:** TRP-92 (Phase 1, merged)

## Problem

Phase 1 records one digest of the inputs it chose to hash. Equal digests do not prove equal
inputs: some inputs are only size and mtime, some are not seen at all (ignored files,
installed packages, linked workspace packages, tools other than node and python), and a
run can change its own inputs while it runs. Phase 2 cannot decide anything safely from a
single digest.

## Proposed change (recording only)

Each evidence record gains three fields. Nothing reads them for decisions. `run_and_watch`
still always runs what is asked.

1. **`coverage`**: one state per input category: `exact`, `metadata_only`, `absent`,
   `unobservable`, `not_applicable`. Categories: tracked content, untracked content, ignored
   declared inputs, lockfiles, installed dependencies, workspace links, built artifacts,
   toolchain, environment, secrets, platform, external state.
2. **`analyzer_version`**: integer. Bumped whenever fingerprint coverage changes.
3. **`stable`**: boolean. True only when the inputs before and after the run are identical
   (Phase 1 already compares them; this stores the result).

Plus a derived, stored **`eligibility_hint`**: `not_eligible` when any category is
`metadata_only` or `unobservable`, or secrets or `inherit_env` were used. This is a hint for
Phase 2 shadow comparison. It is not enforced anywhere yet.

## Out of scope

- Any reuse, decision tool, or change to `run_and_watch` results.
- Policy schema (separate work with the policy layer).
- Hashing installed dependency trees and workspace links (Phase 1.5 only records them as
  `unobservable`; hashing them is a later ticket).

## Decisions already made (operator, 2026-12-12)

- Metadata-only, ignored and secret-dependent records are `not_eligible`.
- Reuse stays off until the extended benchmark gate passes and the operator approves.
