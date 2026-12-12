/**
 * Tests for canonical JSON + sha256 helpers (TRP-92 A2).
 *
 * Evidence digests must be stable regardless of object key order, otherwise two
 * identical inputs would hash differently and every record would look "changed".
 */

import { describe, it, expect } from "vitest";
import { canonicalJson, sha256Hex } from "@/evidence/canonical.js";

describe("canonicalJson", () => {
  it("is independent of object key order", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
  });

  it("keeps array order (order is meaningful for argv)", () => {
    expect(canonicalJson(["a", "b"])).not.toBe(canonicalJson(["b", "a"]));
  });

  it("drops undefined object values but keeps null", () => {
    expect(canonicalJson({ a: undefined, b: null })).toBe('{"b":null}');
  });

  it("sorts nested object keys", () => {
    expect(canonicalJson({ z: { y: 1, x: 2 } })).toBe('{"z":{"x":2,"y":1}}');
  });

  it("serializes primitives like JSON.stringify", () => {
    expect(canonicalJson("s")).toBe('"s"');
    expect(canonicalJson(3)).toBe("3");
    expect(canonicalJson(true)).toBe("true");
  });
});

describe("sha256Hex", () => {
  it("matches the known empty-string vector", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  it("accepts Buffers", () => {
    expect(sha256Hex(Buffer.from(""))).toBe(sha256Hex(""));
  });
});
