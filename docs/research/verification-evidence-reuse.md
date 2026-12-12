# Verification Evidence: Validity and Reuse

**Status:** Proposal (planning only, no code change)
**Ticket:** TRP-90
**Date:** 2026-12-12

## 0. Purpose and boundary

Agents re-run the same lint, type check and unit tests many times. Often nothing
relevant changed since the last green run. This document asks: can TracePulse keep
trustworthy records of past verification runs, and tell an agent when a past result
still holds?

Roles stay split:

| Part | Owns |
|---|---|
| **Policy layer** (external, e.g. a rules/governance framework) | Which checks are required, at which tier, and whether reuse is ever allowed for them |
| **TracePulse** | Running checks, recording evidence, computing validity deterministically, reporting a decision with reasons |

TracePulse never decides a check is *unnecessary*. It only reports whether a
recorded result is still valid for the exact inputs the policy names.

Hard limits for this proposal and every phase:

- `run_and_watch` behaviour is not changed. A requested run always runs.
- Reuse is never implicit. An agent must ask for an evidence decision explicitly.
- No required check is skipped, and no authorization control is weakened.
- Local evidence never stands in for independently required CI or reviewer checks.

---

## 1. Discovery: what exists today

Read from `src/` at `main` (b491ec4).

| Capability | Where | What it gives | Gap for evidence |
|---|---|---|---|
| Command execution | `src/tools/run-and-watch.ts` | exit code, `success`, `duration_ms`, parsed `errors[]`, `test_summary`, `test_counts` (passed/failed/skipped/total), timeout flag in summary text | No execution ID. Result is returned and then discarded. No revision, inputs, env or toolchain recorded. `success` = exit 0 even when zero tests ran. Timeout returns `exit_code: null`. |
| Command safety | `src/tools/run-and-watch-allowlist.ts`, shell-metachar rejection in `run-and-watch.ts` | Commands are single, allowlisted, no pipes or chains | Good news: commands are simple enough to normalize reliably. |
| Env scrub | `src/tools/exec-env.ts` | Child env = process env minus secret-shaped vars; declared `env` passes; `inherit_env` opt-out | Env is not recorded. Secret values must never be recorded either. |
| Output redaction | `src/pipeline/secret-redactor.ts` | Redacts `errors[]` and `raw_output` | Reusable for any text stored in evidence. |
| Command → fingerprint memory | `src/store/lifecycle-hooks.ts` `onCommandRun` | Maps trimmed command string → error fingerprints, to confirm fixes on re-run | In memory only, lost on restart. Keyed by **command string alone** — exactly the matching rule this proposal must not use for reuse. |
| Tool telemetry middleware | `src/mcp/tool-telemetry.ts` `instrumentHandler` | Wraps every tool; records params, duration, token estimate | Natural, non-invasive hook point to record evidence *around* `run_and_watch` without editing it. Today records no result payload. |
| Audit buffer | `src/store/audit-buffer.ts` | 200-record in-memory ring, loop detection | Ephemeral. Fine for live metrics, not for evidence. |
| Event journal | `src/persistence/event-journal.ts`, `journal-types.ts`, `journal-bridge.ts` | Append-only JSONL, sync flush, crash-safe; types: error, lifecycle, tool_call, session_start/end | **Truncated on every startup** after compaction into `telemetry.json` aggregates. So it cannot hold evidence across sessions. No `verification` entry type. |
| Session identity | journal `sid` = process start ISO; `session_start.agent` from MCP clientInfo | Per-process session + agent name | No worktree, repo or task identity. |
| Store location | `.tracepulse/` relative to process cwd (`src/constants/services.ts`) | Per-project local state, gitignored | Each git worktree gets its own store. No cross-worktree sharing. |
| Git access | `src/correlation/git-diff-correlator.ts` | Safe `execFile("git", …)` with 5 s timeout, repo-root detection | Reusable to read `HEAD`, tree hash, dirty state. |
| Diff cache | `src/correlation/diff-cache.ts` | 30 s in-memory cache of diff correlation | Time-based only. Not evidence. |
| Composite verifiers | `src/tools/verify-build.ts`, `verify-loop.ts`, `verify-fix.ts` | Type check + build (fixed allowlist), and live-buffer watch verdicts | `verify_loop`/`verify_fix` judge *live runtime state* in a time window. They are inherently not reusable. `verify_build` steps are reusable candidates. |
| Episode cost | `src/analysis/episode-cost.ts`, telemetry segmentation spec | Token/time cost per error episode | Source pattern for verification-economics metrics. |
| REST transport | `src/transport/rest-endpoints.ts`, `rest-auth.ts` | Read endpoints; optional API key | `run_and_watch` is not exposed (good). API key is optional, default-allow (TRP-63 open). Evidence lookup must not be exposed over REST until default-deny lands. |

