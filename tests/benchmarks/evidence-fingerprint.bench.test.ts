/**
 * Fingerprint cost benchmark on this repository (TRP-92 E1, NFR-1).
 *
 * Every run_and_watch now pays one pre-run fingerprint plus one post-run content
 * digest. The budget is p95 < 300 ms on this repo. This test measures and prints
 * p50/p95 so the number is recorded (docs/research/experiments-index.md); it asserts
 * only a loose ceiling so slow CI machines do not flake, while still catching an
 * order-of-magnitude regression (e.g. hashing node_modules by mistake).
 */

import { describe, it, expect } from "vitest";
import { computeFingerprint, computeContentDigest, createDefaultFingerprintDeps } from "@/evidence/fingerprint.js";

/** Loose regression ceiling (10x the budget). The real budget is checked by reading the printed p95. */
const REGRESSION_CEILING_MS = 3_000;
const RUNS = 20;

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

describe("evidence fingerprint benchmark (this repo)", () => {
  it(`pre-run fingerprint + post-run digest over ${RUNS} runs`, async () => {
    const deps = createDefaultFingerprintDeps();
    const cwd = process.cwd();
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      await computeFingerprint({ cwd, command: "npx vitest run", declaredEnv: undefined, inheritEnv: false }, deps);
      await computeContentDigest(cwd, deps);
      times.push(performance.now() - t0);
    }
    const sorted = [...times].sort((a, b) => a - b);
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    process.stderr.write(`[bench] evidence fingerprint: runs=${RUNS} p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${sorted[sorted.length - 1].toFixed(1)}ms\n`);
    expect(p95).toBeLessThan(REGRESSION_CEILING_MS);
  });
});
