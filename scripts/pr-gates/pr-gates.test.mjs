import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analyzeTestDiff, checkVerification, statedTestReason } from './lib.mjs'
import { run as runTestIntegrity } from './test-integrity.mjs'
import { run as runVerification } from './verification-section.mjs'

const quiet = fn => {
  const log = console.log
  const error = console.error
  console.log = console.error = () => {}
  try { return fn() } finally { console.log = log; console.error = error }
}

/** A --unified=0 diff of one modified file. */
const modified = (path, removed, added) => [
  `diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644', `--- a/${path}`, `+++ b/${path}`,
  '@@ -10,3 +10,3 @@', ...removed.map(l => `-${l}`), ...added.map(l => `+${l}`), '',
].join('\n')
const kinds = diff => analyzeTestDiff(diff).map(f => f.kind)
const T = 'src/__tests__/stage.test.ts'

// ---------------------------------------------------------------------------
// Verification section
// ---------------------------------------------------------------------------

test('a body with no Verification section fails', () => {
  assert.equal(checkVerification('## What changed\n\nStuff.').ok, false)
  assert.equal(checkVerification('').ok, false)
  assert.equal(checkVerification(undefined).ok, false)
})

test('an empty, placeholder, comment-only or too-short section fails', () => {
  for (const body of [
    '## Verification\n\n## Not checked\nnothing',
    '## Verification\n\nTODO\n',
    '## Verification\n\nn/a',
    '## Verification\n\n<!-- Required. What you ran and what it showed -->\n\n## Not checked',
    '## Verification\n\nran it, ok',
  ]) assert.equal(checkVerification(body).ok, false, body)
})

test('a section with commands and results passes, at any heading level', () => {
  const evidence = '`bun run lint` exits 0; `bun run type-check` exits 0; the new test fails on the old code.'
  assert.equal(checkVerification(`## What\n\nx\n\n## Verification\n\n${evidence}\n\n## Not checked\n\nnothing`).ok, true)
  assert.equal(checkVerification(`### Verification\n${evidence}`).ok, true)
  assert.equal(checkVerification(`## Verification\n\nNot run: documentation only, no behaviour changed.`).ok, true)
})

test('a "Verification" heading inside a code fence does not count', () => {
  assert.equal(checkVerification('```\n## Verification\nbun run lint exits 0 and type-check exits 0\n```').ok, false)
})

test('"Not run: <why>" passes with a short honest reason, but not with an empty one', () => {
  assert.equal(checkVerification('## Verification\nNot run: docs only').ok, true)
  assert.equal(checkVerification('## Verification\nNot run:').ok, false)
  assert.equal(checkVerification('## Verification\nNot run: x').ok, false)
})

test('the verification-section script exits 1 without the section and 0 with it', () => {
  assert.equal(quiet(() => runVerification('## What\n\nx')), 1)
  assert.equal(quiet(() => runVerification('## Verification\n\n`bun run test:run` passed: 1562 tests, 0 failed.')), 0)
})

// ---------------------------------------------------------------------------
// Stated reason
// ---------------------------------------------------------------------------

test('a stated reason needs the label and real words', () => {
  assert.ok(statedTestReason('Test change: the feature was removed in BJS-495, so its tests go too.'))
  assert.ok(statedTestReason('- Test changes — widened because the DSP now rounds to the block size'))
  assert.equal(statedTestReason('Test change: n/a'), null)
  assert.equal(statedTestReason('Test change: <why this is right>'), null)
  assert.equal(statedTestReason('Test change: because'), null)
  assert.equal(statedTestReason('We changed a test because the feature was removed.'), null)
  // a placeholder line before the real one does not hide it; a quoted example in a fence does not count
  assert.ok(statedTestReason('Test change: <why>\n\nTest change: the bound moved with the new easing curve.'))
  assert.equal(statedTestReason('```\nTest change: an example reason that is long enough\n```'), null)
  assert.equal(statedTestReason('<!-- Test change: put the reason here, like this -->'), null)
})

// ---------------------------------------------------------------------------
// Test diff analysis
// ---------------------------------------------------------------------------

