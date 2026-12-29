import * as fs from 'node:fs'
import * as path from 'node:path'
import { baseAgentOf, isValidReviewerSlotId, slotKeyOf } from '../config'
import {
  clusterStructuredFindings,
  extractStructuredFindings,
  normalizeIssueId
} from '../findings'
import type {
  CrFindingsLedger,
  CrStructuredFinding,
  FindingActor,
  FindingDisposition,
  FindingSeverity,
  FindingStateTransition,
  FindingValidity,
  FindingVerification,
  FixDecisionStatus,
  FixSummaryDisposition,
  LeadConfirmationDecision,
  LeadRejectionCategory,
  LedgerFindingEntry,
  LedgerObservation,
  LedgerVerificationVote,
  ParsedLeadConfirmation,
  ParsedVerificationItem,
  ProposerFixQueueEntry,
  ReportCrossReviewIssueResolution,
  ReportCrossReviewSummary,
  ReportVerificationSummary,
  ReviewerSlotId,
  ReviewVerdict,
  UserFindingDecisionAction
} from '../protocol'
import {
  atomicWriteFile,
  MAX_REPORT_PARSE_BYTES,
  readTextPrefix,
  resolveRegularFileInsideDir
} from './paths'
import {
  normalizeLeadRejectionCategory,
  parseFixSummaryMarkdown,
  parseReviewCrossReviewBlock,
  parseReviewVerificationBlock,
  readCoordinatorDecision,
  readLeadConfirmationReport,
  resolveLeadConfirmationFilePath
} from './report-parse'
import { readCoordinatorState, resolveCoordinatorLeadConfirmationPath } from './coordinator-state'
import type { Run } from './types'

export const FINDINGS_LEDGER_FILENAME = 'findings-ledger.json'
const MAX_LEDGER_BYTES = 8 * 1024 * 1024

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  high: 0,
  medium: 1,
  low: 2,
  info: 3
}

function cmpCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function isBlockingSeverity(severity: FindingSeverity): boolean {
  return severity === 'high' || severity === 'medium'
}

export function isEntryExcludedByLead(entry: Pick<
  LedgerFindingEntry,
  'leadDecision' | 'mergedInto' | 'validityActor' | 'dispositionActor'
>): boolean {
  return (
    (entry.leadDecision === 'rejected' || entry.leadDecision === 'merged' || Boolean(entry.mergedInto)) &&
    entry.validityActor !== 'user' &&
    entry.dispositionActor !== 'user'
  )
}

export function isUnreasonableRejectionCategory(category?: LeadRejectionCategory): boolean {
  return category === 'unreasonable-change' || category === 'over-engineering' || category === 'out-of-scope'
}

export function sortLedgerEntriesByPriority(entries: readonly LedgerFindingEntry[]): LedgerFindingEntry[] {
  const copy = entries.slice()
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
      const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
      if (sevDiff !== 0) return sevDiff
    }
    return parseIssueNumber(a.issueId) - parseIssueNumber(b.issueId) || cmpCodePoint(a.issueId, b.issueId)
  })
}

export function isLedgerEntryClosed(entry: Pick<
  LedgerFindingEntry,
  | 'validity'
  | 'validityActor'
  | 'withdrawnWithEvidence'
  | 'disposition'
  | 'dispositionActor'
  | 'verification'
  | 'leadDecision'
  | 'mergedInto'
>): boolean {
  if (isEntryExcludedByLead(entry)) return true
  if (entry.verification === 'passed') return true
  if (entry.disposition === 'accepted_risk' || entry.disposition === 'dismissed') return true
  if (entry.validity === 'rejected' && (entry.validityActor === 'user' || entry.withdrawnWithEvidence === true)) {
    return true
  }
  return false
}

export function isBlockingEntryResolved(entry: Pick<
  LedgerFindingEntry,
  | 'severity'
  | 'validity'
  | 'validityActor'
  | 'withdrawnWithEvidence'
  | 'disposition'
  | 'dispositionActor'
  | 'verification'
  | 'leadDecision'
  | 'mergedInto'
>): boolean {
  if (!isBlockingSeverity(entry.severity)) return true
  return isLedgerEntryClosed(entry)
}

export function isEntryAuthorRejectedOrDisputed(entry: Pick<
  LedgerFindingEntry,
  | 'severity'
  | 'validity'
  | 'validityActor'
  | 'withdrawnWithEvidence'
  | 'disposition'
  | 'dispositionActor'
  | 'verification'
  | 'leadDecision'
  | 'mergedInto'
>): boolean {
  if (!isBlockingSeverity(entry.severity)) return false
  if (isBlockingEntryResolved(entry)) return false
  if (entry.validity === 'disputed') return true
  if (entry.validity === 'rejected' && entry.validityActor !== 'user' && !entry.withdrawnWithEvidence) {
    return true
  }
  return false
}

export function isEntryEligibleForProposerFix(entry: Pick<
  LedgerFindingEntry,
  | 'severity'
  | 'validity'
  | 'validityActor'
  | 'withdrawnWithEvidence'
  | 'disposition'
  | 'dispositionActor'
  | 'verification'
  | 'leadDecision'
  | 'mergedInto'
>): boolean {
  if (!isBlockingSeverity(entry.severity)) return false
  if (isBlockingEntryResolved(entry)) return false
  if (isEntryAuthorRejectedOrDisputed(entry)) return false
  if (entry.disposition === 'deferred') return false
  if (entry.disposition === 'fixed' && entry.verification !== 'failed') return false
  return true
}

export type SlotSummaryBlockingInfo = {
  slotId: ReviewerSlotId
  high: number
  medium: number
  blocking: number
  verdict?: ReviewVerdict
}

/**
 * Compute the ordered proposer-owned sequential fix queue for a round:
 * - Includes ONLY actionable unresolved blocking findings (`High` / `Medium`, excluding resolved,
 *   user-rejected, accepted-risk, author-rejected/disputed, deferred, and already-fixed items).
 * - Assigns each eligible finding ONLY to its first proposing reviewer slot in `configuredSlots`
 *   order so shared/consensus findings are never fixed twice.
 * - Omits reviewer slots with 0 owned blocking findings.
 * - Supports legacy summary-only blocking reports (no `reviewdock-findings` block) without
 *   duplicating already-tracked or user-dismissed ledger entries.
 */
export function computeProposerFixQueue(
  ledger: Pick<CrFindingsLedger, 'entries' | 'round' | 'leadReviewer'> | null | undefined,
  configuredSlots: readonly ReviewerSlotId[],
  summaryBlockingBySlot?: readonly SlotSummaryBlockingInfo[],
  options?: { leadReviewer?: ReviewerSlotId }
): ProposerFixQueueEntry[] {
  const orderedSlots = Array.from(new Set(configuredSlots.filter(s => isValidReviewerSlotId(s))))
  const preferredLead = options?.leadReviewer ?? ledger?.leadReviewer
  const fallbackSlot: ReviewerSlotId | undefined =
    (preferredLead && orderedSlots.includes(preferredLead) ? preferredLead : undefined) ??
    orderedSlots[0]
  const grouped = new Map<
    ReviewerSlotId,
    { issueIds: string[]; highCount: number; mediumCount: number; extraBlocking: number }
  >()
  const ensureBucket = (slotId: ReviewerSlotId) => {
    let b = grouped.get(slotId)
    if (!b) {
      b = { issueIds: [], highCount: 0, mediumCount: 0, extraBlocking: 0 }
      grouped.set(slotId, b)
    }
    return b
  }

  const entries = ledger && Array.isArray(ledger.entries) ? sortLedgerEntriesByPriority(ledger.entries) : []
  const currentRound = ledger?.round
  const currentRoundTrackedBySlot = new Map<ReviewerSlotId, number>()

  for (const entry of entries) {
    if (currentRound !== undefined) {
      const obs = Array.isArray(entry.observations) ? entry.observations : []
      const perSlotObs = new Map<ReviewerSlotId, number>()
      for (const o of obs) {
        if (o.round === currentRound && isBlockingSeverity(o.severity)) {
          perSlotObs.set(o.slotId, (perSlotObs.get(o.slotId) ?? 0) + 1)
        }
      }
      if (
        obs.length === 0 &&
        entry.lastSeenRound === currentRound &&
        (isBlockingSeverity(entry.severity) ||
          (entry.originalSeverity !== undefined && isBlockingSeverity(entry.originalSeverity)) ||
          entry.leadDecision === 'downgraded' ||
          entry.leadDecision === 'upgraded' ||
          entry.leadDecision === 'merged' ||
          entry.leadDecision === 'rejected')
      ) {
        for (const s of entry.sources || []) {
          perSlotObs.set(s, Math.max(perSlotObs.get(s) ?? 0, 1))
        }
      }
      if (isBlockingSeverity(entry.severity) && Array.isArray(entry.verifications)) {
        for (const v of entry.verifications) {
          if (
            v.round === currentRound &&
            (v.result === 'not_fixed' || v.result === 'regressed' || v.result === 'upheld')
          ) {
            perSlotObs.set(v.slotId, Math.max(perSlotObs.get(v.slotId) ?? 0, 1))
          }
        }
      }
      for (const [s, count] of perSlotObs.entries()) {
        currentRoundTrackedBySlot.set(s, (currentRoundTrackedBySlot.get(s) ?? 0) + count)
      }
    }
    if (!isEntryEligibleForProposerFix(entry)) continue
    const srcs = Array.isArray(entry.sources) ? entry.sources.filter(s => isValidReviewerSlotId(s)) : []
    const ownerSlot =
      (srcs.length > 0 ? orderedSlots.find(slot => srcs.includes(slot)) : undefined) ??
      fallbackSlot ??
      srcs[0]
    if (!ownerSlot) continue
    const bucket = ensureBucket(ownerSlot)
    if (!bucket.issueIds.includes(entry.issueId)) {
      bucket.issueIds.push(entry.issueId)
      if (entry.severity === 'high') bucket.highCount++
      else if (entry.severity === 'medium') bucket.mediumCount++
    }
  }

  if (Array.isArray(summaryBlockingBySlot)) {
    for (const info of summaryBlockingBySlot) {
      if (!isValidReviewerSlotId(info.slotId)) continue
      const declaredBlocking = Math.max(0, Math.trunc(info.blocking || 0), info.verdict === 'blocked' ? 1 : 0)
      if (declaredBlocking <= 0) continue
      const tracked = currentRoundTrackedBySlot.get(info.slotId) ?? 0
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
  }

  const slotRank = new Map<ReviewerSlotId, number>()
  orderedSlots.forEach((s, idx) => slotRank.set(s, idx))
  const finalSlots = Array.from(grouped.keys()).sort((a, b) => {
    const ra = slotRank.get(a)
    const rb = slotRank.get(b)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return cmpCodePoint(a, b)
  })

  return finalSlots
    .map((slotId): ProposerFixQueueEntry | null => {
      const b = grouped.get(slotId)!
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
    })
    .filter((x): x is ProposerFixQueueEntry => x !== null)
}

export function isEntryConfirmedValid(entry: Pick<
  LedgerFindingEntry,
  'validity' | 'disposition' | 'verification'
>): boolean {
  if (entry.validity === 'rejected') return false
  if (entry.validity === 'confirmed') return true
  if (
    entry.disposition === 'to_fix' ||
    entry.disposition === 'fixed' ||
    entry.disposition === 'deferred' ||
    entry.disposition === 'accepted_risk'
  ) {
    return true
  }
  if (entry.verification === 'passed' || entry.verification === 'failed') return true
  return false
}

export function computeLedgerVerificationProgress(
  ledger: Pick<CrFindingsLedger, 'entries'> | undefined
): { verified: number; total: number } | null {
  if (!ledger || !Array.isArray(ledger.entries)) return null
  const tracked = ledger.entries.filter(e => isBlockingSeverity(e.severity) && e.requiresVerification === true)
  if (tracked.length === 0) return null
  const verified = tracked.filter(
    e => e.verification === 'passed' || (e.validity === 'rejected' && e.withdrawnWithEvidence === true)
  ).length
  return { verified, total: tracked.length }
}

export type ReviewerContributionStat = {
  slotId: ReviewerSlotId
  reported: number
  uniqueConfirmed: number
}

export function computeReviewerContributions(
  ledger: Pick<CrFindingsLedger, 'entries'> | undefined,
  slots: readonly ReviewerSlotId[]
): ReviewerContributionStat[] {
  if (!ledger || !Array.isArray(ledger.entries) || ledger.entries.length === 0) return []
  const orderedSlots = Array.from(new Set(slots.filter(Boolean)))
  if (orderedSlots.length === 0) return []
  return orderedSlots.map((slotId) => {
    let reported = 0
    let uniqueConfirmed = 0
    for (const entry of ledger.entries) {
      if ((entry.leadDecision === 'merged' || Boolean(entry.mergedInto)) && entry.validityActor !== 'user' && entry.dispositionActor !== 'user') continue
      const srcs = Array.isArray(entry.sources) ? entry.sources : []
      if (!srcs.includes(slotId)) continue
      reported++
      if (srcs.length === 1 && srcs[0] === slotId && isEntryConfirmedValid(entry)) {
        uniqueConfirmed++
      }
    }
    return { slotId, reported, uniqueConfirmed }
  })
}

export function formatIssueId(num: number): string {
  const n = Math.max(1, Math.trunc(num))
  return `RD-${String(n).padStart(3, '0')}`
}

function parseIssueNumber(issueId: string): number {
  const m = issueId.match(/(\d+)$/)
  return m ? Number(m[1]) : 0
}

function sanitizeShortText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.replace(/[\r\n\t]+/g, ' ').trim()
  return clean ? clean.slice(0, maxLen) : undefined
}

