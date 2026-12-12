# BUG-022: Evidence store rewrites the whole file on nearly every open at the cap

| Field | Value |
|-------|-------|
| **ID** | BUG-022 |
| **Ticket** | TRP-96 |
| **Severity** | Medium |
| **Status** | Fixed |
| **Reported** | 2026-12-12 (found by the TRP-95 whole-path overhead benchmark) |
| **Fixed** | 2026-12-12 |
| **Branch** | `fix/trp-96-store-open-cost` |

## Description

Opening the evidence store pruned by retention (30 days, 10 000 records). Pruning rewrites and
re-signs the whole file. The prune ran as soon as the count was one over the cap or one record
had aged out. At the cap, every process start after a run therefore paid a full rewrite: about
1.6 s and 136 MB with 10 000 records, over the 300 ms budget.

## Reproduction

Write 10 001 valid records, open the store, and watch the file be rewritten. See
`tests/unit/evidence/store-open.test.ts` (BUG TRP-96 cases).

## Root cause

Retention had no slack. Each append at the cap made the next open prune by exactly one record.
(Plain parsing of an in-limit 10 000-record file takes about 170 ms; it was not the main cost.)

## Fix

Prune only past a margin, then trim to the exact limit: count above cap plus 10% (at least one
record), or any record older than the age limit plus one day
(`EVIDENCE_PRUNE_COUNT_SLACK_RATIO`, `EVIDENCE_PRUNE_AGE_SLACK_MS`). Disk use can reach
cap + 10%. No change to chain rules: a broken chain is still never re-signed.

## Result

Benchmark scenario "store with 10000 records": first run 1 629 ms → 271 ms.

## Variant search

Searched all of `src` for rename-based file rewrites (`renameSync`): only `src/evidence/store.ts` has one. The only other caller of `createEvidenceStore` is `src/mcp/server.ts`, which caches the store per path. Found 0 additional instances.

## Regression tests

`tests/unit/evidence/store-open.test.ts`: negative (over the cap by a few records, and one
record just past the age limit, must not rewrite; both failed before the fix) and positive
(past the slack the store trims to exactly the cap; opens a 10 000-record store under 1 s;
corrupt first or last line and a missing trailing newline still recover the right tip).
