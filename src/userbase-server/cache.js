const DEFAULT_USER_CACHE_MAX_ENTRIES = 10000
const DEFAULT_USER_CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes

const DEFAULT_DATABASE_CACHE_MAX_ENTRIES = 20000
const DEFAULT_DATABASE_CACHE_TTL_MS = 10 * 60 * 1000 // 10 minutes

const DEFAULT_USER_DATABASES_BY_USER_MAX_ENTRIES = 5000
const DEFAULT_USER_DATABASES_BY_USER_TTL_MS = 5 * 60 * 1000 // 5 minutes

const DEFAULT_USER_DATABASES_BY_DB_MAX_ENTRIES = 20000
const DEFAULT_USER_DATABASES_BY_DB_TTL_MS = 5 * 60 * 1000 // 5 minutes

const DEFAULT_APP_CACHE_MAX_ENTRIES = 5000
const DEFAULT_APP_CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes

const DEFAULT_ADMIN_CACHE_MAX_ENTRIES = 5000
const DEFAULT_ADMIN_CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes

const DEFAULT_DOMAIN_WHITELIST_CACHE_MAX_ENTRIES = 5000
const DEFAULT_DOMAIN_WHITELIST_CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes

const isCacheDisabled = () => process.env.USERBASE_DISABLE_CACHE === '1'

const resolveTtlMs = (defaultTtlMs) => {
  if (process.env.USERBASE_CACHE_TTL_MS !== undefined) {
    const parsed = Number(process.env.USERBASE_CACHE_TTL_MS)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return defaultTtlMs
}

class LruTtlCache {
  constructor({ maxEntries, ttlMs }) {
    this.maxEntries = maxEntries
    this.defaultTtlMs = ttlMs
    this.store = new Map()
    this.version = 0
    this.hits = 0
    this.misses = 0
  }

  getVersion() {
    return this.version
  }

  peek(key) {
    if (isCacheDisabled()) return undefined
    const entry = this.store.get(key)
    if (!entry) return undefined
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key)
      return undefined
    }
    return entry.value
  }

  get(key) {
    if (isCacheDisabled()) {
      this.misses += 1
      return undefined
    }

    const entry = this.store.get(key)
    if (!entry) {
      this.misses += 1
      return undefined
    }

    if (Date.now() > entry.expiresAt) {
      this.store.delete(key)
      this.misses += 1
      return undefined
    }

    // Refresh recency for LRU eviction
    this.store.delete(key)
    this.store.set(key, entry)
    this.hits += 1
    return entry.value
  }

  set(key, value) {
    if (isCacheDisabled()) return

    if (this.store.has(key)) {
      this.store.delete(key)
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value
      this.store.delete(oldestKey)
    }

    this.store.set(key, {
      value,
      expiresAt: Date.now() + resolveTtlMs(this.defaultTtlMs),
    })
  }

  setIfUnchanged(key, value, expectedVersion) {
    if (this.version !== expectedVersion) return false
    this.set(key, value)
    return true
  }

  delete(key) {
    this.version += 1
    this.store.delete(key)
  }

  clear() {
    this.version += 1
    this.store.clear()
    this.hits = 0
    this.misses = 0
  }

  get size() {
    return this.store.size
  }

  getStats() {
    return {
      size: this.store.size,
      hits: this.hits,
      misses: this.misses,
      maxEntries: this.maxEntries,
      ttlMs: resolveTtlMs(this.defaultTtlMs),
    }
  }
}

const makeUsernameKey = (appId, username) => `${appId}\0${username}`

const userMetadataById = new LruTtlCache({
  maxEntries: DEFAULT_USER_CACHE_MAX_ENTRIES,
  ttlMs: DEFAULT_USER_CACHE_TTL_MS,
})

const userMetadataByAppAndUsername = new LruTtlCache({
  maxEntries: DEFAULT_USER_CACHE_MAX_ENTRIES,
  ttlMs: DEFAULT_USER_CACHE_TTL_MS,
})

const databaseMetadataById = new LruTtlCache({
  maxEntries: DEFAULT_DATABASE_CACHE_MAX_ENTRIES,
  ttlMs: DEFAULT_DATABASE_CACHE_TTL_MS,
})

const userDatabasesByUserId = new LruTtlCache({
  maxEntries: DEFAULT_USER_DATABASES_BY_USER_MAX_ENTRIES,
  ttlMs: DEFAULT_USER_DATABASES_BY_USER_TTL_MS,
})

const userDatabasesByDbId = new LruTtlCache({
  maxEntries: DEFAULT_USER_DATABASES_BY_DB_MAX_ENTRIES,
  ttlMs: DEFAULT_USER_DATABASES_BY_DB_TTL_MS,
})

const appById = new LruTtlCache({
  maxEntries: DEFAULT_APP_CACHE_MAX_ENTRIES,
  ttlMs: DEFAULT_APP_CACHE_TTL_MS,
})

const adminById = new LruTtlCache({
  maxEntries: DEFAULT_ADMIN_CACHE_MAX_ENTRIES,
  ttlMs: DEFAULT_ADMIN_CACHE_TTL_MS,
})

