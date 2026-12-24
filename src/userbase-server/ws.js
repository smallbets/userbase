import WebSocket from 'ws'
import connection from './connection'
import setup from './setup'
import uuidv4 from 'uuid/v4'
import db from './db'
import logger from './logger'
import { estimateSizeOfDdbItem, clientCanReadAndWriteBundleChunks } from './utils'
import statusCodes from './statusCodes'
import { getUserMetadataByUserId } from './user'
import peers from './peers'

const MAX_HIGHEST_SEQ_NO_ENTRIES = 50000

const canSkipRedundantPush = () => (
  process.env.USERBASE_DISABLE_SKIP_REDUNDANT_PUSH !== '1' &&
  process.env.USERBASE_DISABLE_PEER_DISCOVERY === '1' &&
  (!peers.ipAddresses || peers.ipAddresses.length === 0)
)

const SECONDS_BEFORE_ROLLBACK_GAP_TRIGGERED = 30 * 1000
const TRANSACTION_SIZE_BUNDLE_TRIGGER = 1024 * 50 // 50 KB

const CACHE_LIFE = 60 * 1000 // 60s

const DATA_STORAGE_MAX_REQUESTS_PER_SECOND = 200
const DATA_STORAGE_TOKENS_REFILLED_PER_SECOND = 20

// caps single file download and upload speed at 100 mb/s
const FILE_STORAGE_MAX_REQUESTS_PER_SECOND = 200
const FILE_STORAGE_TOKENS_REFILLED_PER_SECOND = 200

const BUNDLE_CHUNK_BATCH_SIZE = 10

const USERBASE_JS_VERSION_TAG_MAX_LEN = 50

// Rate limiter. Enforces a max of <capacity> requests per second. Once a token is taken from
// the bucket, it is refilled at a rate of 1 per second.
//
// source: https://kendru.github.io/javascript/2018/12/28/rate-limiting-in-javascript-with-a-token-bucket/
class TokenBucket {
  constructor(capacity, tokensRefilledPerSecond = 1) {
    this.capacity = this.tokens = capacity
    this.lastFilled = Date.now()
    this.tokensRefilledPerSecond = tokensRefilledPerSecond
  }

  atCapacity() {
    this.refillRequestTokens()

    if (this.tokens > 0) {
      this.tokens -= 1
      return false
    }

    return true
  }

  refillRequestTokens() {
    const now = Date.now()
    const secondsSinceLastFill = Math.floor((now - this.lastFilled) / 1000)

    this.tokens = Math.min(this.capacity, this.tokens + (secondsSinceLastFill * this.tokensRefilledPerSecond))
    this.lastFilled = now
  }
}

class Connection {
  constructor(userId, socket, clientId, adminId, appId, userbaseJsVersion) {
    this.userId = userId
    this.socket = socket
    this.clientId = clientId
    this.id = uuidv4()
    this.adminId = adminId
    this.appId = appId

    this.userbaseJsVersion = (typeof userbaseJsVersion === 'string' && userbaseJsVersion.length < USERBASE_JS_VERSION_TAG_MAX_LEN)
      ? userbaseJsVersion
      : undefined

    this.databases = {}
    this.keyValidated = false

    this.rateLimiter = new TokenBucket(DATA_STORAGE_MAX_REQUESTS_PER_SECOND, DATA_STORAGE_TOKENS_REFILLED_PER_SECOND)
    this.fileStorageRateLimiter = new TokenBucket(FILE_STORAGE_MAX_REQUESTS_PER_SECOND, FILE_STORAGE_TOKENS_REFILLED_PER_SECOND)
  }

