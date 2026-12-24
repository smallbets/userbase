const assert = require('assert')
const fs = require('fs')
const path = require('path')

const SERVER_DIR = process.env.USERBASE_SERVER_DIR
  ? path.resolve(process.env.USERBASE_SERVER_DIR)
  : path.resolve(__dirname, '../../src/userbase-server')

const aws = require(require.resolve('aws-sdk', {
  paths: [SERVER_DIR, path.resolve(__dirname, '../../src/userbase-server'), __dirname]
}))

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
const logger = loadModule('logger')
const crypto = loadModule('crypto')
const adminController = loadRawModule('admin')

const origS3Getter = setup.s3
const origDdbClientGetter = connection.ddbClient
const origSecretsManager = aws.SecretsManager
const origAwsS3 = aws.S3

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function clearSmEnvVars() {
  const keys = Object.keys(process.env)
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].indexOf('sm.') === 0) {
      delete process.env[keys[i]]
    }
  }
  delete process.env.USERBASE_SECRETS_S3_BUCKET
  delete process.env.USERBASE_SECRETS_S3_KEY
}

function resetMocks() {
  setup.s3 = origS3Getter
  connection.ddbClient = origDdbClientGetter
  aws.SecretsManager = origSecretsManager
  aws.S3 = origAwsS3
  clearSmEnvVars()
}

function createMockS3Client(options) {
  const opts = options || {}
  const store = Object.assign({}, opts.initialObjects || {})
  const calls = []

  const client = {
    getObject: (params) => ({
      promise: async () => {
        calls.push({ op: 'getObject', params: Object.assign({}, params) })
        if (opts.onGetObject) {
          return await opts.onGetObject(params, store)
        }
        const key = `${params.Bucket}/${params.Key}`
        if (!Object.prototype.hasOwnProperty.call(store, key)) {
          const err = new Error('The specified key does not exist.')
          err.code = 'NoSuchKey'
          err.statusCode = 404
          throw err
        }
        return { Body: store[key] }
      }
    }),
    putObject: (params) => ({
      promise: async () => {
        calls.push({ op: 'putObject', params: Object.assign({}, params) })
        if (opts.onPutObject) {
          return await opts.onPutObject(params, store)
        }
        const key = `${params.Bucket}/${params.Key}`
        store[key] = Buffer.isBuffer(params.Body)
          ? params.Body
          : Buffer.from(String(params.Body), 'utf8')
        return {}
      }
    })
  }

  return { client, store, calls }
}

async function assertRejectsWith(fn, expectedPattern, message) {
  let caught = null
  try {
    await fn()
  } catch (e) {
    caught = e
  }
  assert(caught, message || 'Expected promise to reject')
  if (expectedPattern) {
    assert(
      expectedPattern.test(caught.message),
      `Expected error message "${caught.message}" to match ${expectedPattern}`
    )
  }
  return caught
}