function isValidValidity(v: unknown): v is FindingValidity {
  return v === 'pending' || v === 'confirmed' || v === 'rejected' || v === 'disputed'
}

function isValidDisposition(v: unknown): v is FindingDisposition {
  return v === 'none' || v === 'to_fix' || v === 'fixed' || v === 'deferred' || v === 'accepted_risk' || v === 'dismissed'
}

function isValidVerification(v: unknown): v is FindingVerification {
  return v === 'unverified' || v === 'passed' || v === 'failed'
}

function normalizeLedgerEntry(raw: unknown): LedgerFindingEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const issueId = normalizeIssueId(rec.issueId)
  const severity =
    rec.severity === 'high' || rec.severity === 'medium' || rec.severity === 'low' || rec.severity === 'info'
      ? rec.severity
      : null
  const title = sanitizeShortText(rec.title, 180)
  if (!issueId || !severity || !title) return null

  const file = typeof rec.file === 'string' && rec.file.trim() ? rec.file.trim().slice(0, 260) : undefined
  const line = typeof rec.line === 'number' && Number.isSafeInteger(rec.line) && rec.line >= 0 ? rec.line : undefined
  const isDirectory = typeof rec.isDirectory === 'boolean' ? rec.isDirectory : undefined
  const detail = sanitizeShortText(rec.detail, 260)
  const evidence = sanitizeShortText(rec.evidence, 400)
  const firstSeenRound =
    typeof rec.firstSeenRound === 'number' && Number.isSafeInteger(rec.firstSeenRound) && rec.firstSeenRound >= 1
      ? rec.firstSeenRound
      : 1
  const lastSeenRound =
    typeof rec.lastSeenRound === 'number' && Number.isSafeInteger(rec.lastSeenRound) && rec.lastSeenRound >= firstSeenRound
      ? rec.lastSeenRound
      : firstSeenRound
  const sources = Array.isArray(rec.sources)
    ? Array.from(new Set(rec.sources.filter((s): s is ReviewerSlotId => typeof s === 'string' && isValidReviewerSlotId(s))))
    : []
  const observations: LedgerObservation[] = Array.isArray(rec.observations)
    ? rec.observations
        .map((o): LedgerObservation | null => {
          if (!o || typeof o !== 'object' || Array.isArray(o)) return null
          const or = o as Record<string, unknown>
          const slotId = typeof or.slotId === 'string' && isValidReviewerSlotId(or.slotId) ? or.slotId : null
          const oSev =
            or.severity === 'high' || or.severity === 'medium' || or.severity === 'low' || or.severity === 'info'
              ? or.severity
              : null
          const oTitle = sanitizeShortText(or.title, 180)
          if (!slotId || !oSev || !oTitle) return null
          const oFile = typeof or.file === 'string' && or.file.trim() ? or.file.trim().slice(0, 260) : undefined
          const oLine = typeof or.line === 'number' && Number.isSafeInteger(or.line) && or.line >= 0 ? or.line : undefined
          const oIsDir = typeof or.isDirectory === 'boolean' ? or.isDirectory : undefined
          const oDetail = sanitizeShortText(or.detail, 260)
          const oEv = sanitizeShortText(or.evidence, 400)
          const oRound =
            typeof or.round === 'number' && Number.isSafeInteger(or.round) && or.round >= 1 ? or.round : firstSeenRound
          return {
            slotId,
            severity: oSev,
            ...(oFile ? { file: oFile } : {}),
            ...(oLine !== undefined ? { line: oLine } : {}),
            ...(oIsDir !== undefined ? { isDirectory: oIsDir } : {}),
            title: oTitle,
            ...(oDetail ? { detail: oDetail } : {}),
            ...(oEv ? { evidence: oEv } : {}),
            round: oRound
          }
        })
        .filter((x): x is LedgerObservation => x !== null)
    : []

  const verifications: LedgerVerificationVote[] = Array.isArray(rec.verifications)
    ? rec.verifications
        .map((v): LedgerVerificationVote | null => {
          if (!v || typeof v !== 'object' || Array.isArray(v)) return null
          const vr = v as Record<string, unknown>
          const slotId = typeof vr.slotId === 'string' && isValidReviewerSlotId(vr.slotId) ? vr.slotId : null
          const result =
            vr.result === 'fixed' ||
            vr.result === 'not_fixed' ||
            vr.result === 'regressed' ||
            vr.result === 'upheld' ||
            vr.result === 'withdrawn'
              ? vr.result
              : null
          const round = typeof vr.round === 'number' && Number.isSafeInteger(vr.round) && vr.round >= 1 ? vr.round : null
          const at = typeof vr.at === 'string' && vr.at.trim() ? vr.at.trim() : ''
          if (!slotId || !result || !round || !at) return null
          const note = sanitizeShortText(vr.note, 400)
          const vEv = sanitizeShortText(vr.evidence, 500)
          return {
            slotId,
            round,
            result,
            ...(note ? { note } : {}),
            ...(vEv ? { evidence: vEv } : {}),
            at
          }
        })
        .filter((x): x is LedgerVerificationVote => x !== null)
    : []

  const history: FindingStateTransition[] = Array.isArray(rec.history)
    ? rec.history
        .map((h): FindingStateTransition | null => {
          if (!h || typeof h !== 'object' || Array.isArray(h)) return null
          const hr = h as Record<string, unknown>
          const field =
            hr.field === 'validity' || hr.field === 'disposition' || hr.field === 'verification' ? hr.field : null
          const from = typeof hr.from === 'string' ? hr.from : null
          const to = typeof hr.to === 'string' ? hr.to : null
          const actor = typeof hr.actor === 'string' && hr.actor.trim() ? (hr.actor.trim() as FindingActor) : null
          const at = typeof hr.at === 'string' && hr.at.trim() ? hr.at.trim() : null
          if (!field || from === null || to === null || !actor || !at) return null
          const reason = sanitizeShortText(hr.reason, 400)
          const counterEvidence = sanitizeShortText(hr.counterEvidence, 500)
          return {
            field,
            from,
            to,
            actor,
            ...(reason ? { reason } : {}),
            ...(counterEvidence ? { counterEvidence } : {}),
            at
          }
        })
        .filter((x): x is FindingStateTransition => x !== null)
    : []

  const effectiveEvidence = evidence ?? observations.find(o => Boolean(o.evidence))?.evidence
  const missingEvidence = isBlockingSeverity(severity) ? !effectiveEvidence : undefined

  return {
    issueId,
    severity,
    ...(file ? { file } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(isDirectory !== undefined ? { isDirectory } : {}),
    title,
    ...(detail ? { detail } : {}),
    ...(effectiveEvidence ? { evidence: effectiveEvidence } : {}),
    ...(missingEvidence ? { missingEvidence: true } : {}),
    firstSeenRound,
    lastSeenRound,
    sources: sources.length > 0 ? sources : Array.from(new Set(observations.map(o => o.slotId))),
    observations,
    validity: isValidValidity(rec.validity) ? rec.validity : 'pending',
    ...(typeof rec.validityActor === 'string' && rec.validityActor.trim()
      ? { validityActor: rec.validityActor.trim() as FindingActor }
      : {}),
    ...(sanitizeShortText(rec.validityReason, 400) ? { validityReason: sanitizeShortText(rec.validityReason, 400) } : {}),
    ...(sanitizeShortText(rec.counterEvidence, 500)
      ? { counterEvidence: sanitizeShortText(rec.counterEvidence, 500) }
      : {}),
    ...(typeof rec.validityUpdatedAt === 'string' && rec.validityUpdatedAt.trim()
      ? { validityUpdatedAt: rec.validityUpdatedAt.trim() }
      : {}),
    ...(rec.withdrawnWithEvidence === true ? { withdrawnWithEvidence: true } : {}),
    disposition: isValidDisposition(rec.disposition) ? rec.disposition : 'none',
    ...(typeof rec.dispositionActor === 'string' && rec.dispositionActor.trim()
      ? { dispositionActor: rec.dispositionActor.trim() as FindingActor }
      : {}),
    ...(sanitizeShortText(rec.dispositionReason, 400)
      ? { dispositionReason: sanitizeShortText(rec.dispositionReason, 400) }
      : {}),
    ...(typeof rec.dispositionUpdatedAt === 'string' && rec.dispositionUpdatedAt.trim()
      ? { dispositionUpdatedAt: rec.dispositionUpdatedAt.trim() }
      : {}),
    verification: isValidVerification(rec.verification) ? rec.verification : 'unverified',
    ...(typeof rec.verificationActor === 'string' && rec.verificationActor.trim()
      ? { verificationActor: rec.verificationActor.trim() as FindingActor }
      : {}),
    ...(sanitizeShortText(rec.verificationReason, 400)
      ? { verificationReason: sanitizeShortText(rec.verificationReason, 400) }
      : {}),
    ...(typeof rec.verificationUpdatedAt === 'string' && rec.verificationUpdatedAt.trim()
      ? { verificationUpdatedAt: rec.verificationUpdatedAt.trim() }
      : {}),
    ...(verifications.length > 0 ? { verifications } : {}),
    ...(rec.requiresVerification === true ? { requiresVerification: true } : {}),
    ...(rec.originalSeverity === 'high' || rec.originalSeverity === 'medium' || rec.originalSeverity === 'low' || rec.originalSeverity === 'info'
      ? { originalSeverity: rec.originalSeverity as FindingSeverity }
      : {}),
    ...(rec.leadDecision === 'confirmed' ||
      rec.leadDecision === 'upgraded' ||
      rec.leadDecision === 'downgraded' ||
      rec.leadDecision === 'merged' ||
      rec.leadDecision === 'rejected'
      ? { leadDecision: rec.leadDecision as LeadConfirmationDecision }
      : {}),
    ...(rec.leadSeverity === 'high' || rec.leadSeverity === 'medium' || rec.leadSeverity === 'low' || rec.leadSeverity === 'info'
      ? { leadSeverity: rec.leadSeverity as FindingSeverity }
      : {}),
    ...(typeof rec.leadRank === 'number' && Number.isSafeInteger(rec.leadRank) && rec.leadRank >= 1
      ? { leadRank: rec.leadRank }
      : {}),
    ...(normalizeIssueId(rec.mergedInto) ? { mergedInto: normalizeIssueId(rec.mergedInto)! } : {}),
    ...(Array.isArray(rec.mergedFrom)
      ? (() => {
          const mf = Array.from(
            new Set(rec.mergedFrom.map(id => normalizeIssueId(id)).filter((id): id is string => Boolean(id)))
          )
          return mf.length > 0 ? { mergedFrom: mf } : {}
        })()
      : {}),
    ...(normalizeLeadRejectionCategory(rec.leadRejectionCategory)
      ? { leadRejectionCategory: normalizeLeadRejectionCategory(rec.leadRejectionCategory)! }
      : {}),
    ...(sanitizeShortText(rec.leadRevisedSummary, 400)
      ? { leadRevisedSummary: sanitizeShortText(rec.leadRevisedSummary, 400) }
      : {}),
    ...(sanitizeShortText(rec.leadRecommendedFix, 500)
      ? { leadRecommendedFix: sanitizeShortText(rec.leadRecommendedFix, 500) }
      : {}),
    ...(sanitizeShortText(rec.leadReason, 400) ? { leadReason: sanitizeShortText(rec.leadReason, 400) } : {}),
    ...(typeof rec.leadSlotId === 'string' && isValidReviewerSlotId(rec.leadSlotId)
      ? { leadSlotId: rec.leadSlotId }
      : {}),
    ...(typeof rec.leadUpdatedAt === 'string' && rec.leadUpdatedAt.trim()
      ? { leadUpdatedAt: rec.leadUpdatedAt.trim() }
      : {}),
    history
  }
}

