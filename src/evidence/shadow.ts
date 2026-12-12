/**
 * Shadow mode: compare a would-be decision with what a real run produced (TRP-97 task D1).
 *
 * Why it exists: before any reuse is allowed, the decision engine must run on real traffic
 * and be checked against fresh results. In shadow mode the recorder computes the decision
 * BEFORE the run, runs the command exactly as always, then writes one entry saying whether
 * the decision would have been safe. Nothing here changes what the agent sees or what runs.
 *
 * Fits in the architecture: `recorder.ts` calls {@link prepareShadow} after the pre-run
 * fingerprint and {@link buildShadowEntry} plus {@link appendShadowEntry} after the record is
 * written. Entries go to a separate append-only file (`shadow.jsonl`), not into the
 * hash-chained evidence store, because they are measurements, not evidence.
 *
 * Verdicts (ADR-007 design section 6, refined):
 * - `agree`: a refusal, or a reusable decision whose fresh result matched.
 * - `outcome_miss`: reusable decision, but the fresh run's status differs from the candidate's.
 * - `validity_miss`: reusable decision while a REQUIRED input category differs. This should be
 *   impossible by construction (it is the same comparison the decision used), so it is a
 *   tripwire. Real traffic cannot see inputs the fingerprint misses; the mutation benchmark
 *   harness is the actual proof of validity.
 * `needless_refusal` marks refusals where everything was identical and passed: a usefulness
 * signal, not an error.
 *
 * Entries hold enums, ids, digests, numbers and timestamps. No path, command text or value.
 */

import { appendFileSync, existsSync, statSync } from "node:fs";
import { decide, firstRequiredChange, type Decision } from "@/evidence/decide.js";
import type { Fingerprint } from "@/evidence/fingerprint.js";
import { indexKeyFor, type EvidenceIndex } from "@/evidence/index.js";
import type { PolicyLoadResult } from "@/evidence/policy-source.js";
import { ensureDir } from "@/evidence/store.js";
import type { CoverageCategory, EvidenceStatus } from "@/evidence/types.js";
import { EVIDENCE_SHADOW_MAX_BYTES, EVIDENCE_SHADOW_SCHEMA } from "@/constants/evidence.js";

/** What is known before the run. */
export interface ShadowPrep {
  readonly decision: Decision;
  /** Whole inputs digest of the candidate record, when one was found. */
  readonly candidateInputsDigest: string | null;
  /** Duration of the candidate's run: what a reuse would have saved. */
  readonly candidateDurationMs: number | null;
  /** First required category that differs while the decision said reusable (should never be set). */
  readonly requiredDiffers: CoverageCategory | null;
  /** Time the decision took, milliseconds. */
  readonly lookupMs: number;
  /** sha256 of the loaded policy file, when a policy was loaded and authorized. */
  readonly policyDigest?: string | null;
}

/** What is known after the run. */
export interface ShadowOutcome {
  readonly executionId: string;
  readonly status: EvidenceStatus;
  /** Whole inputs digest of this run (from the pre-run fingerprint). */
  readonly inputsDigest: string | null;
  /** Clock, milliseconds since the epoch. */
  readonly now: number;
}

/** One line of `shadow.jsonl`. */
export interface ShadowEntry {
  readonly schema: typeof EVIDENCE_SHADOW_SCHEMA;
  readonly execution_id: string;
  readonly ts: string;
  readonly decision: string;
  readonly reason: string;
  readonly profile_id: string | null;
  readonly tier: string | null;
  readonly candidate_id: string | null;
  readonly fresh_status: EvidenceStatus;
  readonly fresh_inputs_digest: string | null;
  readonly candidate_inputs_digest: string | null;
  readonly verdict: "agree" | "outcome_miss" | "validity_miss";
  readonly needless_refusal: boolean;
  readonly lookup_ms: number;
  readonly potential_avoided_ms: number;
}

/**
 * Compute the decision before the run.
 *
 * @param args.policy - Result of loading the policy.
 * @param args.fingerprint - The pre-run fingerprint (the inputs as they are now).
 * @param args.index - Evidence index, read BEFORE this run's record is appended.
 * @param args.now - Clock, milliseconds.
 * @returns Decision plus what the comparison later needs. Never throws.
 */
export function prepareShadow(args: { policy: PolicyLoadResult; fingerprint: Fingerprint; index: EvidenceIndex; now: number }): ShadowPrep {
  const t0 = performance.now();
  const { policy, fingerprint, index, now } = args;
  const decision = decide({ argv: fingerprint.command.argv, policy, current: fingerprint, index, now });
  const rec = index.lookup(indexKeyFor(fingerprint.repo, fingerprint.command))[0] ?? null;

  let requiredDiffers: CoverageCategory | null = null;
  if (decision.decision === "valid_reusable" && policy.ok && rec && decision.policy) {
    const profile = policy.policy.profiles.find((p) => p.id === decision.policy?.profile_id);
    if (profile) requiredDiffers = firstRequiredChange(profile, rec, fingerprint)?.category ?? null;
  }
  return {
    decision,
    candidateInputsDigest: rec?.inputs.inputs_digest ?? null,
    candidateDurationMs: rec?.result.duration_ms ?? null,
    requiredDiffers,
    lookupMs: Math.round(performance.now() - t0),
    policyDigest: policy.ok ? policy.digest : null,
  };
}

/**
 * Build the entry once the run has finished.
 *
 * @param prep - What was known before the run.
 * @param outcome - What the run produced.
 * @returns The entry to append.
 */
export function buildShadowEntry(prep: ShadowPrep, outcome: ShadowOutcome): ShadowEntry {
  const d = prep.decision;
  const reusable = d.decision === "valid_reusable";
  let verdict: ShadowEntry["verdict"] = "agree";
  if (reusable) {
    if (prep.requiredDiffers) verdict = "validity_miss";
    else if (d.candidate && d.candidate.status !== outcome.status) verdict = "outcome_miss";
  }
  const needless = !reusable && d.candidate !== null && d.candidate.status === "passed" && outcome.status === "passed"
    && prep.candidateInputsDigest !== null && prep.candidateInputsDigest === outcome.inputsDigest;
  return {
    schema: EVIDENCE_SHADOW_SCHEMA,
    execution_id: outcome.executionId,
    ts: new Date(outcome.now).toISOString(),
    decision: d.decision,
    reason: d.reason,
    profile_id: d.policy?.profile_id ?? null,
    tier: d.policy?.tier ?? null,
    candidate_id: d.candidate?.execution_id ?? null,
    fresh_status: outcome.status,
    fresh_inputs_digest: outcome.inputsDigest,
    candidate_inputs_digest: prep.candidateInputsDigest,
    verdict,
    needless_refusal: needless,
    lookup_ms: prep.lookupMs,
    potential_avoided_ms: reusable ? (prep.candidateDurationMs ?? 0) : 0,
  };
}

/**
 * Append one entry to the shadow log.
 *
 * Creates the private evidence directory if needed (same rules as the store), stops writing
 * once the log reaches its size cap, and never throws.
 *
 * @param path - Absolute path of `shadow.jsonl`.
 * @param entry - Entry to append.
 * @returns `ok`, `full` (cap reached, nothing written) or `failed`.
 */
export function appendShadowEntry(path: string, entry: ShadowEntry): "ok" | "full" | "failed" {
  try {
    ensureDir(path);
    if (existsSync(path) && statSync(path).size >= EVIDENCE_SHADOW_MAX_BYTES) return "full";
    appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return "ok";
  } catch {
    return "failed";
  }
}
