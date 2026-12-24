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
