/**
 * The per-line token cap, as a refusal before dispatch.
 *
 * The size caps in `guard.js` are enforced on dsh's synchronous guard API; a real
 * tokenizer is a separate process and cannot be awaited there without freezing the
 * host. This gate therefore rides the async `tools/pre-execute` waterfall, where the
 * loop can await it, and it judges the complete text the write would leave behind —
 * not the edited fragment. Any write that leaves one index line over the cap is
 * refused with the offending line numbers, counts, and text, so the model can shorten
 * exactly those lines in its next attempt.
 *
 * The total cap is monotonic on purpose: a write is refused only when it would leave
 * the index over the total cap AND larger than the file already is, which keeps a
 * stepwise compaction (3200 → 3100 → 2950) possible. A long line, by contrast, is a
 * property of that one line, so it can never be left behind.
 *
 * Every failure — no interpreter, no tokenizer file, a wedged child, a response that
 * does not match — fails open with a warning: this is a budget rail, not a security
 * boundary, and a broken tokenizer must not block memory maintenance.
 *
 * @module dsh-memory/token-gate
 */

import { readIndex } from './index-file.js'
import { indexWriteTarget, simulateEdit } from './guard.js'
import { createTokenCounter } from './tokenizer.js'

/** How many offending lines a refusal spells out before summarizing the rest. */
const REPORTED_LINES = 8
/** How much of an offending line a refusal quotes. */
const QUOTED_CHARS = 90

/**
 * Build the gate for one plugin instance.
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration, carrying
 *   the token caps this deployment can actually enforce.
 * @param {{ workingDirectory: object | undefined }} services - optional live services.
 * @param {(reason: string) => void} warn - report a skipped check, already deduplicated.
 * @param {{ count?: import('./tokenizer.js').TokenCounter }} [deps] - counter override for tests.
 * @returns {(exec: object) => Promise<{ kind: 'deny', reason: string } | undefined>} gate:
 *   a pre-execute decision, or undefined to leave the call allowed.
 */
export function createTokenGate(config, services, warn, deps = {}) {
  // One `.git` walk per distinct session directory, as in the cap guard.
  const locatedByCwd = new Map()
  const count = deps.count ?? createTokenCounter(config)

  return async function refuseLongIndexLines(exec) {
    if (config.lineTokenCap <= 0 && config.totalTokenCap <= 0) return undefined
    let target
    try {
      target = indexWriteTarget(exec, config, services, locatedByCwd)
    } catch {
      return undefined
    }
    if (target === undefined) return undefined

    try {
      return await decide(exec, target, config, count)
    } catch (error) {
      // A cancelled call is not a skipped check: the pipeline cancels it on its own.
      if (exec?.signal?.aborted === true) return undefined
      warn(error instanceof Error ? error.message : String(error))
      return undefined
    }
  }
}

/**
 * Check one index write.
 * @param {object} exec - tool execution.
 * @param {{ tool: string, args: object, store: object, whole: boolean }} target - the write.
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @param {import('./tokenizer.js').TokenCounter} count - token counter.
 * @returns {Promise<{ kind: 'deny', reason: string } | undefined>} decision.
 */
async function decide(exec, target, config, count) {
  const current = readIndex(target.store.index, config.maxIndexBytes)
  const text = resultingText(target, current.text)
  if (text === undefined) return undefined
  const [candidate, present] = await count([text, current.text], exec?.signal)
  const reason = tokenVerdict(text, candidate, present, config)
  return reason === undefined ? undefined : { kind: 'deny', reason }
}

/**
 * The text a write would leave behind, or undefined when this call's outcome cannot be
 * reconstructed from its arguments.
 *
 * An edit whose `old_string` is missing or ambiguous changes nothing: the real tool
 * fails before writing. Treating the current text as the outcome is therefore the
 * honest prediction, exactly as the cap guard does.
 *
 * @param {{ tool: string, args: object, whole: boolean }} target - the write.
 * @param {string} currentText - index as it is now.
 * @returns {string | undefined} resulting text, or undefined when unknown.
 */
function resultingText(target, currentText) {
  if (target.whole) {
    const text = target.tool === 'write' ? target.args.content : target.args.file_text
    return typeof text === 'string' ? text : undefined
  }
  return simulateEdit(currentText, target.args)
}

/**
 * The refusal for one candidate index, or undefined when it passes.
 *
 * @param {string} text - the text the write would leave behind.
 * @param {import('./tokenizer.js').TextTokens} candidate - counts for `text`.
 * @param {import('./tokenizer.js').TextTokens} present - counts for the file on disk.
 * @param {import('./config.js').ResolvedConfig} config - resolved configuration.
 * @returns {string | undefined} denial reason, or undefined to allow.
 */
export function tokenVerdict(text, candidate, present, config) {
  const problems = []
  const lines = text.split('\n')
  const counts = candidate.counts

  if (config.lineTokenCap > 0) {
    const over = []
    for (let index = 0; index < lines.length; index++) {
      // A blank line carries no hook and cannot carry a decision; it is only total cost.
      if (lines[index].trim() === '') continue
      if (counts[index] > config.lineTokenCap) {
        over.push({ line: index + 1, tokens: counts[index], text: lines[index].trim() })
      }
    }
    if (over.length > 0) problems.push(lineProblem(over, config.lineTokenCap))
  }

  if (config.totalTokenCap > 0) {
    // The whole-text count, not the sum of the line counts: the index ships as one run of
    // tokens, and a tokenizer merges across line breaks.
    const total = candidate.total
    const currentTotal = present.total
    if (total > config.totalTokenCap && total > currentTotal) {
      problems.push(
        `The memory index holds ${total} tokens, over the ${config.totalTokenCap}-token ` +
        `total cap (the file holds ${currentTotal} now). Move detail into the notes or ` +
        'drop cold entries; a rewrite that shrinks the index passes even while it is ' +
        'over the cap.',
      )
    }
  }

  return problems.length === 0 ? undefined : problems.join('\n\n')
}

/**
 * The refusal text for lines over the per-line cap.
 * @param {{ line: number, tokens: number, text: string }[]} over - offending lines.
 * @param {number} cap - per-line cap in tokens.
 * @returns {string} model-facing reason.
 */
function lineProblem(over, cap) {
  const listed = over.slice(0, REPORTED_LINES).map((item) =>
    `  ${item.line}: ${item.tokens} tok — ${quote(item.text)}`)
  if (over.length > REPORTED_LINES) listed.push(`  …and ${over.length - REPORTED_LINES} more`)
  return [
    `The memory index caps each line at ${cap} tokens, and this write would leave ` +
    `${over.length === 1 ? '1 line' : `${over.length} lines`} over it:`,
    ...listed,
    'A pointer line is one decision hint, not a summary: the note file holds the detail. ' +
    'Move everything that is not the hint into the note, shorten these lines to 30 tokens ' +
    'or less, then write again.',
  ].join('\n')
}

/**
 * Quote one line of an index for a refusal, cut to a readable width.
 * @param {string} text - the line.
 * @returns {string} quoted, truncated text.
 */
function quote(text) {
  return text.length > QUOTED_CHARS ? `${text.slice(0, QUOTED_CHARS)}…` : text
}
