# Integration-aware verification and evidence reuse: proposal

Ticket TRP-98 · Status: proposal for owner review, 2026-12-12 · Planning only
Extends: `verification-evidence-reuse.md` (plan), `verification-evidence-phase2-safety-review.md`,
ADR-005, ADR-006, ADR-007. It does not replace or duplicate them.

Nothing in this document changes live CI, adds a tool, changes a schema, pushes a branch or
merges a PR. Each such step needs the owner's approval, named in section 10.

## 0. Why this exists

A stacked pull request incident showed that three things are coupled too tightly: Git branch
dependencies, integration decisions, and when verification runs. Deleting the base branch of a
stacked PR closed the PR and forced a replacement PR with the same code, which needed a new
CI run. Evidence needs an identity that survives branch renames, retargets, squash merges and rebases
when the inputs are the same, and that is rejected when they are not.

Two claims must be kept apart:

| Claim | Meaning | Who owns it |
|---|---|---|
| Execution claim | "These exact inputs passed this check." | TracePulse (evidence) |
| Integration claim | "This change, merged onto the current base, passes the required checks." | The policy layer (decision), using TracePulse findings |

TracePulse records the first and supplies findings about the second. It never authorizes a
merge or a release.

## 1. Evidence identity across Git operations

### 1.1 What the record keys on today (read from the code)

- **Lookup key:** hashed worktree root path, working directory relative to the root,
  normalized command key, scope. The branch name is not part of it.
- **Input identity (compared by `decide()` per required category):**
  - tracked content: HEAD sha, HEAD tree sha, digest of the tracked diff against HEAD
  - untracked content: digest of untracked non-ignored files
  - lockfiles, toolchain binaries, environment, platform
- **Not captured:** the merge base, the target branch, the base tree, anything about the PR.

Two details matter for this proposal:

1. **HEAD sha is compared as well as the tree.** Identical trees under different commit shas
   (a rebase that changes nothing, a squash merge of the same content) therefore count as
   changed. This is conservative but causes needless reruns (finding G1 below).
2. **The worktree id is a hash of the path.** A moved or recreated directory gives a new id and
   the evidence is `missing`. Conservative; a rename of the branch does not matter.

### 1.2 Operations versus what changes

| Operation | Head sha | Head tree | Worktree key | Merge base | Evidence today | Should it be reusable? |
|---|---|---|---|---|---|---|
| Branch created from the same commit | same | same | same | n/a | valid | Yes. Same inputs. |
| Branch renamed | same | same | same | same | valid | Yes. Branch name is not an input. |
| PR retargeted to another base | same | same | same | **changes** | valid (base not seen) | Execution claim yes. Integration claim no: base changed. |
| Parent PR merged by merge commit | same child head | same | same | **changes** | valid | Execution yes. Integration needs a new check on the merged result. |
| Parent PR squash merged, child rebased | **changes** | **changes** (child now sits on the squash) | same | **changes** | invalidated (content) | No. The tree is different, so inputs differ. Correct. |
| Rebase with no net change to the tree | **changes** | same | same | may change | invalidated (head differs) | Execution claim: yes if the command does not read history. Today: no (G1). |
| Squash merge, identical source tree | different sha | same | same | n/a | invalidated (head differs) | Same as above. |
| Same tree, different environment or dependencies | same | same | same | same | invalidated (env, lockfile) | No. Tree identity is not input identity. |
| Same tree, policy changed | same | same | same | same | invalidated only if the record stored a policy digest (G3) | No. |
| New worktree for the same repository | same | same | **changes** | same | missing | Conservative. Cross-worktree sharing is Phase 4 of the plan. |

Rule that stays: **a Git tree match is never proof that every test input matches.** Ignored
files, installed packages, the environment, the toolchain, secrets and the clock sit outside
the tree. They stay covered by the coverage manifest (ADR-006) and by the policy.

### 1.3 Recommended identity model

Keep two identities, kept separate in the record:

