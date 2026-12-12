/**
 * Sanitized verification metrics from shadow entries (TRP-97 task D2, design section 7).
 *
 * Pure rollup and a per-decision event for the consumers of usage and profiler telemetry.
 * Output holds counts, durations, closed-list enums and the profile id only: no command
 * text, paths, env values, run ids or source content.
 *
 * Fits in the architecture: nothing writes these anywhere yet. Wiring into the journal or an
 * external consumer waits for the consumers' interface (handed off in the ticket), so these
 * two functions are the contract. `actual_avoided_ms` is always 0 until Phase 3 exists.
 */

import type { ShadowEntry } from "@/evidence/shadow.js";

/** Rollup of a list of shadow entries. */
export interface VerificationSummary {
  readonly requests: number;
  readonly by_decision: Record<string, number>;
  readonly by_reason: Record<string, number>;
  readonly by_verdict: Record<string, number>;
  /** Safety alarms: both must stay zero for the gate (ADR-007). */
  readonly false_reuse: { readonly validity_misses: number; readonly outcome_misses: number };
  /** Refusals where everything was identical and passed (usefulness, not an error). */
  readonly needless_refusals: number;
  readonly lookup_ms: { readonly p50: number | null; readonly p95: number | null };
  /** What reuse would have saved, in milliseconds (estimate). */
  readonly potential_avoided_ms: number;
  /** What reuse actually saved. Always 0 until Phase 3. */
  readonly actual_avoided_ms: number;
}

/** The per-decision event (name agreed in the plan). */
export interface VerificationDecisionEvent {
  readonly type: "verification.decision";
  readonly decision: string;
  readonly reason: string;
  readonly profile_id: string | null;
  readonly tier: string | null;
  readonly lookup_ms: number;
  readonly potential_avoided_ms: number;
  readonly actual_avoided_ms: number;
}

const bump = (m: Record<string, number>, k: string): void => { m[k] = (m[k] ?? 0) + 1; };

/** Nearest-rank percentile of a sorted list, or null when empty. */
function pct(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/**
 * Summarize shadow entries.
 *
 * @param entries - Entries read from `shadow.jsonl`.
 * @returns Sanitized counters.
 */
export function summarizeVerification(entries: readonly ShadowEntry[]): VerificationSummary {
  const by_decision: Record<string, number> = {};
  const by_reason: Record<string, number> = {};
  const by_verdict: Record<string, number> = {};
  const lookups: number[] = [];
  let needless = 0;
  let potential = 0;
  for (const e of entries) {
    bump(by_decision, e.decision);
    bump(by_reason, e.reason);
    bump(by_verdict, e.verdict);
    lookups.push(e.lookup_ms);
    if (e.needless_refusal) needless++;
    potential += e.potential_avoided_ms;
  }
  lookups.sort((a, b) => a - b);
  return {
    requests: entries.length,
    by_decision, by_reason, by_verdict,
    false_reuse: { validity_misses: by_verdict.validity_miss ?? 0, outcome_misses: by_verdict.outcome_miss ?? 0 },
    needless_refusals: needless,
    lookup_ms: { p50: pct(lookups, 50), p95: pct(lookups, 95) },
    potential_avoided_ms: potential,
    actual_avoided_ms: 0,
  };
}

/**
 * Build the `verification.decision` event for one shadow entry.
 *
 * @param e - A shadow entry.
 * @returns The sanitized event.
 */
export function toDecisionEvent(e: ShadowEntry): VerificationDecisionEvent {
  return {
    type: "verification.decision", decision: e.decision, reason: e.reason, profile_id: e.profile_id, tier: e.tier,
    lookup_ms: e.lookup_ms, potential_avoided_ms: e.potential_avoided_ms, actual_avoided_ms: 0,
  };
}
