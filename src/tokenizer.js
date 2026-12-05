/**
 * Per-line token counts from the shared GLM tokenizer.
 *
 * The counts come from a real tokenizer, not a length estimate: CJK and Latin text
 * have different densities, and the line cap is a policy number, so guessing it from
 * character count would either refuse legitimate hooks or wave oversized ones through.
 * The tokenizer lives in the Python environment ZCode's hooks already share, which is
 * slow to start (one ~20 MB tokenizer.json load); the caller decides when a write is
 * worth that cost, and every failure here means "no verdict", never "deny".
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
 * @typedef {(texts: string[], signal?: AbortSignal) => Promise<number[][]>} LineCounter
 *   Resolves one token count per line of each text, or rejects with
 *   {@link TokenCountUnavailableError} when no count is possible.
 */

/**
 * Build the counter for one plugin instance.
 *
 * The caller passes whole texts, including blank lines, so every returned index is the
 * line number in the file the model will see.
 *
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @param {(python: string, args: string[], input: string, signal?: AbortSignal) => Promise<string>} [run] -
 *   process runner; tests substitute one that answers without a tokenizer.
 * @returns {LineCounter} counter for this deployment.
 */
export function createLineCounter(config, run = runHelper) {
  return async function countLines(texts, signal) {
    const python = config.tokenizerPython
    const tokenizer = config.tokenizerFile
    if (typeof python !== 'string' || python === '') {
      throw new TokenCountUnavailableError('no tokenizer interpreter is configured')
    }
    if (typeof tokenizer !== 'string' || tokenizer === '') {
      throw new TokenCountUnavailableError('no tokenizer file is configured')
    }
    if (!existsSync(python)) {
      throw new TokenCountUnavailableError(`tokenizer interpreter not found: ${python}`)
    }
    if (!existsSync(HELPER)) {
      throw new TokenCountUnavailableError(`token count helper not found: ${HELPER}`)
    }
    if (!existsSync(tokenizer)) {
      throw new TokenCountUnavailableError(`tokenizer file not found: ${tokenizer}`)
    }

    const request = JSON.stringify({ tokenizer, texts })
    const stdout = await run(python, [HELPER], request, signal)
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
 * @returns {number[][]} one count array per text.
 */
function parseCounts(stdout, texts) {
  let payload
  try {
    payload = JSON.parse(stdout)
  } catch {
    throw new TokenCountUnavailableError('token count response was not JSON')
  }
  const counts = payload?.counts
  if (!Array.isArray(counts) || counts.length !== texts.length) {
    throw new TokenCountUnavailableError('token count response covered the wrong texts')
  }
  for (let index = 0; index < texts.length; index++) {
    const expected = texts[index].split('\n').length
    const line = counts[index]
    if (!Array.isArray(line) || line.length !== expected
      || !line.every((value) => Number.isInteger(value) && value >= 0)) {
      throw new TokenCountUnavailableError('token count response did not match the text')
    }
  }
  return counts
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
