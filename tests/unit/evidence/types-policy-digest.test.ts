/**
 * Optional `policy_digest` on v2 records (TRP-97 task B1, design rule 16).
 *
 * Records written while a policy was loaded can carry the sha256 of that policy file, so a
 * later policy change is detectable. The field is optional (absent or null on records written
 * without a policy), so v2 stays v2 and old records stay valid.
 */

import { describe, it, expect } from "vitest";
import { isEvidenceRecord, EVIDENCE_SCHEMA_V2, COVERAGE_CATEGORIES } from "@/evidence/types.js";
import { EVIDENCE_ANALYZER_VERSION } from "@/constants/evidence.js";
import { makeRecord } from "./fixtures.js";

/** A well-formed v2 record plus optional overrides. */
function makeV2(overrides: Record<string, unknown> = {}): unknown {
  const coverage = Object.fromEntries(COVERAGE_CATEGORIES.map((c) => [c, "exact"]));
  return {
    ...makeRecord(),
    schema: EVIDENCE_SCHEMA_V2,
    coverage,
    analyzer_version: EVIDENCE_ANALYZER_VERSION,
    stable: true,
    eligibility_hint: "needs_policy",
    hint_reasons: [],
    ...overrides,
  };
}

describe("policy_digest on v2 records (TRP-97 B1)", () => {
  it("is optional: a v2 record without it is valid", () => {
    expect(isEvidenceRecord(makeV2())).toBe(true);
  });

  it("accepts null", () => {
    expect(isEvidenceRecord(makeV2({ policy_digest: null }))).toBe(true);
  });

  it("accepts a 64-char lowercase hex digest", () => {
    expect(isEvidenceRecord(makeV2({ policy_digest: "a".repeat(64) }))).toBe(true);
  });

  it.each([
    ["too short", "abc123"],
    ["uppercase", "A".repeat(64)],
    ["not hex", "z".repeat(64)],
    ["a path", "/home/user/.tracepulse/verification-policy.json"],
    ["a number", 7],
    ["an object", { a: 1 }],
  ])("rejects %s", (_name, value) => {
    expect(isEvidenceRecord(makeV2({ policy_digest: value }))).toBe(false);
  });
});
