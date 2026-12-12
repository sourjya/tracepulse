/**
 * Recorder shadow mode (TRP-97 task D1, design section 6, safety review G3).
 *
 * With TRACEPULSE_EVIDENCE_SHADOW=on the recorder computes the decision BEFORE the run, runs
 * the command exactly as before, then writes one shadow entry. It also writes the policy
 * digest and profile summary on the record (closing gap G3). Without the switch nothing
 * changes. A shadow failure must never touch the run or its result.
 */

import { describe, it, expect, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { withEvidence, type RecorderDeps } from "@/evidence/recorder.js";
import type { Fingerprint } from "@/evidence/fingerprint.js";
import type { UnsignedRecord } from "@/evidence/store.js";
import { createEvidenceIndex } from "@/evidence/index.js";
import { hashRecord } from "@/evidence/store.js";
import { parsePolicy } from "@/evidence/policy.js";
import type { PolicyLoadResult } from "@/evidence/policy-source.js";
import type { ShadowEntry } from "@/evidence/shadow.js";
import { COVERAGE_CATEGORIES, EVIDENCE_SCHEMA_V2, type EvidenceRecord } from "@/evidence/types.js";
import { EVIDENCE_ANALYZER_VERSION, EVIDENCE_SHADOW_ENV } from "@/constants/evidence.js";
import { makeRecord } from "./fixtures.js";

const PASS_BODY = {
  exit_code: 0, success: true, duration_ms: 42, total_events: 1, error_count: 0, errors: [],
  test_summary: "vitest: 3 tests passed", test_counts: { passed: 3, failed: 0, skipped: 0, warnings: 0, total: 3 },
  summary: "Command succeeded", raw_output: "ok",
};
const FAIL_BODY = { ...PASS_BODY, exit_code: 1, success: false, test_counts: { passed: 2, failed: 1, skipped: 0, warnings: 0, total: 3 } };
const POLICY_DIGEST = "9".repeat(64);
const result = (b: Record<string, unknown>): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(b) }] });

const policyOk = (): PolicyLoadResult => {
  const r = parsePolicy(JSON.stringify({
    schema_version: "1.0",
    profiles: [{ id: "unit", tier: "V0", match: { argv_prefix: ["npx", "vitest", "run"] }, class: "hermetic", required_exact: ["tracked_content", "platform"], origin_required: "local", reuse: "off" }],
  }));
  if (!r.ok) throw new Error("bad fixture");
  return { ok: true, policy: r.policy, digest: POLICY_DIGEST };
};

function fp(): Fingerprint {
  const r = makeRecord();
  return {
    repo: r.repo, revision: r.revision, command: { ...r.command, argv: ["npx", "vitest", "run"] }, inputs: { ...r.inputs, local_files: {} },
    unverifiable_inputs: false, flags: [], root: "/repo",
    observations: { untracked_unobserved: false, submodules: false, env_file_present: false },
  };
}

/** A reusable candidate record. */
function candidate(): EvidenceRecord {
  const base = makeRecord({ command: { ...makeRecord().command, argv: ["npx", "vitest", "run"] } });
  const { integrity: _i, ...rest } = base;
  void _i;
  const coverage = Object.fromEntries(COVERAGE_CATEGORIES.map((c) => [c, "exact"]));
  const u = { ...rest, schema: EVIDENCE_SCHEMA_V2, coverage, analyzer_version: EVIDENCE_ANALYZER_VERSION, stable: true, eligibility_hint: "needs_policy", hint_reasons: [] } as Omit<EvidenceRecord, "integrity">;
  return { ...u, integrity: { prev_record_hash: null, record_hash: hashRecord(u, null), hmac: null } };
}

interface Rig {
  deps: RecorderDeps;
  appended: UnsignedRecord[];
  shadow: ShadowEntry[];
  order: string[];
}

function rig(over: { env?: Record<string, string>; policy?: () => Promise<PolicyLoadResult>; withCandidate?: boolean; appendShadow?: (e: ShadowEntry) => void; noShadowDeps?: boolean } = {}): Rig {
  const appended: UnsignedRecord[] = [];
  const shadow: ShadowEntry[] = [];
  const order: string[] = [];
  const index = createEvidenceIndex();
  if (over.withCandidate !== false) index.add(candidate());
  let t = Date.parse("2026-12-12T00:30:00.000Z");
  const deps: RecorderDeps = {
    fingerprint: async () => fp(),
    contentDigest: async () => makeRecord().inputs.content_digest,
    openStore: () => ({ append: (r: UnsignedRecord) => { order.push("append"); appended.push(r); return { ...r, integrity: { prev_record_hash: null, record_hash: "h", hmac: null } }; } }),
    now: () => (t += 10),
    newId: () => "11111111-1111-4111-8111-111111111111",
    env: over.env ?? { [EVIDENCE_SHADOW_ENV]: "on" },
    projectRoot: "/repo",
    version: "9.9.9",
    sessionId: null,
    log: () => {},
    ...(over.noShadowDeps ? {} : {
      shadow: {
        loadPolicy: over.policy ?? (async () => { order.push("policy"); return policyOk(); }),
        index: () => index,
        appendShadow: over.appendShadow ?? ((e: ShadowEntry) => { order.push("shadow"); shadow.push(e); }),
      },
    }),
  };
  return { deps, appended, shadow, order };
}

