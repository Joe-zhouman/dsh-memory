/**
 * dsh-memory — per-project, file-based long-term memory for DeepSeek Harness.
 *
 * One store per session workspace, at `<workdir>/.agents/memory` by default (or the
 * checkout root with `anchor: 'project'`): a `MEMORY.md` index of
 * pointer lines and one small markdown file per fact beside it. The plugin does the
 * three things an `AGENTS.md` block cannot:
 *
 *   1. It knows where the store is. The path is resolved per session from the session
 *      working directory (`anchor: 'project'` resolves it from the nearest `.git`
 *      ancestor instead), so a checkout moves or is cloned elsewhere without touching
 *      configuration.
 *   2. It puts the index in front of the model. The block is a durable user message,
 *      committed again only when its own content changes, and then as a surface
 *      replacement of the previous block: the log keeps every version, the request
 *      derives one. Not a runtime context, which dsh re-sends whole on every unrelated
 *      runtime change.
 *   3. It enforces the index cap. `ctx.tools.guard()` denies a write that would grow the
 *      index past its line and byte caps, monotonically, while a shrinking write always
 *      passes. A second gate on `tools/pre-execute` measures every candidate index with
 *      the shared GLM tokenizer and refuses a write that would leave any line over the
 *      per-line token cap, which needs a process and so cannot live on the sync guard.
 *
 * Configuration, and the decision table of the guard, are in README.md.
 *
 * @module dsh-memory
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveConfig } from './src/config.js'
import { locate } from './src/store.js'
import { RULES_REVISION, memoryBlock } from './src/rules.js'
import { digestOf, memoryMessage, visibleMemoryDigest, appendMemoryBlock } from './src/inject.js'
import { createGuard, cwdOf } from './src/guard.js'
import { createTokenGate } from './src/token-gate.js'
import { effectiveTokenLimits } from './src/tokenizer.js'
import { readIndex } from './src/index-file.js'

/** Bundle id, as the profile's cordis row names it. */
export const name = 'memory'

/**
 * `tools` carries the guard and is the only hard dependency, so the cap mounts even on
 * a profile without a filesystem-driven working directory. `workingDirectory` is
 * probed reactively below: it can activate after this plugin and must never make the
 * plugin wait.
 */
export const inject = ['tools']

/** Written into a new store so the notes stay out of version control by construction. */
const IGNORE_FILE = [
  '# Machine-local memory for dsh-memory. Not versioned: the notes carry machine-local',
  '# detail and are not part of the project. Delete this file to commit the store.',
  '*',
  '',
].join('\n')

/**
 * Mount the plugin.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {unknown} config - row config from cordis.yml; see README.md.
 * @returns {void}
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  if (!resolved.enabled) return

  // The working-directory service is optional and may mount after this plugin; a bare
  // read here would throw for an undeclared service, so it is picked up reactively and
  // never blocks the cap.
  const services = { workingDirectory: undefined }
  ctx.inject(['workingDirectory'], (inner) => {
    inner.effect(() => {
      const service = inner.workingDirectory
      services.workingDirectory = service
      return () => {
        if (services.workingDirectory === service) services.workingDirectory = undefined
      }
    })
  })

  ctx.tools.guard(createGuard(resolved, services))

  // The token caps are only worth advertising when this deployment can measure them. The
  // decision is made once, at mount: a missing interpreter turns both caps off for the
  // gate and for the rules text, and is reported here rather than on every write.
  const limits = effectiveTokenLimits(resolved)
  reportLimits(ctx, resolved, limits)

  // The line token cap needs a tokenizer process, which the synchronous guard API cannot
  // await without freezing the host. It runs on the pre-execute waterfall instead, after
  // every other policy has allowed the call, and denies by its own full-content check.
  const tokenGate = createTokenGate(
    { ...resolved, lineTokenCap: limits.lineTokenCap, totalTokenCap: limits.totalTokenCap },
    services,
    tokenWarnings(ctx),
  )
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision?.kind !== 'allow') return decision
    const denial = await tokenGate(exec)
    return denial ?? decision
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    // Only a step that actually runs can carry the block; a rejected one owns no turn,
    // and a step that claimed nothing would leave a stray event inside a turn that ends
    // without a request.
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
    if (decision.messages.length === 0) return decision
    if (payload?.signal?.aborted === true) return decision
    try {
      publishMemory(payload.agent, resolved, services, limits)
    } catch (error) {
      reportOnce(ctx, error)
    }
    return decision
  })
}

/**
 * Put the current block in front of this session's model, or leave the session alone when
 * it already holds exactly that block.
 *
 * The block is appended here rather than returned in the step's messages because only a
 * commit made here can choose a surface operation: the loop appends every returned
 * message, which would leave the previous block in derived history.
 *
 * @param {object} agent - dsh Agent entering the step.
 * @param {import('./src/config.js').ResolvedConfig} config - resolved configuration.
 * @param {{ workingDirectory: object | undefined }} services - optional live services.
 * @param {{ lineTokenCap: number, totalTokenCap: number }} limits - enforced token caps.
 * @returns {void}
 */
