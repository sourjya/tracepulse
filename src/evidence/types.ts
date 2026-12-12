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
import { EVIDENCE_SCHEMA_ID, EVIDENCE_SCHEMA_V2_ID, EVIDENCE_HINT_REASONS } from "@/constants/evidence.js";

/** Re-export so callers do not need the constants module for the schema id. */
export const EVIDENCE_SCHEMA = EVIDENCE_SCHEMA_ID;

/** Schema id written by Phase 1.5 and later (TRP-95, ADR-006). */
export const EVIDENCE_SCHEMA_V2 = EVIDENCE_SCHEMA_V2_ID;

/**
 * How well one input category was observed (ADR-006).
 * - exact: content hashed in full
 * - metadata_only: size and mtime only (never enough for reuse)
 * - absent: looked for, not present
 * - unobservable: could not be read, or TracePulse does not look at it yet
 * - not_applicable: the category does not apply to this run
 */
export const COVERAGE_STATES = ["exact", "metadata_only", "absent", "unobservable", "not_applicable"] as const;
export type CoverageState = (typeof COVERAGE_STATES)[number];

/** The 12 input categories of the coverage manifest (design section 2). */
export const COVERAGE_CATEGORIES = [
  "tracked_content",
  "untracked_content",
  "ignored_declared_inputs",
  "lockfiles",
  "installed_dependencies",
  "workspace_links",
  "built_artifacts",
  "toolchain",
  "environment",
  "secrets",
  "platform",
  "external_state",
] as const;
export type CoverageCategory = (typeof COVERAGE_CATEGORIES)[number];

/** One state per category. */
export type EvidenceCoverage = { readonly [K in CoverageCategory]: CoverageState };

/** Which policy profile applied to a record: a summary, not the policy itself. */
export interface EvidencePolicySummary {
  readonly profile_id: string;
  readonly tier: string;
}

/** Advisory only: never enables reuse (ADR-006). */
export type EligibilityHint = "not_eligible" | "needs_policy";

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
  /** v1 (Phase 1) or v2 (Phase 1.5+). v1 records lack the optional fields below. */
  readonly schema: typeof EVIDENCE_SCHEMA_ID | typeof EVIDENCE_SCHEMA_V2_ID;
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
  /** Profile summary when a policy applied (shadow mode, TRP-97); null otherwise. */
  readonly policy: EvidencePolicySummary | null;
  readonly refs: null;
  /** v2: per-category observation state. Absent on v1 records, which readers treat as not eligible. */
  readonly coverage?: EvidenceCoverage;
  /** v2: version of the fingerprint analyzer that wrote this record. */
  readonly analyzer_version?: number;
  /** v2: true only when pre-run and post-run content digests were equal. */
  readonly stable?: boolean;
  /** v2: advisory hint for the Phase 2 shadow comparison. */
  readonly eligibility_hint?: EligibilityHint;
  /** v2: fixed reason codes behind the hint (no free text). */
  readonly hint_reasons?: string[];
  /** v2, optional: sha256 of the policy file loaded when this record was written (design rule 16). Null or absent when none. */
  readonly policy_digest?: string | null;
  /** Hash chain: record_hash = sha256(canonical record without integrity). */
  readonly integrity: { readonly prev_record_hash: string | null; readonly record_hash: string; readonly hmac: null };
}

/** True for a plain (non-array) object. */
function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Check the fields v2 adds. A malformed v2 record is rejected (and so never trusted).
 *
 * @param value - Parsed record already known to be an object with schema v2.
 * @returns True when coverage, analyzer_version, stable, hint and reasons are well formed.
 */
function hasValidV2Fields(value: Record<string, unknown>): boolean {
  const cov = value.coverage;
  if (!isObj(cov)) return false;
  for (const cat of COVERAGE_CATEGORIES) {
    if (!COVERAGE_STATES.includes(cov[cat] as CoverageState)) return false;
  }
  if (!Number.isInteger(value.analyzer_version)) return false;
  if (typeof value.stable !== "boolean") return false;
  if (value.eligibility_hint !== "not_eligible" && value.eligibility_hint !== "needs_policy") return false;
  const reasons = value.hint_reasons;
  if (!Array.isArray(reasons) || !reasons.every((r) => typeof r === "string" && EVIDENCE_HINT_REASONS.includes(r))) return false;
  const pd = value.policy_digest;
  if (pd !== undefined && pd !== null && !(typeof pd === "string" && /^[0-9a-f]{64}$/.test(pd))) return false;
  return true;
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
  if (value.schema !== EVIDENCE_SCHEMA_ID && value.schema !== EVIDENCE_SCHEMA_V2_ID) return false;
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
  if (value.schema === EVIDENCE_SCHEMA_V2_ID && !hasValidV2Fields(value)) return false;
  const integrity = value.integrity as Record<string, unknown>;
  if (typeof integrity.record_hash !== "string") return false;
  return true;
}
