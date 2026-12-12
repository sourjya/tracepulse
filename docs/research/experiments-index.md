# TracePulse Experiments Index

Master index of all benchmarks, experiments, and validation tests. Updated as new experiments are added.

Last updated: 2026-05-02

---

## Experiment 1: Parser Accuracy Benchmark

**File:** `tests/benchmarks/parser-accuracy.test.ts`
**Samples:** 24 real-world error messages from Stack Overflow, GitHub issues, official docs
**Iterations:** 24 parser match tests + 3 signal scoring distribution tests = 28 total

### What it measures
- **Match rate:** Does the correct parser match each real-world sample?
- **Level accuracy:** Does the parser assign the correct severity (error/warn/info)?
- **Error type extraction:** Does the parser extract the correct error class name?
- **Signal scoring distribution:** Are crashes scored higher than warnings? 5xx > 4xx? First > recurring?

### Why it matters for token savings
If a parser misses an error, the agent sees raw unstructured text (~2,000 tokens) instead of structured JSON (~200 tokens). Every parser miss costs ~1,800 tokens. At 5 errors/session, a 90% match rate saves 9,000 tokens vs 80% saving 7,200 tokens. Parser accuracy directly multiplies token savings.

### Results (2026-05-02)
| Metric | Result |
|--------|--------|
| Match rate | 24/24 (100%) |
| Level accuracy | 22/24 (92%) |
| Error type accuracy | All tested samples correct |
| Signal scoring | 3/3 distribution tests pass |

### Known issues found
- **Go panic:** Matched but returns `info` instead of `error` (parser priority - a higher-priority parser matches first)
- **BullMQ job failed:** Same issue - matched but wrong level

### How to run
```bash
npx vitest run tests/benchmarks/parser-accuracy.test.ts
```

### How to add samples
Add entries to the `SAMPLES` array with `name`, `input`, `expectedParser`, and optional `expectedLevel`/`expectedErrorType`.

---

## Experiment 2: Pipeline Throughput Benchmark

**File:** `tests/perf/benchmark.test.ts`
**Iterations:** 10,000+ lines per run

### What it measures
- **End-to-end pipeline throughput:** lines/second through the full pipeline (ANSI strip -> redact -> parse -> normalize -> score -> fingerprint -> buffer)
- **Parser registry throughput:** lines/second through just the parser matching
- **Secret redaction throughput:** lines/second through the redaction patterns
- **Buffer query latency:** milliseconds per query on a full buffer

### Why it matters for token savings
Pipeline throughput determines whether TP can keep up with high-output dev servers. If TP falls behind, events are dropped and the agent misses errors (forcing manual log reading = more tokens). Sub-millisecond query latency means tool responses are instant - no waiting = fewer context switches = fewer tokens.

### Results (2026-04-29)
| Metric | Result |
|--------|--------|
| Full pipeline | 37,475 lines/sec |
| Parser registry | 92,375 lines/sec |
| Secret redaction | 258,443 lines/sec |
| Buffer query | 0.10 ms/query |

### How to run
```bash
npx vitest run tests/perf/benchmark.test.ts
```

---

## Experiment 2b: Verification Evidence Fingerprint Cost (TRP-92)

**File:** `tests/benchmarks/evidence-fingerprint.bench.test.ts`
**What it measures:** wall time of one pre-run `computeFingerprint` plus one post-run
`computeContentDigest` — the overhead every `run_and_watch` now pays to record evidence
(git rev-parse ×4, `git diff HEAD --binary`, `git ls-files -o`, lockfile hashing).
**Budget:** p95 < 300 ms on this repo (NFR-1). The test asserts only a 3 s regression
ceiling so slow CI hosts do not flake; the budget is read from the printed line.

### Results (2026-12-12, WSL2, this repo, near-clean worktree, 20 runs)
| Metric | Result |
|--------|--------|
| p50 | 50.5 ms |
| p95 | 59.5 ms |
| max | 70.9 ms |

### Re-run after review hardening (2026-12-12, dirty worktree mid-change, 20 runs)
Adds child-binary stat/realpath and `.env*` listing.
| Metric | Result |
|--------|--------|
| p50 | 89.9 ms |
| p95 | 103.1 ms |
| max | 115.6 ms |

