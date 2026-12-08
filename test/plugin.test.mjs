import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { apply, name } from '../index.js'
import { fakeSession, memoryBlocks } from './fake-session.mjs'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-memory-plugin-'))
after(() => rmSync(sandbox, { recursive: true, force: true }))

let root
let cwd
let indexPath

before(() => {
  root = join(sandbox, 'repo')
  cwd = join(root, 'packages', 'app')
  indexPath = join(cwd, '.agents', 'memory', 'MEMORY.md')
  mkdirSync(join(root, '.git'), { recursive: true })
  mkdirSync(cwd, { recursive: true })
})

/**
 * Mount the plugin against a stand-in Cordis context.
 * @param {unknown} config - row config.
 * @param {object} [deps] - tokenizer counter override.
 * @returns {{ guards: Function[], listeners: Map<string, Function>, logs: string[] }} captured registrations.
 */
function mount(config, deps) {
  const guards = []
  const listeners = new Map()
  const logs = []
  /** Format a log call the way the host logger does, so assertions can read the line. */
  const record = (...args) => {
    let next = 1
    logs.push(String(args[0]).replace(/%s/g, () => String(args[next++] ?? '')))
  }
  const ctx = {
    logger: { info: record, warn: record },
    inject(_deps, callback) {
      callback({
        workingDirectory: { get: () => undefined },
        effect(register) {
          const disposer = register()
          return typeof disposer === 'function' ? disposer : () => {}
        },
      })
    },
    tools: {
      guard(guard) {
        guards.push(guard)
        return () => {}
      },
    },
    on(event, handler) {
      listeners.set(event, handler)
      return () => {}
    },
  }
  apply(ctx, config, deps)
  return { guards, listeners, logs }
}

/**
 * Run one `agent/pre-step` through the plugin's listener.
 * @param {Function} listener - registered pre-step listener.
 * @param {object} session - session stand-in.
 * @param {object[]} [messages] - the messages this step claimed.
 * @param {{ turn: number, step: number }} [position] - the step being proposed.
 * @returns {Promise<object>} the decision the loop would receive.
 */
async function step(
  listener,
  session,
  messages = [{ role: 'user', content: [], source: { kind: 'user' } }],
  position = { turn: 1, step: 1 },
) {
  const decision = { kind: 'enter', messages }
  return listener({ agent: { session }, messages, ...position, signal: new AbortController().signal }, async () => decision)
}

describe('mounting', () => {
  it('registers one guard, one pre-execute gate, and one pre-step listener', () => {
    const { guards, listeners } = mount({})
    assert.equal(name, 'memory')
    assert.equal(guards.length, 1)
    assert.equal(listeners.size, 2)
    assert.ok(listeners.has('tools/pre-execute'))
    assert.ok(listeners.has('agent/pre-step'))
  })

  it('mounts nothing when disabled', () => {
    const { guards, listeners } = mount({ enabled: false })
    assert.equal(guards.length, 0)
    assert.equal(listeners.size, 0)
  })

  it('keeps the token gate behind the policy above it', async () => {
    const { listeners } = mount({})
    const decision = await listeners.get('tools/pre-execute')(
      { name: 'write', arguments: { file_path: indexPath, content: 'x' }, agent: { session: fakeSession(cwd) } },
      async () => ({ kind: 'deny', reason: 'another policy refused this call' }),
    )
    assert.deepEqual(decision, { kind: 'deny', reason: 'another policy refused this call' })
  })

  it('lets the token gate allow with its caps disabled', async () => {
    const { listeners } = mount({ lineTokenCap: 0, totalTokenCap: 0 })
    const decision = await listeners.get('tools/pre-execute')(
      { name: 'write', arguments: { file_path: indexPath, content: 'x'.repeat(400) }, agent: { session: fakeSession(cwd) } },
      async () => ({ kind: 'allow' }),
    )
    assert.deepEqual(decision, { kind: 'allow' })
  })
})

