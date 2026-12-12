/**
 * Handler tests for get_verification_evidence (TRP-97 task C1).
 *
 * The tool is read-only: it asks the decision engine and reports. These tests use fakes for
 * every collaborator so they can assert what the handler does NOT do: it must not fingerprint
 * when there is no usable policy, must not accept a working directory outside the project,
 * must fail closed when fingerprinting breaks, and must never echo paths or command text.
 */

import { describe, it, expect, vi } from "vitest";
import { handleGetVerificationEvidence, type VerificationEvidenceDeps } from "@/tools/get-verification-evidence.js";
import { createEvidenceIndex } from "@/evidence/index.js";
import { hashRecord } from "@/evidence/store.js";
import { parsePolicy } from "@/evidence/policy.js";
import type { PolicyLoadResult } from "@/evidence/policy-source.js";
import type { Fingerprint } from "@/evidence/fingerprint.js";
import { COVERAGE_CATEGORIES, EVIDENCE_SCHEMA_V2, type EvidenceRecord } from "@/evidence/types.js";
import { EVIDENCE_ANALYZER_VERSION } from "@/constants/evidence.js";
import { makeRecord } from "../evidence/fixtures.js";

const ROOT = "/work/project";
const NOW = Date.parse("2026-12-12T00:30:00.000Z");

const policy = (): PolicyLoadResult => {
  const r = parsePolicy(JSON.stringify({
    schema_version: "1.0",
    profiles: [{ id: "unit", tier: "V0", match: { argv_prefix: ["npx", "vitest", "run"] }, class: "hermetic", required_exact: ["tracked_content", "platform"], origin_required: "local", reuse: "off" }],
  }));
  if (!r.ok) throw new Error("fixture policy invalid");
  return { ok: true, policy: r.policy, digest: "9".repeat(64) };
};

/** A clean, reusable candidate for `npx vitest run`. */
function candidate(): EvidenceRecord {
  const base = makeRecord({ command: { ...makeRecord().command, argv: ["npx", "vitest", "run"] } });
  const { integrity: _i, ...rest } = base;
  void _i;
  const coverage = Object.fromEntries(COVERAGE_CATEGORIES.map((c) => [c, "exact"]));
  const unsigned = { ...rest, schema: EVIDENCE_SCHEMA_V2, coverage, analyzer_version: EVIDENCE_ANALYZER_VERSION, stable: true, eligibility_hint: "needs_policy", hint_reasons: [] } as Omit<EvidenceRecord, "integrity">;
  return { ...unsigned, integrity: { prev_record_hash: null, record_hash: hashRecord(unsigned, null), hmac: null } };
}

function currentFp(): Fingerprint {
  const r = makeRecord();
  return { repo: r.repo, revision: r.revision, command: { ...r.command, argv: ["npx", "vitest", "run"] }, inputs: r.inputs, unverifiable_inputs: false, flags: [], root: ROOT };
}

function deps(over: Partial<VerificationEvidenceDeps> = {}, records: EvidenceRecord[] = [candidate()]): VerificationEvidenceDeps & { fingerprint: ReturnType<typeof vi.fn> } {
  const index = createEvidenceIndex();
  for (const r of records) index.add(r);
  const fingerprint = vi.fn(async () => currentFp());
  return {
    projectRoot: ROOT, cwdBase: ROOT,
    fingerprint,
    loadPolicy: async () => policy(),
    openStore: () => ({ index: () => index }),
    now: () => NOW,
    log: () => {},
    // Fake filesystem: ROOT does not exist on disk, so paths resolve to themselves (TRP-100).
    realpath: (p: string) => p,
    ...over,
  } as VerificationEvidenceDeps & { fingerprint: ReturnType<typeof vi.fn> };
}

const body = async (d: VerificationEvidenceDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const res = await handleGetVerificationEvidence(args, d);
  return JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
};

