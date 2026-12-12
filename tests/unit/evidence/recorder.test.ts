/**
 * Tests for the run_and_watch evidence wrapper (TRP-92 D1; REQ-1, REQ-3 AC8, REQ-6 AC3).
 *
 * The wrapper must add exactly one field (`execution_id`) to JSON results, leave error
 * results untouched, and never let an evidence failure break or alter the tool call.
 */

import { describe, it, expect, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { withEvidence, type RecorderDeps } from "@/evidence/recorder.js";
import type { Fingerprint } from "@/evidence/fingerprint.js";
import type { UnsignedRecord } from "@/evidence/store.js";
import { makeRecord } from "./fixtures.js";

/** A run_and_watch-shaped JSON result. */
function jsonResult(body: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(body) }] };
}

const PASS_BODY = {
  exit_code: 0, success: true, duration_ms: 42, total_events: 1, error_count: 0, errors: [],
  test_summary: "vitest: 3 tests passed", test_counts: { passed: 3, failed: 0, skipped: 0, warnings: 0, total: 3 },
  summary: "Command succeeded in 42ms, 0 warnings", raw_output: "ok",
};

/** Fingerprint fixture built from the shared record fixture. */
function fp(overrides: Partial<Fingerprint> = {}): Fingerprint {
  const r = makeRecord();
  return {
    repo: r.repo, revision: r.revision, command: r.command, inputs: r.inputs,
    unverifiable_inputs: false, flags: [], root: "/repo", ...overrides,
  };
}

/** Fake deps capturing appended records. */
function deps(over: Partial<RecorderDeps> = {}): RecorderDeps & { appended: UnsignedRecord[] } {
  const appended: UnsignedRecord[] = [];
  let t = 1_000;
  return {
    appended,
    fingerprint: async () => fp(),
    contentDigest: async () => makeRecord().inputs.content_digest,
    openStore: () => ({ append: (r: UnsignedRecord) => { appended.push(r); return { ...r, integrity: { prev_record_hash: null, record_hash: "h", hmac: null } }; } }),
    now: () => (t += 10),
    newId: () => "11111111-1111-4111-8111-111111111111",
    env: {},
    projectRoot: "/repo",
    version: "9.9.9",
    sessionId: "sid-1",
    log: () => {},
    ...over,
  };
}