test('Loads existing secrets JSON from S3 into process.env["sm.*"] without touching aws.SecretsManager or logging secret values', async () => {
  process.env.USERBASE_SECRETS_S3_BUCKET = '  my-private-secrets-bucket  '
  process.env.USERBASE_SECRETS_S3_KEY = '  prod/userbase-secrets.json  '

  let smConstructed = false
  aws.SecretsManager = function () {
    smConstructed = true
    throw new Error('aws.SecretsManager must not be instantiated when S3 secrets are configured')
  }

  const existingSecrets = {
    [crypto.diffieHellman.dhPrivateKeyName]: 'deadbeef0123456789',
    STRIPE_SECRET_KEY: 'sk_live_secret_do_not_log_12345',
    STRIPE_WEBHOOK_SECRET: 'whsec_secret_do_not_log_67890',
    BUNDLING_DISABLED: 'true'
  }

  const mockS3 = createMockS3Client({
    initialObjects: {
      'my-private-secrets-bucket/prod/userbase-secrets.json': Buffer.from(JSON.stringify(existingSecrets), 'utf8')
    }
  })
  setup.s3 = () => mockS3.client

  const loggedMessages = []
  const origInfo = logger.info
  const origWarn = logger.warn
  const origError = logger.error
  logger.info = function () { loggedMessages.push(Array.prototype.slice.call(arguments).join(' ')) }
  logger.warn = function () { loggedMessages.push(Array.prototype.slice.call(arguments).join(' ')) }
  logger.error = function () { loggedMessages.push(Array.prototype.slice.call(arguments).join(' ')) }

  try {
    await setup.setupSM()
  } finally {
    logger.info = origInfo
    logger.warn = origWarn
    logger.error = origError
  }

  assert.strictEqual(smConstructed, false, 'aws.SecretsManager must never be constructed')
  assert.strictEqual(mockS3.calls.length, 1, 'Expected only one S3 call (getObject)')
  assert.strictEqual(mockS3.calls[0].op, 'getObject')
  assert.deepStrictEqual(mockS3.calls[0].params, {
    Bucket: 'my-private-secrets-bucket',
    Key: 'prod/userbase-secrets.json'
  })

  assert.strictEqual(process.env['sm.' + crypto.diffieHellman.dhPrivateKeyName], 'deadbeef0123456789')
  assert.strictEqual(process.env['sm.STRIPE_SECRET_KEY'], 'sk_live_secret_do_not_log_12345')
  assert.strictEqual(process.env['sm.STRIPE_WEBHOOK_SECRET'], 'whsec_secret_do_not_log_67890')
  assert.strictEqual(process.env['sm.BUNDLING_DISABLED'], 'true')

  const allLogs = loggedMessages.join('\n')
  assert(allLogs.includes('s3://my-private-secrets-bucket/prod/userbase-secrets.json'), 'Expected bucket/key in startup log')
  assert(!allLogs.includes('sk_live_secret_do_not_log_12345'), 'Must never log STRIPE_SECRET_KEY value')
  assert(!allLogs.includes('whsec_secret_do_not_log_67890'), 'Must never log STRIPE_WEBHOOK_SECRET value')
  assert(!allLogs.includes('deadbeef0123456789'), 'Must never log DH private key value')
})

test('Missing S3 object (NoSuchKey / 404) generates DH private key and writes back to S3 with AES256 encryption', async () => {
  process.env.USERBASE_SECRETS_S3_BUCKET = 'first-boot-secrets-bucket'
  process.env.USERBASE_SECRETS_S3_KEY = 'secrets.json'

  let smConstructed = false
  aws.SecretsManager = function () {
    smConstructed = true
    throw new Error('aws.SecretsManager must not be instantiated')
  }

  const mockS3 = createMockS3Client()
  setup.s3 = () => mockS3.client

  await setup.setupSM()

  assert.strictEqual(smConstructed, false)
  assert.strictEqual(mockS3.calls.length, 2, 'Expected getObject followed by putObject')
  assert.strictEqual(mockS3.calls[0].op, 'getObject')
  assert.strictEqual(mockS3.calls[1].op, 'putObject')

  const putParams = mockS3.calls[1].params
  assert.strictEqual(putParams.Bucket, 'first-boot-secrets-bucket')
  assert.strictEqual(putParams.Key, 'secrets.json')
  assert.strictEqual(putParams.ServerSideEncryption, 'AES256')
  assert.strictEqual(putParams.ContentType, 'application/json')

  const written = JSON.parse(putParams.Body)
  const dhKey = written[crypto.diffieHellman.dhPrivateKeyName]
  assert(typeof dhKey === 'string' && dhKey.length > 0, 'Expected generated DH private key in S3 object')
  assert(/^[0-9a-f]+$/i.test(dhKey), 'Expected hex-encoded DH private key')
  assert.strictEqual(process.env['sm.' + crypto.diffieHellman.dhPrivateKeyName], dhKey)

  // Also verify plain HTTP 404 without code is handled as missing object
  const mock404 = createMockS3Client({
    onGetObject: async () => {
      const err = new Error('Not Found')
      err.statusCode = 404
      throw err
    }
  })
  setup.s3 = () => mock404.client
  const empty = await setup.getSecrets()
  assert.deepStrictEqual(empty, {})
})

