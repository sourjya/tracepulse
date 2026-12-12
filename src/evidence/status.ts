/**
 * Derived evidence status (TRP-92, REQ-4).
 *
 * run_and_watch reports `success: exit_code === 0`. That is not proof a check passed:
 * a test runner can exit 0 having collected zero tests (bad filter, wrong cwd), or a
 * parser can miss failures. Evidence must never record such a run as `passed`, because
 * a later phase could reuse it. This module derives the stricter status.
 */

import type { EvidenceStatus } from "@/evidence/types.js";
import type { TestCounts } from "@/tools/test-counts.js";
import {
  EVIDENCE_LAUNCHER_TOKENS,
  EVIDENCE_TEST_RUNNERS,
  EVIDENCE_TEST_RUNNER_PAIRS,
  EVIDENCE_TEST_RUNNER_TRIPLES,
} from "@/constants/evidence.js";

/** The subset of run_and_watch's parsed JSON result that status depends on. */
export interface StatusInput {
  readonly exit_code: number | null;
  readonly summary?: string;
  readonly test_counts?: TestCounts | null;
}

/** Strip known launcher prefixes (`npx`, `uv run`, `python -m`, ...) once. */
function stripLauncher(argv: readonly string[]): readonly string[] {
  for (const launcher of EVIDENCE_LAUNCHER_TOKENS) {
    if (launcher.every((tok, i) => argv[i] === tok)) return argv.slice(launcher.length);
  }
  return argv;
}

/**
 * Whether the command runs a test suite (so exit 0 alone does not prove a pass).
 *
 * @param argv - Normalized argv.
 * @returns True for recognized test runner invocations.
 */
export function isTestRunner(argv: readonly string[]): boolean {
  const a = stripLauncher(argv);
  if (a.length === 0) return false;
  const tool = a[0].split("/").pop() ?? a[0];
  if (EVIDENCE_TEST_RUNNERS.includes(tool)) return true;
  if (a.length >= 2 && EVIDENCE_TEST_RUNNER_PAIRS.includes(`${tool} ${a[1]}`)) return true;
  if (a.length >= 3 && EVIDENCE_TEST_RUNNER_TRIPLES.includes(`${tool} ${a[1]} ${a[2]}`)) return true;
  return false;
}

/**
 * Derive the evidence status for a finished run.
 *
 * @param result - Parsed run_and_watch result fields.
 * @param argv - Normalized argv (to detect test runners).
 * @returns The derived status.
 */
export function deriveStatus(result: StatusInput, argv: readonly string[]): EvidenceStatus {
  if (result.exit_code === null) {
    return /timed out/i.test(result.summary ?? "") ? "timed_out" : "errored";
  }
  if (result.exit_code !== 0) return "failed";
  if (!isTestRunner(argv)) return "passed";
  const c = result.test_counts;
  if (!c || c.total <= 0 || c.failed > 0) return "incomplete";
  return "passed";
}
