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

/**
 * Schema id of v2 records (TRP-95, ADR-006): v1 plus coverage manifest, analyzer version,
 * stable flag and eligibility hint. v1 records stay readable and are never rewritten.
 */
export const EVIDENCE_SCHEMA_V2_ID = "tracepulse.verification-evidence/2" as const;

/**
 * Version of the fingerprint analyzer that wrote a record. Bump whenever the set of inputs
 * the fingerprint covers, or how it hashes them, changes. 1 is implicit for v1 records
 * (no field). A reader that does not know a version must treat the record as invalid.
 */
export const EVIDENCE_ANALYZER_VERSION = 2;

/**
 * Fixed reason codes for `hint_reasons`. A closed list on purpose: records must never carry
 * a path, file name or value in these fields (privacy rule, ADR-006).
 */
export const EVIDENCE_HINT_REASONS: readonly string[] = [
  "secret_inputs",
  "inherit_env",
  "unstable",
  "unverifiable",
  "untracked_metadata_only",
  "env_file_metadata_only",
  "submodules",
  "non_passing",
];

/** Store location relative to the worktree root (decision D3: project-local `.tracepulse/`). */
export const EVIDENCE_DIR_REL = ".tracepulse/evidence";

/** Append-only JSONL file name inside EVIDENCE_DIR_REL. */
export const EVIDENCE_FILE_NAME = "records.jsonl";

/** Retention: keep at most this many records (about 20 MB at ~2 KB each). */
export const EVIDENCE_MAX_RECORDS = 10_000;

/** Retention: drop records older than this. Longer than any plausible max_age (ceiling 7 d). */
export const EVIDENCE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Retention slack (TRP-96). Pruning rewrites and re-signs the whole file, so it must not run
 * on every open once the store is at the cap. The store prunes only when the record count
 * exceeds the cap by this ratio (at least one record), and then trims back to the cap.
 * Effect: up to cap + 10% records on disk, one rewrite per ~1000 runs at the default cap.
 */
export const EVIDENCE_PRUNE_COUNT_SLACK_RATIO = 0.1;

/**
 * Age slack (TRP-96): the store prunes by age only when the oldest record is this much past
 * EVIDENCE_MAX_AGE_MS, then drops everything past the exact limit. One rewrite per day at
 * most, instead of one per process start. Harmless: reuse expiry (ceiling 7 d) is checked by
 * readers, not by retention.
 */
export const EVIDENCE_PRUNE_AGE_SLACK_MS = 24 * 60 * 60 * 1000;

/**
 * Closed list of decision reason codes for `get_verification_evidence` and shadow entries
 * (TRP-97, design section 4). A closed list on purpose: responses never carry free text,
 * paths or values. Order follows the decision rules.
 */
export const EVIDENCE_DECISION_REASONS: readonly string[] = [
  "no_policy", "policy_invalid", "policy_unauthorized", "no_profile",
  "class_not_hermetic", "filtered_scope", "unverifiable_now",
  "no_record", "schema_v1", "analyzer_changed", "origin_insufficient", "last_not_passed",
  "capture_incomplete", "unverifiable_record",
  "content_changed", "lockfile_changed", "toolchain_changed", "env_changed", "platform_changed",
  "policy_changed", "expired", "clock_skew", "flaky", "inputs_identical", "internal_error", "tier_never_reuses",
  // Hint reasons (Phase 1.5) may also explain a `not_eligible` decision.
  ...EVIDENCE_HINT_REASONS,
];

/** Env switch for shadow mode: "on" computes a decision before each run and logs a comparison (TRP-97). Default off. */
export const EVIDENCE_SHADOW_ENV = "TRACEPULSE_EVIDENCE_SHADOW";

/** Shadow log file name inside EVIDENCE_DIR_REL. Append-only JSONL, not hash-chained (it is not evidence). */
export const EVIDENCE_SHADOW_FILE_NAME = "shadow.jsonl";

/** Schema id stamped on every shadow entry. */
export const EVIDENCE_SHADOW_SCHEMA = "tracepulse.verification-shadow/1" as const;

/** Largest shadow log (bytes). Past it, entries stop being written (about 300 bytes each: roughly 17 000 runs). */
export const EVIDENCE_SHADOW_MAX_BYTES = 5 * 1024 * 1024;

/** Evidence index: newest records kept per command key (design section 5, NFR-3). */
export const EVIDENCE_INDEX_PER_KEY = 50;

