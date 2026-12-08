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
import { digestOf, memoryMessage, publishBlock, visibleMemoryBlocks } from './src/inject.js'
import { createGuard, cwdOf } from './src/guard.js'
import { createTokenGate } from './src/token-gate.js'
import { effectiveTokenLimits, verifyTokenizer } from './src/tokenizer.js'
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
 * @param {{ count?: import('./src/tokenizer.js').TokenCounter }} [deps] - tokenizer
 *   counter override, for tests that must not start a process.
 * @returns {void}
 */
export function apply(ctx, config, deps = {}) {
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

  // The token caps are only worth advertising when this deployment can measure them. A
  // path that exists is not enough: a Python without `tokenizers` or a tokenizer file that
  // will not load passes an existence check and then fails every count, leaving the model
  // with limits nothing applies. One real count decides, and the answer is cached for the
  // process.
  const limits = effectiveTokenLimits(resolved)
  const gateConfig = { ...resolved }
  const tokenGate = createTokenGate(gateConfig, services, tokenWarnings(ctx), deps)
  const verified = limits.lineTokenCap > 0 || limits.totalTokenCap > 0
    ? verifyTokenizer(resolved, limits, gateConfig, deps.count).then(() => reportLimits(ctx, resolved, limits))
    : Promise.resolve(reportLimits(ctx, resolved, limits))
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision?.kind !== 'allow') return decision
    const denial = await tokenGate(exec)
    return denial ?? decision
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    // Only a step that actually runs can carry the block. A rejected decision owns no
    // turn, and a first step that claimed nothing ends the turn without a request — but a
    // later step with nothing claimed is a tool continuation, which does issue one, so the
    // block has to be refreshed there too.
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
    if (payload?.step === 1 && decision.messages.length === 0) return decision
    if (payload?.signal?.aborted === true) return decision
    try {
      await untilSettled(verified, payload?.signal)
      // The wait ends on either event, so the signal decides again before anything is
      // written: a cancelled step opens no turn and must leave no memory event behind.
      if (payload?.signal?.aborted === true) return decision
      publishMemory(payload.agent, resolved, services, limits, { turn: payload.turn, step: payload.step })
    } catch (error) {
      reportOnce(ctx, error)
    }
    return decision
  })
}

/**
 * Await the process-wide tokenizer proof, but stop waiting when this step is cancelled.
 *
 * The proof is shared by every session, so a cancelled step must not abort it — the next
 * step would only wait again. It must also not keep the turn open: a cancellation that has
 * to wait for a slow interpreter is not a cancellation, and the publish that follows would
 * land in a turn that never opens.
 *
 * @param {Promise<unknown>} promise - shared work.
 * @param {AbortSignal | undefined} signal - this step's cancellation signal.
 * @returns {Promise<void>} resolves when the work settles or the step is cancelled.
 */
function untilSettled(promise, signal) {
  if (signal === undefined) return promise.then(() => undefined)
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const settle = () => {
      signal.removeEventListener('abort', settle)
      resolve()
    }
    signal.addEventListener('abort', settle, { once: true })
    promise.then(settle, settle)
  })
}

/**
 * Put the current block in front of this session's model, or leave the session alone when
 * it already holds exactly that block.
 *
 * The block is committed here rather than returned in the step's messages because only a
 * commit made here can choose a surface operation: the loop appends every returned
 * message, which would leave the previous block in derived history.
 *
 * @param {object} agent - dsh Agent entering the step.
 * @param {import('./src/config.js').ResolvedConfig} config - resolved configuration.
 * @param {{ workingDirectory: object | undefined }} services - optional live services.
 * @param {{ lineTokenCap: number, totalTokenCap: number }} limits - enforced token caps.
 * @param {{ turn: number, step: number }} position - the step this commit belongs to.
 * @returns {void}
 */
function publishMemory(agent, config, services, limits, position) {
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
  // Exactly one block, already this one: nothing to do, and no log read. More than one is
  // a session from before the replacement policy; the extra blocks still have to go even
  // when the newest is already current.
  const visible = visibleMemoryBlocks(session)
  if (visible.length === 1 && visible[0] === digest) return
  const message = memoryMessage(text, { indexPath: store.index, digest, revision: RULES_REVISION })
  publishBlock(session, message, position)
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
