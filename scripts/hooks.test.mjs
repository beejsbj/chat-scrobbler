import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import { install } from './install-hooks.mjs'
import { compare, countByFile, parseReport } from './lint/biome-ratchet.mjs'
import { plan } from './pre-commit.mjs'

const names = files => plan(files).map(step => step.name)
const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')

test('a docs-and-images commit skips every check', () => {
  assert.deepEqual(names(['README.md', 'docs/EMBEDDINGS.md', 'packages/extension/static/icons/icon16.png', 'LICENSE']), [])
})

test('a TypeScript commit runs lint, the type check and related tests', () => {
  assert.deepEqual(names(['src/store/raw.ts', 'README.md']), ['lint', 'type check', 'related tests'])
  assert.deepEqual(plan(['src/store/raw.ts']).at(-1).args, ['test', '--changed=HEAD', '--pass-with-no-tests'])
})

test('an embedder change also runs ruff and the embedder suite', () => {
  assert.deepEqual(names(['services/embedder/media.py']), ['lint', 'lint (python)', 'type check', 'related tests', 'embedder tools', 'embedder tests'])
  assert.ok(names(['docker-compose.yml']).includes('embedder tests'))
  assert.ok(!names(['services/embedder/verification/receipt.json']).includes('embedder tests'))
  assert.ok(!names(['services/embedder/README.md', 'src/config.ts']).includes('embedder tests'))
})

test('deleting or renaming code runs the whole suite, because related-test selection sees nothing', () => {
  assert.deepEqual(plan(['src/a.ts'], ['src/a.ts']).at(-1), { name: 'all tests (code was deleted or renamed)', command: 'bun', args: ['test'] })
  assert.deepEqual(plan(['src/a.ts', 'docs/x.md'], ['docs/x.md']).at(-1).args, ['test', '--changed=HEAD', '--pass-with-no-tests'])
})

test('a requirements file is not docs', () => {
  assert.ok(names(['services/embedder/requirements.txt']).includes('embedder tests'))
})

test('the embedder suite does not run with tools missing, because its tests would skip themselves', () => {
  const steps = plan(['services/embedder/media.py'])
  const at = steps.findIndex(step => step.name === 'embedder tools')
  assert.equal(steps[at + 1].name, 'embedder tests')
  assert.match(steps[at].args.join(' '), /ffmpeg.*ffprobe.*docker compose version/)
})

function fakeGit(config) {
  const calls = []
  const git = (...args) => {
    calls.push(args.join(' '))
    if (args.includes('--show-toplevel')) return `${config.toplevel ?? root}\n`
    if (args.includes('--git-path')) return 'hooks-dir\n'
    if (args[0] === 'config' && args[1] === '--get') { if (config.hooksPath) return config.hooksPath; throw new Error('unset') }
    return ''
  }
  return { git, calls }
}

test('installing points git at .githooks once, and leaves another hooksPath alone', () => {
  let fake = fakeGit({})
  assert.equal(install({ env: {}, git: fake.git, exists: () => true, hooks: () => [] }), 'installed')
  assert.ok(fake.calls.includes('config core.hooksPath .githooks'))
  fake = fakeGit({ hooksPath: '.githooks' })
  assert.equal(install({ env: {}, git: fake.git, exists: () => true }), 'already installed')
  fake = fakeGit({ hooksPath: '/somewhere/else' })
  assert.match(install({ env: {}, git: fake.git, exists: () => true }), /already \/somewhere\/else/)
  assert.ok(!fake.calls.some(call => call.startsWith('config core.hooksPath')))
})

test('installing leaves existing hooks and an enclosing repository alone', () => {
  let fake = fakeGit({})
  assert.match(install({ env: {}, git: fake.git, exists: () => true, hooks: () => ['pre-commit.sample', 'pre-commit'] }), /^skipped: .*pre-commit/)
  fake = fakeGit({ toplevel: dirname(root) })
  assert.match(install({ env: {}, git: fake.git, exists: () => true, hooks: () => [] }), /^skipped: .*another repository/)
  assert.ok(!fake.calls.some(call => call.startsWith('config core.hooksPath')))
  fake = fakeGit({})
  assert.equal(install({ env: {}, git: fake.git, exists: () => true, hooks: () => ['pre-commit.sample'] }), 'installed')
})

test('installing does nothing in CI or without .githooks', () => {
  const fake = fakeGit({})
  assert.equal(install({ env: { CI: 'true' }, git: fake.git, exists: () => true }), 'skipped: CI')
  assert.equal(install({ env: {}, git: fake.git, exists: () => false }), 'skipped: no .githooks')
  assert.deepEqual(fake.calls, [])
})

// The Dockerfile runs `bun install` with only package.json and bun.lock copied in.
test('prepare tolerates a checkout that has no installer script', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.match(scripts.prepare, /^test ! -f scripts\/install-hooks\.mjs \|\| /)
})

// Lint walks the whole checkout and skips only what git ignores.
test('worktrees nested in the checkout are ignored, so their files are not linted', () => {
  assert.doesNotThrow(() => execFileSync('git', ['check-ignore', '--no-index', '-q', '.claude/worktrees/x/src/a.ts'], { cwd: root }))
})

const hit = (path, category) => ({ location: { path }, category })

test('the lint ratchet fails on a new hit, in an old file or a new one, and only then', () => {
  const baseline = countByFile([hit('a.ts', 'lint/x'), hit('a.ts', 'lint/x')])
  const over = current => compare(baseline, countByFile(current)).over
  assert.deepEqual(over([hit('a.ts', 'lint/x'), hit('a.ts', 'lint/x')]), [])
  assert.deepEqual(over([hit('a.ts', 'lint/x'), hit('a.ts', 'lint/x'), hit('a.ts', 'lint/x')]), [{ file: 'a.ts', rule: 'lint/x', was: 2, now: 3 }])
  assert.equal(over([hit('a.ts', 'lint/y')]).length, 1) // another rule in a baselined file
  assert.equal(over([hit('new.ts', 'lint/x')]).length, 1)
})

test('fixing an old hit passes and is reported as slack', () => {
  const { over, under } = compare({ 'a.ts': { 'lint/x': 2 } }, { 'a.ts': { 'lint/x': 1 } })
  assert.deepEqual(over, [])
  assert.deepEqual(under, [{ file: 'a.ts', rule: 'lint/x', was: 2, now: 1 }])
})

test('the ratchet fails closed on a run that did not really check', () => {
  const report = (summary, diagnostics = []) => JSON.stringify({ summary, diagnostics })
  assert.throws(() => parseReport('biome crashed'), /no JSON report/)
  assert.throws(() => parseReport(report({ changed: 0, unchanged: 0 })), /checked no files/)
  assert.throws(() => parseReport(report({ changed: 0, unchanged: 3, diagnosticsNotPrinted: 5 })), /truncated/)
  assert.throws(() => countByFile([{ category: 'configuration' }]), /no file/)
  assert.ok(parseReport(report({ changed: 0, unchanged: 3, diagnosticsNotPrinted: 0 })))
})
