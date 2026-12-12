/**
 * Verification evidence decision engine (TRP-97 task B3, ADR-007, design section 4).
 *
 * Given a command, the loaded policy, the current inputs and the evidence index, answer one
 * of five things: `valid_reusable`, `invalidated`, `missing`, `not_eligible` or
 * `fresh_required`, with a closed-list reason. The function is pure and runs nothing.
 *
 * Fits in the architecture: the read-only tool `get_verification_evidence` and shadow mode
 * both call {@link decide}. Phase 2 never acts on `valid_reusable`; reuse stays off.
 *
 * Design rules:
 * - Ordered: the first rule that fires decides. `valid_reusable` needs all 19 to pass.
 * - Conservative: anything unknown, unreadable or unexpected means a fresh run. Any
 *   exception becomes `fresh_required` / `internal_error`.
 * - Per-category comparison against the current inputs, using only the categories the
 *   policy profile requires as exact. A single digest is never the proof (safety review).
 * - Output holds enums, ids, digests-free summaries and timestamps. No paths, no command
 *   text, no values.
 *
 * @see .kiro/specs/verification-evidence-phase2/design.md section 4
 * @see docs/research/verification-evidence-phase2-safety-review.md section 4
 */

import type { Fingerprint } from "@/evidence/fingerprint.js";
import type { EvidenceIndex } from "@/evidence/index.js";
import { indexKeyFor } from "@/evidence/index.js";
import type { PolicyLoadResult } from "@/evidence/policy-source.js";
import type { VerificationProfile } from "@/evidence/policy.js";
import { hashRecord } from "@/evidence/store.js";
import { COVERAGE_CATEGORIES, EVIDENCE_SCHEMA_V2, type CoverageCategory, type EvidenceRecord } from "@/evidence/types.js";
import {
  EVIDENCE_ANALYZER_VERSION,
  POLICY_MAX_AGE_HOURS_CEILING,
} from "@/constants/evidence.js";

/** The five answers. */
export type DecisionKind = "valid_reusable" | "invalidated" | "missing" | "not_eligible" | "fresh_required";

/** What an agent should do with the answer. Only `valid_reusable` allows `may_reuse`. */
export type DecisionAction = "may_reuse" | "run_fresh";

/** Everything {@link decide} needs, injected so the function stays pure. */
export interface DecideContext {
  /** Normalized argv of the command being asked about. */
  readonly argv: readonly string[];
  /** Optional profile id to use instead of matching by command prefix. */
  readonly profileId?: string;
  /** Result of loading the policy (design rules 1 to 3). */
  readonly policy: PolicyLoadResult;
  /** Fingerprint of the inputs as they are now; null when it could not be computed. */
  readonly current: Fingerprint | null;
  /** Evidence index to take the candidate from. */
  readonly index: EvidenceIndex;
  /** Clock, milliseconds since the epoch. */
  readonly now: number;
  /** Analyzer versions this reader trusts. Defaults to the current version only. */
  readonly acceptedAnalyzerVersions?: readonly number[];
  /** Integrity check for the candidate record. Defaults to {@link verifyRecordHash}. */
  readonly verifyRecord?: (r: EvidenceRecord) => boolean;
}

/** The answer. Never contains a path, command text or env value. */
export interface Decision {
  readonly decision: DecisionKind;
  /** Closed-list reason code (EVIDENCE_DECISION_REASONS). */
  readonly reason: string;
  readonly action: DecisionAction;
  /** Name of the first input category that differs (rule 15 only). */
  readonly first_differing?: CoverageCategory;
  /** Policy that applied, or null when none could be loaded. */
  readonly policy: { profile_id: string; tier: string; authorized: true; schema_version: string } | null;
  /** The record the answer is about, when one was found. */
  readonly candidate: {
    execution_id: string; origin: string; status: string; finished_at: string; age_ms: number; analyzer_version: number | null;
  } | null;
  /** Categories that blocked rule 13. */
  readonly coverage_gaps: string[];
}

/** Evidence origin strength, weakest first. A record satisfies a profile when its rank is at least the required one. */
const ORIGIN_RANK: Readonly<Record<string, number>> = { local: 0, ci: 1, reviewer: 2 };

/** A record finished this far in the future is treated as clock trouble, not as fresh. */
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

/**
 * Check a record's own hash (its content against `integrity.record_hash`).
 *
 * Full chain verification needs the whole file; this catches an edited record, which is the
 * case that matters for one candidate. A chain break elsewhere does not change this record.
 *
 * @param record - Record read from disk.
 * @returns True when the stored hash matches the content and the stated previous link.
 */
export function verifyRecordHash(record: EvidenceRecord): boolean {
  try {
    const { integrity, ...rest } = record;
    return hashRecord(rest, integrity.prev_record_hash) === integrity.record_hash;
  } catch {
    return false;
  }
}

