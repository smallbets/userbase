const assert = require('assert')

global.window = { crypto: { subtle: {} } }
global.sessionStorage = { getItem: () => null }
global.localStorage = { getItem: () => null }

const config = require('../../src/userbase-js/src/config').default
const auth = require('../../src/userbase-js/src/auth').default

const run = async () => {
  // Default hosted endpoint
  assert.strictEqual(config.getEndpoint(), 'https://v1.userbase.com/v1')

  // Legacy window._userbaseEndpoint fallback
  global.window._userbaseEndpoint = 'https://fallback.example.com/v1'
  assert.strictEqual(config.getEndpoint(), 'https://fallback.example.com/v1')

  // Endpoint normalization variants
  config.configure({ appId: 'app-1', endpoint: 'https://userbase.yourdomain.com' })
  assert.strictEqual(config.getEndpoint(), 'https://userbase.yourdomain.com/v1')

  config.configure({ appId: 'app-1', endpoint: 'https://userbase.yourdomain.com/' })
  assert.strictEqual(config.getEndpoint(), 'https://userbase.yourdomain.com/v1')

  config.configure({ appId: 'app-1', endpoint: 'https://userbase.yourdomain.com/v1' })
  assert.strictEqual(config.getEndpoint(), 'https://userbase.yourdomain.com/v1')

  config.configure({ appId: 'app-1', endpoint: 'https://userbase.yourdomain.com/v1/' })
  assert.strictEqual(config.getEndpoint(), 'https://userbase.yourdomain.com/v1')

  config.configure({ appId: 'app-1', endpoint: 'https://userbase.yourdomain.com/v1/api' })
  assert.strictEqual(config.getEndpoint(), 'https://userbase.yourdomain.com/v1')

  config.configure({ appId: 'app-1', endpoint: 'http://localhost:8080' })
  assert.strictEqual(config.getEndpoint(), 'http://localhost:8080/v1')

  // Validation errors in userbase.init()
  await assert.rejects(
    () => auth.init({ appId: 'app-1', endpoint: 123 }),
    (err) => err.name === 'EndpointMustBeString' && err.status === 400
  )

  await assert.rejects(
    () => auth.init({ appId: 'app-1', endpoint: '   ' }),
    (err) => err.name === 'EndpointCannotBeBlank' && err.status === 400
  )

  // Successful init() with endpoint option
  const session = await auth.init({ appId: 'app-1', endpoint: 'https://selfhosted.example.com' })
  assert.deepStrictEqual(session, {})
  assert.strictEqual(config.getEndpoint(), 'https://selfhosted.example.com/v1')

  // Idempotent init() with endpoint omitted preserves configured endpoint
  const session2 = await auth.init({ appId: 'app-1' })
  assert.deepStrictEqual(session2, {})
  assert.strictEqual(config.getEndpoint(), 'https://selfhosted.example.com/v1')

  console.log('PASS userbase-js endpoint configuration and init() validation')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
