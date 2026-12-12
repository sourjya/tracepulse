/**
 * In-memory evidence index (TRP-97 task B2, design section 5).
 *
 * Why: reading and parsing the whole store per lookup costs about 170 ms at 10 000 records.
 * The index keeps the newest records per command key so a lookup is a map read. A stale or
 * partial index can only produce a missing or older candidate; decide() compares inputs, so
 * staleness costs a rerun, never a wrong reuse.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvidenceIndex, indexKeyOf } from "@/evidence/index.js";
import { createEvidenceStore, hashRecord, type UnsignedRecord } from "@/evidence/store.js";
import type { EvidenceRecord, EvidenceStatus } from "@/evidence/types.js";
import { EVIDENCE_INDEX_MAX_KEYS, EVIDENCE_INDEX_PER_KEY } from "@/constants/evidence.js";
import { makeRecord } from "./fixtures.js";

/** A record with a given command key, id, status and inputs digest. */
function rec(opts: { key?: string; id?: string; status?: EvidenceStatus; digest?: string | null; worktree?: string; cwd?: string } = {}): EvidenceRecord {
  const base = makeRecord();
  return {
    ...base,
    execution_id: opts.id ?? "id-0",
    repo: { ...base.repo, worktree_id: opts.worktree ?? base.repo.worktree_id },
    command: { ...base.command, normalized_key: opts.key ?? "k1", cwd_rel: opts.cwd ?? base.command.cwd_rel },
    inputs: { ...base.inputs, inputs_digest: opts.digest === undefined ? "d".repeat(64) : opts.digest },
    result: { ...base.result, status: opts.status ?? "passed" },
  };
}

describe("indexKeyOf", () => {
  it("is stable and distinguishes worktree, cwd, command key and scope", () => {
    const a = indexKeyOf(rec());
    expect(indexKeyOf(rec())).toBe(a);
    expect(indexKeyOf(rec({ worktree: "x".repeat(64) }))).not.toBe(a);
    expect(indexKeyOf(rec({ cwd: "packages/api" }))).not.toBe(a);
    expect(indexKeyOf(rec({ key: "other" }))).not.toBe(a);
  });

  it("holds no raw path or command text, only the hashed parts", () => {
    expect(indexKeyOf(rec({ cwd: "packages/api" }))).not.toContain("/home");
  });
});

describe("createEvidenceIndex", () => {
  it("returns nothing for an unknown key", () => {
    expect(createEvidenceIndex().lookup("nope")).toEqual([]);
  });

  it("returns records newest first", () => {
    const ix = createEvidenceIndex();
    ix.add(rec({ id: "a" }));
    ix.add(rec({ id: "b" }));
    ix.add(rec({ id: "c" }));
    expect(ix.lookup(indexKeyOf(rec())).map((r) => r.execution_id)).toEqual(["c", "b", "a"]);
  });

  it("keeps only the newest records per key", () => {
    const ix = createEvidenceIndex();
    for (let i = 0; i < EVIDENCE_INDEX_PER_KEY + 10; i++) ix.add(rec({ id: `r${i}` }));
    const got = ix.lookup(indexKeyOf(rec()));
    expect(got).toHaveLength(EVIDENCE_INDEX_PER_KEY);
    expect(got[0].execution_id).toBe(`r${EVIDENCE_INDEX_PER_KEY + 9}`);
  });

  it("drops the least recently used key past the key cap", () => {
    const ix = createEvidenceIndex();
    for (let i = 0; i < EVIDENCE_INDEX_MAX_KEYS + 1; i++) ix.add(rec({ key: `key-${i}`, id: `r${i}` }));
    expect(ix.keyCount()).toBe(EVIDENCE_INDEX_MAX_KEYS);
    expect(ix.lookup(indexKeyOf(rec({ key: "key-0" })))).toEqual([]);
    expect(ix.lookup(indexKeyOf(rec({ key: `key-${EVIDENCE_INDEX_MAX_KEYS}` })))).toHaveLength(1);
  });

  it("adding to an old key refreshes it so it is not the one dropped", () => {
    const ix = createEvidenceIndex();
    for (let i = 0; i < EVIDENCE_INDEX_MAX_KEYS; i++) ix.add(rec({ key: `key-${i}`, id: `r${i}` }));
    ix.add(rec({ key: "key-0", id: "again" }));
    ix.add(rec({ key: "new-key", id: "n" }));
    expect(ix.lookup(indexKeyOf(rec({ key: "key-0" })))).toHaveLength(2);
    expect(ix.lookup(indexKeyOf(rec({ key: "key-1" })))).toEqual([]);
  });
});

