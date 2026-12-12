/**
 * Evidence recorder: wraps the run_and_watch handler (TRP-92, REQ-1, REQ-6, ADR-005).
 *
 * Why a wrapper and not an edit to run-and-watch.ts: the plan forbids changing
 * run_and_watch behaviour, and a wrapper can be switched off (`TRACEPULSE_EVIDENCE=off`)
 * without touching the execution path. It also lets the fingerprint run BEFORE the
 * command (inputs as the check saw them), which the generic telemetry middleware
 * (`instrumentHandler`, runs after) cannot do.
 *
 * Contract:
 * - JSON results gain exactly one field, `execution_id` (decision D1), and ONLY when a
 *   record was actually written — an ID must always resolve to a record. Nothing else changes.
 * - `isError` or non-JSON results are returned untouched and not recorded (nothing ran).
 * - Any evidence failure is logged once per class and swallowed; the agent gets its
 *   original result.
 * - Records always go to the PROJECT's store (`<projectRoot>/.tracepulse/evidence/`,
 *   decision D3), even when `cwd` points into another repo: TracePulse never creates
 *   files in a repo it was not started in. Records carry the hashed worktree id, so the
 *   store can still tell repos apart.
 *
 * Flow: id → pre-run fingerprint → handler → post-run content digest → derived status →
 * store.append.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { join, resolve } from "node:path";
import type { Fingerprint, FingerprintInput } from "@/evidence/fingerprint.js";
import { normalizeCommand } from "@/evidence/normalize-command.js";
import { deriveStatus } from "@/evidence/status.js";
import type { EvidenceRecord, EvidenceInputs } from "@/evidence/types.js";
import { EVIDENCE_SCHEMA_V2 } from "@/evidence/types.js";
import { computeCoverage, deriveHint, type CoverageFacts } from "@/evidence/coverage.js";
import type { UnsignedRecord } from "@/evidence/store.js";
import type { TestCounts } from "@/tools/test-counts.js";
import type { EvidenceIndex } from "@/evidence/index.js";
import type { PolicyLoadResult } from "@/evidence/policy-source.js";
import { buildShadowEntry, prepareShadow, type ShadowEntry, type ShadowPrep } from "@/evidence/shadow.js";
import { EVIDENCE_SHADOW_ENV } from "@/constants/evidence.js";
import { EVIDENCE_ANALYZER_VERSION, EVIDENCE_DIR_REL, EVIDENCE_FILE_NAME, EVIDENCE_REJECTED_COMMAND_PATTERN, EVIDENCE_TOGGLE_ENV } from "@/constants/evidence.js";

/** Minimal store surface the recorder needs. */
export interface RecorderStore {
  append(record: UnsignedRecord): EvidenceRecord;
}

/**
 * Shadow mode collaborators (TRP-97). Optional: when absent, or when TRACEPULSE_EVIDENCE_SHADOW
 * is not "on", the recorder behaves exactly as before.
 */
export interface RecorderShadowDeps {
  /** Load and authorize the policy file. */
  loadPolicy(projectRoot: string): Promise<PolicyLoadResult>;
  /** The store's evidence index. Read before this run's record is appended. */
  index(): EvidenceIndex;
  /** Write one shadow entry. May return "ok", "full" or "failed"; may throw. */
  appendShadow(entry: ShadowEntry): unknown;
}

/** Injected collaborators (production wiring lives in server.ts). */
export interface RecorderDeps {
  /** Shadow mode collaborators; see {@link RecorderShadowDeps}. */
  shadow?: RecorderShadowDeps;
  /** Pre-run fingerprint (computeFingerprint bound to real deps). */
  fingerprint(input: FingerprintInput): Promise<Fingerprint>;
  /** Post-run content digest of the worktree containing cwd. */
  contentDigest(cwd: string): Promise<string | null>;
  /** Open (or reuse) the store for a records.jsonl path. */
  openStore(path: string): RecorderStore;
  /** Clock (ms). */
  now(): number;
  /** UUID generator. */
  newId(): string;
  /** Environment for the on/off toggle. */
  env: Record<string, string | undefined>;
  /** TracePulse's project root — home of the evidence store. */
  projectRoot: string;
  /**
   * Base for resolving a relative `cwd` arg. Must equal what run_and_watch uses
   * (process.cwd()) so the fingerprint looks at the directory the command really runs in.
   * Defaults to projectRoot.
   */
  cwdBase?: string;
  /** TracePulse version for `producer`. */
  version: string;
  /** Journal session id, if any. */
  sessionId: string | null;
  /** Diagnostic sink (stderr in production). */
  log(message: string): void;
}

/** The subset of run_and_watch's JSON body the record uses. */
interface RunBody {
  exit_code: number | null;
  duration_ms?: number;
  summary?: string;
  error_count?: number;
  errors?: Array<{ fingerprint?: unknown }>;
  test_counts?: TestCounts;
  [key: string]: unknown;
}

