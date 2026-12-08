import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { resolveConfig } from '../src/config.js'
import { createTokenGate } from '../src/token-gate.js'
import { effectiveTokenLimits, verifyTokenizer } from '../src/tokenizer.js'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-memory-token-'))
after(() => rmSync(sandbox, { recursive: true, force: true }))

const cwd = join(sandbox, 'repo')
const indexPath = join(cwd, '.agents', 'memory', 'MEMORY.md')
/** Any existing file stands in for the tokenizer; nothing loads it in these tests. */
const tokenizerFile = join(sandbox, 'tokenizer.json')

/** Two 20-token pointer lines, long enough to be a real index and short enough to pass. */
function shortIndex() {
  return ['- [a](a.md) — hook', '- [b](b.md) — hook'].join('\n') + '\n'
}

before(() => {
  mkdirSync(join(cwd, '.agents', 'memory'), { recursive: true })
  writeFileSync(indexPath, shortIndex())
})

/**
 * One tool execution as dsh hands it to a pre-execute listener.
 * @param {string} name - tool name.
 * @param {object} args - tool arguments.
 * @param {{ cwd?: string, signal?: AbortSignal }} [options] - session directory and signal.
 * @returns {object} execution stand-in.
 */
function exec(name, args, options = {}) {
  return {
    name,
    arguments: args,
    agent: { session: { header: { cwd: options.cwd ?? cwd } } },
    signal: options.signal ?? new AbortController().signal,
  }
}

/**
 * A counter whose token count is the line length, so a test can size a line exactly.
 * @param {string[]} texts - candidate texts.
 * @returns {Promise<{ counts: number[], total: number }[]>} one entry per text.
 */
function byLength(texts) {
  return Promise.resolve(texts.map((text) => {
    const counts = text.split('\n').map((line) => line.length)
    return { counts, total: counts.reduce((sum, count) => sum + count, 0) }
  }))
}

/**
 * Build a gate with an injectable counter.
 * @param {object} config - row config.
 * @param {Function} [count] - counter override.
 * @returns {{ gate: Function, warnings: string[] }} the gate and what it warned about.
 */
function gateFor(config, count = byLength) {
  const warnings = []
  const gate = createTokenGate(resolveConfig(config), { workingDirectory: undefined }, (reason) => {
    warnings.push(reason)
  }, { count })
  return { gate, warnings }
}

describe('the per-line token cap', () => {
  it('allows a write whose lines all fit', async () => {
    const { gate } = gateFor({})
    assert.equal(await gate(exec('write', { file_path: indexPath, content: shortIndex() })), undefined)
  })

  it('refuses a write that leaves a long line, naming the line, its count, and its text', async () => {
    const content = ['- [a](a.md) — ok', '- [b](b.md) — ' + 'x'.repeat(60)].join('\n')
    const decision = await gateFor({}).gate(exec('write', { file_path: indexPath, content }))
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /caps each line at 40 tokens/)
    assert.match(decision.reason, /2: 74 tok — - \[b\]\(b\.md\)/)
    assert.match(decision.reason, /write again/)
  })

  it('judges an edit by the text it would leave behind', async () => {
    const decision = await gateFor({}).gate(exec('edit', {
      file_path: indexPath,
      old_string: '- [a](a.md) — hook',
      new_string: '- [a](a.md) — ' + 'y'.repeat(50),
    }))
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /1: 64 tok/)
  })

  it('counts the cap in tokens, not in length of the shortest kind of line', async () => {
    const at = '- [a](a.md) — ' + 'z'.repeat(40 - '- [a](a.md) — '.length)
    assert.equal((await gateFor({}).gate(exec('write', { file_path: indexPath, content: at }))), undefined)
    const over = await gateFor({}).gate(exec('write', { file_path: indexPath, content: at + 'z' }))
    assert.equal(over.kind, 'deny')
    assert.match(over.reason, /41 tok/)
  })

  it('never counts a blank line against the cap, however long it is', async () => {
    const content = ['# Index', '', ' '.repeat(400), '- [a](a.md) — hook'].join('\n')
    assert.equal(await gateFor({ lineTokenCap: 40 }).gate(exec('write', { file_path: indexPath, content })), undefined)
  })

  it('reports how many more lines it did not print', async () => {
    const content = Array.from({ length: 10 }, (_, i) => `- [n${i}](n${i}.md) — ${'x'.repeat(50)}`).join('\n')
    const reason = (await gateFor({}).gate(exec('write', { file_path: indexPath, content }))).reason
    assert.match(reason, /10 lines over it/)
    assert.match(reason, /…and 2 more/)
  })
})

describe('the total token cap', () => {
  it('refuses a write that grows an index past the cap', async () => {
    const content = shortIndex() + '- [c](c.md) — added\n'
    const decision = await gateFor({ totalTokenCap: 50 }).gate(exec('write', { file_path: indexPath, content }))
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /55 tokens, over the 50-token total cap/)
    assert.match(decision.reason, /the file holds 36 now/)
    assert.match(decision.reason, /shrinks the index passes/)
  })

  it('allows a shrinking rewrite, so compaction can proceed step by step', async () => {
    assert.equal(
      await gateFor({ totalTokenCap: 50 }).gate(exec('write', { file_path: indexPath, content: '- [a](a.md) — hook\n' })),
      undefined,
    )
  })
})

