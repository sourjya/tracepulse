/**
 * Policy source: find, authorize and parse the verification policy file (TRP-97 task A3).
 *
 * Why it exists: a policy only counts when it is the committed one. If an agent could edit
 * the policy and its own evidence in one change set, it could approve its own reuse. So the
 * file must be tracked in git and byte-identical to HEAD; anything else is
 * `policy_unauthorized` and every command then needs a fresh run.
 *
 * Fits in the architecture: `decide()` (later task) calls {@link loadPolicy} for decision
 * rules 1 to 3. Parsing is delegated to the pure `policy.ts`.
 *
 * Order follows the design's rule table: missing, then invalid, then unauthorized. A policy
 * that cannot be parsed is reported as invalid even when it is also unauthorized.
 *
 * Results contain closed-list reason codes and a digest only, never a path.
 *
 * @see .kiro/specs/verification-evidence-phase2/design.md sections 3 and 4
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { parsePolicy, type PolicyFailureDetail, type VerificationPolicy } from "@/evidence/policy.js";
import { EVIDENCE_GIT_MAX_BUFFER, EVIDENCE_GIT_TIMEOUT_MS, POLICY_FILE_REL, POLICY_MAX_BYTES } from "@/constants/evidence.js";

/** Injected I/O so unit tests need no filesystem. */
export interface PolicySourceDeps {
  /** Run git in `cwd`; null on any failure (not a repo, path not in HEAD, timeout). */
  git(args: string[], cwd: string): Promise<Buffer | null>;
  /**
   * Inspect the policy path without following symlinks.
   * @returns `missing`, `symlink`, `other` (not a regular file), or `file`.
   */
  kind(path: string): "missing" | "symlink" | "other" | "file";
  /** Read at most `max` bytes of a regular file; null if unreadable. */
  readCapped(path: string, max: number): Buffer | null;
}

/** Outcome of {@link loadPolicy}. */
export type PolicyLoadResult =
  | { readonly ok: true; readonly policy: VerificationPolicy; /** sha256 of the file bytes */ readonly digest: string }
  | { readonly ok: false; readonly reason: "no_policy" | "policy_unauthorized" }
  | { readonly ok: false; readonly reason: "policy_invalid"; readonly detail: PolicyFailureDetail };

/**
 * Build the real dependencies (filesystem and git).
 *
 * @returns Production deps; tests inject fakes or use these against a temp repo.
 */
export function createDefaultPolicySourceDeps(): PolicySourceDeps {
  return {
    git: (args, cwd) => new Promise((resolve) => {
      execFile("git", args, { cwd, timeout: EVIDENCE_GIT_TIMEOUT_MS, maxBuffer: EVIDENCE_GIT_MAX_BUFFER, encoding: "buffer" }, (err, stdout) => {
        resolve(err ? null : stdout);
      });
    }),
    kind: (path) => {
      try {
        const st = lstatSync(path);
        if (st.isSymbolicLink()) return "symlink";
        return st.isFile() ? "file" : "other";
      } catch {
        return "missing";
      }
    },
    readCapped: (path, max) => {
      let fd: number | null = null;
      try {
        fd = openSync(path, "r");
        const size = Math.min(fstatSync(fd).size, max);
        const buf = Buffer.alloc(size);
        const n = readSync(fd, buf, 0, size, 0);
        return buf.subarray(0, n);
      } catch {
        return null;
      } finally {
        if (fd !== null) closeSync(fd);
      }
    },
  };
}

/**
 * Load and authorize the policy of a project.
 *
 * @param projectRoot - Absolute project root (where `.tracepulse/` lives).
 * @param deps - Injected I/O (defaults to the real filesystem and git).
 * @returns The parsed policy and its digest, or a closed-list failure. Never throws.
 */
export async function loadPolicy(projectRoot: string, deps: PolicySourceDeps = createDefaultPolicySourceDeps()): Promise<PolicyLoadResult> {
  try {
    const path = join(projectRoot, POLICY_FILE_REL);
    const kind = deps.kind(path);
    if (kind === "missing") return { ok: false, reason: "no_policy" };
    // A symlink or non-regular file could point anywhere; never authorize it.
    if (kind !== "file") return { ok: false, reason: "policy_unauthorized" };

    // Read one byte past the cap so an oversize file is detected without reading all of it.
    const bytes = deps.readCapped(path, POLICY_MAX_BYTES + 1);
    if (!bytes) return { ok: false, reason: "policy_unauthorized" };

    const parsed = parsePolicy(bytes.toString("utf8"));
    if (!parsed.ok) return { ok: false, reason: "policy_invalid", detail: parsed.detail };

    // Authorization: byte-identical to the committed version. `git show` fails when the file
    // is not in HEAD (untracked, or only staged), which is also unauthorized.
    const committed = await deps.git(["show", `HEAD:${POLICY_FILE_REL}`], projectRoot);
    if (!committed || !committed.equals(bytes)) return { ok: false, reason: "policy_unauthorized" };

    return { ok: true, policy: parsed.policy, digest: createHash("sha256").update(bytes).digest("hex") };
  } catch {
    // Fail closed: any surprise means the policy cannot be trusted.
    return { ok: false, reason: "policy_unauthorized" };
  }
}
