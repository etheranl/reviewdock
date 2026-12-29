import * as fs from 'node:fs'
import * as path from 'node:path'
import { baseAgentOf, isExtraSlotId, isValidReviewerSlotId, slotKeyOf } from '../config'
import { deduplicateFindings, extractStructuredFindings, fingerprintFinding, normalizeIssueId, normalizeWorkspaceRelativePath } from '../findings'
import type {
  ArchitectureLensId,
  CrFixPlanApprovalDecision,
  CrFixPlanApprovalItem,
  CrStructuredFinding,
  FindingSeverity,
  FixDecisionStatus,
  FixSummaryDisposition,
  LaunchSettings,
  LeadAddedFinding,
  LeadArchitectureDisagreementResolution,
  LeadArchitectureRecommendation,
  LeadArchitectureRejectedProposal,
  LeadConfirmationDecision,
  LeadConfirmationItem,
  LeadRejectionCategory,
  ParsedFixPlan,
  ParsedFixPlanApproval,
  ParsedLeadConfirmation,
  ParsedVerificationItem,
  ReportArchitectureLensSummary,
  ReportCoverageSkippedEntry,
  ReportCoverageSummary,
  ReportCrossReviewDisagreement,
  ReportCrossReviewIssueResolution,
  ReportCrossReviewIssueStance,
  ReportCrossReviewSummary,
  ReportFindingsSummary,
  ReportVerificationSummary,
  ReviewerSlotId,
  ReviewVerificationResult,
  ReviewVerdict
} from '../protocol'
import { normalizeArchitectureLensId } from './architecture-lens'
import {
  MAX_REPORT_PARSE_BYTES,
  readTextPrefix,
  resolveRegularFileInsideDir,
  resolveReportStabilityQuietMs
} from './paths'
import type { AgentResult, CoordinatorDecisionRecord, Run } from './types'

export function normalizeFixDecisionStatus(raw: unknown): FixDecisionStatus {
  if (typeof raw !== 'string') return 'fixed'
  const s = raw.trim().toLowerCase()
  if (/^(?:skipped|skip|no[-_ ]?fix|false[-_ ]?positive|dismissed)$/.test(s)) return 'skipped'
  if (/^(?:halted|halt|conflict|disagreement|paused|needs[-_ ]?human|needs[-_ ]?decision)$/.test(s)) return 'halted'
  if (/blocked|failed|unable/.test(s)) return 'blocked'
  return 'fixed'
}

function normalizeFixDispositions(raw: unknown): FixSummaryDisposition[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const byId = new Map<string, FixSummaryDisposition>()
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const issueId = normalizeIssueId(rec.issueId ?? rec.id)
    if (!issueId) continue
    const rawAction = String(rec.action ?? rec.decision ?? rec.status ?? '').trim().toLowerCase()
    let action: 'accepted' | 'rejected' | null = null
    if (/^(?:accepted|accept|fixed|fix|confirmed|confirm|to_fix|to-fix)$/.test(rawAction)) {
      action = 'accepted'
    } else if (/^(?:rejected|reject|dismissed|dismiss|false_positive|false-positive|skipped|skip)$/.test(rawAction)) {
      action = 'rejected'
    }
    if (!action) continue
    const reason = typeof rec.reason === 'string' && rec.reason.trim()
      ? rec.reason.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 400)
      : undefined
    const counterEvidence = typeof rec.counterEvidence === 'string' && rec.counterEvidence.trim()
      ? rec.counterEvidence.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 500)
      : (typeof rec.evidence === 'string' && rec.evidence.trim()
          ? rec.evidence.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 500)
          : undefined)
    byId.set(issueId, {
      issueId,
      action,
      ...(reason ? { reason } : {}),
      ...(counterEvidence ? { counterEvidence } : {})
    })
  }
  return byId.size > 0 ? Array.from(byId.values()) : undefined
}

function parseFencedFixDispositions(markdown: string): FixSummaryDisposition[] | undefined {
  const blockRe = /```reviewdock-dispositions[ \t]*\r?\n([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  let merged: Map<string, FixSummaryDisposition> | null = null
  while ((match = blockRe.exec(markdown)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim()) as unknown
      const rows = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { dispositions?: unknown }).dispositions)
            ? (parsed as { dispositions: unknown[] }).dispositions
            : null)
      const normalized = normalizeFixDispositions(rows)
      if (normalized) {
        if (!merged) merged = new Map()
        for (const item of normalized) merged.set(item.issueId, item)
      }
    } catch {
      // Malformed fenced dispositions block is isolated and ignored.
    }
  }
  return merged && merged.size > 0 ? Array.from(merged.values()) : undefined
}

export function parseFixSummaryMarkdown(markdown: string): {
  status: FixDecisionStatus
  reason?: string
  filesChanged?: number
  testsPassed?: boolean
  changedFiles?: string[]
  dispositions?: FixSummaryDisposition[]
} {
  const raw = String(markdown || '').trim()
  if (!raw) return { status: 'blocked' }
  const fencedDispositions = parseFencedFixDispositions(raw)
  const match = raw.match(/<!--\s*reviewdock-fix-summary\s*(\{[\s\S]*?\})\s*-->/i)
  if (match) {
    try {
      const obj = JSON.parse(match[1]) as Record<string, unknown>
      const status = normalizeFixDecisionStatus(obj.status)
      const reason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim().slice(0, 400) : undefined
      const filesChanged = typeof obj.filesChanged === 'number' && Number.isSafeInteger(obj.filesChanged) && obj.filesChanged >= 0
        ? obj.filesChanged
        : undefined
      const testsPassed = typeof obj.testsPassed === 'boolean' ? obj.testsPassed : undefined
      const changedFiles = Array.isArray(obj.changedFiles)
        ? Array.from(new Set(
            obj.changedFiles
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map(x => x.trim())
          )).slice(0, 200)
        : undefined
      const inlineDispositions = normalizeFixDispositions(obj.dispositions)
      let dispositions: FixSummaryDisposition[] | undefined
      if (inlineDispositions || fencedDispositions) {
        const map = new Map<string, FixSummaryDisposition>()
        for (const d of inlineDispositions || []) map.set(d.issueId, d)
        for (const d of fencedDispositions || []) map.set(d.issueId, d)
        dispositions = Array.from(map.values())
      }
      return {
        status,
        ...(reason ? { reason } : {}),
        ...(filesChanged !== undefined ? { filesChanged } : {}),
        ...(testsPassed !== undefined ? { testsPassed } : {}),
        ...(changedFiles !== undefined ? { changedFiles } : {}),
        ...(dispositions ? { dispositions } : {})
      }
    } catch {
      // Fall through to prose check
    }
  }
  const head = raw.split(/\r?\n/).slice(0, 20).join('\n').replace(/[*_`]/g, '')
  if (/(?:status\s*[:：]\s*skipped|all\s+false\s+positives|无需修复|無需修復)/i.test(head)) {
    return { status: 'skipped', ...(fencedDispositions ? { dispositions: fencedDispositions } : {}) }
  }
  if (/(?:status\s*[:：]\s*halted|circuit\s+breaker|reviewers?\s+disagree|暂停自动修复|暫停自動修復)/i.test(head)) {
    return { status: 'halted', ...(fencedDispositions ? { dispositions: fencedDispositions } : {}) }
  }
  if (/(?:status\s*[:：]\s*blocked|unable\s+to\s+fix|cannot\s+fix|无法修复|無法修復)/i.test(head)) {
    return { status: 'blocked', ...(fencedDispositions ? { dispositions: fencedDispositions } : {}) }
  }
  return { status: 'fixed', ...(fencedDispositions ? { dispositions: fencedDispositions } : {}) }
}

export function readCoordinatorDecision(dir: string, expectedRound?: number): CoordinatorDecisionRecord | null {
  const filePath = path.join(dir, 'coordinator-decision.json')
  try {
    const info = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (!info?.isFile() || info.size === 0) return null
    const resolved = fs.realpathSync(filePath)
    if (resolved !== path.resolve(filePath)) return null
    const obj = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    const rawDecision = typeof obj.decision === 'string' ? obj.decision : (typeof obj.status === 'string' ? obj.status : undefined)
    if (!rawDecision) return null
    const decision = normalizeFixDecisionStatus(rawDecision)
    const round = typeof obj.round === 'number' && Number.isSafeInteger(obj.round) && obj.round >= 1 ? obj.round : undefined
    if (expectedRound !== undefined && round !== undefined && round !== expectedRound) return null
    const reason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim().slice(0, 400) : undefined
    const rawSlot = typeof obj.slotId === 'string' && isValidReviewerSlotId(obj.slotId) ? obj.slotId : undefined
    const rawAgent = typeof obj.agent === 'string' && isValidReviewerSlotId(obj.agent) ? obj.agent : undefined
    const resolvedSlot = rawSlot ?? rawAgent
    const agent = resolvedSlot ? baseAgentOf(resolvedSlot) : undefined
    const slotId = resolvedSlot && (rawSlot || isExtraSlotId(resolvedSlot)) ? resolvedSlot : undefined
    const filesChanged = typeof obj.filesChanged === 'number' && Number.isSafeInteger(obj.filesChanged) && obj.filesChanged >= 0
      ? obj.filesChanged
      : undefined
    const testsPassed = typeof obj.testsPassed === 'boolean' ? obj.testsPassed : undefined
    const changedFiles = Array.isArray(obj.changedFiles)
      ? Array.from(new Set(
          obj.changedFiles
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map(x => x.trim())
        )).slice(0, 200)
      : undefined
    const dispositions = normalizeFixDispositions(obj.dispositions)
    return {
      decision,
      ...(reason ? { reason } : {}),
      ...(round !== undefined ? { round } : {}),
      ...(agent ? { agent } : {}),
      ...(slotId ? { slotId } : {}),
      ...(filesChanged !== undefined ? { filesChanged } : {}),
      ...(testsPassed !== undefined ? { testsPassed } : {}),
      ...(changedFiles !== undefined ? { changedFiles } : {}),
      ...(dispositions ? { dispositions } : {}),
      mtimeMs: Math.floor(info.mtimeMs),
      filePath
    }
  } catch {
    return null
  }
}

export function extractDirectFixDeclaredFiles(reportPath: string, dir: string, agentOrSlot: ReviewerSlotId): {
  changedFiles?: string[]
  filesChanged?: number
  testsPassed?: boolean
  fixReportPath: string
} {
  const dedicatedFixPath = path.join(dir, `fix-summary-${agentOrSlot}.md`)
  const dedicatedStat = fs.lstatSync(dedicatedFixPath, { throwIfNoEntry: false })
  if (dedicatedStat?.isFile() && dedicatedStat.size > 0) {
    const parsed = parseFixSummaryMarkdown(readTextPrefix(dedicatedFixPath, MAX_REPORT_PARSE_BYTES))
    return {
      ...(parsed.changedFiles !== undefined ? { changedFiles: parsed.changedFiles } : {}),
      ...(parsed.filesChanged !== undefined ? { filesChanged: parsed.filesChanged } : {}),
      ...(parsed.testsPassed !== undefined ? { testsPassed: parsed.testsPassed } : {}),
      fixReportPath: dedicatedFixPath
    }
  }
  const rawReport = readTextPrefix(reportPath, MAX_REPORT_PARSE_BYTES)
  if (!rawReport) return { fixReportPath: reportPath }
  const fixMatch = rawReport.match(/<!--\s*reviewdock-fix-summary\s*(\{[\s\S]*?\})\s*-->/i)
  if (fixMatch) {
    const parsed = parseFixSummaryMarkdown(fixMatch[0])
    return {
      ...(parsed.changedFiles !== undefined ? { changedFiles: parsed.changedFiles } : {}),
      ...(parsed.filesChanged !== undefined ? { filesChanged: parsed.filesChanged } : {}),
      ...(parsed.testsPassed !== undefined ? { testsPassed: parsed.testsPassed } : {}),
      fixReportPath: reportPath
    }
  }
  const sumMatch = rawReport.match(/<!--\s*reviewdock-summary\s*(\{[\s\S]*?\})\s*-->/i)
  if (sumMatch) {
    try {
      const obj = JSON.parse(sumMatch[1]) as Record<string, unknown>
      const changedFiles = Array.isArray(obj.changedFiles)
        ? Array.from(new Set(
            obj.changedFiles
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map(x => x.trim())
          )).slice(0, 200)
        : undefined
      const filesChanged = typeof obj.filesChanged === 'number' && Number.isSafeInteger(obj.filesChanged) && obj.filesChanged >= 0
        ? obj.filesChanged
        : changedFiles?.length
      const testsPassed = typeof obj.testsPassed === 'boolean' ? obj.testsPassed : undefined
      return {
        ...(changedFiles !== undefined ? { changedFiles } : {}),
        ...(filesChanged !== undefined ? { filesChanged } : {}),
        ...(testsPassed !== undefined ? { testsPassed } : {}),
        fixReportPath: reportPath
      }
    } catch {
      // Ignore malformed JSON
    }
  }
  return { fixReportPath: reportPath }
}

