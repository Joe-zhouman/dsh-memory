/**
 * Where a project's memory store is, and how two spellings of one path are compared.
 *
 * One store per session workspace, at `<workdir>/.agents/memory` by default: each
 * directory dsh opens a session in owns its store, which is what a deployment directory
 * beside a checkout (`.local-deploy` under the repo root) expects. `anchor: 'project'`
 * keeps the older per-checkout placement: the nearest ancestor of the session directory
 * holding `.git` — the same marker dsh's own workspace-instruction loader uses — so a
 * session opened in a subdirectory shares the checkout's single store.
 *
 * `.agents/` is already a convention root in dsh (it is scanned for project skills at
 * `<project>/.agents/skills`); memory joins it rather than inventing a new top-level
 * directory. Nothing else in dsh scans `.agents/memory`, which is why this module
 * resolves it explicitly.
 *
 * @module dsh-memory/store
 */

import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

/**
 * @typedef {object} LocatedStore
 * @property {string} root - anchor directory the store belongs to: the session working
 *   directory by default, or the `.git` ancestor with `anchor: 'project'`.
 * @property {string} dir - absolute store directory.
 * @property {string} index - absolute index file path.
 * @property {string} key - identity of {@link LocatedStore.index}, from {@link pathKey}.
 */

/**
 * Resolve the nearest ancestor of `cwd` that holds a `.git` entry.
 *
 * `.git` is accepted as a directory (an ordinary checkout) or a file (a worktree or a
 * submodule, where git writes a pointer file), because both are the same project.
 *
 * @param {string} cwd - directory to start from.
 * @returns {string | undefined} absolute project root, or undefined outside any checkout.
 */
export function projectRootOf(cwd) {
  let dir = resolve(cwd)
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/**
 * Locate the store for one session directory.
 *
 * A relative `dir` resolves against the configured anchor: the session directory itself
 * (`anchor: 'workdir'`, the default — the store is wherever the session works, and no
 * `.git` anywhere is required), or the nearest `.git` ancestor (`anchor: 'project'`,
 * which is undefined outside any checkout). An absolute `dir` is honoured anywhere, so
 * a deployment can point every session at one shared vault on purpose.
 *
 * @param {string | undefined} cwd - session working directory, absolute.
 * @param {{ dir: string, indexName: string, anchor?: 'workdir' | 'project' }} config -
 *   resolved configuration; a missing `anchor` means the default `'workdir'`.
 * @returns {LocatedStore | undefined} the store, or undefined when it cannot be placed.
 */
export function locate(cwd, config) {
  if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd)) return undefined
  const absolute = isAbsolute(config.dir)
  const root = absolute || config.anchor !== 'project' ? resolve(cwd) : projectRootOf(cwd)
  if (root === undefined) return undefined
  const dir = absolute ? resolve(config.dir) : resolve(root, config.dir)
  const index = join(dir, config.indexName)
  return { root, dir, index, key: pathKey(index) }
}

/**
 * A comparable identity for a path, cheap enough to call on every gated tool call.
 *
 * Two spellings of one file must compare equal: a session in `L:\repo\pkg` naming
 * `../.agents/memory/MEMORY.md` and one in `L:\repo` naming `.agents/memory/MEMORY.md`
 * are the same index. `realpath` resolves symlinks and `..`, but it throws for a path
 * with no file behind it yet — and a plain `resolve` fallback is not interchangeable,
 * because then a file created later would change identity and the guard would silently
 * stop guarding its own index. So resolve the deepest ancestor that exists and re-attach
 * the missing tail: the same file keys identically whether or not it exists yet.
 *
 * Case is folded on Windows only: folding it elsewhere would make an unrelated
 * `memory.md` collide with the pinned index.
 *
 * @param {string} path - path to key; resolved against the process directory if relative.
 * @returns {string} comparable identity.
 */
export function pathKey(path) {
  let head = resolve(path)
  const tail = []
  for (;;) {
    let real
    try {
      real = realpathSync(head)
    } catch {
      const parent = dirname(head)
      if (parent === head) break
      tail.unshift(basename(head))
      head = parent
      continue
    }
    head = real
    break
  }
  const out = tail.length === 0 ? head : join(head, ...tail)
  return process.platform === 'win32' ? out.toLowerCase() : out
}
