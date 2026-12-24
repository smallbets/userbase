const assert = require('assert')
const https = require('https')
const path = require('path')

const SERVER_DIR = process.env.USERBASE_SERVER_DIR
  ? path.resolve(process.env.USERBASE_SERVER_DIR)
  : path.resolve(__dirname, '../../src/userbase-server')

const loadModule = (name) => {
  const mod = require(path.join(SERVER_DIR, name))
  return mod && mod.__esModule && mod.default !== undefined ? mod.default : mod
}

const loadRawModule = (name) => require(path.join(SERVER_DIR, name))

// Silence noisy pino logs during unit tests unless explicitly enabled
if (!process.env.LOG_LEVEL) {
  process.env.LOG_LEVEL = 'silent'
}

const connection = loadRawModule('connection')
const setup = loadRawModule('setup')
const cache = loadModule('cache')
const userController = loadRawModule('user')
const dbController = loadRawModule('db')
const appController = loadRawModule('app')
const connections = loadModule('ws')
const peers = loadModule('peers')
const crypto = loadModule('crypto')
const purge = loadModule('purge')

// Helper to create a minimal in-memory DynamoDB DocumentClient mock that records every call
function createMockDdb(initialState = {}) {
  const state = {
    users: { ...(initialState.users || {}) },               // key: `${appId}::${username}`
    databases: { ...(initialState.databases || {}) },       // key: dbId
    userDatabases: { ...(initialState.userDatabases || {}) }, // key: `${userId}::${dbNameHash}`
    transactions: { ...(initialState.transactions || {}) }, // key: `${dbId}::${seqNo}`
    domainWhitelist: { ...(initialState.domainWhitelist || {}) }, // key: `${appId}::${domain}`
    deletedUsers: { ...(initialState.deletedUsers || {}) },
    deletedApps: { ...(initialState.deletedApps || {}) },
    deletedAdmins: { ...(initialState.deletedAdmins || {}) },
    apps: { ...(initialState.apps || {}) },
    admins: { ...(initialState.admins || {}) },
    accessTokens: { ...(initialState.accessTokens || {}) },
  }

  const calls = []
  const overrides = {}

  const applyProjection = (item, projectionExpression, expressionAttributeNames) => {
    if (!item || !projectionExpression) return item ? { ...item } : undefined
    const names = expressionAttributeNames || {}
    const fields = projectionExpression.split(',').map(s => s.trim()).filter(Boolean)
    const out = {}
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]
      const attrName = names[f] || f
      if (Object.prototype.hasOwnProperty.call(item, attrName)) {
        out[attrName] = item[attrName]
      }
    }
    return out
  }

  const assertValidDdbParams = (op, params) => {
    if (params.ProjectionExpression && params.Select === 'ALL_ATTRIBUTES') {
      throw new Error(`Invalid DynamoDB ${op} params: cannot specify both ProjectionExpression and Select=ALL_ATTRIBUTES`)
    }
    if (params.ProjectionExpression) {
      const tokens = params.ProjectionExpression.split(',').map(s => s.trim()).filter(Boolean)
      for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].startsWith('#')) {
          assert(
            params.ExpressionAttributeNames && params.ExpressionAttributeNames[tokens[i]],
            `Missing ExpressionAttributeNames entry for ${tokens[i]} in ${op}`
          )
        }
      }
    }
  }

  const wrap = (op, handler) => (params) => ({
    promise: async () => {
      assertValidDdbParams(op, params)
      calls.push({ op, params: JSON.parse(JSON.stringify(params)) })
      if (overrides[op]) {
        const res = await overrides[op](params, state)
        if (res !== undefined) return res
      }
      return handler(params)
    }
  })

  const ddbClient = {
    get: wrap('get', (params) => {
      let item
      if (params.TableName === setup.usersTableName) {
        item = state.users[`${params.Key['app-id']}::${params.Key['username']}`]
      } else if (params.TableName === setup.databaseTableName) {
        item = state.databases[params.Key['database-id']]
      } else if (params.TableName === setup.userDatabaseTableName) {
        item = state.userDatabases[`${params.Key['user-id']}::${params.Key['database-name-hash']}`]
      }
      return item ? { Item: applyProjection(item, params.ProjectionExpression, params.ExpressionAttributeNames) } : {}
    }),

    batchGet: wrap('batchGet', (params) => {
      const Responses = {}
      const tableNames = Object.keys(params.RequestItems || {})
      for (let t = 0; t < tableNames.length; t++) {
        const tableName = tableNames[t]
        const req = params.RequestItems[tableName]
        assertValidDdbParams('batchGet', req)
        const out = []
        for (let i = 0; i < req.Keys.length; i++) {
          const key = req.Keys[i]
          let item
          if (tableName === setup.databaseTableName) {
            item = state.databases[key['database-id']]
          }
          if (item) {
            out.push(applyProjection(item, req.ProjectionExpression, req.ExpressionAttributeNames))
          }
        }
        Responses[tableName] = out
      }
      return { Responses }
    }),

    query: wrap('query', (params) => {
      let items = []
      const vals = params.ExpressionAttributeValues || {}

      if (params.TableName === setup.usersTableName) {
        if (params.IndexName === setup.userIdIndex) {
          items = Object.values(state.users).filter(u => u['user-id'] === vals[':userId'])
        } else if (params.IndexName === setup.appIdIndex) {
          items = Object.values(state.users).filter(u => u['app-id'] === vals[':appId'])
        }
      } else if (params.TableName === setup.userDatabaseTableName) {
        if (params.IndexName === setup.userDatabaseIdIndex) {
          const dbId = vals[':dbId'] || vals[':databaseId']
          items = Object.values(state.userDatabases)
            .filter(ud => ud['database-id'] === dbId)
            .sort((a, b) => (a['user-id'] < b['user-id'] ? -1 : a['user-id'] > b['user-id'] ? 1 : 0))

          if (params.KeyConditionExpression.includes('#userId = :userId')) {
            items = items.filter(ud => ud['user-id'] === vals[':userId'])
          } else if (params.KeyConditionExpression.includes('#userId < :userId')) {
            items = items.filter(ud => ud['user-id'] < vals[':userId'])
          } else if (params.KeyConditionExpression.includes('#userId > :userId')) {
            items = items.filter(ud => ud['user-id'] > vals[':userId'])
          }
        } else {
          items = Object.values(state.userDatabases).filter(ud => ud['user-id'] === vals[':userId'])
        }
      } else if (params.TableName === setup.transactionsTableName) {
        items = Object.values(state.transactions).filter(tx => tx['database-id'] === vals[':dbId'])
      } else if (params.TableName === setup.domainWhitelistTableName) {
        items = Object.values(state.domainWhitelist).filter(d => d['app-id'] === vals[':appId'])
      } else if (params.TableName === setup.adminAccessTokensTableName) {
        items = Object.values(state.accessTokens).filter(t => t['admin-id'] === vals[':adminId'])
      } else if (params.TableName === setup.appsTableName) {
        if (params.IndexName === setup.appIdIndex) {
          items = Object.values(state.apps).filter(a => a['app-id'] === vals[':appId'])
        } else {
          items = Object.values(state.apps).filter(a => a['admin-id'] === vals[':adminId'])
        }
      } else if (params.TableName === setup.adminTableName) {
        items = Object.values(state.admins).filter(a => a['admin-id'] === vals[':adminId'])
      }

      if (params.Limit) {
        items = items.slice(0, Number(params.Limit))
      }

      if (params.Select === 'COUNT') {
        return { Count: items.length, ScannedCount: items.length }
      }

      return {
        Items: items.map(it => applyProjection(it, params.ProjectionExpression, params.ExpressionAttributeNames))
      }
    }),

    scan: wrap('scan', (params) => {
      let table = {}
      if (params.TableName === setup.usersTableName) table = state.users
      else if (params.TableName === setup.appsTableName) table = state.apps
      else if (params.TableName === setup.adminTableName) table = state.admins
      else if (params.TableName === setup.deletedUsersTableName) table = state.deletedUsers
      else if (params.TableName === setup.deletedAppsTableName) table = state.deletedApps
      else if (params.TableName === setup.deletedAdminsTableName) table = state.deletedAdmins

      let items = Object.values(table)
      if (params.FilterExpression && params.FilterExpression.includes('attribute_exists(#deleted)')) {
        items = items.filter(it => it['deleted'] !== undefined)
      }
      return { Items: items.map(it => ({ ...it })) }
    }),

    put: wrap('put', (params) => {
      if (params.TableName === setup.userDatabaseTableName) {
        const it = params.Item
        state.userDatabases[`${it['user-id']}::${it['database-name-hash']}`] = { ...it }
      } else if (params.TableName === setup.usersTableName) {
        const it = params.Item
        state.users[`${it['app-id']}::${it['username']}`] = { ...it }
      } else if (params.TableName === setup.deletedUsersTableName) {
        state.deletedUsers[params.Item['user-id']] = { ...params.Item }
      }
      return {}
    }),

    update: wrap('update', (params) => {
      if (params.TableName === setup.userDatabaseTableName) {
        const k = `${params.Key['user-id']}::${params.Key['database-name-hash']}`
        const item = state.userDatabases[k]
        if (!item) throw new Error(`Mock item not found: ${k}`)
        const vals = params.ExpressionAttributeValues || {}
        const names = params.ExpressionAttributeNames || {}

        // Apply simple SET and REMOVE clauses used by saveDatabase / modifyDatabasePermissions
        if (vals[':encryptedDbKey'] !== undefined) item['encrypted-db-key'] = vals[':encryptedDbKey']
        if (vals[':receivedSignature'] !== undefined) item['received-signature'] = vals[':receivedSignature']
        if (vals[':readOnly'] !== undefined) item['read-only'] = vals[':readOnly']
        if (vals[':resharingAllowed'] !== undefined) item['resharing-allowed'] = vals[':resharingAllowed']
        if (params.UpdateExpression && params.UpdateExpression.includes('REMOVE')) {
          const removePart = params.UpdateExpression.split('REMOVE')[1]
          removePart.split(',').map(s => s.trim()).forEach(tok => {
            const attr = names[tok] || tok
            delete item[attr]
          })
        }
        return params.ReturnValues === 'ALL_NEW' ? { Attributes: { ...item } } : {}
      }

      if (params.TableName === setup.usersTableName) {
        const k = `${params.Key['app-id']}::${params.Key['username']}`
        const item = state.users[k]
        if (!item) throw new Error(`Mock user not found: ${k}`)
        const vals = params.ExpressionAttributeValues || {}
        if (vals[':deleted'] !== undefined) item['deleted'] = vals[':deleted']
        if (vals[':rotatedKeys'] !== undefined) item['rotated-keys'] = vals[':rotatedKeys']
        if (vals[':ecdsaPublicKey'] !== undefined) item['ecdsa-public-key'] = vals[':ecdsaPublicKey']
        if (vals[':email'] !== undefined) item['email'] = vals[':email']
        return { Attributes: { ...item } }
      }

      return {}
    }),

    delete: wrap('delete', (params) => {
      if (params.TableName === setup.userDatabaseTableName) {
        delete state.userDatabases[`${params.Key['user-id']}::${params.Key['database-name-hash']}`]
      } else if (params.TableName === setup.databaseTableName) {
        delete state.databases[params.Key['database-id']]
      } else if (params.TableName === setup.transactionsTableName) {
        delete state.transactions[`${params.Key['database-id']}::${params.Key['sequence-no']}`]
      } else if (params.TableName === setup.usersTableName) {
        delete state.users[`${params.Key['app-id']}::${params.Key['username']}`]
      } else if (params.TableName === setup.deletedUsersTableName) {
        delete state.deletedUsers[params.Key['user-id']]
      } else if (params.TableName === setup.domainWhitelistTableName) {
        delete state.domainWhitelist[`${params.Key['app-id']}::${params.Key['domain']}`]
      } else if (params.TableName === setup.adminAccessTokensTableName) {
        delete state.accessTokens[`${params.Key['admin-id']}::${params.Key['label']}`]
      } else if (params.TableName === setup.appsTableName) {
        delete state.apps[`${params.Key['admin-id']}::${params.Key['app-name']}`]
      }
      return {}
    }),

    transactWrite: wrap('transactWrite', (params) => {
      const items = params.TransactItems || []
      for (let i = 0; i < items.length; i++) {
        const ti = items[i]
        if (ti.Put) {
          const p = ti.Put
          if (p.TableName === setup.databaseTableName) {
            state.databases[p.Item['database-id']] = { ...p.Item }
          } else if (p.TableName === setup.userDatabaseTableName) {
            state.userDatabases[`${p.Item['user-id']}::${p.Item['database-name-hash']}`] = { ...p.Item }
          } else if (p.TableName === setup.usersTableName) {
            state.users[`${p.Item['app-id']}::${p.Item['username']}`] = { ...p.Item }
          } else if (p.TableName === setup.deletedUsersTableName) {
            state.deletedUsers[p.Item['user-id']] = { ...p.Item }
          }
        }
        if (ti.Delete) {
          const d = ti.Delete
          if (d.TableName === setup.usersTableName) {
            delete state.users[`${d.Key['app-id']}::${d.Key['username']}`]
          }
        }
      }
      return {}
    }),
  }

  return { ddbClient, state, calls, overrides }
}

