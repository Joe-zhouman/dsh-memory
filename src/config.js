/**
 * Plugin configuration: every deployment-varying choice is a field here, never a
 * constant in the code. Two profiles may keep memory in different directories, cap
 * their indexes differently, or hide memory from subagents without forking the plugin.
 *
 * Values arrive from `cordis.yml` (or a patch row), where YAML typing is weak, so each
 * field is coerced and falls back to its default instead of failing the boot: memory is
 * a convenience layer and a typo in it must not take the whole profile down. The one
 * exception is a directory that cannot be written — that is reported at first use.
 *
 * @module dsh-memory/config
 */

/** Default store directory, relative to the configured anchor. */
const DEFAULT_DIR = '.agents/memory'
/** Default anchor for a relative `dir`: the session's working directory itself. */
const DEFAULT_ANCHOR = 'workdir'
/** Default index file name inside the store. */
const DEFAULT_INDEX_NAME = 'MEMORY.md'
/** Default index cap in lines — what is loaded into context each session. */
const DEFAULT_MAX_LINES = 200
/** Default index cap in bytes (25 KB). */
const DEFAULT_MAX_BYTES = 25600
/** Default ceiling on how much of the index file is read at all, on any one check. */
const DEFAULT_MAX_INDEX_BYTES = 1048576
/** Default cap on one index line, in GLM tokens. 0 turns the check off. */
const DEFAULT_LINE_TOKEN_CAP = 40
/** Default cap on the whole index, in GLM tokens. 0 turns the check off. */
const DEFAULT_TOTAL_TOKEN_CAP = 3000
/**
 * No default tokenizer: the interpreter and the model file are deployment facts, and a
 * built-in path would be wrong on every machine but the one it was written on. A profile
 * sets both; without them the token caps are off and the plugin says so.
 */
const DEFAULT_TOKENIZER_PYTHON = ''
const DEFAULT_TOKENIZER_FILE = ''

/**
 * @typedef {object} ResolvedConfig
 * @property {boolean} enabled - mount nothing at all when false.
 * @property {string} dir - store directory: relative to the anchor, or absolute.
 * @property {'workdir' | 'project'} anchor - what a relative `dir` resolves against: the
 *   session working directory, or the nearest ancestor holding `.git`.
 * @property {string} indexName - basename of the index file inside the store.
 * @property {number} maxLines - hard line cap on the index.
 * @property {number} maxBytes - hard UTF-8 byte cap on the index.
 * @property {number} maxIndexBytes - never read more than this from the index file.
 * @property {number} lineTokenCap - per-line token cap; a write leaving a line over it is refused.
 * @property {number} totalTokenCap - whole-index token cap; 0 turns the total check off.
 * @property {string} tokenizerPython - interpreter that runs the token count helper; empty
 *   turns the token caps off.
 * @property {string} tokenizerFile - `tokenizer.json` the helper loads; empty turns the
 *   token caps off.
 * @property {boolean} injectIndex - send the index with the rules, or the rules alone.
 * @property {boolean} injectSubagents - give subagent sessions the memory block too.
 * @property {boolean} createStore - create the store directory and its ignore file.
 * @property {boolean} gitignore - write a self-ignoring .gitignore into a new store.
 * @property {string | undefined} rules - replace the built-in rules text entirely.
 */

/**
 * Coerce plugin config into the resolved form every other module reads.
 * @param {unknown} config - raw row config from cordis.yml.
 * @returns {ResolvedConfig} resolved configuration.
 */
export function resolveConfig(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  return {
    enabled: flag(raw.enabled, true),
    dir: text(raw.dir) ?? DEFAULT_DIR,
    anchor: anchorChoice(raw.anchor) ?? DEFAULT_ANCHOR,
    indexName: fileName(raw.indexName) ?? DEFAULT_INDEX_NAME,
    maxLines: positive(raw.maxLines, DEFAULT_MAX_LINES),
    maxBytes: positive(raw.maxBytes, DEFAULT_MAX_BYTES),
    maxIndexBytes: positive(raw.maxIndexBytes, DEFAULT_MAX_INDEX_BYTES),
    lineTokenCap: count(raw.lineTokenCap, DEFAULT_LINE_TOKEN_CAP),
    totalTokenCap: count(raw.totalTokenCap, DEFAULT_TOTAL_TOKEN_CAP),
    tokenizerPython: text(raw.tokenizerPython) ?? DEFAULT_TOKENIZER_PYTHON,
    tokenizerFile: text(raw.tokenizerFile) ?? DEFAULT_TOKENIZER_FILE,
    injectIndex: flag(raw.injectIndex, true),
    injectSubagents: flag(raw.injectSubagents, false),
    createStore: flag(raw.createStore, true),
    gitignore: flag(raw.gitignore, true),
    rules: text(raw.rules),
  }
}

/** A trimmed non-empty string, or undefined. */
export function text(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** A trimmed non-empty string that names no directory, or undefined. */
function fileName(value) {
  const name = text(value)
  return name !== undefined && !/[/\\]/.test(name) ? name : undefined
}

/** `'project'` when named exactly; anything else (including nonsense) falls back to undefined. */
function anchorChoice(value) {
  return value === 'project' ? 'project' : undefined
}

/** A positive integer, or the fallback for anything else (0, NaN, negatives, strings). */
export function positive(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const floored = Math.floor(value)
  return floored > 0 ? floored : fallback
}

/** A non-negative integer, or the fallback; 0 is meaningful here — it turns a cap off. */
export function count(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const floored = Math.floor(value)
  return floored >= 0 ? floored : fallback
}

/** A boolean, or the fallback when the field is absent or of another type. */
export function flag(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}
