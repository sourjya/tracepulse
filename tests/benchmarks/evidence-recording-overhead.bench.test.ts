/**
 * Whole-path recording overhead benchmark (TRP-95 task 7, safety review section 6).
 *
 * The Phase 1 benchmark timed only the fingerprint. The real cost of recording is larger:
 * pre-run fingerprint, post-run content check, coverage manifest, redaction and hashing,
 * the append, and the store open (retention prune and chain read). This test times the
 * SAME fast handler with and without the evidence wrapper, so the difference is the whole
 * recording path. It runs on temp git repos with different shapes and prints
 * p50, p95, p99 and the RSS growth per scenario; results are copied into
 * docs/research/experiments-index.md.
 *
 * Budget: 300 ms added per run at p95 (NFR-1). The assertion is a loose ceiling (10x) so a
 * slow CI machine does not flake while an order-of-magnitude regression still fails.
 */

import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { withEvidence } from "@/evidence/recorder.js";
import { computeFingerprint, computeContentDigest, createDefaultFingerprintDeps } from "@/evidence/fingerprint.js";
import { createEvidenceStore, type EvidenceStore, type UnsignedRecord } from "@/evidence/store.js";
import { EVIDENCE_LARGE_FILE_BYTES, EVIDENCE_DIR_REL, EVIDENCE_FILE_NAME } from "@/constants/evidence.js";

/** Loose regression ceiling: 10x the 300 ms budget. */
const REGRESSION_CEILING_MS = 3_000;
const RUNS = 15;
const PREFILL_RECORDS = 10_000;

const PASS_BODY = {
  exit_code: 0, success: true, duration_ms: 5, total_events: 0, error_count: 0, errors: [],
  test_summary: "vitest: 3 tests passed", test_counts: { passed: 3, failed: 0, skipped: 0, warnings: 0, total: 3 },
  summary: "Command succeeded", raw_output: "ok",
};

/** The same handler for both arms: no process spawn, so only recording cost differs. */
const handler = async (): Promise<CallToolResult> => ({ content: [{ type: "text", text: JSON.stringify(PASS_BODY) }] });

function git(dir: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
}

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** Make a temp repo with 50 tracked files and a lockfile. */
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "tp-ovh-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), ".tracepulse/\n");
  writeFileSync(join(dir, "package-lock.json"), '{"v":1}\n');
  mkdirSync(join(dir, "src"));
  for (let i = 0; i < 50; i++) writeFileSync(join(dir, "src", `f${i}.ts`), `export const v${i} = ${i};\n`);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** Time `fn` RUNS times; returns sorted durations. */
async function time(fn: () => Promise<unknown>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    await fn();
    out.push(performance.now() - t0);
  }
  return out.sort((a, b) => a - b);
}

interface Scenario { name: string; setup(dir: string): void; prefill?: boolean }

const SCENARIOS: Scenario[] = [
  { name: "clean tree", setup: () => {} },
  { name: "dirty tree (20 modified)", setup: (d) => { for (let i = 0; i < 20; i++) writeFileSync(join(d, "src", `f${i}.ts`), `export const v${i} = ${i + 1000};\n`); } },
  { name: "500 untracked files", setup: (d) => { mkdirSync(join(d, "gen")); for (let i = 0; i < 500; i++) writeFileSync(join(d, "gen", `u${i}.txt`), `data ${i}\n`); } },
  { name: "one file over the large limit", setup: (d) => { writeFileSync(join(d, "huge.bin"), Buffer.alloc(EVIDENCE_LARGE_FILE_BYTES + 1)); } },
  { name: "store with 10000 records", setup: () => {}, prefill: true },
];

describe("evidence recording overhead, whole path (TRP-95)", () => {
  for (const sc of SCENARIOS) {
    it(`${sc.name}: wrapper on versus off`, async () => {
      const dir = makeRepo();
      try {
        sc.setup(dir);
        const deps = createDefaultFingerprintDeps();
        const stores = new Map<string, EvidenceStore>();
        const wrapped = withEvidence(handler, {
          fingerprint: (input) => computeFingerprint(input, deps),
          contentDigest: (cwd) => computeContentDigest(cwd, deps),
          openStore: (path) => { let s = stores.get(path); if (!s) { s = createEvidenceStore(path); stores.set(path, s); } return s; },
          now: Date.now, newId: randomUUID, env: {}, projectRoot: dir, version: "bench", sessionId: null, log: () => {},
        });

        // Seed a real record, then clone it to build a large store (the cost of opening it is
        // part of the first run's overhead, as in the server where the store is cached per path).
        if (sc.prefill) {
          await wrapped({ command: "npx vitest run", cwd: dir });
          const file = join(dir, EVIDENCE_DIR_REL, EVIDENCE_FILE_NAME);
          const seed = createEvidenceStore(file).readAll().records[0];
          const { integrity: _unused, ...unsigned } = seed;
          void _unused;
          const filler = createEvidenceStore(file);
          for (let i = 0; i < PREFILL_RECORDS; i++) filler.append({ ...(unsigned as UnsignedRecord), execution_id: randomUUID() });
          appendFileSync(file, ""); // keep the file as written
          stores.clear(); // force the first measured run to open (retention + read) the large store
        }

        const rssBefore = process.memoryUsage().rss;
        const off = await time(() => handler());
        const firstOn = await (async () => { const t0 = performance.now(); await wrapped({ command: "npx vitest run", cwd: dir }); return performance.now() - t0; })();
        const on = await time(() => wrapped({ command: "npx vitest run", cwd: dir }));
        const rssGrowthMb = (process.memoryUsage().rss - rssBefore) / (1024 * 1024);

        const added = on.map((v, i) => v - off[i]).sort((a, b) => a - b);
        process.stderr.write(
          `[bench] overhead "${sc.name}": runs=${RUNS} off p50=${pct(off, 50).toFixed(1)}ms | on p50=${pct(on, 50).toFixed(1)} p95=${pct(on, 95).toFixed(1)} p99=${pct(on, 99).toFixed(1)}ms | added p50=${pct(added, 50).toFixed(1)} p95=${pct(added, 95).toFixed(1)}ms | first run (store open)=${firstOn.toFixed(1)}ms | rss growth=${rssGrowthMb.toFixed(1)}MB\n`,
        );
        expect(pct(on, 95)).toBeLessThan(REGRESSION_CEILING_MS);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);
  }
});