describe('what the token gate ignores', () => {
  it('never refuses another file', async () => {
    const other = join(sandbox, 'other.md')
    assert.equal(
      await gateFor({}).gate(exec('write', { file_path: other, content: 'x'.repeat(400) })),
      undefined,
    )
  })

  it('never refuses a read', async () => {
    assert.equal(await gateFor({}).gate(exec('read', { file_path: indexPath })), undefined)
  })

  it('never refuses a same-named index in another project', async () => {
    const elsewhere = join(sandbox, 'elsewhere', 'MEMORY.md')
    assert.equal(
      await gateFor({}).gate(exec('write', { file_path: elsewhere, content: 'x'.repeat(400) })),
      undefined,
    )
  })

  it('leaves an edit it cannot reconstruct to the size guard', async () => {
    assert.equal(
      await gateFor({}).gate(exec('edit', { file_path: indexPath, new_string: 'x'.repeat(400) })),
      undefined,
    )
  })

  it('judges an insert by the text it would leave behind', async () => {
    const decision = await gateFor({}).gate(exec('insert', {
      file_path: indexPath, insert_line: 1, new_str: 'x'.repeat(400),
    }))
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /caps each line at 40 tokens/)
  })

  it('does nothing at all when both token caps are off', async () => {
    let called = false
    const count = () => {
      called = true
      return Promise.reject(new Error('counter must not run'))
    }
    const { gate } = gateFor({ lineTokenCap: 0, totalTokenCap: 0 }, count)
    assert.equal(
      await gate(exec('write', { file_path: indexPath, content: 'x'.repeat(400) })),
      undefined,
    )
    assert.equal(called, false)
  })
})

describe('the caps a deployment can enforce', () => {
  before(() => writeFileSync(tokenizerFile, '{}'))

  it('keeps both caps when the interpreter and the tokenizer file are there', () => {
    assert.deepEqual(
      effectiveTokenLimits(resolveConfig({ tokenizerPython: process.execPath, tokenizerFile })),
      { lineTokenCap: 40, totalTokenCap: 3000, reason: undefined },
    )
  })

  it('turns both caps off and names the missing interpreter', () => {
    const limits = effectiveTokenLimits(resolveConfig({
      tokenizerPython: join(sandbox, 'no-such-python.exe'),
      tokenizerFile,
    }))
    assert.equal(limits.lineTokenCap, 0)
    assert.equal(limits.totalTokenCap, 0)
    assert.match(limits.reason, /tokenizer interpreter not found/)
  })

  it('turns both caps off when no tokenizer is configured at all', () => {
    const limits = effectiveTokenLimits(resolveConfig({}))
    assert.deepEqual([limits.lineTokenCap, limits.totalTokenCap], [0, 0])
    assert.match(limits.reason, /no tokenizer interpreter is configured/)
  })

  it('treats caps switched off on purpose as off, without warning about the tokenizer', () => {
    assert.deepEqual(
      effectiveTokenLimits(resolveConfig({ lineTokenCap: 0, totalTokenCap: 0 })),
      { lineTokenCap: 0, totalTokenCap: 0, reason: undefined },
    )
  })
})

describe('proving the tokenizer with one real count', () => {
  const limits = () => ({ lineTokenCap: 40, totalTokenCap: 3000, reason: undefined })

  it('keeps both caps when the count succeeds', async () => {
    const budget = limits()
    const gate = { lineTokenCap: 40, totalTokenCap: 3000 }
    await verifyTokenizer(resolveConfig({}), budget, gate, async () => [{ counts: [1], total: 1 }])
    assert.deepEqual(budget, { lineTokenCap: 40, totalTokenCap: 3000, reason: undefined })
    assert.deepEqual(gate, { lineTokenCap: 40, totalTokenCap: 3000 })
  })

  it('drops both caps, and the gate, when the count fails', async () => {
    const budget = limits()
    const gate = { lineTokenCap: 40, totalTokenCap: 3000 }
    await verifyTokenizer(resolveConfig({}), budget, gate, async () => {
      throw new Error('tokenizers unavailable: no module named tokenizers')
    })
    assert.equal(budget.lineTokenCap, 0)
    assert.equal(budget.totalTokenCap, 0)
    assert.match(budget.reason, /tokenizers unavailable/)
    assert.deepEqual(gate, { lineTokenCap: 0, totalTokenCap: 0 })
  })
})

describe('a gate whose tokenizer is unavailable', () => {
  it('fails open and reports the missing interpreter once', async () => {
    const warnings = []
    const config = resolveConfig({
      tokenizerPython: join(sandbox, 'no-such-python.exe'),
      tokenizerFile: tokenizerFile,
    })
    const gate = createTokenGate(config, { workingDirectory: undefined }, (reason) => warnings.push(reason))
    const decision = await gate(exec('write', { file_path: indexPath, content: 'x'.repeat(400) }))
    assert.equal(decision, undefined)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /tokenizer interpreter not found/)
  })

  it('fails open when the counter itself fails', async () => {
    const warnings = []
    const gate = createTokenGate(resolveConfig({}), { workingDirectory: undefined }, (reason) => warnings.push(reason), {
      count: () => Promise.reject(new Error('helper exploded')),
    })
    assert.equal(await gate(exec('write', { file_path: indexPath, content: 'x'.repeat(400) })), undefined)
    assert.deepEqual(warnings, ['helper exploded'])
  })

  it('treats an aborted call as cancelled, not as a skipped check', async () => {
    const controller = new AbortController()
    controller.abort()
    const warnings = []
    const gate = createTokenGate(resolveConfig({}), { workingDirectory: undefined }, (reason) => warnings.push(reason), {
      count: () => Promise.reject(new Error('aborted')),
    })
    const decision = await gate(exec('write', { file_path: indexPath, content: 'x'.repeat(400) }, { signal: controller.signal }))
    assert.equal(decision, undefined)
    assert.deepEqual(warnings, [])
  })
})
