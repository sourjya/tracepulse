/**
 * Append-only, hash-chained evidence store (TRP-92, REQ-5, ADR-005).
 *
 * One JSON line per `run_and_watch` execution in
 * `<worktree>/.tracepulse/evidence/records.jsonl`. Separate from the event journal
 * because the journal is truncated on every startup; evidence must survive restarts.
 *
 * Integrity: each record carries `prev_record_hash` and
 * `record_hash = sha256(canonical({...record without integrity, prev_record_hash}))`.
 * Including the previous hash in the hashed content means editing, deleting or
 * reordering any line breaks verification from that point on. This is tamper
 * EVIDENCE, not prevention — anyone who can write the file can rebuild the chain.
 * Phase 4 adds an HMAC with a key kept outside the worktree.
 *
 * Concurrency: writes use O_APPEND with one line per call, so two processes never
 * interleave inside a line; they can interleave whole lines, which shows up as a chain
 * break. Phase 2 treats records after a break as unverifiable (ADR-005).
 *
 * Retention runs once on open: records older than 30 days are dropped and the file is
 * trimmed to the newest 10 000, rewritten atomically (temp file + rename) and re-chained.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalJson, sha256Hex } from "@/evidence/canonical.js";
import { type EvidenceRecord, isEvidenceRecord } from "@/evidence/types.js";
import { EVIDENCE_MAX_AGE_MS, EVIDENCE_MAX_RECORDS } from "@/constants/evidence.js";

/** A record before the store signs it. */
export type UnsignedRecord = Omit<EvidenceRecord, "integrity">;

/** Result of reading the store. */
export interface EvidenceReadResult {
  /** Records that parsed and passed the type guard, in file order. */
  readonly records: EvidenceRecord[];
  /** Number of lines skipped as corrupt or not a record. */
  readonly skipped: number;
  /** True when every record's hash and back-link verify. */
  readonly chain_ok: boolean;
  /** Index (into `records`) of the first record that fails verification, or null. */
  readonly broken_at: number | null;
}

/** Store API. All methods are synchronous to keep ordering simple. */
export interface EvidenceStore {
  /** Sign, chain and append one record. Creates the file/dirs on first write. */
  append(record: UnsignedRecord): EvidenceRecord;
  /** Read and verify all records. Missing file → empty, ok. */
  readAll(): EvidenceReadResult;
}

/** Options (injectable for tests). */
export interface EvidenceStoreOptions {
  /** Clock for retention. */
  readonly now?: () => number;
  /** Retention cap (default EVIDENCE_MAX_RECORDS). */
  readonly maxRecords?: number;
  /** Retention age (default EVIDENCE_MAX_AGE_MS). */
  readonly maxAgeMs?: number;
}

/**
 * Compute the record hash for a record given its back-link.
 *
 * @param record - Record without integrity.
 * @param prev - Previous record's hash, or null for the first record.
 * @returns 64-char hex sha256.
 */
export function hashRecord(record: UnsignedRecord, prev: string | null): string {
  return sha256Hex(canonicalJson({ ...record, prev_record_hash: prev }));
}

/** Attach integrity to an unsigned record. */
function sign(record: UnsignedRecord, prev: string | null): EvidenceRecord {
  return { ...record, integrity: { prev_record_hash: prev, record_hash: hashRecord(record, prev), hmac: null } };
}

/** Parse the file into guarded records, counting skipped lines. */
function parse(path: string): { records: EvidenceRecord[]; skipped: number } {
  if (!existsSync(path)) return { records: [], skipped: 0 };
  const records: EvidenceRecord[] = [];
  let skipped = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const v: unknown = JSON.parse(line);
      if (isEvidenceRecord(v)) records.push(v); else skipped++;
    } catch {
      skipped++;
    }
  }
  return { records, skipped };
}

/** Verify hashes and back-links; return the first broken index or null. */
function verify(records: readonly EvidenceRecord[]): number | null {
  let prev: string | null = null;
  for (let i = 0; i < records.length; i++) {
    const { integrity, ...rest } = records[i];
    if (integrity.prev_record_hash !== prev) return i;
    if (hashRecord(rest, prev) !== integrity.record_hash) return i;
    prev = integrity.record_hash;
  }
  return null;
}

/** Ensure the directory exists with owner-only permissions. */
function ensureDir(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
}

/**
 * Open (and if needed, prune) an evidence store at `path`.
 *
 * @param path - Absolute path of records.jsonl.
 * @param opts - Clock and retention overrides.
 * @returns EvidenceStore bound to the file.
 */
export function createEvidenceStore(path: string, opts: EvidenceStoreOptions = {}): EvidenceStore {
  const now = opts.now ?? Date.now;
  const maxRecords = opts.maxRecords ?? EVIDENCE_MAX_RECORDS;
  const maxAgeMs = opts.maxAgeMs ?? EVIDENCE_MAX_AGE_MS;

  // Retention + recover the chain tip from the last valid record.
  const { records } = parse(path);
  const cutoff = now() - maxAgeMs;
  const inWindow = records.filter((r) => Date.parse(r.result.finished_at) >= cutoff);
  const kept = inWindow.slice(Math.max(0, inWindow.length - maxRecords));
  let tip: string | null = records.length > 0 ? records[records.length - 1].integrity.record_hash : null;

  if (kept.length !== records.length) {
    // Rewrite atomically, re-chained from null (the dropped prefix no longer exists).
    let prev: string | null = null;
    const lines: string[] = [];
    for (const r of kept) {
      const { integrity: _old, ...rest } = r;
      const signed = sign(rest, prev);
      lines.push(JSON.stringify(signed));
      prev = signed.integrity.record_hash;
    }
    ensureDir(path);
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, lines.length > 0 ? `${lines.join("\n")}\n` : "", { mode: 0o600 });
    renameSync(tmp, path);
    tip = prev;
  }

  return {
    append(record: UnsignedRecord): EvidenceRecord {
      const signed = sign(record, tip);
      ensureDir(path);
      appendFileSync(path, `${JSON.stringify(signed)}\n`, { mode: 0o600 });
      tip = signed.integrity.record_hash;
      return signed;
    },

    readAll(): EvidenceReadResult {
      const parsed = parse(path);
      const broken = verify(parsed.records);
      return { records: parsed.records, skipped: parsed.skipped, chain_ok: broken === null, broken_at: broken };
    },
  };
}
