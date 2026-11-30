#!/usr/bin/env node
// Lint with a baseline: every Biome recommended rule stays on, and only NEW violations fail.
// biome-baseline.json holds the hits the code already had, counted per file and rule. A file
// fails when it has more hits of a rule than its baseline (a new file's baseline is zero).
//
//   bun run lint                          check
//   bun run lint:baseline                 lower the baseline after fixing old hits
//   bun run lint:baseline --accept-new    also raise it (a rename or Biome upgrade; reviewers read the diff)
//
// Limit: counts, not positions. Fixing one old hit and adding another of the same rule in the
// same file passes.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const BASELINE = 'biome-baseline.json'

/** { file: { rule: count } }, with sorted keys so the committed file diffs cleanly. */
export function countByFile(diagnostics) {
  const counts = {}
  for (const { location, category } of diagnostics) {
    const file = location?.path
    if (!file) throw new Error(`Biome reported a problem with no file (${category}): fix the setup first`)
    counts[file] ??= {}
    counts[file][category] = (counts[file][category] ?? 0) + 1
  }
  return sorted(counts)
}

const sorted = object => Object.fromEntries(Object.keys(object).sort().map(key =>
  [key, typeof object[key] === 'object' ? sorted(object[key]) : object[key]]))

/** `over` is what fails; `under` is baselined hits that are gone. */
export function compare(baseline, current) {
  const over = []
  const under = []
  for (const file of new Set([...Object.keys(baseline), ...Object.keys(current)])) {
    for (const rule of new Set([...Object.keys(baseline[file] ?? {}), ...Object.keys(current[file] ?? {})])) {
      const [was, now] = [baseline[file]?.[rule] ?? 0, current[file]?.[rule] ?? 0]
      if (now > was) over.push({ file, rule, was, now })
      if (now < was) under.push({ file, rule, was, now })
    }
  }
  return { over, under }
}

/** Biome's JSON report, or an error: a run that checked nothing must not pass. */
export function parseReport(stdout, stderr = '') {
  let report
  try { report = JSON.parse(stdout) } catch { throw new Error(`Biome gave no JSON report.\n${stderr || stdout}`) }
  const { summary, diagnostics } = report
  if (!summary || !Array.isArray(diagnostics)) throw new Error('Biome report has no summary or diagnostics')
  if (!(summary.changed + summary.unchanged > 0)) throw new Error(`Biome checked no files.\n${stderr}`)
  if (summary.diagnosticsNotPrinted > 0) throw new Error('Biome truncated its report, so hits would go uncounted')
  return report
}

function biome() {
  const bin = createRequire(import.meta.url).resolve('@biomejs/biome/bin/biome')
  const result = spawnSync(process.execPath, [bin, 'lint', '--reporter=json', '--max-diagnostics=none', '.'],
    { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  return parseReport(result.stdout, result.stderr)
}

function main(args) {
  const path = resolve(root, BASELINE)
  const { diagnostics } = biome()
  const current = countByFile(diagnostics)
  const baseline = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  const { over, under } = compare(baseline, current)
  const update = args.includes('--update')

  if (over.length && !(update && args.includes('--accept-new'))) {
    for (const { file, rule, was, now } of over) {
      console.error(`\n${file}: ${now - was} new ${rule} (${now} now, ${was} baselined). All hits of this rule in the file:`)
      for (const hit of diagnostics.filter(d => d.location.path === file && d.category === rule)) {
        console.error(`  ${file}:${hit.location.start?.line ?? '?'}  ${hit.message}`)
      }
    }
    console.error('\nlint: fix the new hits. `bunx biome explain <rule>` describes a rule. A moved file needs `bun run lint:baseline --accept-new`.')
    return 1
  }
  if (update) {
    writeFileSync(path, `${JSON.stringify(current, null, 2)}\n`)
    console.log(`lint: wrote ${BASELINE} (${diagnostics.length} baselined hits)`)
    return 0
  }
  console.log(`lint: no new violations (${diagnostics.length} old hits baselined)`)
  if (under.length) console.log(`lint: ${under.length} baseline entr${under.length === 1 ? 'y is' : 'ies are'} now too high. Lock the fix in with \`bun run lint:baseline\`.`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(process.argv.slice(2)) } catch (error) { console.error(`lint: ${error.message}`); process.exitCode = 1 }
}
