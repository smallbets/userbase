// Strict recursive-descent parser & evaluator for DynamoDB expressions used in Userbase:
// - ConditionExpression / FilterExpression
// - UpdateExpression (SET, REMOVE, ADD in any order)
// - KeyConditionExpression
// - ProjectionExpression

import codec from './codec'

const TOKEN_REGEX = /\s*(?:(<=|>=|<>|=|<|>|\(|\)|,|\.)|(#[A-Za-z0-9_]+)|(:[A-Za-z0-9_]+)|([A-Za-z_][A-Za-z0-9_]*))/gy

const tokenize = (expr) => {
  if (typeof expr !== 'string' || !expr.trim()) {
    throw new Error(`Empty DynamoDB expression: ${expr}`)
  }

  const tokens = []
  TOKEN_REGEX.lastIndex = 0
  let pos = 0

  while (pos < expr.length) {
    // skip trailing whitespace
    const rest = expr.slice(pos)
    if (/^\s+$/.test(rest)) break

    TOKEN_REGEX.lastIndex = pos
    const match = TOKEN_REGEX.exec(expr)
    if (!match || match.index !== pos) {
      throw new Error(`Unexpected token in DynamoDB expression at offset ${pos}: "${expr.slice(pos, pos + 30)}" in "${expr}"`)
    }

    if (match[1]) {
      tokens.push({ type: 'PUNCT', value: match[1], pos })
    } else if (match[2]) {
      tokens.push({ type: 'NAME_REF', value: match[2], pos })
    } else if (match[3]) {
      tokens.push({ type: 'VALUE_REF', value: match[3], pos })
    } else if (match[4]) {
      tokens.push({ type: 'IDENT', value: match[4], upper: match[4].toUpperCase(), pos })
    }
    pos = TOKEN_REGEX.lastIndex
  }

  tokens.push({ type: 'EOF', value: '', pos: expr.length })
  return tokens
}

const resolveAttrPath = (segments, attrNames) => {
  const resolved = []
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (seg.charAt(0) === '#') {
      if (!attrNames || !Object.prototype.hasOwnProperty.call(attrNames, seg)) {
        throw new Error(`Missing ExpressionAttributeNames entry for "${seg}"`)
      }
      resolved.push(attrNames[seg])
    } else {
      resolved.push(seg)
    }
  }
  return resolved
}

const resolveValue = (ref, attrValues) => {
  if (!attrValues || !Object.prototype.hasOwnProperty.call(attrValues, ref)) {
    throw new Error(`Missing ExpressionAttributeValues entry for "${ref}"`)
  }
  return attrValues[ref]
}

const getPathValue = (item, pathSegments) => {
  if (!item || typeof item !== 'object') return undefined
  let curr = item
  for (let i = 0; i < pathSegments.length; i++) {
    if (curr === null || curr === undefined || typeof curr !== 'object') return undefined
    const key = pathSegments[i]
    if (!Object.prototype.hasOwnProperty.call(curr, key)) return undefined
    curr = curr[key]
  }
  return curr
}

const setPathValue = (item, pathSegments, value) => {
  let curr = item
  for (let i = 0; i < pathSegments.length - 1; i++) {
    const key = pathSegments[i]
    if (!curr[key] || typeof curr[key] !== 'object') {
      curr[key] = {}
    }
    curr = curr[key]
  }
  const leaf = pathSegments[pathSegments.length - 1]
  if (value === undefined) {
    delete curr[leaf]
  } else {
    curr[leaf] = codec.cleanValue(value)
  }
}

const removePathValue = (item, pathSegments) => {
  let curr = item
  for (let i = 0; i < pathSegments.length - 1; i++) {
    if (!curr || typeof curr !== 'object') return
    curr = curr[pathSegments[i]]
  }
  if (curr && typeof curr === 'object') {
    delete curr[pathSegments[pathSegments.length - 1]]
  }
}

const valuesEqual = (a, b) => {
  if (a === undefined || b === undefined) return false
  if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) {
    return a.equals(b)
  }
  return a === b
}

const compareValues = (op, a, b) => {
  if (a === undefined || b === undefined) return false
  switch (op) {
    case '=':
      return valuesEqual(a, b)
    case '<>':
      return !valuesEqual(a, b)
    case '<':
      if (typeof a !== typeof b) return false
      return a < b
    case '<=':
      if (typeof a !== typeof b) return false
      return a <= b
    case '>':
      if (typeof a !== typeof b) return false
      return a > b
    case '>=':
      if (typeof a !== typeof b) return false
      return a >= b
    default:
      throw new Error(`Unsupported comparison operator "${op}"`)
  }
}

const COMP_OPS = new Set(['=', '<>', '<', '<=', '>', '>='])

// ---------------------------------------------------------------------------
// ConditionExpression / FilterExpression Parser
// ---------------------------------------------------------------------------

