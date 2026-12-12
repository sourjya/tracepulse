/**
 * In-memory evidence index (TRP-97 task B2, design section 5).
 *
 * Why it exists: reading and parsing the whole store for each lookup costs about 170 ms at
 * 10 000 records, which would break the 200 ms lookup budget on every call. The index keeps
 * the newest few records per command key so a lookup is a map read.
 *
 * Fits in the architecture: the store builds one index when it opens (the records are already
 * parsed there) and updates it on every append. `decide()` reads candidates from it.
 *
 * Safety property: the index may be stale or partial (another process can append, old
 * records are evicted). That can only produce a missing or older candidate. `decide()`
 * compares inputs per category, so staleness costs a rerun, never a wrong reuse.
 *
 * Flake detection works on the retained records only: a pass and a failure on the same
 * inputs digest. Evidence of flakiness ages out with eviction (documented limitation).
 */

import type { EvidenceRecord } from "@/evidence/types.js";
import { EVIDENCE_INDEX_MAX_KEYS, EVIDENCE_INDEX_PER_KEY } from "@/constants/evidence.js";

/** Read side of the index. */
export interface EvidenceIndex {
  /** Add a record (called for each record on open, and on every append). */
  add(record: EvidenceRecord): void;
  /** Retained records for a key, newest first. Empty for an unknown key. */
  lookup(key: string): readonly EvidenceRecord[];
  /**
   * True when, for this key and inputs digest, a retained record passed and another
   * failed, timed out or errored. A null digest never matches.
   */
  isFlaky(key: string, inputsDigest: string | null): boolean;
  /** Number of keys held (for tests and metrics). */
  keyCount(): number;
}

/**
 * Build the lookup key of a record: worktree, working directory, normalized command and scope.
 *
 * Only hashed or already-normalized parts are used, so a key holds no raw path or command text.
 *
 * @param r - Any evidence record.
 * @returns A stable string key.
 */
export function indexKeyOf(r: EvidenceRecord): string {
  return indexKeyFor(r.repo, r.command, r.scope.kind);
}

/**
 * Same key from the parts a fingerprint has (it carries repo and command but no scope yet).
 *
 * @param repo - Hashed repository identity.
 * @param command - Normalized command.
 * @param scopeKind - Scope kind; Phase 1 to 2 records always use `worktree`.
 * @returns The key {@link indexKeyOf} would give a record with these parts.
 */
export function indexKeyFor(repo: EvidenceRecord["repo"], command: EvidenceRecord["command"], scopeKind = "worktree"): string {
  return [repo.worktree_id ?? "none", command.cwd_rel, command.normalized_key, scopeKind].join("|");
}

/** Statuses that count against a pass when judging flakiness. `incomplete` is not a failure. */
const FAILING = new Set(["failed", "timed_out", "errored"]);

/**
 * Create an empty index.
 *
 * @returns A new index with per-key and key-count caps.
 */
export function createEvidenceIndex(): EvidenceIndex {
  // Map iteration order is insertion order; re-inserting a key on add makes it the newest.
  const byKey = new Map<string, EvidenceRecord[]>();

  return {
    add(record: EvidenceRecord): void {
      const key = indexKeyOf(record);
      const existing = byKey.get(key) ?? [];
      byKey.delete(key);
      // Oldest first inside the array; lookup reverses. Trim from the front.
      existing.push(record);
      if (existing.length > EVIDENCE_INDEX_PER_KEY) existing.splice(0, existing.length - EVIDENCE_INDEX_PER_KEY);
      byKey.set(key, existing);
      if (byKey.size > EVIDENCE_INDEX_MAX_KEYS) {
        const oldest = byKey.keys().next().value;
        if (oldest !== undefined) byKey.delete(oldest);
      }
    },

    lookup(key: string): readonly EvidenceRecord[] {
      const list = byKey.get(key);
      return list ? [...list].reverse() : [];
    },

    isFlaky(key: string, inputsDigest: string | null): boolean {
      if (inputsDigest === null) return false;
      let passed = false;
      let failed = false;
      for (const r of byKey.get(key) ?? []) {
        if (r.inputs.inputs_digest !== inputsDigest) continue;
        if (r.result.status === "passed") passed = true;
        else if (FAILING.has(r.result.status)) failed = true;
      }
      return passed && failed;
    },

    keyCount: () => byKey.size,
  };
}