- **Execution identity (exists):** the per-category inputs. This decides "same inputs".
- **Integration identity (new, optional):** merge-base sha, base ref sha, base tree sha, and a
  hash of the target ref name. Recorded only when the caller names a target. It never changes
  the execution decision by itself. It is evidence for the policy layer's integration claim.

Commit identity (head sha) becomes policy-selectable for hermetic classes
(`ignore_commit_identity`), so a rebase with an identical tree may reuse evidence for commands
that do not read history. Default stays strict.

## 2. Evidence schema review

| Needed field | Exists? | Where | Decision |
|---|---|---|---|
| Original execution id | Yes | `execution_id` | Reuse must reference it. No new receipt is ever created for reused evidence. |
| Head revision | Yes | `revision.head` | Keep. |
| Integration base revision | **No** | none | **New, optional** `integration` object (Phase 1.6, recording only). |
| Source tree identity | Yes | `revision.tree` | Keep. |
| Complete verification input digest | Yes | `inputs.inputs_digest` plus per-category digests | Keep. The per-category comparison is the authority, not the single digest. |
| Policy digest | Field exists, **never written** | `policy_digest` (optional, added in Phase B) | Written when shadow mode loads a policy (Phase D). See 2.1. |
| Verification tier | No (derived at decision time) | profile in the policy | Store the profile summary on the record (see 2.1). |
| Execution origin and trust | Partly | `origin` is only `local`; `integrity.hmac` is null | Widen in Phase 4 with signing. |
| Verification scope | Yes, fixed | `scope.kind = worktree` | Keep until Phase 5. |
| Dependency and environment identity | Partly | lockfiles and env digests; installed packages unobservable | Closing this is a separate ticket (hash installed trees). |

### 2.1 What `policy_digest` contributes, and the gap

`policy_digest` lets a later reader detect that the policy changed since the record was written
(decision rule 16): a profile moved tier, a required category was added, or the origin needed
became stricter. For integration it adds one more thing: the policy file is tracked, so it can
differ between a branch and its base. A record written under the branch's policy must not be
judged under the base's policy without noticing.

Gap G3: Phase B added the field and the check, but **no code writes the digest yet**. Until
the recorder writes it (it needs the policy loaded at record time, which is the shadow wiring
of Phase D), rule 16 is dormant. Recommendation: keep it in Phase D, not Phase B. Also record
the profile summary (`profile_id`, `tier`) in the existing `policy` placeholder (currently
`null`) at the same time, so a receipt can name its tier without re-reading the policy.

### 2.2 Proposed additions (all optional, all recording-only)

```jsonc
"integration": {            // only when a target ref is named; never affects the execution decision
  "target_ref_hash": "sha256 of the ref name",
  "base_sha": "...",        // current tip of the target ref
  "merge_base_sha": "...",
  "base_tree_sha": "..."
},
"policy": { "profile_id": "unit-fast", "tier": "V0" }   // replaces the null placeholder when a policy was loaded
```

No other new fields. Duplication avoided: the input digests, execution id and per-category
coverage already exist and are reused as they are.

## 3. Read-only verification planning

Today `get_verification_evidence` answers for one command. An integration gate needs the
answer for a required set of checks against a candidate integration state.

### 3.1 Proposal: `plan_verification` (read-only, later phase)

Request:

```jsonc
{ "required": [ { "command": "npx vitest run", "profile": "unit-fast" } ],   // from the policy layer
  "integration": { "target_ref": "main" },                                    // candidate state
  "refs": { "task": "...", "milestone": "..." } }
```

Response, per required item and overall:

- `decision` and `reason` from the existing closed lists, plus integration reasons
  `base_changed` and `base_unknown`
- `rule` (the decision rule number that fired): the provenance of the recommendation
- `candidate`: original `execution_id`, finished time, analyzer version, policy digest, origin
- `fresh_required`: the list of checks that must run again, with the reason for each
- `estimate`: expected duration from recent records of the same key (median of the retained
  records, with `n`), and a CI-minutes figure computed from it with a configurable multiplier,
  flagged as an estimate
- `reuse_receipt_ref`: the original `execution_id` when reusable. **No new receipt is created.**
  A reused result is labelled `result_origin: "reused"` and carries the original id.

