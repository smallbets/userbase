import uuidv4 from 'uuid/v4'
import connection from './connection'
import setup from './setup'
import statusCodes from './statusCodes'
import responseBuilder from './responseBuilder'
import connections from './ws'
import logger from './logger'
import appController from './app'
import userController from './user'
import adminController from './admin'
import selfHostedConfig from './selfHostedConfig'
import peers from './peers'
import cache from './cache'
import diskCache from './diskCache'
import {
  lastEvaluatedKeyToNextPageToken,
  nextPageTokenToLastEvaluatedKey,
  getTtl,
  stringToArrayBuffer,
  arrayBufferToString,
  bufferToUint16Array,
  wait,
} from './utils'
import crypto from './crypto'

const DDB_BATCH_GET_MAX_ITEMS = 100
const DDB_BATCH_GET_MAX_RETRIES = 5
const DDB_BATCH_GET_BASE_DELAY_MS = 25

const DATABASE_METADATA_PROJECTION = {
  ProjectionExpression: '#dbId, #ownerId, #ownerFingerprint, #dbName, #plaintextDbKey',
  ExpressionAttributeNames: {
    '#dbId': 'database-id',
    '#ownerId': 'owner-id',
    '#ownerFingerprint': 'owner-fingerprint',
    '#dbName': 'database-name',
    '#plaintextDbKey': 'plaintext-db-key',
  },
}
exports.DATABASE_METADATA_PROJECTION = DATABASE_METADATA_PROJECTION

const UUID_STRING_LENGTH = 36

const MAX_OPERATIONS_IN_TX = 10

const HOURS_IN_A_DAY = 24
const SECONDS_IN_A_DAY = 60 * 60 * HOURS_IN_A_DAY
const MS_IN_A_DAY = SECONDS_IN_A_DAY * 1000

const VALIDATION_MESSAGE_LENGTH = 16

const MAX_USERS_ALLOWED_FOR_ACCESS_CONTROL = 10

const ONE_KB = 1024
const KB_512 = 512 * ONE_KB

const DEFAULT_BUNDLE_CLEANUP_GRACE_MS = MS_IN_A_DAY // 24 hours
const S3_DELETE_OBJECTS_MAX_KEYS = 1000
const STRICT_POSITIVE_INT_REGEX = /^[1-9][0-9]*$/

const getBundleCleanupGraceMs = () => {
  if (process.env.USERBASE_BUNDLE_CLEANUP_GRACE_MS !== undefined) {
    const parsed = Number(process.env.USERBASE_BUNDLE_CLEANUP_GRACE_MS)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return DEFAULT_BUNDLE_CLEANUP_GRACE_MS
}
exports.getBundleCleanupGraceMs = getBundleCleanupGraceMs

const _readRequestBodyWithLimit = (req, maxBytes) => {
  if (Buffer.isBuffer(req)) {
    if (req.length === 0) return Promise.reject({ status: statusCodes['Bad Request'], message: 'Missing chunk' })
    if (req.length > maxBytes) return Promise.reject({ status: statusCodes['Bad Request'], message: 'Chunk too large' })
    return Promise.resolve(req)
  }
  if (req && Buffer.isBuffer(req.body) && typeof req.on !== 'function') {
    if (req.body.length === 0) return Promise.reject({ status: statusCodes['Bad Request'], message: 'Missing chunk' })
    if (req.body.length > maxBytes) return Promise.reject({ status: statusCodes['Bad Request'], message: 'Chunk too large' })
    return Promise.resolve(req.body)
  }

  return new Promise((resolve, reject) => {
    const chunks = []
    let totalBytes = 0
    let finished = false

    const fail = (err) => {
      if (finished) return
      finished = true
      reject(err)
    }

    req.on('data', (chunk) => {
      if (finished) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > maxBytes) {
        fail({ status: statusCodes['Bad Request'], message: 'Chunk too large' })
        return
      }
      chunks.push(buf)
    })

    req.on('end', () => {
      if (finished) return
      finished = true
      if (totalBytes === 0) {
        reject({ status: statusCodes['Bad Request'], message: 'Missing chunk' })
        return
      }
      resolve(Buffer.concat(chunks, totalBytes))
    })

    req.on('aborted', () => fail(new Error('Request aborted while uploading bundle chunk')))
    req.on('error', (err) => fail(err))
  })
}

const getS3FileChunkKey = (databaseId, fileId, chunkNumber) => `${databaseId}/${fileId}/${chunkNumber}`
const getS3DbStateChunkKey = (databaseId, bundleSeqNo, bundleId, chunkNo) => `${databaseId}/${bundleSeqNo}/${bundleId}/${chunkNo}`
const getS3DbWritersKey = (databaseId, bundleSeqNo) => `${databaseId}/${bundleSeqNo}/writers`

const _buildUserDatabaseParams = (userId, dbNameHash, dbId, encryptedDbKey, readOnly, resharingAllowed) => {
  return {
    TableName: setup.userDatabaseTableName,
    Item: {
      'user-id': userId,
      'database-name-hash': dbNameHash,
      'database-id': dbId,
      'encrypted-db-key': encryptedDbKey,
      'read-only': readOnly,
      'resharing-allowed': resharingAllowed,
      'creation-date': new Date().toISOString(),
    },
    ConditionExpression: 'attribute_not_exists(#userId)',
    ExpressionAttributeNames: {
      '#userId': 'user-id',
    }
  }
}

const createDatabase = async function (userId, dbNameHash, dbId, encryptedDbName, encryptedDbKey, attribution, plaintextDbKey, fingerprint) {
  try {
    const user = await userController.getUserMetadataByUserId(userId)
    if (!user || user['deleted']) throw new Error('UserNotFound')

    const database = {
      'database-id': dbId,
      'owner-id': userId,
      'owner-fingerprint': fingerprint, // if owner changes key, this lets server know the database should no longer be accessible
      'database-name': encryptedDbName,
      'creation-date': new Date().toISOString(),
    }

    if (attribution) database['attribution'] = true
    if (plaintextDbKey) database['plaintext-db-key'] = plaintextDbKey

    const userDatabaseParams = _buildUserDatabaseParams(userId, dbNameHash, dbId, encryptedDbKey)

    const params = {
      TransactItems: [{
        Put: {
          TableName: setup.databaseTableName,
          Item: database,
          ConditionExpression: 'attribute_not_exists(#dbId)',
          ExpressionAttributeNames: {
            '#dbId': 'database-id',
          }
        }
      }, {
        Put: userDatabaseParams
      }]
    }

    const ddbClient = connection.ddbClient()
    await ddbClient.transactWrite(params).promise()

    cache.invalidateDatabase(dbId)
    cache.invalidateUserDatabase(userId, dbId)

    return { ...database, ...userDatabaseParams.Item }
  } catch (e) {

    if (e.message) {
      if (e.message.includes('UserNotFound')) {
        throw responseBuilder.errorResponse(statusCodes['Conflict'], 'UserNotFound')
      } else if (e.message.includes('ConditionalCheckFailed')) {
        throw responseBuilder.errorResponse(statusCodes['Conflict'], 'Database already exists')
      } else if (e.message.includes('TransactionConflict')) {
        throw responseBuilder.errorResponse(statusCodes['Conflict'], 'Database already creating')
      }
    }

    logger.error(`Failed to create database for user ${userId} with ${e}`)
    throw responseBuilder.errorResponse(statusCodes['Internal Server Error'], 'Failed to create database')
  }
}

const findDatabaseByDatabaseId = async function (dbId) {
  const databaseParams = {
    TableName: setup.databaseTableName,
    Key: {
      'database-id': dbId
    }
  }

  const ddbClient = connection.ddbClient()
  const dbResponse = await ddbClient.get(databaseParams).promise()

  if (!dbResponse || !dbResponse.Item) return null
  return dbResponse.Item
}
exports.findDatabaseByDatabaseId = findDatabaseByDatabaseId

const getDatabaseMetadataById = async function (dbId) {
  const cached = cache.databaseMetadataById.get(dbId)
  if (cached !== undefined) return cached

  const ver = cache.databaseMetadataById.getVersion()
  const databaseParams = {
    TableName: setup.databaseTableName,
    Key: {
      'database-id': dbId
    },
    ProjectionExpression: DATABASE_METADATA_PROJECTION.ProjectionExpression,
    ExpressionAttributeNames: DATABASE_METADATA_PROJECTION.ExpressionAttributeNames,
  }

  const ddbClient = connection.ddbClient()
  const dbResponse = await ddbClient.get(databaseParams).promise()

  if (!dbResponse || !dbResponse.Item) return null
  cache.databaseMetadataById.setIfUnchanged(dbId, dbResponse.Item, ver)
  return dbResponse.Item
}
exports.getDatabaseMetadataById = getDatabaseMetadataById

const _batchGetDatabaseMetadataChunk = async function (chunkIds) {
  const ddbClient = connection.ddbClient()
  const tableName = setup.databaseTableName
  const items = []

  let requestItems = {
    [tableName]: {
      Keys: chunkIds.map(id => ({ 'database-id': id })),
      ProjectionExpression: DATABASE_METADATA_PROJECTION.ProjectionExpression,
      ExpressionAttributeNames: DATABASE_METADATA_PROJECTION.ExpressionAttributeNames,
    }
  }

  for (let attempt = 0; attempt <= DDB_BATCH_GET_MAX_RETRIES; attempt++) {
    const response = await ddbClient.batchGet({ RequestItems: requestItems }).promise()

    const returnedItems = response && response.Responses && response.Responses[tableName]
    if (returnedItems && returnedItems.length > 0) {
      items.push(...returnedItems)
    }

    const unprocessed = response && response.UnprocessedKeys && response.UnprocessedKeys[tableName]
    if (!unprocessed || !unprocessed.Keys || unprocessed.Keys.length === 0) {
      return items
    }

    if (attempt === DDB_BATCH_GET_MAX_RETRIES) {
      throw new Error(`Failed to batchGet all database metadata keys after ${DDB_BATCH_GET_MAX_RETRIES} retries`)
    }

    requestItems = {
      [tableName]: unprocessed,
    }
    await wait(DDB_BATCH_GET_BASE_DELAY_MS * Math.pow(2, attempt))
  }

  return items
}

const batchGetDatabaseMetadataByIds = async function (dbIds) {
  const results = {}
  const missedIds = []
  const seen = new Set()

  for (let i = 0; i < dbIds.length; i++) {
    const dbId = dbIds[i]
    if (!dbId || seen.has(dbId)) continue
    seen.add(dbId)

    const cached = cache.databaseMetadataById.get(dbId)
    if (cached !== undefined) {
      results[dbId] = cached
    } else {
      missedIds.push(dbId)
    }
  }

  if (missedIds.length === 0) return results

  const ver = cache.databaseMetadataById.getVersion()
  const chunkPromises = []
  for (let i = 0; i < missedIds.length; i += DDB_BATCH_GET_MAX_ITEMS) {
    chunkPromises.push(_batchGetDatabaseMetadataChunk(missedIds.slice(i, i + DDB_BATCH_GET_MAX_ITEMS)))
  }

  const chunks = await Promise.all(chunkPromises)
  for (let i = 0; i < chunks.length; i++) {
    const chunkItems = chunks[i]
    for (let j = 0; j < chunkItems.length; j++) {
      const db = chunkItems[j]
      const id = db['database-id']
      results[id] = db
      cache.databaseMetadataById.setIfUnchanged(id, db, ver)
    }
  }

  return results
}
exports.batchGetDatabaseMetadataByIds = batchGetDatabaseMetadataByIds

const _getUserDatabase = async function (userId, dbNameHash) {
  const cachedByUser = cache.userDatabasesByUserId.get(userId)
  if (cachedByUser !== undefined) {
    return cachedByUser.byDbNameHash.get(dbNameHash) || null
  }

  const userDatabaseParams = {
    TableName: setup.userDatabaseTableName,
    Key: {
      'user-id': userId,
      'database-name-hash': dbNameHash
    }
  }

  const ddbClient = connection.ddbClient()
  const userDbResponse = await ddbClient.get(userDatabaseParams).promise()

  return userDbResponse && userDbResponse.Item
}