function normalizeParsedVerdict(raw?: string): ReviewVerdict {
  if (!raw) return 'unknown'
  const text = raw.replace(/[*_`]/g, '').trim()
  if (!text) return 'unknown'
  if (/pass[_\s-]?with[_\s-]?notes|满轮放行|滿輪放行|有条件通过|有條件通過/i.test(text)) return 'passWithNotes'
  if (/\bblocked?\b|\bneeds[_\s-]?fix\b|阻断|阻斷|不通过|不通過|未通过|未通過|需修复|需修復/i.test(text)) return 'blocked'
  if (/\bincomplete\b|未完成|缺失报告|缺失報告/i.test(text)) return 'incomplete'
  if (/(?:^|[\s:：(\[（【·—-])pass(?:$|[\s.。,，)\]）】·—-])|(?<![不未])通过|(?<![不未])通過/i.test(text)) return 'pass'
  return 'unknown'
}

function classifySeverityToken(token: string): 'high' | 'medium' | 'low' | 'info' | null {
  const t = token.trim().toLowerCase()
  if (!t) return null
  if (/^(blocker|critical|high|高危|高严重度|高嚴重度|严重|嚴重)$/.test(t)) return 'high'
  if (/^(major|medium|中危|中等)$/.test(t)) return 'medium'
  if (/^(minor|nit|low|低优|低優|低危|轻微|輕微)$/.test(t)) return 'low'
  if (/^(info|提示|建议|建議)$/.test(t)) return 'info'
  return null
}

function makeSummary(
  parsed: boolean,
  verdict: ReviewVerdict,
  counts: { high: number; medium: number; low: number; info: number },
  round?: number
): ReportFindingsSummary {
  const high = Math.max(0, Math.trunc(counts.high))
  const medium = Math.max(0, Math.trunc(counts.medium))
  const low = Math.max(0, Math.trunc(counts.low))
  const info = Math.max(0, Math.trunc(counts.info))
  const blocking = high + medium
  const total = blocking + low + info
  let finalVerdict = verdict
  if (parsed && blocking > 0) finalVerdict = 'blocked'
  else if (parsed && blocking === 0 && (low > 0 || info > 0) && (finalVerdict === 'pass' || finalVerdict === 'unknown')) {
    finalVerdict = 'passWithNotes'
  } else if (parsed && total === 0 && finalVerdict === 'unknown') {
    finalVerdict = 'pass'
  }
  return {
    parsed,
    verdict: finalVerdict,
    high,
    medium,
    low,
    info,
    blocking,
    total,
    ...(round !== undefined && Number.isSafeInteger(round) && round >= 1 ? { round } : {})
  }
}

type FencedFindingsInspection = {
  hasClosedBlock: boolean
  hasUnclosedBlock: boolean
  parsedItems: number
  counts: { high: number; medium: number; low: number; info: number }
}

// L3 + L10: Inspect fenced ```reviewdock-findings JSON blocks for cross-checking summary counts and streaming readiness.
export function inspectFencedReviewdockFindings(raw: string): FencedFindingsInspection {
  const counts = { high: 0, medium: 0, low: 0, info: 0 }
  let hasClosedBlock = false
  let parsedItems = 0
  const closedRe = /```reviewdock-findings[ \t]*\r?\n([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  let consumedEnd = 0
  while ((match = closedRe.exec(raw)) !== null) {
    hasClosedBlock = true
    consumedEnd = closedRe.lastIndex
    try {
      const parsed = JSON.parse(match[1].trim()) as unknown
      const rows = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { findings?: unknown }).findings)
            ? (parsed as { findings: unknown[] }).findings
            : (parsed && typeof parsed === 'object' ? [parsed] : []))
      for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue
        const sevRaw = (row as { severity?: unknown }).severity
        if (typeof sevRaw !== 'string') continue
        const bucket = classifySeverityToken(sevRaw)
        if (bucket) {
          counts[bucket]++
          parsedItems++
        }
      }
    } catch {
      // Malformed JSON inside block — treat as non-contributing while noting block closure.
    }
  }
  const tail = raw.slice(consumedEnd)
  const hasUnclosedBlock = /```reviewdock-findings\b/i.test(tail)
  return { hasClosedBlock, hasUnclosedBlock, parsedItems, counts }
}

type ReviewHeaderInspection = {
  hasSummaryComment: boolean
  validSummaryHeader: boolean
  invalidPlaceholderHeader: boolean
  summaryCounts?: { high: number; medium: number; low: number; info: number }
  summaryVerdict?: ReviewVerdict
  round?: number
  reportedModel?: string
  reportedEffort?: string
}

export function inspectReviewSummaryHeader(raw: string): ReviewHeaderInspection {
  const commentMatch = raw.match(/<!--\s*reviewdock-summary\s*(\{[\s\S]*?\})\s*-->/i)
  if (!commentMatch) {
    return { hasSummaryComment: false, validSummaryHeader: false, invalidPlaceholderHeader: false }
  }
  try {
    const obj = JSON.parse(commentMatch[1]) as Record<string, unknown>
    const h = obj.high
    const m = obj.medium
    const l = obj.low
    const i = obj.info === undefined ? 0 : obj.info
    const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
    if (!isNonNegInt(h) || !isNonNegInt(m) || !isNonNegInt(l) || !isNonNegInt(i)) {
      return { hasSummaryComment: true, validSummaryHeader: false, invalidPlaceholderHeader: true }
    }
    // L10: Reject template placeholder verdicts containing '|' (e.g. "PASS|PASS_WITH_NOTES|BLOCKED")
    // or non-empty unrecognized verdict strings as unparsed headers.
    let verdict: ReviewVerdict = 'unknown'
    if (obj.verdict !== undefined) {
      if (typeof obj.verdict !== 'string') {
        return { hasSummaryComment: true, validSummaryHeader: false, invalidPlaceholderHeader: true }
      }
      const verdictRaw = obj.verdict.trim()
      if (!verdictRaw || verdictRaw.includes('|')) {
        return { hasSummaryComment: true, validSummaryHeader: false, invalidPlaceholderHeader: true }
      }
      verdict = normalizeParsedVerdict(verdictRaw)
      if (verdict === 'unknown') {
        return { hasSummaryComment: true, validSummaryHeader: false, invalidPlaceholderHeader: true }
      }
    }
    const round = isNonNegInt(obj.round) && obj.round >= 1 ? obj.round : undefined
    const rawModel = typeof obj.model === 'string' ? obj.model.trim() : ''
    const reportedModel = rawModel && rawModel !== 'default' && !rawModel.includes('|') && !/^<.*>$/.test(rawModel)
      ? rawModel.slice(0, 120)
      : undefined
    const rawEffort = typeof obj.effort === 'string' ? obj.effort.trim() : ''
    const reportedEffort = rawEffort && !rawEffort.includes('|') && !/^<.*>$/.test(rawEffort)
      ? rawEffort.slice(0, 40)
      : undefined
    return {
      hasSummaryComment: true,
      validSummaryHeader: true,
      invalidPlaceholderHeader: false,
      summaryCounts: { high: h, medium: m, low: l, info: i },
      summaryVerdict: verdict,
      round,
      ...(reportedModel ? { reportedModel } : {}),
      ...(reportedEffort ? { reportedEffort } : {})
    }
  } catch {
    return { hasSummaryComment: true, validSummaryHeader: false, invalidPlaceholderHeader: false }
  }
}

export function parseReviewReportSummary(markdown: string): ReportFindingsSummary {
  const raw = String(markdown || '')
  if (!raw.trim()) return makeSummary(false, 'unknown', { high: 0, medium: 0, low: 0, info: 0 })

  const fenced = inspectFencedReviewdockFindings(raw)
  const mergeWithFenced = (
    base: { high: number; medium: number; low: number; info: number }
  ) => ({
    high: Math.max(base.high, fenced.counts.high),
    medium: Math.max(base.medium, fenced.counts.medium),
    low: Math.max(base.low, fenced.counts.low),
    info: Math.max(base.info, fenced.counts.info)
  })

  // 1. Deterministic machine-readable summary comment written by ReviewDock spec (L10: cross-checked with fenced findings)
  const header = inspectReviewSummaryHeader(raw)
  if (header.validSummaryHeader && header.summaryCounts) {
    const merged = mergeWithFenced(header.summaryCounts)
    return makeSummary(true, header.summaryVerdict ?? 'unknown', merged, header.round)
  }
  if (header.invalidPlaceholderHeader) {
    // Template placeholder verdict (e.g. "PASS|PASS_WITH_NOTES|BLOCKED") or invalid verdict enum -> parsed: false,
    // unless a real closed fenced reviewdock-findings block provides actual structured findings.
    if (fenced.parsedItems > 0) {
      return makeSummary(true, fenced.counts.high + fenced.counts.medium > 0 ? 'blocked' : 'passWithNotes', fenced.counts)
    }
    return makeSummary(false, 'unknown', { high: 0, medium: 0, low: 0, info: 0 })
  }

  const lines = raw.split(/\r?\n/)
  const topLines = lines.slice(0, 40)
  let topVerdict: ReviewVerdict = 'unknown'
  for (const line of topLines) {
    const clean = line.replace(/[*_`]/g, '').trim()
    if (!clean) continue
    if (/verdict|结论|結論|门禁|門禁|\bblocked?\b|\bneeds[_\s-]?fix\b|\bpass[_\s-]?with[_\s-]?notes\b|\bpass\b|阻断|阻斷|不通过|不通過/i.test(clean)) {
      const candidate = normalizeParsedVerdict(clean)
      if (candidate !== 'unknown') {
        topVerdict = candidate
        break
      }
    }
  }

  // 2. Markdown summary table (e.g. | 高危 High | 中危 Medium | 低优 Low | 阻断项合计 |)
  const scanLimit = Math.min(lines.length, 80)
  for (let idx = 0; idx + 2 < scanLimit; idx++) {
    const head = lines[idx].trim()
    const sep = lines[idx + 1].trim()
    const data = lines[idx + 2].trim()
    if (!head.includes('|') || !data.includes('|') || !/^\|?[\s:|\-]+\|?$/.test(sep) || !sep.includes('-')) continue
    const splitCells = (row: string) => row.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.replace(/[*_`]/g, '').trim())
    const headers = splitCells(head)
    const values = splitCells(data)
    if (headers.length < 2 || values.length < 2) continue
    const tableCounts = { high: 0, medium: 0, low: 0, info: 0 }
    let matchedCols = 0
    for (let c = 0; c < Math.min(headers.length, values.length); c++) {
      const col = headers[c]
      if (/合计|合計|总计|總計|total|blocking|阻断|阻斷/i.test(col)) continue
      const numMatch = values[c].match(/^\d+$/)
      if (!numMatch) continue
      const n = Number(numMatch[0])
      if (/(?:高危|高严重|blocker|critical|\bhigh\b)/i.test(col)) { tableCounts.high += n; matchedCols++ }
      else if (/(?:中危|major|\bmedium\b)/i.test(col)) { tableCounts.medium += n; matchedCols++ }
      else if (/(?:低优|低優|低危|minor|\bnit\b|\blow\b)/i.test(col)) { tableCounts.low += n; matchedCols++ }
      else if (/(?:提示|建议|建議|\binfo\b)/i.test(col)) { tableCounts.info += n; matchedCols++ }
    }
    if (matchedCols >= 2) {
      return makeSummary(true, topVerdict, mergeWithFenced(tableCounts))
    }
  }

  // 3. Explicit inline counts in the top summary lines (e.g. "0 High · 2 Medium · 3 Low / Info" or "2 项高危和 4 项中危")
  const inlineCounts = { high: 0, medium: 0, low: 0, info: 0 }
  const seenBuckets = new Set<'high' | 'medium' | 'low' | 'info'>()
  let inFence = false
  for (const rawLine of topLines) {
    if (/^\s*```/.test(rawLine)) { inFence = !inFence; continue }
    if (inFence) continue
    const clean = rawLine.replace(/[*_`]/g, '')
    if (/^\s*#{1,6}\s/.test(clean)) continue
    let line = clean
    const lineBuckets: Partial<Record<'high' | 'medium' | 'low' | 'info', number>> = {}
    // Handle combined "3 Low / Info" or "3 低优/建议" without double counting
    line = line.replace(/(\d+)\s*(?:项|項|个|個|条|條|件)?\s*(?:low\s*\/\s*info|低优\s*\/\s*(?:建议|提示)|低優\s*\/\s*(?:建議|提示))/gi, (_, nStr) => {
      lineBuckets.low = (lineBuckets.low ?? 0) + Number(nStr)
      return ' '
    })
    const beforeRe = /(\d+)\s*(?:项|項|个|個|条|條|件)?\s*(blocker|critical|high|高危|高严重度|高嚴重度|严重|嚴重|major|medium|中危|中等|minor|nit|low|低优|低優|低危|轻微|輕微|info|提示|建议|建議)(?![a-zA-Z])/gi
    let m: RegExpExecArray | null
    while ((m = beforeRe.exec(line)) !== null) {
      const bucket = classifySeverityToken(m[2])
      if (bucket) lineBuckets[bucket] = (lineBuckets[bucket] ?? 0) + Number(m[1])
    }
    const afterRe = /(blocker|critical|high|高危|major|medium|中危|minor|nit|low|低优|低優|低危|info|提示|建议|建議)\s*(?:[（(][^）)]{1,20}[）)])?\s*[:：]\s*(\d+)/gi
    while ((m = afterRe.exec(line)) !== null) {
      const bucket = classifySeverityToken(m[1])
      if (bucket && lineBuckets[bucket] === undefined) lineBuckets[bucket] = Number(m[2])
    }
    for (const bucket of ['high', 'medium', 'low', 'info'] as const) {
      if (lineBuckets[bucket] !== undefined && !seenBuckets.has(bucket)) {
        seenBuckets.add(bucket)
        inlineCounts[bucket] = lineBuckets[bucket]!
      }
    }
    // Stop scanning once a summary line has given us severity metrics
    if (seenBuckets.size >= 2) break
  }
  if (seenBuckets.size > 0) {
    return makeSummary(true, topVerdict, mergeWithFenced(inlineCounts))
  }

  // 3.5 Closed fenced reviewdock-findings block directly provides structured counts even without summary header
  if (fenced.parsedItems > 0) {
    return makeSummary(true, topVerdict, fenced.counts)
  }

  // 4. Structured severity headings fallback (### H1, ### [M1] Medium, or ### under ## 高危 / ## Medium)
  const headingCounts = { high: 0, medium: 0, low: 0, info: 0 }
  let headingMatches = 0
  let sectionBucket: 'high' | 'medium' | 'low' | 'info' | null = null
  inFence = false
  for (const rawLine of lines) {
    if (/^\s*```/.test(rawLine)) { inFence = !inFence; continue }
    if (inFence) continue
    const h2 = rawLine.match(/^##\s+(.+)$/)
    if (h2) {
      const title = h2[1].replace(/[*_`]/g, '')
      if (/无中高危|無中高危|no\s+medium\s*\/\s*high/i.test(title)) sectionBucket = null
      else if (/(?:高危|blocker|critical|\bhigh\b)/i.test(title) && !/(?:中危|\bmedium\b)/i.test(title)) sectionBucket = 'high'
      else if (/(?:中危|major|\bmedium\b)/i.test(title)) sectionBucket = 'medium'
      else if (/(?:低优|低優|低危|minor|\bnit\b|\blow\b)/i.test(title)) sectionBucket = 'low'
      else if (/(?:提示|建议|建議|\binfo\b)/i.test(title)) sectionBucket = 'info'
      else sectionBucket = null
      continue
    }
    const h3 = rawLine.match(/^#{3,4}\s+(.+)$/)
    if (h3) {
      const title = h3[1].replace(/[*_`]/g, '').trim()
      if (/^\[?(?:B|C|H)\d+\]?(?:\s|[·:：.\-]|$)/i.test(title) || /\b(?:blocker|critical|high)\b|高危/i.test(title)) {
        headingCounts.high++; headingMatches++
      } else if (/^\[?M\d+\]?(?:\s|[·:：.\-]|$)/i.test(title) || /\b(?:major|medium)\b|中危/i.test(title)) {
        headingCounts.medium++; headingMatches++
      } else if (/^\[?(?:L|N)\d+\]?(?:\s|[·:：.\-]|$)/i.test(title) || /\b(?:minor|nit|low)\b|低优|低優|低危/i.test(title)) {
        headingCounts.low++; headingMatches++
      } else if (/^\[?I\d+\]?(?:\s|[·:：.\-]|$)/i.test(title) || /\binfo\b/i.test(title)) {
        headingCounts.info++; headingMatches++
      } else if (sectionBucket) {
        headingCounts[sectionBucket]++; headingMatches++
      }
    }
  }
  if (headingMatches > 0) {
    return makeSummary(true, topVerdict, mergeWithFenced(headingCounts))
  }

  // 5. Explicit clean pass with zero findings
  const topText = topLines.join('\n').replace(/[*_`]/g, '')
  if (topVerdict === 'pass' || /(?:0\s*(?:issues?|findings?|problems?|问题|問題|项|項)|no\s+(?:issues?|findings?|bugs?)\s+found|未发现(?:任何)?问题|未發現(?:任何)?問題|无(?:阻断|未决)?问题|零问题)/i.test(topText)) {
    return makeSummary(true, topVerdict === 'unknown' ? 'pass' : topVerdict, mergeWithFenced({ high: 0, medium: 0, low: 0, info: 0 }))
  }

  return makeSummary(false, topVerdict, { high: 0, medium: 0, low: 0, info: 0 })
}

// O2: Parse optional fenced ```reviewdock-coverage JSON block independently from findings parsing.
// Missing or malformed blocks return `{ status: 'undeclared' }` and NEVER invalidate `findings.parsed`.
export function parseReviewCoverageBlock(markdown: string): ReportCoverageSummary {
  const raw = String(markdown || '')
  if (!raw.trim()) return { status: 'undeclared' }
  const blockRe = /```reviewdock-coverage[ \t]*\r?\n([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  let parsedResult: ReportCoverageSummary | null = null
  while ((match = blockRe.exec(raw)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim()) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const obj = parsed as Record<string, unknown>
      if (typeof obj.complete !== 'boolean') continue
      const reviewed = Array.isArray(obj.reviewed)
        ? Array.from(
            new Set(
              obj.reviewed
                .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
                .map(x => x.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 260))
            )
          ).slice(0, 200)
        : undefined
      const skipped: ReportCoverageSkippedEntry[] = []
      if (Array.isArray(obj.skipped)) {
        const seenPaths = new Set<string>()
        for (const entry of obj.skipped) {
          if (skipped.length >= 100) break
          if (typeof entry === 'string') {
            const p = entry.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 260)
            if (p && !seenPaths.has(p)) {
              seenPaths.add(p)
              skipped.push({ path: p })
            }
          } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            const rec = entry as Record<string, unknown>
            const p = typeof rec.path === 'string' ? rec.path.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 260) : ''
            if (!p || seenPaths.has(p)) continue
            seenPaths.add(p)
            const reason = typeof rec.reason === 'string' && rec.reason.trim()
              ? rec.reason.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200)
              : undefined
            skipped.push(reason ? { path: p, reason } : { path: p })
          }
        }
      }
      // Guard contradictions: `complete: true` with non-empty `skipped` downgrades conservatively to `partial`.
      const status = obj.complete && skipped.length === 0 ? 'complete' : 'partial'
      parsedResult = {
        status,
        ...(reviewed && reviewed.length > 0 ? { reviewed } : {}),
        ...(skipped.length > 0 ? { skipped } : {})
      }
    } catch {
      // Malformed JSON inside reviewdock-coverage stays isolated and falls back to undeclared.
    }
  }
  return parsedResult ?? { status: 'undeclared' }
}

function normalizeVerificationResult(raw: unknown): ReviewVerificationResult | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (s === 'fixed') return 'fixed'
  if (s === 'not_fixed' || s === 'unfixed') return 'not_fixed'
  if (s === 'regressed' || s === 'regression') return 'regressed'
  if (s === 'upheld' || s === 'maintained') return 'upheld'
  if (s === 'withdrawn' || s === 'retracted') return 'withdrawn'
  return null
}

// O11: Independently parse fenced ```reviewdock-verification JSON block for Round 2+ verification and
// O12 dispute adjudication. Missing or malformed JSON is strictly isolated and NEVER affects findings.parsed.
export function parseReviewVerificationBlock(markdown: string): ReportVerificationSummary {
  const raw = String(markdown || '')
  if (!raw.trim()) return { present: false, parsed: false, items: [] }
  const blockRe = /```reviewdock-verification[ \t]*\r?\n([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  let present = false
  let parsed = false
  const byId = new Map<string, ParsedVerificationItem>()
  while ((match = blockRe.exec(raw)) !== null) {
    present = true
    try {
      const obj = JSON.parse(match[1].trim()) as unknown
      const rows = Array.isArray(obj)
        ? obj
        : (obj && typeof obj === 'object' && Array.isArray((obj as { verifications?: unknown }).verifications)
            ? (obj as { verifications: unknown[] }).verifications
            : (obj && typeof obj === 'object' && Array.isArray((obj as { items?: unknown }).items)
                ? (obj as { items: unknown[] }).items
                : (obj && typeof obj === 'object' && Array.isArray((obj as { results?: unknown }).results)
                    ? (obj as { results: unknown[] }).results
                    : null)))
      if (!rows) continue
      parsed = true
      for (const entry of rows) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        const rec = entry as Record<string, unknown>
        const issueId = normalizeIssueId(rec.issueId ?? rec.id)
        const result = normalizeVerificationResult(rec.result ?? rec.status ?? rec.verdict)
        if (!issueId || !result) continue
        const note = typeof rec.note === 'string' && rec.note.trim()
          ? rec.note.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 400)
          : (typeof rec.reason === 'string' && rec.reason.trim()
              ? rec.reason.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 400)
              : undefined)
        const evidence = typeof rec.evidence === 'string' && rec.evidence.trim()
          ? rec.evidence.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 500)
          : (typeof rec.counterEvidence === 'string' && rec.counterEvidence.trim()
              ? rec.counterEvidence.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 500)
              : undefined)
        byId.set(issueId, {
          issueId,
          result,
          ...(note ? { note } : {}),
          ...(evidence ? { evidence } : {})
        })
      }
    } catch {
      // Malformed JSON inside reviewdock-verification stays isolated.
    }
  }
  return {
    present,
    parsed,
    items: Array.from(byId.values())
  }
}

// A1: Independently parse optional fenced ```reviewdock-architecture-lens JSON block (legacy compatibility).
// Strictly isolated from reviewdock-findings / coverage / verification: missing or malformed JSON
// returns undefined and NEVER affects findings.parsed or triggers unparsedReport.
export function parseReviewArchitectureLensBlock(markdown: string): ReportArchitectureLensSummary | undefined {
  const raw = String(markdown || '')
  if (!raw.trim()) return undefined
  const blockRe = /```reviewdock-architecture-lens[ \t]*\r?\n([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  let parsedResult: ReportArchitectureLensSummary | undefined
  const cleanField = (value: unknown, maxLen: number): string | undefined => {
    if (typeof value !== 'string') return undefined
    const cleaned = value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
    if (!cleaned || /^<[^<>]+>$/.test(cleaned)) return undefined
    return cleaned.slice(0, maxLen)
  }
  while ((match = blockRe.exec(raw)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim()) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const obj = parsed as Record<string, unknown>
      const lens = normalizeArchitectureLensId(obj.lens ?? obj.lensId ?? obj.perspective)
      const coreVerdict = cleanField(obj.coreVerdict ?? obj.verdictSummary ?? obj.summary, 400)
      const simplerAlternative = cleanField(obj.simplerAlternative ?? obj.simplerAlternatives ?? obj.alternative, 600)
      const falsificationCondition = cleanField(
        obj.falsificationCondition ?? obj.reversalCondition ?? obj.falsification,
        600
      )
      if (!lens && !coreVerdict && !simplerAlternative && !falsificationCondition) continue
      parsedResult = {
        ...(lens ? { lens } : {}),
        ...(coreVerdict ? { coreVerdict } : {}),
        ...(simplerAlternative ? { simplerAlternative } : {}),
        ...(falsificationCondition ? { falsificationCondition } : {})
      }
    } catch {
      // Malformed JSON inside reviewdock-architecture-lens stays strictly isolated.
    }
  }
  return parsedResult
}

// Independently parse optional fenced ```reviewdock-cross-review JSON block for multi-round
// architecture peer cross-review. Strictly isolated from reviewdock-findings / summary parsing:
// missing or malformed JSON NEVER affects findings.parsed or triggers unparsedReport.
export function parseReviewCrossReviewBlock(markdown: string): ReportCrossReviewSummary | undefined {
  const raw = String(markdown || '')
  if (!raw.trim()) return undefined
  const blockRe = /```reviewdock-cross-review[ \t]*\r?\n([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  let present = false
  let parsedResult: ReportCrossReviewSummary | undefined
  const cleanText = (value: unknown, maxLen: number): string | undefined => {
    if (typeof value !== 'string') return undefined
    const cleaned = value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
    if (!cleaned || /^<[^<>]+>$/.test(cleaned)) return undefined
    return cleaned.slice(0, maxLen)
  }
  const cleanStringList = (value: unknown, maxItems = 30, maxLen = 400): string[] => {
    if (!Array.isArray(value)) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of value) {
      if (out.length >= maxItems) break
      const text = cleanText(item, maxLen)
      if (!text) continue
      const key = text.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(text)
    }
    return out
  }
  while ((match = blockRe.exec(raw)) !== null) {
    present = true
    try {
      const parsed = JSON.parse(match[1].trim()) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const obj = parsed as Record<string, unknown>
      const round =
        typeof obj.round === 'number' && Number.isSafeInteger(obj.round) && obj.round >= 1 && obj.round <= 50
          ? obj.round
          : undefined
      const agreements = cleanStringList(obj.agreements ?? obj.endorsed ?? obj.adopted)
      const additions = cleanStringList(obj.additions ?? obj.newGaps ?? obj.synthesizedAlternatives)
      const disagreements: ReportCrossReviewDisagreement[] = []
      const seenTopics = new Set<string>()
      const rawDisagreements = Array.isArray(obj.disagreements)
        ? obj.disagreements
        : Array.isArray(obj.openDisagreements)
          ? obj.openDisagreements
          : []
      for (const entry of rawDisagreements) {
        if (disagreements.length >= 30) break
        if (typeof entry === 'string') {
          const topic = cleanText(entry, 240)
          if (!topic) continue
          const key = topic.toLowerCase()
          if (seenTopics.has(key)) continue
          seenTopics.add(key)
          disagreements.push({ topic, material: true })
          continue
        }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        const rec = entry as Record<string, unknown>
        const topic = cleanText(rec.topic ?? rec.title ?? rec.issue ?? rec.summary, 240)
        if (!topic) continue
        const key = topic.toLowerCase()
        if (seenTopics.has(key)) continue
        seenTopics.add(key)
        const rawPeer = typeof rec.peer === 'string' ? rec.peer.trim().toLowerCase() : ''
        const peer = rawPeer && isValidReviewerSlotId(rawPeer) ? rawPeer : undefined
        const stance = cleanText(rec.stance ?? rec.rebuttal ?? rec.position, 400)
        const tradeOff = cleanText(rec.tradeOff ?? rec.tradeoff ?? rec.evidence, 400)
        const material = typeof rec.material === 'boolean' ? rec.material : true
        disagreements.push({
          topic,
          ...(peer ? { peer } : {}),
          ...(stance ? { stance } : {}),
          ...(tradeOff ? { tradeOff } : {}),
          material
        })
      }
      const normalizeIssueStance = (value: unknown): ReportCrossReviewIssueStance | undefined => {
        if (typeof value !== 'string') return undefined
        const s = value.trim().toLowerCase()
        if (s === 'confirm' || s === 'confirmed' || s === 'uphold' || s === 'upheld') return 'confirm'
        if (s === 'downgrade' || s === 'downgraded') return 'downgrade'
        if (s === 'withdraw' || s === 'withdrawn' || s === 'retract' || s === 'retracted') return 'withdraw'
        if (s === 'dispute' || s === 'disputed' || s === 'challenge' || s === 'challenged') return 'dispute'
        return undefined
      }
      const normalizeIssueSeverity = (value: unknown): FindingSeverity | undefined => {
        if (typeof value !== 'string') return undefined
        const s = value.trim().toLowerCase()
        if (s === 'high' || s === 'medium' || s === 'low' || s === 'info') return s
        return undefined
      }
      const resolutionsById = new Map<string, ReportCrossReviewIssueResolution>()
      const rawResolutions = Array.isArray(obj.issueResolutions)
        ? obj.issueResolutions
        : Array.isArray(obj.resolutions)
          ? obj.resolutions
          : Array.isArray(obj.findingResolutions)
            ? obj.findingResolutions
            : []
      for (const entry of rawResolutions) {
        if (resolutionsById.size >= 100) break
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        const rec = entry as Record<string, unknown>
        const issueId = normalizeIssueId(rec.issueId ?? rec.id)
        const stance = normalizeIssueStance(rec.stance ?? rec.decision ?? rec.action ?? rec.resolution)
        if (!issueId || !stance) continue
        const severity = normalizeIssueSeverity(rec.severity ?? rec.targetSeverity)
        const evidence = cleanText(rec.evidence ?? rec.counterEvidence, 500)
        const reason = cleanText(rec.reason ?? rec.note ?? rec.rationale, 400)
        resolutionsById.set(issueId, {
          issueId,
          stance,
          ...(severity ? { severity } : {}),
          ...(evidence ? { evidence } : {}),
          ...(reason ? { reason } : {})
        })
      }
      const issueResolutions = Array.from(resolutionsById.values())
      const simplerAlternative = cleanText(obj.simplerAlternative ?? obj.simplerAlternatives ?? obj.alternative, 600)
      const falsificationCondition = cleanText(
        obj.falsificationCondition ?? obj.overturnCondition ?? obj.invalidationCondition ?? obj.reversalCondition,
        600
      )
      const hasMaterialDisagreement =
        disagreements.some(d => d.material !== false) ||
        issueResolutions.some(r => r.stance === 'dispute')
      // Conservative convergence guard: if material disagreements remain open, never mark converged=true.
      let converged: boolean | undefined
      if (typeof obj.converged === 'boolean') {
        converged = obj.converged && !hasMaterialDisagreement
      } else if (hasMaterialDisagreement) {
        converged = false
      }
      parsedResult = {
        present: true,
        parsed: true,
        ...(round !== undefined ? { round } : {}),
        ...(converged !== undefined ? { converged } : {}),
        agreements,
        disagreements,
        additions,
        ...(issueResolutions.length > 0 ? { issueResolutions } : {}),
        ...(simplerAlternative ? { simplerAlternative } : {}),
        ...(falsificationCondition ? { falsificationCondition } : {})
      }
    } catch {
      // Malformed JSON inside reviewdock-cross-review stays strictly isolated.
    }
  }
  if (parsedResult) return parsedResult
  if (present) {
    return {
      present: true,
      parsed: false,
      agreements: [],
      disagreements: [],
      additions: []
    }
  }
  return undefined
}

// L3: Assess whether a non-empty report file is complete/stable enough to promote to 'reportReady'.
// Prevents partial streaming writes from prematurely marking a reviewer done or triggering 45s force-stop.
export function assessReportFileReadiness(
  reportPath: string,
  info: fs.Stats,
  item?: Pick<AgentResult, 'liveState' | 'sessionCloseStatus'>,
  nowMs = Date.now()
): {
  ready: boolean
  activelyStreaming: boolean
  findings?: ReportFindingsSummary
  coverage?: ReportCoverageSummary
  verification?: ReportVerificationSummary
  architectureLensReport?: ReportArchitectureLensSummary
  crossReview?: ReportCrossReviewSummary
  reportedModel?: string
  reportedEffort?: string
} {
  if (!info.isFile() || info.size === 0) {
    return { ready: false, activelyStreaming: false }
  }
  const raw = readTextPrefix(reportPath, MAX_REPORT_PARSE_BYTES)
  if (!raw.trim()) {
    return { ready: false, activelyStreaming: false }
  }
  const header = inspectReviewSummaryHeader(raw)
  const quietMs = resolveReportStabilityQuietMs()
  const ageMs = Math.max(0, nowMs - info.mtimeMs)
  const quietSatisfied = ageMs >= quietMs
  const agentFinished = Boolean(
    item?.liveState === 'done' ||
    item?.sessionCloseStatus === 'alreadyClosed' ||
    item?.sessionCloseStatus === 'closed'
  )

  // L-3: Even when line 1 already contains `<!-- reviewdock-summary ... -->`, a reviewer may still
  // be streaming the report body and findings block. Hold off while within the quiet stability window
  // unless the reviewer session is already confirmed done/closed.
  if (!agentFinished && !quietSatisfied) {
    return { ready: false, activelyStreaming: true }
  }

  const verification = parseReviewVerificationBlock(raw)
  const architectureLensReport = parseReviewArchitectureLensBlock(raw)
  const crossReview = parseReviewCrossReviewBlock(raw)
  return {
    ready: true,
    activelyStreaming: false,
    findings: parseReviewReportSummary(raw),
    coverage: parseReviewCoverageBlock(raw),
    ...(verification.present ? { verification } : {}),
    ...(architectureLensReport ? { architectureLensReport } : {}),
    ...(crossReview ? { crossReview } : {}),
    ...(header.reportedModel ? { reportedModel: header.reportedModel } : {}),
    ...(header.reportedEffort ? { reportedEffort: header.reportedEffort } : {})
  }
}

export function isReportActivelyBeingWritten(
  reportPath: string | undefined,
  nowMs: number,
  item?: Pick<AgentResult, 'liveState' | 'sessionCloseStatus'>
): boolean {
  if (!reportPath) return false
  const agentFinished = Boolean(
    item?.liveState === 'done' ||
    item?.sessionCloseStatus === 'alreadyClosed' ||
    item?.sessionCloseStatus === 'closed'
  )
  if (agentFinished) return false
  try {
    const st = fs.lstatSync(reportPath, { throwIfNoEntry: false })
    if (!st?.isFile() || st.size === 0) return false
    const quietMs = resolveReportStabilityQuietMs()
    if (quietMs <= 0) return false
    // L-3: Mirror assessReportFileReadiness — any report file modified within the quiet window
    // while the reviewer is not confirmed done/closed is treated as actively streaming
    // (even if the line-1 summary header was already flushed) to prevent premature 45s force-stop truncation.
    return nowMs - st.mtimeMs < quietMs
  } catch {
    return false
  }
}

export function readReportFindings(reportPath: string): ReportFindingsSummary | undefined {
  try {
    const fd = fs.openSync(reportPath, 'r')
    try {
      const buf = Buffer.allocUnsafe(MAX_REPORT_PARSE_BYTES)
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0)
      return parseReviewReportSummary(buf.subarray(0, bytes).toString('utf8'))
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return undefined
  }
}

// 按列表项的内容缩进识别代码块，避免历史规格参与当前轮次和门禁的判断。
function specProseLines(markdown: string): string[] {
  const lines: string[] = []
  const listIndents: number[] = []
  const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/
  const listItem = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?: {1,4}(?! )| |$)/
  let fence = ''
  let fenceIndent = 0
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.includes('\t')
      ? raw.split('\t').reduce((prefix, part) => prefix + ' '.repeat(4 - prefix.length % 4) + part)
      : raw
    if (!line.trim()) {
      lines.push('')
      continue
    }
    const indent = line.length - line.trimStart().length
    if (fence && indent >= fenceIndent) {
      const end = marker.exec(line.slice(fenceIndent))
      if (end && end[1][0] === fence[0] && end[1].length >= fence.length && !end[2].trim()) fence = ''
      continue
    }
    // 退出列表项时，其内部未关闭的围栏也随之结束。
    fence = ''
    while (listIndents.length && indent < listIndents[listIndents.length - 1]) listIndents.pop()
    let contentIndent = listIndents[listIndents.length - 1] ?? 0
    let content = line.slice(contentIndent)
    let item: RegExpExecArray | null
    while ((item = listItem.exec(content))) {
      const width = item[0].length
      contentIndent += width + (content.length === width && !content.endsWith(' ') ? 1 : 0)
      listIndents.push(contentIndent)
      content = line.slice(contentIndent)
    }
    const start = marker.exec(content)
    if (start && (start[1][0] === '~' || !start[2].includes('`'))) {
      fence = start[1]
      fenceIndent = contentIndent
    } else if (!content.startsWith('    ')) {
      lines.push(line)
    }
  }
  return lines
}

export function parseSpecMetadata(markdown: string, bucketDir?: string): {
  workspacePath?: string
  expected?: ReviewerSlotId[]
  round?: number
  maxRounds?: number
  focus?: string
  reviewMode?: 'code' | 'architecture'
  architectureLens?: ArchitectureLensId
  allowPassAtMaxRoundsWithoutMediumOrHigh?: boolean
  declaredPreviousRunIds?: Array<string | null>
  previousRunIds?: string[]
} {
  const out: {
    workspacePath?: string
    expected?: ReviewerSlotId[]
    round?: number
    maxRounds?: number
    focus?: string
    reviewMode?: 'code' | 'architecture'
    architectureLens?: ArchitectureLensId
    allowPassAtMaxRoundsWithoutMediumOrHigh?: boolean
    declaredPreviousRunIds?: Array<string | null>
    previousRunIds?: string[]
  } = {}
  // M-08: Parse `Review mode:` strictly from the top header metadata section (before the first `## ` heading),
  // using specProseLines() so fenced code blocks, blockquotes, and Focus Notes can never hijack mode classification.
  const proseLines = specProseLines(markdown)
  for (const line of proseLines) {
    if (/^\s*#{2,6}\s+/.test(line)) break
    if (/^\s*>/.test(line)) continue
    const modeMatch = line.match(/^\s*(?:[-*]\s+)?(?:\*{0,2})Review mode(?:\*{0,2})\s*:\s*(?:\*{0,2})(architecture|code)\b/i)
    if (!out.reviewMode && modeMatch?.[1]) {
      out.reviewMode = modeMatch[1].toLowerCase() === 'architecture' ? 'architecture' : 'code'
    }
    const lensMatch = line.match(/^\s*(?:[-*]\s+)?(?:\*{0,2})Assigned architecture lens(?:\*{0,2})\s*:\s*`?([a-z0-9_-]+)`?/i)
    if (!out.architectureLens && lensMatch?.[1]) {
      const normalizedLens = normalizeArchitectureLensId(lensMatch[1])
      if (normalizedLens) out.architectureLens = normalizedLens
    }
    // Artifact links are hints, not parents. Even an invalid header must preclude guessing a parent.
    const parent = line.match(/^\s*(?:[-*]\s+)?\*{0,2}(?:Previous run(?: ID)?|previousRunId)\*{0,2}\s*:\s*(.*)$/i)
    if (parent) {
      const id = parent[1].trim().replace(/^`(.*)`$/, '$1')
      const valid = /^[\w.-]+$/.test(id) && id !== '.' && id !== '..'
      out.declaredPreviousRunIds ??= []
      out.declaredPreviousRunIds.push(valid ? id : null)
    }
  }
  const dirMatch = markdown.match(/^(?:[-*]\s+)?(?:Project directory|Workspace path):\s*(.+)$/mi)
  if (dirMatch?.[1]?.trim()) out.workspacePath = dirMatch[1].trim()

  const expMatch = markdown.match(/^(?:[-*]\s+)?Expected reviewers:\s*(.+)$/mi)
  if (expMatch?.[1]) {
    const parsed = expMatch[1]
      .split(/[,，、\s]+/)
      .map(s => s.trim().toLowerCase())
      .filter((s): s is ReviewerSlotId => isValidReviewerSlotId(s))
    if (parsed.length > 0) out.expected = Array.from(new Set(parsed))
  }

  const prevRunSet = new Set<string>()
  const prevLineRe = /^(?:[-*]\s+)?(?:Previous run(?: ID)?|previousRunId)\s*:\s*([a-zA-Z0-9._-]+)\s*$/gmi
  let pm: RegExpExecArray | null
  while ((pm = prevLineRe.exec(markdown)) !== null) {
    if (pm[1]?.trim()) prevRunSet.add(pm[1].trim())
  }
  const artifactRefRe = /([0-9]{8}T[0-9]{6}(?:[0-9]{3})?Z-[a-zA-Z0-9._-]+)[/\\](?:fix-summary-[a-z0-9_-]+\.md|fix-[a-z0-9_-]+\.patch|[a-z0-9_-]+-review\.md|review-summary\.md)/gi
  while ((pm = artifactRefRe.exec(markdown)) !== null) {
    if (pm[1]?.trim()) prevRunSet.add(pm[1].trim())
  }
  if (bucketDir) {
    const bucketBase = path.basename(bucketDir)
    if (bucketBase) {
      const escapedBucket = bucketBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const bucketRefRe = new RegExp(`${escapedBucket}[/\\\\]([^/\\\\\\s\`'")]+)[/\\\\](?:fix-summary-[a-z0-9_-]+\\.md|fix-[a-z0-9_-]+\\.patch|[a-z0-9_-]+-review\\.md|review-summary\\.md)`, 'gi')
      while ((pm = bucketRefRe.exec(markdown)) !== null) {
        if (pm[1]?.trim()) prevRunSet.add(pm[1].trim())
      }
    }
  }
  if (prevRunSet.size > 0) out.previousRunIds = Array.from(prevRunSet)

  const roundPatterns = [
    /\bRound\s*:?\s*(\d+)\s*(?:\/|of)\s*(\d+)\b/gi,
    /第\s*\*{0,2}(\d+)\*{0,2}\s*\/\s*\*{0,2}(\d+)\*{0,2}\s*[轮輪]/g,
    /第\s*\*{0,2}(\d+)\*{0,2}\s*[轮輪]\s*[（(]\s*共\s*\*{0,2}(\d+)\*{0,2}\s*[轮輪]/g
  ]
  const pickEarliestRoundMatch = (text: string): { round: number; maxRounds: number } | null => {
    let best: { index: number; round: number; maxRounds: number } | null = null
    for (const re of roundPatterns) {
      for (const m of text.matchAll(re)) {
        const r = Number(m[1])
        const maxR = Number(m[2])
        const idx = m.index ?? Number.MAX_SAFE_INTEGER
        if (Number.isSafeInteger(r) && r >= 1 && Number.isSafeInteger(maxR) && maxR >= 1 && maxR <= 20) {
          if (!best || idx < best.index) {
            best = { index: idx, round: r, maxRounds: maxR }
          }
          break
        }
      }
    }
    return best ? { round: best.round, maxRounds: best.maxRounds } : null
  }

  // R3-03: Strict 3-tier round extraction priority:
  //   Priority 1: Top-level document title (`# ...`, excluding `##`/`###`) and explicit Round/轮次 metadata lines.
  //   Priority 2: Secondary/tertiary section headings (`## ...` / `### ...`), only if Priority 1 found nothing.
  //   Priority 3: Full-text earliest-index fallback across all supported round formats.
  const topHeadingLineRe = /^\s*#(?!#)\s+/
  const subHeadingLineRe = /^\s*#{2,3}(?!#)\s+/
  const explicitRoundMetaLineRe = /^\s*(?:[-*]\s+)?(?:\*{0,2})(?:Round|轮次|輪次)[^:：]*\*{0,2}\s*[:：]/i
  const lines = proseLines
  const roundText = lines.join('\n')
  const scanLinesForRound = (predicate: (line: string) => boolean): { round: number; maxRounds: number } | null => {
    for (const line of lines) {
      if (!predicate(line)) continue
      const hit = pickEarliestRoundMatch(line)
      if (hit) return hit
    }
    return null
  }
  const priorityHit =
    scanLinesForRound((line) => topHeadingLineRe.test(line) || explicitRoundMetaLineRe.test(line)) ??
    scanLinesForRound((line) => subHeadingLineRe.test(line)) ??
    pickEarliestRoundMatch(roundText)
  if (priorityHit) {
    out.round = priorityHit.round
    out.maxRounds = priorityHit.maxRounds
  }
  if (!out.maxRounds) {
    const maxRe = /\b(?:Max\s+rounds|maxRounds)[*`]*\s*:\s*[*`]*(\d+)\b/gi
    for (const maxMatch of roundText.matchAll(maxRe)) {
      const maxR = Number(maxMatch[1])
      if (Number.isSafeInteger(maxR) && maxR >= 1 && maxR <= 20) {
        out.maxRounds = maxR
        break
      }
    }
  }

  const focusMatch = markdown.match(/##\s*Additional Focus Notes\s*\r?\n+([^\n#]+)/i)
  if (focusMatch?.[1]) {
    const f = focusMatch[1].trim()
    if (f && !/^(none|n\/a|无|無)$/i.test(f)) out.focus = f
  }
  if (/pass without blocking/i.test(roundText)) out.allowPassAtMaxRoundsWithoutMediumOrHigh = true
  else if (
    /explicitly confirmed by the user|explicit user (?:confirmation|decision|sign-off)|remaining items still require fixes or explicit user confirmation/i.test(roundText)
  ) {
    out.allowPassAtMaxRoundsWithoutMediumOrHigh = false
  }
  return out
}

// Extracts the first balanced JSON object from mixed output — dispatch receipts may
// contain warnings or log lines before/after the JSON payload.
function firstBalancedJsonObject(text: string): string | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

export function parseOrchestrationDispatchOut(raw: string): {
  ok?: boolean
  dispatchId?: string
  taskId?: string
  runId?: string
  handle?: string
  workerMode?: 'structured' | 'terminal'
  error?: string
} | null {
  const text = raw.trim()
  if (!text) return null
  const candidates: string[] = []
  if (text.startsWith('{') && text.endsWith('}')) candidates.push(text)
  const balanced = firstBalancedJsonObject(text)
  if (balanced && !candidates.includes(balanced)) candidates.push(balanced)
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (t.startsWith('{') && !candidates.includes(t)) candidates.push(t)
  }
  if (candidates.length === 0) return null

  type DispatchPayloadScope = {
    dispatchId?: unknown
    taskId?: unknown
    runId?: unknown
    terminal?: unknown
    handle?: unknown
    assigneeHandle?: unknown
    orcaSessionId?: unknown
    assigneeOrcaSessionId?: unknown
    mode?: unknown
    task?: { id?: unknown }
    dispatch?: { id?: unknown; runId?: unknown; taskId?: unknown; assigneeHandle?: unknown }
    worker?: {
      dispatchId?: unknown
      taskId?: unknown
      agentTerminalHandle?: unknown
      startOptions?: { mode?: { mode?: unknown } }
    }
  }
  type ParsedDispatchOut = DispatchPayloadScope & {
    ok?: boolean
    error?: string | { message?: string }
    result?: DispatchPayloadScope
    startResponse?: DispatchPayloadScope & {
      ok?: boolean
      error?: string | { message?: string }
      result?: DispatchPayloadScope
    }
  }

  let parsed: ParsedDispatchOut | null = null
  for (const candidate of candidates) {
    try {
      const obj = JSON.parse(candidate)
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj as ParsedDispatchOut
        break
      }
    } catch {
      // Try the next candidate
    }
  }
  if (!parsed) return null

  const scopes: DispatchPayloadScope[] = [
    parsed.result,
    parsed.startResponse?.result,
    parsed.startResponse,
    parsed
  ].filter((s): s is DispatchPayloadScope => Boolean(s && typeof s === 'object'))

  const pickNonEmpty = (...values: unknown[]): string | undefined => {
    for (const v of values) {
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
    return undefined
  }

  let dispatchId: string | undefined
  let taskId: string | undefined
  let runId: string | undefined
  let handle: string | undefined
  let sessionIdFallback: string | undefined
  let rawMode: string | undefined

  for (const scope of scopes) {
    if (!dispatchId) {
      dispatchId = pickNonEmpty(scope.dispatchId, scope.dispatch?.id, scope.worker?.dispatchId)
    }
    if (!taskId) {
      taskId = pickNonEmpty(scope.taskId, scope.task?.id, scope.dispatch?.taskId, scope.worker?.taskId)
    }
    if (!runId) {
      runId = pickNonEmpty(scope.runId, scope.dispatch?.runId)
    }
    if (!handle) {
      const termObjHandle =
        scope.terminal && typeof scope.terminal === 'object'
          ? (scope.terminal as { handle?: unknown }).handle
          : undefined
      handle = pickNonEmpty(
        typeof scope.terminal === 'string' ? scope.terminal : undefined,
        termObjHandle,
        scope.handle,
        scope.dispatch?.assigneeHandle,
        scope.worker?.agentTerminalHandle,
        scope.assigneeHandle
      )
    }
    if (!sessionIdFallback) {
      sessionIdFallback = pickNonEmpty(scope.orcaSessionId, scope.assigneeOrcaSessionId)
    }
    if (!rawMode) {
      const modeObj =
        scope.mode && typeof scope.mode === 'object'
          ? (scope.mode as { mode?: unknown }).mode
          : undefined
      rawMode = pickNonEmpty(
        typeof scope.mode === 'string' ? scope.mode : undefined,
        modeObj,
        scope.worker?.startOptions?.mode?.mode
      )
    }
  }

  if (!handle && sessionIdFallback) {
    handle = /^(?:orca_session_id:|structured-agent-session-|structworker_|term_)/.test(sessionIdFallback)
      ? sessionIdFallback
      : `orca_session_id:${sessionIdFallback}`
  }

  const workerMode: 'structured' | 'terminal' | undefined =
    rawMode === 'structured' || (handle && /^(?:structworker_|orca_session_id:|structured-agent-session-)/.test(handle))
      ? 'structured'
      : rawMode === 'terminal' || (handle && /^term_/.test(handle))
        ? 'terminal'
        : undefined

  const extractError = (err: unknown): string | undefined => {
    if (typeof err === 'string' && err.trim()) return err.trim()
    if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
      const msg = ((err as { message: string }).message).trim()
      if (msg) return msg
    }
    return undefined
  }
  const errorMsg = parsed.ok === false
    ? (extractError(parsed.error) || extractError(parsed.startResponse?.error))
    : undefined

  return {
    ok: parsed.ok,
    ...(dispatchId ? { dispatchId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(runId ? { runId } : {}),
    ...(handle ? { handle } : {}),
    ...(workerMode ? { workerMode } : {}),
    ...(errorMsg ? { error: errorMsg } : {})
  }
}

export function parseLaunchReceipt(raw: string, route: 'agent' | 'terminal' = 'agent'): Partial<AgentResult> {
  let data
  try { data = JSON.parse(raw) } catch { return { status: 'unknown', error: 'Launch receipt is not valid JSON' } }
  const res = data?.result
  const details = data?.error?.details || data?.error?.data || {}
  const launchRef = route === 'terminal' ? res?.terminal?.handle : res?.outcome?.handle
  const delivered = ['journaled', 'handed-to-terminal'].includes(res?.prompt?.outcome)
  const accepted = data?.ok === true && typeof launchRef === 'string' && !!launchRef && route === 'agent' && delivered
  const outcomeKind = res?.outcome?.kind
  const launchSurface: 'terminal' | 'chat' | undefined =
    route === 'terminal' ||
    outcomeKind === 'terminal' ||
    (typeof launchRef === 'string' && /^term_/.test(launchRef)) ||
    res?.prompt?.outcome === 'handed-to-terminal'
      ? 'terminal'
      : outcomeKind === 'structured' || (typeof launchRef === 'string' && /^(?:structured-agent-session-|orca_session_id:)/.test(launchRef))
        ? 'chat'
        : undefined
  // L7: Mark effectiveVerified=true ONLY when the launch receipt explicitly reports an effective model.
  const rawReceiptModel = [res?.effectiveModel, res?.model, res?.agent?.model, res?.launch?.model, res?.outcome?.model]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0 && v.trim() !== 'default')
  const rawReceiptEffort = [res?.effectiveEffort, res?.effort, res?.agent?.effort, res?.launch?.effort, res?.outcome?.effort]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
  const verifiedEffective: LaunchSettings | undefined = rawReceiptModel
    ? { model: rawReceiptModel.trim(), ...(rawReceiptEffort ? { effort: rawReceiptEffort.trim() } : {}) }
    : undefined
  return {
    status: accepted ? 'accepted' : 'unknown',
    stage: accepted ? 'promptDelivered' : !launchRef ? 'submitting' : outcomeKind === 'structured' ? 'sessionCreated' : 'terminalCreated',
    ...(typeof launchRef === 'string' ? { launchRef } : {}),
    ...(launchSurface ? { launchSurface } : {}),
    ...(verifiedEffective ? { effective: verifiedEffective, effectiveVerified: true } : { effectiveVerified: false }),
    operationId: res?.operationId || details.operationId, dispatchId: res?.dispatchId || details.dispatchId,
    recovery: details.recoveryCommand || (accepted ? undefined : 'Inspect the original workspace, run record, and report. Do not re-dispatch.'),
    ...(accepted ? {} : { error: data?.error?.message || 'Prompt delivery was not confirmed' })
  }
}

type PriorLedgerEntryMeta = {
  severity: FindingSeverity
  file?: string
  line?: number
  isDirectory?: boolean
  title: string
  detail?: string
  evidence?: string
}

const MAX_PRIOR_LEDGER_LOOKUP_BYTES = 8 * 1024 * 1024

function indexPriorLedgerEntries(
  rawEntries: unknown,
  target: Map<string, PriorLedgerEntryMeta>
): void {
  if (!Array.isArray(rawEntries)) return
  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const issueId = normalizeIssueId(rec.issueId)
    if (!issueId || target.has(issueId)) continue
    const severity =
      rec.severity === 'high' || rec.severity === 'medium' || rec.severity === 'low' || rec.severity === 'info'
        ? rec.severity
        : null
    const title = typeof rec.title === 'string' ? rec.title.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 180) : ''
    if (!severity || !title) continue
    const file = typeof rec.file === 'string' && rec.file.trim() ? rec.file.trim().slice(0, 260) : undefined
    const line = typeof rec.line === 'number' && Number.isSafeInteger(rec.line) && rec.line >= 0 ? rec.line : undefined
    const isDirectory = typeof rec.isDirectory === 'boolean' ? rec.isDirectory : undefined
    const detail = typeof rec.detail === 'string' && rec.detail.trim()
      ? rec.detail.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 260)
      : undefined
    const evidence = typeof rec.evidence === 'string' && rec.evidence.trim()
      ? rec.evidence.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 400)
      : undefined
    target.set(issueId, {
      severity,
      ...(file ? { file } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(isDirectory !== undefined ? { isDirectory } : {}),
      title,
      ...(detail ? { detail } : {}),
      ...(evidence ? { evidence } : {})
    })
  }
}

function readPriorLedgerFileSafe(
  rootBoundaryDir: string,
  filePath: string,
  target: Map<string, PriorLedgerEntryMeta>
): void {
  try {
    const info = resolveRegularFileInsideDir(rootBoundaryDir, filePath)
    if (!info || info.size === 0 || info.size > MAX_PRIOR_LEDGER_LOOKUP_BYTES) return
    const parsed = JSON.parse(fs.readFileSync(info.path, 'utf8')) as { entries?: unknown }
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)) {
      indexPriorLedgerEntries(parsed.entries, target)
    }
  } catch {
    // Ignore unreadable or malformed prior ledger files during read-only lookup.
  }
}