/**
 * Pick the profile for a command.
 *
 * @param profiles - Profiles of the loaded policy.
 * @param argv - Command argv.
 * @param profileId - Optional explicit profile id.
 * @returns The profile, or null when none applies.
 */
function selectProfile(profiles: readonly VerificationProfile[], argv: readonly string[], profileId: string | undefined): VerificationProfile | null {
  const matches = (p: VerificationProfile): boolean => p.match.argv_prefix.every((word, i) => argv[i] === word);
  if (profileId !== undefined) {
    const named = profiles.find((p) => p.id === profileId);
    return named && matches(named) ? named : null;
  }
  return profiles.find(matches) ?? null;
}

/**
 * Compare one required category between a record and the current inputs.
 *
 * Only categories TracePulse can observe are compared. The others cannot be `exact` in any
 * record today, so rule 13 has already stopped them.
 *
 * @param cat - Category to compare.
 * @param rec - Candidate record.
 * @param cur - Current fingerprint.
 * @returns The change reason code, or null when equal (or not comparable).
 */
function differs(cat: CoverageCategory, rec: EvidenceRecord, cur: Fingerprint): string | null {
  switch (cat) {
    case "tracked_content":
      return rec.revision.head !== cur.revision.head || rec.revision.tree !== cur.revision.tree
        || rec.revision.tracked_diff_digest !== cur.revision.tracked_diff_digest ? "content_changed" : null;
    case "untracked_content":
      return rec.revision.untracked_digest !== cur.revision.untracked_digest ? "content_changed" : null;
    case "lockfiles":
      return rec.inputs.dependency_digest !== cur.inputs.dependency_digest ? "lockfile_changed" : null;
    case "toolchain":
      return rec.inputs.toolchain.binaries_digest !== cur.inputs.toolchain.binaries_digest
        || rec.inputs.toolchain.node !== cur.inputs.toolchain.node
        || rec.inputs.toolchain.python !== cur.inputs.toolchain.python ? "toolchain_changed" : null;
    case "environment":
      return rec.inputs.environment_digest !== cur.inputs.environment_digest
        || rec.inputs.local_files_digest !== cur.inputs.local_files_digest ? "env_changed" : null;
    case "platform":
      return rec.inputs.platform.os !== cur.inputs.platform.os || rec.inputs.platform.arch !== cur.inputs.platform.arch ? "platform_changed" : null;
    default:
      return null;
  }
}

/**
 * First required category (in manifest order) whose inputs differ between a record and now.
 *
 * Shared by rule 15 and by shadow mode's tripwire, so both judge "differs" the same way.
 *
 * @param profile - Profile whose `required_exact` lists the categories to compare.
 * @param rec - Candidate record.
 * @param cur - Current fingerprint.
 * @returns The category and its change reason, or null when every required category matches.
 */
export function firstRequiredChange(profile: VerificationProfile, rec: EvidenceRecord, cur: Fingerprint): { category: CoverageCategory; reason: string } | null {
  const required = new Set<string>(profile.required_exact);
  for (const cat of COVERAGE_CATEGORIES) {
    if (!required.has(cat)) continue;
    const reason = differs(cat, rec, cur);
    if (reason) return { category: cat, reason };
  }
  return null;
}

/** Build a non-reusable answer. */
function answer(
  decision: Exclude<DecisionKind, "valid_reusable">,
  reason: string,
  extra: Partial<Pick<Decision, "first_differing" | "policy" | "candidate" | "coverage_gaps">> = {},
): Decision {
  return { decision, reason, action: "run_fresh", policy: null, candidate: null, coverage_gaps: [], ...extra };
}

/** Summarize a record for the response (no inputs, paths or values). */
function summarize(r: EvidenceRecord, now: number): NonNullable<Decision["candidate"]> {
  return {
    execution_id: r.execution_id,
    origin: r.origin,
    status: r.result.status,
    finished_at: r.result.finished_at,
    age_ms: now - Date.parse(r.result.finished_at),
    analyzer_version: typeof r.analyzer_version === "number" ? r.analyzer_version : null,
  };
}

/**
 * Decide whether a past verification result may be reused. Pure; never throws.
 *
 * @param c - Injected context (policy, current inputs, index, clock).
 * @returns The decision. Anything unexpected becomes `fresh_required` / `internal_error`.
 */
export function decide(c: DecideContext): Decision {
  try {
    return decideOrThrow(c);
  } catch {
    return answer("fresh_required", "internal_error");
  }
}

