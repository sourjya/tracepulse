/**
 * Fingerprint observations for the coverage manifest (TRP-95 task 4, design section 7).
 *
 * computeFingerprint must report the extra facts coverage needs: whether an untracked
 * file went unobserved (TRP-93), whether the repo has submodules, and whether any
 * gitignored `.env*` file exists. Kept in its own file so existing fingerprint tests
 * stay untouched.
 */

import { describe, it, expect } from "vitest";
import { computeFingerprint, type FingerprintDeps } from "@/evidence/fingerprint.js";

const ROOT = "/repo";

/** Minimal fake deps: git answers from a table, files from a map. */
function fakeDeps(opts: { untracked?: string; files?: Record<string, string>; unreadable?: string[] } = {}): FingerprintDeps {
  const git: Record<string, string> = {
    "rev-parse --show-toplevel": ROOT,
    "rev-parse --git-common-dir": `${ROOT}/.git`,
    "rev-parse HEAD": "a".repeat(40),
    "rev-parse HEAD^{tree}": "b".repeat(40),
    "diff HEAD --binary --no-color --no-ext-diff": "",
    "ls-files -o --exclude-standard -z": opts.untracked ?? "",
  };
  const files = opts.files ?? {};
  return {
    git: async (args) => {
      const v = git[args.join(" ")];
      return v === undefined ? null : Buffer.from(v);
    },
    readFile: (p) => (p in files && !(opts.unreadable ?? []).includes(p) ? Buffer.from(files[p]) : null),
    stat: (p) => (p in files ? { size: files[p].length, mtimeMs: 1 } : null),
    listDir: (d) => Object.keys(files).filter((p) => p.startsWith(`${d}/`) && !p.slice(d.length + 1).includes("/")).map((p) => p.slice(d.length + 1)),
    realpath: (p) => p,
    env: { PATH: "/usr/bin" },
    nodeVersion: "v22.0.0",
    platform: { os: "linux", arch: "x64" },
  };
}

const input = { cwd: ROOT, command: "npm test", declaredEnv: undefined, inheritEnv: false };

describe("computeFingerprint observations (TRP-95)", () => {
  it("clean repo: nothing unobserved, no submodules, no env files", async () => {
    const fp = await computeFingerprint(input, fakeDeps());
    expect(fp.observations).toEqual({ untracked_unobserved: false, submodules: false, env_file_present: false });
  });

  it("an unreadable untracked file is reported as unobserved", async () => {
    const files = { [`${ROOT}/a.ts`]: "x" };
    const fp = await computeFingerprint(input, fakeDeps({ untracked: "a.ts\0", files, unreadable: [`${ROOT}/a.ts`] }));
    expect(fp.observations?.untracked_unobserved).toBe(true);
  });

  it("a readable untracked file is not unobserved", async () => {
    const fp = await computeFingerprint(input, fakeDeps({ untracked: "a.ts\0", files: { [`${ROOT}/a.ts`]: "x" } }));
    expect(fp.observations?.untracked_unobserved).toBe(false);
  });

  it("a .gitmodules file means submodules", async () => {
    const fp = await computeFingerprint(input, fakeDeps({ files: { [`${ROOT}/.gitmodules`]: "[submodule]" } }));
    expect(fp.observations?.submodules).toBe(true);
  });

  it("a gitignored .env file is reported without reading its content", async () => {
    const fp = await computeFingerprint(input, fakeDeps({ files: { [`${ROOT}/.env`]: "TOKEN=abc" } }));
    expect(fp.observations?.env_file_present).toBe(true);
    expect(JSON.stringify(fp)).not.toContain("TOKEN=abc");
  });
});
