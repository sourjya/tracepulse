/**
 * Constants for verification evidence recording (TRP-92, ADR-005).
 *
 * Evidence records describe one `run_and_watch` execution: what ran, against which
 * inputs, and how it ended. Phase 1 only records them ("shadow mode"); later phases
 * read them to decide whether a past result still holds.
 *
 * Every value here errs toward MORE invalidation: a missing lockfile pattern or an
 * unlisted volatile env var can only cause a needless re-run, never a false reuse.
 *
 * @see docs/decisions/ADR-005-verification-evidence-store.md
 * @see .kiro/specs/verification-evidence-phase1/design.md
 */

/** Schema id stamped on every record. Bump the suffix on any breaking shape change. */
export const EVIDENCE_SCHEMA_ID = "tracepulse.verification-evidence/1" as const;

/** Store location relative to the worktree root (decision D3: project-local `.tracepulse/`). */
export const EVIDENCE_DIR_REL = ".tracepulse/evidence";

/** Append-only JSONL file name inside EVIDENCE_DIR_REL. */
export const EVIDENCE_FILE_NAME = "records.jsonl";

/** Retention: keep at most this many records (about 20 MB at ~2 KB each). */
export const EVIDENCE_MAX_RECORDS = 10_000;

/** Retention: drop records older than this. Longer than any plausible max_age (ceiling 7 d). */
export const EVIDENCE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Env switch: set to "off" to disable recording (execution_id is still returned). */
export const EVIDENCE_TOGGLE_ENV = "TRACEPULSE_EVIDENCE";

/** Per-git-call timeout. Matches git-diff-correlator's 5 s budget. */
export const EVIDENCE_GIT_TIMEOUT_MS = 5_000;

/** Max stdout for a git call (a large dirty diff). Overflow → component null → not reusable. */
export const EVIDENCE_GIT_MAX_BUFFER = 64 * 1024 * 1024;

/** Untracked files above this size are fingerprinted by size+mtime, not content (bounded cost). */
export const EVIDENCE_LARGE_FILE_BYTES = 16 * 1024 * 1024;

/**
 * Lockfiles and install markers hashed into the dependency digest.
 * Install markers (node_modules/..., .venv/pyvenv.cfg) catch "lockfile same, installed
 * packages different" — the common reinstall-without-commit case.
 */
export const EVIDENCE_DEPENDENCY_FILES: readonly string[] = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "node_modules/.package-lock.json",
  "node_modules/.modules.yaml",
  "node_modules/.yarn-state.yml",
  "uv.lock",
  "poetry.lock",
  "Pipfile.lock",
  "requirements.txt",
  ".venv/pyvenv.cfg",
  "Cargo.lock",
  "go.sum",
];

/**
 * Env vars that change between shells/sessions but cannot affect a build or test.
 * Excluded from the environment digest so they do not cause constant invalidation.
 */
export const EVIDENCE_VOLATILE_ENV: readonly string[] = [
  "PWD", "OLDPWD", "SHLVL", "_", "TERM_SESSION_ID", "WINDOWID", "SSH_AUTH_SOCK",
  "SSH_AGENT_PID", "DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "TMUX",
  "TMUX_PANE", "STY", "COLUMNS", "LINES",
];

/** Prefixes of session-plumbing env vars (agent harnesses, editors), also excluded. */
export const EVIDENCE_VOLATILE_ENV_PREFIXES: readonly string[] = ["KIROCREW_", "CLAUDE_CODE_", "VSCODE_"];

/** Launcher tokens skipped before identifying the real tool (e.g. `uv run pytest`). */
export const EVIDENCE_LAUNCHER_TOKENS: readonly string[][] = [
  ["npx"], ["uv", "run"], ["poetry", "run"], ["pipenv", "run"], ["python", "-m"], ["python3", "-m"],
];

/** Single-token test runners. */
export const EVIDENCE_TEST_RUNNERS: readonly string[] = ["vitest", "jest", "pytest", "mocha", "ava", "tap"];

/** Two-token test runner invocations (`cargo test`, `npm test`, ...). */
export const EVIDENCE_TEST_RUNNER_PAIRS: readonly string[] = [
  "cargo test", "go test", "npm test", "pnpm test", "yarn test", "bun test",
];

/** Three-token test runner invocations (`npm run test`). */
export const EVIDENCE_TEST_RUNNER_TRIPLES: readonly string[] = ["npm run test", "pnpm run test", "yarn run test"];