const origDdbClient = connection.ddbClient
const origOpenDatabase = connections.openDatabase
const origPeerIpAddresses = peers.ipAddresses
const origS3 = setup.s3
const origGetDbStatesBucketName = setup.getDbStatesBucketName
const origGetFilesBucketName = setup.getFilesBucketName

function resetTestEnv(mockDdb) {
  delete process.env.USERBASE_DISABLE_CACHE
  cache.clearAll()
  connection.ddbClient = () => mockDdb.ddbClient
  connections.openDatabase = origOpenDatabase
  peers.ipAddresses = []
  setup.s3 = () => ({
    listObjectsV2: () => ({ promise: async () => ({ KeyCount: 0, Contents: [] }) }),
    deleteObjects: () => ({ promise: async () => ({}) }),
  })
  setup.getDbStatesBucketName = () => 'test-db-states-bucket'
  setup.getFilesBucketName = () => 'test-files-bucket'
}

function makeFullUser({ userId, appId = 'app-1', username, ecdsaPublicKey, deleted, rotatedKeys }) {
  const pubKey = ecdsaPublicKey || Buffer.from(`pub-${userId}`).toString('base64')
  const u = {
    'user-id': userId,
    'app-id': appId,
    username,
    'creation-date': '2026-01-01T00:00:00.000Z',
    size: 1234,
    email: `${username}@example.com`,
    profile: { bio: 'hello' },
    'protected-profile': { tier: 'pro' },
    'ecdsa-public-key': pubKey,
    'ecdh-public-key': Buffer.from(`ecdh-${userId}`).toString('base64'),
    'signed-ecdh-public-key': Buffer.from(`sig-${userId}`).toString('base64'),
    'password-salt': 'pw-salt',
    'password-token-salt': 'pw-token-salt',
    'encryption-key-salt': 'enc-salt-large-blob',
    'ecdsa-private-key': 'x'.repeat(1200),
    'ecdh-private-key': 'y'.repeat(1200),
    'test-stripe-customer-id': 'cus_test_1',
    'test-subscription-status': 'active',
    'test-cancel-subscription-at': null,
    'test-subscription-id': 'sub_test_1',
    'test-subscription-plan-id': 'plan_test_1',
    'prod-stripe-customer-id': 'cus_prod_1',
    'prod-subscription-status': 'active',
    'prod-cancel-subscription-at': null,
    'prod-subscription-id': 'sub_prod_1',
    'prod-subscription-plan-id': 'plan_prod_1',
  }
  if (deleted) u.deleted = deleted
  if (rotatedKeys) u['rotated-keys'] = rotatedKeys
  return u
}

