# Checks, hooks and PR gates

What runs where, so a change is checked before it merges and a PR carries its evidence.

| Where | What runs | Source |
|---|---|---|
| `git commit` | lint, ruff when Python is staged, type check, related tests (all tests when code is deleted or renamed), and the embedder suite when the embedder changed. Docs-and-images commits skip all of it. | `.githooks/pre-commit`, `scripts/pre-commit.mjs` |
| `git push` | the privacy scan of what is about to leave the machine | `.githooks/pre-push` |
| Every PR and push to `main` | `check` (lint, ruff, type check, full `bun test`), `embedder` (Python unit tests) | `.github/workflows/ci.yml` |
| Every PR | `verification-section`, `test-integrity` (re-run when the description is edited) | `.github/workflows/pr-gates.yml`, `scripts/pr-gates/` |
| Every PR and push to `main` | `privacy-scan` ([privacy-gate.md](privacy-gate.md)) | `.github/workflows/privacy.yml` |
| Every PR | `review-evidence` (each resolved review thread shows why) | `.github/workflows/review-evidence.yml` |

## Lint

Biome runs every recommended rule on TypeScript, JavaScript, JSON and CSS (the formatter is off). `biome-baseline.json` counts the hits the code had when linting was added, per file and rule. `bun run lint` fails when a file has more hits of a rule than its count; a new file's count is zero. It lists every hit of that rule in the file, because counts cannot say which one is new. `bunx biome explain <rule>` describes a rule.

After fixing old hits, run `bun run lint:baseline` to lower the counts; until then the slack lets the same number come back. It refuses to raise a count. A renamed file or a Biome upgrade needs `bun run lint:baseline --accept-new`, and the reviewer reads the baseline diff. **Limit:** fixing one hit and adding another of the same rule in the same file passes.

Biome is pinned to an exact version, because the check reads its JSON report, which Biome calls experimental. A report that is not JSON, covers no files or is truncated fails the check.

Ruff (`ruff.toml`, default rules, version pinned in the `lint:py` script) covers the Python; it needs [uv](https://docs.astral.sh/uv/) and has no baseline.

## The hook

`bun install` runs `prepare`, which sets `core.hooksPath=.githooks` (`scripts/install-hooks.mjs`). The setting lives in the repository's shared git config, so **every worktree of the checkout** gets the hooks once any one of them has installed. A worktree on a branch without `.githooks/` runs no hook. A commit with no dependencies installed fails and says to run `bun install --frozen-lockfile`. The installer does nothing in CI, outside a git checkout, inside another repository, when `core.hooksPath` is already set to something else, or when `.git/hooks` already holds hooks (it would switch them off). And `prepare` is a no-op where the script is absent (the Docker build installs from the manifest alone).

Related tests come from `bun test --changed=HEAD`: test files whose import graph reaches a file that differs from `HEAD`, staged or not. A test that reaches code only by spawning it (the CLI tests) is not selected, so CI's full run is the backstop. It also selects nothing for a deleted or renamed module, so the hook runs the whole suite then. An embedder change needs ffmpeg, ffprobe and Docker Compose, because the suite would otherwise skip tests and pass.

**Before checking out someone else's branch:** the hooks path is inside the checked-out tree, so a branch can add any hook, such as `post-checkout`, and git runs it on checkout, before you install or run anything. The repository is public. To look at an untrusted branch, use `git -c core.hooksPath=/dev/null switch <branch>` and read its `.githooks/` first. That only stops hooks: installing, testing or committing on that branch still runs its code.

The hook reads the **working tree**, not the staged versions: a fix you have not staged hides a broken staged file (CI catches it), and an unrelated unstaged or untracked file can block a commit. Skip a hook once with `git commit --no-verify` or `git push --no-verify`.

On the shared build host, run full suites through its job queue (`cockpit resources run`). The hook itself starts the type check and tests directly, outside that queue, so on a loaded host a slow test can time out, or the type check can be killed, and block a good commit.

## Gate 1: a Verification section

The PR description must contain a `## Verification` section with at least 30 characters that are not a placeholder: the commands you ran and what they showed, or `Not run: <why>`. The PR template has the heading.

## Gate 2: tests deleted, skipped or loosened

The check diffs every test file (`*.test.*`, `*.spec.*`, `__tests__/`, `tests/test_*.py`) against the PR's merge-base and fails when it finds, without a stated reason:

| Finding | Meaning |
|---|---|
| `deleted-file` | a test file was deleted |
| `skipped` | an added `.skip`, `.skipIf`, `.if`, `.todo`, `.todoIf`, `.only`, `.fails`, `.failing`, `xit`, `{ skip: true }`; in Python `@unittest.skip*`, `expectedFailure`, `self.skipTest`, `raise SkipTest` |
| `removed-tests` | a test title that was in the file and is gone (a close rewording counts as a rename), or fewer cases than before; commented-out tests count as removed |
| `removed-assertions` | fewer `expect(...)` calls, or Python `assert` statements and `self.assert*` calls, than before |
| `weakened` | on the same subject, a matcher dropped a level (exact, then partial, then everything else, as in `toEqual` to `toBeDefined`), a bound moved the lenient way, `toBeCloseTo` lost digits; `assertAlmostEqual` allows a larger difference (fewer `places`, a bigger or newly added `delta`) |
| `widened` | a number grew on a line naming a tolerance, inside an assertion or not (`EPSILON`, `tolerance`, `atol`, `rtol`, `TOL...`) |

A stated reason is one line in the PR description: `Test change: <why this is right>` (20 or more characters). One line covers every finding in the PR, and the job summary lists what it covered.

**Noise.** Over the last 60 first-parent commits of `main` before this gate, it flagged 11: removed or replaced test cases, newly added conditional skips, and two assertions flipped to `.not`. None of the weakened findings was a misreading.

**Limits.** The checks are line-based heuristics. They miss: a weaker matcher or argument at the same level (`toThrow("bad token")` to `toThrow()`, `toStrictEqual` to `toEqual`, `toEqual([a, b])` to `toHaveLength(2)`, a smaller `toMatchObject`, a shorter `toContain` string), a skip written mid-line, a loosening spread over several lines (including multi-line Python assertions), `assert.*` in `node:test` files, a weaker assertion in a helper, a mock that now returns what the test expects, a raised timeout, a changed `bunfig.toml` or CI step, and tests moved out of the test globs. They guard against accidents, not adversaries: a PR can edit the scripts, the baseline or the workflows, so review of those matters. Their tests are `scripts/pr-gates/pr-gates.test.mjs`.

## Making the checks required

A failing workflow blocks nothing until `main` requires it. Required checks and resolved conversations are a repository setting that needs an admin; [#25](https://github.com/beejsbj/chat-scrobbler/issues/25) records what is enforced.
