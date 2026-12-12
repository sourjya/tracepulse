# Verification evidence: Phase 2 safety review (planning only)

Status: proposal, 2026-12-12. Reviews Phase 1 (PR #22, branch `feat/trp-92-evidence-recording`,
commit `d6d23e8`) and the Phase 2 design in `verification-evidence-reuse.md`.
Nothing here changes code, enables reuse, or weakens a security requirement.

## 0. Ground rules kept

- Phase 1 stays recording-only. `run_and_watch` always runs what is asked. No reuse path exists.
- Reuse stays off until the safety gate in section 5 passes and the operator authorizes it.
- Unknown or hard-to-observe commands stay `fresh_required`.

## 1. Core finding: equal digests do not prove equal inputs

`inputs_digest` is a hash of what TracePulse *chose to look at*. Two runs with the same digest
only prove those observed parts match. Reuse must therefore rest on a **coverage manifest**
(section 3), not on the digest alone.

## 2. False-validity paths found in the Phase 1 code

Each row is a way two runs could get the same digest while the real inputs differ.
Source lines are in `src/evidence/fingerprint.ts`.

| # | Path | What happens today | Result | Phase 2 rule |
|---|---|---|---|---|
| F1 | Metadata-only files | Untracked files over 16 MB (`EVIDENCE_LARGE_FILE_BYTES`) and gitignored `.env*` use size + mtime. A same-size edit with a restored mtime is invisible. | Silent false match | Any `size:mtime` component makes the record `not_eligible`. Only content hashes count. |
| F2 | Ignored files | `git ls-files -o --exclude-standard` skips every gitignored file. Build output, generated fixtures, caches and local config that tests read are not covered. Only top-level `.env*` names are looked at. | Silent false match | Add a declared-inputs list in the policy. Ignored paths a command reads must be listed and hashed, or the command is `fresh_required`. |
| F3 | Unreadable files | An untracked file that cannot be read is hashed as the fixed text `unreadable`. It does not set `unverifiable`. Two different unreadable contents give the same digest. A stat failure on `.env*` is `unknown` for every change. | Silent false match | Unreadable or unstat-able input sets `unverifiable_inputs`. Never a fixed placeholder. |
| F4 | Installed dependencies | Lockfile content and install markers are hashed. `node_modules` or `.venv` contents are not. A manual install, patch or partial install leaves the lockfile unchanged. | Silent false match | Hash the installed tree manifest (names, versions, integrity) or mark the class `not_eligible`. |
| F5 | Intermediate workspace packages | A monorepo package built into a gitignored `dist/`, or linked from outside the worktree (`file:`, `npm link`, symlink), is not covered. The tracked sources are, the built output is not. | Silent false match | Resolve workspace links. Hash built outputs the command consumes, or require the build step in the same verification scope. Links leaving the worktree make the record `not_eligible`. |
| F6 | Secret-dependent execution | Secret-shaped env, by name or value, is left out of the digest on purpose. Runs with different secret values digest the same. The flag `secret_env_declared` is only a note. | Silent false match | `secret_env_declared` or `inherit_env` means `not_eligible`. Hard rule, not a flag. |
| F7 | Runtime binary identity | Only the `node` and `python` binaries the child resolves are hashed (path, size, mtime). Not hashed: `git`, `make`, the package manager, the shell, `tsc`, `vitest` shims, system libraries, kernel, locale, timezone. mtime is not content. | Silent false match | Record a toolchain manifest per command class (tools it spawns, versions by running `--version` once, content hash for tools inside the worktree). Unlisted tools mean `fresh_required`. |
| F8 | Concurrent modification | The fingerprint is taken before the run, and the content is re-checked after. A change made and reverted during the run (A-B-A) is missed. A change after the pre-run hash and before the child reads files is covered only by the re-check. Another agent in the same worktree can do both. | Wrong evidence kept | Record `stable: true/false` (pre equals post). Unstable means `not_eligible`. Add a lock or generation counter file for shared worktrees. A-B-A is accepted only where a lock exists. |
| F9 | Git view gaps | `git diff HEAD` does not show submodule contents. Files marked `assume-unchanged` or `skip-worktree` are not reported. | To be verified by test | Add mutation cases. Until they pass, repos with submodules or those flags are `not_eligible`. |
| F10 | Time and randomness | Not in the fingerprint at all. A test that reads the clock, the network, or random data can pass once and fail later with identical inputs. | Wrong outcome reuse | Class stays `unknown` unless the policy declares the command hermetic. Flake guard (R10 in the plan) stays. |

F3 is a real defect in recording today: the `unreadable` placeholder. It does not cause a wrong
reuse now, because nothing reads records. It should be fixed before Phase 2 starts, in its own
ticket, test first.

## 3. Command eligibility and input coverage

**Eligibility is an allow-list.** A command is reusable only when all hold:

