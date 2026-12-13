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
// ReviewDock deterministic pre-triage ledger generator (zero external dependencies).
// Usage: node prepare-triage.mjs [--dir <reportDir>] [--prev <previousReportDir>]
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
        const note = sanitizeShortText(rec.note ?? rec.reason, 400)
        const evidence = sanitizeShortText(rec.evidence ?? rec.counterEvidence, 500)
        byId.set(issueId, { issueId, result, ...(note ? { note } : {}), ...(evidence ? { evidence } : {}) })
      }
    } catch { /* isolated */ }
  }
  return { present, parsed, items: Array.from(byId.values()) }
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
function isBlockingEntryResolved(e) {
  if (!isBlocking(e.severity)) return true
  if (e.verification === 'passed') return true
  if (e.disposition === 'accepted_risk') return true
  if (e.validity === 'rejected' && (e.validityActor === 'user' || e.withdrawnWithEvidence === true)) return true
  return false
}
function obsKey(o) { return o.round + '|' + o.slotId + '|' + o.severity + '|' + (o.file || '') + '|' + (o.line ?? '') + '|' + o.title }

// Parse CLI args
const argv = process.argv.slice(2)
let targetDir = path.dirname(fileURLToPath(import.meta.url))
let prevDirArg = null
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--dir' && argv[i + 1]) { targetDir = path.resolve(argv[++i]) }
  else if (argv[i] === '--prev' && argv[i + 1]) { prevDirArg = path.resolve(argv[++i]) }
}

const meta = readJsonSafe(path.join(targetDir, 'run-meta.json'))
const coord = readJsonSafe(path.join(targetDir, 'coordinator-state.json'))
const runId = (meta && meta.runId) || (coord && coord.runId) || path.basename(targetDir)
const round = (meta && Number.isSafeInteger(meta.round) && meta.round >= 1 ? meta.round : (coord && Number.isSafeInteger(coord.round) && coord.round >= 1 ? coord.round : 1))
const workspacePath = (meta && meta.workspacePath) || (coord && coord.projectDir) || undefined
const previousRunId = (meta && meta.previousRunId) || (coord && coord.previousRunId) || undefined
const prevDir = prevDirArg || (previousRunId && path.basename(previousRunId) === previousRunId ? path.join(path.dirname(targetDir), previousRunId) : null)
const previousLedger = prevDir ? readJsonSafe(path.join(prevDir, 'findings-ledger.json')) : null
const existingLedger = readJsonSafe(path.join(targetDir, 'findings-ledger.json'))

const dirEntries = fs.readdirSync(targetDir)
const reportSlots = []
const expectedOrder = (meta && Array.isArray(meta.expected) ? meta.expected : (coord && Array.isArray(coord.expectedSlots) ? coord.expectedSlots : (coord && Array.isArray(coord.expectedReviewers) ? coord.expectedReviewers : [])))
for (const s of expectedOrder) {
  if (isValidSlotId(s) && !reportSlots.includes(s) && fs.lstatSync(path.join(targetDir, s + '-review.md'), { throwIfNoEntry: false })?.isFile()) {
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

if (previousLedger && Array.isArray(previousLedger.entries)) {
  for (const prev of previousLedger.entries) {
    const c = structuredClone(prev)
    inheritedIds.add(c.issueId)
    trackNum(c.issueId)
    if (isBlocking(c.severity) && !isBlockingEntryResolved(c)) {
      c.requiresVerification = true
      if (c.verification === 'failed') c.verification = 'unverified'
    } else {
      delete c.requiresVerification
    }
    entriesById.set(c.issueId, c)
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
  const raw = fs.readFileSync(path.join(targetDir, slotId + '-review.md'), 'utf8')
  return {
    slotId,
    parsed: isReportParsed(raw),
    findings: extractStructuredFindings(raw, slotId, workspacePath),
    verification: parseVerificationBlock(raw)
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
      if (round > target.lastSeenRound) target.lastSeenRound = round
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

const orderedEntries = Array.from(entriesById.values()).sort(
  (a, b) => parseIssueNumber(a.issueId) - parseIssueNumber(b.issueId) || cmpCodePoint(a.issueId, b.issueId)
)
const ledger = {
  schemaVersion: 1,
  runId,
  round,
  ...(previousRunId ? { previousRunId } : {}),
  updatedAt: nowIso,
  entries: orderedEntries
}
const ledgerPath = path.join(targetDir, 'findings-ledger.json')
atomicWriteJson(ledgerPath, ledger)

const blockingEntries = orderedEntries.filter(e => isBlocking(e.severity))
const output = {
  ok: true,
  ledgerPath,
  runId,
  round,
  totalCount: orderedEntries.length,
  blockingCount: blockingEntries.length,
  pendingBlockingCount: blockingEntries.filter(e => !isBlockingEntryResolved(e)).length,
  issues: orderedEntries.map(e => ({
    issueId: e.issueId,
    severity: e.severity,
    ...(e.file ? { file: e.file } : {}),
    ...(e.line !== undefined ? { line: e.line } : {}),
    title: e.title,
    sources: e.sources,
    ...(e.missingEvidence ? { missingEvidence: true } : {}),
    validity: e.validity,
    ...(e.validityActor ? { validityActor: e.validityActor } : {}),
    disposition: e.disposition,
    ...(e.dispositionActor ? { dispositionActor: e.dispositionActor } : {}),
    verification: e.verification,
    ...(e.requiresVerification ? { requiresVerification: true } : {})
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
