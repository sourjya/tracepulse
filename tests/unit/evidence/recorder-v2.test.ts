/**
 * Recorder writes schema v2 records (TRP-95 tasks 4 and 5, ADR-006).
 *
 * Adds coverage, analyzer_version, stable, eligibility_hint and hint_reasons to every
 * record, without changing what run_and_watch returns. Separate file so the existing
 * recorder tests stay untouched.
 */

import { describe, it, expect } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { withEvidence, type RecorderDeps } from "@/evidence/recorder.js";
import type { Fingerprint } from "@/evidence/fingerprint.js";
import type { UnsignedRecord } from "@/evidence/store.js";
import { EVIDENCE_SCHEMA_V2, isEvidenceRecord } from "@/evidence/types.js";
import { EVIDENCE_ANALYZER_VERSION } from "@/constants/evidence.js";
import { makeRecord } from "./fixtures.js";

const PASS_BODY = {
  exit_code: 0, success: true, duration_ms: 42, total_events: 1, error_count: 0, errors: [],
  test_summary: "vitest: 3 tests passed", test_counts: { passed: 3, failed: 0, skipped: 0, warnings: 0, total: 3 },
  summary: "Command succeeded in 42ms, 0 warnings", raw_output: "ok",
};
const FAIL_BODY = { ...PASS_BODY, exit_code: 1, success: false, test_counts: { passed: 2, failed: 1, skipped: 0, warnings: 0, total: 3 } };

/** run_and_watch-shaped JSON result. */
function jsonResult(body: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(body) }] };
}

/** Clean, fully observed fingerprint built from the shared fixture. */
function fp(overrides: Partial<Fingerprint> = {}): Fingerprint {
  const r = makeRecord();
  return {
    repo: r.repo, revision: r.revision, command: r.command,
    inputs: { ...r.inputs, local_files: {} },
    unverifiable_inputs: false, flags: [], root: "/repo",
    observations: { untracked_unobserved: false, submodules: false, env_file_present: false },
    ...overrides,
  };
}

/** Fake deps capturing appended records. `post` is the post-run content digest. */
function deps(over: Partial<RecorderDeps> = {}, post?: string | null): RecorderDeps & { appended: UnsignedRecord[] } {
  const appended: UnsignedRecord[] = [];
  let t = 1_000;
  return {
    appended,
    fingerprint: async () => fp(),
    contentDigest: async () => (post === undefined ? makeRecord().inputs.content_digest : post),
    openStore: () => ({ append: (r: UnsignedRecord) => { appended.push(r); return { ...r, integrity: { prev_record_hash: null, record_hash: "h", hmac: null } }; } }),
    now: () => (t += 10),
    newId: () => "11111111-1111-4111-8111-111111111111",
    env: {},
    projectRoot: "/repo",
    version: "9.9.9",
    sessionId: null,
    log: () => {},
    ...over,
  };
}

async function record(d: ReturnType<typeof deps>, body: Record<string, unknown> = PASS_BODY, args: Record<string, unknown> = { command: "npx vitest run" }): Promise<UnsignedRecord> {
  await withEvidence(async () => jsonResult(body), d)(args);
  return d.appended[0];
}

describe("recorder v2 fields (TRP-95)", () => {
  it("writes a v2 record that passes the guard once signed", async () => {
    const r = await record(deps());
    expect(r.schema).toBe(EVIDENCE_SCHEMA_V2);
    expect(r.analyzer_version).toBe(EVIDENCE_ANALYZER_VERSION);
    expect(isEvidenceRecord({ ...r, integrity: { prev_record_hash: null, record_hash: "h", hmac: null } })).toBe(true);
  });

  it("clean passing run: stable, needs_policy, no reasons, coverage present", async () => {
    const r = await record(deps());
    expect(r.stable).toBe(true);
    expect(r.eligibility_hint).toBe("needs_policy");
    expect(r.hint_reasons).toEqual([]);
    expect(r.coverage?.tracked_content).toBe("exact");
    expect(r.coverage?.toolchain).toBe("metadata_only");
  });

  it("stable is false when the post-run content digest differs", async () => {
    const r = await record(deps({}, "x".repeat(64)));
    expect(r.stable).toBe(false);
    expect(r.hint_reasons).toContain("unstable");
    expect(r.eligibility_hint).toBe("not_eligible");
  });

  it("stable is false when the pre-run content digest is missing", async () => {
    const r = await record(deps({ fingerprint: async () => fp({ inputs: { ...makeRecord().inputs, content_digest: null } }) }));
    expect(r.stable).toBe(false);
  });

  it("failed run is not_eligible with non_passing", async () => {
    const r = await record(deps(), FAIL_BODY);
    expect(r.hint_reasons).toContain("non_passing");
    expect(r.eligibility_hint).toBe("not_eligible");
  });

  it("an unobserved untracked file makes coverage unobservable and the hint not_eligible", async () => {
    const d = deps({ fingerprint: async () => fp({ unverifiable_inputs: true, observations: { untracked_unobserved: true, submodules: false, env_file_present: false } }) });
    const r = await record(d);
    expect(r.coverage?.untracked_content).toBe("unobservable");
    expect(r.hint_reasons).toContain("unverifiable");
  });

  it("submodules and env files disqualify", async () => {
    const d = deps({ fingerprint: async () => fp({ observations: { untracked_unobserved: false, submodules: true, env_file_present: true } }) });
    const r = await record(d);
    expect(r.hint_reasons).toEqual(expect.arrayContaining(["submodules", "env_file_metadata_only"]));
  });

  it("large untracked flag disqualifies", async () => {
    const r = await record(deps({ fingerprint: async () => fp({ flags: ["large_untracked"] }) }));
    expect(r.coverage?.untracked_content).toBe("metadata_only");
    expect(r.hint_reasons).toContain("untracked_metadata_only");
  });

  it("declared secrets and inherit_env disqualify", async () => {
    const r1 = await record(deps({ fingerprint: async () => fp({ flags: ["secret_env_declared"] }) }));
    expect(r1.hint_reasons).toContain("secret_inputs");
    expect(r1.coverage?.secrets).toBe("unobservable");
    const r2 = await record(deps({ fingerprint: async () => fp({ flags: ["inherit_env"] }) }), PASS_BODY, { command: "npx vitest run", inherit_env: true });
    expect(r2.hint_reasons).toContain("inherit_env");
  });

  it("a fingerprint without observations is treated conservatively", async () => {
    const r = await record(deps({ fingerprint: async () => ({ ...fp(), observations: undefined }) }));
    expect(r.coverage?.untracked_content).toBe("unobservable");
    expect(r.eligibility_hint).toBe("not_eligible");
  });

  it("the result the agent sees is unchanged apart from execution_id", async () => {
    const d = deps();
    const res = await withEvidence(async () => jsonResult(PASS_BODY), d)({ command: "npx vitest run" });
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({ ...PASS_BODY, execution_id: "11111111-1111-4111-8111-111111111111" });
  });

  it("hint reasons and coverage hold no path or value (privacy)", async () => {
    const r = await record(deps({ fingerprint: async () => fp({ flags: ["secret_env_declared"], observations: { untracked_unobserved: true, submodules: true, env_file_present: true } }) }));
    const text = JSON.stringify({ c: r.coverage, h: r.hint_reasons, hint: r.eligibility_hint });
    expect(text).not.toMatch(/[\\/]/);
  });
});
