import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { apply, name } from '../index.js'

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
 * @returns {{ guards: Function[], listeners: Map<string, Function> }} captured registrations.
 */
function mount(config) {
  const guards = []
  const listeners = new Map()
  const ctx = {
    logger: { warn() {} },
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
  apply(ctx, config)
  return { guards, listeners }
}

/**
 * A session stand-in whose derived history is the array the test commits into.
 * @param {{ origin?: 'subagent' }} options - session header facts.
 * @returns {{ header: object, deriveMessages: Function }} session.
 */
function fakeSession(options = {}) {
  const messages = []
  const session = {
    header: { cwd, ...(options.origin === undefined ? {} : { origin: options.origin }) },
    messages,
    deriveMessages: () => messages,
  }
  return session
}

/**
 * Run one `agent/pre-step` through the plugin's listener.
 * @param {Function} listener - registered pre-step listener.
 * @param {object} session - session stand-in.
 * @returns {Promise<object>} the decision the loop would receive.
 */
async function step(listener, session) {
  const decision = { kind: 'enter', messages: [{ role: 'user', content: [], source: { kind: 'user' } }] }
  return listener({ agent: { session }, signal: new AbortController().signal }, async () => decision)
}

/** Commit whatever the step decided, as the loop does. */
function commit(session, decision) {
  for (const message of decision.messages) {
    if (message.source.kind === 'memory') session.messages.push(message)
  }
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
      { name: 'write', arguments: { file_path: indexPath, content: 'x' }, agent: { session: fakeSession() } },
      async () => ({ kind: 'deny', reason: 'another policy refused this call' }),
    )
    assert.deepEqual(decision, { kind: 'deny', reason: 'another policy refused this call' })
  })

  it('lets the token gate allow with its caps disabled', async () => {
    const { listeners } = mount({ lineTokenCap: 0, totalTokenCap: 0 })
    const decision = await listeners.get('tools/pre-execute')(
      { name: 'write', arguments: { file_path: indexPath, content: 'x'.repeat(400) }, agent: { session: fakeSession() } },
      async () => ({ kind: 'allow' }),
    )
    assert.deepEqual(decision, { kind: 'allow' })
  })
})

describe('injection', () => {
  it('creates the store, keeps it out of git, and appends the block', async () => {
    const { listeners } = mount({})
    const session = fakeSession()
    const decision = await step(listeners.get('agent/pre-step'), session)

    assert.equal(decision.messages.length, 2)
    const block = decision.messages[1]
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
    const session = fakeSession()
    const listener = listeners.get('agent/pre-step')

    const first = await step(listener, session)
    commit(session, first)
    const second = await step(listener, session)
    assert.equal(second.messages.length, 1)
  })

  it('sends it again after the index changes', async () => {
    const { listeners } = mount({})
    const session = fakeSession()
    const listener = listeners.get('agent/pre-step')

    commit(session, await step(listener, session))
    writeFileSync(indexPath, '- [first](first.md) — a note\n')
    const next = await step(listener, session)
    assert.equal(next.messages.length, 2)
    assert.match(next.messages[1].content[0].text, /first\.md/)

    commit(session, next)
    assert.equal((await step(listener, session)).messages.length, 1)
  })

  it('sends it again when compaction removed the block', async () => {
    const { listeners } = mount({})
    const session = fakeSession()
    const listener = listeners.get('agent/pre-step')

    commit(session, await step(listener, session))
    session.messages.length = 0 // derived history no longer holds it
    assert.equal((await step(listener, session)).messages.length, 2)
  })

  it('stays out of a subagent session by default', async () => {
    const { listeners } = mount({})
    const decision = await step(listeners.get('agent/pre-step'), fakeSession({ origin: 'subagent' }))
    assert.equal(decision.messages.length, 1)
  })

  it('can be given to subagents on request', async () => {
    const { listeners } = mount({ injectSubagents: true })
    const decision = await step(listeners.get('agent/pre-step'), fakeSession({ origin: 'subagent' }))
    assert.equal(decision.messages.length, 2)
  })

  it('never blocks a rejected step', async () => {
    const { listeners } = mount({})
    const decision = await listeners.get('agent/pre-step')(
      { agent: { session: fakeSession() }, signal: new AbortController().signal },
      async () => ({ kind: 'reject' }),
    )
    assert.deepEqual(decision, { kind: 'reject' })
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
