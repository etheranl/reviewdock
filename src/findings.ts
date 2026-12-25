import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { CrStructuredFinding, FindingSeverity, ReviewerSlotId } from './protocol'

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  high: 0,
  medium: 1,
  low: 2,
  info: 3
}

function normalizeFindingSeverity(raw: unknown): FindingSeverity | null {
  const s = String(raw || '').trim().toLowerCase()
  if (/^(p0|blocker|critical|high|高危|严重|嚴重)$/.test(s)) return 'high'
  if (/^(p1|major|medium|中危|中等)$/.test(s)) return 'medium'
  if (/^(p2|p3|minor|nit|low|低优|低優|低危|轻微|輕微)$/.test(s)) return 'low'
  if (/^(info|note|suggestion|提示|建议|建議)$/.test(s)) return 'info'
  return null
}

export function normalizeWorkspaceRelativePath(rawFile: unknown, workspacePath?: string): string | undefined {
  if (typeof rawFile !== 'string') return undefined
  let clean = rawFile.trim().replace(/^`+|`+$/g, '').replace(/^["']+|["']+$/g, '')
  if (!clean) return undefined
  clean = clean.replace(/:\d+(?::\d+)?$/, '')
  if (workspacePath) {
    const ws = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '')
    const normalized = clean.replace(/\\/g, '/')
    if (normalized.startsWith(ws + '/')) {
      clean = normalized.slice(ws.length + 1)
    }
  }
  clean = clean.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean) || clean.includes('\0') || clean.split('/').some(seg => seg === '..')) return undefined
  if (!/[./]/.test(clean)) {
    // Extensionless single-segment names (Makefile, LICENSE, Dockerfile, CODEOWNERS)
    // and existing top-level module directories (src, backend, frontend, docs) are
    // accepted when they actually exist inside the workspace — otherwise the token
    // is too likely to be prose rather than a path.
    if (!workspacePath) return undefined
    try {
      const st = fs.lstatSync(path.join(workspacePath, clean))
      if (!st.isFile() && !st.isDirectory()) return undefined
    } catch {
      return undefined
    }
  }
  return clean.slice(0, 260)
}

function detectWorkspacePathIsDirectory(relPath: string, rawFile: unknown, workspacePath?: string): boolean | undefined {
  if (workspacePath) {
    try {
      const realWs = fs.realpathSync(workspacePath)
      const full = path.join(realWs, relPath)
      const st = fs.lstatSync(full)
      if (st.isDirectory()) return true
      if (st.isFile()) return false
      if (st.isSymbolicLink()) {
        const realTarget = fs.realpathSync(full)
        const checkRel = path.relative(realWs, realTarget)
        if (checkRel && !checkRel.startsWith('..') && !path.isAbsolute(checkRel)) {
          const targetSt = fs.lstatSync(realTarget)
          if (targetSt.isDirectory()) return true
          if (targetSt.isFile()) return false
        }
      }
    } catch {
      // Path does not exist on disk yet; fall through to trailing-slash hint.
    }
  }
  if (typeof rawFile === 'string') {
    const trimmed = rawFile.trim().replace(/^`+|`+$/g, '').replace(/^["']+|["']+$/g, '')
    if (trimmed.endsWith('/') || trimmed.endsWith('\\')) return true
  }
  return undefined
}

const EN_STOP_WORDS = /^(the|and|for|with|that|this|from|into|when|not|are|was|were|have|has|can|should|issue|bug|fix|high|medium|low|info)$/
const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g

function tokenizeTitle(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, ' ')
  const out = new Set<string>()

  for (const m of normalized.matchAll(CJK_RUN_RE)) {
    const run = m[0]
    if (run.length === 2) {
      out.add(run)
    } else if (run.length >= 3) {
      for (let i = 0; i < run.length - 1; i++) {
        out.add(run.slice(i, i + 2))
      }
    }
  }

  const nonCjk = normalized.replace(CJK_RUN_RE, ' ').split(/\s+/)
  for (const w of nonCjk) {
    if (w.length >= 2 && !EN_STOP_WORDS.test(w)) {
      out.add(w)
    }
  }
  return out
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const t of a) if (b.has(t)) intersection++
  const union = a.size + b.size - intersection
  return union === 0 ? 0 : intersection / union
}

function cmpCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function normalizeIssueId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().toUpperCase()
  if (!/^[A-Z]{2,10}-\d{1,6}$/.test(trimmed)) return undefined
  return trimmed
}

export function fingerprintFinding(severity: FindingSeverity, file: string | undefined, line: number | undefined, title: string): string {
  const bucket = line ? Math.floor(line / 6) : 0
  const stem = title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim().slice(0, 60)
  return createHash('sha256').update(`${file || ''}|${bucket}|${stem || severity}`).digest('hex').slice(0, 12)
}

