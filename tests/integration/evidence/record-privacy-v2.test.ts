/**
 * Security checkpoint for schema v2 fields (TRP-95 task 9, ADR-006 security notes).
 *
 * The coverage manifest, `stable`, `analyzer_version`, `eligibility_hint` and
 * `hint_reasons` must hold only states, booleans, an integer and fixed reason codes.
 * Builds a real record through the real fingerprint and store with hostile inputs, then
 * checks those fields against a strict allow-list and scans the raw line for leaks.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { withEvidence } from "@/evidence/recorder.js";
import { computeFingerprint, computeContentDigest, createDefaultFingerprintDeps } from "@/evidence/fingerprint.js";
import { createEvidenceStore } from "@/evidence/store.js";
import { COVERAGE_CATEGORIES, COVERAGE_STATES, isEvidenceRecord } from "@/evidence/types.js";
import { EVIDENCE_HINT_REASONS } from "@/constants/evidence.js";

let dir: string;

const SECRET = "declared-db-password-zzz";
const ENV_FILE_VALUE = "ENVFILE_VALUE_qqq123";
const UNTRACKED_NAME = "very-distinct-untracked-name.ts";

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tp-evidence-priv2-")));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  writeFileSync(join(dir, ".gitignore"), ".env.test\n");
  writeFileSync(join(dir, "package-lock.json"), "{}\n");
  const g = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
  execFileSync("git", [...g, "add", "."], { cwd: dir });
  execFileSync("git", [...g, "commit", "-q", "-m", "init"], { cwd: dir });
  writeFileSync(join(dir, ".env.test"), `KEY=${ENV_FILE_VALUE}\n`);
  writeFileSync(join(dir, UNTRACKED_NAME), "x\n");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("evidence v2 fields privacy (TRP-95)", () => {
  it("coverage, hint and reasons contain only allow-listed values; the line leaks nothing", async () => {
    const fpDeps = { ...createDefaultFingerprintDeps(), env: { PATH: "/usr/bin", HOME: homedir() } };
    const file = join(dir, ".tracepulse", "evidence", "records.jsonl");
    const handler = async (): Promise<CallToolResult> => ({
      content: [{ type: "text", text: JSON.stringify({ exit_code: 0, success: true, duration_ms: 5, error_count: 0, errors: [], summary: "ok" }) }],
    });
    const wrapped = withEvidence(handler, {
      fingerprint: (i) => computeFingerprint(i, fpDeps),
      contentDigest: (c) => computeContentDigest(c, fpDeps),
      openStore: (p) => createEvidenceStore(p),
      now: Date.now,
      newId: () => "33333333-3333-4333-8333-333333333333",
      env: {},
      projectRoot: dir,
      version: "test",
      sessionId: null,
      log: () => {},
    });

    await wrapped({ command: "node script.js", cwd: dir, env: { DB_PASSWORD: SECRET } });

    const raw = readFileSync(file, "utf8");
    const rec = JSON.parse(raw);
    expect(isEvidenceRecord(rec)).toBe(true);

    // Strict allow-lists for the new fields.
    expect(Object.keys(rec.coverage).sort()).toEqual([...COVERAGE_CATEGORIES].sort());
    for (const v of Object.values(rec.coverage)) expect(COVERAGE_STATES).toContain(v);
    expect(typeof rec.stable).toBe("boolean");
    expect(Number.isInteger(rec.analyzer_version)).toBe(true);
    expect(["not_eligible", "needs_policy"]).toContain(rec.eligibility_hint);
    for (const r of rec.hint_reasons) expect(EVIDENCE_HINT_REASONS).toContain(r);

    // The hostile inputs show up as reasons, never as values.
    expect(rec.hint_reasons).toEqual(expect.arrayContaining(["secret_inputs", "env_file_metadata_only"]));
    expect(rec.eligibility_hint).toBe("not_eligible");
    for (const forbidden of [dir, homedir(), SECRET, ENV_FILE_VALUE, UNTRACKED_NAME]) {
      expect(raw).not.toContain(forbidden);
    }
  });
});
