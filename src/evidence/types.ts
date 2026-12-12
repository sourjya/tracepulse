/**
 * Verification evidence record — type definitions and runtime guard (TRP-92).
 *
 * One record describes one `run_and_watch` execution. Records are written to
 * `.tracepulse/evidence/records.jsonl` (see store.ts) and read back as untrusted data,
 * so `isEvidenceRecord` validates the envelope before any consumer relies on it.
 *
 * Phase 1 fixes several fields (`origin: "local"`, `policy: null`, `refs: null`,
 * `hmac: null`); later phases widen them without changing the schema id unless the
 * shape breaks.
 *
 * @see docs/research/verification-evidence-reuse.md §3 (contract)
 * @see docs/decisions/ADR-005-verification-evidence-store.md
 */

import type { TestCounts } from "@/tools/test-counts.js";
import { EVIDENCE_SCHEMA_ID } from "@/constants/evidence.js";

/** Re-export so callers do not need the constants module for the schema id. */
export const EVIDENCE_SCHEMA = EVIDENCE_SCHEMA_ID;

/**
 * Derived outcome of a run. Never copied from `success`:
 * - passed: exit 0 and, for test runners, >0 tests with 0 failures
 * - failed: non-zero exit
 * - timed_out: killed by run_and_watch's timeout
 * - errored: no exit code for another reason
 * - incomplete: exit 0 but the evidence does not prove a pass (e.g. zero tests collected)
 */
export const EVIDENCE_STATUSES = ["passed", "failed", "timed_out", "errored", "incomplete"] as const;
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];

/** Git revision state at fingerprint time. Any field may be null if git could not answer. */
export interface EvidenceRevision {
  /** Commit SHA of HEAD (null on an unborn branch or outside a repo). */
  readonly head: string | null;
  /** Tree SHA of HEAD — content identity of the committed snapshot. */
  readonly tree: string | null;
  /** True when tracked edits or untracked non-ignored files exist. */
  readonly dirty: boolean | null;
  /** sha256 of `git diff HEAD --binary` (staged + unstaged tracked edits). */
  readonly tracked_diff_digest: string | null;
  /** sha256 over sorted `path\0contentHash` of untracked, non-ignored files. */
  readonly untracked_digest: string | null;
}

/** Normalized identity of the command (see normalize-command.ts). */
export interface EvidenceCommand {
  /** Whitespace-split, redacted argv with KEY=val prefixes removed. */
  readonly argv: string[];
  /** cwd relative to the worktree root ("." for root); null outside a worktree. */
  readonly cwd_rel: string | null;
  /** Sorted names of declared env vars (values never stored). */
  readonly declared_env_names: string[];
  /** sha256 of declared env excluding secret-shaped names. */
  readonly declared_env_digest: string;
  /** Whether the run opted out of env scrubbing. */
  readonly inherit_env: boolean;
  /** sha256 key identifying "the same check" (argv + cwd_rel + declared env digest + inherit_env). */
  readonly normalized_key: string;
}

/** Everything the check could have read, as digests. */
export interface EvidenceInputs {
  /** sha256 of {tree, tracked_diff_digest, untracked_digest}; null if any part is null. */
  readonly content_digest: string | null;
  /** sha256 of the lockfile map; null when no lockfile/marker was found. */
  readonly dependency_digest: string | null;
  /** Repo-relative lockfile/marker path → sha256 of its content. */
  readonly lockfiles: Record<string, string>;
  /** Gitignored local config (`.env*`) → digest of `size:mtime` (content never read). */
  readonly local_files: Record<string, string>;
  /** sha256 of local_files (digest of `{}` when none exist — absence is a known state). */
  readonly local_files_digest: string | null;
  /**
   * Runtime identity. `node` is TracePulse's own runtime version (informational);
   * `binaries_digest` covers the node/python binaries the CHILD resolves on its PATH
   * (node_modules/.bin and .venv/bin first, as run_and_watch prepends them).
   */
  readonly toolchain: { readonly node: string; readonly python: string | null; readonly binaries_digest: string | null };
  /** sha256 of the scrubbed child env minus volatile vars. */
  readonly environment_digest: string | null;
  /** Names (only) of secret-shaped vars present in the parent env. */
  readonly secret_env_names_present: string[];
  /** OS and CPU architecture. */
  readonly platform: { readonly os: string; readonly arch: string };
  /** sha256 of all input components; null if any component is null. */
  readonly inputs_digest: string | null;
}

