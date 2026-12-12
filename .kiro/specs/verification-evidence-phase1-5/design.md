# Design: Verification Evidence Phase 1.5 (coverage manifest, recording only)

**Ticket:** TRP-95 · **ADR:** ADR-006 · **Proposal:** `proposal.md` · **Tasks:** `tasks.md`
**Review it comes from:** `docs/research/verification-evidence-phase2-safety-review.md`
**Status:** approved 2026-12-12. Open questions in section 10 answered as recommended.

## 1. Goal and limits

Add three recorded fields and one derived hint to every evidence record. Nothing reads
them for decisions. `run_and_watch` still runs every requested command and returns the same
result (plus the existing `execution_id`). No reuse path is added.

## 2. Record schema v2

Schema id changes from `tracepulse.verification-evidence/1` to
`tracepulse.verification-evidence/2`. Everything in v1 stays. New fields:

```ts
type CoverageState = "exact" | "metadata_only" | "absent" | "unobservable" | "not_applicable";

interface EvidenceCoverage {
  tracked_content: CoverageState;
  untracked_content: CoverageState;
  ignored_declared_inputs: CoverageState;
  lockfiles: CoverageState;
  installed_dependencies: CoverageState;
  workspace_links: CoverageState;
  built_artifacts: CoverageState;
  toolchain: CoverageState;
  environment: CoverageState;
  secrets: CoverageState;
  platform: CoverageState;
  external_state: CoverageState;
}

// added to EvidenceRecord
coverage: EvidenceCoverage;
analyzer_version: number;           // 2 for Phase 1.5; Phase 1 records have none
stable: boolean;                    // pre-run and post-run content digest equal
eligibility_hint: "not_eligible" | "needs_policy";
hint_reasons: string[];             // reason codes only, no paths or values
```

`hint_reasons` uses a fixed list of codes (section 4). It never holds a path, a file name or
a value, so the privacy test stays valid.

## 3. How each category is filled (from data Phase 1 already computes)

| Category | State rule today |
|---|---|
| `tracked_content` | `exact` when head, tree and tracked-diff digests exist. `unobservable` if not, or if the repo has a `.gitmodules` file (submodule contents are not diffed). |
| `untracked_content` | `exact`; `metadata_only` when any file was over the large-file limit; `unobservable` when any listed file could not be read or statted (TRP-93 sets this). |
| `ignored_declared_inputs` | `unobservable`. Ignored files are not fingerprinted except `.env*` (see environment note). Needs the policy's declared-inputs list. |
| `lockfiles` | `exact` when a lockfile or install marker was hashed; `unobservable` when none was found. |
| `installed_dependencies` | `unobservable`. The installed tree is not hashed. |
| `workspace_links` | `unobservable`. Linked and workspace packages are not resolved. |
| `built_artifacts` | `unobservable`. |
| `toolchain` | `metadata_only`. The node and python binaries are identified by resolved path, size and mtime, not content. |
| `environment` | `exact` for the scrubbed child env digest. Gitignored `.env*` files are `size:mtime`, so if any exist the state is `metadata_only`. |
| `secrets` | `not_applicable` when no secret-shaped variable was declared or present for the child and `inherit_env` is off; otherwise `unobservable`. |
| `platform` | `exact`. |
| `external_state` | `unobservable` (class is `unknown` by default). |

Honest consequence: with today's inputs, almost every record has at least one
`metadata_only` or `unobservable` category. That is intended. It shows what Phase 2 would
have to close (hash binaries by content, hash installed trees, resolve workspace links)
before any command class can be reused. Those closures are separate tickets.

## 4. `eligibility_hint` and reason codes

The hint is **not** a decision. It is stored so the Phase 2 shadow run can compare its
decision with it.

`not_eligible` when any of these hold (hard disqualifiers, whatever the policy says):