const parseConditionExpression = (expr) => {
  const tokens = tokenize(expr)
  let idx = 0

  const peek = () => tokens[idx]
  const next = () => tokens[idx++]

  const parseAttrPath = () => {
    const first = next()
    if (first.type !== 'NAME_REF' && first.type !== 'IDENT') {
      throw new Error(`Expected attribute name at offset ${first.pos} in "${expr}", got "${first.value}"`)
    }
    const segments = [first.value]
    while (peek().type === 'PUNCT' && peek().value === '.') {
      next()
      const part = next()
      if (part.type !== 'NAME_REF' && part.type !== 'IDENT') {
        throw new Error(`Expected attribute segment after "." at offset ${part.pos} in "${expr}"`)
      }
      segments.push(part.value)
    }
    return { type: 'ATTR', segments }
  }

  const parseOperand = () => {
    const tok = peek()
    if (tok.type === 'VALUE_REF') {
      next()
      return { type: 'VALUE', ref: tok.value }
    }
    return parseAttrPath()
  }

  const parsePrimary = () => {
    const tok = peek()
    if (tok.type === 'PUNCT' && tok.value === '(') {
      next()
      const inner = parseOr()
      const close = next()
      if (close.type !== 'PUNCT' || close.value !== ')') {
        throw new Error(`Expected ")" at offset ${close.pos} in "${expr}", got "${close.value}"`)
      }
      return inner
    }

    if (tok.type === 'IDENT' && (tok.upper === 'ATTRIBUTE_EXISTS' || tok.upper === 'ATTRIBUTE_NOT_EXISTS')) {
      next()
      const open = next()
      if (open.type !== 'PUNCT' || open.value !== '(') {
        throw new Error(`Expected "(" after ${tok.value} at offset ${open.pos} in "${expr}"`)
      }
      const attr = parseAttrPath()
      const close = next()
      if (close.type !== 'PUNCT' || close.value !== ')') {
        throw new Error(`Expected ")" after ${tok.value} argument at offset ${close.pos} in "${expr}"`)
      }
      return { type: 'FUNC', name: tok.upper, attr }
    }

    const left = parseOperand()
    const opTok = next()
    if (opTok.type !== 'PUNCT' || !COMP_OPS.has(opTok.value)) {
      throw new Error(`Expected comparison operator at offset ${opTok.pos} in "${expr}", got "${opTok.value}"`)
    }
    const right = parseOperand()
    return { type: 'COMP', op: opTok.value, left, right }
  }

  const parseNot = () => {
    const tok = peek()
    if (tok.type === 'IDENT' && tok.upper === 'NOT') {
      next()
      return { type: 'NOT', operand: parseNot() }
    }
    return parsePrimary()
  }

  const parseAnd = () => {
    let node = parseNot()
    while (peek().type === 'IDENT' && peek().upper === 'AND') {
      next()
      node = { type: 'AND', left: node, right: parseNot() }
    }
    return node
  }

  const parseOr = () => {
    let node = parseAnd()
    while (peek().type === 'IDENT' && peek().upper === 'OR') {
      next()
      node = { type: 'OR', left: node, right: parseAnd() }
    }
    return node
  }

  const ast = parseOr()
  if (peek().type !== 'EOF') {
    throw new Error(`Unexpected trailing token "${peek().value}" at offset ${peek().pos} in "${expr}"`)
  }
  return ast
}

const evalConditionAst = (ast, item, attrNames, attrValues) => {
  switch (ast.type) {
    case 'OR':
      return evalConditionAst(ast.left, item, attrNames, attrValues) ||
        evalConditionAst(ast.right, item, attrNames, attrValues)
    case 'AND':
      return evalConditionAst(ast.left, item, attrNames, attrValues) &&
        evalConditionAst(ast.right, item, attrNames, attrValues)
    case 'NOT':
      return !evalConditionAst(ast.operand, item, attrNames, attrValues)
    case 'FUNC': {
      const path = resolveAttrPath(ast.attr.segments, attrNames)
      const val = getPathValue(item, path)
      if (ast.name === 'ATTRIBUTE_EXISTS') return val !== undefined
      if (ast.name === 'ATTRIBUTE_NOT_EXISTS') return val === undefined
      throw new Error(`Unsupported condition function "${ast.name}"`)
    }
    case 'COMP': {
      const leftVal = ast.left.type === 'VALUE'
        ? resolveValue(ast.left.ref, attrValues)
        : getPathValue(item, resolveAttrPath(ast.left.segments, attrNames))
      const rightVal = ast.right.type === 'VALUE'
        ? resolveValue(ast.right.ref, attrValues)
        : getPathValue(item, resolveAttrPath(ast.right.segments, attrNames))
      return compareValues(ast.op, leftVal, rightVal)
    }
    default:
      throw new Error(`Unknown condition AST node type: ${ast.type}`)
  }
}

