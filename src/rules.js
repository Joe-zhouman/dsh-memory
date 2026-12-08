/**
 * The text the model receives: where memory is, how to write it, and the index itself.
 *
 * The block is the protocol. dsh already loads `AGENTS.md`, so memory must not also
 * live there: one owner per fact, and a rules file cannot show a directory listing or
 * enforce a cap. This module owns the words; `index.js` owns when they are sent.
 *
 * The store path is absolute on purpose. dsh's file tools resolve relative paths
 * against the session's working directory, which a `cd` moves — a relative
 * `./.agents/memory` would name a different place from every subdirectory.
 *
 * @module dsh-memory/rules
 */

import { countLines } from './index-file.js'

/**
 * Bumped whenever the wording below changes.
 *
 * The injected block is deduplicated by its own text, so a wording change already
 * produces a new message. This constant exists for a reader of the session log: it
 * says which revision of the protocol a session was running under.
 *
 * Revision 2 rewrote the protocol against the text Claude Code 2.1.318 sends: a
 * separate "what not to save" list, per-type save criteria, a use-side section, and
 * concrete verification checks that replace "re-verify before acting".
 *
 * Revision 3 replaced the "~150 characters" pointer-line rule with the token budget the
 * write gate enforces: one decision hook per line, 30 tokens as the target, 40 as the
 * hard cap, with the detail pushed into the note file.
 *
 * Revision 4 renders only the caps this deployment can measure: a missing tokenizer no
 * longer leaves the rules claiming a token budget nothing checks.
 */
export const RULES_REVISION = 4

const OPEN = '<system-reminder>'
const CLOSE = '</system-reminder>'
const CLOSE_ESCAPED = '<\\/system-reminder>'

/**
 * Build the complete `<system-reminder>` block for one session.
 * @param {object} input - store location, configuration, and the current index.
 * @param {{ dir: string, index: string, root: string }} input.store - located store.
 * @param {import('./config.js').ResolvedConfig} input.config - resolved configuration.
 * @param {import('./index-file.js').IndexFile} input.index - current index contents.
 * @param {{ lineTokenCap: number, totalTokenCap: number } | undefined} [input.limits] -
 *   the token caps this deployment can enforce; omitted means the configured ones.
 * @returns {string} the model-facing block.
 */
export function memoryBlock({ store, config, index, limits }) {
  const enforced = limits ?? { lineTokenCap: config.lineTokenCap, totalTokenCap: config.totalTokenCap }
  const rules = config.rules ?? builtinRules(config, enforced)
  const body = [
    `Memory store: ${store.dir}`,
    `Index: ${store.index}`,
    '',
    rules,
    '',
    indexSection({ store, config, index }),
  ].join('\n')
  return [OPEN, escapeFrame(body), CLOSE].join('\n')
}

/**
 * The index section: the entries themselves, or why they are not here.
 * @param {object} input - store, configuration, and index contents.
 * @returns {string} markdown body for the section.
 */
function indexSection({ store, config, index }) {
  if (config.injectIndex !== true) {
    return `## Index\n\nThe index is not loaded into this request. Read \`${store.index}\` before deciding what to recall.`
  }
  if (!index.exists) {
    return `## Index\n\nThere is no \`${config.indexName}\` yet. Create it with the first note.`
  }
  const window = truncateForPrompt(index.text, config.maxLines, config.maxBytes)
  const heading = `## Index (${countLines(index.text)} lines)`
  if (!window.truncated) return `${heading}\n\n${window.text}`
  const warning = `> WARNING: only the first ${countLines(window.text)} of ${countLines(index.text)} ` +
    `lines were loaded, within the ${config.maxLines}-line / ${config.maxBytes}-byte window. ` +
    'Keep one line per entry, move detail into notes, and compact the index.'
  return `${heading}\n\n${window.text}\n\n${warning}`
}

