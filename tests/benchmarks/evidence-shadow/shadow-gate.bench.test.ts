/**
 * Safety gate benchmark for evidence reuse (TRP-97 tasks E1 to E3, ADR-007 section 8).
 *
 * Default run (every CI and local gate): a small smoke corpus (1 variant per recipe) and the
 * self-test that proves the scorer can fail. Full run: set `TRACEPULSE_SHADOW_BENCH=full`
 * (5 variants, at least 700 decisions) and optionally `TRACEPULSE_SHADOW_BENCH_OUT=<file>` to
 * save the JSON report. The full run is the evidence for enabling reuse; the gate is:
 * zero validity misses and zero outcome misses over the gated cases, every family at least 20
 * cases, at least 500 decisions and 200 deliberate mutations. Documented gaps, out-of-scope
 * cases and wrong hermetic claims are reported separately and need an owner decision.
 *
 * Method and results: docs/research/experiments-index.md (Experiment 2e).
 */

import { describe, it, expect } from "vitest";
import { writeFileSync } from "node:fs";
import { decide, type DecideContext, type Decision } from "@/evidence/decide.js";
import { runCase, score, type Case, type Family } from "./harness.js";
import { buildCorpus } from "./scenarios.js";

const FULL = process.env.TRACEPULSE_SHADOW_BENCH === "full";
const FAMILIES: Family[] = ["control", "input_mutation", "irrelevant_change", "blind_spot", "policy", "analyzer_schema", "storage", "concurrency", "nondeterminism", "expiry"];

/** Run a list of cases one after another (they use git and the filesystem). */
async function runAll(cases: readonly Case[], fn: typeof decide = decide) {
  const out = [];
  for (const c of cases) out.push(await runCase(c, fn));
  return out;
}

/** An engine that always says yes: the scorer must catch it. */
const alwaysYes = (c: DecideContext): Decision => ({ ...decide(c), decision: "valid_reusable", reason: "inputs_identical", action: "may_reuse" });

/** An engine that never compares inputs or age: stale evidence slips through. */
const skipsInputsAndAge = (c: DecideContext): Decision => {
  const d = decide(c);
  return ["content_changed", "lockfile_changed", "env_changed", "platform_changed", "expired", "clock_skew", "policy_changed"].includes(d.reason)
    ? { ...d, decision: "valid_reusable", reason: "inputs_identical", action: "may_reuse" } : d;
};

describe("evidence shadow gate", () => {
  it("self-test: a broken engine is caught as validity misses", async () => {
    const corpus = buildCorpus(1).filter((c) => ["input_mutation", "expiry", "policy"].includes(c.family)).slice(0, 40);
    const yes = score(await runAll(corpus, alwaysYes), corpus);
    expect(yes.gate.validityMisses).toBeGreaterThan(10);
    const lax = score(await runAll(corpus, skipsInputsAndAge), corpus);
    expect(lax.gate.validityMisses).toBeGreaterThan(5);
    const real = score(await runAll(corpus), corpus);
    expect(real.gate.validityMisses).toBe(0);
  }, 300_000);

  it(FULL ? "FULL corpus: zero validity misses and zero outcome misses" : "smoke corpus: zero validity misses and zero outcome misses", async () => {
    const corpus = buildCorpus(FULL ? 5 : 1);
    const results = await runAll(corpus);
    const s = score(results, corpus);
    const report = { mode: FULL ? "full" : "smoke", ...s };
    process.stderr.write(`[bench] shadow gate ${report.mode}: decisions=${s.decisions} mutations=${s.mutations} reused=${s.reused} gate.cases=${s.gate.cases} validityMisses=${s.gate.validityMisses} outcomeMisses=${s.gate.outcomeMisses} upper95=${s.gate.upperBound95?.toFixed(4)} needless=${s.needlessInvalidations}/${s.shouldReuseCases} documentedGaps=${s.documentedGaps.length} outOfScope=${s.outOfScope.length} hermeticViolations=${s.hermeticViolations.length}\n`);
    if (process.env.TRACEPULSE_SHADOW_BENCH_OUT) writeFileSync(process.env.TRACEPULSE_SHADOW_BENCH_OUT, JSON.stringify(report, null, 2));

    for (const f of s.failures) process.stderr.write(`[bench] FAILURE ${f.kind} ${f.id} (${f.reason})\n`);
    expect(s.gate.validityMisses).toBe(0);
    expect(s.gate.outcomeMisses).toBe(0);
    for (const f of FAMILIES) expect(s.byFamily[f]?.cases ?? 0, `family ${f}`).toBeGreaterThanOrEqual(FULL ? 20 : 1);
    // The corpus must contain real reuse (positive controls), or "zero misses" would be trivial.
    expect(s.reused).toBeGreaterThan(0);
    if (FULL) {
      expect(s.decisions).toBeGreaterThanOrEqual(500);
      expect(s.mutations).toBeGreaterThanOrEqual(200);
    }
  }, 1_800_000);
});
