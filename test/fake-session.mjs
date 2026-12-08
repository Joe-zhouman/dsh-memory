/**
 * A session stand-in that folds a surface the way dsh does.
 *
 * Both the plain unit tests and the vendored-Cordis test need a session that answers the
 * reads the plugin uses (`deriveMessages`, `surface.nodes`, `snapshotEvents`) and a
 * commit that honours a surface operation, including the single-node replacement the
 * plugin relies on. Keeping one implementation here means the two suites cannot drift
 * into disagreeing about what a replacement does.
 *
 * @param {string} cwd - session working directory.
 * @param {{ origin?: 'subagent' }} [options] - session header facts.
 * @returns {{ header: object, surface: { nodes: number[] }, snapshotEvents: Function,
 *   deriveMessages: Function, append: Function, events: object[], nodes: number[] }} session.
 */
export function fakeSession(cwd, options = {}) {
  const events = []
  const nodes = []
  return {
    header: { cwd, ...(options.origin === undefined ? {} : { origin: options.origin }) },
    events,
    nodes,
    get surface() {
      return { nodes: [...nodes], replaceGeneration: 0, contentGeneration: 0 }
    },
    snapshotEvents: () => events.slice(),
    deriveMessages: () => nodes.map((seq) => events[seq].data),
    append(type, data, intent) {
      const seq = events.length
      events.push({ type, seq, data, ...intent })
      const op = intent?.surfaceOp
      if (op === 'append') {
        nodes.push(seq)
      } else if (op?.op === 'replace') {
        const at = nodes.indexOf(op.startSeq)
        if (at === -1) throw new Error(`surface replace: start seq ${op.startSeq} not found in surface`)
        nodes.splice(at, 1, seq)
      } else {
        throw new Error(`a surface event needs a surfaceOp, got ${type}`)
      }
      return events[seq]
    },
  }
}

/**
 * The memory blocks the model would receive from one session stand-in.
 * @param {{ deriveMessages: Function }} session - session stand-in.
 * @returns {object[]} visible memory messages.
 */
export function memoryBlocks(session) {
  return session.deriveMessages().filter((message) => message.source?.kind === 'memory')
}
