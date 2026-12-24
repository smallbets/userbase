import logger from './logger'
import setup from './setup'
import connection from './connection'
import dbController from './db'
import cache from './cache'
import { estimateSizeOfDdbItem, wait } from './utils'

const DEFAULT_TIME_SINCE_LAST_METER = 1000 * 60 * 60 * 24 * 7 // 7 days

const MAX_METER_ATTEMPTS = 3

// Most users of an app have a similar data footprint, so it makes most sense
// to optimize metering by metering users concurrently and metering all other
// data synchronously when we only have one choice (DDB concurrent reads are throttled)
const DEFAULT_MAX_BATCH_SIZE = 10

const getTimeSinceLastMeterMs = () => {
  if (process.env.USERBASE_METER_INTERVAL_MS !== undefined) {
    const parsed = Number(process.env.USERBASE_METER_INTERVAL_MS)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return DEFAULT_TIME_SINCE_LAST_METER
}

const getMaxBatchSize = () => {
  if (process.env.USERBASE_METER_MAX_BATCH_SIZE !== undefined) {
    const parsed = Number(process.env.USERBASE_METER_MAX_BATCH_SIZE)
    if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed)
  }
  return DEFAULT_MAX_BATCH_SIZE
}

const USER_METER_PROJECTION = {
  ProjectionExpression: '#userId, #username, #appId, #size, #lastMetered, #skipMeter',
  ExpressionAttributeNames: {
    '#userId': 'user-id',
    '#username': 'username',
    '#appId': 'app-id',
    '#size': 'size',
    '#lastMetered': 'last-metered',
    '#skipMeter': 'skip-meter',
  },
}

// TODO: a queue for all DDB operations so the meter process isn't
// limited to a single bottleneck (metering users is the current bottleneck)
const controlledMeter = async (objectsToMeter, meterFunc, nightlyId, batchSize = 1) => {
  let sizes = []
  let batch = []
  for (const objToMeter of objectsToMeter) {
    batch.push(meterFunc(nightlyId, objToMeter))
    if (batch.length === batchSize) {
      const batchResults = await Promise.all(batch)
      sizes.push(...batchResults)
      batch = []
    }
  }
  if (batch.length > 0) {
    const batchResults = await Promise.all(batch)
    sizes.push(...batchResults)
  }
  return sizes
}

const skipMeter = (start, objToMeter, type, logChildObject) => {
  try {
    logChildObject.lastMetered = objToMeter['last-metered']
    logChildObject.lastSize = objToMeter['size']

    if (objToMeter['size'] > 0) {
      const lastMetered = new Date(objToMeter['last-metered'])
      if (objToMeter['skip-meter'] || ((start - lastMetered) < getTimeSinceLastMeterMs())) {
        logger.child(logChildObject).debug('Skipping ' + type)
        return true
      }
    }
  } catch (e) {
    logger.child({ err: e, ...logChildObject }).warn('Error checking skip meter')
  }
  return false
}

const ddbWhileLoop = async (params, ddbQuery, action) => {
  let itemsResponse = await ddbQuery(params)
  let items = itemsResponse.Items

  let total = 0
  total += (await action(items)).reduce((a, b) => a + b, 0)

  // can be optimized with parallel scan
  while (itemsResponse.LastEvaluatedKey) {
    params.ExclusiveStartKey = itemsResponse.LastEvaluatedKey
    itemsResponse = await ddbQuery(params)
    items = itemsResponse.Items

    total += (await action(items)).reduce((a, b) => a + b, 0)
  }

  return total
}

const meterS3Objects = async (bucketName, prefix) => {
  const params = {
    Bucket: bucketName,
    Prefix: prefix
  }

  let response = await setup.s3().listObjectsV2(params).promise()
  if (!response.KeyCount) return 0

  let totalSize = 0

  totalSize += response.Contents
    .map(object => object.Size)
    .reduce((a, b) => a + b, 0)

  while (response.IsTruncated) {
    params.ContinuationToken = response.NextContinuationToken
    response = await setup.s3().listObjectsV2(params).promise()
    if (!response.KeyCount) return totalSize

    totalSize += response.Contents
      .map(object => object.Size)
      .reduce((a, b) => a + b, 0)
  }

  return totalSize
}

const meterTransactions = async (userDb) => {
  const params = {
    TableName: setup.transactionsTableName,
    KeyConditionExpression: '#dbId = :dbId',
    ExpressionAttributeNames: {
      '#dbId': 'database-id',
    },
    ExpressionAttributeValues: {
      ':dbId': userDb['database-id']
    }
  }

  const ddbClient = connection.ddbClient()

  const ddbQuery = (params) => ddbClient.query(params).promise()
  const action = (transactions) => transactions.map(tx => estimateSizeOfDdbItem(tx))

  const transactionLogSize = await ddbWhileLoop(params, ddbQuery, action)
  return transactionLogSize
}

