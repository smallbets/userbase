const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { PassThrough } = require('stream')
const SERVER_DIR = process.env.USERBASE_SERVER_DIR
  ? path.resolve(process.env.USERBASE_SERVER_DIR)
  : path.resolve(__dirname, '../../src/userbase-server')

const WebSocket = require(require.resolve('ws', { paths: [SERVER_DIR, path.resolve(__dirname, '../../src/userbase-server'), __dirname] }))

const loadModule = (name) => {
  const mod = require(path.join(SERVER_DIR, name))
  return mod && mod.__esModule && mod.default !== undefined ? mod.default : mod
}

const loadRawModule = (name) => require(path.join(SERVER_DIR, name))

if (!process.env.LOG_LEVEL) {
  process.env.LOG_LEVEL = 'silent'
}

const connection = loadRawModule('connection')
const setup = loadRawModule('setup')
const cache = loadModule('cache')
const diskCache = loadModule('diskCache')
const meter = loadModule('meter')
const dbController = loadRawModule('db')
const appController = loadRawModule('app')
const adminController = loadRawModule('admin')
const stripe = loadModule('stripe')
const connections = loadModule('ws')
const peers = loadModule('peers')
const purge = loadModule('purge')
const { stringToArrayBuffer, estimateSizeOfDdbItem } = loadRawModule('utils')

// Minimal recursive temp dir cleanup using Node v12-safe fs APIs (no fs.rmSync)
function rmDirRecursiveSync(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return
  const entries = fs.readdirSync(dirPath)
  for (let i = 0; i < entries.length; i++) {
    const full = path.join(dirPath, entries[i])
    const stat = fs.lstatSync(full)
    if (stat.isDirectory()) {
      rmDirRecursiveSync(full)
    } else {
      fs.unlinkSync(full)
    }
  }
  fs.rmdirSync(dirPath)
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'userbase-test-'))
}

