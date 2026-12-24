import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import logger from './logger'

const fsPromises = fs.promises

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024 * 1024 // 4 GB
const UTIMES_THROTTLE_MS = 60 * 1000 // 60s
const MAX_KEY_LENGTH = 1024
const SAFE_SEGMENT_REGEX = /^[a-zA-Z0-9._-]+$/

const NAMESPACES = {
  DB_STATES: 'db-states',
  FILES: 'files',
}

const VALID_NAMESPACES = new Set([NAMESPACES.DB_STATES, NAMESPACES.FILES])

let initializedDir = null
let initPromise = null
let evictPromise = null
let totalBytes = 0
const lruIndex = new Map() // filePath -> { size, lastUtimesMs }

const getCacheDir = () => {
  const dir = process.env.USERBASE_DISK_CACHE_DIR
  if (!dir || typeof dir !== 'string' || !dir.trim()) return null
  return path.resolve(dir.trim())
}

const isDisabled = () => {
  if (process.env.USERBASE_DISABLE_DISK_CACHE === '1') return true
  return !getCacheDir()
}

const getMaxBytes = () => {
  if (process.env.USERBASE_DISK_CACHE_MAX_BYTES !== undefined) {
    const parsed = Number(process.env.USERBASE_DISK_CACHE_MAX_BYTES)
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return DEFAULT_MAX_BYTES
}

const validateNamespaceAndKey = (namespace, key) => {
  if (!VALID_NAMESPACES.has(namespace)) {
    throw new Error(`Invalid disk cache namespace: ${namespace}`)
  }
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) {
    throw new Error('Invalid disk cache key')
  }
  if (key.indexOf('\0') !== -1 || key.indexOf('\\') !== -1 || key.indexOf('..') !== -1) {
    throw new Error('Disk cache key contains forbidden characters')
  }
  if (key.charAt(0) === '/' || key.charAt(key.length - 1) === '/') {
    throw new Error('Disk cache key must not start or end with slash')
  }

  const segments = key.split('/')
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (!seg || seg === '.' || seg === '..' || seg.charAt(0) === '.' || !SAFE_SEGMENT_REGEX.test(seg)) {
      throw new Error(`Invalid disk cache key segment: ${seg}`)
    }
  }
}

const resolveCachePath = (namespace, key) => {
  validateNamespaceAndKey(namespace, key)
  const baseDir = getCacheDir()
  if (!baseDir) return null

  const hash = crypto.createHash('sha256').update(namespace + '\0' + key).digest('hex')
  const shard = hash.slice(0, 2)
  const resolved = path.resolve(baseDir, namespace, shard, hash + '.bin')

  // Defense-in-depth containment check
  if (resolved.indexOf(baseDir + path.sep) !== 0) {
    throw new Error('Resolved disk cache path escaped base directory')
  }

  return resolved
}

const resetState = () => {
  initializedDir = null
  initPromise = null
  evictPromise = null
  totalBytes = 0
  lruIndex.clear()
}

const scanDir = async (dir, depth, entries) => {
  if (depth > 3) return
  let names
  try {
    names = await fsPromises.readdir(dir)
  } catch (err) {
    if (err && err.code === 'ENOENT') return
    throw err
  }

  for (let i = 0; i < names.length; i++) {
    const name = names[i]
    const fullPath = path.join(dir, name)
    let stat
    try {
      stat = await fsPromises.stat(fullPath)
    } catch (err) {
      continue
    }

    if (stat.isDirectory()) {
      await scanDir(fullPath, depth + 1, entries)
    } else if (stat.isFile()) {
      if (name.indexOf('.tmp-') !== -1) {
        // Clean up any leftover temp files from prior crashes
        await fsPromises.unlink(fullPath).catch(() => {})
      } else if (name.slice(-4) === '.bin') {
        entries.push({
          filePath: fullPath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        })
      }
    }
  }
}

const evictToBudget = async (protectedFilePath) => {
  if (evictPromise) {
    await evictPromise
  }

  const runEviction = async () => {
    const maxBytes = getMaxBytes()
    while (totalBytes > maxBytes && lruIndex.size > 0) {
      let victimPath = null
      let victimEntry = null
      for (const [candidatePath, candidateEntry] of lruIndex.entries()) {
        if (candidatePath === protectedFilePath) continue
        victimPath = candidatePath
        victimEntry = candidateEntry
        break
      }

      if (!victimPath) break

      lruIndex.delete(victimPath)
      totalBytes = Math.max(0, totalBytes - victimEntry.size)

      try {
        await fsPromises.unlink(victimPath)
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          logger.child({ err, filePath: victimPath }).warn('Failed to unlink evicted disk cache file')
        }
      }
    }
  }

  evictPromise = runEviction()
  try {
    await evictPromise
  } finally {
    evictPromise = null
  }
}

