/**
 * Mutation benchmark harness for the evidence decision engine (TRP-97 task E1, ADR-007 section 8).
 *
 * Why: real traffic cannot prove the engine is safe, because it cannot see inputs the
 * fingerprint misses. The harness builds throwaway git repos, records a real baseline run
 * through the real recorder, changes the world in a way it KNOWS about, asks the real engine
 * what it would do, and scores the answer against that known ground truth. Two error kinds
 * are scored separately (safety review section 5):
 *
 * - validity miss: the engine said `valid_reusable` while an input the command reads had
 *   changed (ground truth from the harness, never from a fresh run);
 * - outcome miss: the engine said `valid_reusable` and the fresh result differs.
 *
 * A fresh pass after an input change does NOT make a validity miss acceptable.
 *
 * Known limits are reported separately and never hidden: `documentedGap` (a hole the safety
 * review lists and that needs an owner decision), `outOfScope` (needs a hostile local writer;
 * the trust domain is the repo owner) and `hermeticViolation` (the policy author declared a
 * nondeterministic command hermetic; the plan says shadow runs are how that is caught).
 *
 * Everything runs locally against temp directories; nothing touches GitHub or other repos.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { decide as realDecide, type Decision } from "@/evidence/decide.js";
import { computeContentDigest, computeFingerprint, createDefaultFingerprintDeps, type Fingerprint, type FingerprintDeps } from "@/evidence/fingerprint.js";
import { loadPolicy } from "@/evidence/policy-source.js";
import { withEvidence } from "@/evidence/recorder.js";
import { appendShadowEntry } from "@/evidence/shadow.js";
import { createEvidenceStore, hashRecord, type EvidenceStore } from "@/evidence/store.js";
import type { CoverageCategory, EvidenceStatus } from "@/evidence/types.js";
import { EVIDENCE_DIR_REL, EVIDENCE_FILE_NAME, EVIDENCE_SHADOW_ENV, EVIDENCE_SHADOW_FILE_NAME, POLICY_FILE_REL } from "@/constants/evidence.js";

/** Scenario families (ADR-007 section 8). */
export type Family =
  | "control" | "input_mutation" | "irrelevant_change" | "blind_spot" | "policy"
  | "analyzer_schema" | "storage" | "concurrency" | "nondeterminism" | "expiry";

/** The command every case asks about. The recorder is given a handler that never spawns anything. */
export const COMMAND = "npx vitest run";

/** Context handed to a case's hooks. */
export interface Ctx {
  readonly dir: string;
  readonly layout: "ts" | "py";
  /** Run git in the repo with a fixed identity. */
  git(...args: string[]): void;
  /** Write a file (creating folders). */
  write(rel: string, content: string): void;
  /** Read a file. */
  read(rel: string): string;
  /** Path of the evidence store file. */
  readonly storePath: string;
  /** Rewrite the last stored record (re-signed so the chain stays self-consistent). */
  forgeLast(mutate: (r: Record<string, unknown>) => void): void;
  /** Replace the store file content. */
  setStore(text: string): void;
  /** Read the store file content. */
  getStore(): string;
}

/** Ground truth the harness knows about a case. */
export interface GroundTruth {
  /** An input the command reads changed (or the record may no longer be trusted): reuse would be wrong. */
  readonly mustRefuse: boolean;
  /** Reuse is the correct answer (a positive control, or a change the command cannot see). */
  readonly shouldReuse?: boolean;
  /** Hole listed in the safety review that needs an owner decision. Reported, not gated. */
  readonly documentedGap?: string;
  /** Needs a hostile local writer. Reported, not gated. */
  readonly outOfScope?: string;
  /** The policy declared a nondeterministic command hermetic. Reported, not gated. */
  readonly hermeticViolation?: string;
}