function createMockDdb(initialState = {}) {
  const state = {
    users: { ...(initialState.users || {}) },
    databases: { ...(initialState.databases || {}) },
    userDatabases: { ...(initialState.userDatabases || {}) },
    transactions: { ...(initialState.transactions || {}) },
    domainWhitelist: { ...(initialState.domainWhitelist || {}) },
    apps: { ...(initialState.apps || {}) },
    admins: { ...(initialState.admins || {}) },
    deletedUsers: { ...(initialState.deletedUsers || {}) },
    deletedApps: { ...(initialState.deletedApps || {}) },
    deletedAdmins: { ...(initialState.deletedAdmins || {}) },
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

  const wrap = (op, handler) => (params) => ({
    promise: async () => {
      calls.push({ op, params: JSON.parse(JSON.stringify(params)) })
      if (overrides[op]) {
        const res = await overrides[op](params, state)
        if (res !== undefined) return res
      }
      return handler(params)
    },
  })

  const ddbClient = {
    get: wrap('get', (params) => {
      let item
      if (params.TableName === setup.databaseTableName) {
        item = state.databases[params.Key['database-id']]
      } else if (params.TableName === setup.usersTableName) {
        item = state.users[`${params.Key['app-id']}::${params.Key['username']}`]
      } else if (params.TableName === setup.appsTableName) {
        item = state.apps[`${params.Key['admin-id']}::${params.Key['app-name']}`]
      } else if (params.TableName === setup.adminTableName) {
        item = state.admins[params.Key['email']]
      } else if (params.TableName === setup.userDatabaseTableName) {
        item = state.userDatabases[`${params.Key['user-id']}::${params.Key['database-name-hash']}`]
      } else if (params.TableName === setup.domainWhitelistTableName) {
        item = state.domainWhitelist[`${params.Key['app-id']}::${params.Key['domain']}`]
      }
      return item ? { Item: applyProjection(item, params.ProjectionExpression, params.ExpressionAttributeNames) } : {}
    }),

    query: wrap('query', (params) => {
      let items = []
      const vals = params.ExpressionAttributeValues || {}

      if (params.TableName === setup.transactionsTableName) {
        const dbId = vals[':dbId']
        const minSeqNo = vals[':seqNo']
        items = Object.values(state.transactions)
          .filter(tx => tx['database-id'] === dbId && (minSeqNo === undefined || tx['sequence-no'] > minSeqNo))
          .sort((a, b) => a['sequence-no'] - b['sequence-no'])
      } else if (params.TableName === setup.userDatabaseTableName) {
        if (params.IndexName === setup.userDatabaseIdIndex) {
          const dbId = vals[':dbId'] || vals[':databaseId']
          items = Object.values(state.userDatabases).filter(ud => ud['database-id'] === dbId)
          if (vals[':userId'] !== undefined) {
            items = items.filter(ud => ud['user-id'] === vals[':userId'])
          }
        } else {
          items = Object.values(state.userDatabases).filter(ud => ud['user-id'] === vals[':userId'])
        }
      } else if (params.TableName === setup.usersTableName) {
        if (params.IndexName === setup.userIdIndex) {
          items = Object.values(state.users).filter(u => u['user-id'] === vals[':userId'])
        } else if (params.IndexName === setup.appIdIndex) {
          items = Object.values(state.users).filter(u => u['app-id'] === vals[':appId'])
        }
      } else if (params.TableName === setup.appsTableName) {
        if (params.IndexName === setup.appIdIndex) {
          items = Object.values(state.apps).filter(a => a['app-id'] === vals[':appId'])
        } else {
          items = Object.values(state.apps).filter(a => a['admin-id'] === vals[':adminId'])
        }
      } else if (params.TableName === setup.adminTableName) {
        items = Object.values(state.admins).filter(a => a['admin-id'] === vals[':adminId'])
      } else if (params.TableName === setup.domainWhitelistTableName) {
        items = Object.values(state.domainWhitelist).filter(d => d['app-id'] === vals[':appId'])
      } else if (params.TableName === setup.adminAccessTokensTableName) {
        items = Object.values(state.accessTokens).filter(t => t['admin-id'] === vals[':adminId'])
      }

      if (params.Limit) {
        items = items.slice(0, Number(params.Limit))
      }

      if (params.Select === 'COUNT') {
        return { Count: items.length, ScannedCount: items.length }
      }

      return {
        Items: items.map(it => applyProjection(it, params.ProjectionExpression, params.ExpressionAttributeNames)),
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
      if (params.TableName === setup.transactionsTableName) {
        const key = `${params.Item['database-id']}::${params.Item['sequence-no']}`
        if (params.ConditionExpression && state.transactions[key]) {
          const err = new Error('ConditionalCheckFailedException')
          err.name = 'ConditionalCheckFailedException'
          throw err
        }
        state.transactions[key] = { ...params.Item }
      } else if (params.TableName === setup.appsTableName) {
        state.apps[`${params.Item['admin-id']}::${params.Item['app-name']}`] = { ...params.Item }
      } else if (params.TableName === setup.domainWhitelistTableName) {
        state.domainWhitelist[`${params.Item['app-id']}::${params.Item.domain}`] = { ...params.Item }
      } else if (params.TableName === setup.usersTableName) {
        state.users[`${params.Item['app-id']}::${params.Item.username}`] = { ...params.Item }
      } else if (params.TableName === setup.deletedAppsTableName) {
        state.deletedApps[params.Item['app-id']] = { ...params.Item }
      } else if (params.TableName === setup.deletedAdminsTableName) {
        state.deletedAdmins[params.Item['admin-id']] = { ...params.Item }
      }
      return {}
    }),

    update: wrap('update', (params) => {
      const names = params.ExpressionAttributeNames || {}
      const vals = params.ExpressionAttributeValues || {}

      const applySimpleUpdate = (item) => {
        const expr = params.UpdateExpression || ''
        // Handle ADD #nextSeqNumber :num
        if (/^add\s+/i.test(expr.trim())) {
          const m = expr.trim().match(/^add\s+(#\w+|\w+)\s+(:\w+)/i)
          if (m) {
            const attr = names[m[1]] || m[1]
            item[attr] = (item[attr] || 0) + vals[m[2]]
          }
          return
        }

        const removeIdx = expr.search(/\bREMOVE\b/i)
        const setPart = removeIdx >= 0 ? expr.slice(0, removeIdx) : expr
        const removePart = removeIdx >= 0 ? expr.slice(removeIdx + 6) : ''

        const setMatch = setPart.match(/\bSET\b([\s\S]*)/i)
        if (setMatch) {
          const assignments = setMatch[1].split(',').map(s => s.trim()).filter(Boolean)
          for (let i = 0; i < assignments.length; i++) {
            const parts = assignments[i].split('=').map(s => s.trim())
            if (parts.length === 2) {
              const attr = names[parts[0]] || parts[0]
              item[attr] = vals[parts[1]]
            }
          }
        }

        if (removePart) {
          const attrs = removePart.split(',').map(s => s.trim()).filter(Boolean)
          for (let i = 0; i < attrs.length; i++) {
            const attr = names[attrs[i]] || attrs[i]
            delete item[attr]
          }
        }
      }

      if (params.TableName === setup.databaseTableName) {
        const id = params.Key['database-id']
        if (params.ConditionExpression && params.ConditionExpression.includes('attribute_exists(#dbId)') && !state.databases[id]) {
          const err = new Error('ConditionalCheckFailedException')
          err.name = 'ConditionalCheckFailedException'
          throw err
        }
        if (params.ConditionExpression && params.ConditionExpression.includes('#bundleSeqNo < :bundleSeqNo')) {
          const existing = state.databases[id]
          if (existing && existing['bundle-seq-no'] !== undefined && existing['bundle-seq-no'] >= vals[':bundleSeqNo']) {
            const err = new Error('ConditionalCheckFailedException')
            err.name = 'ConditionalCheckFailedException'
            throw err
          }
        }
        if (!state.databases[id]) state.databases[id] = { 'database-id': id }
        applySimpleUpdate(state.databases[id])
        return { Attributes: { ...state.databases[id] } }
      }

      if (params.TableName === setup.appsTableName) {
        const k = `${params.Key['admin-id']}::${params.Key['app-name']}`
        const item = state.apps[k]
        if (!item) {
          const err = new Error('ConditionalCheckFailedException')
          err.name = 'ConditionalCheckFailedException'
          throw err
        }
        applySimpleUpdate(item)
        return params.ReturnValues === 'ALL_NEW' ? { Attributes: { ...item } } : {}
      }

      if (params.TableName === setup.adminTableName) {
        const item = state.admins[params.Key.email]
        if (!item) {
          const err = new Error('ConditionalCheckFailedException')
          err.name = 'ConditionalCheckFailedException'
          throw err
        }
        applySimpleUpdate(item)
        return params.ReturnValues === 'ALL_NEW' ? { Attributes: { ...item } } : {}
      }

      if (params.TableName === setup.usersTableName) {
        const k = `${params.Key['app-id']}::${params.Key.username}`
        const item = state.users[k]
        if (!item) {
          const err = new Error('ConditionalCheckFailedException')
          err.name = 'ConditionalCheckFailedException'
          throw err
        }
        applySimpleUpdate(item)
        return { Attributes: { ...item } }
      }

      return {}
    }),

    delete: wrap('delete', (params) => {
      if (params.TableName === setup.domainWhitelistTableName) {
        delete state.domainWhitelist[`${params.Key['app-id']}::${params.Key.domain}`]
      } else if (params.TableName === setup.appsTableName) {
        delete state.apps[`${params.Key['admin-id']}::${params.Key['app-name']}`]
      } else if (params.TableName === setup.adminTableName) {
        delete state.admins[params.Key.email]
      } else if (params.TableName === setup.deletedAppsTableName) {
        delete state.deletedApps[params.Key['app-id']]
      } else if (params.TableName === setup.deletedAdminsTableName) {
        delete state.deletedAdmins[params.Key['admin-id']]
      } else if (params.TableName === setup.usersTableName) {
        delete state.users[`${params.Key['app-id']}::${params.Key.username}`]
      } else if (params.TableName === setup.deletedUsersTableName) {
        delete state.deletedUsers[params.Key['user-id']]
      } else if (params.TableName === setup.databaseTableName) {
        delete state.databases[params.Key['database-id']]
      } else if (params.TableName === setup.userDatabaseTableName) {
        delete state.userDatabases[`${params.Key['user-id']}::${params.Key['database-name-hash']}`]
      }
      return {}
    }),

    transactWrite: wrap('transactWrite', (params) => {
      const items = params.TransactItems || []
      for (let i = 0; i < items.length; i++) {
        const ti = items[i]
        if (ti.Put) {
          const p = ti.Put
          if (p.TableName === setup.adminTableName) state.admins[p.Item.email] = { ...p.Item }
          else if (p.TableName === setup.appsTableName) state.apps[`${p.Item['admin-id']}::${p.Item['app-name']}`] = { ...p.Item }
          else if (p.TableName === setup.deletedAppsTableName) state.deletedApps[p.Item['app-id']] = { ...p.Item }
          else if (p.TableName === setup.deletedAdminsTableName) state.deletedAdmins[p.Item['admin-id']] = { ...p.Item }
        }
        if (ti.Delete) {
          const d = ti.Delete
          if (d.TableName === setup.adminTableName) delete state.admins[d.Key.email]
          else if (d.TableName === setup.appsTableName) delete state.apps[`${d.Key['admin-id']}::${d.Key['app-name']}`]
        }
      }
      return {}
    }),
  }

  return { ddbClient, state, calls, overrides }
}

function createMockS3(initialBuckets = {}) {
  const buckets = {
    'test-db-states-bucket': { ...(initialBuckets['test-db-states-bucket'] || {}) },
    'test-files-bucket': { ...(initialBuckets['test-files-bucket'] || {}) },
  }
  const calls = []
  const overrides = {}

  const wrap = (op, handler) => (params) => ({
    promise: async () => {
      calls.push({ op, Bucket: params.Bucket, Key: params.Key, Prefix: params.Prefix, Delete: params.Delete })
      if (overrides[op]) {
        const res = await overrides[op](params, buckets)
        if (res !== undefined) return res
      }
      return handler(params)
    },
  })

  const s3Client = {
    upload: wrap('upload', (params) => {
      if (!buckets[params.Bucket]) buckets[params.Bucket] = {}
      const body = Buffer.isBuffer(params.Body)
        ? Buffer.from(params.Body)
        : Buffer.from(params.Body !== undefined ? String(params.Body) : '', 'utf8')
      buckets[params.Bucket][params.Key] = {
        Body: body,
        Size: body.length,
        LastModified: new Date(),
      }
      return {}
    }),
    getObject: wrap('getObject', (params) => {
      const b = buckets[params.Bucket] || {}
      const entry = b[params.Key]
      if (!entry) {
        const err = new Error(`NoSuchKey: ${params.Key}`)
        err.code = 'NoSuchKey'
        throw err
      }
      return { Body: Buffer.from(entry.Body) }
    }),
    listObjectsV2: wrap('listObjectsV2', (params) => {
      const b = buckets[params.Bucket] || {}
      const prefix = params.Prefix || ''
      const Contents = Object.keys(b)
        .filter(k => k.indexOf(prefix) === 0)
        .map(k => ({
          Key: k,
          Size: b[k].Size !== undefined ? b[k].Size : b[k].Body.length,
          LastModified: b[k].LastModified || new Date(),
        }))
      return { KeyCount: Contents.length, Contents, IsTruncated: false }
    }),
    deleteObjects: wrap('deleteObjects', (params) => {
      const b = buckets[params.Bucket] || {}
      const objs = (params.Delete && params.Delete.Objects) || []
      for (let i = 0; i < objs.length; i++) {
        delete b[objs[i].Key]
      }
      return { Deleted: objs }
    }),
  }

  return { s3Client, buckets, calls, overrides }
}

const origDdbClient = connection.ddbClient
const origS3 = setup.s3
const origStripeGetClient = stripe.getClient

function resetGlobals(mockDdb, mockS3) {
  delete process.env.USERBASE_DISABLE_CACHE
  delete process.env.USERBASE_CACHE_TTL_MS
  delete process.env.USERBASE_DISK_CACHE_DIR
  delete process.env.USERBASE_DISK_CACHE_MAX_BYTES
  delete process.env.USERBASE_DISABLE_DISK_CACHE
  delete process.env.USERBASE_DISABLE_SKIP_REDUNDANT_PUSH
  delete process.env.USERBASE_DISABLE_BUNDLE_CLEANUP
  delete process.env.USERBASE_BUNDLE_CLEANUP_DRY_RUN
  delete process.env.USERBASE_BUNDLE_CLEANUP_GRACE_MS
  delete process.env.USERBASE_METER_INTERVAL_MS
  delete process.env.USERBASE_METER_MAX_BATCH_SIZE
  delete process.env.USERBASE_DISABLE_PEER_DISCOVERY

  cache.clearAll()
  diskCache.resetState()
  connections.sockets = {}
  connections.uniqueClients = {}
  if (connections.highestKnownSeqNo) connections.highestKnownSeqNo.clear()
  peers.ipAddresses = []

  connection.ddbClient = mockDdb ? () => mockDdb.ddbClient : origDdbClient
  setup.s3 = mockS3 ? () => mockS3.s3Client : origS3
  setup.getDbStatesBucketName = () => 'test-db-states-bucket'
  setup.getFilesBucketName = () => 'test-files-bucket'
  stripe.getClient = origStripeGetClient
}

const tests = []
const test = (name, fn) => tests.push({ name, fn })

// ============================================================================
// ITEM 1: Nightly meter.js optimizations
// ============================================================================
test('Item 1: meterDatabase runs full metering when size or last-metered seq numbers are missing, and updates safely without clobbering', async () => {
  const mockDdb = createMockDdb({
    databases: {
      'db-1': {
        'database-id': 'db-1',
        'owner-id': 'u-1',
        'database-name': 'enc-name',
        'next-seq-number': 5,
        'bundle-seq-no': 3,
        'last-bundle-cleanup-seq-no': 3,
      },
    },
    transactions: {
      'db-1::1': { 'database-id': 'db-1', 'sequence-no': 1, record: 'aaaa' },
      'db-1::2': { 'database-id': 'db-1', 'sequence-no': 2, record: 'bbbb' },
    },
  })
  const mockS3 = createMockS3({
    'test-db-states-bucket': {
      'db-1/3/b1/0': { Body: Buffer.alloc(100), Size: 100, LastModified: new Date() },
    },
    'test-files-bucket': {
      'db-1/f1/0': { Body: Buffer.alloc(250), Size: 250, LastModified: new Date() },
    },
  })
  resetGlobals(mockDdb, mockS3)

  const userDb = { 'user-id': 'u-1', 'database-id': 'db-1', 'database-name-hash': 'h-1' }
  const total1 = await meter.meterDatabase('nightly-1', userDb)
  assert(total1 > 350, 'Total size should include transactions + dbStates + files + DDB item sizes')

  const dbAfter = mockDdb.state.databases['db-1']
  assert.strictEqual(dbAfter['owner-id'], 'u-1', 'Must not clobber existing owner-id')
  assert.strictEqual(dbAfter['database-name'], 'enc-name', 'Must not clobber existing database-name')
  assert.strictEqual(dbAfter['last-metered-seq-no'], 5)
  assert.strictEqual(dbAfter['last-metered-bundle-seq-no'], 3)
  assert.strictEqual(dbAfter['db-states-size'], 100)
  assert.strictEqual(dbAfter['files-size'], 250)

  const updateCall = mockDdb.calls.find(c => c.op === 'update' && c.params.TableName === setup.databaseTableName)
  assert(updateCall.params.ConditionExpression.includes('attribute_exists(#dbId)'), 'Must guard UpdateItem with attribute_exists')

  // Second run with unchanged next-seq-number & bundle-seq-no:
  // skips meterTransactions and db-states S3 LIST, still checks files S3 LIST
  mockDdb.calls.length = 0
  mockS3.calls.length = 0
  const total2 = await meter.meterDatabase('nightly-2', userDb)
  assert(total2 > 0)

  const txQueries = mockDdb.calls.filter(c => c.op === 'query' && c.params.TableName === setup.transactionsTableName)
  const dbStatesLists = mockS3.calls.filter(c => c.op === 'listObjectsV2' && c.Bucket === 'test-db-states-bucket')
  const filesLists = mockS3.calls.filter(c => c.op === 'listObjectsV2' && c.Bucket === 'test-files-bucket')
  assert.strictEqual(txQueries.length, 0, 'Must skip meterTransactions when next-seq-number is unchanged')
  assert.strictEqual(dbStatesLists.length, 0, 'Must skip database-states S3 list when bundle-seq-no & next-seq-number unchanged')
  assert.strictEqual(filesLists.length, 1, 'Must still meter files S3 prefix because uncompleted uploadFileChunk can add objects')
})

test('Item 1: meterDatabase re-meters when next-seq-number or bundle-seq-no changes, or when files bucket grows', async () => {
  const mockDdb = createMockDdb({
    databases: {
      'db-1': {
        'database-id': 'db-1',
        'owner-id': 'u-1',
        'next-seq-number': 5,
        'bundle-seq-no': 3,
        'last-bundle-cleanup-seq-no': 3,
        'last-metered-seq-no': 5,
        'last-metered-bundle-seq-no': 3,
        size: 500,
        'transaction-log-size': 100,
        'db-states-size': 200,
        'files-size': 50,
      },
    },
    transactions: {
      'db-1::1': { 'database-id': 'db-1', 'sequence-no': 1, record: 'payload' },
    },
  })
  const mockS3 = createMockS3({
    'test-db-states-bucket': {
      'db-1/3/b1/0': { Body: Buffer.alloc(200), Size: 200, LastModified: new Date() },
    },
    'test-files-bucket': {
      'db-1/f1/0': { Body: Buffer.alloc(500), Size: 500, LastModified: new Date() },
    },
  })
  resetGlobals(mockDdb, mockS3)
  const userDb = { 'user-id': 'u-1', 'database-id': 'db-1', 'database-name-hash': 'h-1' }

  // 1. Files grew from 50 -> 500 without seqNo change: still caught and persisted
  await meter.meterDatabase('nightly-files', userDb)
  assert.strictEqual(mockDdb.state.databases['db-1']['files-size'], 500)

  // 2. Advance bundle-seq-no only (3 -> 4): re-meters dbStates, skips transactions
  mockDdb.state.databases['db-1']['bundle-seq-no'] = 4
  mockDdb.state.databases['db-1']['last-bundle-cleanup-seq-no'] = 4
  mockS3.buckets['test-db-states-bucket']['db-1/4/b2/0'] = { Body: Buffer.alloc(300), Size: 300, LastModified: new Date() }
  mockDdb.calls.length = 0
  mockS3.calls.length = 0
  await meter.meterDatabase('nightly-bundle', userDb)
  assert.strictEqual(mockDdb.calls.filter(c => c.op === 'query' && c.params.TableName === setup.transactionsTableName).length, 0)
  assert.strictEqual(mockS3.calls.filter(c => c.op === 'listObjectsV2' && c.Bucket === 'test-db-states-bucket').length, 1)
  assert.strictEqual(mockDdb.state.databases['db-1']['last-metered-bundle-seq-no'], 4)
  assert.strictEqual(mockDdb.state.databases['db-1']['db-states-size'], 500)

  // 3. Advance next-seq-number (5 -> 6): re-meters transactions + dbStates + files
  mockDdb.state.databases['db-1']['next-seq-number'] = 6
  mockDdb.calls.length = 0
  mockS3.calls.length = 0
  await meter.meterDatabase('nightly-tx', userDb)
  assert.strictEqual(mockDdb.calls.filter(c => c.op === 'query' && c.params.TableName === setup.transactionsTableName).length, 1)
  assert.strictEqual(mockDdb.state.databases['db-1']['last-metered-seq-no'], 6)
})

test('Item 1: meterApp meters full user item accurately (no projection undercount) and honors configurable interval & batch size env vars', async () => {
  const fullUser = {
    'user-id': 'u-1',
    username: 'alice',
    'app-id': 'app-1',
    'password-hash': 'x'.repeat(200),
    'public-key': 'p'.repeat(400),
    'protected-private-key': 'k'.repeat(600),
    'ecdsa-private-key': 'secret-huge-blob-' + 'z'.repeat(800),
    email: 'alice@example.com',
    profile: { bio: 'Full profile payload that must be counted in user size' },
    size: 0,
  }
  const mockDdb = createMockDdb({
    users: {
      'app-1::alice': { ...fullUser },
    },
    apps: {
      'adm-1::my-app': {
        'admin-id': 'adm-1',
        'app-name': 'my-app',
        'app-id': 'app-1',
      },
    },
  })
  const mockS3 = createMockS3()
  resetGlobals(mockDdb, mockS3)

  // Defaults: 7 days, batch size 10
  assert.strictEqual(meter.getTimeSinceLastMeterMs(), 7 * 24 * 60 * 60 * 1000)
  assert.strictEqual(meter.getMaxBatchSize(), 10)

  process.env.USERBASE_METER_INTERVAL_MS = '3600000'
  process.env.USERBASE_METER_MAX_BATCH_SIZE = '25'
  assert.strictEqual(meter.getTimeSinceLastMeterMs(), 3600000)
  assert.strictEqual(meter.getMaxBatchSize(), 25)

  // Warm app cache to verify invalidation after meterApp stores size
  await appController.getAppByAppId('app-1')
  assert.notStrictEqual(cache.appById.get('app-1'), undefined)

  await meter.meterApp('nightly-app', mockDdb.state.apps['adm-1::my-app'])

  const userQuery = mockDdb.calls.find(c => c.op === 'query' && c.params.TableName === setup.usersTableName)
  assert(userQuery, 'Expected meterApp to query users table')
  assert.strictEqual(userQuery.params.ProjectionExpression, undefined, 'meterApp must fetch full user items so estimateSizeOfDdbItem does not undercount')
  const expectedFullUserSize = estimateSizeOfDdbItem(fullUser)
  const projectedOnlySize = estimateSizeOfDdbItem({
    'user-id': fullUser['user-id'],
    username: fullUser.username,
    'app-id': fullUser['app-id'],
    size: fullUser.size,
  })
  assert(expectedFullUserSize > projectedOnlySize + 1500, 'Full user record must be substantially larger than 6 projected fields')
  assert.strictEqual(
    mockDdb.state.users['app-1::alice'].size,
    expectedFullUserSize,
    'Stored user size must include all full user item attributes (no undercounting)'
  )
  assert.strictEqual(cache.appById.get('app-1'), undefined, 'meterApp must invalidate appById cache after storeSize')
})

// ============================================================================
// ITEM 2: Local NVMe Disk Cache + pushBundleChunks socket guard & error handling
// ============================================================================
test('Item 2: diskCache atomic writes, path-traversal rejection, LRU eviction, restart persistence, and kill switch', async () => {
  const tmpDir = makeTempDir('ub-diskcache-')
  try {
    resetGlobals()
    // Disabled when USERBASE_DISK_CACHE_DIR is unset
    assert.strictEqual(diskCache.isDisabled(), true)
    assert.strictEqual(await diskCache.put(diskCache.NAMESPACES.DB_STATES, 'db-1/1/b1/0', Buffer.from('ab')), false)
    assert.strictEqual(await diskCache.get(diskCache.NAMESPACES.DB_STATES, 'db-1/1/b1/0'), null)

    process.env.USERBASE_DISK_CACHE_DIR = tmpDir
    process.env.USERBASE_DISK_CACHE_MAX_BYTES = '25'
    diskCache.resetState()
    assert.strictEqual(diskCache.isDisabled(), false)

    // Path traversal & invalid key rejection
    const badKeys = [
      '../etc/passwd',
      'db-1/../../secret',
      'db-1\\evil',
      '/leading/slash',
      'trailing/slash/',
      'db-1/.hidden/0',
      'db-1/bad\0null/0',
      'db-1/space key/0',
      '',
    ]
    for (let i = 0; i < badKeys.length; i++) {
      assert.throws(() => diskCache.resolveCachePath(diskCache.NAMESPACES.DB_STATES, badKeys[i]), `Should reject bad key: ${badKeys[i]}`)
      assert.strictEqual(await diskCache.put(diskCache.NAMESPACES.DB_STATES, badKeys[i], Buffer.from('xx')), false)
      assert.strictEqual(await diskCache.get(diskCache.NAMESPACES.DB_STATES, badKeys[i]), null)
    }
    assert.throws(() => diskCache.resolveCachePath('invalid-ns', 'db-1/1/b1/0'))

    // Atomic write & LRU eviction (budget = 25 bytes, each entry = 10 bytes)
    const bufA = Buffer.from('0123456789')
    const bufB = Buffer.from('abcdefghij')
    const bufC = Buffer.from('klmnopqrst')
    assert.strictEqual(await diskCache.put(diskCache.NAMESPACES.DB_STATES, 'db-1/1/b1/0', bufA), true)
    assert.strictEqual(await diskCache.put(diskCache.NAMESPACES.DB_STATES, 'db-1/1/b1/1', bufB), true)

    // Promote A so B becomes LRU
    const gotA = await diskCache.get(diskCache.NAMESPACES.DB_STATES, 'db-1/1/b1/0')
    assert.deepStrictEqual(gotA, bufA)

    // Writing C pushes total to 30 > 25 -> B must be evicted, A and C remain
    assert.strictEqual(await diskCache.put(diskCache.NAMESPACES.DB_STATES, 'db-1/1/b1/2', bufC), true)
    assert.strictEqual(await diskCache.get(diskCache.NAMESPACES.DB_STATES, 'db-1/1/b1/1'), null, 'LRU entry B should be evicted')
    assert.deepStrictEqual(await diskCache.get(diskCache.NAMESPACES.DB_STATES, 'db-1/1/b1/0'), bufA)
    assert.deepStrictEqual(await diskCache.get(diskCache.NAMESPACES.DB_STATES, 'db-1/1/b1/2'), bufC)

    // Verify no leftover .tmp- files exist anywhere under tmpDir
    const findTmpFiles = (dir) => {
      const out = []
      const names = fs.readdirSync(dir)
      for (let i = 0; i < names.length; i++) {
        const full = path.join(dir, names[i])
        if (fs.lstatSync(full).isDirectory()) out.push(...findTmpFiles(full))
        else if (names[i].includes('.tmp-')) out.push(full)
      }
      return out
    }
    assert.strictEqual(findTmpFiles(tmpDir).length, 0, 'No temp files should remain after atomic rename')

    // Simulate process restart: reset in-memory index and verify disk scan rebuilds totalBytes & serves A
    diskCache.resetState()
    assert.deepStrictEqual(await diskCache.get(diskCache.NAMESPACES.DB_STATES, 'db-1/1/b1/0'), bufA)
    assert.strictEqual(diskCache.getStats().totalBytes, 20)

    // Kill switch disables reads & writes immediately
    process.env.USERBASE_DISABLE_DISK_CACHE = '1'
    assert.strictEqual(await diskCache.get(diskCache.NAMESPACES.DB_STATES, 'db-1/1/b1/0'), null)
    assert.strictEqual(await diskCache.put(diskCache.NAMESPACES.DB_STATES, 'db-1/1/b1/3', bufA), false)
  } finally {
    rmDirRecursiveSync(tmpDir)
  }
})

test('Item 2: S3 remains source of truth on upload failure, write-through on success, and fail-open on corrupt disk cache', async () => {
  const tmpDir = makeTempDir('ub-s3cache-')
  try {
    const mockDdb = createMockDdb({
      databases: {
        'db-1': { 'database-id': 'db-1', 'owner-id': 'u-1', 'bundle-seq-no': 1 },
      },
    })
    const mockS3 = createMockS3()
    resetGlobals(mockDdb, mockS3)
    process.env.USERBASE_DISK_CACHE_DIR = tmpDir
    diskCache.resetState()

    // Register socket & cache bundle token
    const mockSocket = { send: () => {}, close: () => {}, readyState: WebSocket.OPEN }
    const conn = connections.register('u-1', mockSocket, 'client-1', 'adm-1', 'app-1', '2.8.0')
    connections.cacheToken('u-1', 'db-12b-new')

    // 1. If S3 upload fails, uploadBundleChunk MUST fail and MUST NOT write to disk cache
    mockS3.overrides.upload = () => { throw new Error('S3Unavailable') }
    const failStream = new PassThrough()
    failStream.end(Buffer.from('abcd'))
    failStream.query = { userId: 'u-1', databaseId: 'db-1', bundleId: 'b-new', chunkNumber: '0', seqNo: '2' }
    failStream.headers = { 'content-length': '4' }
    let failStatus
    const failRes = { status: (s) => { failStatus = s; return failRes }, send: () => failRes }
    await dbController.uploadBundleChunk(failStream, failRes)
    assert.strictEqual(failStatus, 500)
    assert.strictEqual(await diskCache.get(diskCache.NAMESPACES.DB_STATES, 'db-1/2/b-new/0'), null, 'Must NOT cache on S3 failure')

    // 2. When S3 upload succeeds, write-through caches chunk -> getBundleChunk hits disk with 0 S3 getObject calls
    delete mockS3.overrides.upload
    const chunkBuf = Buffer.from(new Uint16Array(stringToArrayBuffer('hello-bundle')).buffer)
    const okStream = new PassThrough()
    okStream.end(chunkBuf)
    okStream.query = { userId: 'u-1', databaseId: 'db-1', bundleId: 'b-new', chunkNumber: '0', seqNo: '2' }
    okStream.headers = { 'content-length': String(chunkBuf.length) }
    let okStatus
    const okRes = { status: (s) => { okStatus = s; return okRes }, send: () => okRes }
    await dbController.uploadBundleChunk(okStream, okRes)
    assert.strictEqual(okStatus, 200)

    mockS3.calls.length = 0
    const gotChunk = await dbController.getBundleChunk('db-1', 2, 'b-new', 0)
    assert.strictEqual(gotChunk, 'hello-bundle')
    assert.strictEqual(mockS3.calls.filter(c => c.op === 'getObject').length, 0, 'Warm getBundleChunk must serve from NVMe disk cache')

    // 3. Corrupt cached bundle chunk (odd byte length) -> automatically unlinked & transparently falls back to S3
    const cachedPath = diskCache.resolveCachePath(diskCache.NAMESPACES.DB_STATES, 'db-1/2/b-new/0')
    fs.writeFileSync(cachedPath, Buffer.from([1, 2, 3])) // odd byteLength = corrupt Uint16 buffer
    const recoveredChunk = await dbController.getBundleChunk('db-1', 2, 'b-new', 0)
    assert.strictEqual(recoveredChunk, 'hello-bundle')
    assert.strictEqual(mockS3.calls.filter(c => c.op === 'getObject').length, 1, 'Corrupt cache entry must transparently fall back to S3')

    // 4. File chunk write-through & corrupt file chunk (<60 bytes) fail-open recovery
    conn.openDatabase('db-1', 'h-1', 1, 'b-old', 1, 'ek', undefined, true, 'u-1', false)
    connections.cacheToken('u-1', 'file-1')
    const key60 = 'k'.repeat(60)
    const uploadFileRes = await dbController.uploadFileChunk({}, 'u-1', conn.id, 'db-1', key60, 'file-body-odd', 0, 'file-1')
    assert.strictEqual(uploadFileRes.status, 200)

    mockS3.calls.length = 0
    const getFileRes1 = await dbController.getChunk({}, 'u-1', conn.id, 'db-1', 'file-1', 0)
    assert.strictEqual(getFileRes1.status, 200)
    assert.strictEqual(getFileRes1.data.chunkEncryptionKey, key60)
    assert.strictEqual(getFileRes1.data.chunk, 'file-body-odd')
    assert.strictEqual(mockS3.calls.filter(c => c.op === 'getObject').length, 0, 'Warm getChunk must serve from disk cache')

    // Corrupt cached file chunk (<60 bytes)
    const fileCachedPath = diskCache.resolveCachePath(diskCache.NAMESPACES.FILES, 'db-1/file-1/0')
    fs.writeFileSync(fileCachedPath, Buffer.from('tiny'))
    const getFileRes2 = await dbController.getChunk({}, 'u-1', conn.id, 'db-1', 'file-1', 0)
    assert.strictEqual(getFileRes2.status, 200)
    assert.strictEqual(getFileRes2.data.chunk, 'file-body-odd')
    assert.strictEqual(mockS3.calls.filter(c => c.op === 'getObject').length, 1, 'Corrupt file chunk must fall back to S3')

    // 5. Fail-open on ENOSPC / disk write failure: uploadBundleChunk still returns 200 and cleans up temp file
    const origWriteFile = fs.promises.writeFile
    fs.promises.writeFile = async () => {
      const err = new Error('No space left on device')
      err.code = 'ENOSPC'
      throw err
    }
    try {
      const enospcStream = new PassThrough()
      enospcStream.end(chunkBuf)
      enospcStream.query = { userId: 'u-1', databaseId: 'db-1', bundleId: 'b-new', chunkNumber: '1', seqNo: '2' }
      enospcStream.headers = { 'content-length': String(chunkBuf.length) }
      let enospcStatus
      const enospcRes = { status: (s) => { enospcStatus = s; return enospcRes }, send: () => enospcRes }
      await dbController.uploadBundleChunk(enospcStream, enospcRes)
      assert.strictEqual(enospcStatus, 200, 'Disk cache ENOSPC must NOT fail uploadBundleChunk when S3 succeeded')
    } finally {
      fs.promises.writeFile = origWriteFile
    }
  } finally {
    rmDirRecursiveSync(tmpDir)
  }
})

test('Item 2: pushBundleChunks stops fetching from S3 when socket closes and handles errors without unhandled rejection', async () => {
  const mockDdb = createMockDdb()
  const mockS3 = createMockS3()
  resetGlobals(mockDdb, mockS3)

  const sentMessages = []
  const socket = {
    readyState: WebSocket.OPEN,
    send: (msg) => {
      sentMessages.push(JSON.parse(msg))
      // Close socket after receiving the first batch (10 chunks)
      if (sentMessages.length === 10) {
        socket.readyState = WebSocket.CLOSED
      }
    },
    close: () => { socket.readyState = WebSocket.CLOSED },
  }

  // Populate 25 chunks in S3 (3 batches: 10 + 10 + 5)
  const sampleBuf = Buffer.from(new Uint16Array(stringToArrayBuffer('chunkdata')).buffer)
  for (let i = 0; i < 25; i++) {
    mockS3.buckets['test-db-states-bucket'][`db-1/5/b5/${i}`] = { Body: sampleBuf, Size: sampleBuf.length, LastModified: new Date() }
  }

  const conn = connections.register('u-1', socket, 'client-bundle', 'adm-1', 'app-1', '2.8.0')
  conn.openDatabase('db-1', 'h-1', 5, 'b5', 25, 'ek', undefined, true, 'u-1', false)
  await conn.pushBundleChunks(conn.databases['db-1'], 'db-1', {})

  assert.strictEqual(sentMessages.length, 10, 'Must stop sending after socket closes')
  assert.strictEqual(mockS3.calls.filter(c => c.op === 'getObject').length, 10, 'Must NOT fetch remaining 15 chunks from S3 after socket closes')

  // Verify errors in pushBundleChunks during conn.push do not produce unhandledRejection
  let unhandled = null
  const onUnhandled = (err) => { unhandled = err }
  process.once('unhandledRejection', onUnhandled)
  try {
    const socket2 = { readyState: WebSocket.OPEN, send: () => {}, close: () => {} }
    mockS3.overrides.getObject = () => { throw new Error('SimulatedS3Error') }
    const conn2 = connections.register('u-2', socket2, 'client-err', 'adm-1', 'app-1', '2.8.0')
    conn2.openDatabase('db-err', 'h-err', 5, 'b-err', 1, 'ek', undefined, true, 'u-2', false)
    await conn2.push('db-err', 'h-err', 'db-key')
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.strictEqual(unhandled, null, 'pushBundleChunks error must be caught and never cause unhandledRejection')
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
})

// ============================================================================
// ITEM 3: Skip Redundant Post-Write conn.push(dbId) DynamoDB Queries
// ============================================================================
test('Item 3: skips redundant conn.push(dbId) for contiguous writes in single-instance mode, respects kill switch, and handles gaps/out-of-order/rollbacks', async () => {
  const mockDdb = createMockDdb({
    transactions: {},
  })
  resetGlobals(mockDdb)
  process.env.USERBASE_DISABLE_PEER_DISCOVERY = '1'

  const sent1 = []
  const sent2 = []
  const sock1 = { readyState: WebSocket.OPEN, send: (m) => sent1.push(JSON.parse(m)), close: () => {} }
  const sock2 = { readyState: WebSocket.OPEN, send: (m) => sent2.push(JSON.parse(m)), close: () => {} }

  const conn1 = connections.register('u-1', sock1, 'c-1', 'adm-1', 'app-1', '2.8.0')
  const conn2 = connections.register('u-2', sock2, 'c-2', 'adm-1', 'app-1', '2.8.0')

  connections.openDatabase({ userId: 'u-1', connectionId: conn1.id, databaseId: 'db-1', dbNameHash: 'h-1', dbKey: 'k1', isOwner: true, ownerId: 'u-1', attribution: false })
  connections.openDatabase({ userId: 'u-2', connectionId: conn2.id, databaseId: 'db-1', dbNameHash: 'h-2', dbKey: 'k2', isOwner: false, ownerId: 'u-1', attribution: false })
  await new Promise(resolve => setTimeout(resolve, 20)) // let initial openDatabase push finish

  assert.strictEqual(conn1.databases['db-1'].init, true)
  assert.strictEqual(conn2.databases['db-1'].init, true)
  assert.strictEqual(conn1.databases['db-1'].lastSeqNo, 0)

  // 1. Contiguous writes: Insert (#1), Update (#2), Delete (#3), BatchTransaction (#4), UploadFile (#5) -> 0 DDB queries!
  mockDdb.calls.length = 0
  const writeCmds = ['Insert', 'Update', 'Delete', 'BatchTransaction', 'UploadFile']
  for (let i = 0; i < writeCmds.length; i++) {
    const seqNo = i + 1
    const tx = {
      'database-id': 'db-1',
      'sequence-no': seqNo,
      command: writeCmds[i],
      key: `item-${seqNo}`,
      record: `rec-${seqNo}`,
      'creation-date': new Date().toISOString(),
      'user-id': 'u-1',
    }
    mockDdb.state.transactions[`db-1::${seqNo}`] = tx
    connections.push(tx)
  }
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.strictEqual(mockDdb.calls.length, 0, 'Contiguous writes with no pending gap must issue 0 DDB queries')
  assert.strictEqual(conn1.databases['db-1'].lastSeqNo, 5)
  assert.strictEqual(conn2.databases['db-1'].lastSeqNo, 5)

  // 2. Out-of-order concurrent writes: #7 arrives BEFORE #6!
  const tx7 = { 'database-id': 'db-1', 'sequence-no': 7, command: 'Insert', key: 'k7', record: 'r7', 'creation-date': new Date().toISOString(), 'user-id': 'u-1' }
  mockDdb.state.transactions['db-1::7'] = tx7
  connections.push(tx7)
  await new Promise(resolve => setTimeout(resolve, 20))

  // Neither socket should have advanced to 7 yet, and BOTH must have hasPendingGap = true
  assert.strictEqual(conn1.databases['db-1'].lastSeqNo, 5)
  assert.strictEqual(conn1.databases['db-1'].hasPendingGap, true, 'Out-of-order #7 must mark hasPendingGap=true')
  assert.strictEqual(conn2.databases['db-1'].hasPendingGap, true)

  // Now #6 arrives (equals lastSeqNo + 1): because hasPendingGap === true, conn.push MUST run and deliver BOTH #6 AND #7!
  mockDdb.calls.length = 0
  const tx6 = { 'database-id': 'db-1', 'sequence-no': 6, command: 'Insert', key: 'k6', record: 'r6', 'creation-date': new Date().toISOString(), 'user-id': 'u-1' }
  mockDdb.state.transactions['db-1::6'] = tx6
  connections.push(tx6)
  await new Promise(resolve => setTimeout(resolve, 30))

  assert(mockDdb.calls.filter(c => c.op === 'query').length >= 2, 'Must run conn.push(dbId) for both sockets when hasPendingGap was true')
  assert.strictEqual(conn1.databases['db-1'].lastSeqNo, 7, 'Socket 1 must receive #7 immediately after #6 fills gap')
  assert.strictEqual(conn2.databases['db-1'].lastSeqNo, 7, 'Socket 2 must receive #7 immediately after #6 fills gap')
  assert.strictEqual(conn1.databases['db-1'].hasPendingGap, false, 'hasPendingGap must clear after clean gap-free scan')
  assert.strictEqual(conn2.databases['db-1'].hasPendingGap, false)

  // Verify next contiguous write (#8) skips DDB again!
  mockDdb.calls.length = 0
  const tx8 = { 'database-id': 'db-1', 'sequence-no': 8, command: 'Update', key: 'k8', record: 'r8', 'creation-date': new Date().toISOString(), 'user-id': 'u-1' }
  mockDdb.state.transactions['db-1::8'] = tx8
  connections.push(tx8)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.strictEqual(mockDdb.calls.length, 0, 'After gap resolves, contiguous write #8 must skip DDB again')
  assert.strictEqual(conn1.databases['db-1'].lastSeqNo, 8)

  // 3. 30-second rollback gap: #9 missing, #10 created 60s ago -> triggers Rollback(#9) and delivers #9 + #10
  const oldTimestamp = new Date(Date.now() - 60 * 1000).toISOString()
  const tx10 = { 'database-id': 'db-1', 'sequence-no': 10, command: 'Insert', key: 'k10', record: 'r10', 'creation-date': oldTimestamp, 'user-id': 'u-1' }
  mockDdb.state.transactions['db-1::10'] = tx10
  connections.push(tx10)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.strictEqual(conn1.databases['db-1'].lastSeqNo, 10, '30s rollback gap must roll back #9 and deliver #10')
  assert.strictEqual(mockDdb.state.transactions['db-1::9'].command, 'Rollback')
  assert.strictEqual(conn1.databases['db-1'].hasPendingGap, true, 'hasPendingGap stays true after rollback scan until a clean scan finishes')

  // Next write (#11) triggers clean scan and clears hasPendingGap
  const tx11 = { 'database-id': 'db-1', 'sequence-no': 11, command: 'Insert', key: 'k11', record: 'r11', 'creation-date': new Date().toISOString(), 'user-id': 'u-1' }
  mockDdb.state.transactions['db-1::11'] = tx11
  connections.push(tx11)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.strictEqual(conn1.databases['db-1'].lastSeqNo, 11)
  assert.strictEqual(conn1.databases['db-1'].hasPendingGap, false)

  // 4. Kill switch: USERBASE_DISABLE_SKIP_REDUNDANT_PUSH=1 restores unconditional conn.push(dbId)
  process.env.USERBASE_DISABLE_SKIP_REDUNDANT_PUSH = '1'
  mockDdb.calls.length = 0
  const tx12 = { 'database-id': 'db-1', 'sequence-no': 12, command: 'Insert', key: 'k12', record: 'r12', 'creation-date': new Date().toISOString(), 'user-id': 'u-1' }
  mockDdb.state.transactions['db-1::12'] = tx12
  connections.push(tx12)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.strictEqual(mockDdb.calls.filter(c => c.op === 'query').length, 2, 'Kill switch must restore unconditional conn.push(dbId) for all sockets')
  delete process.env.USERBASE_DISABLE_SKIP_REDUNDANT_PUSH

  // 5. Concurrent gap arriving while conn.push is in-flight must NOT have hasPendingGap wiped out (gapGeneration guard)
  conn1.databases['db-1'].hasPendingGap = true
  conn1.databases['db-1'].gapGeneration = 5
  let releaseQuery
  const queryGate = new Promise(resolve => { releaseQuery = resolve })
  let pausedOnce = false
  mockDdb.overrides.query = async () => {
    if (!pausedOnce) {
      pausedOnce = true
      await queryGate
    }
    return undefined
  }
  const inFlightPush = conn1.push('db-1')
  // While first conn1.push is suspended in DDB query, an out-of-order tx #15 arrives!
  const tx15 = { 'database-id': 'db-1', 'sequence-no': 15, command: 'Insert', key: 'k15', record: 'r15', 'creation-date': new Date().toISOString(), 'user-id': 'u-1' }
  mockDdb.state.transactions['db-1::15'] = tx15
  connections.push(tx15)
  releaseQuery()
  await inFlightPush
  assert.strictEqual(conn1.databases['db-1'].hasPendingGap, true, 'Concurrent out-of-order gap during in-flight push must keep hasPendingGap=true')
})

test('Item 3 regression: never misses committed seq 3 when seq 2 notification arrives while seq 3 notification is delayed or dropped', async () => {
  // Scenario A: Single-instance mode (USERBASE_DISABLE_PEER_DISCOVERY=1), client at seq 1.
  // Concurrent dbController.insert commits seq 3 in DynamoDB and pauses on await userPromise
  // BEFORE connections.push(tx3) runs. Then seq 2 notification arrives. Client MUST receive [1, 2, 3].
  const mockDdbA = createMockDdb({
    databases: {
      'db-1': { 'database-id': 'db-1', 'owner-id': 'u-1', 'next-seq-number': 2 },
    },
    userDatabases: {
      'u-1::db-1': { 'user-id': 'u-1', 'database-id': 'db-1', 'read-only': false },
    },
    users: {
      'app-1::alice': { 'user-id': 'u-1', username: 'alice', 'app-id': 'app-1' },
    },
    transactions: {
      'db-1::1': { 'database-id': 'db-1', 'sequence-no': 1, command: 'Insert', key: 'k1', record: 'r1', 'creation-date': new Date().toISOString(), 'user-id': 'u-1' },
    },
  })
  resetGlobals(mockDdbA)
  process.env.USERBASE_DISABLE_PEER_DISCOVERY = '1'

  const deliveredSeqsA = []
  const sockA = {
    readyState: WebSocket.OPEN,
    send: (m) => {
      const msg = JSON.parse(m)
      if (msg.route === 'ApplyTransactions' && Array.isArray(msg.transactionLog)) {
        for (let i = 0; i < msg.transactionLog.length; i++) {
          deliveredSeqsA.push(msg.transactionLog[i].seqNo)
        }
      }
    },
    close: () => {},
  }
  const connA = connections.register('u-1', sockA, 'c-reg-a', 'adm-1', 'app-1', '2.8.0')
  connections.openDatabase({ userId: 'u-1', connectionId: connA.id, databaseId: 'db-1', dbNameHash: 'h-1', dbKey: 'k1', isOwner: true, ownerId: 'u-1', attribution: false })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepStrictEqual(deliveredSeqsA, [1])

  // Gate userPromise lookup inside putTransaction so seq 3 commits to DDB before calling connections.push(tx3)
  let releaseUserQuery
  const userQueryGate = new Promise(resolve => { releaseUserQuery = resolve })
  mockDdbA.overrides.query = async (params) => {
    if (params.TableName === setup.usersTableName) {
      await userQueryGate
    }
    return undefined
  }

  // Start dbController.doCommand('Insert') for seq 3 (will increment next-seq-number to 3, put tx 3 in DDB, then pause at await userPromise)
  const insert3Promise = dbController.doCommand({
    command: 'Insert',
    userId: 'u-1',
    appId: 'app-1',
    connectionId: connA.id,
    databaseId: 'db-1',
    itemKey: 'k3',
    encryptedItem: 'r3',
  })
  // Wait until tx 3 is actually committed in DynamoDB (notification NOT sent yet!)
  for (let i = 0; i < 50 && !mockDdbA.state.transactions['db-1::3']; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert(mockDdbA.state.transactions['db-1::3'], 'Expected seq 3 to be committed in DynamoDB before its notification')
  assert.strictEqual(connections.getHighestKnownSeqNo('db-1'), 3)

  // Now seq 2 notification arrives while seq 3 is already committed in DDB (notification still delayed)
  const tx2A = { 'database-id': 'db-1', 'sequence-no': 2, command: 'Insert', key: 'k2', record: 'r2', 'creation-date': new Date().toISOString(), 'user-id': 'u-1' }
  mockDdbA.state.transactions['db-1::2'] = tx2A
  connections.push(tx2A)
  await new Promise(resolve => setTimeout(resolve, 30))

  // Client MUST already have received [1, 2, 3] BEFORE insert3Promise even finishes!
  assert.deepStrictEqual(deliveredSeqsA, [1, 2, 3], 'Client must receive [1, 2, 3] even when seq 3 notification is delayed behind await userPromise')
  assert.strictEqual(connA.databases['db-1'].lastSeqNo, 3)

  // Clean up pending insert3Promise
  releaseUserQuery()
  const insert3Res = await insert3Promise
  assert.strictEqual(insert3Res.status, 200)
  assert.strictEqual(insert3Res.data.sequenceNo, 3)
  assert.deepStrictEqual(deliveredSeqsA, [1, 2, 3], 'Delayed seq 3 notification must not duplicate seq 3')

  // Scenario B: Multi-instance / peer mode (USERBASE_DISABLE_PEER_DISCOVERY unset).
  // Remote peer committed seq 3 directly in DDB and its broadcastTransaction was dropped,
  // so local highestKnownSeqNo does NOT know about seq 3. When seq 2 arrives, conn.push MUST run!
  const mockDdbB = createMockDdb({
    transactions: {
      'db-2::1': { 'database-id': 'db-2', 'sequence-no': 1, command: 'Insert', key: 'k1', record: 'r1', 'creation-date': new Date().toISOString(), 'user-id': 'u-1' },
    },
  })
  resetGlobals(mockDdbB) // USERBASE_DISABLE_PEER_DISCOVERY is unset!

  const deliveredSeqsB = []
  const sockB = {
    readyState: WebSocket.OPEN,
    send: (m) => {
      const msg = JSON.parse(m)
      if (msg.route === 'ApplyTransactions' && Array.isArray(msg.transactionLog)) {
        for (let i = 0; i < msg.transactionLog.length; i++) {
          deliveredSeqsB.push(msg.transactionLog[i].seqNo)
        }
      }
    },
    close: () => {},
  }
  const connB = connections.register('u-1', sockB, 'c-reg-b', 'adm-1', 'app-1', '2.8.0')
  connections.openDatabase({ userId: 'u-1', connectionId: connB.id, databaseId: 'db-2', dbNameHash: 'h-2', dbKey: 'k2', isOwner: true, ownerId: 'u-1', attribution: false })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepStrictEqual(deliveredSeqsB, [1])

  // Remote peer commits seq 3 directly in DDB with dropped notification (local server has never seen seq 3)
  mockDdbB.state.transactions['db-2::3'] = { 'database-id': 'db-2', 'sequence-no': 3, command: 'Insert', key: 'k3', record: 'r3', 'creation-date': new Date().toISOString(), 'user-id': 'u-1' }
  const tx2B = { 'database-id': 'db-2', 'sequence-no': 2, command: 'Insert', key: 'k2', record: 'r2', 'creation-date': new Date().toISOString(), 'user-id': 'u-1' }
  mockDdbB.state.transactions['db-2::2'] = tx2B
  connections.push(tx2B)
  await new Promise(resolve => setTimeout(resolve, 30))

  assert.deepStrictEqual(deliveredSeqsB, [1, 2, 3], 'When peer discovery is enabled, conn.push must never skip and must deliver remote peer seq 3')
  assert.strictEqual(connB.databases['db-2'].lastSeqNo, 3)
})

// ============================================================================
// ITEM 4: Cache apps, admins, domain-whitelist + full invalidation including Stripe webhooks
// ============================================================================
test('Item 4: caches appById, adminById, and domainWhitelistByAppId and invalidates on every mutation including Stripe webhooks', async () => {
  const adminItem = {
    'admin-id': 'adm-1',
    email: 'admin@example.com',
    'full-name': 'Admin One',
    'stripe-saas-subscription-status': 'active',
    'stripe-account-id': 'acct_123',
  }
  const appItem = {
    'admin-id': 'adm-1',
    'app-name': 'my-app',
    'app-id': 'app-1',
    'encryption-mode': 'end-to-end',
    'payments-mode': 'test',
  }
  const mockDdb = createMockDdb({
    admins: { 'admin@example.com': adminItem },
    apps: { 'adm-1::my-app': appItem },
    domainWhitelist: { 'app-1::https://good.com': { 'app-id': 'app-1', domain: 'https://good.com' } },
  })
  resetGlobals(mockDdb)

  // 1. Warm all 3 caches -> second read hits 0 DDB calls
  assert.strictEqual((await appController.getAppByAppId('app-1'))['app-name'], 'my-app')
  assert.strictEqual((await adminController.findAdminByAdminId('adm-1')).email, 'admin@example.com')
  await appController.validateOrigin('app-1', 'https://good.com')

  const callsAfterWarm = mockDdb.calls.length
  await appController.getAppByAppId('app-1')
  await adminController.findAdminByAdminId('adm-1')
  await appController.validateOrigin('app-1', 'https://good.com')
  assert.strictEqual(mockDdb.calls.length, callsAfterWarm, 'All 3 warm caches must hit 0 DDB calls')

  // 2. App mutations invalidate appById
  const makeRes = () => {
    const r = {
      locals: { admin: mockDdb.state.admins['admin@example.com'] },
      status: () => r,
      send: () => r,
      end: () => r,
    }
    return r
  }

  await appController.setTrialPeriod({ body: { trialPeriodDays: 14 }, params: { appId: 'app-1' }, query: { appName: 'my-app' } }, makeRes())
  assert.strictEqual(cache.appById.get('app-1'), undefined, 'setTrialPeriod must invalidate appById')
  assert.strictEqual((await appController.getAppByAppId('app-1'))['trial-period-days'], 14)

  await appController.enableProdPayments({ params: { appId: 'app-1' }, query: { appName: 'my-app' } }, makeRes())
  assert.strictEqual(cache.appById.get('app-1'), undefined, 'enableProdPayments must invalidate appById')
  assert.strictEqual((await appController.getAppByAppId('app-1'))['payments-mode'], 'prod')

  await appController.setPaymentRequired({ body: { paymentRequired: true }, params: { appId: 'app-1' }, query: { appName: 'my-app' } }, makeRes())
  assert.strictEqual(cache.appById.get('app-1'), undefined)
  assert.strictEqual((await appController.getAppByAppId('app-1'))['payment-required'], true)

  await appController.setEnableAutomaticTax({ body: { enableAutomaticTax: true }, params: { appId: 'app-1' }, query: { appName: 'my-app' } }, makeRes())
  assert.strictEqual(cache.appById.get('app-1'), undefined)

  await appController.setAllowPromotionCodes({ body: { allowPromotionCodes: true }, params: { appId: 'app-1' }, query: { appName: 'my-app' } }, makeRes())
  assert.strictEqual(cache.appById.get('app-1'), undefined)

  await appController.modifyEncryptionMode({ params: { appId: 'app-1' }, query: { appName: 'my-app', encryptionMode: 'server-side' } }, makeRes())
  assert.strictEqual(cache.appById.get('app-1'), undefined)
  assert.strictEqual((await appController.getAppByAppId('app-1'))['encryption-mode'], 'server-side')

  // 3. Domain whitelist mutations invalidate domainWhitelistByAppId
  await appController.addDomainToWhitelist({ params: { appId: 'app-1' }, body: { domain: 'https://second.com' } }, makeRes())
  assert.strictEqual(cache.domainWhitelistByAppId.get('app-1'), undefined, 'addDomainToWhitelist must invalidate cache')
  await appController.validateOrigin('app-1', 'https://second.com')

  await appController.deleteDomainFromWhitelist({ params: { appId: 'app-1' }, body: { domain: 'https://second.com' } }, makeRes())
  assert.strictEqual(cache.domainWhitelistByAppId.get('app-1'), undefined, 'deleteDomainFromWhitelist must invalidate cache')
  let blockedAfterDelete = false
  try {
    await appController.validateOrigin('app-1', 'https://second.com')
  } catch (e) {
    blockedAfterDelete = e.status === 403
  }
  assert.strictEqual(blockedAfterDelete, true, 'Deleted domain must be rejected after cache invalidation')

  // 4. Stripe webhook mutation invalidates adminById (real signature verification through stripe.handleWebhook)
  process.env['sm.STRIPE_SECRET_KEY'] = 'sk_test_dummy_key_for_unit_tests'
  process.env['sm.STRIPE_SECRET_TEST_KEY'] = 'sk_test_dummy_key_for_unit_tests'
  process.env['sm.STRIPE_WEBHOOK_SECRET'] = 'whsec_test_secret_123'
  process.env['sm.STRIPE_SAAS_SUBSCRIPTION_PLAN_ID'] = 'plan_saas_1'
  await adminController.findAdminByAdminId('adm-1')
  assert.notStrictEqual(cache.adminById.get('adm-1'), undefined)

  const stripePayload = JSON.stringify({
    id: 'evt_1',
    type: 'customer.subscription.updated',
    created: 1700000000,
    data: {
      object: {
        id: 'sub_1',
        customer: 'cus_1',
        status: 'past_due',
        livemode: true,
        metadata: { adminId: 'adm-1' },
        items: { data: [{ plan: { id: 'plan_saas_1' } }] },
      },
    },
  })
  const stripeSig = stripe.getClient().webhooks.generateTestHeaderString({
    payload: stripePayload,
    secret: process.env['sm.STRIPE_WEBHOOK_SECRET'],
  })

  let webhookJson
  await stripe.handleWebhook(
    { body: Buffer.from(stripePayload, 'utf8'), headers: { 'stripe-signature': stripeSig } },
    { json: (j) => { webhookJson = j }, status: () => ({ send: () => {} }) }
  )
  assert.deepStrictEqual(webhookJson, { received: true })
  assert.strictEqual(cache.adminById.get('adm-1'), undefined, 'Stripe webhook update must invalidate adminById cache')
  assert.strictEqual((await adminController.findAdminByAdminId('adm-1'))['stripe-saas-subscription-status'], 'past_due')

  // 5. Admin updateAdmin & disconnectStripeAccount & deleteApp invalidate caches
  await adminController.updateAdmin({ body: { fullName: 'Admin Renamed' } }, makeRes())
  assert.strictEqual(cache.adminById.get('adm-1'), undefined)
  assert.strictEqual((await adminController.findAdminByAdminId('adm-1'))['full-name'], 'Admin Renamed')

  await adminController.disconnectStripeAccount({}, makeRes())
  assert.strictEqual(cache.adminById.get('adm-1'), undefined)

  // Re-warm appById and test deleteApp invalidation
  mockDdb.state.admins['admin@example.com']['stripe-saas-subscription-status'] = 'active'
  await appController.getAppByAppId('app-1')
  assert.notStrictEqual(cache.appById.get('app-1'), undefined)
  await appController.deleteApp({ body: { appName: 'my-app' } }, makeRes())
  assert.strictEqual(cache.appById.get('app-1'), undefined, 'deleteApp must invalidate appById')

  // 6. USERBASE_DISABLE_CACHE=1 disables all 3 new caches
  process.env.USERBASE_DISABLE_CACHE = '1'
  mockDdb.calls.length = 0
  await adminController.findAdminByAdminId('adm-1')
  await adminController.findAdminByAdminId('adm-1')
  assert.strictEqual(mockDdb.calls.length, 2, 'USERBASE_DISABLE_CACHE=1 must bypass adminById cache')
})

test('Item 4: purge invalidates appById, adminById, and domainWhitelistByAppId caches', async () => {
  const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString()
  const mockDdb = createMockDdb({
    admins: {
      'del@example.com': { 'admin-id': 'adm-del', email: 'del@example.com', deleted: oldDate },
    },
    apps: {
      'adm-del::app-del': { 'admin-id': 'adm-del', 'app-name': 'app-del', 'app-id': 'app-del', deleted: oldDate },
    },
    domainWhitelist: {
      'app-del::https://old.com': { 'app-id': 'app-del', domain: 'https://old.com' },
    },
  })
  const mockS3 = createMockS3()
  resetGlobals(mockDdb, mockS3)

  await adminController.findAdminByAdminId('adm-del')
  await appController.getAppByAppId('app-del')
  await appController.validateOrigin('app-del', 'https://old.com')
  assert.notStrictEqual(cache.adminById.get('adm-del'), undefined)
  assert.notStrictEqual(cache.appById.get('app-del'), undefined)
  assert.notStrictEqual(cache.domainWhitelistByAppId.get('app-del'), undefined)

  await purge('nightly-purge-cache')

  assert.strictEqual(cache.adminById.get('adm-del'), undefined)
  assert.strictEqual(cache.appById.get('app-del'), undefined)
  assert.strictEqual(cache.domainWhitelistByAppId.get('app-del'), undefined)
})

// ============================================================================
// ITEM 5: Reduced high-frequency info logging
// ============================================================================
test('Item 5: /ping is registered before expressLogger and high-frequency WS logs are downgraded to debug', () => {
  const serverSrc = fs.readFileSync(path.join(SERVER_DIR, 'server.js'), 'utf8')
  const wsSrc = fs.readFileSync(path.join(SERVER_DIR, 'ws.js'), 'utf8')

  const pingIdx = serverSrc.indexOf("app.get('/ping'")
  const loggerIdx = serverSrc.search(/app\.use\(\s*(expressLogger|\(0,\s*_expressPinoLogger)/)
  assert(pingIdx > 0 && loggerIdx > 0 && pingIdx < loggerIdx, '/ping must be registered before expressLogger')

  assert(serverSrc.includes(".debug('Received WebSocket request')"), 'Received WebSocket request must be debug')
  assert(!serverSrc.includes(".info('Received WebSocket request')"))
  assert(serverSrc.includes("responseLogger.debug('Sent response over WebSocket')"), '200 OK Sent response must be debug')
  assert(serverSrc.includes("responseLogger.info('Sent response over WebSocket')"), 'Non-200 Sent response must remain info')

  assert(wsSrc.includes(".debug('Sent bundle chunk to client')"), 'Sent bundle chunk must be debug')
  assert(!wsSrc.includes(".info('Sent bundle chunk to client')"))
  assert(wsSrc.includes(".info('WebSocket connected')"), 'Lifecycle event WebSocket connected must remain info')
  assert(wsSrc.includes(".info('Database opened')"), 'Lifecycle event Database opened must remain info')
})

// ============================================================================
// ITEM 6: Superseded S3 bundle cleanup & active-bundle overwrite protection
// ============================================================================
test('Item 6: uploadBundleChunk rejects late/stale chunk uploads for already-completed active bundles and invalidates token on completion', async () => {
  const mockDdb = createMockDdb({
    databases: { 'db-1': { 'database-id': 'db-1', 'owner-id': 'u-1', 'bundle-seq-no': 1 } },
  })
  const mockS3 = createMockS3()
  resetGlobals(mockDdb, mockS3)

  const sock = { readyState: WebSocket.OPEN, send: () => {}, close: () => {} }
  const conn = connections.register('u-1', sock, 'c-chunk', 'adm-1', 'app-1', '2.8.0')
  connections.cacheToken('u-1', 'db-12b-2')

  // 1. Valid upload for bundleSeqNo 2 (> current 1) succeeds
  const stream = new PassThrough()
  stream.end(Buffer.from('chunk-bytes!'))
  stream.query = { userId: 'u-1', databaseId: 'db-1', bundleId: 'b-2', chunkNumber: '0', seqNo: '2' }
  stream.headers = { 'content-length': '12' }
  let statusCode
  const res = { status: (s) => { statusCode = s; return res }, send: () => res }

  await dbController.uploadBundleChunk(stream, res)
  assert.strictEqual(statusCode, 200)
  assert.strictEqual(mockS3.buckets['test-db-states-bucket']['db-1/2/b-2/0'].Body.toString(), 'chunk-bytes!')

  // 2. Complete bundle upload for seqNo 2 -> advances bundle-seq-no to 2 AND invalidates upload token immediately
  const completeRes = await dbController.completeBundleUpload('u-1', conn.id, 'db-1', 2, 'b-2', '[]', 1, 'enc-key')
  assert.strictEqual(completeRes.status, 200)
  assert.strictEqual(mockDdb.state.databases['db-1']['bundle-seq-no'], 2)
  assert.strictEqual(connections.isTokenCached('u-1', 'db-12b-2'), false, 'completeBundleUpload must immediately invalidate upload token')

  // 3. Late chunk upload for completed bundle 2 -> rejected with 400 (token invalidated) and S3 NOT overwritten
  const lateStream1 = new PassThrough()
  lateStream1.end(Buffer.from('OVERWRITE-1!'))
  lateStream1.query = { userId: 'u-1', databaseId: 'db-1', bundleId: 'b-2', chunkNumber: '0', seqNo: '2' }
  lateStream1.headers = { 'content-length': '12' }
  let lateStatus1
  const lateRes1 = { status: (s) => { lateStatus1 = s; return lateRes1 }, send: () => lateRes1 }
  await dbController.uploadBundleChunk(lateStream1, lateRes1)
  assert.strictEqual(lateStatus1, 400)
  assert.strictEqual(mockS3.buckets['test-db-states-bucket']['db-1/2/b-2/0'].Body.toString(), 'chunk-bytes!')

  // 4. Even if a token is still cached (e.g. concurrent upload raced with another bundle completing at >= 2),
  //    findDatabaseByDatabaseId + lastBundleSeqNo >= bundleSeqNo MUST reject and NEVER overwrite S3!
  connections.cacheToken('u-1', 'db-12b-2')
  const lateStream2 = new PassThrough()
  lateStream2.end(Buffer.from('OVERWRITE-2!'))
  lateStream2.query = { userId: 'u-1', databaseId: 'db-1', bundleId: 'b-2', chunkNumber: '0', seqNo: '2' }
  lateStream2.headers = { 'content-length': '12' }
  let lateStatus2
  const lateRes2 = { status: (s) => { lateStatus2 = s; return lateRes2 }, send: () => lateRes2 }
  await dbController.uploadBundleChunk(lateStream2, lateRes2)
  assert.strictEqual(lateStatus2, 400, 'Stale chunk with bundleSeqNo <= currentBundleSeqNo must be rejected even if token is cached')
  assert.strictEqual(mockS3.buckets['test-db-states-bucket']['db-1/2/b-2/0'].Body.toString(), 'chunk-bytes!', 'Active bundle chunk in S3 must NEVER be overwritten')

  // 5. Without cached token -> rejected with 400
  const badStream = new PassThrough()
  badStream.end(Buffer.from('x'))
  badStream.query = { userId: 'u-1', databaseId: 'db-1', bundleId: 'wrong-token', chunkNumber: '0', seqNo: '3' }
  badStream.headers = { 'content-length': '1' }
  let badStatus
  const badRes = { status: (s) => { badStatus = s; return badRes }, send: () => badRes }
  await dbController.uploadBundleChunk(badStream, badRes)
  assert.strictEqual(badStatus, 400)
})

test('Item 6: cleanupSupersededBundles protects active/newer/grace/malformed prefixes, bypasses cache, supports dry-run & kill switch', async () => {
  const now = Date.now()
  const oldTime = new Date(now - 48 * 60 * 60 * 1000) // 48h ago (> 24h grace)
  const recentTime = new Date(now - 2 * 60 * 60 * 1000) // 2h ago (< 24h grace)

  const mockDdb = createMockDdb({
    databases: {
      'db-1': { 'database-id': 'db-1', 'owner-id': 'u-1', 'bundle-seq-no': 10, 'last-metered-bundle-seq-no': 10 },
    },
    transactions: {
      'db-1::1': { 'database-id': 'db-1', 'sequence-no': 1, record: 'keep-me' },
    },
  })

  // Seed cache with STALE metadata (different bundle-seq-no) to prove cleanup reads FRESH from DDB
  const mockS3 = createMockS3({
    'test-db-states-bucket': {
      // Eligible superseded bundle (seq 5, ALL objects >24h old) -> SHOULD BE DELETED
      'db-1/5/b5/0': { Body: Buffer.from('old0'), Size: 4, LastModified: oldTime },
      'db-1/5/writers': { Body: Buffer.from('u-1'), Size: 3, LastModified: oldTime },

      // Superseded bundle (seq 8) with ONE recent object inside grace window -> MUST NOT BE DELETED
      'db-1/8/b8/0': { Body: Buffer.from('old8'), Size: 4, LastModified: oldTime },
      'db-1/8/b8/1': { Body: Buffer.from('new8'), Size: 4, LastModified: recentTime },

      // Active bundle (seq 10) even though >24h old -> MUST NEVER BE DELETED
      'db-1/10/b10/0': { Body: Buffer.from('act0'), Size: 4, LastModified: oldTime },
      'db-1/10/writers': { Body: Buffer.from('u-1'), Size: 3, LastModified: oldTime },

      // Newer in-flight bundle (seq 12 > 10) even if old -> MUST NEVER BE DELETED
      'db-1/12/b12/0': { Body: Buffer.from('fut0'), Size: 4, LastModified: oldTime },

      // Non-integer / malformed prefixes -> MUST NEVER BE DELETED
      'db-1/05/b/0': { Body: Buffer.from('lead0'), Size: 5, LastModified: oldTime },
      'db-1/abc/b/0': { Body: Buffer.from('abc'), Size: 3, LastModified: oldTime },
      'db-1/strayfile': { Body: Buffer.from('stray'), Size: 5, LastModified: oldTime },

      // Another database sharing string prefix -> MUST NEVER BE TOUCHED
      'db-10/1/b1/0': { Body: Buffer.from('other'), Size: 5, LastModified: oldTime },
    },
    'test-files-bucket': {
      'db-1/file-1/0': { Body: Buffer.from('file-data'), Size: 9, LastModified: oldTime },
    },
  })
  resetGlobals(mockDdb, mockS3)
  cache.databaseMetadataById.set('db-1', { 'database-id': 'db-1', 'owner-id': 'u-1', 'bundle-seq-no': 999 })

  // 1. Kill switch: does nothing (0 DDB calls, 0 S3 calls)
  process.env.USERBASE_DISABLE_BUNDLE_CLEANUP = '1'
  const disabledRes = await dbController.cleanupSupersededBundles('db-1')
  assert.strictEqual(disabledRes.skipped, true)
  assert.strictEqual(mockDdb.calls.length, 0)
  assert.strictEqual(mockS3.calls.length, 0)
  delete process.env.USERBASE_DISABLE_BUNDLE_CLEANUP

  // 2. Dry-run mode: finds exactly the 2 eligible keys, calls s3.deleteObjects ZERO times
  process.env.USERBASE_BUNDLE_CLEANUP_DRY_RUN = '1'
  const dryRes = await dbController.cleanupSupersededBundles('db-1')
  assert.strictEqual(dryRes.dryRun, true)
  assert.strictEqual(dryRes.wouldDeleteCount, 2)
  assert.strictEqual(dryRes.deletedCount, 0)
  assert.strictEqual(mockS3.calls.filter(c => c.op === 'deleteObjects').length, 0, 'Dry-run must NEVER call deleteObjects')
  assert(mockS3.buckets['test-db-states-bucket']['db-1/5/b5/0'], 'Dry-run must preserve all S3 objects')
  delete process.env.USERBASE_BUNDLE_CLEANUP_DRY_RUN

  // 3. Live run: deletes ONLY db-1/5/*, preserves everything else, NEVER touches files bucket or DDB transactions
  mockDdb.calls.length = 0
  mockS3.calls.length = 0
  const liveRes = await dbController.cleanupSupersededBundles('db-1')
  assert.strictEqual(liveRes.deletedCount, 2)
  assert.strictEqual(liveRes.allSupersededCleaned, false, 'seq 8 is still within grace period')

  // Verify fresh DDB get was issued (bypassing cache that had bundle-seq-no: 999!)
  assert.strictEqual(mockDdb.calls.filter(c => c.op === 'get' && c.params.TableName === setup.databaseTableName).length, 1)

  const remaining = Object.keys(mockS3.buckets['test-db-states-bucket']).sort()
  assert.deepStrictEqual(remaining, [
    'db-1/05/b/0',
    'db-1/10/b10/0',
    'db-1/10/writers',
    'db-1/12/b12/0',
    'db-1/8/b8/0',
    'db-1/8/b8/1',
    'db-1/abc/b/0',
    'db-1/strayfile',
    'db-10/1/b1/0',
  ])

  // Files bucket & DynamoDB transactions MUST be completely untouched
  assert(mockS3.buckets['test-files-bucket']['db-1/file-1/0'], 'Files bucket must NEVER be touched')
  assert.strictEqual(mockS3.calls.filter(c => c.Bucket === 'test-files-bucket').length, 0)
  assert(mockDdb.state.transactions['db-1::1'], 'DynamoDB transactions must NEVER be touched')
  assert.strictEqual(mockDdb.state.databases['db-1']['last-metered-bundle-seq-no'], undefined, 'Must clear last-metered-bundle-seq-no after deletion')
})

// ============================================================================
// ITEM 7: Hygiene & latent bug fixes
// ============================================================================
test('Item 7: closeUsersConnectedClients / closeAppsConnectedClients / closeAdminsConnectedClients do not crash on non-Connection properties', () => {
  resetGlobals()

  let closed1 = 0
  let closed2 = 0
  const sock1 = { readyState: WebSocket.OPEN, send: () => {}, close: () => { closed1 += 1 } }
  const sock2 = { readyState: WebSocket.OPEN, send: () => {}, close: () => { closed2 += 1 } }

  connections.register('u-1', sock1, 'c-a', 'adm-1', 'app-1', '2.8.0')
  connections.register('u-1', sock2, 'c-b', 'adm-1', 'app-1', '2.8.0')
  connections.cacheToken('u-1', 'some-token')
  connections.cacheShareTokenReadWritePermissions('u-1', 'val-msg', 'read-only')

  // Previously threw TypeError: Cannot read property 'close' of undefined on numConnections/tokens/shareTokenValidationMessages
  assert.doesNotThrow(() => connections.closeUsersConnectedClients('u-1'))
  assert.strictEqual(closed1, 1)
  assert.strictEqual(closed2, 1)

  assert.doesNotThrow(() => connections.closeAppsConnectedClients('app-1'))
  assert.strictEqual(closed1, 2)
  assert.strictEqual(closed2, 2)

  assert.doesNotThrow(() => connections.closeAdminsConnectedClients('adm-1'))
  assert.strictEqual(closed1, 3)
  assert.strictEqual(closed2, 3)
})

test('Item 7: USERBASE_DISABLE_PEER_DISCOVERY=1 skips EC2 metadata lookup, PING_MSG hoisted, HSTS fixed, perMessageDeflate disabled', async () => {
  resetGlobals()
  process.env.USERBASE_DISABLE_PEER_DISCOVERY = '1'
  const start = Date.now()
  await setup.setupEc2PeerDiscovery()
  const elapsed = Date.now() - start
  assert(elapsed < 500, `Expected immediate return when USERBASE_DISABLE_PEER_DISCOVERY=1, took ${elapsed}ms`)
  assert.deepStrictEqual(peers.ipAddresses, [])

  const serverSrc = fs.readFileSync(path.join(SERVER_DIR, 'server.js'), 'utf8')
  assert(/PING_MSG = JSON\.stringify\(\{\s*route:\s*['"]Ping['"]\s*\}\)/.test(serverSrc), 'PING_MSG must be hoisted')
  assert(serverSrc.includes('ws.send(PING_MSG)'), 'setInterval must send hoisted PING_MSG')
  assert(
    serverSrc.includes('max-age=${HSTS_MAX_AGE}; includeSubDomains; preload') ||
    serverSrc.includes('"max-age=".concat(HSTS_MAX_AGE, "; includeSubDomains; preload")'),
    'HSTS header must use max-age='
  )
  assert(!serverSrc.includes('max-age: ${HSTS_MAX_AGE}') && !serverSrc.includes('"max-age: ".concat(HSTS_MAX_AGE'), 'Malformed HSTS max-age: must be removed')
  assert(serverSrc.includes('perMessageDeflate: false'), 'perMessageDeflate must remain disabled')
})

test('Node v12.22.12 compatibility: no Node 14+ syntax or APIs in modified/added server files', () => {
  const files = [
    'cache.js',
    'diskCache.js',
    'meter.js',
    'db.js',
    'ws.js',
    'app.js',
    'admin.js',
    'user.js',
    'purge.js',
    'server.js',
    'setup.js',
  ]
  const forbidden = [
    { name: 'optional chaining (?.)', regex: /\?\./ },
    { name: 'nullish coalescing (??)', regex: /\?\?/ },
    { name: 'fs.rmSync', regex: /\brmSync\b/ },
    { name: 'fs/promises import', regex: /['"]fs\/promises['"]/ },
    { name: 'String.prototype.replaceAll', regex: /\.replaceAll\s*\(/ },
    { name: 'Promise.any', regex: /\bPromise\.any\b/ },
    { name: 'Object.hasOwn', regex: /\bObject\.hasOwn\b/ },
  ]
  for (let i = 0; i < files.length; i++) {
    const src = fs.readFileSync(path.join(SERVER_DIR, files[i]), 'utf8')
    for (let j = 0; j < forbidden.length; j++) {
      assert(!forbidden[j].regex.test(src), `${files[i]} must not use Node 14+ feature: ${forbidden[j].name}`)
    }
  }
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
      resetGlobals()
    }
  }

  console.log(`\n${passed} passed, ${failed} failed (Node ${process.version}, target ${SERVER_DIR})`)
  if (failed > 0) process.exit(1)
  process.exit(0)
}

run()
