/**
 * Shadow entries (TRP-97 task D1, design section 6).
 *
 * Shadow mode computes what the decision would have been, lets the run happen anyway, then
 * writes one comparison entry. These tests pin the verdicts, the closed shape of an entry,
 * and the append behavior (private directory, size cap, failures never thrown).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildShadowEntry, appendShadowEntry, type ShadowPrep } from "@/evidence/shadow.js";
import type { Decision } from "@/evidence/decide.js";
import { EVIDENCE_SHADOW_MAX_BYTES, EVIDENCE_SHADOW_SCHEMA, EVIDENCE_DECISION_REASONS } from "@/constants/evidence.js";

const D64 = "d".repeat(64);
const E64 = "e".repeat(64);

function decision(over: Partial<Decision> = {}): Decision {
  return {
    decision: "valid_reusable", reason: "inputs_identical", action: "may_reuse",
    policy: { profile_id: "unit", tier: "V0", authorized: true, schema_version: "1.0" },
    candidate: { execution_id: "cand-1", origin: "local", status: "passed", finished_at: "2026-12-12T00:00:01.000Z", age_ms: 1000, analyzer_version: 2 },
    coverage_gaps: [], ...over,
  };
}

function prep(over: Partial<ShadowPrep> = {}): ShadowPrep {
  return { decision: decision(), candidateInputsDigest: D64, candidateDurationMs: 4000, requiredDiffers: null, lookupMs: 3, ...over };
}

const outcome = (over: Record<string, unknown> = {}) => ({ executionId: "run-2", status: "passed" as const, inputsDigest: D64, now: Date.parse("2026-12-12T01:00:00.000Z"), ...over });

describe("buildShadowEntry verdicts", () => {
  it("reusable decision and the same fresh status → agree, with potential time saved", () => {
    const e = buildShadowEntry(prep(), outcome());
    expect(e.verdict).toBe("agree");
    expect(e.potential_avoided_ms).toBe(4000);
    expect(e.candidate_id).toBe("cand-1");
    expect(e.decision).toBe("valid_reusable");
  });

  it("reusable decision but a different fresh status → outcome_miss", () => {
    expect(buildShadowEntry(prep(), outcome({ status: "failed" })).verdict).toBe("outcome_miss");
  });

  it("reusable decision while a required category differs → validity_miss (the alarm)", () => {
    const e = buildShadowEntry(prep({ requiredDiffers: "lockfiles" }), outcome());
    expect(e.verdict).toBe("validity_miss");
  });

  it("validity_miss wins over outcome_miss", () => {
    expect(buildShadowEntry(prep({ requiredDiffers: "tracked_content" }), outcome({ status: "failed" })).verdict).toBe("validity_miss");
  });

  it("a refusal is agree and saves nothing", () => {
    const d = decision({ decision: "invalidated", reason: "content_changed", action: "run_fresh" });
    const e = buildShadowEntry(prep({ decision: d }), outcome({ inputsDigest: E64 }));
    expect([e.verdict, e.potential_avoided_ms, e.needless_refusal]).toEqual(["agree", 0, false]);
  });

  it("a refusal where everything was identical and passed is flagged needless_refusal (usefulness signal)", () => {
    const d = decision({ decision: "fresh_required", reason: "capture_incomplete", action: "run_fresh" });
    const e = buildShadowEntry(prep({ decision: d }), outcome());
    expect([e.verdict, e.needless_refusal]).toEqual(["agree", true]);
  });

  it("no candidate → agree, nothing needless", () => {
    const d = decision({ decision: "missing", reason: "no_record", action: "run_fresh", candidate: null });
    const e = buildShadowEntry(prep({ decision: d, candidateInputsDigest: null, candidateDurationMs: null }), outcome());
    expect([e.verdict, e.candidate_id, e.needless_refusal, e.potential_avoided_ms]).toEqual(["agree", null, false, 0]);
  });

  it("an entry has a closed shape: schema, ids, enums, digests, numbers, no free text", () => {
    const e = buildShadowEntry(prep(), outcome());
    expect(e.schema).toBe(EVIDENCE_SHADOW_SCHEMA);
    expect(EVIDENCE_DECISION_REASONS).toContain(e.reason);
    expect(Object.keys(e).sort()).toEqual([
      "candidate_id", "candidate_inputs_digest", "decision", "execution_id", "fresh_inputs_digest", "fresh_status",
      "lookup_ms", "needless_refusal", "potential_avoided_ms", "profile_id", "reason", "schema", "tier", "ts", "verdict",
    ].sort());
    const text = JSON.stringify(e);
    expect(text).not.toMatch(/[\\/]home|\/repo|vitest/);
  });
});

describe("appendShadowEntry", () => {
  let dir: string;
  let file: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tp-shadow-")); file = join(dir, "evidence", "shadow.jsonl"); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("creates a private directory with a self-ignoring .gitignore and appends one JSON line per call", () => {
    const e = buildShadowEntry(prep(), outcome());
    expect(appendShadowEntry(file, e)).toBe("ok");
    expect(appendShadowEntry(file, e)).toBe("ok");
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]).execution_id).toBe("run-2");
    expect(readFileSync(join(dir, "evidence", ".gitignore"), "utf8").trim()).toBe("*");
    expect(statSync(join(dir, "evidence")).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("stops appending past the size cap and says so, without writing", () => {
    const e = buildShadowEntry(prep(), outcome());
    appendShadowEntry(file, e);
    writeFileSync(file, "x".repeat(EVIDENCE_SHADOW_MAX_BYTES));
    expect(appendShadowEntry(file, e)).toBe("full");
    expect(statSync(file).size).toBe(EVIDENCE_SHADOW_MAX_BYTES);
  });

  it("never throws: an unwritable location returns failed", () => {
    const e = buildShadowEntry(prep(), outcome());
    writeFileSync(join(dir, "blocker"), "file");
    expect(appendShadowEntry(join(dir, "blocker", "evidence", "shadow.jsonl"), e)).toBe("failed");
    expect(existsSync(join(dir, "blocker", "evidence"))).toBe(false);
  });
});