const ensureInitialized = async (baseDir) => {
  if (initializedDir === baseDir) return

  if (initPromise && initializedDir === null) {
    await initPromise
    if (initializedDir === baseDir) return
  }

  const runInit = async () => {
    lruIndex.clear()
    totalBytes = 0

    await fsPromises.mkdir(baseDir, { recursive: true })

    const entries = []
    await scanDir(baseDir, 0, entries)

    // Oldest mtime first -> front of Map is least recently used
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]
      lruIndex.set(e.filePath, { size: e.size, lastUtimesMs: e.mtimeMs })
      totalBytes += e.size
    }

    initializedDir = baseDir

    if (totalBytes > getMaxBytes()) {
      await evictToBudget(null)
    }
  }

  initPromise = runInit()
  try {
    await initPromise
  } finally {
    initPromise = null
  }
}

const get = async (namespace, key) => {
  if (isDisabled()) return null

  const baseDir = getCacheDir()
  let filePath
  try {
    filePath = resolveCachePath(namespace, key)
    if (!filePath) return null

    await ensureInitialized(baseDir)

    const buf = await fsPromises.readFile(filePath)
    const now = Date.now()
    const existing = lruIndex.get(filePath)

    if (existing) {
      lruIndex.delete(filePath)
      if (now - existing.lastUtimesMs >= UTIMES_THROTTLE_MS) {
        existing.lastUtimesMs = now
        const nowDate = new Date(now)
        fsPromises.utimes(filePath, nowDate, nowDate).catch(() => {})
      }
      lruIndex.set(filePath, existing)
    } else {
      lruIndex.set(filePath, { size: buf.length, lastUtimesMs: now })
      totalBytes += buf.length
    }

    return buf
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      if (filePath && lruIndex.has(filePath)) {
        const old = lruIndex.get(filePath)
        lruIndex.delete(filePath)
        totalBytes = Math.max(0, totalBytes - old.size)
      }
      return null
    }

    logger.child({ err, namespace, key }).warn('Disk cache read failed; falling back to S3')
    return null
  }
}

const put = async (namespace, key, data) => {
  if (isDisabled()) return false

  const baseDir = getCacheDir()
  let tmpPath = null
  try {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const maxBytes = getMaxBytes()
    if (buf.length > maxBytes) return false

    const filePath = resolveCachePath(namespace, key)
    if (!filePath) return false

    await ensureInitialized(baseDir)

    const parentDir = path.dirname(filePath)
    await fsPromises.mkdir(parentDir, { recursive: true })

    tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    await fsPromises.writeFile(tmpPath, buf)
    await fsPromises.rename(tmpPath, filePath)
    tmpPath = null

    const existing = lruIndex.get(filePath)
    if (existing) {
      totalBytes = Math.max(0, totalBytes - existing.size)
      lruIndex.delete(filePath)
    }

    lruIndex.set(filePath, { size: buf.length, lastUtimesMs: Date.now() })
    totalBytes += buf.length

    if (totalBytes > maxBytes) {
      await evictToBudget(filePath)
    }

    return true
  } catch (err) {
    if (tmpPath) {
      await fsPromises.unlink(tmpPath).catch(() => {})
    }
    logger.child({ err, namespace, key }).warn('Disk cache write failed; continuing without caching')
    return false
  }
}

const del = async (namespace, key) => {
  if (isDisabled()) return false

  const baseDir = getCacheDir()
  try {
    const filePath = resolveCachePath(namespace, key)
    if (!filePath) return false

    await ensureInitialized(baseDir)

    const existing = lruIndex.get(filePath)
    if (existing) {
      lruIndex.delete(filePath)
      totalBytes = Math.max(0, totalBytes - existing.size)
    }

    try {
      await fsPromises.unlink(filePath)
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err
    }

    return true
  } catch (err) {
    logger.child({ err, namespace, key }).warn('Disk cache delete failed')
    return false
  }
}

const getStats = () => ({
  enabled: !isDisabled(),
  cacheDir: getCacheDir(),
  maxBytes: getMaxBytes(),
  totalBytes,
  entries: lruIndex.size,
})

export default {
  NAMESPACES,
  DEFAULT_MAX_BYTES,
  isDisabled,
  getCacheDir,
  getMaxBytes,
  validateNamespaceAndKey,
  resolveCachePath,
  get,
  put,
  del,
  resetState,
  getStats,
}
