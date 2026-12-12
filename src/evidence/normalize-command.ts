/**
 * Command normalization for verification evidence (TRP-92, REQ-2).
 *
 * Produces a stable key for "the same check". The key must change whenever the check
 * could behave differently (argv, working directory, declared env, env-scrub opt-out)
 * and must NOT change for output-only parameters (`timeout_seconds`, `max_lines`).
 *
 * Splitting on whitespace is safe here because run_and_watch rejects shell
 * metacharacters, so commands are always a single simple invocation. Quotes are kept
 * literal: `pytest -k "a b"` and `pytest -k a b` get different keys, which only errs
 * toward more invalidation.
 *
 * Secret handling: declared env values whose name OR value is secret-shaped are never
 * stored or hashed (a low-entropy secret's sha256 can be brute-forced). Such runs are flagged
 * `secret_env_declared`; Phase 2 treats them as not reusable, so excluding the value
 * from the key cannot cause a false reuse.
 */

import { canonicalJson, sha256Hex } from "@/evidence/canonical.js";
import type { EvidenceCommand } from "@/evidence/types.js";
import { redact } from "@/pipeline/secret-redactor.js";
import { isSecretShaped } from "@/tools/exec-env.js";

/** Same leading-assignment pattern run_and_watch uses for its allowlist check. */
const ENV_VAR_PREFIX = /^(?:[A-Z_][A-Z0-9_]*=[^\s]*\s+)+/i;

/** Inputs to normalization (already-resolved cwd). */
export interface NormalizeCommandInput {
  /** Raw command string as passed to run_and_watch. */
  readonly command: string;
  /** cwd relative to the worktree root, or null when outside a worktree. */
  readonly cwdRel: string | null;
  /** The tool's `env` parameter, if any. */
  readonly declaredEnv: Record<string, string> | undefined;
  /** The tool's `inherit_env` parameter. */
  readonly inheritEnv: boolean;
}

/** Normalized command plus the secret flag the recorder turns into an external_state flag. */
export interface NormalizedCommand extends EvidenceCommand {
  /** True when any declared env name is secret-shaped. */
  readonly secret_env_declared: boolean;
}

/**
 * Normalize a run_and_watch invocation into an EvidenceCommand.
 *
 * @param input - Command, cwd, declared env, inherit flag.
 * @returns Normalized command with its key and secret flag. Pure; never throws.
 */
export function normalizeCommand(input: NormalizeCommandInput): NormalizedCommand {
  const trimmed = input.command.trim();

  // Move leading KEY=val assignments into declared env (they are env, not argv).
  const prefixEnv: Record<string, string> = {};
  const match = trimmed.match(ENV_VAR_PREFIX);
  const rest = match ? trimmed.slice(match[0].length) : trimmed;
  if (match) {
    for (const pair of match[0].trim().split(/\s+/)) {
      const eq = pair.indexOf("=");
      prefixEnv[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  const declared: Record<string, string> = { ...prefixEnv, ...(input.declaredEnv ?? {}) };

  // Redact token by token so a secret pasted into argv is never stored.
  const argv = rest.split(/\s+/).filter((t) => t.length > 0).map((t) => redact(t));

  const names = Object.keys(declared).sort();
  // Secret by NAME or by VALUE (a token under an innocent name like `GH`): never hashed.
  const secretNames = new Set(names.filter((n) => isSecretShaped(n, declared[n])));
  const hashable: Record<string, string> = {};
  for (const n of names) {
    if (!secretNames.has(n)) hashable[n] = declared[n];
  }
  const declaredEnvDigest = sha256Hex(canonicalJson(hashable));

  const normalizedKey = sha256Hex(canonicalJson({
    argv,
    cwd_rel: input.cwdRel,
    declared_env_digest: declaredEnvDigest,
    declared_env_names: names,
    inherit_env: input.inheritEnv,
  }));

  return {
    argv,
    cwd_rel: input.cwdRel,
    declared_env_names: names,
    declared_env_digest: declaredEnvDigest,
    inherit_env: input.inheritEnv,
    normalized_key: normalizedKey,
    secret_env_declared: secretNames.size > 0,
  };
}