test('updateSecrets writes updated JSON to S3 with AES256 encryption and leaves state clean on write failure', async () => {
  process.env.USERBASE_SECRETS_S3_BUCKET = 'update-secrets-bucket'
  process.env.USERBASE_SECRETS_S3_KEY = 'env/secrets.json'

  aws.SecretsManager = function () {
    throw new Error('aws.SecretsManager must not be instantiated')
  }

  const mockS3 = createMockS3Client({
    initialObjects: {
      'update-secrets-bucket/env/secrets.json': Buffer.from(JSON.stringify({
        EXISTING_SECRET: 'keep-me'
      }), 'utf8')
    }
  })
  setup.s3 = () => mockS3.client

  const secrets = await setup.getSecrets()
  assert.deepStrictEqual(secrets, { EXISTING_SECRET: 'keep-me' })

  await setup.updateSecrets(secrets, 'ADMIN_ACCOUNT_PASSWORD', 'my-admin-pw')

  assert.strictEqual(secrets.ADMIN_ACCOUNT_PASSWORD, 'my-admin-pw')
  assert.strictEqual(process.env['sm.ADMIN_ACCOUNT_PASSWORD'], 'my-admin-pw')

  const putCalls = mockS3.calls.filter(c => c.op === 'putObject')
  assert.strictEqual(putCalls.length, 1)
  assert.strictEqual(putCalls[0].params.Bucket, 'update-secrets-bucket')
  assert.strictEqual(putCalls[0].params.Key, 'env/secrets.json')
  assert.strictEqual(putCalls[0].params.ServerSideEncryption, 'AES256')
  assert.strictEqual(putCalls[0].params.ContentType, 'application/json')
  assert.deepStrictEqual(JSON.parse(putCalls[0].params.Body), {
    EXISTING_SECRET: 'keep-me',
    ADMIN_ACCOUNT_PASSWORD: 'my-admin-pw'
  })

  // Failed putObject must throw without mutating secrets or process.env
  const failingS3 = createMockS3Client({
    onPutObject: async () => {
      const err = new Error('Access Denied')
      err.code = 'AccessDenied'
      err.statusCode = 403
      throw err
    }
  })
  setup.s3 = () => failingS3.client

  await assertRejectsWith(
    () => setup.updateSecrets(secrets, 'SHOULD_NOT_SET', 'bad-val'),
    /Access Denied/
  )
  assert.strictEqual(secrets.SHOULD_NOT_SET, undefined)
  assert.strictEqual(process.env['sm.SHOULD_NOT_SET'], undefined)
})

test('S3 secrets client reuses connection.httpsAgent when lazily initialized', async () => {
  process.env.USERBASE_SECRETS_S3_BUCKET = 'lazy-bucket'
  process.env.USERBASE_SECRETS_S3_KEY = 'secrets.json'

  const constructedOptions = []
  const mockS3 = createMockS3Client({
    initialObjects: {
      'lazy-bucket/secrets.json': Buffer.from(JSON.stringify({
        [crypto.diffieHellman.dhPrivateKeyName]: 'abcd1234'
      }), 'utf8')
    }
  })

  setup.s3 = () => undefined
  aws.S3 = function (opts) {
    constructedOptions.push(opts)
    return mockS3.client
  }
  aws.SecretsManager = function () {
    throw new Error('aws.SecretsManager must not be instantiated')
  }

  await setup.setupSM()

  assert(constructedOptions.length >= 1, 'Expected aws.S3 constructor to be called')
  assert.strictEqual(constructedOptions[0].apiVersion, '2006-03-01')
  assert.strictEqual(constructedOptions[0].httpOptions.agent, connection.httpsAgent)
  assert.strictEqual(process.env['sm.' + crypto.diffieHellman.dhPrivateKeyName], 'abcd1234')
})