function fingerprintFor(ecdsaPublicKey) {
  return crypto.sha256.hash(Buffer.from(ecdsaPublicKey, 'base64')).toString('base64')
}

const tests = []
const test = (name, fn) => tests.push({ name, fn })

// ============================================================================
// Group 1: Connection Reuse & Keep-Alive
// ============================================================================
test('connection.js enables AWS_NODEJS_CONNECTION_REUSE_ENABLED and shared keep-alive https.Agent', () => {
  assert.strictEqual(process.env.AWS_NODEJS_CONNECTION_REUSE_ENABLED, '1')
  assert(connection.httpsAgent instanceof https.Agent, 'httpsAgent should be an instance of https.Agent')
  assert.strictEqual(connection.httpsAgent.keepAlive, true)
  assert.strictEqual(connection.httpsAgent.maxSockets, 50)

  // Verify default DocumentClient uses the keep-alive agent
  connection.ddbClient = origDdbClient
  const client = connection.ddbClient()
  assert.strictEqual(client.service.config.httpOptions.agent, connection.httpsAgent)
})

test('setup.js passes keep-alive agent to HTTPS AWS clients (not MetadataService)', () => {
  const fs = require('fs')
  const setupSrc = fs.readFileSync(path.join(SERVER_DIR, 'setup.js'), 'utf8')
  assert(setupSrc.includes('httpsAgent'), 'setup.js should reference connection.httpsAgent')
  assert(!setupSrc.includes('MetadataService({ httpOptions'), 'MetadataService must not use HTTPS agent')
})

// ============================================================================
// Group 2: Cache Behavior, LRU, TTL, Version Guards, Kill Switch & Invalidation
// ============================================================================
test('LruTtlCache enforces LRU eviction and TTL expiration', async () => {
  const c = new cache.LruTtlCache({ maxEntries: 2, ttlMs: 40 })
  c.set('a', 1)
  c.set('b', 2)
  assert.strictEqual(c.get('a'), 1) // promote 'a' so 'b' is LRU
  c.set('c', 3)
  assert.strictEqual(c.get('b'), undefined, 'LRU entry b should be evicted')
  assert.strictEqual(c.get('a'), 1)
  assert.strictEqual(c.get('c'), 3)

  await new Promise(resolve => setTimeout(resolve, 60))
  assert.strictEqual(c.get('a'), undefined, 'Entry a should expire after TTL')
  assert.strictEqual(c.get('c'), undefined, 'Entry c should expire after TTL')
  assert.strictEqual(c.size, 0)
})

test('LruTtlCache setIfUnchanged prevents stale in-flight read from poisoning cache after invalidation', () => {
  const c = new cache.LruTtlCache({ maxEntries: 10, ttlMs: 5000 })
  const verBeforeWrite = c.getVersion()
  c.set('k', 'fresh')
  c.delete('k') // concurrent write invalidated cache
  const stored = c.setIfUnchanged('k', 'stale', verBeforeWrite)
  assert.strictEqual(stored, false)
  assert.strictEqual(c.get('k'), undefined)

  const verAfterWrite = c.getVersion()
  assert.strictEqual(c.setIfUnchanged('k', 'new-fresh', verAfterWrite), true)
  assert.strictEqual(c.get('k'), 'new-fresh')
})

test('USERBASE_DISABLE_CACHE=1 disables caching immediately', () => {
  const c = new cache.LruTtlCache({ maxEntries: 10, ttlMs: 5000 })
  c.set('k', 'v')
  assert.strictEqual(c.get('k'), 'v')

  process.env.USERBASE_DISABLE_CACHE = '1'
  assert.strictEqual(c.get('k'), undefined)
  c.set('k2', 'v2')
  delete process.env.USERBASE_DISABLE_CACHE
  assert.strictEqual(c.get('k2'), undefined)
})

test('cache.invalidateUser evicts userId, username, previousUsername, and resolves username via peek()', () => {
  cache.clearAll()
  const u = makeFullUser({ userId: 'u1', appId: 'app-1', username: 'alice' })
  const aliceKey = cache.makeUsernameKey('app-1', 'alice')
  const aliceNewKey = cache.makeUsernameKey('app-1', 'alice_new')
  cache.userMetadataById.set('u1', u)
  cache.userMetadataByAppAndUsername.set(aliceKey, u)

  // Invalidate by userId only -> should also evict aliceKey via peek()
  cache.invalidateUser({ userId: 'u1' })
  assert.strictEqual(cache.userMetadataById.get('u1'), undefined)
  assert.strictEqual(cache.userMetadataByAppAndUsername.get(aliceKey), undefined)

  // Invalidate with username rename
  cache.userMetadataById.set('u1', u)
  cache.userMetadataByAppAndUsername.set(aliceKey, u)
  cache.userMetadataByAppAndUsername.set(aliceNewKey, { ...u, username: 'alice_new' })
  cache.invalidateUser({ userId: 'u1', appId: 'app-1', username: 'ALICE_NEW', previousUsername: 'alice' })
  assert.strictEqual(cache.userMetadataById.get('u1'), undefined)
  assert.strictEqual(cache.userMetadataByAppAndUsername.get(aliceKey), undefined)
  assert.strictEqual(cache.userMetadataByAppAndUsername.get(aliceNewKey), undefined)
})

test('cache.invalidateAllUserDatabasesForDb evicts db entry and every member user entry', () => {
  cache.clearAll()
  const ud1 = { 'user-id': 'u1', 'database-id': 'db-1', 'database-name-hash': 'h1' }
  const ud2 = { 'user-id': 'u2', 'database-id': 'db-1', 'database-name-hash': 'h2' }
  const ud3 = { 'user-id': 'u3', 'database-id': 'db-2', 'database-name-hash': 'h3' }
  cache.userDatabasesByDbId.set('db-1', cache.buildUserDatabasesByDbEntry([ud1, ud2]))
  cache.userDatabasesByUserId.set('u1', cache.buildUserDatabasesByUserEntry([ud1]))
  cache.userDatabasesByUserId.set('u2', cache.buildUserDatabasesByUserEntry([ud2]))
  cache.userDatabasesByUserId.set('u3', cache.buildUserDatabasesByUserEntry([ud3]))

  cache.invalidateAllUserDatabasesForDb('db-1')
  assert.strictEqual(cache.userDatabasesByDbId.get('db-1'), undefined)
  assert.strictEqual(cache.userDatabasesByUserId.get('u1'), undefined)
  assert.strictEqual(cache.userDatabasesByUserId.get('u2'), undefined)
  assert.notStrictEqual(cache.userDatabasesByUserId.get('u3'), undefined, 'Unrelated user cache must stay warm')
})

