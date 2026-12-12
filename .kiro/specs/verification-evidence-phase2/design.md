# Design: Verification Evidence Phase 2 (shadow decision tool)

Ticket TRP-97 · **Approved by the owner 2026-12-12 (all six open questions as recommended; code still waits for the policy layer's confirmation of the schema)** · ADR-007 · Requirements `requirements.md` · Tasks `tasks.md`
Inputs: plan sections 6.2 and 7, safety review sections 3 to 5, ADR-005, ADR-006.

## 1. Architecture

```
agent ──get_verification_evidence──▶ decide() ◀── policy loader ◀── policy file (tracked, clean)
                                        ▲  ▲
                       evidence index ──┘  └── current fingerprint (computeFingerprint, no run)
                              ▲
run_and_watch ─▶ recorder wrapper ─▶ handler ─▶ record append ─▶ index update
                      │ shadow: decide() before run, compare after run
                      ▼
            .tracepulse/evidence/shadow.jsonl
```

New modules (all pure except where noted):

| File | Role |
|---|---|
| `src/evidence/decide.ts` | `decide(request, ctx)` applies the rules in section 4. Pure. |
| `src/evidence/policy.ts` | Parse and validate a policy (JSON Schema owned by TracePulse), pure. |
| `src/evidence/policy-source.ts` | Locate the file, check it is tracked and equals HEAD (I/O, injected). |
| `src/evidence/index.ts` | In-memory index: key to last 50 records, plus flake flags. Built at store open, updated on append. |
| `src/evidence/shadow.ts` | Compare a decision with a fresh outcome, append a shadow entry (I/O, injected). |
| `src/tools/get-verification-evidence.ts` | MCP tool: validate input, fingerprint (no run), call `decide`, shape output. |
| `schemas/verification-policy.schema.json` | The policy JSON Schema (TracePulse owns it, decision D2). |
| `tests/benchmarks/evidence-shadow/` | Mutation corpus runner and scorer. |

`run_and_watch` itself stays unchanged. The shadow hook lives in the existing recorder wrapper.

## 2. Tool contract

Request:

```json
{ "command": "npx vitest run", "cwd": "packages/api", "policy_profile": "unit-fast",
  "refs": { "task": "TIQ-1", "milestone": "TIQ-100/M1" },
  "impact_hint": { "paths": ["packages/api/src"], "source": "code-intelligence" } }
```

Only `command` is required. `refs` are opaque, shape-checked, never resolved. `impact_hint` is
accepted and echoed as `hint_used: false`; it never changes a decision (US-6 AC2).

Response:

```json
{ "decision": "invalidated", "reason": "content_changed", "first_differing": "tracked_content",
  "action": "run_fresh",
  "policy": { "profile_id": "unit-fast", "tier": "V0", "authorized": true, "schema_version": "1.0" },
  "candidate": { "execution_id": "<uuid>", "origin": "local", "status": "passed",
                 "finished_at": "2026-12-12T06:43:41Z", "age_ms": 1920000, "analyzer_version": 2 },
  "coverage_gaps": ["installed_dependencies", "workspace_links"],
  "lookup_ms": 12, "hint_used": false }
```

`reason` comes from a closed list (section 4). No paths, file names or values appear anywhere.
Annotations: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`,
`openWorldHint: false`. Truthful: the tool runs nothing and writes nothing (call counts are
taken by the existing tool telemetry wrapper, which already wraps every tool).

## 3. Policy file

Path: `.tracepulse/verification-policy.json` (the plan's path). Authorization (review step 3):
the file must be tracked and have no diff against HEAD, else `policy_unauthorized`. A policy
in a dirty tree cannot approve its own reuse.

Schema v1 (`schema_version` is `MAJOR.MINOR`; readers accept the same MAJOR):

```json
{ "schema_version": "1.0",
  "profiles": [
    { "id": "unit-fast", "tier": "V0",
      "match": { "argv_prefix": ["npx", "vitest", "run"], "allow_filters": false },
      "class": "hermetic",
      "required_exact": ["tracked_content", "untracked_content", "lockfiles", "environment", "platform"],
      "origin_required": "local",
      "max_age_hours": 24,
      "reuse": "off" } ] }
```

- `tier` is `V0` to `V4`, copied through to receipts. Meaning belongs to the policy layer.
- `class` is `hermetic` or `unknown`. Anything but `hermetic` is `not_eligible`.
- `required_exact` lists categories that must be `exact` (or `absent` / `not_applicable` where
  listed in an optional `allow_absent`). Phase 2 default policy templates must also list
  `installed_dependencies` and `workspace_links` for JS and Python classes, so today they
  never decide `valid_reusable`. That is correct until those are hashed.
- `reuse` is read but ignored in Phase 2 (shadow only).
- A matching profile is chosen by `policy_profile` if given, else by the first `match` that
  fits the normalized command. No match: `fresh_required` (`no_profile`).

TracePulse publishes the JSON Schema plus a fixture set (valid, invalid, unknown major) for
the policy layer's conformance tests.

## 4. Decision order

The first rule that fires decides. Reason codes are the closed list used everywhere.

| # | Rule | Decision, reason |
|---|---|---|
| 1 | Policy file missing | `fresh_required`, `no_policy` |
| 2 | Schema invalid or unknown MAJOR | `fresh_required`, `policy_invalid` |
| 3 | Policy not tracked or differs from HEAD | `fresh_required`, `policy_unauthorized` |
| 4 | No profile matches | `fresh_required`, `no_profile` |
| 5 | Profile `class` is not `hermetic`, or command has an unlisted filter flag | `not_eligible`, `class_not_hermetic` or `filtered_scope` |
| 6 | Compute current fingerprint (no run). Fails or unverifiable | `fresh_required`, `unverifiable_now` |
| 7 | No candidate record for the key | `missing`, `no_record` |
| 8 | Candidate schema v1 | `not_eligible`, `schema_v1` |
| 9 | Candidate analyzer version not in the accepted list (`[2]`) | `invalidated`, `analyzer_changed` |
| 10 | Candidate origin weaker than `origin_required` | `fresh_required`, `origin_insufficient` |
| 11 | Candidate status not `passed` | `invalidated`, `last_not_passed` |
| 12 | Candidate hint `not_eligible`, or `stable` false | `not_eligible`, first of the hint reasons |
| 13 | Any `required_exact` category is not `exact` in the candidate | `fresh_required`, `capture_incomplete` (lists the gaps) |
| 14 | Chain does not verify at the candidate | `not_eligible`, `unverifiable_record` |
| 15 | Any required category differs from now (per category) | `invalidated`, `content_changed` / `lockfile_changed` / `toolchain_changed` / `env_changed` / `platform_changed`, with `first_differing` |
| 16 | Policy digest differs from the one stored on the candidate (if stored) | `invalidated`, `policy_changed` |
| 17 | Age over `max_age_hours` (ceiling 168) | `invalidated`, `expired` |
| 18 | Same inputs have both a pass and a fail on record | `not_eligible`, `flaky` |
| 19 | otherwise | `valid_reusable`, `inputs_identical` |

Notes:
- `valid_reusable` needs all 19 checks to pass. Any exception inside `decide` becomes
  `fresh_required`, `internal_error`.
- The policy digest on a record (rule 16) needs a small record addition; see open question 5.
  Until it exists, rule 16 is skipped and policy changes are caught by rules 3 and 15 only.
- Rule 12 reasons reuse the Phase 1.5 `hint_reasons` list; no new free text.

## 5. Evidence index

Why: reading and parsing the whole store per lookup costs about 170 ms at 10 000 records
(measured, TRP-96) and would break NFR-1 on every call.

- Built when the store opens (records are already parsed there; the open path will return the
  last 50 per key instead of dropping them).
- Key: `command.normalized_key` + `repo.worktree_id` + `command.cwd_rel` + scope kind.
- Updated on `append`. Multi-process safety: a second server appending is not seen until the
  next open; a stale index can only produce `missing` or an older candidate, and rule 15
  compares inputs, so staleness costs a rerun, not a wrong reuse.
- Flake flag: set when two records for one inputs digest disagree on status.
- Memory cap about 20 MB (NFR-3).

## 6. Shadow mode

In the recorder wrapper, when `TRACEPULSE_EVIDENCE_SHADOW=on` and a policy file exists:

1. After the pre-run fingerprint, call `decide` with that fingerprint (no second fingerprint).
2. Run the handler as today.
3. After the record is appended, write one entry to `.tracepulse/evidence/shadow.jsonl`
   (append-only, no hash chain, same directory rules and `.gitignore` as the store):

```json
{ "schema": "tracepulse.verification-shadow/1", "execution_id": "<uuid>", "ts": "...",
  "decision": "valid_reusable", "reason": "inputs_identical", "candidate_id": "<uuid>",
  "fresh_status": "passed", "fresh_inputs_digest": "...", "candidate_inputs_digest": "...",
  "verdict": "agree", "lookup_ms": 14 }
```

`verdict`: `agree` (a non-reusable decision, or `valid_reusable` with the same status and the
same digest), `outcome_miss` (`valid_reusable` but fresh status differs), `validity_miss`
(`valid_reusable` but digests differ, which should be impossible and is the alarm).
Real-traffic shadow cannot see inputs the digest misses; that is why the benchmark harness
(section 8) exists. Shadow entries are a smoke alarm, not the safety proof.

A `shadow_mismatch` also emits one telemetry event. Failures are logged once per class and
never affect the run.

## 7. Telemetry and integrations

| Partner | Interface | Direction |
|---|---|---|
| Policy layer | The JSON Schema and fixtures (section 3); `tier` and `refs` pass through. | TracePulse publishes, they author profiles |
| Ticket system | Receipt summary built from a record: execution id, tier, origin, status, head, dirty, `result_origin`, `capture_complete`, `stable`. Stored as given. | TracePulse to them, read-only |
| Code Intelligence | Optional `impact_hint`. Echoed, never used for a decision. | Them to TracePulse, advisory |
| Agent Usage | Event `verification.decision` with `decision`, `reason`, `profile_id`, `tier`, `lookup_ms`. No command text. | TracePulse to them |
| Rails Profiler | Same event plus `potential_avoided_ms` (the candidate's duration when `valid_reusable`) and `actual_avoided_ms` (always 0 until Phase 3). | TracePulse to them |
| CI evidence | Phase 4. Not in this phase. | none |

Metrics sink: a new `verification` section in the existing telemetry store (not the journal;
the journal inventory test pins five entry types and ADR-005 already avoided changing that).

## 8. Benchmark harness

`tests/benchmarks/evidence-shadow/` builds throwaway git repos from templates (TypeScript and
Python layouts), runs a scripted sequence per scenario, and scores each decision against
ground truth known to the harness (it knows exactly what it changed).

Scenario families and counts follow the review (section 5): input mutation (F1 to F9),
irrelevant change, policy change, analyzer change, storage failure, concurrency,
nondeterminism, expiry. At least 20 cases per family.

Scoring:
- `validity_miss`: decision `valid_reusable` while a relevant input changed (ground truth).
- `outcome_miss`: decision `valid_reusable` and the fresh result differs.
- `needless_invalidation`: not reported as a failure; tracked for usefulness.
- Report counts, the one-sided 95% upper bound (rule of three: about 3/n at zero misses), and
  per-family tables.

Gate to enable Phase 3 (all required): at least 500 real or synthetic shadow decisions plus
at least 200 deliberate mutations, zero validity misses, zero outcome misses, every family at
least 20 cases, security review passed, and owner approval recorded on the ticket.

Because TracePulse must not scan other repositories from this session, the multi-repo part
uses generated fixture repos in this repo's benchmark, plus real-repo shadow logs that the
owner runs from each repo's own session and shares as shadow files (never source).

## 9. Security

- The tool is read-only and not exposed on REST (TRP-63 is open).
- Policy authorization (rule 3) stops an agent editing the policy and its own evidence in one
  change set to force reuse.
- Responses and shadow entries hold only enums, ids, digests, timestamps and booleans.
- Any parse failure, oversize file or unknown field in the policy gives `policy_invalid`. The
  loader caps file size (65,536 UTF-8 bytes; exactly that is accepted, one more is not) and profile count (100).
- Threat check list for the security review: forged record file, forged policy, record from
  another worktree, clock moved back, huge store, malicious `cwd` (must resolve inside the
  project, same rule as `run_and_watch`), policy path symlink.

## 10. Failure modes

| Failure | Behavior |
|---|---|
| Store unreadable or corrupt | `missing` or `not_eligible` (`unverifiable_record`); never reusable |
| Policy file changes between decision and use | Phase 2 has no use; Phase 3 re-checks at use |
| Index stale after another process wrote | At worst an older candidate; rule 15 compares inputs |
| Fingerprint slower than expected | Tool returns `fresh_required` (`unverifiable_now`) after the same timeouts the fingerprint already has |
| Shadow disk full | Logged once, run unaffected |

## 11. Observability

One structured log line per internal error class per process, correlation by `execution_id`.
Counters (telemetry): requests, decisions by code, shadow verdicts, lookup time, index size.

## 12. Open questions (need an owner answer before code)

1. **Policy schema content with the policy layer.** TracePulse owns the schema file; the
   policy layer owns what profiles say. Recommendation: share the draft in section 3 and the
   fixtures first; Phase 2 code starts after they confirm `tier`, `required_exact` names and
   `origin_required`.
2. **Policy file path.** Recommendation: `.tracepulse/verification-policy.json`, tracked.
3. **Shadow default.** Recommendation: off unless `TRACEPULSE_EVIDENCE_SHADOW=on`; revisit
   after the first 500 decisions.
4. **Benchmark repositories.** Recommendation: generated fixtures in this repo plus this
   repo itself; real repos supply shadow files from their own sessions.
5. **Policy digest on records.** Rule 16 needs a `policy_digest` on each record, which is a
   v2 field addition (schema stays v2, analyzer version unchanged). Recommendation: add it
   as an optional field in the first Phase 2 task, test first.
6. **Accepted analyzer versions.** Recommendation: `[2]` hard-coded, extended by a code
   change, never by config.