/** Parse the first text part as a JSON object, or null. */
function parseBody(result: CallToolResult): RunBody | null {
  const first = result.content?.[0] as { type?: string; text?: unknown } | undefined;
  if (!first || first.type !== "text" || typeof first.text !== "string") return null;
  try {
    const v: unknown = JSON.parse(first.text);
    if (typeof v !== "object" || v === null || Array.isArray(v) || !("exit_code" in v)) return null;
    return v as RunBody;
  } catch {
    return null;
  }
}

/** Fingerprint used when fingerprinting itself fails: everything null → unverifiable. */
function fallbackFingerprint(input: FingerprintInput): Fingerprint {
  const { secret_env_declared: secret, ...command } = normalizeCommand({
    command: input.command, cwdRel: null, declaredEnv: input.declaredEnv, inheritEnv: input.inheritEnv,
  });
  const inputs: EvidenceInputs = {
    content_digest: null, dependency_digest: null, lockfiles: {},
    local_files: {}, local_files_digest: null,
    toolchain: { node: process.version, python: null, binaries_digest: null }, environment_digest: null,
    secret_env_names_present: [], platform: { os: process.platform, arch: process.arch }, inputs_digest: null,
  };
  return {
    repo: { common_dir_id: null, worktree_id: null },
    revision: { head: null, tree: null, dirty: null, tracked_diff_digest: null, untracked_digest: null },
    command,
    inputs,
    unverifiable_inputs: true,
    flags: secret ? ["secret_env_declared", "fingerprint_failed"] : ["fingerprint_failed"],
    root: null,
  };
}

/**
 * Gather the observations the coverage manifest needs from a fingerprint and run outcome.
 *
 * Why here: coverage.ts stays pure, and the recorder is the only place that sees both the
 * pre-run fingerprint and the post-run result. A fingerprint without `observations` (older
 * or fallback) is read conservatively: the untracked state counts as unobserved.
 *
 * @param pre - Pre-run fingerprint.
 * @param stable - Whether pre-run and post-run content digests matched.
 * @param status - Derived run status.
 * @returns Facts for {@link computeCoverage} and {@link deriveHint}.
 */
export function buildCoverageFacts(pre: Fingerprint, stable: boolean, status: CoverageFacts["status"]): CoverageFacts {
  const obs = pre.observations;
  return {
    trackedObserved: pre.revision.head !== null && pre.revision.tree !== null && pre.revision.tracked_diff_digest !== null,
    submodules: obs?.submodules ?? false,
    untrackedDigestPresent: pre.revision.untracked_digest !== null,
    untrackedUnobserved: obs ? obs.untracked_unobserved : true,
    largeUntracked: pre.flags.includes("large_untracked"),
    lockfilesHashed: pre.inputs.dependency_digest !== null,
    binariesDigestPresent: pre.inputs.toolchain.binaries_digest !== null,
    environmentDigestPresent: pre.inputs.environment_digest !== null,
    envFilePresent: obs?.env_file_present ?? Object.keys(pre.inputs.local_files).length > 0,
    secretsInvolved: pre.flags.includes("secret_env_declared"),
    inheritEnv: pre.flags.includes("inherit_env"),
    unverifiableInputs: pre.unverifiable_inputs || obs === undefined,
    stable,
    status,
  };
}

/**
 * Wrap a run_and_watch handler so each execution is recorded as evidence.
 *
 * @param handler - The original handler (unchanged).
 * @param deps - Injected collaborators.
 * @returns Handler with identical behaviour plus `execution_id` and a side-effect record.
 */