const _getUserDatabaseByUserIdAndDatabaseId = async function (userId, databaseId) {
  const cachedByUser = cache.userDatabasesByUserId.get(userId)
  if (cachedByUser !== undefined) {
    return cachedByUser.byDbId.get(databaseId) || null
  }

  const cachedByDb = cache.userDatabasesByDbId.get(databaseId)
  if (cachedByDb !== undefined) {
    return cachedByDb.byUserId.get(userId) || null
  }

  const params = {
    TableName: setup.userDatabaseTableName,
    IndexName: setup.userDatabaseIdIndex,
    KeyConditionExpression: '#databaseId = :databaseId and #userId = :userId',
    ExpressionAttributeNames: {
      '#databaseId': 'database-id',
      '#userId': 'user-id'
    },
    ExpressionAttributeValues: {
      ':databaseId': databaseId,
      ':userId': userId
    },
    Select: 'ALL_ATTRIBUTES'
  }

  const ddbClient = connection.ddbClient()
  const userDbResponse = await ddbClient.query(params).promise()

  if (!userDbResponse || userDbResponse.Items.length === 0) return null

  if (userDbResponse.Items.length > 1) {
    // this should never happen
    const errorMsg = `Too many user dbs found with database id ${databaseId} and userId ${userId}`
    logger.fatal(errorMsg)
    throw new Error(errorMsg)
  }

  return userDbResponse.Items[0]
}

const getDatabase = async function (userId, dbNameHash) {
  const userDb = await _getUserDatabase(userId, dbNameHash)
  if (!userDb) return null

  const dbId = userDb['database-id']

  const database = await findDatabaseByDatabaseId(dbId)
  if (!database) return null

  return { ...userDb, ...database }
}

exports.openDatabase = async function (logChildObject, user, app, admin, connectionId, dbNameHash, newDatabaseParams, reopenAtSeqNo) {
  try {
    if (!dbNameHash) return responseBuilder.errorResponse(statusCodes['Bad Request'], 'Missing database name hash')
    if (reopenAtSeqNo && typeof reopenAtSeqNo !== 'number') return responseBuilder.errorResponse(statusCodes['Bad Request'], 'Reopen at seq no must be number')
    const userId = user['user-id']

    logChildObject.dbNameHash = dbNameHash
    logChildObject.reopenAtSeqNo = reopenAtSeqNo
    logger.child(logChildObject).info('Opening database by name')

    try {
      userController.validatePayment(user, app, admin)
    } catch (e) {
      return responseBuilder.errorResponse(e.status, e.error)
    }

    let database
    try {
      database = await getDatabase(userId, dbNameHash)

      if (database && database['owner-id'] !== userId) return responseBuilder.errorResponse(statusCodes['Forbidden'], 'Database not owned by user')

      if (!database && !newDatabaseParams) return responseBuilder.errorResponse(statusCodes['Not Found'], 'Database not found')
      else if (!database) {
        // attempt to create new database
        const { dbId, encryptedDbName, encryptedDbKey, attribution, plaintextDbKey, fingerprint } = newDatabaseParams
        if (!dbId) return responseBuilder.errorResponse(statusCodes['Bad Request'], 'Missing database id')
        if (!encryptedDbName) return responseBuilder.errorResponse(statusCodes['Bad Request'], 'Missing database name')
        if (!encryptedDbKey) return responseBuilder.errorResponse(statusCodes['Bad Request'], 'Missing database key')

        database = await createDatabase(userId, dbNameHash, dbId, encryptedDbName, encryptedDbKey, attribution, plaintextDbKey, fingerprint)
      }
    } catch (e) {
      if (e.data === 'Database already exists' || e.data === 'Database already creating') {
        // User must have made a concurrent request to open db with same name for the first time.
        // Can safely reattempt to get the database
        cache.invalidateUserDatabase(userId)
        database = await getDatabase(userId, dbNameHash)
      }
      else return responseBuilder.errorResponse(e.status, e.data)
    }
    if (!database) return responseBuilder.errorResponse(statusCodes['Not Found'], 'Database not found')

    const databaseId = database['database-id']
    const bundleSeqNo = database['bundle-seq-no']
    const bundleId = database['bundle-id']
    const numChunks = database['num-chunks']
    const encryptedBundleEncryptionKey = database['encrypted-bundle-encryption-key']
    const dbKey = database['encrypted-db-key']
    const attribution = database['attribution']
    const plaintextDbKey = database['plaintext-db-key']

    logChildObject.databaseId = databaseId
    logChildObject.bundleSeqNo = bundleSeqNo
    logChildObject.numChunks = numChunks

    const isOwner = true
    const ownerId = userId
    if (connections.openDatabase({
      userId, connectionId, databaseId, bundleSeqNo, bundleId, numChunks, encryptedBundleEncryptionKey,
      dbNameHash, dbKey, reopenAtSeqNo, isOwner, ownerId, attribution, plaintextDbKey
    })) {
      return responseBuilder.successResponse('Success!')
    } else {
      throw new Error('Unable to open database')
    }
  } catch (e) {
    logChildObject.err = e
    logChildObject.status = statusCodes['Internal Server Error']
    logger.child(logChildObject).error('Failed to open database by name')
    return responseBuilder.errorResponse(statusCodes['Internal Server Error'], 'Failed to open database')
  }
}

const _validateAuthTokenSignature = (userId, database, validationMessage, signedValidationMessage) => {
  const shareTokenReadWritePermissions = connections.getShareTokenReadWritePermissionsFromCache(userId, validationMessage)
  if (!shareTokenReadWritePermissions) throw {
    status: statusCodes['Unauthorized'],
    error: 'RequestExpired'
  }

  const shareTokenPublicKey = database['share-token-public-key-' + shareTokenReadWritePermissions]
  if (!crypto.ecdsa.verify(Buffer.from(validationMessage, 'base64'), shareTokenPublicKey, signedValidationMessage)) throw {
    status: statusCodes['Unauthorized'],
    error: 'ShareTokenInvalid'
  }

  return shareTokenReadWritePermissions
}

exports.openDatabaseByDatabaseId = async function (logChildObject, userAtSignIn, app, admin, connectionId, databaseId, validationMessage, signedValidationMessage, reopenAtSeqNo) {
  let userId
  try {
    if (!databaseId) throw { status: statusCodes['Bad Request'], error: 'Missing database ID' }
    if (reopenAtSeqNo && typeof reopenAtSeqNo !== 'number') throw { status: statusCodes['Bad Request'], error: 'Reopen at seq no must be number' }
    userId = userAtSignIn['user-id']

    logChildObject.databaseId = databaseId
    logChildObject.reopenAtSeqNo = reopenAtSeqNo
    logger.child(logChildObject).info('Opening database by database ID')

    userController.validatePayment(userAtSignIn, app, admin)

    const [db, userDb, user] = await Promise.all([
      findDatabaseByDatabaseId(databaseId),
      _getUserDatabaseByUserIdAndDatabaseId(userId, databaseId),
      userController.getUserMetadataByUserId(userId),
    ])

    if (!db || !user || (!userDb && !validationMessage)) throw { status: statusCodes['Not Found'], error: 'Database not found' }

    // Not allowing developers to use databaseId's to interact with databases owned by the user keeps the current concurrency model safe.
    const isOwner = db['owner-id'] === userId
    if (isOwner) throw { status: statusCodes['Forbidden'], error: 'Database is owned by user' }

    const bundleSeqNo = db['bundle-seq-no']
    const bundleId = db['bundle-id']
    const numChunks = db['num-chunks']
    const encryptedBundleEncryptionKey = db['encrypted-bundle-encryption-key']
    const attribution = db['attribution']
    const plaintextDbKey = db['plaintext-db-key']

    logChildObject.bundleSeqNo = bundleSeqNo
    logChildObject.numChunks = numChunks

    const connectionParams = {
      userId, connectionId, databaseId, bundleSeqNo, bundleId, numChunks, encryptedBundleEncryptionKey,
      reopenAtSeqNo, isOwner, ownerId: db['owner-id'], attribution, plaintextDbKey
    }
    if (validationMessage) {
      const shareTokenReadWritePermissions = _validateAuthTokenSignature(userId, db, validationMessage, signedValidationMessage)

      connectionParams.shareTokenEncryptedDbKey = db['share-token-encrypted-db-key-' + shareTokenReadWritePermissions]
      connectionParams.shareTokenEncryptionKeySalt = db['share-token-encryption-key-salt-' + shareTokenReadWritePermissions]
      connectionParams.shareTokenReadWritePermissions = shareTokenReadWritePermissions
    } else {
      connectionParams.dbNameHash = userDb['database-name-hash']
      const dbKey = userDb['encrypted-db-key']

      // user must call getDatabases() first to set the db key
      if (!dbKey && !plaintextDbKey) throw { status: statusCodes['Not Found'], error: 'Database key not found' }
      connectionParams.dbKey = dbKey
      connectionParams.plaintextDbKey = plaintextDbKey

      // user must have the correct public key saved to access database
      if (!plaintextDbKey && userDb['recipient-ecdsa-public-key'] !== user['ecdsa-public-key']) throw {
        status: statusCodes['Not Found'], error: 'Database not found'
      }
    }

    if (connections.openDatabase(connectionParams)) {
      return responseBuilder.successResponse('Success!')
    } else {
      throw new Error('Unable to open database')
    }
  } catch (e) {
    const message = 'Failed to open database by database ID'

    if (e.status && e.error) {
      logger.child({ ...logChildObject, statusCode: e.status, err: e.error }).info(message)
      return responseBuilder.errorResponse(e.status, e.error)
    } else {
      const statusCode = statusCodes['Internal Server Error']
      logger.child({ ...logChildObject, statusCode, err: e }).warn(message)
      return responseBuilder.errorResponse(statusCode, message)
    }
  }
}

const _queryUserDatabases = async (userId, nextPageToken) => {
  if (!nextPageToken) {
    const cached = cache.userDatabasesByUserId.get(userId)
    if (cached !== undefined) {
      return { Items: cached.items.slice() }
    }
  }

  const ver = !nextPageToken ? cache.userDatabasesByUserId.getVersion() : null
  const userDatabasesParams = {
    TableName: setup.userDatabaseTableName,
    KeyConditionExpression: '#userId = :userId',
    ExpressionAttributeNames: {
      '#userId': 'user-id',
    },
    ExpressionAttributeValues: {
      ':userId': userId
    }
  }

  if (nextPageToken) {
    userDatabasesParams.ExclusiveStartKey = nextPageTokenToLastEvaluatedKey(nextPageToken)
  }

  const ddbClient = connection.ddbClient()
  const userDbsResponse = await ddbClient.query(userDatabasesParams).promise()

  if (!nextPageToken && userDbsResponse && !userDbsResponse.LastEvaluatedKey) {
    const items = userDbsResponse.Items || []
    cache.userDatabasesByUserId.setIfUnchanged(userId, cache.buildUserDatabasesByUserEntry(items), ver)
  }

  return userDbsResponse
}

const _getFinalResultForGetDatabases = (databases, userId, userDbs, owners, user, senders) => {
  return databases.map((db, i) => {
    if (!db) return null
    const isOwner = db['owner-id'] === userId
    const userDb = userDbs[i]

    const owner = owners[i]
    if (!owner || owner.deleted) {
      // do not return database with a deleted owner
      return null
    } else if (!db['plaintext-db-key'] && (owner['rotated-keys'] || user['rotated-keys'])) {
      // databases stored with plaintext db key should always be accessible, but if either owner or user has rotated keys,
      // need to make sure only returning databases user should be able to access

      // do not return database if owner has rotated their keys since creating database
      const ownerFingerprint = crypto.sha256.hash(Buffer.from(owner['ecdsa-public-key'], 'base64')).toString('base64')
      if (db['owner-fingerprint'] !== ownerFingerprint) {
        return null
      }

      // do not return database if user has rotated their keys since receiving access to database
      if (!isOwner && userDb['recipient-ecdsa-public-key'] !== user['ecdsa-public-key']) {
        return null
      }
    }

    return {
      databaseName: db['database-name'],
      databaseId: db['database-id'],

      isOwner,
      readOnly: isOwner ? false : userDb['read-only'],
      resharingAllowed: isOwner ? true : userDb['resharing-allowed'],
      databaseNameHash: userDb['database-name-hash'],
      senderUsername: (senders[i] && !senders[i].deleted) ? senders[i].username : undefined,
      senderEcdsaPublicKey: userDb['sender-ecdsa-public-key'],
      plaintextDbKey: db['plaintext-db-key'],

      // if already has access to database
      encryptedDbKey: userDb['encrypted-db-key'],

      // if still does not have access to database
      sharedEncryptedDbKey: userDb['shared-encrypted-db-key'],
      wrappedDbKey: userDb['wrapped-db-key'],
      ephemeralPublicKey: userDb['ephemeral-public-key'],
      signedEphemeralPublicKey: userDb['signed-ephemeral-public-key'],
    }
  })
}

