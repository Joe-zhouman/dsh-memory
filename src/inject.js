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

/**
 * The newest memory block still on the model-visible surface, with the sequence number
 * a replacement needs.
 *
 * This reads the log, so it runs only when a block actually changed, not on every step:
 * {@link visibleMemoryDigest} answers the cheap "is the model already holding this?"
 * question first. A block shadowed by compaction is absent from `surface.nodes` and is
 * therefore not a replacement target — the caller appends instead.
 *
 * @param {object} session - dsh Session.
 * @returns {{ seq: number, digest: string } | undefined} the node, or undefined.
 */
export function visibleMemoryNode(session) {
  let nodes
  let events
  try {
    nodes = session.surface?.nodes
    events = session.snapshotEvents?.()
  } catch {
    return undefined
  }
  if (!Array.isArray(nodes) || !Array.isArray(events)) return undefined
  for (let index = nodes.length - 1; index >= 0; index--) {
    const seq = nodes[index]
    const event = events[seq]
    if (event?.type !== 'user/message') continue
    const source = event.data?.source
    if (source?.kind !== SOURCE_KIND) continue
    return { seq, digest: typeof source.digest === 'string' ? source.digest : '' }
  }
  return undefined
}

/**
 * Put one block in front of the model, replacing the session's previous block when there
 * is one.
 *
 * The replacement is the whole point: appending the new block leaves the old one in
 * derived history, so a corrected or retracted fact keeps reaching the model for the rest
 * of the session. A surface `replace` swaps the node in place — the log keeps every
 * version for replay, resume, and fork, while the request derives exactly one block. The
 * surface splices the node at the shadowed node's position, so the block stays where it
 * was first injected rather than drifting to the tail.
 *
 * `sourceEventSeqs` must cover every shadowed node, which for a single-node replacement
 * is that node alone.
 *
 * @param {object} session - dsh Session.
 * @param {object} message - the block built by {@link memoryMessage}.
 * @returns {object} the appended event.
 */
export function appendMemoryBlock(session, message) {
  const previous = visibleMemoryNode(session)
  return session.append('user/message', message, previous === undefined
    ? { surfaceOp: 'append' }
    : {
      surfaceOp: { op: 'replace', startSeq: previous.seq, endSeq: previous.seq },
      sourceEventSeqs: [previous.seq],
    })
}

/** Recursively freeze a plain object graph, as message creation in dsh does. */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const item of Object.values(value)) deepFreeze(item)
  return Object.freeze(value)
}
