import schema from './schema'
import codec from './codec'
import expressions from './expressions'

const DEFAULT_SCAN_PAGE_BYTES = 1024 * 1024 // 1 MB (DynamoDB page size limit)

const nowEpochSeconds = () => Math.floor(Date.now() / 1000)

const makeConditionalCheckError = () => {
  const err = new Error('The conditional request failed')
  err.name = 'ConditionalCheckFailedException'
  err.code = 'ConditionalCheckFailedException'
  err.statusCode = 400
  return err
}

const makeTransactionCanceledError = (reasons) => {
  const err = new Error(`Transaction cancelled, please refer cancellation reasons for specific reasons [${reasons.join(', ')}]`)
  err.name = 'TransactionCanceledException'
  err.code = 'TransactionCanceledException'
  err.statusCode = 400
  err.CancellationReasons = reasons.map(r => ({ Code: r }))
  return err
}

const isExpiredItem = (spec, item, nowSec) => {
  if (!spec.ttl || !item) return false
  return typeof item.ttl === 'number' && item.ttl <= nowSec
}

const normalizeKeyParam = (colDef, val) => {
  if (val === undefined || val === null) {
    throw new Error(`Missing key value for attribute "${colDef.attr}"`)
  }
  if (colDef.type === 'N') {
    const num = Number(val)
    if (!Number.isFinite(num)) {
      throw new Error(`Invalid numeric key value for "${colDef.attr}": ${val}`)
    }
    return num
  }
  return String(val)
}

const buildLastEvaluatedKey = (keyCols, item) => {
  const key = {}
  for (let i = 0; i < keyCols.length; i++) {
    const colDef = keyCols[i]
    key[colDef.attr] = item[colDef.attr]
  }
  return key
}