const storeDatabaseSizes = async (
  dbId,
  size,
  transactionLogSize,
  dbStatesSize,
  filesSize,
  lastMetered,
  lastMeteredSeqNo,
  lastMeteredBundleSeqNo,
  lastBundleCleanupSeqNo
) => {
  let updateExpression = 'SET #size = :size, #transactionLogSize = :transactionLogSize, #dbStatesSize = :dbStatesSize, #filesSize = :filesSize, #lastMetered = :lastMetered, #lastMeteredSeqNo = :lastMeteredSeqNo, #lastMeteredBundleSeqNo = :lastMeteredBundleSeqNo'
  const expressionAttributeNames = {
    '#dbId': 'database-id',
    '#size': 'size',
    '#transactionLogSize': 'transaction-log-size',
    '#dbStatesSize': 'db-states-size',
    '#filesSize': 'files-size',
    '#lastMetered': 'last-metered',
    '#lastMeteredSeqNo': 'last-metered-seq-no',
    '#lastMeteredBundleSeqNo': 'last-metered-bundle-seq-no',
  }
  const expressionAttributeValues = {
    ':size': size,
    ':transactionLogSize': transactionLogSize,
    ':dbStatesSize': dbStatesSize,
    ':filesSize': filesSize,
    ':lastMetered': new Date(lastMetered).toISOString(),
    ':lastMeteredSeqNo': lastMeteredSeqNo,
    ':lastMeteredBundleSeqNo': lastMeteredBundleSeqNo,
  }

  if (lastBundleCleanupSeqNo !== undefined) {
    updateExpression += ', #lastBundleCleanupSeqNo = :lastBundleCleanupSeqNo'
    expressionAttributeNames['#lastBundleCleanupSeqNo'] = 'last-bundle-cleanup-seq-no'
    expressionAttributeValues[':lastBundleCleanupSeqNo'] = lastBundleCleanupSeqNo
  }

  await connection.ddbClient().update({
    TableName: setup.databaseTableName,
    Key: {
      'database-id': dbId
    },
    UpdateExpression: updateExpression,
    ConditionExpression: 'attribute_exists(#dbId)',
    ExpressionAttributeNames: expressionAttributeNames,
    ExpressionAttributeValues: expressionAttributeValues,
  }).promise()
}

const meterDatabase = async (nightlyId, userDb) => {
  const start = Date.now()
  const logChildObject = { nightlyId, userId: userDb['user-id'], databaseId: userDb['database-id'] }
  logger.child(logChildObject).debug('Metering database')

  let totalDatabaseSize = estimateSizeOfDdbItem(userDb)

  // if user is not owner of db, just add size of userDb
  const database = await dbController.findDatabaseByDatabaseId(userDb['database-id'])
  if (database && userDb['user-id'] === database['owner-id']) {
    logChildObject.isOwner = true

    const currentSeqNo = typeof database['next-seq-number'] === 'number' ? database['next-seq-number'] : 0
    const currentBundleSeqNo = typeof database['bundle-seq-no'] === 'number' ? database['bundle-seq-no'] : 0

    let bundleCleanupDeleted = false
    let newLastBundleCleanupSeqNo
    if (currentBundleSeqNo > 0 && database['last-bundle-cleanup-seq-no'] !== currentBundleSeqNo) {
      try {
        const cleanupResult = await dbController.cleanupSupersededBundles(userDb['database-id'])
        if (cleanupResult && cleanupResult.deletedCount > 0) {
          bundleCleanupDeleted = true
        }
        if (cleanupResult && cleanupResult.allSupersededCleaned && !cleanupResult.dryRun && !cleanupResult.skipped) {
          newLastBundleCleanupSeqNo = currentBundleSeqNo
        }
      } catch (e) {
        logger.child({ err: e, ...logChildObject }).warn('Error cleaning up superseded bundles during nightly meter')
      }
    }

    const hasValidStoredSizes =
      typeof database['size'] === 'number' &&
      typeof database['transaction-log-size'] === 'number' &&
      typeof database['db-states-size'] === 'number' &&
      typeof database['files-size'] === 'number'

    const seqNoUnchanged = hasValidStoredSizes && database['last-metered-seq-no'] === currentSeqNo
    const bundleUnchanged =
      hasValidStoredSizes &&
      !bundleCleanupDeleted &&
      database['last-metered-bundle-seq-no'] === currentBundleSeqNo &&
      seqNoUnchanged

    // Transactions only grow when next-seq-number increments; database-states only change when bundle-seq-no
    // changes or superseded bundles are cleaned up. Files bucket can receive uncompleted uploadFileChunk
    // uploads without advancing next-seq-number, so always meter files S3 prefix.
    const [transactionLogSize, dbStatesSize, filesSize] = await Promise.all([
      seqNoUnchanged
        ? Promise.resolve(database['transaction-log-size'])
        : meterTransactions(userDb),
      bundleUnchanged
        ? Promise.resolve(database['db-states-size'])
        : meterS3Objects(setup.getDbStatesBucketName(), userDb['database-id']),
      meterS3Objects(setup.getFilesBucketName(), userDb['database-id']),
    ])

    totalDatabaseSize += estimateSizeOfDdbItem(database) + transactionLogSize + dbStatesSize + filesSize

    logChildObject.transactionLogSize = transactionLogSize
    logChildObject.dbStatesSize = dbStatesSize
    logChildObject.filesSize = filesSize
    logChildObject.skippedTransactionsMeter = seqNoUnchanged
    logChildObject.skippedDbStatesMeter = bundleUnchanged

    const needsStore =
      !seqNoUnchanged ||
      !bundleUnchanged ||
      filesSize !== database['files-size'] ||
      totalDatabaseSize !== database['size'] ||
      newLastBundleCleanupSeqNo !== undefined

    if (needsStore) {
      try {
        await storeDatabaseSizes(
          userDb['database-id'],
          totalDatabaseSize,
          transactionLogSize,
          dbStatesSize,
          filesSize,
          start,
          currentSeqNo,
          currentBundleSeqNo,
          newLastBundleCleanupSeqNo
        )
      } catch (e) {
        logger.child({ timeToMeter: Date.now() - start, err: e, ...logChildObject }).warn('Error metering database')
      }
    }
  }

  logChildObject.totalDatabaseSize = totalDatabaseSize

  logger.child({ timeToMeter: Date.now() - start, ...logChildObject }).debug('Finished metering database')

  return totalDatabaseSize
}

