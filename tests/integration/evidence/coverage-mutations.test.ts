/**
 * Coverage mutation suite against a REAL git repo (TRP-95 task 6, safety review F1 to F9).
 *
 * The fingerprint digest has known blind spots (see
 * docs/research/verification-evidence-phase2-safety-review.md section 2). Each test here
 * either proves a change IS seen, or documents a change that is NOT seen by the digest and
 * proves the coverage manifest and eligibility hint flag it. If a blind spot is later
 * closed, its test fails on purpose so the coverage rule and the review get updated.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, chmodSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeFingerprint, createDefaultFingerprintDeps, type Fingerprint, type FingerprintDeps } from "@/evidence/fingerprint.js";
import { buildCoverageFacts } from "@/evidence/recorder.js";
import { computeCoverage, deriveHint } from "@/evidence/coverage.js";
import { EVIDENCE_LARGE_FILE_BYTES } from "@/constants/evidence.js";

let dir: string;

/** Run git in the temp repo with a fixed identity. */
function git(...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
}

const deps = (): FingerprintDeps => ({ ...createDefaultFingerprintDeps(), env: { PATH: "/usr/bin", NODE_ENV: "test" } });

const run = (extra: { declaredEnv?: Record<string, string>; inheritEnv?: boolean } = {}): Promise<Fingerprint> =>
  computeFingerprint({ cwd: dir, command: "npx vitest run", declaredEnv: extra.declaredEnv, inheritEnv: extra.inheritEnv ?? false }, deps());

/** Coverage and hint for a run that passed and was stable. */
function judge(fp: Fingerprint): { coverage: ReturnType<typeof computeCoverage>; hint: ReturnType<typeof deriveHint> } {
  const facts = buildCoverageFacts(fp, true, "passed");
  return { coverage: computeCoverage(facts), hint: deriveHint(facts) };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-cov-"));
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), "node_modules/\nignored.txt\n.env.test\nbig.bin\n");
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

describe("coverage mutations (real git)", () => {
  it("baseline: tracked, untracked, lockfiles and platform exact; hint needs_policy", async () => {
    const { coverage, hint } = judge(await run());
    expect(coverage.tracked_content).toBe("exact");
    expect(coverage.untracked_content).toBe("exact");
    expect(coverage.lockfiles).toBe("exact");
    expect(coverage.platform).toBe("exact");
    expect(coverage.toolchain === "metadata_only" || coverage.toolchain === "unobservable").toBe(true);
    expect(hint).toEqual({ eligibility_hint: "needs_policy", hint_reasons: [] });
  });

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)("TRP-93/F3: unreadable untracked file → unobservable, unverifiable, not_eligible", async () => {
    const p = join(dir, "locked.ts");
    writeFileSync(p, "secret");
    chmodSync(p, 0o000);
    try {
      const fp = await run();
      const { coverage, hint } = judge(fp);
      expect(fp.unverifiable_inputs).toBe(true);
      expect(coverage.untracked_content).toBe("unobservable");
      expect(hint.hint_reasons).toContain("unverifiable");
      expect(hint.eligibility_hint).toBe("not_eligible");
    } finally {
      chmodSync(p, 0o600);
    }
  });

  it("F1: untracked file over the size limit → metadata_only, not_eligible", async () => {
    writeFileSync(join(dir, "huge.bin"), Buffer.alloc(EVIDENCE_LARGE_FILE_BYTES + 1));
    const { coverage, hint } = judge(await run());
    expect(coverage.untracked_content).toBe("metadata_only");
    expect(hint.hint_reasons).toContain("untracked_metadata_only");
  });

  it("F1: same-size .env edit with restored mtime is NOT seen by the digest, and is flagged", async () => {
    const p = join(dir, ".env.test");
    // Pin mtime to a whole-second value before and after the edit: a Date built from a
    // fractional mtime can round differently, which made this test flaky on CI.
    const FIXED = 1_700_000_000;
    writeFileSync(p, "KEY=aaaa\n");
    utimesSync(p, FIXED, FIXED);
    const before = await run();
    writeFileSync(p, "KEY=bbbb\n");
    utimesSync(p, FIXED, FIXED);
    const after = await run();
    // Known blind spot: size and mtime match, so the digest is equal.
    expect(after.inputs.inputs_digest).toBe(before.inputs.inputs_digest);
    // The manifest is what keeps this from being trusted.
    const { coverage, hint } = judge(after);
    expect(coverage.environment).toBe("metadata_only");
    expect(hint.hint_reasons).toContain("env_file_metadata_only");
    expect(hint.eligibility_hint).toBe("not_eligible");
  });

  it("F2: editing a gitignored file is NOT seen by the digest, and the category is unobservable", async () => {
    writeFileSync(join(dir, "ignored.txt"), "one");
    const before = await run();
    writeFileSync(join(dir, "ignored.txt"), "two");
    const after = await run();
    expect(after.inputs.inputs_digest).toBe(before.inputs.inputs_digest);
    expect(judge(after).coverage.ignored_declared_inputs).toBe("unobservable");
  });

  it("F4: editing an installed package file (lockfile unchanged) is NOT seen, and flagged unobservable", async () => {
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    const before = await run();
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 2;\n");
    const after = await run();
    expect(after.inputs.inputs_digest).toBe(before.inputs.inputs_digest);
    expect(judge(after).coverage.installed_dependencies).toBe("unobservable");
  });

  it("F5: workspace links and built artifacts are always unobservable for now", async () => {
    const { coverage } = judge(await run());
    expect(coverage.workspace_links).toBe("unobservable");
    expect(coverage.built_artifacts).toBe("unobservable");
  });

  it("F6: a changed declared secret is NOT seen by the digest; hint is not_eligible", async () => {
    const before = await run({ declaredEnv: { API_TOKEN: "one-value-aaaaaaaa" } });
    const after = await run({ declaredEnv: { API_TOKEN: "two-value-bbbbbbbb" } });
    expect(after.inputs.inputs_digest).toBe(before.inputs.inputs_digest);
    const { coverage, hint } = judge(after);
    expect(coverage.secrets).toBe("unobservable");
    expect(hint.hint_reasons).toContain("secret_inputs");
    expect(hint.eligibility_hint).toBe("not_eligible");
  });

  it("inherit_env is not_eligible", async () => {
    const { hint } = judge(await run({ inheritEnv: true }));
    expect(hint.hint_reasons).toContain("inherit_env");
    expect(hint.eligibility_hint).toBe("not_eligible");
  });

  it("F9: a .gitmodules file → tracked_content unobservable, hint submodules", async () => {
    writeFileSync(join(dir, ".gitmodules"), '[submodule "x"]\n\tpath = x\n\turl = ../x\n');
    git("add", ".gitmodules");
    const { coverage, hint } = judge(await run());
    expect(coverage.tracked_content).toBe("unobservable");
    expect(hint.hint_reasons).toContain("submodules");
  });

  it("a changed tracked file IS seen (control)", async () => {
    const before = await run();
    writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
    expect((await run()).inputs.inputs_digest).not.toBe(before.inputs.inputs_digest);
  });
});
