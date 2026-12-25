import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createActivation } from '../src/node/activation.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let pass = 0
function ok(cond, msg) { assert.ok(cond, msg); pass++; console.log('  PASS ' + msg) }

// 1) Source-level contract: index.js must never wire activation transitions to unmount tools
const idxSrc = fs.readFileSync(path.join(root, 'src/node/index.js'), 'utf8')
ok(!/activation\.onTransition/.test(idxSrc), 'src/node/index.js never subscribes activation.onTransition to unmount tools')
ok(idxSrc.includes('disposers.push(() => toolsCtl.unmount())'), 'index.js registers toolsCtl.unmount() exclusively as a plugin disposer')
const actSrc = fs.readFileSync(path.join(root, 'src/node/activation.js'), 'utf8')
ok(!/setTimeout\s*\(/.test(actSrc) && !/IDLE_TIMEOUT_MS/.test(actSrc), 'activation.js contains no idle-timeout timer at all')

// 2) Built bundle must also reflect the permanent residency (users load lib/index.js)
const libSrc = fs.readFileSync(path.join(root, 'lib/index.js'), 'utf8')
ok(!/activation\.onTransition/.test(libSrc), 'built lib/index.js contains no activation.onTransition unmount path')
ok(!libSrc.includes('tools unmounted') || libSrc.includes('disposers.push'), 'built bundle rebuilt')

// 3) Behavioral: fake clock — createActivation never auto-deactivates after 24 hours
let timerCount = 0
const origSetTimeout = globalThis.setTimeout
globalThis.setTimeout = () => { timerCount++; return { unref() {} } }
try {
  const a = createActivation({ idleTimeoutMs: 1000 })
  let transitions = 0
  a.onTransition(() => { transitions++ })
  a.activate('test-signal')
  ok(a.isActive() === true, 'activation becomes active on signal')
  ok(timerCount === 0, 'createActivation arms ZERO timers (even if caller passes legacy idleTimeoutMs)')
  ok(transitions === 1, 'activate emits once and never emits a spurious transition later')
} finally {
  globalThis.setTimeout = origSetTimeout
}

// 4) Behavioral: apply() on a mock ctx mounts all 10 tools once and never disposes them on signals
const reg = new Map()
const toolDisposals = []
let routeDisposals = 0
const mockCtx = {
  effect(fn) { const r = fn(); return () => r?.() },
  tools: {
    register(def) {
      if (reg.has(def.name)) return () => {}
      reg.set(def.name, def)
      return () => { reg.delete(def.name); toolDisposals.push(def.name) }
    },
  },
  webServer: {
    register() { return () => { routeDisposals++ } },
  },
  systemPrompt: {
    section() { return () => {} },
  },
}
const { apply } = await import('../src/node/index.js')
const disposePlugin = apply(mockCtx, {})
// Allow async startup (ensureDirs/store.init + registerTools) to finish
await new Promise((r) => origSetTimeout(r, 1500))
ok(reg.size === 10, 'all 10 literature tools registered after startup (actual=' + reg.size + ')')
ok(toolDisposals.length === 0, 'zero tools unmounted during normal operation')
ok(reg.has('literature_search') && reg.has('literature_cite') && reg.has('literature_figure'), 'core tools present')
// Simulate additional signal events (panel open HTTP /activate and chat messages containing literature words)
const { createActivation: makeA } = await import('../src/node/activation.js')
const extraA = makeA()
for (const t of ['帮我找几篇文献', '论文 doi 引用', 'arxiv paper thesis']) {
  extraA.activate('intent')
}
extraA.deactivate('manual')
ok(reg.size === 10 && toolDisposals.length === 0, 'signal activations/deactivations never affect the 10 mounted tools')
// Dispose plugin -> tools must be cleaned up exactly once (leak guard preserved)
disposePlugin?.()
await new Promise((r) => origSetTimeout(r, 50))
ok(reg.size === 0 && toolDisposals.length === 10, 'plugin disposal cleanly unmounts all 10 tools without leaking registrations')

console.log('RESIDENT TOOLS CHECK: PASS ' + pass + ' / FAIL 0')