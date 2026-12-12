# Requirements: Verification Evidence Phase 2

Ticket TRP-97. Each requirement is testable. Non-functional and out-of-scope items follow.

## User stories

**US-1. Ask, do not run.** As an agent, I can ask whether a past result for this command is
still valid, and get a clear answer without anything being executed.
- AC1: `get_verification_evidence` returns exactly one of five decisions.
- AC2: It spawns no process and writes no file. A test asserts both.
- AC3: Every response carries `reason`, `policy`, `action`, `lookup_ms`, and `candidate` when one exists.
- AC4: `action` is `may_reuse` only for `valid_reusable`; otherwise `run_fresh`.
- AC5: Response text never contains an absolute path, env value or file name.

**US-2. Conservative by default.** As an operator, I want unknown situations to mean "run it again".
- AC1: No policy file, an unreadable or invalid one, or an unknown schema major version gives `fresh_required` (`no_policy` or `policy_invalid`).
- AC2: A policy file that is untracked or differs from HEAD gives `fresh_required` (`policy_unauthorized`).
- AC3: Any internal error gives `fresh_required` (`internal_error`), never `valid_reusable`.
- AC4: A v1 record, or a v2 record with an unknown analyzer version, is `not_eligible` (`schema_v1`) or `invalidated` (`analyzer_changed`).
- AC5: Failed, timed out, incomplete or errored results are never `valid_reusable`.
- AC6: Records whose hint is `not_eligible`, `stable: false`, or whose required coverage category is not `exact` are never `valid_reusable`.
- AC7: A local record never satisfies a tier that requires CI or reviewer origin (`origin_insufficient`).

**US-3. Exact-input matching.** As an operator, I want reuse tied to the real inputs, not the command text.
- AC1: Candidate lookup keys on command key, working directory, repository and worktree identity, and scope.
- AC2: Inputs are compared per category. The first differing category is named in the response.
- AC3: A changed tracked file, untracked file, lockfile, toolchain, environment or platform gives `invalidated`.
- AC4: A record older than the policy `max_age_hours` (default 24, ceiling 168) gives `invalidated` (`expired`).
- AC5: The same inputs with both a pass and a fail on record give `not_eligible` (`flaky`).

**US-4. Shadow mode.** As a maintainer, I want to measure the engine on real runs before it can matter.
- AC1: With shadow on, each `run_and_watch` computes a decision before running, runs normally, then appends a shadow entry.
- AC2: A shadow entry holds the decision, reason, candidate id, fresh status, fresh inputs digest, and the verdict (`agree`, `validity_miss`, `outcome_miss`).
- AC3: `run_and_watch` results are unchanged, including timing within the overhead budget.
- AC4: Shadow failures are logged once and never affect the run.
- AC5: Shadow is on only when explicitly enabled (`TRACEPULSE_EVIDENCE_SHADOW=on`).

**US-5. Honest benchmark.** As an owner, I want the gate to separate two kinds of error.
- AC1: Incorrect validity reuse = decision `valid_reusable` while a relevant input differed (ground truth from the harness, not from a fresh run).
- AC2: Incorrect outcome reuse = decision `valid_reusable` and the fresh result differs.
- AC3: A fresh pass after an input change still counts as a validity miss.
- AC4: The report states the upper 95% bound on the miss rate, not only the count.

**US-6. Integrations stay read-only.** As a policy or ticket owner, I get a documented interface.
- AC1: A receipt summary (execution id, tier, origin, status, head, dirty, `result_origin`, `capture_complete`, `stable`) is derivable from a record.
- AC2: Change-impact hints may be passed in but never change a decision or override mandatory requirements.
- AC3: Each decision emits one `verification.decision` telemetry event with reason code and no command text.

## Non-functional requirements

- NFR-1 Lookup p95 under 200 ms with a 10 000-record store (in-memory index, no full read).
- NFR-2 Shadow adds under 100 ms p95 to a run on top of Phase 1.5 recording.
- NFR-3 Memory: the index keeps at most 50 recent records per key; growth under 20 MB at the cap.
- NFR-4 Security: no new network surface; tool is not on REST; reason codes come from a closed list.
- NFR-5 Privacy: shadow entries and tool output follow the same no-path, no-value rule as records.
- NFR-6 Observability: structured log line for each internal error class, once per process.

## Out of scope

See `proposal.md`. Nothing in this spec enables reuse.
