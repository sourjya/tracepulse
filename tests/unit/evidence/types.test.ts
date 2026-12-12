/**
 * Tests for the evidence record type guard (TRP-92 A1).
 *
 * Records are read back from disk (untrusted), so the guard must reject malformed
 * lines before any later phase trusts them.
 */

import { describe, it, expect } from "vitest";
import { isEvidenceRecord, EVIDENCE_SCHEMA } from "@/evidence/types.js";
import { makeRecord } from "./fixtures.js";

describe("isEvidenceRecord", () => {
  it("accepts a well-formed record", () => {
    expect(isEvidenceRecord(makeRecord())).toBe(true);
  });

  it("uses the v1 schema id", () => {
    expect(EVIDENCE_SCHEMA).toBe("tracepulse.verification-evidence/1");
  });

  it("rejects a missing execution_id", () => {
    const r = { ...makeRecord() } as Record<string, unknown>;
    delete r.execution_id;
    expect(isEvidenceRecord(r)).toBe(false);
  });

  it("rejects a wrong schema", () => {
    expect(isEvidenceRecord({ ...makeRecord(), schema: "other/1" })).toBe(false);
  });

  it("rejects an unknown status", () => {
    const r = makeRecord();
    expect(isEvidenceRecord({ ...r, result: { ...r.result, status: "great" } })).toBe(false);
  });

  it.each([null, undefined, 3, "x", []])("rejects %s", (v) => {
    expect(isEvidenceRecord(v)).toBe(false);
  });
});
