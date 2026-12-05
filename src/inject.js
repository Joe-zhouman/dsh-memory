/**
 * The injected message itself, and the identity that keeps it from repeating.
 *
 * The block is a durable user message with a source of this plugin's own kind, not a
 * runtime context. Two measured reasons: dsh joins every runtime context into one
 * snapshot and re-sends the whole snapshot whenever any part of it changes, so an index
 * living there is copied into the conversation again on every `cd`, approval switch, or
 * compaction reminder; and messages survive in the log, which is what lets the next
 * step ask "is the block this session already holds the one I would send now?".
 *
 * `source.kind` is a producer-owned kind (dsh rejects only the retired `plugin`
 * wrapper), so the block replays, resumes, and forks like any other history.
 *
 * @module dsh-memory/inject
 */

import { createHash, randomUUID } from 'node:crypto'

/** The durable source kind these messages carry. */
export const SOURCE_KIND = 'memory'

/**
 * Content identity of an injected block.
 * @param {string} text - the complete block.
 * @returns {string} hex SHA-1 digest.
 */
export function digestOf(text) {
  return createHash('sha1').update(text, 'utf8').digest('hex')
}

/**
 * Build the durable user message for one block.
 *
 * Messages in dsh are deep-frozen after creation, and the loop hands these straight to
 * the session, so this one is frozen the same way rather than left mutable.
 *
 * @param {string} text - the complete block, frame included.
 * @param {{ indexPath: string, digest: string, revision: number }} meta - source facts.
 * @returns {object} frozen user message.
 */
export function memoryMessage(text, meta) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND, indexPath: meta.indexPath, digest: meta.digest, revision: meta.revision },
  })
}

/**
 * The digest of the newest memory block this session still holds, if any.
 *
 * Read from derived history rather than the raw log: derived history is what the model
 * will actually see, so a block removed by compaction stops counting and is sent again,
 * while one inherited by a fork keeps counting. `deriveMessages()` is the supported read
 * for this (`eventAt`/`snapshotEvents` are deprecated for new callers).
 *
 * @param {object} session - dsh Session.
 * @returns {string | undefined} the newest digest, or undefined when none is visible.
 */
export function visibleMemoryDigest(session) {
  let messages
  try {
    messages = session.deriveMessages()
  } catch {
    return undefined
  }
  if (!Array.isArray(messages)) return undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const source = messages[index]?.source
    if (source?.kind !== SOURCE_KIND) continue
    return typeof source.digest === 'string' ? source.digest : ''
  }
  return undefined
}

/** Recursively freeze a plain object graph, as message creation in dsh does. */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const item of Object.values(value)) deepFreeze(item)
  return Object.freeze(value)
}