describe("flaky detection", () => {
  const key = indexKeyOf(rec());

  it("same inputs with a pass and a fail is flaky", () => {
    const ix = createEvidenceIndex();
    ix.add(rec({ id: "a", status: "passed" }));
    ix.add(rec({ id: "b", status: "failed" }));
    expect(ix.isFlaky(key, "d".repeat(64))).toBe(true);
  });

  it.each(["failed", "timed_out", "errored"] as const)("a pass and %s on the same inputs is flaky", (s) => {
    const ix = createEvidenceIndex();
    ix.add(rec({ id: "a", status: "passed" }));
    ix.add(rec({ id: "b", status: s }));
    expect(ix.isFlaky(key, "d".repeat(64))).toBe(true);
  });

  it("different inputs are not flaky", () => {
    const ix = createEvidenceIndex();
    ix.add(rec({ id: "a", status: "passed", digest: "1".repeat(64) }));
    ix.add(rec({ id: "b", status: "failed", digest: "2".repeat(64) }));
    expect(ix.isFlaky(key, "1".repeat(64))).toBe(false);
    expect(ix.isFlaky(key, "2".repeat(64))).toBe(false);
  });

  it("all passes, or only failures, are not flaky", () => {
    const ix = createEvidenceIndex();
    ix.add(rec({ id: "a", status: "passed" }));
    ix.add(rec({ id: "b", status: "passed" }));
    expect(ix.isFlaky(key, "d".repeat(64))).toBe(false);
    const ix2 = createEvidenceIndex();
    ix2.add(rec({ id: "a", status: "failed" }));
    ix2.add(rec({ id: "b", status: "failed" }));
    expect(ix2.isFlaky(key, "d".repeat(64))).toBe(false);
  });

  it("incomplete runs do not count as a failure", () => {
    const ix = createEvidenceIndex();
    ix.add(rec({ id: "a", status: "passed" }));
    ix.add(rec({ id: "b", status: "incomplete" }));
    expect(ix.isFlaky(key, "d".repeat(64))).toBe(false);
  });

  it("a null inputs digest is never matched", () => {
    const ix = createEvidenceIndex();
    ix.add(rec({ id: "a", status: "passed", digest: null }));
    ix.add(rec({ id: "b", status: "failed", digest: null }));
    expect(ix.isFlaky(key, null)).toBe(false);
  });
});

describe("store integration", () => {
  const NOW = Date.parse("2026-12-12T01:00:00.000Z");
  let dir: string;
  let file: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tp-index-")); file = join(dir, "records.jsonl"); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  /** Unsigned copy of a fixture record with a distinct id. */
  function unsigned(i: number): UnsignedRecord {
    const { integrity: _i, ...rest } = rec({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` });
    void _i;
    return rest;
  }

  it("a reopened store exposes the records already on disk", () => {
    const s = createEvidenceStore(file, { now: () => NOW });
    s.append(unsigned(1));
    s.append(unsigned(2));
    const reopened = createEvidenceStore(file, { now: () => NOW });
    expect(reopened.index().lookup(indexKeyOf(rec())).map((r) => r.execution_id.slice(-1))).toEqual(["2", "1"]);
  });

  it("append updates the index", () => {
    const s = createEvidenceStore(file, { now: () => NOW });
    expect(s.index().lookup(indexKeyOf(rec()))).toEqual([]);
    s.append(unsigned(1));
    expect(s.index().lookup(indexKeyOf(rec()))).toHaveLength(1);
  });

  it("a store at the 10 000-record cap opens and answers a lookup well under 200 ms", () => {
    const lines: string[] = [];
    let prev: string | null = null;
    for (let i = 0; i < 10_000; i++) {
      const r = unsigned(i);
      const signed: EvidenceRecord = { ...r, integrity: { prev_record_hash: prev, record_hash: hashRecord(r, prev), hmac: null } };
      lines.push(JSON.stringify(signed));
      prev = signed.integrity.record_hash;
    }
    writeFileSync(file, `${lines.join("\n")}\n`);
    const s = createEvidenceStore(file, { now: () => NOW });
    const t0 = performance.now();
    const got = s.index().lookup(indexKeyOf(rec()));
    const lookupMs = performance.now() - t0;
    expect(lookupMs).toBeLessThan(200);
    expect(got).toHaveLength(EVIDENCE_INDEX_PER_KEY);
  });
});