// ============================================================================
// Group 3: ProjectionExpression Field Completeness
// ============================================================================
test('USER_ADMIN_RESULT_PROJECTION produces byte-for-byte identical buildUserResult output as full user item', () => {
  const fullUser = makeFullUser({ userId: 'u1', appId: 'app-1', username: 'alice' })
  const proj = userController.USER_ADMIN_RESULT_PROJECTION
  assert(proj.ExpressionAttributeNames['#size'] === 'size', 'Reserved word size must be aliased as #size')

  // Simulate DynamoDB projection
  const projectedUser = {}
  proj.ProjectionExpression.split(',').map(s => s.trim()).forEach(alias => {
    const attr = proj.ExpressionAttributeNames[alias]
    assert(attr, `Missing ExpressionAttributeNames for ${alias}`)
    if (Object.prototype.hasOwnProperty.call(fullUser, attr)) {
      projectedUser[attr] = fullUser[attr]
    }
  })

  // Ensure heavy secret fields are NOT projected
  assert.strictEqual(projectedUser['ecdsa-private-key'], undefined)
  assert.strictEqual(projectedUser['ecdh-private-key'], undefined)
  assert.strictEqual(projectedUser['encryption-key-salt'], undefined)

  const admin = { 'stripe-account-id': 'acct_123' }
  const appProd = { 'payments-mode': 'prod' }
  const appTest = { 'payments-mode': 'test' }

  assert.deepStrictEqual(
    userController.buildUserResult(projectedUser, appProd, admin),
    userController.buildUserResult(fullUser, appProd, admin)
  )
  assert.deepStrictEqual(
    userController.buildUserResult(projectedUser, appTest, admin),
    userController.buildUserResult(fullUser, appTest, admin)
  )
})

test('USER_METADATA_PROJECTION and DATABASE_METADATA_PROJECTION exclude heavy/mutable fields', () => {
  const uProj = userController.USER_METADATA_PROJECTION
  const uAttrs = Object.values(uProj.ExpressionAttributeNames)
  assert.deepStrictEqual(
    uAttrs.slice().sort(),
    ['app-id', 'deleted', 'ecdsa-public-key', 'rotated-keys', 'user-id', 'username']
  )

  const dProj = dbController.DATABASE_METADATA_PROJECTION
  const dAttrs = Object.values(dProj.ExpressionAttributeNames)
  assert.deepStrictEqual(
    dAttrs.slice().sort(),
    ['database-id', 'database-name', 'owner-fingerprint', 'owner-id', 'plaintext-db-key']
  )

  assert(
    Object.values(userController.USER_PUBLIC_KEY_PROJECTION.ExpressionAttributeNames).includes('user-id'),
    'USER_PUBLIC_KEY_PROJECTION should include user-id so legacy users without EC keys still return an Item'
  )
  assert(
    Object.values(userController.USER_PASSWORD_SALTS_PROJECTION.ExpressionAttributeNames).includes('user-id')
  )
})

test('getUserByUserId omits Select=ALL_ATTRIBUTES when ProjectionExpression is supplied', async () => {
  const alice = makeFullUser({ userId: 'u1', appId: 'app-1', username: 'alice' })
  const mock = createMockDdb({ users: { 'app-1::alice': alice } })
  resetTestEnv(mock)

  const meta = await userController.getUserByUserId('u1', userController.USER_METADATA_PROJECTION)
  assert.strictEqual(meta['user-id'], 'u1')
  assert.strictEqual(meta['ecdsa-private-key'], undefined)
  assert.strictEqual(mock.calls[0].params.Select, undefined)
  assert(mock.calls[0].params.ProjectionExpression)

  const full = await userController.getUserByUserId('u1')
  assert.strictEqual(full['ecdsa-private-key'], alice['ecdsa-private-key'])
  assert.strictEqual(mock.calls[1].params.Select, 'ALL_ATTRIBUTES')
  assert.strictEqual(mock.calls[1].params.ProjectionExpression, undefined)
})

// ============================================================================
// Group 4: GetDatabases & GetDatabaseUsers Batching, Deduplication & Caching
// ============================================================================
test('getDatabases uses BatchGetItem + sender/owner deduplication on cold call, and 0 DDB calls on warm call', async () => {
  const alice = makeFullUser({ userId: 'u-alice', username: 'alice' })
  const bob = makeFullUser({ userId: 'u-bob', username: 'bob' })
  const carol = makeFullUser({ userId: 'u-carol', username: 'carol' })
  const daveDeleted = makeFullUser({ userId: 'u-dave', username: 'dave', deleted: '2026-01-02T00:00:00.000Z' })

  const mock = createMockDdb({
    users: {
      'app-1::alice': alice,
      'app-1::bob': bob,
      'app-1::carol': carol,
      'app-1::dave': daveDeleted,
    },
    databases: {
      'db-1': { 'database-id': 'db-1', 'owner-id': 'u-alice', 'owner-fingerprint': fingerprintFor(alice['ecdsa-public-key']), 'database-name': 'enc-1', 'bundle-seq-no': 10 },
      'db-2': { 'database-id': 'db-2', 'owner-id': 'u-bob', 'owner-fingerprint': fingerprintFor(bob['ecdsa-public-key']), 'database-name': 'enc-2', 'bundle-seq-no': 20 },
      'db-3': { 'database-id': 'db-3', 'owner-id': 'u-bob', 'owner-fingerprint': fingerprintFor(bob['ecdsa-public-key']), 'database-name': 'enc-3', 'bundle-seq-no': 30 },
      'db-4': { 'database-id': 'db-4', 'owner-id': 'u-carol', 'owner-fingerprint': fingerprintFor(carol['ecdsa-public-key']), 'database-name': 'enc-4', 'bundle-seq-no': 40 },
      'db-5': { 'database-id': 'db-5', 'owner-id': 'u-dave', 'owner-fingerprint': fingerprintFor(daveDeleted['ecdsa-public-key']), 'database-name': 'enc-5', 'bundle-seq-no': 50 },
    },
    userDatabases: {
      'u-alice::h1': { 'user-id': 'u-alice', 'database-name-hash': 'h1', 'database-id': 'db-1', 'encrypted-db-key': 'k1' },
      'u-alice::h2': { 'user-id': 'u-alice', 'database-name-hash': 'h2', 'database-id': 'db-2', 'sender-id': 'u-bob', 'read-only': true, 'resharing-allowed': false, 'encrypted-db-key': 'k2', 'recipient-ecdsa-public-key': alice['ecdsa-public-key'] },
      'u-alice::h3': { 'user-id': 'u-alice', 'database-name-hash': 'h3', 'database-id': 'db-3', 'sender-id': 'u-bob', 'read-only': false, 'resharing-allowed': true, 'encrypted-db-key': 'k3', 'recipient-ecdsa-public-key': alice['ecdsa-public-key'] },
      'u-alice::h4': { 'user-id': 'u-alice', 'database-name-hash': 'h4', 'database-id': 'db-4', 'sender-id': 'u-bob', 'read-only': true, 'resharing-allowed': false, 'encrypted-db-key': 'k4', 'recipient-ecdsa-public-key': alice['ecdsa-public-key'] },
      'u-alice::h5': { 'user-id': 'u-alice', 'database-name-hash': 'h5', 'database-id': 'db-5', 'sender-id': 'u-dave', 'read-only': true, 'resharing-allowed': false, 'encrypted-db-key': 'k5', 'recipient-ecdsa-public-key': alice['ecdsa-public-key'] },
    },
  })
  resetTestEnv(mock)

  const res1 = await dbController.getDatabases({}, 'u-alice')
  assert.strictEqual(res1.status, 200)
  // db-5 owned by deleted user dave must be filtered out
  assert.strictEqual(res1.data.databases.length, 4)
  assert.deepStrictEqual(res1.data.databases.map(d => d.databaseId).sort(), ['db-1', 'db-2', 'db-3', 'db-4'])

  // Verify BatchGetItem was used ONCE for all 5 DBs (instead of 5 separate get calls)
  const batchGetCalls = mock.calls.filter(c => c.op === 'batchGet')
  const getCalls = mock.calls.filter(c => c.op === 'get')
  assert.strictEqual(batchGetCalls.length, 1, 'Should issue a single BatchGetItem for all 5 DBs')
  assert.strictEqual(getCalls.length, 0, 'Should not issue individual GetItem calls for databases')

  // Verify u-bob was only queried ONCE despite being sender of 3 DBs and owner of 2
  const bobUserQueries = mock.calls.filter(c =>
    c.op === 'query' && c.params.TableName === setup.usersTableName &&
    c.params.ExpressionAttributeValues[':userId'] === 'u-bob'
  )
  assert.strictEqual(bobUserQueries.length, 1, 'Duplicate sender/owner lookups for u-bob must be deduplicated')

  // Warm second call -> ZERO DynamoDB calls!
  const callsAfterCold = mock.calls.length
  const res2 = await dbController.getDatabases({}, 'u-alice')
  assert.strictEqual(mock.calls.length, callsAfterCold, 'Warm getDatabases call must hit 0 DynamoDB calls')
  assert.deepStrictEqual(res2, res1)
})

