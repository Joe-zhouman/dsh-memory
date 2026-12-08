/**
 * Token counts from the shared GLM tokenizer.
 *
 * The counts come from a real tokenizer, not a length estimate: CJK and Latin text
 * have different densities, and the caps are policy numbers, so guessing them from
 * character count would either refuse legitimate hooks or wave oversized ones through.
 * The tokenizer lives in a Python environment, which is slow to start (one ~20 MB
 * tokenizer.json load); the caller decides when a write is worth that cost, and every
 * failure here means "no verdict", never "deny".
 *
 * Each text is counted twice because the two caps measure different things: one count per
 * line holds each pointer line to its budget, and one count of the whole text is what the
 * index costs as a contiguous run of tokens. Summing the line counts would drift from the
 * second number, because a tokenizer merges across a line break exactly as it does inside
 * a line.
 *
 * @module dsh-memory/tokenizer
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Helper script, shipped beside this module. */
const HELPER = fileURLToPath(new URL('./token-count.py', import.meta.url))
/** A tokenizer load takes seconds; anything near this bound is wedged, not slow. */
const TIMEOUT_MS = 60_000
/** The response is a few small arrays; anything this large is a diagnostic, not counts. */
const MAX_BUFFER = 8 * 1024 * 1024

/** No token count could be produced. Callers fail open on this, never refuse. */
export class TokenCountUnavailableError extends Error {
  /** @param {string} message - what could not be produced and why. */
  constructor(message) {
    super(message)
    this.name = 'TokenCountUnavailableError'
  }
}

/**
 * @typedef {object} TextTokens
 * @property {number[]} counts - one token count per line of the text, in order.
 * @property {number} total - token count of the whole text.
 */

/**
 * @typedef {(texts: string[], signal?: AbortSignal) => Promise<TextTokens[]>} TokenCounter
 *   Resolves one {@link TextTokens} per text, or rejects with
 *   {@link TokenCountUnavailableError} when no count is possible.
 */

/**
 * Why this deployment cannot count tokens, or undefined when it can.
 *
 * Worth computing once at mount: a missing interpreter or tokenizer file makes the caps
 * unenforceable, and the model must not be told they are enforced.
 *
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @returns {string | undefined} the reason, or undefined when counting is possible.
 */
export function tokenizerProblem(config) {
  const python = config.tokenizerPython
  const tokenizer = config.tokenizerFile
  if (typeof python !== 'string' || python === '') return 'no tokenizer interpreter is configured'
  if (typeof tokenizer !== 'string' || tokenizer === '') return 'no tokenizer file is configured'
  if (!existsSync(python)) return `tokenizer interpreter not found: ${python}`
  if (!existsSync(HELPER)) return `token count helper not found: ${HELPER}`
  if (!existsSync(tokenizer)) return `tokenizer file not found: ${tokenizer}`
  return undefined
}

/**
 * The token caps this deployment can actually enforce.
 *
 * A cap the plugin cannot measure is reported as zero and explained, so the rules text
 * rendered from it never claims a budget that nothing checks.
 *
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @returns {{ lineTokenCap: number, totalTokenCap: number, reason: string | undefined }} limits.
 */
export function effectiveTokenLimits(config) {
  // Caps turned off on purpose are not a missing tokenizer.
  if (config.lineTokenCap <= 0 && config.totalTokenCap <= 0) {
    return { lineTokenCap: 0, totalTokenCap: 0, reason: undefined }
  }
  const problem = tokenizerProblem(config)
  if (problem === undefined) {
    return { lineTokenCap: config.lineTokenCap, totalTokenCap: config.totalTokenCap, reason: undefined }
  }
  return { lineTokenCap: 0, totalTokenCap: 0, reason: problem }
}

/** A text that exercises the load without depending on the tokenizer's vocabulary. */
const PROBE_TEXT = 'probe'

