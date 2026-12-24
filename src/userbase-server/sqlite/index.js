import fs from 'fs'
import path from 'path'
import logger from '../logger'
import selfHostedConfig from '../selfHostedConfig'
import schema from './schema'
import createSqliteDdbClient from './ddbClient'
import createSqliteS3Client from './s3Client'
import volumeGuard from './volumeGuard'
import importer from './importer'

const MS_IN_AN_HOUR = 60 * 60 * 1000
const DEFAULT_INCREMENTAL_VACUUM_PAGES = 200

let dbInstance = null
let ddbClientInstance = null
let s3ClientInstance = null
let maintenanceTimer = null
let activeSqlitePath = null

const loadBetterSqlite3 = () => {
  try {
    return require('better-sqlite3')
  } catch (e) {
    throw new Error(
      `better-sqlite3 is required when USERBASE_STORAGE_BACKEND=sqlite, but failed to load: ${e.message}`
    )
  }
}

const cleanupExpiredTtlAndVacuum = (db, vacuumPages = DEFAULT_INCREMENTAL_VACUUM_PAGES) => {
  if (!db || !db.open) return { deletedSessions: 0, deletedUserDatabases: 0 }
  const nowSec = Math.floor(Date.now() / 1000)

  const deleteExpired = db.transaction(() => {
    const sRes = db.prepare('DELETE FROM sessions WHERE ttl IS NOT NULL AND ttl <= ?').run(nowSec)
    const uRes = db.prepare('DELETE FROM user_databases WHERE ttl IS NOT NULL AND ttl <= ?').run(nowSec)
    return {
      deletedSessions: sRes.changes || 0,
      deletedUserDatabases: uRes.changes || 0,
    }
  }).immediate

  const result = deleteExpired()

  if (vacuumPages > 0) {
    try {
      db.pragma(`incremental_vacuum(${Math.floor(vacuumPages)})`)
    } catch (e) {
      logger.warn({ err: e }, 'SQLite incremental_vacuum warning')
    }
  }

  return result
}

const init = async (options = {}) => {
  if (dbInstance && dbInstance.open) {
    return {
      db: dbInstance,
      ddbClient: ddbClientInstance,
      s3Client: s3ClientInstance,
      sqlitePath: activeSqlitePath,
    }
  }

  const sqlitePath = options.sqlitePath || selfHostedConfig.getSqlitePath()

  // Step 1: Refuse to boot on ephemeral container rootfs unless explicitly opted out
  volumeGuard.assertPersistentVolume(sqlitePath, options.volumeGuardOptions)

  // Step 2: Ensure parent directory exists before importing or opening SQLite database
  if (sqlitePath !== ':memory:') {
    fs.mkdirSync(path.dirname(sqlitePath), { recursive: true })
  }

  // Step 3: Optional first-boot (or forced) database download from USERBASE_IMPORT_URL
  await importer.maybeImportDatabase(sqlitePath, options.importerOptions)

  const Database = loadBetterSqlite3()
  const db = new Database(sqlitePath)

  // Step 4: Configure pragmas and ensure all 13 indexed tables exist
  schema.initializeSchema(db)

  dbInstance = db
  activeSqlitePath = sqlitePath
  ddbClientInstance = createSqliteDdbClient(db)
  s3ClientInstance = createSqliteS3Client(db)

  // Step 5: Run initial TTL cleanup and start hourly background maintenance
  cleanupExpiredTtlAndVacuum(db)

  if (!maintenanceTimer) {
    maintenanceTimer = setInterval(() => {
      try {
        const res = cleanupExpiredTtlAndVacuum(dbInstance)
        if (res.deletedSessions > 0 || res.deletedUserDatabases > 0) {
          logger.info(res, 'SQLite hourly TTL cleanup completed')
        }
      } catch (e) {
        logger.warn({ err: e }, 'SQLite hourly TTL cleanup failed')
      }
    }, MS_IN_AN_HOUR)
    if (typeof maintenanceTimer.unref === 'function') {
      maintenanceTimer.unref()
    }
  }

  logger.info({ sqlitePath }, 'Initialized SQLite storage backend')

  return {
    db: dbInstance,
    ddbClient: ddbClientInstance,
    s3Client: s3ClientInstance,
    sqlitePath: activeSqlitePath,
  }
}

const getDb = () => {
  if (!dbInstance || !dbInstance.open) {
    throw new Error('SQLite backend not initialized')
  }
  return dbInstance
}

const getDdbClient = () => {
  if (!ddbClientInstance) {
    throw new Error('SQLite backend not initialized')
  }
  return ddbClientInstance
}

const getS3Client = () => {
  if (!s3ClientInstance) {
    throw new Error('SQLite backend not initialized')
  }
  return s3ClientInstance
}

const runMaintenance = () => {
  if (!dbInstance || !dbInstance.open) return null
  return cleanupExpiredTtlAndVacuum(dbInstance)
}

const createConsistentBackup = async (destinationPath) => {
  const db = getDb()
  await db.backup(destinationPath)
  return destinationPath
}

const close = () => {
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer)
    maintenanceTimer = null
  }
  if (dbInstance && dbInstance.open) {
    try {
      dbInstance.pragma('wal_checkpoint(PASSIVE)')
    } catch {
      // ignore checkpoint error on shutdown
    }
    dbInstance.close()
  }
  dbInstance = null
  ddbClientInstance = null
  s3ClientInstance = null
  activeSqlitePath = null
}

export default {
  init,
  getDb,
  getDdbClient,
  getS3Client,
  runMaintenance,
  cleanupExpiredTtlAndVacuum,
  createConsistentBackup,
  close,
  schema,
  volumeGuard,
  importer,
}
