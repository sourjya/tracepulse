/**
 * Decision engine tests (TRP-97 task B3, design section 4, ADR-007).
 *
 * One test per rule, in order, plus: rule order, closed reason codes, action mapping, and
 * "any exception becomes fresh_required". `valid_reusable` is only reachable when all 19
 * rules pass, so each failing rule gets its own negative test and one positive test proves
 * the happy path.
 */

import { describe, it, expect } from "vitest";
import { decide, verifyRecordHash, type DecideContext } from "@/evidence/decide.js";
import { createEvidenceIndex } from "@/evidence/index.js";
import { hashRecord } from "@/evidence/store.js";
import { parsePolicy, type VerificationPolicy } from "@/evidence/policy.js";
import type { PolicyLoadResult } from "@/evidence/policy-source.js";
import type { Fingerprint } from "@/evidence/fingerprint.js";
import { COVERAGE_CATEGORIES, EVIDENCE_SCHEMA_V2, type EvidenceRecord, type EvidenceCoverage } from "@/evidence/types.js";
import { EVIDENCE_ANALYZER_VERSION, EVIDENCE_DECISION_REASONS } from "@/constants/evidence.js";
import { makeRecord } from "./fixtures.js";

const NOW = Date.parse("2026-12-12T00:30:00.000Z"); // 29 min 59 s after the fixture's finish time
const POLICY_DIGEST = "9".repeat(64);

/** A policy with one V0 profile that matches `npx vitest run`. */
function policyDoc(over: Record<string, unknown> = {}, tier = "V0"): VerificationPolicy {
  const raw = {
    schema_version: "1.0",
    profiles: [{
      id: "unit-fast", tier, match: { argv_prefix: ["npx", "vitest", "run"] }, class: "hermetic",
      required_exact: ["tracked_content", "untracked_content", "lockfiles", "environment", "platform"],
      origin_required: "local", max_age_hours: 24, reuse: "off", ...over,
    }],
  };
  const r = parsePolicy(JSON.stringify(raw));
  if (!r.ok) throw new Error(`fixture policy invalid: ${r.detail}`);
  return r.policy;
}

const okPolicy = (over: Record<string, unknown> = {}, tier = "V0"): PolicyLoadResult => ({ ok: true, policy: policyDoc(over, tier), digest: POLICY_DIGEST });

/** Full coverage, as a clean run would record it, with the categories the default profile needs exact. */
function coverage(over: Partial<EvidenceCoverage> = {}): EvidenceCoverage {
  const base = Object.fromEntries(COVERAGE_CATEGORIES.map((c) => [c, "unobservable"])) as Record<string, string>;
  Object.assign(base, { tracked_content: "exact", untracked_content: "exact", lockfiles: "exact", environment: "exact", platform: "exact", toolchain: "metadata_only", secrets: "not_applicable" });
  return { ...base, ...over } as unknown as EvidenceCoverage;
}

/** A valid, signed v2 candidate record. */
function candidate(over: Record<string, unknown> = {}): EvidenceRecord {
  const base = makeRecord({ command: { ...makeRecord().command, argv: ["npx", "vitest", "run"] } });
  const { integrity: _i, ...rest } = base;
  void _i;
  const unsigned = {
    ...rest,
    schema: EVIDENCE_SCHEMA_V2,
    coverage: coverage(),
    analyzer_version: EVIDENCE_ANALYZER_VERSION,
    stable: true,
    eligibility_hint: "needs_policy",
    hint_reasons: [],
    ...over,
  } as Omit<EvidenceRecord, "integrity">;
  return { ...unsigned, integrity: { prev_record_hash: null, record_hash: hashRecord(unsigned, null), hmac: null } };
}

/** The current fingerprint, identical to the candidate's inputs by default. */
function current(over: Partial<Fingerprint> = {}): Fingerprint {
  const r = makeRecord();
  return {
    repo: r.repo, revision: r.revision, command: { ...r.command, argv: ["npx", "vitest", "run"] }, inputs: r.inputs,
    unverifiable_inputs: false, flags: [], root: "/repo", ...over,
  };
}

