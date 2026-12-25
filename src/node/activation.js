/**
 * Conditional activation.
 *
 * The literature tools are NOT registered by default. Two thirds of a coding
 * session has nothing to do with papers, and a permanently-visible tool list
 * both costs context and invites the model to reach for them unprompted.
 * So the plugin stays silent until one of two signals arrives:
 *
 *   1. the user opens the library panel (browser → /activate), or
 *   2. the user sends a message with clear literature intent ("帮我在网上搜集
 *      文献", "准备组会", "这篇论文的结论是…")
 *
 * Since v0.3.7 tools are permanently resident (index.js mounts them once and only
 * unmounts on plugin disposal); this state never auto-expires via an idle timer. Detection is deliberately conservative: a false positive interrupts
 * someone who is writing code, which costs far more than a missed activation.
 */


/**
 * Strong signals — any single hit activates. These are words that essentially
 * never appear in ordinary software work.
 */
const STRONG = [
  '文献', '论文', '参考文献', '引用格式', '引文', '综述', '开题', '组会',
  'doi', 'arxiv', 'pmid', 'isbn', 'bibtex', 'apa', 'mla', 'chicago', 'gb/t 7714', 'gbt7714',
  'abstract', 'citation', 'reference list', 'related work', 'literature review',
  'paper', 'preprint', 'thesis', ' dissertation',
]

/**
 * Weak signals — need a companion academic word. "帮我搜集一些资料" alone is
 * ambiguous (could be about datasets, logs, anything).
 */
const WEAK = ['搜集', '收集', '检索', '查阅', '整理', '准备', '调研', '查一下', '找几篇', 'search', 'collect', 'gather', 'find some']

const ACADEMIC_COMPANION = [
  '文献', '论文', '资料', '研究', '学术', '期刊', '会议', '实验', '方法', '结论',
  'research', 'study', 'studies', 'academic', 'journal', 'conference', 'survey',
]

/**
 * Hard negatives — if the message is clearly coding work, never activate even
 * when an academic word appears (e.g. "fix the paper-size constant in the PDF
 * renderer" or "update the citation parser unit test").
 */
const NEGATIVE = [
  '报错', '崩溃', '编译', '构建', '部署', '单元测试', 'commit', 'merge', '重构', 'debug',
  'stack trace', 'segfault', 'npm ', 'pnpm ', 'yarn ', 'git ', 'build failed', 'regression',
]

function normalize(text) {
  return String(text ?? '').toLowerCase()
}

function hitCount(text, list) {
  let n = 0
  for (const w of list) if (text.includes(w)) n += 1
  return n
}

/**
 * @returns {{ active: boolean, score: number, reason: string }}
 */
export function detectIntent(text) {
  const t = normalize(text)
  if (!t || t.length < 6) return { active: false, score: 0, reason: 'empty' }

  const strong = hitCount(t, STRONG)
  if (strong > 0) {
    // A coding-dominant message wins over a stray academic word.
    const neg = hitCount(t, NEGATIVE)
    if (neg > 0 && neg >= strong) return { active: false, score: 0, reason: 'coding-context' }
    return { active: true, score: 1, reason: 'strong-signal' }
  }

  const weak = hitCount(t, WEAK)
  if (weak > 0 && hitCount(t, ACADEMIC_COMPANION) > 0) {
    return { active: true, score: 0.6, reason: 'weak+academic' }
  }
  return { active: false, score: 0, reason: 'no-signal' }
}

/**
 * Tracks whether the tool surface should be mounted, and notifies listeners
 * on transitions so the caller can register / dispose the tools.
 */
export function createActivation() {
  const listeners = new Set()
  let active = false
  let reason = ''
  let lastActivityAt = 0
  function emit(next) {
    active = next
    for (const fn of listeners) {
      try { fn({ active, reason }) } catch { /* listener gone */ }
    }
  }
  return {
    /** Positive activity signal only: NEVER arms an idle timer or auto-deactivates. */
    activate(why = 'manual') {
      lastActivityAt = Date.now()
      if (!active) { reason = why; emit(true) }
    },
    /** Explicit manual deactivation (index.js never calls it for tool lifetime). */
    deactivate(why = 'manual') {
      if (active) { reason = why; emit(false) }
    },
    onTransition(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    isActive: () => active,
    reason: () => reason,
    lastActivityAt: () => lastActivityAt,
    dispose() { listeners.clear() },
  }
}
