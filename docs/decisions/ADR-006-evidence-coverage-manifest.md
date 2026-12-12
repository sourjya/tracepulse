# ADR-006: Evidence Coverage Manifest — Record What Was Observed, Not Just a Digest

| Field | Value |
|-------|-------|
| **Status** | Accepted (operator, 2026-12-12) |
| **Date** | 2026-12-12 |
| **Decision Makers** | Maintainers (TRP-95) |
| **Ticket** | TRP-95 |
| **Builds on** | ADR-005 (evidence store), `docs/research/verification-evidence-phase2-safety-review.md` |

## Context

Phase 1 stores one `inputs_digest` per run. The safety review found that equal digests do
not prove equal inputs. Some inputs are only size and mtime (large untracked files,
gitignored `.env*`, the node and python binaries). Some are not seen at all (ignored files,
installed packages, linked workspace packages, other tools). A run can change its own inputs.
A later reader cannot tell any of this from the digest alone, so it cannot decide safely.

## Decision

1. **Add a per-category coverage manifest to every record.** Each of 12 categories is one of
   `exact`, `metadata_only`, `absent`, `unobservable`, `not_applicable`. Only `exact` (and
   `absent` or `not_applicable` where the policy allows) can support reuse.
2. **Add `analyzer_version`.** It is bumped whenever what the fingerprint covers, or how it
   hashes, changes. A reader that does not know the version treats the record as invalid.
3. **Store `stable`.** The Phase 1 pre-run and post-run content comparison is kept in the
   record instead of only as a flag string.
4. **Store a derived `eligibility_hint`** (`not_eligible` or `needs_policy`) with reason
   codes. It is advisory in Phase 1.5. It never enables reuse. `needs_policy` means no hard
   disqualifier was found, and that a policy must still declare the command class and the
   categories it requires as `exact`.
5. **Bump the schema to `/2`.** Old `/1` records stay readable and unchanged. Readers must
   treat them as `not_eligible` (`schema_v1`). The hash chain is never re-signed.
6. **Recording only.** `run_and_watch` still runs every requested command and returns the
   same result. No decision tool, no reuse.
7. **Hard disqualifiers are fixed in code, not in policy:** declared or present secrets,
   `inherit_env`, unstable run, unverifiable inputs, metadata-only untracked or `.env*`
   files, submodules, and any non-passing result.

## Alternatives considered

| Option | Why not |
|---|---|
| Keep one digest and add more inputs to it | A digest hides what was observed and how. Metadata-only parts would stay invisible to readers. |
| Compute coverage at decision time from the record | The record does not keep enough: whether a file was read or only stat-ed is lost. Must be captured at run time. |
| Make the hint binding | It would let a recording-only phase influence decisions before the safety gate has passed. |
| Rewrite old records to v2 | Breaks the hash chain or requires re-signing. Never done. |
| Put required categories in code per command | The policy layer owns which checks matter at which tier. TracePulse only enforces the hard disqualifiers. |

## Consequences

- Almost every record is `not_eligible` or has `unobservable` or `metadata_only` categories
  today. This is the intended, honest picture. It lists what must be closed before any reuse:
  hash binaries by content, hash installed dependency trees, resolve workspace links, add
  declared-input lists for ignored files.
- Records grow by roughly 400 bytes. Retention (30 days or 10 000 records) is unchanged.
- The privacy test must cover the new fields. Reason codes are a fixed list, no free text.
- Phase 2's decision order (schema, policy authorization, analyzer version, capture
  completeness, atomicity) can read these fields directly.
- Readers need to handle a mixed chain of `/1` and `/2` records.

## Security notes

- New fields hold states, booleans, integers and fixed reason codes only. No path, file
  name, env name or value.
- `secrets` shows `unobservable` when secret-shaped variables are involved. The values are
  never read or stored, as before.
- The hint cannot loosen any rule. A record marked `needs_policy` is still not reusable
  without a policy and a passed safety gate plus operator approval.

## Operator answers to the open questions (2026-12-12), all as recommended

1. The non-disqualified hint is named `needs_policy`.
2. Any `.gitmodules` file disqualifies a record for now.
3. `skip-worktree` and `assume-unchanged` detection (`git ls-files -v`) is added only after the benchmark measures its cost. Until then it is a documented gap.
4. Hashing binaries by content (to make `toolchain` exact) is a separate ticket after the Phase 1.5 benchmark.