/** A context where every rule passes. */
function ctx(over: Partial<DecideContext> = {}, records: EvidenceRecord[] = [candidate()]): DecideContext {
  const index = createEvidenceIndex();
  for (const r of records) index.add(r);
  return { argv: ["npx", "vitest", "run"], policy: okPolicy(), current: current(), index, now: NOW, ...over };
}

describe("decide: happy path", () => {
  it("rule 19: all rules pass → valid_reusable, may_reuse, with candidate and policy", () => {
    const d = decide(ctx());
    expect(d.decision).toBe("valid_reusable");
    expect(d.reason).toBe("inputs_identical");
    expect(d.action).toBe("may_reuse");
    expect(d.policy).toEqual({ profile_id: "unit-fast", tier: "V0", authorized: true, schema_version: "1.0" });
    expect(d.candidate?.execution_id).toBe("00000000-0000-4000-8000-000000000001");
    expect(d.candidate?.status).toBe("passed");
    expect(d.first_differing).toBeUndefined();
  });
});

describe("decide: policy rules 1 to 4", () => {
  it("rule 1: no policy → fresh_required / no_policy", () => {
    const d = decide(ctx({ policy: { ok: false, reason: "no_policy" } }));
    expect([d.decision, d.reason, d.action, d.policy]).toEqual(["fresh_required", "no_policy", "run_fresh", null]);
  });

  it("rule 2: invalid policy → fresh_required / policy_invalid", () => {
    const d = decide(ctx({ policy: { ok: false, reason: "policy_invalid", detail: "schema" } }));
    expect([d.decision, d.reason]).toEqual(["fresh_required", "policy_invalid"]);
  });

  it("rule 3: unauthorized policy → fresh_required / policy_unauthorized", () => {
    const d = decide(ctx({ policy: { ok: false, reason: "policy_unauthorized" } }));
    expect([d.decision, d.reason]).toEqual(["fresh_required", "policy_unauthorized"]);
  });

  it("rule 4: no profile matches the command → fresh_required / no_profile", () => {
    const d = decide(ctx({ argv: ["npm", "run", "lint"] }));
    expect([d.decision, d.reason]).toEqual(["fresh_required", "no_profile"]);
  });

  it("rule 4: a named profile that does not exist → no_profile", () => {
    const d = decide(ctx({ profileId: "missing" }));
    expect([d.decision, d.reason]).toEqual(["fresh_required", "no_profile"]);
  });

  it("rule 4: a named profile that exists is used even when it would not match by prefix", () => {
    const d = decide(ctx({ profileId: "unit-fast", argv: ["npx", "vitest", "run"] }));
    expect(d.policy?.profile_id).toBe("unit-fast");
  });

  it("tier V4 never reuses → not_eligible / tier_never_reuses", () => {
    const d = decide(ctx({ policy: okPolicy({ origin_required: "ci" }, "V4") }));
    expect([d.decision, d.reason]).toEqual(["not_eligible", "tier_never_reuses"]);
  });
});

describe("decide: eligibility rules 5 and 6", () => {
  it("rule 5: class not hermetic → not_eligible / class_not_hermetic", () => {
    const d = decide(ctx({ policy: okPolicy({ class: "unknown" }) }));
    expect([d.decision, d.reason]).toEqual(["not_eligible", "class_not_hermetic"]);
  });

  it("rule 5: extra args beyond the prefix when filters are not allowed → filtered_scope", () => {
    const d = decide(ctx({ argv: ["npx", "vitest", "run", "-t", "login"] }));
    expect([d.decision, d.reason]).toEqual(["not_eligible", "filtered_scope"]);
  });

  it("rule 5: extra args are fine when the profile allows filters", () => {
    const pol = okPolicy({ match: { argv_prefix: ["npx", "vitest", "run"], allow_filters: true } });
    expect(decide(ctx({ argv: ["npx", "vitest", "run", "-t", "login"], policy: pol }, [candidate({ command: { ...candidate().command, argv: ["npx", "vitest", "run", "-t", "login"] } })])).reason).not.toBe("filtered_scope");
  });

  it("rule 6: current fingerprint could not be computed → fresh_required / unverifiable_now", () => {
    const d = decide(ctx({ current: null }));
    expect([d.decision, d.reason]).toEqual(["fresh_required", "unverifiable_now"]);
  });

  it("rule 6: current fingerprint is unverifiable → fresh_required / unverifiable_now", () => {
    const d = decide(ctx({ current: current({ unverifiable_inputs: true }) }));
    expect([d.decision, d.reason]).toEqual(["fresh_required", "unverifiable_now"]);
  });
});