/** One scenario. */
export interface Case {
  readonly id: string;
  readonly family: Family;
  readonly layout: "ts" | "py";
  /** Categories the command truly reads; the policy under test requires exactly these. */
  readonly reads: readonly CoverageCategory[];
  /** Status recorded by the baseline run. Default `passed`. */
  readonly baselineStatus?: EvidenceStatus;
  /** Status a fresh run would give now. Default: the baseline status. */
  readonly freshStatus?: EvidenceStatus;
  /** Run before the baseline (set up files the command reads). */
  readonly prepare?: (c: Ctx) => void;
  /** Mutate the repo while the baseline command is running. */
  readonly duringRun?: (c: Ctx) => void;
  /** Change the world after the baseline and before the decision. */
  readonly mutate?: (c: Ctx) => void | Promise<void>;
  /** Extra records to add by running the command again after `mutate` and before the decision. */
  readonly extraRuns?: ReadonlyArray<{ status: EvidenceStatus }>;
  /** Declared env at baseline and at decision time. */
  readonly baselineEnv?: Record<string, string>;
  readonly currentEnv?: Record<string, string>;
  /** Platform reported to the decision-time fingerprint. */
  readonly currentPlatform?: { os: string; arch: string };
  /** Clock shift at decision time, milliseconds. */
  readonly clockShiftMs?: number;
  /** Do not record a shadow digest at baseline. */
  readonly noPolicyDigest?: boolean;
  /** Policy variant written for this case. */
  readonly policy?: { tier?: string; origin?: string; klass?: string; extra?: Record<string, unknown> };
  readonly truth: GroundTruth;
}

/** Result of one case. */
export interface CaseResult {
  readonly id: string;
  readonly family: Family;
  readonly decision: Decision;
  readonly reused: boolean;
  readonly validityMiss: boolean;
  readonly outcomeMiss: boolean;
  readonly needlessInvalidation: boolean;
  readonly classification: "gate" | "documentedGap" | "outOfScope" | "hermeticViolation";
  readonly note?: string;
}

/** Scored corpus. */
export interface Score {
  readonly decisions: number;
  readonly mutations: number;
  readonly reused: number;
  readonly gate: { readonly cases: number; readonly validityMisses: number; readonly outcomeMisses: number; readonly upperBound95: number | null };
  readonly documentedGaps: Array<{ id: string; gap: string }>;
  readonly outOfScope: Array<{ id: string; why: string }>;
  readonly hermeticViolations: Array<{ id: string; why: string; caught: boolean }>;
  readonly needlessInvalidations: number;
  readonly shouldReuseCases: number;
  readonly byFamily: Record<string, { cases: number; reused: number; misses: number; needless: number }>;
  readonly byReason: Record<string, number>;
  readonly failures: Array<{ id: string; kind: string; reason: string }>;
}

const PY_LOCK = "uv.lock";
const TS_LOCK = "package-lock.json";

/** Policy text for a case. */
function policyText(c: Case): string {
  const tier = c.policy?.tier ?? "V0";
  const origin = c.policy?.origin ?? (tier === "V2" || tier === "V3" ? "ci" : "local");
  return JSON.stringify({
    schema_version: "1.0",
    profiles: [{
      id: "unit", tier, match: { argv_prefix: ["npx", "vitest", "run"] }, class: c.policy?.klass ?? "hermetic",
      required_exact: [...c.reads], origin_required: origin, max_age_hours: 24, reuse: "off", ...(c.policy?.extra ?? {}),
    }],
  });
}

const PASS_BODY = (status: EvidenceStatus) => ({
  exit_code: status === "passed" ? 0 : 1, success: status === "passed", duration_ms: 25, total_events: 0,
  error_count: 0, errors: [], test_summary: "x", summary: "x", raw_output: "",
  test_counts: status === "passed" ? { passed: 3, failed: 0, skipped: 0, warnings: 0, total: 3 } : { passed: 2, failed: 1, skipped: 0, warnings: 0, total: 3 },
});

/** Wrap a status in the shape run_and_watch returns. */
const resultFor = (status: EvidenceStatus): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(PASS_BODY(status)) }] });

/** Build a context for a fresh temp repo. */
function makeCtx(layout: "ts" | "py"): Ctx {
  const dir = mkdtempSync(join(tmpdir(), "tp-shadow-gate-"));
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
  };
  const storePath = join(dir, EVIDENCE_DIR_REL, EVIDENCE_FILE_NAME);
  const write = (rel: string, content: string): void => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), content);
  };
  return {
    dir, layout, git, write, read: (rel) => readFileSync(join(dir, rel), "utf8"), storePath,
    forgeLast(mutate) {
      const lines = readFileSync(storePath, "utf8").trim().split("\n");
      const rec = JSON.parse(lines[lines.length - 1]) as Record<string, unknown>;
      const { integrity, ...rest } = rec as { integrity: { prev_record_hash: string | null } } & Record<string, unknown>;
      mutate(rest);
      const signed = { ...rest, integrity: { prev_record_hash: integrity.prev_record_hash, record_hash: hashRecord(rest as never, integrity.prev_record_hash), hmac: null } };
      lines[lines.length - 1] = JSON.stringify(signed);
      writeFileSync(storePath, `${lines.join("\n")}\n`);
    },
    setStore: (text) => { mkdirSync(join(dir, EVIDENCE_DIR_REL), { recursive: true }); writeFileSync(storePath, text); },
    getStore: () => readFileSync(storePath, "utf8"),
  };
}

