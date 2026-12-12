# Verification Evidence — Phase 1 — Design

**Ticket:** TRP-92 · Satisfies REQ-1..REQ-6 (`requirements.md`) · ADR-005

## 1. Flow

```
agent ──run_and_watch(args)──▶ server.ts registerTool("run_and_watch")
                                   │
                                   ▼
                        withEvidence(handler, recorderDeps)        src/evidence/recorder.ts
                          1. id = randomUUID()
                          2. pre = fingerprint(args)   ──▶ git / fs (execFile, 5 s)   fingerprint.ts
                          3. result = await handler(args)          (run-and-watch.ts, unchanged)
                          4. if result is JSON:
                               post = contentDigest()
                               status = deriveStatus(parsed, argv)                  status.ts
                               store.append(record)    ──▶ .tracepulse/evidence/records.jsonl   store.ts
                               journal.verification(...)
                               add execution_id to JSON
                          5. return result
```

All of steps 2 and 4 run inside try/catch. A failure in either leaves the record unwritten
(or partial with `unverifiable_inputs`), logs once to stderr, and returns the handler's
result plus `execution_id`.

## 2. Modules (`src/evidence/`)

| File | Exports | Pure? |
|---|---|---|
| `types.ts` | `EvidenceRecord`, `EvidenceStatus`, `isEvidenceRecord`, `EVIDENCE_SCHEMA` | yes |
| `canonical.ts` | `canonicalJson(value)`, `sha256Hex(data)` | yes |
| `normalize-command.ts` | `normalizeCommand({command, cwdRel, declaredEnv, inheritEnv})` | yes |
| `status.ts` | `deriveStatus(result, argv)`, `isTestRunner(argv)` | yes |
| `fingerprint.ts` | `computeFingerprint(opts, deps)`, `computeContentDigest(root, deps)`; `deps.git(args, cwd)` and `deps.readFile` injectable | I/O behind deps |
| `store.ts` | `createEvidenceStore(path, {now})` → `{append, readAll, verifyChain}` | sync fs |
| `recorder.ts` | `withEvidence(handler, deps)` | orchestration |

Constants live in `src/constants/evidence.ts` (schema id, path, retention, volatile env
names, lockfile table, test-runner patterns, git timeout/buffer).

## 3. Record shape (v1)

Exactly the contract in the plan doc §3, with these Phase 1 settings:

- `schema`: `"tracepulse.verification-evidence/1"`
- `execution_id`: UUID v4 (no ULID dependency, NFR-3; ordering comes from `started_at`).
- `origin`: always `"local"`.
- `policy`: `null` (no profiles in Phase 1).
- `refs`: `null`.
- `external_state`: `{ class: "unknown", source: "default", flags }` — flags may contain
  `secret_env_declared`, `inherit_env`, `inputs_mutated_during_run`, `outside_worktree`,
  `large_untracked`.
- `integrity.hmac`: `null`.

```ts
export type EvidenceStatus = "passed" | "failed" | "timed_out" | "errored" | "incomplete";

export interface EvidenceRecord {
  readonly schema: "tracepulse.verification-evidence/1";
  readonly execution_id: string;
  readonly origin: "local";
  readonly producer: { tool: "run_and_watch"; tracepulse_version: string; session_id: string | null };
  readonly repo: { common_dir_id: string | null; worktree_id: string | null };
  readonly revision: { head: string | null; tree: string | null; dirty: boolean | null;
                       tracked_diff_digest: string | null; untracked_digest: string | null };
  readonly command: { argv: string[]; cwd_rel: string | null; declared_env_names: string[];
                      declared_env_digest: string; inherit_env: boolean; normalized_key: string };
  readonly scope: { kind: "worktree"; paths: [] };
  readonly inputs: { content_digest: string | null; dependency_digest: string | null;
                     lockfiles: Record<string, string>;
                     toolchain: { node: string; python: string | null };
                     environment_digest: string | null; secret_env_names_present: string[];
                     platform: { os: string; arch: string }; inputs_digest: string | null };
  readonly unverifiable_inputs: boolean;
  readonly external_state: { class: "unknown"; source: "default"; flags: string[] };
  readonly result: { status: EvidenceStatus; exit_code: number | null;
                     test_counts: TestCounts | null; error_count: number;
                     error_fingerprints: string[]; started_at: string; finished_at: string;
                     duration_ms: number };
  readonly timing: { fingerprint_ms: number };
  readonly policy: null;
  readonly refs: null;
  readonly integrity: { prev_record_hash: string | null; record_hash: string; hmac: null };
}
```

