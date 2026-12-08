#!/usr/bin/env node
/**
 * Deterministic hygiene report for one or more dsh-memory stores.
 *
 * Everything here is a fact a file system can answer: an index line whose note is gone, a
 * note nobody indexed, a frontmatter block that does not parse, an absolute path a note
 * asserts that no longer exists, and one slug held by two stores with different content.
 * None of it needs a model, a tokenizer, or a session, which is the point: a periodic
 * review pass should start from these findings instead of re-reading every note.
 *
 * What it cannot answer is whether a fact is still true. That needs the evidence behind
 * the note, so it stays a judgment call for the review pass.
 *
 * Usage:
 *   node scripts/lint-memory.mjs                        # <cwd>/.agents/memory
 *   node scripts/lint-memory.mjs --roots a/.agents/memory,d/.agents/memory
 *   node scripts/lint-memory.mjs --days 60 --json
 *
 * Exit status is 0 even when it reports findings: this is a report, not a gate.
 *
 * @module dsh-memory/scripts/lint-memory
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const INDEX = 'MEMORY.md'
const TYPES = new Set(['user', 'feedback', 'project', 'reference'])
/** Notes whose `updated` is older than this are listed, not judged. */
const DEFAULT_IDLE_DAYS = 60

/** Parse argv into a small option record. */
function options(argv) {
  const out = { roots: [], days: DEFAULT_IDLE_DAYS, json: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--json') out.json = true
    else if (arg === '--days') out.days = Number(argv[++index])
    else if (arg === '--roots') out.roots.push(...String(argv[++index]).split(',').map((item) => item.trim()).filter(Boolean))
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (out.roots.length === 0) out.roots.push(join(process.cwd(), '.agents', 'memory'))
  if (!Number.isFinite(out.days) || out.days < 0) throw new Error('--days must be a non-negative number')
  return out
}

/**
 * Lint one store.
 * @param {string} dir - store directory.
 * @param {number} idleDays - age past which a note is listed as idle.
 * @returns {object} findings for this store.
 */
function lintStore(dir, idleDays) {
  const problems = []
  const indexPath = join(dir, INDEX)
  if (!existsSync(indexPath)) {
    return { dir, exists: false, problems, notes: [], entries: [] }
  }
  const indexText = readFileSync(indexPath, 'utf8')
  const lines = indexText.split('\n')
  const entries = []
  const linked = new Set()
  for (const [offset, line] of lines.entries()) {
    if (!line.startsWith('- [')) continue
    const match = line.match(/^- \[([^\]]+)\]\(([^)]+)\)\s*(?:—|-)?\s*(.*)$/)
    if (match === null) {
      problems.push({ kind: 'index-line', line: offset + 1, detail: 'not a `- [Title](file.md) — hook` line' })
      continue
    }
    const [, title, file, hook] = match
    entries.push({ title, file, hook })
    linked.add(file)
    if (!existsSync(join(dir, file))) problems.push({ kind: 'missing-note', line: offset + 1, detail: file })
    if (hook.trim() === '') problems.push({ kind: 'empty-hook', line: offset + 1, detail: file })
  }

  const notes = readdirSync(dir).filter((file) => file.endsWith('.md') && file !== INDEX)
  for (const file of notes) {
    if (!linked.has(file)) problems.push({ kind: 'unindexed-note', detail: file })
  }

  const facts = []
  for (const file of notes) {
    const text = readFileSync(join(dir, file), 'utf8')
    const front = readFrontmatter(text)
    if (front === undefined) {
      problems.push({ kind: 'frontmatter', detail: `${file}: missing` })
    } else {
      for (const field of ['name', 'description', 'type', 'created', 'updated']) {
        if (front[field] === undefined) problems.push({ kind: 'frontmatter', detail: `${file}: no ${field}` })
      }
      if (front.type !== undefined && !TYPES.has(front.type)) {
        problems.push({ kind: 'frontmatter', detail: `${file}: type ${front.type}` })
      }
      if (front.name !== undefined && front.name !== file.replace(/\.md$/, '')) {
        problems.push({ kind: 'frontmatter', detail: `${file}: name ${front.name} != slug` })
      }
    }
    const updated = front?.updated
    if (updated !== undefined) {
      const age = Math.floor((Date.now() - Date.parse(`${updated}T00:00:00Z`)) / 86_400_000)
      if (Number.isFinite(age) && age > idleDays) problems.push({ kind: 'idle', detail: `${file}: updated ${updated} (${age} d)` })
    }
    for (const asserted of assertedPaths(text)) {
      if (!existsSync(asserted)) problems.push({ kind: 'dead-path', detail: `${file}: ${asserted}` })
    }
    facts.push({ file, text, size: statSync(join(dir, file)).size })
  }

  return { dir, exists: true, problems, notes, entries, facts, bytes: Buffer.byteLength(indexText) }
}