async function run(r: Rig, body: Record<string, unknown> = PASS_BODY, handler?: () => Promise<CallToolResult>, args: Record<string, unknown> = { command: "npx vitest run" }): Promise<CallToolResult> {
  const h = handler ?? (async () => { r.order.push("run"); return result(body); });
  return withEvidence(h, r.deps)(args);
}

describe("recorder shadow mode", () => {
  it("is off without the switch: no policy load, no shadow entry, no policy fields on the record", async () => {
    const r = rig({ env: {} });
    await run(r);
    expect(r.shadow).toHaveLength(0);
    expect(r.order).toEqual(["run", "append"]);
    expect(r.appended[0].policy).toBeNull();
    expect(r.appended[0].policy_digest).toBeUndefined();
  });

  it("is off when the shadow deps are not wired", async () => {
    const r = rig({ noShadowDeps: true });
    await run(r);
    expect(r.shadow).toHaveLength(0);
  });

  it("decides BEFORE the run, then runs, then records, then writes the shadow entry", async () => {
    const r = rig();
    await run(r);
    expect(r.order).toEqual(["policy", "run", "append", "shadow"]);
  });

  it("the run still executes and its result is unchanged apart from execution_id, even for a reusable decision", async () => {
    const r = rig();
    const handler = vi.fn(async () => result(PASS_BODY));
    const res = await run(r, PASS_BODY, handler);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({ ...PASS_BODY, execution_id: "11111111-1111-4111-8111-111111111111" });
  });

  it("reusable decision and the same fresh result → one entry, verdict agree, potential time saved", async () => {
    const r = rig();
    await run(r);
    expect(r.shadow).toHaveLength(1);
    const e = r.shadow[0];
    expect([e.decision, e.reason, e.verdict, e.fresh_status]).toEqual(["valid_reusable", "inputs_identical", "agree", "passed"]);
    expect(e.execution_id).toBe("11111111-1111-4111-8111-111111111111");
    expect(e.candidate_id).toBe("00000000-0000-4000-8000-000000000001");
    expect(e.potential_avoided_ms).toBe(1000);
  });

  it("reusable decision but the fresh run failed → outcome_miss", async () => {
    const r = rig();
    await run(r, FAIL_BODY);
    expect(r.shadow[0].verdict).toBe("outcome_miss");
  });

  it("no candidate → missing / no_record, verdict agree", async () => {
    const r = rig({ withCandidate: false });
    await run(r);
    expect([r.shadow[0].decision, r.shadow[0].reason, r.shadow[0].verdict]).toEqual(["missing", "no_record", "agree"]);
  });

  it("no usable policy → fresh_required / no_policy and no policy fields on the record", async () => {
    const r = rig({ policy: async () => ({ ok: false, reason: "no_policy" }) });
    await run(r);
    expect([r.shadow[0].decision, r.shadow[0].reason]).toEqual(["fresh_required", "no_policy"]);
    expect(r.appended[0].policy).toBeNull();
    expect(r.appended[0].policy_digest ?? null).toBeNull();
  });

  it("writes the policy digest and the profile summary on the record when a policy applied (closes G3)", async () => {
    const r = rig();
    await run(r);
    expect(r.appended[0].policy_digest).toBe(POLICY_DIGEST);
    expect(r.appended[0].policy).toEqual({ profile_id: "unit", tier: "V0" });
  });

  it("a policy loaded but no profile for this command: digest recorded, profile summary not", async () => {
    const r = rig();
    const lint = fp();
    r.deps = { ...r.deps, fingerprint: async () => ({ ...lint, command: { ...lint.command, argv: ["npm", "run", "lint"] } }) };
    await run(r, PASS_BODY, undefined, { command: "npm run lint" });
    expect(r.appended[0].policy_digest).toBe(POLICY_DIGEST);
    expect(r.appended[0].policy).toBeNull();
  });

  it("a failing policy loader never affects the run or its record", async () => {
    const log = vi.fn();
    const r = rig({ policy: async () => { throw new Error("git exploded"); } });
    r.deps = { ...r.deps, log };
    const res = await run(r);
    expect(JSON.parse((res.content[0] as { text: string }).text).execution_id).toBe("11111111-1111-4111-8111-111111111111");
    expect(r.appended).toHaveLength(1);
    expect(r.shadow).toHaveLength(0);
    expect(log).toHaveBeenCalled();
  });

  it("a failing shadow write never affects the run or its record, and is logged once", async () => {
    const log = vi.fn();
    const r = rig({ appendShadow: () => { throw new Error("disk full"); } });
    r.deps = { ...r.deps, log };
    const wrapped = withEvidence(async () => result(PASS_BODY), r.deps);
    await wrapped({ command: "npx vitest run" });
    await wrapped({ command: "npx vitest run" });
    expect(r.appended).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("does nothing for a command run_and_watch rejects", async () => {
    const r = rig();
    await run(r, PASS_BODY, undefined, { command: "echo hi; rm -rf /" });
    expect(r.order).not.toContain("policy");
    expect(r.shadow).toHaveLength(0);
  });

  it("error results from the handler produce no shadow entry", async () => {
    const r = rig();
    await run(r, PASS_BODY, async () => ({ content: [{ type: "text", text: "not allowed" }], isError: true }));
    expect(r.shadow).toHaveLength(0);
  });
});
