/**
 * Input fingerprint for verification evidence (TRP-92, REQ-3).
 *
 * Computes digests of everything a check could have read: the git-visible worktree
 * content (committed tree + tracked edits + untracked non-ignored files), dependency
 * lockfiles and install markers, runtime versions, and the scrubbed child environment.
 * Phase 2 compares these digests to decide whether a past result still holds, so the
 * rule throughout is: when in doubt, produce a DIFFERENT or NULL digest. A null
 * component makes the record unverifiable and therefore never reusable.
 *
 * All I/O goes through {@link FingerprintDeps} so tests can inject fakes; production
 * uses {@link createDefaultFingerprintDeps}. Nothing here throws to the caller.
 *
 * Privacy: no absolute paths or env values are returned — paths are hashed or made
 * repo-relative, env vars appear only inside digests (secret-shaped ones not at all).
 *
 * @see .kiro/specs/verification-evidence-phase1/design.md §4
 * @see docs/decisions/ADR-005-verification-evidence-store.md
 */

import { execFile } from "node:child_process";
import { readFileSync, readdirSync, statSync, realpathSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { canonicalJson, sha256Hex } from "@/evidence/canonical.js";
import { normalizeCommand } from "@/evidence/normalize-command.js";
import type { EvidenceCommand, EvidenceInputs, EvidenceRevision } from "@/evidence/types.js";
import { buildExecEnv, isSecretShaped } from "@/tools/exec-env.js";
import {
  EVIDENCE_DEPENDENCY_FILES,
  EVIDENCE_GIT_MAX_BUFFER,
  EVIDENCE_GIT_TIMEOUT_MS,
  EVIDENCE_LARGE_FILE_BYTES,
  EVIDENCE_LOCAL_FILE_PATTERN,
  EVIDENCE_SELF_DIR_PREFIX,
  EVIDENCE_TOOLCHAIN_BINARIES,
  EVIDENCE_VOLATILE_ENV,
  EVIDENCE_VOLATILE_ENV_PREFIXES,
} from "@/constants/evidence.js";

// ──────────────────────────────────────────────
// Dependencies (injectable I/O)
// ──────────────────────────────────────────────

/** I/O surface used by the fingerprint. Every function must return null instead of throwing where noted. */
export interface FingerprintDeps {
  /** Run `git <args>` in `cwd`; resolve stdout, or null on any failure/timeout/overflow. */
  git(args: readonly string[], cwd: string): Promise<Buffer | null>;
  /** Read a file; null when missing or unreadable. */
  readFile(path: string): Buffer | null;
  /** Stat a file; null when missing. */
  stat(path: string): { size: number; mtimeMs: number } | null;
  /** List entry names in a directory; null when unreadable. */
  listDir(path: string): string[] | null;
  /** Resolve symlinks (identity function acceptable in tests). */
  realpath(path: string): string;
  /** Parent environment the child env is derived from. */
  env: NodeJS.ProcessEnv | Record<string, string>;
  /** Node runtime version string. */
  nodeVersion: string;
  /** OS + CPU architecture. */
  platform: { os: string; arch: string };
}

/**
 * Production deps: execFile git (no shell), sync fs, real process env.
 *
 * @returns FingerprintDeps bound to the real system.
 */
export function createDefaultFingerprintDeps(): FingerprintDeps {
  return {
    git: (args, cwd) =>
      new Promise((res) => {
        execFile(
          "git",
          [...args],
          { cwd, timeout: EVIDENCE_GIT_TIMEOUT_MS, maxBuffer: EVIDENCE_GIT_MAX_BUFFER, encoding: "buffer" },
          (err, stdout) => res(err ? null : (stdout as Buffer)),
        );
      }),
    readFile: (p) => {
      try { return readFileSync(p); } catch { return null; }
    },
    stat: (p) => {
      try {
        const s = statSync(p);
        return s.isFile() ? { size: s.size, mtimeMs: Math.floor(s.mtimeMs) } : null;
      } catch { return null; }
    },
    listDir: (p) => {
      try { return readdirSync(p); } catch { return null; }
    },
    realpath: (p) => {
      try { return realpathSync(p); } catch { return p; }
    },
    env: process.env,
    nodeVersion: process.version,
    platform: { os: process.platform, arch: process.arch },
  };
}

/** Call git and swallow any thrown error (deps contract says null, but be defensive). */
async function safeGit(deps: FingerprintDeps, args: readonly string[], cwd: string): Promise<Buffer | null> {
  try { return await deps.git(args, cwd); } catch { return null; }
}

/** Trimmed UTF-8 text of a git answer, or null. */
function text(buf: Buffer | null): string | null {
  if (!buf) return null;
  const t = buf.toString("utf8").trim();
  return t.length > 0 ? t : null;
}

// ──────────────────────────────────────────────
// B1 — Repo identity + revision
// ──────────────────────────────────────────────

/** Result of {@link computeRevision}. `root` is internal (never stored in records). */
export interface RevisionResult {
  readonly root: string | null;
  readonly repo: { common_dir_id: string | null; worktree_id: string | null };
  readonly revision: EvidenceRevision;
  readonly unverifiable: boolean;
  /** True when any untracked file was fingerprinted by size/mtime instead of content. */
  readonly large_untracked: boolean;
  /** TRP-95: a listed untracked file could not be statted or read. */
  readonly untracked_unobserved: boolean;
  /** TRP-95: the repo root has a `.gitmodules` file (submodule contents are not diffed). */
  readonly submodules: boolean;
}

/** Revision for a directory git does not recognise as a worktree. */
const NO_REVISION: EvidenceRevision = { head: null, tree: null, dirty: null, tracked_diff_digest: null, untracked_digest: null };

/**
 * Read repo identity and the git-visible content state of the worktree containing `cwd`.
 *
 * @param cwd - Absolute directory the command runs in.
 * @param deps - Injected I/O.
 * @returns Revision digests; nulls + unverifiable when git cannot answer.
 */
export async function computeRevision(cwd: string, deps: FingerprintDeps): Promise<RevisionResult> {
  try {
    const top = text(await safeGit(deps, ["rev-parse", "--show-toplevel"], cwd));
    if (!top) {
      return { root: null, repo: { common_dir_id: null, worktree_id: null }, revision: NO_REVISION, unverifiable: true, large_untracked: false, untracked_unobserved: false, submodules: false };
    }
    const root = deps.realpath(top);
    const commonRaw = text(await safeGit(deps, ["rev-parse", "--git-common-dir"], root));
    const commonAbs = commonRaw ? deps.realpath(isAbsolute(commonRaw) ? commonRaw : resolve(root, commonRaw)) : null;

    const head = text(await safeGit(deps, ["rev-parse", "HEAD"], root));
    const tree = text(await safeGit(deps, ["rev-parse", "HEAD^{tree}"], root));
    const diff = await safeGit(deps, ["diff", "HEAD", "--binary", "--no-color", "--no-ext-diff"], root);
    const untrackedRaw = await safeGit(deps, ["ls-files", "-o", "--exclude-standard", "-z"], root);

    let untrackedDigest: string | null = null;
    let large = false;
    // TRP-93: a file git lists but we cannot stat or read is not observed, so the revision
    // cannot be called verifiable (a fixed placeholder would hide content changes).
    let unobserved = false;
    let untrackedCount = 0;
    if (untrackedRaw) {
      // TracePulse's own state files are excluded: they change on every run (see constant).
      const paths = untrackedRaw.toString("utf8").split("\0")
        .filter((p) => p.length > 0 && !p.startsWith(EVIDENCE_SELF_DIR_PREFIX))
        .sort();
      untrackedCount = paths.length;
      const parts: string[] = [];
      for (const p of paths) {
        const abs = join(root, p);
        const st = deps.stat(abs);
        if (!st) {
          unobserved = true;
          parts.push(`${p}\0missing`);
        } else if (st.size > EVIDENCE_LARGE_FILE_BYTES) {
          large = true;
          parts.push(`${p}\0size:${st.size}:mtime:${st.mtimeMs}`);
        } else {
          const content = deps.readFile(abs);
          if (!content) unobserved = true;
          parts.push(content ? `${p}\0${sha256Hex(content)}` : `${p}\0unreadable`);
        }
      }
      untrackedDigest = sha256Hex(parts.join("\n"));
    }

    const trackedDigest = diff ? sha256Hex(diff) : null;
    const dirty = diff && untrackedRaw ? diff.length > 0 || untrackedCount > 0 : null;
    const revision: EvidenceRevision = { head, tree, dirty, tracked_diff_digest: trackedDigest, untracked_digest: untrackedDigest };
    return {
      root,
      repo: { common_dir_id: commonAbs ? sha256Hex(commonAbs) : null, worktree_id: sha256Hex(root) },
      revision,
      unverifiable: !head || !tree || !trackedDigest || !untrackedDigest || unobserved,
      large_untracked: large,
      untracked_unobserved: unobserved,
      submodules: deps.stat(join(root, ".gitmodules")) !== null,
    };
  } catch {
    return { root: null, repo: { common_dir_id: null, worktree_id: null }, revision: NO_REVISION, unverifiable: true, large_untracked: false, untracked_unobserved: false, submodules: false };
  }
}

/**
 * Content digest of a revision: null unless tree, tracked diff and untracked digests exist.
 *
 * @param revision - Revision digests.
 * @returns sha256 of the three parts, or null.
 */
export function contentDigestOf(revision: EvidenceRevision): string | null {
  const { tree, tracked_diff_digest, untracked_digest } = revision;
  if (!tree || !tracked_diff_digest || !untracked_digest) return null;
  return sha256Hex(canonicalJson({ tree, tracked_diff_digest, untracked_digest }));
}

/**
 * Recompute only the content digest (used after a run to detect self-modifying checks).
 *
 * @param cwd - Directory inside the worktree.
 * @param deps - Injected I/O.
 * @returns Content digest or null.
 */
export async function computeContentDigest(cwd: string, deps: FingerprintDeps): Promise<string | null> {
  return contentDigestOf((await computeRevision(cwd, deps)).revision);
}

// ──────────────────────────────────────────────
// B2 — Dependencies
// ──────────────────────────────────────────────

/**
 * Hash lockfiles and install markers at the worktree root and the command's cwd.
 *
 * @param root - Worktree root (or cwd when outside a worktree).
 * @param cwdAbs - Absolute cwd of the command.
 * @param deps - Injected I/O.
 * @returns Repo-relative lockfile map and its digest (null when nothing was found).
 */
export function computeDependencies(root: string, cwdAbs: string, deps: FingerprintDeps): { lockfiles: Record<string, string>; dependency_digest: string | null } {
  const lockfiles: Record<string, string> = {};
  const bases = root === cwdAbs ? [root] : [root, cwdAbs];
  for (const base of bases) {
    for (const f of EVIDENCE_DEPENDENCY_FILES) {
      const abs = join(base, f);
      const content = deps.readFile(abs);
      if (content) lockfiles[relative(root, abs)] = sha256Hex(content);
    }
  }
  const keys = Object.keys(lockfiles);
  return { lockfiles, dependency_digest: keys.length > 0 ? sha256Hex(canonicalJson(lockfiles)) : null };
}

// ──────────────────────────────────────────────
// B3 — Toolchain + environment
// ──────────────────────────────────────────────

/**
 * Runtime versions visible without spawning processes.
 *
 * @param root - Worktree root.
 * @param cwdAbs - Command cwd (its .venv wins, matching run_and_watch's venv auto-activation).
 * @param deps - Injected I/O.
 * @returns Node version and venv python version (null without a venv).
 */
export function computeToolchain(root: string, cwdAbs: string, deps: FingerprintDeps): { node: string; python: string | null; binaries_digest: string | null } {
  let python: string | null = null;
  for (const base of [cwdAbs, root]) {
    const cfg = deps.readFile(join(base, ".venv", "pyvenv.cfg"));
    const m = cfg?.toString("utf8").match(/^\s*version(?:_info)?\s*=\s*([^\s]+)/m);
    if (m) { python = m[1]; break; }
  }

  // Resolve each binary the way the child would: run_and_watch prepends
  // <cwd>/node_modules/.bin and <cwd>/.venv/bin to the inherited PATH.
  const pathDirs = [
    join(cwdAbs, "node_modules", ".bin"),
    join(cwdAbs, ".venv", "bin"),
    ...String(deps.env.PATH ?? "").split(delimiter).filter((d) => d.length > 0),
  ];
  const parts: string[] = [];
  for (const name of EVIDENCE_TOOLCHAIN_BINARIES) {
    let entry = `${name}\0absent`;
    for (const dir of pathDirs) {
      const candidate = join(dir, name);
      const st = deps.stat(candidate);
      if (st) {
        // Hash the resolved path (nvm/asdf symlinks) + size + mtime: an in-place upgrade or a
        // different install changes it. Raw paths never leave this function.
        entry = `${name}\0${sha256Hex(deps.realpath(candidate))}\0${st.size}\0${st.mtimeMs}`;
        break;
      }
    }
    parts.push(entry);
  }
  return { node: deps.nodeVersion, python, binaries_digest: sha256Hex(parts.join("\n")) };
}

/**
 * Fingerprint gitignored local config files (`.env`, `.env.test`, ...) at the root and cwd.
 *
 * These are invisible to git but commonly change test behaviour. Content is never read
 * (it is often secret); `size:mtime` detects edits in practice. An unreadable stat is
 * recorded as `unknown`, which still differs from a readable state.
 *
 * @param root - Worktree root.
 * @param cwdAbs - Command cwd.
 * @param deps - Injected I/O.
 * @returns Repo-relative name → `size:mtime`, and the digest of that map.
 */
export function computeLocalFiles(root: string, cwdAbs: string, deps: FingerprintDeps): { local_files: Record<string, string>; local_files_digest: string | null } {
  const local: Record<string, string> = {};
  for (const base of root === cwdAbs ? [root] : [root, cwdAbs]) {
    for (const name of deps.listDir(base) ?? []) {
      if (!EVIDENCE_LOCAL_FILE_PATTERN.test(name)) continue;
      const st = deps.stat(join(base, name));
      local[relative(root, join(base, name))] = st ? `${st.size}:${st.mtimeMs}` : "unknown";
    }
  }
  return { local_files: local, local_files_digest: sha256Hex(canonicalJson(local)) };
}

/** True for env names that vary per shell/session but cannot affect a check. */
function isVolatile(name: string): boolean {
  return EVIDENCE_VOLATILE_ENV.includes(name) || EVIDENCE_VOLATILE_ENV_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * Digest of the environment the child would receive, minus volatile and secret vars.
 *
 * Built with the same `buildExecEnv` run_and_watch uses, so a var the child never sees
 * cannot invalidate evidence. Secret-shaped vars are excluded even when declared or
 * inherited (their values must never be hashed); their names are listed instead.
 *
 * @param deps - Injected I/O (env source).
 * @param declaredEnv - run_and_watch `env` parameter.
 * @param inheritAll - run_and_watch `inherit_env` parameter.
 * @returns Environment digest and the names of secret-shaped parent vars.
 */
export function computeEnvironment(
  deps: FingerprintDeps,
  declaredEnv: Record<string, string> | undefined,
  inheritAll: boolean,
): { environment_digest: string | null; secret_env_names_present: string[] } {
  const child = buildExecEnv(declaredEnv, { inheritAll, source: deps.env as NodeJS.ProcessEnv });
  const kept: Record<string, string> = {};
  for (const [k, v] of Object.entries(child)) {
    if (v === undefined || isVolatile(k) || isSecretShaped(k, v)) continue;
    kept[k] = v;
  }
  const secretNames = Object.entries(deps.env)
    .filter(([k, v]) => isSecretShaped(k, v ?? undefined))
    .map(([k]) => k)
    .sort();
  return { environment_digest: sha256Hex(canonicalJson(kept)), secret_env_names_present: secretNames };
}

// ──────────────────────────────────────────────
// B4 — Composite fingerprint
// ──────────────────────────────────────────────

/** Input to {@link computeFingerprint}: the run_and_watch parameters that affect inputs. */
export interface FingerprintInput {
  /** Absolute resolved cwd. */
  readonly cwd: string;
  readonly command: string;
  readonly declaredEnv: Record<string, string> | undefined;
  readonly inheritEnv: boolean;
}

/** Everything the recorder needs from a pre-run fingerprint. */
export interface Fingerprint {
  readonly repo: { common_dir_id: string | null; worktree_id: string | null };
  readonly revision: EvidenceRevision;
  readonly command: EvidenceCommand;
  readonly inputs: EvidenceInputs;
  readonly unverifiable_inputs: boolean;
  /** external_state flags (secret_env_declared, inherit_env, outside_worktree, large_untracked). */
  readonly flags: string[];
  /** Absolute worktree root (internal; used to place the store). Not stored. */
  readonly root: string | null;
  /**
   * TRP-95: facts the coverage manifest needs. Optional so fingerprints built before
   * Phase 1.5 (and test doubles) stay valid; the recorder treats a missing value as
   * "not observed" (conservative).
   */
  readonly observations?: FingerprintObservations;
}

/** Extra observations behind the coverage manifest (ADR-006). Booleans only, no paths. */
export interface FingerprintObservations {
  /** An untracked file git listed could not be statted or read. */
  readonly untracked_unobserved: boolean;
  /** The repo has a `.gitmodules` file. */
  readonly submodules: boolean;
  /** A gitignored `.env*` file exists (size and mtime only). */
  readonly env_file_present: boolean;
}

/**
 * Compute the full pre-run fingerprint. Never throws.
 *
 * @param input - Command parameters.
 * @param deps - Injected I/O.
 * @returns Fingerprint; any failed component is null and marks the record unverifiable.
 */
export async function computeFingerprint(input: FingerprintInput, deps: FingerprintDeps): Promise<Fingerprint> {
  const rev = await computeRevision(input.cwd, deps);
  const cwdAbs = (() => { try { return deps.realpath(input.cwd); } catch { return input.cwd; } })();
  const base = rev.root ?? cwdAbs;
  const cwdRel = rev.root ? relative(rev.root, cwdAbs) || "." : null;

  const normalized = normalizeCommand({ command: input.command, cwdRel, declaredEnv: input.declaredEnv, inheritEnv: input.inheritEnv });
  const { secret_env_declared: secretDeclared, ...command } = normalized;

  let depsResult: { lockfiles: Record<string, string>; dependency_digest: string | null } = { lockfiles: {}, dependency_digest: null };
  let toolchain: { node: string; python: string | null; binaries_digest: string | null } = { node: deps.nodeVersion, python: null, binaries_digest: null };
  let local: { local_files: Record<string, string>; local_files_digest: string | null } = { local_files: {}, local_files_digest: null };
  let env: { environment_digest: string | null; secret_env_names_present: string[] } = { environment_digest: null, secret_env_names_present: [] };
  try { depsResult = computeDependencies(base, cwdAbs, deps); } catch { /* stays null → unverifiable */ }
  try { toolchain = computeToolchain(base, cwdAbs, deps); } catch { /* binaries_digest stays null → unverifiable */ }
  try { local = computeLocalFiles(base, cwdAbs, deps); } catch { /* stays null → unverifiable */ }
  try { env = computeEnvironment(deps, input.declaredEnv, input.inheritEnv); } catch { /* stays null → unverifiable */ }

  const contentDigest = contentDigestOf(rev.revision);
  const inputsDigest = contentDigest && depsResult.dependency_digest && env.environment_digest
    && toolchain.binaries_digest && local.local_files_digest
    ? sha256Hex(canonicalJson({
      content_digest: contentDigest,
      dependency_digest: depsResult.dependency_digest,
      local_files_digest: local.local_files_digest,
      toolchain,
      environment_digest: env.environment_digest,
      platform: deps.platform,
    }))
    : null;

  const flags: string[] = [];
  if (secretDeclared) flags.push("secret_env_declared");
  if (input.inheritEnv) flags.push("inherit_env");
  if (!rev.root) flags.push("outside_worktree");
  if (rev.large_untracked) flags.push("large_untracked");

  return {
    repo: rev.repo,
    revision: rev.revision,
    command,
    inputs: {
      content_digest: contentDigest,
      dependency_digest: depsResult.dependency_digest,
      lockfiles: depsResult.lockfiles,
      local_files: local.local_files,
      local_files_digest: local.local_files_digest,
      toolchain,
      environment_digest: env.environment_digest,
      secret_env_names_present: env.secret_env_names_present,
      platform: deps.platform,
      inputs_digest: inputsDigest,
    },
    unverifiable_inputs: inputsDigest === null || rev.unverifiable,
    flags,
    root: rev.root,
    observations: {
      untracked_unobserved: rev.untracked_unobserved,
      submodules: rev.submodules,
      env_file_present: Object.keys(local.local_files).length > 0,
    },
  };
}
