// Two PR gates, as pure functions so they can be tested without GitHub.
//
//   checkVerification(body)      a PR body must carry a real "## Verification" section
//   analyzeTestDiff(diff)        a diff must not delete, skip or loosen a test ...
//   statedTestReason(body)       ... unless the PR body says why ("Test change: <reason>")
//
// This guards against accidents, not adversaries: a PR can edit these files, so the
// real backstop is review plus branch protection. Heuristics are line-based on purpose
// (no parser). Reads bun:test (Jest-style) and Python unittest; see docs/checks.md for
// what they miss.

// ---------------------------------------------------------------------------
// Configuration: what counts as a test file, and a stated reason.
// ---------------------------------------------------------------------------

// bun:test files anywhere, plus the Python embedder's unittest files.
export const TEST_FILE = /(^|\/)(__tests__\/|[^/]*\.(test|spec)\.[cm]?[jt]sx?$|tests\/test_[^/]*\.py$)/

const MIN_VERIFICATION_CHARS = 30
const MIN_REASON_CHARS = 20

// ---------------------------------------------------------------------------
// Gate 1: Verification section
// ---------------------------------------------------------------------------

const stripComments = text => text.replace(/<!--[\s\S]*?-->/g, '')

/** Text under a "## Verification" heading, up to the next heading, or null. */
export function verificationSection(body) {
  const lines = stripComments(body ?? '').split(/\r?\n/)
  let fence = false
  let start = -1
  let level = 0
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) { fence = !fence; continue }
    if (fence) continue
    const heading = lines[i].match(/^(#{1,6})\s+(.*?)\s*#*\s*$/)
    if (!heading) continue
    if (start >= 0 && heading[1].length <= level) return lines.slice(start, i).join('\n')
    if (start < 0 && /^verification\b/i.test(heading[2])) { start = i + 1; level = heading[1].length }
  }
  return start >= 0 ? lines.slice(start).join('\n') : null
}

const PLACEHOLDER = /^(?:[-*_>\s]*|(?:todo|tbd|tba|n\/?a|none|nothing|wip|pending|x+)\.?)$/i

/** @returns {{ ok: boolean, reason?: string }} */
export function checkVerification(body) {
  const section = verificationSection(body)
  if (section === null) {
    return { ok: false, reason: 'The PR description has no "## Verification" section. Add one listing what you ran and what it showed (commands and results), or "Not run: <why>".' }
  }
  const text = section.replace(/\s+/g, ' ').trim()
  if (PLACEHOLDER.test(text)) {
    return { ok: false, reason: 'The "## Verification" section is empty or a placeholder. Say what you ran and what it showed, or "Not run: <why>".' }
  }
  // "Not run: <why>" is an advertised form, so a short honest reason must pass.
  if (/^not run\s*[:—–-]\s*\S.{4,}/i.test(text)) return { ok: true }
  if (text.length < MIN_VERIFICATION_CHARS) {
    return { ok: false, reason: `The "## Verification" section is under ${MIN_VERIFICATION_CHARS} characters. Give the command or action and its result, or "Not run: <why>".` }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// Gate 2: tests deleted, skipped or loosened
// ---------------------------------------------------------------------------

/** The reason line in a PR body: "Test change: <reason>" (also "Test changes", "Test-change"). */
export function statedTestReason(body) {
  const text = stripComments(body ?? '').replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1[ \t]*$/gm, '')
  for (const match of text.matchAll(/^[ \t]*(?:[-*][ \t]+)?test[- ]?changes?[ \t]*[:—–-][ \t]*(.+)$/gim)) {
    const reason = match[1].trim()
    if (reason.length >= MIN_REASON_CHARS && !PLACEHOLDER.test(reason) && !/^<.*>$/.test(reason)) return reason
  }
  return null
}

/** Split a unified diff (ideally `--unified=0`) into per-file records. */
export function parseDiff(diff) {
  const files = []
  let file = null
  let hunk = null
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const paths = line.match(/^diff --git a\/(.+?) b\/(.+)$/)
      file = { path: paths?.[2] ?? line, oldPath: paths?.[1], deleted: false, added: false, hunks: [] }
      files.push(file)
      hunk = null
    } else if (!file) {
      // before the first file header: nothing to record
    } else if (line.startsWith('deleted file mode')) {
      file.deleted = true
    } else if (line.startsWith('new file mode')) {
      file.added = true
    } else if (line.startsWith('@@')) {
      hunk = { removed: [], added: [] }
      file.hunks.push(hunk)
    } else if (hunk && line.startsWith('-')) {
      hunk.removed.push(line.slice(1))
    } else if (hunk && line.startsWith('+')) {
      hunk.added.push(line.slice(1))
    }
  }
  return files
}