const _getUserDbsForGetDatabases = async (userId, nextPageToken, databaseId, dbNameHash) => {
  let userDbsResponse
  if (!databaseId && !dbNameHash) {
    userDbsResponse = await _queryUserDatabases(userId, nextPageToken)
  } else if (databaseId) {
    const userDb = await _getUserDatabaseByUserIdAndDatabaseId(userId, databaseId)
    userDbsResponse = { Items: userDb ? [userDb] : [] }
  } else {
    const userDb = await _getUserDatabase(userId, dbNameHash)
    userDbsResponse = { Items: userDb ? [userDb] : [] }
  }
  return userDbsResponse
}

const _getUsersMetadataMap = async (userIds) => {
  const uniqueIds = []
  const seen = new Set()
  for (let i = 0; i < userIds.length; i++) {
    const id = userIds[i]
    if (id && !seen.has(id)) {
      seen.add(id)
      uniqueIds.push(id)
    }
  }

  const users = await Promise.all(uniqueIds.map(id => userController.getUserMetadataByUserId(id)))
  const usersById = {}
  for (let i = 0; i < uniqueIds.length; i++) {
    if (users[i]) usersById[uniqueIds[i]] = users[i]
  }
  return usersById
}

exports.getDatabases = async function (logChildObject, userId, nextPageToken, databaseId, dbNameHash) {
  try {
    const [userDbsResponse, user] = await Promise.all([
      _getUserDbsForGetDatabases(userId, nextPageToken, databaseId, dbNameHash),
      userController.getUserMetadataByUserId(userId),
    ])
    const userDbs = userDbsResponse.Items

    const dbIds = userDbs.map(userDb => userDb['database-id'])
    const senderIds = userDbs.map(userDb => userDb['sender-id'])

    const [databasesById, sendersById] = await Promise.all([
      batchGetDatabaseMetadataByIds(dbIds),
      _getUsersMetadataMap(senderIds),
    ])

    const databases = userDbs.map(userDb => databasesById[userDb['database-id']] || null)
    const senders = userDbs.map(userDb => (userDb['sender-id'] ? sendersById[userDb['sender-id']] : undefined))

    // used to make sure not returning databases with deleted owner
    const missingOwnerIds = []
    for (let i = 0; i < databases.length; i++) {
      const db = databases[i]
      if (!db) continue
      const ownerId = db['owner-id']
      if (ownerId !== userId && !sendersById[ownerId]) {
        missingOwnerIds.push(ownerId)
      }
    }
    const extraOwnersById = missingOwnerIds.length > 0 ? await _getUsersMetadataMap(missingOwnerIds) : {}

    const owners = databases.map(db => {
      if (!db) return null
      const ownerId = db['owner-id']
      if (ownerId === userId) return user
      return sendersById[ownerId] || extraOwnersById[ownerId] || null
    })

    const finalResult = {
      databases: _getFinalResultForGetDatabases(databases, userId, userDbs, owners, user, senders).filter(finalDb => finalDb !== null),
      nextPageToken: userDbsResponse.LastEvaluatedKey && lastEvaluatedKeyToNextPageToken(userDbsResponse.LastEvaluatedKey)
    }

    return responseBuilder.successResponse(finalResult)
  } catch (e) {
    logChildObject.err = e
    return responseBuilder.errorResponse(
      statusCodes['Internal Server Error'],
      'Failed to get databases'
    )
  }
}

const _getAllUserDatabasesForDb = async function (dbId) {
  const cached = cache.userDatabasesByDbId.get(dbId)
  if (cached !== undefined) {
    return { complete: true, items: cached.items.slice() }
  }

  const ver = cache.userDatabasesByDbId.getVersion()
  const params = {
    TableName: setup.userDatabaseTableName,
    IndexName: setup.userDatabaseIdIndex,
    KeyConditionExpression: '#dbId = :dbId',
    ExpressionAttributeNames: {
      '#dbId': 'database-id',
    },
    ExpressionAttributeValues: {
      ':dbId': dbId,
    },
  }

  const ddbClient = connection.ddbClient()
  const response = await ddbClient.query(params).promise()

  if (response && response.LastEvaluatedKey) {
    return { complete: false }
  }

  const items = (response && response.Items) || []
  if (items.length > 0) {
    cache.userDatabasesByDbId.setIfUnchanged(dbId, cache.buildUserDatabasesByDbEntry(items), ver)
  }

  return { complete: true, items }
}

const _queryOtherUserDatabases = async function (dbId, userId, nextPageTokenLessThanUserId, nextPageTokenMoreThanUserId) {
  const otherUserDatabasesLessThanUserIdParams = {
    TableName: setup.userDatabaseTableName,
    IndexName: setup.userDatabaseIdIndex,
    // Condition operator != is not supported, must make separate queries using < and >
    KeyConditionExpression: '#dbId = :dbId and #userId < :userId',
    ExpressionAttributeNames: {
      '#dbId': 'database-id',
      '#userId': 'user-id'
    },
    ExpressionAttributeValues: {
      ':dbId': dbId,
      ':userId': userId
    },
  }

  const otherUserDatabasesMoreThanUserIdParams = {
    ...otherUserDatabasesLessThanUserIdParams,
    KeyConditionExpression: '#dbId = :dbId and #userId > :userId',
  }

  if (nextPageTokenLessThanUserId) {
    otherUserDatabasesLessThanUserIdParams.ExclusiveStartKey = nextPageTokenToLastEvaluatedKey(nextPageTokenLessThanUserId)
  }

  if (nextPageTokenMoreThanUserId) {
    otherUserDatabasesMoreThanUserIdParams.ExclusiveStartKey = nextPageTokenToLastEvaluatedKey(nextPageTokenMoreThanUserId)
  }

  const ddbClient = connection.ddbClient()
  const [otherUserDbsLessThanResponse, otherUserDbsMoreThanResponse] = await Promise.all([
    ddbClient.query(otherUserDatabasesLessThanUserIdParams).promise(),
    ddbClient.query(otherUserDatabasesMoreThanUserIdParams).promise(),
  ])

  const otherUserDbsLessThan = (otherUserDbsLessThanResponse && otherUserDbsLessThanResponse.Items) || []
  const otherUserDbsMoreThan = (otherUserDbsMoreThanResponse && otherUserDbsMoreThanResponse.Items) || []

  return {
    otherUserDatabases: otherUserDbsLessThan.concat(otherUserDbsMoreThan),
    nextPageTokenLessThanUserId: otherUserDbsLessThanResponse && otherUserDbsLessThanResponse.LastEvaluatedKey
      && lastEvaluatedKeyToNextPageToken(otherUserDbsLessThanResponse.LastEvaluatedKey),
    nextPageTokenMoreThanUserId: otherUserDbsMoreThanResponse && otherUserDbsMoreThanResponse.LastEvaluatedKey
      && lastEvaluatedKeyToNextPageToken(otherUserDbsMoreThanResponse.LastEvaluatedKey),
  }
}

exports.getDatabaseUsers = async function (logChildObject, userId, databaseId, databaseNameHash,
  nextPageTokenLessThanUserId, nextPageTokenMoreThanUserId
) {
  try {
    logChildObject.databaseId = databaseId
    logChildObject.databaseNameHash = databaseNameHash

    let userDatabase
    let database
    let otherUserDatabases
    let resultNextPageTokenLessThan
    let resultNextPageTokenMoreThan

    if (!nextPageTokenLessThanUserId && !nextPageTokenMoreThanUserId) {
      const [allUserDbsResult, db] = await Promise.all([
        _getAllUserDatabasesForDb(databaseId),
        getDatabaseMetadataById(databaseId),
      ])
      database = db

      if (allUserDbsResult.complete) {
        otherUserDatabases = []
        for (let i = 0; i < allUserDbsResult.items.length; i++) {
          const item = allUserDbsResult.items[i]
          if (item['user-id'] === userId) {
            if (item['database-name-hash'] === databaseNameHash) {
              userDatabase = item
            }
          } else {
            otherUserDatabases.push(item)
          }
        }

        if (!userDatabase || !database || userDatabase['database-id'] !== databaseId) throw {
          status: statusCodes['Not Found'],
          error: { message: 'Database not found' }
        }
      } else {
        userDatabase = await _getUserDatabase(userId, databaseNameHash)
        if (!userDatabase || !database || userDatabase['database-id'] !== databaseId) throw {
          status: statusCodes['Not Found'],
          error: { message: 'Database not found' }
        }

        const otherResult = await _queryOtherUserDatabases(databaseId, userId, nextPageTokenLessThanUserId, nextPageTokenMoreThanUserId)
        otherUserDatabases = otherResult.otherUserDatabases
        resultNextPageTokenLessThan = otherResult.nextPageTokenLessThanUserId
        resultNextPageTokenMoreThan = otherResult.nextPageTokenMoreThanUserId
      }
    } else {
      const [userDb, db] = await Promise.all([
        _getUserDatabase(userId, databaseNameHash),
        getDatabaseMetadataById(databaseId),
      ])
      userDatabase = userDb
      database = db

      if (!userDatabase || !database || userDatabase['database-id'] !== databaseId) throw {
        status: statusCodes['Not Found'],
        error: { message: 'Database not found' }
      }

      const otherResult = await _queryOtherUserDatabases(databaseId, userId, nextPageTokenLessThanUserId, nextPageTokenMoreThanUserId)
      otherUserDatabases = otherResult.otherUserDatabases
      resultNextPageTokenLessThan = otherResult.nextPageTokenLessThanUserId
      resultNextPageTokenMoreThan = otherResult.nextPageTokenMoreThanUserId
    }

    const otherDatabaseUsers = await Promise.all(
      otherUserDatabases.map(otherUserDb => userController.getUserMetadataByUserId(otherUserDb['user-id']))
    )

    const usersByUserId = {}
    otherDatabaseUsers.forEach(user => {
      if (user) usersByUserId[user['user-id']] = user
    })

    const finalResult = {
      users: otherDatabaseUsers.map((user, i) => {
        if (!user || user.deleted) return null

        const otherUserDb = otherUserDatabases[i]
        const isOwner = database['owner-id'] === user['user-id']

        // make sure user still has access to database. No need to check if owner still does since already checked in .getDatabases()
        if (!database['plaintext-db-key'] && !isOwner && otherUserDb['recipient-ecdsa-public-key'] !== user['ecdsa-public-key']) {
          return null
        }

        const isChild = userId === otherUserDb['sender-id'] // user sent database to this user
        const isParent = userDatabase['sender-id'] === otherUserDb['user-id'] // user received database from this user
        const senderId = otherUserDb['sender-id']

        return {
          username: user['username'],
          isOwner,
          senderUsername: (usersByUserId[senderId] && !usersByUserId[senderId].deleted) ? usersByUserId[senderId].username : undefined,
          readOnly: isOwner ? false : otherUserDb['read-only'],
          resharingAllowed: isOwner ? true : otherUserDb['resharing-allowed'],

          // used to verify other user with access to the database
          verificationValues: {
            sentSignature: otherUserDb['sent-signature'],
            receivedSignature: otherUserDb['received-signature'],
            senderEcdsaPublicKey: otherUserDb['sender-ecdsa-public-key'],
            recipientEcdsaPublicKey: otherUserDb['recipient-ecdsa-public-key'],

            // used to verify the requesting user sent the database to this user
            isChild,

            // the folowing additional values are used to verify the requesting user received the database from this user
            mySentSignature: isParent && userDatabase['sent-signature'],
            myReceivedSignature: isParent && userDatabase['received-signature'],
            mySenderEcdsaPublicKey: isParent && userDatabase['sender-ecdsa-public-key'],
          }
        }
      }).filter(user => user !== null),
      nextPageTokenLessThanUserId: resultNextPageTokenLessThan,
      nextPageTokenMoreThanUserId: resultNextPageTokenMoreThan,
    }

    return responseBuilder.successResponse(finalResult)
  } catch (e) {
    logChildObject.err = e

    if (e.status && e.error) {
      return responseBuilder.errorResponse(e.status, e.error.message)
    } else {
      return responseBuilder.errorResponse(
        statusCodes['Internal Server Error'],
        'Failed to get database users'
      )
    }
  }
}

