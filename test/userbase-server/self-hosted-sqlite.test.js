import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import net from 'net'
import http from 'http'
import zlib from 'zlib'
import crypto from 'crypto'
const Database = require('../../src/userbase-server/node_modules/better-sqlite3')

import selfHostedConfig from '../../src/userbase-server/selfHostedConfig'
import schema from '../../src/userbase-server/sqlite/schema'
import createSqliteDdbClient from '../../src/userbase-server/sqlite/ddbClient'
import createSqliteS3Client from '../../src/userbase-server/sqlite/s3Client'
import volumeGuard from '../../src/userbase-server/sqlite/volumeGuard'
import importer from '../../src/userbase-server/sqlite/importer'
import sqlite from '../../src/userbase-server/sqlite'
import emailService from '../../src/userbase-server/email'
import exporter from '../../src/userbase-server/exporter'
import setup from '../../src/userbase-server/setup'
import admin from '../../src/userbase-server/admin'
import dbController from '../../src/userbase-server/db'
import userController from '../../src/userbase-server/user'
import connections from '../../src/userbase-server/ws'
import cache from '../../src/userbase-server/cache'
import meter from '../../src/userbase-server/meter'
import purge from '../../src/userbase-server/purge'

let passed = 0
let failed = 0

const test = async (name, fn) => {
  try {
    await fn()
    passed += 1
    // eslint-disable-next-line no-console
    console.log(`  PASS  ${name}`)
  } catch (e) {
    failed += 1
    // eslint-disable-next-line no-console
    console.error(`  FAIL  ${name}\n        ${e && e.stack ? e.stack : e}`)
  }
}

const makeTempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ub-sqlite-test-'))

const rmDirRecursive = (dir) => {
  if (!dir || !fs.existsSync(dir)) return
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (let i = 0; i < entries.length; i++) {
    const full = path.join(dir, entries[i].name)
    if (entries[i].isDirectory()) rmDirRecursive(full)
    else fs.unlinkSync(full)
  }
  fs.rmdirSync(dir)
}

const openFreshMemoryClients = () => {
  const db = new Database(':memory:')
  schema.initializeSchema(db)
  return {
    db,
    ddb: createSqliteDdbClient(db),
    s3: createSqliteS3Client(db),
  }
}