const createSqliteDdbClient = (db) => {
  const stmtCache = new Map()

  const prepare = (sql) => {
    let stmt = stmtCache.get(sql)
    if (!stmt) {
      stmt = db.prepare(sql)
      stmtCache.set(sql, stmt)
    }
    return stmt
  }

  const getRowByKey = (spec, keyObj, nowSec) => {
    const pkVal = normalizeKeyParam(spec.pk, keyObj[spec.pk.attr])
    let row
    if (spec.sk) {
      const skVal = normalizeKeyParam(spec.sk, keyObj[spec.sk.attr])
      const sql = `SELECT * FROM ${spec.sqlTable} WHERE ${spec.pk.col} = ? AND ${spec.sk.col} = ?`
      row = prepare(sql).get(pkVal, skVal)
    } else {
      const sql = `SELECT * FROM ${spec.sqlTable} WHERE ${spec.pk.col} = ?`
      row = prepare(sql).get(pkVal)
    }
    if (!row) return null
    const item = codec.deserializeRowForTable(spec, row)
    if (isExpiredItem(spec, item, nowSec)) return null
    return item
  }

  const upsertItemRow = (spec, item) => {
    const row = codec.serializeItemForTable(spec, item)
    const cols = spec.allCols.map(c => c.col).concat(['data_json'])
    const placeholders = cols.map(() => '?').join(', ')
    const sql = `INSERT OR REPLACE INTO ${spec.sqlTable} (${cols.join(', ')}) VALUES (${placeholders})`
    const values = cols.map(c => row[c])
    prepare(sql).run(...values)
  }

  const deleteRowByKey = (spec, keyObj) => {
    const pkVal = normalizeKeyParam(spec.pk, keyObj[spec.pk.attr])
    if (spec.sk) {
      const skVal = normalizeKeyParam(spec.sk, keyObj[spec.sk.attr])
      const sql = `DELETE FROM ${spec.sqlTable} WHERE ${spec.pk.col} = ? AND ${spec.sk.col} = ?`
      prepare(sql).run(pkVal, skVal)
    } else {
      const sql = `DELETE FROM ${spec.sqlTable} WHERE ${spec.pk.col} = ?`
      prepare(sql).run(pkVal)
    }
  }

  const checkCondition = (params, existingItem) => {
    if (!params.ConditionExpression) return true
    return expressions.evaluateCondition(
      params.ConditionExpression,
      existingItem,
      params.ExpressionAttributeNames,
      params.ExpressionAttributeValues
    )
  }

  const getSync = (params) => {
    const spec = schema.resolveTableSpec(params.TableName)
    const nowSec = nowEpochSeconds()
    const item = getRowByKey(spec, params.Key, nowSec)
    if (!item) return {}
    const out = params.ProjectionExpression
      ? expressions.applyProjectionExpression(params.ProjectionExpression, item, params.ExpressionAttributeNames)
      : item
    return { Item: out }
  }

  const putSync = (params) => {
    const spec = schema.resolveTableSpec(params.TableName)
    const runTx = db.transaction(() => {
      const nowSec = nowEpochSeconds()
      const existing = getRowByKey(spec, params.Item, nowSec)
      if (!checkCondition(params, existing)) {
        throw makeConditionalCheckError()
      }
      upsertItemRow(spec, params.Item)
      if (params.ReturnValues === 'ALL_OLD' && existing) {
        return { Attributes: existing }
      }
      return {}
    }).immediate
    return runTx()
  }

  const updateSync = (params) => {
    const spec = schema.resolveTableSpec(params.TableName)
    const runTx = db.transaction(() => {
      const nowSec = nowEpochSeconds()
      const existing = getRowByKey(spec, params.Key, nowSec)
      if (!checkCondition(params, existing)) {
        throw makeConditionalCheckError()
      }

      const oldCopy = existing ? codec.cleanValue(existing) : null
      const baseItem = existing
        ? codec.cleanValue(existing)
        : codec.cleanValue(params.Key)

      const { item: nextItem, updatedNew, updatedOld } = params.UpdateExpression
        ? expressions.applyUpdateExpression(
          params.UpdateExpression,
          baseItem,
          params.ExpressionAttributeNames,
          params.ExpressionAttributeValues
        )
        : { item: baseItem, updatedNew: {}, updatedOld: {} }

      // Ensure PK/SK remain present on item
      nextItem[spec.pk.attr] = normalizeKeyParam(spec.pk, params.Key[spec.pk.attr])
      if (spec.sk) {
        nextItem[spec.sk.attr] = normalizeKeyParam(spec.sk, params.Key[spec.sk.attr])
      }

      upsertItemRow(spec, nextItem)

      const rv = params.ReturnValues || 'NONE'
      if (rv === 'ALL_NEW') return { Attributes: nextItem }
      if (rv === 'UPDATED_NEW') return { Attributes: updatedNew }
      if (rv === 'ALL_OLD') return oldCopy ? { Attributes: oldCopy } : {}
      if (rv === 'UPDATED_OLD') return { Attributes: updatedOld }
      return {}
    }).immediate
    return runTx()
  }

  const deleteSync = (params) => {
    const spec = schema.resolveTableSpec(params.TableName)
    const runTx = db.transaction(() => {
      const nowSec = nowEpochSeconds()
      const existing = getRowByKey(spec, params.Key, nowSec)
      if (!checkCondition(params, existing)) {
        throw makeConditionalCheckError()
      }
      deleteRowByKey(spec, params.Key)
      if (params.ReturnValues === 'ALL_OLD' && existing) {
        return { Attributes: existing }
      }
      return {}
    }).immediate
    return runTx()
  }

  const querySync = (params) => {
    const spec = schema.resolveTableSpec(params.TableName)
    const indexName = params.IndexName || null
    const indexDef = indexName ? spec.indexes[indexName] : null
    if (indexName && !indexDef) {
      throw new Error(`Unknown IndexName "${indexName}" on table "${spec.sqlTable}"`)
    }

    const pkCol = indexDef ? indexDef.pk : spec.pk
    const skCol = indexDef ? indexDef.sk : spec.sk
    const keyCols = schema.getKeyColumns(spec, indexName)

    const resolvedKeyConds = expressions.resolveKeyConditions(
      params.KeyConditionExpression,
      params.ExpressionAttributeNames,
      params.ExpressionAttributeValues
    )

    let pkCond = null
    let skCond = null
    for (let i = 0; i < resolvedKeyConds.length; i++) {
      const c = resolvedKeyConds[i]
      if (c.attr === pkCol.attr && c.op === '=') {
        pkCond = c
      } else if (skCol && c.attr === skCol.attr) {
        skCond = c
      } else {
        throw new Error(`Unsupported key condition attribute "${c.attr}" (op "${c.op}") on ${spec.sqlTable}${indexName ? '.' + indexName : ''}`)
      }
    }

    if (!pkCond) {
      throw new Error(`KeyConditionExpression missing equality on partition key "${pkCol.attr}"`)
    }

    const forward = params.ScanIndexForward !== false
    const dir = forward ? 'ASC' : 'DESC'
    const cursorOp = forward ? '>' : '<'

    const whereClauses = [`${pkCol.col} = ?`]
    const bindValues = [normalizeKeyParam(pkCol, pkCond.value)]

    if (skCond) {
      whereClauses.push(`${skCol.col} ${skCond.op} ?`)
      bindValues.push(normalizeKeyParam(skCol, skCond.value))
    }

    if (spec.ttl) {
      whereClauses.push(`(ttl IS NULL OR ttl > ?)`)
      bindValues.push(nowEpochSeconds())
    }

    // Ordering columns after fixed equality on pkCol
    const orderCols = keyCols.slice(1)

    if (params.ExclusiveStartKey) {
      // If ExclusiveStartKey partition key does not match, return empty result cleanly
      const startPk = normalizeKeyParam(pkCol, params.ExclusiveStartKey[pkCol.attr])
      if (startPk !== bindValues[0]) {
        return params.Select === 'COUNT'
          ? { Count: 0, ScannedCount: 0 }
          : { Items: [], Count: 0, ScannedCount: 0 }
      }

      if (orderCols.length === 0) {
        return params.Select === 'COUNT'
          ? { Count: 0, ScannedCount: 0 }
          : { Items: [], Count: 0, ScannedCount: 0 }
      } else if (orderCols.length === 1) {
        whereClauses.push(`${orderCols[0].col} ${cursorOp} ?`)
        bindValues.push(normalizeKeyParam(orderCols[0], params.ExclusiveStartKey[orderCols[0].attr]))
      } else {
        const tupleCols = orderCols.map(c => c.col).join(', ')
        const tuplePlaceholders = orderCols.map(() => '?').join(', ')
        whereClauses.push(`(${tupleCols}) ${cursorOp} (${tuplePlaceholders})`)
        for (let i = 0; i < orderCols.length; i++) {
          bindValues.push(normalizeKeyParam(orderCols[i], params.ExclusiveStartKey[orderCols[i].attr]))
        }
      }
    }

    const orderBySql = orderCols.length > 0
      ? `ORDER BY ${orderCols.map(c => `${c.col} ${dir}`).join(', ')}`
      : ''

    const hasExplicitLimit = typeof params.Limit === 'number' && params.Limit > 0
    let sql = `SELECT * FROM ${spec.sqlTable} WHERE ${whereClauses.join(' AND ')} ${orderBySql}`
    if (hasExplicitLimit) {
      sql += ` LIMIT ?`
      bindValues.push(params.Limit + 1)
    }

    const rows = prepare(sql).all(...bindValues)

    let evaluatedRows = rows
    let hasMore = false
    if (hasExplicitLimit) {
      if (rows.length > params.Limit) {
        hasMore = true
        evaluatedRows = rows.slice(0, params.Limit)
      }
    } else {
      // Respect DynamoDB's ~1 MB page boundary on very large unbounded queries
      let accumBytes = 0
      for (let i = 0; i < rows.length; i++) {
        accumBytes += (rows[i].data_json ? rows[i].data_json.length : 0) + 64
        if (i > 0 && accumBytes > DEFAULT_SCAN_PAGE_BYTES) {
          evaluatedRows = rows.slice(0, i)
          hasMore = true
          break
        }
      }
    }

    const matchedItems = []
    for (let i = 0; i < evaluatedRows.length; i++) {
      const item = codec.deserializeRowForTable(spec, evaluatedRows[i])
      if (params.FilterExpression) {
        const ok = expressions.evaluateCondition(
          params.FilterExpression,
          item,
          params.ExpressionAttributeNames,
          params.ExpressionAttributeValues
        )
        if (!ok) continue
      }
      matchedItems.push(item)
    }

    let lastEvaluatedKey
    if (hasMore && evaluatedRows.length > 0) {
      const lastItem = codec.deserializeRowForTable(spec, evaluatedRows[evaluatedRows.length - 1])
      lastEvaluatedKey = buildLastEvaluatedKey(keyCols, lastItem)
    }

    if (params.Select === 'COUNT') {
      const res = { Count: matchedItems.length, ScannedCount: evaluatedRows.length }
      if (lastEvaluatedKey) res.LastEvaluatedKey = lastEvaluatedKey
      return res
    }

    const finalItems = params.ProjectionExpression
      ? matchedItems.map(it => expressions.applyProjectionExpression(
        params.ProjectionExpression,
        it,
        params.ExpressionAttributeNames
      ))
      : matchedItems

    const res = {
      Items: finalItems,
      Count: finalItems.length,
      ScannedCount: evaluatedRows.length,
    }
    if (lastEvaluatedKey) res.LastEvaluatedKey = lastEvaluatedKey
    return res
  }

  const scanSync = (params) => {
    const spec = schema.resolveTableSpec(params.TableName)
    const keyCols = schema.getKeyColumns(spec, null)

    const whereClauses = []
    const bindValues = []

    if (spec.ttl) {
      whereClauses.push(`(ttl IS NULL OR ttl > ?)`)
      bindValues.push(nowEpochSeconds())
    }

    if (params.ExclusiveStartKey) {
      if (keyCols.length === 1) {
        whereClauses.push(`${keyCols[0].col} > ?`)
        bindValues.push(normalizeKeyParam(keyCols[0], params.ExclusiveStartKey[keyCols[0].attr]))
      } else {
        const tupleCols = keyCols.map(c => c.col).join(', ')
        const tuplePlaceholders = keyCols.map(() => '?').join(', ')
        whereClauses.push(`(${tupleCols}) > (${tuplePlaceholders})`)
        for (let i = 0; i < keyCols.length; i++) {
          bindValues.push(normalizeKeyParam(keyCols[i], params.ExclusiveStartKey[keyCols[i].attr]))
        }
      }
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : ''
    const orderBySql = `ORDER BY ${keyCols.map(c => `${c.col} ASC`).join(', ')}`

    const hasExplicitLimit = typeof params.Limit === 'number' && params.Limit > 0
    let sql = `SELECT * FROM ${spec.sqlTable} ${whereSql} ${orderBySql}`
    if (hasExplicitLimit) {
      sql += ` LIMIT ?`
      bindValues.push(params.Limit + 1)
    }

    const rows = prepare(sql).all(...bindValues)

    let evaluatedRows = rows
    let hasMore = false
    if (hasExplicitLimit) {
      if (rows.length > params.Limit) {
        hasMore = true
        evaluatedRows = rows.slice(0, params.Limit)
      }
    } else {
      let accumBytes = 0
      for (let i = 0; i < rows.length; i++) {
        accumBytes += (rows[i].data_json ? rows[i].data_json.length : 0) + 64
        if (i > 0 && accumBytes > DEFAULT_SCAN_PAGE_BYTES) {
          evaluatedRows = rows.slice(0, i)
          hasMore = true
          break
        }
      }
    }

    const matchedItems = []
    for (let i = 0; i < evaluatedRows.length; i++) {
      const item = codec.deserializeRowForTable(spec, evaluatedRows[i])
      if (params.FilterExpression) {
        const ok = expressions.evaluateCondition(
          params.FilterExpression,
          item,
          params.ExpressionAttributeNames,
          params.ExpressionAttributeValues
        )
        if (!ok) continue
      }
      matchedItems.push(item)
    }

    let lastEvaluatedKey
    if (hasMore && evaluatedRows.length > 0) {
      const lastItem = codec.deserializeRowForTable(spec, evaluatedRows[evaluatedRows.length - 1])
      lastEvaluatedKey = buildLastEvaluatedKey(keyCols, lastItem)
    }

    if (params.Select === 'COUNT') {
      const res = { Count: matchedItems.length, ScannedCount: evaluatedRows.length }
      if (lastEvaluatedKey) res.LastEvaluatedKey = lastEvaluatedKey
      return res
    }

    const finalItems = params.ProjectionExpression
      ? matchedItems.map(it => expressions.applyProjectionExpression(
        params.ProjectionExpression,
        it,
        params.ExpressionAttributeNames
      ))
      : matchedItems

    const res = {
      Items: finalItems,
      Count: finalItems.length,
      ScannedCount: evaluatedRows.length,
    }
    if (lastEvaluatedKey) res.LastEvaluatedKey = lastEvaluatedKey
    return res
  }

  const batchGetSync = (params) => {
    const requestItems = params.RequestItems || {}
    const tableNames = Object.keys(requestItems)
    const responses = {}
    const nowSec = nowEpochSeconds()

    for (let t = 0; t < tableNames.length; t++) {
      const tableName = tableNames[t]
      const req = requestItems[tableName]
      const spec = schema.resolveTableSpec(tableName)
      const keys = (req && req.Keys) || []
      const items = []

      for (let k = 0; k < keys.length; k++) {
        const item = getRowByKey(spec, keys[k], nowSec)
        if (!item) continue
        const projected = req.ProjectionExpression
          ? expressions.applyProjectionExpression(req.ProjectionExpression, item, req.ExpressionAttributeNames)
          : item
        items.push(projected)
      }

      responses[tableName] = items
    }

    return {
      Responses: responses,
      UnprocessedKeys: {},
    }
  }

  const transactWriteSync = (params) => {
    const transactItems = (params && params.TransactItems) || []

    const runTx = db.transaction(() => {
      const nowSec = nowEpochSeconds()
      const reasons = []
      const prepared = []
      let anyFailed = false

      // Pass 1: Evaluate ALL conditions against pre-transaction state (exact DynamoDB semantics)
      for (let i = 0; i < transactItems.length; i++) {
        const entry = transactItems[i]
        let opType
        let opParams
        if (entry.Put) {
          opType = 'Put'
          opParams = entry.Put
        } else if (entry.Delete) {
          opType = 'Delete'
          opParams = entry.Delete
        } else if (entry.Update) {
          opType = 'Update'
          opParams = entry.Update
        } else if (entry.ConditionCheck) {
          opType = 'ConditionCheck'
          opParams = entry.ConditionCheck
        } else {
          throw new Error(`Unsupported TransactWrite item at index ${i}`)
        }

        const spec = schema.resolveTableSpec(opParams.TableName)
        const keyObj = opType === 'Put' ? opParams.Item : opParams.Key
        const existing = getRowByKey(spec, keyObj, nowSec)
        const passed = checkCondition(opParams, existing)

        if (!passed) {
          anyFailed = true
          reasons.push('ConditionalCheckFailed')
        } else {
          reasons.push('None')
          prepared.push({ opType, opParams, spec, existing })
        }
      }

      if (anyFailed) {
        throw makeTransactionCanceledError(reasons)
      }

      // Pass 2: Apply all writes atomically inside BEGIN IMMEDIATE
      for (let i = 0; i < prepared.length; i++) {
        const { opType, opParams, spec, existing } = prepared[i]
        if (opType === 'Put') {
          upsertItemRow(spec, opParams.Item)
        } else if (opType === 'Delete') {
          deleteRowByKey(spec, opParams.Key)
        } else if (opType === 'Update') {
          const baseItem = existing
            ? codec.cleanValue(existing)
            : codec.cleanValue(opParams.Key)
          const { item: nextItem } = opParams.UpdateExpression
            ? expressions.applyUpdateExpression(
              opParams.UpdateExpression,
              baseItem,
              opParams.ExpressionAttributeNames,
              opParams.ExpressionAttributeValues
            )
            : { item: baseItem }
          nextItem[spec.pk.attr] = normalizeKeyParam(spec.pk, opParams.Key[spec.pk.attr])
          if (spec.sk) {
            nextItem[spec.sk.attr] = normalizeKeyParam(spec.sk, opParams.Key[spec.sk.attr])
          }
          upsertItemRow(spec, nextItem)
        }
      }

      return {}
    }).immediate

    return runTx()
  }

  const wrapAsync = (fn) => (params) => ({
    promise: async () => fn(params),
  })

  return {
    get: wrapAsync(getSync),
    put: wrapAsync(putSync),
    update: wrapAsync(updateSync),
    delete: wrapAsync(deleteSync),
    query: wrapAsync(querySync),
    scan: wrapAsync(scanSync),
    batchGet: wrapAsync(batchGetSync),
    transactWrite: wrapAsync(transactWriteSync),
  }
}

export default createSqliteDdbClient
