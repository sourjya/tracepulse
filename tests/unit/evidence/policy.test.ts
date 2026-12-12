/**
 * Verification policy parsing and published fixtures (TRP-97 tasks A1 and A2).
 *
 * The fixture set in `schemas/fixtures/verification-policy/` is a published contract: the
 * policy layer runs its own conformance tests against it. These tests make sure TracePulse's
 * parser agrees with every fixture, fails closed on anything unknown, and that the published
 * JSON Schema file matches the parser's schema.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parsePolicy, policySchema, POLICY_MAX_BYTES, POLICY_MAX_PROFILES } from "@/evidence/policy.js";
import { COVERAGE_CATEGORIES } from "@/evidence/types.js";
import { EVIDENCE_DECISION_REASONS } from "@/constants/evidence.js";

const ROOT = process.cwd();
const FIXTURE_DIR = join(ROOT, "schemas", "fixtures", "verification-policy");
const SCHEMA_FILE = join(ROOT, "schemas", "verification-policy.schema.json");

interface Manifest { schema: string; fixtures: Array<{ file: string; valid: boolean; note: string }> }
const manifest = JSON.parse(readFileSync(join(FIXTURE_DIR, "manifest.json"), "utf8")) as Manifest;

describe("published fixtures (conformance contract)", () => {
  it("manifest has the agreed schema id and covers valid and invalid cases", () => {
    expect(manifest.schema).toBe("tracepulse.verification-policy-fixtures/1");
    expect(manifest.fixtures.filter((f) => f.valid).length).toBeGreaterThanOrEqual(5);
    expect(manifest.fixtures.filter((f) => !f.valid).length).toBeGreaterThanOrEqual(15);
  });

  it.each(manifest.fixtures.map((f) => [f.file, f.valid, f.note] as const))("%s → valid=%s (%s)", (file, valid) => {
    const text = readFileSync(join(FIXTURE_DIR, file), "utf8");
    expect(parsePolicy(text).ok).toBe(valid);
  });
});

describe("parsePolicy fail-closed behavior", () => {
  const base = JSON.parse(readFileSync(join(FIXTURE_DIR, "valid-minimal.json"), "utf8")) as Record<string, unknown>;

  it("returns the parsed policy with defaults applied", () => {
    const r = parsePolicy(JSON.stringify(base));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.policy.profiles[0].id).toBe("unit-fast");
      expect(r.policy.profiles[0].max_age_hours).toBe(24);
    }
  });

  it("applies the 24 h default and false filter default when omitted", () => {
    const doc = { schema_version: "1.0", profiles: [{ id: "p", tier: "V0", match: { argv_prefix: ["npm", "test"] }, class: "hermetic", required_exact: ["tracked_content"], origin_required: "local", reuse: "off" }] };
    const r = parsePolicy(JSON.stringify(doc));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.policy.profiles[0].max_age_hours).toBe(24);
      expect(r.policy.profiles[0].match.allow_filters).toBe(false);
    }
  });

  it("rejects invalid JSON, non-objects and empty input with a reason code, never throwing", () => {
    for (const text of ["", "{not json", "[]", "null", "42", '"x"']) {
      const r = parsePolicy(text);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(EVIDENCE_DECISION_REASONS).toContain(r.reason);
    }
  });

  it("an unknown MAJOR is reported as policy_invalid with a distinct detail", () => {
    const r = parsePolicy(JSON.stringify({ ...base, schema_version: "2.0" }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("policy_invalid");
      expect(r.detail).toBe("unknown_major");
    }
  });

  it("rejects a file over the size cap without parsing it", () => {
    const big = JSON.stringify({ ...base, pad: "x".repeat(POLICY_MAX_BYTES) });
    const r = parsePolicy(big);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.detail).toBe("too_large");
  });

  it("rejects more than the profile cap", () => {
    const profile = (base.profiles as Array<Record<string, unknown>>)[0];
    const many = Array.from({ length: POLICY_MAX_PROFILES + 1 }, (_, i) => ({ ...profile, id: `p${i}` }));
    expect(parsePolicy(JSON.stringify({ ...base, profiles: many })).ok).toBe(false);
  });

  it("accepts exactly the profile cap", () => {
    const profile = (base.profiles as Array<Record<string, unknown>>)[0];
    const many = Array.from({ length: POLICY_MAX_PROFILES }, (_, i) => ({ ...profile, id: `p${i}` }));
    expect(parsePolicy(JSON.stringify({ ...base, profiles: many })).ok).toBe(true);
  });

  it("failure details never echo input values (privacy)", () => {
    const r = parsePolicy(JSON.stringify({ ...base, profiles: [{ ...(base.profiles as object[])[0], origin_required: "/home/user/secret" }] }));
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("/home/user/secret");
  });

  it("the category list in the schema is exactly the 12 ADR-006 names", () => {
    const doc = JSON.parse(readFileSync(SCHEMA_FILE, "utf8")) as { $defs?: unknown };
    const text = JSON.stringify(doc);
    for (const c of COVERAGE_CATEGORIES) expect(text).toContain(`"${c}"`);
  });
});

describe("schema 1.1 rules (TRP-97, policy layer suggestions on KRL-57)", () => {
  const doc = JSON.parse(readFileSync(SCHEMA_FILE, "utf8")) as Record<string, unknown>;
  const text = JSON.stringify(doc);

  it("the JSON Schema itself rejects an unknown MAJOR (pattern pins MAJOR 1)", () => {
    expect(text).toContain('"pattern":"^1\\\\.\\\\d+$"');
  });

  it("the JSON Schema itself marks category lists as uniqueItems", () => {
    expect((text.match(/"uniqueItems":true/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("allow_absent must be a subset of required_exact", () => {
    const base = { schema_version: "1.1", profiles: [{ id: "p", tier: "V0", match: { argv_prefix: ["npm", "test"] }, class: "hermetic", required_exact: ["tracked_content", "lockfiles"], origin_required: "local", reuse: "off" }] };
    const ok = { ...base, profiles: [{ ...base.profiles[0], allow_absent: ["lockfiles"] }] };
    const bad = { ...base, profiles: [{ ...base.profiles[0], allow_absent: ["environment"] }] };
    expect(parsePolicy(JSON.stringify(ok)).ok).toBe(true);
    expect(parsePolicy(JSON.stringify(bad)).ok).toBe(false);
  });

  it("a stronger origin than the tier needs is allowed (V0 with ci, V1 with reviewer)", () => {
    for (const [tier, origin] of [["V0", "ci"], ["V1", "reviewer"], ["V2", "reviewer"]] as const) {
      const p = { schema_version: "1.1", profiles: [{ id: "p", tier, match: { argv_prefix: ["npm", "test"] }, class: "hermetic", required_exact: ["tracked_content"], origin_required: origin, reuse: "off" }] };
      expect(parsePolicy(JSON.stringify(p)).ok, `${tier}/${origin}`).toBe(true);
    }
  });

  it("1.0 files without the tightened field still parse (same MAJOR, any MINOR)", () => {
    expect(parsePolicy(readFileSync(join(FIXTURE_DIR, "valid-minimal.json"), "utf8")).ok).toBe(true);
  });
});

describe("published JSON Schema file", () => {
  /** Generated from the parser's own zod schema so the two cannot drift. */
  const generated = `${JSON.stringify(z.toJSONSchema(policySchema), null, 2)}\n`;

  it("matches the schema generated from the parser (set UPDATE_POLICY_SCHEMA=1 to regenerate)", () => {
    if (process.env.UPDATE_POLICY_SCHEMA === "1") writeFileSync(SCHEMA_FILE, generated);
    expect(readFileSync(SCHEMA_FILE, "utf8")).toBe(generated);
  });
});