const _getUserDatabaseOverWebSocket = async function (logChildObject, userDbDdbQuery, internalServerErrorLog) {
  try {
    const userDb = await userDbDdbQuery()
    if (!userDb) return responseBuilder.errorResponse(statusCodes['Not Found'], { message: 'DatabaseNotFound' })

    return responseBuilder.successResponse({
      encryptedDbKey: userDb['encrypted-db-key'],
      dbId: userDb['database-id'],
      dbNameHash: userDb['database-name-hash'],

    })
  } catch (e) {
    logChildObject.err = e
    return responseBuilder.errorResponse(
      statusCodes['Internal Server Error'],
      internalServerErrorLog
    )
  }
}

exports.getUserDatabaseByDbNameHash = async function (logChildObject, userId, dbNameHash) {
  const userDbDdbQuery = () => _getUserDatabase(userId, dbNameHash)
  const internalServerErrorLog = 'Failed to get user database by db name hash'
  const response = await _getUserDatabaseOverWebSocket(logChildObject, userDbDdbQuery, internalServerErrorLog)
  return response
}

exports.getUserDatabaseByDatabaseId = async function (logChildObject, userId, databaseId) {
  const userDbDdbQuery = () => _getUserDatabaseByUserIdAndDatabaseId(userId, databaseId)
  const internalServerErrorLog = 'Failed to get user database by db id'
  const response = await _getUserDatabaseOverWebSocket(logChildObject, userDbDdbQuery, internalServerErrorLog)
  return response
}

const _setUserForWriteAccess = function (username, userPromiseIndexes, users) {
  const promiseIndex = userPromiseIndexes[username]
  const user = users[promiseIndex]

  if (!user || user['deleted']) throw {
    status: statusCodes['Not Found'],
    error: { message: 'UserNotFound', username }
  }

  return { userId: user['user-id'], username }
}

const _getUsersForWriteAccess = function (users, appId, userPromises, userPromiseIndexes) {
  if (users.length > MAX_USERS_ALLOWED_FOR_ACCESS_CONTROL) throw {
    status: statusCodes['Bad Request'],
    error: { message: 'WriteAccessUsersExceedMax', max: MAX_USERS_ALLOWED_FOR_ACCESS_CONTROL }
  }

  for (const u of users) {
    const username = u.username.toLowerCase()
    if (typeof userPromiseIndexes[username] !== 'number') {
      userPromiseIndexes[username] = userPromises.push(userController.getUserMetadataByUsername(appId, username)) - 1
    }
  }
}

const _setUsersForWriteAccess = async function (transaction, appId) {
  const { command } = transaction

  const userPromises = []
  const userPromiseIndexes = {}

  if (command === 'Insert' || command === 'Update') {
    const { writeAccess } = transaction

    if (writeAccess && writeAccess.users) {
      _getUsersForWriteAccess(writeAccess.users, appId, userPromises, userPromiseIndexes)
      const users = await Promise.all(userPromises)
      transaction.writeAccess.users = writeAccess.users.map(u => _setUserForWriteAccess(u.username.toLowerCase(), userPromiseIndexes, users))
    }
  } else if (command === 'BatchTransaction') {
    const { operations } = transaction
    for (const op of operations) {
      const users = op.writeAccess && op.writeAccess.users
      if (users && (op.command === 'Insert' || op.command === 'Update')) {
        _getUsersForWriteAccess(users, appId, userPromises, userPromiseIndexes)
      }
    }

    const users = await Promise.all(userPromises)

    transaction.operations = operations.map(op => {
      const { writeAccess } = op
      return (writeAccess && writeAccess.users)
        ? {
          ...op,
          writeAccess: {
            ...writeAccess,
            users: writeAccess.users.map(u => _setUserForWriteAccess(u.username.toLowerCase(), userPromiseIndexes, users))
          }
        }
        : { ...op }
    })
  }
}

const _incrementSeqNo = async function (transaction, databaseId) {
  const incrementSeqNoParams = {
    TableName: setup.databaseTableName,
    Key: {
      'database-id': databaseId
    },
    UpdateExpression: 'add #nextSeqNumber :num',
    ExpressionAttributeNames: {
      '#nextSeqNumber': 'next-seq-number'
    },
    ExpressionAttributeValues: {
      ':num': 1
    },
    ReturnValues: 'UPDATED_NEW'
  }

  // atomically increments and gets the next sequence number for the database
  try {
    const ddbClient = connection.ddbClient()
    const db = await ddbClient.update(incrementSeqNoParams).promise()
    transaction['sequence-no'] = db.Attributes['next-seq-number']
    transaction['creation-date'] = new Date().toISOString()
    connections.recordHighestKnownSeqNo(databaseId, transaction['sequence-no'])
  } catch (e) {
    throw new Error(`Failed to increment sequence number with ${e}.`)
  }
}

const putTransaction = async function (transaction, userId, appId, connectionId, databaseId) {
  if (!connections.isDatabaseOpen(userId, connectionId, databaseId)) throw {
    status: statusCodes['Bad Request'],
    error: { name: 'DatabaseNotOpen' }
  }

  const shareTokenReadWritePermissions = connections.getShareTokenReadWritePermissionsFromConnection(userId, connectionId, databaseId)

  // can be determined now, but not needed until later
  const userPromise = userController.getUserMetadataByUserId(userId)

  // incrementeSeqNo is only thing that needs to be done here, but making requests async to keep the
  // time for successful putTransaction low
  const [userDb, db] = await Promise.all([
    !shareTokenReadWritePermissions && _getUserDatabaseByUserIdAndDatabaseId(userId, databaseId),
    shareTokenReadWritePermissions && getDatabaseMetadataById(databaseId),
    _setUsersForWriteAccess(transaction, appId),
    _incrementSeqNo(transaction, databaseId)
  ])

  const ddbClient = connection.ddbClient()

  transaction['user-id'] = userId

  try {
    if (!userDb && !db) {
      throw {
        status: statusCodes['Not Found'],
        error: { name: 'DatabaseNotFound' }
      }
    } else if (shareTokenReadWritePermissions ? shareTokenReadWritePermissions === 'read-only' : userDb['read-only']) {
      throw {
        status: statusCodes['Forbidden'],
        error: { name: 'DatabaseIsReadOnly' }
      }
    } else {

      // write the transaction using the next sequence number
      const params = {
        TableName: setup.transactionsTableName,
        Item: transaction,
        ConditionExpression: 'attribute_not_exists(#databaseId)',
        ExpressionAttributeNames: {
          '#databaseId': 'database-id'
        }
      }

      await ddbClient.put(params).promise()
      connections.recordHighestKnownSeqNo(databaseId, transaction['sequence-no'])
    }
  } catch (e) {
    // best effort rollback - if the rollback fails here, it will get attempted again when the transactions are read
    await rollbackAttempt(transaction, ddbClient)

    if (e.status && e.error) throw e
    else throw new Error(`Failed to put transaction with ${e}.`)
  }

  // username is put on the transaction for transmitting,
  // but not for storing.
  transaction['username'] = (await userPromise).username

  // notify all websocket connections that there's a database change
  connections.push(transaction)

  // broadcast transaction to all peers so they also push to their connected clients
  peers.broadcastTransaction(transaction, userId, connectionId)

  return transaction['sequence-no']
}

const rollbackAttempt = async function (transaction, ddbClient) {
  const rollbackParams = {
    TableName: setup.transactionsTableName,
    Item: {
      'database-id': transaction['database-id'],
      'sequence-no': transaction['sequence-no'],
      'command': 'Rollback',
      'creation-date': new Date().toISOString()
    },
    ConditionExpression: 'attribute_not_exists(#databaseId)',
    ExpressionAttributeNames: {
      '#databaseId': 'database-id'
    }
  }

  try {
    await ddbClient.put(rollbackParams).promise()
  } catch (e) {
    throw new Error(`Failed to rollback with ${e}.`)
  }
}

const doCommand = async function ({ command, userId, appId, connectionId, databaseId, itemKey, encryptedItem, writeAccess,
  fileId, fileEncryptionKey, fileMetadata }) {
  if (!databaseId) return responseBuilder.errorResponse(statusCodes['Bad Request'], 'Missing database id')
  if (!itemKey) return responseBuilder.errorResponse(statusCodes['Bad Request'], 'Missing item key')

  const transaction = {
    'database-id': databaseId,
    key: itemKey,
    command,
  }

  try {
    switch (command) {
      case 'Insert':
      case 'Update': {
        transaction.record = encryptedItem
        if (writeAccess || writeAccess === false) {
          transaction.writeAccess = writeAccess
        }
        break
      }
      case 'Delete': {
        transaction.record = encryptedItem
        break
      }
      case 'UploadFile': {
        transaction['file-id'] = fileId
        transaction['file-encryption-key'] = fileEncryptionKey
        transaction['file-metadata'] = fileMetadata
        break
      }
      default: {
        throw new Error('Unknown command')
      }
    }

    const sequenceNo = await putTransaction(transaction, userId, appId, connectionId, databaseId)
    return responseBuilder.successResponse({ sequenceNo })
  } catch (e) {
    const message = `Failed to ${command}`
    const logChildObject = { userId, databaseId, command, connectionId }

    if (e.status && e.error) {
      logger.child({ ...logChildObject, statusCode: e.status, err: e.error }).info(message)
      return responseBuilder.errorResponse(e.status, e.error)
    } else {
      const statusCode = statusCodes['Internal Server Error']
      logger.child({ ...logChildObject, statusCode, err: e }).warn(message)
      return responseBuilder.errorResponse(statusCode, message)
    }
  }
}
exports.doCommand = doCommand

exports.batchTransaction = async function (userId, appId, connectionId, databaseId, operations) {
  if (!databaseId) return responseBuilder.errorResponse(statusCodes['Bad Request'], 'Missing database id')
  if (!operations || !operations.length) return responseBuilder.errorResponse(statusCodes['Bad Request'], 'Missing operations')

  if (operations.length > MAX_OPERATIONS_IN_TX) return responseBuilder.errorResponse(statusCodes['Bad Request'], {
    error: 'OperationsExceedLimit',
    limit: MAX_OPERATIONS_IN_TX
  })

  const ops = []
  for (let i = 0; i < operations.length; i++) {
    const operation = operations[i]
    const key = operation.itemKey
    const record = operation.encryptedItem
    const command = operation.command
    const writeAccess = operation.writeAccess

    if (!key) return responseBuilder.errorResponse(statusCodes['Bad Request'], `Operation ${i} missing item key`)
    if (!record) return responseBuilder.errorResponse(statusCodes['Bad Request'], `Operation ${i} missing record`)
    if (!command) return responseBuilder.errorResponse(statusCodes['Bad Request'], `Operation ${i} missing command`)

    ops.push({
      key,
      record,
      command,
      writeAccess,
    })
  }

  try {
    const command = 'BatchTransaction'

    const transaction = {
      'database-id': databaseId,
      command,
      operations: ops
    }

    const sequenceNo = await putTransaction(transaction, userId, appId, connectionId, databaseId)
    return responseBuilder.successResponse({ sequenceNo })
  } catch (e) {
    const message = 'Failed to batch transaction'
    const logChildObject = { userId, databaseId, connectionId, appId }

    if (e.status && e.error) {
      logger.child({ ...logChildObject, statusCode: e.status, err: e.error }).info(message)
      return responseBuilder.errorResponse(e.status, e.error)
    } else {
      const statusCode = statusCodes['Internal Server Error']
      logger.child({ ...logChildObject, statusCode, err: e }).warn(message)
      return responseBuilder.errorResponse(statusCode, message)
    }
  }
}