test('Half-configured or whitespace-only S3 env vars throw a clear error and never fall back to Secrets Manager', async () => {
  let smConstructed = false
  let s3Called = false
  aws.SecretsManager = function () {
    smConstructed = true
    throw new Error('Must not fall back to Secrets Manager')
  }
  setup.s3 = () => ({
    getObject: () => { s3Called = true; throw new Error('Must not call S3') },
    putObject: () => { s3Called = true; throw new Error('Must not call S3') }
  })

  const badConfigs = [
    { bucket: 'only-bucket', key: undefined },
    { bucket: undefined, key: 'only-key.json' },
    { bucket: 'only-bucket', key: '' },
    { bucket: '', key: 'only-key.json' },
    { bucket: 'only-bucket', key: '   ' },
    { bucket: '   ', key: 'only-key.json' },
    { bucket: '   ', key: '   ' }
  ]

  for (let i = 0; i < badConfigs.length; i++) {
    clearSmEnvVars()
    if (badConfigs[i].bucket !== undefined) process.env.USERBASE_SECRETS_S3_BUCKET = badConfigs[i].bucket
    if (badConfigs[i].key !== undefined) process.env.USERBASE_SECRETS_S3_KEY = badConfigs[i].key

    await assertRejectsWith(
      () => setup.setupSM(),
      /USERBASE_SECRETS_S3_BUCKET.*USERBASE_SECRETS_S3_KEY/
    )
    await assertRejectsWith(
      () => setup.getSecrets(),
      /USERBASE_SECRETS_S3_BUCKET.*USERBASE_SECRETS_S3_KEY/
    )
    await assertRejectsWith(
      () => setup.updateSecrets({}, 'K', 'V'),
      /USERBASE_SECRETS_S3_BUCKET.*USERBASE_SECRETS_S3_KEY/
    )
  }

  assert.strictEqual(smConstructed, false)
  assert.strictEqual(s3Called, false)
})

test('Invalid JSON, non-object JSON, empty body, NoSuchBucket, and AccessDenied throw clear errors without leaking secret values', async () => {
  process.env.USERBASE_SECRETS_S3_BUCKET = 'strict-bucket'
  process.env.USERBASE_SECRETS_S3_KEY = 'secrets.json'

  aws.SecretsManager = function () {
    throw new Error('aws.SecretsManager must not be instantiated')
  }

  // 1. AccessDenied (403)
  setup.s3 = () => createMockS3Client({
    onGetObject: async () => {
      const err = new Error('Access Denied')
      err.code = 'AccessDenied'
      err.statusCode = 403
      throw err
    }
  }).client
  const deniedErr = await assertRejectsWith(
    () => setup.setupSM(),
    /Failed to read secrets from s3:\/\/strict-bucket\/secrets\.json \(AccessDenied\)/
  )
  assert.strictEqual(deniedErr.code, 'AccessDenied')
  assert.strictEqual(deniedErr.statusCode, 403)

  // 2. NoSuchBucket (404, must NOT be treated as empty secrets!)
  setup.s3 = () => createMockS3Client({
    onGetObject: async () => {
      const err = new Error('The specified bucket does not exist')
      err.code = 'NoSuchBucket'
      err.statusCode = 404
      throw err
    }
  }).client
  const noBucketErr = await assertRejectsWith(
    () => setup.getSecrets(),
    /Failed to read secrets from s3:\/\/strict-bucket\/secrets\.json \(NoSuchBucket\)/
  )
  assert.strictEqual(noBucketErr.code, 'NoSuchBucket')

  // 3. Invalid JSON containing sensitive token (must NOT leak token in error message)
  const sensitiveToken = 'sk_live_ULTRA_SECRET_DO_NOT_LEAK_99999'
  setup.s3 = () => createMockS3Client({
    initialObjects: {
      'strict-bucket/secrets.json': Buffer.from(`{"STRIPE_SECRET_KEY": ${sensitiveToken}}`, 'utf8')
    }
  }).client
  const parseErr = await assertRejectsWith(
    () => setup.setupSM(),
    /Failed to parse secrets JSON from s3:\/\/strict-bucket\/secrets\.json/
  )
  assert(!parseErr.message.includes(sensitiveToken), 'Parse error must NEVER include secret value fragments')

  // 4. Empty body / whitespace-only body / undefined body
  const emptyBodies = [Buffer.from('', 'utf8'), Buffer.from('   \n  ', 'utf8'), undefined]
  for (let i = 0; i < emptyBodies.length; i++) {
    setup.s3 = () => createMockS3Client({
      onGetObject: async () => ({ Body: emptyBodies[i] })
    }).client
    await assertRejectsWith(
      () => setup.getSecrets(),
      /Secrets object s3:\/\/strict-bucket\/secrets\.json is empty/
    )
  }

  // 5. Valid JSON that is not an object (null, array, string, number)
  const nonObjectPayloads = ['null', '["a","b"]', '"just-a-string"', '42', 'true']
  for (let i = 0; i < nonObjectPayloads.length; i++) {
    setup.s3 = () => createMockS3Client({
      initialObjects: {
        'strict-bucket/secrets.json': Buffer.from(nonObjectPayloads[i], 'utf8')
      }
    }).client
    await assertRejectsWith(
      () => setup.getSecrets(),
      /Invalid secrets JSON in s3:\/\/strict-bucket\/secrets\.json: expected a JSON object/
    )
  }
})

