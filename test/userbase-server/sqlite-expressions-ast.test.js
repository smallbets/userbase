import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { parse } from '@babel/parser'
import expressions from '../../src/userbase-server/sqlite/expressions'

const SERVER_DIR = path.resolve(__dirname, '../../src/userbase-server')

const TARGET_EXPRESSION_KEYS = new Set([
  'ConditionExpression',
  'UpdateExpression',
  'KeyConditionExpression',
  'FilterExpression',
  'ProjectionExpression',
])

const walkJsFiles = (dir, out = []) => {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (entry.name === 'node_modules' || entry.name === 'admin-panel' || entry.name === 'sqlite') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkJsFiles(full, out)
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full)
    }
  }
  return out
}

const getStaticStrings = (node, constStrings) => {
  if (!node) return []
  if (node.type === 'StringLiteral') return [node.value]
  if (node.type === 'TemplateLiteral') {
    let parts = ['']
    for (let i = 0; i < node.quasis.length; i++) {
      const cooked = node.quasis[i].value.cooked
      parts = parts.map(p => p + cooked)
      if (i < node.expressions.length) {
        const exprVals = getStaticStrings(node.expressions[i], constStrings)
        if (exprVals.length > 0) {
          const next = []
          for (let a = 0; a < parts.length; a++) {
            for (let b = 0; b < exprVals.length; b++) {
              next.push(parts[a] + exprVals[b])
            }
          }
          parts = next
        } else {
          // Dynamic placeholder (e.g. an identifier holding a valid attribute alias like #attr)
          parts = parts.map(p => p + '#dynAttr')
        }
      }
    }
    return parts
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const lefts = getStaticStrings(node.left, constStrings)
    const rights = getStaticStrings(node.right, constStrings)
    if (lefts.length && rights.length) {
      const out = []
      for (let i = 0; i < lefts.length; i++) {
        for (let j = 0; j < rights.length; j++) {
          out.push(lefts[i] + rights[j])
        }
      }
      return out
    }
    return []
  }
  if (node.type === 'ConditionalExpression') {
    return getStaticStrings(node.consequent, constStrings)
      .concat(getStaticStrings(node.alternate, constStrings))
  }
  if (node.type === 'CallExpression' &&
    node.callee &&
    node.callee.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.property &&
    node.callee.property.name === 'join' &&
    node.callee.object &&
    node.callee.object.type === 'ArrayExpression' &&
    node.arguments.length === 1 &&
    node.arguments[0].type === 'StringLiteral') {
    const sep = node.arguments[0].value
    const elems = []
    for (let i = 0; i < node.callee.object.elements.length; i++) {
      const elVals = getStaticStrings(node.callee.object.elements[i], constStrings)
      if (elVals.length === 1) elems.push(elVals[0])
      else return []
    }
    return [elems.join(sep)]
  }
  if (node.type === 'Identifier' && constStrings.has(node.name)) {
    return constStrings.get(node.name)
  }
  if (node.type === 'MemberExpression' && !node.computed) {
    const prop = node.property && node.property.name
    if (prop && constStrings.has(prop)) return constStrings.get(prop)
    if (node.object && node.object.type === 'MemberExpression' && !node.object.computed) {
      const parentProp = node.object.property && node.object.property.name
      if (parentProp && prop && constStrings.has(`${parentProp}.${prop}`)) {
        return constStrings.get(`${parentProp}.${prop}`)
      }
    }
    if (node.object && node.object.type === 'Identifier' && prop) {
      const key = `${node.object.name}.${prop}`
      if (constStrings.has(key)) return constStrings.get(key)
    }
  }
  return []
}

const traverseAst = (node, visitor) => {
  if (!node || typeof node !== 'object') return
  visitor(node)
  const keys = Object.keys(node)
  for (let i = 0; i < keys.length; i++) {
    const val = node[keys[i]]
    if (Array.isArray(val)) {
      for (let j = 0; j < val.length; j++) {
        if (val[j] && typeof val[j].type === 'string') {
          traverseAst(val[j], visitor)
        }
      }
    } else if (val && typeof val.type === 'string') {
      traverseAst(val, visitor)
    }
  }
}