**Method notes / traps:** cost scales with the size of the dirty diff and untracked files,
not repo size. Re-measure on a heavily dirty worktree and on a large monorepo before
Phase 2 relies on the number. Untracked files > 16 MB hash by size+mtime (bounded cost).


---

## Experiment 2c: Whole-Path Evidence Recording Overhead (TRP-95)

**File:** `tests/benchmarks/evidence-recording-overhead.bench.test.ts`
**What it measures:** the SAME fast handler timed with and without the evidence wrapper, so
the difference is the whole recording path: pre-run fingerprint, post-run content check,
coverage manifest, redaction and hashing, append, and the first-run store open (retention
prune and chain read). Experiment 2b timed only the fingerprint.
**Budget:** 300 ms added per run at p95 (NFR-1). The test asserts only a 3 s ceiling.
**Method:** temp git repos built per scenario, 15 timed runs each (handler off, then on),
store cached per path as in the server, RSS growth read before and after. No process is
spawned, so the command's own run time is excluded on purpose.

### Results (2026-12-12, WSL2, 15 runs per scenario, host memory tight, ~2.5 GB available)
| Scenario | Added p50 | Added p95 | First run (store open) | RSS growth |
|---|---|---|---|---|
| clean tree (50 tracked files) | 48 ms | 58 ms | 52 ms | 8.8 MB |
| dirty tree (20 modified) | 45 ms | 56 ms | 48 ms | 0.9 MB |
| 500 untracked files | 56 ms | 60 ms | 59 ms | 2.6 MB |
| one file over the large limit | 44 ms | 53 ms | 47 ms | 0.5 MB |
| store with 10 000 records | 51 ms | 54 ms | **1 629 ms** | **136 MB** |

**Finding:** steady-state overhead is about 45 to 60 ms and inside the budget. Opening a
store that holds the 10 000-record cap costs about 1.6 s and 136 MB once per process, on the
first `run_and_watch` after startup. That is over the 300 ms budget. Filed as a follow-up
(TRP-96, BUG-022). Root cause was not parsing but retention: pruning rewrote the whole file whenever the count was one over the cap, which at the cap happened on nearly every process start. Fixed with a slack margin; re-measured first run 271 ms (was 1 629 ms).
**Traps:** the "off" arm uses a handler that returns at once, so "added" equals the full
wrapped time. Run the file detached with output to a log: a foreground run was stopped
once while host memory was tight.

---

## Experiment 2d: Shadow Mode Overhead (TRP-97)

**File:** `tests/benchmarks/evidence-shadow-overhead.bench.test.ts`
**What it measures:** the extra cost of shadow mode per run: loading and authorizing the
policy (one git call), one decision from the in-memory index, one shadow log line. The same
fast handler is timed with recording only, then with recording plus shadow, on a temp git
repo (50 tracked files, committed policy). "Shadow added" is the paired difference.
**Budget:** under 100 ms at p95 on top of recording (requirements NFR-2). The test asserts a
1 s ceiling only.

### Results (2026-12-12, WSL2, 20 runs, host memory tight)
| Metric | Result |
|---|---|
| Recording only | p50 44.4 ms, p95 51.4 ms |
| Recording plus shadow | p50 50.6 ms, p95 54.5 ms |
| Shadow added | p50 5.6 ms, p95 6.5 ms |

**Traps:** the handler returns at once, so the numbers are recording cost only, not command
time. A policy that is large or on a slow disk costs more (the file is read and compared with
`git show` each run; there is no policy cache by design, because a cache would have to be
invalidated on every edit and every commit).

---

## Experiment 2e: Evidence Reuse Safety Gate (TRP-97)

**Files:** `tests/benchmarks/evidence-shadow/` (`harness.ts`, `scenarios.ts`, `shadow-gate.bench.test.ts`)
**Question:** can the decision engine ever call a stale or invalid verification result
`valid_reusable`? Real traffic cannot answer this, because it cannot see inputs the
fingerprint misses. So the harness changes the world in ways it knows about and scores the
engine against that known truth.

### Method
1. For each case the harness builds a temp git repo (TypeScript or Python layout) with a
   committed policy, then records a **real baseline run** through the real recorder (shadow
   mode on, so the policy digest is stored).
