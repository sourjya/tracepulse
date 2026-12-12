/**
 * Tests for the append-only, hash-chained evidence store (TRP-92 C1–C3, REQ-5).
 *
 * Uses a real temp directory: the store's guarantees (file modes, atomic rewrite,
 * reopen continuity) are about the filesystem, so faking fs would test nothing.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync, existsSync, appendFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createEvidenceStore, hashRecord, type UnsignedRecord } from "@/evidence/store.js";
import { makeRecord } from "./fixtures.js";

let dir: string;
let file: string;

/** A fixture record minus integrity, with a given id and finish time. */
function unsigned(id: string, finishedAt = "2026-12-12T00:00:00.000Z"): UnsignedRecord {
  const { integrity: _i, ...rest } = makeRecord({ execution_id: id });
  return { ...rest, result: { ...rest.result, finished_at: finishedAt } };
}

const NOW = Date.parse("2026-12-12T12:00:00.000Z");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-evstore-"));
  file = join(dir, ".tracepulse", "evidence", "records.jsonl");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("append + chain (C1)", () => {
  it("first record has prev null; second chains to the first", () => {
    const store = createEvidenceStore(file, { now: () => NOW });
    const a = store.append(unsigned("id-1"));
    const b = store.append(unsigned("id-2"));
    expect(a.integrity.prev_record_hash).toBeNull();
    expect(a.integrity.record_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(b.integrity.prev_record_hash).toBe(a.integrity.record_hash);
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("creates the file 0600 and the directory 0700", () => {
    createEvidenceStore(file, { now: () => NOW }).append(unsigned("id-1"));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, ".tracepulse", "evidence")).mode & 0o777).toBe(0o700);
  });

  it("writes a self-ignoring .gitignore in the evidence dir (review finding)", () => {
    createEvidenceStore(file, { now: () => NOW }).append(unsigned("id-1"));
    expect(readFileSync(join(dir, ".tracepulse", "evidence", ".gitignore"), "utf8")).toBe("*\n");
  });
});

describe("read + verify (C2)", () => {
  it("reads back records with an intact chain", () => {
    const store = createEvidenceStore(file, { now: () => NOW });
    store.append(unsigned("id-1"));
    store.append(unsigned("id-2"));
    const r = store.readAll();
    expect(r.records.map((x) => x.execution_id)).toEqual(["id-1", "id-2"]);
    expect(r.chain_ok).toBe(true);
    expect(r.broken_at).toBeNull();
  });

  it("skips corrupt lines (and the gap breaks the chain)", () => {
    const store = createEvidenceStore(file, { now: () => NOW });
    store.append(unsigned("id-1"));
    appendFileSync(file, "not json\n");
    appendFileSync(file, '{"schema":"other"}\n');
    store.append(unsigned("id-2"));
    const r = store.readAll();
    expect(r.records.map((x) => x.execution_id)).toEqual(["id-1", "id-2"]);
    expect(r.skipped).toBe(2);
  });

  it("detects a tampered field", () => {
    const store = createEvidenceStore(file, { now: () => NOW });
    store.append(unsigned("id-1"));
    store.append(unsigned("id-2"));
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const first = JSON.parse(lines[0]);
    first.result.status = "failed";
    writeFileSync(file, `${JSON.stringify(first)}\n${lines[1]}\n`);
    const r = store.readAll();
    expect(r.chain_ok).toBe(false);
    expect(r.broken_at).toBe(0);
  });

  it("reopen continues the chain from the last valid line", () => {
    const a = createEvidenceStore(file, { now: () => NOW }).append(unsigned("id-1"));
    const b = createEvidenceStore(file, { now: () => NOW }).append(unsigned("id-2"));
    expect(b.integrity.prev_record_hash).toBe(a.integrity.record_hash);
    expect(createEvidenceStore(file, { now: () => NOW }).readAll().chain_ok).toBe(true);
  });

  it("readAll on a missing file is empty and ok", () => {
    const r = createEvidenceStore(file, { now: () => NOW }).readAll();
    expect(r.records).toEqual([]);
    expect(r.chain_ok).toBe(true);
  });
});

describe("retention (C3)", () => {
  it("drops records older than the max age and re-chains", () => {
    const s = createEvidenceStore(file, { now: () => NOW });
    s.append(unsigned("old", "2026-10-01T00:00:00.000Z"));
    s.append(unsigned("new", "2026-12-11T00:00:00.000Z"));
    const reopened = createEvidenceStore(file, { now: () => NOW });
    const r = reopened.readAll();
    expect(r.records.map((x) => x.execution_id)).toEqual(["new"]);
    expect(r.records[0].integrity.prev_record_hash).toBeNull();
    expect(r.chain_ok).toBe(true);
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });

  it("trims to the newest maxRecords", () => {
    const s = createEvidenceStore(file, { now: () => NOW, maxRecords: 100 });
    for (let i = 0; i < 5; i++) s.append(unsigned(`id-${i}`));
    const r = createEvidenceStore(file, { now: () => NOW, maxRecords: 3 }).readAll();
    expect(r.records.map((x) => x.execution_id)).toEqual(["id-2", "id-3", "id-4"]);
    expect(r.chain_ok).toBe(true);
  });

  it("does NOT re-sign a broken chain during retention (review finding: hides tampering)", () => {
    const s = createEvidenceStore(file, { now: () => NOW });
    s.append(unsigned("old", "2026-10-01T00:00:00.000Z"));
    s.append(unsigned("mid", "2026-12-10T00:00:00.000Z"));
    s.append(unsigned("new", "2026-12-11T00:00:00.000Z"));
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const mid = JSON.parse(lines[1]);
    mid.result.status = "failed"; // forge
    writeFileSync(file, `${lines[0]}\n${JSON.stringify(mid)}\n${lines[2]}\n`);
    const before = readFileSync(file, "utf8");
    const reopened = createEvidenceStore(file, { now: () => NOW });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(reopened.readAll().chain_ok).toBe(false);
  });

  it("keeps records another process appends during the rewrite (review finding: lost appends)", () => {
    const s = createEvidenceStore(file, { now: () => NOW });
    s.append(unsigned("old", "2026-10-01T00:00:00.000Z"));
    const tip = s.append(unsigned("new", "2026-12-11T00:00:00.000Z"));
    // Simulate a second server appending a correctly chained record mid-rewrite.
    const late = unsigned("late", "2026-12-12T00:00:00.000Z");
    const lateLine = JSON.stringify({ ...late, integrity: { prev_record_hash: tip.integrity.record_hash, record_hash: hashRecord(late, tip.integrity.record_hash), hmac: null } });
    const reopened = createEvidenceStore(file, { now: () => NOW, beforeRename: () => appendFileSync(file, `${lateLine}\n`) });
    const r = reopened.readAll();
    expect(r.records.map((x) => x.execution_id)).toEqual(["new", "late"]);
    expect(r.chain_ok).toBe(true);
    // The store's tip continues after the merged tail.
    const next = reopened.append(unsigned("next"));
    expect(next.integrity.prev_record_hash).toBe(r.records[1].integrity.record_hash);
    expect(readdirSync(dirname(file)).filter((n) => n.includes(".tmp"))).toEqual([]);
  });

  it("leaves an in-window file untouched", () => {
    createEvidenceStore(file, { now: () => NOW }).append(unsigned("id-1"));
    const before = readFileSync(file, "utf8");
    createEvidenceStore(file, { now: () => NOW });
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});