describe("get_verification_evidence handler", () => {
  it("answers valid_reusable with may_reuse, the candidate and the policy, and says hints were not used", async () => {
    const b = await body(deps(), { command: "npx vitest run" });
    expect(b.decision).toBe("valid_reusable");
    expect(b.action).toBe("may_reuse");
    expect((b.policy as { profile_id: string }).profile_id).toBe("unit");
    expect((b.candidate as { execution_id: string }).execution_id).toBe("00000000-0000-4000-8000-000000000001");
    expect(b.hint_used).toBe(false);
    expect(typeof b.lookup_ms).toBe("number");
  });

  it("rejects a missing or empty command as an error result", async () => {
    for (const args of [{}, { command: "" }, { command: "   " }, { command: 5 }]) {
      const res = await handleGetVerificationEvidence(args as Record<string, unknown>, deps());
      expect(res.isError).toBe(true);
    }
  });

  it("rejects an over-long command", async () => {
    const res = await handleGetVerificationEvidence({ command: "x".repeat(5000) }, deps());
    expect(res.isError).toBe(true);
  });

  it("does not fingerprint when the policy cannot be used (no work done for a fresh_required)", async () => {
    const d = deps({ loadPolicy: async () => ({ ok: false, reason: "no_policy" }) });
    const b = await body(d, { command: "npx vitest run" });
    expect([b.decision, b.reason]).toEqual(["fresh_required", "no_policy"]);
    expect(d.fingerprint).not.toHaveBeenCalled();
  });

  it("a fingerprint failure fails closed: fresh_required / unverifiable_now, not an error", async () => {
    const d = deps({ fingerprint: async () => { throw new Error("git exploded"); } });
    const b = await body(d, { command: "npx vitest run" });
    expect([b.decision, b.reason, b.action]).toEqual(["fresh_required", "unverifiable_now", "run_fresh"]);
  });

  it("a policy loader failure fails closed", async () => {
    const d = deps({ loadPolicy: async () => { throw new Error("boom"); } });
    const b = await body(d, { command: "npx vitest run" });
    expect([b.decision, b.action]).toEqual(["fresh_required", "run_fresh"]);
  });

  it("a store failure fails closed", async () => {
    const d = deps({ openStore: () => { throw new Error("corrupt"); } });
    const b = await body(d, { command: "npx vitest run" });
    expect([b.decision, b.action]).toEqual(["fresh_required", "run_fresh"]);
  });

  it("impact_hint is accepted and never changes the answer", async () => {
    const plain = await body(deps(), { command: "npx vitest run" });
    const hinted = await body(deps(), { command: "npx vitest run", impact_hint: { paths: ["a/b.ts"], source: "code-intelligence" } });
    expect(hinted.decision).toBe(plain.decision);
    expect(hinted.reason).toBe(plain.reason);
    expect(hinted.hint_used).toBe(false);
  });

  it("a cwd outside the project is an error and nothing is fingerprinted", async () => {
    const d = deps();
    const res = await handleGetVerificationEvidence({ command: "npx vitest run", cwd: "../../etc" }, d);
    expect(res.isError).toBe(true);
    expect(d.fingerprint).not.toHaveBeenCalled();
    const abs = await handleGetVerificationEvidence({ command: "npx vitest run", cwd: "/etc" }, d);
    expect(abs.isError).toBe(true);
  });

  // TRP-100: containment was lexical. A symlink inside the project pointing outside passed the
  // check, and the fingerprint (which resolves real paths) then read the outside tree.
  it("BUG TRP-100: a cwd that resolves through a symlink to outside the project is refused", async () => {
    const d = deps({ realpath: (p: string) => (p === "/work/project/link" ? "/etc" : p) });
    const res = await handleGetVerificationEvidence({ command: "npx vitest run", cwd: "link" }, d);
    expect(res.isError).toBe(true);
    expect(d.fingerprint).not.toHaveBeenCalled();
  });

  it("BUG TRP-100: a symlinked project root is compared by its real path, so inside stays inside", async () => {
    const real = (p: string): string => p.replace("/work/project", "/data/real-project");
    const d = deps({ realpath: real });
    await body(d, { command: "npx vitest run", cwd: "packages/api" });
    expect(d.fingerprint).toHaveBeenCalled();
  });

  it("BUG TRP-100: a cwd that does not exist is refused (it cannot be resolved)", async () => {
    const d = deps({ realpath: (p: string) => { if (p.endsWith("missing")) throw new Error("ENOENT"); return p; } });
    const res = await handleGetVerificationEvidence({ command: "npx vitest run", cwd: "missing" }, d);
    expect(res.isError).toBe(true);
    expect(d.fingerprint).not.toHaveBeenCalled();
  });

  it("a cwd inside the project is accepted and resolved against the base", async () => {
    const d = deps();
    await body(d, { command: "npx vitest run", cwd: "packages/api" });
    expect(d.fingerprint).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/work/project/packages/api", command: "npx vitest run" }));
  });

  it("passes declared env and inherit_env to the fingerprint like run_and_watch does", async () => {
    const d = deps();
    await body(d, { command: "npx vitest run", env: { A: "1" }, inherit_env: true });
    expect(d.fingerprint).toHaveBeenCalledWith(expect.objectContaining({ declaredEnv: { A: "1" }, inheritEnv: true }));
  });

  it("the response holds no project path, command text or env value", async () => {
    const res = await handleGetVerificationEvidence({ command: "npx vitest run", env: { SECRET_TOKEN: "ghp_verysecretvalue123456" } }, deps());
    const text = (res.content[0] as { text: string }).text;
    expect(text).not.toContain(ROOT);
    expect(text).not.toContain("vitest");
    expect(text).not.toContain("ghp_verysecretvalue123456");
  });

  it("valid refs are echoed; malformed refs are dropped and flagged", async () => {
    const ok = await body(deps(), { command: "npx vitest run", refs: { task: "TRP-97", milestone: "TRP-100/M1" } });
    expect(ok.refs).toEqual({ task: "TRP-97", milestone: "TRP-100/M1" });
    const bad = await body(deps(), { command: "npx vitest run", refs: { task: "../../etc/passwd" } });
    expect(bad.refs).toBeUndefined();
    expect(bad.refs_ignored).toBe(true);
  });

  it("every response carries a closed-list reason", async () => {
    const b = await body(deps({ loadPolicy: async () => ({ ok: false, reason: "policy_unauthorized" }) }), { command: "npx vitest run" });
    expect(b.reason).toBe("policy_unauthorized");
  });
});
