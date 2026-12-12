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
 * trimmed to the newest 10 000, rewritten atomically (unique temp file + rename) and
 * re-chained. Two safety rules (from the TRP-92 review):
 * - A chain that does not verify is NEVER rewritten: re-signing would launder an edited
 *   or interleaved record into a valid chain. The file is left as-is and stays detectably
 *   broken.
 * - Lines appended by another process while the rewrite is being built are re-read just
 *   before the rename, verified against the old tip, and carried over. The remaining
 *   window (between that re-read and the rename) is microseconds; a record lost there is
 *   accepted for Phase 1 and noted in ADR-005.
 *
 * The evidence directory gets a `.gitignore` containing `*`, so the store never shows up
 * as untracked in a user's repo.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { canonicalJson, sha256Hex } from "@/evidence/canonical.js";
import { type EvidenceRecord, isEvidenceRecord } from "@/evidence/types.js";
import { createEvidenceIndex, type EvidenceIndex } from "@/evidence/index.js";
import { EVIDENCE_MAX_AGE_MS, EVIDENCE_MAX_RECORDS, EVIDENCE_PRUNE_AGE_SLACK_MS, EVIDENCE_PRUNE_COUNT_SLACK_RATIO } from "@/constants/evidence.js";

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
  /** In-memory index of the newest records per command key (TRP-97). Built at open, updated on append. */
  index(): EvidenceIndex;
}

/** Options (injectable for tests). */
export interface EvidenceStoreOptions {
  /** Clock for retention. */
  readonly now?: () => number;
  /** Retention cap (default EVIDENCE_MAX_RECORDS). */
  readonly maxRecords?: number;
  /** Retention age (default EVIDENCE_MAX_AGE_MS). */
  readonly maxAgeMs?: number;
  /** Test hook: runs after the rewrite is built and before the tail re-read + rename. */
  readonly beforeRename?: () => void;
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
function parse(path: string): { records: EvidenceRecord[]; skipped: number; bytes: number } {
  if (!existsSync(path)) return { records: [], skipped: 0, bytes: 0 };
  const raw = readFileSync(path);
  const { records, skipped } = parseText(raw.toString("utf8"));
  return { records, skipped, bytes: raw.length };
}

/** Parse JSONL text into guarded records. */
function parseText(text: string): { records: EvidenceRecord[]; skipped: number } {
  const records: EvidenceRecord[] = [];
  let skipped = 0;
  for (const line of text.split("\n")) {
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

/** Verify hashes and back-links from `start`; return the first broken index or null. */
function verify(records: readonly EvidenceRecord[], start: string | null = null): number | null {
  let prev: string | null = start;
  for (let i = 0; i < records.length; i++) {
    const { integrity, ...rest } = records[i];
    if (integrity.prev_record_hash !== prev) return i;
    if (hashRecord(rest, prev) !== integrity.record_hash) return i;
    prev = integrity.record_hash;
  }
  return null;
}

/** Ensure the directory exists (owner-only) and ignores itself in git. */
export function ensureDir(path: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n", { mode: 0o600 });
}

/** Re-sign records into a fresh chain starting at `prev`; returns lines and the new tip. */
function rechain(records: readonly EvidenceRecord[], prev: string | null): { lines: string[]; tip: string | null } {
  const lines: string[] = [];
  let tip = prev;
  for (const r of records) {
    const { integrity: _old, ...rest } = r;
    const signed = sign(rest, tip);
    lines.push(JSON.stringify(signed));
    tip = signed.integrity.record_hash;
  }
  return { lines, tip };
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
  const { records, bytes } = parse(path);
  const cutoff = now() - maxAgeMs;
  const inWindow = records.filter((r) => Date.parse(r.result.finished_at) >= cutoff);
  const kept = inWindow.slice(Math.max(0, inWindow.length - maxRecords));
  // TRP-96: prune only past a slack margin (count or age), then trim to the exact limits.
  // Pruning rewrites the whole file, so doing it for one extra or one expired record meant a
  // full rewrite on nearly every process start at the cap.
  const countSlack = Math.max(1, Math.floor(maxRecords * EVIDENCE_PRUNE_COUNT_SLACK_RATIO));
  const needsPrune = records.length > maxRecords + countSlack
    || records.some((r) => Date.parse(r.result.finished_at) < cutoff - EVIDENCE_PRUNE_AGE_SLACK_MS);
  const oldTip = records.length > 0 ? records[records.length - 1].integrity.record_hash : null;
  let tip: string | null = oldTip;
  let pruned = false;

  // Never launder a broken chain: only prune a file that verifies end to end.
  if (needsPrune && kept.length !== records.length && verify(records) === null) {
    const rewritten = rechain(kept, null);
    ensureDir(path);
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, rewritten.lines.length > 0 ? `${rewritten.lines.join("\n")}\n` : "", { mode: 0o600 });
    opts.beforeRename?.();

    // Carry over lines another process appended since we read the file.
    const now2 = readFileSync(path);
    let commit = true;
    let newTip = rewritten.tip;
    if (now2.length < bytes) {
      commit = false; // another process already rewrote the file — do not clobber it
    } else if (now2.length > bytes) {
      const tail = parseText(now2.subarray(bytes).toString("utf8"));
      if (tail.skipped > 0 || verify(tail.records, oldTip) !== null) {
        commit = false; // tail does not verify — leave the file untouched
      } else {
        const carried = rechain(tail.records, rewritten.tip);
        if (carried.lines.length > 0) appendFileSync(tmp, `${carried.lines.join("\n")}\n`);
        newTip = carried.tip;
      }
    }
    if (commit) {
      renameSync(tmp, path);
      tip = newTip;
      pruned = true;
    } else {
      try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
      const latest = parse(path).records;
      tip = latest.length > 0 ? latest[latest.length - 1].integrity.record_hash : null;
    }
  }

  // Index what is on disk now (TRP-97): the pruned set when a prune committed, else all records read.
  const evidenceIndex = createEvidenceIndex();
  for (const r of pruned ? kept : records) evidenceIndex.add(r);

  return {
    append(record: UnsignedRecord): EvidenceRecord {
      const signed = sign(record, tip);
      ensureDir(path);
      appendFileSync(path, `${JSON.stringify(signed)}\n`, { mode: 0o600 });
      tip = signed.integrity.record_hash;
      evidenceIndex.add(signed);
      return signed;
    },

    index: () => evidenceIndex,

    readAll(): EvidenceReadResult {
      const parsed = parse(path);
      const broken = verify(parsed.records);
      return { records: parsed.records, skipped: parsed.skipped, chain_ok: broken === null, broken_at: broken };
    },
  };
}
