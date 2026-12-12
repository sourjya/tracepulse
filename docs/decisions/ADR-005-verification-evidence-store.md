# ADR-005: Verification Evidence Store — Record Every `run_and_watch`, Decide Later

| Field | Value |
|-------|-------|
| **Status** | Accepted |
| **Date** | 2026-12-12 |
| **Decision Makers** | Maintainers (TRP-92; plan TRP-90) |
| **Ticket** | TRP-92 |

## Context

`run_and_watch` forgets its result as soon as it returns. The plan in
`docs/research/verification-evidence-reuse.md` (TRP-90) wants agents to learn, safely,
when a past verification result still holds. Every later step (decisions, reuse,
benchmarks) needs a durable record of what ran against which inputs. The existing event
journal cannot hold it: it is truncated on every startup after compaction.

## Decision

1. **A separate, append-only evidence store** in the project's own
   `.tracepulse/evidence/records.jsonl` (owner decision D3) — never written into another
   repo, even when `cwd` points there. Not the journal.
2. **Record by wrapping the tool registration**, not by editing `run-and-watch.ts`. The
   handler stays byte-identical; the wrapper adds one field, `execution_id` (owner
   decision D1).
3. **Fingerprint before the run, re-check content after.** Inputs are what the check saw;
   a check that edits files during the run is flagged.
4. **Whole-worktree content digest** (committed tree + tracked diff + untracked
   non-ignored files), plus separate dependency, toolchain and environment digests.
   Narrower, per-scope digests wait for Phase 5.
5. **Derived status**, never copied from `success`: exit 0 with zero tests is
   `incomplete`, not `passed`.
6. **Integrity by hash chain** in Phase 1; HMAC with a key outside the worktree in Phase 4.
7. **UUID v4** for `execution_id` via `node:crypto`; no ULID dependency.
8. **Best-effort**: evidence failure never fails or alters the tool call; `execution_id` is
   returned only when a record was written.
9. **Retention never launders**: a chain that does not verify is left untouched; appends
   made during a prune are verified and carried over (review, 2026-12-12).
10. **Inputs include what git cannot see**: the child's node/python binaries and gitignored
    `.env*` files (size+mtime, content never read).

## Alternatives considered

| Option | Why not |
|---|---|
| Extend the event journal | Truncated each startup; mixing durable evidence with session telemetry couples two retention policies. |
| Edit `run-and-watch.ts` to record | Violates the "do not change `run_and_watch` behaviour" constraint; harder to switch off; wrapper is the existing pattern (`instrumentHandler`). |
| Record in `instrumentHandler` (generic telemetry wrapper) | It runs *after* the handler, so it cannot fingerprint pre-run inputs, and it is shared by all tools. A dedicated wrapper keeps the concern isolated. |
| Content digest per scope only | Cheaper, but a missed dependency between scopes gives false reuse. Start with the safe superset. |
| SQLite store | New dependency; JSONL matches journal patterns and is greppable. Revisit if lookup p95 exceeds budget. |
| ULID IDs | Needs a dependency; ordering is available from `started_at`. |

## Consequences

- Every `run_and_watch` pays fingerprint cost (target p95 < 300 ms; measured in TRP-92 E1).
- One additive response field; agents that ignore unknown fields are unaffected.
- Two TracePulse processes on one project can interleave lines and break the chain;
  detectable, and Phase 2 treats such records as unverifiable. A record appended in the
  microsecond window between a prune's tail re-read and its rename can be lost (accepted).
- Disk: ~2 KB per run; retention 30 d / 10 000 records. Pruning has slack (TRP-96): it runs only past cap + 10% records or an age limit + 1 day, then trims to the exact limits, so the whole-file rewrite is rare.
- Phase 2 can be built purely as a reader of this store.

## References

- `docs/research/verification-evidence-reuse.md` (plan, decisions D1–D4)
- `.kiro/specs/verification-evidence-phase1/`
- ADR-002 (golden files), M28 safe command execution spec (env scrub reused)