function loadPriorLedgerEntriesForRun(run: Run): Map<string, PriorLedgerEntryMeta> {
  const byId = new Map<string, PriorLedgerEntryMeta>()
  if (run.findingsLedger && Array.isArray(run.findingsLedger.entries)) {
    indexPriorLedgerEntries(run.findingsLedger.entries, byId)
  }
  const baseDir = typeof run.reportDir === 'string' && run.reportDir.trim() ? run.reportDir : ''
  if (!baseDir) return byId
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  if (round >= 2) {
    readPriorLedgerFileSafe(baseDir, path.join(baseDir, `round-${round}`, 'previous-ledger.json'), byId)
  }
  if (typeof run.previousRunId === 'string' && run.previousRunId.trim()) {
    const prevId = run.previousRunId.trim()
    const safePrev = path.basename(prevId)
    if (safePrev === prevId && safePrev !== '.' && safePrev !== '..' && !/[/\\]/.test(safePrev)) {
      const bucketDir = path.dirname(baseDir)
      readPriorLedgerFileSafe(bucketDir, path.join(bucketDir, safePrev, 'findings-ledger.json'), byId)
    }
  }
  return byId
}

export function recomputeRunDedupedFindings(run: Run): CrStructuredFinding[] {
  const all: CrStructuredFinding[] = []
  let priorEntriesById: Map<string, PriorLedgerEntryMeta> | null = null
  for (const item of run.launched) {
    if (item.stage !== 'reportReady') continue
    const slotId = slotKeyOf(item)
    const raw = item.reportPath ? readTextPrefix(item.reportPath, MAX_REPORT_PARSE_BYTES) : ''
    const extracted = raw ? extractStructuredFindings(raw, slotId, run.workspacePath) : []
    const slotIssueIds = new Set<string>()
    for (const f of extracted) {
      const norm = normalizeIssueId(f.issueId)
      if (norm) slotIssueIds.add(norm)
      all.push(f)
    }
    const verification = item.verification?.parsed
      ? item.verification
      : (raw ? parseReviewVerificationBlock(raw) : undefined)
    if (verification?.parsed && Array.isArray(verification.items) && verification.items.length > 0) {
      for (const verItem of verification.items) {
        if (verItem.result !== 'not_fixed' && verItem.result !== 'regressed' && verItem.result !== 'upheld') {
          continue
        }
        const normId = normalizeIssueId(verItem.issueId)
        if (!normId || slotIssueIds.has(normId)) continue
        if (!priorEntriesById) {
          priorEntriesById = loadPriorLedgerEntriesForRun(run)
        }
        const prior = priorEntriesById.get(normId)
        const severity: FindingSeverity = prior?.severity ?? 'medium'
        const file = prior?.file
        const line = prior?.line
        const isDirectory = prior?.isDirectory
        const fallbackTitle = verItem.note
          ? `${normId}: ${verItem.note}`.slice(0, 180)
          : `${normId} (${verItem.result})`
        const title = prior?.title || fallbackTitle
        const detail = verItem.note || prior?.detail
        const evidence = verItem.evidence || verItem.note || prior?.evidence
        all.push({
          id: fingerprintFinding(severity, file, line, title),
          issueId: normId,
          severity,
          ...(file ? { file } : {}),
          ...(line !== undefined ? { line } : {}),
          ...(isDirectory !== undefined ? { isDirectory } : {}),
          title,
          ...(detail ? { detail } : {}),
          ...(evidence ? { evidence } : {}),
          sources: [slotId],
          status: 'open'
        })
        slotIssueIds.add(normId)
      }
    }
  }
  const deduped = deduplicateFindings(all)
  run.dedupedFindings = deduped
  return deduped
}