**Summary:** TracePulse already has the execution path, safe command shape, env
scrub, redaction, crash-safe append writes, a wrap point, and git access. It lacks
four things: an execution ID, a persistent evidence store that survives restarts,
an input fingerprint, and a validity decision.

---

## 2. Gap analysis

| # | Requirement | Today | Gap | Phase |
|---|---|---|---|---|
| G1 | Verification execution ID | none | add ULID per run, returned additively | 1 |
| G2 | Repo + worktree identity | cwd only | `git rev-parse --git-common-dir` (repo) + `--show-toplevel` (worktree) | 1 |
| G3 | Revision + dirty fingerprint | none | `HEAD` SHA, `HEAD^{tree}`, hash of `git diff HEAD --binary`, hash of untracked non-ignored files | 1 |
| G4 | Normalized command + params | trimmed string | tokenized argv, resolved cwd (repo-relative), `timeout_seconds`, `max_lines` excluded (output-only), declared env names | 1 |
| G5 | Verification scope | none | `scope` = repo / package path / explicit file set; default whole worktree | 1 |
| G6 | Input fingerprints | none | composite `inputs_digest` (see §4) | 1 |
| G7 | Test source + config identity | none | covered by worktree content digest in Phase 1; per-package in Phase 5 | 1/5 |
| G8 | Dependency + lockfile identity | none | hash of lockfiles + installed-state markers | 1 |
| G9 | Runtime + toolchain versions | none | resolved binary path + version string + node/python versions | 1 |
| G10 | Execution environment identity | none | hash of non-secret env (post-scrub) + OS/arch + `inherit_env` flag | 1 |
| G11 | External-state dependencies | none | declared by policy class; heuristic flags (DB URL present, network tools) | 2 |
| G12 | Exit status + result summary | returned, not kept | persisted | 1 |
| G13 | Start time + duration | duration only | add `started_at`, `finished_at` | 1 |
| G14 | Origin + integrity | none | `origin` (local/ci/imported), record hash chain, optional HMAC | 1/4 |
| G15 | Verification tier | none | carried from policy profile | 2 |
| G16 | Freshness + reuse eligibility | none | validity model §5 | 2 |
| G17 | Persistent store surviving restart | journal truncates | separate `evidence/` store with own retention | 1 |
| G18 | Read-only discovery | none | new tool `get_verification_evidence` | 2 |
| G19 | Metrics | partial (audit, journal) | new `verification` journal entries + rollup | 1/2 |

---

## 3. Evidence contract (v1)

One JSON object per run, appended to
`.tracepulse/evidence/records.jsonl`. Never edited in place. Size target < 2 KB.