// A skip marker only counts at the start of a statement, so a test that mentions
// "it.skip(" inside a string or a comment (this gate's own tests do) is not a skip.
const SKIP = new RegExp(`^\\s*(?:${[
  '(?:it|test|describe|suite|bench)(?:\\s*\\.\\s*\\w+)*?\\s*\\.\\s*(?:skip|skipIf|if|todo|todoIf|only|fails|failing)\\b',
  '(?:xit|xtest|xdescribe|fit|fdescribe)\\s*\\(',
  '(?:ctx|t|this)\\.skip\\(',
  "(?:it|test|describe)\\s*\\(\\s*(['\"`]).*?\\1\\s*,\\s*\\{[^}]*\\bskip\\s*:\\s*true",
].join('|')})`)
const CASE = /(?:^|[^\w.])(?:it|test|bench|xit|xtest)\s*(?:\.\s*\w+(?:\([^)]*\))?\s*)*\(/
const ASSERTION = /\bexpect(?:\.soft|\.poll)?\s*\(|\bassert(?:\.\w+)?\s*\(|\bt\.(?:is|true|false|deepEqual|throws|assert)\w*\s*\(/g
// Only names whose direction is unambiguous: a bigger tolerance is always looser.
const TOLERANCE_NAME = /\b(?:tolerance|epsilon|eps|atol|rtol)\b|\b\w*_TOL\w*\b|\bTOL\w*\b/i
const NUMBER = /(?<![\w.$])-?\d+(?:\.\d+)?(?:e[+-]?\d+)?(?![\w.])|(?<![\w.$])-?\.\d+(?:e[+-]?\d+)?(?![\w.])/gi

const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/
const code = lines => lines.filter(line => !COMMENT_LINE.test(line))
const TITLE = /(?:^|[^\w.])(?:it|test|bench|xit|xtest)\s*(?:\.\s*\w+(?:\([^)]*\))?\s*)*\(\s*(['"`])(.*?)\1/
const words = text => new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
const similar = (a, b) => {
  const [x, y] = [words(a), words(b)]
  const shared = [...x].filter(word => y.has(word)).length
  return shared / Math.max(1, new Set([...x, ...y]).size) >= 0.5
}

/** Titles present before and gone after; a close rewording counts as a rename, not a removal. */
function missingTitles(removed, added, dialect) {
  // Titles are read across lines: a wrapped `test(` and its title sit on separate lines.
  const titlesOf = lines => [...dialect.code(lines).join('\n').matchAll(dialect.title)].map(match => match[2])
  const after = titlesOf(added)
  const gone = []
  for (const title of titlesOf(removed)) {
    const at = after.findIndex(candidate => candidate === title || similar(dialect.name(candidate), dialect.name(title)))
    if (at >= 0) after.splice(at, 1)
    else gone.push(title)
  }
  return gone
}

