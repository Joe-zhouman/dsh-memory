/**
 * The index cap, as a refusal rather than a request.
 *
 * dsh's `ctx.tools.guard()` is a synchronous, monotonic denial: once a guard returns a
 * reason no later listener can turn it back into an allow. That is why the cap can be
 * enforced here instead of merely stated in the rules text — the model cannot talk its
 * way past it.
 *
 * The decision mirrors the Engramory protocol this plugin follows: refuse only a write
 * that ENDS over a cap AND grew past the current file. A shrinking rewrite always
 * passes, so an over-cap index can be compacted step by step (210 → 205 → 198) instead
 * of needing one perfect edit. Nothing is refused on a read: blocking recall of an
 * over-cap index at exactly the moment it needs compacting is the one failure mode this
 * rule exists to prevent.
 *
 * The per-line token cap is not here: a real tokenizer is a separate process, and this
 * API is synchronous. `token-gate.js` runs that check on the async pre-execute
 * waterfall and reuses {@link indexWriteTarget} from this module, so both gates agree
 * on which calls they own.
 *
 * @module dsh-memory/guard
 */

import { basename, isAbsolute, resolve } from 'node:path'
import { countLines, readIndex } from './index-file.js'
import { locate, pathKey } from './store.js'

/** Tools that replace a file wholesale, so the resulting text is in the arguments. */
const WHOLE_FILE_WRITES = new Set(['write'])
/** Tools that mutate a file in place. */
const PARTIAL_WRITES = new Set(['edit', 'str_replace', 'insert'])

/**
 * Build the guard for one plugin instance.
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @param {{ workingDirectory: object | undefined }} services - optional live services.
 * @returns {(exec: object) => string | undefined} guard: a denial reason, or undefined to allow.
 */
export function createGuard(config, services) {
  // One `.git` walk per distinct session directory, not per tool call: a session keeps
  // its directory for the whole conversation, and a moved directory is a new key.
  const locatedByCwd = new Map()
  return function refuseOversizedIndex(exec) {
    try {
      return check(exec, config, services, locatedByCwd)
    } catch {
      // A guard that throws breaks the host's tool call. This is a discipline rail, not
      // a security boundary, so an unexpected error fails open like the original hook.
      return undefined
    }
  }
}

/**
 * @typedef {object} IndexWriteTarget
 * @property {string} tool - tool name, which selects the argument carrying a whole-file text.
 * @property {object} args - the call's arguments.
 * @property {import('./store.js').LocatedStore} store - the store this call writes.
 * @property {boolean} whole - the call replaces the file wholesale.
 */

/**
 * The decision itself: the size caps, for a call that targets this session's index.
 * @param {object} exec - tool execution.
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @param {{ workingDirectory: object | undefined }} services - optional live services.
 * @param {Map<string, object | undefined>} locatedByCwd - per-directory store cache.
 * @returns {string | undefined} denial reason, or undefined.
 */
function check(exec, config, services, locatedByCwd) {
  const target = indexWriteTarget(exec, config, services, locatedByCwd)
  if (target === undefined) return undefined
  const { args, store, whole, tool } = target
  const current = readIndex(store.index, config.maxIndexBytes)

  if (whole) {
    const text = tool === 'write' ? args.content : args.file_text
    if (typeof text !== 'string') return undefined
    return verdict(text, current, config, store.index)
  }

  const simulated = simulateEdit(current.text, args)
  if (simulated !== undefined) return verdict(simulated, current, config, store.index)

  // The edit's outcome genuinely cannot be reconstructed from its arguments. Honest and
  // cheap rule: an index that is already over the cap must not be mutated blind — and
  // say which door is open, because "compact first" while refusing compaction is a dead end.
  const breach = measure(current, config)
  if (breach === null) return undefined
  return `${basename(store.index)} is already over the memory index cap (${breach}) and this ` +
    'edit\'s result cannot be measured. Rewrite it with a whole-file write instead: a ' +
    'rewrite that shrinks the index always passes, even while it is still over the cap.'
}

