import fs from 'fs'
import path from 'path'
import http from 'http'
import https from 'https'
import zlib from 'zlib'
import crypto from 'crypto'
import { URL } from 'url'
import logger from '../logger'
import selfHostedConfig from '../selfHostedConfig'

const MAX_REDIRECTS = 5
const GZIP_MAGIC_0 = 0x1f
const GZIP_MAGIC_1 = 0x8b

const openUrlStream = (urlString, redirectCount = 0) => {
  return new Promise((resolve, reject) => {
    if (redirectCount > MAX_REDIRECTS) {
      return reject(new Error(`Too many redirects while downloading USERBASE_IMPORT_URL`))
    }

    const parsed = new URL(urlString)
    if (parsed.protocol === 'file:') {
      if (redirectCount > 0) {
        return reject(new Error('Refusing redirect to file: protocol for USERBASE_IMPORT_URL'))
      }
      const filePath = decodeURIComponent(parsed.pathname)
      if (!fs.existsSync(filePath)) {
        return reject(new Error(`Import file does not exist: ${filePath}`))
      }
      return resolve(fs.createReadStream(filePath))
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return reject(new Error(`Unsupported protocol for USERBASE_IMPORT_URL: ${parsed.protocol}`))
    }

    const client = parsed.protocol === 'https:' ? https : http
    const req = client.get(parsed, { timeout: 60000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        let nextParsed
        try {
          nextParsed = new URL(res.headers.location, parsed)
        } catch (err) {
          return reject(new Error(`Invalid redirect URL for USERBASE_IMPORT_URL: ${err.message}`))
        }
        if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
          return reject(new Error(`Refusing redirect to unsupported protocol for USERBASE_IMPORT_URL: ${nextParsed.protocol}`))
        }
        openUrlStream(nextParsed.toString(), redirectCount + 1).then(resolve, reject)
        return
      }

      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume()
        return reject(new Error(`Failed to download USERBASE_IMPORT_URL (HTTP ${res.statusCode})`))
      }

      resolve(res)
    })

    req.on('timeout', () => {
      req.destroy(new Error('Timed out downloading USERBASE_IMPORT_URL'))
    })
    req.on('error', reject)
  })
}

const downloadAndExtract = async (urlString, tmpPath, expectedSha256) => {
  const sourceStream = await openUrlStream(urlString)
  const hash = crypto.createHash('sha256')
  let totalDownloadedBytes = 0

  return await new Promise((resolve, reject) => {
    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      sourceStream.destroy()
      reject(err)
    }

    const outStream = fs.createWriteStream(tmpPath)
    let gunzipStream = null
    let headerChecked = false
    let headerBuf = Buffer.alloc(0)
    let isGzipped = false

    outStream.on('error', fail)
    outStream.on('finish', () => {
      if (settled) return
      const actualSha256 = hash.digest('hex')
      if (expectedSha256 && actualSha256 !== expectedSha256) {
        return fail(new Error(`USERBASE_IMPORT_SHA256 mismatch: expected ${expectedSha256}, got ${actualSha256}`))
      }
      settled = true
      resolve({ sha256: actualSha256, downloadedBytes: totalDownloadedBytes, isGzipped })
    })

    const flushToOutput = (buf) => {
      if (isGzipped) {
        if (!gunzipStream) {
          gunzipStream = zlib.createGunzip()
          gunzipStream.on('error', fail)
          gunzipStream.pipe(outStream)
        }
        if (!gunzipStream.write(buf)) {
          sourceStream.pause()
          gunzipStream.once('drain', () => sourceStream.resume())
        }
      } else {
        if (!outStream.write(buf)) {
          sourceStream.pause()
          outStream.once('drain', () => sourceStream.resume())
        }
      }
    }

    sourceStream.on('data', (chunk) => {
      if (settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalDownloadedBytes += buf.length
      hash.update(buf)

      if (!headerChecked) {
        headerBuf = Buffer.concat([headerBuf, buf])
        if (headerBuf.length < 2) return
        headerChecked = true
        isGzipped = headerBuf[0] === GZIP_MAGIC_0 && headerBuf[1] === GZIP_MAGIC_1
        const toWrite = headerBuf
        headerBuf = null
        flushToOutput(toWrite)
      } else {
        flushToOutput(buf)
      }
    })

    sourceStream.on('end', () => {
      if (settled) return
      if (!headerChecked && headerBuf && headerBuf.length > 0) {
        headerChecked = true
        isGzipped = false
        flushToOutput(headerBuf)
        headerBuf = null
      }
      if (totalDownloadedBytes === 0) {
        return fail(new Error('Downloaded SQLite import file is empty'))
      }
      if (isGzipped && gunzipStream) {
        gunzipStream.end()
      } else {
        outStream.end()
      }
    })

    sourceStream.on('error', fail)
  })
}

const verifySqliteQuickCheck = (filePath) => {
  const Database = require('better-sqlite3')
  const testDb = new Database(filePath, { readonly: true, fileMustExist: true })
  try {
    const result = testDb.pragma('quick_check')
    const ok = Array.isArray(result) &&
      result.length === 1 &&
      result[0] &&
      result[0].quick_check === 'ok'
    if (!ok) {
      throw new Error(`SQLite PRAGMA quick_check failed on imported database: ${JSON.stringify(result)}`)
    }
  } finally {
    testDb.close()
  }
}

const safeUnlink = (filePath) => {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    // ignore cleanup error
  }
}

const maybeImportDatabase = async (sqlitePath, options = {}) => {
  const importConfig = options.importConfig !== undefined
    ? options.importConfig
    : selfHostedConfig.getImportUrl()

  if (!importConfig || !importConfig.url) {
    return { imported: false }
  }

  if (sqlitePath === ':memory:') {
    throw new Error('USERBASE_IMPORT_URL cannot be used with :memory: SQLite database')
  }

  const alreadyExists = fs.existsSync(sqlitePath)
  if (alreadyExists && !importConfig.force) {
    logger.info(`SQLite database already exists at "${sqlitePath}"; skipping USERBASE_IMPORT_URL`)
    return { imported: false, skippedExisting: true }
  }

  const expectedSha256 = options.expectedSha256 !== undefined
    ? (options.expectedSha256 ? options.expectedSha256.trim().toLowerCase() : null)
    : selfHostedConfig.getImportSha256()

  const dir = path.dirname(sqlitePath)
  fs.mkdirSync(dir, { recursive: true })

  const tmpPath = `${sqlitePath}.import-${process.pid}-${Date.now()}.tmp`
  logger.info(`Importing SQLite database into "${sqlitePath}" (force=${importConfig.force})`)

  try {
    const { sha256, downloadedBytes, isGzipped } = await downloadAndExtract(
      importConfig.url,
      tmpPath,
      expectedSha256
    )

    verifySqliteQuickCheck(tmpPath)

    // Atomically replace main DB file first so existing WAL/SHM stay intact if rename fails,
    // then clear any stale WAL/SHM sidecars before SQLite opens the imported checkpointed DB.
    fs.renameSync(tmpPath, sqlitePath)
    safeUnlink(sqlitePath + '-wal')
    safeUnlink(sqlitePath + '-shm')

    logger.info({ sqlitePath, sha256, downloadedBytes, isGzipped }, 'Successfully imported and verified SQLite database')
    return { imported: true, sha256, downloadedBytes, isGzipped }
  } catch (e) {
    safeUnlink(tmpPath)
    throw e
  }
}

export default {
  maybeImportDatabase,
  verifySqliteQuickCheck,
}