test('deleting a test file is flagged', () => {
  const diff = ['diff --git a/src/__tests__/old.test.ts b/src/__tests__/old.test.ts', 'deleted file mode 100644',
    'index 1111111..0000000', '--- a/src/__tests__/old.test.ts', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-it("x", () => {})', '-expect(1).toBe(1)', ''].join('\n')
  assert.deepEqual(kinds(diff), ['deleted-file'])
})

test('adding a skip, todo or focus is flagged, a comment about one is not', () => {
  for (const line of ['  it.skip("plays", () => {', 'describe.skip("stage", () => {', '  xit("plays", () => {', '  test.todo("later")',
    '  it.skipIf(isCI)("plays", () => {', '  it.only("plays", () => {']) {
    assert.ok(kinds(modified(T, ['  it("plays", () => {'], [line])).includes('skipped'), line)
  }
  assert.deepEqual(kinds(modified(T, ['  // old'], ['  // we used to it.skip() this'])), [])
  // found by the gate's own first CI run: a test that quotes a skip marker is not skipping anything
  assert.deepEqual(kinds(modified(T, ['  const a = 1'], ['  const line = \'  it.skip("plays", () => {\''])), [])
})

test('removing a test case or assertions is flagged; renaming one is not', () => {
  assert.ok(kinds(modified(T, ['  it("a", () => {', '    expect(a).toBe(1)', '  })'], [])).includes('removed-tests'))
  assert.ok(kinds(modified(T, ['    expect(a).toBe(1)', '    expect(b).toBe(2)'], ['    expect(a).toBe(1)'])).includes('removed-assertions'))
  assert.deepEqual(kinds(modified(T, ['  it("plays a note", () => {'], ['  it("plays a held note", () => {'])), [])
})

test('commenting a test or assertion out is flagged', () => {
  assert.ok(kinds(modified(T, ["  it('x', () => {", '    expect(a).toBe(1)', '  })'], ["  // it('x', () => {", '  //   expect(a).toBe(1)', '  // })'])).includes('removed-tests'))
  assert.ok(kinds(modified(T, ['    expect(a).toBe(1)'], ['    // expect(a).toBe(1)'])).includes('removed-assertions'))
  assert.deepEqual(kinds(modified(T, ['  // old note'], ['  // new note'])), [])
})

test('deleting one test and adding a different one in the same file is flagged', () => {
  const found = analyzeTestDiff(modified(T, ["  it('keeps order', () => {", '    expect(a).toBe(1)', '  })'], ["  it('rejects an empty list', () => {", '    expect(b).toBe(2)', '  })']))
  assert.ok(found.some(f => f.kind === 'removed-tests' && /keeps order/.test(f.detail)), JSON.stringify(found))
})

test('more skip forms are flagged', () => {
  for (const line of ["  it.concurrent.skip('x', f)", "  it('x', { skip: true }, f)", '  this.skip()', "  describe.sequential.skip('x', f)"]) {
    assert.ok(kinds(modified(T, ['  const a = 1'], [line])).includes('skipped'), line)
  }
})

test('a raised minimum is not a widened tolerance', () => {
  assert.deepEqual(kinds(modified(T, ['const threshold = 0.5'], ['const threshold = 0.8'])), [])
  assert.deepEqual(kinds(modified(T, ['const tolerance = 0.5'], ['const tolerance = 0.8'])), ['widened'])
})

test('content lines that start with -- or ++ are read as content', () => {
  const diff = ['diff --git a/src/__tests__/a.test.ts b/src/__tests__/a.test.ts', '--- a/src/__tests__/a.test.ts', '+++ b/src/__tests__/a.test.ts', '@@ -1 +1 @@', '---- it("x", f)', '++++ it.skip("x", f)'].join('\n')
  assert.equal(analyzeTestDiff(diff).length, 0) // not a real skip line (starts with ++++), and must not crash
})

test('real past loosening is flagged: a bound widened (from the pilot repo)', () => {
  const found = analyzeTestDiff(modified(T, ['    expect(playedString?.opacity).toBeLessThan(0.3);'], ['    expect(playedString?.opacity).toBeLessThan(0.6);']))
  assert.deepEqual(found.map(f => f.kind), ['weakened'])
  assert.match(found[0].detail, /upper bound widened/)
})

test('real past loosening is flagged: a lower bound relaxed (from the pilot repo)', () => {
  const found = analyzeTestDiff(modified(T, ['    expect(interiorWidth).toBeGreaterThanOrEqual(10.2);'], ['    expect(interiorWidth).toBeGreaterThanOrEqual(0.8);']))
  assert.match(found[0].detail, /lower bound widened/)
})

test('real past tightening and re-baselining are not flagged', () => {
  // 136 -> 72 voices; <= became <; a new expected value at the same precision
  assert.deepEqual(kinds(modified(T, ['    expect(core.voiceCount).toBeLessThanOrEqual(136)'], ['    expect(core.voiceCount).toBeLessThanOrEqual(72)'])), [])
  assert.deepEqual(kinds(modified(T, ['    expect(radii[1]).toBeLessThanOrEqual(radii[2]!);'], ['    expect(radii[1]).toBeLessThan(radii[2]!);'])), [])
  assert.deepEqual(kinds(modified(T, ['    expect(events[0].duration).toBeCloseTo(520, 0);'], ['    expect(events[0].duration).toBeCloseTo(500, 0);'])), [])
})

test('a relaxed comparison on an unchanged operand is flagged (< became <=)', () => {
  assert.deepEqual(kinds(modified(T, ['    expect(a).toBeLessThan(b)'], ['    expect(a).toBeLessThanOrEqual(b)'])), ['weakened'])
})

test('lowering toBeCloseTo precision is flagged, raising it is not', () => {
  assert.deepEqual(kinds(modified(T, ['    expect(x).toBeCloseTo(1.5, 6)'], ['    expect(x).toBeCloseTo(1.5, 2)'])), ['weakened'])
  assert.deepEqual(kinds(modified(T, ['    expect(x).toBeCloseTo(1.5)'], ['    expect(x).toBeCloseTo(1.5, 6)'])), [])
  assert.deepEqual(kinds(modified(T, ['    expect(x).toBeCloseTo(1.5, 6)'], ['    expect(x).toBeCloseTo(1.5)'])), ['weakened'])
})

test('a stricter matcher becoming a weaker one is flagged', () => {
  for (const [before, after] of [
    ['expect(a).toBe(true)', 'expect(a).toBeTruthy()'],
    ['expect(list).toEqual([1, 2])', 'expect(list).toContain(1)'],
    ['expect(list).toHaveLength(3)', 'expect(list).toBeDefined()'],
    ['expect(a).toBe(1)', 'expect(a).not.toBe(2)'],
    ['expect(call).toHaveBeenCalledWith(1)', 'expect(call).toHaveBeenCalledWith(expect.any(Number))'],
  ]) assert.deepEqual(kinds(modified(T, [`    ${before}`], [`    ${after}`])), ['weakened'], `${before} -> ${after}`)
  assert.deepEqual(kinds(modified(T, ['    expect(a).toBeTruthy()'], ['    expect(a).toBe(true)'])), [])
})

test('changing what is asserted is not weakening it: extra arguments, a different negated claim', () => {
  assert.deepEqual(kinds(modified(T, ['    expect(mocks.prepare).toHaveBeenLastCalledWith(context, resolved)'],
    ['    expect(mocks.prepare).toHaveBeenLastCalledWith(context, resolved, expect.any(AbortSignal))'])), [])
  assert.deepEqual(kinds(modified(T, ['    expect(mocks.stop).toHaveBeenCalledTimes(1)'], ['    expect(mocks.stop).not.toHaveBeenCalled()'])), [])
})

test('assertions split over lines are paired by their continuation matcher', () => {
  assert.deepEqual(kinds(modified(T, ['      .toBeLessThan(0.3);'], ['      .toBeLessThan(0.6);'])), ['weakened'])
})

test('a widened tolerance constant is flagged, a tightened one is not', () => {
  assert.deepEqual(kinds(modified(T, ['const EPSILON = 1e-6'], ['const EPSILON = 1e-3'])), ['widened'])
  assert.deepEqual(kinds(modified(T, ['const TOLERANCE = 0.05'], ['const TOLERANCE = 0.01'])), [])
})

test('non-test files are ignored, and spec files and __tests__ directories count', () => {
  assert.deepEqual(kinds(modified('src/stage.ts', ['expect(a).toBe(1)'], ['it.skip("x")'])), [])
  assert.deepEqual(kinds(modified('scripts/x.spec.mjs', ['  it("a", () => {})'], ['  it.skip("a", () => {})'])), ['skipped'])
  assert.deepEqual(kinds(modified('src/__tests__/helpers/h.ts', ['  it("a", () => {})'], ['  it.skip("a", () => {})'])), ['skipped'])
})

// ---------------------------------------------------------------------------
// This repo: bun:test and the Python embedder
// ---------------------------------------------------------------------------

test("bun:test's conditional and expected-failure forms count as skips", () => {
  for (const line of ['  test.if(process.platform === "linux")("x", f)', '  test.todoIf(isCI)("x", f)', '  test.failing("x", f)']) {
    assert.ok(kinds(modified('test/a.test.ts', ['  const a = 1'], [line])).includes('skipped'), line)
  }
})

test('a test whose title is wrapped onto the next line is still seen when removed', () => {
  const found = analyzeTestDiff(modified('test/a.test.ts', ['test(', '  "keeps the raw capture",', '  f,', ')'], ['test(', '  "parses nothing at all",', '  g,', ')']))
  assert.ok(found.some(f => f.kind === 'removed-tests' && /keeps the raw capture/.test(f.detail)), JSON.stringify(found))
})

test('a widened bound written with numeric separators is flagged (test/asset-outcomes.test.ts writes 2_000)', () => {
  assert.deepEqual(kinds(modified(T, ['    expect(size).toBeLessThan(2_000);'], ['    expect(size).toBeLessThan(20_000);'])), ['weakened'])
  assert.deepEqual(kinds(modified(T, ['    expect(size).toBeLessThan(20_000);'], ['    expect(size).toBeLessThan(2_000);'])), [])
  assert.deepEqual(kinds(modified(T, ['const TOLERANCE_MS = 1_000'], ['const TOLERANCE_MS = 9_000'])), ['widened'])
})

const P = 'services/embedder/tests/test_media.py'
const flips = (path, before, after) => kinds(modified(path, [`    ${before}`], [`    ${after}`]))

test('a tolerance widened inside a one-line assertion is flagged', () => {
  for (const [path, before, after] of [
    [P, 'self.assertTrue(math.isclose(a, b, rel_tol=1e-9))', 'self.assertTrue(math.isclose(a, b, rel_tol=0.5))'],
    [P, 'self.assertTrue(np.allclose(a, b, atol=1e-6))', 'self.assertTrue(np.allclose(a, b, atol=1.0))'],
    [P, 'self.assertLess(err, TOL * 1)', 'self.assertLess(err, TOL * 100)'],
    [T, 'expect(close(a, b, { tolerance: 0.001 })).toBe(true)', 'expect(close(a, b, { tolerance: 100 })).toBe(true)'],
    [T, 'expect(err).toBeLessThan(EPSILON * 1)', 'expect(err).toBeLessThan(EPSILON * 1000)'],
    [T, '.toEqual(approx(5, { tolerance: 0.1 }))', '.toEqual(approx(5, { tolerance: 10 }))'],
  ]) assert.deepEqual(flips(path, before, after), ['widened'], `${before} -> ${after}`)
  assert.deepEqual(flips(T, 'expect(close(a, b, { tolerance: 100 })).toBe(true)', 'expect(close(a, b, { tolerance: 0.001 })).toBe(true)'), [])
})

test('Python: assertAlmostEqual loosened through defaults, delta or a positional places is flagged', () => {
  for (const [before, after] of [
    ['self.assertAlmostEqual(x, 1.0, places=10)', 'self.assertAlmostEqual(x, 1.0)'],
    ['self.assertAlmostEqual(x, 1.0)', 'self.assertAlmostEqual(x, 1.0, delta=100)'],
    ['self.assertAlmostEqual(x, 1.0, places=7)', 'self.assertAlmostEqual(x, 1.0, delta=100)'],
    ['self.assertAlmostEqual(x, 1.0, 7)', 'self.assertAlmostEqual(x, 1.0, 1)'],
    ['self.assertAlmostEqual(x, 1.0, delta=1e-12)', 'self.assertAlmostEqual(x, 1.0)'],
  ]) assert.deepEqual(flips(P, before, after), ['weakened'], `${before} -> ${after}`)
  for (const [before, after] of [
    ['self.assertAlmostEqual(x, 1.0)', 'self.assertAlmostEqual(x, 1.0, places=10)'],
    ['self.assertAlmostEqual(x, 1.0, delta=100)', 'self.assertAlmostEqual(x, 1.0)'],
    ['self.assertAlmostEqual(x, 1.0)', 'self.assertAlmostEqual(x, 2.0)'],
    ['self.assertAlmostEqual(x, 1.0, delta=slack)', 'self.assertAlmostEqual(x, 1.0, delta=slack)'],
  ]) assert.deepEqual(flips(P, before, after), [], `${before} -> ${after}`)
})

test('Python: the shared test_ prefix does not turn a replacement into a rename', () => {
  for (const [before, after] of [['test_rejects_symlink', 'test_accepts_symlink'], ['test_http_timeout', 'test_http_retry'], ['test_load_model', 'test_load_config']]) {
    assert.deepEqual(flips(P, `def ${before}(self):`, `def ${after}(self):`), ['removed-tests'], `${before} -> ${after}`)
  }
  assert.deepEqual(flips(P, 'def test_rejects_a_symlink(self):', 'def test_rejects_any_symlink(self):'), [])
})

test('weakening is seen through await, resolves, rejects and trailing comments', () => {
  for (const [path, before, after] of [
    [T, 'await expect(load()).resolves.toEqual({ a: 1 })', 'await expect(load()).resolves.toBeDefined()'],
    [T, 'await expect(p).rejects.toBeInstanceOf(E)', 'await expect(p).rejects.toBeDefined()'],
    [T, 'expect(p).resolves.toBe(1)', 'expect(p).resolves.toBeTruthy()'],
    [T, '.resolves.toEqual(1)', '.resolves.toBeDefined()'],
    [T, 'expect(x).toEqual(1)', 'expect(x).toBeDefined() // loosened'],
    [P, 'self.assertEqual(a, 1)', 'self.assertTrue(a)  # ok'],
  ]) assert.deepEqual(flips(path, before, after), ['weakened'], `${before} -> ${after}`)
  // a // or # inside a string is not a comment
  assert.deepEqual(flips(T, "expect(url).toBe('https://example.com/a')", "expect(url).toBe('https://example.com/b')"), [])
  assert.deepEqual(flips(P, "self.assertEqual(tag, '# a')", "self.assertEqual(tag, '# b')"), [])
})


test('Python: a skip decorator or skipTest call is flagged', () => {
  for (const line of ['    @unittest.skip("flaky")', '    @unittest.skipUnless(shutil.which("docker"), "x")', '    @unittest.expectedFailure', '        self.skipTest("no ffmpeg")', '        raise unittest.SkipTest("x")']) {
    assert.deepEqual(kinds(modified(P, ['    # old'], [line])), ['skipped'], line)
  }
})

test('Python: a removed test method and removed assertions are flagged, commented-out ones too', () => {
  const removed = ['    def test_rejects_urls(self):', '        self.assertRaises(MediaError, load, url)']
  assert.deepEqual(kinds(modified(P, removed, [])), ['removed-tests', 'removed-assertions'])
  assert.deepEqual(kinds(modified(P, removed, removed.map(l => `# ${l}`))), ['removed-tests', 'removed-assertions'])
})

test('Python: a weaker assertion or looser precision is flagged, a stricter one is not', () => {
  for (const [before, after] of [
    ['self.assertEqual(a, 3)', 'self.assertTrue(a)'],
    ['self.assertEqual(names, ["a"])', 'self.assertIn(names, [["a"], []])'],
    ['self.assertAlmostEqual(x, 1.0, places=6)', 'self.assertAlmostEqual(x, 1.0, places=2)'],
    ['self.assertAlmostEqual(x, 1.0)', 'self.assertAlmostEqual(x, 1.0, places=3)'],
    ['self.assertAlmostEqual(x, 1.0, delta=0.1)', 'self.assertAlmostEqual(x, 1.0, delta=0.5)'],
  ]) assert.deepEqual(kinds(modified(P, [`        ${before}`], [`        ${after}`])), ['weakened'], `${before} -> ${after}`)
  assert.deepEqual(kinds(modified(P, ['        self.assertTrue(a)'], ['        self.assertEqual(a, True)'])), [])
})

test('Python files outside a tests directory are not test files', () => {
  assert.deepEqual(kinds(modified('services/embedder/media.py', ['    def test_x(self):'], [])), [])
})

// ---------------------------------------------------------------------------
// The script against a real git history
// ---------------------------------------------------------------------------

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' })

function withRepo(files, change, check) {
  const cwd = mkdtempSync(join(tmpdir(), 'pr-gates-'))
  try {
    git(cwd, 'init', '-q', '-b', 'main')
    mkdirSync(join(cwd, 'src/__tests__'), { recursive: true })
    for (const [path, text] of Object.entries(files)) writeFileSync(join(cwd, path), text)
    git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', 'base')
    git(cwd, 'checkout', '-qb', 'practice')
    change(cwd)
    git(cwd, 'add', '-A'); git(cwd, 'commit', '-qm', 'change')
    check(cwd)
  } finally { rmSync(cwd, { recursive: true, force: true }) }
}

const BASE = { 'src/__tests__/a.test.ts': 'it("a", () => {\n  expect(f()).toBeLessThan(0.3)\n})\n', 'src/__tests__/b.test.ts': 'it("b", () => {\n  expect(g()).toBe(1)\n})\n' }
const reason = 'Test change: the feature was removed in BJS-495, so its tests go with it.'
const go = (cwd, body) => quiet(() => runTestIntegrity({ base: 'main', head: 'practice', body, cwd }))

test('deleting a test fails without a reason and passes with one', () => {
  withRepo(BASE, cwd => unlinkSync(join(cwd, 'src/__tests__/b.test.ts')), cwd => {
    assert.equal(go(cwd, '## Verification\n\nran it'), 1)
    assert.equal(go(cwd, `${reason}`), 0)
  })
})

test('skipping a test fails without a reason and passes with one', () => {
  withRepo(BASE, cwd => writeFileSync(join(cwd, 'src/__tests__/b.test.ts'), 'it.skip("b", () => {\n  expect(g()).toBe(1)\n})\n'), cwd => {
    assert.equal(go(cwd, ''), 1)
    assert.equal(go(cwd, reason), 0)
  })
})

test('loosening a test fails without a reason and passes with one', () => {
  withRepo(BASE, cwd => writeFileSync(join(cwd, 'src/__tests__/a.test.ts'), 'it("a", () => {\n  expect(f()).toBeLessThan(0.6)\n})\n'), cwd => {
    assert.equal(go(cwd, ''), 1)
    assert.equal(go(cwd, 'Test change: n/a'), 1)
    assert.equal(go(cwd, 'Test change: the new easing peaks at 0.55, which the old bound forbade.'), 0)
  })
})

test('a rename plus weakening, and a non-ASCII test name, are still seen', () => {
  withRepo(BASE, cwd => {
    git(cwd, 'mv', 'src/__tests__/a.test.ts', 'src/__tests__/é.test.ts')
    writeFileSync(join(cwd, 'src/__tests__/é.test.ts'), 'it("a", () => {\n  expect(f()).toBeLessThan(0.9)\n})\n')
  }, cwd => {
    assert.equal(go(cwd, ''), 1)
    assert.equal(go(cwd, reason), 0)
  })
  withRepo({ ...BASE, 'src/__tests__/é.test.ts': 'it("e", () => {\n  expect(1).toBe(1)\n})\n' }, cwd => unlinkSync(join(cwd, 'src/__tests__/é.test.ts')), cwd => {
    assert.equal(go(cwd, ''), 1)
  })
})

test('a change that touches no test, or adds one, passes with no reason', () => {
  withRepo(BASE, cwd => {
    writeFileSync(join(cwd, 'src/x.ts'), 'export const x = 1\n')
    writeFileSync(join(cwd, 'src/__tests__/c.test.ts'), 'it("c", () => {\n  expect(1).toBe(1)\n})\n')
  }, cwd => assert.equal(go(cwd, ''), 0))
})
