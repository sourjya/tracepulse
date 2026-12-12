# ADR-007: Evidence Shadow Decision Tool: Decide Read-Only, Prove Before Reuse

| Field | Value |
|-------|-------|
| **Status** | Accepted (owner, 2026-12-12) |
| **Date** | 2026-12-12 |
| **Decision Makers** | Maintainers (TRP-97) |
| **Ticket** | TRP-97 |
| **Builds on** | ADR-005 (store), ADR-006 (coverage manifest), Phase 2 safety review |

## Context

Phases 1 and 1.5 record evidence and how well each input was observed. To ever let an agent
skip a run, TracePulse needs a decision engine and proof that the engine never calls a stale
result valid. The review showed that digest equality is not enough, and that a fresh run
passing after an input change does not prove the old evidence was valid.

## Decision

1. **Add a read-only tool `get_verification_evidence`.** It runs nothing, writes nothing, and
   returns one of five decisions with a closed-list reason and the policy that applied.
2. **A 19-step ordered decision model.** The first rule that fires decides. `valid_reusable`
   needs every step to pass; any internal error is `fresh_required`.
3. **Policy gates everything.** No policy, an invalid one, or one that is untracked or differs
   from HEAD gives `fresh_required`. A policy edited in the same change set cannot authorize
   its own reuse. TracePulse owns the JSON Schema; the policy layer owns the content.
4. **Shadow mode before any reuse.** The recorder computes the decision before each real run,
   runs the command anyway, and logs the comparison to a separate file. `run_and_watch` is
   unchanged and always runs.
5. **Two error measures, kept apart.** Validity misses (ground truth from a mutation harness)
   and outcome misses (fresh result differs). Both must be zero, with the upper bound reported.
6. **An in-memory evidence index** keeps lookups fast without reading the whole store.
7. **Hints never decide.** Change-impact hints are accepted and ignored in Phase 2.
8. **Reuse stays off.** `verify_or_reuse` and any skip path are Phase 3 and need the gate and
   a separate owner approval.

## Alternatives considered

| Option | Why not |
|---|---|
| Decide by command text plus git HEAD | Ignores dirty edits, dependencies and environment. The false-validity paths in the review show this reuses stale passes. |
| Extend `run_and_watch` with a `reuse` flag now | Mixes a safety-critical decision into the execution tool and removes the shadow period. |
| Score only against fresh runs | A fresh pass after a changed input hides a wrong validity decision. |
| Store shadow results in the hash-chained store | Would change the record chain for data that is not evidence. A separate append-only file keeps the chain stable. |
| Put the metrics in the event journal | The journal inventory test pins five entry types and the journal is truncated on startup. |

## Consequences

- Most real command classes will be `fresh_required` or `not_eligible` at first, because
  installed dependencies, workspace links and binary content are not yet hashed. That is the
  intended safe outcome and shows the work remaining.
- A new tool raises the tool count; README and tool lists change.
- The policy schema becomes a published contract that needs versioning (MAJOR.MINOR).
- Shadow mode adds one lookup per run when enabled; measured against the 100 ms budget.
- The tool is excluded from REST until the REST auth gap (TRP-63) is closed.

## Security notes

- Closed reason codes; no paths, file names or values in responses or shadow entries.
- The policy loader caps size and profile count and treats any parse problem as invalid.
- Authorization of the policy file prevents self-approval by an agent that edits both.
- A forged record file is caught by chain verification (rule 14); a forged policy by rule 3.

## Owner answers to the open questions (2026-12-12), all six as recommended

1. Policy schema: share the draft and fixtures with the policy layer first; Phase 2 code starts after they confirm `tier`, `required_exact` names and `origin_required`.
2. Policy file path: `.tracepulse/verification-policy.json`, tracked in git.
3. Shadow mode default: off unless `TRACEPULSE_EVIDENCE_SHADOW=on`; revisit after the first 500 decisions.
4. Benchmark repositories: generated fixture repos in this repo plus this repo; real repos supply shadow files from their own sessions.
5. Policy digest: add an optional `policy_digest` to records as the first Phase 2 task, test first.
6. Accepted analyzer versions: `[2]`, extended only by a code change.