`declared_env_digest`: sha256 of canonical JSON of declared env **excluding** secret-shaped
names (those appear in `declared_env_names` only and set `secret_env_declared`).

`content_digest` = sha256(canonical `{tree, tracked_diff_digest, untracked_digest}`);
`null` if any part is null.

## 4. Fingerprint details

Git commands (all `execFile("git", args, {cwd, timeout: 5000, maxBuffer: 64 MB})`):

| Value | Command |
|---|---|
| worktree root | `rev-parse --show-toplevel` |
| common dir | `rev-parse --git-common-dir` (resolved to realpath) |
| head | `rev-parse HEAD` (null on unborn branch) |
| tree | `rev-parse HEAD^{tree}` |
| tracked diff | `diff HEAD --binary --no-color --no-ext-diff` |
| untracked | `ls-files -o --exclude-standard -z` |
| dirty | tracked diff non-empty OR untracked list non-empty |

`repo.common_dir_id` / `worktree_id` = sha256 of the realpath (no raw paths in records).

Untracked files larger than 16 MB hash as `path\0size:<n>:mtime:<ms>` (bounded cost; noted
as a weaker signal — Phase 2 treats records with any such file as not reusable via the
`large_untracked` flag).

Lockfile / marker table (relative to worktree root and to cwd, deduped):

`package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`,
`node_modules/.package-lock.json`, `node_modules/.modules.yaml`, `node_modules/.yarn-state.yml`,
`uv.lock`, `poetry.lock`, `Pipfile.lock`, `requirements.txt`, `.venv/pyvenv.cfg`,
`Cargo.lock`, `go.sum`.

`lockfiles` maps found path → sha256. `dependency_digest` = sha256(canonical lockfiles),
`null` when empty.

Volatile env names excluded from `environment_digest`: `PWD`, `OLDPWD`, `SHLVL`, `_`,
`TERM_SESSION_ID`, `WINDOWID`, `SSH_AUTH_SOCK`, `SSH_AGENT_PID`, `DISPLAY`, `XAUTHORITY`,
`DBUS_SESSION_BUS_ADDRESS`, `TMUX`, `TMUX_PANE`, `STY`, `COLUMNS`, `LINES`,
plus any name starting `KIROCREW_` or `CLAUDE_CODE_` or `VSCODE_` (session plumbing, not
build inputs). The list is a constant; a missed volatile var only causes *more*
invalidation, never false reuse.

## 5. Status

`isTestRunner(argv)`: first token (after `npx`/`uv run`/`poetry run`/`python -m`) in
`vitest, jest, pytest, mocha, ava, tap`, or `cargo test`, `go test`, `npm test`,
`npm run test`, `pnpm test`, `yarn test`.

Timeout detection: `exit_code === null && /timed out/i.test(summary)`.

## 6. Store

- Path: `<project root>/.tracepulse/evidence/records.jsonl` (server `cwd` option, else process
  cwd) — never inside another repo, even when `cwd` points there. A `.gitignore` with `*` is
  written next to it. (Changed after review, REQ-7.)
- Append: `appendFileSync` of one line (`O_APPEND`), mode 0600; dir 0700.
- Hash chain: store keeps the last `record_hash` in memory after open (read on open from
  the last valid line).
- Concurrency: two TracePulse processes appending to one worktree may interleave whole
  lines; each line is < 4 KB. A chain break from interleaving is detectable
  (`verifyChain`) and Phase 2 treats affected records as `unverifiable`. Accepted for
  Phase 1 (recorded in ADR-005).
- Retention on open: > 10 000 records or `finished_at` older than 30 d → rewrite to
  `records.jsonl.tmp`, re-chain, `renameSync`.

## 7. Journal

Add `"verification"` to `JOURNAL_ENTRY_TYPES` with payload:

```ts
export interface VerificationEntryData {
  readonly kind: "execution";
  readonly execution_id: string;
  readonly status: string;
  readonly duration_ms: number;
  readonly fingerprint_ms: number;
}
```

Written through an optional `journalVerification` sink on the recorder deps (journal may be
off). Compactor ignores unknown types today; verify it tolerates the new one (task D2).

## 8. Observability

- stderr: one line per failure class per process (`[tracepulse] evidence: <class>: <msg>`).
- Journal entry per execution (above).
- No metrics endpoint in Phase 1.

## 9. Security

- No raw output, no env values, no absolute paths (paths hashed; only repo-relative paths
  for lockfiles and `cwd_rel`).
- argv is passed through `redact()` token by token before storage.
- File modes 0600/0700. `.tracepulse/` is already gitignored.
- Git invoked with `execFile` (no shell) and fixed argument lists.
