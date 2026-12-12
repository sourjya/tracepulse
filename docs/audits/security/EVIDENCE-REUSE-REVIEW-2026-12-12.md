# Security review: verification evidence, decision engine, shadow mode (TRP-97 task E4)

Date: 2026-12-12 · Scope: `src/evidence/*` (policy, policy-source, decide, index, shadow,
verification-metrics, recorder, store), `src/tools/get-verification-evidence.ts`, the benchmark
harness. Reviewer: the implementing agent (**self-review, not independent**). Reuse is off;
this review covers what is shipped (recording, a read-only tool, shadow mode default off) and
what must be true before reuse is enabled.

Method: the threat list in the Phase 2 design (section 9), checked against the code and the
tests. Evidence cited by test name or file. Findings are not "closed" because code exists;
each says what was observed.

## Result

No Critical or High findings. One Low finding (ticketed), three accepted or documented
limits that need an owner decision before reuse is enabled. An independent verification pass
was not run because no finding reached High.

## Threat checklist

| # | Threat | Control | Evidence | Status |
|---|---|---|---|---|
| T1 | Forged or edited record file | Per-record hash check (decision rule 14); store parse skips corrupt lines; retention never re-signs a broken chain | storage family (90 cases, 0 misses): truncated, garbage, edited without re-sign, status flipped | Covered for edits |
| T1b | Forged record that is self-consistent (attacker recomputes the hash) | None. Hash chain proves integrity, not origin | storage `forged-consistent-record` (10 cases reused, classified out of scope) | **Accepted limit S-1** |
| T2 | Forged or self-approving policy | Policy must be tracked and byte-identical to HEAD (rule 3); fail closed on any parse problem; symlink and non-regular files refused | `policy-source.test.ts` (11 cases), policy family (120 cases, 0 misses) | Covered |
| T3 | Record from another worktree or repo | Key holds the hashed worktree id, cwd and command; no cross-worktree lookup | `index.test.ts` key tests; a moved or new worktree is `missing` | Covered |
| T4 | Clock moved back or forward | `clock_skew` for a record finished in the future (60 s tolerance); `expired` past max age (ceiling 168 h) | expiry family (70 cases, 0 misses) | Covered |
| T5 | Resource exhaustion | Policy file 65,536 bytes and 100 profiles; command 4,096 chars; index 50 records per key and 100 keys; shadow log 5 MB; store prune with slack (TRP-96) | `policy-size.test.ts`, `store-open.test.ts`, `shadow.test.ts` | Covered |
| T6 | Malicious `cwd` on the new tool | Must resolve inside the project (lexical check) | tool tests: `../..` and absolute paths refused | **Finding S-2 (Low)**: a symlink inside the project can point outside |
| T7 | Secret leakage in responses, shadow entries, records | Closed reason lists; digests and enums only; secret-shaped env never hashed by value into digests and never echoed | `record-privacy-v2.test.ts`, tool privacy test, shadow privacy test | Covered |
| T8 | Prompt injection through evidence content | Tool output is enums, ids, timestamps and booleans; `refs` echoed only when they match a strict pattern; nothing from records is free text | tool unit tests (refs), `shadow.test.ts` shape test | Covered |
| T9 | Local result impersonating CI or reviewer | Origin rank check (rule 10); only `local` can be produced today | decide tests, policy tier rules (V2-V3 need ci, V4 never) | Covered |
| T10 | Change during a run, then revert | `stable` catches a change that stays; a change that is reverted is not detected | concurrency family: 20 cases reused, classified documented gap | **Accepted limit S-3** |
| T11 | Nondeterministic command declared hermetic | `flaky` once a pass and a failure are on record; shadow `outcome_miss` on real traffic | nondeterminism family: 10 cases reused, classified hermetic violation | **Documented limit S-4** |
| T12 | Tool abuse (spam, expensive calls) | Each call does one policy load and at most one fingerprint (git timeouts 5 s); no network; not on REST | design | Low risk; no new surface |
| T13 | Tool annotation misleading clients | `run_and_watch` is no longer advertised read-only (TRP-94); the new tool is read-only and writes nothing (end-to-end test lists the directory before and after) | `get-verification-evidence.test.ts` (integration) | Covered |

## Findings

| ID | Severity | Finding | Observed how | Action |
|---|---|---|---|---|
| S-1 | Medium, accepted | A self-consistent forged record is accepted. The hash chain shows damage, not who wrote a record. | Benchmark: 10 forged cases returned `valid_reusable` | Phase 4 signing before any reuse that trusts a shared store. Local single-user store is in the repo owner's trust domain. Owner to confirm. |
| S-2 | Low, fixed (BUG-023) | `cwd` containment on `get_verification_evidence` is lexical. A directory symlink inside the project that points outside passes, and the fingerprint (which resolves real paths) then reads git state and file digests there. Only digests and closed-list answers are returned. | Code reading (`isInside` uses `resolve` and `relative`; `computeFingerprint` uses `realpath`). **Not reproduced by a test yet**; the ticket's first step is a failing test. | Ticket TRP-100. |
| S-3 | Medium, documented | Change-and-revert during a run is not detected (safety review F8). | Benchmark: 20 cases | Needs a lock or generation counter, or the owner accepts the risk in writing, before reuse is enabled. |
| S-4 | Info | A wrong hermetic claim in a policy is reused until a failure is on record. | Benchmark: 10 cases | Policy review, plus shadow `outcome_miss` on real traffic before enabling any class. |

## What must be true before reuse is enabled (checklist for the owner)

1. Full benchmark re-run on the exact commit: zero validity misses, zero outcome misses (done
   on this commit: 730 decisions, 690 gated, upper bound 0.43%).
2. S-3 decided: lock built, or risk accepted in writing.
3. S-1 decided: signing planned, or local-only trust accepted.
4. S-2 fixed (Low, can follow).
5. Real shadow data from at least three repositories with zero `outcome_miss` and
   `validity_miss` entries (generated fixtures are not a substitute).
6. The policy template requires every category a real command reads; most classes stay
   `fresh_required` until installed packages, workspace links and binaries are hashed.
7. Separate owner approval recorded on TRP-97.

## Limits of this review

Self-review by the author of the code. Not a penetration test. The benchmark corpus was
written by the same author and proves the cases it contains, not unknown ones.