1. The policy names its class (for example `unit-test`, `typecheck`, `lint`) and says it is hermetic.
2. TracePulse's classifier agrees with the policy class. Disagreement means `fresh_required`.
3. It is not a wrapper TracePulse cannot see inside: `make`, `npm run x`, shell scripts, `docker`.
   These are eligible only when the policy declares the files they read.
4. It has no filter flags that narrow scope (`-k`, `--grep`, `--testNamePattern`, file lists) unless
   the scope is recorded as part of the key.

**Coverage manifest.** Every record carries, per input category, one state:

| State | Meaning | Allowed for reuse |
|---|---|---|
| `exact` | Content hashed in full | Yes |
| `metadata_only` | Size and mtime only | No |
| `absent` | Looked for, not present | Yes, when the policy lists the category as optional |
| `unobservable` | Could not read or cannot be seen | No |
| `not_applicable` | Category does not apply to this class | Yes |

Categories: tracked content, untracked content, ignored declared inputs, lockfiles, installed
dependencies, workspace links, built artifacts consumed, toolchain, environment, secrets, platform,
external state. Each command class lists which categories it **requires** as `exact`. A missing
requirement is `fresh_required`, with the category named in the reason.

## 4. Validity decision model, revised

Order matters. The first rule that fires decides. Items 1, 3, 4, 5 and 6 are new.

| Step | Rule | Result if it fails |
|---|---|---|
| 1 | **Schema compatibility.** Record and policy schema versions are both known to this reader. | `not_eligible` (reason `schema_unknown`) |
| 2 | Policy present, and the tier needs fresh origin or no profile | `fresh_required` |
| 3 | **Policy authorization.** The policy file is the one from the accepted commit (tracked, clean), or signed. A policy in the dirty worktree cannot authorize its own reuse. | `fresh_required` |
| 4 | **Analyzer-version compatibility.** The fingerprint analyzer version that wrote the record is on the reader's accepted list. Any change to what the analyzer covers bumps the version. | `invalidated` (reason `analyzer_changed`) |
| 5 | **Capture completeness.** Every category the class requires is `exact` (section 3). | `fresh_required` |
| 6 | **Execution atomicity.** Record has `stable: true`, ran to completion, and the chain entry verifies. | `not_eligible` |
| 7 | Class is hermetic and command is on the allow-list | `not_eligible` |
| 8 | A record with the same key exists | `missing` |
| 9 | Latest matching result is `passed` | `invalidated` |
| 10 | Inputs match on every required category, compared per category, not by one digest | `invalidated`, with first differing category |
| 11 | Not expired (24 h default, 7 days at most) | `invalidated` (reason `expired`) |
| 12 | No flake history on the same inputs | `not_eligible` |

Step 10 compares categories one by one. The single `inputs_digest` stays as a fast pre-check only.
The decision is `valid_reusable` only after all twelve pass.

## 5. Shadow benchmark, extended

The earlier gate was 500 decisions with zero incorrect reuse. Keep it, and add the following.

**Two error measures, kept apart:**

- **Incorrect validity reuse:** the model says `valid_reusable` while any input that the command
  could read has changed. Ground truth comes from the mutation harness, which knows exactly what
  it changed. It does **not** come from a fresh run.
- **Incorrect outcome reuse:** the model says `valid_reusable` and the fresh run gives a different
  result.

A fresh run passing after an input change does not prove the old evidence was valid. That case
counts as incorrect validity reuse with a correct outcome. It is still a failure of the gate.

**Scenario families (each run on at least 3 repositories and 2 languages):**

| Family | Examples |
|---|---|
| Input mutation | F1 to F9 above: same-size edit with restored mtime, ignored fixture edit, unreadable file, lockfile unchanged but `node_modules` patched, workspace `dist/` rebuilt, linked package changed, secret value changed, binary replaced in place, submodule edit, `skip-worktree` flag |
| Irrelevant change | Edit in an unrelated file, to measure needless invalidation |
| Policy change | Tier changed, class changed, policy edited in the dirty tree, schema version bumped, unknown schema |
| Analyzer change | Version bump with old records present |
| Storage failure | Truncated line, corrupt chain, read-only dir, full disk, missing file, two servers appending, prune during append |
| Concurrency | Edit during run, edit and revert during run, two agents in one worktree, two worktrees of one repo |
| Nondeterminism | Clock, random seed, network, parallel test order, flaky test |
| Expiry and clock | Record at 23h59m and 24h01m, clock moved back |

**Gate to enable reuse (all required):**

1. At least 500 shadow decisions plus at least 200 deliberate mutations, **0 incorrect validity reuse**.
   Zero in 700 trials gives only a 95% upper bound of about 0.4%, so report the bound, not "zero".
2. 0 incorrect outcome reuse.
3. Every family above has at least 20 cases.
4. Needless invalidation rate reported, not gated.
5. Security review passed. Operator approval recorded on the ticket.

