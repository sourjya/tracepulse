/**
 * Coverage manifest and eligibility hint tests (TRP-95 task 3, ADR-006, design section 3 and 4).
 *
 * computeCoverage and deriveHint are pure: facts in, states out. These tests pin each
 * category rule and each hard disqualifier, plus the privacy rule (fixed reason codes only).
 */

import { describe, it, expect } from "vitest";
import { computeCoverage, deriveHint, type CoverageFacts } from "@/evidence/coverage.js";
import { COVERAGE_CATEGORIES } from "@/evidence/types.js";
import { EVIDENCE_HINT_REASONS } from "@/constants/evidence.js";

/** Facts for a clean, fully observed run. */
function facts(over: Partial<CoverageFacts> = {}): CoverageFacts {
  return {
    trackedObserved: true,
    submodules: false,
    untrackedDigestPresent: true,
    untrackedUnobserved: false,
    largeUntracked: false,
    lockfilesHashed: true,
    binariesDigestPresent: true,
    environmentDigestPresent: true,
    envFilePresent: false,
    secretsInvolved: false,
    inheritEnv: false,
    unverifiableInputs: false,
    stable: true,
    status: "passed",
    ...over,
  };
}

describe("computeCoverage (TRP-95)", () => {
  it("has exactly the 12 categories", () => {
    expect(Object.keys(computeCoverage(facts())).sort()).toEqual([...COVERAGE_CATEGORIES].sort());
  });

  it("clean run: exact where observed, metadata_only toolchain, unobservable for the unseen", () => {
    const c = computeCoverage(facts());
    expect(c.tracked_content).toBe("exact");
    expect(c.untracked_content).toBe("exact");
    expect(c.lockfiles).toBe("exact");
    expect(c.environment).toBe("exact");
    expect(c.platform).toBe("exact");
    expect(c.secrets).toBe("not_applicable");
    expect(c.toolchain).toBe("metadata_only");
    for (const k of ["ignored_declared_inputs", "installed_dependencies", "workspace_links", "built_artifacts", "external_state"] as const) {
      expect(c[k]).toBe("unobservable");
    }
  });

  it("tracked content is unobservable when git facts are missing or submodules exist", () => {
    expect(computeCoverage(facts({ trackedObserved: false })).tracked_content).toBe("unobservable");
    expect(computeCoverage(facts({ submodules: true })).tracked_content).toBe("unobservable");
  });

  it("untracked: large files are metadata_only; unread files are unobservable", () => {
    expect(computeCoverage(facts({ largeUntracked: true })).untracked_content).toBe("metadata_only");
    expect(computeCoverage(facts({ untrackedUnobserved: true })).untracked_content).toBe("unobservable");
    expect(computeCoverage(facts({ untrackedDigestPresent: false })).untracked_content).toBe("unobservable");
  });

  it("unobserved wins over large", () => {
    expect(computeCoverage(facts({ largeUntracked: true, untrackedUnobserved: true })).untracked_content).toBe("unobservable");
  });

  it("lockfiles unobservable when none was hashed", () => {
    expect(computeCoverage(facts({ lockfilesHashed: false })).lockfiles).toBe("unobservable");
  });

  it("toolchain unobservable when the binaries digest is missing", () => {
    expect(computeCoverage(facts({ binariesDigestPresent: false })).toolchain).toBe("unobservable");
  });

  it("environment: .env files make it metadata_only; no digest makes it unobservable", () => {
    expect(computeCoverage(facts({ envFilePresent: true })).environment).toBe("metadata_only");
    expect(computeCoverage(facts({ environmentDigestPresent: false })).environment).toBe("unobservable");
  });

  it("secrets involved or inherit_env makes secrets unobservable", () => {
    expect(computeCoverage(facts({ secretsInvolved: true })).secrets).toBe("unobservable");
    expect(computeCoverage(facts({ inheritEnv: true })).secrets).toBe("unobservable");
  });
});

describe("deriveHint (TRP-95)", () => {
  it("clean passing run needs a policy, with no reasons", () => {
    expect(deriveHint(facts())).toEqual({ eligibility_hint: "needs_policy", hint_reasons: [] });
  });

  it.each([
    ["secret_inputs", { secretsInvolved: true }],
    ["inherit_env", { inheritEnv: true }],
    ["unstable", { stable: false }],
    ["unverifiable", { unverifiableInputs: true }],
    ["untracked_metadata_only", { largeUntracked: true }],
    ["env_file_metadata_only", { envFilePresent: true }],
    ["submodules", { submodules: true }],
    ["non_passing", { status: "failed" as const }],
  ])("%s disqualifies", (reason, over) => {
    const h = deriveHint(facts(over as Partial<CoverageFacts>));
    expect(h.eligibility_hint).toBe("not_eligible");
    expect(h.hint_reasons).toContain(reason);
  });

  it("incomplete and timed_out count as non_passing", () => {
    expect(deriveHint(facts({ status: "incomplete" })).hint_reasons).toContain("non_passing");
    expect(deriveHint(facts({ status: "timed_out" })).hint_reasons).toContain("non_passing");
  });

  it("collects several reasons and uses only the fixed list", () => {
    const h = deriveHint(facts({ stable: false, secretsInvolved: true, status: "failed" }));
    expect(h.hint_reasons.length).toBeGreaterThanOrEqual(3);
    for (const r of h.hint_reasons) expect(EVIDENCE_HINT_REASONS).toContain(r);
  });

  it("metadata_only toolchain and unobservable categories alone do not disqualify", () => {
    expect(deriveHint(facts()).eligibility_hint).toBe("needs_policy");
  });
});