function publishMemory(agent, config, services, limits) {
  const session = agent?.session
  if (session === undefined || session === null) return
  // A subagent works for one task in one scope; the parent's memory is not its context.
  if (config.injectSubagents !== true && session.header?.origin === 'subagent') return
  const cwd = cwdOf(session, services)
  if (cwd === undefined) return
  const store = locate(cwd, config)
  if (store === undefined) return
  ensureStore(store, config)
  const index = readIndex(store.index, config.maxIndexBytes)
  const text = memoryBlock({ store, config, index, limits })
  const digest = digestOf(text)
  if (visibleMemoryDigest(session) === digest) return
  appendMemoryBlock(session, memoryMessage(text, { indexPath: store.index, digest, revision: RULES_REVISION }))
}

/**
 * Report the caps this deployment enforces, once, at mount.
 *
 * The rules in the block render from the same numbers, so an operator reading the log and
 * a model reading the block cannot disagree about which limits are live.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {import('./src/config.js').ResolvedConfig} config - resolved configuration.
 * @param {{ lineTokenCap: number, totalTokenCap: number, reason: string | undefined }} limits -
 *   enforced token caps.
 * @returns {void}
 */
function reportLimits(ctx, config, limits) {
  const caps = [`${config.maxLines} lines`, `${config.maxBytes} bytes`]
  if (limits.totalTokenCap > 0) caps.push(`${limits.totalTokenCap} tokens overall`)
  if (limits.lineTokenCap > 0) caps.push(`${limits.lineTokenCap} tokens per line`)
  ctx.logger?.info?.('memory: index caps %s', caps.join(' / '))
  if (limits.reason !== undefined) ctx.logger?.warn?.('memory: token caps off: %s', limits.reason)
}

/**
 * Create the store directory and its self-ignoring `.gitignore`.
 *
 * Failure is not fatal and not silent: a read-only checkout still gets memory when the
 * store is already there, and the caller reports the error once instead of on every
 * step it would otherwise repeat.
 *
 * @param {{ dir: string }} store - located store.
 * @param {import('./src/config.js').ResolvedConfig} config - resolved configuration.
 * @returns {void}
 */
function ensureStore(store, config) {
  if (config.createStore !== true) return
  mkdirSync(store.dir, { recursive: true })
  if (config.gitignore !== true) return
  const ignore = join(store.dir, '.gitignore')
  if (existsSync(ignore)) return
  try {
    writeFileSync(ignore, IGNORE_FILE, { flag: 'wx' })
  } catch (error) {
    // Another writer created it between the check and the write; that is the goal state.
    if (error?.code !== 'EEXIST') throw error
  }
}

/** Report each distinct failure once per process, so a broken store cannot spam a turn. */
const reported = new Set()

/**
 * A warning sink for skipped token checks: one line per distinct reason per process, so
 * a missing tokenizer is reported once instead of on every index write.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @returns {(reason: string) => void} warn.
 */
function tokenWarnings(ctx) {
  const skipped = new Set()
  return (reason) => {
    if (skipped.has(reason)) return
    skipped.add(reason)
    ctx.logger?.warn?.('memory: token check skipped: %s', reason)
  }
}

/** @param {import('@deepseek-ai/cordis').Context} ctx - plugin context. @param {unknown} error - failure. */
function reportOnce(ctx, error) {
  const message = error instanceof Error ? error.message : String(error)
  if (reported.has(message)) return
  reported.add(message)
  ctx.logger?.warn?.('memory: %s', message)
}