const countMatches = (lines, pattern, strip) => strip(lines).reduce((total, line) => {
  const regex = new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`)
  return total + (line.match(regex)?.length ?? 0)
}, 0)

// Matcher strictness. A drop in rank on the same subject is a weaker assertion.
const EXACT = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toHaveLength', 'toBeCloseTo', 'toHaveBeenCalledWith',
  'toHaveBeenNthCalledWith', 'toHaveBeenLastCalledWith', 'toHaveBeenCalledTimes', 'toMatchSnapshot',
  'toMatchInlineSnapshot', 'toBeNull', 'toBeUndefined', 'toBeNaN', 'toStrictEqual', 'toThrowErrorMatchingInlineSnapshot'])
const PARTIAL = new Set(['toContain', 'toContainEqual', 'toMatchObject', 'toMatch', 'toBeInstanceOf', 'toHaveProperty',
  'toBeGreaterThan', 'toBeGreaterThanOrEqual', 'toBeLessThan', 'toBeLessThanOrEqual', 'toThrow', 'toThrowError', 'toSatisfy'])
const rank = ({ negated, matcher }) => negated ? 1 : EXACT.has(matcher) ? 3 : PARTIAL.has(matcher) ? 2 : 1
// A negation only compares against the same matcher (toBe(1) -> not.toBe(2)); swapping
// toHaveBeenCalledWith(x) for not.toHaveBeenCalled() is a different claim, not a weaker one.
const comparable = (before, after) => before.negated === after.negated || before.matcher === after.matcher
const LOOSE_ARG = /\bexpect\.(?:any|anything|objectContaining|stringContaining|arrayContaining|stringMatching)\s*\(/

/** Split arguments at top-level commas. */
function splitArgs(text) {
  const parts = []
  let depth = 0
  let quote = ''
  let current = ''
  for (const char of text) {
    if (quote) { current += char; if (char === quote) quote = ''; continue }
    if ('\'"`'.includes(char)) { quote = char; current += char; continue }
    if ('([{'.includes(char)) depth++
    if (')]}'.includes(char)) depth--
    if (char === ',' && depth === 0) { parts.push(current.trim()); current = ''; continue }
    current += char
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

/** The line without a trailing comment; a marker inside a string stays. */
function withoutComment(line, marker) {
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') i++
    else if (quote) { if (line[i] === quote) quote = '' }
    else if ('\'"`'.includes(line[i])) quote = line[i]
    else if (line.startsWith(marker, i)) return line.slice(0, i)
  }
  return line
}

/** One assertion on a line: expect(subject).not.matcher(args), or a continuation ".matcher(args)". */
function parseAssertion(line) {
  const text = withoutComment(line, '//').trim()
  const whole = text.match(/^(?:(?:await|return)\s+)?expect(?:\.soft)?\((.*)\)\s*(\.\s*(?:resolves|rejects)\s*)?\.\s*(not\s*\.\s*)?(\w+)\((.*)\)\s*;?$/)
  // resolves/rejects is part of what is asserted about, so it belongs to the subject.
  if (whole) return { subject: `${whole[1]}${whole[2] ?? ''}`.replace(/\s+/g, ''), negated: Boolean(whole[3]), matcher: whole[4], args: splitArgs(whole[5]) }
  const rest = text.match(/^(?:\.\s*(?:resolves|rejects)\s*)?\.\s*(not\s*\.\s*)?(\w+)\((.*)\)\s*;?$/)
  if (rest) return { subject: null, negated: Boolean(rest[1]), matcher: rest[2], args: splitArgs(rest[3]) }
  return null
}

// 2_000 and 2000 are the same number.
const plain = text => text.replace(/(?<=\d)_(?=\d)/g, '')
const asNumber = text => (text !== undefined && /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(plain(text).trim())) ? Number(plain(text)) : null
const UPPER = new Set(['toBeLessThan', 'toBeLessThanOrEqual'])
const LOWER = new Set(['toBeGreaterThan', 'toBeGreaterThanOrEqual'])
const STRICT = new Set(['toBeLessThan', 'toBeGreaterThan'])

/** Why `after` asserts less than `before` on the same subject, or null. */
function weakening(before, after) {
  if (comparable(before, after) && rank(after) < rank(before)) return `${label(before)} became ${label(after)}`
  if (!before.negated && !after.negated && after.args.length <= before.args.length &&
      LOOSE_ARG.test(after.args.join(',')) && !LOOSE_ARG.test(before.args.join(','))) {
    return `${label(before)} now matches loosely (${after.args.join(', ').slice(0, 60)})`
  }
  if (before.negated || after.negated) return null
  const bound = (kind) => kind.has(before.matcher) && kind.has(after.matcher)
  const [b, a] = [asNumber(before.args[0]), asNumber(after.args[0])]
  if (b !== null && a !== null) {
    if (bound(UPPER) && (a > b || (a === b && STRICT.has(before.matcher) && !STRICT.has(after.matcher)))) {
      return `upper bound widened: ${before.matcher}(${before.args[0]}) -> ${after.matcher}(${after.args[0]})`
    }
    if (bound(LOWER) && (a < b || (a === b && STRICT.has(before.matcher) && !STRICT.has(after.matcher)))) {
      return `lower bound widened: ${before.matcher}(${before.args[0]}) -> ${after.matcher}(${after.args[0]})`
    }
  } else if ((bound(UPPER) || bound(LOWER)) && before.args[0] === after.args[0] &&
      STRICT.has(before.matcher) && !STRICT.has(after.matcher)) {
    return `bound relaxed: ${before.matcher} -> ${after.matcher} on ${before.args[0]}`
  }
  if (before.matcher === 'toBeCloseTo' && after.matcher === 'toBeCloseTo') {
    const [bd, ad] = [asNumber(before.args[1] ?? '2'), asNumber(after.args[1] ?? '2')]
    if (bd !== null && ad !== null && ad < bd) return `toBeCloseTo precision lowered from ${bd} to ${ad} digits`
  }
  return null
}

const label = ({ negated, matcher }) => `${negated ? 'not.' : ''}${matcher}`

/** A line pair that differs only in numbers, where a tolerance-named number grew. */
function toleranceWidened(rawBefore, rawAfter) {
  const [before, after] = [plain(rawBefore), plain(rawAfter)]
  if (!TOLERANCE_NAME.test(before) || !TOLERANCE_NAME.test(after)) return null
  const skeleton = text => text.replace(NUMBER, '#').replace(/\s+/g, ' ').trim()
  if (skeleton(before) !== skeleton(after)) return null
  const [bn, an] = [before.match(NUMBER), after.match(NUMBER)]
  if (!bn || !an || bn.length !== an.length) return null
  const grew = bn.some((value, i) => Math.abs(Number(an[i])) > Math.abs(Number(value)))
  return grew ? `tolerance widened: ${before.trim()} -> ${after.trim()}` : null
}

// ---------------------------------------------------------------------------
// Python unittest (services/embedder/tests)
// ---------------------------------------------------------------------------

const PY_SKIP = new RegExp(`^\\s*(?:${[
  '@(?:unittest\\.|pytest\\.mark\\.)?(?:skip|skipIf|skipUnless|skipif|xfail|expectedFailure)\\b',
  '(?:self\\.skipTest|pytest\\.skip|pytest\\.xfail)\\s*\\(',
  'raise\\s+(?:unittest\\.)?SkipTest\\b',
].join('|')})`)

const PY_EXACT = new Set(['assertEqual', 'assertIs', 'assertDictEqual', 'assertListEqual', 'assertTupleEqual',
  'assertSetEqual', 'assertSequenceEqual', 'assertMultiLineEqual', 'assertCountEqual', 'assertAlmostEqual',
  'assertIsNone', 'assertRaises', 'assertRaisesRegex'])
const PY_PARTIAL = new Set(['assertIn', 'assertRegex', 'assertIsInstance', 'assertGreater', 'assertGreaterEqual',
  'assertLess', 'assertLessEqual'])
const pyRank = name => PY_EXACT.has(name) ? 3 : PY_PARTIAL.has(name) ? 2 : 1

/** One whole assertion on a line: self.assertX(subject, ...). */
function parsePyAssertion(line) {
  const whole = withoutComment(line, '#').trim().match(/^self\.(assert\w+)\((.*)\)$/)
  if (!whole) return null
  const [subject = '', ...args] = splitArgs(whole[2])
  return { subject: subject.replace(/\s+/g, ''), matcher: whole[1], args }
}

const keyword = (assertion, name) => assertion.args.map(a => a.match(new RegExp(`^${name}\\s*=\\s*(.+)$`))?.[1]).find(Boolean)

/**
 * The difference an assertAlmostEqual allows: `delta`, else half a unit in the last of `places`
 * (keyword or third positional argument, 7 by default). Null when it is not a literal.
 */
function allowance(assertion) {
  const delta = keyword(assertion, 'delta')
  if (delta !== undefined) {
    const value = asNumber(delta)
    return value === null ? null : { value, label: `delta=${delta}` }
  }
  const positional = assertion.args[1]?.includes('=') ? undefined : assertion.args[1]
  const text = keyword(assertion, 'places') ?? positional
  const places = text === undefined || text === 'None' ? 7 : asNumber(text)
  return places === null ? null : { value: 0.5 * 10 ** -places, label: `places=${places}` }
}

function pyWeakening(before, after) {
  if (pyRank(after.matcher) < pyRank(before.matcher)) return `${before.matcher} became ${after.matcher}`
  if (before.matcher !== 'assertAlmostEqual' || after.matcher !== 'assertAlmostEqual') return null
  const [was, now] = [allowance(before), allowance(after)]
  return was && now && now.value > was.value ? `assertAlmostEqual loosened from ${was.label} to ${now.label}` : null
}

const JS = {
  skip: SKIP, testCase: CASE, assertion: ASSERTION, title: new RegExp(TITLE.source, 'g'),
  code, parse: parseAssertion, weakening, name: title => title,
}
const PYTHON = {
  skip: PY_SKIP,
  testCase: /^\s*(?:async\s+)?def\s+test\w*\s*\(/,
  assertion: /\bself\.(?:assert\w+|fail)\s*\(|^\s*assert\b|\bpytest\.raises\s*\(/g,
  title: /^[ \t]*(?:async[ \t]+)?(def)[ \t]+(test\w*)/gm,
  code: lines => lines.filter(line => !/^\s*#/.test(line)),
  parse: parsePyAssertion, weakening: pyWeakening,
  // every Python title starts test_, which says nothing about whether two are the same test
  name: title => title.replace(/^test_?/, ''),
}

/**
 * Findings in a (unified=0) diff of test files.
 * @returns {{ kind: string, file: string, detail: string }[]}
 * kinds: deleted-file, skipped, removed-tests, removed-assertions, weakened, widened
 */
export function analyzeTestDiff(diff, isTestFile = path => TEST_FILE.test(path)) {
  const findings = []
  for (const file of parseDiff(diff)) {
    if (!isTestFile(file.path) && !(file.deleted && isTestFile(file.oldPath ?? ''))) continue
    const add = ({ kind, detail }) => findings.push({ kind, file: file.path, detail })
    if (file.deleted) {
      add({ kind: 'deleted-file', detail: 'test file deleted' })
      continue
    }
    const dialect = file.path.endsWith('.py') ? PYTHON : JS
    const removed = file.hunks.flatMap(hunk => hunk.removed)
    const added = file.hunks.flatMap(hunk => hunk.added)

    for (const line of added) {
      const match = line.match(dialect.skip)
      if (match) {
        const word = match[0].replace(/\s+/g, '')
        add({ kind: 'skipped', detail: `${/only|fit\(|fdescribe\(/.test(word) ? 'focused (silently skips the rest)' : 'skipped'}: ${line.trim().slice(0, 90)}` })
      }
    }

    // Titles, not counts: deleting one test and adding another in the same file nets to zero.
    const gone = missingTitles(removed, added, dialect)
    const casesRemoved = countMatches(removed, dialect.testCase, dialect.code) - countMatches(added, dialect.testCase, dialect.code)
    if (gone.length || casesRemoved > 0) {
      const names = gone.slice(0, 3).map(title => `"${title.slice(0, 50)}"`).join(', ')
      add({ kind: 'removed-tests', detail: `${Math.max(gone.length, casesRemoved)} test case(s) removed${names ? `: ${names}` : ''}` })
    }
    const assertionsRemoved = countMatches(removed, dialect.assertion, dialect.code) - countMatches(added, dialect.assertion, dialect.code)
    if (assertionsRemoved > 0) add({ kind: 'removed-assertions', detail: `${assertionsRemoved} fewer assertion(s)` })

    for (const hunk of file.hunks) {
      const unused = new Set(hunk.added.keys())
      for (const before of hunk.removed) {
        const b = dialect.parse(before)
        for (const index of unused) {
          const after = hunk.added[index]
          const a = dialect.parse(after)
          const sameSubject = Boolean(b && a && a.subject === b.subject)
          const weaker = sameSubject ? dialect.weakening(b, a) : null
          // A tolerance can sit inside an assertion (in its subject or arguments), so every pair is checked.
          const wider = weaker ? null : toleranceWidened(before, after)
          if (!sameSubject && !wider) continue
          unused.delete(index)
          if (weaker) add({ kind: 'weakened', detail: `${weaker}: ${after.trim().slice(0, 90)}` })
          if (wider) add({ kind: 'widened', detail: wider })
          break
        }
      }
    }
  }
  return findings
}

/** Combine the two gates' messages for the job summary. */
export function formatFindings(findings) {
  return findings.map(({ kind, file, detail }) => `${kind}  ${file}: ${detail}`)
}