Reuse stays off until all five hold.

## 6. Overhead: measure the whole recording path

The Phase 1 benchmark timed only the fingerprint (p50 50 ms, p95 60 ms clean, 103 ms dirty). The
full path is larger. Measure the difference between a run with `TRACEPULSE_EVIDENCE=off` and one
with recording on, for the same command:

- Pre-run fingerprint, post-run content re-check, redaction, canonical JSON, hash, append.
- Store open: retention prune, and chain verification when reading (grows with record count).
- Cases: clean tree, dirty tree, many untracked files, one file over 16 MB, 10 000 records, cold cache.
- Report p50, p95, p99 and peak memory. Budget stays 300 ms added per run, as a share of the
  command time too (for example under 5% for a 30 s test run).

## 7. `readOnlyHint` on `run_and_watch`

`readOnlyHint: true` is not accurate for this tool. It runs commands (tests, builds, lint) that
write files, spawn processes and may use the network. Since Phase 1 it also writes
`.tracepulse/evidence/` and a `.gitignore` there. The R10 reasoning says other tools also write
TracePulse state, so the hint is already loose. That is true, but it does not make the hint right
for the one tool that executes code.

Clients may use this hint to skip approval prompts. A wrong `true` can weaken a user's review of a
command run. Recommendation, for operator decision:

- Set `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`,
  `openWorldHint: true` on `run_and_watch`.
- Keep `readOnlyHint: true` on the new `get_verification_evidence`, which writes nothing.
- This is an annotation change visible to clients, so it needs an owner decision and a note in
  the changelog. It is not made here.

## 8. Public metadata hygiene

Checked 2026-12-12 on the public repository.

| Item | Finding | Action proposed |
|---|---|---|
| PR #22 description | Contains an internal ticket URL (`Ticket: TRP-92 — https://<internal host>/tickets/TRP-92`) and the internal `TRP` alias. | Edit the PR body: keep the alias, remove the URL. Needs the operator's OK because it changes a public page. |
| PR #22 commit messages | No internal URL. Trailers only name the AI co-author. | None |
| Files in the diff | No internal host, product or tenant name. Matches for `KIROCREW_` are a real environment-variable prefix, kept on purpose and explained in the code. `TIQ-1` and `TIQ-100/M1` are example values for `refs`. | Replace the two examples with a neutral `PROJ-1` and `PROJ-100/M1`. |
| Merged PRs #20, #21 | Descriptions not yet re-read in this review. | Check and report. |
| Release notes | Latest release v0.9.31. No Phase 1 notes yet. | Add a release-notes check to the merge checklist: no internal URL, host, tenant, or private ticket text. |
| Local leak guard | Off on this machine: it found no denylist. | Provide a denylist file so the guard works before each push. |

The PR body is not edited in this review.

## 9. Coordination

| Partner | Item | Proposed order |
|---|---|---|
| Policy layer (schema versioning) | TracePulse owns the JSON Schema (decided D2). Use `schema_version` as `MAJOR.MINOR`. Readers accept the same MAJOR. A policy with an unknown MAJOR means `not_eligible`. Share the schema file and a conformance fixture set. | First. Needed before Phase 2 code. |
| Ticket system (receipts) | Already agreed: `execution_id`, tier, origin, status, `revision.head`, `revision.dirty`, `result_origin`. Add `capture_complete` and `stable` to the summary. Tactiq stores them as given and never decides validity. | After the schema is fixed |
| Agent Usage | Consumes waiting time and tool-call counts. Add a stable event name for each decision (`verification.decision`) with the reason code and no command text. | With Phase 2 |
| Rails Profiler | Consumes economics: potential time avoided (original duration) and actual time avoided (zero until reuse is on). Keep the two numbers apart. | With Phase 2 |

## 10. Recommended order

1. Fix F3 (`unreadable` placeholder) as a small test-first ticket. No behavior change to results.
2. Operator decides on `readOnlyHint` and the PR #22 body edit.
3. Add the coverage manifest and analyzer version to the record (Phase 1.5, recording only).
4. Publish the policy schema and fixtures with the policy layer.
5. Build `get_verification_evidence` in shadow mode.
6. Run the extended benchmark. Report both error measures.
7. Only then ask the operator whether to enable reuse.

## 11. Operator decisions (2026-12-12)

All four approved as recommended.

1. `readOnlyHint` on `run_and_watch` changes to `false` (section 7). Own ticket, test first.
2. The internal ticket URL is removed from the PR #22 body (section 8).
3. Phase 1.5 (coverage manifest and analyzer version) comes before Phase 2.
4. Metadata-only, ignored and secret-dependent records are `not_eligible`.

Reuse stays off. Enabling it still needs a passed safety gate and a separate operator approval.
Defect F3 is tracked as TRP-93.
