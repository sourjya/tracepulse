/**
 * Policy source authorization against a REAL git repo (TRP-97 task A3, design section 3).
 *
 * A policy only counts when it is the committed one: tracked, and byte-identical to HEAD.
 * Otherwise an agent could edit the policy and its own evidence in one change set to force
 * reuse. Each way a file can differ from HEAD is its own test.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPolicy } from "@/evidence/policy-source.js";
import { POLICY_FILE_REL, POLICY_MAX_BYTES } from "@/constants/evidence.js";

let dir: string;

/** Run git in the temp repo with a fixed identity. */
function git(...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
}

const VALID = JSON.stringify({
  schema_version: "1.0",
  profiles: [{ id: "unit-fast", tier: "V0", match: { argv_prefix: ["npm", "test"] }, class: "hermetic", required_exact: ["tracked_content"], origin_required: "local", reuse: "off" }],
});

/** Write the policy file (creating .tracepulse/). */
function writePolicy(text: string): void {
  mkdirSync(join(dir, ".tracepulse"), { recursive: true });
  writeFileSync(join(dir, POLICY_FILE_REL), text);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tp-policy-")));
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "x\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("loadPolicy (real git)", () => {
  it("no file → no_policy", async () => {
    expect(await loadPolicy(dir)).toEqual({ ok: false, reason: "no_policy" });
  });

  it("committed, unmodified, valid → ok with a digest", async () => {
    writePolicy(VALID);
    git("add", "-f", POLICY_FILE_REL);
    git("commit", "-q", "-m", "policy");
    const r = await loadPolicy(dir);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.policy.profiles[0].id).toBe("unit-fast");
      expect(r.digest).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("untracked → policy_unauthorized", async () => {
    writePolicy(VALID);
    expect(await loadPolicy(dir)).toEqual({ ok: false, reason: "policy_unauthorized" });
  });

  it("staged but not committed → policy_unauthorized", async () => {
    writePolicy(VALID);
    git("add", "-f", POLICY_FILE_REL);
    expect(await loadPolicy(dir)).toEqual({ ok: false, reason: "policy_unauthorized" });
  });

  it("committed then edited in the worktree → policy_unauthorized", async () => {
    writePolicy(VALID);
    git("add", "-f", POLICY_FILE_REL);
    git("commit", "-q", "-m", "policy");
    writePolicy(VALID.replace("unit-fast", "unit-edit"));
    expect(await loadPolicy(dir)).toEqual({ ok: false, reason: "policy_unauthorized" });
  });

  it("committed then edited and staged → policy_unauthorized", async () => {
    writePolicy(VALID);
    git("add", "-f", POLICY_FILE_REL);
    git("commit", "-q", "-m", "policy");
    writePolicy(VALID.replace("unit-fast", "unit-edit"));
    git("add", "-f", POLICY_FILE_REL);
    expect(await loadPolicy(dir)).toEqual({ ok: false, reason: "policy_unauthorized" });
  });

  it("committed but invalid → policy_invalid, reported before authorization", async () => {
    writePolicy("{not json");
    git("add", "-f", POLICY_FILE_REL);
    git("commit", "-q", "-m", "policy");
    expect(await loadPolicy(dir)).toEqual({ ok: false, reason: "policy_invalid", detail: "not_json" });
  });

  it("committed oversize file → policy_invalid too_large, without reading it all", async () => {
    writePolicy(JSON.stringify({ schema_version: "1.0", profiles: [], pad: "x".repeat(POLICY_MAX_BYTES) }));
    git("add", "-f", POLICY_FILE_REL);
    git("commit", "-q", "-m", "policy");
    expect(await loadPolicy(dir)).toEqual({ ok: false, reason: "policy_invalid", detail: "too_large" });
  });

  it("a symlinked policy file is never authorized", async () => {
    writeFileSync(join(dir, "real-policy.json"), VALID);
    git("add", "real-policy.json");
    mkdirSync(join(dir, ".tracepulse"), { recursive: true });
    symlinkSync(join(dir, "real-policy.json"), join(dir, POLICY_FILE_REL));
    git("add", "-f", POLICY_FILE_REL);
    git("commit", "-q", "-m", "link");
    expect(await loadPolicy(dir)).toEqual({ ok: false, reason: "policy_unauthorized" });
  });

  it("outside a git repository → policy_unauthorized", async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), "tp-policy-nogit-")));
    try {
      mkdirSync(join(plain, ".tracepulse"), { recursive: true });
      writeFileSync(join(plain, POLICY_FILE_REL), VALID);
      expect(await loadPolicy(plain)).toEqual({ ok: false, reason: "policy_unauthorized" });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("results never contain a path", async () => {
    writePolicy(VALID);
    expect(JSON.stringify(await loadPolicy(dir))).not.toContain(dir);
  });
});
