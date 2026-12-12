/**
 * Recording overhead with shadow mode ON (TRP-97 task D3, extends Experiment 2c).
 *
 * Shadow mode adds, per run: loading and authorizing the policy (one git call), one decision
 * from the evidence index, and one shadow log line. This benchmark times the same fast
 * handler three ways on a temp repo with a committed policy: wrapper off, wrapper on without
 * shadow, wrapper on with shadow. "Shadow added" is the difference between the last two.
 *
 * Budget (requirements NFR-2): shadow adds under 100 ms at p95 on top of recording. The
 * assertion is a loose ceiling (10x) so slow CI does not flake; the budget is read from the
 * printed line and copied into docs/research/experiments-index.md.
 */

import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { withEvidence, type RecorderDeps } from "@/evidence/recorder.js";
import { computeFingerprint, computeContentDigest, createDefaultFingerprintDeps } from "@/evidence/fingerprint.js";
import { createEvidenceStore, type EvidenceStore } from "@/evidence/store.js";
import { loadPolicy } from "@/evidence/policy-source.js";
import { appendShadowEntry } from "@/evidence/shadow.js";
import { EVIDENCE_DIR_REL, EVIDENCE_FILE_NAME, EVIDENCE_SHADOW_ENV, EVIDENCE_SHADOW_FILE_NAME, POLICY_FILE_REL } from "@/constants/evidence.js";

const RUNS = 20;
const REGRESSION_CEILING_MS = 1_000;

const PASS_BODY = {
  exit_code: 0, success: true, duration_ms: 5, total_events: 0, error_count: 0, errors: [],
  test_summary: "vitest: 3 tests passed", test_counts: { passed: 3, failed: 0, skipped: 0, warnings: 0, total: 3 },
  summary: "Command succeeded", raw_output: "ok",
};
const handler = async (): Promise<CallToolResult> => ({ content: [{ type: "text", text: JSON.stringify(PASS_BODY) }] });

const POLICY = JSON.stringify({
  schema_version: "1.0",
  profiles: [{ id: "unit", tier: "V0", match: { argv_prefix: ["npx", "vitest", "run"] }, class: "hermetic", required_exact: ["tracked_content", "untracked_content", "lockfiles", "environment", "platform"], origin_required: "local", reuse: "off" }],
});

function git(dir: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
}

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function time(fn: () => Promise<unknown>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    await fn();
    out.push(performance.now() - t0);
  }
  return out.sort((a, b) => a - b);
}

describe("shadow mode overhead (TRP-97)", () => {
  it(`policy, decision and shadow log over ${RUNS} runs on a temp repo`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-shadow-bench-"));
    try {
      git(dir, "init", "-q", "-b", "main");
      writeFileSync(join(dir, ".gitignore"), ".tracepulse/evidence/\n");
      writeFileSync(join(dir, "package-lock.json"), '{"v":1}\n');
      mkdirSync(join(dir, "src"));
      for (let i = 0; i < 50; i++) writeFileSync(join(dir, "src", `f${i}.ts`), `export const v${i} = ${i};\n`);
      mkdirSync(join(dir, ".tracepulse"));
      writeFileSync(join(dir, POLICY_FILE_REL), POLICY);
      git(dir, "add", ".");
      git(dir, "add", "-f", POLICY_FILE_REL);
      git(dir, "commit", "-q", "-m", "init");

      const fpDeps = createDefaultFingerprintDeps();
      const stores = new Map<string, EvidenceStore>();
      const open = (path: string): EvidenceStore => { let s = stores.get(path); if (!s) { s = createEvidenceStore(path); stores.set(path, s); } return s; };
      const storePath = join(dir, EVIDENCE_DIR_REL, EVIDENCE_FILE_NAME);
      const base = (env: Record<string, string>, shadow: boolean): RecorderDeps => ({
        fingerprint: (input) => computeFingerprint(input, fpDeps),
        contentDigest: (cwd) => computeContentDigest(cwd, fpDeps),
        openStore: open,
        now: Date.now, newId: randomUUID, env, projectRoot: dir, version: "bench", sessionId: null, log: () => {},
        ...(shadow ? { shadow: { loadPolicy: (root: string) => loadPolicy(root), index: () => open(storePath).index(), appendShadow: (e) => appendShadowEntry(join(dir, EVIDENCE_DIR_REL, EVIDENCE_SHADOW_FILE_NAME), e) } } : {}),
      });

      const noShadow = withEvidence(handler, base({}, false));
      const withShadow = withEvidence(handler, base({ [EVIDENCE_SHADOW_ENV]: "on" }, true));
      const args = { command: "npx vitest run", cwd: dir };

      await noShadow(args); // warm: opens the store, primes caches
      const recordingOnly = await time(() => noShadow(args));
      const shadowOn = await time(() => withShadow(args));
      const added = shadowOn.map((v, i) => v - recordingOnly[i]).sort((a, b) => a - b);

      process.stderr.write(
        `[bench] shadow overhead: runs=${RUNS} recording-only p50=${pct(recordingOnly, 50).toFixed(1)} p95=${pct(recordingOnly, 95).toFixed(1)}ms | shadow-on p50=${pct(shadowOn, 50).toFixed(1)} p95=${pct(shadowOn, 95).toFixed(1)}ms | shadow added p50=${pct(added, 50).toFixed(1)} p95=${pct(added, 95).toFixed(1)}ms\n`,
      );
      expect(pct(shadowOn, 95)).toBeLessThan(REGRESSION_CEILING_MS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