describe("decide: candidate rules 7 to 14", () => {
  it("rule 7: no record for the key → missing / no_record", () => {
    const d = decide(ctx({}, []));
    expect([d.decision, d.reason, d.candidate]).toEqual(["missing", "no_record", null]);
  });

  it("rule 7: a record for a different command key is not a candidate", () => {
    const other = candidate({ command: { ...candidate().command, normalized_key: "someone-else" } });
    expect(decide(ctx({}, [other])).decision).toBe("missing");
  });

  it("rule 8: a v1 record → not_eligible / schema_v1", () => {
    const v1 = makeRecord({ command: { ...makeRecord().command, argv: ["npx", "vitest", "run"] } });
    const d = decide(ctx({}, [v1]));
    expect([d.decision, d.reason]).toEqual(["not_eligible", "schema_v1"]);
  });

  it("rule 9: unknown analyzer version → invalidated / analyzer_changed", () => {
    const d = decide(ctx({}, [candidate({ analyzer_version: 99 })]));
    expect([d.decision, d.reason]).toEqual(["invalidated", "analyzer_changed"]);
  });

  it("rule 10: local evidence where ci is required → fresh_required / origin_insufficient", () => {
    const d = decide(ctx({ policy: okPolicy({ tier: "V2", origin_required: "ci" }) }));
    expect([d.decision, d.reason]).toEqual(["fresh_required", "origin_insufficient"]);
  });

  it.each(["failed", "timed_out", "errored", "incomplete"] as const)("rule 11: candidate status %s → invalidated / last_not_passed", (status) => {
    const base = candidate();
    const d = decide(ctx({}, [candidate({ result: { ...base.result, status } })]));
    expect([d.decision, d.reason]).toEqual(["invalidated", "last_not_passed"]);
  });

  it("rule 12: hint not_eligible → not_eligible with the first hint reason", () => {
    const d = decide(ctx({}, [candidate({ eligibility_hint: "not_eligible", hint_reasons: ["secret_inputs"] })]));
    expect([d.decision, d.reason]).toEqual(["not_eligible", "secret_inputs"]);
  });

  it("rule 12: stable false → not_eligible / unstable", () => {
    const d = decide(ctx({}, [candidate({ stable: false })]));
    expect([d.decision, d.reason]).toEqual(["not_eligible", "unstable"]);
  });

  it("rule 13: a required category that is not exact → fresh_required / capture_incomplete with the gaps", () => {
    const d = decide(ctx({}, [candidate({ coverage: coverage({ lockfiles: "unobservable", environment: "metadata_only" }) })]));
    expect([d.decision, d.reason]).toEqual(["fresh_required", "capture_incomplete"]);
    expect(d.coverage_gaps).toEqual(["lockfiles", "environment"]);
  });

  it("rule 13: not_applicable satisfies a required category; absent needs allow_absent", () => {
    const naPolicy = okPolicy({ required_exact: ["tracked_content", "secrets"] });
    expect(decide(ctx({ policy: naPolicy }, [candidate()])).decision).toBe("valid_reusable");
    const absent = candidate({ coverage: coverage({ lockfiles: "absent" }) });
    expect(decide(ctx({}, [absent])).reason).toBe("capture_incomplete");
    const allowing = okPolicy({ allow_absent: ["lockfiles"] });
    expect(decide(ctx({ policy: allowing }, [absent])).decision).toBe("valid_reusable");
  });

  it("rule 14: a record whose hash does not verify → not_eligible / unverifiable_record", () => {
    const forged = candidate();
    const tampered = { ...forged, result: { ...forged.result, status: "passed" as const, duration_ms: 1 } };
    const d = decide(ctx({}, [tampered as EvidenceRecord]));
    expect([d.decision, d.reason]).toEqual(["not_eligible", "unverifiable_record"]);
  });
});