function isLedgerEntryOpenBlocker(entry: {
  severity?: string
  validity?: string
  validityActor?: string
  withdrawnWithEvidence?: boolean
  disposition?: string
  dispositionActor?: string
  verification?: string
  leadDecision?: string
  mergedInto?: string
}): boolean {
  if (entry.severity !== 'high' && entry.severity !== 'medium') return false
  if (entry.verification === 'passed') return false
  if (entry.disposition === 'accepted_risk' || entry.disposition === 'dismissed') return false
  if (entry.validity === 'rejected' && (entry.validityActor === 'user' || entry.withdrawnWithEvidence === true)) {
    return false
  }
  if (
    (entry.leadDecision === 'rejected' || entry.leadDecision === 'merged' || Boolean(entry.mergedInto)) &&
    entry.validityActor !== 'user' &&
    entry.dispositionActor !== 'user'
  ) {
    return false
  }
  return true
}

export function countRunBlockingFindings(
  run: Pick<Run, 'dedupedFindings' | 'launched' | 'workspacePath'> & Partial<Pick<Run, 'findingsLedger'>>
): number | undefined {
  if (run.findingsLedger && Array.isArray(run.findingsLedger.entries) && run.findingsLedger.entries.length > 0) {
    return run.findingsLedger.entries.filter(isLedgerEntryOpenBlocker).length
  }
  if (Array.isArray(run.dedupedFindings) && run.dedupedFindings.length > 0) {
    return run.dedupedFindings.filter(f => f.status !== 'resolved' && (f.severity === 'high' || f.severity === 'medium')).length
  }
  const readyItems = Array.isArray(run.launched)
    ? run.launched.filter(x => x.stage === 'reportReady' || Boolean(x.findings))
    : []
  if (readyItems.length === 0) return undefined
  const collected: CrStructuredFinding[] = []
  for (const item of readyItems) {
    if (item.reportPath && fs.lstatSync(item.reportPath, { throwIfNoEntry: false })?.isFile()) {
      const raw = readTextPrefix(item.reportPath, MAX_REPORT_PARSE_BYTES)
      if (raw) collected.push(...extractStructuredFindings(raw, slotKeyOf(item), run.workspacePath))
    }
  }
  if (collected.length > 0) {
    return deduplicateFindings(collected).filter(f => f.severity === 'high' || f.severity === 'medium').length
  }
  let total = 0
  let anyEvidence = false
  for (const item of readyItems) {
    const fin = item.findings ?? (item.reportPath ? readReportFindings(item.reportPath) : undefined)
    if (!fin) continue
    if (fin.parsed) {
      total += fin.blocking
      anyEvidence = true
    } else if (fin.verdict === 'blocked') {
      total += 1
      anyEvidence = true
    }
  }
  return anyEvidence ? total : undefined
}