const storeSize = async (TableName, Key, size, lastMetered, ConditionExpression,
  ExpressionAttributeNames, ExpressionAttributeValues, logChildObject) => {
  await connection.ddbClient().update({
    TableName,
    Key,
    UpdateExpression: 'SET #size = :size, #lastMetered = :lastMetered',
    ConditionExpression,
    ExpressionAttributeNames: {
      '#size': 'size',
      '#lastMetered': 'last-metered',
      ...ExpressionAttributeNames
    },
    ExpressionAttributeValues: {
      ':size': size,
      ':lastMetered': new Date(lastMetered).toISOString(),
      ...ExpressionAttributeValues
    }
  }).promise()

  logChildObject.currentSize = size
}

const meterUser = async (nightlyId, user) => {
  const start = Date.now()
  const logChildObject = { nightlyId, userId: user['user-id'], appId: user['app-id'], username: user['username'] }
  if (skipMeter(start, user, "user", logChildObject)) {
    return user['size']
  }

  logger.child(logChildObject).debug('Metering user')

  // meter user's databases that user is an owner of
  const params = {
    TableName: setup.userDatabaseTableName,
    KeyConditionExpression: '#userId = :userId',
    ExpressionAttributeNames: {
      '#userId': 'user-id',
    },
    ExpressionAttributeValues: {
      ':userId': user['user-id']
    }
  }

  const ddbClient = connection.ddbClient()

  const ddbQuery = (params) => ddbClient.query(params).promise()
  const action = (userDbs) => controlledMeter(userDbs, meterDatabase, nightlyId)

  const totalDataStoredByUser = await ddbWhileLoop(params, ddbQuery, action) + estimateSizeOfDdbItem(user)

  try {
    await storeSize(
      setup.usersTableName,
      {
        'username': user['username'],
        'app-id': user['app-id']
      },
      totalDataStoredByUser,
      start,
      '#userId = :userId',
      { '#userId': 'user-id' },
      { ':userId': user['user-id'] },
      logChildObject,
    )
    logger.child({ timeToMeter: Date.now() - start, ...logChildObject }).debug('Finished metering user')
  } catch (e) {
    logger.child({ timeToMeter: Date.now() - start, err: e, ...logChildObject }).warn('Error metering user')
  }

  return totalDataStoredByUser
}