| Code | Cause |
|---|---|
| `secret_inputs` | `secrets` is `unobservable` (secret-shaped env declared or present) |
| `inherit_env` | `inherit_env` was set |
| `unstable` | `stable` is false |
| `unverifiable` | `unverifiable_inputs` is true, including TRP-93 unreadable files |
| `untracked_metadata_only` | `untracked_content` is `metadata_only` |
| `env_file_metadata_only` | a gitignored `.env*` file exists (size and mtime only) |
| `submodules` | repo has `.gitmodules` |
| `non_passing` | result status is not `passed` (failed, timed out, incomplete, errored) |

Otherwise `needs_policy`: no hard disqualifier, but reuse still needs a policy that names
the command class and declares which categories it requires as `exact`. `toolchain`
`metadata_only` and the `unobservable` categories do not make the hint `not_eligible` by
themselves, because whether a class requires them is the policy's call (Phase 2 rule 5).
They are still recorded.

## 5. Analyzer version

`EVIDENCE_ANALYZER_VERSION = 2` in `src/constants/evidence.ts`. Rule: bump it whenever the
set of inputs the fingerprint covers or the way it hashes them changes. Phase 1 records have
no field and are treated as version 1.

## 6. Reading old records

- `isEvidenceRecord` accepts schema `/1` and `/2`. A `/1` record has no `coverage`,
  `stable`, `analyzer_version` or hint.
- Readers must treat a `/1` record as `not_eligible` with reason `schema_v1`. Phase 2 will
  enforce this; Phase 1.5 only keeps the type guard accepting both.
- Hash chain: `record_hash` covers the record as written. A chain may hold `/1` then `/2`
  records. Verification is unchanged.
- No migration or rewrite of existing records. Never re-sign.

## 7. Where the code changes

| File | Change |
|---|---|
| `src/constants/evidence.ts` | `EVIDENCE_SCHEMA_ID` stays for v1 as `EVIDENCE_SCHEMA_V1`; add `EVIDENCE_SCHEMA_V2`, `EVIDENCE_ANALYZER_VERSION`, reason-code list |
| `src/evidence/types.ts` | New types; guard accepts both schemas |
| `src/evidence/coverage.ts` (new) | Pure `computeCoverage()` and `deriveHint()`; no I/O |
| `src/evidence/fingerprint.ts` | Return the extra facts coverage needs: large-file flag (exists), `unobserved` (TRP-93), `.gitmodules` present, `.env*` present |
| `src/evidence/recorder.ts` | Write v2 record; set `stable` from the existing post-run check |
| `src/tools/run-and-watch.ts` | **Not changed.** |

## 8. Safety checks

1. Existing tests are not edited. New tests go in new files.
2. The privacy test is extended: the new fields contain no path, file name or env value.
3. Mutation suite: every case from the review (F1 to F9) that this phase can observe has a
   real-git case. Cases that remain `unobservable` have a test asserting that state.
4. Failure of coverage computation never breaks `run_and_watch`: on error the record is not
   written for that run, and the error is logged once (same rule as Phase 1).

## 9. Overhead

Additions are string and boolean work on data already in memory, plus two cheap filesystem
checks (`.gitmodules` and `.env*` presence, the latter already done). The benchmark (task 7)
measures the **whole** recording path with `TRACEPULSE_EVIDENCE=off` versus on, on a clean
tree, a dirty tree, many untracked files, one file over the large-file limit and a store of
10 000 records. Report p50, p95, p99 and peak memory. Budget stays 300 ms added per run.

## 10. Open questions for the operator

1. Is `needs_policy` the right name for the non-disqualified hint? (Alternative: `candidate`.)
2. Should `.gitmodules` presence alone disqualify, or should submodule state be hashed
   later? Recommendation: disqualify now, revisit with a real submodule use case.
3. `skip-worktree` and `assume-unchanged` flags need `git ls-files -v`, which costs one more
   git call per run. Recommendation: add it behind the benchmark, and record the result;
   until then those flags are a known, documented gap.
4. Hashing binaries by content (to move `toolchain` to `exact`) needs a cache keyed by
   resolved path, size and mtime. Recommendation: separate ticket after the Phase 1.5 benchmark.
