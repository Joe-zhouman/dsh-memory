import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { locate, pathKey, projectRootOf } from '../src/store.js'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-memory-store-'))
after(() => rmSync(sandbox, { recursive: true, force: true }))

/** A checkout with a `.git` directory and the given nested directories. */
function checkout(name, ...nested) {
  const root = join(sandbox, name)
  mkdirSync(join(root, '.git'), { recursive: true })
  let deepest = root
  for (const part of nested) {
    deepest = join(deepest, part)
    mkdirSync(deepest, { recursive: true })
  }
  return { root, deepest }
}

describe('projectRootOf', () => {
  it('finds the nearest checkout from a nested directory', () => {
    const { root, deepest } = checkout('nested', 'packages', 'app')
    assert.equal(projectRootOf(deepest), resolve(root))
  })

  it('accepts a .git file, as a worktree has', () => {
    const root = join(sandbox, 'worktree')
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, '.git'), 'gitdir: ../main/.git/worktrees/wt\n')
    assert.equal(projectRootOf(join(root, 'src')), resolve(root))
  })

  it('returns undefined outside any checkout', () => {
    // The sandbox sits directly under the OS temp directory, whose ancestors carry no
    // `.git`; a checkout appearing above it is a real fact worth failing on.
    const loose = join(sandbox, 'loose')
    mkdirSync(loose, { recursive: true })
    assert.equal(projectRootOf(loose), undefined)
  })
})

describe('locate', () => {
  const config = { dir: '.agents/memory', indexName: 'MEMORY.md' }

  it('places the store at the session directory, not a .git ancestor', () => {
    const { root, deepest } = checkout('placed', 'packages', 'app')
    const store = locate(deepest, config)
    assert.equal(store.root, resolve(deepest))
    assert.equal(store.dir, join(resolve(deepest), '.agents', 'memory'))
    assert.equal(store.index, join(resolve(deepest), '.agents', 'memory', 'MEMORY.md'))
    assert.notEqual(store.root, resolve(root))
  })

  it('anchors at the project root with anchor: project', () => {
    const { root, deepest } = checkout('anchored', 'packages', 'app')
    const store = locate(deepest, { ...config, anchor: 'project' })
    assert.equal(store.root, resolve(root))
    assert.equal(store.dir, join(resolve(root), '.agents', 'memory'))
  })

  it('honours an absolute directory outside any checkout', () => {
    const vault = join(sandbox, 'vault')
    const store = locate(join(sandbox, 'loose2'), { dir: vault, indexName: 'INDEX.md' })
    assert.equal(store?.dir, resolve(vault))
    assert.equal(store?.index, join(resolve(vault), 'INDEX.md'))
  })

  it('places a relative store in a plain directory, but not with anchor: project', () => {
    const loose = join(sandbox, 'no-checkout')
    mkdirSync(loose, { recursive: true })
    if (projectRootOf(loose) === undefined) {
      const store = locate(loose, config)
      assert.equal(store.dir, join(resolve(loose), '.agents', 'memory'))
      assert.equal(locate(loose, { ...config, anchor: 'project' }), undefined)
    }
  })

  it('rejects a relative session directory', () => {
    assert.equal(locate('relative/path', config), undefined)
    assert.equal(locate(undefined, config), undefined)
  })
})

describe('pathKey', () => {
  it('keys two spellings of one file identically', () => {
    const { root, deepest } = checkout('spellings', 'packages', 'app')
    mkdirSync(join(root, '.agents', 'memory'), { recursive: true })
    writeFileSync(join(root, '.agents', 'memory', 'MEMORY.md'), '- a\n')
    const fromRoot = pathKey(join(root, '.agents', 'memory', 'MEMORY.md'))
    const fromDeep = pathKey(join(deepest, '..', '..', '.agents', 'memory', 'MEMORY.md'))
    assert.equal(fromRoot, fromDeep)
  })

  it('keys a file that does not exist yet, and keeps the key after creation', () => {
    const { root } = checkout('future')
    const indexPath = join(root, '.agents', 'memory', 'MEMORY.md')
    const before = pathKey(indexPath)
    mkdirSync(join(root, '.agents', 'memory'), { recursive: true })
    writeFileSync(indexPath, '')
    assert.equal(pathKey(indexPath), before)
  })
})
