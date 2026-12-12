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
  EVIDENCE_BIN_RUNNERS,
  EVIDENCE_LAUNCHER_TOKENS,
  EVIDENCE_SCRIPT_RUNNERS,
  EVIDENCE_TEST_RUNNERS,
  EVIDENCE_TEST_RUNNER_PAIRS,
} from "@/constants/evidence.js";

/** The subset of run_and_watch's parsed JSON result that status depends on. */
export interface StatusInput {
  readonly exit_code: number | null;
  readonly summary?: string;
  readonly test_counts?: TestCounts | null;
}

/** Last path segment, so `node_modules/.bin/vitest` reads as `vitest`. */
function base(token: string): string {
  return token.split("/").pop() ?? token;
}

/**
 * Strip launcher prefixes until none applies: `uv run python -m pytest` → `pytest`,
 * `npx --yes vitest` → `vitest`, `pnpm vitest` → `vitest`. Bounded loop (argv shrinks).
 */
function stripLaunchers(argv: readonly string[]): readonly string[] {
  let a = argv;
  for (let guard = 0; guard < 8; guard++) {
    const launcher = EVIDENCE_LAUNCHER_TOKENS.find((l) => l.every((tok, i) => base(a[i] ?? "") === tok));
    if (launcher) {
      a = a.slice(launcher.length);
      while (a.length > 0 && a[0].startsWith("-")) a = a.slice(1); // launcher flags (npx --yes)
      continue;
    }
    if (a.length >= 2 && EVIDENCE_BIN_RUNNERS.includes(base(a[0])) && EVIDENCE_TEST_RUNNERS.includes(base(a[1]))) {
      a = a.slice(1);
      continue;
    }
    break;
  }
  return a;
}

/**
 * Whether the command runs a test suite (so exit 0 alone does not prove a pass).
 *
 * Recognizes runners behind stacked launchers, package-manager bin execution,
 * `run test` / `run test:*` scripts and suite orchestrators (make test, tox, nox).
 * Unrecognized commands fall back to the presence of parsed test counts (see deriveStatus).
 *
 * @param argv - Normalized argv.
 * @returns True for recognized test runner invocations.
 */
export function isTestRunner(argv: readonly string[]): boolean {
  const a = stripLaunchers(argv);
  if (a.length === 0) return false;
  const tool = base(a[0]);
  if (EVIDENCE_TEST_RUNNERS.includes(tool)) return true;
  if (a.length >= 2 && EVIDENCE_TEST_RUNNER_PAIRS.includes(`${tool} ${a[1]}`)) return true;
  if (a.length >= 3 && EVIDENCE_SCRIPT_RUNNERS.includes(tool) && a[1] === "run" && /^test(?::|$)/.test(a[2])) return true;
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
  // A command we cannot classify but whose output parsed as a test summary is judged as a
  // test run: zero collected tests must never be recorded as a pass.
  if (!isTestRunner(argv) && !result.test_counts) return "passed";
  const c = result.test_counts;
  if (!c || c.total <= 0 || c.failed > 0) return "incomplete";
  return "passed";
}
