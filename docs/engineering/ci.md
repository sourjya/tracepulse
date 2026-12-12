# CI: what runs where, and how to avoid wasted runs

Two gates check every change. The local one is free and runs first. The GitHub one costs
Actions minutes, so it is set up to run once per pull request update and never for docs.

## 1. Local pre-push gate (free)

- File: `.githooks/pre-push`. Installed by `npm install` (the `prepare` script sets
  `git config core.hooksPath .githooks`).
- Runs on every `git push`, including pushing a tag or deleting a remote branch:
  `npm run lint`, `npm run build`, `npm test`. About 1 minute. Any failure blocks the push.
- Bypass exists only for a declared emergency: `TRACEPULSE_PUSH_GATE_BYPASS=1 git push`.
  Using it needs the owner's explicit words and a note on the ticket.

## 2. GitHub Actions (`.github/workflows/ci.yml`, costs minutes)

Jobs: `lint`, `build`, `test` on Node 22. Triggers (TRP-91):

| Event | Runs? |
|---|---|
| Push to a feature branch | No (the pull request run covers it) |
| Push to a pull request | Yes, once. A newer push cancels the older run on the same PR. |
| Pull request that only changes `docs/**` or `*.md` files | **No** (`paths-ignore`) |
| Pull request that mixes docs and code | Yes |
| Merge to `main` | Yes, once (checks the squash commit). Same docs-only skip. |
| Manual | Actions tab → CI → Run workflow (`workflow_dispatch`) |

Note: files under `schemas/` are `.json` and the tests read them, so a schema or fixture
change runs CI on purpose.

## 3. `[skip ci]` in a commit message (use rarely)

GitHub skips `push` and `pull_request` workflows when the head commit's message contains
`[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]` or `[actions skip]`.

- **Usually not needed:** docs-only changes are already skipped by the path rule above.
- **Use it only for** a commit the path rule does not catch and that cannot change behavior,
  for example a change to a non-code file outside `docs/` (a `.gitignore` line, a fixture-free
  config comment). The local pre-push gate still runs.
- **Never use it** on a commit that touches `src/`, `tests/`, `schemas/`, `package.json`,
  the lockfile or `.github/`. The risk is a code change that never ran in CI.
- It applies to the **head commit** of the push. Squash-merging a PR whose last commit says
  `[skip ci]` can carry the marker into the commit on `main`; rewrite the squash message if
  the PR contains code.
- `main` has no required status checks today, so a skipped run never blocks a merge. If
  required checks are added later, a skipped run would leave them pending and block the merge.

## 4. Habits that save the most runs

1. Run targeted tests while editing; let the pre-push gate run the full suite once.
2. One push per finished unit of work. Docs and checkpoint commits ride along with the next
   code push.
3. Keep docs-only work in docs-only PRs so they start no run.
