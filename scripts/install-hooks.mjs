#!/usr/bin/env node
// Point git at the tracked hooks in .githooks. Runs from `prepare` (bun install).
// Quiet no-op in CI and outside a git checkout. It also leaves alone another hooksPath, hooks
// already in .git/hooks (core.hooksPath would switch them off), and a repository that merely
// contains this one.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HOOKS = '.githooks'

export function install({
  env = process.env,
  git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }),
  exists = path => existsSync(resolve(root, path)),
  hooks = dir => (existsSync(resolve(root, dir)) ? readdirSync(resolve(root, dir)) : []),
} = {}) {
  if (env.CI || env.VERCEL) return 'skipped: CI'
  if (!exists(HOOKS)) return 'skipped: no .githooks'
  let current = ''
  try { current = git('config', '--get', 'core.hooksPath').trim() } catch { /* unset exits 1 */ }
  let top
  try { top = git('rev-parse', '--show-toplevel').trim() } catch { return 'skipped: not a git checkout' }
  if (realpathSync(top) !== realpathSync(root)) return `skipped: this directory sits inside another repository (${top})`
  if (current === HOOKS) return 'already installed'
  if (current) return `skipped: core.hooksPath is already ${current}`
  const own = hooks(git('rev-parse', '--git-path', 'hooks').trim()).filter(name => !name.endsWith('.sample'))
  if (own.length) return `skipped: .git/hooks already has ${own.join(', ')}, which core.hooksPath would switch off`
  git('config', 'core.hooksPath', HOOKS)
  return 'installed'
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(`git hooks: ${install()}`) } catch (error) { console.warn(`git hooks: could not install (${error.message})`) }
}