```jsonc
{
  "schema": "tracepulse.verification-evidence/1",
  "execution_id": "01JF...ULID",           // G1
  "origin": "local",                        // local | ci | imported   (G14)
  "producer": { "tool": "run_and_watch", "tracepulse_version": "0.9.x",
                "session_id": "<sid>", "agent": "claude-code" },

  "repo": {                                 // G2
    "common_dir_id": "sha256(<realpath git-common-dir>)",
    "worktree_id": "sha256(<realpath toplevel>)",
    "remote_id": "sha256(<normalized origin url>)"   // optional, for CI matching
  },
  "revision": {                             // G3
    "head": "<40-hex sha>",
    "tree": "<HEAD^{tree} sha>",
    "dirty": true,
    "tracked_diff_digest": "sha256(git diff HEAD --binary)",
    "untracked_digest": "sha256(sorted path+content of untracked non-ignored files)"
  },

  "command": {                              // G4
    "argv": ["npx", "vitest", "run"],
    "cwd_rel": "packages/api",              // relative to worktree root
    "declared_env_names": ["NODE_ENV"],
    "declared_env_digest": "sha256(sorted k=v of declared env)",
    "inherit_env": false,
    "normalized_key": "sha256(argv + cwd_rel + declared_env_digest + inherit_env)"
  },
  "scope": { "kind": "worktree", "paths": [] },  // G5: worktree | package | paths

  "inputs": {                               // G6–G10
    "content_digest": "sha256(tree + tracked_diff_digest + untracked_digest)",
    "dependency_digest": "sha256(lockfiles + install markers)",
    "lockfiles": { "package-lock.json": "sha256..", "uv.lock": "sha256.." },
    "toolchain": { "node": "v22.11.0", "python": "3.12.7",
                   "binary": { "path_rel": "node_modules/.bin/vitest", "version": "3.2.1" } },
    "environment_digest": "sha256(sorted non-secret env k=v after scrub)",
    "secret_env_names_present": ["DATABASE_URL"],   // names only, never values
    "platform": { "os": "linux", "arch": "x64" },
    "inputs_digest": "sha256(all of the above)"
  },

  "external_state": {                       // G11
    "class": "hermetic",                    // hermetic | local-service | network | live | unknown
    "source": "policy",                     // policy | heuristic | default
    "flags": []                             // e.g. ["db_url_present"]
  },

  "result": {                               // G12, G13
    "status": "passed",                     // passed | failed | timed_out | errored | incomplete
    "exit_code": 0,
    "test_counts": { "passed": 412, "failed": 0, "skipped": 3, "total": 415 },
    "error_count": 0,
    "error_fingerprints": [],
    "started_at": "2026-12-12T06:43:10.120Z",
    "finished_at": "2026-12-12T06:43:41.902Z",
    "duration_ms": 31782
  },

  "policy": {                               // G15 (filled only when a profile is supplied)
    "profile_id": "unit-fast", "tier": "V0", "profile_digest": "sha256..."
  },
  "refs": { "task": "TIQ-1", "milestone": "TIQ-100/M1" },  // task = ticket alias; milestone = <stream alias>/<milestone id>; opaque, never resolved

  "integrity": {                            // G14
    "prev_record_hash": "sha256 of previous line",
    "record_hash": "sha256 of this record minus integrity",
    "hmac": null                            // Phase 4: per-store key
  }
}
```

Rules:

- Only redacted text is stored. No raw output, no secret values, no env values for
  secret-shaped names.
- If any digest cannot be computed (git missing, timeout, file unreadable), the field
  is `null` and the record is marked `unverifiable_inputs: true`. Such records are
  stored for metrics but are never reusable.
- `status` is derived, not copied: `passed` requires exit 0, no timeout, and — for
  a command recognized as a test runner — `test_counts.total > 0` and
  `failed == 0`. Exit 0 with zero tests collected is `incomplete`.

---

## 4. Input fingerprint (Phase 1: exact input)

`content_digest` covers every file git can see in the worktree: the committed
tree, tracked edits, and untracked files that are not ignored. This is
deliberately the whole worktree, not the scope. A narrower scope is a Phase 5
question.

Ignored files (`node_modules/`, `.venv/`, build output) are not in the content
digest. They are covered by `dependency_digest`:

| Stack | Hashed |
|---|---|
| npm/pnpm/yarn | lockfile + `node_modules/.package-lock.json` (or `.modules.yaml` / `.yarn-state.yml`) |
| uv / pip | `uv.lock` / `poetry.lock` / `requirements*.txt` + `.venv/pyvenv.cfg` + sorted `site-packages/*.dist-info` names |
| cargo | `Cargo.lock` |
| go | `go.sum` |

If the stack is unknown, `dependency_digest` is `null` → not reusable.

Build output that a check reads (e.g. tests over `dist/`) is a known hole. Policy
must mark such checks `class: unknown` or include the build step in the same
profile.

