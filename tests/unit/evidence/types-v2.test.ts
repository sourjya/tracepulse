/**
 * Schema v2 type guard tests (TRP-95 task 2, ADR-006).
 *
 * v2 records add coverage, analyzer_version, stable, eligibility_hint and hint_reasons.
 * The guard must keep accepting v1 records unchanged and must reject malformed v2 ones.
 */

import { describe, it, expect } from "vitest";
import { isEvidenceRecord, EVIDENCE_SCHEMA_V2, COVERAGE_CATEGORIES } from "@/evidence/types.js";
import { EVIDENCE_ANALYZER_VERSION } from "@/constants/evidence.js";
import { makeRecord } from "./fixtures.js";

/** A v2 record built from the v1 fixture plus the new fields. */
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

describe("evidence schema v2 guard (TRP-95)", () => {
  it("v2 schema id and analyzer version are the agreed values", () => {
    expect(EVIDENCE_SCHEMA_V2).toBe("tracepulse.verification-evidence/2");
    expect(EVIDENCE_ANALYZER_VERSION).toBe(2);
    expect(COVERAGE_CATEGORIES).toHaveLength(12);
  });

  it("still accepts a v1 record unchanged", () => {
    expect(isEvidenceRecord(makeRecord())).toBe(true);
  });

  it("accepts a well-formed v2 record", () => {
    expect(isEvidenceRecord(makeV2())).toBe(true);
  });

  it("rejects v2 without coverage", () => {
    expect(isEvidenceRecord(makeV2({ coverage: undefined }))).toBe(false);
  });

  it("rejects v2 with an unknown coverage state", () => {
    const coverage = Object.fromEntries(COVERAGE_CATEGORIES.map((c) => [c, "exact"]));
    expect(isEvidenceRecord(makeV2({ coverage: { ...coverage, toolchain: "mostly" } }))).toBe(false);
  });

  it("rejects v2 with a missing coverage category", () => {
    const coverage = Object.fromEntries(COVERAGE_CATEGORIES.slice(1).map((c) => [c, "exact"]));
    expect(isEvidenceRecord(makeV2({ coverage }))).toBe(false);
  });

  it("rejects v2 with a bad hint, non-boolean stable, or non-integer analyzer_version", () => {
    expect(isEvidenceRecord(makeV2({ eligibility_hint: "eligible" }))).toBe(false);
    expect(isEvidenceRecord(makeV2({ stable: "yes" }))).toBe(false);
    expect(isEvidenceRecord(makeV2({ analyzer_version: 1.5 }))).toBe(false);
  });

  it("rejects v2 with a hint reason outside the fixed list", () => {
    expect(isEvidenceRecord(makeV2({ hint_reasons: ["/home/user/secret.txt"] }))).toBe(false);
  });

  it("rejects an unknown schema id", () => {
    expect(isEvidenceRecord(makeV2({ schema: "tracepulse.verification-evidence/3" }))).toBe(false);
  });
});