const runAll = async () => {
  await test('Hard Invariant 1: defaults preserve AWS hosted mode when env vars unset', async () => {
    const prevSelf = process.env.USERBASE_SELF_HOSTED
    const prevBackend = process.env.USERBASE_STORAGE_BACKEND
    delete process.env.USERBASE_SELF_HOSTED
    delete process.env.USERBASE_STORAGE_BACKEND
    try {
      assert.strictEqual(selfHostedConfig.isSelfHosted(), false)
      assert.strictEqual(selfHostedConfig.isSqliteBackend(), false)
      assert.strictEqual(admin.saasSubscriptionActive({}), false)
      assert.strictEqual(admin.saasSubscriptionActive({ 'stripe-saas-subscription-status': 'active' }), true)

      process.env.USERBASE_SELF_HOSTED = '1'
      assert.strictEqual(selfHostedConfig.isSelfHosted(), true)
      assert.strictEqual(admin.saasSubscriptionActive({}), true)
    } finally {
      if (prevSelf === undefined) delete process.env.USERBASE_SELF_HOSTED
      else process.env.USERBASE_SELF_HOSTED = prevSelf
      if (prevBackend === undefined) delete process.env.USERBASE_STORAGE_BACKEND
      else process.env.USERBASE_STORAGE_BACKEND = prevBackend
    }
  })

  await test('Trap 1: exact ConditionalCheckFailedException (name, code, message) & all transactWrite bracketed reasons + rollback', async () => {
    const { db, ddb } = openFreshMemoryClients()
    try {
      await ddb.put({
        TableName: 'userbase-prod-v1-admins',
        Item: { email: 'a@example.com', 'admin-id': 'adm-1', 'full-name': 'A' },
        ConditionExpression: 'attribute_not_exists(email)',
      }).promise()

      let singleErr
      try {
        await ddb.put({
          TableName: 'userbase-prod-v1-admins',
          Item: { email: 'a@example.com', 'admin-id': 'adm-2', 'full-name': 'B' },
          ConditionExpression: 'attribute_not_exists(email)',
        }).promise()
      } catch (e) {
        singleErr = e
      }
      assert(singleErr, 'Expected ConditionalCheckFailedException')
      assert.strictEqual(singleErr.name, 'ConditionalCheckFailedException')
      assert.strictEqual(singleErr.code, 'ConditionalCheckFailedException')
      assert.strictEqual(singleErr.message, 'The conditional request failed')

      // transactWrite Case A: [ConditionalCheckFailed, None]
      let txErrA
      try {
        await ddb.transactWrite({
          TransactItems: [
            {
              Delete: {
                TableName: 'userbase-prod-v1-admins',
                Key: { email: 'missing@example.com' },
                ConditionExpression: 'attribute_exists(email)',
              },
            },
            {
              Put: {
                TableName: 'userbase-prod-v1-admins',
                Item: { email: 'new@example.com', 'admin-id': 'adm-new' },
                ConditionExpression: 'attribute_not_exists(email)',
              },
            },
          ],
        }).promise()
      } catch (e) {
        txErrA = e
      }
      assert(txErrA)
      assert.strictEqual(txErrA.name, 'TransactionCanceledException')
      assert.strictEqual(txErrA.code, 'TransactionCanceledException')
      assert(txErrA.message.includes('[ConditionalCheckFailed, None]'), `Unexpected msg: ${txErrA.message}`)
      // Verify item 2 did NOT commit
      const checkNew = await ddb.get({
        TableName: 'userbase-prod-v1-admins',
        Key: { email: 'new@example.com' },
      }).promise()
      assert.strictEqual(checkNew.Item, undefined)

      // transactWrite Case B: [None, ConditionalCheckFailed]
      let txErrB
      try {
        await ddb.transactWrite({
          TransactItems: [
            {
              Delete: {
                TableName: 'userbase-prod-v1-admins',
                Key: { email: 'a@example.com' },
                ConditionExpression: 'attribute_exists(email)',
              },
            },
            {
              Put: {
                TableName: 'userbase-prod-v1-admins',
                Item: { email: 'a@example.com', 'admin-id': 'adm-dup' },
                ConditionExpression: 'attribute_not_exists(email)',
              },
            },
          ],
        }).promise()
      } catch (e) {
        txErrB = e
      }
      assert(txErrB)
      assert(txErrB.message.includes('[None, ConditionalCheckFailed]'), `Unexpected msg: ${txErrB.message}`)
      // Verify item 1 Delete rolled back!
      const stillThere = await ddb.get({
        TableName: 'userbase-prod-v1-admins',
        Key: { email: 'a@example.com' },
      }).promise()
      assert.strictEqual(stillThere.Item['admin-id'], 'adm-1')

      // transactWrite Case C: [ConditionalCheckFailed, ConditionalCheckFailed]
      let txErrC
      try {
        await ddb.transactWrite({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: 'userbase-prod-v1-admins',
                Key: { email: 'a@example.com' },
                ConditionExpression: 'attribute_exists(deleted)',
              },
            },
            {
              Put: {
                TableName: 'userbase-prod-v1-admins',
                Item: { email: 'a@example.com', 'admin-id': 'adm-3' },
                ConditionExpression: 'attribute_not_exists(email)',
              },
            },
          ],
        }).promise()
      } catch (e) {
        txErrC = e
      }
      assert(txErrC)
      assert(txErrC.message.includes('[ConditionalCheckFailed, ConditionalCheckFailed]'), `Unexpected msg: ${txErrC.message}`)
    } finally {
      db.close()
    }
  })

  await test('Trap 2: seed-not-saved-yet conditional overwrite on users signup & username update', async () => {
    const { db, ddb } = openFreshMemoryClients()
    try {
      await ddb.put({
        TableName: 'userbase-prod-v1-users',
        Item: {
          username: 'alice',
          'app-id': 'app-1',
          'user-id': 'u-old',
          'seed-not-saved-yet': true,
        },
        ConditionExpression: 'attribute_not_exists(username) or attribute_exists(#seedNotSavedYet)',
        ExpressionAttributeNames: { '#seedNotSavedYet': 'seed-not-saved-yet' },
      }).promise()

      // Overwrite succeeds while seed-not-saved-yet exists
      await ddb.put({
        TableName: 'userbase-prod-v1-users',
        Item: {
          username: 'alice',
          'app-id': 'app-1',
          'user-id': 'u-new',
        },
        ConditionExpression: 'attribute_not_exists(username) or attribute_exists(#seedNotSavedYet)',
        ExpressionAttributeNames: { '#seedNotSavedYet': 'seed-not-saved-yet' },
      }).promise()

      const got = await ddb.get({
        TableName: 'userbase-prod-v1-users',
        Key: { username: 'alice', 'app-id': 'app-1' },
      }).promise()
      assert.strictEqual(got.Item['user-id'], 'u-new')
      assert.strictEqual(Object.prototype.hasOwnProperty.call(got.Item, 'seed-not-saved-yet'), false)

      // Second overwrite MUST fail now that seed-not-saved-yet is absent
      let err
      try {
        await ddb.put({
          TableName: 'userbase-prod-v1-users',
          Item: { username: 'alice', 'app-id': 'app-1', 'user-id': 'u-hijack' },
          ConditionExpression: 'attribute_not_exists(username) or attribute_exists(#seedNotSavedYet)',
          ExpressionAttributeNames: { '#seedNotSavedYet': 'seed-not-saved-yet' },
        }).promise()
      } catch (e) {
        err = e
      }
      assert(err && err.name === 'ConditionalCheckFailedException')
    } finally {
      db.close()
    }
  })

  await test('Trap 3: atomic INTEGER sequence-no allocation (ADD + UPDATED_NEW), Rollback tombstones, numeric ascending query', async () => {
    const { db, ddb } = openFreshMemoryClients()
    try {
      await ddb.put({
        TableName: 'userbase-prod-v1-databases',
        Item: { 'database-id': 'db-1', 'next-seq-number': 0 },
      }).promise()

      const seqs = await Promise.all(
        Array.from({ length: 12 }, () => ddb.update({
          TableName: 'userbase-prod-v1-databases',
          Key: { 'database-id': 'db-1' },
          UpdateExpression: 'add #nextSeqNumber :num',
          ExpressionAttributeNames: { '#nextSeqNumber': 'next-seq-number' },
          ExpressionAttributeValues: { ':num': 1 },
          ReturnValues: 'UPDATED_NEW',
        }).promise())
      )
      const allocated = seqs.map(r => r.Attributes['next-seq-number']).sort((a, b) => a - b)
      assert.deepStrictEqual(allocated, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])

      // Insert out of order including seq 2 and seq 10 + a Rollback tombstone at seq 5
      for (const seq of [10, 2, 1, 12, 5]) {
        await ddb.put({
          TableName: 'userbase-prod-v1-transactions',
          Item: {
            'database-id': 'db-1',
            'sequence-no': seq,
            command: seq === 5 ? 'Rollback' : 'Insert',
          },
          ConditionExpression: 'attribute_not_exists(#dbId)',
          ExpressionAttributeNames: { '#dbId': 'database-id' },
        }).promise()
      }

      const q = await ddb.query({
        TableName: 'userbase-prod-v1-transactions',
        KeyConditionExpression: '#dbId = :dbId and #seqNo > :seqNo',
        ExpressionAttributeNames: { '#dbId': 'database-id', '#seqNo': 'sequence-no' },
        ExpressionAttributeValues: { ':dbId': 'db-1', ':seqNo': 1 },
      }).promise()
      // Numeric ordering: 2, 5, 10, 12 (NOT lexicographical '10', '12', '2', '5')
      assert.deepStrictEqual(q.Items.map(i => i['sequence-no']), [2, 5, 10, 12])
      assert.strictEqual(q.Items[1].command, 'Rollback')
    } finally {
      db.close()
    }
  })

  await test('Trap 4 & Trap 5: REMOVE omits keys (no NULL leak) and Binary Buffer round-trips on users & deleted-users', async () => {
    const { db, ddb } = openFreshMemoryClients()
    try {
      const pwToken = crypto.randomBytes(32)
      const tempToken = crypto.randomBytes(32)

      await ddb.put({
        TableName: 'userbase-prod-v1-users',
        Item: {
          username: 'bob',
          'app-id': 'app-1',
          'user-id': 'u-bob',
          'password-token': pwToken,
          'temp-password-token': tempToken,
          'optional-undef': undefined,
          'seed-not-saved-yet': true,
        },
      }).promise()

      const got = await ddb.get({
        TableName: 'userbase-prod-v1-users',
        Key: { username: 'bob', 'app-id': 'app-1' },
      }).promise()
      assert.strictEqual(Buffer.isBuffer(got.Item['password-token']), true)
      assert.strictEqual(pwToken.equals(got.Item['password-token']), true)
      assert.strictEqual(Buffer.isBuffer(got.Item['temp-password-token']), true)
      assert.strictEqual(tempToken.equals(got.Item['temp-password-token']), true)
      assert.strictEqual(Object.prototype.hasOwnProperty.call(got.Item, 'optional-undef'), false)

      // REMOVE temp-password-token and SET email in one UpdateExpression (both REMOVE...SET order)
      await ddb.update({
        TableName: 'userbase-prod-v1-users',
        Key: { username: 'bob', 'app-id': 'app-1' },
        UpdateExpression: 'REMOVE #tempToken, #seed SET email = :email',
        ExpressionAttributeNames: {
          '#tempToken': 'temp-password-token',
          '#seed': 'seed-not-saved-yet',
        },
        ExpressionAttributeValues: { ':email': 'bob@example.com' },
      }).promise()

      const afterUpdate = await ddb.get({
        TableName: 'userbase-prod-v1-users',
        Key: { username: 'bob', 'app-id': 'app-1' },
      }).promise()
      assert.strictEqual(afterUpdate.Item.email, 'bob@example.com')
      assert.strictEqual(Object.prototype.hasOwnProperty.call(afterUpdate.Item, 'temp-password-token'), false)
      assert.strictEqual(Object.prototype.hasOwnProperty.call(afterUpdate.Item, 'seed-not-saved-yet'), false)
      assert.strictEqual(pwToken.equals(afterUpdate.Item['password-token']), true)

      // Also verify Buffer round-trip in deleted-users (stored via tagged data_json)
      await ddb.put({
        TableName: 'userbase-prod-v1-deleted-users',
        Item: { ...afterUpdate.Item },
      }).promise()
      const delGot = await ddb.get({
        TableName: 'userbase-prod-v1-deleted-users',
        Key: { 'user-id': 'u-bob' },
      }).promise()
      assert.strictEqual(Buffer.isBuffer(delGot.Item['password-token']), true)
      assert.strictEqual(pwToken.equals(delGot.Item['password-token']), true)
    } finally {
      db.close()
    }
  })

  await test('Trap 6: keyset pagination (AppIdIndex 2-key, UserDatabaseIdIndex 3-key, ScanIndexForward, dual-cursor < / >)', async () => {
    const { db, ddb } = openFreshMemoryClients()
    try {
      for (const u of ['u1', 'u2', 'u3', 'u4', 'u5']) {
        await ddb.put({
          TableName: 'userbase-prod-v1-users',
          Item: { username: u, 'app-id': 'app-p', 'user-id': `id-${u}` },
        }).promise()
        await ddb.put({
          TableName: 'userbase-prod-v1-user-databases',
          Item: {
            'user-id': `id-${u}`,
            'database-name-hash': `hash-${u}`,
            'database-id': 'shared-db',
          },
        }).promise()
      }

      // AppIdIndex pagination (2-key LastEvaluatedKey)
      const collectedUsers = []
      let lek
      do {
        const page = await ddb.query({
          TableName: 'userbase-prod-v1-users',
          IndexName: 'AppIdIndex',
          KeyConditionExpression: '#appId = :appId',
          ExpressionAttributeNames: { '#appId': 'app-id' },
          ExpressionAttributeValues: { ':appId': 'app-p' },
          Limit: 2,
          ExclusiveStartKey: lek,
        }).promise()
        if (page.LastEvaluatedKey) {
          assert.deepStrictEqual(Object.keys(page.LastEvaluatedKey).sort(), ['app-id', 'username'])
        }
        collectedUsers.push(...page.Items.map(i => i.username))
        lek = page.LastEvaluatedKey
      } while (lek)
      assert.deepStrictEqual(collectedUsers, ['u1', 'u2', 'u3', 'u4', 'u5'])

      // Dual-cursor sharing query on UserDatabaseIdIndex (< id-u3 AND > id-u3) with 3-key cursor
      const lessPage = await ddb.query({
        TableName: 'userbase-prod-v1-user-databases',
        IndexName: 'UserDatabaseIdIndex',
        KeyConditionExpression: '#dbId = :dbId and #userId < :userId',
        ExpressionAttributeNames: { '#dbId': 'database-id', '#userId': 'user-id' },
        ExpressionAttributeValues: { ':dbId': 'shared-db', ':userId': 'id-u3' },
        Limit: 1,
      }).promise()
      assert.deepStrictEqual(lessPage.Items.map(i => i['user-id']), ['id-u1'])
      assert.deepStrictEqual(
        Object.keys(lessPage.LastEvaluatedKey).sort(),
        ['database-id', 'database-name-hash', 'user-id']
      )
      const lessPage2 = await ddb.query({
        TableName: 'userbase-prod-v1-user-databases',
        IndexName: 'UserDatabaseIdIndex',
        KeyConditionExpression: '#dbId = :dbId and #userId < :userId',
        ExpressionAttributeNames: { '#dbId': 'database-id', '#userId': 'user-id' },
        ExpressionAttributeValues: { ':dbId': 'shared-db', ':userId': 'id-u3' },
        ExclusiveStartKey: lessPage.LastEvaluatedKey,
      }).promise()
      assert.deepStrictEqual(lessPage2.Items.map(i => i['user-id']), ['id-u2'])

      const moreDesc = await ddb.query({
        TableName: 'userbase-prod-v1-user-databases',
        IndexName: 'UserDatabaseIdIndex',
        KeyConditionExpression: '#dbId = :dbId and #userId > :userId',
        ExpressionAttributeNames: { '#dbId': 'database-id', '#userId': 'user-id' },
        ExpressionAttributeValues: { ':dbId': 'shared-db', ':userId': 'id-u3' },
        ScanIndexForward: false,
      }).promise()
      assert.deepStrictEqual(moreDesc.Items.map(i => i['user-id']), ['id-u5', 'id-u4'])
    } finally {
      db.close()
    }
  })

  await test('Trap 7: TTL expiry filtering on read + cleanupExpiredTtlAndVacuum', async () => {
    const { db, ddb } = openFreshMemoryClients()
    try {
      const pastTtl = Math.floor(Date.now() / 1000) - 60
      const futureTtl = Math.floor(Date.now() / 1000) + 3600

      await ddb.put({
        TableName: 'userbase-prod-v1-sessions',
        Item: { 'session-id': 'expired-s', 'auth-token': 'tok-exp', ttl: pastTtl },
      }).promise()
      await ddb.put({
        TableName: 'userbase-prod-v1-sessions',
        Item: { 'session-id': 'live-s', 'auth-token': 'tok-live', ttl: futureTtl },
      }).promise()
      await ddb.put({
        TableName: 'userbase-prod-v1-user-databases',
        Item: { 'user-id': 'u1', 'database-name-hash': 'h-exp', 'database-id': 'd1', ttl: pastTtl },
      }).promise()

      // Expired session must NOT be returned by get, query, or scan
      assert.strictEqual((await ddb.get({ TableName: 'userbase-prod-v1-sessions', Key: { 'session-id': 'expired-s' } }).promise()).Item, undefined)
      assert.strictEqual((await ddb.get({ TableName: 'userbase-prod-v1-sessions', Key: { 'session-id': 'live-s' } }).promise()).Item['session-id'], 'live-s')
      const scanRes = await ddb.scan({ TableName: 'userbase-prod-v1-sessions' }).promise()
      assert.deepStrictEqual(scanRes.Items.map(i => i['session-id']), ['live-s'])

      // Background cleanup physically deletes expired rows and runs incremental_vacuum
      const cleaned = sqlite.cleanupExpiredTtlAndVacuum(db)
      assert.strictEqual(cleaned.deletedSessions, 1)
      assert.strictEqual(cleaned.deletedUserDatabases, 1)
      assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c, 1)
      assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM user_databases').get().c, 0)
    } finally {
      db.close()
    }
  })

  await test('Trap 8: /proc/mounts ephemeral disk protection refuses rootfs/tmpfs and accepts persistent mount or opt-out', async () => {
    const persistentDir = fs.realpathSync(makeTempDir())
    try {
      const sampleMounts = [
        'overlay / overlay rw,relatime 0 0',
        'tmpfs /tmp tmpfs rw,nosuid 0 0',
        `/dev/vda1 ${persistentDir} ext4 rw,relatime 0 0`,
      ].join('\n')

      const parsed = volumeGuard.parseProcMounts(sampleMounts)
      assert.strictEqual(parsed.length, 3)

      // Refuses ephemeral rootfs
      assert.throws(() => {
        volumeGuard.assertPersistentVolume('/app/userbase.db', {
          platform: 'linux',
          mountsContent: sampleMounts,
          allowEphemeral: false,
        })
      }, /Refusing to boot.*EPHEMERAL/i)

      // Refuses tmpfs
      assert.throws(() => {
        volumeGuard.assertPersistentVolume('/tmp/userbase.db', {
          platform: 'linux',
          mountsContent: sampleMounts,
          allowEphemeral: false,
        })
      }, /Refusing to boot.*ephemeral/i)

      // Accepts persistent ext4 mount!
      const okMount = volumeGuard.assertPersistentVolume(path.join(persistentDir, 'userbase.db'), {
        platform: 'linux',
        mountsContent: sampleMounts,
        allowEphemeral: false,
      })
      assert.strictEqual(okMount.ok, true)
      assert.strictEqual(okMount.mount.mountPoint, persistentDir)

      // Accepts explicit opt-out
      const optedOut = volumeGuard.assertPersistentVolume('/tmp/userbase.db', {
        platform: 'linux',
        mountsContent: sampleMounts,
        allowEphemeral: true,
      })
      assert.strictEqual(optedOut.bypassed, true)
    } finally {
      rmDirRecursive(persistentDir)
    }
  })

  await test('USERBASE_IMPORT_URL streaming download, SHA-256 verification, PRAGMA quick_check, and force overwrite', async () => {
    const dir = makeTempDir()
    let server
    try {
      // Build a valid SQLite DB and gzip it
      const srcDbPath = path.join(dir, 'source.db')
      const srcDb = new Database(srcDbPath)
      schema.initializeSchema(srcDb)
      srcDb.prepare('INSERT INTO admins (email, admin_id, data_json) VALUES (?, ?, ?)').run(
        'imported@example.com',
        'adm-imported',
        JSON.stringify({ email: 'imported@example.com', 'admin-id': 'adm-imported', 'full-name': 'Imported' })
      )
      srcDb.pragma('wal_checkpoint(TRUNCATE)')
      srcDb.close()

      const gzBuffer = zlib.gzipSync(fs.readFileSync(srcDbPath))
      const validSha256 = crypto.createHash('sha256').update(gzBuffer).digest('hex')
      const corruptGzBuffer = zlib.gzipSync(Buffer.from('not a valid sqlite database at all'))

      server = http.createServer((req, res) => {
        if (req.url === '/valid.db.gz') {
          res.writeHead(200, { 'Content-Type': 'application/gzip' })
          res.end(gzBuffer)
        } else if (req.url === '/corrupt.db.gz') {
          res.writeHead(200, { 'Content-Type': 'application/gzip' })
          res.end(corruptGzBuffer)
        } else {
          res.writeHead(404)
          res.end()
        }
      })
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      const port = server.address().port

      const targetPath = path.join(dir, 'target', 'userbase.db')

      // 1. Wrong SHA-256 must reject and leave no file behind
      let shaErr
      try {
        await importer.maybeImportDatabase(targetPath, {
          importConfig: { url: `http://127.0.0.1:${port}/valid.db.gz`, force: false },
          expectedSha256: '0'.repeat(64),
        })
      } catch (e) {
        shaErr = e
      }
      assert(shaErr && shaErr.message.includes('USERBASE_IMPORT_SHA256 mismatch'))
      assert.strictEqual(fs.existsSync(targetPath), false)

      // 2. Corrupt SQLite must fail quick_check and leave no file behind
      let corruptErr
      try {
        await importer.maybeImportDatabase(targetPath, {
          importConfig: { url: `http://127.0.0.1:${port}/corrupt.db.gz`, force: false },
          expectedSha256: null,
        })
      } catch (e) {
        corruptErr = e
      }
      assert(corruptErr)
      assert.strictEqual(fs.existsSync(targetPath), false)

      // 3. Valid download + SHA-256 succeeds
      const res1 = await importer.maybeImportDatabase(targetPath, {
        importConfig: { url: `http://127.0.0.1:${port}/valid.db.gz`, force: false },
        expectedSha256: validSha256,
      })
      assert.strictEqual(res1.imported, true)
      assert.strictEqual(res1.sha256, validSha256)
      assert.strictEqual(fs.existsSync(targetPath), true)

      // 4. Subsequent boot without force skips download
      const res2 = await importer.maybeImportDatabase(targetPath, {
        importConfig: { url: `http://127.0.0.1:${port}/valid.db.gz`, force: false },
        expectedSha256: validSha256,
      })
      assert.strictEqual(res2.imported, false)
      assert.strictEqual(res2.skippedExisting, true)

      // 5. Force overwrite replaces cleanly
      const res3 = await importer.maybeImportDatabase(targetPath, {
        importConfig: { url: `http://127.0.0.1:${port}/valid.db.gz`, force: true },
        expectedSha256: validSha256,
      })
      assert.strictEqual(res3.imported, true)

      const verifyDb = new Database(targetPath, { readonly: true })
      const row = verifyDb.prepare('SELECT admin_id FROM admins WHERE email = ?').get('imported@example.com')
      assert.strictEqual(row.admin_id, 'adm-imported')
      verifyDb.close()
    } finally {
      if (server) await new Promise(resolve => server.close(resolve))
      rmDirRecursive(dir)
    }
  })

  await test('S3 blobs client (prefix range scan, ContinuationToken, NoSuchKey, deleteObjects) & db.backup() consistency', async () => {
    const dir = makeTempDir()
    const dbPath = path.join(dir, 'live.db')
    const backupPath = path.join(dir, 'backup.db')
    try {
      await sqlite.init({
        sqlitePath: dbPath,
        volumeGuardOptions: { allowEphemeral: true },
        importerOptions: { importConfig: null },
      })
      const s3 = sqlite.getS3Client()

      const payload = Buffer.from([1, 2, 3, 255, 0, 42])
      await s3.upload({ Bucket: 'database-states', Key: 'db-a/10/b1/0', Body: payload }).promise()
      await s3.putObject({ Bucket: 'database-states', Key: 'db-a/10/b1/1', Body: 'chunk-1' }).promise()
      await s3.putObject({ Bucket: 'database-states', Key: 'db-b/1/b2/0', Body: 'other-db' }).promise()

      const got = await s3.getObject({ Bucket: 'database-states', Key: 'db-a/10/b1/0' }).promise()
      assert.strictEqual(Buffer.isBuffer(got.Body), true)
      assert.strictEqual(payload.equals(got.Body), true)
      assert(got.LastModified instanceof Date)

      let noKeyErr
      try {
        await s3.getObject({ Bucket: 'database-states', Key: 'missing' }).promise()
      } catch (e) {
        noKeyErr = e
      }
      assert(noKeyErr && noKeyErr.code === 'NoSuchKey' && noKeyErr.statusCode === 404)

      const page1 = await s3.listObjectsV2({ Bucket: 'database-states', Prefix: 'db-a/', MaxKeys: 1 }).promise()
      assert.strictEqual(page1.IsTruncated, true)
      assert.strictEqual(page1.Contents.length, 1)
      assert.strictEqual(page1.Contents[0].Key, 'db-a/10/b1/0')
      assert(page1.Contents[0].LastModified instanceof Date)

      const page2 = await s3.listObjectsV2({
        Bucket: 'database-states',
        Prefix: 'db-a/',
        MaxKeys: 1,
        ContinuationToken: page1.NextContinuationToken,
      }).promise()
      assert.strictEqual(page2.IsTruncated, false)
      assert.deepStrictEqual(page2.Contents.map(c => c.Key), ['db-a/10/b1/1'])

      // Online WAL-safe db.backup()
      await sqlite.createConsistentBackup(backupPath)
      const checkDb = new Database(backupPath, { readonly: true })
      const integrity = checkDb.pragma('integrity_check')
      assert.strictEqual(integrity[0].integrity_check, 'ok')
      assert.strictEqual(checkDb.prepare('SELECT COUNT(*) AS c FROM blobs').get().c, 3)
      checkDb.close()

      await s3.deleteObjects({
        Bucket: 'database-states',
        Delete: { Objects: [{ Key: 'db-a/10/b1/0' }, { Key: 'db-a/10/b1/1' }] },
      }).promise()
      const afterDel = await s3.listObjectsV2({ Bucket: 'database-states', Prefix: 'db-a/' }).promise()
      assert.strictEqual(afterDel.Contents.length, 0)
    } finally {
      sqlite.close()
      rmDirRecursive(dir)
    }
  })

  await test('Optional email: graceful 503 when unconfigured & real local SMTP delivery when configured', async () => {
    const saved = {
      SMTP_URL: process.env.SMTP_URL,
      SMTP_HOST: process.env.SMTP_HOST,
      SMTP_PORT: process.env.SMTP_PORT,
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      USERBASE_EMAIL_TRANSPORT: process.env.USERBASE_EMAIL_TRANSPORT,
    }
    delete process.env.SMTP_URL
    delete process.env.SMTP_HOST
    delete process.env.SMTP_PORT
    delete process.env.RESEND_API_KEY
    delete process.env.USERBASE_EMAIL_TRANSPORT
    emailService.resetCache()

    let smtpServer
    try {
      assert.strictEqual(emailService.isEmailConfigured(), false)
      let err
      try {
        await emailService.sendSelfHostedEmail('u@example.com', 'Reset', 'Hello', 'example.com')
      } catch (e) {
        err = e
      }
      assert(err && err.status === 503 && err.error && err.error.name === 'EmailNotConfigured')

      // Spin up minimal RFC5321 local SMTP sink and test real nodemailer delivery
      let receivedData = ''
      smtpServer = net.createServer((socket) => {
        socket.write('220 localhost ESMTP\r\n')
        let inData = false
        socket.on('data', (chunk) => {
          const text = chunk.toString('utf8')
          if (inData) {
            receivedData += text
            if (receivedData.includes('\r\n.\r\n')) {
              inData = false
              socket.write('250 OK queued\r\n')
            }
            return
          }
          const lines = text.split('\r\n').filter(Boolean)
          for (const line of lines) {
            const upper = line.toUpperCase()
            if (upper.startsWith('EHLO') || upper.startsWith('HELO')) socket.write('250 localhost\r\n')
            else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) socket.write('250 OK\r\n')
            else if (upper.startsWith('DATA')) {
              inData = true
              socket.write('354 End data with <CR><LF>.<CR><LF>\r\n')
            } else if (upper.startsWith('QUIT')) {
              socket.write('221 Bye\r\n')
              socket.end()
            } else {
              socket.write('250 OK\r\n')
            }
          }
        })
      })
      await new Promise(resolve => smtpServer.listen(0, '127.0.0.1', resolve))
      process.env.SMTP_HOST = '127.0.0.1'
      process.env.SMTP_PORT = String(smtpServer.address().port)
      emailService.resetCache()

      assert.strictEqual(emailService.isEmailConfigured(), true)
      await emailService.sendSelfHostedEmail('u@example.com', 'Password Reset Test', 'TempPass123', 'example.com')
      assert(receivedData.includes('Password Reset Test'))
      assert(receivedData.includes('TempPass123'))
    } finally {
      if (smtpServer) await new Promise(resolve => smtpServer.close(resolve))
      for (const k of Object.keys(saved)) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
      emailService.resetCache()
    }
  })

  await test('Phase 3: Read-only Tenant Exporter isolates single tenant, strips SaaS Stripe fields, preserves Buffers, caches delta blobs, and imports cleanly', async () => {
    const dir = makeTempDir()
    const { db: srcDb, ddb: srcDdb, s3: srcS3 } = openFreshMemoryClients()
    try {
      const nowSec = Math.floor(Date.now() / 1000)
      const pwTokenA = crypto.randomBytes(32)
      const pwTokenB = crypto.randomBytes(32)

      // Seed Tenant A + Tenant B in source
      await srcDdb.put({
        TableName: setup.adminTableName,
        Item: {
          email: 'tenanta@example.com',
          'admin-id': 'admin-a',
          'full-name': 'Tenant A',
          'password-hash': 'hash-a',
          'stripe-customer-id': 'cus_saas_a',
          'stripe-saas-subscription-id': 'sub_saas_a',
          'stripe-saas-subscription-status': 'active',
          'stripe-storage-subscription-status': 'active',
          'export-frozen': true,
          'export-frozen-at': '2026-01-01T00:00:00.000Z',
        },
      }).promise()
      await srcDdb.put({
        TableName: setup.adminTableName,
        Item: { email: 'tenantb@example.com', 'admin-id': 'admin-b', 'full-name': 'Tenant B', 'password-hash': 'hash-b' },
      }).promise()

      await srcDdb.put({
        TableName: setup.adminAccessTokensTableName,
        Item: { 'admin-id': 'admin-a', label: 'cli', 'access-token': 'tok-a' },
      }).promise()
      await srcDdb.put({
        TableName: setup.adminAccessTokensTableName,
        Item: { 'admin-id': 'admin-b', label: 'cli', 'access-token': 'tok-b' },
      }).promise()

      await srcDdb.put({
        TableName: setup.appsTableName,
        Item: { 'admin-id': 'admin-a', 'app-name': 'AppA', 'app-id': 'app-a' },
      }).promise()
      await srcDdb.put({
        TableName: setup.appsTableName,
        Item: { 'admin-id': 'admin-b', 'app-name': 'AppB', 'app-id': 'app-b' },
      }).promise()

      await srcDdb.put({
        TableName: setup.domainWhitelistTableName,
        Item: { 'app-id': 'app-a', domain: 'appa.example.com' },
      }).promise()
      await srcDdb.put({
        TableName: setup.domainWhitelistTableName,
        Item: { 'app-id': 'app-b', domain: 'appb.example.com' },
      }).promise()

      await srcDdb.put({
        TableName: setup.usersTableName,
        Item: { username: 'alice', 'app-id': 'app-a', 'user-id': 'user-a1', 'password-token': pwTokenA },
      }).promise()
      await srcDdb.put({
        TableName: setup.usersTableName,
        Item: { username: 'mallory', 'app-id': 'app-b', 'user-id': 'user-b1', 'password-token': pwTokenB },
      }).promise()

      // Active & expired user-databases for Tenant A, plus Tenant B's database
      await srcDdb.put({
        TableName: setup.userDatabaseTableName,
        Item: { 'user-id': 'user-a1', 'database-name-hash': 'h-a', 'database-id': 'db-a1' },
      }).promise()
      await srcDdb.put({
        TableName: setup.userDatabaseTableName,
        Item: { 'user-id': 'user-a1', 'database-name-hash': 'h-exp', 'database-id': 'db-exp', ttl: nowSec - 10 },
      }).promise()
      await srcDdb.put({
        TableName: setup.userDatabaseTableName,
        Item: { 'user-id': 'user-b1', 'database-name-hash': 'h-b', 'database-id': 'db-b1' },
      }).promise()

      await srcDdb.put({
        TableName: setup.databaseTableName,
        Item: { 'database-id': 'db-a1', 'bundle-seq-no': 10, 'next-seq-number': 12 },
      }).promise()
      await srcDdb.put({
        TableName: setup.databaseTableName,
        Item: { 'database-id': 'db-b1', 'bundle-seq-no': 1, 'next-seq-number': 2 },
      }).promise()

      await srcDdb.put({
        TableName: setup.transactionsTableName,
        Item: { 'database-id': 'db-a1', 'sequence-no': 11, command: 'Insert' },
      }).promise()
      await srcDdb.put({
        TableName: setup.transactionsTableName,
        Item: { 'database-id': 'db-a1', 'sequence-no': 12, command: 'Update' },
      }).promise()
      await srcDdb.put({
        TableName: setup.transactionsTableName,
        Item: { 'database-id': 'db-b1', 'sequence-no': 1, command: 'Insert' },
      }).promise()

      // S3: superseded bundle (seq 5 < 10), active bundle (seq 10 >= 10), file for A, plus B's blobs
      await srcS3.putObject({ Bucket: 'src-states', Key: 'db-a1/5/old/0', Body: 'superseded' }).promise()
      await srcS3.putObject({ Bucket: 'src-states', Key: 'db-a1/10/cur/0', Body: Buffer.from('active-bundle') }).promise()
      await srcS3.putObject({ Bucket: 'src-states', Key: 'db-b1/1/b/0', Body: 'tenant-b-secret' }).promise()
      await srcS3.putObject({ Bucket: 'src-files', Key: 'db-a1/file1/0', Body: Buffer.from('file-bytes') }).promise()
      await srcS3.putObject({ Bucket: 'src-files', Key: 'db-b1/file2/0', Body: 'tenant-b-file' }).promise()

      // Sessions: active admin A, active user A, expired user A, active user B
      await srcDdb.put({
        TableName: setup.sessionsTableName,
        Item: { 'session-id': 's-admin-a', 'admin-id': 'admin-a', ttl: nowSec + 3600 },
      }).promise()
      await srcDdb.put({
        TableName: setup.sessionsTableName,
        Item: { 'session-id': 's-user-a', 'user-id': 'user-a1', 'auth-token': 'at-a', ttl: nowSec + 3600 },
      }).promise()
      await srcDdb.put({
        TableName: setup.sessionsTableName,
        Item: { 'session-id': 's-user-b', 'user-id': 'user-b1', 'auth-token': 'at-b', ttl: nowSec + 3600 },
      }).promise()

      // Pending-purge deleted-* rows for Tenant A and Tenant B
      await srcDdb.put({
        TableName: setup.deletedAdminsTableName,
        Item: { 'admin-id': 'admin-a', email: 'tenanta@example.com', 'stripe-customer-id': 'cus_del_a' },
      }).promise()
      await srcDdb.put({
        TableName: setup.deletedAdminsTableName,
        Item: { 'admin-id': 'admin-b', email: 'tenantb@example.com' },
      }).promise()
      await srcDdb.put({
        TableName: setup.deletedAppsTableName,
        Item: { 'app-id': 'app-a-del', 'admin-id': 'admin-a', 'app-name': 'Old A App' },
      }).promise()
      await srcDdb.put({
        TableName: setup.deletedAppsTableName,
        Item: { 'app-id': 'app-b-del', 'admin-id': 'admin-b', 'app-name': 'Old B App' },
      }).promise()
      await srcDdb.put({
        TableName: setup.deletedUsersTableName,
        Item: { 'user-id': 'user-a-del', 'app-id': 'app-a', username: 'ghost-a', 'password-token': pwTokenA },
      }).promise()
      await srcDdb.put({
        TableName: setup.deletedUsersTableName,
        Item: { 'user-id': 'user-b-del', 'app-id': 'app-b', username: 'ghost-b', 'password-token': pwTokenB },
      }).promise()

      // Wrap source DDB & S3 in STRICT READ-ONLY SPY (throws on ANY write call!)
      const forbidWrite = (name) => () => { throw new Error(`Exporter attempted forbidden write: ${name}`) }
      const readOnlyDdb = {
        get: srcDdb.get,
        query: srcDdb.query,
        scan: srcDdb.scan,
        batchGet: srcDdb.batchGet,
        put: forbidWrite('ddb.put'),
        update: forbidWrite('ddb.update'),
        delete: forbidWrite('ddb.delete'),
        transactWrite: forbidWrite('ddb.transactWrite'),
      }
      let s3GetCount = 0
      const readOnlyS3 = {
        listObjectsV2: srcS3.listObjectsV2,
        getObject: (p) => {
          s3GetCount += 1
          return srcS3.getObject(p)
        },
        putObject: forbidWrite('s3.putObject'),
        upload: forbidWrite('s3.upload'),
        deleteObjects: forbidWrite('s3.deleteObjects'),
      }

      const cacheDir = path.join(dir, 'cache')
      const outDb = path.join(dir, 'export1.db')
      const outGz = path.join(dir, 'export1.db.gz')

      const manifest1 = await exporter.exportTenantToSqlite({
        adminId: 'admin-a',
        ddbClient: readOnlyDdb,
        s3Client: readOnlyS3,
        buckets: { dbStates: 'src-states', files: 'src-files' },
        outputPath: outDb,
        gzipOutputPath: outGz,
        cacheDir,
      })

      assert.strictEqual(manifest1.counts.admins, 1)
      assert.strictEqual(manifest1.counts.adminAccessTokens, 1)
      assert.strictEqual(manifest1.counts.apps, 1)
      assert.strictEqual(manifest1.counts.domainWhitelist, 1)
      assert.strictEqual(manifest1.counts.users, 1)
      assert.strictEqual(manifest1.counts.userDatabases, 1)
      assert.strictEqual(manifest1.counts.databases, 1)
      assert.strictEqual(manifest1.counts.transactions, 2)
      assert.strictEqual(manifest1.counts.dbStateBlobs, 1)
      assert.strictEqual(manifest1.counts.skippedSupersededDbStateBlobs, 1)
      assert.strictEqual(manifest1.counts.fileBlobs, 1)
      assert.strictEqual(manifest1.counts.sessions, 2)
      assert.strictEqual(manifest1.counts.deletedAdmins, 1)
      assert.strictEqual(manifest1.counts.deletedApps, 1)
      assert.strictEqual(manifest1.counts.deletedUsers, 1)
      assert.strictEqual(manifest1.cacheMisses, 2)
      assert.strictEqual(manifest1.cacheHits, 0)
      assert.strictEqual(s3GetCount, 2)

      // Open exported SQLite and verify strict isolation, stripped SaaS fields, and Buffer integrity!
      const expDb = new Database(outDb, { readonly: true })
      const expDdb = createSqliteDdbClient(expDb)
      const expS3 = createSqliteS3Client(expDb)

      const exportedAdmin = (await expDdb.get({ TableName: setup.adminTableName, Key: { email: 'tenanta@example.com' } }).promise()).Item
      assert.strictEqual(exportedAdmin['admin-id'], 'admin-a')
      assert.strictEqual(exportedAdmin['stripe-customer-id'], undefined)
      assert.strictEqual(exportedAdmin['stripe-saas-subscription-status'], undefined)
      assert.strictEqual(exportedAdmin['export-frozen'], undefined)

      // Tenant B must NOT exist anywhere in exported DB
      assert.strictEqual((await expDdb.get({ TableName: setup.adminTableName, Key: { email: 'tenantb@example.com' } }).promise()).Item, undefined)
      assert.strictEqual((await expDdb.get({ TableName: setup.usersTableName, Key: { username: 'mallory', 'app-id': 'app-b' } }).promise()).Item, undefined)
      assert.strictEqual((await expDdb.get({ TableName: setup.deletedAdminsTableName, Key: { 'admin-id': 'admin-b' } }).promise()).Item, undefined)
      assert.strictEqual((await expDdb.get({ TableName: setup.deletedAppsTableName, Key: { 'app-id': 'app-b-del' } }).promise()).Item, undefined)
      assert.strictEqual((await expDdb.get({ TableName: setup.deletedUsersTableName, Key: { 'user-id': 'user-b-del' } }).promise()).Item, undefined)

      // Tenant A's pending-purge deleted-* items WERE exported (with SaaS fields stripped on deleted-admins)
      const exportedDelAdmin = (await expDdb.get({ TableName: setup.deletedAdminsTableName, Key: { 'admin-id': 'admin-a' } }).promise()).Item
      assert.strictEqual(exportedDelAdmin['admin-id'], 'admin-a')
      assert.strictEqual(exportedDelAdmin['stripe-customer-id'], undefined)
      const exportedDelApp = (await expDdb.get({ TableName: setup.deletedAppsTableName, Key: { 'app-id': 'app-a-del' } }).promise()).Item
      assert.strictEqual(exportedDelApp['app-name'], 'Old A App')
      const exportedDelUser = (await expDdb.get({ TableName: setup.deletedUsersTableName, Key: { 'user-id': 'user-a-del' } }).promise()).Item
      assert.strictEqual(exportedDelUser.username, 'ghost-a')
      assert.strictEqual(Buffer.isBuffer(exportedDelUser['password-token']), true)
      assert.strictEqual(pwTokenA.equals(exportedDelUser['password-token']), true)

      // Tenant A's user Buffer token round-tripped identically
      const exportedAlice = (await expDdb.get({ TableName: setup.usersTableName, Key: { username: 'alice', 'app-id': 'app-a' } }).promise()).Item
      assert.strictEqual(Buffer.isBuffer(exportedAlice['password-token']), true)
      assert.strictEqual(pwTokenA.equals(exportedAlice['password-token']), true)

      // Active S3 bundle & file present; superseded bundle NOT present
      const activeBundle = await expS3.getObject({ Bucket: 'database-states', Key: 'db-a1/10/cur/0' }).promise()
      assert.strictEqual(activeBundle.Body.toString('utf8'), 'active-bundle')
      let supersededMissing = false
      try {
        await expS3.getObject({ Bucket: 'database-states', Key: 'db-a1/5/old/0' }).promise()
      } catch (e) {
        supersededMissing = e.code === 'NoSuchKey'
      }
      assert.strictEqual(supersededMissing, true)
      expDb.close()

      // Second delta re-export with cacheDir must hit 100% cache (0 new S3 getObject calls!)
      const outDb2 = path.join(dir, 'export2.db')
      const outGz2 = path.join(dir, 'export2.db.gz')
      const manifest2 = await exporter.exportTenantToSqlite({
        adminId: 'admin-a',
        ddbClient: readOnlyDdb,
        s3Client: readOnlyS3,
        buckets: { dbStates: 'src-states', files: 'src-files' },
        outputPath: outDb2,
        gzipOutputPath: outGz2,
        cacheDir,
      })
      assert.strictEqual(manifest2.cacheHits, 2)
      assert.strictEqual(manifest2.cacheMisses, 0)
      assert.strictEqual(s3GetCount, 2)
    } finally {
      srcDb.close()
      rmDirRecursive(dir)
    }
  })

  await test('Zero-AWS setup.init() in SQLite mode persists DH key in blobs + admin signup lockdown + write-freeze toggle', async () => {
    const dir = makeTempDir()
    const dbPath = path.join(dir, 'zero-aws.db')
    const savedEnv = {
      USERBASE_STORAGE_BACKEND: process.env.USERBASE_STORAGE_BACKEND,
      USERBASE_SELF_HOSTED: process.env.USERBASE_SELF_HOSTED,
      USERBASE_SQLITE_PATH: process.env.USERBASE_SQLITE_PATH,
      USERBASE_ALLOW_EPHEMERAL_DATA: process.env.USERBASE_ALLOW_EPHEMERAL_DATA,
      USERBASE_ALLOW_ADMIN_SIGNUP: process.env.USERBASE_ALLOW_ADMIN_SIGNUP,
      USERBASE_ENABLE_SELF_HOSTED_EXPORT: process.env.USERBASE_ENABLE_SELF_HOSTED_EXPORT,
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    }
    delete process.env.AWS_ACCESS_KEY_ID
    delete process.env.AWS_SECRET_ACCESS_KEY
    delete process.env.USERBASE_ALLOW_ADMIN_SIGNUP
    process.env.USERBASE_STORAGE_BACKEND = 'sqlite'
    process.env.USERBASE_SELF_HOSTED = '1'
    process.env.USERBASE_SQLITE_PATH = dbPath
    process.env.USERBASE_ALLOW_EPHEMERAL_DATA = '1'
    process.env.USERBASE_ENABLE_SELF_HOSTED_EXPORT = '1'

    try {
      await setup.init({ emailDomain: 'local.test' })
      assert.strictEqual(setup.getDbStatesBucketName(), 'database-states')
      assert.strictEqual(setup.getFilesBucketName(), 'files')
      assert(process.env['sm.SECRET_FOR_DIFFIE_HELLMAN'], 'DH secret should be generated and loaded from SQLite blobs')

      // Fresh install allows creating first admin
      assert.strictEqual(await admin.canCreateAdmin(), true)
      await admin.createAdmin('owner@local.test', 'password123', 'Owner', 'adm-owner')

      // Once an admin exists, public admin signup is automatically locked down!
      assert.strictEqual(await admin.canCreateAdmin(), false)

      // Explicit opt-in re-enables admin signup
      process.env.USERBASE_ALLOW_ADMIN_SIGNUP = '1'
      assert.strictEqual(await admin.canCreateAdmin(), true)
      delete process.env.USERBASE_ALLOW_ADMIN_SIGNUP

      // Per-admin write freeze flag
      const loadedAdmin = await admin.findAdminByAdminId('adm-owner')
      assert.strictEqual(selfHostedConfig.isAdminWritesFrozen(loadedAdmin), false)
      assert.strictEqual(selfHostedConfig.isAdminWritesFrozen({ ...loadedAdmin, 'export-frozen': true }), true)
    } finally {
      sqlite.close()
      for (const k of Object.keys(savedEnv)) {
        if (savedEnv[k] === undefined) delete process.env[k]
        else process.env[k] = savedEnv[k]
      }
      rmDirRecursive(dir)
    }
  })

  await test('Atomic single-admin bootstrap race: concurrent createAdminController requests only allow 1 winner', async () => {
    const dir = makeTempDir()
    const dbPath = path.join(dir, 'race.db')
    const savedEnv = {
      USERBASE_STORAGE_BACKEND: process.env.USERBASE_STORAGE_BACKEND,
      USERBASE_SELF_HOSTED: process.env.USERBASE_SELF_HOSTED,
      USERBASE_SQLITE_PATH: process.env.USERBASE_SQLITE_PATH,
      USERBASE_ALLOW_EPHEMERAL_DATA: process.env.USERBASE_ALLOW_EPHEMERAL_DATA,
      USERBASE_ALLOW_ADMIN_SIGNUP: process.env.USERBASE_ALLOW_ADMIN_SIGNUP,
    }
    delete process.env.USERBASE_ALLOW_ADMIN_SIGNUP
    process.env.USERBASE_STORAGE_BACKEND = 'sqlite'
    process.env.USERBASE_SELF_HOSTED = '1'
    process.env.USERBASE_SQLITE_PATH = dbPath
    process.env.USERBASE_ALLOW_EPHEMERAL_DATA = '1'

    const makeMockRes = () => {
      const state = { status: 200, body: null, cookies: {} }
      const res = {
        status(code) { state.status = code; return res },
        send(body) { state.body = body; return res },
        cookie(name, val) { state.cookies[name] = val; return res },
      }
      return { res, state }
    }

    try {
      await setup.init({ emailDomain: 'local.test' })
      assert.strictEqual(await admin.canCreateAdmin(), true)

      // Fire 5 concurrent signup requests with distinct emails simultaneously
      const attempts = Array.from({ length: 5 }, (_, idx) => {
        const { res, state } = makeMockRes()
        const req = {
          body: {
            email: `racer${idx}@local.test`,
            password: 'strong-password-123',
            fullName: `Racer ${idx}`,
          },
        }
        return admin.createAdminController(req, res).then(() => state)
      })

      const results = await Promise.all(attempts)
      const winners = results.filter(r => r.status === 200)
      const forbidden = results.filter(r => r.status === 403)
      assert.strictEqual(winners.length, 1, `Expected exactly 1 bootstrap winner, got ${JSON.stringify(results)}`)
      assert.strictEqual(forbidden.length, 4, `Expected 4 forbidden losers, got ${JSON.stringify(results)}`)

      // Verify exactly 1 row in admins table
      const adminCount = sqlite.getDb().prepare('SELECT COUNT(*) AS cnt FROM admins').get().cnt
      assert.strictEqual(adminCount, 1)
      assert.strictEqual(await admin.canCreateAdmin(), false)

      // Direct createAdmin with atomicBootstrapLock=true also rejects with 403
      let lockedErr = null
      try {
        await admin.createAdmin('late@local.test', 'password123', 'Late', undefined, false, false, { atomicBootstrapLock: true })
      } catch (e) {
        lockedErr = e
      }
      assert(lockedErr && lockedErr.status === 403, `Expected 403 from atomicBootstrapLock, got ${JSON.stringify(lockedErr)}`)
    } finally {
      sqlite.close()
      for (const k of Object.keys(savedEnv)) {
        if (savedEnv[k] === undefined) delete process.env[k]
        else process.env[k] = savedEnv[k]
      }
      rmDirRecursive(dir)
    }
  })

  await test('Write-freeze gating (zero lookup when export disabled), bundle-chunk & forgot-password freeze, nightly skip, export rollback & concurrency lock', async () => {
    const dir = makeTempDir()
    const dbPath = path.join(dir, 'freeze.db')
    const savedEnv = {
      USERBASE_STORAGE_BACKEND: process.env.USERBASE_STORAGE_BACKEND,
      USERBASE_SELF_HOSTED: process.env.USERBASE_SELF_HOSTED,
      USERBASE_SQLITE_PATH: process.env.USERBASE_SQLITE_PATH,
      USERBASE_ALLOW_EPHEMERAL_DATA: process.env.USERBASE_ALLOW_EPHEMERAL_DATA,
      USERBASE_ENABLE_SELF_HOSTED_EXPORT: process.env.USERBASE_ENABLE_SELF_HOSTED_EXPORT,
    }
    delete process.env.USERBASE_ENABLE_SELF_HOSTED_EXPORT
    process.env.USERBASE_STORAGE_BACKEND = 'sqlite'
    process.env.USERBASE_SELF_HOSTED = '1'
    process.env.USERBASE_SQLITE_PATH = dbPath
    process.env.USERBASE_ALLOW_EPHEMERAL_DATA = '1'

    const makeMockRes = () => {
      const state = { status: 200, body: null, headers: {} }
      const listeners = {}
      const res = {
        headersSent: false,
        setHeader(k, v) { state.headers[k.toLowerCase()] = v },
        status(code) { state.status = code; return res },
        send(body) { res.headersSent = true; state.body = body; return res },
        on(ev, fn) { listeners[ev] = fn; return res },
        once(ev, fn) { listeners[ev] = fn; return res },
        emit(ev, arg) { if (listeners[ev]) listeners[ev](arg) },
        destroy() {},
      }
      return { res, state }
    }

    // Verify server.js gates WS write-freeze lookup behind isSelfHostedExportEnabled()
    const serverSrc = fs.readFileSync(path.join(__dirname, '../../src/userbase-server/server.js'), 'utf8')
    assert(
      serverSrc.includes('if (selfHostedConfig.isSelfHostedExportEnabled() && isWriteAction)'),
      'server.js must gate WS write-freeze admin lookup behind isSelfHostedExportEnabled()'
    )

    try {
      await setup.init({ emailDomain: 'local.test' })
      const adminId = await admin.createAdmin('freeze@local.test', 'password123', 'Freeze Admin', 'adm-freeze')
      const ddb = sqlite.getDdbClient()
      const appsRes = await ddb.query({
        TableName: setup.appsTableName,
        KeyConditionExpression: '#adminId = :adminId',
        ExpressionAttributeNames: { '#adminId': 'admin-id' },
        ExpressionAttributeValues: { ':adminId': adminId },
      }).promise()
      const app = appsRes.Items[0]

      await ddb.put({
        TableName: setup.usersTableName,
        Item: {
          username: 'frozenuser',
          'app-id': app['app-id'],
          'user-id': 'usr-freeze-1',
          email: 'frozenuser@local.test',
          'password-salt': 'salt',
          'password-token-salt': 'tsalt',
          'ecdsa-public-key': 'pk',
        },
      }).promise()

      // Seed a cached bundle token so uploadBundleChunk reaches the freeze check
      connections.sockets = connections.sockets || {}
      connections.sockets['usr-freeze-1'] = { tokens: {} }
      connections.cacheToken('usr-freeze-1', 'db-freeze-11bnd-1')

      // 1. When USERBASE_ENABLE_SELF_HOSTED_EXPORT is disabled, uploadBundleChunk makes ZERO admin lookups!
      const origFindAdmin = admin.findAdminByAdminId
      let findAdminCalls = 0
      admin.findAdminByAdminId = async (...args) => {
        findAdminCalls += 1
        return origFindAdmin(...args)
      }
      try {
        const { res, state } = makeMockRes()
        await dbController.uploadBundleChunk({
          query: { userId: 'usr-freeze-1', databaseId: 'db-freeze-1', bundleId: 'bnd-1', chunkNumber: '0', seqNo: '1' },
          headers: {},
        }, res)
        assert.strictEqual(findAdminCalls, 0, 'uploadBundleChunk must NOT look up admin when export is disabled')
        assert.strictEqual(state.status, 400) // reached content-length check without touching admin table
      } finally {
        admin.findAdminByAdminId = origFindAdmin
      }

      // 2. Enable export & freeze the admin
      process.env.USERBASE_ENABLE_SELF_HOSTED_EXPORT = '1'
      const freezeRes = makeMockRes()
      await admin.freezeWrites({}, Object.assign(freezeRes.res, { locals: { admin: await admin.findAdminByAdminId(adminId) } }))
      assert.strictEqual(freezeRes.state.status, 200)
      cache.invalidateAdmin(adminId)

      // 2a. POST /v1/api/bundle-chunk must be rejected with 503
      const chunkRes = makeMockRes()
      await dbController.uploadBundleChunk({
        query: { userId: 'usr-freeze-1', databaseId: 'db-freeze-1', bundleId: 'bnd-1', chunkNumber: '0', seqNo: '1' },
        headers: { 'content-length': '10' },
      }, chunkRes.res)
      assert.strictEqual(chunkRes.state.status, 503)
      assert(String(chunkRes.state.body).includes('frozen'))

      // 2b. initForgotPassword & forgotPassword must be rejected with 503
      const initFpRes = await userController.initForgotPassword({}, app['app-id'], 'frozenuser')
      assert.strictEqual(initFpRes.status, 503)
      assert.strictEqual(initFpRes.data.name, 'WritesFrozenForExport')

      const fpRes = await userController.forgotPassword({}, Buffer.from('tok'), 'sig', { 'ecdsa-public-key': 'pk' }, app)
      assert.strictEqual(fpRes.status, 503)
      assert.strictEqual(fpRes.data.name, 'WritesFrozenForExport')

      // 2c. Nightly meter & purge must skip frozen tenant!
      await ddb.put({
        TableName: setup.deletedUsersTableName,
        Item: { 'user-id': 'usr-del-frozen', 'app-id': app['app-id'], username: 'deleted-while-frozen' },
      }).promise()
      await meter('nightly-freeze-test')
      const adminAfterMeter = await admin.findAdminByAdminId(adminId)
      assert.strictEqual(adminAfterMeter['last-metered'], undefined, 'meter should skip frozen admin')

      await purge('nightly-freeze-test')
      const stillInDeletedUsers = (await ddb.get({
        TableName: setup.deletedUsersTableName,
        Key: { 'user-id': 'usr-del-frozen' },
      }).promise()).Item
      assert(stillInDeletedUsers, 'purge should skip deleted-users belonging to a frozen tenant')

      // Unfreeze before testing exportSelfHosted auto-rollback + concurrency lock
      const unfreezeRes = makeMockRes()
      await admin.unfreezeWrites({}, Object.assign(unfreezeRes.res, { locals: { admin: await admin.findAdminByAdminId(adminId) } }))
      assert.strictEqual(unfreezeRes.state.status, 200)
      cache.invalidateAdmin(adminId)

      // 3. exportSelfHosted with freeze=true automatically unfreezes on failure
      const origExport = exporter.exportTenantToSqlite
      exporter.exportTenantToSqlite = async () => { throw new Error('Simulated S3 failure') }
      try {
        const currentAdmin = await admin.findAdminByAdminId(adminId)
        assert.strictEqual(currentAdmin['export-frozen'], undefined)
        const failRes = makeMockRes()
        failRes.res.locals = { admin: currentAdmin }
        await admin.exportSelfHosted({ body: { freeze: true } }, failRes.res)
        assert.strictEqual(failRes.state.status, 500)

        cache.invalidateAdmin(adminId)
        const afterFailAdmin = await admin.findAdminByAdminId(adminId)
        assert.strictEqual(afterFailAdmin['export-frozen'], undefined, 'Admin should be automatically unfrozen when freeze=true export fails')
      } finally {
        exporter.exportTenantToSqlite = origExport
      }

      // 4. exportSelfHosted per-admin concurrency lock rejects overlapping export with 409 Conflict
      let releaseFirstExport
      const firstExportGate = new Promise((resolve) => { releaseFirstExport = resolve })
      exporter.exportTenantToSqlite = async () => {
        await firstExportGate
        throw new Error('Abort first export after concurrency check')
      }
      try {
        const currentAdmin = await admin.findAdminByAdminId(adminId)
        const res1 = makeMockRes()
        res1.res.locals = { admin: currentAdmin }
        const firstPromise = admin.exportSelfHosted({ body: { freeze: false } }, res1.res)

        // While first export is still awaiting firstExportGate, second concurrent export must get 409
        const res2 = makeMockRes()
        res2.res.locals = { admin: currentAdmin }
        await admin.exportSelfHosted({ body: { freeze: false } }, res2.res)
        assert.strictEqual(res2.state.status, 409)

        releaseFirstExport()
        await firstPromise
        assert.strictEqual(res1.state.status, 500)
      } finally {
        exporter.exportTenantToSqlite = origExport
      }
    } finally {
      connections.invalidateToken('usr-freeze-1', 'db-freeze-11bnd-1')
      if (connections.sockets) delete connections.sockets['usr-freeze-1']
      sqlite.close()
      for (const k of Object.keys(savedEnv)) {
        if (savedEnv[k] === undefined) delete process.env[k]
        else process.env[k] = savedEnv[k]
      }
      rmDirRecursive(dir)
    }
  })

  await test('sqlite.init creates missing nested parent directory before USERBASE_IMPORT_URL and importer blocks non-HTTP(S) redirects', async () => {
    const dir = makeTempDir()
    const srcDbPath = path.join(dir, 'src.db')
    const gzPath = path.join(dir, 'src.db.gz')
    const srcDb = new Database(srcDbPath)
    schema.initializeSchema(srcDb)
    srcDb.prepare('INSERT INTO admins (email, admin_id, data_json) VALUES (?, ?, ?)').run(
      'nested@example.com', 'adm-nested', JSON.stringify({ email: 'nested@example.com', 'admin-id': 'adm-nested' })
    )
    srcDb.pragma('wal_checkpoint(TRUNCATE)')
    srcDb.close()
    const gzBuf = zlib.gzipSync(fs.readFileSync(srcDbPath))
    fs.writeFileSync(gzPath, gzBuf)

    const httpServer = http.createServer((req, res) => {
      if (req.url === '/redirect-file') {
        res.writeHead(302, { Location: 'file:///etc/hosts' })
        res.end()
      } else if (req.url === '/redirect-ftp') {
        res.writeHead(302, { Location: 'ftp://example.com/userbase.db.gz' })
        res.end()
      } else if (req.url === '/redirect-http') {
        res.writeHead(302, { Location: '/valid.db.gz' })
        res.end()
      } else if (req.url === '/valid.db.gz') {
        res.writeHead(200, { 'Content-Type': 'application/gzip' })
        res.end(gzBuf)
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const port = httpServer.address().port

    try {
      // 1. Reject redirect to file: scheme
      let fileRedirErr = null
      try {
        await importer.maybeImportDatabase(path.join(dir, 'should-not-exist-1.db'), {
          importConfig: { url: `http://127.0.0.1:${port}/redirect-file`, force: false },
        })
      } catch (e) {
        fileRedirErr = e
      }
      assert(fileRedirErr && fileRedirErr.message.includes('Refusing redirect to unsupported protocol'), `Expected file: redirect refusal, got ${fileRedirErr}`)

      // 2. Reject redirect to ftp: scheme
      let ftpRedirErr = null
      try {
        await importer.maybeImportDatabase(path.join(dir, 'should-not-exist-2.db'), {
          importConfig: { url: `http://127.0.0.1:${port}/redirect-ftp`, force: false },
        })
      } catch (e) {
        ftpRedirErr = e
      }
      assert(ftpRedirErr && ftpRedirErr.message.includes('Refusing redirect to unsupported protocol'), `Expected ftp: redirect refusal, got ${ftpRedirErr}`)

      // 3. sqlite.init into a non-existent deeply nested directory with HTTP->HTTP redirect succeeds without ENOENT
      const nestedTarget = path.join(dir, 'does', 'not', 'exist', 'yet', 'userbase.db')
      await sqlite.init({
        sqlitePath: nestedTarget,
        volumeGuardOptions: { allowEphemeral: true },
        importerOptions: {
          importConfig: { url: `http://127.0.0.1:${port}/redirect-http`, force: false },
        },
      })
      const row = sqlite.getDb().prepare('SELECT admin_id FROM admins WHERE email = ?').get('nested@example.com')
      assert.strictEqual(row && row.admin_id, 'adm-nested')
      sqlite.close()
    } finally {
      sqlite.close()
      httpServer.close()
      rmDirRecursive(dir)
    }
  })

  await test('Exporter Bottleneck 1: skips pre-bundle transactions (<= bundle-seq-no), skips dbStates S3 listing for unbundled DBs, and honors includeBundledTransactions', async () => {
    const dir = makeTempDir()
    const { db: srcDb, ddb: srcDdb, s3: srcS3 } = openFreshMemoryClients()
    try {
      await srcDdb.put({
        TableName: setup.adminTableName,
        Item: { email: 'bundle-test@example.com', 'admin-id': 'admin-bnd', 'full-name': 'Bundle Admin' },
      }).promise()
      await srcDdb.put({
        TableName: setup.appsTableName,
        Item: { 'admin-id': 'admin-bnd', 'app-name': 'BundleApp', 'app-id': 'app-bnd' },
      }).promise()
      await srcDdb.put({
        TableName: setup.usersTableName,
        Item: { username: 'user1', 'app-id': 'app-bnd', 'user-id': 'usr-bnd-1' },
      }).promise()

      // Two databases: db-bundled (bundle-seq-no: 5) and db-unbundled (no bundle-seq-no)
      await srcDdb.put({
        TableName: setup.userDatabaseTableName,
        Item: { 'user-id': 'usr-bnd-1', 'database-name-hash': 'h-bundled', 'database-id': 'db-bundled' },
      }).promise()
      await srcDdb.put({
        TableName: setup.userDatabaseTableName,
        Item: { 'user-id': 'usr-bnd-1', 'database-name-hash': 'h-unbundled', 'database-id': 'db-unbundled' },
      }).promise()

      await srcDdb.put({
        TableName: setup.databaseTableName,
        Item: { 'database-id': 'db-bundled', 'bundle-seq-no': 5, 'next-seq-number': 8 },
      }).promise()
      await srcDdb.put({
        TableName: setup.databaseTableName,
        Item: { 'database-id': 'db-unbundled', 'next-seq-number': 4 },
      }).promise()

      // Seed transactions 1..8 for db-bundled (1..5 are dead pre-bundle, 6..8 are live post-bundle)
      for (let seq = 1; seq <= 8; seq++) {
        await srcDdb.put({
          TableName: setup.transactionsTableName,
          Item: { 'database-id': 'db-bundled', 'sequence-no': seq, command: 'Insert', item: `b-${seq}` },
        }).promise()
      }
      // Seed transactions 1..4 for db-unbundled (all 4 must be exported)
      for (let seq = 1; seq <= 4; seq++) {
        await srcDdb.put({
          TableName: setup.transactionsTableName,
          Item: { 'database-id': 'db-unbundled', 'sequence-no': seq, command: 'Insert', item: `u-${seq}` },
        }).promise()
      }

      // Seed S3 objects:
      // - db-bundled has superseded bundle (seq 3), active bundle (seq 5), and a file
      // - db-unbundled has an orphaned in-flight dbStates chunk (never listed/fetched) and a real file (must be exported)
      await srcS3.putObject({ Bucket: 'src-states', Key: 'db-bundled/3/old/0', Body: 'old-bundle' }).promise()
      await srcS3.putObject({ Bucket: 'src-states', Key: 'db-bundled/5/cur/0', Body: 'cur-bundle' }).promise()
      await srcS3.putObject({ Bucket: 'src-states', Key: 'db-unbundled/1/orphan/0', Body: 'orphan-chunk' }).promise()
      await srcS3.putObject({ Bucket: 'src-files', Key: 'db-bundled/f1/0', Body: 'bundled-file' }).promise()
      await srcS3.putObject({ Bucket: 'src-files', Key: 'db-unbundled/f2/0', Body: 'unbundled-file' }).promise()

      const dbStatesListPrefixes = []
      const filesListPrefixes = []
      const spyS3 = {
        listObjectsV2: (params) => {
          if (params.Bucket === 'src-states') dbStatesListPrefixes.push(params.Prefix)
          if (params.Bucket === 'src-files') filesListPrefixes.push(params.Prefix)
          return srcS3.listObjectsV2(params)
        },
        getObject: (params) => srcS3.getObject(params),
      }

      // 1. Default export (includeBundledTransactions: false)
      const outDefault = path.join(dir, 'default.db')
      const manifestDefault = await exporter.exportTenantToSqlite({
        adminId: 'admin-bnd',
        ddbClient: srcDdb,
        s3Client: spyS3,
        buckets: { dbStates: 'src-states', files: 'src-files' },
        outputPath: outDefault,
        gzipOutputPath: path.join(dir, 'default.db.gz'),
      })

      // db-bundled: only seq 6, 7, 8 (3 txs); db-unbundled: seq 1, 2, 3, 4 (4 txs) => 7 total
      assert.strictEqual(manifestDefault.counts.transactions, 7)
      assert.strictEqual(manifestDefault.counts.dbStateBlobs, 1)
      assert.strictEqual(manifestDefault.counts.skippedSupersededDbStateBlobs, 1)
      assert.strictEqual(manifestDefault.counts.skippedUnbundledDbStateListings, 1)
      assert.strictEqual(manifestDefault.counts.fileBlobs, 2)

      // Verify dbStates S3 listing was ONLY called for db-bundled, never for db-unbundled
      assert.deepStrictEqual(dbStatesListPrefixes, ['db-bundled/'])
      assert.deepStrictEqual(filesListPrefixes.slice().sort(), ['db-bundled/', 'db-unbundled/'])

      const defaultDb = new Database(outDefault, { readonly: true })
      const bundledSeqs = defaultDb
        .prepare('SELECT sequence_no FROM transactions WHERE database_id = ? ORDER BY sequence_no ASC')
        .all('db-bundled')
        .map(r => r.sequence_no)
      const unbundledSeqs = defaultDb
        .prepare('SELECT sequence_no FROM transactions WHERE database_id = ? ORDER BY sequence_no ASC')
        .all('db-unbundled')
        .map(r => r.sequence_no)
      assert.deepStrictEqual(bundledSeqs, [6, 7, 8])
      assert.deepStrictEqual(unbundledSeqs, [1, 2, 3, 4])

      const exportedBlobs = defaultDb
        .prepare('SELECT bucket, key FROM blobs ORDER BY bucket, key')
        .all()
      assert.deepStrictEqual(exportedBlobs, [
        { bucket: 'database-states', key: 'db-bundled/5/cur/0' },
        { bucket: 'files', key: 'db-bundled/f1/0' },
        { bucket: 'files', key: 'db-unbundled/f2/0' },
      ])
      assert.strictEqual(defaultDb.pragma('quick_check')[0].quick_check, 'ok')
      defaultDb.close()

      // 2. Explicit includeBundledTransactions: true exports ALL 8 + 4 = 12 transactions
      const outFull = path.join(dir, 'full.db')
      const manifestFull = await exporter.exportTenantToSqlite({
        adminId: 'admin-bnd',
        ddbClient: srcDdb,
        s3Client: srcS3,
        buckets: { dbStates: 'src-states', files: 'src-files' },
        outputPath: outFull,
        gzipOutputPath: path.join(dir, 'full.db.gz'),
        includeBundledTransactions: true,
      })

      assert.strictEqual(manifestFull.counts.transactions, 12)
      assert.strictEqual(manifestFull.counts.dbStateBlobs, 1)
      assert.strictEqual(manifestFull.counts.fileBlobs, 2)

      const fullDb = new Database(outFull, { readonly: true })
      const fullBundledSeqs = fullDb
        .prepare('SELECT sequence_no FROM transactions WHERE database_id = ? ORDER BY sequence_no ASC')
        .all('db-bundled')
        .map(r => r.sequence_no)
      assert.deepStrictEqual(fullBundledSeqs, [1, 2, 3, 4, 5, 6, 7, 8])
      assert.strictEqual(fullDb.pragma('quick_check')[0].quick_check, 'ok')
      fullDb.close()
    } finally {
      srcDb.close()
      rmDirRecursive(dir)
    }
  })

  await test('Exporter Bottleneck 2: bounded concurrency pools (user/db/blob) produce exact deterministic counts and pass PRAGMA quick_check', async () => {
    const dir = makeTempDir()
    const { db: srcDb, ddb: srcDdb, s3: srcS3 } = openFreshMemoryClients()
    try {
      const nowSec = Math.floor(Date.now() / 1000)
      const NUM_USERS = 24
      const NUM_DBS = 32

      await srcDdb.put({
        TableName: setup.adminTableName,
        Item: { email: 'conc@example.com', 'admin-id': 'admin-conc', 'full-name': 'Conc Admin' },
      }).promise()
      await srcDdb.put({
        TableName: setup.appsTableName,
        Item: { 'admin-id': 'admin-conc', 'app-name': 'ConcApp', 'app-id': 'app-conc' },
      }).promise()

      for (let u = 0; u < NUM_USERS; u++) {
        await srcDdb.put({
          TableName: setup.usersTableName,
          Item: { username: `user-${u}`, 'app-id': 'app-conc', 'user-id': `u-${u}` },
        }).promise()
      }

      let expectedActiveUserDbs = 0
      let expectedExpiredUserDbs = 0
      let expectedTransactions = 0
      let expectedDbStateBlobs = 0
      let expectedSupersededBlobs = 0
      let expectedSkippedUnbundledListings = 0
      let expectedFileBlobs = 0

      // Assign each DB to an owner user + share some DBs across a second user to verify deduplication
      for (let d = 0; d < NUM_DBS; d++) {
        const dbId = `db-${String(d).padStart(3, '0')}`
        const ownerIdx = d % NUM_USERS
        await srcDdb.put({
          TableName: setup.userDatabaseTableName,
          Item: { 'user-id': `u-${ownerIdx}`, 'database-name-hash': `own-${dbId}`, 'database-id': dbId },
        }).promise()
        expectedActiveUserDbs += 1

        if (d % 4 === 0) {
          const sharedIdx = (ownerIdx + 1) % NUM_USERS
          await srcDdb.put({
            TableName: setup.userDatabaseTableName,
            Item: { 'user-id': `u-${sharedIdx}`, 'database-name-hash': `shared-${dbId}`, 'database-id': dbId },
          }).promise()
          expectedActiveUserDbs += 1
        }

        const isBundled = d % 2 === 0
        if (isBundled) {
          await srcDdb.put({
            TableName: setup.databaseTableName,
            Item: { 'database-id': dbId, 'bundle-seq-no': 3, 'next-seq-number': 5 },
          }).promise()
          for (let seq = 1; seq <= 5; seq++) {
            await srcDdb.put({
              TableName: setup.transactionsTableName,
              Item: { 'database-id': dbId, 'sequence-no': seq, command: 'Insert', payload: `${dbId}-${seq}` },
            }).promise()
          }
          expectedTransactions += 2 // only seq 4 and 5 (> 3)

          await srcS3.putObject({ Bucket: 'conc-states', Key: `${dbId}/1/old/0`, Body: `old-${dbId}` }).promise()
          await srcS3.putObject({ Bucket: 'conc-states', Key: `${dbId}/3/cur/0`, Body: `cur-${dbId}` }).promise()
          expectedSupersededBlobs += 1
          expectedDbStateBlobs += 1
        } else {
          await srcDdb.put({
            TableName: setup.databaseTableName,
            Item: { 'database-id': dbId, 'next-seq-number': 3 },
          }).promise()
          for (let seq = 1; seq <= 3; seq++) {
            await srcDdb.put({
              TableName: setup.transactionsTableName,
              Item: { 'database-id': dbId, 'sequence-no': seq, command: 'Insert', payload: `${dbId}-${seq}` },
            }).promise()
          }
          expectedTransactions += 3
          expectedSkippedUnbundledListings += 1
        }

        if (d % 3 === 0) {
          await srcS3.putObject({ Bucket: 'conc-files', Key: `${dbId}/file/0`, Body: `file-${dbId}` }).promise()
          expectedFileBlobs += 1
        }
      }

      // Add a few expired user-databases
      for (let u = 0; u < 4; u++) {
        await srcDdb.put({
          TableName: setup.userDatabaseTableName,
          Item: { 'user-id': `u-${u}`, 'database-name-hash': `exp-${u}`, 'database-id': `db-exp-${u}`, ttl: nowSec - 60 },
        }).promise()
        expectedExpiredUserDbs += 1
      }

      // Wrap DDB & S3 with small async jitter to force out-of-order concurrent completions and measure peak concurrency
      const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
      const peaks = { userQueries: 0, dbGets: 0, blobGets: 0 }
      const active = { userQueries: 0, dbGets: 0, blobGets: 0 }
      let jitterSeed = 0
      const nextJitterMs = () => {
        jitterSeed = (jitterSeed * 7 + 3) % 6
        return 2 + jitterSeed
      }

      const concurrentDdb = {
        get: (params) => ({
          promise: async () => {
            const trackDb = params.TableName === setup.databaseTableName
            if (trackDb) {
              active.dbGets += 1
              if (active.dbGets > peaks.dbGets) peaks.dbGets = active.dbGets
            }
            try {
              await sleep(nextJitterMs())
              return await srcDdb.get(params).promise()
            } finally {
              if (trackDb) active.dbGets -= 1
            }
          },
        }),
        query: (params) => ({
          promise: async () => {
            const trackUser = params.TableName === setup.userDatabaseTableName
            if (trackUser) {
              active.userQueries += 1
              if (active.userQueries > peaks.userQueries) peaks.userQueries = active.userQueries
            }
            try {
              await sleep(nextJitterMs())
              const res = await srcDdb.query(params).promise()
              // Simulate DynamoDB returning an expired TTL item before its background TTL sweeper runs
              if (trackUser) {
                const uid = params.ExpressionAttributeValues && params.ExpressionAttributeValues[':userId']
                if (uid === 'u-0' || uid === 'u-1' || uid === 'u-2' || uid === 'u-3') {
                  return {
                    ...res,
                    Items: res.Items.concat([{
                      'user-id': uid,
                      'database-name-hash': `exp-unswept-${uid}`,
                      'database-id': `db-exp-unswept-${uid}`,
                      ttl: nowSec - 60,
                    }]),
                  }
                }
              }
              return res
            } finally {
              if (trackUser) active.userQueries -= 1
            }
          },
        }),
        scan: (params) => srcDdb.scan(params),
      }

      const concurrentS3 = {
        listObjectsV2: (params) => ({
          promise: async () => {
            await sleep(nextJitterMs())
            return await srcS3.listObjectsV2(params).promise()
          },
        }),
        getObject: (params) => ({
          promise: async () => {
            active.blobGets += 1
            if (active.blobGets > peaks.blobGets) peaks.blobGets = active.blobGets
            try {
              await sleep(nextJitterMs())
              return await srcS3.getObject(params).promise()
            } finally {
              active.blobGets -= 1
            }
          },
        }),
      }

      const progressEvents = []
      const outPath = path.join(dir, 'concurrent.db')
      const manifest = await exporter.exportTenantToSqlite({
        adminId: 'admin-conc',
        ddbClient: concurrentDdb,
        s3Client: concurrentS3,
        buckets: { dbStates: 'conc-states', files: 'conc-files' },
        outputPath: outPath,
        gzipOutputPath: path.join(dir, 'concurrent.db.gz'),
        userConcurrency: 6,
        dbConcurrency: 8,
        blobConcurrency: 5,
        onProgress: (ev) => progressEvents.push(ev),
      })

      // Verify bounded concurrency actually ran in parallel AND respected each pool's cap
      assert(peaks.userQueries > 1 && peaks.userQueries <= 6, `Expected 1 < userQueries <= 6, got ${peaks.userQueries}`)
      assert(peaks.dbGets > 1 && peaks.dbGets <= 8, `Expected 1 < dbGets <= 8, got ${peaks.dbGets}`)
      assert(peaks.blobGets > 1 && peaks.blobGets <= 5, `Expected 1 < blobGets <= 5, got ${peaks.blobGets}`)

      // Verify exact deterministic counts
      assert.strictEqual(manifest.counts.users, NUM_USERS)
      assert.strictEqual(manifest.counts.userDatabases, expectedActiveUserDbs)
      assert.strictEqual(manifest.counts.skippedExpiredUserDatabases, expectedExpiredUserDbs)
      assert.strictEqual(manifest.counts.databases, NUM_DBS)
      assert.strictEqual(manifest.counts.transactions, expectedTransactions)
      assert.strictEqual(manifest.counts.dbStateBlobs, expectedDbStateBlobs)
      assert.strictEqual(manifest.counts.skippedSupersededDbStateBlobs, expectedSupersededBlobs)
      assert.strictEqual(manifest.counts.skippedUnbundledDbStateListings, expectedSkippedUnbundledListings)
      assert.strictEqual(manifest.counts.fileBlobs, expectedFileBlobs)

      // Verify onProgress emitted completion events for all three phases
      const phases = progressEvents.map(e => e.phase)
      assert(phases.includes('users'), 'Expected users progress event')
      assert(phases.includes('databases'), 'Expected databases progress event')
      assert(phases.includes('blobs'), 'Expected blobs progress event')
      assert.strictEqual(progressEvents.find(e => e.phase === 'users').completed, NUM_USERS)
      assert.strictEqual(progressEvents.find(e => e.phase === 'databases').completed, NUM_DBS)
      assert.strictEqual(progressEvents.find(e => e.phase === 'blobs').completed, expectedDbStateBlobs + expectedFileBlobs)

      // Verify exported SQLite integrity and contents
      const verifyDb = new Database(outPath, { readonly: true })
      assert.strictEqual(verifyDb.pragma('quick_check')[0].quick_check, 'ok')
      assert.strictEqual(verifyDb.prepare('SELECT COUNT(*) AS c FROM user_databases').get().c, expectedActiveUserDbs)
      assert.strictEqual(verifyDb.prepare('SELECT COUNT(*) AS c FROM databases').get().c, NUM_DBS)
      assert.strictEqual(verifyDb.prepare('SELECT COUNT(*) AS c FROM transactions').get().c, expectedTransactions)
      assert.strictEqual(verifyDb.prepare('SELECT COUNT(*) AS c FROM blobs').get().c, expectedDbStateBlobs + expectedFileBlobs)

      // Spot-check bundled vs unbundled DB transaction ranges and blob payload integrity
      const sampleBundled = verifyDb
        .prepare('SELECT sequence_no FROM transactions WHERE database_id = ? ORDER BY sequence_no ASC')
        .all('db-000')
        .map(r => r.sequence_no)
      assert.deepStrictEqual(sampleBundled, [4, 5])
      const sampleUnbundled = verifyDb
        .prepare('SELECT sequence_no FROM transactions WHERE database_id = ? ORDER BY sequence_no ASC')
        .all('db-001')
        .map(r => r.sequence_no)
      assert.deepStrictEqual(sampleUnbundled, [1, 2, 3])
      const sampleBlob = verifyDb
        .prepare('SELECT body FROM blobs WHERE bucket = ? AND key = ?')
        .get('database-states', 'db-000/3/cur/0')
      assert.strictEqual(sampleBlob.body.toString('utf8'), 'cur-db-000')
      verifyDb.close()
    } finally {
      srcDb.close()
      rmDirRecursive(dir)
    }
  })

  // eslint-disable-next-line no-console
  console.log(`\n${passed} passed, ${failed} failed (Node ${process.version})`)
  if (failed > 0) process.exit(1)
  process.exit(0)
}

runAll().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e)
  process.exit(1)
})
