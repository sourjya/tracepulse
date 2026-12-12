# BUG-023: get_verification_evidence accepted a cwd that escapes the project through a symlink

| Field | Value |
|-------|-------|
| **ID** | BUG-023 |
| **Ticket** | TRP-100 |
| **Severity** | Low |
| **Status** | Fixed |
| **Reported** | 2026-12-12 (security review S-2, `docs/audits/security/EVIDENCE-REUSE-REVIEW-2026-12-12.md`) |
| **Fixed** | 2026-12-12 |
| **Branch** | `fix/trp-100-cwd-symlink-escape` |

## Description

`get_verification_evidence` checked that its `cwd` argument was inside the project with a
lexical test (`path.resolve` and `path.relative`). A directory symlink inside the project that
points outside passed the test. The fingerprint resolves real paths, so it then read git state
and file digests of the outside tree. Only digests and closed-list answers were returned, so
nothing leaked in plain text, but the tool looked at a tree it had promised not to touch.

## Reproduction

`tests/unit/tools/get-verification-evidence.test.ts`, case "BUG TRP-100: a cwd that resolves
through a symlink to outside the project is refused". It failed before the fix (the call was
answered instead of refused).

## Root cause

Containment compared the lexical path, while the fingerprint used the real path.

## Fix

After the lexical check, also compare real paths (`fs.realpathSync`, injectable for tests) of
the `cwd` and the project root. A `cwd` that cannot be resolved (does not exist) is refused.
A project root reached through a symlink still works, because both sides are resolved.

## Variant search

Searched `src` for containment checks on paths taken from tool arguments. `run_and_watch`
deliberately does not block a `cwd` outside the project; it reports it (TRP-53 decision).
The evidence store always writes under the project root, never under `cwd`. Found 0 other
lexical containment checks.

## Regression tests

Negative (failed before the fix): symlink to outside is refused; a missing `cwd` is refused.
Positive: a project root that is itself a symlink still accepts an inside `cwd`. Existing
lexical tests (`../..`, absolute path) still pass. The shared fake-deps helper gained a
pass-through `realpath`, because its fake root does not exist on disk (setup only; no
assertion changed).