test('batchGetDatabaseMetadataByIds chunks >100 IDs and retries UnprocessedKeys', async () => {
  const databases = {}
  const allIds = []
  for (let i = 0; i < 125; i++) {
    const id = `db-${i}`
    allIds.push(id)
    databases[id] = { 'database-id': id, 'owner-id': 'u1', 'database-name': `n-${i}` }
  }

  const mock = createMockDdb({ databases })
  resetTestEnv(mock)

  let simulatedUnprocessed = false
  mock.overrides.batchGet = (params, state) => {
    const req = params.RequestItems[setup.databaseTableName]
    if (!simulatedUnprocessed && req.Keys.length === 100) {
      simulatedUnprocessed = true
      const processed = req.Keys.slice(0, 90).map(k => state.databases[k['database-id']])
      const remainingKeys = req.Keys.slice(90)
      return {
        Responses: { [setup.databaseTableName]: processed },
        UnprocessedKeys: {
          [setup.databaseTableName]: {
            ...req,
            Keys: remainingKeys,
          }
        }
      }
    }
    return undefined // default mock handler
  }

  const result = await dbController.batchGetDatabaseMetadataByIds(allIds)
  assert.strictEqual(Object.keys(result).length, 125)
  assert.strictEqual(mock.calls.filter(c => c.op === 'batchGet').length, 3, '100-key chunk + retry of 10 unprocessed + 25-key chunk')
})

test('getDatabaseUsers uses single query when non-paginated, caches empty/shared results, and falls back on LastEvaluatedKey', async () => {
  const alice = makeFullUser({ userId: 'u-alice', username: 'alice' })
  const bob = makeFullUser({ userId: 'u-bob', username: 'bob' })
  const carol = makeFullUser({ userId: 'u-carol', username: 'carol' })

  const mock = createMockDdb({
    users: {
      'app-1::alice': alice,
      'app-1::bob': bob,
      'app-1::carol': carol,
    },
    databases: {
      'db-solo': { 'database-id': 'db-solo', 'owner-id': 'u-alice', 'database-name': 'solo' },
      'db-shared': { 'database-id': 'db-shared', 'owner-id': 'u-alice', 'database-name': 'shared' },
    },
    userDatabases: {
      'u-alice::h-solo': { 'user-id': 'u-alice', 'database-name-hash': 'h-solo', 'database-id': 'db-solo' },
      'u-alice::h-shared': { 'user-id': 'u-alice', 'database-name-hash': 'h-shared', 'database-id': 'db-shared' },
      'u-bob::h-b': { 'user-id': 'u-bob', 'database-name-hash': 'h-b', 'database-id': 'db-shared', 'sender-id': 'u-alice', 'read-only': true, 'resharing-allowed': false, 'recipient-ecdsa-public-key': bob['ecdsa-public-key'], 'sent-signature': 'sig-b' },
      'u-carol::h-c': { 'user-id': 'u-carol', 'database-name-hash': 'h-c', 'database-id': 'db-shared', 'sender-id': 'u-bob', 'read-only': true, 'resharing-allowed': false, 'recipient-ecdsa-public-key': carol['ecdsa-public-key'], 'sent-signature': 'sig-c' },
    },
  })
  resetTestEnv(mock)

  // 1. Unshared DB: single UserDatabaseIdIndex query + 1 database metadata get
  const soloRes1 = await dbController.getDatabaseUsers({}, 'u-alice', 'db-solo', 'h-solo')
  assert.strictEqual(soloRes1.status, 200)
  assert.deepStrictEqual(soloRes1.data.users, [])
  const soloQueries = mock.calls.filter(c => c.op === 'query' && c.params.IndexName === setup.userDatabaseIdIndex)
  assert.strictEqual(soloQueries.length, 1, 'Non-paginated getDatabaseUsers must use 1 query, not 2')

  // Warm poll -> 0 DDB calls
  const countBeforeWarm = mock.calls.length
  const soloRes2 = await dbController.getDatabaseUsers({}, 'u-alice', 'db-solo', 'h-solo')
  assert.strictEqual(mock.calls.length, countBeforeWarm)
  assert.deepStrictEqual(soloRes2, soloRes1)

  // 2. Wrong databaseNameHash -> 404
  const badHashRes = await dbController.getDatabaseUsers({}, 'u-alice', 'db-solo', 'wrong-hash')
  assert.strictEqual(badHashRes.status, 404)

  // 3. Shared DB: returns bob and carol in ascending order, warm poll -> 0 DDB calls
  const sharedRes1 = await dbController.getDatabaseUsers({}, 'u-alice', 'db-shared', 'h-shared')
  assert.strictEqual(sharedRes1.status, 200)
  assert.deepStrictEqual(sharedRes1.data.users.map(u => u.username), ['bob', 'carol'])
  assert.strictEqual(sharedRes1.data.users[0].verificationValues.isChild, true)
  assert.strictEqual(sharedRes1.data.users[1].senderUsername, 'bob')

  const countBeforeSharedWarm = mock.calls.length
  const sharedRes2 = await dbController.getDatabaseUsers({}, 'u-alice', 'db-shared', 'h-shared')
  assert.strictEqual(mock.calls.length, countBeforeSharedWarm)
  assert.deepStrictEqual(sharedRes2, sharedRes1)

  // 4. Fallback to 2-query path when single query returns LastEvaluatedKey
  cache.clearAll()
  mock.calls.length = 0
  mock.overrides.query = (params) => {
    if (params.TableName === setup.userDatabaseTableName &&
        params.IndexName === setup.userDatabaseIdIndex &&
        params.KeyConditionExpression === '#dbId = :dbId') {
      return {
        Items: [],
        LastEvaluatedKey: { 'database-id': 'db-shared', 'user-id': 'u-bob', 'database-name-hash': 'h-b' }
      }
    }
    return undefined
  }

  const fallbackRes = await dbController.getDatabaseUsers({}, 'u-alice', 'db-shared', 'h-shared')
  assert.strictEqual(fallbackRes.status, 200)
  assert.deepStrictEqual(fallbackRes.data.users.map(u => u.username), ['bob', 'carol'])
  const ltQuery = mock.calls.find(c => c.op === 'query' && c.params.KeyConditionExpression.includes('<'))
  const gtQuery = mock.calls.find(c => c.op === 'query' && c.params.KeyConditionExpression.includes('>'))
  assert(ltQuery && gtQuery, 'Must fall back to < and > queries when LastEvaluatedKey is present')
})