const domainWhitelistByAppId = new LruTtlCache({
  maxEntries: DEFAULT_DOMAIN_WHITELIST_CACHE_MAX_ENTRIES,
  ttlMs: DEFAULT_DOMAIN_WHITELIST_CACHE_TTL_MS,
})

const buildUserDatabasesByUserEntry = (items) => {
  const byDbNameHash = new Map()
  const byDbId = new Map()
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    byDbNameHash.set(item['database-name-hash'], item)
    byDbId.set(item['database-id'], item)
  }
  return { items, byDbNameHash, byDbId }
}

const buildUserDatabasesByDbEntry = (items) => {
  const byUserId = new Map()
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    byUserId.set(item['user-id'], item)
  }
  return { items, byUserId }
}

const invalidateUser = ({ userId, appId, username, previousUsername } = {}) => {
  let resolvedAppId = appId
  let resolvedUsername = username

  if (userId) {
    const cached = userMetadataById.peek(userId)
    if (cached) {
      if (!resolvedAppId) resolvedAppId = cached['app-id']
      if (cached['username']) {
        userMetadataByAppAndUsername.delete(makeUsernameKey(cached['app-id'], cached['username']))
      }
    }
    userMetadataById.delete(userId)
  }

  if (resolvedAppId && resolvedUsername) {
    const normalized = resolvedUsername.toLowerCase()
    const cachedByName = userMetadataByAppAndUsername.peek(makeUsernameKey(resolvedAppId, normalized))
    if (cachedByName && cachedByName['user-id']) {
      userMetadataById.delete(cachedByName['user-id'])
    }
    userMetadataByAppAndUsername.delete(makeUsernameKey(resolvedAppId, normalized))
    if (normalized !== resolvedUsername) {
      userMetadataByAppAndUsername.delete(makeUsernameKey(resolvedAppId, resolvedUsername))
    }
  }

  if (resolvedAppId && previousUsername) {
    const normalizedPrev = previousUsername.toLowerCase()
    userMetadataByAppAndUsername.delete(makeUsernameKey(resolvedAppId, normalizedPrev))
    if (normalizedPrev !== previousUsername) {
      userMetadataByAppAndUsername.delete(makeUsernameKey(resolvedAppId, previousUsername))
    }
  }
}

const invalidateDatabase = (dbId) => {
  if (!dbId) return
  databaseMetadataById.delete(dbId)
}

const invalidateUserDatabase = (userId, dbId) => {
  if (userId) {
    userDatabasesByUserId.delete(userId)
  }
  if (dbId) {
    userDatabasesByDbId.delete(dbId)
  }
}

const invalidateAllUserDatabasesForDb = (dbId) => {
  if (!dbId) return
  const cached = userDatabasesByDbId.peek(dbId)
  if (cached && cached.items) {
    for (let i = 0; i < cached.items.length; i++) {
      const userId = cached.items[i]['user-id']
      if (userId) userDatabasesByUserId.delete(userId)
    }
  }
  userDatabasesByDbId.delete(dbId)
}

const invalidateApp = (appId) => {
  if (!appId) return
  appById.delete(appId)
}

const invalidateAppByAdminAndName = (adminId, appName) => {
  if (!adminId || !appName) {
    appById.clear()
    return
  }
  let evicted = false
  for (const [key, entry] of appById.store.entries()) {
    const val = entry && entry.value
    if (val && val['admin-id'] === adminId && val['app-name'] === appName) {
      appById.delete(key)
      evicted = true
    }
  }
  if (!evicted) {
    // Still bump version so any concurrent in-flight read cannot cache stale data
    appById.version += 1
  }
}

const invalidateAdmin = (adminId) => {
  if (!adminId) return
  adminById.delete(adminId)
}

const invalidateDomainWhitelist = (appId) => {
  if (!appId) return
  domainWhitelistByAppId.delete(appId)
}

const clearAll = () => {
  userMetadataById.clear()
  userMetadataByAppAndUsername.clear()
  databaseMetadataById.clear()
  userDatabasesByUserId.clear()
  userDatabasesByDbId.clear()
  appById.clear()
  adminById.clear()
  domainWhitelistByAppId.clear()
}

const getStats = () => ({
  disabled: isCacheDisabled(),
  userMetadataById: userMetadataById.getStats(),
  userMetadataByAppAndUsername: userMetadataByAppAndUsername.getStats(),
  databaseMetadataById: databaseMetadataById.getStats(),
  userDatabasesByUserId: userDatabasesByUserId.getStats(),
  userDatabasesByDbId: userDatabasesByDbId.getStats(),
  appById: appById.getStats(),
  adminById: adminById.getStats(),
  domainWhitelistByAppId: domainWhitelistByAppId.getStats(),
})

export default {
  LruTtlCache,
  makeUsernameKey,
  userMetadataById,
  userMetadataByAppAndUsername,
  databaseMetadataById,
  userDatabasesByUserId,
  userDatabasesByDbId,
  appById,
  adminById,
  domainWhitelistByAppId,
  buildUserDatabasesByUserEntry,
  buildUserDatabasesByDbEntry,
  invalidateUser,
  invalidateDatabase,
  invalidateUserDatabase,
  invalidateAllUserDatabasesForDb,
  invalidateApp,
  invalidateAppByAdminAndName,
  invalidateAdmin,
  invalidateDomainWhitelist,
  clearAll,
  getStats,
}