describe("decide: input comparison, rule 15", () => {
  const cases: Array<[string, (f: Fingerprint) => Fingerprint, string, string]> = [
    ["HEAD changed", (f) => ({ ...f, revision: { ...f.revision, head: "f".repeat(40) } }), "content_changed", "tracked_content"],
    ["tracked diff changed", (f) => ({ ...f, revision: { ...f.revision, tracked_diff_digest: "1".repeat(64) } }), "content_changed", "tracked_content"],
    ["untracked files changed", (f) => ({ ...f, revision: { ...f.revision, untracked_digest: "2".repeat(64) } }), "content_changed", "untracked_content"],
    ["lockfile changed", (f) => ({ ...f, inputs: { ...f.inputs, dependency_digest: "3".repeat(64) } }), "lockfile_changed", "lockfiles"],
    ["environment changed", (f) => ({ ...f, inputs: { ...f.inputs, environment_digest: "4".repeat(64) } }), "env_changed", "environment"],
    ["env file stat changed", (f) => ({ ...f, inputs: { ...f.inputs, local_files_digest: "a".repeat(64) } }), "env_changed", "environment"],
    ["platform changed", (f) => ({ ...f, inputs: { ...f.inputs, platform: { os: "darwin", arch: "arm64" } } }), "platform_changed", "platform"],
  ];

  it.each(cases)("%s → invalidated / %s", (_n, mutate, reason, first) => {
    const d = decide(ctx({ current: mutate(current()) }));
    expect([d.decision, d.reason, d.first_differing]).toEqual(["invalidated", reason, first]);
  });

  it("toolchain changes count only when the profile requires toolchain", () => {
    const changed = current({ inputs: { ...current().inputs, toolchain: { node: "v99", python: null, binaries_digest: "8".repeat(64) } } });
    expect(decide(ctx({ current: changed })).decision).toBe("valid_reusable");
    const pol = okPolicy({ required_exact: ["tracked_content", "toolchain"] });
    const exactTc = candidate({ coverage: coverage({ toolchain: "exact" }) });
    const d = decide(ctx({ current: changed, policy: pol }, [exactTc]));
    expect([d.decision, d.reason, d.first_differing]).toEqual(["invalidated", "toolchain_changed", "toolchain"]);
  });

  it("reports the first differing category in manifest order", () => {
    const f = current();
    const both = { ...f, revision: { ...f.revision, untracked_digest: "2".repeat(64) }, inputs: { ...f.inputs, dependency_digest: "3".repeat(64) } };
    expect(decide(ctx({ current: both })).first_differing).toBe("untracked_content");
  });

  it("a change in a category the policy does not require is not examined", () => {
    const pol = okPolicy({ required_exact: ["tracked_content"] });
    const f = current();
    const moved = { ...f, inputs: { ...f.inputs, dependency_digest: "3".repeat(64) } };
    expect(decide(ctx({ current: moved, policy: pol })).decision).toBe("valid_reusable");
  });
});

