/**
 * Tests for derived evidence status (TRP-92 A4, REQ-4).
 *
 * Status is derived, never copied from run_and_watch's `success`: an exit-0 test
 * run that collected zero tests must not be recorded as a pass.
 */

import { describe, it, expect } from "vitest";
import { deriveStatus, isTestRunner } from "@/evidence/status.js";

const counts = (passed: number, failed = 0, total = passed + failed) =>
  ({ passed, failed, skipped: 0, warnings: 0, total });

describe("isTestRunner", () => {
  it.each([
    "npx vitest run", "vitest", "jest", "npx jest --ci", "pytest tests/", "uv run pytest",
    "poetry run pytest", "python -m pytest", "cargo test", "go test ./...", "npm test",
    "npm run test", "pnpm test", "yarn test", "mocha",
    // Review finding (TRP-92): launchers stacked, launcher flags, pm-run runners, scripts.
    "uv run python -m pytest", "npx --yes vitest run", "npx -y jest", "pnpm vitest", "pnpm exec vitest",
    "yarn vitest", "bunx vitest", "npm run test:unit", "pnpm run test:e2e", "make test", "tox", "nox",
  ])("recognizes %s", (cmd) => {
    expect(isTestRunner(cmd.split(" "))).toBe(true);
  });

  it.each(["npx tsc --noEmit", "npm run build", "eslint .", "cargo build", "go build", "ruff check ."])(
    "does not treat %s as a test runner", (cmd) => {
      expect(isTestRunner(cmd.split(" "))).toBe(false);
    },
  );
});

describe("deriveStatus", () => {
  const vitest = ["npx", "vitest", "run"];
  const tsc = ["npx", "tsc", "--noEmit"];

  it("timed_out when exit is null and the summary says timed out", () => {
    expect(deriveStatus({ exit_code: null, summary: "Command timed out after 60s." }, vitest)).toBe("timed_out");
  });

  it("errored when exit is null without a timeout", () => {
    expect(deriveStatus({ exit_code: null, summary: "killed" }, vitest)).toBe("errored");
  });

  it("failed on non-zero exit", () => {
    expect(deriveStatus({ exit_code: 1, summary: "x" }, tsc)).toBe("failed");
  });

  it("incomplete for a test runner with zero tests collected", () => {
    expect(deriveStatus({ exit_code: 0, summary: "ok", test_counts: counts(0) }, vitest)).toBe("incomplete");
  });

  it("incomplete for a test runner with no parsed counts", () => {
    expect(deriveStatus({ exit_code: 0, summary: "ok" }, vitest)).toBe("incomplete");
  });

  it("incomplete for a test runner reporting failures despite exit 0", () => {
    expect(deriveStatus({ exit_code: 0, summary: "ok", test_counts: counts(3, 1) }, vitest)).toBe("incomplete");
  });

  it("passed for a test runner with tests and no failures", () => {
    expect(deriveStatus({ exit_code: 0, summary: "ok", test_counts: counts(5) }, vitest)).toBe("passed");
  });

  it("passed for a non-test command with exit 0", () => {
    expect(deriveStatus({ exit_code: 0, summary: "ok" }, tsc)).toBe("passed");
  });

  it("unrecognized command that reported test counts is judged as a test run", () => {
    const custom = ["./run-tests.sh"];
    expect(deriveStatus({ exit_code: 0, summary: "ok", test_counts: counts(0) }, custom)).toBe("incomplete");
    expect(deriveStatus({ exit_code: 0, summary: "ok", test_counts: counts(4) }, custom)).toBe("passed");
  });
});
