/**
 * Coverage manifest and eligibility hint for evidence records (TRP-95, ADR-006).
 *
 * Phase 1 stored one digest of the inputs TracePulse chose to hash. Equal digests do not
 * prove equal inputs, so each record now also says how well each input category was
 * observed. Phase 2 reads this to decide; Phase 1.5 only records it.
 *
 * Fits in the architecture: the recorder builds {@link CoverageFacts} from the fingerprint
 * and the run result, then stores the output of {@link computeCoverage} and
 * {@link deriveHint} on the record. Both functions are pure (no I/O, no clock).
 *
 * Design rules:
 * - Errs toward `unobservable`/`metadata_only`: a wrong state may only cause a needless
 *   re-run later, never a false reuse.
 * - The hint is advisory. It never enables reuse (ADR-006 decision 4).
 * - Reason codes come from a fixed list (EVIDENCE_HINT_REASONS): no paths or values.
 *
 * @see docs/decisions/ADR-006-evidence-coverage-manifest.md
 * @see .kiro/specs/verification-evidence-phase1-5/design.md sections 3 and 4
 */

import type { EvidenceCoverage, EligibilityHint, EvidenceStatus } from "@/evidence/types.js";

/**
 * Observations about one run, gathered by the recorder.
 *
 * Exists so the two functions below stay pure and testable without a filesystem.
 */
export interface CoverageFacts {
  /** HEAD, tree and tracked-diff digests were all computed. */
  readonly trackedObserved: boolean;
  /** Repo has a `.gitmodules` file: submodule contents are not diffed. */
  readonly submodules: boolean;
  /** The untracked-files digest was computed. */
  readonly untrackedDigestPresent: boolean;
  /** An untracked file git listed could not be read or statted (TRP-93). */
  readonly untrackedUnobserved: boolean;
  /** An untracked file was over the large-file limit and hashed by size and mtime only. */
  readonly largeUntracked: boolean;
  /** At least one lockfile or install marker was hashed. */
  readonly lockfilesHashed: boolean;
  /** The digest of the child's node/python binaries was computed. */
  readonly binariesDigestPresent: boolean;
  /** The scrubbed environment digest was computed. */
  readonly environmentDigestPresent: boolean;
  /** A gitignored `.env*` file exists (fingerprinted by size and mtime only). */
  readonly envFilePresent: boolean;
  /** A secret-shaped variable was declared for the child. */
  readonly secretsInvolved: boolean;
  /** The caller asked the child to inherit the full environment. */
  readonly inheritEnv: boolean;
  /** Any input digest could not be computed. */
  readonly unverifiableInputs: boolean;
  /** Pre-run and post-run content digests were equal. */
  readonly stable: boolean;
  /** Derived run status. */
  readonly status: EvidenceStatus;
}

/**
 * Compute the per-category coverage manifest.
 *
 * Why these states: see design section 3. Categories TracePulse does not look at yet
 * (ignored declared inputs, installed dependencies, workspace links, built artifacts,
 * external state) are always `unobservable`; the toolchain is `metadata_only` because
 * binaries are identified by path, size and mtime, not content.
 *
 * @param f - Observations for this run.
 * @returns One state per category.
 */
export function computeCoverage(f: CoverageFacts): EvidenceCoverage {
  const untracked = f.untrackedUnobserved || !f.untrackedDigestPresent
    ? "unobservable"
    : f.largeUntracked ? "metadata_only" : "exact";
  const environment = !f.environmentDigestPresent
    ? "unobservable"
    : f.envFilePresent ? "metadata_only" : "exact";
  return {
    tracked_content: f.trackedObserved && !f.submodules ? "exact" : "unobservable",
    untracked_content: untracked,
    ignored_declared_inputs: "unobservable",
    lockfiles: f.lockfilesHashed ? "exact" : "unobservable",
    installed_dependencies: "unobservable",
    workspace_links: "unobservable",
    built_artifacts: "unobservable",
    toolchain: f.binariesDigestPresent ? "metadata_only" : "unobservable",
    environment,
    secrets: f.secretsInvolved || f.inheritEnv ? "unobservable" : "not_applicable",
    platform: "exact",
    external_state: "unobservable",
  };
}

/**
 * Derive the advisory eligibility hint and its reason codes.
 *
 * `not_eligible` means a hard disqualifier applies whatever a policy says. Otherwise
 * `needs_policy`: reuse would still need a policy naming the command class and the
 * categories it requires as `exact`. A `metadata_only` toolchain or an `unobservable`
 * category does not disqualify by itself because the policy decides what a class requires.
 *
 * @param f - Observations for this run.
 * @returns The hint and the fixed-list reasons (empty for `needs_policy`).
 */
export function deriveHint(f: CoverageFacts): { eligibility_hint: EligibilityHint; hint_reasons: string[] } {
  const reasons: string[] = [];
  if (f.secretsInvolved) reasons.push("secret_inputs");
  if (f.inheritEnv) reasons.push("inherit_env");
  if (!f.stable) reasons.push("unstable");
  if (f.unverifiableInputs) reasons.push("unverifiable");
  if (f.largeUntracked) reasons.push("untracked_metadata_only");
  if (f.envFilePresent) reasons.push("env_file_metadata_only");
  if (f.submodules) reasons.push("submodules");
  if (f.status !== "passed") reasons.push("non_passing");
  return { eligibility_hint: reasons.length > 0 ? "not_eligible" : "needs_policy", hint_reasons: reasons };
}