test('Default fallback: when S3 env vars are unset or empty, Secrets Manager path works unchanged', async () => {
  let s3Called = false
  setup.s3 = () => ({
    getObject: () => { s3Called = true; throw new Error('S3 must not be called in Secrets Manager mode') },
    putObject: () => { s3Called = true; throw new Error('S3 must not be called in Secrets Manager mode') }
  })

  const smCalls = []
  const smOptions = []
  let storedSecretString = null

  aws.SecretsManager = function (opts) {
    smOptions.push(opts)
    return {
      createSecret: (params) => ({
        promise: async () => {
          smCalls.push({ op: 'createSecret', params })
          const err = new Error('Already exists')
          err.code = 'ResourceExistsException'
          throw err
        }
      }),
      getSecretValue: (params) => ({
        promise: async () => {
          smCalls.push({ op: 'getSecretValue', params })
          if (storedSecretString === null) {
            const err = new Error('Not found')
            err.code = 'ResourceNotFoundException'
            throw err
          }
          return { SecretString: storedSecretString }
        }
      }),
      updateSecret: (params) => ({
        promise: async () => {
          smCalls.push({ op: 'updateSecret', params })
          storedSecretString = params.SecretString
          return {}
        }
      })
    }
  }

  // Case 1: unset env vars, initial secret not found -> generates DH key and calls updateSecret
  await setup.setupSM()
  assert.strictEqual(s3Called, false)
  assert.strictEqual(smOptions.length, 1)
  assert.strictEqual(smOptions[0].httpOptions.agent, connection.httpsAgent)
  assert(smCalls.some(c => c.op === 'createSecret'))
  assert(smCalls.some(c => c.op === 'getSecretValue'))
  assert(smCalls.some(c => c.op === 'updateSecret'))

  const dhKey = process.env['sm.' + crypto.diffieHellman.dhPrivateKeyName]
  assert(typeof dhKey === 'string' && dhKey.length > 0)

  // Case 2: both env vars set to empty string '' -> also uses Secrets Manager and loads existing secrets
  clearSmEnvVars()
  process.env.USERBASE_SECRETS_S3_BUCKET = ''
  process.env.USERBASE_SECRETS_S3_KEY = ''
  storedSecretString = JSON.stringify({
    [crypto.diffieHellman.dhPrivateKeyName]: 'existing-sm-dh-key',
    STRIPE_SECRET_KEY: 'sk_test_from_sm'
  })

  await setup.setupSM()
  assert.strictEqual(s3Called, false)
  assert.strictEqual(process.env['sm.' + crypto.diffieHellman.dhPrivateKeyName], 'existing-sm-dh-key')
  assert.strictEqual(process.env['sm.STRIPE_SECRET_KEY'], 'sk_test_from_sm')

  // Case 3: updateSecrets in SM mode updates Secrets Manager and process.env
  const current = await setup.getSecrets()
  await setup.updateSecrets(current, 'EXTRA_KEY', 'extra-val')
  assert.strictEqual(process.env['sm.EXTRA_KEY'], 'extra-val')
  assert.strictEqual(JSON.parse(storedSecretString).EXTRA_KEY, 'extra-val')
  assert.strictEqual(s3Called, false)
})