/** Evidence index: most command keys kept; the least recently used key is dropped first. Bounds memory. */
export const EVIDENCE_INDEX_MAX_KEYS = 100;

/** Policy file location relative to the project root (owner decision, TRP-97). Must be tracked in git. */
export const POLICY_FILE_REL = ".tracepulse/verification-policy.json";

/** Largest policy file the loader reads (bytes). Bounded so a hostile file cannot cost memory. */
export const POLICY_MAX_BYTES = 64 * 1024;

/** Most profiles one policy may declare. */
export const POLICY_MAX_PROFILES = 100;

/** Accepted policy schema MAJOR version. A different MAJOR fails closed (policy_invalid). */
export const POLICY_SCHEMA_MAJOR = 1;

/** Default and ceiling for how long a record stays valid, in hours (owner decision D4). */
export const POLICY_DEFAULT_MAX_AGE_HOURS = 24;
export const POLICY_MAX_AGE_HOURS_CEILING = 168;

/**
 * Shell metacharacters run_and_watch rejects before spawning anything. Must stay in sync
 * with the SHELL_META check in src/tools/run-and-watch.ts; used only to skip evidence work
 * for commands that will never run (a mismatch costs latency, never correctness).
 */
export const EVIDENCE_REJECTED_COMMAND_PATTERN = /[;&|`$(){}!<>]/;

/** Env switch: set to "off" to disable recording (then no execution_id is returned). */
export const EVIDENCE_TOGGLE_ENV = "TRACEPULSE_EVIDENCE";

/** Per-git-call timeout. Matches git-diff-correlator's 5 s budget. */
export const EVIDENCE_GIT_TIMEOUT_MS = 5_000;

/** Max stdout for a git call (a large dirty diff). Overflow → component null → not reusable. */
export const EVIDENCE_GIT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Repo-relative prefix of TracePulse's own state dir. Its files (evidence, journal,
 * telemetry) change on every run, so they are excluded from the untracked digest —
 * otherwise each record would make the next run look changed in repos that do not
 * gitignore `.tracepulse/`.
 */
export const EVIDENCE_SELF_DIR_PREFIX = ".tracepulse/";

/**
 * Gitignored local files that commonly change test behaviour (`.env`, `.env.test`, ...).
 * Fingerprinted by size+mtime only — their content is often secret, so it is never read.
 */
export const EVIDENCE_LOCAL_FILE_PATTERN = /^\.env(\..+)?$/;

/** Executables whose resolved binary (on the child's PATH) is part of the toolchain identity. */
export const EVIDENCE_TOOLCHAIN_BINARIES: readonly string[] = ["node", "python", "python3"];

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

/**
 * Launcher prefixes stripped (repeatedly) before identifying the real tool, e.g.
 * `uv run python -m pytest` → `pytest`. Flags right after a launcher (`npx --yes`) are skipped.
 */
export const EVIDENCE_LAUNCHER_TOKENS: readonly string[][] = [
  ["npx"], ["bunx"], ["uv", "run"], ["poetry", "run"], ["pipenv", "run"], ["hatch", "run"],
  ["python", "-m"], ["python3", "-m"], ["npm", "exec"], ["pnpm", "exec"], ["pnpm", "dlx"], ["yarn", "exec"], ["yarn", "dlx"],
];

/**
 * Package managers that run a bin directly (`pnpm vitest`, `yarn jest`). Stripped only when
 * the next token is a known single-token runner, so `pnpm install` is not misread.
 */
export const EVIDENCE_BIN_RUNNERS: readonly string[] = ["pnpm", "yarn", "bun"];

/** Single-token test runners (including suite orchestrators like tox/nox). */
export const EVIDENCE_TEST_RUNNERS: readonly string[] = ["vitest", "jest", "pytest", "mocha", "ava", "tap", "tox", "nox", "playwright"];

/** Two-token test runner invocations (`cargo test`, `npm test`, `make test`, ...). */
export const EVIDENCE_TEST_RUNNER_PAIRS: readonly string[] = [
  "cargo test", "go test", "npm test", "pnpm test", "yarn test", "bun test", "make test", "deno test", "dotnet test",
];

/** Package managers whose `run <script>` is a test run when the script is `test` or `test:*`. */
export const EVIDENCE_SCRIPT_RUNNERS: readonly string[] = ["npm", "pnpm", "yarn", "bun"];