Cost: `git diff HEAD --binary` and untracked hashing scale with change size, not
repo size. Budget: p95 under 300 ms on this repo. Measured in the benchmark (§10).

---

## 5. Validity model

A decision is computed for a **request** = (normalized command, scope, worktree,
policy profile). Checks run in this order. The first failing rule decides.

| # | Rule | Fails → |
|---|---|---|
| R1 | Policy profile says `reuse: never`, or `fresh_required` for this tier, or none supplied | `fresh_required` |
| R2 | Request tier requires independent CI or reviewer evidence and the candidate's origin is `local` | `not_eligible` (reason `origin_insufficient`) |
| R3 | `external_state.class` is not `hermetic` (policy-declared) | `not_eligible` |
| R4 | No record with same `repo.common_dir_id`, `command.normalized_key`, `scope` | `missing` |
| R5 | Latest matching record `status != passed` | `invalidated` (reason `last_result_not_passed`) — a failure is never reused as success, and it hides older passes |
| R6 | `unverifiable_inputs` or integrity hash mismatch | `invalidated` (reason `unverifiable`) |
| R7 | Recompute current `inputs_digest`; differs from record | `invalidated` with the first differing component (`content`, `dependency`, `toolchain`, `environment`, `platform`) |
| R8 | Record older than `max_age` from profile (default 24 h; never above 7 d) | `invalidated` (reason `expired`) |
| R9 | Record's `policy.profile_digest` differs from current profile | `invalidated` (reason `policy_changed`) |
| R10 | Flake guard: same `inputs_digest` has both a pass and a fail in history | `not_eligible` (reason `nondeterministic`) |
| — | All pass | `valid_reusable` |

Decision states (as requested):

| State | Meaning | Agent must |
|---|---|---|
| `valid_reusable` | Exact inputs unchanged, passed, fresh, eligible | May cite it, labelled as reused |
| `invalidated` | A record exists but no longer holds | Run fresh |
| `missing` | No matching record | Run fresh |
| `not_eligible` | Check class or origin can never be reused here | Run fresh (or obtain CI/reviewer evidence) |
| `fresh_required` | Policy demands a fresh run | Run fresh |

Conservative defaults:

- Default class is `unknown` → not reusable. Only a policy profile can mark a check
  `hermetic`.
- Heuristic flags only ever *downgrade* (e.g. a `DATABASE_URL`-shaped var present
  forces `local-service`). They never upgrade.
- Live env tests, external-state checks, time-dependent tests, e2e, `verify_loop`,
  `verify_fix`, `watch_for_errors`, and any `inherit_env: true` run are never reusable.
- Partial runs (`-k`, `--grep`, `-t`, single-file paths) produce a distinct
  `normalized_key`, so they can never satisfy a full-suite request.
- Cross-revision reuse is out of scope until Phase 5.

---

## 6. Agent interface

### 6.1 Unchanged

`run_and_watch` keeps its contract. Phase 1 records evidence *around* it, via the
telemetry wrapper, with no change to behaviour. One additive response field,
`execution_id`, ships in Phase 1 (approved 2026-12-12, decision D1). It is the
only change to the tool's output shape.

### 6.2 New read-only tool: `get_verification_evidence` (Phase 2)

Never runs anything. Never writes anything except a metrics entry.

Request:

```json
{ "command": "npx vitest run", "cwd": "packages/api",
  "scope": "worktree", "policy_profile": "unit-fast",
  "refs": { "task": "TRP-90" } }
```

Response:

```json
{
  "decision": "invalidated",
  "reason": "content_changed",
  "detail": "tracked_diff_digest differs (3 files changed since record)",
  "policy": { "profile_id": "unit-fast", "tier": "V0", "source": ".tracepulse/verification-policy.json" },
  "candidate": { "execution_id": "01JF...", "origin": "local",
                 "finished_at": "2026-12-12T06:43:41Z", "status": "passed" },
  "action": "run_fresh",
  "lookup_ms": 142
}
```

`action` is `run_fresh` for every state except `valid_reusable`, where it is
`may_reuse`.

### 6.3 Opt-in composite: `verify_or_reuse` (Phase 3)