describe("withEvidence", () => {
  it("adds only execution_id to a JSON result", async () => {
    const d = deps();
    const wrapped = withEvidence(async () => jsonResult(PASS_BODY), d);
    const res = await wrapped({ command: "npx vitest run" });
    const body = JSON.parse((res.content[0] as { text: string }).text);
    expect(body).toEqual({ ...PASS_BODY, execution_id: "11111111-1111-4111-8111-111111111111" });
  });

  it("records one passed record with matching id and producer", async () => {
    const d = deps();
    await withEvidence(async () => jsonResult(PASS_BODY), d)({ command: "npx vitest run" });
    expect(d.appended).toHaveLength(1);
    const r = d.appended[0];
    expect(r.execution_id).toBe("11111111-1111-4111-8111-111111111111");
    expect(r.result.status).toBe("passed");
    expect(r.result.duration_ms).toBe(42);
    expect(r.producer).toEqual({ tool: "run_and_watch", tracepulse_version: "9.9.9", session_id: "sid-1" });
    expect(r.origin).toBe("local");
    expect(r.policy).toBeNull();
  });

  it("returns isError results unchanged and records nothing", async () => {
    const d = deps();
    const err: CallToolResult = { content: [{ type: "text", text: "not in allowlist" }], isError: true };
    const res = await withEvidence(async () => err, d)({ command: "rm -rf x" });
    expect(res).toBe(err);
    expect(d.appended).toHaveLength(0);
  });

  it("returns non-JSON text unchanged", async () => {
    const d = deps();
    const plain: CallToolResult = { content: [{ type: "text", text: "Failed to run command: ENOENT" }] };
    expect(await withEvidence(async () => plain, d)({ command: "x" })).toBe(plain);
    expect(d.appended).toHaveLength(0);
  });

  it("store failure → original result, no execution_id (an id must resolve to a record)", async () => {
    const log = vi.fn();
    const d = deps({ openStore: () => ({ append: () => { throw new Error("disk full"); } }), log });
    const res = await withEvidence(async () => jsonResult(PASS_BODY), d)({ command: "npx vitest run" });
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual(PASS_BODY);
    expect(log).toHaveBeenCalled();
  });

  it("writes to the project root's store even when the run's worktree is elsewhere", async () => {
    const openStore = vi.fn(deps().openStore);
    const d = deps({ fingerprint: async () => fp({ root: "/other-repo" }), openStore });
    await withEvidence(async () => jsonResult(PASS_BODY), d)({ command: "npx vitest run", cwd: "/other-repo" });
    expect(openStore).toHaveBeenCalledWith("/repo/.tracepulse/evidence/records.jsonl");
  });

  it("skips fingerprinting for commands run_and_watch will reject outright", async () => {
    const fingerprint = vi.fn(async () => fp());
    const d = deps({ fingerprint });
    const rejected: CallToolResult = { content: [{ type: "text", text: "metachar" }], isError: true };
    await withEvidence(async () => rejected, d)({ command: "npx vitest run; rm -rf /" });
    await withEvidence(async () => rejected, d)({});
    expect(fingerprint).not.toHaveBeenCalled();
  });

  it("fingerprint failure → record marked unverifiable", async () => {
    const d = deps({ fingerprint: async () => { throw new Error("git gone"); } });
    await withEvidence(async () => jsonResult(PASS_BODY), d)({ command: "npx vitest run" });
    expect(d.appended[0].unverifiable_inputs).toBe(true);
    expect(d.appended[0].inputs.inputs_digest).toBeNull();
  });

  it("flags inputs_mutated_during_run when content changes during the run", async () => {
    const d = deps({ contentDigest: async () => "9".repeat(64) });
    await withEvidence(async () => jsonResult(PASS_BODY), d)({ command: "npx vitest run" });
    expect(d.appended[0].external_state.flags).toContain("inputs_mutated_during_run");
  });

  it("TRACEPULSE_EVIDENCE=off → no record, no execution_id, no fingerprint", async () => {
    const fingerprint = vi.fn(async () => fp());
    const d = deps({ env: { TRACEPULSE_EVIDENCE: "off" }, fingerprint });
    const res = await withEvidence(async () => jsonResult(PASS_BODY), d)({ command: "npx vitest run" });
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual(PASS_BODY);
    expect(d.appended).toHaveLength(0);
    expect(fingerprint).not.toHaveBeenCalled();
  });

  it("derives failed / timed_out status from the result", async () => {
    const d = deps();
    const w = withEvidence(async (a: Record<string, unknown>) => jsonResult(a.command === "fail"
      ? { ...PASS_BODY, exit_code: 1, success: false }
      : { ...PASS_BODY, exit_code: null, success: false, summary: "Command timed out after 60s." }), d);
    await w({ command: "fail" });
    await w({ command: "slow" });
    expect(d.appended.map((r) => r.result.status)).toEqual(["failed", "timed_out"]);
  });

  it("copies error fingerprints, not messages", async () => {
    const d = deps();
    const body = { ...PASS_BODY, exit_code: 1, error_count: 1, errors: [{ fingerprint: "fp1", message: "secret-ish text" }] };
    await withEvidence(async () => jsonResult(body), d)({ command: "npx tsc --noEmit" });
    expect(d.appended[0].result.error_fingerprints).toEqual(["fp1"]);
    expect(JSON.stringify(d.appended[0])).not.toContain("secret-ish text");
  });

  it("passes cwd resolved against the project root to the fingerprint", async () => {
    const fingerprint = vi.fn(async () => fp());
    await withEvidence(async () => jsonResult(PASS_BODY), deps({ fingerprint }))({ command: "x", cwd: "packages/api" });
    expect(fingerprint).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/repo/packages/api" }));
  });
});
