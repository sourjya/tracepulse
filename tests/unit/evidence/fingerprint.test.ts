/**
 * Unit tests for the evidence input fingerprint (TRP-92 B1–B4, REQ-3).
 *
 * All I/O goes through injected deps, so these tests use a fake git and an in-memory
 * file map. The real-git mutation suite lives in
 * tests/integration/evidence/fingerprint-mutations.test.ts (B5).
 */

import { describe, it, expect, vi } from "vitest";
import {
  computeRevision,
  computeDependencies,
  computeToolchain,
  computeEnvironment,
  computeLocalFiles,
  computeFingerprint,
  type FingerprintDeps,
} from "@/evidence/fingerprint.js";

const ROOT = "/repo";

/** Build fake deps: git answers from a table, files from a map. */
function fakeDeps(opts: {
  git?: Record<string, string | null>;
  files?: Record<string, string>;
  sizes?: Record<string, number>;
  env?: Record<string, string>;
} = {}): FingerprintDeps {
  const git = {
    "rev-parse --show-toplevel": ROOT,
    "rev-parse --git-common-dir": `${ROOT}/.git`,
    "rev-parse HEAD": "a".repeat(40),
    "rev-parse HEAD^{tree}": "b".repeat(40),
    "diff HEAD --binary --no-color --no-ext-diff": "",
    "ls-files -o --exclude-standard -z": "",
    ...(opts.git ?? {}),
  };
  const files = opts.files ?? {};
  return {
    git: async (args) => {
      const v = git[args.join(" ") as keyof typeof git];
      return v === undefined || v === null ? null : Buffer.from(v);
    },
    readFile: (p) => (p in files ? Buffer.from(files[p]) : null),
    stat: (p) => (p in files ? { size: opts.sizes?.[p] ?? files[p].length, mtimeMs: 1 } : null),
    listDir: (d) => {
      const names = Object.keys(files).filter((p) => p.startsWith(`${d}/`) && !p.slice(d.length + 1).includes("/")).map((p) => p.slice(d.length + 1));
      return names;
    },
    realpath: (p) => p,
    env: opts.env ?? { PATH: "/usr/bin", HOME: "/home/u" },
    nodeVersion: "v22.0.0",
    platform: { os: "linux", arch: "x64" },
  };
}