/** The rule engine proper; {@link decide} wraps it so any exception fails closed. */
function decideOrThrow(c: DecideContext): Decision {
  // Rules 1 to 3: the policy must exist, parse and be the committed one.
  if (!c.policy.ok) return answer("fresh_required", c.policy.reason);
  const loaded = c.policy;

  // Rule 4: a profile must apply to this command.
  const profile = selectProfile(loaded.policy.profiles, c.argv, c.profileId);
  if (!profile) return answer("fresh_required", "no_profile");
  const policyInfo = { profile_id: profile.id, tier: profile.tier, authorized: true as const, schema_version: loaded.policy.schema_version };
  const fail = (d: Exclude<DecisionKind, "valid_reusable">, reason: string, extra: Parameters<typeof answer>[2] = {}): Decision =>
    answer(d, reason, { policy: policyInfo, ...extra });

  // Tier V4 never reuses (agreed with the policy layer).
  if (profile.tier === "V4") return fail("not_eligible", "tier_never_reuses");

  // Rule 5: hermetic class, and no scope-narrowing arguments unless the profile allows them.
  if (profile.class !== "hermetic") return fail("not_eligible", "class_not_hermetic");
  if (!profile.match.allow_filters && c.argv.length > profile.match.argv_prefix.length) return fail("not_eligible", "filtered_scope");

  // Rule 6: the inputs as they are now must be known.
  if (!c.current || c.current.unverifiable_inputs) return fail("fresh_required", "unverifiable_now");
  const cur = c.current;

  // Rule 7: a record for this worktree, directory and command.
  const key = indexKeyFor(cur.repo, cur.command);
  const rec = c.index.lookup(key)[0];
  if (!rec) return fail("missing", "no_record");
  const candidate = summarize(rec, c.now);
  const failWith = (d: Exclude<DecisionKind, "valid_reusable">, reason: string, extra: Parameters<typeof answer>[2] = {}): Decision =>
    fail(d, reason, { candidate, ...extra });

  // Rule 8: v1 records carry no coverage and are never eligible.
  if (rec.schema !== EVIDENCE_SCHEMA_V2 || !rec.coverage) return failWith("not_eligible", "schema_v1");

  // Rule 9: the analyzer that wrote the record must be one this reader trusts.
  const accepted = c.acceptedAnalyzerVersions ?? [EVIDENCE_ANALYZER_VERSION];
  if (typeof rec.analyzer_version !== "number" || !accepted.includes(rec.analyzer_version)) return failWith("invalidated", "analyzer_changed");

  // Rule 10: the evidence origin must be at least as strong as the profile asks.
  if ((ORIGIN_RANK[rec.origin] ?? -1) < (ORIGIN_RANK[profile.origin_required] ?? Number.MAX_SAFE_INTEGER)) return failWith("fresh_required", "origin_insufficient");

  // Rule 11: only a pass can be reused.
  if (rec.result.status !== "passed") return failWith("invalidated", "last_not_passed");

  // Rule 12: the recorder's own disqualifiers (secrets, inherit_env, unstable, unverifiable, ...).
  if (rec.eligibility_hint !== "needs_policy" || rec.stable !== true) {
    return failWith("not_eligible", rec.hint_reasons?.[0] ?? "unstable");
  }

  // Rule 13: every required category must have been observed exactly.
  // `not_applicable` satisfies a category (it does not apply to this run); `absent` only when allowed.
  const allowAbsent = new Set(profile.allow_absent ?? []);
  const gaps = profile.required_exact.filter((cat) => {
    const state = rec.coverage?.[cat];
    return !(state === "exact" || state === "not_applicable" || (state === "absent" && allowAbsent.has(cat)));
  });
  if (gaps.length > 0) return failWith("fresh_required", "capture_incomplete", { coverage_gaps: gaps });

  // Rule 14: the record must be intact.
  const verify = c.verifyRecord ?? verifyRecordHash;
  if (!verify(rec)) return failWith("not_eligible", "unverifiable_record");

  // Rule 15: required categories must match the current inputs, compared one by one.
  const changed = firstRequiredChange(profile, rec, cur);
  if (changed) return failWith("invalidated", changed.reason, { first_differing: changed.category });

  // Rule 16: a policy edited since the record was written invalidates it (when the record says which).
  if (typeof rec.policy_digest === "string" && c.policy.ok && rec.policy_digest !== c.policy.digest) return failWith("invalidated", "policy_changed");

  // Rule 17: age. A record finished in the future points to a clock problem.
  const ageMs = c.now - Date.parse(rec.result.finished_at);
  if (Number.isNaN(ageMs) || ageMs < -CLOCK_SKEW_TOLERANCE_MS) return failWith("invalidated", "clock_skew");
  const maxAgeMs = Math.min(profile.max_age_hours, POLICY_MAX_AGE_HOURS_CEILING) * 3_600_000;
  if (ageMs > maxAgeMs) return failWith("invalidated", "expired");

  // Rule 18: the same inputs have both passed and failed: a flaky check is never reusable.
  if (c.index.isFlaky(key, rec.inputs.inputs_digest)) return failWith("not_eligible", "flaky");

  // Rule 19: nothing stands in the way.
  return {
    decision: "valid_reusable", reason: "inputs_identical", action: "may_reuse",
    policy: policyInfo, candidate, coverage_gaps: [],
  };
}
