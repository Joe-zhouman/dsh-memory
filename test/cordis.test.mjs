/**
 * Mount the plugin in the real Cordis runtime dsh vendors, when this checkout can see
 * it. Unit tests call the exported functions directly; this one goes through the parts
 * only the host can prove — that the module satisfies the plugin protocol (declared
 * `inject`, `apply` inside a fiber), that `ctx.inject`/`ctx.effect` registration works,
 * and that an `agent/pre-step` waterfall commits the block onto the session surface.
 *
 * Skipped when the dsh checkout is not beside this plugin, so the suite still runs from a
 * copy installed elsewhere.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import * as memory from '../index.js'
import { fakeSession, memoryBlocks } from './fake-session.mjs'

const cordisUrl = new URL('../../../vendor/cordis/lib/index.js', import.meta.url)
const available = existsSync(fileURLToPath(cordisUrl))
const { Context } = available ? await import(cordisUrl.href) : {}
const suite = available ? describe : describe.skip

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-memory-cordis-'))
after(() => rmSync(sandbox, { recursive: true, force: true }))

/**
 * Mount the plugin the way dsh's loader does: as a Cordis plugin object.
 * @param {object} config - row config.
 * @param {{ cwd: string }} options - project directory for the session.
 * @returns {Promise<{ ctx: object, guards: Function[] }>} mounted host.
 */
async function mount(config, options) {
  const guards = []
  const ctx = new Context()
  ctx.provide('tools', {
    guard(guard) {
      guards.push(guard)
      return () => {}
    },
  })
  ctx.provide('workingDirectory', { get: () => undefined })
  ctx.plugin(memory, config)
  // The fiber applies on a microtask, as it does under the loader.
  await new Promise((resolve) => setTimeout(resolve, 50))
  return { ctx, guards }
}

/**
 * Run one step through the real waterfall, as the loop does with a claimed prompt.
 * @param {object} ctx - mounted host.
 * @param {object} session - session stand-in.
 * @returns {Promise<object>} the decision the loop receives.
 */
function step(ctx, session) {
  const claimed = { role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }
  return ctx.waterfall(
    'agent/pre-step',
    { messages: [claimed], agent: { session }, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [claimed] }),
  )
}

suite('under the vendored Cordis', () => {
  it('mounts, commits one block, and replaces it when the index changes', async () => {
    const root = join(sandbox, 'repo')
    const cwd = join(root, 'packages', 'app')
    const indexPath = join(cwd, '.agents', 'memory', 'MEMORY.md')
    mkdirSync(join(root, '.git'), { recursive: true })
    mkdirSync(cwd, { recursive: true })

    const { ctx, guards } = await mount({}, { cwd })
    assert.equal(guards.length, 1)
    const session = fakeSession(cwd)

    const first = await step(ctx, session)
    assert.equal(first.messages.length, 1, 'the plugin commits the block itself, never into the step')
    assert.equal(memoryBlocks(session).length, 1)
    const block = memoryBlocks(session)[0]
    assert.equal(block.source.kind, 'memory')
    assert.ok(Object.isFrozen(block))
    assert.match(block.content[0].text, /Index: .*MEMORY\.md/)
    assert.ok(existsSync(join(cwd, '.agents', 'memory', '.gitignore')))
    // The checkout root holds `.git`, but the store anchors at the session directory.
    assert.ok(!existsSync(join(root, '.agents')))

    await step(ctx, session)
    assert.equal(session.events.length, 1, 'an unchanged index commits nothing')

    writeFileSync(indexPath, '- [note](note.md) — hook\n')
    await step(ctx, session)
    assert.equal(session.events.length, 2)
    assert.equal(memoryBlocks(session).length, 1)
    assert.match(memoryBlocks(session)[0].content[0].text, /note\.md/)

    const oversized = Array.from({ length: 260 }, (_, i) => `- [n${i}](n${i}.md) — hook`).join('\n')
    const denied = guards[0]({
      name: 'write',
      arguments: { file_path: indexPath, content: oversized },
      agent: { session },
    })
    assert.equal(typeof denied, 'string')
    assert.match(denied, /over the memory index cap/)
  })

  it('carries the token gate on the real pre-execute waterfall', async () => {
    const root = join(sandbox, 'pre-execute')
    const cwd = join(root, 'app')
    mkdirSync(join(root, '.git'), { recursive: true })
    mkdirSync(cwd, { recursive: true })
    const { ctx } = await mount({ lineTokenCap: 0, totalTokenCap: 0 }, { cwd })
    const session = fakeSession(cwd)
    const decision = await ctx.waterfall(
      'tools/pre-execute',
      {
        name: 'write',
        arguments: { file_path: join(cwd, '.agents', 'memory', 'MEMORY.md'), content: '- [x](x.md) — hook\n' },
        agent: { session },
        signal: new AbortController().signal,
      },
      async () => ({ kind: 'allow' }),
    )
    assert.deepEqual(decision, { kind: 'allow' })
  })
})