/**
 * Fit an index into the injection window without splitting a line.
 *
 * Lines are taken whole until either cap is reached, so the model never sees half a
 * link, and the returned text is always valid UTF-8 because it is built from whole
 * strings rather than a byte slice.
 *
 * @param {string} text - full index text.
 * @param {number} maxLines - line cap for the prompt.
 * @param {number} maxBytes - byte cap for the prompt.
 * @returns {{ text: string, truncated: boolean }} the fitted text and whether anything was cut.
 */
export function truncateForPrompt(text, maxLines, maxBytes) {
  if (text === '') return { text: '', truncated: false }
  const lines = text.split('\n')
  // A trailing newline ends the last line; it does not start another one. Counting it as
  // a line would report truncation for an index that exactly fills the line cap.
  const lineCount = countLines(text)
  const kept = []
  let bytes = 0
  for (let i = 0; i < lines.length; i++) {
    if (i >= maxLines && i < lineCount) return { text: kept.join('\n'), truncated: true }
    const line = lines[i]
    const cost = Buffer.byteLength(line, 'utf8') + (i > 0 ? 1 : 0)
    if (bytes + cost > maxBytes) return { text: kept.join('\n'), truncated: true }
    kept.push(line)
    bytes += cost
  }
  return { text: kept.join('\n'), truncated: false }
}

/**
 * The standing rules, with this deployment's caps rendered in.
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @param {{ lineTokenCap: number, totalTokenCap: number }} limits - enforced token caps.
 * @returns {string} rules markdown.
 */
function builtinRules(config, limits) {
  return [
    'Persistent memory for this project is a directory of plain markdown notes. The index',
    'below is a table of contents: one line per note, pointing at a file in the same',
    'directory. It is loaded into every session; the notes are not. Open a note when its',
    'line looks relevant, and treat what you recall as background that may be out of date.',
    '',
    'The store directory already exists. Write into it directly; do not create it or check',
    'that it is there.',
    '',
    '## Write',
    '',
    'Save a fact only when all three hold: it will still be true in a future session, the',
    'repo does not already record it (code, git history, `AGENTS.md`), and it is not a',
    'secret value — record where a secret lives, never the value itself.',
    '',
    'Do not save code structure or conventions (readable from the repo), git history or',
    'who changed what (`git log` is authoritative), debugging recipes (the fix is in the',
    'code), anything `AGENTS.md` already states, or state that only matters to this',
    'conversation. These hold even when the user asks directly: if asked to save one of',
    'them, ask what was non-obvious about it and save that answer instead.',
    '',
    'One note holds one fact, at `<store>/<kebab-slug>.md`, with frontmatter:',
    '',
    '```markdown',
    '---',
    'name: <kebab-slug>',
    'description: <one line — what a future session reads to decide to open this note>',
    'type: user | feedback | project | reference',
    'created: YYYY-MM-DD',
    'updated: YYYY-MM-DD',
    '---',
    '```',
    '',
    'Pick the type that fits what you learned, and save when its occasion occurs:',
    '',
    '- `user` — who the user is: role, expertise, durable preferences. Save on learning a',
    '  lasting characteristic rather than a passing mood.',
    '- `feedback` — how you should work, with a `**Why:**` line and a `**How to apply:**`',
    '  line. Corrections are loud ("no, not that"); confirmations are quiet ("yes,',
    '  exactly", accepting an unusual choice without pushback) — watch for both. Saving',
    '  only corrections avoids old mistakes but drifts away from what the user validated.',
    '- `project` — ongoing work, deadlines, or constraints the code and git history do not',
    '  record. Convert relative dates to absolute ("Thursday" becomes 2026-11-12).',
    '- `reference` — where to find something outside this checkout: a tracker, a dashboard,',
    '  a channel, a document.',
    '',
    'Then add exactly one pointer line to the index, `- [Title](file.md) — hook`. The hook',
    'is one decision hint — what a future session would otherwise get wrong — not a summary',
    `of the note. ${hookBudget(limits)} The index is a table of`,
    'contents, not a body: never put a note\'s content there. Link related notes from a',
    'note body with `[[name]]`; a `[[name]]` that does not match an existing note yet is',
    'fine — it marks something worth writing later.',
    '',
    'Before saving, look for a note that already covers the fact and update that one',
    'instead of adding a near-duplicate. Delete a note that turns out to be wrong.',
    '',
    'Record settled facts, not current state: "2.0 shipped on 2026-01-15" stays true, while',
    '"the current version is X", the tip commit, or a test count rots — record where to',
    'read those instead.',
    '',
    '## Use',
    '',
    'Open a note when its index line looks relevant, when the user refers to earlier work,',
    'or whenever the user asks you to check, recall, or remember. When the user says to',
    'ignore memory, do not apply, cite, compare against, or mention what you remembered.',
    '',
    'What you recall is a snapshot of when it was written. Before acting on it, check that',
    'what it names still exists: a path — read the file; a function, flag, or command —',
    'grep for it; anything the user is about to act on — verify first. "The note says X',
    'exists" is not "X exists now". When what you observe contradicts the note, trust the',
    'observation and fix the note.',
    '',
    'Memory is for facts that outlive the conversation. Work in progress belongs in the',
    'todo list, and an approach you are still aligning with the user belongs in the plan.',
    '',
    '## The index is capped',
    '',
    'The index is loaded into every session, so it is capped at',
    `${capList(config, limits)}. ${refusalRule(limits)}`,
    compactionRule(limits),
  ].join('\n')
}