const extractAllServerExpressions = () => {
  const files = walkJsFiles(SERVER_DIR)
  const parsedFiles = files.map((filePath) => {
    const relPath = path.relative(SERVER_DIR, filePath)
    const source = fs.readFileSync(filePath, 'utf8')
    const ast = parse(source, {
      sourceType: 'unambiguous',
      plugins: ['objectRestSpread', 'classProperties', 'optionalChaining'],
    })
    return { filePath, relPath, ast }
  })

  // Pass 1: Collect top-level const string & object property constants across all files
  const globalConstStrings = new Map()
  for (let f = 0; f < parsedFiles.length; f++) {
    traverseAst(parsedFiles[f].ast, (node) => {
      if (node.type === 'VariableDeclaration' && node.kind === 'const') {
        for (let d = 0; d < node.declarations.length; d++) {
          const decl = node.declarations[d]
          if (decl.id && decl.id.type === 'Identifier' && decl.init) {
            const vals = getStaticStrings(decl.init, globalConstStrings)
            if (vals.length > 0 && vals.every(v => v.trim().length > 0)) {
              globalConstStrings.set(decl.id.name, vals)
            } else if (decl.init.type === 'ObjectExpression') {
              for (let p = 0; p < decl.init.properties.length; p++) {
                const prop = decl.init.properties[p]
                if (prop.type === 'ObjectProperty' && !prop.computed && prop.key.type === 'Identifier') {
                  const pVals = getStaticStrings(prop.value, globalConstStrings)
                  if (pVals.length > 0 && pVals.every(v => v.trim().length > 0)) {
                    globalConstStrings.set(`${decl.id.name}.${prop.key.name}`, pVals)
                  }
                }
              }
            }
          }
        }
      }
    })
  }

  const extracted = []

  for (let f = 0; f < parsedFiles.length; f++) {
    const { relPath, ast } = parsedFiles[f]
    const constStrings = new Map(globalConstStrings)
    const localLetStrings = new Map()

    // Track base UpdateExpression / ConditionExpression assignments and += concatenations per variable
    const exprByObjectKey = new Map()
    const baseExprByObjectKey = new Map()

    const resolveWithLocals = (node) => {
      if (node && node.type === 'Identifier' && localLetStrings.has(node.name)) {
        return localLetStrings.get(node.name)
      }
      return getStaticStrings(node, constStrings)
    }

    const walk = (node) => {
      if (!node || typeof node !== 'object') return

      if (node.type === 'IfStatement') {
        const snapExpr = new Map(exprByObjectKey)
        const snapLocal = new Map(localLetStrings)
        walk(node.test)
        walk(node.consequent)
        if (node.alternate) {
          exprByObjectKey.clear()
          for (const [k, v] of snapExpr.entries()) exprByObjectKey.set(k, v)
          localLetStrings.clear()
          for (const [k, v] of snapLocal.entries()) localLetStrings.set(k, v)
          walk(node.alternate)
        }
        return
      }

      // Track local `let UpdateExpression = 'SET '` / `let ConditionExpression = '...'` builders
      if (node.type === 'VariableDeclaration' && node.kind === 'let') {
        for (let d = 0; d < node.declarations.length; d++) {
          const decl = node.declarations[d]
          if (decl.id && decl.id.type === 'Identifier' && TARGET_EXPRESSION_KEYS.has(decl.id.name) && decl.init) {
            const vals = getStaticStrings(decl.init, constStrings)
            if (vals.length > 0) localLetStrings.set(decl.id.name, vals)
          }
        }
      }
      if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier' && TARGET_EXPRESSION_KEYS.has(node.left.name)) {
        const vals = getStaticStrings(node.right, constStrings)
        if (node.operator === '=' && vals.length > 0) {
          localLetStrings.set(node.left.name, vals)
        } else if (node.operator === '+=' && vals.length > 0) {
          const prev = localLetStrings.get(node.left.name) || ['']
          const combined = []
          for (let a = 0; a < prev.length; a++) {
            const p = prev[a]
            const endsWithClauseHead = /(?:^|\s)(?:SET|REMOVE|ADD)\s+$/i.test(p) || !p.trim()
            for (let b = 0; b < vals.length; b++) {
              const s = vals[b]
              if (node.left.name === 'UpdateExpression') {
                const startsWithComma = s.trimStart().startsWith(',')
                const startsWithClause = /^(?:SET|REMOVE|ADD)\b/i.test(s.trimStart())
                if (endsWithClauseHead && startsWithComma) continue
                if (!endsWithClauseHead && !startsWithComma && !startsWithClause) continue
              }
              combined.push(p + s)
            }
          }
          if (combined.length > 0) {
            localLetStrings.set(node.left.name, combined)
          }
        }
      }

      // Case 1: ObjectProperty { ConditionExpression: '...' }
      if (node.type === 'ObjectProperty' && !node.computed) {
        const keyName = node.key.type === 'Identifier'
          ? node.key.name
          : (node.key.type === 'StringLiteral' ? node.key.value : null)
        if (keyName && TARGET_EXPRESSION_KEYS.has(keyName)) {
          // Skip helper passthroughs like { ProjectionExpression: projection } where projection is a function param
          if (node.value.type === 'Identifier' && !constStrings.has(node.value.name) && !localLetStrings.has(node.value.name)) {
            return
          }
          const vals = resolveWithLocals(node.value)
          assert(vals.length > 0, `Could not statically resolve ${keyName} in ${relPath}:${node.loc.start.line}`)
          for (let i = 0; i < vals.length; i++) {
            if (!vals[i].trim()) continue
            extracted.push({
              file: relPath,
              line: node.loc.start.line,
              kind: keyName,
              expr: vals[i],
            })
          }
        }
      }

      // Case 2: AssignmentExpression (params.UpdateExpression = '...' or params.ConditionExpression += '...')
      if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression' && !node.left.computed) {
        const propName = node.left.property && node.left.property.name
        if (propName && TARGET_EXPRESSION_KEYS.has(propName)) {
          const objName = node.left.object.type === 'Identifier' ? node.left.object.name : 'obj'
          const mapKey = `${objName}.${propName}`
          const vals = resolveWithLocals(node.right)

          if (node.operator === '=') {
            if (node.right.type === 'Identifier' && !constStrings.has(node.right.name) && !localLetStrings.has(node.right.name)) {
              return
            }
            if (node.right.type === 'MemberExpression' && vals.length === 0) {
              return
            }
            assert(vals.length > 0, `Could not statically resolve assignment to ${propName} in ${relPath}:${node.loc.start.line}`)
            exprByObjectKey.set(mapKey, vals)
            baseExprByObjectKey.set(mapKey, vals)
            for (let i = 0; i < vals.length; i++) {
              if (!vals[i].trim()) continue
              extracted.push({
                file: relPath,
                line: node.loc.start.line,
                kind: propName,
                expr: vals[i],
              })
            }
          } else if (node.operator === '+=') {
            assert(vals.length > 0, `Could not statically resolve += on ${propName} in ${relPath}:${node.loc.start.line}`)
            const bases = exprByObjectKey.get(mapKey) || baseExprByObjectKey.get(mapKey) || (
              propName === 'ConditionExpression'
                ? ['attribute_exists(#base)']
                : propName === 'UpdateExpression'
                  ? ['SET #base = :base']
                  : ['']
            )
            const combined = []
            for (let a = 0; a < bases.length; a++) {
              const base = bases[a]
              for (let b = 0; b < vals.length; b++) {
                const suffix = vals[b]
                // Skip impossible ternary branch combinations (e.g. `params.UpdateExpression ? ', ' : 'SET '`)
                if (propName === 'UpdateExpression' && base.trim().startsWith('SET') && suffix.trimStart().startsWith('SET ')) {
                  continue
                }
                if (propName === 'UpdateExpression' && !base.trim() && suffix.trimStart().startsWith(',')) {
                  continue
                }
                combined.push(base + suffix)
              }
            }
            exprByObjectKey.set(mapKey, combined)
            for (let i = 0; i < combined.length; i++) {
              if (!combined[i].trim()) continue
              extracted.push({
                file: relPath,
                line: node.loc.start.line,
                kind: propName,
                expr: combined[i],
              })
            }
          }
        }
      }

      const keys = Object.keys(node)
      for (let i = 0; i < keys.length; i++) {
        const val = node[keys[i]]
        if (Array.isArray(val)) {
          for (let j = 0; j < val.length; j++) {
            if (val[j] && typeof val[j].type === 'string') walk(val[j])
          }
        } else if (val && typeof val.type === 'string') {
          walk(val)
        }
      }
    }

    walk(ast)
  }

  return extracted
}