test('admin.createAdmin with storePasswordInSecretsManager=true writes password to S3 secrets when S3 mode is enabled', async () => {
  process.env.USERBASE_SECRETS_S3_BUCKET = 'admin-secrets-bucket'
  process.env.USERBASE_SECRETS_S3_KEY = 'secrets.json'

  aws.SecretsManager = function () {
    throw new Error('aws.SecretsManager must not be instantiated')
  }

  const mockS3 = createMockS3Client({
    initialObjects: {
      'admin-secrets-bucket/secrets.json': Buffer.from(JSON.stringify({
        [crypto.diffieHellman.dhPrivateKeyName]: 'dh-key-123'
      }), 'utf8')
    }
  })
  setup.s3 = () => mockS3.client

  connection.ddbClient = () => ({
    transactWrite: () => ({ promise: async () => ({}) })
  })

  await adminController.createAdmin('admin@example.com', 'admin-secret-pass', 'Admin User', 'adm-1', false, true)

  const putCalls = mockS3.calls.filter(c => c.op === 'putObject')
  assert.strictEqual(putCalls.length, 1)
  assert.strictEqual(putCalls[0].params.ServerSideEncryption, 'AES256')
  assert.strictEqual(putCalls[0].params.ContentType, 'application/json')
  const saved = JSON.parse(putCalls[0].params.Body)
  assert.strictEqual(saved.ADMIN_ACCOUNT_PASSWORD, 'admin-secret-pass')
  assert.strictEqual(saved[crypto.diffieHellman.dhPrivateKeyName], 'dh-key-123')
  assert.strictEqual(process.env['sm.ADMIN_ACCOUNT_PASSWORD'], 'admin-secret-pass')
})

test('Node v12.22.12 compatibility: no Node 14+ syntax or APIs in setup.js', () => {
  const src = fs.readFileSync(path.join(SERVER_DIR, 'setup.js'), 'utf8')
  const forbidden = [
    { name: 'optional chaining (?.)', regex: /\?\./ },
    { name: 'nullish coalescing (??)', regex: /\?\?/ },
    { name: 'fs.rmSync', regex: /\brmSync\b/ },
    { name: 'fs.promises.rm', regex: /promises\.rm\b/ },
    { name: 'fs/promises import', regex: /['"]fs\/promises['"]/ },
    { name: 'String.prototype.replaceAll', regex: /\.replaceAll\s*\(/ },
    { name: 'Promise.any', regex: /\bPromise\.any\b/ },
    { name: 'Object.hasOwn', regex: /\bObject\.hasOwn\b/ }
  ]
  for (let i = 0; i < forbidden.length; i++) {
    assert(!forbidden[i].regex.test(src), `setup.js must not use Node 14+ feature: ${forbidden[i].name}`)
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
      resetMocks()
    }
  }

  console.log(`\n${passed} passed, ${failed} failed (Node ${process.version}, target ${SERVER_DIR})`)
  if (failed > 0) process.exit(1)
}

run()
