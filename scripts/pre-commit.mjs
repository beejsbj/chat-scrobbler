#!/usr/bin/env bun
// Pre-commit: lint, type check, and the tests related to the staged files, through the repo's own
// package scripts. Related tests are the ones `bun test --changed` finds through the import graph
// from what differs from HEAD (unstaged edits count too); tests that only reach code by spawning
// it are CI's job. A change under services/embedder runs its whole unittest suite.
import { spawnSync, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// No .txt: services/embedder/requirements.txt is what its image installs from.
const NOT_CODE = /\.(?:md|png|jpe?g|gif|svg|webp|ico)$|^docs\/|^LICENSE$/
const PYTHON = /\.py$|^ruff\.toml$/
// Not .json receipts or prose: what the embedder's unittest suite can be broken by.
const EMBEDDER = /^services\/embedder\/(?!verification\/)|^test\/support\/.*\.py$|^(?:docker-compose[\w.-]*\.yml|\.env\.example)$/

/** Staged paths, and those among them that are gone. A rename counts as a deletion plus an addition. */
export function stagedFiles(filter = 'ACDMRT') {
  return execFileSync('git', ['diff', '--cached', '--name-only', '--no-renames', `--diff-filter=${filter}`, '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0').filter(Boolean)
}

/** The checks to run for a set of staged files, in order. Empty when only docs or images are staged. */
export function plan(files, deleted = []) {
  // Deleted files count: removing a module can break its importers.
  const code = files.filter(file => !NOT_CODE.test(file))
  if (!code.length) return []
  const bun = (name, ...args) => ({ name, command: 'bun', args })
  const steps = [bun('lint', 'run', 'lint')]
  if (code.some(file => PYTHON.test(file))) steps.push(bun('lint (python)', 'run', 'lint:py'))
  steps.push(bun('type check', 'run', 'typecheck'))
  // `bun test --changed` selects nothing for a module that is gone, so run everything then.
  steps.push(deleted.some(file => !NOT_CODE.test(file))
    ? bun('all tests (code was deleted or renamed)', 'test')
    : bun('related tests', 'test', '--changed=HEAD', '--pass-with-no-tests'))
  if (code.some(file => EMBEDDER.test(file))) {
    // The suite skips its ffmpeg and Compose tests when those are missing: fail instead.
    steps.push({ name: 'embedder tools', command: 'sh', args: ['-c', 'ffmpeg -version >/dev/null && ffprobe -version >/dev/null && docker compose version >/dev/null'] })
    steps.push(bun('embedder tests', 'run', 'test:embedder'))
  }
  return steps
}

function main() {
  const steps = plan(stagedFiles(), stagedFiles('D'))
  if (!steps.length) { console.log('pre-commit: nothing staged, or only docs and images: skipping checks.'); return 0 }
  if (!existsSync(resolve(root, 'node_modules/@biomejs/biome'))) {
    console.error('pre-commit: dependencies are missing, so the checks cannot run. Run `bun install --frozen-lockfile` (or skip once with `git commit --no-verify`; CI still runs them).')
    return 1
  }
  // Git exports GIT_INDEX_FILE and friends to hooks. Tests that create their own repos must not
  // inherit them, or they write into this checkout.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR|OBJECT_DIRECTORY)$/.test(key)))
  for (const step of steps) {
    console.log(`\npre-commit: ${step.name}`)
    const result = spawnSync(step.command, step.args, { cwd: root, stdio: 'inherit', env })
    if (result.status !== 0) {
      console.error(`\npre-commit: ${step.name} failed (${result.error?.message ?? `exit ${result.status ?? result.signal}`}). Fix it, or skip once with \`git commit --no-verify\` (CI still runs it).`)
      return result.status || 1
    }
  }
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main()