export function readFindingsLedgerFromFile(filePath: string, rootDir: string): CrFindingsLedger | null {
  try {
    const fileInfo = resolveRegularFileInsideDir(rootDir, filePath)
    if (!fileInfo || fileInfo.size === 0 || fileInfo.size > MAX_LEDGER_BYTES) return null
    const parsed = JSON.parse(fs.readFileSync(fileInfo.path, 'utf8')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    if (parsed.schemaVersion !== 1) return null
    const runId = typeof parsed.runId === 'string' && parsed.runId.trim() ? parsed.runId.trim() : null
    const round =
      typeof parsed.round === 'number' && Number.isSafeInteger(parsed.round) && parsed.round >= 1 ? parsed.round : null
    const updatedAt = typeof parsed.updatedAt === 'string' && parsed.updatedAt.trim() ? parsed.updatedAt.trim() : null
    if (!runId || !round || !updatedAt || !Array.isArray(parsed.entries)) return null
    const entries = parsed.entries
      .map(e => normalizeLedgerEntry(e))
      .filter((e): e is LedgerFindingEntry => e !== null)
    const missingVerificationSlots = Array.isArray(parsed.missingVerificationSlots)
      ? Array.from(
          new Set(parsed.missingVerificationSlots.filter((s): s is ReviewerSlotId => typeof s === 'string' && isValidReviewerSlotId(s)))
        )
      : undefined
    const missingVerificationIssueIds = Array.isArray(parsed.missingVerificationIssueIds)
      ? Array.from(
          new Set(
            parsed.missingVerificationIssueIds
              .map(id => normalizeIssueId(id))
              .filter((id): id is string => Boolean(id))
          )
        )
      : undefined
    const previousRunId =
      typeof parsed.previousRunId === 'string' && parsed.previousRunId.trim() ? parsed.previousRunId.trim() : undefined
    const proposerFixQueue: ProposerFixQueueEntry[] | undefined = Array.isArray(parsed.proposerFixQueue)
      ? parsed.proposerFixQueue
          .map((q): ProposerFixQueueEntry | null => {
            if (!q || typeof q !== 'object' || Array.isArray(q)) return null
            const qr = q as Record<string, unknown>
            const slotId = typeof qr.slotId === 'string' && isValidReviewerSlotId(qr.slotId) ? qr.slotId : null
            if (!slotId) return null
            const issueIds = Array.isArray(qr.issueIds)
              ? Array.from(new Set(qr.issueIds.map(id => normalizeIssueId(id)).filter((id): id is string => Boolean(id))))
              : []
            const highCount = typeof qr.highCount === 'number' && Number.isSafeInteger(qr.highCount) && qr.highCount >= 0 ? qr.highCount : 0
            const mediumCount = typeof qr.mediumCount === 'number' && Number.isSafeInteger(qr.mediumCount) && qr.mediumCount >= 0 ? qr.mediumCount : 0
            const findingCount =
              typeof qr.findingCount === 'number' && Number.isSafeInteger(qr.findingCount) && qr.findingCount >= issueIds.length
                ? qr.findingCount
                : issueIds.length
            if (findingCount <= 0) return null
            return {
              slotId,
              agent: baseAgentOf(slotId),
              issueIds,
              findingCount,
              highCount,
              mediumCount
            }
          })
          .filter((q): q is ProposerFixQueueEntry => q !== null)
      : undefined
    const leadReviewer =
      typeof parsed.leadReviewer === 'string' && isValidReviewerSlotId(parsed.leadReviewer)
        ? parsed.leadReviewer
        : undefined
    const leadConfirmationStatus =
      parsed.leadConfirmationStatus === 'pending' ||
      parsed.leadConfirmationStatus === 'confirmed' ||
      parsed.leadConfirmationStatus === 'unparsed' ||
      parsed.leadConfirmationStatus === 'skipped'
        ? parsed.leadConfirmationStatus
        : undefined
    const leadConfirmationSummary = sanitizeShortText(parsed.leadConfirmationSummary, 600)
    const leadPriorityOrder = Array.isArray(parsed.leadPriorityOrder)
      ? Array.from(
          new Set(parsed.leadPriorityOrder.map(id => normalizeIssueId(id)).filter((id): id is string => Boolean(id)))
        )
      : undefined
    const leadMergedCount =
      typeof parsed.leadMergedCount === 'number' && Number.isSafeInteger(parsed.leadMergedCount) && parsed.leadMergedCount >= 0
        ? parsed.leadMergedCount
        : undefined
    const leadUpgradedCount =
      typeof parsed.leadUpgradedCount === 'number' && Number.isSafeInteger(parsed.leadUpgradedCount) && parsed.leadUpgradedCount >= 0
        ? parsed.leadUpgradedCount
        : undefined
    const leadPrunedUnreasonableCount =
      typeof parsed.leadPrunedUnreasonableCount === 'number' && Number.isSafeInteger(parsed.leadPrunedUnreasonableCount) && parsed.leadPrunedUnreasonableCount >= 0
        ? parsed.leadPrunedUnreasonableCount
        : undefined
    const leadValidationError = sanitizeShortText(parsed.leadValidationError, 400)
    return {
      schemaVersion: 1,
      runId,
      round,
      ...(previousRunId ? { previousRunId } : {}),
      updatedAt,
      ...(leadReviewer ? { leadReviewer } : {}),
      ...(leadConfirmationStatus ? { leadConfirmationStatus } : {}),
      ...(leadConfirmationSummary ? { leadConfirmationSummary } : {}),
      ...(leadPriorityOrder && leadPriorityOrder.length > 0 ? { leadPriorityOrder } : {}),
      ...(leadMergedCount ? { leadMergedCount } : {}),
      ...(leadUpgradedCount ? { leadUpgradedCount } : {}),
      ...(leadPrunedUnreasonableCount ? { leadPrunedUnreasonableCount } : {}),
      ...(leadValidationError ? { leadValidationError } : {}),
      ...(missingVerificationSlots && missingVerificationSlots.length > 0 ? { missingVerificationSlots } : {}),
      ...(missingVerificationIssueIds && missingVerificationIssueIds.length > 0 ? { missingVerificationIssueIds } : {}),
      ...(proposerFixQueue && proposerFixQueue.length > 0 ? { proposerFixQueue } : {}),
      entries
    }
  } catch {
    return null
  }
}

export function readFindingsLedger(dir: string): CrFindingsLedger | null {
  return readFindingsLedgerFromFile(path.join(dir, FINDINGS_LEDGER_FILENAME), dir)
}

export function writeFindingsLedger(dir: string, ledger: CrFindingsLedger): CrFindingsLedger {
  const filePath = path.join(dir, FINDINGS_LEDGER_FILENAME)
  atomicWriteFile(filePath, JSON.stringify(ledger, null, 2) + '\n')
  return ledger
}

function recordTransition(
  entry: LedgerFindingEntry,
  field: 'validity' | 'disposition' | 'verification',
  from: string,
  to: string,
  actor: FindingActor,
  at: string,
  reason?: string,
  counterEvidence?: string
): void {
  if (from === to) return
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

function setValidity(
  entry: LedgerFindingEntry,
  next: FindingValidity,
  actor: FindingActor,
  at: string,
  reason?: string,
  counterEvidence?: string
): void {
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

function setDisposition(
  entry: LedgerFindingEntry,
  next: FindingDisposition,
  actor: FindingActor,
  at: string,
  reason?: string
): void {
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

function setVerification(
  entry: LedgerFindingEntry,
  next: FindingVerification,
  actor: FindingActor,
  at: string,
  reason?: string
): void {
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

function toObservation(finding: CrStructuredFinding, round: number): LedgerObservation {
  const slotId = finding.sources[0] || 'codex'
  return {
    slotId,
    severity: finding.severity,
    ...(finding.file ? { file: finding.file } : {}),
    ...(finding.line !== undefined ? { line: finding.line } : {}),
    ...(finding.isDirectory !== undefined ? { isDirectory: finding.isDirectory } : {}),
    title: finding.title,
    ...(finding.detail ? { detail: finding.detail } : {}),
    ...(finding.evidence ? { evidence: finding.evidence } : {}),
    round
  }
}

function observationKey(o: LedgerObservation): string {
  return `${o.round}|${o.slotId}|${o.severity}|${o.file || ''}|${o.line ?? ''}|${o.title}`
}

function appendObservationIfNew(entry: LedgerFindingEntry, obs: LedgerObservation): void {
  const key = observationKey(obs)
  if (!entry.observations.some(existing => observationKey(existing) === key)) {
    entry.observations.push(obs)
  }
  if (!entry.sources.includes(obs.slotId)) {
    entry.sources.push(obs.slotId)
  }
  if (SEVERITY_RANK[obs.severity] < SEVERITY_RANK[entry.severity]) {
    entry.severity = obs.severity
  }
  if (!entry.file && obs.file) {
    entry.file = obs.file
    if (obs.isDirectory !== undefined) entry.isDirectory = obs.isDirectory
  }
  if (obs.line !== undefined && (entry.line === undefined || (entry.line === 0 && obs.line > 0))) {
    entry.line = obs.line
  }
  if (!entry.detail && obs.detail) entry.detail = obs.detail
  if (!entry.evidence && obs.evidence) entry.evidence = obs.evidence
  if (obs.round > entry.lastSeenRound) entry.lastSeenRound = obs.round
  if (isBlockingSeverity(entry.severity)) {
    if (entry.evidence) delete entry.missingEvidence
    else entry.missingEvidence = true
  } else {
    delete entry.missingEvidence
  }
}

export type ReconcileLedgerReportInput = {
  slotId: ReviewerSlotId
  parsed: boolean
  findings: CrStructuredFinding[]
  verification?: ReportVerificationSummary
  crossReview?: ReportCrossReviewSummary
}

export type ReconcileLedgerFixInput = {
  actor: FindingActor
  status: FixDecisionStatus
  dispositions: FixSummaryDisposition[]
}

export type BuildOrReconcileLedgerInput = {
  runId: string
  round: number
  previousRunId?: string
  previousLedger?: CrFindingsLedger | null
  existingLedger?: CrFindingsLedger | null
  reports: ReconcileLedgerReportInput[]
  fixes?: ReconcileLedgerFixInput[]
  leadReviewer?: ReviewerSlotId
  leadConfirmationRequired?: boolean
  leadConfirmation?: ParsedLeadConfirmation | null
  expectedSlots?: readonly ReviewerSlotId[]
  summaryBlockingBySlot?: readonly SlotSummaryBlockingInfo[]
  allReportsReady?: boolean
  isArchitectureMode?: boolean
  /** True when fixes are enabled (including writable Architecture Mode); false on read-only runs/continuations. */
  fixEnabled?: boolean
  /** True when continuing a read-only run in-place (preserves RD-NNN IDs & user decisions without requiring verification blocks). */
  preservePreviousIdsOnly?: boolean
  nowIso?: string
}

export function buildOrReconcileFindingsLedger(input: BuildOrReconcileLedgerInput): CrFindingsLedger {
  const nowIso = input.nowIso ?? new Date().toISOString()
  const entriesById = new Map<string, LedgerFindingEntry>()
  const inheritedIds = new Set<string>()
  const existingEntriesById = new Map<string, LedgerFindingEntry>()

  if (input.existingLedger && Array.isArray(input.existingLedger.entries)) {
    for (const e of input.existingLedger.entries) {
      existingEntriesById.set(e.issueId, structuredClone(e))
    }
  }

  let maxNum = 0
  const trackNum = (id: string) => {
    const n = parseIssueNumber(id)
    if (n > maxNum) maxNum = n
  }

  // 1. Seed entries:
  //    - Round 2+ with previousLedger: inherit all previous entries with stable issueIds,
  //      and mark unresolved previous blocking entries as requiring verification in this round.
  //    - Round 1 (no previousLedger): if an existingLedger already exists for this run, preserve
  //      its issueIds & user decisions so prepare-triage.mjs / user clicks / reconcile never race.
  const allowInheritPrevious = Boolean(
    input.previousLedger &&
    Array.isArray(input.previousLedger.entries) &&
    (!input.isArchitectureMode || input.fixEnabled === true || input.preservePreviousIdsOnly === true)
  )
  const requirePriorVerification =
    input.preservePreviousIdsOnly === true
      ? false
      : input.fixEnabled !== undefined
        ? Boolean(input.fixEnabled)
        : !input.isArchitectureMode

  if (allowInheritPrevious && input.previousLedger && Array.isArray(input.previousLedger.entries)) {
    for (const prev of input.previousLedger.entries) {
      const cloned = structuredClone(prev)
      inheritedIds.add(cloned.issueId)
      trackNum(cloned.issueId)
      const needsVer = requirePriorVerification && isBlockingSeverity(cloned.severity) && !isBlockingEntryResolved(cloned)
      if (needsVer) {
        cloned.requiresVerification = true
        // Reset verification status to unverified for the new verification round unless user already resolved it.
        if (cloned.verification === 'failed') {
          cloned.verification = 'unverified'
        }
      } else {
        delete cloned.requiresVerification
      }
      entriesById.set(cloned.issueId, cloned)
    }
    // Preserve any existing current-round entries (e.g. already-assigned R2 regression IDs or user edits)
    for (const [id, existing] of existingEntriesById.entries()) {
      trackNum(id)
      const base = entriesById.get(id)
      if (!base) {
        entriesById.set(id, structuredClone(existing))
      } else {
        // Merge user decisions and history from existing current-round ledger
        if (existing.validityActor === 'user') {
          base.validity = existing.validity
          base.validityActor = 'user'
          base.validityReason = existing.validityReason
          base.validityUpdatedAt = existing.validityUpdatedAt
          if (existing.counterEvidence) base.counterEvidence = existing.counterEvidence
          if (!existing.withdrawnWithEvidence) delete base.withdrawnWithEvidence
        }
        if (existing.dispositionActor === 'user') {
          base.disposition = existing.disposition
          base.dispositionActor = 'user'
          base.dispositionReason = existing.dispositionReason
          base.dispositionUpdatedAt = existing.dispositionUpdatedAt
        }
        if (existing.history.length > base.history.length) {
          base.history = structuredClone(existing.history)
        }
        if (existing.verifications && existing.verifications.length > 0) {
          base.verifications = structuredClone(existing.verifications)
        }
      }
    }
  } else if (existingEntriesById.size > 0) {
    for (const [id, existing] of existingEntriesById.entries()) {
      trackNum(id)
      entriesById.set(id, structuredClone(existing))
    }
  }

  // 2. Collect findings from current-round reports.
  //    - If a finding explicitly carries an issueId that exists in entriesById, attach observation directly.
  //    - Otherwise cluster unmapped findings deterministically:
  //      - In Round 1 with NO existing entries: assign RD-001, RD-002... in canonical order.
  //      - In Round 1 with existing entries: attach observations to matching existing entries (by observationKey
  //        or first-round cluster match) and append any truly new ones with fresh IDs without mutating existing IDs!
  //      - In Round 2+ (with previousLedger): NEVER fuzzy-match back onto inherited entries; cluster new R2
  //        regressions among themselves and append with non-colliding IDs (or match already-created R2 regression entries).
  const unmappedFindings: CrStructuredFinding[] = []
  for (const rep of input.reports) {
    for (const f of rep.findings) {
      if (f.issueId && entriesById.has(f.issueId)) {
        appendObservationIfNew(entriesById.get(f.issueId)!, toObservation(f, input.round))
      } else {
        unmappedFindings.push(f)
      }
    }
  }

  if (unmappedFindings.length > 0) {
    const clusters = clusterStructuredFindings(unmappedFindings)
    const canMatchExistingByObs = (entry: LedgerFindingEntry, obsList: LedgerObservation[]): boolean => {
      if (inheritedIds.has(entry.issueId)) return false
      const entryObsKeys = new Set(entry.observations.map(observationKey))
      return obsList.some(o => entryObsKeys.has(observationKey(o)))
    }
    const existingNonInherited = Array.from(entriesById.values()).filter(e => !inheritedIds.has(e.issueId))

    for (const cluster of clusters) {
      const obsList = cluster.observations.map(f => toObservation(f, input.round))
      // Check if an existing entry from THIS same round already holds one of these exact observations
      const matchedSameRound = existingNonInherited.find(e => canMatchExistingByObs(e, obsList))
      if (matchedSameRound) {
        for (const obs of obsList) appendObservationIfNew(matchedSameRound, obs)
        continue
      }

      maxNum++
      const issueId = formatIssueId(maxNum)
      const rep = cluster.representative
      const evidence = rep.evidence ?? obsList.find(o => Boolean(o.evidence))?.evidence
      const blocking = isBlockingSeverity(rep.severity)
      const entry: LedgerFindingEntry = {
        issueId,
        severity: rep.severity,
        ...(rep.file ? { file: rep.file } : {}),
        ...(rep.line !== undefined ? { line: rep.line } : {}),
        ...(rep.isDirectory !== undefined ? { isDirectory: rep.isDirectory } : {}),
        title: rep.title,
        ...(rep.detail ? { detail: rep.detail } : {}),
        ...(evidence ? { evidence } : {}),
        ...(blocking && !evidence ? { missingEvidence: true } : {}),
        firstSeenRound: input.round,
        lastSeenRound: input.round,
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

  // 2.5. Apply Lead Reviewer final confirmation decisions (strictly preserving user overrides).
  const activeLeadSlot: ReviewerSlotId | undefined =
    input.leadReviewer && isValidReviewerSlotId(input.leadReviewer)
      ? input.leadReviewer
      : (input.leadConfirmation?.leadSlotId && isValidReviewerSlotId(input.leadConfirmation.leadSlotId)
          ? input.leadConfirmation.leadSlotId
          : undefined)
  let leadConfirmationStatus: CrFindingsLedger['leadConfirmationStatus']
  let leadConfirmationSummary: string | undefined
  let leadPriorityOrder: string[] | undefined
  let leadMergedCount: number | undefined
  let leadUpgradedCount: number | undefined
  let leadPrunedUnreasonableCount: number | undefined
  let leadValidationError: string | undefined
  if (input.leadConfirmation) {
    if (!input.leadConfirmation.parsed) {
      leadConfirmationStatus = 'unparsed'
      leadValidationError = input.leadConfirmation.error
    } else {
      const leadActor: FindingActor = activeLeadSlot ?? 'lead'
      const addedFindingsList = Array.isArray(input.leadConfirmation.addedFindings)
        ? input.leadConfirmation.addedFindings
        : []

      // Phase A: Fail-closed validation of all merge edges BEFORE mutating any ledger entries.
      const validTargetIds = new Set<string>(entriesById.keys())
      if (activeLeadSlot) {
        for (const af of addedFindingsList) {
          if (af.issueId) validTargetIds.add(af.issueId)
        }
      }
      const decisionById = new Map(input.leadConfirmation.items.map(item => [item.issueId, item] as const))
      const mergeEdges = new Map<string, string>()
      let mergeValidationErr: string | undefined
      for (const item of input.leadConfirmation.items) {
        if (item.decision !== 'merged') continue
        if (!item.mergedInto) {
          mergeValidationErr = `Merged decision for ${item.issueId} is missing a valid mergedInto target`
          break
        }
        if (item.mergedInto === item.issueId) {
          mergeValidationErr = `Self-merge detected: ${item.issueId} cannot merge into itself`
          break
        }
        if (!validTargetIds.has(item.mergedInto)) {
          mergeValidationErr = `Invalid mergedInto target ${item.mergedInto} for ${item.issueId}: finding does not exist in ledger or addedFindings`
          break
        }
        mergeEdges.set(item.issueId, item.mergedInto)
      }
      const canonicalMergeTarget = new Map<string, string>()
      if (!mergeValidationErr && mergeEdges.size > 0) {
        for (const startId of mergeEdges.keys()) {
          const visited = new Set<string>([startId])
          let cur = mergeEdges.get(startId)!
          while (true) {
            if (visited.has(cur)) {
              mergeValidationErr = `Merge cycle detected involving ${cur}`
              break
            }
            if (!validTargetIds.has(cur)) {
              mergeValidationErr = `Invalid mergedInto target ${cur}: finding does not exist in ledger or addedFindings`
              break
            }
            visited.add(cur)
            const next = mergeEdges.get(cur)
            if (!next) {
              if (decisionById.get(cur)?.decision === 'rejected') {
                mergeValidationErr = `Cannot merge ${startId} into rejected finding ${cur}`
              } else {
                canonicalMergeTarget.set(startId, cur)
              }
              break
            }
            cur = next
          }
          if (mergeValidationErr) break
        }
      }

      if (mergeValidationErr) {
        leadConfirmationStatus = 'unparsed'
        leadValidationError = mergeValidationErr
      } else {
        leadConfirmationStatus = 'confirmed'
        leadConfirmationSummary = input.leadConfirmation.summary

        // Phase B: Materialize addedFindings first so merges & priorityOrder can reference them.
        if (addedFindingsList.length > 0 && activeLeadSlot) {
          for (const af of addedFindingsList) {
            const obs: LedgerObservation = {
              slotId: activeLeadSlot,
              severity: af.severity,
              ...(af.file ? { file: af.file } : {}),
              ...(af.line !== undefined ? { line: af.line } : {}),
              ...(af.isDirectory !== undefined ? { isDirectory: af.isDirectory } : {}),
              title: af.title,
              ...(af.detail ? { detail: af.detail } : {}),
              ...(af.evidence ? { evidence: af.evidence } : {}),
              round: input.round
            }
            const obsK = observationKey(obs)
            const existingByExplicitId = af.issueId ? entriesById.get(af.issueId) : undefined
            const existingAdded =
              (existingByExplicitId && existingByExplicitId.observations.some(o => observationKey(o) === obsK)
                ? existingByExplicitId
                : undefined) ??
              Array.from(entriesById.values()).find(e => e.observations.some(o => observationKey(o) === obsK))
            if (existingAdded) {
              existingAdded.leadDecision = 'confirmed'
              existingAdded.leadSeverity = af.severity
              if (af.rank !== undefined) existingAdded.leadRank = af.rank
              if (af.recommendedFix) existingAdded.leadRecommendedFix = af.recommendedFix
              existingAdded.leadSlotId = activeLeadSlot
              existingAdded.leadUpdatedAt = nowIso
              continue
            }
            let newId: string
            if (af.issueId && !entriesById.has(af.issueId)) {
              newId = af.issueId
              trackNum(newId)
            } else {
              maxNum++
              newId = formatIssueId(maxNum)
            }
            const blocking = isBlockingSeverity(af.severity)
            const addedEntry: LedgerFindingEntry = {
              issueId: newId,
              severity: af.severity,
              ...(af.file ? { file: af.file } : {}),
              ...(af.line !== undefined ? { line: af.line } : {}),
              ...(af.isDirectory !== undefined ? { isDirectory: af.isDirectory } : {}),
              title: af.title,
              ...(af.detail ? { detail: af.detail } : {}),
              ...(af.evidence ? { evidence: af.evidence } : {}),
              ...(blocking && !af.evidence ? { missingEvidence: true } : {}),
              firstSeenRound: input.round,
              lastSeenRound: input.round,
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
              history: [
                {
                  field: 'validity',
                  from: 'pending',
                  to: 'confirmed',
                  actor: activeLeadSlot,
                  reason: 'Added by Lead Reviewer during final confirmation',
                  at: nowIso
                }
              ]
            }
            entriesById.set(newId, addedEntry)
          }
        }

        // Phase C: Reset derived merge/rank links before re-applying deterministically.
        for (const e of entriesById.values()) {
          delete e.mergedFrom
          if (e.leadDecision !== 'confirmed' || e.leadSlotId !== activeLeadSlot) {
            // Preserve rank already attached to newly created addedFindings; clear others before Phase D/E.
            delete e.leadRank
          }
        }

        const applyLeadSeverity = (entry: LedgerFindingEntry, nextSev: FindingSeverity) => {
          const baseline = entry.originalSeverity ?? entry.severity
          if (nextSev !== baseline) {
            entry.originalSeverity = baseline
          } else {
            delete entry.originalSeverity
          }
          entry.severity = nextSev
          if (isBlockingSeverity(entry.severity)) {
            if (entry.evidence) delete entry.missingEvidence
            else entry.missingEvidence = true
          } else {
            delete entry.missingEvidence
          }
        }

        // Phase D: Apply per-item Lead curation decisions.
        for (const item of input.leadConfirmation.items) {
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
            const targetSev: FindingSeverity =
              item.severity ??
              (item.decision === 'downgraded' ? 'low' : item.decision === 'upgraded' ? 'high' : entry.severity)
            entry.leadSeverity = targetSev
            if (item.rank !== undefined) entry.leadRank = item.rank
            if (item.revisedSummary) entry.leadRevisedSummary = item.revisedSummary
            else delete entry.leadRevisedSummary
            if (item.recommendedFix) entry.leadRecommendedFix = item.recommendedFix
            else delete entry.leadRecommendedFix

            if (!userOwned) {
              applyLeadSeverity(entry, targetSev)
              if (item.revisedTitle) entry.title = item.revisedTitle
              if (item.decision === 'downgraded') {
                if (entry.validity === 'pending') {
                  setValidity(entry, 'confirmed', leadActor, nowIso, item.reason, item.evidence)
                }
              } else if (entry.validity !== 'confirmed') {
                setValidity(entry, 'confirmed', leadActor, nowIso, item.reason, item.evidence)
                delete entry.withdrawnWithEvidence
              }
            }
          } else if (item.decision === 'merged') {
            const rootId = canonicalMergeTarget.get(item.issueId)!
            entry.mergedInto = rootId
            delete entry.leadSeverity
            delete entry.leadRank
            delete entry.leadRejectionCategory
            delete entry.leadRevisedSummary
            delete entry.leadRecommendedFix

            const target = entriesById.get(rootId)
            if (target) {
              for (const src of entry.sources) {
                if (!target.sources.includes(src)) target.sources.push(src)
              }
              if (!target.evidence && entry.evidence) {
                target.evidence = entry.evidence
                if (isBlockingSeverity(target.severity)) delete target.missingEvidence
              }
              const mergedList = Array.isArray(target.mergedFrom) ? target.mergedFrom : []
              if (!mergedList.includes(entry.issueId)) {
                mergedList.push(entry.issueId)
                mergedList.sort((a, b) => parseIssueNumber(a) - parseIssueNumber(b) || cmpCodePoint(a, b))
              }
              target.mergedFrom = mergedList
            }
          } else if (item.decision === 'rejected') {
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

        // Phase E: Apply top-level priorityOrder (collapsing any merged IDs to canonical root) for entries without explicit rank.
        if (Array.isArray(input.leadConfirmation.priorityOrder) && input.leadConfirmation.priorityOrder.length > 0) {
          let nextPos = 1
          const seenCanonical = new Set<string>()
          for (const rawId of input.leadConfirmation.priorityOrder) {
            const resolvedId = canonicalMergeTarget.get(rawId) ?? rawId
            if (seenCanonical.has(resolvedId)) continue
            seenCanonical.add(resolvedId)
            const entry = entriesById.get(resolvedId)
            if (!entry || isEntryExcludedByLead(entry)) continue
            if (entry.leadRank === undefined) {
              entry.leadRank = nextPos
            }
            nextPos++
          }
        }

        // Compute curated summary metadata
        const allPostLead = Array.from(entriesById.values())
        const activeRanked = sortLedgerEntriesByPriority(
          allPostLead.filter(e => !isEntryExcludedByLead(e) && typeof e.leadRank === 'number')
        )
        if (activeRanked.length > 0) {
          leadPriorityOrder = activeRanked.map(e => e.issueId)
        }
        leadMergedCount = allPostLead.filter(e => e.leadDecision === 'merged').length
        leadUpgradedCount = allPostLead.filter(
          e =>
            e.leadDecision === 'upgraded' ||
            (e.originalSeverity !== undefined && SEVERITY_RANK[e.severity] < SEVERITY_RANK[e.originalSeverity])
        ).length
        leadPrunedUnreasonableCount = allPostLead.filter(
          e => e.leadDecision === 'rejected' && isUnreasonableRejectionCategory(e.leadRejectionCategory)
        ).length
      }
    }
  } else if (activeLeadSlot) {
    leadConfirmationStatus = input.leadConfirmationRequired ? 'pending' : 'skipped'
  }

  // 2.6. Apply conservative (fail-closed) peer cross-review issueResolutions when no Lead Reviewer is active.
  //      Strictly preserves any user decision (actor === 'user') and never silently drops or downgrades blockers.
  if (!activeLeadSlot) {
    const crossReports = input.reports.filter(r => r.crossReview?.parsed === true)
    const crossSlots = crossReports.map(r => r.slotId)
    const votesByIssue = new Map<string, Map<ReviewerSlotId, ReportCrossReviewIssueResolution>>()
    for (const rep of crossReports) {
      const resolutions = rep.crossReview?.issueResolutions
      if (!Array.isArray(resolutions) || resolutions.length === 0) continue
      for (const res of resolutions) {
        if (!res.issueId || !entriesById.has(res.issueId)) continue
        let slotMap = votesByIssue.get(res.issueId)
        if (!slotMap) {
          slotMap = new Map()
          votesByIssue.set(res.issueId, slotMap)
        }
        slotMap.set(rep.slotId, res)
      }
    }
    if (votesByIssue.size > 0) {
      const combineNotes = (items: Array<[ReviewerSlotId, ReportCrossReviewIssueResolution]>, field: 'reason' | 'evidence', maxLen: number): string | undefined => {
        const parts = items
          .map(([, r]) => (typeof r[field] === 'string' ? r[field]!.trim() : ''))
          .filter(Boolean)
        if (parts.length === 0) return undefined
        return Array.from(new Set(parts)).join(' | ').slice(0, maxLen)
      }
      for (const [issueId, slotVotes] of votesByIssue.entries()) {
        const entry = entriesById.get(issueId)
        if (!entry) continue
        if (entry.validityActor === 'user' || entry.dispositionActor === 'user') continue
        if (entry.leadDecision) continue
        const voteList = Array.from(slotVotes.entries())
        if (voteList.length === 0) continue
        const proposers = Array.from(new Set((entry.sources || []).filter(s => isValidReviewerSlotId(s))))
        const confirmVotes = voteList.filter(([, r]) => r.stance === 'confirm')
        const disputeVotes = voteList.filter(([, r]) => r.stance === 'dispute')
        const withdrawVotes = voteList.filter(([, r]) => r.stance === 'withdraw')
        const downgradeVotes = voteList.filter(([, r]) => r.stance === 'downgrade')

        // Rule 1 (Withdraw): ONLY when ALL original proposers explicitly vote `withdraw` with non-empty `evidence`
        // AND no reviewer in this round votes `confirm`.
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

        // Rule 2 (Unanimous Downgrade): ALL original proposers AND all peers voting on the item unanimously vote
        // `downgrade` with a valid strictly lower severity and non-empty evidence/reason.
        const baselineSev = entry.originalSeverity ?? entry.severity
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
          // Conservative: pick the most severe (minimum SEVERITY_RANK) among the unanimously voted lower severities.
          let targetSev = voteList[0][1].severity!
          for (const [, r] of voteList) {
            if (r.severity && SEVERITY_RANK[r.severity] < SEVERITY_RANK[targetSev]) {
              targetSev = r.severity
            }
          }
          if (targetSev !== baselineSev) {
            entry.originalSeverity = baselineSev
            entry.severity = targetSev
          }
          if (!isBlockingSeverity(entry.severity)) delete entry.missingEvidence
          const combinedEvidence = combineNotes(downgradeVotes, 'evidence', 500)
          const combinedReason =
            combineNotes(downgradeVotes, 'reason', 400) ||
            `Unanimously downgraded to ${targetSev} during peer cross-review`
          if (entry.validity !== 'confirmed') {
            setValidity(entry, 'confirmed', 'reviewer', nowIso, combinedReason, combinedEvidence)
            delete entry.withdrawnWithEvidence
          } else {
            entry.validityActor = 'reviewer'
            entry.validityReason = combinedReason
            entry.validityUpdatedAt = nowIso
            if (combinedEvidence) entry.counterEvidence = combinedEvidence
            entry.history.push({
              field: 'validity',
              from: entry.validity,
              to: 'confirmed',
              actor: 'reviewer',
              reason: combinedReason,
              at: nowIso
            })
          }
          continue
        }

        // Rule 3 (Unanimous Confirm): all participating cross-reviewers (>= 2) unanimously vote `confirm`.
        const allParticipatingConfirm =
          crossSlots.length >= 2 &&
          crossSlots.every(s => slotVotes.get(s)?.stance === 'confirm')
        if (allParticipatingConfirm) {
          const combinedEvidence = combineNotes(confirmVotes, 'evidence', 500)
          const combinedReason = combineNotes(confirmVotes, 'reason', 400) || 'Confirmed unanimously during peer cross-review'
          setValidity(entry, 'confirmed', 'reviewer', nowIso, combinedReason, combinedEvidence)
          delete entry.withdrawnWithEvidence
          continue
        }

        // Rule 4 (Disagreement / Mixed Votes): fail-closed — keep severity intact and mark `disputed` for owner decision.
        // Note: a sole proposer voting `withdraw` WITHOUT evidence (and no peer opposing) stays `pending` (strictly open/blocking).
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

  // 3. Apply per-item fix-summary / coordinator-decision dispositions for the current round.
  //    Strictly preserve any user decision (actor === 'user').
  if (Array.isArray(input.fixes)) {
    for (const fix of input.fixes) {
      for (const disp of fix.dispositions) {
        const entry = entriesById.get(disp.issueId)
        if (!entry) continue
        if (entry.validityActor === 'user' || entry.dispositionActor === 'user') continue
        if (disp.action === 'accepted') {
          setValidity(entry, 'confirmed', fix.actor, nowIso, disp.reason)
          delete entry.withdrawnWithEvidence
          const targetDisp: FindingDisposition = fix.status === 'fixed' ? 'fixed' : 'to_fix'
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

  // 4. Round 2+ Verification & O12 Dispute Adjudication aggregation.
  const requiredEntries = Array.from(entriesById.values()).filter(e => e.requiresVerification === true)
  const validReports = input.reports.filter(r => r.parsed)
  const allReportsReady = input.allReportsReady !== false
  const missingVerificationSlotsSet = new Set<ReviewerSlotId>()
  const missingVerificationIdsSet = new Set<string>()

  if (requiredEntries.length > 0 && validReports.length > 0) {
    const validSlots = validReports.map(r => r.slotId)
    const votesByIssueAndSlot = new Map<string, Map<ReviewerSlotId, ParsedVerificationItem>>()

    for (const rep of validReports) {
      const ver = rep.verification
      if (!ver || !ver.parsed) {
        missingVerificationSlotsSet.add(rep.slotId)
        for (const reqEntry of requiredEntries) {
          missingVerificationIdsSet.add(reqEntry.issueId)
        }
        continue
      }
      const reportedMap = new Map<string, ParsedVerificationItem>()
      for (const item of ver.items) {
        reportedMap.set(item.issueId, item)
      }
      for (const reqEntry of requiredEntries) {
        const vote = reportedMap.get(reqEntry.issueId)
        if (!vote) {
          missingVerificationSlotsSet.add(rep.slotId)
          missingVerificationIdsSet.add(reqEntry.issueId)
          continue
        }
        if (!votesByIssueAndSlot.has(reqEntry.issueId)) {
          votesByIssueAndSlot.set(reqEntry.issueId, new Map())
        }
        votesByIssueAndSlot.get(reqEntry.issueId)!.set(rep.slotId, vote)

        // Persist vote on entry (deduplicated per slotId + round; preserve prior timestamp if unchanged)
        if (!reqEntry.verifications) reqEntry.verifications = []
        const existingIdx = reqEntry.verifications.findIndex(
          v => v.slotId === rep.slotId && v.round === input.round
        )
        const prevVote = existingIdx >= 0 ? reqEntry.verifications[existingIdx] : undefined
        const sameVote = Boolean(
          prevVote &&
          prevVote.result === vote.result &&
          (prevVote.note || '') === (vote.note || '') &&
          (prevVote.evidence || '') === (vote.evidence || '')
        )
        const voteRecord: LedgerVerificationVote = {
          slotId: rep.slotId,
          round: input.round,
          result: vote.result,
          ...(vote.note ? { note: vote.note } : {}),
          ...(vote.evidence ? { evidence: vote.evidence } : {}),
          at: sameVote && prevVote ? prevVote.at : nowIso
        }
        if (existingIdx >= 0) {
          reqEntry.verifications[existingIdx] = voteRecord
        } else {
          reqEntry.verifications.push(voteRecord)
        }
      }
    }

    for (const entry of requiredEntries) {
      // Never override an explicit user decision made on this round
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
          const reason =
            unbackedWithdraw[1].note ||
            'Reviewer withdrew finding without verified counter-evidence; conservatively held as disputed'
          setValidity(entry, 'disputed', unbackedWithdraw[0], nowIso, reason)
          delete entry.withdrawnWithEvidence
          continue
        }
        const allWithdrawnWithEvidence =
          allReportsReady &&
          validSlots.length > 0 &&
          validSlots.every((slotId) => {
            const v = slotVotes?.get(slotId)
            return Boolean(v && v.result === 'withdrawn' && typeof v.evidence === 'string' && v.evidence.trim().length > 0)
          })
        if (allWithdrawnWithEvidence) {
          const combinedEvidence = validSlots
            .map(s => slotVotes!.get(s)!.evidence!)
            .filter(Boolean)
            .join(' | ')
            .slice(0, 500)
          const combinedNote = validSlots
            .map(s => slotVotes!.get(s)!.note)
            .filter(Boolean)
            .join(' | ')
            .slice(0, 400)
          setValidity(entry, 'rejected', 'reviewer', nowIso, combinedNote || undefined, combinedEvidence)
          entry.withdrawnWithEvidence = true
          continue
        }
        const allFixed =
          allReportsReady &&
          validSlots.length > 0 &&
          validSlots.every(slotId => slotVotes?.get(slotId)?.result === 'fixed')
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
          if (entry.validity === 'pending') {
            setValidity(entry, 'confirmed', failedVote[0], nowIso, failedVote[1].note)
          }
          setVerification(entry, 'failed', failedVote[0], nowIso, failedVote[1].note)
        } else if (
          allReportsReady &&
          validSlots.length > 0 &&
          validSlots.every(slotId => slotVotes?.get(slotId)?.result === 'fixed')
        ) {
          if (entry.validity === 'pending') {
            setValidity(entry, 'confirmed', 'reviewer', nowIso)
          }
          if (entry.disposition === 'none' || entry.disposition === 'to_fix') {
            setDisposition(entry, 'fixed', 'reviewer', nowIso)
          }
          const combinedNote = validSlots
            .map(s => slotVotes?.get(s)?.note)
            .filter(Boolean)
            .join(' | ')
            .slice(0, 400)
          setVerification(entry, 'passed', 'reviewer', nowIso, combinedNote || undefined)
        } else {
          if (entry.verification !== 'unverified') {
            setVerification(entry, 'unverified', 'reviewer', nowIso)
          }
        }
      }
    }
  }

  // Stabilize timestamps & history against existingLedger when derived state did not change (idempotent polls).
  for (const entry of entriesById.values()) {
    const prev = existingEntriesById.get(entry.issueId)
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
      prev.history.length > 0
    ) {
      entry.history = structuredClone(prev.history)
    }
  }

  const orderedEntries = sortLedgerEntriesByPriority(Array.from(entriesById.values())).map(
    entry => normalizeLedgerEntry(entry) ?? entry
  )

  const missingVerificationSlots = Array.from(missingVerificationSlotsSet)
  const missingVerificationIssueIds = Array.from(missingVerificationIdsSet).sort(
    (a, b) => parseIssueNumber(a) - parseIssueNumber(b) || cmpCodePoint(a, b)
  )
  const configuredSlots =
    Array.isArray(input.expectedSlots) && input.expectedSlots.length > 0
      ? input.expectedSlots
      : input.reports.map(r => r.slotId)
  const proposerFixQueue =
    input.isArchitectureMode && input.fixEnabled !== true
      ? []
      : computeProposerFixQueue(
          { round: input.round, entries: orderedEntries, ...(activeLeadSlot ? { leadReviewer: activeLeadSlot } : {}) },
          configuredSlots,
          input.summaryBlockingBySlot,
          { ...(activeLeadSlot ? { leadReviewer: activeLeadSlot } : {}) }
        )

  return {
    schemaVersion: 1,
    runId: input.runId,
    round: input.round,
    ...(input.previousRunId ? { previousRunId: input.previousRunId } : {}),
    updatedAt: nowIso,
    ...(activeLeadSlot ? { leadReviewer: activeLeadSlot } : {}),
    ...(leadConfirmationStatus ? { leadConfirmationStatus } : {}),
    ...(leadConfirmationSummary ? { leadConfirmationSummary } : {}),
    ...(leadPriorityOrder && leadPriorityOrder.length > 0 ? { leadPriorityOrder } : {}),
    ...(leadMergedCount ? { leadMergedCount } : {}),
    ...(leadUpgradedCount ? { leadUpgradedCount } : {}),
    ...(leadPrunedUnreasonableCount ? { leadPrunedUnreasonableCount } : {}),
    ...(leadValidationError ? { leadValidationError } : {}),
    ...(missingVerificationSlots.length > 0 ? { missingVerificationSlots } : {}),
    ...(missingVerificationIssueIds.length > 0 ? { missingVerificationIssueIds } : {}),
    ...(proposerFixQueue.length > 0 ? { proposerFixQueue } : {}),
    entries: orderedEntries
  }
}

export function applyLeadConfirmationToLedger(
  ledger: CrFindingsLedger,
  parsedLead: ParsedLeadConfirmation,
  options: {
    leadSlotId: ReviewerSlotId
    expectedSlots?: readonly ReviewerSlotId[]
    isArchitectureMode?: boolean
    nowIso?: string
  }
): CrFindingsLedger {
  const configuredSlots =
    Array.isArray(options.expectedSlots) && options.expectedSlots.length > 0
      ? options.expectedSlots
      : Array.from(new Set(ledger.entries.flatMap(e => e.sources)))
  return buildOrReconcileFindingsLedger({
    runId: ledger.runId,
    round: ledger.round,
    ...(ledger.previousRunId ? { previousRunId: ledger.previousRunId } : {}),
    existingLedger: ledger,
    reports: [],
    leadReviewer: options.leadSlotId,
    leadConfirmationRequired: true,
    leadConfirmation: parsedLead,
    expectedSlots: configuredSlots,
    isArchitectureMode: options.isArchitectureMode,
    nowIso: options.nowIso
  })
}

export function applyUserFindingDecision(
  ledger: CrFindingsLedger,
  options: {
    issueId: string
    action: UserFindingDecisionAction
    reason?: string
    nowIso?: string
    resetBaseline?: LedgerFindingEntry
    expectedSlots?: readonly ReviewerSlotId[]
  }
): CrFindingsLedger {
  const normalizedId = normalizeIssueId(options.issueId)
  if (!normalizedId) throw Error(`Invalid issueId: ${options.issueId}`)
  const cloned = structuredClone(ledger)
  const entry = cloned.entries.find(e => e.issueId === normalizedId)
  if (!entry) throw Error(`Finding ${normalizedId} not found in ledger`)
  const nowIso = options.nowIso ?? new Date().toISOString()
  const reason = sanitizeShortText(options.reason, 300)

  if (options.action === 'to_fix') {
    setValidity(entry, 'confirmed', 'user', nowIso, reason ?? '')
    delete entry.withdrawnWithEvidence
    setDisposition(entry, 'to_fix', 'user', nowIso, reason ?? '')
  } else if (options.action === 'rejected') {
    setValidity(entry, 'rejected', 'user', nowIso, reason ?? '')
    delete entry.withdrawnWithEvidence
    setDisposition(entry, 'none', 'user', nowIso, '')
  } else if (options.action === 'accepted_risk') {
    // Accepting risk preserves that the finding is real (validity = 'confirmed') while setting disposition = 'accepted_risk'.
    setValidity(entry, 'confirmed', 'user', nowIso, '')
    delete entry.withdrawnWithEvidence
    setDisposition(entry, 'accepted_risk', 'user', nowIso, reason ?? '')
  } else if (options.action === 'reset') {
    const base = options.resetBaseline
    const prevVal = entry.validity
    const prevDisp = entry.disposition
    const nextVal: FindingValidity = base ? base.validity : 'pending'
    const nextDisp: FindingDisposition = base ? base.disposition : 'none'
    if (prevVal !== nextVal) {
      recordTransition(entry, 'validity', prevVal, nextVal, 'user', nowIso, reason || 'Reset user decision')
      entry.validity = nextVal
    }
    if (base?.validityActor && base.validityActor !== 'user') entry.validityActor = base.validityActor
    else delete entry.validityActor
    if (base?.validityReason && base.validityActor !== 'user') entry.validityReason = base.validityReason
    else delete entry.validityReason
    if (base?.counterEvidence && base.validityActor !== 'user') entry.counterEvidence = base.counterEvidence
    else delete entry.counterEvidence
    if (base?.withdrawnWithEvidence) entry.withdrawnWithEvidence = true
    else delete entry.withdrawnWithEvidence
    entry.validityUpdatedAt = nowIso

    if (prevDisp !== nextDisp) {
      recordTransition(entry, 'disposition', prevDisp, nextDisp, 'user', nowIso, reason || 'Reset user decision')
      entry.disposition = nextDisp
    }
    if (base?.dispositionActor && base.dispositionActor !== 'user') entry.dispositionActor = base.dispositionActor
    else delete entry.dispositionActor
    if (base?.dispositionReason && base.dispositionActor !== 'user') entry.dispositionReason = base.dispositionReason
    else delete entry.dispositionReason
    entry.dispositionUpdatedAt = nowIso
  } else {
    throw Error(`Unsupported finding decision action: ${String(options.action)}`)
  }

  if (Array.isArray(options.expectedSlots) && options.expectedSlots.length > 0) {
    const queue = computeProposerFixQueue(cloned, options.expectedSlots, undefined, {
      ...(cloned.leadReviewer ? { leadReviewer: cloned.leadReviewer } : {})
    })
    if (queue.length > 0) cloned.proposerFixQueue = queue
    else delete cloned.proposerFixQueue
  }
  cloned.updatedAt = nowIso
  return cloned
}

export function resolveActiveRoundArtifactDir(
  run: Pick<Run, 'round' | 'manualContinueRound'>,
  dir: string
): string {
  if (
    typeof run.manualContinueRound === 'number' &&
    Number.isSafeInteger(run.manualContinueRound) &&
    run.manualContinueRound >= 1 &&
    run.round === run.manualContinueRound
  ) {
    const candidate = path.join(dir, `round-${run.round}`)
    try {
      const st = fs.lstatSync(candidate, { throwIfNoEntry: false })
      if (st?.isDirectory()) return candidate
    } catch {
      // Fall back to root reportDir
    }
  }
  return dir
}

function resolvePreviousRunLedger(
  run: Pick<Run, 'reportDir' | 'previousRunId' | 'round' | 'manualContinueRound'>,
  dir?: string
): CrFindingsLedger | null {
  const baseDir = dir || run.reportDir
  if (
    typeof run.manualContinueRound === 'number' &&
    Number.isSafeInteger(run.manualContinueRound) &&
    run.manualContinueRound >= 1 &&
    run.round === run.manualContinueRound
  ) {
    const prevSnapshotPath = path.join(baseDir, `round-${run.round}`, 'previous-ledger.json')
    const snapshot = readFindingsLedgerFromFile(prevSnapshotPath, baseDir)
    if (snapshot) return snapshot
  }
  if (!run.previousRunId) return null
  const safePrev = path.basename(run.previousRunId)
  if (!safePrev || safePrev !== run.previousRunId || safePrev === '.' || safePrev === '..') return null
  const prevDir = path.join(path.dirname(baseDir), safePrev)
  return readFindingsLedger(prevDir)
}

export function collectRunLedgerInputs(
  run: Pick<Run, 'reportDir' | 'workspacePath' | 'round' | 'manualContinueRound' | 'launched' | 'coordinator' | 'fixHandoff' | 'fixPlan'>,
  dir: string
): {
  reports: ReconcileLedgerReportInput[]
  fixes: ReconcileLedgerFixInput[]
} {
  const activeArtifactDir = resolveActiveRoundArtifactDir(run, dir)
  const reports: ReconcileLedgerReportInput[] = []
  for (const item of run.launched) {
    if (item.stage !== 'reportReady') continue
    const slotId = slotKeyOf(item)
    const raw = readTextPrefix(item.reportPath, MAX_REPORT_PARSE_BYTES)
    if (!raw) continue
    const findings = extractStructuredFindings(raw, slotId, run.workspacePath)
    // In intra-round peer cross-review, merge any newly surfaced findings & parse cross-review resolutions from <slot>-cross-review.md
    let crossReview: ReportCrossReviewSummary | undefined = item.crossReview
    const crossPath = item.crossReviewReportPath || path.join(activeArtifactDir, `${slotId}-cross-review.md`)
    if (crossPath !== item.reportPath && fs.lstatSync(crossPath, { throwIfNoEntry: false })?.isFile()) {
      const crossRaw = readTextPrefix(crossPath, MAX_REPORT_PARSE_BYTES)
      if (crossRaw) {
        const parsedCross = parseReviewCrossReviewBlock(crossRaw)
        if (parsedCross) crossReview = parsedCross
        const crossFindings = extractStructuredFindings(crossRaw, slotId, run.workspacePath)
        const existingKeys = new Set(findings.map(f => `${f.severity}|${f.file || ''}|${f.line ?? ''}|${f.title}`))
        for (const cf of crossFindings) {
          const k = `${cf.severity}|${cf.file || ''}|${cf.line ?? ''}|${cf.title}`
          if (!existingKeys.has(k)) {
            existingKeys.add(k)
            findings.push(cf)
          }
        }
      }
    }
    const verification = parseReviewVerificationBlock(raw)
    reports.push({
      slotId,
      parsed: Boolean(item.findings?.parsed),
      findings,
      ...(verification.present ? { verification } : {}),
      ...(crossReview ? { crossReview } : {})
    })
  }

  const fixes: ReconcileLedgerFixInput[] = []
  const seenFixFiles = new Set<string>()
  const addFixFile = (filePath: string, actor: FindingActor) => {
    const resolved = path.resolve(filePath)
    if (seenFixFiles.has(resolved)) return
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (!st?.isFile() || st.size === 0) return
    seenFixFiles.add(resolved)
    const parsed = parseFixSummaryMarkdown(readTextPrefix(filePath, MAX_REPORT_PARSE_BYTES))
    if (parsed.dispositions && parsed.dispositions.length > 0) {
      fixes.push({
        actor,
        status: parsed.status,
        dispositions: parsed.dispositions
      })
    }
  }

  const fixerRole = run.fixPlan?.executor === 'reviewer' || run.fixHandoff?.fixerRole === 'reviewer' ? 'reviewer' : 'origin'
  const candidateFixSlots: ReviewerSlotId[] = []
  if (run.fixPlan?.slotId) candidateFixSlots.push(run.fixPlan.slotId)
  if (run.fixPlan?.agent && !candidateFixSlots.includes(run.fixPlan.agent)) candidateFixSlots.push(run.fixPlan.agent)
  if (run.coordinator?.agent && !candidateFixSlots.includes(run.coordinator.agent)) candidateFixSlots.push(run.coordinator.agent)
  if (Array.isArray(run.fixHandoff?.queue)) {
    for (const step of run.fixHandoff.queue) {
      const sk = slotKeyOf(step)
      if (!candidateFixSlots.includes(sk)) candidateFixSlots.push(sk)
      if (step.reportPath) {
        addFixFile(step.reportPath, step.role === 'reviewer' ? sk : 'origin')
      }
    }
  }
  for (const item of run.launched) {
    const sk = slotKeyOf(item)
    if (!candidateFixSlots.includes(sk)) candidateFixSlots.push(sk)
  }
  for (const slot of candidateFixSlots) {
    addFixFile(path.join(activeArtifactDir, `fix-summary-${slot}.md`), fixerRole === 'reviewer' ? slot : 'origin')
  }

  const coordDecision = readCoordinatorDecision(activeArtifactDir, run.round) ?? (activeArtifactDir !== dir ? readCoordinatorDecision(dir, run.round) : null)
  if (coordDecision?.dispositions && coordDecision.dispositions.length > 0) {
    const actor: FindingActor =
      fixerRole === 'reviewer' ? (coordDecision.slotId || coordDecision.agent || 'reviewer') : 'origin'
    fixes.push({
      actor,
      status: coordDecision.decision,
      dispositions: coordDecision.dispositions
    })
  }

  return { reports, fixes }
}

function stableCanonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableCanonicalValue)
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(rec).sort()) {
      const prop = rec[key]
      if (prop !== undefined) {
        out[key] = stableCanonicalValue(prop)
      }
    }
    return out
  }
  return value
}

export function stableJsonEquals(a: unknown, b: unknown): boolean {
  return JSON.stringify(stableCanonicalValue(a)) === JSON.stringify(stableCanonicalValue(b))
}

function ledgerCoreEquals(a: CrFindingsLedger | null | undefined, b: CrFindingsLedger): boolean {
  if (!a) return false
  return stableJsonEquals({ ...a, updatedAt: '' }, { ...b, updatedAt: '' })
}

/**
 * Synchronize `<reportDir>/findings-ledger.json` for a run when all reviewers are terminal/ready
 * (or when an existing ledger is already present on disk). Preserves existing user decisions and
 * only writes to disk when the ledger content actually changed.
 */
export function syncRunFindingsLedger(
  run: Run,
  dir: string,
  options?: { force?: boolean; nowIso?: string }
): { ledger: CrFindingsLedger | null; changed: boolean } {
  const existing = readFindingsLedger(dir)
  const previous = resolvePreviousRunLedger(run, dir)
  const allTerminal =
    run.launched.length > 0 &&
    run.launched.every(x => x.stage === 'reportReady' || x.status === 'failed' || x.status === 'cancelled')
  const anyReady = run.launched.some(x => x.stage === 'reportReady')

  if (!options?.force && !existing && !allTerminal) {
    return { ledger: null, changed: false }
  }
  if (!options?.force && !existing && !previous && !anyReady) {
    return { ledger: null, changed: false }
  }

  const isArchMode = run.reviewMode === 'architecture'
  const isBotReadOnly = Boolean(run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly')
  const explicitFixEnabled = isBotReadOnly
    ? false
    : run.fixPlan
      ? run.fixPlan.executor !== 'none'
      : isArchMode
        ? Boolean(run.autoFixAndReReview ?? run.allowDirectFixAndReReview)
        : undefined
  const isReadOnlyManualContinuation = Boolean(
    explicitFixEnabled === false &&
    Array.isArray(run.manualContinuations) &&
    run.manualContinuations.length > 0
  )
  const hasPriorFix = Boolean(run.fixedBy || (Array.isArray(run.fixedByAgents) && run.fixedByAgents.length > 0))
  const effectiveFixVerification = isBotReadOnly
    ? false
    : isArchMode
      ? Boolean(explicitFixEnabled === true || hasPriorFix)
      : !isReadOnlyManualContinuation
  const { reports, fixes } = collectRunLedgerInputs(run, dir)
  const effectiveFixes =
    isReadOnlyManualContinuation || isBotReadOnly || (isArchMode && !effectiveFixVerification)
      ? []
      : fixes
  const configuredSlots =
    Array.isArray(run.expected) && run.expected.length > 0
      ? run.expected
      : run.launched.map(item => slotKeyOf(item))
  const coordState = readCoordinatorState(dir)
  const isInPlaceExtendedRound = Boolean(
    typeof run.manualContinueRound === 'number' &&
    Number.isSafeInteger(run.manualContinueRound) &&
    run.manualContinueRound >= 1 &&
    run.round === run.manualContinueRound
  )
  const explicitLeadPath = resolveCoordinatorLeadConfirmationPath(dir, coordState?.leadConfirmationPath)
  const leadFilePath = resolveLeadConfirmationFilePath(dir, {
    round: Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1,
    ...(explicitLeadPath && (!isInPlaceExtendedRound || path.dirname(explicitLeadPath) === path.join(dir, `round-${run.round}`))
      ? { explicitPath: explicitLeadPath }
      : {}),
    ...(isInPlaceExtendedRound ? { strictRoundSubdir: true } : {})
  })
  const parsedLead = leadFilePath ? readLeadConfirmationReport(leadFilePath, run.workspacePath) : null
  const leadReviewerSlot =
    run.leadReviewer && isValidReviewerSlotId(run.leadReviewer)
      ? run.leadReviewer
      : (coordState?.leadReviewer && isValidReviewerSlotId(coordState.leadReviewer) ? coordState.leadReviewer : undefined)
  const leadConfirmationRequired = Boolean(
    leadReviewerSlot &&
    configuredSlots.length >= 2 &&
    configuredSlots.includes(leadReviewerSlot)
  )
  const hasAnyStructuredInput =
    reports.some(r => r.findings.length > 0 || Boolean(r.verification?.present)) ||
    Boolean(previous && previous.entries.length > 0) ||
    Boolean(existing) ||
    Boolean(parsedLead) ||
    leadConfirmationRequired

  if (!options?.force && !hasAnyStructuredInput) {
    return { ledger: existing, changed: false }
  }

  const allReportsReady = run.launched.length > 0 && run.launched.every(x => x.stage === 'reportReady')
  const summaryBlockingBySlot: SlotSummaryBlockingInfo[] = run.launched
    .filter(item => item.stage === 'reportReady' && item.findings)
    .map(item => ({
      slotId: slotKeyOf(item),
      high: Math.max(0, Math.trunc(item.findings!.high || 0)),
      medium: Math.max(0, Math.trunc(item.findings!.medium || 0)),
      blocking: Math.max(0, Math.trunc(item.findings!.blocking || 0)),
      verdict: item.findings!.verdict
    }))
  const next = buildOrReconcileFindingsLedger({
    runId: run.runId,
    round: Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1,
    ...(run.previousRunId ? { previousRunId: run.previousRunId } : {}),
    previousLedger: previous,
    existingLedger: existing,
    reports,
    fixes: effectiveFixes,
    ...(leadReviewerSlot ? { leadReviewer: leadReviewerSlot } : {}),
    leadConfirmationRequired,
    ...(parsedLead ? { leadConfirmation: parsedLead } : {}),
    expectedSlots: configuredSlots,
    summaryBlockingBySlot,
    allReportsReady,
    isArchitectureMode: isArchMode,
    fixEnabled: effectiveFixVerification,
    ...(isReadOnlyManualContinuation ? { preservePreviousIdsOnly: true } : {}),
    nowIso: options?.nowIso
  })

  if (existing && ledgerCoreEquals(existing, next)) {
    const changedOnRun = !ledgerCoreEquals(run.findingsLedger ?? null, existing)
    run.findingsLedger = existing
    return { ledger: existing, changed: changedOnRun }
  }

  writeFindingsLedger(dir, next)
  run.findingsLedger = next
  return { ledger: next, changed: true }
}

/**
 * Seed a retry run's `findings-ledger.json` from its source run's ledger so user triage
 * decisions (`actor === 'user'`) on carried-forward or inherited prior-round entries are
 * deterministically preserved, while observations and verification votes belonging to
 * rerun or dropped slots are stripped.
 */
export function buildSeededLedgerForRetry(options: {
  sourceLedger: CrFindingsLedger
  newRunId: string
  round: number
  previousRunId?: string
  carriedForwardSlots: readonly ReviewerSlotId[]
  nowIso?: string
}): CrFindingsLedger | null {
  const { sourceLedger, newRunId, round, previousRunId } = options
  if (!sourceLedger || !Array.isArray(sourceLedger.entries) || sourceLedger.entries.length === 0) {
    return null
  }
  const carriedSet = new Set<ReviewerSlotId>(options.carriedForwardSlots)
  const nowIso = options.nowIso ?? new Date().toISOString()
  const seededEntries: LedgerFindingEntry[] = []

  for (const rawEntry of sourceLedger.entries) {
    const entry = structuredClone(rawEntry)
    const isInheritedFromPriorRound = entry.firstSeenRound < round

    if (isInheritedFromPriorRound) {
      // Keep inherited prior-round entry (including user decisions), but drop any current-round
      // observations or verification votes from slots that are being rerun or were unchecked.
      entry.observations = entry.observations.filter(
        o => o.round < round || carriedSet.has(o.slotId)
      )
      if (Array.isArray(entry.verifications)) {
        entry.verifications = entry.verifications.filter(
          v => v.round < round || carriedSet.has(v.slotId)
        )
        if (entry.verifications.length === 0) delete entry.verifications
      }
      if (entry.requiresVerification && entry.validityActor !== 'user' && entry.dispositionActor !== 'user') {
        // Re-evaluate verification once all retry reports are reconciled.
        entry.verification = 'unverified'
        delete entry.verificationActor
        delete entry.verificationReason
        delete entry.verificationUpdatedAt
      }
      seededEntries.push(entry)
      continue
    }

    // Current-round entry: keep only if at least one carried-forward slot reported it.
    const keptObs = entry.observations.filter(o => carriedSet.has(o.slotId))
    const keptSources = entry.sources.filter(s => carriedSet.has(s))
    if (keptObs.length === 0 && keptSources.length === 0) {
      continue
    }
    entry.observations = keptObs
    entry.sources = keptSources.length > 0
      ? keptSources
      : Array.from(new Set(keptObs.map(o => o.slotId)))
    // Clear prior Lead confirmation metadata so Lead re-confirms once retry completes.
    delete entry.leadDecision
    delete entry.leadSeverity
    delete entry.leadReason
    delete entry.leadSlotId
    delete entry.leadUpdatedAt
    const bestEvidence = keptObs.find(o => Boolean(o.evidence))?.evidence ?? entry.evidence
    if (bestEvidence) {
      entry.evidence = bestEvidence
      delete entry.missingEvidence
    } else if (isBlockingSeverity(entry.severity)) {
      entry.missingEvidence = true
    }
    seededEntries.push(entry)
  }

  if (seededEntries.length === 0) return null

  return {
    schemaVersion: 1,
    runId: newRunId,
    round,
    ...(previousRunId ? { previousRunId } : {}),
    updatedAt: nowIso,
    entries: seededEntries
  }
}