const meterApp = async (nightlyId, app) => {
  const start = Date.now()
  const logChildObject = { nightlyId, userId: app['user-id'], appId: app['app-id'], adminId: app['admin-id'], appName: app['app-name'] }
  if (skipMeter(start, app, "app", logChildObject)) {
    return app['size']
  }

  logger.child(logChildObject).debug('Metering app')

  // meter all app's users
  const params = {
    TableName: setup.usersTableName,
    IndexName: setup.appIdIndex,
    KeyConditionExpression: '#appId = :appId',
    ProjectionExpression: USER_METER_PROJECTION.ProjectionExpression,
    ExpressionAttributeNames: USER_METER_PROJECTION.ExpressionAttributeNames,
    ExpressionAttributeValues: {
      ':appId': app['app-id']
    }
  }

  const ddbClient = connection.ddbClient()

  const ddbQuery = (params) => ddbClient.query(params).promise()
  const action = (users) => controlledMeter(users, meterUser, nightlyId, getMaxBatchSize())
  const totalDataStoredByApp = await ddbWhileLoop(params, ddbQuery, action) + estimateSizeOfDdbItem(app)

  try {
    await storeSize(
      setup.appsTableName,
      {
        'admin-id': app['admin-id'],
        'app-name': app['app-name']
      },
      totalDataStoredByApp,
      start,
      '#appId = :appId',
      { '#appId': 'app-id' },
      { ':appId': app['app-id'] },
      logChildObject,
    )
    cache.invalidateApp(app['app-id'])
    logger.child({ timeToMeter: Date.now() - start, totalDataStoredByApp, ...logChildObject }).debug('Finished metering app')
  } catch (e) {
    logger.child({ timeToMeter: Date.now() - start, err: e, ...logChildObject }).warn('Error metering app')
  }

  return totalDataStoredByApp
}

const meterApps = async (nightlyId, admin) => {
  const params = {
    TableName: setup.appsTableName,
    KeyConditionExpression: '#adminId = :adminId',
    ExpressionAttributeNames: {
      '#adminId': 'admin-id'
    },
    ExpressionAttributeValues: {
      ':adminId': admin['admin-id']
    }
  }

  const ddbQuery = (params) => connection.ddbClient().query(params).promise()
  const action = (apps) => controlledMeter(apps, meterApp, nightlyId)
  const totalStoredByApps = await ddbWhileLoop(params, ddbQuery, action)

  return totalStoredByApps
}

const meterAdmin = async (nightlyId, admin) => {
  const start = Date.now()
  const logChildObject = { nightlyId, adminId: admin['admin-id'], email: admin['email'] }
  if (skipMeter(start, admin, "admin", logChildObject)) {
    return admin['size']
  }

  logger.child(logChildObject).info('Metering admin')

  const totalDataStoredByAdmin = await meterApps(nightlyId, admin)

  try {
    await storeSize(
      setup.adminTableName,
      {
        email: admin['email']
      },
      totalDataStoredByAdmin,
      start,
      '#adminId = :adminId',
      { '#adminId': 'admin-id' },
      { ':adminId': admin['admin-id'] },
      logChildObject,
    )
    cache.invalidateAdmin(admin['admin-id'])
    logger.child({ timeToMeter: Date.now() - start, ...logChildObject }).info('Finished metering admin')
  } catch (e) {
    logger.child({ timeToMeter: Date.now() - start, err: e, ...logChildObject }).warn('Error metering admin')
  }

  return totalDataStoredByAdmin
}

const meterAdmins = async (nightlyId) => {
  const start = Date.now()
  const logChildObject = { nightlyId }
  logger.child(logChildObject).info('Metering admins')

  const params = {
    TableName: setup.adminTableName,
  }

  const ddbQuery = (params) => connection.ddbClient().scan(params).promise()
  const action = (admins) => controlledMeter(admins, meterAdmin, nightlyId)
  const totalDataStored = await ddbWhileLoop(params, ddbQuery, action)

  logger.child({ timeToMeter: Date.now() - start, ...logChildObject }).info('Finished metering admins')

  return totalDataStored
}

const meter = async (nightlyId, attempt = 1) => {
  const start = Date.now()
  const logChildObject = { nightlyId, start, attempt }

  try {
    logger.child(logChildObject).info('Metering data storage')

    const totalDataStored = await meterAdmins(nightlyId)

    logger.child({ timeToMeter: Date.now() - start, totalDataStored, ...logChildObject }).info('Finished metering')
  } catch (e) {
    logger.child({ timeToMeter: Date.now() - start, err: e, ...logChildObject }).fatal('Failed metering')

    if (e && e.retryable) {
      if (attempt < MAX_METER_ATTEMPTS) {
        await wait(1000 * 60 * 5) // 5 mins
        await meter(nightlyId, attempt + 1)
      }
    }
  }
}

meter.meterDatabase = meterDatabase
meter.meterApp = meterApp
meter.meterUser = meterUser
meter.USER_METER_PROJECTION = USER_METER_PROJECTION
meter.getTimeSinceLastMeterMs = getTimeSinceLastMeterMs
meter.getMaxBatchSize = getMaxBatchSize

export default meter
