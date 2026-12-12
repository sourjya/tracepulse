/**
 * Verification policy: schema and parser (TRP-97 tasks A1 and A2, ADR-007).
 *
 * A policy file says which commands are verification checks, at which tier, and which
 * input categories must have been observed exactly before a past result could ever be
 * considered for reuse. TracePulse owns this schema (owner decision D2); the policy layer
 * (Kiro Rails) owns what profiles say and ships the file as an installer template.
 *
 * Fits in the architecture: `decide()` (later task) takes the parsed policy; the loader in
 * `policy-source.ts` checks the file is tracked and unmodified before this parser sees it.
 * This module is pure: text in, result out, no I/O.
 *
 * Design rules:
 * - Fail closed. Unknown fields, unknown category names, unknown tiers, unknown origins and
 *   unknown MAJOR versions all make the policy invalid. A policy that is invalid means
 *   `fresh_required` for every command.
 * - Failure details come from a closed list and never echo input values.
 * - Cross-field tier rules (agreed with the policy layer, 2026-12-12): V0 and V1 accept
 *   local evidence; V2 and V3 need `ci` or `reviewer` origin; V4 never reuses.
 *
 * The published JSON Schema file `schemas/verification-policy.schema.json` is generated
 * from {@link policySchema} (a test keeps them equal). JSON Schema cannot express the
 * cross-field rules or uniqueness of profile ids, so the fixtures in
 * `schemas/fixtures/verification-policy/` are the full conformance contract.
 *
 * @see .kiro/specs/verification-evidence-phase2/design.md section 3
 */

import { z } from "zod";
import { COVERAGE_CATEGORIES } from "@/evidence/types.js";
import {
  POLICY_DEFAULT_MAX_AGE_HOURS,
  POLICY_MAX_AGE_HOURS_CEILING,
  POLICY_MAX_BYTES,
  POLICY_MAX_PROFILES,
  POLICY_SCHEMA_MAJOR,
} from "@/constants/evidence.js";

export { POLICY_MAX_BYTES, POLICY_MAX_PROFILES };

/** Verification tiers. Their meaning belongs to the policy layer; TracePulse copies them through. */
export const POLICY_TIERS = ["V0", "V1", "V2", "V3", "V4"] as const;

/** Evidence origins, weakest first. `ci` and `reviewer` are not produced until Phase 4. */
export const POLICY_ORIGINS = ["local", "ci", "reviewer"] as const;

const categorySchema = z.enum(COVERAGE_CATEGORIES);

/** Categories must be unique inside one list. */
const uniqueCategories = (list: readonly string[]): boolean => new Set(list).size === list.length;

/** How a profile recognizes a command. */
const matchSchema = z.strictObject({
  /** Leading argv words that identify the command (for example `["npx","vitest","run"]`). */
  argv_prefix: z.array(z.string().min(1).max(128)).min(1).max(16),
  /** When false, a command with filter flags (`-k`, `--grep`, file lists) is never matched. */
  allow_filters: z.boolean().default(false),
});

/** One verification profile. */
const profileSchema = z.strictObject({
  /** Stable identifier, unique inside the policy. */
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  tier: z.enum(POLICY_TIERS),
  match: matchSchema,
  /** `hermetic` commands may be reusable; `unknown` never are. */
  class: z.enum(["hermetic", "unknown"]),
  /** Categories that must be `exact` in a record for it to count. At least one. */
  // `.meta({ uniqueItems: true })` puts the uniqueness rule into the published JSON Schema too
  // (schema 1.1); the refine keeps it enforced by the parser.
  required_exact: z.array(categorySchema).min(1).refine(uniqueCategories, { message: "duplicate_category" }).meta({ uniqueItems: true }),
  /** Categories allowed to be `absent` instead of `exact`. Must be a subset of `required_exact` (schema 1.1). */
  allow_absent: z.array(categorySchema).refine(uniqueCategories, { message: "duplicate_category" }).meta({ uniqueItems: true }).optional(),
  /** Weakest origin that may satisfy this profile. Closed enum; unknown fails closed. */
  origin_required: z.enum(POLICY_ORIGINS),
  /** How long a record stays valid. Default 24 h, ceiling 168 h (7 days). */
  max_age_hours: z.number().int().min(1).max(POLICY_MAX_AGE_HOURS_CEILING).default(POLICY_DEFAULT_MAX_AGE_HOURS),
  /** Phase 2 reads and ignores this (shadow only). V4 must stay `off`. */
  reuse: z.enum(["off", "exact"]),
}).superRefine((p, ctx) => {
  if ((p.tier === "V2" || p.tier === "V3") && p.origin_required === "local") {
    ctx.addIssue({ code: "custom", message: "tier_needs_ci", path: ["origin_required"] });
  }
  if (p.tier === "V4" && p.reuse !== "off") {
    ctx.addIssue({ code: "custom", message: "tier_never_reuses", path: ["reuse"] });
  }
  // Schema 1.1: listing a category as allowed-absent only means something if it is required.
  if (p.allow_absent?.some((cat) => !p.required_exact.includes(cat))) {
    ctx.addIssue({ code: "custom", message: "allow_absent_not_required", path: ["allow_absent"] });
  }
});

/** The whole policy file. */
export const policySchema = z.strictObject({
  /**
   * `MAJOR.MINOR`. Readers accept the same MAJOR and any MINOR. The pattern pins MAJOR 1 so the
   * published JSON Schema rejects an unknown MAJOR too (schema 1.1). Must match POLICY_SCHEMA_MAJOR.
   */
  schema_version: z.string().regex(/^1\.\d+$/),
  profiles: z.array(profileSchema).max(POLICY_MAX_PROFILES),
}).superRefine((pol, ctx) => {
  const ids = pol.profiles.map((p) => p.id);
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: "duplicate_profile_id", path: ["profiles"] });
});

/** A validated policy. */
export type VerificationPolicy = z.infer<typeof policySchema>;

/** One validated profile. */
export type VerificationProfile = z.infer<typeof profileSchema>;

/** Closed list of failure details (never contains input values). */
export type PolicyFailureDetail = "too_large" | "not_json" | "not_object" | "unknown_major" | "schema";

/** Result of {@link parsePolicy}. */
export type PolicyParseResult =
  | { readonly ok: true; readonly policy: VerificationPolicy }
  | { readonly ok: false; readonly reason: "policy_invalid"; readonly detail: PolicyFailureDetail };

/**
 * Parse and validate a policy file's text.
 *
 * Why this shape: the decision engine needs a yes/no with a safe reason, not an exception,
 * and no failure path may leak what was in the file.
 *
 * @param text - Raw file content.
 * @returns The validated policy, or `policy_invalid` with a closed-list detail.
 */
export function parsePolicy(text: string): PolicyParseResult {
  if (Buffer.byteLength(text, "utf8") > POLICY_MAX_BYTES) return { ok: false, reason: "policy_invalid", detail: "too_large" };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, reason: "policy_invalid", detail: "not_json" };
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return { ok: false, reason: "policy_invalid", detail: "not_object" };

  // MAJOR check first so an incompatible future file is reported distinctly.
  const version = (doc as Record<string, unknown>).schema_version;
  if (typeof version === "string" && /^\d+\.\d+$/.test(version) && Number(version.split(".")[0]) !== POLICY_SCHEMA_MAJOR) {
    return { ok: false, reason: "policy_invalid", detail: "unknown_major" };
  }

  const parsed = policySchema.safeParse(doc);
  if (!parsed.success) return { ok: false, reason: "policy_invalid", detail: "schema" };
  return { ok: true, policy: parsed.data };
}