/**
 * Whether one tool call writes this session's index, and how.
 *
 * dsh's file tools carry the target as `file_path`; `str_replace_editor` calls it
 * `path`. The basename test is a cheap rejection of almost every call and runs before
 * any filesystem work. Path identity resolves relative spellings against the session
 * directory and compares {@link pathKey}, so `../.agents/memory/MEMORY.md` and the
 * absolute path are the same write, and another project's same-named index is not.
 *
 * @param {object} exec - tool execution.
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @param {{ workingDirectory: object | undefined }} services - optional live services.
 * @param {Map<string, object | undefined>} locatedByCwd - per-directory store cache.
 * @returns {IndexWriteTarget | undefined} the write, or undefined when the call is not one.
 */
export function indexWriteTarget(exec, config, services, locatedByCwd) {
  const args = exec?.arguments
  if (args === null || typeof args !== 'object') return undefined

  const filePath = typeof args.file_path === 'string' ? args.file_path
    : typeof args.path === 'string' ? args.path
      : undefined
  if (filePath === undefined || filePath === '') return undefined
  if (basename(filePath).toLowerCase() !== config.indexName.toLowerCase()) return undefined

  const tool = typeof exec.name === 'string' ? exec.name : ''
  const whole = WHOLE_FILE_WRITES.has(tool) || (tool === 'str_replace_editor' && args.command === 'create')
  const partial = PARTIAL_WRITES.has(tool)
    || (tool === 'str_replace_editor' && (args.command === 'str_replace' || args.command === 'insert'))
  // Reads, views, and unknown tools are never refused.
  if (!whole && !partial) return undefined

  const cwd = sessionCwd(exec, services)
  if (cwd === undefined) return undefined
  const store = storeAt(cwd, config, locatedByCwd)
  if (store === undefined) return undefined
  const target = isAbsolute(filePath) ? filePath : resolve(cwd, filePath)
  if (pathKey(target) !== store.key) return undefined
  return { tool, args, store, whole }
}

/**
 * Deny only a result that is over a cap and grew past the file on disk.
 * @param {string} text - the text the write would leave behind.
 * @param {import('./index-file.js').IndexFile} current - index as it is now.
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @param {string} indexPath - absolute index path, for the message.
 * @returns {string | undefined} denial reason, or undefined.
 */
function verdict(text, current, config, indexPath) {
  const lines = countLines(text)
  const bytes = Buffer.byteLength(text, 'utf8')
  const over = []
  if (lines > config.maxLines && lines > current.lines) over.push(`${lines} lines > ${config.maxLines}`)
  if (bytes > config.maxBytes && bytes > current.bytes) over.push(`${bytes} bytes > ${config.maxBytes}`)
  if (over.length === 0) return undefined
  return `This write would put ${basename(indexPath)} over the memory index cap ` +
    `(${over.join(', ')}). The index is loaded into every session and anything past the ` +
    'cap silently stops being recalled. Compact before writing: move detail into the ' +
    'linked note files, merge duplicates, archive cold notes, and keep each line to one ' +
    'short hook plus its link. A write that SHRINKS the index always passes, so you can ' +
    'compact step by step.'
}

/**
 * A readable breach description for a file that is already over the cap, or null.
 * @param {import('./index-file.js').IndexFile} current - current file facts.
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @returns {string | null} description, or null when within caps.
 */
function measure(current, config) {
  const lines = current.capped ? current.lines : countLines(current.text)
  const bytes = current.bytes
  const over = []
  if (lines > config.maxLines) over.push(`${lines} lines > ${config.maxLines}`)
  if (bytes > config.maxBytes) over.push(`${bytes} bytes > ${config.maxBytes}`)
  return over.length === 0 ? null : over.join(', ')
}