/**
 * Prove the configured tokenizer works, once, and downgrade the caps if it does not.
 *
 * Existence is not evidence: the interpreter may lack the `tokenizers` package and the
 * file may be a truncated download. The plugin would then advertise two limits that every
 * write fails to apply, which is worse than advertising none. One real count of a tiny
 * text is the whole check; its cost is the tokenizer load the first real write would pay
 * anyway.
 *
 * A failure mutates `limits` (and the gate's config, when given) so the rules text, the
 * gate, and the log all agree from that point on.
 *
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @param {{ lineTokenCap: number, totalTokenCap: number, reason: string | undefined }} limits -
 *   limits to downgrade in place; `reason` records why.
 * @param {{ lineTokenCap: number, totalTokenCap: number }} [gateConfig] - gate configuration
 *   carrying the same caps, downgraded with them.
 * @param {TokenCounter} [count] - counter override for tests.
 * @returns {Promise<void>} resolves once the caps are known to hold or have been dropped.
 */
export async function verifyTokenizer(config, limits, gateConfig, count = createTokenCounter(config)) {
  try {
    await count([PROBE_TEXT])
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    limits.lineTokenCap = 0
    limits.totalTokenCap = 0
    limits.reason = reason
    if (gateConfig !== undefined) {
      gateConfig.lineTokenCap = 0
      gateConfig.totalTokenCap = 0
    }
  }
}

/**
 * Build the counter for one plugin instance.
 *
 * The caller passes whole texts, including blank lines, so every returned index is the
 * line number in the file the model will see.
 *
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @param {(python: string, args: string[], input: string, signal?: AbortSignal) => Promise<string>} [run] -
 *   process runner; tests substitute one that answers without a tokenizer.
 * @returns {TokenCounter} counter for this deployment.
 */
export function createTokenCounter(config, run = runHelper) {
  return async function countTexts(texts, signal) {
    const problem = tokenizerProblem(config)
    if (problem !== undefined) throw new TokenCountUnavailableError(problem)
    const request = JSON.stringify({ tokenizer: config.tokenizerFile, texts })
    const stdout = await run(config.tokenizerPython, [HELPER], request, signal)
    return parseCounts(stdout, texts)
  }
}

/**
 * Validate the helper's response against the texts that were sent.
 *
 * A response that does not line up proves the helper answered a different question, so
 * it is reported as unavailable rather than trusted.
 *
 * @param {string} stdout - helper stdout.
 * @param {string[]} texts - texts the helper was asked about.
 * @returns {TextTokens[]} one entry per text.
 */
function parseCounts(stdout, texts) {
  let payload
  try {
    payload = JSON.parse(stdout)
  } catch {
    throw new TokenCountUnavailableError('token count response was not JSON')
  }
  const entries = payload?.texts
  if (!Array.isArray(entries) || entries.length !== texts.length) {
    throw new TokenCountUnavailableError('token count response covered the wrong texts')
  }
  return texts.map((text, index) => {
    const entry = entries[index]
    const counts = entry?.counts
    const expected = text.split('\n').length
    if (!Array.isArray(counts) || counts.length !== expected
      || !counts.every((value) => Number.isInteger(value) && value >= 0)) {
      throw new TokenCountUnavailableError('token count response did not match the text')
    }
    if (!Number.isInteger(entry?.total) || entry.total < 0) {
      throw new TokenCountUnavailableError('token count response carried no whole-text count')
    }
    return { counts, total: entry.total }
  })
}

/**
 * Run the helper once and resolve its stdout.
 *
 * The child is killed on timeout or caller cancellation. A write to stdin after the
 * helper has already exited is expected (`EPIPE`) and is not the failure worth
 * reporting, so stdin errors are swallowed and the exit status decides.
 *
 * @param {string} python - interpreter path.
 * @param {string[]} args - helper argv.
 * @param {string} input - JSON request for stdin.
 * @param {AbortSignal | undefined} signal - caller cancellation.
 * @returns {Promise<string>} helper stdout.
 */
function runHelper(python, args, input, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(python, args, {
      timeout: TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      ...(signal === undefined ? {} : { signal }),
    }, (error, stdout) => {
      if (error === null) resolve(stdout)
      else reject(new TokenCountUnavailableError(error.message))
    })
    child.stdin?.on('error', () => {
      // EPIPE: the helper exited before reading its request; the exit status carries
      // the reason and the callback above reports it.
    })
    child.stdin?.end(input)
  })
}
