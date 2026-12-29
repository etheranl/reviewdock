import * as path from 'node:path'
import { atomicWriteFile } from './paths'

export const PREPARE_TRIAGE_SCRIPT_FILENAME = 'prepare-triage.mjs'

/**
 * Generates a cross-platform, zero-dependency Node ESM script (`prepare-triage.mjs`) written
 * inside `<reportDir>` so a coordinator can synchronously materialize deterministic
 * `findings-ledger.json` and stable `RD-001`..`RD-NNN` issue IDs immediately after reports land,
 * without waiting for plugin poll cycles. Strictly preserves any existing `actor === 'user'`
 * triage decisions and supports `--dir <path>` / `--prev <path>` for follow-up rounds.
 */
export function buildPrepareTriageScript(): string {
  return `#!/usr/bin/env node
// ReviewDock deterministic pre-triage ledger & incremental patch helper (zero external dependencies).
// Usage:
//   node prepare-triage.mjs [--dir <reportDir>] [--prev <previousReportDir>]
//   node prepare-triage.mjs [--dir <reportDir>] --apply-lead [--lead-file <path>]
//   node prepare-triage.mjs [--dir <reportDir>] --check-fix-plan [--round-dir <dir>] [--confirmers <slot1,slot2>]
//   node prepare-triage.mjs [--dir <reportDir>] --capture-patch <slotId> [--role reviewer|origin]
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const SEVERITY_RANK = { high: 0, medium: 1, low: 2, info: 3 }
const EN_STOP_WORDS = /^(the|and|for|with|that|this|from|into|when|not|are|was|were|have|has|can|should|issue|bug|fix|high|medium|low|info)$/
const CJK_RUN_RE = /[\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff]+/g
const BASE_AGENTS = new Set(['codex', 'claude', 'antigravity', 'pi', 'mimo-code', 'cursor', 'opencode', 'devin'])

function cmpCodePoint(a, b) { return a < b ? -1 : a > b ? 1 : 0 }
function isBlocking(sev) { return sev === 'high' || sev === 'medium' }
function isValidSlotId(v) {
  if (typeof v !== 'string') return false
  if (BASE_AGENTS.has(v)) return true
  const m = v.match(/^([a-z-]+)__([2-9]|[1-9]\\d)$/)
  return Boolean(m && BASE_AGENTS.has(m[1]))
}
function baseAgentOf(slotId) {
  const m = String(slotId || '').match(/^([a-z-]+)__([2-9]|[1-9]\\d)$/)
  return m ? m[1] : String(slotId || '')
}
function normalizeIssueId(raw) {
  if (typeof raw !== 'string') return undefined
  const t = raw.trim().toUpperCase()
  return /^[A-Z]{2,10}-\\d{1,6}$/.test(t) ? t : undefined
}
function formatIssueId(num) { return 'RD-' + String(Math.max(1, Math.trunc(num))).padStart(3, '0') }
function parseIssueNumber(id) { const m = String(id).match(/(\\d+)$/); return m ? Number(m[1]) : 0 }
function sanitizeShortText(raw, maxLen) {
  if (typeof raw !== 'string') return undefined
  const c = raw.replace(/[\\r\\n\\t]+/g, ' ').trim()
  return c ? c.slice(0, maxLen) : undefined
}
function normalizeSeverity(raw) {
  const s = String(raw || '').trim().toLowerCase()
  if (/^(p0|blocker|critical|high|高危|严重|嚴重)$/.test(s)) return 'high'
  if (/^(p1|major|medium|中危|中等)$/.test(s)) return 'medium'
  if (/^(p2|p3|minor|nit|low|低优|低優|低危|轻微|輕微)$/.test(s)) return 'low'
  if (/^(info|note|suggestion|提示|建议|建議)$/.test(s)) return 'info'
  return null
}
function normalizeWorkspaceRelativePath(rawFile, workspacePath) {
  if (typeof rawFile !== 'string') return undefined
  let clean = rawFile.trim().replace(/^\`+|\`+$/g, '').replace(/^["']+|["']+$/g, '')
  if (!clean) return undefined
  clean = clean.replace(/:\\d+(?::\\d+)?$/, '')
  if (workspacePath) {
    const ws = workspacePath.replace(/\\\\/g, '/').replace(/\\/+$/, '')
    const norm = clean.replace(/\\\\/g, '/')
    if (norm.startsWith(ws + '/')) clean = norm.slice(ws.length + 1)
  }
  clean = clean.replace(/\\\\/g, '/').replace(/^\\.\\//, '').replace(/\\/+$/, '')
  if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean) || clean.includes('\\0') || clean.split('/').some(seg => seg === '..')) return undefined
  if (!/[./]/.test(clean)) {
    if (!workspacePath) return undefined
    try {
      const st = fs.lstatSync(path.join(workspacePath, clean))
      if (!st.isFile() && !st.isDirectory()) return undefined
    } catch { return undefined }
  }
  return clean.slice(0, 260)
}
function tokenizeTitle(text) {
  const normalized = text.toLowerCase().replace(/[^\\p{L}\\p{N}_]+/gu, ' ')
  const out = new Set()
  for (const m of normalized.matchAll(CJK_RUN_RE)) {
    const run = m[0]
    if (run.length === 2) out.add(run)
    else if (run.length >= 3) {
      for (let i = 0; i < run.length - 1; i++) out.add(run.slice(i, i + 2))
    }
  }
  for (const w of normalized.replace(CJK_RUN_RE, ' ').split(/\\s+/)) {
    if (w.length >= 2 && !EN_STOP_WORDS.test(w)) out.add(w)
  }
  return out
}
function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let hit = 0
  for (const t of a) if (b.has(t)) hit++
  const union = a.size + b.size - hit
  return union === 0 ? 0 : hit / union
}
function extractStructuredFindings(markdown, slotId, workspacePath) {
  const raw = String(markdown || '')
  if (!raw.trim()) return []
  const out = []
  const blockMatch = raw.match(/\`\`\`reviewdock-findings\\s*\\r?\\n([\\s\\S]*?)\`\`\`/i)
  if (blockMatch && blockMatch[1]) {
    try {
      const parsed = JSON.parse(blockMatch[1].trim())
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed && parsed.findings) ? parsed.findings : []
      for (const entry of arr) {
        if (!entry || typeof entry !== 'object') continue
        const severity = normalizeSeverity(entry.severity)
        const title = typeof entry.title === 'string' ? entry.title.replace(/\\s+/g, ' ').trim().slice(0, 180) : ''
        if (!severity || !title) continue
        const file = normalizeWorkspaceRelativePath(entry.file, workspacePath)
        const parsedLine = typeof entry.line === 'number' && Number.isSafeInteger(entry.line)
          ? entry.line
          : typeof entry.line === 'string' && /^\\d+$/.test(entry.line.trim())
            ? Number(entry.line.trim())
            : undefined
        const lineNum = parsedLine !== undefined && parsedLine >= 0 ? parsedLine : undefined
        const detail = typeof entry.detail === 'string' && entry.detail.trim() ? entry.detail.replace(/\\s+/g, ' ').trim().slice(0, 260) : undefined
        const evidence = typeof entry.evidence === 'string' && entry.evidence.trim() ? entry.evidence.replace(/\\s+/g, ' ').trim().slice(0, 400) : undefined
        const issueId = normalizeIssueId(entry.issueId)
        out.push({
          ...(issueId ? { issueId } : {}),
          severity,
          ...(file ? { file } : {}),
          ...(lineNum !== undefined ? { line: lineNum } : {}),
          title,
          ...(detail ? { detail } : {}),
          ...(evidence ? { evidence } : {}),
          sources: [slotId]
        })
      }
      if (out.length > 0) return out
    } catch { /* fall through */ }
  }
  return out
}
function clusterFindings(allFindings) {
  const merged = []
  for (const f of allFindings) {
    const tokens = tokenizeTitle(f.title)
    const match = merged.find((existing) => {
      if (existing.file && f.file && existing.file === f.file) {
        const sim = jaccard(existing._tokens, tokens)
        if (existing.line && existing.line > 0 && f.line && f.line > 0 && Math.abs(existing.line - f.line) <= 6 && sim >= 0.15) return true
        if (sim >= 0.45) return true
      }
      if (!existing.file || !f.file || existing.file === f.file) {
        if (jaccard(existing._tokens, tokens) >= 0.72) return true
      }
      return false
    })
    if (match) {
      match._obs.push(f)
      for (const src of f.sources) if (!match.sources.includes(src)) match.sources.push(src)
      if (SEVERITY_RANK[f.severity] < SEVERITY_RANK[match.severity]) match.severity = f.severity
      if (!match.file && f.file) match.file = f.file
      if (f.line !== undefined && (match.line === undefined || (match.line === 0 && f.line > 0))) match.line = f.line
      if (!match.detail && f.detail) match.detail = f.detail
      if (!match.evidence && f.evidence) match.evidence = f.evidence
      if (f.title.length > match.title.length && match.title.length < 24) match.title = f.title
    } else {
      merged.push({ ...f, sources: [...f.sources], _tokens: tokens, _obs: [f] })
    }
  }
  merged.sort((a, b) =>
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    b.sources.length - a.sources.length ||
    cmpCodePoint(a.file || '', b.file || '') ||
    (a.line || 0) - (b.line || 0) ||
    cmpCodePoint(a.title, b.title)
  )
  return merged.map(({ _tokens, _obs, ...rep }) => ({ representative: rep, observations: _obs }))
}
function parseVerificationBlock(markdown) {
  const raw = String(markdown || '')
  const re = /\`\`\`reviewdock-verification[ \\t]*\\r?\\n([\\s\\S]*?)\`\`\`/gi
  let m
  let present = false
  let parsed = false
  const byId = new Map()
  while ((m = re.exec(raw)) !== null) {
    present = true
    try {
      const obj = JSON.parse(m[1].trim())
      const rows = Array.isArray(obj) ? obj : (obj && (obj.verifications || obj.items || obj.results))
      if (!Array.isArray(rows)) continue
      parsed = true
      for (const rec of rows) {
        if (!rec || typeof rec !== 'object') continue
        const issueId = normalizeIssueId(rec.issueId ?? rec.id)
        const r = String(rec.result ?? rec.status ?? rec.verdict ?? '').trim().toLowerCase().replace(/[\\s-]+/g, '_')
        const result = r === 'fixed' ? 'fixed' : (r === 'not_fixed' || r === 'unfixed') ? 'not_fixed' : (r === 'regressed' || r === 'regression') ? 'regressed' : (r === 'upheld' || r === 'maintained') ? 'upheld' : (r === 'withdrawn' || r === 'retracted') ? 'withdrawn' : null
        if (!issueId || !result) continue
        const note = sanitizeShortText(rec.note, 400) ?? sanitizeShortText(rec.reason, 400)
        const evidence = sanitizeShortText(rec.evidence, 500) ?? sanitizeShortText(rec.counterEvidence, 500)
        byId.set(issueId, { issueId, result, ...(note ? { note } : {}), ...(evidence ? { evidence } : {}) })
      }
    } catch { /* isolated */ }
  }
  return { present, parsed, items: Array.from(byId.values()) }
}
function parseCrossReviewBlock(markdown) {
  const raw = String(markdown || '')
  if (!raw.trim()) return null
  const re = /\`\`\`reviewdock-cross-review[ \\t]*\\r?\\n([\\s\\S]*?)\`\`\`/gi
  let m
  let present = false
  let parsedResult = null
  const cleanText = (v, maxLen) => {
    if (typeof v !== 'string') return undefined
    const c = v.replace(/[\\r\\n\\t]+/g, ' ').replace(/\\s+/g, ' ').trim()
    if (!c || /^<[^<>]+>$/.test(c)) return undefined
    return c.slice(0, maxLen)
  }
  while ((m = re.exec(raw)) !== null) {
    present = true
    try {
      const obj = JSON.parse(m[1].trim())
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
      const disagreements = []
      const seenTopics = new Set()
      const rawDis = Array.isArray(obj.disagreements) ? obj.disagreements : (Array.isArray(obj.openDisagreements) ? obj.openDisagreements : [])
      for (const entry of rawDis) {
        if (disagreements.length >= 30) break
        if (typeof entry === 'string') {
          const topic = cleanText(entry, 240)
          if (topic && !seenTopics.has(topic.toLowerCase())) {
            seenTopics.add(topic.toLowerCase())
            disagreements.push({ topic, material: true })
          }
          continue
        }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        const topic = cleanText(entry.topic ?? entry.title ?? entry.issue ?? entry.summary, 240)
        if (!topic || seenTopics.has(topic.toLowerCase())) continue
        seenTopics.add(topic.toLowerCase())
        const material = typeof entry.material === 'boolean' ? entry.material : true
        disagreements.push({ topic, material })
      }
      const normStance = (v) => {
        if (typeof v !== 'string') return undefined
        const s = v.trim().toLowerCase()
        if (s === 'confirm' || s === 'confirmed' || s === 'uphold' || s === 'upheld') return 'confirm'
        if (s === 'downgrade' || s === 'downgraded') return 'downgrade'
        if (s === 'withdraw' || s === 'withdrawn' || s === 'retract' || s === 'retracted') return 'withdraw'
        if (s === 'dispute' || s === 'disputed' || s === 'challenge' || s === 'challenged') return 'dispute'
        return undefined
      }
      const normSev = (v) => {
        if (typeof v !== 'string') return undefined
        const s = v.trim().toLowerCase()
        return (s === 'high' || s === 'medium' || s === 'low' || s === 'info') ? s : undefined
      }
      const resById = new Map()
      const rawRes = Array.isArray(obj.issueResolutions)
        ? obj.issueResolutions
        : (Array.isArray(obj.resolutions) ? obj.resolutions : (Array.isArray(obj.findingResolutions) ? obj.findingResolutions : []))
      for (const entry of rawRes) {
        if (resById.size >= 100) break
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        const issueId = normalizeIssueId(entry.issueId ?? entry.id)
        const stance = normStance(entry.stance ?? entry.decision ?? entry.action ?? entry.resolution)
        if (!issueId || !stance) continue
        const severity = normSev(entry.severity ?? entry.targetSeverity)
        const evidence = cleanText(entry.evidence ?? entry.counterEvidence, 500)
        const reason = cleanText(entry.reason ?? entry.note ?? entry.rationale, 400)
        resById.set(issueId, {
          issueId,
          stance,
          ...(severity ? { severity } : {}),
          ...(evidence ? { evidence } : {}),
          ...(reason ? { reason } : {})
        })
      }
      const issueResolutions = Array.from(resById.values())
      const hasMaterial = disagreements.some(d => d.material !== false) || issueResolutions.some(r => r.stance === 'dispute')
      let converged
      if (typeof obj.converged === 'boolean') converged = obj.converged && !hasMaterial
      else if (hasMaterial) converged = false
      parsedResult = {
        present: true,
        parsed: true,
        ...(converged !== undefined ? { converged } : {}),
        disagreements,
        ...(issueResolutions.length > 0 ? { issueResolutions } : {})
      }
    } catch { /* isolated */ }
  }
  if (parsedResult) return parsedResult
  return present ? { present: true, parsed: false, disagreements: [] } : null
}
function normalizeTopic(t) {
  return String(t || '').toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, ' ').replace(/\\s+/g, ' ').trim()
}
function topicOverlap(a, b) {
  const na = normalizeTopic(a)
  const nb = normalizeTopic(b)
  if (!na || !nb) return false
  if (na === nb) return true
  const ta = new Set(na.split(' ').filter(w => w.length >= 2))
  const tb = new Set(nb.split(' ').filter(w => w.length >= 2))
  if (ta.size === 0 || tb.size === 0) return false
  let hit = 0
  for (const w of ta) if (tb.has(w)) hit++
  const u = ta.size + tb.size - hit
  return u > 0 && hit / u >= 0.6
}
function detectSpecReviewModeAndMaxRounds(dir) {
  let reviewMode
  let maxRounds
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/^spec-[a-z0-9_-]+\\.md$/i.test(name)) continue
      const text = fs.readFileSync(path.join(dir, name), 'utf8').slice(0, 8192)
      const lines = text.split(/\\r?\\n/)
      for (const line of lines) {
        if (/^\\s*#{2,6}\\s+/.test(line)) break
        const mm = line.match(/^\\s*(?:[-*]\\s+)?(?:\\*{0,2})Review mode(?:\\*{0,2})\\s*:\\s*(?:\\*{0,2})(architecture|code)\\b/i)
        if (!reviewMode && mm && mm[1]) reviewMode = mm[1].toLowerCase()
        const rm = line.match(/\\bRound\\s*:?\\s*\\d+\\s*(?:\\/|of)\\s*(\\d+)\\b/i)
        if (!maxRounds && rm) { const n = Number(rm[1]); if (Number.isSafeInteger(n) && n >= 1 && n <= 20) maxRounds = n }
      }
      if (!maxRounds) {
        const xm = text.match(/\\b(?:Max\\s+rounds|maxRounds)\\s*:\\s*(\\d+)\\b/i)
        if (xm) { const n = Number(xm[1]); if (Number.isSafeInteger(n) && n >= 1 && n <= 20) maxRounds = n }
      }
      if (reviewMode && maxRounds) break
    }
  } catch { /* ignore */ }
  return { reviewMode, maxRounds }
}
function normalizeFixDecisionStatus(raw) {
  if (typeof raw !== 'string') return 'fixed'
  const s = raw.trim().toLowerCase()
  if (/^(?:skipped|skip|no[-_ ]?fix|false[-_ ]?positive|dismissed)$/.test(s)) return 'skipped'
  if (/^(?:halted|halt|conflict|disagreement|paused|needs[-_ ]?human|needs[-_ ]?decision)$/.test(s)) return 'halted'
  if (/blocked|failed|unable/.test(s)) return 'blocked'
  return 'fixed'
}
function normalizeFixDispositions(raw) {
  if (!Array.isArray(raw)) return undefined
  const byId = new Map()
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const issueId = normalizeIssueId(entry.issueId ?? entry.id)
    if (!issueId) continue
    const rawAction = String(entry.action ?? entry.decision ?? entry.status ?? '').trim().toLowerCase()
    let action = null
    if (/^(?:accepted|accept|fixed|fix|confirmed|confirm|to_fix|to-fix)$/.test(rawAction)) action = 'accepted'
    else if (/^(?:rejected|reject|dismissed|dismiss|false_positive|false-positive|skipped|skip)$/.test(rawAction)) action = 'rejected'
    if (!action) continue
    const reason = sanitizeShortText(entry.reason, 400)
    const counterEvidence = sanitizeShortText(entry.counterEvidence, 500) ?? sanitizeShortText(entry.evidence, 500)
    byId.set(issueId, { issueId, action, ...(reason ? { reason } : {}), ...(counterEvidence ? { counterEvidence } : {}) })
  }
  return byId.size > 0 ? Array.from(byId.values()) : undefined
}
function parseFencedFixDispositions(markdown) {
  const re = /\`\`\`reviewdock-dispositions[ \\t]*\\r?\\n([\\s\\S]*?)\`\`\`/gi
  let m
  let merged = null
  while ((m = re.exec(markdown)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim())
      const rows = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' && Array.isArray(parsed.dispositions) ? parsed.dispositions : null)
      const normalized = normalizeFixDispositions(rows)
      if (normalized) {
        if (!merged) merged = new Map()
        for (const item of normalized) merged.set(item.issueId, item)
      }
    } catch { /* isolated */ }
  }
  return merged && merged.size > 0 ? Array.from(merged.values()) : undefined
}
function parseFixSummaryMarkdown(markdown) {
  const raw = String(markdown || '').trim()
  if (!raw) return { status: 'blocked' }
  const fencedDispositions = parseFencedFixDispositions(raw)
  const match = raw.match(/<!--\\s*reviewdock-fix-summary\\s*(\\{[\\s\\S]*?\\})\\s*-->/i)
  if (match) {
    try {
      const obj = JSON.parse(match[1])
      const status = normalizeFixDecisionStatus(obj.status)
      const inlineDispositions = normalizeFixDispositions(obj.dispositions)
      let dispositions
      if (inlineDispositions || fencedDispositions) {
        const map = new Map()
        for (const d of inlineDispositions || []) map.set(d.issueId, d)
        for (const d of fencedDispositions || []) map.set(d.issueId, d)
        dispositions = Array.from(map.values())
      }
      return { status, ...(dispositions ? { dispositions } : {}) }
    } catch { /* fall through */ }
  }
  const head = raw.split(/\\r?\\n/).slice(0, 20).join('\\n').replace(/[*_\`]/g, '')
  if (/(?:status\\s*[:：]\\s*skipped|all\\s+false\\s+positives|无需修复|無需修復)/i.test(head)) {
    return { status: 'skipped', ...(fencedDispositions ? { dispositions: fencedDispositions } : {}) }
  }
  if (/(?:status\\s*[:：]\\s*halted|circuit\\s+breaker|reviewers?\\s+disagree|暂停自动修复|暫停自動修復)/i.test(head)) {
    return { status: 'halted', ...(fencedDispositions ? { dispositions: fencedDispositions } : {}) }
  }
  if (/(?:status\\s*[:：]\\s*blocked|unable\\s+to\\s+fix|cannot\\s+fix|无法修复|無法修復)/i.test(head)) {
    return { status: 'blocked', ...(fencedDispositions ? { dispositions: fencedDispositions } : {}) }
  }
  return { status: 'fixed', ...(fencedDispositions ? { dispositions: fencedDispositions } : {}) }
}
function collectFixInputs(dir, expectedRound, fallbackFixerRole) {
  const fixes = []
  if (!dir) return fixes
  const dirMeta = readJsonSafe(path.join(dir, 'run-meta.json'))
  const fixerRole = (dirMeta && dirMeta.fixPlan && dirMeta.fixPlan.executor === 'reviewer') ||
    (dirMeta && dirMeta.fixHandoff && dirMeta.fixHandoff.fixerRole === 'reviewer')
    ? 'reviewer'
    : (fallbackFixerRole || 'origin')
  let entries = []
  try { entries = fs.readdirSync(dir).slice().sort(cmpCodePoint) } catch { return fixes }
  for (const name of entries) {
    const m = name.match(/^fix-summary-([a-z0-9_-]+)\\.md$/i)
    if (!m || !isValidSlotId(m[1])) continue
    const filePath = path.join(dir, name)
    try {
      const st = fs.lstatSync(filePath, { throwIfNoEntry: false })
      if (!st || !st.isFile() || st.size === 0) continue
      const parsed = parseFixSummaryMarkdown(fs.readFileSync(filePath, 'utf8'))
      if (parsed.dispositions && parsed.dispositions.length > 0) {
        fixes.push({
          actor: fixerRole === 'reviewer' ? m[1] : 'origin',
          status: parsed.status,
          dispositions: parsed.dispositions
        })
      }
    } catch { /* ignore */ }
  }
  const coordDecision = readJsonSafe(path.join(dir, 'coordinator-decision.json'))
  if (coordDecision && typeof coordDecision === 'object' && !Array.isArray(coordDecision)) {
    const rawDecision = typeof coordDecision.decision === 'string' ? coordDecision.decision : (typeof coordDecision.status === 'string' ? coordDecision.status : undefined)
    const decRound = typeof coordDecision.round === 'number' && Number.isSafeInteger(coordDecision.round) && coordDecision.round >= 1 ? coordDecision.round : undefined
    if (rawDecision && (expectedRound === undefined || decRound === undefined || decRound === expectedRound)) {
      const dispositions = normalizeFixDispositions(coordDecision.dispositions)
      if (dispositions && dispositions.length > 0) {
        const slot = isValidSlotId(coordDecision.slotId) ? coordDecision.slotId : (isValidSlotId(coordDecision.agent) ? coordDecision.agent : 'reviewer')
        fixes.push({
          actor: fixerRole === 'reviewer' ? slot : 'origin',
          status: normalizeFixDecisionStatus(rawDecision),
          dispositions
        })
      }
    }
  }
  return fixes
}
function recordTransition(entry, field, from, to, actor, at, reason, counterEvidence) {
  if (from === to) return
  if (!Array.isArray(entry.history)) entry.history = []
  entry.history.push({
    field,
    from,
    to,
    actor,
    ...(reason ? { reason } : {}),
    ...(counterEvidence ? { counterEvidence } : {}),
    at
  })
}
function setValidity(entry, next, actor, at, reason, counterEvidence) {
  const prev = entry.validity
  if (prev !== next) {
    recordTransition(entry, 'validity', prev, next, actor, at, reason, counterEvidence)
    entry.validity = next
    entry.validityUpdatedAt = at
  }
  entry.validityActor = actor
  if (reason !== undefined) {
    if (reason) entry.validityReason = reason
    else delete entry.validityReason
  }
  if (counterEvidence !== undefined) {
    if (counterEvidence) entry.counterEvidence = counterEvidence
    else delete entry.counterEvidence
  }
}
function setDisposition(entry, next, actor, at, reason) {
  const prev = entry.disposition
  if (prev !== next) {
    recordTransition(entry, 'disposition', prev, next, actor, at, reason)
    entry.disposition = next
    entry.dispositionUpdatedAt = at
  }
  entry.dispositionActor = actor
  if (reason !== undefined) {
    if (reason) entry.dispositionReason = reason
    else delete entry.dispositionReason
  }
}
function setVerification(entry, next, actor, at, reason) {
  const prev = entry.verification
  if (prev !== next) {
    recordTransition(entry, 'verification', prev, next, actor, at, reason)
    entry.verification = next
    entry.verificationUpdatedAt = at
  }
  entry.verificationActor = actor
  if (reason !== undefined) {
    if (reason) entry.verificationReason = reason
    else delete entry.verificationReason
  }
}
function applyFixDispositions(entriesById, fixes, nowIso) {
  for (const fix of fixes) {
    for (const disp of fix.dispositions) {
      const entry = entriesById.get(disp.issueId)
      if (!entry) continue
      if (entry.validityActor === 'user' || entry.dispositionActor === 'user') continue
      if (disp.action === 'accepted') {
        setValidity(entry, 'confirmed', fix.actor, nowIso, disp.reason)
        delete entry.withdrawnWithEvidence
        const targetDisp = fix.status === 'fixed' ? 'fixed' : 'to_fix'
        if (entry.disposition !== 'fixed' && entry.disposition !== 'accepted_risk') {
          setDisposition(entry, targetDisp, fix.actor, nowIso, disp.reason)
        }
      } else if (disp.action === 'rejected') {
        setValidity(entry, 'rejected', fix.actor, nowIso, disp.reason, disp.counterEvidence)
        delete entry.withdrawnWithEvidence
      }
    }
  }
}
function isReportParsed(markdown) {
  const raw = String(markdown || '')
  if (!raw.trim()) return false
  const hm = raw.match(/<!--\\s*reviewdock-summary\\s*(\\{[\\s\\S]*?\\})\\s*-->/i)
  if (hm) {
    try {
      const obj = JSON.parse(hm[1])
      if (typeof obj.high === 'number' && typeof obj.medium === 'number' && typeof obj.low === 'number') {
        if (typeof obj.verdict === 'string' && obj.verdict.includes('|')) return false
        return true
      }
    } catch { return false }
  }
  return /\`\`\`reviewdock-findings[ \\t]*\\r?\\n[\\s\\S]*?\`\`\`/i.test(raw)
}
function parseReportSummaryBlocking(markdown, slotId) {
  const raw = String(markdown || '')
  const hm = raw.match(/<!--\\s*reviewdock-summary\\s*(\\{[\\s\\S]*?\\})\\s*-->/i)
  if (hm) {
    try {
      const obj = JSON.parse(hm[1])
      const high = typeof obj.high === 'number' && Number.isFinite(obj.high) ? Math.max(0, Math.trunc(obj.high)) : 0
      const medium = typeof obj.medium === 'number' && Number.isFinite(obj.medium) ? Math.max(0, Math.trunc(obj.medium)) : 0
      const rawVerdict = typeof obj.verdict === 'string' ? obj.verdict.trim().toLowerCase() : ''
      const verdict = rawVerdict === 'blocked' ? 'blocked' : undefined
      const blocking = high + medium
      if (blocking > 0 || verdict === 'blocked') {
        return { slotId, high, medium, blocking, ...(verdict ? { verdict } : {}) }
      }
    } catch { /* ignore */ }
  }
  return null
}
function renameWithRetry(src, dest) {
  let lastErr
  for (let attempt = 0; attempt < 6; attempt++) {
    try { fs.renameSync(src, dest); return } catch (err) {
      lastErr = err
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(err && err.code)) throw err
      const end = Date.now() + 25 * (attempt + 1)
      while (Date.now() < end) {}
    }
  }
  throw lastErr
}
function atomicWriteJson(filePath, data) {
  const tmp = filePath + '.' + randomUUID()
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\\n', { flag: 'wx', mode: 0o600 })
  renameWithRetry(tmp, filePath)
}
function readJsonSafe(filePath) {
  try {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (!st || !st.isFile() || st.size === 0) return null
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch { return null }
}
function isEntryExcludedByLead(e) {
  return (e.leadDecision === 'rejected' || e.leadDecision === 'merged' || Boolean(e.mergedInto)) && e.validityActor !== 'user' && e.dispositionActor !== 'user'
}
function isUnreasonableCategory(cat) {
  return cat === 'unreasonable-change' || cat === 'over-engineering' || cat === 'out-of-scope'
}
function sortEntriesByPriority(entries) {
  const copy = (entries || []).slice()
  const hasAnyRank = copy.some(e => typeof e.leadRank === 'number' && Number.isSafeInteger(e.leadRank) && e.leadRank >= 1)
  if (!hasAnyRank) {
    return copy.sort((a, b) => parseIssueNumber(a.issueId) - parseIssueNumber(b.issueId) || cmpCodePoint(a.issueId, b.issueId))
  }
  return copy.sort((a, b) => {
    const aEx = isEntryExcludedByLead(a) ? 1 : 0
    const bEx = isEntryExcludedByLead(b) ? 1 : 0
    if (aEx !== bEx) return aEx - bEx
    if (aEx === 0) {
      const aRank = typeof a.leadRank === 'number' && Number.isSafeInteger(a.leadRank) && a.leadRank >= 1 ? a.leadRank : Number.MAX_SAFE_INTEGER
      const bRank = typeof b.leadRank === 'number' && Number.isSafeInteger(b.leadRank) && b.leadRank >= 1 ? b.leadRank : Number.MAX_SAFE_INTEGER
      if (aRank !== bRank) return aRank - bRank
      const sevDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9)
      if (sevDiff !== 0) return sevDiff
    }
    return parseIssueNumber(a.issueId) - parseIssueNumber(b.issueId) || cmpCodePoint(a.issueId, b.issueId)
  })
}
function isBlockingEntryResolved(e) {
  if (!isBlocking(e.severity)) return true
  if (e.verification === 'passed') return true
  if (e.disposition === 'accepted_risk' || e.disposition === 'dismissed') return true
  if (e.validity === 'rejected' && (e.validityActor === 'user' || e.withdrawnWithEvidence === true)) return true
  if (isEntryExcludedByLead(e)) return true
  return false
}
function isEntryAuthorRejectedOrDisputed(e) {
  if (!isBlocking(e.severity)) return false
  if (isBlockingEntryResolved(e)) return false
  if (e.validity === 'disputed') return true
  if (e.validity === 'rejected' && e.validityActor !== 'user' && !e.withdrawnWithEvidence) return true
  return false
}
function isEntryEligibleForProposerFix(e) {
  if (!isBlocking(e.severity)) return false
  if (isBlockingEntryResolved(e)) return false
  if (isEntryAuthorRejectedOrDisputed(e)) return false
  if (e.disposition === 'deferred') return false
  if (e.disposition === 'fixed' && e.verification !== 'failed') return false
  return true
}
function computeProposerFixQueue(entries, currentRound, configuredSlots, summaryBlockingBySlot, leadReviewerSlot) {
  const orderedSlots = Array.from(new Set((configuredSlots || []).filter(isValidSlotId)))
  const fallbackSlot = (leadReviewerSlot && orderedSlots.includes(leadReviewerSlot)) ? leadReviewerSlot : orderedSlots[0]
  const grouped = new Map()
  const ensureBucket = (slotId) => {
    let b = grouped.get(slotId)
    if (!b) {
      b = { issueIds: [], highCount: 0, mediumCount: 0, extraBlocking: 0 }
      grouped.set(slotId, b)
    }
    return b
  }
  const currentRoundTrackedBySlot = new Map()
  for (const entry of sortEntriesByPriority(entries || [])) {
    if (currentRound !== undefined) {
      const obs = Array.isArray(entry.observations) ? entry.observations : []
      const perSlotObs = new Map()
      for (const o of obs) {
        if (o.round === currentRound && isBlocking(o.severity)) {
          perSlotObs.set(o.slotId, (perSlotObs.get(o.slotId) || 0) + 1)
        }
      }
      if (obs.length === 0 && entry.lastSeenRound === currentRound && (isBlocking(entry.severity) || (entry.originalSeverity && isBlocking(entry.originalSeverity)) || entry.leadDecision === 'downgraded' || entry.leadDecision === 'upgraded' || entry.leadDecision === 'merged' || entry.leadDecision === 'rejected')) {
        for (const s of entry.sources || []) perSlotObs.set(s, Math.max(perSlotObs.get(s) || 0, 1))
      }
      if (isBlocking(entry.severity) && Array.isArray(entry.verifications)) {
        for (const v of entry.verifications) {
          if (v.round === currentRound && (v.result === 'not_fixed' || v.result === 'regressed' || v.result === 'upheld')) {
            perSlotObs.set(v.slotId, Math.max(perSlotObs.get(v.slotId) || 0, 1))
          }
        }
      }
      for (const [s, count] of perSlotObs.entries()) {
        currentRoundTrackedBySlot.set(s, (currentRoundTrackedBySlot.get(s) || 0) + count)
      }
    }
    if (!isEntryEligibleForProposerFix(entry)) continue
    const srcs = Array.isArray(entry.sources) ? entry.sources.filter(isValidSlotId) : []
    const ownerSlot = (srcs.length > 0 ? orderedSlots.find(slot => srcs.includes(slot)) : undefined) || fallbackSlot || srcs[0]
    if (!ownerSlot) continue
    const bucket = ensureBucket(ownerSlot)
    if (!bucket.issueIds.includes(entry.issueId)) {
      bucket.issueIds.push(entry.issueId)
      if (entry.severity === 'high') bucket.highCount++
      else if (entry.severity === 'medium') bucket.mediumCount++
    }
  }
  for (const info of summaryBlockingBySlot || []) {
    if (!info || !isValidSlotId(info.slotId)) continue
    const declaredBlocking = Math.max(0, Math.trunc(info.blocking || 0), info.verdict === 'blocked' ? 1 : 0)
    if (declaredBlocking <= 0) continue
    const tracked = currentRoundTrackedBySlot.get(info.slotId) || 0
    const untracked = declaredBlocking - tracked
    if (untracked > 0) {
      const bucket = ensureBucket(info.slotId)
      bucket.extraBlocking += untracked
      if (tracked === 0) {
        bucket.highCount += Math.max(0, Math.trunc(info.high || 0))
        bucket.mediumCount += Math.max(0, Math.trunc(info.medium || 0))
      }
    }
  }
  const slotRank = new Map()
  orderedSlots.forEach((s, idx) => slotRank.set(s, idx))
  const finalSlots = Array.from(grouped.keys()).sort((a, b) => {
    const ra = slotRank.get(a)
    const rb = slotRank.get(b)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return cmpCodePoint(a, b)
  })
  return finalSlots.map((slotId) => {
    const b = grouped.get(slotId)
    const findingCount = b.issueIds.length + b.extraBlocking
    if (findingCount <= 0) return null
    return {
      slotId,
      agent: baseAgentOf(slotId),
      issueIds: b.issueIds,
      findingCount,
      highCount: b.highCount,
      mediumCount: b.mediumCount
    }
  }).filter(Boolean)
}
function captureGitWorktreeTree(workspacePath, tmpIndexPath) {
  try {
    const gitDir = execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'rev-parse', '--absolute-git-dir'], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
    }).trim()
    if (!gitDir) return null
    const env = { ...process.env, LC_ALL: 'C', GIT_INDEX_FILE: tmpIndexPath }
    const realIndex = path.join(gitDir, 'index')
    try {
      const realIndexStat = fs.lstatSync(realIndex, { throwIfNoEntry: false })
      if (realIndexStat && realIndexStat.isFile()) {
        fs.copyFileSync(realIndex, tmpIndexPath)
        try { fs.utimesSync(tmpIndexPath, realIndexStat.atime, realIndexStat.mtime) } catch { /* ignore */ }
      }
      execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'add', '-A'], {
        encoding: 'utf8', timeout: 15000, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
      })
      const tree = execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'write-tree'], {
        encoding: 'utf8', timeout: 5000, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
      }).trim()
      return /^[0-9a-f]{40,64}$/i.test(tree) ? tree : null
    } finally {
      try { fs.unlinkSync(tmpIndexPath) } catch { /* ignore */ }
    }
  } catch { return null }
}
function atomicWriteText(filePath, text) {
  const tmp = filePath + '.' + randomUUID()
  fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 })
  renameWithRetry(tmp, filePath)
}
function runCapturePatchMode(targetDir, slotId, roleArg) {
  if (!isValidSlotId(slotId)) {
    process.stderr.write('Invalid slotId for --capture-patch\\n')
    process.exit(1)
  }
  const parentDir = path.dirname(targetDir)
  const meta = readJsonSafe(path.join(targetDir, 'run-meta.json')) || readJsonSafe(path.join(parentDir, 'run-meta.json'))
  const coord = readJsonSafe(path.join(targetDir, 'coordinator-state.json')) || readJsonSafe(path.join(parentDir, 'coordinator-state.json'))
  const workspacePath = (meta && meta.workspacePath) || (coord && coord.projectDir) || undefined
  if (!workspacePath) {
    process.stdout.write(JSON.stringify({ ok: false, slotId, changed: false, reason: 'workspace-unknown' }, null, 2) + '\\n')
    return
  }
  const effectiveRole = roleArg === 'origin' || roleArg === 'reviewer'
    ? roleArg
    : ((meta && meta.fixPlan && meta.fixPlan.executor === 'origin') ? 'origin' : 'reviewer')
  const patchName = effectiveRole === 'origin' ? 'fix-origin.patch' : ('fix-reviewer-' + slotId + '.patch')
  const patchPath = path.join(targetDir, patchName)
  const cursorFile = path.join(targetDir, '.fix-tree-cursor.txt')
  const startFile = path.join(targetDir, '.fix-tree-start.txt')
  const readValidTree = (f) => {
    try {
      const st = fs.lstatSync(f, { throwIfNoEntry: false })
      if (!st || !st.isFile()) return null
      const t = fs.readFileSync(f, 'utf8').trim()
      return /^[0-9a-f]{40,64}$/i.test(t) ? t : null
    } catch { return null }
  }
  let beforeTree = readValidTree(cursorFile)
  const startTree = readValidTree(startFile)
  if (!beforeTree && startTree) beforeTree = startTree
  const tmpIdx = path.join(targetDir, '.git-idx-cap-' + slotId + '-' + randomUUID())
  const afterTree = captureGitWorktreeTree(workspacePath, tmpIdx)
  if (!afterTree) {
    process.stdout.write(JSON.stringify({ ok: false, slotId, changed: false, reason: 'non-git-or-tree-failed' }, null, 2) + '\\n')
    return
  }
  if (!beforeTree) {
    atomicWriteText(cursorFile, afterTree + '\\n')
    process.stdout.write(JSON.stringify({ ok: true, slotId, changed: false, reason: 'initialized-cursor' }, null, 2) + '\\n')
    return
  }
  let hasPriorPatch = false
  try {
    hasPriorPatch = fs.readdirSync(targetDir).some(n => /^fix-(?:origin|reviewer-[a-z0-9_-]+|[a-z0-9_-]+)\\.patch$/i.test(n))
  } catch { /* ignore */ }
  if (afterTree === beforeTree && !hasPriorPatch && startTree && startTree !== afterTree) {
    beforeTree = startTree
  }
  if (afterTree === beforeTree) {
    process.stdout.write(JSON.stringify({ ok: true, slotId, changed: false, patchLines: 0, patchFiles: [] }, null, 2) + '\\n')
    return
  }
  const diff = execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'diff', '--binary', beforeTree, afterTree], {
    encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  })
  if (!diff.trim()) {
    atomicWriteText(cursorFile, afterTree + '\\n')
    process.stdout.write(JSON.stringify({ ok: true, slotId, changed: false, patchLines: 0, patchFiles: [] }, null, 2) + '\\n')
    return
  }
  atomicWriteText(patchPath, diff)
  atomicWriteText(cursorFile, afterTree + '\\n')
  const patchLines = diff.split(/\\r?\\n/).filter(l => (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---'))).length
  let patchFiles = []
  try {
    const rawFiles = execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'diff', '--name-only', '-z', beforeTree, afterTree], {
      encoding: 'utf8', timeout: 10000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
    })
    patchFiles = Array.from(new Set(rawFiles.split('\\0').filter(Boolean))).slice(0, 500)
  } catch { /* ignore */ }
  let nonDesignFilesModified = []
  const isDesignRun = Boolean(
    meta &&
    !meta.isBotHomeOnly &&
    (meta.reviewScope === 'conversation' ||
      meta.resolvedEffectiveMode === 'conversation' ||
      (Array.isArray(meta.designDocs) && meta.designDocs.length > 0) ||
      ((!meta.reviewScope || meta.reviewScope === 'auto') && typeof meta.resolvedScopeSummary === 'string' && /^conversation\\b/i.test(meta.resolvedScopeSummary.trim())))
  )
  if (isDesignRun && patchFiles.length > 0) {
    const allowed = new Set()
    for (const d of (meta && Array.isArray(meta.designDocs) ? meta.designDocs : [])) {
      if (d && !d.isExternal && typeof d.relPath === 'string' && d.relPath.trim()) {
        allowed.add(d.relPath.replace(/\\\\/g, '/').replace(/^\\.\\//, ''))
      }
    }
    nonDesignFilesModified = patchFiles.filter(f => !allowed.has(f.replace(/\\\\/g, '/').replace(/^\\.\\//, '')))
  }
  process.stdout.write(JSON.stringify({ ok: true, slotId, changed: true, patchPath, patchLines, patchFiles, ...(nonDesignFilesModified.length > 0 ? { nonDesignFilesModified } : {}) }, null, 2) + '\\n')
}
function normalizeLeadDecision(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase().replace(/[\\s-]+/g, '_')
  if (/^(?:confirmed|confirm|accepted|accept|valid|upheld|keep)$/.test(s)) return 'confirmed'
  if (/^(?:upgraded|upgrade|raised|escalated|promoted)$/.test(s)) return 'upgraded'
  if (/^(?:downgraded|downgrade|lowered|demoted)$/.test(s)) return 'downgraded'
  if (/^(?:merged|merge|consolidated|consolidate|deduped|deduplicated|combined|duplicate_of)$/.test(s)) return 'merged'
  if (/^(?:rejected|reject|false_positive|dismissed|dismiss|invalid|drop|dropped|pruned|prune)$/.test(s)) return 'rejected'
  return null
}
function normalizeLeadRejectionCategory(raw) {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim().toLowerCase().replace(/[\\s_]+/g, '-')
  if (!s) return undefined
  if (/^(?:false-positive|fp|invalid|inaccurate|factually-wrong)$/.test(s)) return 'false-positive'
  if (/^(?:unreasonable-change|unreasonable|harmful|risky-change|unnecessary-churn|churn|bad-suggestion|regression-risk)$/.test(s)) return 'unreasonable-change'
  if (/^(?:over-engineering|overengineered|over-engineered|premature-abstraction|unnecessary-complexity)$/.test(s)) return 'over-engineering'
  if (/^(?:out-of-scope|scope-creep|unrelated|off-topic)$/.test(s)) return 'out-of-scope'
  if (/^(?:duplicate|dup|redundant)$/.test(s)) return 'duplicate'
  return undefined
}
function parseLeadRank(raw) {
  if (raw === undefined || raw === null || raw === '') return { valid: true }
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw >= 1 && raw <= 9999) return { valid: true, value: raw }
    return { valid: false }
  }
  if (typeof raw === 'string') {
    const t = raw.trim()
    if (!t) return { valid: true }
    if (/^[1-9]\\d{0,3}$/.test(t)) return { valid: true, value: Number(t) }
    return { valid: false }
  }
  return { valid: false }
}
function sanitizeLeadText(raw, maxLen) {
  if (typeof raw !== 'string') return undefined
  const c = raw.replace(/[\\r\\n\\t]+/g, ' ').replace(/\\s+/g, ' ').trim()
  if (!c || /^<[^<>]+>$/.test(c)) return undefined
  return c.slice(0, maxLen)
}
function parseLeadConfirmationMarkdown(markdown, workspacePath) {
  const raw = String(markdown || '')
  if (!raw.trim()) return { present: false, parsed: false, items: [], error: 'Lead confirmation report is empty' }
  const blockRe = /\`\`\`reviewdock-lead-confirmation[ \\t]*\\r?\\n([\\s\\S]*?)\`\`\`/gi
  let m
  let consumedEnd = 0
  let present = false
  let lastValid = null
  let lastError
  while ((m = blockRe.exec(raw)) !== null) {
    present = true
    consumedEnd = blockRe.lastIndex
    try {
      const parsed = JSON.parse(m[1].trim())
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        lastError = 'reviewdock-lead-confirmation block must be a JSON object'
        continue
      }
      const rNum = typeof parsed.round === 'number' && Number.isSafeInteger(parsed.round) && parsed.round >= 1 ? parsed.round : undefined
      const leadSlotId = typeof parsed.leadSlotId === 'string' && isValidSlotId(parsed.leadSlotId.trim())
        ? parsed.leadSlotId.trim()
        : (typeof parsed.leadReviewer === 'string' && isValidSlotId(parsed.leadReviewer.trim()) ? parsed.leadReviewer.trim() : undefined)
      const summary = sanitizeLeadText(parsed.summary ?? parsed.rationale ?? parsed.verdictSummary, 600)
      const rawPriorityOrder = parsed.priorityOrder ?? parsed.ranking ?? parsed.rankOrder
      let priorityOrder
      if (rawPriorityOrder !== undefined) {
        if (!Array.isArray(rawPriorityOrder)) {
          lastError = 'priorityOrder must be an array of RD-NNN issue IDs'
          continue
        }
        const seenRankIds = new Set()
        const normOrder = []
        let badOrder = false
        for (const entry of rawPriorityOrder) {
          const id = normalizeIssueId(entry)
          if (!id) { badOrder = true; break }
          if (!seenRankIds.has(id)) { seenRankIds.add(id); normOrder.push(id) }
        }
        if (badOrder) { lastError = 'Malformed issueId inside priorityOrder'; continue }
        if (normOrder.length > 0) priorityOrder = normOrder
      }
      const rawDecisions = parsed.decisions ?? parsed.items ?? parsed.verdicts
      if (rawDecisions !== undefined && !Array.isArray(rawDecisions)) {
        lastError = 'decisions must be an array'
        continue
      }
      const byId = new Map()
      let malformed = false
      let malformedReason
      if (Array.isArray(rawDecisions)) {
        for (const row of rawDecisions) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) { malformed = true; break }
          const issueId = normalizeIssueId(row.issueId ?? row.id)
          const decision = normalizeLeadDecision(row.decision ?? row.verdict ?? row.action ?? row.status)
          if (!issueId || !decision) { malformed = true; break }
          const rawSev = row.severity ?? row.verifiedSeverity
          const sev = normalizeSeverity(rawSev)
          if (rawSev !== undefined && String(rawSev).trim() !== '' && !sev) {
            malformed = true
            malformedReason = 'Invalid severity for ' + issueId
            break
          }
          const rankRes = parseLeadRank(row.rank ?? row.priority ?? row.priorityRank)
          if (!rankRes.valid) {
            malformed = true
            malformedReason = 'Invalid rank for ' + issueId + ' (must be a positive integer)'
            break
          }
          const mergedInto = normalizeIssueId(row.mergedInto ?? row.mergeInto ?? row.duplicateOf ?? row.canonicalIssueId ?? row.targetIssueId)
          if (decision === 'merged') {
            if (!mergedInto) {
              malformed = true
              malformedReason = 'Merged decision for ' + issueId + ' requires a valid mergedInto issueId'
              break
            }
            if (mergedInto === issueId) {
              malformed = true
              malformedReason = 'Self-merge detected: ' + issueId + ' cannot merge into itself'
              break
            }
          }
          const rejectionCategory = normalizeLeadRejectionCategory(row.rejectionCategory ?? row.pruneCategory ?? row.category)
          const revisedTitle = sanitizeLeadText(row.revisedTitle ?? row.canonicalTitle, 180)
          const revisedSummary = sanitizeLeadText(row.revisedSummary ?? row.consolidatedSummary, 400)
          const recommendedFix = sanitizeLeadText(row.recommendedFix ?? row.fixGuidance, 500)
          const reason = sanitizeLeadText(row.reason ?? row.note ?? row.rationale, 400)
          const evidence = sanitizeLeadText(row.evidence ?? row.counterEvidence, 500)
          const effSev = sev || (decision === 'downgraded' ? 'low' : decision === 'upgraded' ? 'high' : undefined)
          byId.set(issueId, {
            issueId,
            decision,
            ...(effSev ? { severity: effSev } : {}),
            ...(rankRes.value !== undefined && decision !== 'merged' && decision !== 'rejected' ? { rank: rankRes.value } : {}),
            ...(decision === 'merged' && mergedInto ? { mergedInto } : {}),
            ...(decision === 'rejected' && rejectionCategory ? { rejectionCategory } : {}),
            ...(revisedTitle && decision !== 'merged' && decision !== 'rejected' ? { revisedTitle } : {}),
            ...(revisedSummary && decision !== 'merged' && decision !== 'rejected' ? { revisedSummary } : {}),
            ...(recommendedFix && decision !== 'merged' && decision !== 'rejected' ? { recommendedFix } : {}),
            ...(reason ? { reason } : {}),
            ...(evidence ? { evidence } : {})
          })
        }
      }
      if (malformed) {
        lastError = malformedReason || 'Malformed decision entry inside reviewdock-lead-confirmation block'
        continue
      }
      const mergeEdges = new Map()
      for (const item of byId.values()) {
        if (item.decision === 'merged' && item.mergedInto) mergeEdges.set(item.issueId, item.mergedInto)
      }
      let cycleErr
      for (const startId of mergeEdges.keys()) {
        const visited = new Set([startId])
        let cur = mergeEdges.get(startId)
        while (cur) {
          if (visited.has(cur)) { cycleErr = 'Merge cycle detected in reviewdock-lead-confirmation involving ' + cur; break }
          visited.add(cur)
          cur = mergeEdges.get(cur)
        }
        if (cycleErr) break
      }
      if (cycleErr) { lastError = cycleErr; continue }

      const rawAdded = parsed.addedFindings ?? parsed.newFindings
      const addedFindings = []
      let badAdded = false
      if (Array.isArray(rawAdded)) {
        for (const row of rawAdded) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) continue
          const sev = normalizeSeverity(row.severity)
          const title = sanitizeLeadText(row.title, 180)
          if (!sev || !title) continue
          const addedIssueId = normalizeIssueId(row.issueId ?? row.id)
          const rankRes = parseLeadRank(row.rank ?? row.priority ?? row.priorityRank)
          if (!rankRes.valid) { badAdded = true; break }
          const file = normalizeWorkspaceRelativePath(typeof row.file === 'string' ? row.file : undefined, workspacePath)
          const line = typeof row.line === 'number' && Number.isSafeInteger(row.line) && row.line >= 0
            ? row.line
            : (typeof row.line === 'string' && /^\\d+$/.test(row.line.trim()) ? Number(row.line.trim()) : undefined)
          const detail = sanitizeLeadText(row.detail ?? row.revisedSummary, 260)
          const recommendedFix = sanitizeLeadText(row.recommendedFix ?? row.fixGuidance, 500)
          const evidence = sanitizeLeadText(row.evidence, 400)
          addedFindings.push({
            ...(addedIssueId ? { issueId: addedIssueId } : {}),
            severity: sev,
            ...(rankRes.value !== undefined ? { rank: rankRes.value } : {}),
            ...(file ? { file } : {}),
            ...(line !== undefined ? { line } : {}),
            title,
            ...(detail ? { detail } : {}),
            ...(recommendedFix ? { recommendedFix } : {}),
            ...(evidence ? { evidence } : {})
          })
        }
      }
      if (badAdded) { lastError = 'Invalid rank inside addedFindings'; continue }
      const archRec = parsed.architectureRecommendation ?? parsed.recommendation ?? parsed.finalRecommendation
      const hasArchRec = Boolean(archRec && typeof archRec === 'object' && !Array.isArray(archRec) && Object.keys(archRec).length > 0)
      if (!Array.isArray(rawDecisions) && addedFindings.length === 0 && !hasArchRec && !summary && !(priorityOrder && priorityOrder.length > 0)) {
        lastError = 'reviewdock-lead-confirmation block has no decisions, summary, or recommendation'
        continue
      }
      lastValid = {
        present: true,
        parsed: true,
        ...(rNum !== undefined ? { round: rNum } : {}),
        ...(leadSlotId ? { leadSlotId } : {}),
        ...(summary ? { summary } : {}),
        ...(priorityOrder ? { priorityOrder } : {}),
        items: Array.from(byId.values()),
        ...(addedFindings.length > 0 ? { addedFindings } : {}),
        ...(hasArchRec ? { architectureRecommendation: archRec } : {})
      }
    } catch (err) {
      lastError = 'Invalid JSON in reviewdock-lead-confirmation block: ' + String((err && err.message) || err)
    }
  }
  const tail = raw.slice(consumedEnd)
  if (/\`\`\`reviewdock-lead-confirmation\\b/i.test(tail)) {
    return { present: true, parsed: false, items: [], error: 'Unclosed reviewdock-lead-confirmation fenced JSON block' }
  }
  if (lastValid) return lastValid
  return { present, parsed: false, items: [], error: lastError || (present ? 'Malformed reviewdock-lead-confirmation block' : 'Missing reviewdock-lead-confirmation block') }
}
function resolveLeadConfirmationPath(dir, roundNum, explicitArg, strictRoundSubdir) {
  const candidates = []
  if (explicitArg) candidates.push(path.isAbsolute(explicitArg) ? explicitArg : path.join(dir, explicitArg))
  if (Number.isSafeInteger(roundNum) && roundNum >= 1) {
    candidates.push(path.join(dir, 'round-' + roundNum, 'lead-confirmation.md'))
  }
  if (!strictRoundSubdir) {
    candidates.push(path.join(dir, 'lead-confirmation.md'))
  }
  const safeDir = fs.realpathSync(dir)
  for (const cand of candidates) {
    try {
      const st = fs.lstatSync(cand, { throwIfNoEntry: false })
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0) continue
      const real = fs.realpathSync(cand)
      const rel = path.relative(safeDir, real)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
      return real
    } catch { /* ignore */ }
  }
  return null
}
function obsKey(o) { return o.round + '|' + o.slotId + '|' + o.severity + '|' + (o.file || '') + '|' + (o.line ?? '') + '|' + o.title }

function normalizeFixPlanDecision(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase().replace(/[\\s-]+/g, '_')
  if (/^(?:approved|approve|accept|accepted|ok|lgtm)$/.test(s)) return 'approved'
  if (/^(?:revise|revision|needs_revision|changes_requested|change_requested|amend)$/.test(s)) return 'revise'
  if (/^(?:rejected|reject|denied|deny|halt|blocked)$/.test(s)) return 'rejected'
  return null
}
function parseFixPlanFile(filePath) {
  let raw = ''
  try {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (!st || !st.isFile() || st.size === 0) return null
    raw = fs.readFileSync(filePath, 'utf8')
  } catch { return null }
  const re = /<!--\\s*reviewdock-fix-plan\\s*(\\{[\\s\\S]*?\\})\\s*-->/gi
  let m
  let present = false
  let lastValid = null
  let lastError
  while ((m = re.exec(raw)) !== null) {
    present = true
    try {
      const obj = JSON.parse(m[1].trim())
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { lastError = 'reviewdock-fix-plan header must be a JSON object'; continue }
      const attempt = typeof obj.attempt === 'number' && Number.isSafeInteger(obj.attempt) && obj.attempt >= 1 && obj.attempt <= 10 ? obj.attempt : undefined
      if (attempt === undefined) { lastError = 'reviewdock-fix-plan header requires a positive integer attempt'; continue }
      const round = typeof obj.round === 'number' && Number.isSafeInteger(obj.round) && obj.round >= 1 ? obj.round : undefined
      const fixer = typeof obj.fixer === 'string' && isValidSlotId(obj.fixer.trim()) ? obj.fixer.trim() : undefined
      const targetIssueIds = Array.isArray(obj.targetIssueIds) ? Array.from(new Set(obj.targetIssueIds.map(normalizeIssueId).filter(Boolean))) : undefined
      const confirmers = Array.isArray(obj.confirmers) ? Array.from(new Set(obj.confirmers.filter(s => typeof s === 'string' && isValidSlotId(s.trim())).map(s => s.trim()))) : undefined
      lastValid = { present: true, parsed: true, ...(round !== undefined ? { round } : {}), attempt, ...(fixer ? { fixer } : {}), ...(targetIssueIds && targetIssueIds.length > 0 ? { targetIssueIds } : {}), ...(confirmers && confirmers.length > 0 ? { confirmers } : {}) }
    } catch (err) {
      lastError = 'Invalid JSON in reviewdock-fix-plan header: ' + String((err && err.message) || err)
    }
  }
  if (lastValid) return lastValid
  return { present, parsed: false, error: lastError || (present ? 'Malformed reviewdock-fix-plan header' : 'Missing reviewdock-fix-plan header') }
}
function parseFixPlanApprovalFile(filePath) {
  let raw = ''
  try {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (!st || !st.isFile() || st.size === 0) return null
    raw = fs.readFileSync(filePath, 'utf8')
  } catch { return null }
  const re = /\`\`\`reviewdock-fix-plan-approval[ \\t]*\\r?\\n([\\s\\S]*?)\`\`\`/gi
  let m
  let consumedEnd = 0
  let present = false
  let lastValid = null
  let lastError
  while ((m = re.exec(raw)) !== null) {
    present = true
    consumedEnd = re.lastIndex
    try {
      const obj = JSON.parse(m[1].trim())
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { lastError = 'reviewdock-fix-plan-approval block must be a JSON object'; continue }
      const attempt = typeof obj.attempt === 'number' && Number.isSafeInteger(obj.attempt) && obj.attempt >= 1 && obj.attempt <= 10 ? obj.attempt : undefined
      if (attempt === undefined) { lastError = 'reviewdock-fix-plan-approval requires a positive integer attempt'; continue }
      const rawDecision = normalizeFixPlanDecision(obj.decision ?? obj.verdict ?? obj.status)
      if (!rawDecision) { lastError = 'reviewdock-fix-plan-approval requires decision: approved | revise | rejected'; continue }
      const round = typeof obj.round === 'number' && Number.isSafeInteger(obj.round) && obj.round >= 1 ? obj.round : undefined
      const reviewerSlotId = typeof obj.reviewerSlotId === 'string' && isValidSlotId(obj.reviewerSlotId.trim()) ? obj.reviewerSlotId.trim() : (typeof obj.slotId === 'string' && isValidSlotId(obj.slotId.trim()) ? obj.slotId.trim() : undefined)
      const summary = sanitizeShortText(obj.summary ?? obj.rationale ?? obj.reason, 600)
      const rawItems = obj.items ?? obj.decisions
      if (rawItems !== undefined && !Array.isArray(rawItems)) { lastError = 'reviewdock-fix-plan-approval items must be an array'; continue }
      const items = []
      let badItem = false
      if (Array.isArray(rawItems)) {
        const seen = new Set()
        for (const row of rawItems) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) { badItem = true; break }
          const issueId = normalizeIssueId(row.issueId ?? row.id)
          const itemDecision = normalizeFixPlanDecision(row.decision ?? row.verdict ?? row.status)
          if (!issueId || !itemDecision) { badItem = true; break }
          const note = sanitizeShortText(row.note ?? row.reason ?? row.feedback, 400)
          if (!seen.has(issueId)) { seen.add(issueId); items.push({ issueId, decision: itemDecision, ...(note ? { note } : {}) }) }
        }
      }
      if (badItem) { lastError = 'Malformed item entry inside reviewdock-fix-plan-approval block'; continue }
      let effectiveDecision = rawDecision
      if (items.some(i => i.decision === 'rejected')) effectiveDecision = 'rejected'
      else if (effectiveDecision === 'approved' && items.some(i => i.decision === 'revise')) effectiveDecision = 'revise'
      lastValid = { present: true, parsed: true, ...(round !== undefined ? { round } : {}), attempt, ...(reviewerSlotId ? { reviewerSlotId } : {}), decision: effectiveDecision, ...(summary ? { summary } : {}), items }
    } catch (err) {
      lastError = 'Invalid JSON in reviewdock-fix-plan-approval block: ' + String((err && err.message) || err)
    }
  }
  const tail = raw.slice(consumedEnd)
  if (/\`\`\`reviewdock-fix-plan-approval\\b/i.test(tail)) {
    return { present: true, parsed: false, items: [], error: 'Unclosed reviewdock-fix-plan-approval fenced JSON block' }
  }
  if (lastValid) return lastValid
  return { present, parsed: false, items: [], error: lastError || (present ? 'Malformed reviewdock-fix-plan-approval block' : 'Missing reviewdock-fix-plan-approval block') }
}
function runCheckFixPlanMode(rootDirPath, roundDirPath, confirmersCsv) {
  const MAX_ATTEMPTS = 2
  const activeDir = roundDirPath || rootDirPath
  const meta = readJsonSafe(path.join(rootDirPath, 'run-meta.json'))
  const coord = readJsonSafe(path.join(rootDirPath, 'coordinator-state.json'))
  const ledger = readJsonSafe(path.join(rootDirPath, 'findings-ledger.json'))
  const planPath = path.join(activeDir, 'fix-plan.md')
  const plan = parseFixPlanFile(planPath)
  let confirmers = []
  if (confirmersCsv) {
    confirmers = Array.from(new Set(String(confirmersCsv).split(',').map(s => s.trim()).filter(isValidSlotId)))
  }
  if (confirmers.length === 0 && meta && meta.fixPlanConfirmation && Array.isArray(meta.fixPlanConfirmation.confirmers)) {
    confirmers = Array.from(new Set(meta.fixPlanConfirmation.confirmers.filter(isValidSlotId)))
  }
  if (confirmers.length === 0 && plan && plan.parsed && Array.isArray(plan.confirmers) && plan.confirmers.length > 0) {
    confirmers = plan.confirmers.slice()
  }
  if (confirmers.length === 0) {
    const lineup = Array.from(new Set(((meta && Array.isArray(meta.expected) ? meta.expected : (coord && Array.isArray(coord.expectedReviewers) ? coord.expectedReviewers : [])) || []).filter(isValidSlotId)))
    const lead = (meta && isValidSlotId(meta.leadReviewer) ? meta.leadReviewer : (coord && isValidSlotId(coord.leadReviewer) ? coord.leadReviewer : (ledger && isValidSlotId(ledger.leadReviewer) ? ledger.leadReviewer : null)))
    if (lead && lineup.length >= 2 && lineup.includes(lead)) {
      confirmers = [lead]
    } else if (ledger && Array.isArray(ledger.entries)) {
      const proposerSet = new Set()
      for (const e of ledger.entries) {
        if (!isEntryEligibleForProposerFix(e)) continue
        for (const s of (Array.isArray(e.sources) ? e.sources : [])) {
          if (isValidSlotId(s) && (lineup.length === 0 || lineup.includes(s))) proposerSet.add(s)
        }
      }
      confirmers = lineup.length > 0 ? lineup.filter(s => proposerSet.has(s)) : Array.from(proposerSet)
      if (confirmers.length === 0) confirmers = lineup.slice()
    } else {
      confirmers = lineup.slice()
    }
  }
  const attempt = plan && plan.parsed && plan.attempt ? plan.attempt : 1
  const approvedSlots = []
  const reviseSlots = []
  const rejectedSlots = []
  const missingSlots = []
  const staleSlots = []
  const unparsedSlots = []
  const approvals = []
  let firstError
  if (confirmers.length === 0) {
    process.stdout.write(JSON.stringify({ ok: false, status: 'unparsed', attempt, maxAttempts: MAX_ATTEMPTS, planPath, confirmers, approvedSlots, reviseSlots, rejectedSlots, missingSlots, staleSlots, unparsedSlots, canRevise: false, capReached: false, error: 'No required fix-plan confirmers resolved', approvals }, null, 2) + '\\n')
    return
  }
  if (!plan) {
    process.stdout.write(JSON.stringify({ ok: false, status: 'pending', attempt, maxAttempts: MAX_ATTEMPTS, planPath, confirmers, approvedSlots, reviseSlots, rejectedSlots, missingSlots: confirmers, staleSlots, unparsedSlots, canRevise: false, capReached: false, error: 'Fix plan file has not been written yet', approvals }, null, 2) + '\\n')
    return
  }
  if (!plan.parsed || !plan.attempt) {
    process.stdout.write(JSON.stringify({ ok: false, status: 'unparsed', attempt, maxAttempts: MAX_ATTEMPTS, planPath, confirmers, approvedSlots, reviseSlots, rejectedSlots, missingSlots: confirmers, staleSlots, unparsedSlots, canRevise: false, capReached: false, error: plan.error || 'Malformed reviewdock-fix-plan header', approvals }, null, 2) + '\\n')
    return
  }
  for (const slotId of confirmers) {
    const apprPath = path.join(activeDir, 'fix-plan-approval-' + slotId + '.md')
    const appr = parseFixPlanApprovalFile(apprPath)
    if (!appr) {
      missingSlots.push(slotId)
      approvals.push({ slotId, approvalPath: apprPath, status: 'missing' })
      continue
    }
    if (!appr.parsed || !appr.decision || !appr.attempt) {
      unparsedSlots.push(slotId)
      if (!firstError) firstError = appr.error || ('Malformed fix-plan approval from ' + slotId)
      approvals.push({ slotId, approvalPath: apprPath, status: 'unparsed', error: appr.error })
      continue
    }
    if (appr.attempt !== plan.attempt) {
      staleSlots.push(slotId)
      if (!firstError) firstError = 'Stale fix-plan approval from ' + slotId + ': got attempt ' + appr.attempt + ', expected attempt ' + plan.attempt
      approvals.push({ slotId, approvalPath: apprPath, status: 'stale', attempt: appr.attempt, decision: appr.decision })
      continue
    }
    if (appr.decision === 'rejected') rejectedSlots.push(slotId)
    else if (appr.decision === 'revise') reviseSlots.push(slotId)
    else approvedSlots.push(slotId)
    approvals.push({ slotId, approvalPath: apprPath, status: appr.decision, attempt: appr.attempt, decision: appr.decision, ...(appr.summary ? { summary: appr.summary } : {}), ...(appr.items.length > 0 ? { items: appr.items } : {}) })
  }
  let status = 'unparsed'
  let canRevise = false
  let capReached = false
  let error = firstError
  if (rejectedSlots.length > 0) {
    status = 'rejected'
    error = 'Fix plan rejected by ' + rejectedSlots.join(', ')
  } else if (unparsedSlots.length > 0) {
    status = 'unparsed'
    error = firstError || ('Unparsed fix-plan approval from ' + unparsedSlots.join(', '))
  } else if (missingSlots.length > 0 || staleSlots.length > 0) {
    status = 'pending'
  } else if (reviseSlots.length > 0) {
    capReached = plan.attempt >= MAX_ATTEMPTS
    status = capReached ? 'rejected' : 'revise'
    canRevise = !capReached
    error = capReached
      ? ('Fix plan still requires revision from ' + reviseSlots.join(', ') + ' after max ' + MAX_ATTEMPTS + ' attempts')
      : ('Fix plan revision requested by ' + reviseSlots.join(', '))
  } else if (approvedSlots.length === confirmers.length) {
    status = 'approved'
    error = undefined
  }
  process.stdout.write(JSON.stringify({
    ok: status === 'approved',
    status,
    attempt: plan.attempt,
    maxAttempts: MAX_ATTEMPTS,
    planPath,
    confirmers,
    approvedSlots,
    reviseSlots,
    rejectedSlots,
    missingSlots,
    staleSlots,
    unparsedSlots,
    canRevise,
    capReached,
    ...(error ? { error } : {}),
    approvals
  }, null, 2) + '\\n')
}

// Parse CLI args
const argv = process.argv.slice(2)
let targetDir = path.dirname(fileURLToPath(import.meta.url))
let roundDirArg = null
let prevDirArg = null
let capturePatchSlot = null
let capturePatchRole = null
let applyLeadFlag = false
let leadFileArg = null
let checkFixPlanFlag = false
let confirmersArg = null
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--dir' && argv[i + 1]) { targetDir = path.resolve(argv[++i]) }
  else if (argv[i] === '--round-dir' && argv[i + 1]) { roundDirArg = path.resolve(argv[++i]) }
  else if (argv[i] === '--prev' && argv[i + 1]) { prevDirArg = path.resolve(argv[++i]) }
  else if (argv[i] === '--capture-patch' && argv[i + 1]) { capturePatchSlot = argv[++i] }
  else if (argv[i] === '--role' && argv[i + 1]) { capturePatchRole = argv[++i] }
  else if (argv[i] === '--apply-lead') { applyLeadFlag = true }
  else if (argv[i] === '--lead-file' && argv[i + 1]) { leadFileArg = argv[++i]; applyLeadFlag = true }
  else if (argv[i] === '--check-fix-plan') { checkFixPlanFlag = true }
  else if (argv[i] === '--confirmers' && argv[i + 1]) { confirmersArg = argv[++i] }
}
if (capturePatchSlot) {
  runCapturePatchMode(roundDirArg || targetDir, capturePatchSlot, capturePatchRole)
  process.exit(0)
}
if (checkFixPlanFlag) {
  runCheckFixPlanMode(targetDir, roundDirArg, confirmersArg)
  process.exit(0)
}

const meta = readJsonSafe(path.join(targetDir, 'run-meta.json'))
const coord = readJsonSafe(path.join(targetDir, 'coordinator-state.json'))
const runId = (meta && meta.runId) || (coord && coord.runId) || path.basename(targetDir)
const rawPreviousRunId = (meta && meta.previousRunId) || (coord && coord.previousRunId) || undefined
const inferredRoundNum = (meta && Number.isSafeInteger(meta.round) && meta.round >= 1)
  ? meta.round
  : ((coord && Number.isSafeInteger(coord.round) && coord.round >= 1) ? coord.round : undefined)
let activeRoundDir = targetDir
if (roundDirArg) {
  activeRoundDir = roundDirArg
} else if (meta && Number.isSafeInteger(meta.manualContinueRound) && meta.manualContinueRound === inferredRoundNum) {
  const autoRoundSubdir = path.join(targetDir, 'round-' + inferredRoundNum)
  try {
    if (fs.lstatSync(autoRoundSubdir, { throwIfNoEntry: false })?.isDirectory()) activeRoundDir = autoRoundSubdir
  } catch { /* ignore */ }
}
const isInPlaceExtendedRound = activeRoundDir !== targetDir
const prevArgIsJsonFile = Boolean(prevDirArg && prevDirArg.endsWith('.json') && fs.lstatSync(prevDirArg, { throwIfNoEntry: false })?.isFile())
const prevDir = prevArgIsJsonFile
  ? null
  : (prevDirArg || (rawPreviousRunId && path.basename(rawPreviousRunId) === rawPreviousRunId ? path.join(path.dirname(targetDir), rawPreviousRunId) : null))
const prevMeta = prevDir ? readJsonSafe(path.join(prevDir, 'run-meta.json')) : null
const previousLedger = prevArgIsJsonFile
  ? readJsonSafe(prevDirArg)
  : (isInPlaceExtendedRound
      ? (readJsonSafe(path.join(activeRoundDir, 'previous-ledger.json')) || (prevDir ? readJsonSafe(path.join(prevDir, 'findings-ledger.json')) : null))
      : (prevDir ? readJsonSafe(path.join(prevDir, 'findings-ledger.json')) : null))
const previousRunId = rawPreviousRunId || (previousLedger && previousLedger.runId) || (prevDir ? path.basename(prevDir) : undefined)
const round = inferredRoundNum || (previousLedger && Number.isSafeInteger(previousLedger.round) && previousLedger.round >= 1 ? previousLedger.round + 1 : 1)
const workspacePath = (meta && meta.workspacePath) || (coord && coord.projectDir) || (prevMeta && prevMeta.workspacePath) || undefined
const specHints = detectSpecReviewModeAndMaxRounds(activeRoundDir)
const reviewMode = (meta && meta.reviewMode) || (coord && coord.reviewMode) || (prevMeta && prevMeta.reviewMode) || specHints.reviewMode || 'code'
const isArchitectureMode = reviewMode === 'architecture'
const isBotHomeOnly = Boolean((meta && meta.isBotHomeOnly) || (meta && meta.fixPlan && meta.fixPlan.reason === 'bot-home-readonly'))
const isLegacyArch = Boolean(isArchitectureMode && !isBotHomeOnly && meta && meta.fixPlan && meta.fixPlan.reason === 'architecture-mode')
const explicitFixEnabled = isBotHomeOnly
  ? false
  : (meta && meta.fixPlan
      ? meta.fixPlan.executor !== 'none'
      : (isArchitectureMode ? Boolean(meta && (meta.autoFixAndReReview ?? meta.allowDirectFixAndReReview)) : undefined))
const isReadOnlyManualContinuation = Boolean(
  explicitFixEnabled === false &&
  meta &&
  Array.isArray(meta.manualContinuations) &&
  meta.manualContinuations.some(c => c && c.toRound === round)
)
const hasPriorFix = Boolean(
  (meta && (meta.fixedBy || (Array.isArray(meta.fixedByAgents) && meta.fixedByAgents.length > 0))) ||
  (prevMeta && (prevMeta.fixedBy || (Array.isArray(prevMeta.fixedByAgents) && prevMeta.fixedByAgents.length > 0)))
)
const effectiveFixVerification = isBotHomeOnly
  ? false
  : (isArchitectureMode ? Boolean(explicitFixEnabled === true || hasPriorFix) : !isReadOnlyManualContinuation)
const rawMaxRounds = (meta && Number.isSafeInteger(meta.maxRounds) && meta.maxRounds >= 1)
  ? meta.maxRounds
  : ((coord && Number.isSafeInteger(coord.maxRounds) && coord.maxRounds >= 1)
      ? coord.maxRounds
      : (specHints.maxRounds || (prevMeta && Number.isSafeInteger(prevMeta.maxRounds) && prevMeta.maxRounds >= 1 ? prevMeta.maxRounds : 3)))
const fallbackFixerRole = (meta && meta.fixPlan && meta.fixPlan.executor === 'reviewer') ||
  (prevMeta && prevMeta.fixPlan && prevMeta.fixPlan.executor === 'reviewer') ||
  (prevMeta && prevMeta.fixHandoff && prevMeta.fixHandoff.fixerRole === 'reviewer')
  ? 'reviewer'
  : 'origin'
const existingLedger = readJsonSafe(path.join(targetDir, 'findings-ledger.json'))

const dirEntries = fs.readdirSync(activeRoundDir)
const reportSlots = []
const expectedOrder = (meta && Array.isArray(meta.expected) ? meta.expected : (coord && Array.isArray(coord.expectedSlots) ? coord.expectedSlots : (coord && Array.isArray(coord.expectedReviewers) ? coord.expectedReviewers : [])))
for (const s of expectedOrder) {
  if (isValidSlotId(s) && !reportSlots.includes(s) && fs.lstatSync(path.join(activeRoundDir, s + '-review.md'), { throwIfNoEntry: false })?.isFile()) {
    reportSlots.push(s)
  }
}
for (const name of dirEntries.slice().sort(cmpCodePoint)) {
  const m = name.match(/^([a-z0-9_-]+)-review\\.md$/i)
  if (m && isValidSlotId(m[1]) && !reportSlots.includes(m[1])) reportSlots.push(m[1])
}

const nowIso = new Date().toISOString()
const entriesById = new Map()
const inheritedIds = new Set()
const existingById = new Map()
if (existingLedger && Array.isArray(existingLedger.entries)) {
  for (const e of existingLedger.entries) existingById.set(e.issueId, structuredClone(e))
}
let maxNum = 0
const trackNum = id => { const n = parseIssueNumber(id); if (n > maxNum) maxNum = n }

const allowInheritPrevious = Boolean(
  previousLedger &&
  Array.isArray(previousLedger.entries) &&
  (!isArchitectureMode || effectiveFixVerification || isReadOnlyManualContinuation)
)
const requirePriorVerification = isReadOnlyManualContinuation
  ? false
  : effectiveFixVerification

if (allowInheritPrevious && previousLedger && Array.isArray(previousLedger.entries)) {
  for (const prev of previousLedger.entries) {
    const c = structuredClone(prev)
    if (!Array.isArray(c.history)) c.history = []
    inheritedIds.add(c.issueId)
    trackNum(c.issueId)
    entriesById.set(c.issueId, c)
  }
  // Sync any prior-round fix-summary / coordinator-decision dispositions before determining
  // verification requirements & O12 dispute status (preserving any actor === 'user' decisions).
  if (prevDir && requirePriorVerification) {
    const prevFixes = collectFixInputs(prevDir, previousLedger.round, fallbackFixerRole)
    applyFixDispositions(entriesById, prevFixes, nowIso)
  }
  for (const id of inheritedIds) {
    const c = entriesById.get(id)
    if (!c) continue
    if (requirePriorVerification && isBlocking(c.severity) && !isBlockingEntryResolved(c)) {
      c.requiresVerification = true
      if (c.verification === 'failed') c.verification = 'unverified'
    } else {
      delete c.requiresVerification
    }
  }
  for (const [id, ex] of existingById.entries()) {
    trackNum(id)
    const base = entriesById.get(id)
    if (!base) entriesById.set(id, structuredClone(ex))
    else {
      if (ex.validityActor === 'user') {
        base.validity = ex.validity; base.validityActor = 'user'; base.validityReason = ex.validityReason; base.validityUpdatedAt = ex.validityUpdatedAt
        if (ex.counterEvidence) base.counterEvidence = ex.counterEvidence
        if (!ex.withdrawnWithEvidence) delete base.withdrawnWithEvidence
      }
      if (ex.dispositionActor === 'user') {
        base.disposition = ex.disposition; base.dispositionActor = 'user'; base.dispositionReason = ex.dispositionReason; base.dispositionUpdatedAt = ex.dispositionUpdatedAt
      }
      if (Array.isArray(ex.verifications) && ex.verifications.length > 0) base.verifications = structuredClone(ex.verifications)
      if (Array.isArray(ex.history) && ex.history.length > (base.history || []).length) base.history = structuredClone(ex.history)
    }
  }
} else if (existingById.size > 0) {
  for (const [id, ex] of existingById.entries()) { trackNum(id); entriesById.set(id, structuredClone(ex)) }
}

const reports = reportSlots.map((slotId) => {
  const raw = fs.readFileSync(path.join(activeRoundDir, slotId + '-review.md'), 'utf8')
  const ver = parseVerificationBlock(raw)
  const findings = extractStructuredFindings(raw, slotId, workspacePath)
  const crossFilePath = path.join(activeRoundDir, slotId + '-cross-review.md')
  const hasIntraCrossFile = Boolean(
    !isLegacyArch &&
    !isBotHomeOnly &&
    fs.lstatSync(crossFilePath, { throwIfNoEntry: false })?.isFile() &&
    (fs.lstatSync(crossFilePath, { throwIfNoEntry: false })?.size ?? 0) > 0
  )
  let crossReview = null
  if (hasIntraCrossFile) {
    const crossRaw = fs.readFileSync(crossFilePath, 'utf8')
    crossReview = parseCrossReviewBlock(crossRaw)
    const crossFindings = extractStructuredFindings(crossRaw, slotId, workspacePath)
    const existingKeys = new Set(findings.map(f => f.severity + '|' + (f.file || '') + '|' + (f.line ?? '') + '|' + f.title))
    for (const cf of crossFindings) {
      const k = cf.severity + '|' + (cf.file || '') + '|' + (cf.line ?? '') + '|' + cf.title
      if (!existingKeys.has(k)) {
        existingKeys.add(k)
        findings.push(cf)
      }
    }
  } else if (isArchitectureMode) {
    crossReview = parseCrossReviewBlock(raw)
  }
  const summaryBlocking = parseReportSummaryBlocking(raw, slotId)
  return {
    slotId,
    parsed: isReportParsed(raw),
    findings,
    hasIntraCrossFile,
    ...(summaryBlocking ? { summaryBlocking } : {}),
    ...(ver.present ? { verification: ver } : {}),
    ...(crossReview ? { crossReview } : {})
  }
})

const unmapped = []
for (const rep of reports) {
  for (const f of rep.findings) {
    if (f.issueId && entriesById.has(f.issueId)) {
      const target = entriesById.get(f.issueId)
      const obs = { slotId: rep.slotId, severity: f.severity, ...(f.file ? { file: f.file } : {}), ...(f.line !== undefined ? { line: f.line } : {}), title: f.title, ...(f.detail ? { detail: f.detail } : {}), ...(f.evidence ? { evidence: f.evidence } : {}), round }
      if (!target.observations.some(o => obsKey(o) === obsKey(obs))) target.observations.push(obs)
      if (!target.sources.includes(rep.slotId)) target.sources.push(rep.slotId)
      if (SEVERITY_RANK[obs.severity] < SEVERITY_RANK[target.severity]) target.severity = obs.severity
      if (!target.file && obs.file) target.file = obs.file
      if (obs.line !== undefined && (target.line === undefined || (target.line === 0 && obs.line > 0))) target.line = obs.line
      if (!target.detail && obs.detail) target.detail = obs.detail
      if (!target.evidence && obs.evidence) target.evidence = obs.evidence
      if (round > target.lastSeenRound) target.lastSeenRound = round
      if (isBlocking(target.severity)) {
        if (target.evidence) delete target.missingEvidence
        else target.missingEvidence = true
      } else {
        delete target.missingEvidence
      }
    } else {
      unmapped.push(f)
    }
  }
}

if (unmapped.length > 0) {
  const clusters = clusterFindings(unmapped)
  const existingNonInherited = Array.from(entriesById.values()).filter(e => !inheritedIds.has(e.issueId))
  for (const cluster of clusters) {
    const obsList = cluster.observations.map(f => ({ slotId: f.sources[0], severity: f.severity, ...(f.file ? { file: f.file } : {}), ...(f.line !== undefined ? { line: f.line } : {}), title: f.title, ...(f.detail ? { detail: f.detail } : {}), ...(f.evidence ? { evidence: f.evidence } : {}), round }))
    const matched = existingNonInherited.find(e => {
      const keys = new Set((e.observations || []).map(obsKey))
      return obsList.some(o => keys.has(obsKey(o)))
    })
    if (matched) {
      for (const obs of obsList) {
        if (!matched.observations.some(o => obsKey(o) === obsKey(obs))) matched.observations.push(obs)
        if (!matched.sources.includes(obs.slotId)) matched.sources.push(obs.slotId)
      }
      continue
    }
    maxNum++
    const issueId = formatIssueId(maxNum)
    const rep = cluster.representative
    const evidence = rep.evidence ?? obsList.find(o => Boolean(o.evidence))?.evidence
    const entry = {
      issueId,
      severity: rep.severity,
      ...(rep.file ? { file: rep.file } : {}),
      ...(rep.line !== undefined ? { line: rep.line } : {}),
      title: rep.title,
      ...(rep.detail ? { detail: rep.detail } : {}),
      ...(evidence ? { evidence } : {}),
      ...(isBlocking(rep.severity) && !evidence ? { missingEvidence: true } : {}),
      firstSeenRound: round,
      lastSeenRound: round,
      sources: Array.from(new Set(rep.sources)),
      observations: obsList,
      validity: 'pending',
      disposition: 'none',
      verification: 'unverified',
      history: []
    }
    entriesById.set(issueId, entry)
    existingNonInherited.push(entry)
  }
}

// 2.5. Apply Lead Reviewer confirmation decisions (strictly preserving user overrides).
const leadReviewerSlot = (meta && isValidSlotId(meta.leadReviewer) ? meta.leadReviewer : null) ||
  (coord && isValidSlotId(coord.leadReviewer) ? coord.leadReviewer : null) ||
  (!meta && prevMeta && isValidSlotId(prevMeta.leadReviewer) ? prevMeta.leadReviewer : null) ||
  undefined
const leadExplicitPath = leadFileArg || (coord && typeof coord.leadConfirmationPath === 'string' ? coord.leadConfirmationPath : null)
const resolvedLeadFile = resolveLeadConfirmationPath(targetDir, round, leadExplicitPath, isInPlaceExtendedRound)
let parsedLead = null
let leadConfirmationStatus
let leadConfirmationSummary
let leadPriorityOrder
let leadValidationError
let leadCounts = { confirmed: 0, upgraded: 0, merged: 0, rejected: 0, prunedUnreasonable: 0, downgraded: 0, added: 0 }

if (resolvedLeadFile) {
  parsedLead = parseLeadConfirmationMarkdown(fs.readFileSync(resolvedLeadFile, 'utf8'), workspacePath)
} else if (applyLeadFlag) {
  parsedLead = { present: false, parsed: false, items: [], error: 'Lead confirmation file not found' }
}

const activeLeadSlot = leadReviewerSlot || (parsedLead && parsedLead.leadSlotId) || undefined
if (parsedLead) {
  if (!parsedLead.parsed) {
    leadConfirmationStatus = 'unparsed'
    leadValidationError = parsedLead.error
  } else {
    const leadActor = activeLeadSlot || 'lead'
    const addedFindingsList = Array.isArray(parsedLead.addedFindings) ? parsedLead.addedFindings : []
    const validTargetIds = new Set(entriesById.keys())
    if (activeLeadSlot) {
      for (const af of addedFindingsList) {
        if (af.issueId) validTargetIds.add(af.issueId)
      }
    }
    const decisionById = new Map(parsedLead.items.map(it => [it.issueId, it]))
    const mergeEdges = new Map()
    let mergeErr
    for (const item of parsedLead.items) {
      if (item.decision !== 'merged') continue
      if (!item.mergedInto) { mergeErr = 'Merged decision for ' + item.issueId + ' is missing a valid mergedInto target'; break }
      if (item.mergedInto === item.issueId) { mergeErr = 'Self-merge detected: ' + item.issueId + ' cannot merge into itself'; break }
      if (!validTargetIds.has(item.mergedInto)) { mergeErr = 'Invalid mergedInto target ' + item.mergedInto + ' for ' + item.issueId + ': finding does not exist in ledger or addedFindings'; break }
      mergeEdges.set(item.issueId, item.mergedInto)
    }
    const canonicalMergeTarget = new Map()
    if (!mergeErr && mergeEdges.size > 0) {
      for (const startId of mergeEdges.keys()) {
        const visited = new Set([startId])
        let cur = mergeEdges.get(startId)
        while (true) {
          if (visited.has(cur)) { mergeErr = 'Merge cycle detected involving ' + cur; break }
          if (!validTargetIds.has(cur)) { mergeErr = 'Invalid mergedInto target ' + cur + ': finding does not exist in ledger or addedFindings'; break }
          visited.add(cur)
          const next = mergeEdges.get(cur)
          if (!next) {
            if (decisionById.get(cur) && decisionById.get(cur).decision === 'rejected') {
              mergeErr = 'Cannot merge ' + startId + ' into rejected finding ' + cur
            } else {
              canonicalMergeTarget.set(startId, cur)
            }
            break
          }
          cur = next
        }
        if (mergeErr) break
      }
    }
    if (mergeErr) {
      leadConfirmationStatus = 'unparsed'
      leadValidationError = mergeErr
    } else {
      leadConfirmationStatus = 'confirmed'
      leadConfirmationSummary = parsedLead.summary
      if (addedFindingsList.length > 0 && activeLeadSlot) {
        for (const af of addedFindingsList) {
          const obs = {
            slotId: activeLeadSlot,
            severity: af.severity,
            ...(af.file ? { file: af.file } : {}),
            ...(af.line !== undefined ? { line: af.line } : {}),
            title: af.title,
            ...(af.detail ? { detail: af.detail } : {}),
            ...(af.evidence ? { evidence: af.evidence } : {}),
            round
          }
          const ok = obsKey(obs)
          const existingByIdMatch = af.issueId ? entriesById.get(af.issueId) : undefined
          const existingAdded =
            (existingByIdMatch && (existingByIdMatch.observations || []).some(o => obsKey(o) === ok) ? existingByIdMatch : undefined) ||
            Array.from(entriesById.values()).find(e => (e.observations || []).some(o => obsKey(o) === ok))
          if (existingAdded) {
            existingAdded.leadDecision = 'confirmed'
            existingAdded.leadSeverity = af.severity
            if (af.rank !== undefined) existingAdded.leadRank = af.rank
            if (af.recommendedFix) existingAdded.leadRecommendedFix = af.recommendedFix
            existingAdded.leadSlotId = activeLeadSlot
            existingAdded.leadUpdatedAt = nowIso
            leadCounts.added++
            continue
          }
          let newId
          if (af.issueId && !entriesById.has(af.issueId)) {
            newId = af.issueId
            trackNum(newId)
          } else {
            maxNum++
            newId = formatIssueId(maxNum)
          }
          entriesById.set(newId, {
            issueId: newId,
            severity: af.severity,
            ...(af.file ? { file: af.file } : {}),
            ...(af.line !== undefined ? { line: af.line } : {}),
            title: af.title,
            ...(af.detail ? { detail: af.detail } : {}),
            ...(af.evidence ? { evidence: af.evidence } : {}),
            ...(isBlocking(af.severity) && !af.evidence ? { missingEvidence: true } : {}),
            firstSeenRound: round,
            lastSeenRound: round,
            sources: [activeLeadSlot],
            observations: [obs],
            validity: 'confirmed',
            validityActor: activeLeadSlot,
            validityUpdatedAt: nowIso,
            disposition: 'none',
            verification: 'unverified',
            leadDecision: 'confirmed',
            leadSeverity: af.severity,
            ...(af.rank !== undefined ? { leadRank: af.rank } : {}),
            ...(af.recommendedFix ? { leadRecommendedFix: af.recommendedFix } : {}),
            leadSlotId: activeLeadSlot,
            leadUpdatedAt: nowIso,
            history: [{ field: 'validity', from: 'pending', to: 'confirmed', actor: activeLeadSlot, reason: 'Added by Lead Reviewer during final confirmation', at: nowIso }]
          })
          leadCounts.added++
        }
      }

      for (const e of entriesById.values()) {
        delete e.mergedFrom
        if (e.leadDecision !== 'confirmed' || e.leadSlotId !== activeLeadSlot) delete e.leadRank
      }

      const applyLeadSeverity = (entry, nextSev) => {
        const baseline = entry.originalSeverity || entry.severity
        if (nextSev !== baseline) entry.originalSeverity = baseline
        else delete entry.originalSeverity
        entry.severity = nextSev
        if (isBlocking(entry.severity)) {
          if (entry.evidence) delete entry.missingEvidence
          else entry.missingEvidence = true
        } else {
          delete entry.missingEvidence
        }
      }

      for (const item of parsedLead.items) {
        const entry = entriesById.get(item.issueId)
        if (!entry) continue
        const userOwned = entry.validityActor === 'user' || entry.dispositionActor === 'user'
        entry.leadDecision = item.decision
        if (activeLeadSlot) entry.leadSlotId = activeLeadSlot
        if (item.reason) entry.leadReason = item.reason
        else delete entry.leadReason
        entry.leadUpdatedAt = nowIso

        if (item.decision === 'confirmed' || item.decision === 'upgraded' || item.decision === 'downgraded') {
          delete entry.mergedInto
          delete entry.leadRejectionCategory
          const targetSev = item.severity || (item.decision === 'downgraded' ? 'low' : item.decision === 'upgraded' ? 'high' : entry.severity)
          const preSev = entry.originalSeverity || entry.severity
          entry.leadSeverity = targetSev
          if (item.rank !== undefined) entry.leadRank = item.rank
          if (item.revisedSummary) entry.leadRevisedSummary = item.revisedSummary
          else delete entry.leadRevisedSummary
          if (item.recommendedFix) entry.leadRecommendedFix = item.recommendedFix
          else delete entry.leadRecommendedFix
          if (item.decision === 'confirmed') leadCounts.confirmed++
          else if (item.decision === 'upgraded') leadCounts.upgraded++
          else if (item.decision === 'downgraded') leadCounts.downgraded++
          if (item.decision === 'confirmed' && SEVERITY_RANK[targetSev] < SEVERITY_RANK[preSev]) leadCounts.upgraded++
          if (!userOwned) {
            applyLeadSeverity(entry, targetSev)
            if (item.revisedTitle) entry.title = item.revisedTitle
            if (item.decision === 'downgraded') {
              if (entry.validity === 'pending') setValidity(entry, 'confirmed', leadActor, nowIso, item.reason, item.evidence)
            } else if (entry.validity !== 'confirmed') {
              setValidity(entry, 'confirmed', leadActor, nowIso, item.reason, item.evidence)
              delete entry.withdrawnWithEvidence
            }
          }
        } else if (item.decision === 'merged') {
          leadCounts.merged++
          const rootId = canonicalMergeTarget.get(item.issueId)
          entry.mergedInto = rootId
          delete entry.leadSeverity
          delete entry.leadRank
          delete entry.leadRejectionCategory
          delete entry.leadRevisedSummary
          delete entry.leadRecommendedFix
          const target = entriesById.get(rootId)
          if (target) {
            for (const s of entry.sources || []) {
              if (!target.sources.includes(s)) target.sources.push(s)
            }
            if (!target.evidence && entry.evidence) {
              target.evidence = entry.evidence
              if (isBlocking(target.severity)) delete target.missingEvidence
            }
            const mergedList = Array.isArray(target.mergedFrom) ? target.mergedFrom : []
            if (!mergedList.includes(entry.issueId)) {
              mergedList.push(entry.issueId)
              mergedList.sort((a, b) => parseIssueNumber(a) - parseIssueNumber(b) || cmpCodePoint(a, b))
            }
            target.mergedFrom = mergedList
          }
        } else if (item.decision === 'rejected') {
          leadCounts.rejected++
          if (isUnreasonableCategory(item.rejectionCategory)) leadCounts.prunedUnreasonable++
          delete entry.leadSeverity
          delete entry.leadRank
          delete entry.mergedInto
          delete entry.leadRevisedSummary
          delete entry.leadRecommendedFix
          if (item.rejectionCategory) entry.leadRejectionCategory = item.rejectionCategory
          else delete entry.leadRejectionCategory
          if (!userOwned) {
            setValidity(entry, 'rejected', leadActor, nowIso, item.reason, item.evidence)
            delete entry.withdrawnWithEvidence
          }
        }
      }

      if (Array.isArray(parsedLead.priorityOrder) && parsedLead.priorityOrder.length > 0) {
        let nextPos = 1
        const seenCanon = new Set()
        for (const rawId of parsedLead.priorityOrder) {
          const resolvedId = canonicalMergeTarget.get(rawId) || rawId
          if (seenCanon.has(resolvedId)) continue
          seenCanon.add(resolvedId)
          const entry = entriesById.get(resolvedId)
          if (!entry || isEntryExcludedByLead(entry)) continue
          if (entry.leadRank === undefined) entry.leadRank = nextPos
          nextPos++
        }
      }
      const activeRanked = sortEntriesByPriority(
        Array.from(entriesById.values()).filter(e => !isEntryExcludedByLead(e) && typeof e.leadRank === 'number')
      )
      if (activeRanked.length > 0) leadPriorityOrder = activeRanked.map(e => e.issueId)
    }
  }
}

// 2.6. Apply conservative (fail-closed) peer cross-review issueResolutions when no Lead Reviewer is active.
if (!activeLeadSlot) {
  const crossReports = reports.filter(r => r.crossReview && r.crossReview.parsed === true)
  const crossSlots = crossReports.map(r => r.slotId)
  const votesByIssue = new Map()
  for (const rep of crossReports) {
    const resolutions = rep.crossReview && rep.crossReview.issueResolutions
    if (!Array.isArray(resolutions) || resolutions.length === 0) continue
    for (const res of resolutions) {
      if (!res.issueId || !entriesById.has(res.issueId)) continue
      let slotMap = votesByIssue.get(res.issueId)
      if (!slotMap) { slotMap = new Map(); votesByIssue.set(res.issueId, slotMap) }
      slotMap.set(rep.slotId, res)
    }
  }
  if (votesByIssue.size > 0) {
    const combineNotes = (items, field, maxLen) => {
      const parts = items.map(([, r]) => (typeof r[field] === 'string' ? r[field].trim() : '')).filter(Boolean)
      return parts.length > 0 ? Array.from(new Set(parts)).join(' | ').slice(0, maxLen) : undefined
    }
    for (const [issueId, slotVotes] of votesByIssue.entries()) {
      const entry = entriesById.get(issueId)
      if (!entry) continue
      if (entry.validityActor === 'user' || entry.dispositionActor === 'user') continue
      if (entry.leadDecision) continue
      const voteList = Array.from(slotVotes.entries())
      if (voteList.length === 0) continue
      const proposers = Array.from(new Set((entry.sources || []).filter(isValidSlotId)))
      const confirmVotes = voteList.filter(([, r]) => r.stance === 'confirm')
      const disputeVotes = voteList.filter(([, r]) => r.stance === 'dispute')
      const withdrawVotes = voteList.filter(([, r]) => r.stance === 'withdraw')
      const downgradeVotes = voteList.filter(([, r]) => r.stance === 'downgrade')

      const allProposersWithdrawWithEvidence =
        proposers.length > 0 &&
        confirmVotes.length === 0 &&
        proposers.every((p) => {
          const v = slotVotes.get(p)
          return Boolean(v && v.stance === 'withdraw' && typeof v.evidence === 'string' && v.evidence.trim().length > 0)
        })
      if (allProposersWithdrawWithEvidence) {
        const combinedEvidence = combineNotes(withdrawVotes, 'evidence', 500)
        const combinedReason = combineNotes(withdrawVotes, 'reason', 400) || 'Withdrawn with evidence during peer cross-review'
        setValidity(entry, 'rejected', 'reviewer', nowIso, combinedReason, combinedEvidence)
        entry.withdrawnWithEvidence = true
        continue
      }

      const baselineSev = entry.originalSeverity || entry.severity
      const allUnanimousDowngrade =
        proposers.length > 0 &&
        downgradeVotes.length === voteList.length &&
        proposers.every(p => slotVotes.get(p)?.stance === 'downgrade') &&
        voteList.every(([, r]) =>
          Boolean(
            r.severity &&
            SEVERITY_RANK[r.severity] > SEVERITY_RANK[baselineSev] &&
            ((typeof r.evidence === 'string' && r.evidence.trim().length > 0) ||
              (typeof r.reason === 'string' && r.reason.trim().length > 0))
          )
        )
      if (allUnanimousDowngrade) {
        let targetSev = voteList[0][1].severity
        for (const [, r] of voteList) {
          if (r.severity && SEVERITY_RANK[r.severity] < SEVERITY_RANK[targetSev]) targetSev = r.severity
        }
        if (targetSev !== baselineSev) {
          entry.originalSeverity = baselineSev
          entry.severity = targetSev
        }
        if (!isBlocking(entry.severity)) delete entry.missingEvidence
        const combinedEvidence = combineNotes(downgradeVotes, 'evidence', 500)
        const combinedReason = combineNotes(downgradeVotes, 'reason', 400) || ('Unanimously downgraded to ' + targetSev + ' during peer cross-review')
        if (entry.validity !== 'confirmed') {
          setValidity(entry, 'confirmed', 'reviewer', nowIso, combinedReason, combinedEvidence)
          delete entry.withdrawnWithEvidence
        } else {
          entry.validityActor = 'reviewer'
          entry.validityReason = combinedReason
          entry.validityUpdatedAt = nowIso
          if (combinedEvidence) entry.counterEvidence = combinedEvidence
          if (!Array.isArray(entry.history)) entry.history = []
          entry.history.push({ field: 'validity', from: entry.validity, to: 'confirmed', actor: 'reviewer', reason: combinedReason, at: nowIso })
        }
        continue
      }

      const allParticipatingConfirm = crossSlots.length >= 2 && crossSlots.every(s => slotVotes.get(s)?.stance === 'confirm')
      if (allParticipatingConfirm) {
        const combinedEvidence = combineNotes(confirmVotes, 'evidence', 500)
        const combinedReason = combineNotes(confirmVotes, 'reason', 400) || 'Confirmed unanimously during peer cross-review'
        setValidity(entry, 'confirmed', 'reviewer', nowIso, combinedReason, combinedEvidence)
        delete entry.withdrawnWithEvidence
        continue
      }

      const distinctStances = new Set(voteList.map(([, r]) => r.stance))
      const hasNonProposerChallenge = voteList.some(
        ([slot, r]) => !proposers.includes(slot) && (r.stance === 'dispute' || r.stance === 'withdraw' || r.stance === 'downgrade')
      )
      if (disputeVotes.length > 0 || distinctStances.size >= 2 || hasNonProposerChallenge) {
        const reasonSrc = disputeVotes.length > 0 ? disputeVotes : voteList
        const combinedEvidence = combineNotes(reasonSrc, 'evidence', 500)
        const combinedReason = combineNotes(reasonSrc, 'reason', 400) || 'Peers disagreed on this finding during cross-review'
        setValidity(entry, 'disputed', 'reviewer', nowIso, combinedReason, combinedEvidence)
        delete entry.withdrawnWithEvidence
      }
    }
  }
}

// 3. Apply per-item fix-summary / coordinator-decision dispositions for the current round (when fixes are enabled).
if (!isReadOnlyManualContinuation && !isBotHomeOnly && (!isArchitectureMode || effectiveFixVerification)) {
  const currentFixes = collectFixInputs(activeRoundDir, round, fallbackFixerRole)
  applyFixDispositions(entriesById, currentFixes, nowIso)
}

// 4. Round 2+ Verification & O12 Dispute Adjudication aggregation (isomorphic to ledger.ts).
const requiredEntries = Array.from(entriesById.values()).filter(e => e.requiresVerification === true)
const validReports = reports.filter(r => r.parsed)
const validExpectedOrder = expectedOrder.filter(isValidSlotId)
const allReportsReady = validExpectedOrder.length > 0
  ? validExpectedOrder.every(s => reportSlots.includes(s))
  : reportSlots.length > 0
const missingVerificationSlotsSet = new Set()
const missingVerificationIdsSet = new Set()

if (requiredEntries.length > 0 && validReports.length > 0) {
  const validSlots = validReports.map(r => r.slotId)
  const votesByIssueAndSlot = new Map()

  for (const rep of validReports) {
    const ver = rep.verification
    if (!ver || !ver.parsed) {
      missingVerificationSlotsSet.add(rep.slotId)
      for (const reqEntry of requiredEntries) missingVerificationIdsSet.add(reqEntry.issueId)
      continue
    }
    const reportedMap = new Map()
    for (const item of ver.items) reportedMap.set(item.issueId, item)
    for (const reqEntry of requiredEntries) {
      const vote = reportedMap.get(reqEntry.issueId)
      if (!vote) {
        missingVerificationSlotsSet.add(rep.slotId)
        missingVerificationIdsSet.add(reqEntry.issueId)
        continue
      }
      if (!votesByIssueAndSlot.has(reqEntry.issueId)) votesByIssueAndSlot.set(reqEntry.issueId, new Map())
      votesByIssueAndSlot.get(reqEntry.issueId).set(rep.slotId, vote)

      if (!Array.isArray(reqEntry.verifications)) reqEntry.verifications = []
      const existingIdx = reqEntry.verifications.findIndex(v => v.slotId === rep.slotId && v.round === round)
      const prevVote = existingIdx >= 0 ? reqEntry.verifications[existingIdx] : undefined
      const sameVote = Boolean(
        prevVote &&
        prevVote.result === vote.result &&
        (prevVote.note || '') === (vote.note || '') &&
        (prevVote.evidence || '') === (vote.evidence || '')
      )
      const voteRecord = {
        slotId: rep.slotId,
        round,
        result: vote.result,
        ...(vote.note ? { note: vote.note } : {}),
        ...(vote.evidence ? { evidence: vote.evidence } : {}),
        at: sameVote && prevVote ? prevVote.at : nowIso
      }
      if (existingIdx >= 0) reqEntry.verifications[existingIdx] = voteRecord
      else reqEntry.verifications.push(voteRecord)
    }
  }

  for (const entry of requiredEntries) {
    if (entry.validityActor === 'user' || entry.dispositionActor === 'user') continue
    const slotVotes = votesByIssueAndSlot.get(entry.issueId)
    const voteList = slotVotes ? Array.from(slotVotes.entries()) : []
    if (voteList.length === 0) {
      entry.verification = 'unverified'
      continue
    }

    const wasAuthorRejectedOrDisputed =
      entry.validity === 'disputed' ||
      (entry.validity === 'rejected' && entry.validityActor !== 'user' && !entry.withdrawnWithEvidence)
    const hasDisputeVote = voteList.some(([, v]) => v.result === 'upheld' || v.result === 'withdrawn')

    if (wasAuthorRejectedOrDisputed || hasDisputeVote) {
      const failedFixVote = voteList.find(([, v]) => v.result === 'not_fixed' || v.result === 'regressed')
      if (failedFixVote) {
        setValidity(entry, 'disputed', failedFixVote[0], nowIso, failedFixVote[1].note)
        delete entry.withdrawnWithEvidence
        setVerification(entry, 'failed', failedFixVote[0], nowIso, failedFixVote[1].note)
        continue
      }
      const upheldVote = voteList.find(([, v]) => v.result === 'upheld')
      const unbackedWithdraw = voteList.find(
        ([, v]) => v.result === 'withdrawn' && !(typeof v.evidence === 'string' && v.evidence.trim().length > 0)
      )
      if (upheldVote) {
        setValidity(entry, 'disputed', upheldVote[0], nowIso, upheldVote[1].note, upheldVote[1].evidence)
        delete entry.withdrawnWithEvidence
        continue
      }
      if (unbackedWithdraw) {
        const reason = unbackedWithdraw[1].note || 'Reviewer withdrew finding without verified counter-evidence; conservatively held as disputed'
        setValidity(entry, 'disputed', unbackedWithdraw[0], nowIso, reason)
        delete entry.withdrawnWithEvidence
        continue
      }
      const allWithdrawnWithEvidence =
        allReportsReady &&
        validSlots.length > 0 &&
        validSlots.every((slotId) => {
          const v = slotVotes && slotVotes.get(slotId)
          return Boolean(v && v.result === 'withdrawn' && typeof v.evidence === 'string' && v.evidence.trim().length > 0)
        })
      if (allWithdrawnWithEvidence) {
        const combinedEvidence = validSlots.map(s => slotVotes.get(s).evidence).filter(Boolean).join(' | ').slice(0, 500)
        const combinedNote = validSlots.map(s => slotVotes.get(s).note).filter(Boolean).join(' | ').slice(0, 400)
        setValidity(entry, 'rejected', 'reviewer', nowIso, combinedNote || undefined, combinedEvidence)
        entry.withdrawnWithEvidence = true
        continue
      }
      const allFixed =
        allReportsReady &&
        validSlots.length > 0 &&
        validSlots.every(slotId => slotVotes && slotVotes.get(slotId)?.result === 'fixed')
      if (allFixed) {
        if (entry.validity !== 'confirmed') setValidity(entry, 'confirmed', 'reviewer', nowIso)
        delete entry.withdrawnWithEvidence
        if (entry.disposition === 'none' || entry.disposition === 'to_fix') {
          setDisposition(entry, 'fixed', 'reviewer', nowIso)
        }
        setVerification(entry, 'passed', 'reviewer', nowIso)
      }
    } else {
      const failedVote = voteList.find(([, v]) => v.result === 'not_fixed' || v.result === 'regressed')
      if (failedVote) {
        if (entry.validity === 'pending') setValidity(entry, 'confirmed', failedVote[0], nowIso, failedVote[1].note)
        setVerification(entry, 'failed', failedVote[0], nowIso, failedVote[1].note)
      } else if (
        allReportsReady &&
        validSlots.length > 0 &&
        validSlots.every(slotId => slotVotes && slotVotes.get(slotId)?.result === 'fixed')
      ) {
        if (entry.validity === 'pending') setValidity(entry, 'confirmed', 'reviewer', nowIso)
        if (entry.disposition === 'none' || entry.disposition === 'to_fix') setDisposition(entry, 'fixed', 'reviewer', nowIso)
        const combinedNote = validSlots.map(s => slotVotes && slotVotes.get(s)?.note).filter(Boolean).join(' | ').slice(0, 400)
        setVerification(entry, 'passed', 'reviewer', nowIso, combinedNote || undefined)
      } else {
        if (entry.verification !== 'unverified') setVerification(entry, 'unverified', 'reviewer', nowIso)
      }
    }
  }
}

// 5. Stabilize timestamps & history against existingLedger for idempotent repeated runs.
for (const entry of entriesById.values()) {
  const prev = existingById.get(entry.issueId)
  if (!prev) continue
  if (
    prev.validity === entry.validity &&
    prev.validityActor === entry.validityActor &&
    (prev.validityReason || '') === (entry.validityReason || '') &&
    (prev.counterEvidence || '') === (entry.counterEvidence || '') &&
    Boolean(prev.withdrawnWithEvidence) === Boolean(entry.withdrawnWithEvidence)
  ) {
    if (prev.validityUpdatedAt) entry.validityUpdatedAt = prev.validityUpdatedAt
  }
  if (
    prev.disposition === entry.disposition &&
    prev.dispositionActor === entry.dispositionActor &&
    (prev.dispositionReason || '') === (entry.dispositionReason || '')
  ) {
    if (prev.dispositionUpdatedAt) entry.dispositionUpdatedAt = prev.dispositionUpdatedAt
  }
  if (
    prev.verification === entry.verification &&
    prev.verificationActor === entry.verificationActor &&
    (prev.verificationReason || '') === (entry.verificationReason || '')
  ) {
    if (prev.verificationUpdatedAt) entry.verificationUpdatedAt = prev.verificationUpdatedAt
  }
  if (
    prev.leadDecision === entry.leadDecision &&
    prev.leadSeverity === entry.leadSeverity &&
    prev.originalSeverity === entry.originalSeverity &&
    prev.leadRank === entry.leadRank &&
    prev.mergedInto === entry.mergedInto &&
    JSON.stringify(prev.mergedFrom || []) === JSON.stringify(entry.mergedFrom || []) &&
    prev.leadRejectionCategory === entry.leadRejectionCategory &&
    (prev.leadRevisedSummary || '') === (entry.leadRevisedSummary || '') &&
    (prev.leadRecommendedFix || '') === (entry.leadRecommendedFix || '') &&
    (prev.leadReason || '') === (entry.leadReason || '') &&
    prev.leadSlotId === entry.leadSlotId
  ) {
    if (prev.leadUpdatedAt) entry.leadUpdatedAt = prev.leadUpdatedAt
  }
  if (
    prev.validity === entry.validity &&
    prev.disposition === entry.disposition &&
    prev.verification === entry.verification &&
    prev.severity === entry.severity &&
    prev.originalSeverity === entry.originalSeverity &&
    Array.isArray(prev.history) &&
    prev.history.length > 0
  ) {
    entry.history = structuredClone(prev.history)
  }
}

const orderedEntries = sortEntriesByPriority(Array.from(entriesById.values()))
const missingVerificationSlots = Array.from(missingVerificationSlotsSet)
const missingVerificationIssueIds = Array.from(missingVerificationIdsSet).sort(
  (a, b) => parseIssueNumber(a) - parseIssueNumber(b) || cmpCodePoint(a, b)
)
const configuredSlots = validExpectedOrder.length > 0 ? validExpectedOrder : reportSlots
const summaryBlockingBySlot = reports.map(r => r.summaryBlocking).filter(Boolean)
const proposerFixQueue = (isArchitectureMode && explicitFixEnabled !== true)
  ? []
  : computeProposerFixQueue(orderedEntries, round, configuredSlots, summaryBlockingBySlot, activeLeadSlot)

const hasActiveLeadForRound = Boolean(
  activeLeadSlot &&
  configuredSlots.length >= 2 &&
  configuredSlots.includes(activeLeadSlot)
)
const shouldEvaluateIntraPeerCross = Boolean(
  !isLegacyArch &&
  !isBotHomeOnly &&
  configuredSlots.length >= 2 &&
  !hasActiveLeadForRound
)

let architectureCrossReview
if (isLegacyArch || shouldEvaluateIntraPeerCross || (isArchitectureMode && !hasActiveLeadForRound)) {
  const effectiveMaxRounds = isBotHomeOnly ? 1 : Math.max(1, rawMaxRounds)
  const convergedSlots = []
  const unconvergedSlots = []
  const openTopics = []
  const seenOpenNorm = new Set()
  for (const rep of reports) {
    const cr = rep.crossReview
    if (cr && cr.parsed && cr.converged === true) convergedSlots.push(rep.slotId)
    else unconvergedSlots.push(rep.slotId)
    if (cr && cr.parsed && Array.isArray(cr.disagreements)) {
      for (const d of cr.disagreements) {
        if (d.material === false || !d.topic) continue
        const n = normalizeTopic(d.topic)
        if (!n || seenOpenNorm.has(n)) continue
        seenOpenNorm.add(n)
        openTopics.push(d.topic)
      }
    }
  }
  if (!isLegacyArch) {
    const readySlots = []
    const pendingSlots = []
    for (const s of configuredSlots) {
      const rep = reports.find(r => r.slotId === s)
      if (rep && rep.hasIntraCrossFile) readySlots.push(s)
      else pendingSlots.push(s)
    }
    let action = 'synthesize-single-round'
    let reason = ''
    if (isBotHomeOnly || configuredSlots.length < 2) {
      action = 'synthesize-single-round'
      reason = 'Single-reviewer or bot-home-readonly review (no peer cross-review needed)'
    } else if (pendingSlots.length > 0) {
      action = 'run-intra-round-cross-review'
      reason = 'Round ' + round + ' independent reviews complete (no Lead selected); run automatic intra-round peer cross-review (r.2) inside Round ' + round
    } else if (reports.length > 0 && convergedSlots.length === reports.length) {
      action = 'synthesize-converged'
      reason = 'All reviewers converged during Round ' + round + ' intra-round peer cross-review'
    } else {
      action = 'synthesize-round'
      reason = 'Round ' + round + ' intra-round peer cross-review complete; proceed to round synthesis / triage'
    }
    architectureCrossReview = {
      round,
      maxRounds: effectiveMaxRounds,
      intraRound: true,
      reviewerCount: configuredSlots.length,
      readySlots,
      pendingSlots,
      action,
      converged: action === 'synthesize-converged',
      deadlockDetected: false,
      convergedSlots,
      unconvergedSlots,
      openDisagreementTopics: openTopics,
      reason
    }
  } else {
    let action = 'synthesize-single-round'
    let deadlockDetected = false
    let previousOpenDisagreementTopics
    let reason = ''
    if (effectiveMaxRounds < 2 || configuredSlots.length < 2) {
      action = 'synthesize-single-round'
      reason = 'Single-round architecture review (single reviewer, maxRounds=1, or bot-home-readonly)'
    } else if (round === 1) {
      action = 'continue-cross-review'
      reason = 'Round 1 independent reviews complete; proceed to Round 2 peer cross-review'
    } else if (reports.length > 0 && convergedSlots.length === reports.length) {
      action = 'synthesize-converged'
      reason = 'All active reviewers converged in Round ' + round
    } else {
      if (round >= 3 && prevDir) {
        let prevOpenTopics = []
        let prevUnconvergedCount = 0
        try {
          const prevNames = fs.readdirSync(prevDir)
          const prevSeen = new Set()
          for (const pName of prevNames) {
            const pm = pName.match(/^([a-z0-9_-]+)-review\\.md$/i)
            if (!pm || !isValidSlotId(pm[1])) continue
            const pRaw = fs.readFileSync(path.join(prevDir, pName), 'utf8')
            const pCr = parseCrossReviewBlock(pRaw)
            if (!pCr || !pCr.parsed || pCr.converged !== true) prevUnconvergedCount++
            if (pCr && pCr.parsed && Array.isArray(pCr.disagreements)) {
              for (const d of pCr.disagreements) {
                if (d.material === false || !d.topic) continue
                const n = normalizeTopic(d.topic)
                if (n && !prevSeen.has(n)) { prevSeen.add(n); prevOpenTopics.push(d.topic) }
              }
            }
          }
        } catch { /* ignore */ }
        if (prevOpenTopics.length > 0) previousOpenDisagreementTopics = prevOpenTopics
        const bothHaveTopics = openTopics.length > 0 && prevOpenTopics.length > 0
        const didNotShrink = bothHaveTopics && openTopics.length >= prevOpenTopics.length && unconvergedSlots.length >= prevUnconvergedCount
        const repeated = bothHaveTopics && openTopics.some(cur => prevOpenTopics.some(prev => topicOverlap(cur, prev))) && openTopics.length >= prevOpenTopics.length
        const noTopicProgress = openTopics.length === 0 && prevOpenTopics.length === 0 && prevUnconvergedCount > 0 && unconvergedSlots.length >= prevUnconvergedCount
        if (repeated || didNotShrink || noTopicProgress) {
          deadlockDetected = true
          action = 'synthesize-deadlock'
          reason = bothHaveTopics
            ? 'Open disagreements failed to shrink (R' + (round - 1) + ': ' + prevOpenTopics.length + ' -> R' + round + ': ' + openTopics.length + '); halt and surface unresolved trade-offs'
            : 'Reviewers remained unconverged without narrowing open disagreements; halt and surface unresolved trade-offs'
        }
      }
      if (!deadlockDetected) {
        if (round >= effectiveMaxRounds) {
          action = 'synthesize-max-rounds'
          reason = 'Reached maxRounds (' + effectiveMaxRounds + ') with remaining open trade-offs; stop and synthesize'
        } else {
          action = 'continue-cross-review'
          reason = 'Open material disagreements remain; advance to Round ' + (round + 1) + ' peer cross-review'
        }
      }
    }
    architectureCrossReview = {
      round,
      maxRounds: effectiveMaxRounds,
      reviewerCount: configuredSlots.length,
      action,
      ...(action === 'continue-cross-review' ? { nextRound: round + 1 } : {}),
      converged: action === 'synthesize-converged',
      deadlockDetected,
      convergedSlots,
      unconvergedSlots,
      openDisagreementTopics: openTopics,
      ...(previousOpenDisagreementTopics ? { previousOpenDisagreementTopics } : {}),
      reason
    }
  }
}
const leadRequiredForRound = Boolean(
  activeLeadSlot &&
  configuredSlots.length >= 2 &&
  configuredSlots.includes(activeLeadSlot) &&
  (!isArchitectureMode ||
    !architectureCrossReview ||
    (architectureCrossReview.action !== 'continue-cross-review' &&
      architectureCrossReview.action !== 'run-intra-round-cross-review'))
)
if (!leadConfirmationStatus && activeLeadSlot) {
  leadConfirmationStatus = leadRequiredForRound ? 'pending' : 'skipped'
}
const ledger = {
  schemaVersion: 1,
  runId,
  round,
  ...(previousRunId ? { previousRunId } : {}),
  updatedAt: nowIso,
  ...(activeLeadSlot ? { leadReviewer: activeLeadSlot } : {}),
  ...(leadConfirmationStatus ? { leadConfirmationStatus } : {}),
  ...(leadConfirmationSummary ? { leadConfirmationSummary } : {}),
  ...(leadPriorityOrder && leadPriorityOrder.length > 0 ? { leadPriorityOrder } : {}),
  ...(leadCounts.merged > 0 ? { leadMergedCount: leadCounts.merged } : {}),
  ...(leadCounts.upgraded > 0 ? { leadUpgradedCount: leadCounts.upgraded } : {}),
  ...(leadCounts.prunedUnreasonable > 0 ? { leadPrunedUnreasonableCount: leadCounts.prunedUnreasonable } : {}),
  ...(leadValidationError ? { leadValidationError } : {}),
  ...(missingVerificationSlots.length > 0 ? { missingVerificationSlots } : {}),
  ...(missingVerificationIssueIds.length > 0 ? { missingVerificationIssueIds } : {}),
  ...(proposerFixQueue.length > 0 ? { proposerFixQueue } : {}),
  entries: orderedEntries
}
const ledgerPath = path.join(targetDir, 'findings-ledger.json')
atomicWriteJson(ledgerPath, ledger)

const blockingEntries = orderedEntries.filter(e => isBlocking(e.severity) && !isEntryExcludedByLead(e))
const leadFailedApply = Boolean(applyLeadFlag && leadConfirmationStatus === 'unparsed')
const output = {
  ok: !leadFailedApply,
  ledgerPath,
  runId,
  round,
  totalCount: orderedEntries.length,
  blockingCount: blockingEntries.length,
  pendingBlockingCount: blockingEntries.filter(e => !isBlockingEntryResolved(e)).length,
  ...(leadPriorityOrder && leadPriorityOrder.length > 0 ? { priorityOrder: leadPriorityOrder } : {}),
  proposerFixQueue,
  ...(activeLeadSlot ? { leadReviewer: activeLeadSlot, leadConfirmationRequired: leadRequiredForRound, leadConfirmationStatus } : {}),
  ...(parsedLead ? {
    leadConfirmation: {
      status: leadConfirmationStatus,
      ...(resolvedLeadFile ? { reportPath: resolvedLeadFile } : {}),
      ...(leadConfirmationSummary ? { summary: leadConfirmationSummary } : {}),
      confirmedCount: leadCounts.confirmed,
      upgradedCount: leadCounts.upgraded,
      mergedCount: leadCounts.merged,
      rejectedCount: leadCounts.rejected,
      prunedUnreasonableCount: leadCounts.prunedUnreasonable,
      downgradedCount: leadCounts.downgraded,
      addedCount: leadCounts.added,
      ...(leadValidationError || parsedLead.error ? { error: leadValidationError || parsedLead.error } : {})
    }
  } : {}),
  ...(architectureCrossReview ? { architectureCrossReview } : {}),
  ...(missingVerificationSlots.length > 0 ? { missingVerificationSlots } : {}),
  ...(missingVerificationIssueIds.length > 0 ? { missingVerificationIssueIds } : {}),
  issues: orderedEntries.map(e => ({
    issueId: e.issueId,
    severity: e.severity,
    ...(e.originalSeverity ? { originalSeverity: e.originalSeverity } : {}),
    ...(e.leadRank !== undefined ? { leadRank: e.leadRank } : {}),
    ...(e.file ? { file: e.file } : {}),
    ...(e.line !== undefined ? { line: e.line } : {}),
    title: e.title,
    sources: e.sources,
    ...(e.missingEvidence ? { missingEvidence: true } : {}),
    validity: e.validity,
    ...(e.validityActor ? { validityActor: e.validityActor } : {}),
    ...(e.withdrawnWithEvidence ? { withdrawnWithEvidence: true } : {}),
    disposition: e.disposition,
    ...(e.dispositionActor ? { dispositionActor: e.dispositionActor } : {}),
    verification: e.verification,
    ...(e.requiresVerification ? { requiresVerification: true } : {}),
    ...(e.leadDecision ? { leadDecision: e.leadDecision } : {}),
    ...(e.leadSeverity ? { leadSeverity: e.leadSeverity } : {}),
    ...(e.mergedInto ? { mergedInto: e.mergedInto } : {}),
    ...(e.mergedFrom && e.mergedFrom.length > 0 ? { mergedFrom: e.mergedFrom } : {}),
    ...(e.leadRejectionCategory ? { leadRejectionCategory: e.leadRejectionCategory } : {}),
    ...(e.leadRevisedSummary ? { leadRevisedSummary: e.leadRevisedSummary } : {}),
    ...(e.leadRecommendedFix ? { leadRecommendedFix: e.leadRecommendedFix } : {}),
    ...(e.leadReason ? { leadReason: e.leadReason } : {}),
    ...(e.leadSlotId ? { leadSlotId: e.leadSlotId } : {})
  }))
}
process.stdout.write(JSON.stringify(output, null, 2) + '\\n')
`
}

export function writePrepareTriageScript(reportDir: string): string {
  const scriptPath = path.join(reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME)
  atomicWriteFile(scriptPath, buildPrepareTriageScript())
  return scriptPath
}