  openDatabase(databaseId, dbNameHash, bundleSeqNo, bundleId, numChunks, encryptedBundleEncryptionKey, reopenAtSeqNo, isOwner, ownerId, attribution, shareTokenReadWritePermissions) {
    this.databases[databaseId] = {
      bundleSeqNo: bundleSeqNo > 0 ? bundleSeqNo : -1,
      bundleId,
      numChunks,
      encryptedBundleEncryptionKey,
      lastSeqNo: reopenAtSeqNo || 0,
      transactionLogSize: 0,
      init: reopenAtSeqNo !== undefined, // ensures server sends the dbNameHash & key on first ever push, not reopen
      dbNameHash,
      isOwner,
      ownerId,
      attribution,
      shareTokenReadWritePermissions,
      hasPendingGap: false,
      gapGeneration: 0,
    }
  }

  validateKey() {
    this.keyValidated = true
  }

  async push(databaseId, dbNameHash, dbKey, reopenAtSeqNo, plaintextDbKey, shareTokenEncryptedDbKey, shareTokenEncryptionKeySalt) {
    const database = this.databases[databaseId]
    if (!database) return

    const payload = {
      route: 'ApplyTransactions',
      transactionLog: [],
      dbId: databaseId,
      dbNameHash: database.dbNameHash,
      isOwner: database.isOwner,
      ownerId: database.ownerId,
      writers: database.attribution
        ? []
        : undefined,
    }

    const reopeningDatabase = reopenAtSeqNo !== undefined

    // opening databse by name, by databaseId, or by shareToken
    const openingDatabase = (dbNameHash || shareTokenEncryptedDbKey) && !reopeningDatabase && (dbKey || plaintextDbKey || shareTokenEncryptedDbKey)
    if (openingDatabase) {
      payload.dbNameHash = dbNameHash
      payload.dbKey = dbKey
      payload.plaintextDbKey = plaintextDbKey
      payload.shareTokenEncryptedDbKey = shareTokenEncryptedDbKey
      payload.shareTokenEncryptionKeySalt = shareTokenEncryptionKeySalt
    }

    let lastSeqNo = database.lastSeqNo
    const bundleSeqNo = database.bundleSeqNo

    const logChildObject = {
      connectionId: this.id,
      userId: this.userId,
      adminId: this.adminId,
      userbaseJsVersion: this.userbaseJsVersion,
      openingDatabase: openingDatabase ? true : false,
      reopenAtSeqNo,
      databaseId,
      lastSeqNo,
      bundleSeqNo,
      bundleId: database.bundleId,
      numChunks: database.numChunks,
      clientCanReadAndWriteBundleChunks: clientCanReadAndWriteBundleChunks(this.userbaseJsVersion),
      bundlingDisabled: process.env['sm.BUNDLING_DISABLED']
    }

    const writerUserIds = new Set() // used for database writers AND writeAccess permissions

    // send the bundle if one exists and haven't sent any transactions over the WebSocket yet
    if (bundleSeqNo > 0 && database.lastSeqNo === 0) {
      logger.child(logChildObject).info('Retrieving database bundle')

      if (!process.env['sm.BUNDLING_DISABLED'] && clientCanReadAndWriteBundleChunks(this.userbaseJsVersion)) {
        payload.bundleSeqNo = bundleSeqNo
        lastSeqNo = bundleSeqNo

        // tell client to wait for all bundle chunks to load
        payload.waitForFullBundle = true
        payload.encryptedBundleEncryptionKey = database.encryptedBundleEncryptionKey
        logChildObject.waitForFullBundle = true

        this.pushBundleChunks(database, databaseId, logChildObject).catch(err => {
          logger.child({ ...logChildObject, err }).warn('Failed to push bundle chunks')
        })
        const writers = database.attribution && await db.getBundleWriters(databaseId, bundleSeqNo)

        if (writers) {
          for (const userId of writers.split(',')) {
            writerUserIds.add(userId)
          }
        } else if (database.attribution) {
          throw new Error('Missing database bundle writers list')
        }
      }
    }

    // get transactions from the last sequence number
    const params = {
      TableName: setup.transactionsTableName,
      KeyConditionExpression: "#dbId = :dbId and #seqNo > :seqNo",
      ExpressionAttributeNames: {
        "#dbId": "database-id",
        "#seqNo": "sequence-no"
      },
      ExpressionAttributeValues: {
        ":dbId": databaseId,
        ":seqNo": lastSeqNo
      }
    }

    const ddbTransactionLog = []
    const gapGenAtStart = database.gapGeneration || 0
    let gapInSeqNo = false
    try {
      const ddbClient = connection.ddbClient()

      do {
        let transactionLogResponse = await ddbClient.query(params).promise()

        if (transactionLogResponse.Items.length) {
          const lastSeqNoInBatch = transactionLogResponse.Items[transactionLogResponse.Items.length - 1]['sequence-no']

          if (typeof lastSeqNoInBatch === 'number') {
            Connections.recordHighestKnownSeqNo(databaseId, lastSeqNoInBatch)
          }

          if (database.lastSeqNo < lastSeqNoInBatch) {

            for (let i = 0; i < transactionLogResponse.Items.length && !gapInSeqNo; i++) {
              const transaction = transactionLogResponse.Items[i]

              // if there's a gap in sequence numbers and past rollback buffer, rollback all transactions in gap
              gapInSeqNo = transaction['sequence-no'] > lastSeqNo + 1
              const secondsSinceCreation = gapInSeqNo && new Date() - new Date(transaction['creation-date'])

              // waiting gives opportunity for item to insert into DDB
              if (gapInSeqNo && secondsSinceCreation > SECONDS_BEFORE_ROLLBACK_GAP_TRIGGERED) {
                const rolledBackTransactions = await this.rollback(lastSeqNo, transaction['sequence-no'], databaseId, ddbClient)

                for (let j = 0; j < rolledBackTransactions.length; j++) {

                  // add transaction to the result set if have not sent it to client yet
                  if (rolledBackTransactions[j]['sequence-no'] > database.lastSeqNo) {
                    ddbTransactionLog.push(rolledBackTransactions[j])
                  }

                }
              } else if (gapInSeqNo) {
                // at this point must stop querying for more transactions
                database.hasPendingGap = true
                database.gapGeneration = (database.gapGeneration || 0) + 1
                continue
              }

              lastSeqNo = transaction['sequence-no']

              // add transaction to the result set if have not sent it to client yet
              if (transaction['sequence-no'] > database.lastSeqNo) {
                ddbTransactionLog.push(transaction)

                if (database.attribution && transaction.command !== 'Rollback') {
                  // get transaction writer
                  const userId = transaction['user-id']
                  if (userId == null) {
                    throw new Error('Database has attribution, but no user-id on transaction')
                  }
                  writerUserIds.add(userId)

                  // check for users set via write access
                  const { command } = transaction
                  if (command === 'Insert' || command === 'Update') {
                    const { writeAccess } = transaction
                    if (writeAccess && writeAccess.users) {
                      for (const userWithWriteAccess of writeAccess.users) {
                        const userIdWithWriteAccess = userWithWriteAccess.userId
                        writerUserIds.add(userIdWithWriteAccess)
                      }
                    }
                  } else if (command === 'BatchTransaction') {
                    for (const op of transaction.operations) {
                      const { writeAccess } = op
                      if (writeAccess && writeAccess.users) {
                        for (const userWithWriteAccess of writeAccess.users) {
                          const userIdWithWriteAccess = userWithWriteAccess.userId
                          writerUserIds.add(userIdWithWriteAccess)
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }

        // paginate over all results
        params.ExclusiveStartKey = transactionLogResponse.LastEvaluatedKey
      } while (params.ExclusiveStartKey && !gapInSeqNo)

    } catch (e) {
      logger.child({ ...logChildObject, err: e }).warn('Failed to push to database')
      throw new Error(e)
    }

    if (database.attribution) {
      // get all the users
      const users = await Promise.all([...writerUserIds].map(getUserMetadataByUserId))

      const userIds = {}

      // set the writers
      for (const user of users) {
        if (!user || user['deleted']) continue
        const { 'user-id': userId, username } = user
        payload.writers.push({ userId, username })
        userIds[userId] = username
      }

      // set write access users to current usernames
      ddbTransactionLog.forEach((transaction, i) => {
        const { command } = transaction
        if (command === 'Insert' || command === 'Update') {
          const { writeAccess } = transaction
          if (writeAccess && writeAccess.users) {
            const finalUsers = []
            for (const userWithWriteAccess of writeAccess.users) {
              const username = userIds[userWithWriteAccess.userId]
              if (username) finalUsers.push({ ...userWithWriteAccess, username })
            }
            ddbTransactionLog[i].writeAccess.users = finalUsers
          }
        } else if (command === 'BatchTransaction') {
          transaction.operations.forEach((op, j) => {
            const { writeAccess } = op
            if (writeAccess && writeAccess.users) {
              const finalUsers = []
              for (const userWithWriteAccess of writeAccess.users) {
                const username = userIds[userWithWriteAccess.userId]
                if (username) finalUsers.push({ ...userWithWriteAccess, username })
              }
              ddbTransactionLog[i].operations[j].writeAccess.users = finalUsers
            }
          })
        }
      })
    }

    if (openingDatabase && database.lastSeqNo !== 0) {
      logger.child(logChildObject)
        .warn('When opening database, must send client entire transaction log from tip')
      return
    }

    if (reopeningDatabase && database.lastSeqNo !== reopenAtSeqNo) {
      logger.child(logChildObject)
        .warn('When reopening database, must send client entire transaction log from requested seq no')
      return
    }

    if (!openingDatabase && !database.init) {
      logger.child(logChildObject)
        .warn('Must finish opening database before sending transactions to client')
      return
    }

    if (!ddbTransactionLog || ddbTransactionLog.length == 0) {
      if (openingDatabase || reopeningDatabase) {
        const msg = JSON.stringify(payload)
        this.socket.send(msg)

        if (payload.bundle || payload.waitForFullBundle) {
          database.lastSeqNo = payload.bundleSeqNo
        }

        database.init = true

        logger
          .child({
            ...logChildObject,
            route: payload.route,
            size: msg.length,
            bundleSeqNo: payload.bundleSeqNo,
            seqNo: database.lastSeqNo
          })
          .info('Sent initial transactions to client')
      }

      if (!gapInSeqNo && !params.ExclusiveStartKey && (database.gapGeneration || 0) === gapGenAtStart) {
        database.hasPendingGap = false
      }
      return
    }

    this.sendPayload(payload, ddbTransactionLog, database)

    if (!gapInSeqNo && !params.ExclusiveStartKey && (database.gapGeneration || 0) === gapGenAtStart) {
      database.hasPendingGap = false
    }
  }

  async rollback(lastSeqNo, thisSeqNo, databaseId, ddbClient) {
    const rolledBackTransactions = []

    for (let i = lastSeqNo + 1; i <= thisSeqNo - 1; i++) {
      const rolledbBackItem = {
        'database-id': databaseId,
        'sequence-no': i,
        'command': 'Rollback',
        'creation-date': new Date().toISOString()
      }

      const rollbackParams = {
        TableName: setup.transactionsTableName,
        Item: rolledbBackItem,
        ConditionExpression: 'attribute_not_exists(#databaseId)',
        ExpressionAttributeNames: {
          '#databaseId': 'database-id'
        }
      }

      await ddbClient.put(rollbackParams).promise()

      rolledBackTransactions.push(rolledbBackItem)
    }

    return rolledBackTransactions
  }

  sendPayload(payload, ddbTransactionLog, database) {
    let size = 0

    // only send transactions that have not been sent to client yet
    const indexOfFirstTransactionToSend = ddbTransactionLog.findIndex(transaction => {

      // check database.lastSeqNo bc could have been overwitten while DDB was paginating
      return transaction['sequence-no'] > database.lastSeqNo
    })

    if (indexOfFirstTransactionToSend === -1) return

    const transactionLog = ddbTransactionLog
      .slice(indexOfFirstTransactionToSend)
      .map(transaction => {
        size += estimateSizeOfDdbItem(transaction)

        return {
          seqNo: transaction['sequence-no'],
          command: transaction['command'],
          key: transaction['key'],
          record: transaction['record'],
          timestamp: transaction['creation-date'],
          userId: transaction['user-id'],
          fileMetadata: transaction['file-metadata'],
          fileId: transaction['file-id'],
          fileEncryptionKey: transaction['file-encryption-key'],
          dbId: transaction['database-id'],
          operations: transaction['operations'],
          writeAccess: transaction.writeAccess,
        }
      })

    if (transactionLog.length === 0) return

    // only send the payload if tx log starts with the next seqNo client is supposed to receive
    const startSeqNo = transactionLog[0]['seqNo']
    if (startSeqNo !== database.lastSeqNo + 1
      && startSeqNo !== payload.bundleSeqNo + 1) return

    let msg
    const buildBundle = database.transactionLogSize + size >= TRANSACTION_SIZE_BUNDLE_TRIGGER
      && clientCanReadAndWriteBundleChunks(this.userbaseJsVersion)
      && !process.env['sm.BUNDLING_DISABLED']

    if (buildBundle) {
      msg = JSON.stringify({ ...payload, transactionLog, buildBundle: true })
      this.socket.send(msg)
      database.transactionLogSize = 0
    } else {
      msg = JSON.stringify({ ...payload, transactionLog })
      this.socket.send(msg)
      database.transactionLogSize += size
    }

    // database.lastSeqNo should be strictly increasing
    const endSeqNo = transactionLog[transactionLog.length - 1]['seqNo']
    database.lastSeqNo = endSeqNo
    database.init = true

    logger
      .child({
        connectionId: this.id,
        userId: this.userId,
        adminId: this.adminId,
        databaseId: payload.dbId,
        route: payload.route,
        size: msg.length,
        bundleSeqNo: payload.bundleSeqNo,
        transactionLogSize: database.transactionLogSize,
        waitForFullBundle: payload.waitForFullBundle,
        buildBundle,
        startSeqNo,
        endSeqNo
      })
      .info('Sent transactions to client')
  }

  async pushBundleChunks(database, databaseId, logChildObject) {
    const { dbNameHash, isOwner, bundleSeqNo, bundleId, numChunks } = database

    const isSocketOpen = () => this.socket && (this.socket.readyState === undefined || this.socket.readyState === WebSocket.OPEN)

    // send chunks in batches of BUNDLE_CHUNK_BATCH_SIZE
    let batch = []
    let payloads = []

    for (let chunkNo = 0; chunkNo < numChunks; chunkNo++) {
      if (batch.length === 0 && !isSocketOpen()) {
        logger.child({ ...logChildObject, chunkNo }).debug('Socket closed before fetching bundle chunk batch; aborting bundle push')
        return
      }

      const payload = {
        route: 'DownloadBundleChunk',
        dbId: databaseId,
        dbNameHash,
        isOwner,
        bundleSeqNo,
        chunkNo,
      }

      if (chunkNo === 0) payload.isFirstChunk = true
      if (chunkNo === numChunks - 1) payload.isLastChunk = true

      batch.push(db.getBundleChunk(databaseId, bundleSeqNo, bundleId, chunkNo))
      payloads.push(payload)

      if (batch.length === BUNDLE_CHUNK_BATCH_SIZE || payload.isLastChunk) {
        const chunks = await Promise.all(batch)

        for (let j = 0; j < payloads.length; j++) {
          if (!isSocketOpen()) {
            logger.child({ ...logChildObject, chunkNo: payloads[j].chunkNo }).debug('Socket closed before sending bundle chunk; aborting bundle push')
            return
          }

          const payloadWithChunk = payloads[j]
          payloadWithChunk.chunk = chunks[j]
          this.socket.send(JSON.stringify(payloadWithChunk))

          logger
            .child({ ...logChildObject, ...payloadWithChunk, chunk: undefined })
            .debug('Sent bundle chunk to client')
        }

        batch = []
        payloads = []
      }
    }
  }
}

export default class Connections {
  static register(userId, socket, clientId, adminId, appId, userbaseJsVersion) {
    if (!Connections.sockets) Connections.sockets = {}
    if (!Connections.sockets[userId]) Connections.sockets[userId] = { numConnections: 0, tokens: {}, shareTokenValidationMessages: {} }
    if (!Connections.sockets[adminId]) Connections.sockets[adminId] = { numConnections: 0 }
    if (!Connections.sockets[appId]) Connections.sockets[appId] = { numConnections: 0 }

    if (!Connections.uniqueClients) Connections.uniqueClients = {}
    if (!Connections.uniqueClients[clientId]) {
      Connections.uniqueClients[clientId] = true
    } else {
      logger.child({ userId, clientId, appId, adminId, userbaseJsVersion }).warn('User attempted to open multiple socket connections from client')
      socket.close(statusCodes['Client Already Connected'])
      return false
    }

    const connection = new Connection(userId, socket, clientId, adminId, appId, userbaseJsVersion)

    Connections.sockets[userId][connection.id] = connection
    Connections.sockets[userId].numConnections += 1

    Connections.sockets[adminId][connection.id] = userId
    Connections.sockets[adminId].numConnections += 1

    Connections.sockets[appId][connection.id] = userId
    Connections.sockets[appId].numConnections += 1

    logger.child({ connectionId: connection.id, userId, clientId, adminId, appId, userbaseJsVersion }).info('WebSocket connected')

    return connection
  }

  static openDatabase({ userId, connectionId, databaseId, bundleSeqNo, bundleId, numChunks, encryptedBundleEncryptionKey, dbNameHash, dbKey, reopenAtSeqNo, isOwner, ownerId,
    attribution, plaintextDbKey, shareTokenEncryptedDbKey, shareTokenEncryptionKeySalt, shareTokenReadWritePermissions }) {
    if (!Connections.sockets || !Connections.sockets[userId] || !Connections.sockets[userId][connectionId]) return

    const conn = Connections.sockets[userId][connectionId]

    if (!conn.databases[databaseId]) {
      conn.openDatabase(databaseId, dbNameHash, bundleSeqNo, bundleId, numChunks, encryptedBundleEncryptionKey, reopenAtSeqNo, isOwner, ownerId, attribution, shareTokenReadWritePermissions)

      if (!Connections.sockets[databaseId]) Connections.sockets[databaseId] = { numConnections: 0 }
      Connections.sockets[databaseId][connectionId] = userId
      Connections.sockets[databaseId].numConnections += 1

      const { userbaseJsVersion, appId, adminId } = conn
      logger.child({ connectionId, userbaseJsVersion, databaseId, userId, appId, adminId, reopenAtSeqNo, encryptionMode: plaintextDbKey ? 'server-side' : 'end-to-end', shareTokenReadWritePermissions }).info('Database opened')
    }

    conn.push(databaseId, dbNameHash, dbKey, reopenAtSeqNo, plaintextDbKey, shareTokenEncryptedDbKey, shareTokenEncryptionKeySalt)

    return true
  }

  static isDatabaseOpen(userId, connectionId, databaseId) {
    if (!Connections.sockets || !Connections.sockets[userId] || !Connections.sockets[userId][connectionId]) return

    const conn = Connections.sockets[userId][connectionId]

    return conn.databases[databaseId] ? true : false
  }

  static getShareTokenReadWritePermissionsFromConnection(userId, connectionId, databaseId) {
    if (!Connections.sockets || !Connections.sockets[userId] || !Connections.sockets[userId][connectionId]) return

    const conn = Connections.sockets[userId][connectionId]

    return conn.databases[databaseId] && conn.databases[databaseId].shareTokenReadWritePermissions
  }

  static recordHighestKnownSeqNo(dbId, seqNo) {
    if (!dbId || typeof seqNo !== 'number' || !Number.isFinite(seqNo)) return
    const map = Connections.highestKnownSeqNo
    const prev = map.get(dbId)
    if (prev !== undefined && prev >= seqNo) return
    if (prev !== undefined) map.delete(dbId)
    map.set(dbId, seqNo)
    if (map.size > MAX_HIGHEST_SEQ_NO_ENTRIES) {
      const oldestKey = map.keys().next().value
      if (oldestKey !== undefined) map.delete(oldestKey)
    }
  }

  static getHighestKnownSeqNo(dbId) {
    if (!dbId) return 0
    return Connections.highestKnownSeqNo.get(dbId) || 0
  }

  static push(transaction) {
    const dbId = transaction['database-id']
    const txSeqNo = transaction['sequence-no']
    Connections.recordHighestKnownSeqNo(dbId, txSeqNo)

    if (!Connections.sockets || !Connections.sockets[dbId]) return

    const skipRedundantPushEnabled = canSkipRedundantPush()
    const highestKnownSeqNo = Connections.getHighestKnownSeqNo(dbId)

    for (const connectionId in Connections.sockets[dbId]) {
      const userId = Connections.sockets[dbId][connectionId]

      if (Connections.sockets[userId] && Connections.sockets[userId][connectionId]) {
        const conn = Connections.sockets[userId][connectionId]
        const database = conn.databases[dbId]
        if (!database) continue

        const prevLastSeqNo = database.lastSeqNo
        const hadPendingGap = Boolean(database.hasPendingGap)

        if (txSeqNo > prevLastSeqNo + 1) {
          database.hasPendingGap = true
          database.gapGeneration = (database.gapGeneration || 0) + 1
        }

        let sentContiguous = false

        // don't need to requery DDB if sending transaction with the next sequence no
        if (database.init && txSeqNo === prevLastSeqNo + 1) {
          const payload = {
            route: 'ApplyTransactions',
            dbId,
            dbNameHash: database.dbNameHash,
            isOwner: database.isOwner,
            ownerId: database.ownerId,
            writers: database['attribution']
              ? [{ userId: transaction['user-id'], username: transaction['username'] }]
              : undefined
          }

          conn.sendPayload(payload, [transaction], database)
          sentContiguous = database.lastSeqNo === txSeqNo
        }

        // Only skip requerying DDB when in single-instance mode (no remote peers),
        // we sent the exact next contiguous transaction with no pending gap, AND
        // no higher sequence number has been allocated/committed/observed for this DB.
        if (
          skipRedundantPushEnabled &&
          sentContiguous &&
          !hadPendingGap &&
          !database.hasPendingGap &&
          txSeqNo >= highestKnownSeqNo
        ) {
          continue
        }

        // requery DDB in case there are any lingering transactions that need to get pushed out
        Promise.resolve(conn.push(dbId)).catch(() => {})
      }
    }
  }

  static pushUpdatedUser(updatedUser, thisConnectionId) {
    const userId = updatedUser.userId
    if (!Connections.sockets || !Connections.sockets[userId]) return

    const payload = JSON.stringify({
      route: 'UpdatedUser',
      updatedUser,
    })

    for (const connectionId in Connections.sockets[userId]) {
      // no need to push over WebSocket to current connection. Current connection will handle it in response to request
      if (connectionId === thisConnectionId) continue

      const conn = Connections.sockets[userId][connectionId]
      if (conn.socket) {
        conn.socket.send(payload)
      }
    }
  }

  static close(connection) {
    const { userId, id, clientId, adminId, appId } = connection
    const connectionId = id

    logger.child({ userId, connectionId, clientId, adminId, appId }).info('WebSocket closing')

    for (const dbId in Connections.sockets[userId][connectionId].databases) {
      delete Connections.sockets[dbId][connectionId]
      Connections.sockets[dbId].numConnections -= 1
      if (Connections.sockets[dbId].numConnections === 0) delete Connections.sockets[dbId]
    }

    delete Connections.sockets[userId][connectionId]
    Connections.sockets[userId].numConnections -= 1
    if (Connections.sockets[userId].numConnections === 0) delete Connections.sockets[userId]

    delete Connections.sockets[adminId][connectionId]
    Connections.sockets[adminId].numConnections -= 1
    if (Connections.sockets[adminId].numConnections === 0) delete Connections.sockets[adminId]

    delete Connections.sockets[appId][connectionId]
    Connections.sockets[appId].numConnections -= 1
    if (Connections.sockets[appId].numConnections === 0) delete Connections.sockets[appId]

    delete Connections.uniqueClients[clientId]
  }

  static closeUsersConnectedClients(userId) {
    if (!Connections.sockets || !Connections.sockets[userId]) return

    for (const conn of Object.values(Connections.sockets[userId])) {
      if (conn && conn.socket && typeof conn.socket.close === 'function') {
        conn.socket.close()
      }
    }
  }

  static closeAppsConnectedClients(appId) {
    if (!Connections.sockets || !Connections.sockets[appId]) return

    const userIds = new Set()
    for (const [key, userId] of Object.entries(Connections.sockets[appId])) {
      if (key !== 'numConnections' && typeof userId === 'string') {
        userIds.add(userId)
      }
    }
    for (const userId of userIds) {
      this.closeUsersConnectedClients(userId)
    }
  }

  static closeAdminsConnectedClients(adminId) {
    if (!Connections.sockets || !Connections.sockets[adminId]) return

    const userIds = new Set()
    for (const [key, userId] of Object.entries(Connections.sockets[adminId])) {
      if (key !== 'numConnections' && typeof userId === 'string') {
        userIds.add(userId)
      }
    }
    for (const userId of userIds) {
      this.closeUsersConnectedClients(userId)
    }
  }

  static cacheToken(userId, token) {
    if (!Connections.sockets || !Connections.sockets[userId] || !Connections.sockets[userId].tokens) return

    // after CACHE_LIFE seconds, delete the token from the cache
    Connections.sockets[userId].tokens[token] = setTimeout(() => {
      if (Connections.sockets && Connections.sockets[userId] && Connections.sockets[userId].tokens) {
        delete Connections.sockets[userId].tokens[token]
      }
    },
      CACHE_LIFE
    )
  }

  static isTokenCached(userId, token) {
    if (!Connections.sockets || !Connections.sockets[userId] || !Connections.sockets[userId].tokens || !Connections.sockets[userId].tokens[token]) return false

    // reset the cache
    clearTimeout(Connections.sockets[userId].tokens[token])
    this.cacheToken(userId, token)
    return true
  }

  static invalidateToken(userId, token) {
    if (!Connections.sockets || !Connections.sockets[userId] || !Connections.sockets[userId].tokens) return
    if (Connections.sockets[userId].tokens[token]) {
      clearTimeout(Connections.sockets[userId].tokens[token])
      delete Connections.sockets[userId].tokens[token]
    }
  }

  static cacheShareTokenReadWritePermissions(userId, validationMessage, shareTokenReadWritePermissions) {
    if (!Connections.sockets || !Connections.sockets[userId] || !Connections.sockets[userId].shareTokenValidationMessages) return

    Connections.sockets[userId].shareTokenValidationMessages[validationMessage] = shareTokenReadWritePermissions

    // after CACHE_LIFE seconds, delete the validationMessage from the cache
    setTimeout(() => {
      if (Connections.sockets && Connections.sockets[userId] && Connections.sockets[userId].shareTokenValidationMessages) {
        delete Connections.sockets[userId].shareTokenValidationMessages[validationMessage]
      }
    },
      CACHE_LIFE
    )
  }

  static getShareTokenReadWritePermissionsFromCache(userId, validationMessage) {
    const shareTokenReadWritePermissions = Connections.sockets && Connections.sockets[userId] &&
      Connections.sockets[userId].shareTokenValidationMessages &&
      Connections.sockets[userId].shareTokenValidationMessages[validationMessage]

    return shareTokenReadWritePermissions
  }
}

Connections.highestKnownSeqNo = new Map()
