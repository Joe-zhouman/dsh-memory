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
 * The digests of every memory block this session would send, oldest first.
 *
 * Read from derived history rather than the raw log: derived history is what the model
 * will actually see, so a block removed by compaction stops counting and is sent again,
 * while one inherited by a fork keeps counting. `deriveMessages()` is the supported read
 * for this. More than one entry means the session predates the replacement policy (or a
 * write commit was interrupted), and every block but the newest has to be retired.
 *
 * @param {object} session - dsh Session.
 * @returns {string[]} one digest per visible memory block, oldest first.
 */
export function visibleMemoryBlocks(session) {
  let messages
  try {
    messages = session.deriveMessages()
  } catch {
    return []
  }
  if (!Array.isArray(messages)) return []
  const digests = []
  for (const message of messages) {
    const source = message?.source
    if (source?.kind !== SOURCE_KIND) continue
    digests.push(typeof source.digest === 'string' ? source.digest : '')
  }
  return digests
}

/**
 * Every memory block still on the model-visible surface, with the sequence numbers a
 * replacement or retirement needs.
 *
 * This reads the log, so the caller asks {@link visibleMemoryBlocks} first: only a changed
 * block or an already-duplicated session gets here. A block shadowed by compaction is
 * absent from `surface.nodes` and is therefore not a target — the caller appends instead.
 *
 * @param {object} session - dsh Session.
 * @returns {{ seq: number, digest: string }[]} the nodes, oldest first.
 */
export function visibleMemoryNodes(session) {
  let nodes
  let events
  try {
    nodes = session.surface?.nodes
    events = session.snapshotEvents?.()
  } catch {
    return []
  }
  if (!Array.isArray(nodes) || !Array.isArray(events)) return []
  const found = []
  for (const seq of nodes) {
    const event = events[seq]
    if (event?.type !== 'user/message') continue
    const source = event.data?.source
    if (source?.kind !== SOURCE_KIND) continue
    found.push({ seq, digest: typeof source.digest === 'string' ? source.digest : '' })
  }
  return found
}

/**
 * Put one block in front of the model as the session's only block.
 *
 * The replacement is the whole point: appending the new block leaves the old one in
 * derived history, so a corrected or retracted fact keeps reaching the model for the rest
 * of the session. A surface `replace` swaps the node in place — the log keeps every
 * version for replay, resume, and fork, while the request derives exactly one block. The
 * surface splices the node at the shadowed node's position, so the block stays where it
 * was first injected rather than drifting to the tail.
 *
 * A session that already carries several blocks (written before this policy, or by a
 * build that appended) cannot be fixed by replacing the newest one alone: the older
 * copies stay visible and keep asserting stale facts. Each of them is retired in place,
 * and the newest becomes the carrier.
 *
 * `sourceEventSeqs` must cover every shadowed node, which for a single-node replacement
 * is that node alone.
 *
 * @param {object} session - dsh Session.
 * @param {object} message - the block built by {@link memoryMessage}.
 * @param {{ turn: number, step: number }} position - the step this commit belongs to.
 * @returns {object} the committed event carrying the block.
 */
export function publishBlock(session, message, position) {
  const nodes = visibleMemoryNodes(session)
  if (nodes.length === 0) return session.append('user/message', message, { surfaceOp: 'append' })
  const carrier = nodes[nodes.length - 1]
  for (const stale of nodes.slice(0, -1)) retireBlock(session, stale.seq, position)
  return session.append('user/message', message, {
    surfaceOp: { op: 'replace', startSeq: carrier.seq, endSeq: carrier.seq },
    sourceEventSeqs: [carrier.seq],
  })
}

/**
 * Shadow one stale memory block with a node that derives to no message.
 *
 * A pointer line cannot be left out of the transcript any other way: the surface has no
 * delete operation, only "replace this range with that node", so the retirement node has
 * to be one that contributes nothing. dsh derives an empty `system/message` to null
 * (packages/core/session: "Empty system and developer nodes retain their surface
 * positions without adding wire messages"), which is exactly that. The shadowed event
 * stays in the log, and the retirement node stays on the surface without reaching a
 * request.
 *
 * @param {object} session - dsh Session.
 * @param {number} seq - surface node of the stale block.
 * @param {{ turn: number, step: number }} position - the step this commit belongs to.
 * @returns {void}
 */
function retireBlock(session, seq, position) {
  session.append('system/message', {
    turn: position.turn,
    step: position.step,
    message: {
      id: randomUUID(),
      role: 'system',
      content: [],
      source: { kind: SOURCE_KIND, retired: true },
    },
  }, {
    surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
    sourceEventSeqs: [seq],
  })
}

/** Recursively freeze a plain object graph, as message creation in dsh does. */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const item of Object.values(value)) deepFreeze(item)
  return Object.freeze(value)
}
