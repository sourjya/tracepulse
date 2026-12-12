/**
 * Store open cost at the record cap (TRP-96).
 *
 * Retention used to rewrite and re-sign the whole file on every open once the store sat at
 * the cap or had one expired record, costing about 1.6 s and 136 MB at 10 000 records per
 * process start. Pruning now waits for a slack margin, then trims in one batch.
 * Separate file so the existing store tests stay untouched.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvidenceStore, hashRecord, type UnsignedRecord } from "@/evidence/store.js";
import type { EvidenceRecord } from "@/evidence/types.js";
import { makeRecord } from "./fixtures.js";

const NOW = Date.parse("2026-12-12T01:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-store-open-"));
  file = join(dir, "records.jsonl");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** An unsigned record with a distinct id and finish time. */
function unsigned(i: number, finishedAt = "2026-12-12T00:00:00.000Z"): UnsignedRecord {
  const { integrity: _i, ...rest } = makeRecord({ execution_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` });
  void _i;
  return { ...rest, result: { ...rest.result, finished_at: finishedAt } };
}

/** Write a valid chained file of `n` records in one go (fast; avoids n appends). Returns the tip hash. */
function writeChain(n: number, firstFinishedAt?: string): string | null {
  const lines: string[] = [];
  let prev: string | null = null;
  for (let i = 0; i < n; i++) {
    const r = unsigned(i, i === 0 && firstFinishedAt ? firstFinishedAt : undefined);
    const signed: EvidenceRecord = { ...r, integrity: { prev_record_hash: prev, record_hash: hashRecord(r, prev), hmac: null } };
    lines.push(JSON.stringify(signed));
    prev = signed.integrity.record_hash;
  }
  writeFileSync(file, `${lines.join("\n")}\n`);
  return prev;
}

describe("evidence store open cost (TRP-96)", () => {
  // Root cause (TRP-96): retention rewrites and re-signs the WHOLE file whenever the count is one
  // over the cap or one record has aged out. At the cap, every process start after a run paid that
  // full rewrite (about 1.6 s, 136 MB at 10 000 records). Pruning now has slack so it happens
  // rarely, in batches.
  it("BUG TRP-96: a store a few records over the cap is NOT rewritten on open", () => {
    const tip = writeChain(105);
    const before = readFileSync(file);
    const store = createEvidenceStore(file, { now: () => NOW, maxRecords: 100 });
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(store.append(unsigned(105)).integrity.prev_record_hash).toBe(tip);
  });

  it("BUG TRP-96: one record just past the age limit does NOT trigger a rewrite", () => {
    writeChain(5, new Date(NOW - 30 * DAY_MS - 60 * 60 * 1000).toISOString());
    const before = readFileSync(file);
    createEvidenceStore(file, { now: () => NOW });
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it("once the slack is exceeded, the store trims back to exactly the cap", () => {
    writeChain(120);
    createEvidenceStore(file, { now: () => NOW, maxRecords: 100 });
    const r = createEvidenceStore(file, { now: () => NOW, maxRecords: 100 }).readAll();
    expect(r.records).toHaveLength(100);
    expect(r.chain_ok).toBe(true);
    expect(r.records[0].execution_id).toBe("00000000-0000-4000-8000-000000000020");
  });

  it("a store at the 10 000 cap opens quickly", () => {
    writeChain(10_000);
    const t0 = performance.now();
    createEvidenceStore(file, { now: () => NOW });
    expect(performance.now() - t0).toBeLessThan(1_000);
  });

  it("an appended record after open keeps the whole chain valid", () => {
    writeChain(50);
    createEvidenceStore(file, { now: () => NOW }).append(unsigned(50));
    const r = createEvidenceStore(file, { now: () => NOW }).readAll();
    expect(r.records).toHaveLength(51);
    expect(r.chain_ok).toBe(true);
  });

  it("empty and missing files open with no tip", () => {
    const s = createEvidenceStore(file, { now: () => NOW });
    expect(s.append(unsigned(0)).integrity.prev_record_hash).toBeNull();
    writeFileSync(file, "");
    expect(createEvidenceStore(file, { now: () => NOW }).append(unsigned(1)).integrity.prev_record_hash).toBeNull();
  });

  it("still prunes by age when the OLDEST record is outside the window", () => {
    writeChain(5, new Date(NOW - 40 * DAY_MS).toISOString());
    createEvidenceStore(file, { now: () => NOW });
    const r = createEvidenceStore(file, { now: () => NOW }).readAll();
    expect(r.records).toHaveLength(4);
    expect(r.chain_ok).toBe(true);
  });

  it("still prunes by count when there are more records than the cap", () => {
    writeChain(8);
    createEvidenceStore(file, { now: () => NOW, maxRecords: 5 });
    const r = createEvidenceStore(file, { now: () => NOW, maxRecords: 5 }).readAll();
    expect(r.records).toHaveLength(5);
    expect(r.chain_ok).toBe(true);
  });

  it("a corrupt last line falls back to the full pass and recovers the last valid tip", () => {
    const tip = writeChain(3);
    appendFileSync(file, "{not json\n");
    const next = createEvidenceStore(file, { now: () => NOW }).append(unsigned(3));
    expect(next.integrity.prev_record_hash).toBe(tip);
  });

  it("a corrupt first line falls back to the full pass", () => {
    writeChain(3);
    const text = readFileSync(file, "utf8");
    writeFileSync(file, `{not json\n${text}`);
    const r = createEvidenceStore(file, { now: () => NOW }).readAll();
    expect(r.records).toHaveLength(3);
    expect(r.skipped).toBe(1);
  });

  it("a file without a trailing newline still yields the right tip", () => {
    const tip = writeChain(3);
    writeFileSync(file, readFileSync(file, "utf8").trimEnd());
    expect(createEvidenceStore(file, { now: () => NOW }).append(unsigned(3)).integrity.prev_record_hash).toBe(tip);
  });
});
