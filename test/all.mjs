/**
 * Single-process test entry.
 *
 * `node --test` isolates each file in a child process, which a confined host may refuse
 * to spawn. Importing the files here runs the same tests in one process, where node:test
 * reports and sets the exit status the same way.
 */

import './rules.test.mjs'
import './store.test.mjs'
import './guard.test.mjs'
import './token-gate.test.mjs'
import './plugin.test.mjs'
import './cordis.test.mjs'