export const LEAD_CONFIRMATION_FILENAME = 'lead-confirmation.md'

export function resolveLeadConfirmationFilePath(
  reportDir: string,
  options?: { round?: number; explicitPath?: string; strictRoundSubdir?: boolean }
): string | null {
  if (!reportDir) return null
  const candidates: string[] = []
  if (options?.explicitPath) {
    candidates.push(
      path.isAbsolute(options.explicitPath)
        ? options.explicitPath
        : path.join(reportDir, options.explicitPath)
    )
  }
  if (typeof options?.round === 'number' && Number.isSafeInteger(options.round) && options.round >= 1) {
    candidates.push(path.join(reportDir, `round-${options.round}`, LEAD_CONFIRMATION_FILENAME))
  }
  if (!options?.strictRoundSubdir) {
    candidates.push(path.join(reportDir, LEAD_CONFIRMATION_FILENAME))
  }
  for (const candidate of candidates) {
    const info = resolveRegularFileInsideDir(reportDir, candidate)
    if (info && info.size > 0) return info.path
  }
  return null
}

function normalizeLeadDecisionToken(raw: unknown): LeadConfirmationDecision | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (/^(?:confirmed|confirm|accepted|accept|valid|upheld|keep)$/.test(s)) return 'confirmed'
  if (/^(?:upgraded|upgrade|raised|escalated|promoted)$/.test(s)) return 'upgraded'
  if (/^(?:downgraded|downgrade|lowered|demoted)$/.test(s)) return 'downgraded'
  if (/^(?:merged|merge|consolidated|consolidate|deduped|deduplicated|combined|duplicate_of)$/.test(s)) return 'merged'
  if (/^(?:rejected|reject|false_positive|dismissed|dismiss|invalid|drop|dropped|pruned|prune)$/.test(s)) return 'rejected'
  return null
}