// ============================================================================
// Group 5: OpenDatabase Freshness Invariant
// ============================================================================
test('openDatabase and openDatabaseByDatabaseId ALWAYS read fresh databases item even when metadata is cached', async () => {
  const alice = makeFullUser({ userId: 'u-alice', username: 'alice' })
  const bob = makeFullUser({ userId: 'u-bob', username: 'bob' })

  const mock = createMockDdb({
    users: { 'app-1::alice': alice, 'app-1::bob': bob },
    databases: {
      'db-1': {
        'database-id': 'db-1',
        'owner-id': 'u-alice',
        'owner-fingerprint': fingerprintFor(alice['ecdsa-public-key']),
        'database-name': 'enc-name',
        'bundle-seq-no': 5,
        'bundle-id': 'bundle-v5',
        'num-chunks': 1,
        'encrypted-bundle-encryption-key': 'bk-5',
      }
    },
    userDatabases: {
      'u-alice::h1': { 'user-id': 'u-alice', 'database-name-hash': 'h1', 'database-id': 'db-1', 'encrypted-db-key': 'k1' },
      'u-bob::h-bob': { 'user-id': 'u-bob', 'database-name-hash': 'h-bob', 'database-id': 'db-1', 'encrypted-db-key': 'k-bob', 'recipient-ecdsa-public-key': bob['ecdsa-public-key'] },
    }
  })
  resetTestEnv(mock)

  // Warm the metadata cache via getDatabases
  await dbController.getDatabases({}, 'u-alice')
  assert.notStrictEqual(cache.databaseMetadataById.get('db-1'), undefined)

  // Simulate a bundle upload mutating databases table directly
  mock.state.databases['db-1']['bundle-seq-no'] = 42
  mock.state.databases['db-1']['bundle-id'] = 'bundle-v42'
  mock.state.databases['db-1']['num-chunks'] = 3

  const openedParams = []
  connections.openDatabase = (p) => {
    openedParams.push(p)
    return true
  }

  const app = { 'app-id': 'app-1', 'payment-required': false }
  const admin = { 'admin-id': 'adm-1' }

  const openOwnerRes = await dbController.openDatabase({}, alice, app, admin, 'conn-1', 'h1')
  assert.strictEqual(openOwnerRes.status, 200)
  assert.strictEqual(openedParams[0].bundleSeqNo, 42)
  assert.strictEqual(openedParams[0].bundleId, 'bundle-v42')
  assert.strictEqual(openedParams[0].numChunks, 3)

  const openSharedRes = await dbController.openDatabaseByDatabaseId({}, bob, app, admin, 'conn-2', 'db-1')
  assert.strictEqual(openSharedRes.status, 200)
  assert.strictEqual(openedParams[1].bundleSeqNo, 42)
  assert.strictEqual(openedParams[1].bundleId, 'bundle-v42')
})

// ============================================================================
// Group 6: Full Mutation Invalidation Matrix
// ============================================================================
test('createDatabase, shareDatabase, saveDatabase, and modifyDatabasePermissions (update & revoke) invalidate caches', async () => {
  const alice = makeFullUser({ userId: 'u-alice', username: 'alice' })
  const bob = makeFullUser({ userId: 'u-bob', username: 'bob' })

  const mock = createMockDdb({
    users: { 'app-1::alice': alice, 'app-1::bob': bob },
  })
  resetTestEnv(mock)

  // Warm empty getDatabases for both users
  assert.strictEqual((await dbController.getDatabases({}, 'u-alice')).data.databases.length, 0)
  assert.strictEqual((await dbController.getDatabases({}, 'u-bob')).data.databases.length, 0)

  // 1. openDatabase (creating new db) -> alice sees db-new
  connections.openDatabase = () => true
  const app = { 'app-id': 'app-1', 'payment-required': false }
  const admin = { 'admin-id': 'adm-1' }
  const createRes = await dbController.openDatabase(
    {}, alice, app, admin, 'conn-1', 'h-new',
    {
      dbId: 'db-new',
      encryptedDbName: 'enc-new',
      encryptedDbKey: 'key-alice',
      attribution: false,
      fingerprint: fingerprintFor(alice['ecdsa-public-key']),
    }
  )
  assert.strictEqual(createRes.status, 200)
  const aliceDbs = await dbController.getDatabases({}, 'u-alice')
  assert.strictEqual(aliceDbs.data.databases.length, 1)
  assert.strictEqual(aliceDbs.data.databases[0].databaseId, 'db-new')

  // Warm getDatabaseUsers for db-new (empty)
  assert.strictEqual((await dbController.getDatabaseUsers({}, 'u-alice', 'db-new', 'h-new')).data.users.length, 0)

  // 2. shareDatabase -> bob sees db-new AND alice's getDatabaseUsers sees bob
  const shareRes = await dbController.shareDatabase(
    {}, alice, 'db-new', 'h-new', 'bob', true, false,
    'shared-k', undefined, 'eph', 'signed-eph', 'sent-sig', bob['ecdsa-public-key']
  )
  assert.strictEqual(shareRes.status, 200)

  const bobDbsAfterShare = await dbController.getDatabases({}, 'u-bob')
  assert.strictEqual(bobDbsAfterShare.data.databases.length, 1)
  assert.strictEqual(bobDbsAfterShare.data.databases[0].readOnly, true)
  assert.strictEqual(bobDbsAfterShare.data.databases[0].encryptedDbKey, undefined)

  const usersAfterShare = await dbController.getDatabaseUsers({}, 'u-alice', 'db-new', 'h-new')
  assert.strictEqual(usersAfterShare.data.users.length, 1)
  assert.strictEqual(usersAfterShare.data.users[0].username, 'bob')
  assert.strictEqual(usersAfterShare.data.users[0].verificationValues.receivedSignature, undefined)

  // 3. saveDatabase -> invalidates BOTH bob's userDatabasesByUserId AND db-new's userDatabasesByDbId
  const placeholderHash = bobDbsAfterShare.data.databases[0].databaseNameHash
  const saveRes = await dbController.saveDatabase({}, bob, placeholderHash, 'bob-saved-key', 'bob-recv-sig')
  assert.strictEqual(saveRes.status, 200)

  const bobDbsAfterSave = await dbController.getDatabases({}, 'u-bob')
  assert.strictEqual(bobDbsAfterSave.data.databases[0].encryptedDbKey, 'bob-saved-key')

  const usersAfterSave = await dbController.getDatabaseUsers({}, 'u-alice', 'db-new', 'h-new')
  assert.strictEqual(usersAfterSave.data.users[0].verificationValues.receivedSignature, 'bob-recv-sig')

  // 4. modifyDatabasePermissions (update readOnly=false, resharingAllowed=true)
  const modRes = await dbController.modifyDatabasePermissions({}, alice, 'db-new', 'h-new', 'bob', false, true, false)
  assert.strictEqual(modRes.status, 200)

  const bobDbsAfterMod = await dbController.getDatabases({}, 'u-bob')
  assert.strictEqual(bobDbsAfterMod.data.databases[0].readOnly, false)
  assert.strictEqual(bobDbsAfterMod.data.databases[0].resharingAllowed, true)

  const usersAfterMod = await dbController.getDatabaseUsers({}, 'u-alice', 'db-new', 'h-new')
  assert.strictEqual(usersAfterMod.data.users[0].readOnly, false)
  assert.strictEqual(usersAfterMod.data.users[0].resharingAllowed, true)

  // 5. modifyDatabasePermissions (revoke=true)
  const revokeRes = await dbController.modifyDatabasePermissions({}, alice, 'db-new', 'h-new', 'bob', undefined, undefined, true)
  assert.strictEqual(revokeRes.status, 200)

  assert.strictEqual((await dbController.getDatabases({}, 'u-bob')).data.databases.length, 0)
  assert.strictEqual((await dbController.getDatabaseUsers({}, 'u-alice', 'db-new', 'h-new')).data.users.length, 0)
})