export function withEvidence(
  handler: (args: Record<string, unknown>) => Promise<CallToolResult>,
  deps: RecorderDeps,
): (args: Record<string, unknown>) => Promise<CallToolResult> {
  const loggedClasses = new Set<string>();
  const logOnce = (cls: string, err: unknown): void => {
    if (loggedClasses.has(cls)) return;
    loggedClasses.add(cls);
    deps.log(`[tracepulse] evidence: ${cls}: ${err instanceof Error ? err.message : String(err)}`);
  };

  return async (args: Record<string, unknown>): Promise<CallToolResult> => {
    const id = deps.newId();
    const command = typeof args.command === "string" ? args.command : "";
    // Skip all evidence work for commands run_and_watch rejects before running anything
    // (missing command, shell metacharacters): no fingerprint latency on a refusal.
    const enabled = deps.env[EVIDENCE_TOGGLE_ENV] !== "off"
      && command.trim().length > 0
      && !EVIDENCE_REJECTED_COMMAND_PATTERN.test(command);
    const cwdBase = deps.cwdBase ?? deps.projectRoot;
    const cwd = typeof args.cwd === "string" ? resolve(cwdBase, args.cwd) : cwdBase;
    const fpInput: FingerprintInput = {
      cwd,
      command,
      declaredEnv: args.env as Record<string, string> | undefined,
      inheritEnv: args.inherit_env === true,
    };

    // Pre-run fingerprint: inputs as the check is about to see them.
    let pre: Fingerprint | null = null;
    let fingerprintMs = 0;
    if (enabled) {
      const t0 = deps.now();
      try {
        pre = await deps.fingerprint(fpInput);
      } catch (err) {
        logOnce("fingerprint", err);
        pre = fallbackFingerprint(fpInput);
      }
      fingerprintMs = deps.now() - t0;
    }

    // Shadow mode (TRP-97): decide BEFORE the run, so the decision cannot see this run's result.
    // The command runs below exactly as it would without shadow mode. Any failure is logged
    // once and ignored.
    let shadowPrep: ShadowPrep | null = null;
    if (enabled && pre && deps.shadow && deps.env[EVIDENCE_SHADOW_ENV] === "on") {
      try {
        const policy = await deps.shadow.loadPolicy(deps.projectRoot);
        shadowPrep = prepareShadow({ policy, fingerprint: pre, index: deps.shadow.index(), now: deps.now() });
      } catch (err) {
        logOnce("shadow", err);
      }
    }

    const startedAt = deps.now();
    const result = await handler(args);
    const finishedAt = deps.now();

    if (result.isError) return result;
    const body = parseBody(result);
    if (!body) return result;

    let recorded = false;
    if (enabled && pre) {
      try {
        const flags = [...pre.flags];
        // `stable` (TRP-95): true only when the content digest was computed before the run
        // and is identical after it. A missing digest cannot prove stability. Limit: a change
        // made and reverted during the run (A-B-A) is not detected (safety review F8).
        let stable = false;
        if (pre.inputs.content_digest !== null) {
          let post: string | null = null;
          try { post = await deps.contentDigest(cwd); } catch (err) { logOnce("post-digest", err); }
          if (post !== pre.inputs.content_digest) flags.push("inputs_mutated_during_run");
          else stable = true;
        }
        const status = deriveStatus({ exit_code: body.exit_code, summary: body.summary, test_counts: body.test_counts ?? null }, pre.command.argv);
        const facts = buildCoverageFacts(pre, stable, status);
        const hint = deriveHint(facts);
        const record: UnsignedRecord = {
          schema: EVIDENCE_SCHEMA_V2,
          execution_id: id,
          origin: "local",
          producer: { tool: "run_and_watch", tracepulse_version: deps.version, session_id: deps.sessionId },
          repo: pre.repo,
          revision: pre.revision,
          command: pre.command,
          scope: { kind: "worktree", paths: [] },
          inputs: pre.inputs,
          unverifiable_inputs: pre.unverifiable_inputs,
          external_state: { class: "unknown", source: "default", flags },
          result: {
            status,
            exit_code: body.exit_code,
            test_counts: body.test_counts ?? null,
            error_count: typeof body.error_count === "number" ? body.error_count : 0,
            // Fingerprints only (no messages): run_and_watch returns at most 10 errors.
            error_fingerprints: (body.errors ?? []).map((e) => e.fingerprint).filter((f): f is string => typeof f === "string"),
            started_at: new Date(startedAt).toISOString(),
            finished_at: new Date(finishedAt).toISOString(),
            duration_ms: typeof body.duration_ms === "number" ? body.duration_ms : finishedAt - startedAt,
          },
          timing: { fingerprint_ms: fingerprintMs },
          // Shadow mode only (the policy is loaded only then): profile summary and policy digest (gap G3).
          policy: shadowPrep?.decision.policy ? { profile_id: shadowPrep.decision.policy.profile_id, tier: shadowPrep.decision.policy.tier } : null,
          ...(shadowPrep?.policyDigest ? { policy_digest: shadowPrep.policyDigest } : {}),
          refs: null,
          coverage: computeCoverage(facts),
          analyzer_version: EVIDENCE_ANALYZER_VERSION,
          stable,
          eligibility_hint: hint.eligibility_hint,
          hint_reasons: hint.hint_reasons,
        };
        deps.openStore(join(deps.projectRoot, EVIDENCE_DIR_REL, EVIDENCE_FILE_NAME)).append(record);
        recorded = true;

        // Shadow entry: compare the decision made before the run with what the run produced.
        if (shadowPrep && deps.shadow) {
          try {
            const outcome = deps.shadow.appendShadow(buildShadowEntry(shadowPrep, {
              executionId: id, status, inputsDigest: pre.inputs.inputs_digest, now: deps.now(),
            }));
            if (outcome === "failed" || outcome === "full") logOnce(`shadow-${outcome}`, new Error(`shadow log ${outcome}`));
          } catch (err) {
            logOnce("shadow-write", err);
          }
        }
      } catch (err) {
        logOnce("record", err);
      }
    }

    if (!recorded) return result;
    const [first, ...rest] = result.content;
    return { ...result, content: [{ ...(first as object), type: "text", text: JSON.stringify({ ...body, execution_id: id }) }, ...rest] as CallToolResult["content"] };
  };
}