exports.initBundleUpload = async function (userId, connectionId, databaseId, bundleSeqNo) {
  let logChildObject = {}
  try {
    logChildObject = { userId, connectionId, databaseId, bundleSeqNo }
    logger.child(logChildObject).info('Initializing bundle upload')

    if (!databaseId) throw { status: statusCodes['Bad Request'], error: { message: 'Missing database id' } }

    if (!connections.isDatabaseOpen(userId, connectionId, databaseId)) {
      return responseBuilder.errorResponse(statusCodes['Bad Request'], 'Database not open')
    }

    const database = await findDatabaseByDatabaseId(databaseId)
    if (!database) throw { status: statusCodes['Not Found'], message: 'Database not found' }

    const lastBundleSeqNo = database['bundle-seq-no']
    if (lastBundleSeqNo >= bundleSeqNo) {
      throw { status: statusCodes['Bad Request'], message: 'Bundle sequence no must be greater than current bundle' }
    }

    if (database['owner-id'] !== userId) {
      throw { status: statusCodes['Forbidden'], message: 'Only owner can bundle' }
    }

    // generate a new unique ID for this bundle upload
    const bundleId = uuidv4()

    // cache the bundle ID so server knows user is in the process of uploading this bundle
    connections.cacheToken(userId, databaseId + bundleSeqNo + bundleId)
    logChildObject.bundleId = bundleId

    logger.child(logChildObject).info('Initialized bundle upload')

    return responseBuilder.successResponse({ bundleId })
  } catch (e) {
    logChildObject.err = e

    logger.child(logChildObject).warn('Failed to init bundle upload')

    if (e.status && e.error) return responseBuilder.errorResponse(e.status, e.error.message)
    else return responseBuilder.errorResponse(statusCodes['Internal Server Error'], 'Failed to init bundle upload')
  }
}

const cleanupSupersededBundles = async function (databaseId) {
  if (process.env.USERBASE_DISABLE_BUNDLE_CLEANUP === '1') {
    return { skipped: true, reason: 'disabled', deletedCount: 0, wouldDeleteCount: 0, dryRun: false, allSupersededCleaned: false }
  }

  if (!databaseId || typeof databaseId !== 'string') {
    return { skipped: true, reason: 'invalid-database-id', deletedCount: 0, wouldDeleteCount: 0, dryRun: false, allSupersededCleaned: false }
  }

  const dryRun = process.env.USERBASE_BUNDLE_CLEANUP_DRY_RUN === '1'
  const graceMs = getBundleCleanupGraceMs()

  // ALWAYS re-read fresh from DynamoDB (bypassing cache) before deleting anything
  const database = await findDatabaseByDatabaseId(databaseId)
  if (!database) {
    return { skipped: true, reason: 'database-not-found', deletedCount: 0, wouldDeleteCount: 0, dryRun, allSupersededCleaned: false }
  }

  const currentBundleSeqNo = database['bundle-seq-no']
  if (typeof currentBundleSeqNo !== 'number' || !Number.isSafeInteger(currentBundleSeqNo) || currentBundleSeqNo <= 0) {
    return { skipped: true, reason: 'no-active-bundle', deletedCount: 0, wouldDeleteCount: 0, dryRun, allSupersededCleaned: true }
  }

  // Strictly only touch database-states bucket (NEVER files bucket, NEVER DynamoDB transactions)
  const bucketName = setup.getDbStatesBucketName()
  const prefix = `${databaseId}/`
  const s3 = setup.s3()

  const prefixGroups = new Map() // bundleSeqNo -> { seqNo, keys: [], newestLastModifiedMs, hasInvalidLastModified }
  const listParams = {
    Bucket: bucketName,
    Prefix: prefix,
  }

  let listResponse
  do {
    listResponse = await s3.listObjectsV2(listParams).promise()
    const contents = (listResponse && listResponse.Contents) || []

    for (let i = 0; i < contents.length; i++) {
      const obj = contents[i]
      if (!obj || typeof obj.Key !== 'string') continue
      if (obj.Key.indexOf(prefix) !== 0) continue

      const remainder = obj.Key.slice(prefix.length)
      const slashIdx = remainder.indexOf('/')
      if (slashIdx <= 0) continue

      const seqStr = remainder.slice(0, slashIdx)
      // Strictly parse positive base-10 integer only; skip unrecognized prefixes
      if (!STRICT_POSITIVE_INT_REGEX.test(seqStr)) continue
      const seqNo = Number(seqStr)
      if (!Number.isSafeInteger(seqNo)) continue

      let group = prefixGroups.get(seqNo)
      if (!group) {
        group = {
          seqNo,
          keys: [],
          newestLastModifiedMs: -Infinity,
          hasInvalidLastModified: false,
        }
        prefixGroups.set(seqNo, group)
      }

      group.keys.push(obj.Key)

      if (!obj.LastModified) {
        group.hasInvalidLastModified = true
      } else {
        const lmMs = new Date(obj.LastModified).getTime()
        if (!Number.isFinite(lmMs)) {
          group.hasInvalidLastModified = true
        } else if (lmMs > group.newestLastModifiedMs) {
          group.newestLastModifiedMs = lmMs
        }
      }
    }

    listParams.ContinuationToken = listResponse && listResponse.IsTruncated ? listResponse.NextContinuationToken : undefined
  } while (listParams.ContinuationToken)

  const now = Date.now()
  const keysToDelete = []
  let hasSupersededWithinGrace = false

  for (const group of prefixGroups.values()) {
    // NEVER delete active bundle or any newer in-flight bundle upload
    if (group.seqNo >= currentBundleSeqNo) continue

    // NEVER delete any prefix where ANY object is newer than grace period or has missing/invalid LastModified
    if (group.hasInvalidLastModified || (now - group.newestLastModifiedMs) < graceMs) {
      hasSupersededWithinGrace = true
      continue
    }

    for (let i = 0; i < group.keys.length; i++) {
      keysToDelete.push(group.keys[i])
    }
  }

  if (keysToDelete.length === 0) {
    return {
      skipped: false,
      deletedCount: 0,
      wouldDeleteCount: 0,
      dryRun,
      allSupersededCleaned: !hasSupersededWithinGrace,
    }
  }

  if (dryRun) {
    logger.child({
      databaseId,
      currentBundleSeqNo,
      graceMs,
      dryRun: true,
      wouldDeleteCount: keysToDelete.length,
      sampleKeys: keysToDelete.slice(0, 10),
    }).info('Dry-run: would delete superseded S3 bundle objects')

    return {
      skipped: false,
      deletedCount: 0,
      wouldDeleteCount: keysToDelete.length,
      dryRun: true,
      allSupersededCleaned: false,
    }
  }

  for (let i = 0; i < keysToDelete.length; i += S3_DELETE_OBJECTS_MAX_KEYS) {
    const batch = keysToDelete.slice(i, i + S3_DELETE_OBJECTS_MAX_KEYS)
    await s3.deleteObjects({
      Bucket: bucketName,
      Delete: {
        Objects: batch.map(Key => ({ Key })),
        Quiet: true,
      },
    }).promise()

    for (let j = 0; j < batch.length; j++) {
      await diskCache.del(diskCache.NAMESPACES.DB_STATES, batch[j])
    }
  }

  // Clear last-metered-bundle-seq-no so nightly meter re-measures reduced db-states-size accurately
  try {
    await connection.ddbClient().update({
      TableName: setup.databaseTableName,
      Key: { 'database-id': databaseId },
      UpdateExpression: 'REMOVE #lastMeteredBundleSeqNo',
      ConditionExpression: 'attribute_exists(#dbId)',
      ExpressionAttributeNames: {
        '#dbId': 'database-id',
        '#lastMeteredBundleSeqNo': 'last-metered-bundle-seq-no',
      },
    }).promise()
  } catch (e) {
    logger.child({ databaseId, err: e }).warn('Failed to clear last-metered-bundle-seq-no after bundle cleanup')
  }

  logger.child({
    databaseId,
    currentBundleSeqNo,
    deletedCount: keysToDelete.length,
  }).info('Deleted superseded S3 bundle objects')

  return {
    skipped: false,
    deletedCount: keysToDelete.length,
    wouldDeleteCount: keysToDelete.length,
    dryRun: false,
    allSupersededCleaned: !hasSupersededWithinGrace,
  }
}
exports.cleanupSupersededBundles = cleanupSupersededBundles

exports.uploadBundleChunk = async function (req, res) {
  let logChildObject = {}
  try {
    const { userId, databaseId, bundleId, chunkNumber, seqNo } = req.query
    logChildObject = { userId, databaseId, bundleId, chunkNumber, bundleSeqNo: seqNo }

    const bundleSeqNo = Number(seqNo)
    const chunkNo = Number(chunkNumber)

    if (!bundleSeqNo || !Number.isInteger(bundleSeqNo) || bundleSeqNo <= 0) {
      throw { status: statusCodes['Bad Request'], message: 'Missing bundle sequence number' }
    }
    if (!Number.isInteger(chunkNo) || chunkNo < 0) {
      throw { status: statusCodes['Bad Request'], message: 'Invalid chunk number' }
    }

    if (!connections.isTokenCached(userId, databaseId + bundleSeqNo + bundleId)) {
      throw { status: statusCodes['Bad Request'], message: 'Token expired' }
    }

    if (selfHostedConfig.isSelfHostedExportEnabled()) {
      let adminId = null
      const userSockets = connections.sockets && connections.sockets[userId]
      if (userSockets) {
        const connKeys = Object.keys(userSockets)
        for (let i = 0; i < connKeys.length; i++) {
          const c = userSockets[connKeys[i]]
          if (c && c.adminId) {
            adminId = c.adminId
            break
          }
        }
      }
      if (!adminId) {
        const user = await userController.getUserMetadataByUserId(userId)
        if (user && user['app-id']) {
          const app = await appController.getAppByAppId(user['app-id'])
          if (app && app['admin-id']) adminId = app['admin-id']
        }
      }
      if (adminId) {
        const latestAdmin = await adminController.findAdminByAdminId(adminId)
        if (selfHostedConfig.isAdminWritesFrozen(latestAdmin)) {
          throw {
            status: statusCodes['Service Unavailable'],
            message: 'Writes are temporarily frozen for self-hosted migration export.'
          }
        }
      }
    }

    const contentLength = Number(req.headers['content-length'])
    logChildObject.chunkSize = contentLength
    if (!contentLength) throw { status: statusCodes['Bad Request'], message: 'Missing chunk' }
    else if (contentLength > KB_512) throw { status: statusCodes['Bad Request'], message: 'Chunk too large' }

    const database = await findDatabaseByDatabaseId(databaseId)
    if (!database) throw { status: statusCodes['Not Found'], message: 'Database not found' }

    const lastBundleSeqNo = database['bundle-seq-no']
    if (lastBundleSeqNo >= bundleSeqNo) {
      connections.invalidateToken(userId, databaseId + bundleSeqNo + bundleId)
      throw { status: statusCodes['Bad Request'], message: 'Bundle sequence no must be greater than current bundle' }
    }

    const chunkBuffer = await _readRequestBodyWithLimit(req, KB_512)
    const s3Key = getS3DbStateChunkKey(databaseId, bundleSeqNo, bundleId, chunkNo)

    const dbStateParams = {
      Bucket: setup.getDbStatesBucketName(),
      Key: s3Key,
      Body: chunkBuffer
    }
    await setup.s3().upload(dbStateParams).promise()

    // Write-through to local disk cache only AFTER S3 upload succeeds (fail-open)
    await diskCache.put(diskCache.NAMESPACES.DB_STATES, s3Key, chunkBuffer)

    logger.child(logChildObject).info('Uploaded bundle chunk')
    return res.status(statusCodes['Success']).send()
  } catch (e) {
    logChildObject.err = e

    logger.child(logChildObject).warn('Failed to upload bundle chunk')

    if (e.status && e.error) return res.status(e.status).send(e.error.message)
    else if (e.status && e.message) return res.status(e.status).send(e.message)
    else return res.status(statusCodes['Internal Server Error']).send('Failed to upload bundle chunk')
  }
}

