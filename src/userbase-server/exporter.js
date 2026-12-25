import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'
import crypto from 'crypto'
import logger from './logger'
import setup from './setup'
import connection from './connection'
import schema from './sqlite/schema'
import codec from './sqlite/codec'

const SAAS_ADMIN_FIELDS_TO_STRIP = [
  'stripe-customer-id',
  'stripe-saas-subscription-id',
  'stripe-saas-subscription-status',
  'stripe-cancel-saas-subscription-at',
  'stripe-storage-subscription-id',
  'stripe-storage-subscription-status',
  'stripe-cancel-storage-subscription-at',
  'stripe-event-timestamp',
  'alt-saas-subscription-status',
  'export-frozen',
  'export-frozen-at',
]

const DEFAULT_CONCURRENCY = 25
const USER_DB_BATCH_SIZE = 500
const DATABASE_BATCH_SIZE = 500
const TRANSACTION_BATCH_SIZE = 1000
const USER_PROGRESS_INTERVAL = 5000
const DB_PROGRESS_INTERVAL = 5000
const BLOB_PROGRESS_INTERVAL = 2000

const nowEpochSeconds = () => Math.floor(Date.now() / 1000)

const normalizeConcurrency = (value, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.floor(n)
}

const runWithConcurrency = async (items, concurrency, workerFn) => {
  if (!items || !items.length) return
  const workerCount = Math.min(normalizeConcurrency(concurrency, 1), items.length)
  let nextIndex = 0
  let firstError = null

  const runWorker = async () => {
    while (!firstError && nextIndex < items.length) {
      const idx = nextIndex
      nextIndex += 1
      try {
        await workerFn(items[idx], idx)
      } catch (err) {
        if (!firstError) firstError = err
        return
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  if (firstError) throw firstError
}

const queryAll = async (ddbClient, baseParams) => {
  const items = []
  let exclusiveStartKey
  do {
    const params = exclusiveStartKey
      ? { ...baseParams, ExclusiveStartKey: exclusiveStartKey }
      : { ...baseParams }
    const res = await ddbClient.query(params).promise()
    if (res && Array.isArray(res.Items)) {
      for (let i = 0; i < res.Items.length; i++) {
        items.push(res.Items[i])
      }
    }
    exclusiveStartKey = res && res.LastEvaluatedKey
  } while (exclusiveStartKey)
  return items
}

const scanAll = async (ddbClient, baseParams) => {
  const items = []
  let exclusiveStartKey
  do {
    const params = exclusiveStartKey
      ? { ...baseParams, ExclusiveStartKey: exclusiveStartKey }
      : { ...baseParams }
    const res = await ddbClient.scan(params).promise()
    if (res && Array.isArray(res.Items)) {
      for (let i = 0; i < res.Items.length; i++) {
        items.push(res.Items[i])
      }
    }
    exclusiveStartKey = res && res.LastEvaluatedKey
  } while (exclusiveStartKey)
  return items
}

const listAllS3Objects = async (s3Client, bucket, prefix) => {
  const objects = []
  let continuationToken
  do {
    const params = {
      Bucket: bucket,
      Prefix: prefix,
    }
    if (continuationToken) {
      params.ContinuationToken = continuationToken
    }
    const res = await s3Client.listObjectsV2(params).promise()
    if (res && Array.isArray(res.Contents)) {
      for (let i = 0; i < res.Contents.length; i++) {
        objects.push(res.Contents[i])
      }
    }
    continuationToken = res && res.IsTruncated ? res.NextContinuationToken : undefined
  } while (continuationToken)
  return objects
}

const stripSaasFieldsFromAdmin = (adminItem) => {
  const clean = { ...adminItem }
  for (let i = 0; i < SAAS_ADMIN_FIELDS_TO_STRIP.length; i++) {
    delete clean[SAAS_ADMIN_FIELDS_TO_STRIP[i]]
  }
  return clean
}

// Determine whether a database-states S3 key is active relative to bundle-seq-no.
// Userbase stores database states under:
//   `${databaseId}/${seqNo}` (legacy single-object bundle)
//   `${databaseId}/${seqNo}/${bundleId}/${chunkIndex}` (chunked bundle)
//   `${databaseId}/${seqNo}-...`
const isDatabaseStateKeyActive = (key, databaseId, bundleSeqNo) => {
  if (bundleSeqNo === undefined || bundleSeqNo === null) return true
  const numericBundleSeq = Number(bundleSeqNo)
  if (!Number.isFinite(numericBundleSeq)) return true

  const prefix = `${databaseId}/`
  if (!key.startsWith(prefix)) return true
  const rest = key.slice(prefix.length)
  const firstSegment = rest.split('/')[0]
  const match = /^(\d+)/.exec(firstSegment)
  if (!match) return true
  const keySeqNo = Number(match[1])
  if (!Number.isFinite(keySeqNo)) return true
  return keySeqNo >= numericBundleSeq
}

const toBuffer = (body) => {
  if (body === undefined || body === null) return Buffer.alloc(0)
  if (Buffer.isBuffer(body)) return body
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  }
  return Buffer.from(body)
}

const getCacheFilePath = (cacheDir, bucket, key) => {
  const digest = crypto.createHash('sha256').update(`${bucket}\0${key}`).digest('hex')
  const shard = digest.slice(0, 2)
  return path.join(cacheDir, shard, digest)
}

let tmpCacheSeq = 0

const fetchBlobWithOptionalCache = async (s3Client, sourceBucket, key, cacheDir, stats) => {
  if (cacheDir) {
    const cacheFile = getCacheFilePath(cacheDir, sourceBucket, key)
    if (fs.existsSync(cacheFile)) {
      stats.cacheHits += 1
      return fs.readFileSync(cacheFile)
    }
  }

  const obj = await s3Client.getObject({
    Bucket: sourceBucket,
    Key: key,
  }).promise()
  const body = toBuffer(obj && obj.Body)
  stats.cacheMisses += 1

  if (cacheDir) {
    const cacheFile = getCacheFilePath(cacheDir, sourceBucket, key)
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
    tmpCacheSeq += 1
    const tmpCacheFile = `${cacheFile}.${process.pid}.${Date.now()}.${tmpCacheSeq}.tmp`
    fs.writeFileSync(tmpCacheFile, body)
    fs.renameSync(tmpCacheFile, cacheFile)
  }

  return body
}

const hashFileSha256 = (filePath) => {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

const gzipFileWithSha256 = (srcPath, destPath) => {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    let gzipBytes = 0
    const input = fs.createReadStream(srcPath)
    const gzip = zlib.createGzip({ level: 6 })
    const output = fs.createWriteStream(destPath)

    input.on('error', reject)
    gzip.on('error', reject)
    output.on('error', reject)

    gzip.on('data', (chunk) => {
      gzipBytes += chunk.length
      hash.update(chunk)
    })

    output.on('finish', () => {
      resolve({ sha256: hash.digest('hex'), gzipBytes })
    })

    input.pipe(gzip).pipe(output)
  })
}

const getDefaultTableNames = () => ({
  admins: setup.adminTableName,
  adminAccessTokens: setup.adminAccessTokensTableName,
  apps: setup.appsTableName,
  domainWhitelist: setup.domainWhitelistTableName,
  users: setup.usersTableName,
  sessions: setup.sessionsTableName,
  databases: setup.databaseTableName,
  userDatabases: setup.userDatabaseTableName,
  transactions: setup.transactionsTableName,
  deletedAdmins: setup.deletedAdminsTableName,
  deletedApps: setup.deletedAppsTableName,
  deletedUsers: setup.deletedUsersTableName,
})

const getDefaultBucketNames = () => ({
  dbStates: setup.getDbStatesBucketName(),
  files: setup.getFilesBucketName(),
})

const exportTenantToSqlite = async (options) => {
  const start = Date.now()
  const {
    adminId: requestedAdminId,
    email: requestedEmail,
    ddbClient = connection.ddbClient(),
    s3Client = setup.s3(),
    tables: customTables,
    buckets: customBuckets,
    outputPath,
    gzipOutputPath,
    cacheDir,
    includeSessions = true,
    includeBundledTransactions = false,
    concurrency,
    userConcurrency,
    dbConcurrency,
    blobConcurrency,
    onProgress = null,
  } = options || {}

  if (!requestedAdminId && !requestedEmail) {
    throw new Error('exportTenantToSqlite requires either adminId or email')
  }

  const defaultPoolConcurrency = concurrency !== undefined
    ? normalizeConcurrency(concurrency, DEFAULT_CONCURRENCY)
    : DEFAULT_CONCURRENCY
  const effectiveUserConcurrency = normalizeConcurrency(userConcurrency, defaultPoolConcurrency)
  const effectiveDbConcurrency = normalizeConcurrency(dbConcurrency, defaultPoolConcurrency)
  const effectiveBlobConcurrency = normalizeConcurrency(blobConcurrency, defaultPoolConcurrency)

  const emitProgress = (event) => {
    if (typeof onProgress === 'function') {
      try {
        onProgress(event)
      } catch {
        // Never abort an export because of a progress listener error
      }
    }
  }

  const tables = Object.assign({}, getDefaultTableNames(), customTables || {})
  const buckets = (customBuckets && customBuckets.dbStates && customBuckets.files)
    ? { dbStates: customBuckets.dbStates, files: customBuckets.files }
    : Object.assign({}, getDefaultBucketNames(), customBuckets || {})

  // Step 1: Resolve the tenant admin record (strictly read-only)
  let adminItem = null
  if (requestedEmail) {
    const res = await ddbClient.get({
      TableName: tables.admins,
      Key: { email: requestedEmail.toLowerCase() },
    }).promise()
    adminItem = res && res.Item
  } else {
    const items = await queryAll(ddbClient, {
      TableName: tables.admins,
      IndexName: setup.adminIdIndex,
      KeyConditionExpression: '#adminId = :adminId',
      ExpressionAttributeNames: { '#adminId': 'admin-id' },
      ExpressionAttributeValues: { ':adminId': requestedAdminId },
    })
    adminItem = items[0] || null
  }

  if (!adminItem) {
    throw new Error(`Admin not found for ${requestedAdminId || requestedEmail}`)
  }

  const adminId = adminItem['admin-id']
  const adminEmail = adminItem['email']
  const nowSec = nowEpochSeconds()

  logger.info({ adminId, email: adminEmail }, 'Starting read-only tenant export to SQLite')

  // Prepare temporary working SQLite DB path
  const workDir = outputPath
    ? path.dirname(path.resolve(outputPath))
    : fs.mkdtempSync(path.join(os.tmpdir(), 'userbase-export-'))
  fs.mkdirSync(workDir, { recursive: true })

  const sqliteDbPath = outputPath
    ? path.resolve(outputPath)
    : path.join(workDir, `userbase-${adminId}.db`)
  const tmpSqlitePath = `${sqliteDbPath}.${process.pid}.${Date.now()}.tmp`

  const Database = require('better-sqlite3')
  const targetDb = new Database(tmpSqlitePath)

  const stats = {
    cacheHits: 0,
    cacheMisses: 0,
  }

  const counts = {
    admins: 0,
    adminAccessTokens: 0,
    apps: 0,
    domainWhitelist: 0,
    users: 0,
    userDatabases: 0,
    databases: 0,
    transactions: 0,
    sessions: 0,
    deletedAdmins: 0,
    deletedApps: 0,
    deletedUsers: 0,
    dbStateBlobs: 0,
    fileBlobs: 0,
    skippedSupersededDbStateBlobs: 0,
    skippedUnbundledDbStateListings: 0,
    skippedExpiredUserDatabases: 0,
    skippedExpiredSessions: 0,
  }

  try {
    schema.initializeSchema(targetDb)

    const tableInsertHelpers = new Map()
    const getTableInsertHelper = (spec) => {
      let helper = tableInsertHelpers.get(spec.sqlTable)
      if (helper) return helper
      const cols = spec.allCols.map(c => c.col).concat(['data_json'])
      const placeholders = cols.map(() => '?').join(', ')
      const stmt = targetDb.prepare(
        `INSERT OR REPLACE INTO ${spec.sqlTable} (${cols.join(', ')}) VALUES (${placeholders})`
      )
      const insertManyTx = targetDb.transaction((list) => {
        const vals = new Array(cols.length)
        for (let i = 0; i < list.length; i++) {
          const row = codec.serializeItemForTable(spec, list[i])
          for (let c = 0; c < cols.length; c++) {
            vals[c] = row[cols[c]]
          }
          stmt.run(...vals)
        }
      }).immediate
      helper = {
        insertOne: (item) => {
          const row = codec.serializeItemForTable(spec, item)
          const vals = new Array(cols.length)
          for (let c = 0; c < cols.length; c++) {
            vals[c] = row[cols[c]]
          }
          stmt.run(...vals)
        },
        insertMany: (items) => {
          if (!items.length) return
          insertManyTx(items)
        },
      }
      tableInsertHelpers.set(spec.sqlTable, helper)
      return helper
    }

    const insertRowForTable = (spec, item) => {
      getTableInsertHelper(spec).insertOne(item)
    }

    const insertManyForTable = (spec, items) => {
      if (!items.length) return
      getTableInsertHelper(spec).insertMany(items)
    }

    const insertBlobStmt = targetDb.prepare(
      'INSERT OR REPLACE INTO blobs (bucket, key, body, size, last_modified) VALUES (?, ?, ?, ?, ?)'
    )

    // 1. Admin
    const sanitizedAdmin = stripSaasFieldsFromAdmin(adminItem)
    insertRowForTable(schema.resolveTableSpec('admins'), sanitizedAdmin)
    counts.admins = 1

    // 2. Admin access tokens
    const accessTokens = await queryAll(ddbClient, {
      TableName: tables.adminAccessTokens,
      KeyConditionExpression: '#adminId = :adminId',
      ExpressionAttributeNames: { '#adminId': 'admin-id' },
      ExpressionAttributeValues: { ':adminId': adminId },
    })
    insertManyForTable(schema.resolveTableSpec('admin-access-tokens'), accessTokens)
    counts.adminAccessTokens = accessTokens.length

    // 3. Apps (+ pending-purge deleted-admins and deleted-apps belonging to this tenant)
    const apps = await queryAll(ddbClient, {
      TableName: tables.apps,
      KeyConditionExpression: '#adminId = :adminId',
      ExpressionAttributeNames: { '#adminId': 'admin-id' },
      ExpressionAttributeValues: { ':adminId': adminId },
    })
    insertManyForTable(schema.resolveTableSpec('apps'), apps)
    counts.apps = apps.length

    if (tables.deletedAdmins) {
      const deletedAdminRes = await ddbClient.get({
        TableName: tables.deletedAdmins,
        Key: { 'admin-id': adminId },
      }).promise()
      if (deletedAdminRes && deletedAdminRes.Item) {
        insertRowForTable(schema.resolveTableSpec('deleted-admins'), stripSaasFieldsFromAdmin(deletedAdminRes.Item))
        counts.deletedAdmins = 1
      }
    }

    let deletedApps = []
    if (tables.deletedApps) {
      deletedApps = await scanAll(ddbClient, {
        TableName: tables.deletedApps,
        FilterExpression: '#adminId = :adminId',
        ExpressionAttributeNames: { '#adminId': 'admin-id' },
        ExpressionAttributeValues: { ':adminId': adminId },
      })
      insertManyForTable(schema.resolveTableSpec('deleted-apps'), deletedApps)
      counts.deletedApps = deletedApps.length
    }

    const tenantAppIds = new Set()
    for (let i = 0; i < apps.length; i++) {
      if (apps[i]['app-id']) tenantAppIds.add(apps[i]['app-id'])
    }
    for (let i = 0; i < deletedApps.length; i++) {
      if (deletedApps[i]['app-id']) tenantAppIds.add(deletedApps[i]['app-id'])
    }

    // 4. Domain whitelist + Users per app (including pending-purge deleted apps)
    const allUserIds = new Set()
    const tenantAppIdList = Array.from(tenantAppIds)
    for (let i = 0; i < tenantAppIdList.length; i++) {
      const appId = tenantAppIdList[i]

      const domains = await queryAll(ddbClient, {
        TableName: tables.domainWhitelist,
        KeyConditionExpression: '#appId = :appId',
        ExpressionAttributeNames: { '#appId': 'app-id' },
        ExpressionAttributeValues: { ':appId': appId },
      })
      insertManyForTable(schema.resolveTableSpec('domain-whitelist'), domains)
      counts.domainWhitelist += domains.length

      const appUsers = await queryAll(ddbClient, {
        TableName: tables.users,
        IndexName: setup.appIdIndex,
        KeyConditionExpression: '#appId = :appId',
        ExpressionAttributeNames: { '#appId': 'app-id' },
        ExpressionAttributeValues: { ':appId': appId },
      })
      insertManyForTable(schema.resolveTableSpec('users'), appUsers)
      counts.users += appUsers.length

      for (let u = 0; u < appUsers.length; u++) {
        const userId = appUsers[u]['user-id']
        if (userId) {
          allUserIds.add(userId)
        }
      }
    }

    // 4b. Pending-purge deleted-users belonging to this tenant's apps
    if (tables.deletedUsers && tenantAppIds.size > 0) {
      const allDeletedUsers = await scanAll(ddbClient, {
        TableName: tables.deletedUsers,
      })
      const tenantDeletedUsers = []
      for (let i = 0; i < allDeletedUsers.length; i++) {
        const du = allDeletedUsers[i]
        if (du['app-id'] && tenantAppIds.has(du['app-id'])) {
          tenantDeletedUsers.push(du)
          if (du['user-id']) {
            allUserIds.add(du['user-id'])
          }
        }
      }
      insertManyForTable(schema.resolveTableSpec('deleted-users'), tenantDeletedUsers)
      counts.deletedUsers = tenantDeletedUsers.length
    }

    // 5. User-databases per user (bounded concurrency, deduplicating unique database-ids)
    const userDatabasesSpec = schema.resolveTableSpec('user-databases')
    const uniqueDatabaseIds = new Set()
    const allUserIdList = Array.from(allUserIds).sort()
    let pendingUserDbs = []
    let processedUsers = 0

    const flushPendingUserDbs = () => {
      if (!pendingUserDbs.length) return
      const batch = pendingUserDbs
      pendingUserDbs = []
      insertManyForTable(userDatabasesSpec, batch)
    }

    await runWithConcurrency(allUserIdList, effectiveUserConcurrency, async (userId) => {
      const userDbs = await queryAll(ddbClient, {
        TableName: tables.userDatabases,
        KeyConditionExpression: '#userId = :userId',
        ExpressionAttributeNames: { '#userId': 'user-id' },
        ExpressionAttributeValues: { ':userId': userId },
      })

      for (let j = 0; j < userDbs.length; j++) {
        const udb = userDbs[j]
        if (typeof udb.ttl === 'number' && udb.ttl <= nowSec) {
          counts.skippedExpiredUserDatabases += 1
          continue
        }
        pendingUserDbs.push(udb)
        counts.userDatabases += 1
        if (udb['database-id']) {
          uniqueDatabaseIds.add(udb['database-id'])
        }
      }

      if (pendingUserDbs.length >= USER_DB_BATCH_SIZE) {
        flushPendingUserDbs()
      }

      processedUsers += 1
      if (processedUsers % USER_PROGRESS_INTERVAL === 0 || processedUsers === allUserIdList.length) {
        emitProgress({
          phase: 'users',
          completed: processedUsers,
          total: allUserIdList.length,
          userDatabases: counts.userDatabases,
          uniqueDatabases: uniqueDatabaseIds.size,
          elapsedMs: Date.now() - start,
        })
      }
    })
    flushPendingUserDbs()

    // 6. Unique databases + transactions + S3 database-states & files (bounded concurrency)
    const databasesSpec = schema.resolveTableSpec('databases')
    const transactionsSpec = schema.resolveTableSpec('transactions')
    const dbIdsList = Array.from(uniqueDatabaseIds).sort()
    const blobQueue = []
    let pendingDatabases = []
    let pendingTransactions = []
    let processedDbs = 0

    const flushPendingDatabases = () => {
      if (!pendingDatabases.length) return
      const batch = pendingDatabases
      pendingDatabases = []
      insertManyForTable(databasesSpec, batch)
    }

    const flushPendingTransactions = () => {
      if (!pendingTransactions.length) return
      const batch = pendingTransactions
      pendingTransactions = []
      insertManyForTable(transactionsSpec, batch)
    }

    await runWithConcurrency(dbIdsList, effectiveDbConcurrency, async (databaseId) => {
      const dbRes = await ddbClient.get({
        TableName: tables.databases,
        Key: { 'database-id': databaseId },
      }).promise()

      const dbItem = dbRes && dbRes.Item
      const bundleSeqNo = dbItem ? dbItem['bundle-seq-no'] : undefined
      const hasActiveBundle = typeof bundleSeqNo === 'number' && Number.isFinite(bundleSeqNo) && bundleSeqNo > 0

      // Only fetch post-bundle transactions for bundled DBs unless includeBundledTransactions is explicitly set
      const txQueryParams = (!includeBundledTransactions && hasActiveBundle)
        ? {
          TableName: tables.transactions,
          KeyConditionExpression: '#dbId = :dbId and #seqNo > :bundleSeqNo',
          ExpressionAttributeNames: { '#dbId': 'database-id', '#seqNo': 'sequence-no' },
          ExpressionAttributeValues: { ':dbId': databaseId, ':bundleSeqNo': bundleSeqNo },
        }
        : {
          TableName: tables.transactions,
          KeyConditionExpression: '#dbId = :dbId',
          ExpressionAttributeNames: { '#dbId': 'database-id' },
          ExpressionAttributeValues: { ':dbId': databaseId },
        }

      // Skip listing database-states S3 prefix for unbundled DBs (clients never fetch bundles without bundle-seq-no)
      const [transactions, stateObjects, fileObjects] = await Promise.all([
        queryAll(ddbClient, txQueryParams),
        hasActiveBundle
          ? listAllS3Objects(s3Client, buckets.dbStates, `${databaseId}/`)
          : Promise.resolve(null),
        listAllS3Objects(s3Client, buckets.files, `${databaseId}/`),
      ])

      if (dbItem) {
        pendingDatabases.push(dbItem)
        counts.databases += 1
        if (pendingDatabases.length >= DATABASE_BATCH_SIZE) {
          flushPendingDatabases()
        }
      }

      if (transactions.length) {
        for (let t = 0; t < transactions.length; t++) {
          pendingTransactions.push(transactions[t])
        }
        counts.transactions += transactions.length
        if (pendingTransactions.length >= TRANSACTION_BATCH_SIZE) {
          flushPendingTransactions()
        }
      }

      if (stateObjects === null) {
        counts.skippedUnbundledDbStateListings += 1
      } else {
        for (let s = 0; s < stateObjects.length; s++) {
          const obj = stateObjects[s]
          if (!isDatabaseStateKeyActive(obj.Key, databaseId, bundleSeqNo)) {
            counts.skippedSupersededDbStateBlobs += 1
            continue
          }
          blobQueue.push({
            sourceBucket: buckets.dbStates,
            targetBucket: 'database-states',
            key: obj.Key,
            lastModified: obj.LastModified ? new Date(obj.LastModified).toISOString() : new Date().toISOString(),
            kind: 'dbState',
          })
        }
      }

      for (let f = 0; f < fileObjects.length; f++) {
        const obj = fileObjects[f]
        blobQueue.push({
          sourceBucket: buckets.files,
          targetBucket: 'files',
          key: obj.Key,
          lastModified: obj.LastModified ? new Date(obj.LastModified).toISOString() : new Date().toISOString(),
          kind: 'file',
        })
      }

      processedDbs += 1
      if (processedDbs % DB_PROGRESS_INTERVAL === 0 || processedDbs === dbIdsList.length) {
        emitProgress({
          phase: 'databases',
          completed: processedDbs,
          total: dbIdsList.length,
          transactions: counts.transactions,
          queuedBlobs: blobQueue.length,
          skippedUnbundledDbStateListings: counts.skippedUnbundledDbStateListings,
          elapsedMs: Date.now() - start,
        })
      }
    })
    flushPendingDatabases()
    flushPendingTransactions()

    // 6b. Fetch S3 blobs with bounded concurrency, writing each directly to SQLite to bound memory
    let processedBlobs = 0
    await runWithConcurrency(blobQueue, effectiveBlobConcurrency, async (task) => {
      const body = await fetchBlobWithOptionalCache(
        s3Client,
        task.sourceBucket,
        task.key,
        cacheDir,
        stats
      )
      insertBlobStmt.run(task.targetBucket, task.key, body, body.length, task.lastModified)
      if (task.kind === 'dbState') {
        counts.dbStateBlobs += 1
      } else {
        counts.fileBlobs += 1
      }

      processedBlobs += 1
      if (processedBlobs % BLOB_PROGRESS_INTERVAL === 0 || processedBlobs === blobQueue.length) {
        emitProgress({
          phase: 'blobs',
          completed: processedBlobs,
          total: blobQueue.length,
          dbStateBlobs: counts.dbStateBlobs,
          fileBlobs: counts.fileBlobs,
          cacheHits: stats.cacheHits,
          cacheMisses: stats.cacheMisses,
          elapsedMs: Date.now() - start,
        })
      }
    })

    // 7. Active sessions belonging strictly to this tenant (admin or tenant users)
    if (includeSessions) {
      const allSessions = await scanAll(ddbClient, {
        TableName: tables.sessions,
      })
      const tenantSessions = []
      for (let i = 0; i < allSessions.length; i++) {
        const sess = allSessions[i]
        const belongsToTenant =
          (sess['admin-id'] && sess['admin-id'] === adminId) ||
          (sess['user-id'] && allUserIds.has(sess['user-id']))
        if (!belongsToTenant) continue
        if (typeof sess.ttl === 'number' && sess.ttl <= nowSec) {
          counts.skippedExpiredSessions += 1
          continue
        }
        tenantSessions.push(sess)
      }
      insertManyForTable(schema.resolveTableSpec('sessions'), tenantSessions)
      counts.sessions = tenantSessions.length
    }

    // 8. Verify row & blob counts and run SQLite PRAGMA quick_check + WAL checkpoint
    const verifyCount = (sqlTable, expected) => {
      const actual = targetDb.prepare(`SELECT COUNT(*) AS cnt FROM ${sqlTable}`).get().cnt
      if (actual !== expected) {
        throw new Error(`Export verification failed for table "${sqlTable}": expected ${expected}, got ${actual}`)
      }
    }

    verifyCount('admins', counts.admins)
    verifyCount('admin_access_tokens', counts.adminAccessTokens)
    verifyCount('apps', counts.apps)
    verifyCount('domain_whitelist', counts.domainWhitelist)
    verifyCount('users', counts.users)
    verifyCount('user_databases', counts.userDatabases)
    verifyCount('databases', counts.databases)
    verifyCount('transactions', counts.transactions)
    verifyCount('sessions', counts.sessions)
    verifyCount('deleted_admins', counts.deletedAdmins)
    verifyCount('deleted_apps', counts.deletedApps)
    verifyCount('deleted_users', counts.deletedUsers)
    verifyCount('blobs', counts.dbStateBlobs + counts.fileBlobs)

    const quickCheck = targetDb.pragma('quick_check')
    const quickCheckOk = Array.isArray(quickCheck) &&
      quickCheck.length === 1 &&
      quickCheck[0] &&
      quickCheck[0].quick_check === 'ok'
    if (!quickCheckOk) {
      throw new Error(`Exported SQLite PRAGMA quick_check failed: ${JSON.stringify(quickCheck)}`)
    }

    // Checkpoint WAL completely into the main .db file so shipping the single file is 100% self-contained
    targetDb.pragma('wal_checkpoint(TRUNCATE)')
    targetDb.close()

    // Remove empty WAL/SHM sidecars if present before rename
    try { fs.unlinkSync(tmpSqlitePath + '-wal') } catch { /* ignore */ }
    try { fs.unlinkSync(tmpSqlitePath + '-shm') } catch { /* ignore */ }

    fs.renameSync(tmpSqlitePath, sqliteDbPath)

    const rawBytes = fs.statSync(sqliteDbPath).size
    const rawSha256 = await hashFileSha256(sqliteDbPath)

    const finalGzipPath = gzipOutputPath
      ? path.resolve(gzipOutputPath)
      : `${sqliteDbPath}.gz`
    fs.mkdirSync(path.dirname(finalGzipPath), { recursive: true })
    const tmpGzipPath = `${finalGzipPath}.${process.pid}.${Date.now()}.tmp`

    const { sha256, gzipBytes } = await gzipFileWithSha256(sqliteDbPath, tmpGzipPath)
    fs.renameSync(tmpGzipPath, finalGzipPath)

    const durationMs = Date.now() - start
    const manifest = {
      adminId,
      email: adminEmail,
      exportedAt: new Date().toISOString(),
      counts,
      rawBytes,
      rawSha256,
      gzipBytes,
      sha256,
      outputPath: sqliteDbPath,
      gzipOutputPath: finalGzipPath,
      cacheHits: stats.cacheHits,
      cacheMisses: stats.cacheMisses,
      durationMs,
    }

    logger.info(manifest, 'Completed read-only tenant export to SQLite')
    return manifest
  } catch (e) {
    try {
      if (targetDb && targetDb.open) targetDb.close()
    } catch { /* ignore */ }
    try { if (fs.existsSync(tmpSqlitePath)) fs.unlinkSync(tmpSqlitePath) } catch { /* ignore */ }
    try { if (fs.existsSync(tmpSqlitePath + '-wal')) fs.unlinkSync(tmpSqlitePath + '-wal') } catch { /* ignore */ }
    try { if (fs.existsSync(tmpSqlitePath + '-shm')) fs.unlinkSync(tmpSqlitePath + '-shm') } catch { /* ignore */ }
    throw e
  }
}

export default {
  exportTenantToSqlite,
  stripSaasFieldsFromAdmin,
  isDatabaseStateKeyActive,
  SAAS_ADMIN_FIELDS_TO_STRIP,
}