describe("decide: rules 16 to 18", () => {
  it("rule 16: policy digest differs from the one on the record → invalidated / policy_changed", () => {
    const d = decide(ctx({}, [candidate({ policy_digest: "a".repeat(64) })]));
    expect([d.decision, d.reason]).toEqual(["invalidated", "policy_changed"]);
  });

  it("rule 16: matching or absent policy digest is fine", () => {
    expect(decide(ctx({}, [candidate({ policy_digest: POLICY_DIGEST })])).decision).toBe("valid_reusable");
    expect(decide(ctx({}, [candidate({ policy_digest: null })])).decision).toBe("valid_reusable");
  });

  it("rule 17: older than max_age_hours → invalidated / expired", () => {
    const d = decide(ctx({ now: NOW + 25 * 3600_000 }));
    expect([d.decision, d.reason]).toEqual(["invalidated", "expired"]);
  });

  it("rule 17: exactly at the limit is still valid; one second past is expired", () => {
    const finished = Date.parse("2026-12-12T00:00:01.000Z");
    expect(decide(ctx({ now: finished + 24 * 3600_000 })).decision).toBe("valid_reusable");
    expect(decide(ctx({ now: finished + 24 * 3600_000 + 1000 })).reason).toBe("expired");
  });

  it("rule 17: max_age is capped at 168 hours even if the policy somehow says more", () => {
    const pol = okPolicy();
    if (pol.ok) (pol.policy.profiles[0] as { max_age_hours: number }).max_age_hours = 9999;
    const d = decide(ctx({ policy: pol, now: Date.parse("2026-12-12T00:00:01.000Z") + 169 * 3600_000 }));
    expect(d.reason).toBe("expired");
  });

  it("rule 17: a record finished in the future (clock moved back) → invalidated / clock_skew", () => {
    const d = decide(ctx({ now: Date.parse("2026-12-11T00:00:00.000Z") }));
    expect([d.decision, d.reason]).toEqual(["invalidated", "clock_skew"]);
  });

  it("rule 18: same inputs with a pass and a fail on record → not_eligible / flaky", () => {
    const base = candidate();
    const failedEarlier = candidate({ execution_id: "00000000-0000-4000-8000-000000000002", result: { ...base.result, status: "failed" } });
    const d = decide(ctx({}, [failedEarlier, candidate()]));
    expect([d.decision, d.reason]).toEqual(["not_eligible", "flaky"]);
  });
});

describe("decide: invariants", () => {
  it("rule order: the earliest failing rule decides", () => {
    // Violates 1 (no policy) and 7 (no records) and 6 (no fingerprint): rule 1 wins.
    const d = decide(ctx({ policy: { ok: false, reason: "no_policy" }, current: null }, []));
    expect(d.reason).toBe("no_policy");
    // Rule 4 (no profile) beats rule 7 (no record).
    expect(decide(ctx({ argv: ["make"] }, [])).reason).toBe("no_profile");
    // Rule 9 beats rule 11.
    const base = candidate();
    expect(decide(ctx({}, [candidate({ analyzer_version: 99, result: { ...base.result, status: "failed" } })])).reason).toBe("analyzer_changed");
  });

  it("every reason code comes from the closed list; action matches the decision", () => {
    const contexts: DecideContext[] = [
      ctx(), ctx({ policy: { ok: false, reason: "no_policy" } }), ctx({}, []), ctx({ current: null }),
      ctx({ now: NOW + 99 * 3600_000 }), ctx({}, [candidate({ stable: false })]),
    ];
    for (const c of contexts) {
      const d = decide(c);
      expect(EVIDENCE_DECISION_REASONS).toContain(d.reason);
      expect(d.action).toBe(d.decision === "valid_reusable" ? "may_reuse" : "run_fresh");
    }
  });

  it("any exception inside decide becomes fresh_required / internal_error, never reusable", () => {
    const boom = ctx();
    const broken = { ...boom, index: { ...boom.index, lookup: () => { throw new Error("index exploded"); } } } as DecideContext;
    const d = decide(broken);
    expect([d.decision, d.reason, d.action]).toEqual(["fresh_required", "internal_error", "run_fresh"]);
  });

  it("output holds no path, command text or value", () => {
    const text = JSON.stringify(decide(ctx()));
    expect(text).not.toContain("/repo");
    expect(text).not.toContain("vitest");
  });

  it("verifyRecordHash accepts an untouched record and rejects an edited one", () => {
    const r = candidate();
    expect(verifyRecordHash(r)).toBe(true);
    expect(verifyRecordHash({ ...r, stable: false })).toBe(false);
  });
});