exports.completeBundleUpload = async function (userId, connectionId, databaseId, seqNo, bundleId, writersString, numChunks,
  encryptedBundleEncryptionKey) {
  let logChildObject = {}
  try {
    logChildObject = { userId, connectionId, databaseId, seqNo, bundleId, numChunks }
    const bundleSeqNo = Number(seqNo)
    if (!bundleSeqNo) throw { status: statusCodes['Bad Request'], message: `Missing bundle sequence number` }

    if (!connections.isTokenCached(userId, databaseId + bundleSeqNo + bundleId)) {
      throw { status: statusCodes['Bad Request'], message: 'Token expired' }
    }

    const database = await findDatabaseByDatabaseId(databaseId)
    if (!database) throw { status: statusCodes['Not Found'], message: 'Database not found' }

    const lastBundleSeqNo = database['bundle-seq-no']
    if (lastBundleSeqNo >= bundleSeqNo) {
      connections.invalidateToken(userId, databaseId + bundleSeqNo + bundleId)
      throw { status: statusCodes['Bad Request'], message: 'Bundle sequence no must be greater than current bundle' }
    }

    const writersKey = getS3DbWritersKey(databaseId, bundleSeqNo)
    const dbWritersParams = {
      Bucket: setup.getDbStatesBucketName(),
      Key: writersKey,
      Body: writersString
    }
    await setup.s3().upload(dbWritersParams).promise()

    // Write-through to local disk cache only AFTER S3 upload succeeds (fail-open)
    const writersBuffer = writersString !== undefined ? Buffer.from(String(writersString), 'utf8') : Buffer.alloc(0)
    await diskCache.put(diskCache.NAMESPACES.DB_STATES, writersKey, writersBuffer)

    const bundleParams = {
      TableName: setup.databaseTableName,
      Key: {
        'database-id': databaseId
      },
      UpdateExpression: 'set #bundleSeqNo = :bundleSeqNo, #bundleId = :bundleId, #numChunks = :numChunks, #encryptedBundleEncryptionKey = :encryptedBundleEncryptionKey',
      ConditionExpression: '(attribute_not_exists(#bundleSeqNo) or #bundleSeqNo < :bundleSeqNo)',
      ExpressionAttributeNames: {
        '#bundleSeqNo': 'bundle-seq-no',
        '#bundleId': 'bundle-id',
        '#numChunks': 'num-chunks',
        '#encryptedBundleEncryptionKey': 'encrypted-bundle-encryption-key',
      },
      ExpressionAttributeValues: {
        ':bundleSeqNo': bundleSeqNo,
        ':bundleId': bundleId,
        ':numChunks': numChunks,
        ':encryptedBundleEncryptionKey': encryptedBundleEncryptionKey,
      }
    }

    const ddbClient = connection.ddbClient()
    await ddbClient.update(bundleParams).promise()
    connections.invalidateToken(userId, databaseId + bundleSeqNo + bundleId)

    logger.child(logChildObject).info('Completed bundling database')

    // Best-effort async cleanup of superseded bundles older than grace period
    cleanupSupersededBundles(databaseId).catch(err => {
      logger.child({ databaseId, bundleSeqNo, err }).warn('Async superseded bundle cleanup failed')
    })

    return responseBuilder.successResponse({})
  } catch (e) {
    if (e && e.code === 'ConditionalCheckFailedException') {
      connections.invalidateToken(userId, databaseId + Number(seqNo) + bundleId)
    }
    logChildObject.err = e

    logger.child(logChildObject).warn('Failed to complete bundle upload')

    if (e.status && e.error) return responseBuilder.errorResponse(e.status, e.error.message)
    else return responseBuilder.errorResponse(statusCodes['Internal Server Error'], 'Failed to complete bundle upload')
  }
}

exports.getBundleWriters = async function (databaseId, bundleSeqNo) {
  if (!bundleSeqNo) {
    throw new Error('Missing bundle sequence number')
  }

  try {
    const writersKey = getS3DbWritersKey(databaseId, bundleSeqNo)
    const cached = await diskCache.get(diskCache.NAMESPACES.DB_STATES, writersKey)
    if (cached !== null) {
      return cached.toString('utf8')
    }

    const writersParams = {
      Bucket: setup.getDbStatesBucketName(),
      Key: writersKey
    }

    const writersObject = await setup.s3().getObject(writersParams).promise()
    await diskCache.put(diskCache.NAMESPACES.DB_STATES, writersKey, writersObject.Body)
    return writersObject.Body.toString()
  } catch (e) {
    throw new Error(`Failed to get bundle writers with ${e}`)
  }
}

exports.getBundleChunk = async function (databaseId, bundleSeqNo, bundleId, chunkNo) {
  if (!bundleSeqNo) throw new Error(`Missing bundle sequence number`)

  try {
    const chunkKey = getS3DbStateChunkKey(databaseId, bundleSeqNo, bundleId, chunkNo)
    const cached = await diskCache.get(diskCache.NAMESPACES.DB_STATES, chunkKey)
    if (cached !== null) {
      if (cached.byteLength > 0 && cached.byteLength % 2 === 0) {
        const aligned = cached.byteOffset % 2 === 0 ? cached : Buffer.from(cached)
        return arrayBufferToString(bufferToUint16Array(aligned))
      }
      logger.child({ databaseId, bundleSeqNo, bundleId, chunkNo, byteLength: cached.byteLength })
        .warn('Corrupt bundle chunk in disk cache; removing and falling back to S3')
      await diskCache.del(diskCache.NAMESPACES.DB_STATES, chunkKey)
    }

    const params = {
      Bucket: setup.getDbStatesBucketName(),
      Key: chunkKey
    }

    const bundleChunkObject = await setup.s3().getObject(params).promise()
    await diskCache.put(diskCache.NAMESPACES.DB_STATES, chunkKey, bundleChunkObject.Body)

    // conversion to Uint16Array before converting to string ensures string encoding
    // takes up same number of bytes as array buffer
    return arrayBufferToString(bufferToUint16Array(bundleChunkObject.Body))
  } catch (e) {
    throw new Error(`Failed to query db state chunk with ${e}`)
  }
}

exports.generateFileId = async function (logChildObject, userId, connectionId, databaseId) {
  try {
    if (!databaseId) throw { status: statusCodes['Bad Request'], error: { message: 'Missing database id' } }

    if (!connections.isDatabaseOpen(userId, connectionId, databaseId)) {
      return responseBuilder.errorResponse(statusCodes['Bad Request'], 'Database not open')
    }

    const shareTokenReadWritePermissions = connections.getShareTokenReadWritePermissionsFromConnection(userId, connectionId, databaseId)

    const userDb = !shareTokenReadWritePermissions && await _getUserDatabaseByUserIdAndDatabaseId(userId, databaseId)

    if (!shareTokenReadWritePermissions ? userDb['read-only'] : shareTokenReadWritePermissions === 'read-only') {
      throw {
        status: statusCodes['Forbidden'],
        error: { message: 'DatabaseIsReadOnly' }
      }
    }

    // generate a new unique file ID for this file
    const fileId = uuidv4()
    logChildObject.fileId = fileId

    // cache the file ID so server knows user is in the process of uploading this file
    connections.cacheToken(userId, fileId)

    return responseBuilder.successResponse({ fileId })
  } catch (e) {
    logChildObject.err = e

    if (e.status && e.error) return responseBuilder.errorResponse(e.status, e.error.message)
    else return responseBuilder.errorResponse(statusCodes['Internal Server Error'], 'Failed to generate file id')
  }
}

const _validateFileUpload = (userId, connectionId, databaseId, fileId) => {
  if (!databaseId) throw { status: statusCodes['Bad Request'], error: { message: 'Missing database id' } }

  if (!connections.isDatabaseOpen(userId, connectionId, databaseId)) {
    return responseBuilder.errorResponse(statusCodes['Bad Request'], 'Database not open')
  }

  // server makes sure user is already in the process of uploading this exact file
  if (!connections.isTokenCached(userId, fileId)) {
    throw { status: statusCodes['Not Found'], error: { message: 'File not found' } }
  }
}

const uploadFileChunk = async function (logChildObject, userId, connectionId, databaseId, chunkEncryptionKey, chunk, chunkNumber, fileId) {
  logChildObject.databaseId = databaseId
  logChildObject.fileId = fileId
  logChildObject.chunkNumber = chunkNumber

  if (!chunk) throw { status: statusCodes['Bad Request'], error: { message: 'Missing chunk' } }
  if (!chunkEncryptionKey) throw { status: statusCodes['Bad Request'], error: { message: 'Missing chunk encryption key' } }
  if (typeof chunkNumber !== 'number') throw { status: statusCodes['Bad Request'], error: { message: 'Missing chunk number' } }

  _validateFileUpload(userId, connectionId, databaseId, fileId)

  const fileKey = getS3FileChunkKey(databaseId, fileId, chunkNumber)
  const fileChunkBody = Buffer.concat([
    // necessary multi-step type conversion to maintain size of array buffer
    new Uint8Array(new Uint16Array(stringToArrayBuffer(chunkEncryptionKey))),
    new Uint8Array(new Uint16Array(stringToArrayBuffer(chunk)))
  ])

  const fileChunkParams = {
    Bucket: setup.getFilesBucketName(),
    Key: fileKey,
    Body: fileChunkBody
  }

  logger.child(logChildObject).info('Uploading file chunk')
  const s3 = setup.s3()
  await s3.upload(fileChunkParams).promise()

  // Write-through to local disk cache only AFTER S3 upload succeeds (fail-open)
  await diskCache.put(diskCache.NAMESPACES.FILES, fileKey, fileChunkBody)

  return fileId
}

exports.uploadFileChunk = async function (logChildObject, userId, connectionId, databaseId, chunkEncryptionKey, chunk, chunkNumber, fileId) {
  try {
    await uploadFileChunk(logChildObject, userId, connectionId, databaseId, chunkEncryptionKey, chunk, chunkNumber, fileId)
    return responseBuilder.successResponse({ fileId })
  } catch (e) {
    logChildObject.err = e

    if (e.status && e.error) return responseBuilder.errorResponse(e.status, e.error.message)
    else return responseBuilder.errorResponse(statusCodes['Internal Server Error'], 'Failed to upload file chunk')
  }
}

exports.completeFileUpload = async function (logChildObject, userId, appId, connectionId, databaseId, fileId, fileEncryptionKey, itemKey, fileMetadata) {
  try {
    logChildObject.databaseId = databaseId
    logChildObject.fileId = fileId

    _validateFileUpload(userId, connectionId, databaseId, fileId)

    // places transaction in transaction log to attach file to an item
    const command = 'UploadFile'
    const response = await doCommand({ command, userId, appId, connectionId, databaseId, itemKey, fileId, fileEncryptionKey, fileMetadata })
    return response
  } catch (e) {
    logChildObject.err = e

    if (e.status && e.error) return responseBuilder.errorResponse(e.status, e.error.message)
    else return responseBuilder.errorResponse(statusCodes['Internal Server Error'], 'Failed to complete file upload')
  }
}