/** Outcome of the run. */
export interface EvidenceResult {
  readonly status: EvidenceStatus;
  readonly exit_code: number | null;
  readonly test_counts: TestCounts | null;
  readonly error_count: number;
  /** Fingerprints of error/warn events (already redacted by the pipeline). */
  readonly error_fingerprints: string[];
  /** ISO timestamps bracketing the handler call. */
  readonly started_at: string;
  readonly finished_at: string;
  readonly duration_ms: number;
}

/** A complete v1 evidence record. */
export interface EvidenceRecord {
  readonly schema: typeof EVIDENCE_SCHEMA_ID;
  /** UUID v4, also returned to the agent in the run_and_watch result. */
  readonly execution_id: string;
  /** Where the evidence came from. Phase 1: always "local". */
  readonly origin: "local";
  readonly producer: { readonly tool: "run_and_watch"; readonly tracepulse_version: string; readonly session_id: string | null };
  /** Hashed identities (no raw paths stored). */
  readonly repo: { readonly common_dir_id: string | null; readonly worktree_id: string | null };
  readonly revision: EvidenceRevision;
  readonly command: EvidenceCommand;
  /** Phase 1 always covers the whole worktree. */
  readonly scope: { readonly kind: "worktree"; readonly paths: [] };
  readonly inputs: EvidenceInputs;
  /** True when any input digest could not be computed — never reusable. */
  readonly unverifiable_inputs: boolean;
  /** Phase 1 default: class unknown (not reusable). Flags explain downgrades. */
  readonly external_state: { readonly class: "unknown"; readonly source: "default"; readonly flags: string[] };
  readonly result: EvidenceResult;
  /** Cost of evidence collection itself (benchmark input). */
  readonly timing: { readonly fingerprint_ms: number };
  readonly policy: null;
  readonly refs: null;
  /** Hash chain: record_hash = sha256(canonical record without integrity). */
  readonly integrity: { readonly prev_record_hash: string | null; readonly record_hash: string; readonly hmac: null };
}

/** True for a plain (non-array) object. */
function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Runtime guard for records read from disk.
 *
 * Validates the envelope and the fields later phases key on (ids, status, digests'
 * containers, integrity). Does not deep-validate every digest string — a wrong digest
 * simply fails to match and causes invalidation, which is the safe direction.
 *
 * @param value - Parsed JSON line.
 * @returns True when the value is structurally an EvidenceRecord.
 */
export function isEvidenceRecord(value: unknown): value is EvidenceRecord {
  if (!isObj(value)) return false;
  if (value.schema !== EVIDENCE_SCHEMA_ID) return false;
  if (typeof value.execution_id !== "string" || value.execution_id.length === 0) return false;
  if (value.origin !== "local") return false;
  for (const key of ["producer", "repo", "revision", "command", "scope", "inputs", "external_state", "result", "timing", "integrity"]) {
    if (!isObj(value[key])) return false;
  }
  const result = value.result as Record<string, unknown>;
  if (!EVIDENCE_STATUSES.includes(result.status as EvidenceStatus)) return false;
  const command = value.command as Record<string, unknown>;
  if (!Array.isArray(command.argv) || typeof command.normalized_key !== "string") return false;
  if (typeof value.unverifiable_inputs !== "boolean") return false;
  const integrity = value.integrity as Record<string, unknown>;
  if (typeof integrity.record_hash !== "string") return false;
  return true;
}
