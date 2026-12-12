/**
 * get_verification_evidence: read-only question "may I reuse a past verification result?"
 * (TRP-97 task C1, ADR-007, design section 2).
 *
 * Fits in the architecture: the tool loads the policy, fingerprints the inputs as they are now
 * (the same fingerprint `run_and_watch` records), takes the candidate record from the
 * in-memory evidence index and asks the pure decision engine. It never runs the command and
 * never writes a file. `run_and_watch` is unchanged and always runs what it is asked: a
 * `valid_reusable` answer is information, not a skip.
 *
 * Design rules:
 * - Fail closed. Anything that goes wrong becomes `fresh_required` (never a reusable answer).
 * - Do no needless work: without a usable policy the fingerprint is not computed and the
 *   store is not opened.
 * - The working directory must resolve inside the project (same containment idea as the
 *   evidence store: TracePulse never reaches into another tree).
 * - The response holds enums, ids, timestamps and booleans only. No path, command text or
 *   env value. `impact_hint` is accepted and ignored; the response says so.
 *
 * @see .kiro/specs/verification-evidence-phase2/design.md section 2
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { decide, type Decision } from "@/evidence/decide.js";
import type { Fingerprint, FingerprintInput } from "@/evidence/fingerprint.js";
import type { EvidenceIndex } from "@/evidence/index.js";
import { normalizeCommand } from "@/evidence/normalize-command.js";
import type { PolicyLoadResult } from "@/evidence/policy-source.js";
import { EVIDENCE_DIR_REL, EVIDENCE_FILE_NAME } from "@/constants/evidence.js";

/** Longest command string accepted. Far above any real check; bounds work on hostile input. */
const MAX_COMMAND_CHARS = 4096;

/** Shape of an opaque reference (ticket alias or `<stream>/<milestone>`); never resolved. */
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;

/** Collaborators, injected by server.ts (and by fakes in tests). */
export interface VerificationEvidenceDeps {
  /** TracePulse's project root: home of the policy file and the evidence store. */
  readonly projectRoot: string;
  /** Base for a relative `cwd` argument. Defaults to `projectRoot`. */
  readonly cwdBase?: string;
  /** The same fingerprint `run_and_watch` computes before a run. */
  fingerprint(input: FingerprintInput): Promise<Fingerprint>;
  /** Load and authorize the policy file. */
  loadPolicy(projectRoot: string): Promise<PolicyLoadResult>;
  /** Open (or reuse) the evidence store for a records.jsonl path. Read side only. */
  openStore(path: string): { index(): EvidenceIndex };
  /** Clock, milliseconds. */
  now(): number;
  /** Diagnostic sink. */
  log(message: string): void;
  /**
   * Resolve symlinks (TRP-100). Containment is checked on real paths, because the
   * fingerprint reads the real tree. Throws when the path does not exist. Defaults to
   * `fs.realpathSync`.
   */
  realpath?(path: string): string;
}

/** Build a JSON text result. */
function json(body: unknown, isError = false): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(body) }], ...(isError ? { isError: true } : {}) };
}

/** Build an error result with a fixed, value-free message. */
function refuse(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** True when `p` is inside `root` (or equal to it). */
function isInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Index that opens the store only when the decision engine first asks for a record.
 *
 * Why: most `fresh_required` answers stop before any lookup, and opening a large store
 * costs time and memory.
 */
function lazyIndex(open: () => EvidenceIndex): EvidenceIndex {
  let real: EvidenceIndex | null = null;
  const get = (): EvidenceIndex => (real ??= open());
  return {
    add: (r) => get().add(r),
    lookup: (k) => get().lookup(k),
    isFlaky: (k, d) => get().isFlaky(k, d),
    keyCount: () => get().keyCount(),
  };
}

/**
 * Handle one call.
 *
 * @param args - Raw tool arguments (already shaped by the MCP input schema, re-checked here).
 * @param deps - Injected collaborators.
 * @returns The decision as JSON, or an error result for invalid input.
 */
export async function handleGetVerificationEvidence(args: Record<string, unknown>, deps: VerificationEvidenceDeps): Promise<CallToolResult> {
  const started = performance.now();
  const command = args.command;
  if (typeof command !== "string" || command.trim().length === 0) return refuse("command is required");
  if (command.length > MAX_COMMAND_CHARS) return refuse("command is too long");

  // Resolve the working directory the same way run_and_watch does, then keep it inside the project.
  const base = deps.cwdBase ?? deps.projectRoot;
  const cwd = typeof args.cwd === "string" && args.cwd.length > 0 ? resolve(base, args.cwd) : base;
  if (!isInside(deps.projectRoot, cwd)) return refuse("cwd must be inside the project");
  // TRP-100: the lexical check above misses a symlink inside the project that points
  // outside it. Compare real paths too. A path that cannot be resolved is refused.
  const real = deps.realpath ?? realpathSync;
  let realCwd: string;
  let realRoot: string;
  try {
    realCwd = real(cwd);
    realRoot = real(deps.projectRoot);
  } catch {
    return refuse("cwd must be an existing directory inside the project");
  }
  if (!isInside(realRoot, realCwd)) return refuse("cwd must be inside the project");

  const declaredEnv = args.env && typeof args.env === "object" ? (args.env as Record<string, string>) : undefined;
  const inheritEnv = args.inherit_env === true;
  const profileId = typeof args.policy_profile === "string" ? args.policy_profile : undefined;

  // Opaque references: shape-checked, echoed when valid, never resolved.
  let refs: { task?: string; milestone?: string } | undefined;
  let refsIgnored = false;
  if (args.refs !== undefined) {
    const r = args.refs as Record<string, unknown> | null;
    const task = r && typeof r.task === "string" && REF_PATTERN.test(r.task) ? r.task : undefined;
    const milestone = r && typeof r.milestone === "string" && REF_PATTERN.test(r.milestone) ? r.milestone : undefined;
    const given = r && typeof r === "object" ? Object.keys(r).filter((k) => k === "task" || k === "milestone").length : 0;
    const accepted = (task ? 1 : 0) + (milestone ? 1 : 0);
    if (accepted > 0 && accepted === given) refs = { ...(task ? { task } : {}), ...(milestone ? { milestone } : {}) };
    else refsIgnored = true;
  }

  let decision: Decision;
  try {
    const policy = await deps.loadPolicy(deps.projectRoot);
    let current: Fingerprint | null = null;
    // No fingerprint without a usable policy: the answer is already fresh_required.
    if (policy.ok) {
      try {
        current = await deps.fingerprint({ cwd, command, declaredEnv, inheritEnv });
      } catch (err) {
        deps.log(`[tracepulse] verification evidence: fingerprint failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const argv = current?.command.argv ?? normalizeCommand({ command, cwdRel: null, declaredEnv, inheritEnv }).argv;
    const storePath = join(deps.projectRoot, EVIDENCE_DIR_REL, EVIDENCE_FILE_NAME);
    decision = decide({
      argv, profileId, policy, current,
      index: lazyIndex(() => deps.openStore(storePath).index()),
      now: deps.now(),
    });
  } catch (err) {
    deps.log(`[tracepulse] verification evidence: ${err instanceof Error ? err.message : String(err)}`);
    decision = { decision: "fresh_required", reason: "internal_error", action: "run_fresh", policy: null, candidate: null, coverage_gaps: [] };
  }

  return json({
    ...decision,
    hint_used: false, // impact_hint is accepted but never changes a decision (ADR-007 decision 7)
    ...(refs ? { refs } : {}),
    ...(refsIgnored ? { refs_ignored: true } : {}),
    lookup_ms: Math.round(performance.now() - started),
  });
}
