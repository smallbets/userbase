const DEFAULT_MAX_KEYS = 1000

const toBuffer = (body) => {
  if (body === undefined || body === null) return Buffer.alloc(0)
  if (Buffer.isBuffer(body)) return body
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  }
  return Buffer.from(body)
}

// Compute exclusive UTF-8/UTF-16 upper bound string for B-tree prefix range scan
const getPrefixUpperBound = (prefix) => {
  if (!prefix) return null
  const buf = Buffer.from(prefix, 'utf8')
  let i = buf.length - 1
  while (i >= 0 && buf[i] === 0xff) {
    i -= 1
  }
  if (i < 0) return null
  const upper = Buffer.alloc(i + 1)
  buf.copy(upper, 0, 0, i + 1)
  upper[i] += 1
  return upper.toString('utf8')
}

const createSqliteS3Client = (db) => {
  const putStmt = db.prepare(
    'INSERT OR REPLACE INTO blobs (bucket, key, body, size, last_modified) VALUES (?, ?, ?, ?, ?)'
  )
  const getStmt = db.prepare(
    'SELECT body, size, last_modified FROM blobs WHERE bucket = ? AND key = ?'
  )
  const deleteStmt = db.prepare(
    'DELETE FROM blobs WHERE bucket = ? AND key = ?'
  )
  const deleteManyTx = db.transaction((bucket, objects) => {
    const deleted = []
    for (let i = 0; i < objects.length; i++) {
      const obj = objects[i]
      if (!obj || typeof obj.Key !== 'string') continue
      deleteStmt.run(bucket, obj.Key)
      deleted.push({ Key: obj.Key })
    }
    return deleted
  }).immediate

  const putObjectSync = (params) => {
    const bucket = params.Bucket
    const key = params.Key
    const body = toBuffer(params.Body)
    const nowIso = new Date().toISOString()
    putStmt.run(bucket, key, body, body.length, nowIso)
    return {
      Bucket: bucket,
      Key: key,
    }
  }

  const getObjectSync = (params) => {
    const row = getStmt.get(params.Bucket, params.Key)
    if (!row) {
      const err = new Error('The specified key does not exist.')
      err.name = 'NoSuchKey'
      err.code = 'NoSuchKey'
      err.statusCode = 404
      throw err
    }
    return {
      Body: Buffer.isBuffer(row.body) ? Buffer.from(row.body) : Buffer.from(row.body),
      ContentLength: row.size,
      LastModified: new Date(row.last_modified),
    }
  }

  const listObjectsV2Sync = (params) => {
    const bucket = params.Bucket
    const prefix = params.Prefix || ''
    const maxKeys = (typeof params.MaxKeys === 'number' && params.MaxKeys > 0)
      ? Math.min(params.MaxKeys, DEFAULT_MAX_KEYS)
      : DEFAULT_MAX_KEYS
    const continuationToken = params.ContinuationToken || null

    const where = ['bucket = ?']
    const bind = [bucket]

    if (prefix) {
      where.push('key >= ?')
      bind.push(prefix)
      const upper = getPrefixUpperBound(prefix)
      if (upper !== null) {
        where.push('key < ?')
        bind.push(upper)
      }
    }

    if (continuationToken) {
      where.push('key > ?')
      bind.push(continuationToken)
    }

    const sql = `SELECT key, size, last_modified FROM blobs WHERE ${where.join(' AND ')} ORDER BY key ASC LIMIT ?`
    bind.push(maxKeys + 1)

    const rows = db.prepare(sql).all(...bind)
    const isTruncated = rows.length > maxKeys
    const pageRows = isTruncated ? rows.slice(0, maxKeys) : rows

    const contents = pageRows.map(r => ({
      Key: r.key,
      Size: r.size,
      LastModified: new Date(r.last_modified),
    }))

    const response = {
      Name: bucket,
      Prefix: prefix,
      KeyCount: contents.length,
      MaxKeys: maxKeys,
      IsTruncated: isTruncated,
      Contents: contents,
    }

    if (isTruncated && contents.length > 0) {
      response.NextContinuationToken = contents[contents.length - 1].Key
    }

    return response
  }

  const deleteObjectsSync = (params) => {
    const bucket = params.Bucket
    const objects = (params.Delete && params.Delete.Objects) || []
    const deleted = deleteManyTx(bucket, objects)
    return {
      Deleted: deleted,
      Errors: [],
    }
  }

  const wrapAsync = (fn) => (params) => ({
    promise: async () => fn(params),
  })

  return {
    upload: wrapAsync(putObjectSync),
    putObject: wrapAsync(putObjectSync),
    getObject: wrapAsync(getObjectSync),
    listObjectsV2: wrapAsync(listObjectsV2Sync),
    deleteObjects: wrapAsync(deleteObjectsSync),
  }
}

export default createSqliteS3Client