const evaluateCondition = (expr, item, attrNames, attrValues) => {
  const ast = parseConditionExpression(expr)
  return evalConditionAst(ast, item, attrNames, attrValues)
}

// ---------------------------------------------------------------------------
// UpdateExpression Parser & Applier (SET, REMOVE, ADD in any order)
// ---------------------------------------------------------------------------

const UPDATE_CLAUSE_KEYWORDS = new Set(['SET', 'REMOVE', 'ADD'])

const parseUpdateExpression = (expr) => {
  const tokens = tokenize(expr)
  let idx = 0

  const peek = () => tokens[idx]
  const next = () => tokens[idx++]

  const parseAttrPath = () => {
    const first = next()
    if (first.type !== 'NAME_REF' && first.type !== 'IDENT') {
      throw new Error(`Expected attribute name at offset ${first.pos} in UpdateExpression "${expr}", got "${first.value}"`)
    }
    const segments = [first.value]
    while (peek().type === 'PUNCT' && peek().value === '.') {
      next()
      const part = next()
      if (part.type !== 'NAME_REF' && part.type !== 'IDENT') {
        throw new Error(`Expected attribute segment after "." at offset ${part.pos} in "${expr}"`)
      }
      segments.push(part.value)
    }
    return segments
  }

  const actions = []
  const seenClauses = new Set()

  while (peek().type !== 'EOF') {
    const clauseTok = next()
    if (clauseTok.type !== 'IDENT' || !UPDATE_CLAUSE_KEYWORDS.has(clauseTok.upper)) {
      throw new Error(`Expected SET, REMOVE, or ADD at offset ${clauseTok.pos} in UpdateExpression "${expr}", got "${clauseTok.value}"`)
    }
    const clause = clauseTok.upper
    if (seenClauses.has(clause)) {
      throw new Error(`Duplicate ${clause} clause in UpdateExpression "${expr}"`)
    }
    seenClauses.add(clause)

    let firstInClause = true
    while (peek().type !== 'EOF') {
      if (!firstInClause) {
        if (peek().type === 'PUNCT' && peek().value === ',') {
          next()
        } else if (peek().type === 'IDENT' && UPDATE_CLAUSE_KEYWORDS.has(peek().upper)) {
          break
        } else {
          throw new Error(`Expected "," or next clause at offset ${peek().pos} in UpdateExpression "${expr}", got "${peek().value}"`)
        }
      }
      firstInClause = false

      if (clause === 'SET') {
        const path = parseAttrPath()
        const eq = next()
        if (eq.type !== 'PUNCT' || eq.value !== '=') {
          throw new Error(`Expected "=" in SET clause at offset ${eq.pos} in "${expr}", got "${eq.value}"`)
        }
        const valTok = next()
        if (valTok.type !== 'VALUE_REF') {
          throw new Error(`Expected value reference in SET clause at offset ${valTok.pos} in "${expr}", got "${valTok.value}"`)
        }
        actions.push({ type: 'SET', path, valueRef: valTok.value })
      } else if (clause === 'REMOVE') {
        const path = parseAttrPath()
        actions.push({ type: 'REMOVE', path })
      } else if (clause === 'ADD') {
        const path = parseAttrPath()
        const valTok = next()
        if (valTok.type !== 'VALUE_REF') {
          throw new Error(`Expected value reference in ADD clause at offset ${valTok.pos} in "${expr}", got "${valTok.value}"`)
        }
        actions.push({ type: 'ADD', path, valueRef: valTok.value })
      }
    }

    if (firstInClause) {
      throw new Error(`Empty ${clause} clause in UpdateExpression "${expr}"`)
    }
  }

  if (actions.length === 0) {
    throw new Error(`UpdateExpression produced no actions: "${expr}"`)
  }

  return actions
}

const applyUpdateExpression = (expr, item, attrNames, attrValues) => {
  const actions = parseUpdateExpression(expr)
  const updatedNew = {}
  const updatedOld = {}

  for (let i = 0; i < actions.length; i++) {
    const action = actions[i]
    const path = resolveAttrPath(action.path, attrNames)
    const topAttr = path[0]
    const oldVal = getPathValue(item, path)
    if (oldVal !== undefined && !Object.prototype.hasOwnProperty.call(updatedOld, topAttr)) {
      updatedOld[topAttr] = codec.cleanValue(oldVal)
    }

    if (action.type === 'SET') {
      const val = resolveValue(action.valueRef, attrValues)
      setPathValue(item, path, val)
      if (val !== undefined) {
        updatedNew[topAttr] = codec.cleanValue(item[topAttr])
      } else {
        delete updatedNew[topAttr]
      }
    } else if (action.type === 'REMOVE') {
      removePathValue(item, path)
      delete updatedNew[topAttr]
    } else if (action.type === 'ADD') {
      const delta = resolveValue(action.valueRef, attrValues)
      if (typeof delta !== 'number') {
        throw new Error(`ADD currently supports numeric values; got ${typeof delta}`)
      }
      const existing = oldVal === undefined ? 0 : oldVal
      if (typeof existing !== 'number') {
        throw new Error(`Cannot ADD number to non-numeric attribute "${path.join('.')}"`)
      }
      const nextVal = existing + delta
      setPathValue(item, path, nextVal)
      updatedNew[topAttr] = nextVal
    }
  }

  return { item, updatedNew, updatedOld }
}