test('deleteUser and permanentDelete invalidate user metadata caches', async () => {
  const alice = makeFullUser({ userId: 'u-alice', username: 'alice' })
  const bob = makeFullUser({ userId: 'u-bob', username: 'bob' })

  const mock = createMockDdb({
    users: { 'app-1::alice': alice, 'app-1::bob': bob },
    databases: {
      'db-1': { 'database-id': 'db-1', 'owner-id': 'u-bob', 'owner-fingerprint': fingerprintFor(bob['ecdsa-public-key']), 'database-name': 'n1' }
    },
    userDatabases: {
      'u-alice::h1': { 'user-id': 'u-alice', 'database-name-hash': 'h1', 'database-id': 'db-1', 'sender-id': 'u-bob', 'recipient-ecdsa-public-key': alice['ecdsa-public-key'] },
      'u-bob::h2': { 'user-id': 'u-bob', 'database-name-hash': 'h2', 'database-id': 'db-1' },
    }
  })
  resetTestEnv(mock)

  // Warm caches: alice sees db-1 owned by bob
  assert.strictEqual((await dbController.getDatabases({}, 'u-alice')).data.databases.length, 1)
  assert.notStrictEqual(cache.userMetadataById.get('u-bob'), undefined)

  // Delete bob -> bob's metadata is invalidated, alice no longer sees db-1
  await userController.deleteUser(bob)
  assert.strictEqual(cache.userMetadataById.get('u-bob'), undefined)
  assert.strictEqual((await dbController.getDatabases({}, 'u-alice')).data.databases.length, 0)

  // Re-warm and permanentDelete bob
  await userController.getUserMetadataByUserId('u-bob')
  assert.notStrictEqual(cache.userMetadataById.get('u-bob'), undefined)
  await userController.permanentDelete(mock.state.users['app-1::bob'])
  assert.strictEqual(cache.userMetadataById.get('u-bob'), undefined)
})

test('app.js uses ProjectionExpression + cache for domain whitelist and USER_ADMIN_RESULT_PROJECTION for listAppUsers', async () => {
  const alice = makeFullUser({ userId: 'u-alice', appId: 'app-1', username: 'alice' })
  const mock = createMockDdb({
    users: { 'app-1::alice': alice },
    domainWhitelist: { 'app-1::https://allowed.com': { 'app-id': 'app-1', domain: 'https://allowed.com' } },
  })
  resetTestEnv(mock)

  // Test listAppUsers projection
  let sentStatus
  let sentBody
  const req = { body: { appName: 'my-app' } }
  const res = {
    locals: {
      admin: { 'admin-id': 'adm-1', 'stripe-account-id': 'acct_1' },
      app: { 'app-id': 'app-1', 'app-name': 'my-app', 'payments-mode': 'prod' },
    },
    status: (s) => { sentStatus = s; return res },
    send: (b) => { sentBody = b; return res },
  }

  await appController.listAppUsers(req, res)
  assert.strictEqual(sentStatus, 200)
  assert.strictEqual(sentBody.users.length, 1)
  assert.strictEqual(sentBody.users[0].username, 'alice')
  assert.strictEqual(sentBody.users[0].size, 1234)
  const listQuery = mock.calls.find(c => c.op === 'query' && c.params.TableName === setup.usersTableName)
  assert.strictEqual(listQuery.params.ProjectionExpression, userController.USER_ADMIN_RESULT_PROJECTION.ProjectionExpression)

  // Test cached domain whitelist via validateOrigin (for an origin NOT in whitelist)
  mock.calls.length = 0
  let rejected = false
  try {
    await appController.validateOrigin('app-1', 'https://evil.com')
  } catch (e) {
    rejected = true
    assert.strictEqual(e.status, 403)
  }
  assert.strictEqual(rejected, true)
  const wlQueries = mock.calls.filter(c => c.op === 'query' && c.params.TableName === setup.domainWhitelistTableName)
  assert.strictEqual(wlQueries.length, 1, 'Cold validateOrigin should issue a single projected query')
  assert.strictEqual(wlQueries[0].params.ProjectionExpression, '#domain')
  assert.strictEqual(mock.calls.filter(c => c.op === 'get').length, 0, 'Should not issue redundant GetItem')

  // Warm validateOrigin should hit 0 DynamoDB calls
  await appController.validateOrigin('app-1', 'https://allowed.com')
  assert.strictEqual(mock.calls.length, 1, 'Warm validateOrigin should issue 0 DynamoDB calls')
})

test('purge.js uses FilterExpression on scans, ProjectionExpression on queries, and invalidates caches', async () => {
  const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString()
  const activeUser = makeFullUser({ userId: 'u-active', appId: 'app-1', username: 'active' })
  const deletedUser = makeFullUser({ userId: 'u-del', appId: 'app-1', username: 'deluser', deleted: oldDate })

  const mock = createMockDdb({
    users: {
      'app-1::active': activeUser,
      'app-1::deluser': deletedUser,
    },
    databases: {
      'db-del': { 'database-id': 'db-del', 'owner-id': 'u-del', 'database-name': 'del-db' },
    },
    userDatabases: {
      'u-del::h-del': { 'user-id': 'u-del', 'database-name-hash': 'h-del', 'database-id': 'db-del' },
      'u-active::h-shared': { 'user-id': 'u-active', 'database-name-hash': 'h-shared', 'database-id': 'db-del' },
    },
    transactions: {
      'db-del::1': { 'database-id': 'db-del', 'sequence-no': 1, record: 'huge-encrypted-payload' },
    },
  })
  resetTestEnv(mock)

  // Warm caches for both activeUser and db-del before purge runs
  await dbController.getDatabases({}, 'u-active')
  assert.notStrictEqual(cache.databaseMetadataById.get('db-del'), undefined)
  assert.notStrictEqual(cache.userDatabasesByUserId.get('u-active'), undefined)

  await purge('nightly-test-1')

  // 1. All scanForDeleted calls on admins/apps/users must have FilterExpression: attribute_exists(#deleted)
  const mainTableScans = mock.calls.filter(c =>
    c.op === 'scan' &&
    (c.params.TableName === setup.usersTableName ||
     c.params.TableName === setup.appsTableName ||
     c.params.TableName === setup.adminTableName)
  )
  assert.strictEqual(mainTableScans.length, 3)
  mainTableScans.forEach(s => {
    assert.strictEqual(s.params.FilterExpression, 'attribute_exists(#deleted)')
    assert.strictEqual(s.params.ExpressionAttributeNames['#deleted'], 'deleted')
  })

  // 2. Transactions query during purge must project only database-id and sequence-no
  const txQuery = mock.calls.find(c => c.op === 'query' && c.params.TableName === setup.transactionsTableName)
  assert(txQuery, 'Expected transactions query during purge')
  assert.strictEqual(txQuery.params.ProjectionExpression, '#dbId, #seqNo')

  // 3. purgeDatabase query must project keys without Select=ALL_ATTRIBUTES
  const dbUsersQuery = mock.calls.find(c =>
    c.op === 'query' && c.params.TableName === setup.userDatabaseTableName && c.params.IndexName === setup.userDatabaseIdIndex
  )
  assert(dbUsersQuery, 'Expected UserDatabaseIdIndex query during purgeDatabase')
  assert.strictEqual(dbUsersQuery.params.Select, undefined)
  assert(dbUsersQuery.params.ProjectionExpression)

  // 4. Purged database and member user caches must be invalidated
  assert.strictEqual(cache.databaseMetadataById.get('db-del'), undefined)
  assert.strictEqual(cache.userDatabasesByDbId.get('db-del'), undefined)
  assert.strictEqual(cache.userDatabasesByUserId.get('u-active'), undefined)
  assert.strictEqual(mock.state.databases['db-del'], undefined)
  assert.strictEqual(mock.state.transactions['db-del::1'], undefined)
  assert.strictEqual(mock.state.users['app-1::active']['user-id'], 'u-active', 'Active user must remain untouched')
})