const getChunk = async function (userId, connectionId, databaseId, fileId, chunkNumber) {
  if (!databaseId) throw { status: statusCodes['Bad Request'], error: { message: 'Missing database id' } }
  if (!fileId) throw { status: statusCodes['Bad Request'], error: { message: 'Missing file id' } }
  if (typeof chunkNumber !== 'number') throw { status: statusCodes['Bad Request'], error: { message: 'Missing chunk number' } }

  if (!connections.isDatabaseOpen(userId, connectionId, databaseId)) {
    throw { status: statusCodes['Bad Request'], error: { message: 'Database not open' } }
  }

  const CHUNK_ENCRYPTION_KEY_BYTE_LENGTH = 60
  const fileKey = getS3FileChunkKey(databaseId, fileId, chunkNumber)
  let bodyBuffer = await diskCache.get(diskCache.NAMESPACES.FILES, fileKey)

  if (bodyBuffer !== null && bodyBuffer.length < CHUNK_ENCRYPTION_KEY_BYTE_LENGTH) {
    logger.child({ databaseId, fileId, chunkNumber, byteLength: bodyBuffer.length })
      .warn('Corrupt file chunk in disk cache; removing and falling back to S3')
    await diskCache.del(diskCache.NAMESPACES.FILES, fileKey)
    bodyBuffer = null
  }

  if (bodyBuffer === null) {
    const params = {
      Bucket: setup.getFilesBucketName(),
      Key: fileKey,
    }
    const s3 = setup.s3()
    const result = await s3.getObject(params).promise()
    bodyBuffer = result.Body
    await diskCache.put(diskCache.NAMESPACES.FILES, fileKey, bodyBuffer)
  }

  const chunkEncryptionKeyBuffer = bodyBuffer.slice(0, CHUNK_ENCRYPTION_KEY_BYTE_LENGTH)
  const chunkBuffer = bodyBuffer.slice(CHUNK_ENCRYPTION_KEY_BYTE_LENGTH)

  return {
    // reverse multi-step type conversion done at upload
    chunkEncryptionKey: arrayBufferToString(new Uint16Array(new Uint8Array(chunkEncryptionKeyBuffer))),
    chunk: arrayBufferToString(new Uint16Array(new Uint8Array(chunkBuffer))),
  }
}

exports.getChunk = async function (logChildObject, userId, connectionId, databaseId, fileId, chunkNumber) {
  try {
    logChildObject.databaseId = databaseId
    logChildObject.fileId = fileId
    logChildObject.chunkNumber = chunkNumber

    const { chunk, chunkEncryptionKey } = await getChunk(userId, connectionId, databaseId, fileId, chunkNumber)
    return responseBuilder.successResponse({ chunk, chunkEncryptionKey })
  } catch (e) {
    logChildObject.err = e

    if (e.status && e.error) return responseBuilder.errorResponse(e.status, e.error.message)
    else return responseBuilder.errorResponse(statusCodes['Internal Server Error'], 'Failed to get file chunk')
  }
}

const _validateShareDatabase = async function (sender, dbId, dbNameHash, recipientUsername, readOnly, revoke) {
  const [database, senderUserDb, recipient] = await Promise.all([
    getDatabaseMetadataById(dbId),
    _getUserDatabase(sender['user-id'], dbNameHash),
    userController.getUserMetadataByUsername(sender['app-id'], recipientUsername)
  ])

  if (!database || !senderUserDb || senderUserDb['database-id'] !== dbId) throw {
    status: statusCodes['Not Found'],
    error: { message: 'DatabaseNotFound' }
  }

  if (!recipient || recipient['deleted']) throw {
    status: statusCodes['Not Found'],
    error: { message: 'UserNotFound' }
  }

  const revokingSelf = revoke && sender['user-id'] === recipient['user-id']
  if (sender['user-id'] === recipient['user-id'] && !revokingSelf) throw {
    status: statusCodes['Conflict'],
    error: { message: 'SharingWithSelfNotAllowed' }
  }

  if (database['owner-id'] !== sender['user-id'] && !senderUserDb['resharing-allowed'] && !revokingSelf) throw {
    status: statusCodes['Forbidden'],
    error: { message: 'ResharingNotAllowed' }
  }

  if (readOnly !== undefined && database['owner-id'] !== sender['user-id'] && senderUserDb['read-only'] && !readOnly) throw {
    status: statusCodes['Forbidden'],
    error: { message: 'ResharingWithWriteAccessNotAllowed' }
  }

  return { database, senderUserDb, recipient }
}

const _validateShareDatabaseToken = async function (sender, dbId, dbNameHash) {
  const [database, senderUserDb] = await Promise.all([
    getDatabaseMetadataById(dbId),
    _getUserDatabase(sender['user-id'], dbNameHash),
  ])

  if (!database || !senderUserDb || senderUserDb['database-id'] !== dbId) throw {
    status: statusCodes['Not Found'],
    error: { message: 'DatabaseNotFound' }
  }

  if (database['owner-id'] !== sender['user-id']) throw {
    status: statusCodes['Forbidden'],
    error: { message: 'ResharingNotAllowed' }
  }
}

const _buildSharedUserDatabaseParams = (userId, dbId, readOnly, resharingAllowed, senderId, sharedEncryptedDbKey, wrappedDbKey,
  ephemeralPublicKey, signedEphemeralPublicKey, ecdsaPublicKey, sentSignature, recipientEcdsaPublicKey) => {
  // user will only be able to open the database using database ID. Only requirement is that this value is unique
  const placeholderDbNameHash = '__userbase_shared_database_' + dbId

  // user must get the database within 24 hours or it will be deleted
  const expirationDate = Date.now() + MS_IN_A_DAY

  return {
    TableName: setup.userDatabaseTableName,
    Item: {
      'user-id': userId,
      'database-name-hash': placeholderDbNameHash,
      'database-id': dbId,
      'read-only': readOnly,
      'resharing-allowed': resharingAllowed,
      'shared-encrypted-db-key': sharedEncryptedDbKey,
      'wrapped-db-key': wrappedDbKey,
      'ephemeral-public-key': ephemeralPublicKey,
      'signed-ephemeral-public-key': signedEphemeralPublicKey,
      'sender-ecdsa-public-key': ecdsaPublicKey,
      'sent-signature': sentSignature,
      'sender-id': senderId,
      'recipient-ecdsa-public-key': recipientEcdsaPublicKey,
      ttl: getTtl(expirationDate),
    },
    ConditionExpression: 'attribute_not_exists(#userId) or #recipientPublicKey <> :recipientPublicKey',
    ExpressionAttributeNames: {
      '#userId': 'user-id',
      '#recipientPublicKey': 'recipient-ecdsa-public-key',
    },
    ExpressionAttributeValues: {
      ':recipientPublicKey': recipientEcdsaPublicKey,
    }
  }
}

exports.shareDatabase = async function (logChildObject, sender, dbId, dbNameHash, recipientUsername, readOnly, resharingAllowed,
  sharedEncryptedDbKey, wrappedDbKey, ephemeralPublicKey, signedEphemeralPublicKey, sentSignature, recipientEcdsaPublicKey
) {
  try {
    if (sharedEncryptedDbKey && wrappedDbKey) throw {
      status: statusCodes['Bad Request'],
      error: { message: 'CannotProvideBothDbKeyTypes' }
    }

    if (typeof readOnly !== 'boolean') throw {
      status: statusCodes['Bad Request'],
      error: { message: 'ReadOnlyMustBeBoolean' }
    }

    if (typeof resharingAllowed !== 'boolean') throw {
      status: statusCodes['Bad Request'],
      error: { message: 'ResharingAllowedMustBeBoolean' }
    }

    const { recipient, database } = await _validateShareDatabase(sender, dbId, dbNameHash, recipientUsername, readOnly)

    const recipientUserDbParams = _buildSharedUserDatabaseParams(recipient['user-id'], database['database-id'], readOnly, resharingAllowed, sender['user-id'],
      sharedEncryptedDbKey, wrappedDbKey, ephemeralPublicKey, signedEphemeralPublicKey, sender['ecdsa-public-key'], sentSignature, recipientEcdsaPublicKey)

    try {
      const ddbClient = connection.ddbClient()
      await ddbClient.put(recipientUserDbParams).promise()
      cache.invalidateUserDatabase(recipient['user-id'], database['database-id'])
    } catch (e) {
      if (e.name === 'ConditionalCheckFailedException') throw {
        status: statusCodes['Conflict'],
        error: { message: 'DatabaseAlreadyShared' }
      }
      throw e
    }

    return responseBuilder.successResponse('Success!')
  } catch (e) {
    logChildObject.err = e

    if (e.status && e.error) {
      return responseBuilder.errorResponse(e.status, e.error)
    } else {
      return responseBuilder.errorResponse(statusCodes['Internal Server Error'], 'Failed to share database')
    }
  }
}

exports.shareDatabaseToken = async function (logChildObject, sender, dbId, dbNameHash, readOnly, keyData) {
  try {
    if (typeof readOnly !== 'boolean') throw {
      status: statusCodes['Bad Request'],
      error: { message: 'ReadOnlyMustBeBoolean' }
    }

    await _validateShareDatabaseToken(sender, dbId, dbNameHash)

    const {
      shareTokenEncryptedDbKey,
      shareTokenEncryptionKeySalt,
      shareTokenPublicKey,
      shareTokenEncryptedEcdsaPrivateKey,
      shareTokenEcdsaKeyEncryptionKeySalt,
    } = keyData

    const shareTokenReadWritePermissions = readOnly ? 'read-only' : 'write'
    const shareTokenId = uuidv4()

    const params = {
      TableName: setup.databaseTableName,
      Key: {
        'database-id': dbId,
      },
      UpdateExpression: `SET
        #shareTokenId = :shareTokenId,
        #shareTokenEncryptedDbKey = :shareTokenEncryptedDbKey,
        #shareTokenEncryptionKeySalt = :shareTokenEncryptionKeySalt,
        #shareTokenPublicKey = :shareTokenPublicKey,
        #shareTokenEncryptedEcdsaPrivateKey = :shareTokenEncryptedEcdsaPrivateKey,
        #shareTokenEcdsaKeyEncryptionKeySalt = :shareTokenEcdsaKeyEncryptionKeySalt
      `,
      ExpressionAttributeNames: {
        '#shareTokenId': 'share-token-id-' + shareTokenReadWritePermissions,
        '#shareTokenEncryptedDbKey': 'share-token-encrypted-db-key-' + shareTokenReadWritePermissions,
        '#shareTokenEncryptionKeySalt': 'share-token-encryption-key-salt-' + shareTokenReadWritePermissions,
        '#shareTokenPublicKey': 'share-token-public-key-' + shareTokenReadWritePermissions,
        '#shareTokenEncryptedEcdsaPrivateKey': 'share-token-encrypted-ecdsa-private-key-' + shareTokenReadWritePermissions,
        '#shareTokenEcdsaKeyEncryptionKeySalt': 'share-token-ecdsa-key-encryption-key-salt-' + shareTokenReadWritePermissions,
      },
      ExpressionAttributeValues: {
        ':shareTokenId': shareTokenId,
        ':shareTokenEncryptedDbKey': shareTokenEncryptedDbKey,
        ':shareTokenEncryptionKeySalt': shareTokenEncryptionKeySalt,
        ':shareTokenPublicKey': shareTokenPublicKey,
        ':shareTokenEncryptedEcdsaPrivateKey': shareTokenEncryptedEcdsaPrivateKey,
        ':shareTokenEcdsaKeyEncryptionKeySalt': shareTokenEcdsaKeyEncryptionKeySalt,
      }
    }

    const ddbClient = connection.ddbClient()
    await ddbClient.update(params).promise()

    return responseBuilder.successResponse({ shareTokenId })
  } catch (e) {
    logChildObject.err = e

    if (e.status && e.error) {
      return responseBuilder.errorResponse(e.status, e.error)
    } else {
      return responseBuilder.errorResponse(statusCodes['Internal Server Error'], 'Failed to share database token')
    }
  }
}

const _findDatabaseByShareTokenId = async (shareTokenId) => {
  const params = {
    TableName: setup.databaseTableName,
    KeyConditionExpression: '#shareTokenId = :shareTokenId',
    Select: 'ALL_ATTRIBUTES'
  }

  const readOnlyParams = {
    ...params,
    IndexName: setup.shareTokenIdReadOnlyIndex,
    ExpressionAttributeNames: {
      '#shareTokenId': 'share-token-id-read-only',
    },
    ExpressionAttributeValues: {
      ':shareTokenId': shareTokenId,
    },
  }

  const writeParams = {
    ...params,
    IndexName: setup.shareTokenIdWriteIndex,
    ExpressionAttributeNames: {
      '#shareTokenId': 'share-token-id-write',
    },
    ExpressionAttributeValues: {
      ':shareTokenId': shareTokenId,
    },
  }

  const ddbClient = connection.ddbClient()
  const [readOnlyResponse, writeResponse] = await Promise.all([
    ddbClient.query(readOnlyParams).promise(),
    ddbClient.query(writeParams).promise(),
  ])

  if (readOnlyResponse.Items.length === 0 && writeResponse.Items.length === 0) return null
  return readOnlyResponse.Items[0] || writeResponse.Items[0]
}