describe('injection', () => {
  it('creates the store, keeps it out of git, and appends the block', async () => {
    const { listeners } = mount({})
    const session = fakeSession(cwd)
    const decision = await step(listeners.get('agent/pre-step'), session)

    assert.equal(decision.messages.length, 1)
    const visible = memoryBlocks(session)
    assert.equal(visible.length, 1)
    const block = visible[0]
    assert.equal(block.role, 'user')
    assert.equal(block.source.kind, 'memory')
    assert.equal(block.source.indexPath, indexPath)
    assert.match(block.content[0].text, /Memory store: /)
    assert.match(block.content[0].text, /There is no `MEMORY\.md` yet/)

    assert.ok(existsSync(join(cwd, '.agents', 'memory')))
    const ignore = readFileSync(join(cwd, '.agents', 'memory', '.gitignore'), 'utf8')
    assert.match(ignore, /^\*$/m)
  })

  it('does not send the same block twice', async () => {
    const { listeners } = mount({})
    const session = fakeSession(cwd)
    const listener = listeners.get('agent/pre-step')

    await step(listener, session)
    await step(listener, session)
    assert.equal(session.events.length, 1)
  })

  it('replaces the block in place when the index changes, so one block stays visible', async () => {
    const { listeners } = mount({})
    const session = fakeSession(cwd)
    const listener = listeners.get('agent/pre-step')

    await step(listener, session)
    const firstSeq = session.nodes[0]
    writeFileSync(indexPath, '- [first](first.md) — a note\n')
    await step(listener, session)

    assert.equal(memoryBlocks(session).length, 1)
    assert.match(memoryBlocks(session)[0].content[0].text, /first\.md/)
    assert.equal(session.nodes.length, 1)
    assert.equal(session.nodes[0], firstSeq + 1, 'the replacement takes the old node\'s position')
    assert.deepEqual(session.events.at(-1).sourceEventSeqs, [firstSeq])
  })

  it('keeps every version in the log for replay', async () => {
    const { listeners } = mount({})
    const session = fakeSession(cwd)
    const listener = listeners.get('agent/pre-step')

    writeFileSync(indexPath, '- [zero](zero.md) — start\n')
    await step(listener, session)
    writeFileSync(indexPath, '- [first](first.md) — a note\n')
    await step(listener, session)
    writeFileSync(indexPath, '- [first](first.md) — a note\n- [second](second.md) — another\n')
    await step(listener, session)

    const logged = session.events.filter((event) => event.data?.source?.kind === 'memory')
    assert.equal(logged.length, 3)
    assert.equal(memoryBlocks(session).length, 1)
    assert.match(memoryBlocks(session)[0].content[0].text, /second\.md/)
    assert.equal(new Set(logged.map((event) => event.data.source.digest)).size, 3)
  })

  it('appends again when compaction removed the previous block', async () => {
    const { listeners } = mount({})
    const session = fakeSession(cwd)
    const listener = listeners.get('agent/pre-step')

    await step(listener, session)
    writeFileSync(indexPath, '- [first](first.md) — a note\n')
    session.nodes.length = 0 // derived history no longer holds the block
    await step(listener, session)
    assert.equal(memoryBlocks(session).length, 1)
    assert.equal(session.events.at(-1).surfaceOp, 'append')
  })

  it('stays out of a subagent session by default', async () => {
    const { listeners } = mount({})
    const session = fakeSession(cwd, { origin: 'subagent' })
    const decision = await step(listeners.get('agent/pre-step'), session)
    assert.equal(decision.messages.length, 1)
    assert.equal(session.events.length, 0)
  })

  it('can be given to subagents on request', async () => {
    const { listeners } = mount({ injectSubagents: true })
    const session = fakeSession(cwd, { origin: 'subagent' })
    await step(listeners.get('agent/pre-step'), session)
    assert.equal(memoryBlocks(session).length, 1)
  })

  it('never blocks a rejected step', async () => {
    const { listeners } = mount({})
    const session = fakeSession(cwd)
    const decision = await listeners.get('agent/pre-step')(
      { agent: { session }, signal: new AbortController().signal },
      async () => ({ kind: 'reject' }),
    )
    assert.deepEqual(decision, { kind: 'reject' })
    assert.equal(session.events.length, 0)
  })

  it('refreshes the block on a tool continuation step, which claimed nothing', async () => {
    const { listeners } = mount({})
    const session = fakeSession(cwd)
    const listener = listeners.get('agent/pre-step')

    writeFileSync(indexPath, '- [a](a.md) — first\n')
    await step(listener, session)
    // A tool call in the same turn rewrote the index; the continuation step claims no
    // user message but still issues a model request.
    writeFileSync(indexPath, '- [a](a.md) — first\n- [second](second.md) — second\n')
    await step(listener, session, [], { turn: 1, step: 2 })

    assert.equal(memoryBlocks(session).length, 1)
    assert.match(memoryBlocks(session)[0].content[0].text, /second\.md/)
  })

  it('retires older blocks a pre-replacement session still carries', async () => {
    const { listeners } = mount({})
    const session = fakeSession(cwd)
    const listener = listeners.get('agent/pre-step')
    const legacy = (id) => ({
      id,
      role: 'user',
      content: [{ type: 'text', text: `legacy block ${id}` }],
      source: { kind: 'memory', indexPath, digest: id, revision: 3 },
    })
    session.append('user/message', legacy('old-a'), { surfaceOp: 'append' })
    session.append('user/message', { id: 'turn', role: 'user', content: [{ type: 'text', text: 'a real turn' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
    session.append('user/message', legacy('old-b'), { surfaceOp: 'append' })
    writeFileSync(indexPath, '- [a](a.md) — current\n')

    await step(listener, session)

    const visible = memoryBlocks(session)
    assert.equal(visible.length, 1)
    assert.match(visible[0].content[0].text, /current/)
    const retirements = session.events.filter((event) => event.type === 'system/message'
      && event.data.message.content.length === 0)
    assert.equal(retirements.length, 1, 'one older block shadowed')
    assert.ok(session.events.some((event) => event.type === 'user/message' && event.data.id === 'turn'),
      'the conversation between the blocks is untouched')
  })

  it('appends nothing for a first step that claimed no message', async () => {
    const { listeners } = mount({})
    const session = fakeSession(cwd)
    await step(listeners.get('agent/pre-step'), session, [])
    assert.equal(session.events.length, 0)
  })

  it('stops waiting for the tokenizer proof when the step is cancelled, and writes nothing', async () => {
    let release
    let proofSettled = false
    const count = () => new Promise((resolve) => {
      release = () => {
        proofSettled = true
        resolve([{ counts: [1], total: 1 }])
      }
    })
    const tokenizerFile = join(sandbox, 'tokenizer.json')
    writeFileSync(tokenizerFile, '{}')
    const { listeners } = mount({ tokenizerPython: process.execPath, tokenizerFile }, { count })

    const session = fakeSession(cwd)
    const controller = new AbortController()
    const claimed = { role: 'user', content: [], source: { kind: 'user' } }
    const decision = { kind: 'enter', messages: [claimed] }
    const pending = listeners.get('agent/pre-step')(
      { agent: { session }, messages: [claimed], turn: 1, step: 1, signal: controller.signal },
      async () => decision,
    )
    // Let the listener get past `next()` and into the proof wait, so the cancellation
    // exercises that wait rather than the "already cancelled" fast path.
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(proofSettled, false, 'the step is waiting on a proof that has not settled')

    controller.abort()
    const settled = await Promise.race([
      pending.then(() => 'ended'),
      new Promise((resolve) => setTimeout(() => resolve('still waiting'), 1000)),
    ])
    assert.equal(settled, 'ended', 'the step ends on cancellation, not on the proof')
    assert.equal(proofSettled, false, 'the shared proof keeps running for other sessions')
    assert.deepEqual(await pending, decision)
    assert.equal(session.events.length, 0, 'a cancelled step writes no memory event')
    release()
  })

  it('writes the block once the tokenizer proof succeeds', async () => {
    const tokenizerFile = join(sandbox, 'tokenizer.json')
    writeFileSync(tokenizerFile, '{}')
    const { listeners } = mount({ tokenizerPython: process.execPath, tokenizerFile }, {
      count: async () => [{ counts: [1], total: 1 }],
    })
    const session = fakeSession(cwd)
    await step(listeners.get('agent/pre-step'), session)
    assert.equal(memoryBlocks(session).length, 1)
  })

  it('reports at mount the caps it can enforce, and why a token cap is off', () => {
    const { logs } = mount({})
    assert.ok(logs.some((line) => line.includes('200 lines / 25600 bytes')))
    assert.ok(logs.some((line) => line.includes('token caps off: no tokenizer interpreter is configured')))
  })

  it('never blocks a step whose store cannot be created', async () => {
    // `.agents/memory` exists as a regular file inside the session directory, so
    // creating the store fails — the step must still go ahead, because memory is a
    // convenience layer and not a gate.
    const brokenRoot = join(sandbox, 'broken')
    mkdirSync(brokenRoot, { recursive: true })
    mkdirSync(join(brokenRoot, '.agents'), { recursive: true })
    writeFileSync(join(brokenRoot, '.agents', 'memory'), 'not a directory\n')
    const { listeners } = mount({})
    const session = { header: { cwd: brokenRoot }, deriveMessages: () => [] }
    const decision = await step(listeners.get('agent/pre-step'), session)
    assert.equal(decision.messages.length, 1)
  })
})