test('user password-salts and getPublicKey endpoints use minimal ProjectionExpressions', async () => {
  const alice = makeFullUser({ userId: 'u-alice', appId: 'app-1', username: 'alice' })
  const mock = createMockDdb({ users: { 'app-1::alice': alice } })
  resetTestEnv(mock)

  // 1. getPasswordSaltsByUserId
  const wsSalts = await userController.getPasswordSaltsByUserId('u-alice')
  assert.strictEqual(wsSalts.status, 200)
  assert.strictEqual(wsSalts.data.passwordSalt, 'pw-salt')
  assert.strictEqual(wsSalts.data.passwordTokenSalt, 'pw-token-salt')
  assert.strictEqual(mock.calls[0].params.ProjectionExpression, userController.USER_PASSWORD_SALTS_PROJECTION.ProjectionExpression)

  // 2. getPublicKey
  mock.calls.length = 0
  let sentBody
  const req = { query: { appId: 'app-1', username: 'alice' } }
  const res = {
    status: () => res,
    send: (b) => { sentBody = b; return res },
  }
  await userController.getPublicKey(req, res)
  assert.strictEqual(sentBody.ecdsaPublicKey, alice['ecdsa-public-key'])
  assert.strictEqual(sentBody.ecdhPublicKey, alice['ecdh-public-key'])
  assert.strictEqual(sentBody.signedEcdhPublicKey, alice['signed-ecdh-public-key'])
  assert.strictEqual(mock.calls[0].params.ProjectionExpression, userController.USER_PUBLIC_KEY_PROJECTION.ProjectionExpression)
})

test('listUsersForDatabaseWithPagination uses ProjectionExpression on UserDatabaseIdIndex', async () => {
  const alice = makeFullUser({ userId: 'u-alice', appId: 'app-1', username: 'alice' })
  const mock = createMockDdb({
    users: { 'app-1::alice': alice },
    apps: { 'adm-1::my-app': { 'admin-id': 'adm-1', 'app-name': 'my-app', 'app-id': 'app-1' } },
    databases: { 'db-1': { 'database-id': 'db-1', 'owner-id': 'u-alice', 'database-name': 'n1' } },
    userDatabases: {
      'u-alice::h1': { 'user-id': 'u-alice', 'database-name-hash': 'h1', 'database-id': 'db-1', 'read-only': false, 'resharing-allowed': true },
      'u-bob::h2': { 'user-id': 'u-bob', 'database-name-hash': 'h2', 'database-id': 'db-1', 'read-only': true, 'resharing-allowed': false },
    },
  })
  resetTestEnv(mock)

  let sentStatus
  let sentBody
  const req = { params: { databaseId: 'db-1' }, query: {} }
  const res = {
    locals: { logChildObject: {}, admin: { 'admin-id': 'adm-1' } },
    status: (s) => { sentStatus = s; return res },
    send: (b) => { sentBody = b; return res },
  }

  await dbController.listUsersForDatabaseWithPagination(req, res)
  assert.strictEqual(sentStatus, 200)
  assert.strictEqual(sentBody.users.length, 2)
  const dbUsersQuery = mock.calls.find(c => c.op === 'query' && c.params.IndexName === setup.userDatabaseIdIndex)
  assert.strictEqual(dbUsersQuery.params.ProjectionExpression, '#userId, #readOnly, #resharingAllowed')
})

test('updateUser invalidates user metadata cache on both profile/key update and username change', async () => {
  const alice = makeFullUser({ userId: 'u-alice', appId: 'app-1', username: 'alice' })
  const mock = createMockDdb({
    users: { 'app-1::alice': alice },
    apps: { 'adm-1::my-app': { 'admin-id': 'adm-1', 'app-name': 'my-app', 'app-id': 'app-1' } },
    admins: { 'adm-1': { 'admin-id': 'adm-1' } },
  })
  resetTestEnv(mock)

  // Warm both user caches
  assert.strictEqual((await userController.getUserMetadataByUserId('u-alice')).username, 'alice')
  assert.strictEqual((await userController.getUserMetadataByUsername('app-1', 'alice'))['user-id'], 'u-alice')

  const fakeConn = { username: 'alice', email: alice.email, profile: alice.profile }

  // 1. Update without username change (email change -> _updateUserExcludingUsernameUpdate)
  const res1 = await userController.updateUser(
    'conn-1', fakeConn, 'adm-1', 'u-alice', undefined,
    undefined, undefined, undefined, undefined, undefined,
    'alice2@example.com', undefined
  )
  assert.strictEqual(res1.status, 200)
  assert.strictEqual(cache.userMetadataById.get('u-alice'), undefined)
  assert.strictEqual(cache.userMetadataByAppAndUsername.get(cache.makeUsernameKey('app-1', 'alice')), undefined)

  // Re-warm
  await userController.getUserMetadataByUserId('u-alice')
  await userController.getUserMetadataByUsername('app-1', 'alice')

  // 2. Update WITH username change (_updateUserIncludingUsernameUpdate)
  const res2 = await userController.updateUser(
    'conn-1', fakeConn, 'adm-1', 'u-alice', 'alice_renamed',
    undefined, undefined, undefined, undefined, undefined,
    undefined, undefined
  )
  assert.strictEqual(res2.status, 200)
  assert.strictEqual(cache.userMetadataById.get('u-alice'), undefined)
  assert.strictEqual(cache.userMetadataByAppAndUsername.get(cache.makeUsernameKey('app-1', 'alice')), undefined)
  assert.strictEqual(cache.userMetadataByAppAndUsername.get(cache.makeUsernameKey('app-1', 'alice_renamed')), undefined)

  // Subsequent lookups reflect new username and miss old username
  assert.strictEqual(await userController.getUserMetadataByUsername('app-1', 'alice'), undefined)
  assert.strictEqual((await userController.getUserMetadataByUsername('app-1', 'alice_renamed'))['user-id'], 'u-alice')
  assert.strictEqual((await userController.getUserMetadataByUserId('u-alice')).username, 'alice_renamed')
})

async function run() {
  let passed = 0
  let failed = 0
  for (let i = 0; i < tests.length; i++) {
    const t = tests[i]
    try {
      await t.fn()
      console.log(`  PASS  ${t.name}`)
      passed++
    } catch (err) {
      console.error(`  FAIL  ${t.name}`)
      console.error(err)
      failed++
    } finally {
      connection.ddbClient = origDdbClient
      connections.openDatabase = origOpenDatabase
      peers.ipAddresses = origPeerIpAddresses
      setup.s3 = origS3
      setup.getDbStatesBucketName = origGetDbStatesBucketName
      setup.getFilesBucketName = origGetFilesBucketName
      delete process.env.USERBASE_DISABLE_CACHE
      cache.clearAll()
    }
  }

  console.log(`\n${passed} passed, ${failed} failed (Node ${process.version}, target ${SERVER_DIR})`)
  if (failed > 0) process.exit(1)
}

run()
