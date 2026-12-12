/**
 * Property tests for the decision engine (TRP-97 task B4).
 *
 * The safety claim: `valid_reusable` is never returned when any required input differs, when
 * the record is not a clean pass, or when any other rule stands in the way. These tests throw
 * thousands of seeded random situations at `decide` and compare it with a small, independent
 * statement of the rules (an oracle) written differently from the engine. Two properties:
 *
 * 1. Soundness: whenever decide says `valid_reusable`, the oracle agrees every condition holds.
 * 2. Mutation: starting from a valid situation, changing any single required input to a new
 *    value never leaves the answer `valid_reusable`.
 *
 * A seeded generator (no extra dependency) keeps failures reproducible: the seed is in the
 * test name and the failing case is printed.
 */

import { describe, it, expect } from "vitest";
import { decide, type DecideContext } from "@/evidence/decide.js";
import { createEvidenceIndex } from "@/evidence/index.js";
import { hashRecord } from "@/evidence/store.js";
import { parsePolicy } from "@/evidence/policy.js";
import type { Fingerprint } from "@/evidence/fingerprint.js";
import { COVERAGE_CATEGORIES, COVERAGE_STATES, EVIDENCE_SCHEMA_V2, type CoverageState, type EvidenceRecord, type EvidenceStatus } from "@/evidence/types.js";
import { EVIDENCE_ANALYZER_VERSION } from "@/constants/evidence.js";
import { makeRecord } from "./fixtures.js";

const NOW = Date.parse("2026-12-12T00:30:00.000Z");
const COMPARABLE = ["tracked_content", "untracked_content", "lockfiles", "toolchain", "environment", "platform"] as const;
/** A digest that no fixture uses, so substituting it always is a real change. */
const CHANGED = "0123456789abcdef".repeat(4);
const STATUSES: EvidenceStatus[] = ["passed", "failed", "timed_out", "errored", "incomplete"];

/** Small deterministic generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Scenario {
  ctx: DecideContext;
  record: EvidenceRecord;
  required: string[];
  allowAbsent: string[];
  policyOk: boolean;
  tier: string;
  hermetic: boolean;
  extraArgs: boolean;
  currentVerifiable: boolean;
  currentDiffers: Record<string, boolean>;
  ageHours: number;
  maxAge: number;
  policyDigestMatches: boolean;
  hasPolicyDigest: boolean;
  flaky: boolean;
  tampered: boolean;
}

/** Build one random situation and the context for it. */
function scenario(r: () => number): Scenario {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const chance = (p: number): boolean => r() < p;

  const base = makeRecord({ command: { ...makeRecord().command, argv: ["npx", "vitest", "run"] } });
  const required = COMPARABLE.filter(() => chance(0.6)) as string[];
  if (required.length === 0) required.push("tracked_content");
  const allowAbsent = COMPARABLE.filter(() => chance(0.2)) as string[];
  const tier = pick(["V0", "V1", "V2", "V3", "V4"]);
  const hermetic = chance(0.9);
  const maxAge = 1 + Math.floor(r() * 48);
  const extraArgs = chance(0.1);
  const tierOrigin = tier === "V2" || tier === "V3" ? "ci" : "local";

  const rawPolicy = {
    schema_version: "1.0",
    profiles: [{
      id: "p", tier, match: { argv_prefix: ["npx", "vitest", "run"] }, class: hermetic ? "hermetic" : "unknown",
      required_exact: required, ...(allowAbsent.length ? { allow_absent: allowAbsent } : {}),
      origin_required: tierOrigin, max_age_hours: maxAge, reuse: "off",
    }],
  };
  const parsed = parsePolicy(JSON.stringify(rawPolicy));
  const policyOk = parsed.ok && chance(0.97);

  const coverage = Object.fromEntries(COVERAGE_CATEGORIES.map((c) => [c, chance(0.75) ? "exact" : pick(COVERAGE_STATES as readonly CoverageState[])]));
  const status = chance(0.8) ? "passed" : pick(STATUSES);
  const ageHours = r() * 60 - 1;
  const finished = new Date(NOW - ageHours * 3_600_000).toISOString();
  const hasPolicyDigest = chance(0.4);
  const policyDigestMatches = chance(0.7);
  const stable = chance(0.9);
  const hint = chance(0.9) ? "needs_policy" : "not_eligible";
  const analyzer = chance(0.95) ? EVIDENCE_ANALYZER_VERSION : 1;

  const { integrity: _i, ...rest } = base;
  void _i;
  const unsigned = {
    ...rest, schema: EVIDENCE_SCHEMA_V2, coverage, analyzer_version: analyzer, stable,
    eligibility_hint: hint, hint_reasons: hint === "not_eligible" ? ["unstable"] : [],
    result: { ...base.result, status, finished_at: finished },
    ...(hasPolicyDigest ? { policy_digest: (policyDigestMatches ? "9" : "a").repeat(64) } : {}),
  } as Omit<EvidenceRecord, "integrity">;
  let record: EvidenceRecord = { ...unsigned, integrity: { prev_record_hash: null, record_hash: hashRecord(unsigned, null), hmac: null } };
  const tampered = chance(0.05);
  if (tampered) record = { ...record, result: { ...record.result, duration_ms: record.result.duration_ms + 1 } };

  const differs: Record<string, boolean> = Object.fromEntries(COMPARABLE.map((c) => [c, chance(0.12)]));
  const cur = currentFor(record, differs);
  const verifiable = chance(0.97);
  const flaky = chance(0.05);

  const index = createEvidenceIndex();
  if (flaky) {
    const failing = { ...unsigned, execution_id: "00000000-0000-4000-8000-0000000000ff", result: { ...unsigned.result, status: "failed" as const } };
    index.add({ ...failing, integrity: { prev_record_hash: null, record_hash: hashRecord(failing, null), hmac: null } } as EvidenceRecord);
  }
  index.add(record);

  const argv = extraArgs ? ["npx", "vitest", "run", "-t", "x"] : ["npx", "vitest", "run"];
  const ctx: DecideContext = {
    argv,
    policy: policyOk && parsed.ok ? { ok: true, policy: parsed.policy, digest: "9".repeat(64) } : { ok: false, reason: "policy_unauthorized" },
    current: { ...cur, unverifiable_inputs: !verifiable },
    index, now: NOW,
  };
  return { ctx, record, required, allowAbsent, policyOk, tier, hermetic, extraArgs, currentVerifiable: verifiable, currentDiffers: differs, ageHours, maxAge, policyDigestMatches, hasPolicyDigest, flaky, tampered };
}