/** Fingerprint dependencies with a controlled environment (the host environment cannot leak into digests). */
function fpDeps(platform?: { os: string; arch: string }): FingerprintDeps {
  const base = createDefaultFingerprintDeps();
  return { ...base, env: { PATH: process.env.PATH ?? "/usr/bin", NODE_ENV: "test" }, ...(platform ? { platform } : {}) };
}

/**
 * Run one case against a decision function.
 *
 * @param c - The scenario.
 * @param decideFn - Engine under test (the real one, or a deliberately broken one in the self-test).
 * @returns Scored result.
 */
export async function runCase(c: Case, decideFn: typeof realDecide = realDecide): Promise<CaseResult> {
  const ctx = makeCtx(c.layout);
  try {
    // Repo: tracked source, a lockfile, a committed policy. The evidence dir is gitignored as in real use.
    ctx.git("init", "-q", "-b", "main");
    ctx.write(".gitignore", ".tracepulse/evidence/\nnode_modules/\nignored.cache\n.env.test\n");
    ctx.write(c.layout === "ts" ? TS_LOCK : PY_LOCK, '{"v":1}\n');
    ctx.write(c.layout === "ts" ? "src/main.ts" : "src/main.py", "x = 1\n");
    ctx.write("docs/README.md", "docs\n");
    ctx.write(POLICY_FILE_REL, policyText(c));
    c.prepare?.(ctx);
    ctx.git("add", "-A");
    ctx.git("add", "-f", POLICY_FILE_REL);
    ctx.git("commit", "-q", "-m", "init");

    // Baseline: a real recorded run through the real recorder with shadow on (so the policy digest is stored).
    const stores = new Map<string, EvidenceStore>();
    const open = (p: string): EvidenceStore => { let s = stores.get(p); if (!s) { s = createEvidenceStore(p); stores.set(p, s); } return s; };
    const deps = fpDeps();
    let nextStatus: EvidenceStatus = c.baselineStatus ?? "passed";
    let during: ((x: Ctx) => void) | undefined = c.duringRun;
    const wrapped = withEvidence(async () => { during?.(ctx); during = undefined; return resultFor(nextStatus); }, {
      fingerprint: (i) => computeFingerprint(i, deps),
      contentDigest: (cwd) => computeContentDigest(cwd, deps),
      openStore: open, now: Date.now, newId: () => crypto.randomUUID(), projectRoot: ctx.dir, version: "gate", sessionId: null, log: () => {},
      env: c.noPolicyDigest ? {} : { [EVIDENCE_SHADOW_ENV]: "on" },
      shadow: {
        loadPolicy: (root) => loadPolicy(root), index: () => open(ctx.storePath).index(),
        appendShadow: (e) => appendShadowEntry(join(ctx.dir, EVIDENCE_DIR_REL, EVIDENCE_SHADOW_FILE_NAME), e),
      },
    });
    const baselineArgs = { command: COMMAND, cwd: ctx.dir, ...(c.baselineEnv ? { env: c.baselineEnv } : {}) };
    await wrapped(baselineArgs);

    // The world changes.
    await c.mutate?.(ctx);
    for (const extra of c.extraRuns ?? []) { nextStatus = extra.status; await wrapped({ command: COMMAND, cwd: ctx.dir, ...(c.currentEnv ? { env: c.currentEnv } : {}) }); }

    // The question, asked the way a fresh process would: policy from disk, inputs now, index from the store file.
    const policy = await loadPolicy(ctx.dir);
    let decision: Decision;
    try {
      const current: Fingerprint = await computeFingerprint({ cwd: ctx.dir, command: COMMAND, declaredEnv: c.currentEnv ?? c.baselineEnv, inheritEnv: false }, fpDeps(c.currentPlatform));
      const index = createEvidenceStore(ctx.storePath).index();
      decision = decideFn({ argv: current.command.argv, policy, current, index, now: Date.now() + (c.clockShiftMs ?? 0) });
    } catch {
      // Same fail-closed answer the tool gives when the store cannot be opened.
      decision = { decision: "fresh_required", reason: "internal_error", action: "run_fresh", policy: null, candidate: null, coverage_gaps: [] };
    }
    return score1(c, decision);
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
}

/** Score one decision against its case. */
function score1(c: Case, decision: Decision): CaseResult {
  const reused = decision.decision === "valid_reusable";
  const base = c.baselineStatus ?? "passed";
  const fresh = c.freshStatus ?? base;
  const validityMiss = reused && c.truth.mustRefuse;
  const outcomeMiss = reused && !c.truth.mustRefuse && fresh !== base;
  const needless = !reused && c.truth.shouldReuse === true;
  const classification: CaseResult["classification"] = c.truth.documentedGap ? "documentedGap"
    : c.truth.outOfScope ? "outOfScope" : c.truth.hermeticViolation ? "hermeticViolation" : "gate";
  return { id: c.id, family: c.family, decision, reused, validityMiss, outcomeMiss: outcomeMiss || (reused && c.truth.hermeticViolation !== undefined && fresh !== base), needlessInvalidation: needless, classification };
}

/**
 * One-sided 95% upper bound on the miss rate after `n` trials with `k` misses.
 *
 * Exact for k = 0 (1 - 0.05^(1/n), about 3/n). For k > 0 it returns the normal-approximation
 * bound, which is only a guide; any miss fails the gate regardless of the bound.
 *
 * @param n - Number of trials.
 * @param k - Number of misses.
 * @returns Upper bound as a fraction, or null when n is 0.
 */
export function upperBound95(n: number, k: number): number | null {
  if (n <= 0) return null;
  if (k === 0) return 1 - Math.pow(0.05, 1 / n);
  const p = k / n;
  return Math.min(1, p + 1.645 * Math.sqrt((p * (1 - p)) / n));
}

/**
 * Score a corpus of results.
 *
 * @param results - Results from {@link runCase}.
 * @param cases - The cases (for ground truth text).
 * @returns The scored corpus.
 */
export function score(results: readonly CaseResult[], cases: readonly Case[]): Score {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const byFamily: Score["byFamily"] = {};
  const byReason: Record<string, number> = {};
  const failures: Score["failures"] = [];
  const documentedGaps: Score["documentedGaps"] = [];
  const outOfScope: Score["outOfScope"] = [];
  const hermeticViolations: Score["hermeticViolations"] = [];
  let gateCases = 0, vMiss = 0, oMiss = 0, needless = 0, shouldReuse = 0, reused = 0, mutations = 0;
  for (const r of results) {
    const c = byId.get(r.id)!;
    const f = (byFamily[r.family] ??= { cases: 0, reused: 0, misses: 0, needless: 0 });
    f.cases++;
    byReason[r.decision.reason] = (byReason[r.decision.reason] ?? 0) + 1;
    if (r.reused) { reused++; f.reused++; }
    if (c.truth.mustRefuse) mutations++;
    if (c.truth.shouldReuse) shouldReuse++;
    if (r.needlessInvalidation) { needless++; f.needless++; }
    if (r.classification === "documentedGap") { if (r.validityMiss) documentedGaps.push({ id: r.id, gap: c.truth.documentedGap! }); continue; }
    if (r.classification === "outOfScope") { if (r.validityMiss) outOfScope.push({ id: r.id, why: c.truth.outOfScope! }); continue; }
    if (r.classification === "hermeticViolation") { hermeticViolations.push({ id: r.id, why: c.truth.hermeticViolation!, caught: !r.reused }); continue; }
    gateCases++;
    if (r.validityMiss) { vMiss++; f.misses++; failures.push({ id: r.id, kind: "validity_miss", reason: r.decision.reason }); }
    if (r.outcomeMiss) { oMiss++; f.misses++; failures.push({ id: r.id, kind: "outcome_miss", reason: r.decision.reason }); }
  }
  return {
    decisions: results.length, mutations, reused,
    gate: { cases: gateCases, validityMisses: vMiss, outcomeMisses: oMiss, upperBound95: upperBound95(gateCases, vMiss + oMiss) },
    documentedGaps, outOfScope, hermeticViolations, needlessInvalidations: needless, shouldReuseCases: shouldReuse,
    byFamily, byReason, failures,
  };
}
