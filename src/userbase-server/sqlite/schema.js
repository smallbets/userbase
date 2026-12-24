// Schema definitions for the 12 DynamoDB-equivalent tables + 1 blobs table (13 total)

const TABLE_SPECS = [
  {
    suffix: 'deleted-admins',
    sqlTable: 'deleted_admins',
    pk: { attr: 'admin-id', col: 'admin_id', type: 'S' },
    sk: null,
    indexes: {},
    ttl: false,
    binaryCols: [],
  },
  {
    suffix: 'deleted-apps',
    sqlTable: 'deleted_apps',
    pk: { attr: 'app-id', col: 'app_id', type: 'S' },
    sk: null,
    indexes: {},
    ttl: false,
    binaryCols: [],
  },
  {
    suffix: 'deleted-users',
    sqlTable: 'deleted_users',
    pk: { attr: 'user-id', col: 'user_id', type: 'S' },
    sk: null,
    indexes: {},
    ttl: false,
    binaryCols: [],
  },
  {
    suffix: 'admin-access-tokens',
    sqlTable: 'admin_access_tokens',
    pk: { attr: 'admin-id', col: 'admin_id', type: 'S' },
    sk: { attr: 'label', col: 'label', type: 'S' },
    indexes: {
      AccessTokenIndex: {
        pk: { attr: 'access-token', col: 'access_token', type: 'S' },
        sk: null,
      },
    },
    ttl: false,
    binaryCols: [],
  },
  {
    suffix: 'user-databases',
    sqlTable: 'user_databases',
    pk: { attr: 'user-id', col: 'user_id', type: 'S' },
    sk: { attr: 'database-name-hash', col: 'database_name_hash', type: 'S' },
    indexes: {
      UserDatabaseIdIndex: {
        pk: { attr: 'database-id', col: 'database_id', type: 'S' },
        sk: { attr: 'user-id', col: 'user_id', type: 'S' },
      },
    },
    ttl: true,
    binaryCols: [],
  },
  {
    suffix: 'domain-whitelist',
    sqlTable: 'domain_whitelist',
    pk: { attr: 'app-id', col: 'app_id', type: 'S' },
    sk: { attr: 'domain', col: 'domain', type: 'S' },
    indexes: {},
    ttl: false,
    binaryCols: [],
  },
  {
    suffix: 'transactions',
    sqlTable: 'transactions',
    pk: { attr: 'database-id', col: 'database_id', type: 'S' },
    sk: { attr: 'sequence-no', col: 'sequence_no', type: 'N' },
    indexes: {},
    ttl: false,
    binaryCols: [],
  },
  {
    suffix: 'databases',
    sqlTable: 'databases',
    pk: { attr: 'database-id', col: 'database_id', type: 'S' },
    sk: null,
    indexes: {
      ShareTokenIdReadOnlyIndex: {
        pk: { attr: 'share-token-id-read-only', col: 'share_token_id_read_only', type: 'S' },
        sk: null,
      },
      ShareTokenIdWriteIndex: {
        pk: { attr: 'share-token-id-write', col: 'share_token_id_write', type: 'S' },
        sk: null,
      },
    },
    ttl: false,
    binaryCols: [],
  },
  {
    suffix: 'sessions',
    sqlTable: 'sessions',
    pk: { attr: 'session-id', col: 'session_id', type: 'S' },
    sk: null,
    indexes: {
      AuthTokenIndex: {
        pk: { attr: 'auth-token', col: 'auth_token', type: 'S' },
        sk: null,
      },
    },
    ttl: true,
    binaryCols: [],
  },
  {
    suffix: 'users',
    sqlTable: 'users',
    pk: { attr: 'username', col: 'username', type: 'S' },
    sk: { attr: 'app-id', col: 'app_id', type: 'S' },
    indexes: {
      UserIdIndex: {
        pk: { attr: 'user-id', col: 'user_id', type: 'S' },
        sk: null,
      },
      AppIdIndex: {
        pk: { attr: 'app-id', col: 'app_id', type: 'S' },
        sk: null,
      },
    },
    ttl: false,
    binaryCols: [
      { attr: 'password-token', col: 'password_token' },
      { attr: 'temp-password-token', col: 'temp_password_token' },
    ],
  },
  {
    suffix: 'apps',
    sqlTable: 'apps',
    pk: { attr: 'admin-id', col: 'admin_id', type: 'S' },
    sk: { attr: 'app-name', col: 'app_name', type: 'S' },
    indexes: {
      AppIdIndex: {
        pk: { attr: 'app-id', col: 'app_id', type: 'S' },
        sk: null,
      },
    },
    ttl: false,
    binaryCols: [],
  },
  {
    suffix: 'admins',
    sqlTable: 'admins',
    pk: { attr: 'email', col: 'email', type: 'S' },
    sk: null,
    indexes: {
      AdminIdIndex: {
        pk: { attr: 'admin-id', col: 'admin_id', type: 'S' },
        sk: null,
      },
    },
    ttl: false,
    binaryCols: [],
  },
]

const DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS admins (
    email TEXT PRIMARY KEY,
    admin_id TEXT,
    data_json TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_admins_admin_id ON admins (admin_id, email)`,

  `CREATE TABLE IF NOT EXISTS admin_access_tokens (
    admin_id TEXT NOT NULL,
    label TEXT NOT NULL,
    access_token TEXT,
    data_json TEXT NOT NULL,
    PRIMARY KEY (admin_id, label)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_admin_access_tokens_token ON admin_access_tokens (access_token, admin_id, label)`,

  `CREATE TABLE IF NOT EXISTS apps (
    admin_id TEXT NOT NULL,
    app_name TEXT NOT NULL,
    app_id TEXT,
    data_json TEXT NOT NULL,
    PRIMARY KEY (admin_id, app_name)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_apps_app_id ON apps (app_id, admin_id, app_name)`,

  `CREATE TABLE IF NOT EXISTS domain_whitelist (
    app_id TEXT NOT NULL,
    domain TEXT NOT NULL,
    data_json TEXT NOT NULL,
    PRIMARY KEY (app_id, domain)
  )`,

  `CREATE TABLE IF NOT EXISTS users (
    username TEXT NOT NULL,
    app_id TEXT NOT NULL,
    user_id TEXT,
    password_token BLOB,
    temp_password_token BLOB,
    data_json TEXT NOT NULL,
    PRIMARY KEY (username, app_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_users_user_id ON users (user_id, username, app_id)`,
  `CREATE INDEX IF NOT EXISTS idx_users_app_id ON users (app_id, username)`,

  `CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    auth_token TEXT,
    ttl INTEGER,
    data_json TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_auth_token ON sessions (auth_token, session_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_ttl ON sessions (ttl)`,

  `CREATE TABLE IF NOT EXISTS databases (
    database_id TEXT PRIMARY KEY,
    share_token_id_read_only TEXT,
    share_token_id_write TEXT,
    data_json TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_databases_share_ro ON databases (share_token_id_read_only, database_id)`,
  `CREATE INDEX IF NOT EXISTS idx_databases_share_rw ON databases (share_token_id_write, database_id)`,

  `CREATE TABLE IF NOT EXISTS user_databases (
    user_id TEXT NOT NULL,
    database_name_hash TEXT NOT NULL,
    database_id TEXT,
    ttl INTEGER,
    data_json TEXT NOT NULL,
    PRIMARY KEY (user_id, database_name_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_databases_db_user ON user_databases (database_id, user_id, database_name_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_user_databases_ttl ON user_databases (ttl)`,

  `CREATE TABLE IF NOT EXISTS transactions (
    database_id TEXT NOT NULL,
    sequence_no INTEGER NOT NULL,
    data_json TEXT NOT NULL,
    PRIMARY KEY (database_id, sequence_no)
  )`,

  `CREATE TABLE IF NOT EXISTS deleted_users (
    user_id TEXT PRIMARY KEY,
    data_json TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS deleted_apps (
    app_id TEXT PRIMARY KEY,
    data_json TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS deleted_admins (
    admin_id TEXT PRIMARY KEY,
    data_json TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS blobs (
    bucket TEXT NOT NULL,
    key TEXT NOT NULL,
    body BLOB NOT NULL,
    size INTEGER NOT NULL,
    last_modified TEXT NOT NULL,
    PRIMARY KEY (bucket, key)
  )`,
]

// Precompute metadata helpers on each table spec
const BY_SUFFIX = {}
for (let i = 0; i < TABLE_SPECS.length; i++) {
  const spec = TABLE_SPECS[i]
  const colMap = new Map()
  colMap.set(spec.pk.col, spec.pk)
  if (spec.sk) colMap.set(spec.sk.col, spec.sk)
  const indexNames = Object.keys(spec.indexes)
  for (let j = 0; j < indexNames.length; j++) {
    const idx = spec.indexes[indexNames[j]]
    if (!colMap.has(idx.pk.col)) colMap.set(idx.pk.col, idx.pk)
    if (idx.sk && !colMap.has(idx.sk.col)) colMap.set(idx.sk.col, idx.sk)
  }
  if (spec.ttl) {
    colMap.set('ttl', { attr: 'ttl', col: 'ttl', type: 'N' })
  }
  for (let j = 0; j < spec.binaryCols.length; j++) {
    const binCol = spec.binaryCols[j]
    colMap.set(binCol.col, { attr: binCol.attr, col: binCol.col, type: 'B' })
  }
  spec.allCols = Array.from(colMap.values())
  spec.binaryAttrSet = new Set(spec.binaryCols.map(b => b.attr))
  BY_SUFFIX[spec.suffix] = spec
}

const resolveTableSpec = (tableName) => {
  if (!tableName || typeof tableName !== 'string') {
    throw new Error(`Invalid TableName: ${tableName}`)
  }
  if (BY_SUFFIX[tableName]) return BY_SUFFIX[tableName]

  for (let i = 0; i < TABLE_SPECS.length; i++) {
    const spec = TABLE_SPECS[i]
    if (tableName === spec.suffix || tableName.endsWith('-' + spec.suffix)) {
      return spec
    }
  }
  throw new Error(`Unknown DynamoDB table name for SQLite backend: ${tableName}`)
}

// Returns the exact deduplicated key columns that define DynamoDB's LastEvaluatedKey & deterministic sort order
const getKeyColumns = (spec, indexName) => {
  const cols = []
  const seen = new Set()
  const add = (colDef) => {
    if (!colDef || seen.has(colDef.col)) return
    seen.add(colDef.col)
    cols.push(colDef)
  }

  if (indexName) {
    const idx = spec.indexes[indexName]
    if (!idx) {
      throw new Error(`Unknown IndexName "${indexName}" on table "${spec.sqlTable}"`)
    }
    add(idx.pk)
    add(idx.sk)
  }
  add(spec.pk)
  add(spec.sk)
  return cols
}

const applyPragmas = (db, { isNew = false } = {}) => {
  if (isNew) {
    // auto_vacuum must be set before creating tables on a new DB
    db.pragma('auto_vacuum = INCREMENTAL')
  }
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('busy_timeout = 5000')
}

const initializeSchema = (db) => {
  const existingTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
  const isNew = existingTables.length === 0
  applyPragmas(db, { isNew })

  const createAll = db.transaction(() => {
    for (let i = 0; i < DDL_STATEMENTS.length; i++) {
      db.exec(DDL_STATEMENTS[i])
    }
  })
  createAll()
}

export default {
  TABLE_SPECS,
  DDL_STATEMENTS,
  resolveTableSpec,
  getKeyColumns,
  applyPragmas,
  initializeSchema,
}
