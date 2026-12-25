import fs from 'fs'
import path from 'path'
import logger from '../logger'
import selfHostedConfig from '../selfHostedConfig'

const EPHEMERAL_FS_TYPES = new Set([
  'tmpfs',
  'ramfs',
  'rootfs',
])

// Unescape octal escapes in /proc/mounts paths (e.g. \040 for space)
const unescapeMountPath = (raw) => {
  return raw.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))
}

const parseProcMounts = (content) => {
  const mounts = []
  const lines = content.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    if (parts.length < 3) continue
    mounts.push({
      device: parts[0],
      mountPoint: unescapeMountPath(parts[1]),
      fsType: parts[2],
    })
  }
  return mounts
}

const resolveExistingDir = (targetPath) => {
  let curr = path.resolve(targetPath)
  while (curr) {
    if (fs.existsSync(curr)) {
      try {
        return fs.realpathSync(curr)
      } catch {
        return curr
      }
    }
    const parent = path.dirname(curr)
    if (parent === curr) return curr
    curr = parent
  }
  return curr
}

const findMountForPath = (resolvedPath, mounts) => {
  let best = null
  for (let i = 0; i < mounts.length; i++) {
    const m = mounts[i]
    const mp = m.mountPoint
    const matches = mp === '/'
      ? resolvedPath.startsWith('/')
      : (resolvedPath === mp || resolvedPath.startsWith(mp + '/'))
    if (matches) {
      if (!best || mp.length > best.mountPoint.length) {
        best = m
      }
    }
  }
  return best
}

const checkPersistentVolume = (sqlitePath, options = {}) => {
  const allowEphemeral = options.allowEphemeral !== undefined
    ? options.allowEphemeral
    : selfHostedConfig.isEphemeralDataAllowed()

  if (allowEphemeral) {
    return { ok: true, bypassed: true }
  }

  if (!sqlitePath || sqlitePath === ':memory:') {
    return {
      ok: false,
      reason: 'SQLite path is in-memory (:memory:). Mount a persistent volume at /data and set USERBASE_SQLITE_PATH=/data/userbase.db, or set USERBASE_ALLOW_EPHEMERAL_DATA=1 for local dev/CI.',
    }
  }

  let mountsContent = options.mountsContent
  if (mountsContent === undefined) {
    if (process.platform !== 'linux') {
      return { ok: true, skippedNonLinux: true }
    }
    try {
      mountsContent = fs.readFileSync('/proc/mounts', 'utf8')
    } catch (e) {
      return {
        ok: false,
        reason: `Could not read /proc/mounts to verify persistent volume for "${sqlitePath}": ${e.message}. Set USERBASE_ALLOW_EPHEMERAL_DATA=1 only if you intentionally allow ephemeral storage.`,
      }
    }
  }

  const targetDir = options.resolvedDir || resolveExistingDir(path.dirname(sqlitePath))
  const mounts = parseProcMounts(mountsContent)
  const mount = findMountForPath(targetDir, mounts)

  if (!mount) {
    return {
      ok: false,
      reason: `Could not determine mount point for SQLite path "${sqlitePath}" (resolved dir: "${targetDir}"). Mount a persistent volume at /data or set USERBASE_ALLOW_EPHEMERAL_DATA=1 for local dev/CI.`,
    }
  }

  if (mount.mountPoint === '/') {
    return {
      ok: false,
      mount,
      reason: `Refusing to boot: SQLite data path "${sqlitePath}" (dir "${targetDir}") is on the container root filesystem "/" (${mount.fsType}), which is EPHEMERAL and will wipe all user data on restart/redeploy. Attach a persistent volume at "${path.dirname(sqlitePath)}" (e.g. -v userbase-data:/data), or explicitly opt out for local dev/CI with USERBASE_ALLOW_EPHEMERAL_DATA=1.`,
    }
  }

  if (EPHEMERAL_FS_TYPES.has(mount.fsType)) {
    return {
      ok: false,
      mount,
      reason: `Refusing to boot: SQLite data path "${sqlitePath}" is mounted on ephemeral filesystem "${mount.fsType}" at "${mount.mountPoint}". Attach a persistent disk volume or set USERBASE_ALLOW_EPHEMERAL_DATA=1 for local dev/CI.`,
    }
  }

  return { ok: true, mount, resolvedDir: targetDir }
}

const assertPersistentVolume = (sqlitePath, options = {}) => {
  const result = checkPersistentVolume(sqlitePath, options)
  if (!result.ok) {
    logger.fatal(result.reason)
    throw new Error(result.reason)
  }
  if (result.bypassed) {
    logger.warn(`Ephemeral disk check bypassed via USERBASE_ALLOW_EPHEMERAL_DATA for SQLite path "${sqlitePath}"`)
  } else if (result.mount) {
    logger.info(`Verified persistent volume for SQLite at "${result.mount.mountPoint}" (${result.mount.fsType})`)
  }
  return result
}

export default {
  parseProcMounts,
  findMountForPath,
  checkPersistentVolume,
  assertPersistentVolume,
}