/**
 * Reconstruct a partial edit's result when its arguments carry enough to do it.
 *
 * `insert` splices whole lines exactly as `str_replace_editor` does: `insert_line` is the
 * 0-based index the new text is inserted before, and a line beyond the file is a call the
 * real tool rejects, so the file stays as it is. Without this reconstruction a compliant
 * index could be pushed over the cap by an insert the guard never measured.
 *
 * A missing or ambiguous old string means the real tool errors and changes nothing, so
 * the current text is the honest prediction. The token gate shares this reconstruction,
 * so a write is judged by the same resulting text in both gates.
 *
 * @param {string} current - text on disk.
 * @param {object} args - tool arguments.
 * @returns {string | undefined} predicted text, or undefined when this shape is unknown.
 */
export function simulateEdit(current, args) {
  const insert = insertArgs(args)
  if (insert !== undefined) return insertAt(current, insert)
  const oldText = firstString(args.old_string, args.old_str)
  if (oldText === undefined || oldText === '') return undefined
  const newText = firstString(args.new_string, args.new_str) ?? ''
  if (args.replace_all === true || args.replaceAll === true) return current.split(oldText).join(newText)
  const first = current.indexOf(oldText)
  if (first === -1) return current
  const second = current.indexOf(oldText, first + oldText.length)
  if (second !== -1) return current
  return current.slice(0, first) + newText + current.slice(first + oldText.length)
}

/**
 * The line insert this call would perform, when its arguments name one.
 * @param {object} args - tool arguments.
 * @returns {{ line: number, text: string } | undefined} the insert, or undefined.
 */
function insertArgs(args) {
  const line = args.insert_line
  const text = firstString(args.new_str, args.new_string)
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 0 || text === undefined) return undefined
  return { line, text }
}

/**
 * Splice text into a file's lines the way `str_replace_editor insert` does.
 * @param {string} current - text on disk.
 * @param {{ line: number, text: string }} insert - the insert.
 * @returns {string} resulting text; an out-of-range line leaves the file unchanged.
 */
function insertAt(current, insert) {
  const lines = current.split('\n')
  if (insert.line > lines.length) return current
  return [
    ...lines.slice(0, insert.line),
    ...insert.text.split('\n'),
    ...lines.slice(insert.line),
  ].join('\n')
}

/** First string among the candidates, or undefined. */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string') return value
  }
  return undefined
}

/**
 * The directory one tool call acts from.
 *
 * dsh resolves a relative path against the session's current directory, which its
 * `working_directory` tool can move; `process.cwd()` is the host's directory and may
 * name a different project entirely. The header's `cwd` is the fallback for a profile
 * where that service is absent.
 *
 * @param {object} exec - tool execution.
 * @param {{ workingDirectory: object | undefined }} services - optional live services.
 * @returns {string | undefined} absolute directory, or undefined when unknown.
 */
export function sessionCwd(exec, services) {
  return cwdOf(exec?.agent?.session, services)
}

/**
 * The current directory of one session.
 * @param {object | undefined} session - dsh Session.
 * @param {{ workingDirectory: object | undefined }} services - optional live services.
 * @returns {string | undefined} absolute directory, or undefined when unknown.
 */
export function cwdOf(session, services) {
  if (session === undefined || session === null) return undefined
  try {
    const moved = services.workingDirectory?.get?.(session)
    if (typeof moved === 'string' && isAbsolute(moved)) return moved
    const cwd = session.header?.cwd
    return typeof cwd === 'string' && isAbsolute(cwd) ? cwd : undefined
  } catch {
    return undefined
  }
}

/** Locate (and memoise) the store a session directory belongs to. */
function storeAt(cwd, config, locatedByCwd) {
  if (locatedByCwd.has(cwd)) return locatedByCwd.get(cwd)
  const store = locate(cwd, config)
  locatedByCwd.set(cwd, store)
  return store
}