It composes `decide()` per item. It adds no rule and no new way to say "valid". Integration
only ever adds reasons that make an answer less reusable.

### 3.2 Why a separate tool, not more parameters

`get_verification_evidence` stays small and stable (it is the contract the policy layer tests
against). Planning composes it and adds estimates and integration state. Keeping them separate
keeps the safety-critical surface unchanged.

## 4. Impact analysis: stay conservative

Whole-input invalidation remains the default. Narrower scopes (a component, a package) are
allowed only when all of these hold; until then, scope cannot be established and the whole
worktree is the scope.

| Prerequisite | Today | Needed before narrowing |
|---|---|---|
| Declared component paths in the policy | none | policy field `scope_paths` |
| Input provenance: which files the command actually read | none | a recorded read-set (for example from the runner's own reporter), not inferred |
| Dependency coverage: installed packages and workspace links hashed | `unobservable` | hashed or declared |
| Generated and ignored files the command consumes | `unobservable` | declared inputs, hashed |
| Fixtures and test data | covered only if tracked | declared if ignored |
| Environment, toolchain, secrets | partly covered | binaries by content; secrets stay disqualifying |
| Concurrent workspace changes | `stable` flag, no lock | a lock or generation counter for shared worktrees |
| Shadow gate at the new granularity | n/a | full benchmark re-pass (plan Phase 5) |

Hints from change-impact analysis stay advisory: accepted, recorded as "not used", never able
to narrow a scope or override a requirement. Affected-test selection is out of scope.

## 5. Trusted integration boundaries

- Origin strength is ordered `local` < `ci` < `reviewer`. A profile states the weakest
  origin that can satisfy it. Local evidence never satisfies a profile that needs CI or reviewer
  evidence. The policy layer already agreed: V0 and V1 accept local, V2 and V3 need CI, V4 never
  reuses.
- TracePulse supplies findings (eligible, invalidated, missing, insufficient origin, base
  changed). The policy layer decides whether a merge or release may proceed.
- Evidence that is changed, expired, unverifiable, from an unknown schema or analyzer, or
  recorded under a different policy is never presented as satisfying a requirement.
- No finding authorizes anything. The word "authorize" appears in no TracePulse response.

## 6. Reuse and invalidation decision table (integration-aware)

Decision rules 1 to 19 stay. Two rules are added in the integration phase, both only able to
make an answer less reusable. `Integration` rows apply only when a target is named.

| Situation | Decision | Reason | Notes |
|---|---|---|---|
| Everything matches, no target named | `valid_reusable` | `inputs_identical` | Execution claim only. |
| Same, target named, record has no integration identity | `fresh_required` | `base_unknown` | The integration claim cannot be supported. |
| Same, target named, merge base differs from the record | `invalidated` | `base_changed` | Integration claim stale. The execution claim is unchanged and reported separately. |
| Same, target named, merge base same | `valid_reusable` | `inputs_identical` | |
| Rebase, tree identical, hermetic profile with `ignore_commit_identity` | `valid_reusable` | `inputs_identical` | Only with that profile flag. |
| Rebase, tree identical, default profile | `invalidated` | `content_changed` | Strict default. |
| Branch renamed | unchanged | n/a | Branch name is not an input. |
| Retargeted PR, same head | execution unchanged; integration `base_changed` if the base moved | | |
| Policy edited since the record | `invalidated` | `policy_changed` | Needs the digest written (Phase D). |
| Evidence origin weaker than required | `fresh_required` | `origin_insufficient` | |
| Concurrent change during the run | `not_eligible` | `unstable` | |

## 7. Policy-layer interface (coordination points)

The policy layer owns policy semantics. TracePulse owns the schema file and the findings.

| Item | Proposal | Owner of the decision |
|---|---|---|
| Base change means stale | Compare the receipt's merge base with the current one; the policy layer already plans this. TracePulse supplies the field once it exists. | Policy layer |
| Profile flag `ignore_commit_identity` | Optional boolean, default false, only meaningful for `hermetic` profiles | Both: schema is TracePulse's, meaning is the policy layer's |
| Integration reasons `base_changed`, `base_unknown` | Added to the closed reason list | TracePulse |
| Receipt summary fields | Add `integration` summary and `policy.profile_id` to the existing summary | Ticket system stores as given |
| Boundary fixtures | Add fixtures for the new profile flag and for integration cases; policy layer runs conformance | Both |
| Stacked-PR safety | Not a TracePulse concern, but evidence should not rely on a branch name. Their guard against deleting a base branch of an open PR is noted. | Policy layer |

## 8. Operational metrics (research telemetry specification)

All computed from existing records, the index and shadow entries. Exported fields hold counts,
durations, enums and ids only: no command text, paths, env values, prompts or source content.

| Metric | Definition | Source |
|---|---|---|
| `verification_count`, `verification_duration_ms` | Records written, sum and distribution of `duration_ms` | records |
| `equivalent_repeat_count` | A run whose per-category inputs equal those of an earlier retained record of the same key | computed at record time with the index |
| `reuse_eligible_count` | Decisions `valid_reusable` (shadow or tool) | shadow, tool |
| `actual_reuse_count` | Reuses that were used (always 0 until Phase 3) | Phase 3 |
| `invalidation_reasons` | Histogram of reason codes | decisions |
| `superseded_count` | Records whose head was replaced by a newer head on the same key before any decision consulted them | index and decisions |
| `tree_equivalent_rerun_count` | A rerun on the same tree but a different head sha: the integration rework caused by rebases | records |
| `ci_minutes_potentially_saved` | Sum over `valid_reusable` decisions of the candidate's duration, times a configurable runner multiplier. Labelled estimate. | decisions |
| `ci_minutes_actually_saved` | Only when a reuse replaced a run and a paired measurement exists | Phase 3 |
| `false_reuse_validity_miss` | Shadow verdict `validity_miss`, or a mutation harness case that said valid while an input differed | shadow, harness |
| `false_reuse_outcome_miss` | Shadow verdict `outcome_miss`: a reusable answer, fresh result differs. This is the "missed defect" measure. | shadow |
| `forced_fresh_count` | Fresh runs required by policy or by sampling | decisions |
| `lookup_ms`, `fingerprint_ms`, `recording_overhead_ms` | Cost of the system itself | tool, recorder |

Event contract (names already agreed in the earlier plan): `verification.decision` with
`decision`, `reason`, `rule`, `profile_id`, `tier`, `lookup_ms`, `potential_avoided_ms`,
`actual_avoided_ms`. Both consumers (usage and profiler telemetry) receive the same sanitized
event. Superseded and rework counts are rolled up per day, not per command.

## 9. Regression and shadow-validation methodology

All fixtures are deterministic temp git repositories built by the harness, run locally.

| # | Scenario | Setup | Expected |
|---|---|---|---|
| S1 | Branch rename | record on `a`, rename to `b` | same decision as before |
| S2 | PR retarget | record, change target ref | execution unchanged; integration `base_changed` when a target is named |
| S3 | Parent merge (merge commit) | record on child, merge parent into main | execution valid; integration changed |
| S4 | Squash merge | child rebased onto squash commit | tree differs, `content_changed` |
| S5 | Rebase, tree identical | rewrite history, same tree | default: `content_changed`; with the profile flag: valid |
| S6 | Identical tree, changed environment | change a declared env var | `env_changed` |
| S7 | Changed dependency | edit lockfile | `lockfile_changed` |
| S8 | Changed policy | edit and commit the policy | `policy_changed` (after Phase D) |
| S9 | Incomplete evidence | required category not exact | `capture_incomplete` |
| S10 | Stale evidence | advance the clock past max age | `expired` |
| S11 | Concurrent mutation | change a file during the run, and change then revert | `unstable`; revert case is a documented gap |
| S12 | Mandatory fresh | profile at tier V4, or origin needs CI | `tier_never_reuses` or `origin_insufficient` |
| S13 | Stacked PR base deleted | n/a to evidence | evidence unaffected; the integration claim must be made on the new base |

Method: each scenario is scored with the two error measures from the earlier benchmark (wrong
validity against harness ground truth, wrong outcome against a fresh run). The same safety
gate applies: zero of both over the required case counts, with the upper bound reported.

Rollout order: advisory (the planning tool returns findings, nothing consumes them), then
shadow (the policy layer records what it would have decided with and without TracePulse
findings and compares), and only then can evidence reuse influence an integration gate, with
a separate owner approval. Fail-closed rules and the research acceptance criteria are unchanged.

## 10. Phases, dependencies and what belongs where

| Phase | Content | Depends on | Recording or read-only | Approval needed |
|---|---|---|---|---|
| **Phase B (merged)** | Decision engine, index, `policy_digest` field | none | read-only | done |
| **Phase C (in review)** | `get_verification_evidence` tool | Phase B | read-only | PR review |
| **Phase D (planned)** | Shadow mode; **recorder writes `policy_digest` and `policy.profile_id/tier`** | policy loader (done) | recording | spec approved |
| **Phase 1.6 (new)** | Optional `integration` identity on records; merge-base capture | owner approval; policy layer agrees on fields | recording only | **yes: schema change** |
| **Phase 2.5 (new)** | Integration reasons `base_changed`, `base_unknown`; profile flag `ignore_commit_identity`; boundary fixtures | Phase 1.6, policy layer | read-only | **yes: schema and tool change** |
| **Phase 2.6 (new)** | `plan_verification` composite, estimates, provenance | Phase 2.5 | read-only | **yes: new tool** |
| **Phase 3 (existing)** | Opt-in reuse | safety gate, owner | changes behavior | **yes** |
| **Phase 4 (existing)** | CI evidence import, signing, shared store | trust design | recording | **yes** |
| **Phase 5 (existing)** | Scope-aware invalidation | section 4 prerequisites | read-only | **yes** |

**Nothing from this proposal needs to enter Phase B.** Phase B is merged and Phase C is in
review; neither changes. The recorder gap (G3) belongs to Phase D, which was already planned.

## 11. Gap analysis (summary)

| # | Gap | Effect | Fix | Phase |
|---|---|---|---|---|
| G1 | HEAD sha is compared as an input even when the tree is identical | needless reruns after a rebase or squash | policy-selectable `ignore_commit_identity` for hermetic profiles | 2.5 |
| G2 | No merge base or target identity on records | a base change is invisible to the evidence | optional `integration` object | 1.6 |
| G3 | `policy_digest` is never written | policy changes are not detected (rule 16 dormant) | write it in the recorder with the profile summary | D |
| G4 | Origin is only `local`; no signing | cannot represent CI or reviewer evidence | Phase 4 | 4 |
| G5 | Planning for a set of checks needs N calls and has no estimates | an integration gate cannot plan cheaply | `plan_verification` | 2.6 |
| G6 | Installed packages, workspace links, built artifacts, binaries by content are not hashed | most real classes stay `fresh_required` | separate tickets (already filed in the review) | later |
| G7 | Concurrent change and revert (A-B-A) undetected | a rare stale record could pass | lock or generation counter | later |
| G8 | No metric for rebase rework | cost of stacked workflows is invisible | `tree_equivalent_rerun_count` | D |

## 12. Open decisions for the owner

1. Approve Phase 1.6 (integration identity, recording only) as the next schema change?
   Recommendation: yes, after Phase D, because shadow data tells us whether it is needed.
2. Approve the profile flag `ignore_commit_identity` (default false)?
   Recommendation: yes, hermetic profiles only, with fixtures from the policy layer.
3. Keep the planning capability as a separate tool `plan_verification`?
   Recommendation: yes. Do not widen `get_verification_evidence`.
4. Who computes a CI-minutes multiplier for the estimate? Recommendation: the caller supplies
   it, default 1.0, and the figure is always labelled an estimate.
5. Push this document? It is committed locally on `docs/trp-98-integration-aware-evidence`
   and not pushed.