/** A current fingerprint equal to the record's inputs, except where `differs` says otherwise. */
function currentFor(rec: EvidenceRecord, differs: Record<string, boolean>): Fingerprint {
  const revision = { ...rec.revision };
  const inputs = { ...rec.inputs, toolchain: { ...rec.inputs.toolchain }, platform: { ...rec.inputs.platform } };
  if (differs.tracked_content) revision.tracked_diff_digest = CHANGED;
  if (differs.untracked_content) revision.untracked_digest = CHANGED;
  if (differs.lockfiles) inputs.dependency_digest = CHANGED;
  if (differs.toolchain) inputs.toolchain.binaries_digest = CHANGED;
  if (differs.environment) inputs.environment_digest = CHANGED;
  if (differs.platform) inputs.platform = { os: "other", arch: "other" };
  return { repo: rec.repo, revision, command: rec.command, inputs, unverifiable_inputs: false, flags: [], root: "/repo" };
}

/** Compact, value-free description of a scenario for failure messages. */
function describeScenario(s: Scenario): string {
  const { ctx: _c, record, ...flags } = s;
  void _c;
  return JSON.stringify({ ...flags, status: record.result.status, hint: record.eligibility_hint, analyzer: record.analyzer_version, cov: record.coverage });
}

/**
 * Independent statement of "reuse is allowed". Written as one flat list of conditions, not as
 * the ordered rules, so a bug in the engine's ordering or short-circuiting shows up.
 */
function oracleAllows(s: Scenario): boolean {
  const cov = s.record.coverage as unknown as Record<string, string>;
  const coverageOk = s.required.every((c) => cov[c] === "exact" || cov[c] === "not_applicable" || (cov[c] === "absent" && s.allowAbsent.includes(c)));
  const inputsEqual = s.required.every((c) => !s.currentDiffers[c]);
  return s.policyOk
    && s.tier !== "V4"
    && !(s.tier === "V2" || s.tier === "V3") // local evidence never satisfies a ci-required tier
    && s.hermetic
    && !s.extraArgs
    && s.currentVerifiable
    && s.record.analyzer_version === EVIDENCE_ANALYZER_VERSION
    && s.record.result.status === "passed"
    && s.record.eligibility_hint === "needs_policy"
    && s.record.stable === true
    && coverageOk
    && !s.tampered
    && inputsEqual
    && (!s.hasPolicyDigest || s.policyDigestMatches)
    && s.ageHours >= 0 - 1 / 60 && s.ageHours <= s.maxAge
    && !s.flaky;
}

describe("decide: soundness property", () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    it(`seed ${seed}: 1000 random situations never over-approve, and the oracle and engine agree on valid_reusable`, () => {
      const r = rng(seed);
      let reusable = 0;
      for (let i = 0; i < 1000; i++) {
        const s = scenario(r);
        const d = decide(s.ctx);
        if (d.decision === "valid_reusable") {
          reusable++;
          expect(oracleAllows(s), `engine said valid_reusable but the oracle forbids it (seed ${seed}, case ${i}): ${describeScenario(s)}`).toBe(true);
        }
        // Both directions: if the oracle allows and nothing else is wrong, the engine must not be stricter in a way that hides a bug.
        if (oracleAllows(s)) expect(d.decision, `oracle allows but engine refused with ${d.reason} (seed ${seed}, case ${i}): ${describeScenario(s)}`).toBe("valid_reusable");
      }
      // The generator must actually produce reusable cases, or the property says nothing.
      expect(reusable).toBeGreaterThan(5);
    });
  }
});

describe("decide: single-input mutation property", () => {
  it("changing any one required input of a valid situation never leaves it valid_reusable", () => {
    const r = rng(42);
    let checked = 0;
    for (let i = 0; i < 4000 && checked < 300; i++) {
      const s = scenario(r);
      if (decide(s.ctx).decision !== "valid_reusable") continue;
      for (const cat of s.required.filter((c) => (COMPARABLE as readonly string[]).includes(c))) {
        const mutated = currentFor(s.record, { ...s.currentDiffers, [cat]: true });
        const d = decide({ ...s.ctx, current: { ...mutated, unverifiable_inputs: false } });
        expect(d.decision, `mutating ${cat} still gave ${d.decision}/${d.reason}`).not.toBe("valid_reusable");
        expect(d.first_differing).toBeDefined();
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });
});
