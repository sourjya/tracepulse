/**
 * Shared fixture builder for evidence tests (TRP-92).
 *
 * Returns a structurally valid EvidenceRecord with deterministic values so tests
 * can override only the fields they care about.
 */

import type { EvidenceRecord } from "@/evidence/types.js";
import { EVIDENCE_SCHEMA } from "@/evidence/types.js";

/**
 * Build a valid evidence record.
 *
 * @param overrides - Top-level fields to replace.
 * @returns A record that passes isEvidenceRecord.
 */
export function makeRecord(overrides: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    schema: EVIDENCE_SCHEMA,
    execution_id: "00000000-0000-4000-8000-000000000001",
    origin: "local",
    producer: { tool: "run_and_watch", tracepulse_version: "0.0.0-test", session_id: null },
    repo: { common_dir_id: "c".repeat(64), worktree_id: "w".repeat(64) },
    revision: { head: "a".repeat(40), tree: "b".repeat(40), dirty: false, tracked_diff_digest: "d".repeat(64), untracked_digest: "e".repeat(64) },
    command: { argv: ["npx", "vitest", "run"], cwd_rel: ".", declared_env_names: [], declared_env_digest: "f".repeat(64), inherit_env: false, normalized_key: "k".repeat(64) },
    scope: { kind: "worktree", paths: [] },
    inputs: {
      content_digest: "1".repeat(64), dependency_digest: "2".repeat(64), lockfiles: {},
      local_files: {}, local_files_digest: "5".repeat(64),
      toolchain: { node: "v22.0.0", python: null, binaries_digest: "6".repeat(64) }, environment_digest: "3".repeat(64),
      secret_env_names_present: [], platform: { os: "linux", arch: "x64" }, inputs_digest: "4".repeat(64),
    },
    unverifiable_inputs: false,
    external_state: { class: "unknown", source: "default", flags: [] },
    result: {
      status: "passed", exit_code: 0, test_counts: null, error_count: 0, error_fingerprints: [],
      started_at: "2026-12-12T00:00:00.000Z", finished_at: "2026-12-12T00:00:01.000Z", duration_ms: 1000,
    },
    timing: { fingerprint_ms: 10 },
    policy: null,
    refs: null,
    integrity: { prev_record_hash: null, record_hash: "0".repeat(64), hmac: null },
    ...overrides,
  };
}
