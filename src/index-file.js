/**
 * Read the index file, bounded.
 *
 * The index is read on two paths: once per step before building the memory message,
 * and once per gated write to measure the current file. Both must stay cheap and must
 * never follow a file into gigabytes — a guard that stalls the host's main thread is
 * worse than a missing check, so the read is capped and the on-disk size is taken from
 * the filesystem instead.
 *
 * @module dsh-memory/index-file
 */

import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'

/**
 * @typedef {object} IndexFile
 * @property {boolean} exists - whether a regular file answered at the path.
 * @property {string} text - UTF-8 content, at most `maxIndexBytes` when capped.
 * @property {number} bytes - size of the whole file on disk.
 * @property {number} lines - line count of {@link IndexFile.text}; see {@link countLines}.
 * @property {boolean} capped - the file is larger than the read ceiling.
 */

/** No index at that path. */
const ABSENT = Object.freeze({ exists: false, text: '', bytes: 0, lines: 0, capped: false })

/**
 * Read an index file without reading more than `maxIndexBytes` of it.
 * @param {string} indexPath - absolute index path.
 * @param {number} maxIndexBytes - ceiling on bytes read; the size comes from the filesystem.
 * @returns {IndexFile} the index, or {@link ABSENT} when there is no regular file there.
 */
export function readIndex(indexPath, maxIndexBytes) {
  let stats
  try {
    stats = statSync(indexPath)
  } catch (error) {
    if (isAbsent(error)) return ABSENT
    throw error
  }
  if (!stats.isFile()) return ABSENT
  const size = stats.size
  if (size > maxIndexBytes) {
    const text = readPrefix(indexPath, maxIndexBytes)
    return { exists: true, text, bytes: size, lines: countLines(text), capped: true }
  }
  const text = readFileSync(indexPath, 'utf8')
  return { exists: true, text, bytes: size, lines: countLines(text), capped: false }
}

/**
 * Count the lines of a text, ignoring a trailing newline.
 *
 * An index sitting exactly at the cap must stay writable, so a final newline is not
 * counted as an extra empty line.
 *
 * @param {string} text - text to count.
 * @returns {number} number of lines.
 */
export function countLines(text) {
  if (text === '') return 0
  const breaks = text.split('\n').length - 1
  return text.endsWith('\n') ? breaks : breaks + 1
}

/** Read at most `bytes` bytes from the start of a file, decoded as UTF-8. */
function readPrefix(indexPath, bytes) {
  const fd = openSync(indexPath, 'r')
  try {
    const buffer = Buffer.alloc(bytes)
    const read = readSync(fd, buffer, 0, bytes, 0)
    return buffer.subarray(0, read).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/** Only "nothing there" means absent; an unreadable index is a real error. */
function isAbsent(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
}