export function extractStructuredFindings(
  markdown: string,
  agent: ReviewerSlotId,
  workspacePath?: string
): CrStructuredFinding[] {
  const raw = String(markdown || '')
  if (!raw.trim()) return []
  const out: CrStructuredFinding[] = []

  // 1. Prefer deterministic fenced ```reviewdock-findings JSON block
  const jsonBlockRe = /```reviewdock-findings\s*\r?\n([\s\S]*?)```/i
  const blockMatch = raw.match(jsonBlockRe)
  if (blockMatch?.[1]) {
    try {
      const parsed = JSON.parse(blockMatch[1].trim())
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.findings) ? parsed.findings : []
      for (const entry of arr) {
        if (!entry || typeof entry !== 'object') continue
        const rec = entry as Record<string, unknown>
        const severity = normalizeFindingSeverity(rec.severity)
        const title = typeof rec.title === 'string' ? rec.title.replace(/\s+/g, ' ').trim().slice(0, 180) : ''
        if (!severity || !title) continue
        const file = normalizeWorkspaceRelativePath(rec.file, workspacePath)
        const isDirectory = file ? detectWorkspacePathIsDirectory(file, rec.file, workspacePath) : undefined
        const parsedLine = typeof rec.line === 'number' && Number.isSafeInteger(rec.line)
          ? rec.line
          : typeof rec.line === 'string' && /^\d+$/.test(rec.line.trim())
            ? Number(rec.line.trim())
            : undefined
        // M-05: Preserve explicit `line: 0` (document/module-level finding) alongside concrete positive lines.
        const lineNum = parsedLine !== undefined && parsedLine >= 0 ? parsedLine : undefined
        const detail = typeof rec.detail === 'string' && rec.detail.trim()
          ? rec.detail.replace(/\s+/g, ' ').trim().slice(0, 260)
          : undefined
        const evidence = typeof rec.evidence === 'string' && rec.evidence.trim()
          ? rec.evidence.replace(/\s+/g, ' ').trim().slice(0, 400)
          : undefined
        const issueId = normalizeIssueId(rec.issueId)
        out.push({
          id: fingerprintFinding(severity, file, lineNum, title),
          ...(issueId ? { issueId } : {}),
          severity,
          ...(file ? { file } : {}),
          ...(lineNum !== undefined ? { line: lineNum } : {}),
          ...(isDirectory !== undefined ? { isDirectory } : {}),
          title,
          ...(detail ? { detail } : {}),
          ...(evidence ? { evidence } : {}),
          sources: [agent],
          status: 'open'
        })
      }
      if (out.length > 0) return out
    } catch {
      // Fall through to Markdown heuristic extraction
    }
  }

  // 2. Fallback heuristic extraction from severity-tagged Markdown bullets & headings
  const lines = raw.replace(/^<!--\s*reviewdock-summary[\s\S]*?-->\s*/i, '').split(/\r?\n/)
  let activeSectionSeverity: FindingSeverity | null = null
  let inFence = false

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence || !trimmed) continue

    const headingMatch = trimmed.match(/^#{2,4}\s+(.+)$/)
    if (headingMatch) {
      const hText = headingMatch[1]
      if (/^(?:高危|high|critical|blocker|p0)\b/i.test(hText)) { activeSectionSeverity = 'high'; continue }
      if (/^(?:中危|medium|major|p1)\b/i.test(hText)) { activeSectionSeverity = 'medium'; continue }
      if (/^(?:低优|低優|低危|low|minor|nit|p2)\b/i.test(hText)) { activeSectionSeverity = 'low'; continue }
      if (/^(?:提示|建议|info|notes?)\b/i.test(hText)) { activeSectionSeverity = 'info'; continue }
      if (/^(?:摘要|概要|总结|summary|overview|verification|验证|已修复|applied fixes)/i.test(hText)) {
        activeSectionSeverity = null
        continue
      }
    }

    const isItem = /^(?:[-*+]\s+|\d+[.)]\s+|###\s+)/.test(trimmed)
    if (!isItem) continue

    let severity: FindingSeverity | null = null
    const tagMatch =
      trimmed.match(/[\[(【]\s*(high|medium|low|info|critical|blocker|major|minor|nit|p0|p1|p2|高危|中危|低危|低优|低優|严重|提示|建议)\s*[\])】]/i) ??
      trimmed.match(/^(?:[-*+]\s+|\d+[.)]\s+|#{2,4}\s+)\*\*(high|medium|low|info|critical|blocker|major|minor|nit|p0|p1|p2|高危|中危|低危|低优|低優|严重|提示|建议)\*\*/i)
    if (tagMatch) severity = normalizeFindingSeverity(tagMatch[1])
    else if (activeSectionSeverity) severity = activeSectionSeverity
    if (!severity) continue

    const pathMatch = trimmed.match(/`?([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)+\.[A-Za-z0-9]{1,8})(?::(\d+))?`?/)
    const file = pathMatch ? normalizeWorkspaceRelativePath(pathMatch[1], workspacePath) : undefined
    const isDirectory = file ? detectWorkspacePathIsDirectory(file, pathMatch?.[1], workspacePath) : undefined
    const rawLineNum = pathMatch?.[2] !== undefined ? Number(pathMatch[2]) : undefined
    const lineNum = rawLineNum !== undefined && Number.isSafeInteger(rawLineNum) && rawLineNum >= 0 ? rawLineNum : undefined

    const cleanedTitle = trimmed
      .replace(/^(?:[-*+]\s+|\d+[.)]\s+|#{2,4}\s+)/, '')
      .replace(/\*\*?[\[(【]\s*(?:high|medium|low|info|critical|blocker|major|minor|nit|p0|p1|p2|高危|中危|低危|低优|低優|严重|提示|建议)\s*[\])】]\*\*?\s*[:：-]?\s*/i, '')
      .replace(/^\*\*(?:high|medium|low|info|critical|blocker|major|minor|nit|p0|p1|p2|高危|中危|低危|低优|低優|严重|提示|建议)\*\*\s*[:：—–\-]?\s*/i, '')
      .replace(pathMatch ? pathMatch[0] : '', '')
      .replace(/^[:：—–\-\s]+/, '')
      .replace(/\*\*/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180)
    if (cleanedTitle.length < 4) continue

    out.push({
      id: fingerprintFinding(severity, file, lineNum, cleanedTitle),
      severity,
      ...(file ? { file } : {}),
      ...(lineNum !== undefined ? { line: lineNum } : {}),
      ...(isDirectory !== undefined ? { isDirectory } : {}),
      title: cleanedTitle,
      sources: [agent],
      status: 'open'
    })
    if (out.length >= 40) break
  }

  return out
}

export type StructuredFindingCluster = {
  representative: CrStructuredFinding
  observations: CrStructuredFinding[]
}

export function clusterStructuredFindings(allFindings: CrStructuredFinding[]): StructuredFindingCluster[] {
  const merged: Array<CrStructuredFinding & { _tokens: Set<string>; _obs: CrStructuredFinding[]; _issueKey?: string }> = []
  const normalizeClusterIssueKey = (raw?: string): string | undefined => {
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim().toUpperCase()
    return trimmed || undefined
  }

  for (const f of allFindings) {
    const tokens = tokenizeTitle(f.title)
    const fIssueKey = normalizeClusterIssueKey(f.issueId)
    const match = merged.find((existing) => {
      // Findings carrying the same normalized issueId always coalesce into one entry.
      if (existing._issueKey && fIssueKey) {
        return existing._issueKey === fIssueKey
      }
      if (existing.file && f.file && existing.file === f.file) {
        const sim = jaccardSimilarity(existing._tokens, tokens)
        // Adjacent lines in the same file only merge when titles share some overlap —
        // two genuinely different defects next to each other must both be reported.
        if (existing.line && existing.line > 0 && f.line && f.line > 0 && Math.abs(existing.line - f.line) <= 6 && sim >= 0.15) return true
        if (sim >= 0.45) return true
      }
      if (!existing.file || !f.file || existing.file === f.file) {
        if (jaccardSimilarity(existing._tokens, tokens) >= 0.72) return true
      }
      return false
    })

    if (match) {
      match._obs.push(f)
      if (!match.issueId && fIssueKey) {
        match.issueId = normalizeIssueId(f.issueId) ?? fIssueKey
        match._issueKey = fIssueKey
      }
      for (const src of f.sources) {
        if (!match.sources.includes(src)) match.sources.push(src)
      }
      if (SEVERITY_RANK[f.severity] < SEVERITY_RANK[match.severity]) {
        match.severity = f.severity
      }
      if (!match.file && f.file) {
        match.file = f.file
        if (f.isDirectory !== undefined) match.isDirectory = f.isDirectory
      } else if (match.file && f.file && match.file === f.file && match.isDirectory === undefined && f.isDirectory !== undefined) {
        match.isDirectory = f.isDirectory
      }
      // M-05: Prefer concrete positive line > 0 over document-level line === 0 or undefined.
      if (f.line !== undefined) {
        if (match.line === undefined || (match.line === 0 && f.line > 0)) {
          match.line = f.line
        }
      }
      if (!match.detail && f.detail) match.detail = f.detail
      if (!match.evidence && f.evidence) match.evidence = f.evidence
      if (f.title.length > match.title.length && match.title.length < 24) {
        match.title = f.title
      }
    } else {
      merged.push({
        ...f,
        ...(fIssueKey ? { issueId: normalizeIssueId(f.issueId) ?? fIssueKey } : {}),
        sources: [...f.sources],
        _tokens: tokens,
        _obs: [f],
        ...(fIssueKey ? { _issueKey: fIssueKey } : {})
      })
    }
  }

  merged.sort((a, b) =>
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    b.sources.length - a.sources.length ||
    cmpCodePoint(a.file || '', b.file || '') ||
    (a.line || 0) - (b.line || 0) ||
    cmpCodePoint(a.title, b.title)
  )

  return merged.map(({ _tokens: _t, _obs, _issueKey: _ik, ...clean }) => ({
    representative: clean,
    observations: _obs
  }))
}

export function deduplicateFindings(allFindings: CrStructuredFinding[]): CrStructuredFinding[] {
  return clusterStructuredFindings(allFindings).map(c => c.representative)
}