/**
 * Read a leading `--- ... ---` block into a flat field map.
 * @param {string} text - note text.
 * @returns {Record<string, string> | undefined} fields, or undefined when absent.
 */
function readFrontmatter(text) {
  if (!text.startsWith('---')) return undefined
  const end = text.indexOf('\n---', 3)
  if (end === -1) return undefined
  const fields = {}
  for (const line of text.slice(3, end).split('\n')) {
    const match = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/)
    if (match !== null) fields[match[1]] = match[2].trim()
  }
  return fields
}

/**
 * Absolute paths a note asserts, as literal backticked Windows paths.
 *
 * Placeholder spellings (`{a,b}`, `<pkg>`) name a family rather than one path, so they are
 * not evidence of anything and are skipped.
 *
 * @param {string} text - note text.
 * @returns {string[]} existing-looking absolute paths.
 */
function assertedPaths(text) {
  const found = []
  for (const match of text.matchAll(/`([A-Za-z]:[\\/][^`\n]+)`/g)) {
    const path = match[1].trim().replace(/[.,;)]+$/, '')
    if (!/[\\/]/.test(path) || path.length < 6) continue
    if (/[{}<>*?"]/.test(path)) continue
    found.push(path)
  }
  return found
}

/** Report the findings, grouped by kind. */
function printReport(results) {
  for (const result of results) {
    console.log(`\n== ${result.dir}`)
    if (!result.exists) {
      console.log('   no MEMORY.md')
      continue
    }
    const bytes = result.bytes
    console.log(`   ${result.entries.length} index lines, ${result.notes.length} notes, ${bytes} bytes (caps: 200 lines / 25600 bytes)`)
    if (result.problems.length === 0) {
      console.log('   clean')
      continue
    }
    const order = ['missing-note', 'unindexed-note', 'index-line', 'empty-hook', 'frontmatter', 'dead-path', 'idle', 'cross-store']
    const sorted = [...result.problems].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
    for (const problem of sorted) {
      const where = problem.line === undefined ? '' : ` line ${problem.line}:`
      console.log(`   [${problem.kind}]${where} ${problem.detail}`)
    }
  }
}

/** Mark the same slug held by two stores with different content. */
function crossStore(results) {
  const bySlug = new Map()
  for (const result of results) {
    for (const fact of result.facts ?? []) {
      const list = bySlug.get(fact.file) ?? []
      list.push({ dir: result.dir, text: fact.text })
      bySlug.set(fact.file, list)
    }
  }
  for (const [slug, copies] of bySlug) {
    if (copies.length < 2) continue
    const contents = new Set(copies.map((copy) => copy.text))
    if (contents.size < 2) continue
    for (const result of results) {
      const copy = copies.find((item) => item.dir === result.dir)
      if (copy === undefined) continue
      result.problems.push({
        kind: 'cross-store',
        detail: `${slug}: ${copies.length} stores hold different content`,
      })
    }
  }
}

try {
  const opts = options(process.argv.slice(2))
  const results = opts.roots.map((dir) => lintStore(resolve(dir), opts.days))
  crossStore(results)
  if (opts.json) console.log(JSON.stringify(results.map((result) => ({ dir: result.dir, problems: result.problems })), null, 2))
  else printReport(results)
} catch (error) {
  console.error(`lint-memory: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}
