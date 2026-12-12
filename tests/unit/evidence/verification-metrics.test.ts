/**
 * Sanitized verification metrics from shadow entries (TRP-97 task D2, design section 7).
 *
 * Pure rollup plus a per-decision event. Exported fields hold counts, durations, enums and
 * ids only. Wiring into the journal or an external consumer waits for the consumers'
 * interface (handoff), so these functions are the contract.
 */

import { describe, it, expect } from "vitest";
import { summarizeVerification, toDecisionEvent } from "@/evidence/verification-metrics.js";
import type { ShadowEntry } from "@/evidence/shadow.js";
import { EVIDENCE_SHADOW_SCHEMA } from "@/constants/evidence.js";

function entry(over: Partial<ShadowEntry> = {}): ShadowEntry {
  return {
    schema: EVIDENCE_SHADOW_SCHEMA, execution_id: "r", ts: "2026-12-12T01:00:00.000Z",
    decision: "valid_reusable", reason: "inputs_identical", profile_id: "unit", tier: "V0",
    candidate_id: "c", fresh_status: "passed", fresh_inputs_digest: "d".repeat(64), candidate_inputs_digest: "d".repeat(64),
    verdict: "agree", needless_refusal: false, lookup_ms: 5, potential_avoided_ms: 3000, ...over,
  };
}

describe("summarizeVerification", () => {
  it("an empty list gives zeros and null percentiles", () => {
    const s = summarizeVerification([]);
    expect(s.requests).toBe(0);
    expect(s.lookup_ms).toEqual({ p50: null, p95: null });
    expect(s.potential_avoided_ms).toBe(0);
    expect(s.actual_avoided_ms).toBe(0);
  });

  it("counts decisions, reasons and verdicts", () => {
    const s = summarizeVerification([
      entry(),
      entry({ decision: "invalidated", reason: "content_changed", potential_avoided_ms: 0 }),
      entry({ decision: "invalidated", reason: "content_changed", potential_avoided_ms: 0 }),
      entry({ decision: "fresh_required", reason: "no_policy", potential_avoided_ms: 0, candidate_id: null }),
      entry({ verdict: "outcome_miss" }),
      entry({ verdict: "validity_miss" }),
      entry({ decision: "fresh_required", reason: "capture_incomplete", needless_refusal: true, potential_avoided_ms: 0 }),
    ]);
    expect(s.requests).toBe(7);
    expect(s.by_decision).toMatchObject({ valid_reusable: 3, invalidated: 2, fresh_required: 2 });
    expect(s.by_reason.content_changed).toBe(2);
    expect(s.by_verdict).toMatchObject({ agree: 5, outcome_miss: 1, validity_miss: 1 });
    expect(s.false_reuse).toEqual({ validity_misses: 1, outcome_misses: 1 });
    expect(s.needless_refusals).toBe(1);
  });

  it("sums potential time saved only for reusable decisions, and actual saved is zero until reuse exists", () => {
    const s = summarizeVerification([entry({ potential_avoided_ms: 1000 }), entry({ potential_avoided_ms: 2500 }), entry({ decision: "missing", reason: "no_record", potential_avoided_ms: 0 })]);
    expect(s.potential_avoided_ms).toBe(3500);
    expect(s.actual_avoided_ms).toBe(0);
  });

  it("gives p50 and p95 of lookup time", () => {
    const entries = Array.from({ length: 100 }, (_, i) => entry({ lookup_ms: i + 1 }));
    const s = summarizeVerification(entries);
    expect(s.lookup_ms).toEqual({ p50: 50, p95: 95 });
  });

  it("holds no free text: only numbers and closed keys", () => {
    const text = JSON.stringify(summarizeVerification([entry()]));
    expect(text).not.toMatch(/[\\/]|vitest/);
  });
});

describe("toDecisionEvent", () => {
  it("builds the agreed verification.decision event from an entry, with no command text or ids of runs", () => {
    const ev = toDecisionEvent(entry());
    expect(ev).toEqual({
      type: "verification.decision", decision: "valid_reusable", reason: "inputs_identical",
      profile_id: "unit", tier: "V0", lookup_ms: 5, potential_avoided_ms: 3000, actual_avoided_ms: 0,
    });
  });
});
