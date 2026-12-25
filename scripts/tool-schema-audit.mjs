/**
 * Tool schema compliance audit (per personal_issue/dsh-plugin-tool-schema-audit-prompt.md).
 *
 * Catches the dsh-cua-pre failure mode: a tool schema that the host's
 * dsh-tools whitelist or the upstream model gateway rejects, which surfaces
 * NOT at registration time but as "every message gets a 400" at chat time.
 *
 * Three checks per tool, on the REAL bundle (lib/index.js) — the same code
 * the harness loads, not the sources:
 *   A. dsh-tools whitelist: every schema node may only carry
 *      type/oneOf/properties/required/additionalProperties/items/enum/const/
 *      description/title/default/examples; title/description must be strings.
 *   B. JSON Schema 2020-12 metaschema (via ajv) — what upstream gateways
 *      validate against (annotation type errors, bad required arrays, …).
 *   C. bare-parameter-table detection + parameter-name-vs-keyword collisions.
 */
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdir, rm } from 'node:fs/promises'

// Isolation FIRST: config caches storage paths at import time.
const TEST_HOME = join(tmpdir(), `dsh-literature-schema-audit-${Date.now()}`)
await mkdir(TEST_HOME, { recursive: true })
process.env.DSH_HOME = TEST_HOME
if (!TEST_HOME.includes('dsh-literature-schema-audit-')) throw new Error('audit isolation broken')

const WHITELIST = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties',
  'items', 'enum', 'const', 'description', 'title', 'default', 'examples',
])
// Full JSON Schema keyword set (2020-12 + legacy aliases) for bare-table
// parameter-name collision checks.
const SCHEMA_KEYWORDS = new Set([
  '$schema', '$id', '$ref', '$defs', '$anchor', '$comment', '$dynamicRef', '$dynamicAnchor',
  'title', 'description', 'default', 'examples', 'readOnly', 'writeOnly', 'deprecated',
  'type', 'enum', 'const', 'multipleOf', 'maximum', 'exclusiveMaximum', 'minimum', 'exclusiveMinimum',
  'maxLength', 'minLength', 'pattern', 'prefixItems', 'items', 'additionalItems', 'maxItems', 'minItems',
  'uniqueItems', 'contains', 'maxContains', 'minContains', 'maxProperties', 'minProperties',
  'required', 'additionalProperties', 'definitions', 'properties', 'patternProperties', 'propertyNames',
  'dependencies', 'dependentRequired', 'dependentSchemas', 'if', 'then', 'else',
  'allOf', 'anyOf', 'oneOf', 'not', 'format', 'contentEncoding', 'contentMediaType',
  'contentSchema', 'unevaluatedItems', 'unevaluatedProperties',
])

const violations = []
function walk(node, where) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return
  for (const key of Object.keys(node)) {
    if (!WHITELIST.has(key)) {
      violations.push({ where, kind: 'A: dsh-tools whitelist', detail: `keyword "${key}" is not supported` })
      continue
    }
    if ((key === 'title' || key === 'description') && typeof node[key] !== 'string') {
      violations.push({ where, kind: 'A/B: annotation type', detail: `"${key}" must be a string, got ${typeof node[key]}` })
    }
    if (key === 'required') {
      if (!Array.isArray(node[key]) || !node[key].every((s) => typeof s === 'string')) {
        violations.push({ where, kind: 'B: required shape', detail: '"required" must be an array of strings' })
      }
    }
    if (key === 'properties' && node[key] && typeof node[key] === 'object') {
      for (const [name, sub] of Object.entries(node[key])) walk(sub, `${where}.properties.${name}`)
    }
    if (key === 'items') {
      if (Array.isArray(node[key])) node[key].forEach((sub, i) => walk(sub, `${where}.items[${i}]`))
      else walk(node[key], `${where}.items`)
    }
    if (key === 'oneOf' && Array.isArray(node[key])) node[key].forEach((sub, i) => walk(sub, `${where}.oneOf[${i}]`))
    if (key === 'additionalProperties' && node[key] && typeof node[key] === 'object') walk(node[key], `${where}.additionalProperties`)
  }
}

// Rule B: ajv 2020-12 (borrowed from the DSH SDK's own node_modules — the
// plugin itself is zero-dependency and must stay that way).
const AJV_2020 = 'C:/Users/JH Z/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/ajv/dist/2020.js'
let metaValidate = null
try {
  const { default: Ajv2020 } = await import(pathToFileURL(AJV_2020).href)
  const ajv = new Ajv2020({ strict: false, validateSchema: false, allErrors: true })
  metaValidate = ajv.compile({ $ref: 'https://json-schema.org/draft/2020-12/schema' })
} catch (e) {
  console.log(`(ajv unavailable: ${e.message} — rule B skipped)`)
}

// Load the REAL bundle with a mock ctx that captures tool registrations.
const { apply } = await import('../lib/index.js')
const registered = { tools: [], routes: [] }
const ctx = {
  webServer: { register: (r) => { registered.routes.push(r); return () => {} } },
  tools: { register: (def) => { registered.tools.push(def); return () => {} } },
  on: () => () => {},
  effect: (fn) => { const r = fn(); if (typeof r === 'function') r(); return () => {} },
  agents: { get: () => undefined },
}
const dispose = apply(ctx)
await new Promise((r) => setTimeout(r, 300))
dispose()
await rm(TEST_HOME, { recursive: true, force: true }).catch(() => {})

console.log(`bundle registered ${registered.tools.length} tools: ${registered.tools.map((t) => t.name).join(', ')}\n`)

let passCount = 0
for (const def of registered.tools) {
  const targets = [
    ['parameters', def?.parameters],
    ...(def?.output?.schema ? [['output.schema', def.output.schema]] : []),
  ]
  const before = violations.length
  for (const [label, schema] of targets) {
    if (schema === undefined || schema === null) {
      violations.push({ where: `${def.name}.${label}`, kind: 'missing', detail: 'schema is absent' })
      continue
    }
    // Rule C: bare-parameter-table detection.
    const keys = Object.keys(schema)
    const isSchemaNode = keys.includes('type') || keys.includes('properties') || keys.includes('oneOf')
    if (!isSchemaNode) {
      violations.push({ where: `${def.name}.${label}`, kind: 'C: bare parameter table', detail: `keys ${keys.join(', ')} look like parameter names, not schema keywords` })
      for (const name of keys) {
        if (SCHEMA_KEYWORDS.has(name)) {
          violations.push({ where: `${def.name}.${label}`, kind: 'C: keyword collision', detail: `parameter "${name}" collides with a JSON Schema keyword` })
        }
      }
      continue
    }
    // Rules A + B on the full schema node.
    walk(schema, `${def.name}.${label}`)
    if (metaValidate && !metaValidate(schema)) {
      for (const err of metaValidate.errors) {
        violations.push({ where: `${def.name}.${label}`, kind: 'B: 2020-12 metaschema', detail: `${err.instancePath} ${err.message}` })
      }
    }
  }
  const ok = violations.length === before
  if (ok) passCount += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${def.name}  (parameters${def?.output?.schema ? ' + output.schema' : ''} checked)`)
}

console.log('\n--- violations ---')
if (!violations.length) console.log('none — all tools clean under rules A/B/C')
for (const v of violations) console.log(`${v.kind} @ ${v.where}: ${v.detail}`)
console.log(`\nSummary: ${registered.tools.length} tools, ${passCount} pass, ${violations.length} violations`)
process.exit(violations.length ? 1 : 0)