exports.authenticateShareToken = async function (logChildObject, user, shareTokenId) {
  try {
    const database = await _findDatabaseByShareTokenId(shareTokenId)

    if (!database) throw {
      status: statusCodes['Not Found'],
      error: 'ShareTokenNotFound'
    }

    const shareTokenReadWritePermissions = database['share-token-id-read-only'] === shareTokenId ? 'read-only' : 'write'

    const shareTokenAuthKeyData = {
      shareTokenEncryptedEcdsaPrivateKey: database['share-token-encrypted-ecdsa-private-key-' + shareTokenReadWritePermissions],
      shareTokenEcdsaKeyEncryptionKeySalt: database['share-token-ecdsa-key-encryption-key-salt-' + shareTokenReadWritePermissions],
    }

    // user must sign this message to open the database with share token
    const validationMessage = crypto.randomBytes(VALIDATION_MESSAGE_LENGTH).toString('base64')

    // cache the read-write permissions keyed by validation message so server can validate access to share token on open
    connections.cacheShareTokenReadWritePermissions(user['user-id'], validationMessage, shareTokenReadWritePermissions)

    return responseBuilder.successResponse({ databaseId: database['database-id'], shareTokenAuthKeyData, validationMessage })
  } catch (e) {
    logChildObject.err = e

    if (e.status && e.error) {
      return responseBuilder.errorResponse(e.status, e.error)
    } else {
      return responseBuilder.errorResponse(statusCodes['Internal Server Error'], 'Failed to get database share token auth data')
    }
  }
}

exports.saveDatabase = async function (logChildObject, user, dbNameHash, encryptedDbKey, receivedSignature) {
  try {
    const params = {
      TableName: setup.userDatabaseTableName,
      Key: {
        'user-id': user['user-id'],
        'database-name-hash': dbNameHash,
      },
      UpdateExpression: 'SET #encryptedDbKey = :encryptedDbKey, #receivedSignature = :receivedSignature'
        + ' REMOVE #ttl, #wrappedDbKey, #ephemeralPublicKey, #signedEphemeralPublicKey',
      ExpressionAttributeNames: {
        '#encryptedDbKey': 'encrypted-db-key',
        '#receivedSignature': 'received-signature',
        '#ttl': 'ttl',
        '#wrappedDbKey': 'wrapped-db-key',
        '#ephemeralPublicKey': 'ephemeral-public-key',
        '#signedEphemeralPublicKey': 'signed-ephemeral-public-key',
      },
      ExpressionAttributeValues: {
        ':encryptedDbKey': encryptedDbKey,
        ':receivedSignature': receivedSignature,
      },
      ReturnValues: 'ALL_NEW',
    }

    const ddbClient = connection.ddbClient()
    const updateResult = await ddbClient.update(params).promise()

    const databaseId = updateResult && updateResult.Attributes && updateResult.Attributes['database-id']
    if (databaseId) {
      cache.invalidateUserDatabase(user['user-id'], databaseId)
    } else {
      cache.invalidateUserDatabase(user['user-id'])
      cache.userDatabasesByDbId.clear()
    }

    return responseBuilder.successResponse('Success!')
  } catch (e) {
    logChildObject.err = e

    if (e.status && e.error) {
      return responseBuilder.errorResponse(e.status, e.error)
    } else {
      return responseBuilder.errorResponse(statusCodes['Internal Server Error'], 'Failed to save database')
    }
  }
}

exports.modifyDatabasePermissions = async function (logChildObject, sender, dbId, dbNameHash, recipientUsername, readOnly, resharingAllowed, revoke) {
  try {
    const { database, senderUserDb, recipient } = await _validateShareDatabase(sender, dbId, dbNameHash, recipientUsername, readOnly, revoke)
    const recipientUserDb = await _getUserDatabaseByUserIdAndDatabaseId(recipient['user-id'], senderUserDb['database-id'])

    if (recipientUserDb && recipientUserDb['user-id'] === database['owner-id']) throw {
      status: statusCodes['Forbidden'],
      error: { message: 'ModifyingOwnerPermissionsNotAllowed' }
    }

    const params = {
      TableName: setup.userDatabaseTableName,
      Key: {
        'user-id': recipientUserDb['user-id'],
        'database-name-hash': recipientUserDb['database-name-hash'],
      },
    }

    if (revoke) {
      // only need to delete if recipient has access to database
      if (recipientUserDb) {
        const ddbClient = connection.ddbClient()
        await ddbClient.delete(params).promise()
        cache.invalidateUserDatabase(recipientUserDb['user-id'], senderUserDb['database-id'])
      }

    } else {
      if (readOnly === undefined && resharingAllowed === undefined) throw {
        status: statusCodes['Bad Request'],
        error: { message: 'ParamsMissing' }
      }

      if (!recipientUserDb) throw {
        status: statusCodes['Not Found'],
        error: { message: 'DatabaseNotFound' }
      }

      params.UpdateExpression = ''
      params.ExpressionAttributeNames = {}
      params.ExpressionAttributeValues = {}

      if (readOnly !== undefined) {
        if (typeof readOnly !== 'boolean') throw {
          status: statusCodes['Bad Request'],
          error: { message: 'ReadOnlyMustBeBoolean' }
        }

        // only update if necessary
        if (readOnly !== recipientUserDb['read-only']) {
          params.UpdateExpression += 'SET #readOnly = :readOnly'
          params.ExpressionAttributeNames['#readOnly'] = 'read-only'
          params.ExpressionAttributeValues[':readOnly'] = readOnly
        }
      }

      if (resharingAllowed !== undefined) {
        if (typeof resharingAllowed !== 'boolean') throw {
          status: statusCodes['Bad Request'],
          error: { message: 'ResharingAllowedMustBeBoolean' }
        }

        // only update if necessary
        if (resharingAllowed !== recipientUserDb['resharing-allowed']) {
          params.UpdateExpression += (params.UpdateExpression ? ', ' : 'SET ') + '#resharingAllowed = :resharingAllowed'
          params.ExpressionAttributeNames['#resharingAllowed'] = 'resharing-allowed'
          params.ExpressionAttributeValues[':resharingAllowed'] = resharingAllowed
        }
      }

      // only need to update if necessary
      if (params.UpdateExpression) {
        const ddbClient = connection.ddbClient()
        await ddbClient.update(params).promise()
        cache.invalidateUserDatabase(recipientUserDb['user-id'], senderUserDb['database-id'])
      }
    }

    return responseBuilder.successResponse('Success!')
  } catch (e) {
    logChildObject.err = e

    if (e.status && e.error) {
      return responseBuilder.errorResponse(e.status, e.error)
    } else {
      return responseBuilder.errorResponse(statusCodes['Internal Server Error'], 'Failed to modify database permissions')
    }
  }
}

const _validateDatabaseId = (databaseId) => {
  if (!databaseId) throw { status: statusCodes['Bad Request'], error: { message: 'Database ID missing.' } }
  if (typeof databaseId !== 'string') throw { status: statusCodes['Bad Request'], error: { message: 'Database ID must be a string.' } }

  // can be less than UUID length because of test app + default admin app
  if (databaseId.length > UUID_STRING_LENGTH) throw { status: statusCodes['Bad Request'], error: { message: 'Database ID is incorrect length.' } }
}

const _validateListUsersForDatabaseLastEvaluatedKey = (lastEvaluatedKey, databaseId) => {
  userController._validateUserId(lastEvaluatedKey['user-id'])
  _validateDatabaseId(lastEvaluatedKey['database-id'])

  if (databaseId !== lastEvaluatedKey['database-id']) throw 'Token database ID must match authenticated app ID'
  if (!lastEvaluatedKey['database-name-hash']) throw 'Token database name hash invalid'
  if (Object.keys(lastEvaluatedKey).length !== 3) throw 'Token must only have 3 keys'
}

const _getUsersForDbQuery = async function (databaseId, lastEvaluatedKey) {
  const params = {
    TableName: setup.userDatabaseTableName,
    IndexName: setup.userDatabaseIdIndex,
    KeyConditionExpression: '#dbId = :dbId',
    ProjectionExpression: '#userId, #readOnly, #resharingAllowed',
    ExpressionAttributeNames: {
      '#dbId': 'database-id',
      '#userId': 'user-id',
      '#readOnly': 'read-only',
      '#resharingAllowed': 'resharing-allowed',
    },
    ExpressionAttributeValues: {
      ':dbId': databaseId,
    },
  }

  if (lastEvaluatedKey) params.ExclusiveStartKey = lastEvaluatedKey

  const ddbClient = connection.ddbClient()
  const usersResponse = await ddbClient.query(params).promise()
  return usersResponse
}

const _buildUsersForDbList = (usersResponse, ownerId) => {
  const result = {
    users: usersResponse.Items.map(user => {
      const isOwner = user['user-id'] === ownerId
      return {
        userId: user['user-id'],
        isOwner,
        readOnly: isOwner ? false : user['read-only'],
        resharingAllowed: isOwner ? true : user['resharing-allowed'],
      }
    }),
  }

  if (usersResponse.LastEvaluatedKey) {
    result.nextPageToken = lastEvaluatedKeyToNextPageToken(usersResponse.LastEvaluatedKey)
  }

  return result
}


exports.listUsersForDatabaseWithPagination = async function (req, res) {
  let logChildObject
  try {
    const databaseId = req.params.databaseId
    const nextPageToken = req.query.nextPageToken

    logChildObject = { ...res.locals.logChildObject, databaseId, nextPageToken }
    logger.child(logChildObject).info('Listing users from Admin API')

    _validateDatabaseId(databaseId)

    // get database stuff
    const db = await getDatabaseMetadataById(databaseId)
    if (!db) throw {
      status: statusCodes['Not Found'],
      error: { message: 'Database not found.' }
    }
    const ownerId = db['owner-id']

    // get user stuff from db owner
    const owner = await userController.getUserMetadataByUserId(ownerId)
    if (!owner || owner.deleted) throw {
      status: statusCodes['Not Found'],
      error: { message: 'Database not found.' }
    }
    const appId = owner['app-id']

    const lastEvaluatedKey = nextPageTokenToLastEvaluatedKey(
      nextPageToken,
      (lastEvaluatedKey) => _validateListUsersForDatabaseLastEvaluatedKey(lastEvaluatedKey, databaseId)
    )

    const admin = res.locals.admin
    const adminId = admin['admin-id']

    const [app, usersResponse] = await Promise.all([
      appController.getAppByAppId(appId),
      _getUsersForDbQuery(db['database-id'], lastEvaluatedKey),
    ])

    try {
      appController._validateAppResponseToGetApp(app, adminId, logChildObject)
    } catch (err) {
      if (err.error && err.error.message === 'App not found.') {
        throw {
          status: statusCodes['Not Found'],
          error: { message: 'Database not found.' }
        }
      }
      throw err
    }

    const result = _buildUsersForDbList(usersResponse, ownerId)

    logChildObject.statusCode = statusCodes['Success']
    logger.child(logChildObject).info("Successfully listed one database's users from Admin API")

    return res.status(statusCodes['Success']).send(result)
  } catch (e) {
    const message = 'Failed to list users for one database.'

    if (e.status && e.error) {
      logger.child({ ...logChildObject, statusCode: e.status, err: e.error }).info(message)
      return res.status(e.status).send(e.error)
    } else {
      const statusCode = statusCodes['Internal Server Error']
      logger.child({ ...logChildObject, statusCode, err: e, }).error(message)
      return res.status(statusCode).send({ message })
    }
  }
}