export function normalizeLeadRejectionCategory(raw: unknown): LeadRejectionCategory | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim().toLowerCase().replace(/[\s_]+/g, '-')
  if (!s) return undefined
  if (/^(?:false-positive|fp|invalid|inaccurate|factually-wrong)$/.test(s)) return 'false-positive'
  if (/^(?:unreasonable-change|unreasonable|harmful|risky-change|unnecessary-churn|churn|bad-suggestion|regression-risk)$/.test(s)) {
    return 'unreasonable-change'
  }
  if (/^(?:over-engineering|overengineered|over-engineered|premature-abstraction|unnecessary-complexity)$/.test(s)) {
    return 'over-engineering'
  }
  if (/^(?:out-of-scope|scope-creep|unrelated|off-topic)$/.test(s)) return 'out-of-scope'
  if (/^(?:duplicate|dup|redundant)$/.test(s)) return 'duplicate'
  return undefined
}

function parseLeadRankValue(raw: unknown): { valid: boolean; value?: number } {
  if (raw === undefined || raw === null || raw === '') return { valid: true }
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw >= 1 && raw <= 9999) return { valid: true, value: raw }
    return { valid: false }
  }
  if (typeof raw === 'string') {
    const t = raw.trim()
    if (!t) return { valid: true }
    if (/^[1-9]\d{0,3}$/.test(t)) return { valid: true, value: Number(t) }
    return { valid: false }
  }
  return { valid: false }
}

function normalizeLeadSeverityToken(raw: unknown): FindingSeverity | undefined {
  if (typeof raw !== 'string') return undefined
  const bucket = classifySeverityToken(raw)
  return bucket ?? undefined
}

function sanitizeLeadText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean || /^<[^<>]+>$/.test(clean)) return undefined
  return clean.slice(0, maxLen)
}

function parseLeadArchitectureRecommendation(raw: unknown): LeadArchitectureRecommendation | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const confirmedOptimizations = Array.isArray(obj.confirmedOptimizations)
    ? obj.confirmedOptimizations
        .map(x => sanitizeLeadText(x, 300))
        .filter((x): x is string => Boolean(x))
        .slice(0, 30)
    : undefined
  const adjudicatedDisagreements: LeadArchitectureDisagreementResolution[] | undefined = Array.isArray(obj.adjudicatedDisagreements)
    ? obj.adjudicatedDisagreements
        .map((x): LeadArchitectureDisagreementResolution | null => {
          if (!x || typeof x !== 'object' || Array.isArray(x)) return null
          const xr = x as Record<string, unknown>
          const topic = sanitizeLeadText(xr.topic ?? xr.title ?? xr.issue, 220)
          const resolution = sanitizeLeadText(xr.resolution ?? xr.decision ?? xr.verdict, 320)
          if (!topic || !resolution) return null
          const rationale = sanitizeLeadText(xr.rationale ?? xr.reason, 400)
          return { topic, resolution, ...(rationale ? { rationale } : {}) }
        })
        .filter((x): x is LeadArchitectureDisagreementResolution => x !== null)
        .slice(0, 20)
    : undefined
  const rejectedProposals: LeadArchitectureRejectedProposal[] | undefined = Array.isArray(obj.rejectedProposals)
    ? obj.rejectedProposals
        .map((x): LeadArchitectureRejectedProposal | null => {
          if (typeof x === 'string') {
            const p = sanitizeLeadText(x, 260)
            return p ? { proposal: p } : null
          }
          if (!x || typeof x !== 'object' || Array.isArray(x)) return null
          const xr = x as Record<string, unknown>
          const proposal = sanitizeLeadText(xr.proposal ?? xr.title ?? xr.topic, 260)
          if (!proposal) return null
          const category = normalizeLeadRejectionCategory(xr.category ?? xr.rejectionCategory)
          const reason = sanitizeLeadText(xr.reason ?? xr.rationale, 320)
          return { proposal, ...(category ? { category } : {}), ...(reason ? { reason } : {}) }
        })
        .filter((x): x is LeadArchitectureRejectedProposal => x !== null)
        .slice(0, 20)
    : undefined
  const remainingTradeOffs = Array.isArray(obj.remainingTradeOffs)
    ? obj.remainingTradeOffs
        .map(x => sanitizeLeadText(x, 300))
        .filter((x): x is string => Boolean(x))
        .slice(0, 20)
    : undefined
  const simplerAlternative = sanitizeLeadText(obj.simplerAlternative, 400)
  const falsificationCondition = sanitizeLeadText(obj.falsificationCondition ?? obj.overturnCondition, 400)
  const hasAny =
    (confirmedOptimizations && confirmedOptimizations.length > 0) ||
    (adjudicatedDisagreements && adjudicatedDisagreements.length > 0) ||
    (rejectedProposals && rejectedProposals.length > 0) ||
    (remainingTradeOffs && remainingTradeOffs.length > 0) ||
    Boolean(simplerAlternative) ||
    Boolean(falsificationCondition)
  if (!hasAny) return undefined
  return {
    ...(confirmedOptimizations && confirmedOptimizations.length > 0 ? { confirmedOptimizations } : {}),
    ...(adjudicatedDisagreements && adjudicatedDisagreements.length > 0 ? { adjudicatedDisagreements } : {}),
    ...(rejectedProposals && rejectedProposals.length > 0 ? { rejectedProposals } : {}),
    ...(remainingTradeOffs && remainingTradeOffs.length > 0 ? { remainingTradeOffs } : {}),
    ...(simplerAlternative ? { simplerAlternative } : {}),
    ...(falsificationCondition ? { falsificationCondition } : {})
  }
}

/**
 * Parse a `reviewdock-lead-confirmation` fenced JSON block from `lead-confirmation.md`.
 * Strictly fail-closed (O1): returns `parsed: false` if the block is missing, unclosed,
 * contains invalid JSON, has malformed decision entries, self-merges, or merge cycles.
 */