2. It applies one change it knows about: an input edit, a policy edit, a damaged or forged
   store, a change during the run, a clock shift, a second run with another status.
3. It asks the real engine, the way a new process would: policy loaded from disk, inputs
   fingerprinted now, index read from the store file.
4. It scores the answer against ground truth stated in the case. The policy under test
   requires exactly the categories the command reads (the rule a real policy must follow).
5. Two errors are scored separately. **Validity miss:** `valid_reusable` while an input the
   command reads changed (ground truth from the harness, never from a fresh run). **Outcome
   miss:** `valid_reusable` and the fresh result differs. A fresh pass after an input change
   is still a validity miss.
6. Known limits are reported on their own lines, not hidden and not gated: *documented gap*
   (listed in the safety review), *out of scope* (needs a hostile local writer), *hermetic
   violation* (policy author declared a nondeterministic command hermetic).
7. A **self-test** runs two deliberately broken engines (always yes; skips input and age
   checks). The scorer must report misses for both and none for the real engine.

Reproduce: `TRACEPULSE_SHADOW_BENCH=full TRACEPULSE_SHADOW_BENCH_OUT=report.json npx vitest run tests/benchmarks/evidence-shadow/shadow-gate.bench.test.ts`
(about 4 minutes; run detached with output to a log). The default run is a 146-case smoke set.

### Results (2026-12-12, WSL2, full corpus, commit of this PR)
| Measure | Result |
|---|---|
| Decisions | 730 (gate needs 500) |
| Deliberate mutations (must refuse) | 630 (gate needs 200) |
| Gated cases | 690 |
| **Validity misses** | **0** |
| **Outcome misses** | **0** |
| One-sided 95% upper bound on the miss rate | 0.43% (0 misses in 690) |
| Reuse answered | 100: 60 correct positives (30 controls, 30 expiry) and the 40 known-limit cases listed below (20 documented gap, 10 out of scope, 10 hermetic violation) |
| Needless refusals | 30 of 90 should-reuse cases: every "irrelevant change" case (a docs edit or empty commit still changes the whole tree). Expected cost of whole-input invalidation. |

| Family | Cases | Reused | Misses |
|---|---|---|---|
| control | 30 | 30 | 0 |
| input_mutation | 100 | 0 | 0 |
| irrelevant_change | 30 | 0 | 0 (30 needless) |
| blind_spot | 90 | 0 | 0 |
| policy | 120 | 0 | 0 |
| analyzer_schema | 100 | 0 | 0 |
| storage | 90 | 10 (out of scope) | 0 |
| concurrency | 50 | 20 (documented gap) | 0 |
| nondeterminism | 50 | 10 (hermetic violation) | 0 |
| expiry | 70 | 30 (correct positives) | 0 |

**Known limits, reported separately (these need an owner decision before reuse is enabled):**
- **Documented gap, 20 cases:** a change made and then reverted while the run is in progress
  (an edit or an untracked file added and removed) is not detected. Safety review F8. Needs
  a lock or generation counter, or an explicit acceptance of the risk.
- **Out of scope, 10 cases:** a forged but self-consistent record. Needs a hostile local
  writer. Record signing is Phase 4.
- **Hermetic violation, 10 cases:** a command declared hermetic whose result changes on
  identical inputs. The engine reuses it the first time; it is only caught after both a pass
  and a failure are on record (then `flaky`), or by an `outcome_miss` in shadow mode on real
  traffic. A wrong hermetic claim in a policy is a policy error.

**Traps and limits:** (1) Zero misses over a corpus the authors wrote is not proof against
failure modes nobody thought of; the corpus must grow with every incident. (2) Categories the
engine cannot see (ignored files, installed packages, workspace links, built artifacts,
binary content) are never exact, so a policy requiring them never gets `valid_reusable`.
That is why the blind-spot family passes, and also why most real command classes cannot be
reused yet. (3) Positive controls are essential: without the 100 correct reuse answers,
"zero misses" would be true of an engine that always refuses.

---

## Experiment 3: Token Savings Simulation (PLANNED)

**Status:** Designed, not yet built

### What it would measure
- Simulate a 25-turn agent session with realistic tool call sequences
- Measure actual response sizes in tokens for each tool call
- Compare: "raw log reading" token cost vs "TP structured response" token cost
- Calculate per-session savings with real data

