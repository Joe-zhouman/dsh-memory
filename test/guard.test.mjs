import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { resolveConfig } from '../src/config.js'
import { createGuard } from '../src/guard.js'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-memory-guard-'))
after(() => rmSync(sandbox, { recursive: true, force: true }))

const config = resolveConfig({})
let cwd
let indexPath

before(() => {
  const root = join(sandbox, 'repo')
  cwd = join(root, 'packages', 'app')
  indexPath = join(cwd, '.agents', 'memory', 'MEMORY.md')
  mkdirSync(join(root, '.git'), { recursive: true })
  mkdirSync(join(cwd, '.agents', 'memory'), { recursive: true })
  writeFileSync(indexPath, indexOf(210))
})

/** An index body of `count` pointer lines. */
function indexOf(count) {
  return Array.from({ length: count }, (_, i) => `- [note ${i}](n${i}.md) — hook`).join('\n') + '\n'
}

/** One tool execution as dsh hands it to a guard. */
function exec(name, args, sessionCwd = cwd) {
  return { name, arguments: args, agent: { session: { header: { cwd: sessionCwd } } } }
}

/** A guard with no working-directory service, as on a profile without one. */
const guard = createGuard(config, { workingDirectory: undefined })

describe('the index cap', () => {
  it('allows a write that stays within the caps', () => {
    assert.equal(guard(exec('write', { file_path: indexPath, content: indexOf(40) })), undefined)
  })

  it('refuses a write that would grow an over-cap index', () => {
    const reason = guard(exec('write', { file_path: indexPath, content: indexOf(220) }))
    assert.match(reason, /over the memory index cap/)
    assert.match(reason, /220 lines > 200/)
  })

  it('allows a shrinking rewrite, so compaction can proceed step by step', () => {
    assert.equal(guard(exec('write', { file_path: indexPath, content: indexOf(205) })), undefined)
  })

  it('refuses a byte-cap breach even under the line cap', () => {
    const huge = '- [x](x.md) — ' + 'y'.repeat(30_000) + '\n'
    const reason = guard(exec('write', { file_path: indexPath, content: huge }))
    assert.match(reason, /bytes > 25600/)
  })

  it('judges an edit by its result', () => {
    const appended = guard(exec('edit', {
      file_path: indexPath,
      old_string: '- [note 209](n209.md) — hook\n',
      new_string: '- [note 209](n209.md) — hook\n' + indexOf(20),
    }))
    assert.match(appended, /over the memory index cap/)

    const removed = guard(exec('edit', {
      file_path: indexPath,
      old_string: indexOf(60),
      new_string: '',
    }))
    assert.equal(removed, undefined)
  })

  it('refuses an edit it cannot measure on an over-cap index and names the way out', () => {
    const reason = guard(exec('edit', { file_path: indexPath, new_string: 'x' }))
    assert.match(reason, /already over the memory index cap/)
    assert.match(reason, /shrinks the index always passes/)
  })

  it('judges str_replace_editor by its command', () => {
    assert.match(
      guard(exec('str_replace_editor', { command: 'create', path: indexPath, file_text: indexOf(230) })),
      /over the memory index cap/,
    )
    assert.equal(guard(exec('str_replace_editor', { command: 'view', path: indexPath })), undefined)
  })
})

describe('an insert into an index that fits', () => {
  let smallCwd
  let smallIndex

  before(() => {
    smallCwd = join(sandbox, 'small', 'app')
    smallIndex = join(smallCwd, '.agents', 'memory', 'MEMORY.md')
    mkdirSync(join(smallCwd, '.agents', 'memory'), { recursive: true })
  })

  /** Write `count` lines, as an index that currently fits the cap. */
  function seed(count) {
    writeFileSync(smallIndex, indexOf(count))
  }

  it('allows the line that brings the index exactly to the cap', () => {
    seed(199)
    assert.equal(
      guard(exec('insert', { file_path: smallIndex, insert_line: 0, new_str: '- [n](n.md) — hook' }, smallCwd)),
      undefined,
    )
  })

  it('refuses the insert that would leave one line over the cap', () => {
    seed(200)
    const reason = guard(exec('insert', { file_path: smallIndex, insert_line: 10, new_str: '- [n](n.md) — hook' }, smallCwd))
    assert.match(reason, /over the memory index cap/)
    assert.match(reason, /201 lines > 200/)
  })

  it('counts every line an insert adds, not just the first', () => {
    seed(200)
    const reason = guard(exec('insert', {
      file_path: smallIndex, insert_line: 200, new_str: '- [x](x.md) — hook\n- [y](y.md) — hook',
    }, smallCwd))
    assert.match(reason, /202 lines > 200/)
  })

  it('judges str_replace_editor insert the same way', () => {
    seed(200)
    const reason = guard(exec('str_replace_editor', {
      command: 'insert', path: smallIndex, insert_line: 0, new_str: '- [n](n.md) — hook',
    }, smallCwd))
    assert.match(reason, /over the memory index cap/)
  })

  it('treats an out-of-range insert line as a call the tool rejects, which changes nothing', () => {
    seed(200)
    assert.equal(
      guard(exec('insert', { file_path: smallIndex, insert_line: 999, new_str: 'x'.repeat(30_000) }, smallCwd)),
      undefined,
    )
  })
})

describe('what the guard ignores', () => {
  it('never refuses a read', () => {
    assert.equal(guard(exec('read', { file_path: indexPath })), undefined)
  })

  it('never refuses another file', () => {
    assert.equal(guard(exec('write', { file_path: join(sandbox, 'other.md'), content: 'x' })), undefined)
  })

  it('never refuses a same-named index in another project', () => {
    const elsewhere = join(sandbox, 'elsewhere', '.agents', 'memory', 'MEMORY.md')
    assert.equal(guard(exec('write', { file_path: elsewhere, content: indexOf(300) })), undefined)
  })

  it('never refuses a malformed execution', () => {
    assert.equal(guard(undefined), undefined)
    assert.equal(guard({ name: 'write' }), undefined)
    assert.equal(guard({ name: 'write', arguments: { file_path: indexPath } }), undefined)
  })

  it('resolves a relative path against the session directory', () => {
    const relative = exec('write', { file_path: '../app/.agents/memory/MEMORY.md', content: indexOf(240) })
    assert.match(guard(relative), /over the memory index cap/)
  })

  it('passes when the session directory is unknown', () => {
    assert.equal(guard({ name: 'write', arguments: { file_path: indexPath, content: indexOf(240) } }), undefined)
  })
})

describe('a guard whose inputs are broken', () => {
  it('fails open rather than breaking the tool call', () => {
    const throwing = createGuard(config, {
      get workingDirectory() {
        throw new Error('service exploded')
      },
    })
    assert.equal(throwing(exec('write', { file_path: indexPath, content: indexOf(240) })), undefined)
  })
})