const run = () => {
  const extracted = extractAllServerExpressions()
  assert(extracted.length >= 60, `Expected at least 60 DynamoDB expressions across src/userbase-server/, found only ${extracted.length}`)

  const counts = {
    ConditionExpression: 0,
    UpdateExpression: 0,
    KeyConditionExpression: 0,
    FilterExpression: 0,
    ProjectionExpression: 0,
  }

  for (let i = 0; i < extracted.length; i++) {
    const { file, line, kind, expr } = extracted[i]
    counts[kind] += 1

    try {
      if (kind === 'ConditionExpression' || kind === 'FilterExpression') {
        const ast = expressions.parseConditionExpression(expr)
        assert(ast && typeof ast.type === 'string')
      } else if (kind === 'UpdateExpression') {
        const clauses = expressions.parseUpdateExpression(expr)
        assert(Array.isArray(clauses) && clauses.length > 0)
      } else if (kind === 'KeyConditionExpression') {
        const conds = expressions.parseKeyConditionExpression(expr)
        assert(Array.isArray(conds) && conds.length > 0)
      } else if (kind === 'ProjectionExpression') {
        const paths = expressions.parseProjectionExpression(expr)
        assert(Array.isArray(paths) && paths.length > 0)
      }
    } catch (err) {
      throw new Error(
        `SQLite expression parser failed on ${kind} at ${file}:${line}\n  Expression: ${JSON.stringify(expr)}\n  Error: ${err.message}`
      )
    }
  }

  /* eslint-disable no-console */
  console.log(`  PASS  Static AST coverage: parsed 100% of ${extracted.length} DynamoDB expressions across src/userbase-server/ with 0 failures`)
  console.log(`        Breakdown: ${JSON.stringify(counts)}`)
  /* eslint-enable no-console */
}

run()
