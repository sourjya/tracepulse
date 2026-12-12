/**
 * Tests for command normalization (TRP-92 A3, REQ-2, REQ-3 AC5).
 *
 * The normalized key is what Phase 2 uses to decide "same check". It must change
 * whenever the check could behave differently, and must not change for output-only
 * parameters.
 */

import { describe, it, expect } from "vitest";
import { normalizeCommand } from "@/evidence/normalize-command.js";

const base = { command: "npx vitest run", cwdRel: ".", declaredEnv: undefined, inheritEnv: false };

describe("normalizeCommand", () => {
  it("splits on any whitespace and trims", () => {
    const n = normalizeCommand({ ...base, command: "  npx   vitest\trun " });
    expect(n.argv).toEqual(["npx", "vitest", "run"]);
    expect(n.normalized_key).toBe(normalizeCommand(base).normalized_key);
  });

  it("moves leading KEY=val prefixes into declared env", () => {
    const n = normalizeCommand({ ...base, command: "NODE_ENV=test npx vitest run" });
    expect(n.argv).toEqual(["npx", "vitest", "run"]);
    expect(n.declared_env_names).toEqual(["NODE_ENV"]);
    const viaParam = normalizeCommand({ ...base, declaredEnv: { NODE_ENV: "test" } });
    expect(n.normalized_key).toBe(viaParam.normalized_key);
  });

  it("gives a filtered run a different key from the full run", () => {
    const full = normalizeCommand(base);
    const filtered = normalizeCommand({ ...base, command: "npx vitest run src/a.test.ts" });
    const k = normalizeCommand({ ...base, command: "pytest -k foo" });
    const all = normalizeCommand({ ...base, command: "pytest" });
    expect(filtered.normalized_key).not.toBe(full.normalized_key);
    expect(k.normalized_key).not.toBe(all.normalized_key);
  });

  it("changes key with cwd, declared env value, and inherit_env", () => {
    const k0 = normalizeCommand(base).normalized_key;
    expect(normalizeCommand({ ...base, cwdRel: "packages/api" }).normalized_key).not.toBe(k0);
    expect(normalizeCommand({ ...base, declaredEnv: { NODE_ENV: "a" } }).normalized_key)
      .not.toBe(normalizeCommand({ ...base, declaredEnv: { NODE_ENV: "b" } }).normalized_key);
    expect(normalizeCommand({ ...base, inheritEnv: true }).normalized_key).not.toBe(k0);
  });

  it("records secret-shaped declared vars by name only and flags them", () => {
    const n = normalizeCommand({ ...base, declaredEnv: { API_TOKEN: "s3cr3t-value-xyz", NODE_ENV: "test" } });
    expect(n.declared_env_names).toEqual(["API_TOKEN", "NODE_ENV"]);
    expect(n.secret_env_declared).toBe(true);
    expect(JSON.stringify(n)).not.toContain("s3cr3t-value-xyz");
    // Secret value excluded from the digest: changing it does not change the key.
    const other = normalizeCommand({ ...base, declaredEnv: { API_TOKEN: "different", NODE_ENV: "test" } });
    expect(other.declared_env_digest).toBe(n.declared_env_digest);
  });

  it("treats a secret-shaped VALUE under an innocent name as secret", () => {
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const n = normalizeCommand({ ...base, declaredEnv: { GH: token } });
    expect(n.secret_env_declared).toBe(true);
    const other = normalizeCommand({ ...base, declaredEnv: { GH: "ghp_zyxwvutsrqponmlkjihgfedcba9876543210" } });
    expect(other.declared_env_digest).toBe(n.declared_env_digest);
  });

  it("does not flag when no secret-shaped vars are declared", () => {
    expect(normalizeCommand({ ...base, declaredEnv: { NODE_ENV: "x" } }).secret_env_declared).toBe(false);
  });

  it("redacts secret-looking argv tokens", () => {
    const n = normalizeCommand({ ...base, command: "node script.js ghp_abcdefghijklmnopqrstuvwxyz0123456789" });
    expect(JSON.stringify(n.argv)).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("allows a null cwd_rel (outside a worktree)", () => {
    expect(normalizeCommand({ ...base, cwdRel: null }).cwd_rel).toBeNull();
  });
});