// ---------------------------------------------------------------------------
// KeyConditionExpression Parser
// ---------------------------------------------------------------------------

const FLIP_OP = {
  '=': '=',
  '<': '>',
  '<=': '>=',
  '>': '<',
  '>=': '<=',
}

const parseKeyConditionExpression = (expr) => {
  const tokens = tokenize(expr)
  let idx = 0

  const peek = () => tokens[idx]
  const next = () => tokens[idx++]

  const conditions = []

  while (peek().type !== 'EOF') {
    if (conditions.length > 0) {
      const andTok = next()
      if (andTok.type !== 'IDENT' || andTok.upper !== 'AND') {
        throw new Error(`Expected AND in KeyConditionExpression at offset ${andTok.pos} in "${expr}", got "${andTok.value}"`)
      }
    }

    const left = next()
    const opTok = next()
    const right = next()

    if (opTok.type !== 'PUNCT' || !FLIP_OP[opTok.value]) {
      throw new Error(`Unsupported operator "${opTok.value}" in KeyConditionExpression "${expr}"`)
    }

    if ((left.type === 'NAME_REF' || left.type === 'IDENT') && right.type === 'VALUE_REF') {
      conditions.push({ attrRef: left.value, op: opTok.value, valueRef: right.value })
    } else if (left.type === 'VALUE_REF' && (right.type === 'NAME_REF' || right.type === 'IDENT')) {
      conditions.push({ attrRef: right.value, op: FLIP_OP[opTok.value], valueRef: left.value })
    } else {
      throw new Error(`Invalid comparison in KeyConditionExpression "${expr}"`)
    }
  }

  if (conditions.length === 0 || conditions.length > 2) {
    throw new Error(`KeyConditionExpression must have 1 or 2 conditions: "${expr}"`)
  }

  return conditions
}

const resolveKeyConditions = (expr, attrNames, attrValues) => {
  const parsed = parseKeyConditionExpression(expr)
  return parsed.map(c => ({
    attr: resolveAttrPath([c.attrRef], attrNames)[0],
    op: c.op,
    value: resolveValue(c.valueRef, attrValues),
  }))
}

// ---------------------------------------------------------------------------
// ProjectionExpression Parser & Applier
// ---------------------------------------------------------------------------

const parseProjectionExpression = (expr) => {
  const tokens = tokenize(expr)
  let idx = 0

  const peek = () => tokens[idx]
  const next = () => tokens[idx++]

  const paths = []

  while (peek().type !== 'EOF') {
    if (paths.length > 0) {
      const comma = next()
      if (comma.type !== 'PUNCT' || comma.value !== ',') {
        throw new Error(`Expected "," in ProjectionExpression at offset ${comma.pos} in "${expr}", got "${comma.value}"`)
      }
    }

    const first = next()
    if (first.type !== 'NAME_REF' && first.type !== 'IDENT') {
      throw new Error(`Expected attribute in ProjectionExpression at offset ${first.pos} in "${expr}", got "${first.value}"`)
    }
    const segments = [first.value]
    while (peek().type === 'PUNCT' && peek().value === '.') {
      next()
      const part = next()
      if (part.type !== 'NAME_REF' && part.type !== 'IDENT') {
        throw new Error(`Expected attribute segment after "." in ProjectionExpression "${expr}"`)
      }
      segments.push(part.value)
    }
    paths.push(segments)
  }

  if (paths.length === 0) {
    throw new Error(`Empty ProjectionExpression: "${expr}"`)
  }

  return paths
}

const applyProjectionExpression = (expr, item, attrNames) => {
  if (!expr || !item) return item
  const paths = parseProjectionExpression(expr)
  const projected = {}

  for (let i = 0; i < paths.length; i++) {
    const resolved = resolveAttrPath(paths[i], attrNames)
    const val = getPathValue(item, resolved)
    if (val !== undefined) {
      setPathValue(projected, resolved, val)
    }
  }

  return projected
}

export default {
  tokenize,
  parseConditionExpression,
  evaluateCondition,
  parseUpdateExpression,
  applyUpdateExpression,
  parseKeyConditionExpression,
  resolveKeyConditions,
  parseProjectionExpression,
  applyProjectionExpression,
}
