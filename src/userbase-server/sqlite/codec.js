const BIN_TAG = '__ub_bin__'

const isPlainObject = (val) => {
  if (!val || typeof val !== 'object') return false
  if (Array.isArray(val)) return false
  if (Buffer.isBuffer(val)) return false
  if (ArrayBuffer.isView(val)) return false
  if (val instanceof Date) return false
  return true
}

// Recursively strips undefined values and clones objects/arrays/Buffers safely
const cleanValue = (val) => {
  if (val === undefined) return undefined
  if (val === null) return null
  if (Buffer.isBuffer(val)) return Buffer.from(val)
  if (ArrayBuffer.isView(val)) return Buffer.from(val.buffer, val.byteOffset, val.byteLength)
  if (Array.isArray(val)) {
    const out = []
    for (let i = 0; i < val.length; i++) {
      const cleaned = cleanValue(val[i])
      if (cleaned !== undefined) out.push(cleaned)
    }
    return out
  }
  if (isPlainObject(val)) {
    const out = {}
    const keys = Object.keys(val)
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      const v = cleanValue(val[k])
      if (v !== undefined) {
        out[k] = v
      }
    }
    return out
  }
  return val
}

const encodeForJson = (val) => {
  if (val === undefined) return undefined
  if (val === null) return null
  if (Buffer.isBuffer(val)) {
    return { [BIN_TAG]: val.toString('base64') }
  }
  if (ArrayBuffer.isView(val)) {
    return { [BIN_TAG]: Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('base64') }
  }
  if (Array.isArray(val)) {
    const out = []
    for (let i = 0; i < val.length; i++) {
      const encoded = encodeForJson(val[i])
      if (encoded !== undefined) out.push(encoded)
    }
    return out
  }
  if (isPlainObject(val)) {
    const out = {}
    const keys = Object.keys(val)
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      const encoded = encodeForJson(val[k])
      if (encoded !== undefined) out[k] = encoded
    }
    return out
  }
  return val
}

const decodeFromJson = (val) => {
  if (val === null || typeof val !== 'object') return val
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      val[i] = decodeFromJson(val[i])
    }
    return val
  }
  const keys = Object.keys(val)
  if (keys.length === 1 && keys[0] === BIN_TAG && typeof val[BIN_TAG] === 'string') {
    return Buffer.from(val[BIN_TAG], 'base64')
  }
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    val[k] = decodeFromJson(val[k])
  }
  return val
}

const serializeItemForTable = (spec, item) => {
  const cleaned = cleanValue(item)
  const jsonObj = {}
  const keys = Object.keys(cleaned)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    if (spec.binaryAttrSet.has(k)) continue
    const encoded = encodeForJson(cleaned[k])
    if (encoded !== undefined) {
      jsonObj[k] = encoded
    }
  }

  const row = {
    data_json: JSON.stringify(jsonObj),
  }

  for (let i = 0; i < spec.allCols.length; i++) {
    const colDef = spec.allCols[i]
    const rawVal = cleaned[colDef.attr]
    if (rawVal === undefined || rawVal === null) {
      row[colDef.col] = null
    } else if (colDef.type === 'B') {
      row[colDef.col] = Buffer.isBuffer(rawVal)
        ? rawVal
        : (ArrayBuffer.isView(rawVal)
          ? Buffer.from(rawVal.buffer, rawVal.byteOffset, rawVal.byteLength)
          : Buffer.from(rawVal))
    } else if (colDef.type === 'N') {
      const num = Number(rawVal)
      row[colDef.col] = Number.isFinite(num) ? num : null
    } else {
      row[colDef.col] = String(rawVal)
    }
  }

  return row
}

const deserializeRowForTable = (spec, row) => {
  if (!row) return null
  const parsed = decodeFromJson(JSON.parse(row.data_json))

  for (let i = 0; i < spec.binaryCols.length; i++) {
    const binCol = spec.binaryCols[i]
    const bufVal = row[binCol.col]
    if (bufVal !== null && bufVal !== undefined) {
      parsed[binCol.attr] = Buffer.isBuffer(bufVal) ? Buffer.from(bufVal) : Buffer.from(bufVal)
    } else {
      delete parsed[binCol.attr]
    }
  }

  return parsed
}

export default {
  BIN_TAG,
  cleanValue,
  encodeForJson,
  decodeFromJson,
  serializeItemForTable,
  deserializeRowForTable,
}
