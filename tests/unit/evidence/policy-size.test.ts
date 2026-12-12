/**
 * Policy size limit contract (TRP-97, requested by the policy layer on KRL-57).
 *
 * Contract: the limit is POLICY_MAX_BYTES = 65,536 UTF-8 bytes of the file. A file of exactly
 * 65,536 bytes is accepted; 65,537 bytes is rejected as `too_large`. Bytes are counted, not
 * characters. Published as boundary fixtures so other implementations can match it.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parsePolicy } from "@/evidence/policy.js";
import { loadPolicy, type PolicySourceDeps } from "@/evidence/policy-source.js";
import { POLICY_MAX_BYTES } from "@/constants/evidence.js";

const DIR = join(process.cwd(), "schemas", "fixtures", "verification-policy");
const BASE = JSON.stringify({
  schema_version: "1.0",
  profiles: [{ id: "p", tier: "V0", match: { argv_prefix: ["npm", "test"] }, class: "hermetic", required_exact: ["tracked_content"], origin_required: "local", reuse: "off" }],
});

/** Pad a valid policy with trailing spaces to exactly `bytes` bytes. */
function padded(bytes: number): string {
  return BASE + " ".repeat(bytes - Buffer.byteLength(BASE));
}

describe("policy size boundary", () => {
  it("the limit is 65,536 bytes", () => {
    expect(POLICY_MAX_BYTES).toBe(65_536);
  });

  it("published boundary fixtures have exactly 65,536 and 65,537 bytes and the right verdicts", () => {
    const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8")) as { fixtures: Array<{ file: string; valid: boolean }> };
    const exact = manifest.fixtures.find((f) => f.file === "valid-size-limit-exact.json");
    const over = manifest.fixtures.find((f) => f.file === "invalid-size-limit-plus-one.json");
    expect(exact?.valid).toBe(true);
    expect(over?.valid).toBe(false);
    expect(statSync(join(DIR, "valid-size-limit-exact.json")).size).toBe(65_536);
    expect(statSync(join(DIR, "invalid-size-limit-plus-one.json")).size).toBe(65_537);
  });

  it("parsePolicy accepts 65,536 bytes and rejects 65,537 with too_large", () => {
    expect(parsePolicy(padded(65_536)).ok).toBe(true);
    const r = parsePolicy(padded(65_537));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.detail).toBe("too_large");
  });

  it("counts bytes, not characters: 32,769 two-byte characters is 65,538 bytes and is rejected", () => {
    const text = `{"schema_version":"1.0","profiles":[],"x":"${"é".repeat(32_769)}"}`;
    expect(text.length).toBeLessThan(POLICY_MAX_BYTES);
    expect(Buffer.byteLength(text)).toBeGreaterThan(POLICY_MAX_BYTES);
    const r = parsePolicy(text);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.detail).toBe("too_large");
  });

  it("loadPolicy applies the same boundary to the file bytes", async () => {
    const make = (n: number): PolicySourceDeps => {
      const bytes = Buffer.from(padded(n));
      return {
        kind: () => "file",
        readCapped: (_p, max) => bytes.subarray(0, Math.min(bytes.length, max)),
        git: async () => bytes,
      };
    };
    expect((await loadPolicy("/x", make(65_536))).ok).toBe(true);
    expect(await loadPolicy("/x", make(65_537))).toEqual({ ok: false, reason: "policy_invalid", detail: "too_large" });
  });
});