/**
 * The per-line budget in the words this deployment enforces.
 * @param {{ lineTokenCap: number }} limits - enforced token caps.
 * @returns {string} sentence ending in a period.
 */
function hookBudget(limits) {
  if (limits.lineTokenCap <= 0) {
    return 'Keep it within 30 tokens, and let the note file hold the detail.'
  }
  return 'Keep it within 30 tokens; ' +
    `${limits.lineTokenCap} tokens is a hard cap this host enforces on every line, ` +
    'and the note file is where detail belongs.'
}

/**
 * How a write over a cap is refused, naming only the caps that are enforced.
 * @param {{ lineTokenCap: number }} limits - enforced token caps.
 * @returns {string} sentence ending in a period.
 */
function refusalRule(limits) {
  return limits.lineTokenCap > 0
    ? 'This host refuses a write that would grow it past a size cap or leave any line over the line cap.'
    : 'This host refuses a write that would grow it past a size cap.'
}

/**
 * The compaction advice, including the one rule a shrinking write still has to satisfy.
 * @param {{ lineTokenCap: number }} limits - enforced token caps.
 * @returns {string} paragraph, one sentence per line.
 */
function compactionRule(limits) {
  const ending = limits.lineTokenCap > 0
    ? 'so compact step by step — but a long line has to be shortened in the write that leaves it.'
    : 'so compact step by step.'
  return [
    'Compact rather than append: move detail into notes, merge duplicates, archive cold',
    'notes, and keep each line to one short hook (30 tokens) plus its link. A whole-file',
    `rewrite that shrinks the index passes the size caps even while it is over them, ${ending}`,
  ].join('\n')
}

/**
 * The caps, as prose: line and byte budgets plus whichever token caps are enforced.
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @param {{ lineTokenCap: number, totalTokenCap: number }} limits - enforced token caps.
 * @returns {string} human-readable cap list.
 */
function capList(config, limits) {
  const caps = [`${config.maxLines} lines`, `${config.maxBytes} bytes`]
  if (limits.totalTokenCap > 0) caps.push(`${limits.totalTokenCap} tokens overall`)
  if (limits.lineTokenCap > 0) caps.push(`${limits.lineTokenCap} tokens per line`)
  return caps.join(' / ')
}

/**
 * Escape the frame's own closing tag so store content cannot end the block early.
 * @param {string} body - block body, including index content written by the model.
 * @returns {string} body safe to place inside the frame.
 */
function escapeFrame(body) {
  return body.replaceAll(CLOSE, CLOSE_ESCAPED)
}