Only for callers that want one call. It returns either a fresh run (full
`run_and_watch` payload plus `result_origin: "fresh"`) or a reused result:

```json
{ "result_origin": "reused", "original_execution_id": "01JF...",
  "original_finished_at": "...", "decision": "valid_reusable",
  "policy": { ... }, "result": { ...stored summary... } }
```

A reused response never contains fake timing, fake output or a `success` field
that could be mistaken for a new run. It has no `raw_output`.

### 6.4 No silent skipping

- If an agent calls `run_and_watch`, the command runs. Always.
- `verify_or_reuse` with `force_fresh: true` always runs.
- Every reuse is logged as a `verification` journal entry and counted.

---

## 7. Integration interfaces

All integration is by file or by opaque fields. TracePulse resolves nothing
external at decision time.

| Consumer / source | Interface | Direction | Trust rule |
|---|---|---|---|
| **Policy layer** (verification profiles) | `.tracepulse/verification-policy.json` (path overridable) or a per-call `policy_profile` name resolved from it. Fields: `profile_id`, `tier`, `commands[]` (argv patterns), `class`, `reuse: never|exact`, `max_age`, `requires_origin: local|ci|reviewer` | in | Profile digest stored on each record; a changed profile invalidates (R9). No profile → `fresh_required`. |
| **Change-impact service** (code graph) | Optional `impact` hint on request: affected packages/paths | in | Advisory only. May suggest a scope. Never widens reuse; cannot override R1–R3. Ignored entirely until Phase 5. |
| **Usage telemetry** (agent consumption, waiting time) | `verification` journal entries + `GET /api/verification/metrics` (read-only, after TRP-63 default-deny) + rollup in `telemetry.json` | out | Counts and durations only; no command output. |
| **Cost profiler** (verification economics) | Same rollup, plus per-decision `avoided_ms` (= candidate `duration_ms` when reused) and `lookup_ms` | out | "Potentially avoided" is labelled as an estimate. |
| **Ticket system** (task / milestone refs) | `refs.task`, `refs.milestone` opaque strings on requests and records | in | Stored, filtered on, never fetched or validated. |
| **GitHub Actions evidence** | Phase 4 importer: `gh run view <id> --json headSha,conclusion,workflowName,jobs` → `origin: "ci"` record | in | Accept only if `headSha == revision.head`, worktree clean, workflow file digest matches the committed one, conclusion `success`, job name matches profile. CI evidence may satisfy a CI-tier request. Local evidence never does (R2). |

---

## 8. Safety assessment

| Threat | Effect | Control |
|---|---|---|
| Stale pass reused after a relevant change | False green | Exact-input digest over whole worktree + deps + toolchain + env; first-failing-rule order; default not reusable |
| Change outside git view (ignored build output, global tool upgrade, OS package) | False green | Dependency + toolchain digests; unknown stack → not reusable; build-reading checks must be `unknown` or bundled |
| Flaky test passes once, reused | False green | R10 flake guard; failure hides older passes (R5) |
| Partial run satisfies full request | False green | Normalized key includes argv filters |
| Zero tests collected reported green | False green | `incomplete` status |
| Timeout or crash recorded as pass | False green | Status derived; `timed_out`/`errored` never reusable |
| Local evidence presented as CI or review | Governance bypass | R2 origin rule; `result_origin` label; CI import requires SHA match |
| Agent forges or edits records | False green | Hash chain; Phase 4 HMAC with key outside the worktree (`~/.config/tracepulse/`); mismatch → `unverifiable` |
| Cross-worktree contamination | Wrong inputs | Worktree id + full content digest; shared store keyed by repo id (hash of git common dir), never by worktree path |
| Secrets in evidence | Leak | Store only redacted summaries, env names for secret-shaped vars, digests of non-secret env only |
| Evidence store exposed over REST | Recon / leak | No REST until TRP-63 default-deny; read-only; no raw output |
| Reuse path becomes a skip button | Governance bypass | Reuse only through explicit tools; `run_and_watch` unchanged; policy required; every reuse journaled |
| Concurrent writers (parallel agents) | Corrupt store | `O_APPEND` single-line writes < PIPE_BUF-safe size; corrupt lines skipped on read (journal pattern) |
| Clock skew / tampered time | Expired evidence looks fresh | `max_age` uses monotonic `finished_at` vs now; future timestamps → `unverifiable` |
| Store growth | Disk | Retention: 30 days or 10 000 records per repo, whichever first; compaction keeps only the latest record per (key, inputs_digest) |

