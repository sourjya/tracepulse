/**
 * Canonical JSON and sha256 helpers for evidence digests (TRP-92).
 *
 * Every digest in an evidence record is computed over canonical JSON so that the same
 * logical value always hashes the same, independent of object key insertion order.
 * Without this, two identical inputs could produce different digests and every record
 * would look "changed" (needless invalidation) — or worse, code paths that build the
 * same object differently would disagree.
 *
 * Rules: object keys sorted; `undefined` object values dropped (as JSON.stringify does);
 * arrays keep their order (argv order is meaningful).
 */

import { createHash } from "node:crypto";

/**
 * Serialize a JSON-compatible value with sorted object keys.
 *
 * @param value - Any JSON-compatible value (objects, arrays, primitives, null).
 * @returns Deterministic JSON text.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const parts = Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${parts.join(",")}}`;
}

/**
 * Hex-encoded sha256 of a string (UTF-8) or Buffer.
 *
 * @param data - Content to hash.
 * @returns 64-char lowercase hex digest.
 */
export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}