export function parseLeadConfirmationMarkdown(
  markdown: string,
  workspacePath?: string
): ParsedLeadConfirmation {
  const raw = String(markdown || '')
  if (!raw.trim()) {
    return { present: false, parsed: false, items: [], error: 'Lead confirmation report is empty' }
  }
  const blockRe = /```reviewdock-lead-confirmation[ \t]*\r?\n([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  let consumedEnd = 0
  let present = false
  let lastValid: ParsedLeadConfirmation | null = null
  let lastError: string | undefined

  while ((match = blockRe.exec(raw)) !== null) {
    present = true
    consumedEnd = blockRe.lastIndex
    try {
      const parsed = JSON.parse(match[1].trim()) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        lastError = 'reviewdock-lead-confirmation block must be a JSON object'
        continue
      }
      const obj = parsed as Record<string, unknown>
      const round =
        typeof obj.round === 'number' && Number.isSafeInteger(obj.round) && obj.round >= 1
          ? obj.round
          : undefined
      const leadSlotId =
        typeof obj.leadSlotId === 'string' && isValidReviewerSlotId(obj.leadSlotId.trim())
          ? obj.leadSlotId.trim()
          : (typeof obj.leadReviewer === 'string' && isValidReviewerSlotId(obj.leadReviewer.trim())
              ? obj.leadReviewer.trim()
              : undefined)
      const summary = sanitizeLeadText(obj.summary ?? obj.rationale ?? obj.verdictSummary, 600)

      const rawPriorityOrder = obj.priorityOrder ?? obj.ranking ?? obj.rankOrder
      let priorityOrder: string[] | undefined
      if (rawPriorityOrder !== undefined) {
        if (!Array.isArray(rawPriorityOrder)) {
          lastError = 'priorityOrder must be an array of RD-NNN issue IDs'
          continue
        }
        const seenRankIds = new Set<string>()
        const normalizedOrder: string[] = []
        let badOrderItem = false
        for (const entry of rawPriorityOrder) {
          const id = normalizeIssueId(entry)
          if (!id) {
            badOrderItem = true
            break
          }
          if (!seenRankIds.has(id)) {
            seenRankIds.add(id)
            normalizedOrder.push(id)
          }
        }
        if (badOrderItem) {
          lastError = 'Malformed issueId inside priorityOrder'
          continue
        }
        if (normalizedOrder.length > 0) priorityOrder = normalizedOrder
      }

      const rawDecisions = obj.decisions ?? obj.items ?? obj.verdicts
      if (rawDecisions !== undefined && !Array.isArray(rawDecisions)) {
        lastError = 'decisions must be an array'
        continue
      }
      const byId = new Map<string, LeadConfirmationItem>()
      let malformedDecision = false
      let malformedReason: string | undefined
      if (Array.isArray(rawDecisions)) {
        for (const row of rawDecisions) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) {
            malformedDecision = true
            break
          }
          const rec = row as Record<string, unknown>
          const issueId = normalizeIssueId(rec.issueId ?? rec.id)
          const decision = normalizeLeadDecisionToken(rec.decision ?? rec.verdict ?? rec.action ?? rec.status)
          if (!issueId || !decision) {
            malformedDecision = true
            break
          }
          const rawSev = rec.severity ?? rec.verifiedSeverity
          const severity = normalizeLeadSeverityToken(rawSev)
          if (rawSev !== undefined && String(rawSev).trim() !== '' && !severity) {
            malformedDecision = true
            malformedReason = `Invalid severity "${String(rawSev)}" for ${issueId}`
            break
          }
          const parsedRank = parseLeadRankValue(rec.rank ?? rec.priority ?? rec.priorityRank)
          if (!parsedRank.valid) {
            malformedDecision = true
            malformedReason = `Invalid rank for ${issueId} (must be a positive integer)`
            break
          }
          const rawMergedInto = rec.mergedInto ?? rec.mergeInto ?? rec.duplicateOf ?? rec.canonicalIssueId ?? rec.targetIssueId
          const mergedInto = normalizeIssueId(rawMergedInto)
          if (decision === 'merged') {
            if (!mergedInto) {
              malformedDecision = true
              malformedReason = `Merged decision for ${issueId} requires a valid mergedInto issueId`
              break
            }
            if (mergedInto === issueId) {
              malformedDecision = true
              malformedReason = `Self-merge detected: ${issueId} cannot merge into itself`
              break
            }
          }
          const rejectionCategory = normalizeLeadRejectionCategory(rec.rejectionCategory ?? rec.pruneCategory ?? rec.category)
          const revisedTitle = sanitizeLeadText(rec.revisedTitle ?? rec.canonicalTitle, 180)
          const revisedSummary = sanitizeLeadText(rec.revisedSummary ?? rec.consolidatedSummary, 400)
          const recommendedFix = sanitizeLeadText(rec.recommendedFix ?? rec.fixGuidance, 500)
          const reason = sanitizeLeadText(rec.reason ?? rec.note ?? rec.rationale, 400)
          const evidence = sanitizeLeadText(rec.evidence ?? rec.counterEvidence, 500)
          const effectiveSev = severity
            ?? (decision === 'downgraded' ? ('low' as FindingSeverity) : decision === 'upgraded' ? ('high' as FindingSeverity) : undefined)
          byId.set(issueId, {
            issueId,
            decision,
            ...(effectiveSev ? { severity: effectiveSev } : {}),
            ...(parsedRank.value !== undefined && decision !== 'merged' && decision !== 'rejected' ? { rank: parsedRank.value } : {}),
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
      if (malformedDecision) {
        lastError = malformedReason || 'Malformed decision entry inside reviewdock-lead-confirmation block'
        continue
      }

      // Fail-closed merge cycle detection (A -> B -> A, etc.)
      const mergeEdges = new Map<string, string>()
      for (const item of byId.values()) {
        if (item.decision === 'merged' && item.mergedInto) {
          mergeEdges.set(item.issueId, item.mergedInto)
        }
      }
      let cycleError: string | undefined
      for (const startId of mergeEdges.keys()) {
        const visited = new Set<string>([startId])
        let cur = mergeEdges.get(startId)
        while (cur) {
          if (visited.has(cur)) {
            cycleError = `Merge cycle detected in reviewdock-lead-confirmation involving ${cur}`
            break
          }
          visited.add(cur)
          cur = mergeEdges.get(cur)
        }
        if (cycleError) break
      }
      if (cycleError) {
        lastError = cycleError
        continue
      }

      const rawAdded = obj.addedFindings ?? obj.newFindings
      const addedFindings: LeadAddedFinding[] = []
      let malformedAdded = false
      if (Array.isArray(rawAdded)) {
        for (const row of rawAdded) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) continue
          const rec = row as Record<string, unknown>
          const severity = normalizeLeadSeverityToken(rec.severity)
          const title = sanitizeLeadText(rec.title, 180)
          if (!severity || !title) continue
          const addedIssueId = normalizeIssueId(rec.issueId ?? rec.id)
          const parsedRank = parseLeadRankValue(rec.rank ?? rec.priority ?? rec.priorityRank)
          if (!parsedRank.valid) {
            malformedAdded = true
            break
          }
          const file = normalizeWorkspaceRelativePath(typeof rec.file === 'string' ? rec.file : undefined, workspacePath)
          const parsedLine =
            typeof rec.line === 'number' && Number.isSafeInteger(rec.line) && rec.line >= 0
              ? rec.line
              : typeof rec.line === 'string' && /^\d+$/.test(rec.line.trim())
                ? Number(rec.line.trim())
                : undefined
          const detail = sanitizeLeadText(rec.detail ?? rec.revisedSummary, 260)
          const recommendedFix = sanitizeLeadText(rec.recommendedFix ?? rec.fixGuidance, 500)
          const evidence = sanitizeLeadText(rec.evidence, 400)
          addedFindings.push({
            ...(addedIssueId ? { issueId: addedIssueId } : {}),
            severity,
            ...(parsedRank.value !== undefined ? { rank: parsedRank.value } : {}),
            ...(file ? { file } : {}),
            ...(parsedLine !== undefined ? { line: parsedLine } : {}),
            title,
            ...(detail ? { detail } : {}),
            ...(recommendedFix ? { recommendedFix } : {}),
            ...(evidence ? { evidence } : {})
          })
        }
      }
      if (malformedAdded) {
        lastError = 'Invalid rank inside addedFindings'
        continue
      }

      const architectureRecommendation = parseLeadArchitectureRecommendation(
        obj.architectureRecommendation ?? obj.recommendation ?? obj.finalRecommendation
      )

      const hasStructuredContent =
        Array.isArray(rawDecisions) ||
        addedFindings.length > 0 ||
        Boolean(architectureRecommendation) ||
        Boolean(summary) ||
        Boolean(priorityOrder && priorityOrder.length > 0)
      if (!hasStructuredContent) {
        lastError = 'reviewdock-lead-confirmation block has no decisions, summary, or recommendation'
        continue
      }

      lastValid = {
        present: true,
        parsed: true,
        ...(round !== undefined ? { round } : {}),
        ...(leadSlotId ? { leadSlotId } : {}),
        ...(summary ? { summary } : {}),
        ...(priorityOrder ? { priorityOrder } : {}),
        items: Array.from(byId.values()),
        ...(addedFindings.length > 0 ? { addedFindings } : {}),
        ...(architectureRecommendation ? { architectureRecommendation } : {})
      }
    } catch (err) {
      lastError = `Invalid JSON in reviewdock-lead-confirmation block: ${String((err as Error)?.message || err)}`
    }
  }

  const tail = raw.slice(consumedEnd)
  if (/```reviewdock-lead-confirmation\b/i.test(tail)) {
    return {
      present: true,
      parsed: false,
      items: [],
      error: 'Unclosed reviewdock-lead-confirmation fenced JSON block'
    }
  }

  if (lastValid) return lastValid
  return {
    present,
    parsed: false,
    items: [],
    error: lastError || (present ? 'Malformed reviewdock-lead-confirmation block' : 'Missing reviewdock-lead-confirmation block')
  }
}

export function readLeadConfirmationReport(
  filePath: string,
  workspacePath?: string
): ParsedLeadConfirmation | null {
  try {
    const info = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (!info?.isFile() || info.size === 0) return null
    const raw = readTextPrefix(filePath, MAX_REPORT_PARSE_BYTES)
    return parseLeadConfirmationMarkdown(raw, workspacePath)
  } catch {
    return null
  }
}

export const FIX_PLAN_FILENAME = 'fix-plan.md'
export const MAX_FIX_PLAN_ATTEMPTS = 2

export function resolveFixPlanApprovalFileName(slotId: ReviewerSlotId): string {
  return `fix-plan-approval-${slotId}.md`
}

function normalizeFixPlanDecisionToken(raw: unknown): CrFixPlanApprovalDecision | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (/^(?:approved|approve|accept|accepted|ok|lgtm)$/.test(s)) return 'approved'
  if (/^(?:revise|revision|needs_revision|changes_requested|change_requested|amend)$/.test(s)) return 'revise'
  if (/^(?:rejected|reject|denied|deny|halt|blocked)$/.test(s)) return 'rejected'
  return null
}

/**
 * Parse line-1 / embedded `<!-- reviewdock-fix-plan {...} -->` header from `fix-plan.md`.
 * Strictly fail-closed: requires a valid JSON object with a positive integer `attempt`.
 */
export function parseFixPlanMarkdown(markdown: string): ParsedFixPlan {
  const raw = String(markdown || '')
  if (!raw.trim()) {
    return { present: false, parsed: false, error: 'Fix plan file is empty' }
  }
  const re = /<!--\s*reviewdock-fix-plan\s*(\{[\s\S]*?\})\s*-->/gi
  let match: RegExpExecArray | null
  let present = false
  let lastValid: ParsedFixPlan | null = null
  let lastError: string | undefined
  while ((match = re.exec(raw)) !== null) {
    present = true
    try {
      const parsed = JSON.parse(match[1].trim()) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        lastError = 'reviewdock-fix-plan header must be a JSON object'
        continue
      }
      const obj = parsed as Record<string, unknown>
      const attempt =
        typeof obj.attempt === 'number' && Number.isSafeInteger(obj.attempt) && obj.attempt >= 1 && obj.attempt <= 10
          ? obj.attempt
          : undefined
      if (attempt === undefined) {
        lastError = 'reviewdock-fix-plan header requires a positive integer attempt'
        continue
      }
      const round =
        typeof obj.round === 'number' && Number.isSafeInteger(obj.round) && obj.round >= 1
          ? obj.round
          : undefined
      const fixer =
        typeof obj.fixer === 'string' && isValidReviewerSlotId(obj.fixer.trim())
          ? obj.fixer.trim()
          : undefined
      const targetIssueIds = Array.isArray(obj.targetIssueIds)
        ? Array.from(
            new Set(
              obj.targetIssueIds
                .map(id => normalizeIssueId(id))
                .filter((id): id is string => Boolean(id))
            )
          )
        : undefined
      const confirmers = Array.isArray(obj.confirmers)
        ? Array.from(
            new Set(
              obj.confirmers
                .filter((s): s is ReviewerSlotId => typeof s === 'string' && isValidReviewerSlotId(s.trim()))
                .map(s => s.trim())
            )
          )
        : undefined
      lastValid = {
        present: true,
        parsed: true,
        ...(round !== undefined ? { round } : {}),
        attempt,
        ...(fixer ? { fixer } : {}),
        ...(targetIssueIds && targetIssueIds.length > 0 ? { targetIssueIds } : {}),
        ...(confirmers && confirmers.length > 0 ? { confirmers } : {})
      }
    } catch (err) {
      lastError = `Invalid JSON in reviewdock-fix-plan header: ${String((err as Error)?.message || err)}`
    }
  }
  if (lastValid) return lastValid
  return {
    present,
    parsed: false,
    error: lastError || (present ? 'Malformed reviewdock-fix-plan header' : 'Missing reviewdock-fix-plan header')
  }
}

/**
 * Parse a `reviewdock-fix-plan-approval` fenced JSON block from `fix-plan-approval-<slotId>.md`.
 * Strictly fail-closed:
 * - Missing, unclosed, or malformed JSON returns `parsed: false`.
 * - Requires a valid positive integer `attempt` (for replay protection against prior attempts).
 * - Item-level override consistency: any item `rejected` forces overall `rejected`; any item `revise`
 *   (with no `rejected`) forces overall `revise` even if top-level claimed `approved`.
 */