Residual risk: a check that reads state no digest covers (a local DB, a cache
directory, the network) can still be wrongly reused if policy misclassifies it as
`hermetic`. That is a policy error. The shadow benchmark (§10) is how it gets
caught before reuse is switched on.

---

## 9. Phased plan

Each phase ends with a gate. No phase starts until the previous one is merged and
its gate is met. ADR-005 (evidence store and validity model) is written at the
start of Phase 1.

| Phase | Deliverable | Behaviour change | Gate to next |
|---|---|---|---|
| **0** (this doc) | Gap analysis, contract, model, plan | none | Owner approval |
| **1 Record** — ✅ built (TRP-92, ADR-005) | `src/evidence/` module: `fingerprint.ts` (git + deps + toolchain + env digests), `evidence-store.ts` (append-only JSONL, hash chain, retention), `status.ts` (derived status). Recording wired in the telemetry wrapper around `run_and_watch` and `verify_build` steps. `verification` journal entry type. Optional additive `execution_id` field (needs approval). | none to existing outputs (except the optional field) | Unit + golden tests for every digest component; mutation suite (§10.2) 100 % invalidation; p95 fingerprint < 300 ms on this repo |
| **2 Shadow decide** | `get_verification_evidence` read-only tool; policy file loader; validity model R1–R10; shadow mode: on every `run_and_watch`, compute what the decision *would* have been, then compare with the fresh outcome | new read-only tool | ≥ 500 shadow decisions across ≥ 3 repos, **0 incorrect reuse**, lookup p95 < 200 ms |
| **3 Opt-in reuse** | `verify_or_reuse` composite; `result_origin` labelling; `force_fresh`; per-profile `reuse: exact` switch, default off | new opt-in tool | 2 weeks in use with 0 incorrect reuse found by periodic forced re-run sampling (10 % of reuses re-executed) |
| **4 Share + import** | Shared store at `~/.local/state/tracepulse/<repo-id>/evidence/` for cross-worktree reuse (decision D3); HMAC integrity; GitHub Actions importer; REST read endpoint (after TRP-63) | read endpoint | Same correctness gate; security review (Tier 2 SRR) |
| **5 Scope-aware** | Per-package content digests; change-impact hints narrow scope; dependency-aware invalidation | reuse across unrelated edits | Research spike first; must re-pass the Phase 2 shadow gate at the new granularity |

---

## 10. Benchmark methodology

### 10.1 Shadow-mode correctness (primary)

In Phase 2, every real `run_and_watch` still runs. Before it runs, TracePulse
computes the decision. After it finishes, it compares:

| Shadow decision | Fresh outcome | Counted as |
|---|---|---|
| `valid_reusable` | passed | correct reuse (would have saved `duration_ms`) |
| `valid_reusable` | failed / incomplete | **incorrect reuse detected** — blocking defect |
| any other | any | correct conservative (or missed opportunity, if outcome == candidate) |

Target: incorrect reuse = 0. Any single incorrect reuse blocks Phase 3 and gets a
bug document with a variant search.

### 10.2 Invalidation mutation suite (deterministic, CI)

Fixture repos (node + python). Record a pass. Apply one mutation. Assert the
decision is `invalidated` with the right reason:

edit tracked file · stage-only edit · add untracked file · delete file · change
lockfile · reinstall deps with different version · change declared env · change
non-secret inherited env · switch `inherit_env` · change tool binary version ·
change node/python version (fake on PATH) · add `-k` filter · edit policy profile ·
age past `max_age` · tamper record line · switch worktree · checkout other commit
and back (must become **valid** again: exact-input reuse is content-based).

### 10.3 Economics

Per repo and per week, from the `verification` journal rollup:

