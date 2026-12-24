const isTruthyEnv = (val) => val === '1' || val === 'true' || val === 'TRUE'

const isSelfHosted = () => isTruthyEnv(process.env.USERBASE_SELF_HOSTED)

const isSqliteBackend = () => (process.env.USERBASE_STORAGE_BACKEND || '').trim().toLowerCase() === 'sqlite'

const isSelfHostedExportEnabled = () => isTruthyEnv(process.env.USERBASE_ENABLE_SELF_HOSTED_EXPORT)

const isAdminSignupExplicitlyAllowed = () => isTruthyEnv(process.env.USERBASE_ALLOW_ADMIN_SIGNUP)

const isEphemeralDataAllowed = () => (
  isTruthyEnv(process.env.USERBASE_ALLOW_EPHEMERAL_DATA) ||
  isTruthyEnv(process.env.USERBASE_ALLOW_EPHEMERAL_STORAGE)
)

const getSqlitePath = () => {
  const configured = process.env.USERBASE_SQLITE_PATH
  if (configured && configured.trim()) return configured.trim()
  return '/data/userbase.db'
}

const getImportUrl = () => {
  const forceUrl = process.env.USERBASE_FORCE_IMPORT_URL
  if (forceUrl && forceUrl.trim()) {
    return { url: forceUrl.trim(), force: true }
  }
  const importUrl = process.env.USERBASE_IMPORT_URL
  if (importUrl && importUrl.trim()) {
    return { url: importUrl.trim(), force: false }
  }
  return null
}

const getImportSha256 = () => {
  const sha = process.env.USERBASE_IMPORT_SHA256
  return sha && sha.trim() ? sha.trim().toLowerCase() : null
}

const isAdminWritesFrozen = (admin) => {
  if (!admin) return false
  if (!isSelfHostedExportEnabled()) return false
  return Boolean(admin['export-frozen'])
}

export default {
  isTruthyEnv,
  isSelfHosted,
  isSqliteBackend,
  isSelfHostedExportEnabled,
  isAdminSignupExplicitlyAllowed,
  isEphemeralDataAllowed,
  getSqlitePath,
  getImportUrl,
  getImportSha256,
  isAdminWritesFrozen,
}
