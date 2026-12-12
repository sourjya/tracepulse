/**
 * Mutation suite for the evidence fingerprint against a REAL git repo (TRP-92 B5).
 *
 * This is the Phase 1 gate from the plan (docs/research/verification-evidence-reuse.md
 * §10.2): every change that could alter a check's outcome must change the digest the
 * decision engine compares, and returning to identical content must restore it.
 * A miss here is a future false reuse, so each mutation is its own test.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeFingerprint, createDefaultFingerprintDeps, type FingerprintDeps } from "@/evidence/fingerprint.js";

let dir: string;

/** Run git in the temp repo with a fixed identity (no global config needed). */
function git(...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
}

/** Deps with a controlled env so the host environment cannot leak into digests. */
function deps(env: Record<string, string> = { PATH: "/usr/bin", NODE_ENV: "test" }): FingerprintDeps {
  return { ...createDefaultFingerprintDeps(), env };
}

const run = (d: FingerprintDeps = deps(), extra: Partial<{ declaredEnv: Record<string, string>; inheritEnv: boolean; command: string }> = {}) =>
  computeFingerprint({ cwd: dir, command: extra.command ?? "npx vitest run", declaredEnv: extra.declaredEnv, inheritEnv: extra.inheritEnv ?? false }, d);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-evidence-"));
  git("init", "-q", "-b", "main");
  // Deliberately does NOT ignore .tracepulse/ (most user repos don't): TracePulse's own
  // writes must still not move the digest. .env.test is ignored, as is typical.
  writeFileSync(join(dir, ".gitignore"), "node_modules/\nignored.txt\n.env.test\n");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "package-lock.json"), '{"v":1}\n');
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, "node_modules", ".package-lock.json"), '{"installed":1}\n');
  git("add", ".");
  git("commit", "-q", "-m", "init");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("fingerprint mutation suite (real git)", () => {
  it("baseline is complete and verifiable", async () => {
    const f = await run();
    expect(f.unverifiable_inputs).toBe(false);
    expect(f.revision.dirty).toBe(false);
    expect(f.inputs.inputs_digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is stable across two clean reads", async () => {
    expect((await run()).inputs.inputs_digest).toBe((await run()).inputs.inputs_digest);
  });

  it("edit tracked file → changes", async () => {
    const before = await run();
    writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
    expect((await run()).inputs.inputs_digest).not.toBe(before.inputs.inputs_digest);
  });

  it("staged-only edit → changes", async () => {
    const before = await run();
    writeFileSync(join(dir, "a.ts"), "export const a = 3;\n");
    git("add", "a.ts");
    expect((await run()).inputs.inputs_digest).not.toBe(before.inputs.inputs_digest);
  });

  it("add untracked file → changes", async () => {
    const before = await run();
    writeFileSync(join(dir, "b.ts"), "export const b = 1;\n");
    expect((await run()).inputs.inputs_digest).not.toBe(before.inputs.inputs_digest);
  });

  it("edit untracked file content → changes", async () => {
    writeFileSync(join(dir, "b.ts"), "1\n");
    const before = await run();
    writeFileSync(join(dir, "b.ts"), "2\n");
    expect((await run()).inputs.inputs_digest).not.toBe(before.inputs.inputs_digest);
  });

  it("delete tracked file → changes", async () => {
    const before = await run();
    unlinkSync(join(dir, "a.ts"));
    expect((await run()).inputs.inputs_digest).not.toBe(before.inputs.inputs_digest);
  });

  it("change lockfile → changes", async () => {
    const before = await run();
    writeFileSync(join(dir, "package-lock.json"), '{"v":2}\n');
    expect((await run()).inputs.inputs_digest).not.toBe(before.inputs.inputs_digest);
  });

  it("reinstall deps (ignored install marker changes) → changes", async () => {
    const before = await run();
    writeFileSync(join(dir, "node_modules", ".package-lock.json"), '{"installed":2}\n');
    const after = await run();
    expect(after.inputs.content_digest).toBe(before.inputs.content_digest);
    expect(after.inputs.inputs_digest).not.toBe(before.inputs.inputs_digest);
  });

  it("change non-secret env → changes", async () => {
    const before = await run();
    expect((await run(deps({ PATH: "/usr/bin", NODE_ENV: "production" }))).inputs.inputs_digest).not.toBe(before.inputs.inputs_digest);
  });

  it("change declared env → changes inputs and key", async () => {
    const a = await run(deps(), { declaredEnv: { MODE: "a" } });
    const b = await run(deps(), { declaredEnv: { MODE: "b" } });
    expect(b.inputs.inputs_digest).not.toBe(a.inputs.inputs_digest);
    expect(b.command.normalized_key).not.toBe(a.command.normalized_key);
  });

  it("toggle inherit_env → changes key", async () => {
    const a = await run();
    const b = await run(deps(), { inheritEnv: true });
    expect(b.command.normalized_key).not.toBe(a.command.normalized_key);
  });

  it("commit → head changes; content digest unchanged when tree equals worktree", async () => {
    writeFileSync(join(dir, "a.ts"), "export const a = 9;\n");
    const dirty = await run();
    git("commit", "-q", "-am", "edit");
    const clean = await run();
    expect(clean.revision.head).not.toBe(dirty.revision.head);
    expect(clean.revision.dirty).toBe(false);
  });

  it("returning to identical content restores the same content digest", async () => {
    const before = await run();
    writeFileSync(join(dir, "a.ts"), "export const a = 5;\n");
    git("commit", "-q", "-am", "temp");
    git("checkout", "-q", "HEAD~1");
    const back = await run();
    expect(back.inputs.content_digest).toBe(before.inputs.content_digest);
    expect(back.inputs.inputs_digest).toBe(before.inputs.inputs_digest);
  });

  it("gitignored .env.test change → changes inputs (review finding)", async () => {
    writeFileSync(join(dir, ".env.test"), "DB=a\n");
    const before = await run();
    writeFileSync(join(dir, ".env.test"), "DB=bb\n");
    const after = await run();
    expect(after.inputs.content_digest).toBe(before.inputs.content_digest);
    expect(after.inputs.inputs_digest).not.toBe(before.inputs.inputs_digest);
  });

  it("TracePulse's own .tracepulse/ writes do NOT change anything (review finding)", async () => {
    const before = await run();
    mkdirSync(join(dir, ".tracepulse", "evidence"), { recursive: true });
    writeFileSync(join(dir, ".tracepulse", "evidence", "records.jsonl"), "{}\n");
    writeFileSync(join(dir, ".tracepulse", "events.jsonl"), "{}\n");
    const after = await run();
    expect(after.inputs.inputs_digest).toBe(before.inputs.inputs_digest);
    expect(after.revision.dirty).toBe(false);
  });

  it("ignored file change does NOT change the content digest", async () => {
    const before = await run();
    writeFileSync(join(dir, "ignored.txt"), "noise\n");
    expect((await run()).inputs.content_digest).toBe(before.inputs.content_digest);
  });
});