- Verification requests, fresh executions, forced fresh executions
- Decisions by state; rejection reasons histogram
- Potentially avoided execution time = sum of `duration_ms` of correct-reuse candidates
- Evidence lookup overhead (`lookup_ms` p50/p95) and fingerprint cost
- Net = avoided − (lookup + fingerprint overhead on every run)
- Incorrect reuse detected (shadow + sampling)
- Verification outcomes and later regressions: a pass that was reused, followed by a
  failure on the same `normalized_key` at the next fresh run with unchanged
  `inputs_digest`, counts as a possible regression miss.

### 10.4 Validity of the experiment

- Same machine class across arms; record memory and load per run.
- Report raw counts, not just ratios.
- Separate repos with fast suites (< 10 s) from slow ones; avoided time only
  matters where suites are slow.
- Write method and results to `docs/research/experiments-index.md` as runs happen.

---

## 11. Metrics (journal entry `verification`)

```jsonc
{ "type": "verification", "ts": 0, "sid": "...", "data": {
  "kind": "request|execution|decision|reuse|forced_fresh|shadow_mismatch",
  "execution_id": "...", "decision": "invalidated", "reason": "content_changed",
  "profile_id": "unit-fast", "tier": "V0",
  "duration_ms": 31782, "lookup_ms": 142, "fingerprint_ms": 88,
  "avoided_ms_estimate": 0, "refs": { "task": "TRP-90" } } }
```

The journal is truncated on startup, so these entries are also rolled up into
`telemetry.json` by the existing compactor (new `verification` section).

---

## 11b. Shared contract with the policy layer and ticket system (2026-12-12)

- `policy.tier` uses the shared tokens `V0`–`V4` (owned by the policy layer). `V0` =
  development feedback; TracePulse still records V0 runs locally, but nothing is attached to
  a ticket. No profile → `tier: null` → `fresh_required`.
- `refs.task` = ticket alias; `refs.milestone` = `<stream alias>/<milestone id>`. Stored as
  opaque strings with a light shape check; invalid values become `null` with flag `invalid_ref`.
- Summary handed to the ticket system: `execution_id` (UUID v4, opaque), `tier`, `origin`,
  `status`, `revision.head`, `revision.dirty`, `result_origin`. Evidence from a dirty
  worktree does not prove a commit passed.

## 12. Decisions (2026-12-12, owner)

| # | Question | Decision | Why |
|---|---|---|---|
| D1 | Additive `execution_id` on `run_and_watch`? | **Yes**, Phase 1. | Lets an agent cite the exact run. Additive field only. |
| D2 | Who owns the policy-file schema? | **TracePulse owns the schema; the policy layer owns the content.** TracePulse publishes a versioned JSON Schema (`schemas/verification-policy.v1.json`) and rejects files that fail it (→ `fresh_required`). The policy layer writes profiles that conform. | The reader that enforces safety must define and validate what it accepts. The schema ships with the code that enforces it, so they never drift. A public tool cannot depend on a private schema. |
| D3 | Where does evidence live? | **Phases 1–3:** `<worktree>/.tracepulse/evidence/` (the project's existing `.tracepulse/`, already gitignored). **Phase 4 (cross-worktree):** `~/.local/state/tracepulse/<repo-id>/evidence/`, HMAC key in `~/.config/tracepulse/`. | `.tracepulse/` is per worktree, because TracePulse writes it relative to its own working directory. Each worktree therefore has its own store. Sharing between worktrees needs one place outside them all. A user-level folder survives `git worktree remove` and is never inside a git directory. |
| D4 | Default `max_age`? | **24 h.** Hard ceiling 7 d. Revisit with shadow-mode data. | Conservative start. The benchmark (§10.3) shows whether shorter is needed. |


## 13. Phase 1.5 status (2026-12-12)

Built (TRP-95, ADR-006): schema v2 records carry a per-category coverage manifest,
`analyzer_version`, `stable`, an advisory `eligibility_hint` and fixed-list `hint_reasons`.
Recording only; no reuse. Real-git tests document each known blind spot (`coverage-mutations`),
the whole-path overhead is in Experiment 2c, and the privacy test covers the new fields.
Open: store-open cost at 10 000 records (TRP-96).