export function parseFixPlanApprovalMarkdown(markdown: string): ParsedFixPlanApproval {
  const raw = String(markdown || '')
  if (!raw.trim()) {
    return { present: false, parsed: false, items: [], error: 'Fix plan approval file is empty' }
  }
  const blockRe = /```reviewdock-fix-plan-approval[ \t]*\r?\n([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  let consumedEnd = 0
  let present = false
  let lastValid: ParsedFixPlanApproval | null = null
  let lastError: string | undefined

  while ((match = blockRe.exec(raw)) !== null) {
    present = true
    consumedEnd = blockRe.lastIndex
    try {
      const parsed = JSON.parse(match[1].trim()) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        lastError = 'reviewdock-fix-plan-approval block must be a JSON object'
        continue
      }
      const obj = parsed as Record<string, unknown>
      const attempt =
        typeof obj.attempt === 'number' && Number.isSafeInteger(obj.attempt) && obj.attempt >= 1 && obj.attempt <= 10
          ? obj.attempt
          : undefined
      if (attempt === undefined) {
        lastError = 'reviewdock-fix-plan-approval requires a positive integer attempt'
        continue
      }
      const rawDecision = normalizeFixPlanDecisionToken(obj.decision ?? obj.verdict ?? obj.status)
      if (!rawDecision) {
        lastError = 'reviewdock-fix-plan-approval requires decision: approved | revise | rejected'
        continue
      }
      const round =
        typeof obj.round === 'number' && Number.isSafeInteger(obj.round) && obj.round >= 1
          ? obj.round
          : undefined
      const reviewerSlotId =
        typeof obj.reviewerSlotId === 'string' && isValidReviewerSlotId(obj.reviewerSlotId.trim())
          ? obj.reviewerSlotId.trim()
          : (typeof obj.slotId === 'string' && isValidReviewerSlotId(obj.slotId.trim())
              ? obj.slotId.trim()
              : undefined)
      const summary = sanitizeLeadText(obj.summary ?? obj.rationale ?? obj.reason, 600)

      const rawItems = obj.items ?? obj.decisions
      if (rawItems !== undefined && !Array.isArray(rawItems)) {
        lastError = 'reviewdock-fix-plan-approval items must be an array'
        continue
      }
      const items: CrFixPlanApprovalItem[] = []
      let malformedItem = false
      if (Array.isArray(rawItems)) {
        const seen = new Set<string>()
        for (const row of rawItems) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) {
            malformedItem = true
            break
          }
          const rec = row as Record<string, unknown>
          const issueId = normalizeIssueId(rec.issueId ?? rec.id)
          const itemDecision = normalizeFixPlanDecisionToken(rec.decision ?? rec.verdict ?? rec.status)
          if (!issueId || !itemDecision) {
            malformedItem = true
            break
          }
          const note = sanitizeLeadText(rec.note ?? rec.reason ?? rec.feedback, 400)
          if (!seen.has(issueId)) {
            seen.add(issueId)
            items.push({ issueId, decision: itemDecision, ...(note ? { note } : {}) })
          }
        }
      }
      if (malformedItem) {
        lastError = 'Malformed item entry inside reviewdock-fix-plan-approval block'
        continue
      }

      // Item-level fail-closed consistency override:
      // any item rejected -> overall rejected; else any item revise -> overall revise.
      let effectiveDecision: CrFixPlanApprovalDecision = rawDecision
      if (items.some(i => i.decision === 'rejected')) {
        effectiveDecision = 'rejected'
      } else if (effectiveDecision === 'approved' && items.some(i => i.decision === 'revise')) {
        effectiveDecision = 'revise'
      }

      lastValid = {
        present: true,
        parsed: true,
        ...(round !== undefined ? { round } : {}),
        attempt,
        ...(reviewerSlotId ? { reviewerSlotId } : {}),
        decision: effectiveDecision,
        ...(summary ? { summary } : {}),
        items
      }
    } catch (err) {
      lastError = `Invalid JSON in reviewdock-fix-plan-approval block: ${String((err as Error)?.message || err)}`
    }
  }

  const tail = raw.slice(consumedEnd)
  if (/```reviewdock-fix-plan-approval\b/i.test(tail)) {
    return {
      present: true,
      parsed: false,
      items: [],
      error: 'Unclosed reviewdock-fix-plan-approval fenced JSON block'
    }
  }

  if (lastValid) return lastValid
  return {
    present,
    parsed: false,
    items: [],
    error: lastError || (present ? 'Malformed reviewdock-fix-plan-approval block' : 'Missing reviewdock-fix-plan-approval block')
  }
}

export function readFixPlanReport(filePath: string): ParsedFixPlan | null {
  try {
    const info = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (!info?.isFile() || info.size === 0) return null
    const raw = readTextPrefix(filePath, MAX_REPORT_PARSE_BYTES)
    return parseFixPlanMarkdown(raw)
  } catch {
    return null
  }
}

export function readFixPlanApprovalReport(filePath: string): ParsedFixPlanApproval | null {
  try {
    const info = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (!info?.isFile() || info.size === 0) return null
    const raw = readTextPrefix(filePath, MAX_REPORT_PARSE_BYTES)
    return parseFixPlanApprovalMarkdown(raw)
  } catch {
    return null
  }
}

export type FixPlanApprovalAggregateStatus = 'approved' | 'revise' | 'rejected' | 'unparsed' | 'pending'

export type FixPlanApprovalEvaluation = {
  status: FixPlanApprovalAggregateStatus
  attempt: number
  maxAttempts: number
  approvedSlots: ReviewerSlotId[]
  reviseSlots: ReviewerSlotId[]
  rejectedSlots: ReviewerSlotId[]
  missingSlots: ReviewerSlotId[]
  staleSlots: ReviewerSlotId[]
  unparsedSlots: ReviewerSlotId[]
  canRevise: boolean
  capReached: boolean
  error?: string
}

/**
 * Shared fail-closed multi-confirmer aggregation rule for pre-fix plan negotiation:
 * - Attempt replay protection: approval.attempt MUST match plan.attempt.
 * - Priority: rejected > unparsed > pending/stale > revise (rejected if attempt >= maxAttempts) > unanimous approved.
 */
export function evaluateFixPlanApprovals(input: {
  plan: ParsedFixPlan | null
  confirmers: readonly ReviewerSlotId[]
  approvalsBySlot: ReadonlyMap<ReviewerSlotId, ParsedFixPlanApproval | null>
  maxAttempts?: number
}): FixPlanApprovalEvaluation {
  const maxAttempts =
    typeof input.maxAttempts === 'number' && Number.isSafeInteger(input.maxAttempts) && input.maxAttempts >= 1
      ? input.maxAttempts
      : MAX_FIX_PLAN_ATTEMPTS
  const confirmers = Array.from(new Set(input.confirmers.filter(s => isValidReviewerSlotId(s))))
  const attempt = input.plan?.parsed && input.plan.attempt ? input.plan.attempt : 1

  const empty = (status: FixPlanApprovalAggregateStatus, error?: string): FixPlanApprovalEvaluation => ({
    status,
    attempt,
    maxAttempts,
    approvedSlots: [],
    reviseSlots: [],
    rejectedSlots: [],
    missingSlots: [...confirmers],
    staleSlots: [],
    unparsedSlots: [],
    canRevise: false,
    capReached: false,
    ...(error ? { error } : {})
  })

  if (confirmers.length === 0) {
    return empty('unparsed', 'No required fix-plan confirmers resolved')
  }
  if (!input.plan) {
    return empty('pending', 'Fix plan file has not been written yet')
  }
  if (!input.plan.parsed || !input.plan.attempt) {
    return empty('unparsed', input.plan.error || 'Malformed reviewdock-fix-plan header')
  }

  const approvedSlots: ReviewerSlotId[] = []
  const reviseSlots: ReviewerSlotId[] = []
  const rejectedSlots: ReviewerSlotId[] = []
  const missingSlots: ReviewerSlotId[] = []
  const staleSlots: ReviewerSlotId[] = []
  const unparsedSlots: ReviewerSlotId[] = []
  let firstError: string | undefined

  for (const slotId of confirmers) {
    const appr = input.approvalsBySlot.get(slotId) ?? null
    if (!appr) {
      missingSlots.push(slotId)
      continue
    }
    if (!appr.parsed || !appr.decision || !appr.attempt) {
      unparsedSlots.push(slotId)
      if (!firstError) firstError = appr.error || `Malformed fix-plan approval from ${slotId}`
      continue
    }
    if (appr.attempt !== input.plan.attempt) {
      staleSlots.push(slotId)
      if (!firstError) {
        firstError = `Stale fix-plan approval from ${slotId}: got attempt ${appr.attempt}, expected attempt ${input.plan.attempt}`
      }
      continue
    }
    if (appr.decision === 'rejected') {
      rejectedSlots.push(slotId)
    } else if (appr.decision === 'revise') {
      reviseSlots.push(slotId)
    } else {
      approvedSlots.push(slotId)
    }
  }

  if (rejectedSlots.length > 0) {
    return {
      status: 'rejected',
      attempt: input.plan.attempt,
      maxAttempts,
      approvedSlots,
      reviseSlots,
      rejectedSlots,
      missingSlots,
      staleSlots,
      unparsedSlots,
      canRevise: false,
      capReached: false,
      error: `Fix plan rejected by ${rejectedSlots.join(', ')}`
    }
  }
  if (unparsedSlots.length > 0) {
    return {
      status: 'unparsed',
      attempt: input.plan.attempt,
      maxAttempts,
      approvedSlots,
      reviseSlots,
      rejectedSlots,
      missingSlots,
      staleSlots,
      unparsedSlots,
      canRevise: false,
      capReached: false,
      error: firstError || `Unparsed fix-plan approval from ${unparsedSlots.join(', ')}`
    }
  }
  if (missingSlots.length > 0 || staleSlots.length > 0) {
    return {
      status: 'pending',
      attempt: input.plan.attempt,
      maxAttempts,
      approvedSlots,
      reviseSlots,
      rejectedSlots,
      missingSlots,
      staleSlots,
      unparsedSlots,
      canRevise: false,
      capReached: false,
      ...(firstError ? { error: firstError } : {})
    }
  }
  if (reviseSlots.length > 0) {
    const capReached = input.plan.attempt >= maxAttempts
    return {
      status: capReached ? 'rejected' : 'revise',
      attempt: input.plan.attempt,
      maxAttempts,
      approvedSlots,
      reviseSlots,
      rejectedSlots,
      missingSlots,
      staleSlots,
      unparsedSlots,
      canRevise: !capReached,
      capReached,
      error: capReached
        ? `Fix plan still requires revision from ${reviseSlots.join(', ')} after max ${maxAttempts} attempts`
        : `Fix plan revision requested by ${reviseSlots.join(', ')}`
    }
  }
  if (approvedSlots.length === confirmers.length) {
    return {
      status: 'approved',
      attempt: input.plan.attempt,
      maxAttempts,
      approvedSlots,
      reviseSlots,
      rejectedSlots,
      missingSlots,
      staleSlots,
      unparsedSlots,
      canRevise: false,
      capReached: false
    }
  }
  return {
    status: 'unparsed',
    attempt: input.plan.attempt,
    maxAttempts,
    approvedSlots,
    reviseSlots,
    rejectedSlots,
    missingSlots,
    staleSlots,
    unparsedSlots,
    canRevise: false,
    capReached: false,
    error: 'Incomplete fix-plan approval state'
  }
}

export function readRunDirBlockingCount(dir: string, workspacePath: string): number | undefined {
  let entries: string[]
  try {
    const st = fs.lstatSync(dir)
    if (!st.isDirectory()) return undefined
    entries = fs.readdirSync(dir)
  } catch {
    return undefined
  }
  const ledgerPath = path.join(dir, 'findings-ledger.json')
  try {
    const lst = fs.lstatSync(ledgerPath, { throwIfNoEntry: false })
    if (lst?.isFile() && lst.size > 0 && lst.size <= 8 * 1024 * 1024) {
      const parsedLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as { entries?: unknown[] }
      if (parsedLedger && Array.isArray(parsedLedger.entries) && parsedLedger.entries.length > 0) {
        return parsedLedger.entries.filter(
          (e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && isLedgerEntryOpenBlocker(e as Record<string, unknown>))
        ).length
      }
    }
  } catch {
    // Fall through to run-meta.json / report scan
  }
  const metaPath = path.join(dir, 'run-meta.json')
  try {
    const st = fs.lstatSync(metaPath, { throwIfNoEntry: false })
    if (st?.isFile() && st.size > 0) {
      const prev = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Run
      const fromMeta = countRunBlockingFindings({
        findingsLedger: prev.findingsLedger,
        dedupedFindings: prev.dedupedFindings,
        launched: prev.launched,
        workspacePath: prev.workspacePath || workspacePath
      })
      if (fromMeta !== undefined) return fromMeta
    }
  } catch {
    // Fall through to scanning *-review.md files directly
  }
  const reports = entries.filter(f => {
    const m = f.match(/^([a-z0-9_-]+)-review\.md$/i)
    return Boolean(m && isValidReviewerSlotId(m[1]))
  })
  if (reports.length === 0) return undefined
  let sumBlocking = 0
  let anyEvidence = false
  const collected: CrStructuredFinding[] = []
  for (const rf of reports) {
    const full = path.join(dir, rf)
    const st = fs.lstatSync(full, { throwIfNoEntry: false })
    if (!st?.isFile() || st.size === 0) continue
    const slotId = rf.replace(/-review\.md$/i, '')
    const raw = readTextPrefix(full, MAX_REPORT_PARSE_BYTES)
    const fin = parseReviewReportSummary(raw)
    if (fin.parsed) {
      sumBlocking += fin.blocking
      anyEvidence = true
    } else if (fin.verdict === 'blocked') {
      sumBlocking += 1
      anyEvidence = true
    }
    collected.push(...extractStructuredFindings(raw, slotId, workspacePath))
  }
  if (collected.length > 0) {
    return deduplicateFindings(collected).filter(f => f.severity === 'high' || f.severity === 'medium').length
  }
  return anyEvidence ? sumBlocking : undefined
}
