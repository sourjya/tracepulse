# Proposal: Verification Evidence Phase 2 (shadow decision tool)

**Ticket:** TRP-97 · **Plan:** `docs/research/verification-evidence-reuse.md` (sections 6.2, 7, 10)
**Review:** `docs/research/verification-evidence-phase2-safety-review.md` · **ADR:** ADR-007 (proposed)
**Builds on:** Phase 1 (TRP-92) and Phase 1.5 (TRP-95), both merged.
**Status:** design approved by the owner 2026-12-12. No code until the policy layer confirms the policy schema (task A gate).

## Problem

Phase 1 and 1.5 record what every `run_and_watch` did and how well its inputs were observed.
Nothing reads those records. Before any reuse is allowed, we need to prove that a decision
engine would never call a stale result valid. That proof needs the engine to exist, run on
real traffic, and be checked against what a fresh run actually produced.

## Proposed solution

1. A **read-only tool `get_verification_evidence`**. Given a command, it answers one of
   `valid_reusable`, `invalidated`, `missing`, `not_eligible`, `fresh_required`, with the
   reason, the original run it points to, and the policy that applied. It never runs
   anything and never writes.
2. A **policy file loader** that reads a policy profile (tier, command class, required
   coverage, max age) and checks the file is authorized (tracked, unmodified).
3. A **shadow mode** inside the existing recorder: before each real run it computes what the
   decision would have been, runs the command anyway, and writes a shadow entry comparing
   the two. The agent sees no change.
4. A **benchmark harness** that mutates inputs on purpose and scores two error types
   separately: wrong validity and wrong outcome.

`run_and_watch` always runs what is asked. Reuse stays off. `verify_or_reuse` is Phase 3.

## Out of scope

- Any path that skips a run or returns a past result as a new one.
- `verify_or_reuse`, `force_fresh`, evidence sharing across worktrees, CI evidence import,
  record signing (Phases 3 to 4).
- Hashing installed dependencies, workspace links or binaries by content (separate tickets;
  until then most real classes cannot be `valid_reusable`, which is the intended result).
- REST exposure of the tool (blocked by TRP-63).
- Per-package scope (Phase 5).

## Decisions needed before code

See design section 12. The two blocking ones: the policy schema (owned by TracePulse, content
agreed with the policy layer) and the benchmark repositories (cross-repo rule).