describe("computeRevision (B1)", () => {
  it("clean tree → dirty false with stable digests", async () => {
    const r = await computeRevision(ROOT, fakeDeps());
    expect(r.root).toBe(ROOT);
    expect(r.revision.dirty).toBe(false);
    expect(r.revision.head).toBe("a".repeat(40));
    expect(r.revision.tracked_diff_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(r.unverifiable).toBe(false);
  });

  it("tracked diff → dirty true and a different diff digest", async () => {
    const clean = await computeRevision(ROOT, fakeDeps());
    const dirty = await computeRevision(ROOT, fakeDeps({ git: { "diff HEAD --binary --no-color --no-ext-diff": "diff --git a/x b/x" } }));
    expect(dirty.revision.dirty).toBe(true);
    expect(dirty.revision.tracked_diff_digest).not.toBe(clean.revision.tracked_diff_digest);
  });

  it("untracked file content changes the untracked digest", async () => {
    const mk = (content: string) => fakeDeps({ git: { "ls-files -o --exclude-standard -z": "new.ts\0" }, files: { [`${ROOT}/new.ts`]: content } });
    const a = await computeRevision(ROOT, mk("one"));
    const b = await computeRevision(ROOT, mk("two"));
    expect(a.revision.dirty).toBe(true);
    expect(a.revision.untracked_digest).not.toBe(b.revision.untracked_digest);
  });

  // TRP-93: an unreadable untracked file used to hash to a fixed placeholder and stay "verifiable".
  it("TRP-93: an unreadable untracked file makes the revision unverifiable", async () => {
    const deps = fakeDeps({ git: { "ls-files -o --exclude-standard -z": "locked.ts\0" }, files: { [`${ROOT}/locked.ts`]: "secret" } });
    deps.readFile = () => null; // stat succeeds, read fails (e.g. permission denied)
    const r = await computeRevision(ROOT, deps);
    expect(r.unverifiable).toBe(true);
  });

  it("TRP-93: readable untracked files stay verifiable", async () => {
    const deps = fakeDeps({ git: { "ls-files -o --exclude-standard -z": "ok.ts\0" }, files: { [`${ROOT}/ok.ts`]: "fine" } });
    const r = await computeRevision(ROOT, deps);
    expect(r.unverifiable).toBe(false);
  });

  it("excludes TracePulse's own .tracepulse/ files from the untracked digest", async () => {
    const plain = fakeDeps({ git: { "ls-files -o --exclude-standard -z": "b.ts\0" }, files: { [`${ROOT}/b.ts`]: "1" } });
    const withTp = fakeDeps({
      git: { "ls-files -o --exclude-standard -z": "b.ts\0.tracepulse/evidence/records.jsonl\0.tracepulse/events.jsonl\0" },
      files: { [`${ROOT}/b.ts`]: "1", [`${ROOT}/.tracepulse/evidence/records.jsonl`]: "x", [`${ROOT}/.tracepulse/events.jsonl`]: "y" },
    });
    expect((await computeRevision(ROOT, withTp)).revision.untracked_digest)
      .toBe((await computeRevision(ROOT, plain)).revision.untracked_digest);
  });

  it("only .tracepulse/ untracked files → not dirty", async () => {
    const r = await computeRevision(ROOT, fakeDeps({
      git: { "ls-files -o --exclude-standard -z": ".tracepulse/evidence/records.jsonl\0" },
      files: { [`${ROOT}/.tracepulse/evidence/records.jsonl`]: "x" },
    }));
    expect(r.revision.dirty).toBe(false);
  });

  it("large untracked file hashes by size and sets the flag", async () => {
    const deps = fakeDeps({
      git: { "ls-files -o --exclude-standard -z": "big.bin\0" },
      files: { [`${ROOT}/big.bin`]: "x" },
      sizes: { [`${ROOT}/big.bin`]: 17 * 1024 * 1024 },
    });
    const r = await computeRevision(ROOT, deps);
    expect(r.large_untracked).toBe(true);
    expect(r.revision.untracked_digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("git failure → nulls and unverifiable", async () => {
    const r = await computeRevision(ROOT, fakeDeps({ git: { "rev-parse HEAD^{tree}": null } }));
    expect(r.revision.tree).toBeNull();
    expect(r.unverifiable).toBe(true);
  });

  it("outside a worktree → root null and unverifiable", async () => {
    const r = await computeRevision("/tmp/x", fakeDeps({ git: { "rev-parse --show-toplevel": null } }));
    expect(r.root).toBeNull();
    expect(r.unverifiable).toBe(true);
  });

  it("stores hashed ids, never raw paths", async () => {
    const r = await computeRevision(ROOT, fakeDeps());
    expect(r.repo.worktree_id).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(r.repo)).not.toContain(ROOT);
  });
});

describe("computeDependencies (B2)", () => {
  it("no lockfile → null digest", () => {
    const d = computeDependencies(ROOT, ROOT, fakeDeps());
    expect(d.dependency_digest).toBeNull();
    expect(d.lockfiles).toEqual({});
  });

  it("lockfile change → digest change", () => {
    const a = computeDependencies(ROOT, ROOT, fakeDeps({ files: { [`${ROOT}/package-lock.json`]: "v1" } }));
    const b = computeDependencies(ROOT, ROOT, fakeDeps({ files: { [`${ROOT}/package-lock.json`]: "v2" } }));
    expect(a.dependency_digest).not.toBeNull();
    expect(a.dependency_digest).not.toBe(b.dependency_digest);
    expect(Object.keys(a.lockfiles)).toEqual(["package-lock.json"]);
  });

  it("includes cwd-level lockfiles with repo-relative keys", () => {
    const d = computeDependencies(ROOT, `${ROOT}/pkg`, fakeDeps({ files: { [`${ROOT}/pkg/uv.lock`]: "x" } }));
    expect(Object.keys(d.lockfiles)).toEqual(["pkg/uv.lock"]);
  });

  it("does not duplicate when cwd is the root", () => {
    const d = computeDependencies(ROOT, ROOT, fakeDeps({ files: { [`${ROOT}/go.sum`]: "x" } }));
    expect(Object.keys(d.lockfiles)).toEqual(["go.sum"]);
  });
});

describe("computeToolchain + computeEnvironment (B3)", () => {
  it("reads python version from .venv/pyvenv.cfg", () => {
    const t = computeToolchain(ROOT, ROOT, fakeDeps({ files: { [`${ROOT}/.venv/pyvenv.cfg`]: "home = /usr\nversion = 3.12.7\n" } }));
    expect(t).toMatchObject({ node: "v22.0.0", python: "3.12.7" });
  });

  it("fingerprints the node binary the child would find on PATH", () => {
    const mk = (size: number) => fakeDeps({ env: { PATH: "/usr/bin" }, files: { "/usr/bin/node": "x" }, sizes: { "/usr/bin/node": size } });
    const a = computeToolchain(ROOT, ROOT, mk(10));
    const b = computeToolchain(ROOT, ROOT, mk(11));
    expect(a.binaries_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(a.binaries_digest).not.toBe(b.binaries_digest);
  });

  it("node_modules/.bin in cwd shadows PATH (as run_and_watch prepends it)", () => {
    const sys = fakeDeps({ env: { PATH: "/usr/bin" }, files: { "/usr/bin/node": "x" } });
    const local = fakeDeps({ env: { PATH: "/usr/bin" }, files: { "/usr/bin/node": "x", [`${ROOT}/node_modules/.bin/node`]: "yy" } });
    expect(computeToolchain(ROOT, ROOT, local).binaries_digest).not.toBe(computeToolchain(ROOT, ROOT, sys).binaries_digest);
  });

  it("no binaries found → binaries_digest still a stable digest (absence recorded)", () => {
    expect(computeToolchain(ROOT, ROOT, fakeDeps({ env: { PATH: "/nowhere" } })).binaries_digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("python null without a venv", () => {
    expect(computeToolchain(ROOT, ROOT, fakeDeps()).python).toBeNull();
  });

  it("ignores volatile vars", () => {
    const a = computeEnvironment(fakeDeps({ env: { PATH: "/b", PWD: "/x", KIROCREW_SESSION: "1" } }), undefined, false);
    const b = computeEnvironment(fakeDeps({ env: { PATH: "/b", PWD: "/y", KIROCREW_SESSION: "2" } }), undefined, false);
    expect(a.environment_digest).toBe(b.environment_digest);
  });

  it("non-secret var change → digest change", () => {
    const a = computeEnvironment(fakeDeps({ env: { NODE_ENV: "a" } }), undefined, false);
    const b = computeEnvironment(fakeDeps({ env: { NODE_ENV: "b" } }), undefined, false);
    expect(a.environment_digest).not.toBe(b.environment_digest);
  });

  it("lists secret names only; values never appear", () => {
    const e = computeEnvironment(fakeDeps({ env: { GITHUB_TOKEN: "ghp_supersecretvalue123", NODE_ENV: "x" } }), undefined, false);
    expect(e.secret_env_names_present).toEqual(["GITHUB_TOKEN"]);
    expect(JSON.stringify(e)).not.toContain("ghp_supersecretvalue123");
  });

  it("declared secret values are not hashed", () => {
    const a = computeEnvironment(fakeDeps({ env: {} }), { DB_PASSWORD: "one" }, false);
    const b = computeEnvironment(fakeDeps({ env: {} }), { DB_PASSWORD: "two" }, false);
    expect(a.environment_digest).toBe(b.environment_digest);
  });
});

describe("computeLocalFiles (review finding: ignored .env files)", () => {
  it("records .env* at root and cwd by size+mtime, never content", () => {
    const readFile = vi.fn((p: string) => (p.endsWith("package-lock.json") ? Buffer.from("x") : null));
    const deps = { ...fakeDeps({ files: { [`${ROOT}/.env.test`]: "DB=secretvalue", [`${ROOT}/pkg/.env`]: "A=1", [`${ROOT}/a.ts`]: "x" } }), readFile };
    const l = computeLocalFiles(ROOT, `${ROOT}/pkg`, deps);
    expect(Object.keys(l.local_files).sort()).toEqual([".env.test", "pkg/.env"]);
    expect(JSON.stringify(l)).not.toContain("secretvalue");
    expect(readFile).not.toHaveBeenCalledWith(`${ROOT}/.env.test`);
  });

  it("size change → different digest", () => {
    const mk = (size: number) => fakeDeps({ files: { [`${ROOT}/.env`]: "A=1" }, sizes: { [`${ROOT}/.env`]: size } });
    expect(computeLocalFiles(ROOT, ROOT, mk(3)).local_files_digest).not.toBe(computeLocalFiles(ROOT, ROOT, mk(4)).local_files_digest);
  });

  it("none → digest of empty map (absence is a state, not unknown)", () => {
    expect(computeLocalFiles(ROOT, ROOT, fakeDeps()).local_files_digest).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("computeFingerprint (B4)", () => {
  const input = { cwd: ROOT, command: "npx vitest run", declaredEnv: undefined, inheritEnv: false };

  it("produces a stable inputs_digest", async () => {
    const a = await computeFingerprint(input, fakeDeps({ files: { [`${ROOT}/package-lock.json`]: "x" } }));
    const b = await computeFingerprint(input, fakeDeps({ files: { [`${ROOT}/package-lock.json`]: "x" } }));
    expect(a.inputs.inputs_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(a.inputs.inputs_digest).toBe(b.inputs.inputs_digest);
    expect(a.unverifiable_inputs).toBe(false);
    expect(a.command.cwd_rel).toBe(".");
  });

  it("null dependency digest → inputs_digest null and unverifiable", async () => {
    const f = await computeFingerprint(input, fakeDeps());
    expect(f.inputs.inputs_digest).toBeNull();
    expect(f.unverifiable_inputs).toBe(true);
  });

  it("computes cwd_rel for a subdirectory", async () => {
    const f = await computeFingerprint({ ...input, cwd: `${ROOT}/packages/api` }, fakeDeps({ files: { [`${ROOT}/package-lock.json`]: "x" } }));
    expect(f.command.cwd_rel).toBe("packages/api");
  });

  it("flags secret_env_declared, inherit_env and outside_worktree", async () => {
    const f = await computeFingerprint(
      { ...input, cwd: "/tmp/x", declaredEnv: { API_KEY: "v" }, inheritEnv: true },
      fakeDeps({ git: { "rev-parse --show-toplevel": null } }),
    );
    expect(f.flags).toEqual(expect.arrayContaining(["secret_env_declared", "inherit_env", "outside_worktree"]));
    expect(f.command.cwd_rel).toBeNull();
  });

  it("never throws when a dep throws", async () => {
    const deps = fakeDeps();
    deps.git = async () => { throw new Error("boom"); };
    const f = await computeFingerprint(input, deps);
    expect(f.unverifiable_inputs).toBe(true);
  });
});
