# Proposal — Verification Evidence Phase 1 (Record, Shadow Mode)

**Ticket:** TRP-92 · **Plan:** `docs/research/verification-evidence-reuse.md` (TRP-90)

## Problem Statement

Agents re-run the same lint, type check and test commands many times. TracePulse runs
them through `run_and_watch` but forgets every result the moment it returns. There is no
record of what ran, against which code and dependencies, or how it ended. Without that
record, no later phase can ever tell whether a past result still holds, and no one can
measure how much verification is redundant.

## Proposed Solution

Wrap the `run_and_watch` registration so each run:

1. gets an `execution_id` (returned additively in the result);
2. is fingerprinted before it runs (git revision, dirty edits, untracked files,
   dependencies, toolchain, environment);
3. is written as one redacted, hash-chained evidence record to the worktree's
   `.tracepulse/evidence/records.jsonl` with a derived status
   (`passed | failed | timed_out | errored | incomplete`).

Nothing reads the records for decisions yet. This is shadow mode: it collects the data
that Phase 2's decisions and benchmark need, with zero change to what agents see except
the new ID field.

## Scope

In scope:
- `src/evidence/` modules: command normalization, fingerprint, status, store, recorder.
- Wiring at the `run_and_watch` registration; `execution_id` field.
- `verification` journal entry type.
- ADR-005.

Out of scope: decisions, reuse, policy file, new MCP tools, REST, `verify_build`
recording, cross-worktree store, HMAC, CI import.