### Why it matters
Current savings estimates (90.6%) are calculated from measured session data but not from a controlled experiment. A simulation would provide reproducible, auditable numbers.

### Design
1. Generate 50 realistic error events (mix of types, severities)
2. Push them into a ring buffer
3. Simulate agent calling: get_project_health -> get_errors -> get_error_context -> verify_fix
4. Measure response sizes at each step
5. Compare with estimated "raw log" equivalent

---

## Planned Experiments

### Experiment 4: Error Type Histogram (SPEC BELOW)
Track which parsers match in production. Identify gaps where no parser catches an error.

### Experiment 5: Agent Behavior Analysis (SPEC BELOW)
Detect missed investigations, verification gaps, and tool usage patterns.

---

## Specs for New Features

### Spec: Error Type Histogram

**Problem:** We don't know which parsers are actually used in real sessions. The benchmark tests synthetic samples, but real-world usage may differ.

**Solution:** Track parser hit counts in the audit buffer during each session.

**Data model:**
```typescript
interface ParserStats {
  parser_name: string;
  hit_count: number;
  last_hit_at: number;
  sample_messages: string[];  // last 3 messages (truncated to 100 chars)
}
```

**Where it lives:** In-memory, attached to the audit buffer. Available via `get_audit_trail()` as a `parser_stats` field. No disk I/O.

**Implementation:**
1. In the pipeline's normalizer stage, after a parser matches, increment the counter
2. Store in a Map<string, ParserStats> alongside the audit buffer
3. Include in get_audit_trail response as `parser_stats: [...]`
4. Also track "unmatched" lines (no parser matched) with count

**Token savings relevance:** If a parser has 0 hits across many sessions, it's dead weight in the registry (adds latency). If "unmatched" count is high, there's a parser gap costing tokens.

**Effort:** Low (1 day). Wire into existing pipeline + audit buffer.

### Spec: Session Insights Tool (`get_session_insights`)

**Problem:** TP can't tell if the agent is using it effectively. Errors may sit uninvestigated, verification may be skipped, tools may be underused.

**Solution:** A new tool that analyzes the gap between what happened (events) and what the agent did (audit trail).

**Response:**
```json
{
  "uninvestigated_errors": [
    {
      "fingerprint": "abc...",
      "signal_score": 95,
      "message": "column does not exist",
      "age_minutes": 15,
      "occurrence_count": 42,
      "investigated": false
    }
  ],
  "verification_gaps": [
    {
      "hmr_event_at": 1714300000000,
      "verify_called": false,
      "gap_seconds": 300
    }
  ],
  "tool_usage": {
    "most_called": "run_and_watch (40x)",
    "least_called": "get_error_trends (0x)",
    "total_calls": 70,
    "session_duration_minutes": 120
  },
  "recommendations": [
    "Error 'column does not exist' (score 95) has been in buffer for 15 min without investigation. Call get_error_context('abc...') to investigate.",
    "3 HMR events occurred without subsequent verify_fix calls. Use verify_fix(3) after code changes."
  ]
}
```

**How it detects gaps:**
1. **Uninvestigated errors:** Compare event buffer (errors with signal_score >= 50) against audit trail (was get_error_context ever called with that fingerprint?). If not, it's uninvestigated.
2. **Verification gaps:** Compare file-change tracker / hot-reload events against audit trail (was verify_fix or get_build_errors called within 60s after?). If not, it's a gap.
3. **Tool usage:** Aggregate audit trail by tool name. Identify most/least called.
4. **Recommendations:** Generate actionable suggestions based on gaps.

**Token savings relevance:** 
- Uninvestigated high-signal errors mean the agent is blind to real bugs. When it eventually discovers them (via user report), it costs 5,000+ tokens of back-and-forth.
- Verification gaps mean the agent may be building on broken code. Each false-positive "fix" costs ~5,000 tokens when discovered later.
- Tool usage patterns reveal if the agent is using TP effectively or falling back to shell.

**Effort:** Medium (3-5 days). Needs cross-referencing audit buffer with event buffer and file-change tracker.

**Demo value:** HIGH. "Here's what the agent missed" is a compelling narrative for demos. Show get_session_insights at the end of a demo to reveal gaps.
