/**
 * Security checkpoint: evidence records leak no paths, env values or secrets (TRP-92 E2).
 *
 * Builds a real record through the real fingerprint + store, with hostile inputs:
 * a secret in the parent env, a secret declared via `env`, a token pasted into argv,
 * and distinctive non-secret env values. Then scans the raw JSONL line.
 * This is a regression guard for REQ-5 AC5 and design §9.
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

let dir: string;

const PARENT_SECRET = "ghp_PARENTsecretVALUE0123456789abcdefABCD";
const DECLARED_SECRET = "declared-db-password-zzz";
const ARGV_TOKEN = "ghp_ARGVsecretVALUE0123456789abcdefABCDEF";
const PLAIN_MARKER = "plain-marker-value-qqq";

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tp-evidence-priv-")));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  writeFileSync(join(dir, "package-lock.json"), "{}\n");
  const g = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
  execFileSync("git", [...g, "add", "."], { cwd: dir });
  execFileSync("git", [...g, "commit", "-q", "-m", "init"], { cwd: dir });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("evidence record privacy", () => {
  it("contains no absolute paths, env values or secrets", async () => {
    const fpDeps = {
      ...createDefaultFingerprintDeps(),
      env: { PATH: "/usr/bin", HOME: homedir(), GITHUB_TOKEN: PARENT_SECRET, MY_SETTING: PLAIN_MARKER },
    };
    const file = join(dir, ".tracepulse", "evidence", "records.jsonl");
    const handler = async (): Promise<CallToolResult> => ({
      content: [{ type: "text", text: JSON.stringify({ exit_code: 0, success: true, duration_ms: 5, error_count: 0, errors: [], summary: "ok" }) }],
    });
    const wrapped = withEvidence(handler, {
      fingerprint: (i) => computeFingerprint(i, fpDeps),
      contentDigest: (c) => computeContentDigest(c, fpDeps),
      openStore: (p) => createEvidenceStore(p),
      now: Date.now,
      newId: () => "22222222-2222-4222-8222-222222222222",
      env: {},
      projectRoot: dir,
      version: "test",
      sessionId: null,
      log: () => {},
    });

    await wrapped({ command: `node script.js ${ARGV_TOKEN}`, cwd: dir, env: { DB_PASSWORD: DECLARED_SECRET } });

    const raw = readFileSync(file, "utf8");
    expect(raw.trim().split("\n")).toHaveLength(1);
    for (const forbidden of [dir, homedir(), "/usr/bin", PARENT_SECRET, DECLARED_SECRET, ARGV_TOKEN, PLAIN_MARKER]) {
      expect(raw).not.toContain(forbidden);
    }
    const rec = JSON.parse(raw);
    // Names are allowed (they are what lets a reviewer see why a record is not reusable).
    expect(rec.inputs.secret_env_names_present).toContain("GITHUB_TOKEN");
    expect(rec.command.declared_env_names).toEqual(["DB_PASSWORD"]);
    expect(rec.external_state.flags).toContain("secret_env_declared");
  });
});
