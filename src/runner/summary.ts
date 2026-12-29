import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  baseAgentOf,
  disambiguateSlotDisplayLabels,
  formatSlotDisplayLabel,
  isExtraSlotId,
  isValidReviewerSlotId,
  slotKeyOf
} from '../config'
import type {
  AgentId,
  ArchitectureLensId,
  CrFixStep,
  CrGateVerdict,
  CrReadReportResult,
  CrReportDocEntry,
  FixerRole,
  LedgerFindingEntry,
  ReportArchitectureLensSummary,
  ReportCrossReviewSummary,
  ReviewerSlotId,
  SessionCloseStatus,
  SupportedUiLocale
} from '../protocol'
import { localizedCloseStatus, reviewDocStrings, type ReviewDocStrings } from '../review-i18n'
import { evaluateGate, isArchitectureCrossReviewEnabled, isIntraRoundArchCrossReviewEnabled, isRunConvergenceLocked, isSingleReviewerUnverifiedFix, isUnparsedNonBlockedReport, resolveEffectiveFixPlan, resolveFixPatchFileName, runRequiresCoverageDeclaration } from './gate'
import { computeReviewerContributions, FINDINGS_LEDGER_FILENAME, sortLedgerEntriesByPriority } from './ledger'
import { frozenReviewSummaryPath, resolveLineageNodeForReport } from './round-history'
import {
  assertReportDirInsideRoot,
  atomicWriteFile,
  digest,
  MAX_READER_BYTES,
  MAX_REPORT_PARSE_BYTES,
  readBoundedUtf8,
  readTextPrefix,
  resolveActiveRunStartedAt,
  resolveRegularFileInsideDir
} from './paths'
import { FIX_PLAN_FILENAME, LEAD_CONFIRMATION_FILENAME, parseReviewArchitectureLensBlock, parseReviewCrossReviewBlock, recomputeRunDedupedFindings, resolveFixPlanApprovalFileName, resolveLeadConfirmationFilePath } from './report-parse'
import { launchCapabilities } from './spec'
import type { Run } from './types'

const HISTORY_MAX_ENTRIES = 50
const SUMMARY_MAX_HIGHLIGHTS_PER_REPORT = 8
const SUMMARY_MAX_HIGHLIGHTS_PER_FIX = 6
const SUMMARY_LINE_MAX_CHARS = 160
const MAX_ARCH_BRIEF_BYTES = 64 * 1024

function readSafeArchitectureBrief(reportDir: string): { path: string; content: string; mtimeMs: number } | null {
  try {
    const safeDir = assertReportDirInsideRoot(reportDir)
    const info = resolveRegularFileInsideDir(safeDir, path.join(safeDir, 'architecture-brief.md'))
    if (!info) return null
    const { content } = readBoundedUtf8(info.path, MAX_ARCH_BRIEF_BYTES)
    const trimmed = content.trim()
    if (!trimmed) return null
    return { path: info.path, content: trimmed, mtimeMs: info.mtimeMs }
  } catch {
    return null
  }
}

function hasSafeRunArtifact(reportDir: string, fileName: string): boolean {
  try {
    const safeDir = assertReportDirInsideRoot(reportDir)
    return Boolean(resolveRegularFileInsideDir(safeDir, path.join(safeDir, fileName)))
  } catch {
    return false
  }
}

function truncateInline(text: string, maxLen = SUMMARY_LINE_MAX_CHARS): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return clean.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…'
}

function extractConciseReportHighlights(markdown: string, maxItems = SUMMARY_MAX_HIGHLIGHTS_PER_REPORT): string[] {
  const stripped = markdown.replace(/^<!--\s*reviewdock-(?:fix-)?summary[\s\S]*?-->\s*/i, '')
  const lines = stripped.split(/\r?\n/)
  const priority: string[] = []
  const fallback: string[] = []
  const seen = new Set<string>()
  let inFence = false

  const severityOrFindingRe = /\b(high|medium|low|critical|blocker|p0|p1|p2|bug|defect|regression|fix|fixed|changed|tests?|verified)\b|高危|中危|低危|严重|阻塞|缺陷|问题|修复|改动|验证|测试/i
  const filePathRe = /(?:^|[\s(`])[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|c|cc|cpp|h|hpp|cs|php|html|css|scss|json|yaml|yml|toml|sql|sh|md)(?::\d+)?/i

  const pushUnique = (bucket: string[], raw: string) => {
    const cleaned = truncateInline(
      raw
        .replace(/^#{1,6}\s+/, '')
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+[.)]\s+/, '')
        .replace(/^\[[ xX]\]\s+/, '')
    )
    if (!cleaned || cleaned.length < 4) return
    if (/^[-|:=\s]+$/.test(cleaned)) return
    const key = cleaned.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    bucket.push(cleaned)
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence || !trimmed || /^---+$/.test(trimmed) || /^\|?[\s:-]+\|/.test(trimmed)) continue
    const isBulletOrHeading = /^(?:#{2,4}\s+|[-*+]\s+|\d+[.)]\s+)/.test(trimmed)
    if (isBulletOrHeading && (severityOrFindingRe.test(trimmed) || filePathRe.test(trimmed))) {
      pushUnique(priority, trimmed)
      if (priority.length >= maxItems) break
    } else if (!trimmed.startsWith('#') && !trimmed.startsWith('|') && fallback.length < 3) {
      pushUnique(fallback, trimmed)
    }
  }
  return (priority.length > 0 ? priority : fallback).slice(0, maxItems)
}

function computeRunSummaryVerdict(run: Run): {
  verdict: CrGateVerdict
  high: number
  medium: number
  low: number
  info: number
  blocking: number
  total: number
} {
  const gate = evaluateGate(run)
  return {
    verdict: gate.verdict,
    high: gate.high,
    medium: gate.medium,
    low: gate.low,
    info: gate.info,
    blocking: gate.blocking,
    total: gate.total
  }
}

export function isPrimaryResultSession(
  run: Run,
  entry: { launchRef?: string; dispatchId?: string; role?: FixerRole }
): boolean {
  if (entry.role === 'origin') {
    return true
  }
  if (run.coordinator?.handle && entry.launchRef) {
    const coord = run.coordinator.handle.trim()
    const ref = entry.launchRef.trim()
    if (coord === ref) return true
    const stripSessionPrefix = (v: string) => v.replace(/^(?:orca_session_id:|structured-agent-session-)/i, '')
    const normCoord = stripSessionPrefix(coord)
    const normRef = stripSessionPrefix(ref)
    if (normCoord && normRef && normCoord.toLowerCase() === normRef.toLowerCase()) {
      return true
    }
  }
  if (
    !run.coordinator &&
    run.dispatchMode !== 'orchestrated' &&
    !run.clientRequestId.startsWith('external-') &&
    run.launched.length === 1 &&
    !entry.dispatchId
  ) {
    return true
  }
  return false
}

export function countClosedSessions(run: Run): { closed: number; totalOwned: number } {
  let closed = 0
  let totalOwned = 0
  const inspect = (entry: { agent: AgentId; launchRef?: string; dispatchId?: string; role?: FixerRole; sessionCloseStatus?: SessionCloseStatus }) => {
    if (isPrimaryResultSession(run, entry)) return
    if (!entry.launchRef && !entry.dispatchId) return
    totalOwned++
    if (entry.sessionCloseStatus === 'closed' || entry.sessionCloseStatus === 'alreadyClosed') closed++
  }
  for (const item of run.launched) inspect(item)
  if (Array.isArray(run.fixHandoff?.queue)) {
    for (const step of run.fixHandoff.queue) inspect(step)
  }
  // Coordinator conversation is always kept open to display the final review result,
  // so it is never counted among closable worker sessions.
  return { closed, totalOwned }
}

function formatCloseStatusLabel(status: SessionCloseStatus | undefined, _agent: AgentId, uiLocale: SupportedUiLocale): string {
  return localizedCloseStatus(status, uiLocale)
}

export function latestEvidenceTimestamp(run: Run): number {
  let maxTs = 0
  for (const item of run.launched) {
    if (item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled') {
      maxTs = Math.max(maxTs, item.reportMtimeMs || 0, item.completedAt || 0)
    }
  }
  if (Array.isArray(run.fixHandoff?.queue)) {
    for (const step of run.fixHandoff.queue) {
      if (step.phase === 'fixed' || step.phase === 'skipped' || step.phase === 'halted' || step.phase === 'failed' || step.phase === 'stopped') {
        maxTs = Math.max(maxTs, step.completedAt || 0)
      }
    }
  } else if (run.fixHandoff?.completedAt) {
    maxTs = Math.max(maxTs, run.fixHandoff.completedAt)
  }
  if (run.leadConfirmation?.completedAt) {
    maxTs = Math.max(maxTs, run.leadConfirmation.completedAt)
  }
  if (run.leadReviewer && run.reportDir) {
    const leadFile = resolveLeadConfirmationFilePath(run.reportDir, { round: run.round })
    if (leadFile) {
      const st = fs.lstatSync(leadFile, { throwIfNoEntry: false })
      if (st?.isFile()) maxTs = Math.max(maxTs, Math.floor(st.mtimeMs))
    }
  }
  if (run.reviewMode === 'architecture') {
    const archBrief = readSafeArchitectureBrief(run.reportDir)
    if (archBrief) maxTs = Math.max(maxTs, archBrief.mtimeMs)
  }
  return maxTs
}

function formatElapsedCompact(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m`
  return `${Math.floor(min / 60)}h ${min % 60}m`
}

// Per-reviewer elapsed time built only from fixed startedAt/completedAt timestamps
// (or preserved carriedForwardElapsedMs for carried-forward reviewers) so repeated summary
// generation stays deterministic. Returns '' for external runs and when no launched reviewer
// carries timing metadata.
function reviewerElapsedSummary(run: Run, slotLabels: Map<ReviewerSlotId, string>, str: ReviewDocStrings): string {
  if (run.clientRequestId.startsWith('external-')) return ''
  const parts: string[] = []
  for (const item of run.launched) {
    const elapsedMs =
      typeof item.carriedForwardElapsedMs === 'number' && Number.isFinite(item.carriedForwardElapsedMs) && item.carriedForwardElapsedMs >= 0
        ? item.carriedForwardElapsedMs
        : (typeof item.startedAt === 'number' && typeof item.completedAt === 'number'
            ? item.completedAt - item.startedAt
            : undefined)
    if (elapsedMs === undefined) continue
    const label = slotLabels.get(slotKeyOf(item)) ?? item.agent
    const suffix = item.carriedForward ? ` (${str.carriedForwardTag})` : ''
    parts.push(`${label} ${formatElapsedCompact(elapsedMs)}${suffix}`)
  }
  return parts.join(' · ')
}

function resolveItemArchitectureLens(
  run: Run,
  item: Run['launched'][number]
): ArchitectureLensId | undefined {
  if (run.reviewMode !== 'architecture') return undefined
  return item.architectureLens ?? run.architectureLenses?.[slotKeyOf(item)]
}

function resolveItemArchitectureLensReport(
  run: Run,
  item: Run['launched'][number]
): ReportArchitectureLensSummary | undefined {
  if (run.reviewMode !== 'architecture') return undefined
  if (item.architectureLensReport) return item.architectureLensReport
  if (item.stage !== 'reportReady' || !item.reportPath) return undefined
  const raw = readTextPrefix(item.reportPath, MAX_REPORT_PARSE_BYTES)
  return raw ? parseReviewArchitectureLensBlock(raw) : undefined
}

function resolveItemCrossReview(
  _run: Run,
  item: Run['launched'][number]
): ReportCrossReviewSummary | undefined {
  if (item.crossReview) return item.crossReview
  if (item.architectureLensReport) return undefined
  if (item.stage !== 'reportReady' || !item.reportPath) return undefined
  const raw = readTextPrefix(item.reportPath, MAX_REPORT_PARSE_BYTES)
  return raw ? parseReviewCrossReviewBlock(raw) : undefined
}

function formatArchitectureCrossReviewOutcome(run: Run, str: ReviewDocStrings): string {
  const acr = run.architectureCrossReview
  if (!acr) return ''
  switch (acr.phase) {
    case 'converged':
      return str.archOutcomeConverged(acr.round, acr.maxRounds)
    case 'maxRoundsReached':
      return str.archOutcomeMaxRounds(acr.round, acr.maxRounds)
    case 'deadlockHalted':
      return str.archOutcomeDeadlock(acr.round, acr.maxRounds)
    case 'awaitingCrossReview':
      return str.archOutcomeAwaiting(Math.min(acr.maxRounds, acr.round + 1), acr.maxRounds)
    case 'crossReviewing':
      return str.archOutcomeCrossReviewing(acr.round, acr.maxRounds)
    case 'completed':
      return isArchitectureCrossReviewEnabled(run) ? '' : str.archOutcomeSingleRound
    default:
      return ''
  }
}

function buildArchitectureLensesSummaryText(
  run: Run,
  slotLabels: Map<ReviewerSlotId, string>,
  str: ReviewDocStrings
): string {
  if (run.reviewMode !== 'architecture') return ''
  const parts: string[] = []
  for (const item of run.launched) {
    const lensId = resolveItemArchitectureLens(run, item)
    if (!lensId) continue
    const label = slotLabels.get(slotKeyOf(item)) ?? item.agent
    parts.push(`\`${label}\` (${str.archLensNames[lensId]})`)
  }
  return parts.join(' · ')
}

function buildCarriedForwardSummaryText(run: Run, slotLabels: Map<ReviewerSlotId, string>, str: ReviewDocStrings): string {
  const carriedItems = run.launched.filter(x => x.carriedForward === true)
  if (carriedItems.length === 0) return ''
  const labels = carriedItems.map(item => `\`${slotLabels.get(slotKeyOf(item)) ?? item.agent}\``).join(', ')
  const sourceIds = Array.from(
    new Set(
      carriedItems
        .map(item => item.carriedForwardFromRunId || run.retryOfRunId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    )
  )
  return sourceIds.length === 1 ? `${labels} (${str.carriedForwardFrom(sourceIds[0])})` : labels
}

function buildSlotLabelMap(run: Run): Map<ReviewerSlotId, string> {
  const map = new Map<ReviewerSlotId, string>()
  const counts = new Map<AgentId, number>()
  for (const item of run.launched) {
    counts.set(item.agent, (counts.get(item.agent) ?? 0) + 1)
  }
  const allSlots = run.launched.map(item => slotKeyOf(item))
  const multiEntries: Array<{
    slotId: ReviewerSlotId
    baseLabel: string
    choice?: Run['launched'][number]['effective']
  }> = []
  for (const item of run.launched) {
    const sKey = slotKeyOf(item)
    const sameBase = (counts.get(item.agent) ?? 1) > 1
    if (sameBase) {
      const canSpecifyModel = launchCapabilities[item.agent].model
      const verifiedEffective = item.effectiveVerified && item.effective?.model ? item.effective : undefined
      const effectiveChoice = verifiedEffective ?? (canSpecifyModel ? (item.effective?.model ? item.effective : item.requested) : undefined)
      const baseLabel =
        item.displayLabel ||
        formatSlotDisplayLabel(sKey, effectiveChoice, undefined, allSlots)
      multiEntries.push({
        slotId: sKey,
        baseLabel,
        choice: effectiveChoice
      })
    } else {
      map.set(sKey, item.displayLabel || sKey)
    }
  }
  if (multiEntries.length > 0) {
    const resolved = disambiguateSlotDisplayLabels(multiEntries)
    for (const [sKey, label] of resolved) {
      map.set(sKey, label)
    }
  }
  return map
}

function capSeverity(sev: LedgerFindingEntry['severity']): string {
  return sev.charAt(0).toUpperCase() + sev.slice(1)
}

function formatSeverityDisplay(entry: Pick<LedgerFindingEntry, 'severity' | 'originalSeverity'>): string {
  if (entry.originalSeverity && entry.originalSeverity !== entry.severity) {
    return `**${entry.severity.toUpperCase()}** (${capSeverity(entry.originalSeverity)} → ${capSeverity(entry.severity)})`
  }
  return `**${entry.severity.toUpperCase()}**`
}

function formatLedgerEntryState(entry: LedgerFindingEntry, str: ReviewDocStrings): string {
  const lbl = str.ledgerStateLabels
  const parts: string[] = []
  if (entry.leadDecision === 'merged' && entry.validityActor !== 'user' && entry.dispositionActor !== 'user') {
    parts.push(lbl.leadMergedInto(entry.mergedInto || '-'))
  } else if (entry.leadDecision === 'rejected' && entry.validityActor !== 'user' && entry.dispositionActor !== 'user') {
    parts.push(
      entry.leadRejectionCategory
        ? lbl.leadRejectionCategories[entry.leadRejectionCategory]
        : lbl.leadRejected
    )
  } else if (entry.validity === 'rejected') {
    if (entry.validityActor === 'user') parts.push(lbl.userRejected)
    else if (entry.withdrawnWithEvidence) parts.push(lbl.reviewerWithdrawn)
    else parts.push(lbl.authorRejected)
  } else if (entry.validity === 'disputed') {
    parts.push(lbl.disputed)
  } else if (entry.leadDecision === 'upgraded') {
    parts.push(lbl.leadUpgraded)
  } else if (entry.leadDecision === 'downgraded') {
    parts.push(lbl.leadDowngraded)
  } else if (entry.leadDecision === 'confirmed') {
    parts.push(lbl.leadConfirmed)
  } else if (entry.validity === 'confirmed') {
    parts.push(lbl.confirmed)
  } else {
    parts.push(lbl.pending)
  }
  if (Array.isArray(entry.mergedFrom) && entry.mergedFrom.length > 0) {
    parts.push(lbl.leadMergedFrom(entry.mergedFrom.join(', ')))
  }
  if (entry.disposition === 'to_fix') parts.push(lbl.toFix)
  else if (entry.disposition === 'fixed') parts.push(lbl.fixed)
  else if (entry.disposition === 'deferred') parts.push(lbl.deferred)
  else if (entry.disposition === 'accepted_risk') parts.push(lbl.acceptedRisk)

  if (entry.verification === 'passed') parts.push(lbl.passed)
  else if (entry.verification === 'failed') parts.push(lbl.failed)
  else if (entry.requiresVerification) parts.push(lbl.unverified)

  const reason = entry.dispositionReason || entry.leadReason || entry.validityReason || entry.verificationReason
  const base = parts.join(' · ')
  return reason ? `${base} (${truncateInline(reason, 90)})` : base
}

function reviewerContributionSummary(run: Run, slotLabels: Map<ReviewerSlotId, string>, str: ReviewDocStrings): string {
  if (!run.findingsLedger || run.findingsLedger.entries.length === 0) return ''
  const stats = computeReviewerContributions(run.findingsLedger, run.launched.map(item => slotKeyOf(item)))
  if (stats.length === 0) return ''
  return stats
    .map(st => str.reviewerContribEntry(slotLabels.get(st.slotId) ?? st.slotId, st.reported, st.uniqueConfirmed))
    .join(' · ')
}

function formatManualExtensionsText(run: Run, str: ReviewDocStrings): string {
  if (!Array.isArray(run.manualExtensions) || run.manualExtensions.length === 0) return ''
  const exts = run.manualExtensions
  const steps: number[] = [exts[0].fromMaxRounds]
  for (const e of exts) {
    if (steps[steps.length - 1] !== e.toMaxRounds) steps.push(e.toMaxRounds)
  }
  const chain = steps.join(' → ')
  const last = exts[exts.length - 1]
  return str.manualExtensionSummary(exts.length, chain, last.remainingHigh, last.remainingMedium)
}

function formatManualContinuationsText(run: Run, str: ReviewDocStrings): string {
  if (!Array.isArray(run.manualContinuations) || run.manualContinuations.length === 0) return ''
  const conts = run.manualContinuations
  const steps: string[] = [`R${conts[0].fromRound}`]
  let withNotes = 0
  for (const c of conts) {
    const label = `R${c.toRound}`
    if (steps[steps.length - 1] !== label) steps.push(label)
    if (c.hasOwnerNotes) withNotes++
  }
  return str.manualContinuationSummary(conts.length, steps.join(' → '), withNotes)
}

function relativeArtifactPath(reportDir: string, targetPath: string): string {
  const rel = path.relative(reportDir, targetPath).replace(/\\/g, '/')
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel
  return path.basename(targetPath)
}

export function computeSummaryFingerprint(run: Run): string {
  const gate = evaluateGate(run)
  const sessions = countClosedSessions(run)
  const evidenceTs = latestEvidenceTimestamp(run)
  const coveragePairs = run.launched
    .filter(x => x.stage === 'reportReady')
    .map(x => [slotKeyOf(x), x.coverage?.status ?? 'undeclared', (x.coverage?.skipped || []).length])
  const ledgerDigest = run.findingsLedger
    ? {
        leadReviewer: run.findingsLedger.leadReviewer ?? '',
        leadConfirmationStatus: run.findingsLedger.leadConfirmationStatus ?? '',
        missingSlots: run.findingsLedger.missingVerificationSlots ?? [],
        missingIds: run.findingsLedger.missingVerificationIssueIds ?? [],
        entries: run.findingsLedger.entries.map(e => [
          e.issueId,
          e.severity,
          e.originalSeverity ?? '',
          e.leadRank ?? 0,
          e.mergedInto ?? '',
          (e.mergedFrom || []).join(','),
          e.leadRejectionCategory ?? '',
          e.leadRevisedSummary ?? '',
          e.leadRecommendedFix ?? '',
          e.validity,
          e.validityActor ?? '',
          e.validityReason ?? '',
          e.withdrawnWithEvidence ? 1 : 0,
          e.disposition,
          e.dispositionActor ?? '',
          e.dispositionReason ?? '',
          e.verification,
          e.leadDecision ?? '',
          e.leadSeverity ?? '',
          e.leadReason ?? '',
          e.missingEvidence ? 1 : 0,
          e.requiresVerification ? 1 : 0,
          e.sources.join(',')
        ])
      }
    : null
  const fixQueueState = Array.isArray(run.fixHandoff?.queue)
    ? run.fixHandoff.queue.map(s => [
        slotKeyOf(s),
        s.phase,
        s.revertedAt ?? 0,
        s.filesChanged ?? -1,
        s.testsPassed ?? null,
        s.reason ?? ''
      ])
    : []
  return digest(
    JSON.stringify({
      runId: run.runId,
      round: run.round,
      maxRounds: run.maxRounds,
      manualContinueRound: run.manualContinueRound ?? 0,
      manualExtensionsCount: Array.isArray(run.manualExtensions) ? run.manualExtensions.length : 0,
      verdict: gate.verdict,
      reason: gate.reason,
      counts: [gate.high, gate.medium, gate.low, gate.info, gate.parsedCount, gate.unparsedCount ?? 0],
      unparsedSlots: gate.unparsedSlots ?? [],
      missingVerificationSlots: gate.missingVerificationSlots ?? [],
      missingVerificationIssueIds: gate.missingVerificationIssueIds ?? [],
      verifiedBlockingCount: gate.verifiedBlockingCount ?? null,
      trackedBlockingCount: gate.trackedBlockingCount ?? null,
      ledgerDigest,
      coverageStatus: gate.coverageStatus ?? 'notApplicable',
      coveragePairs,
      needsNextRound: gate.needsNextRound,
      fixPhase: run.fixHandoff?.phase ?? null,
      fixReason: run.fixHandoff?.reason ?? '',
      fixNextRunId: run.fixHandoff?.nextRunId ?? '',
      fixHaltSource: run.fixHandoff?.haltSource ?? '',
      fixQueueState,
      leadReviewer: run.leadReviewer ?? '',
      leadPhase: run.leadConfirmation?.phase ?? null,
      leadCounts: run.leadConfirmation
        ? [
            run.leadConfirmation.confirmedCount ?? 0,
            run.leadConfirmation.upgradedCount ?? 0,
            run.leadConfirmation.mergedCount ?? 0,
            run.leadConfirmation.rejectedCount ?? 0,
            run.leadConfirmation.prunedUnreasonableCount ?? 0,
            run.leadConfirmation.downgradedCount ?? 0,
            run.leadConfirmation.addedCount ?? 0
          ]
        : null,
      leadSummary: run.leadConfirmation?.summary ?? '',
      leadArchRec: run.leadConfirmation?.architectureRecommendation ?? null,
      leadError: run.leadConfirmation?.error ?? '',
      fixPlanPhase: run.fixPlanConfirmation?.phase ?? null,
      fixPlanAttempt: run.fixPlanConfirmation?.attempt ?? 0,
      fixPlanConfirmers: run.fixPlanConfirmation?.confirmers ?? [],
      fixPlanError: run.fixPlanConfirmation?.error ?? '',
      stopRequestedAt: run.stopRequestedAt ?? 0,
      stopReason: run.stopReason ?? '',
      stalledAt: run.stalledAt ?? 0,
      convergenceHalted: run.convergenceHalted
        ? [
            run.convergenceHalted.reason,
            run.convergenceHalted.previousRound,
            run.convergenceHalted.previousBlocking,
            run.convergenceHalted.currentBlocking
          ]
        : null,
      reconciledCoordinatorUpdatedAt: run.reconciledCoordinatorUpdatedAt ?? 0,
      userSignOffAt: run.userSignOff?.signedOffAt ?? 0,
      userSignOffReason: run.userSignOff?.reason ?? '',
      convergenceLocked: isRunConvergenceLocked(run),
      previousBlockingCount: run.previousBlockingCount ?? null,
      singleReviewerUnverifiedFix: isSingleReviewerUnverifiedFix(run),
      retryOfRunId: run.retryOfRunId ?? '',
      carriedForwardSlots: (run.carriedForwardSlots ?? []).map(c => c.slotId),
      architectureLensPairs:
        run.reviewMode === 'architecture' || isIntraRoundArchCrossReviewEnabled(run) || Boolean(run.architectureCrossReview)
          ? run.launched.map(x => {
              const lensReport = x.architectureLensReport
              const cross = x.crossReview
              return [
                slotKeyOf(x),
                resolveItemArchitectureLens(run, x) ?? '',
                cross?.simplerAlternative ?? lensReport?.simplerAlternative ?? '',
                cross?.falsificationCondition ?? lensReport?.falsificationCondition ?? '',
                cross ? (cross.converged ? '1' : '0') : '',
                cross?.agreements?.length ?? 0,
                cross?.disagreements?.length ?? 0,
                cross?.additions?.length ?? 0,
                Array.isArray(cross?.issueResolutions)
                  ? cross.issueResolutions.map(r => `${r.issueId}:${r.stance}:${r.severity ?? ''}`).join(',')
                  : ''
              ]
            })
          : [],
      architectureCrossReview:
        run.architectureCrossReview
          ? [
              run.architectureCrossReview.phase,
              run.architectureCrossReview.round,
              run.architectureCrossReview.maxRounds,
              (run.architectureCrossReview.convergedSlots ?? []).join(','),
              (run.architectureCrossReview.unconvergedSlots ?? []).join(','),
              run.architectureCrossReview.nextRunId ?? '',
              (run.architectureCrossReview.openDisagreementTopics ?? []).join('|')
            ]
          : null,
      manualContinuations:
        Array.isArray(run.manualContinuations) && run.manualContinuations.length > 0
          ? run.manualContinuations.map(c => [c.fromRound, c.toRound, c.hasOwnerNotes ? 1 : 0])
          : [],
      evidenceTs,
      sessionsClosed: sessions.closed
    })
  )
}

export function buildRunSummaryMarkdown(
  run: Run,
  uiLocale: SupportedUiLocale = 'en',
  options?: { summaryUpdatedAt?: number }
): string {
  const str = reviewDocStrings(uiLocale)
  const isArch = run.reviewMode === 'architecture'
  const gate = evaluateGate(run)
  const stats = computeRunSummaryVerdict(run)
  const sessions = countClosedSessions(run)
  const plan = resolveEffectiveFixPlan(run)
  const slotLabels = buildSlotLabelMap(run)
  const modeLabel = isArch
    ? (plan.executor !== 'none'
        ? str.modes.architectureAutoFix
        : isArchitectureCrossReviewEnabled(run)
          ? str.modes.architectureCrossReview
          : str.modes.architecture)
    : run.fixedBy
      ? str.modes.crossReview
      : plan.executor === 'origin'
        ? str.modes.singleAuthorFix
        : plan.executor === 'reviewer'
          ? (plan.hasIndependentReReview ? str.modes.multiFix : str.modes.singleDirectFix)
          : str.modes.readOnly

  const summaryUpdatedAt = options?.summaryUpdatedAt ?? Date.now()
  const headerJson = JSON.stringify({
    runId: run.runId,
    ...(isArch ? { reviewMode: 'architecture' } : {}),
    round: run.round,
    maxRounds: run.maxRounds,
    verdict: stats.verdict,
    reason: gate.reason,
    final: stats.verdict !== 'IN_PROGRESS',
    handoffPhase: run.fixHandoff?.phase ?? null,
    ...(run.leadReviewer ? { leadReviewer: run.leadReviewer } : {}),
    ...(run.leadConfirmation ? { leadConfirmationPhase: run.leadConfirmation.phase } : {}),
    ...(run.fixPlanConfirmation ? { fixPlanConfirmationPhase: run.fixPlanConfirmation.phase, fixPlanAttempt: run.fixPlanConfirmation.attempt } : {}),
    ...(run.architectureCrossReview ? { archCrossReviewPhase: run.architectureCrossReview.phase } : {}),
    ...(run.reconciledCoordinatorUpdatedAt !== undefined
      ? { reconciledCoordinatorUpdatedAt: run.reconciledCoordinatorUpdatedAt }
      : {}),
    ...(Array.isArray(run.manualExtensions) && run.manualExtensions.length > 0
      ? { manualExtensionsCount: run.manualExtensions.length }
      : {}),
    ...(Array.isArray(run.manualContinuations) && run.manualContinuations.length > 0
      ? { manualContinuationsCount: run.manualContinuations.length }
      : {}),
    runRevision: run.revision,
    summaryUpdatedAt,
    high: stats.high,
    medium: stats.medium,
    low: stats.low,
    info: stats.info,
    sessionsClosed: sessions.closed
  })

  const lines: string[] = [
    `<!-- reviewdock-run-summary ${headerJson} -->`,
    isArch
      ? str.architectureSummaryTitle(run.project, run.round, run.maxRounds)
      : str.summaryTitle(run.project, run.round, run.maxRounds),
    '',
    str.overviewHeading,
    '',
    `| ${str.fieldHeader} | ${str.valueHeader} |`,
    '| --- | --- |',
    `| ${str.verdictField} | **${stats.verdict}** (${stats.high}H / ${stats.medium}M / ${stats.low}L / ${stats.info}I) |`,
    `| ${str.branchWorkspaceField} | \`${run.branch || '(detached)'}\` · \`${run.workspacePath}\` |`,
    `| ${str.modeField} | ${modeLabel} |`,
    `| ${str.roundRunIdField} | ${run.round} / ${run.maxRounds} · \`${run.runId}\` |`,
    `| ${str.lineupField} | expected: \`${run.expected.join(', ')}\` · actual: \`${run.actual.join(', ') || '-'}\`${run.failed.length ? ` · failed: \`${run.failed.join(', ')}\`` : ''} |`,
    `| ${str.sessionCleanupField} | ${sessions.totalOwned > 0 ? `${sessions.closed} / ${sessions.totalOwned}` : str.noneNeeded} |`
  ]
  if (run.coordinator) {
    const defaultSurface = run.coordinator.strategy === 'focused-chat' ? 'chat' : 'terminal'
    const coordLabel = run.coordinator.reusedExisting
      ? str.reusedCoordinator(run.coordinator.agent || defaultSurface, defaultSurface)
      : str.singleCoordinator(run.coordinator.agent || 'agent')
    lines.push(`| ${str.orchestrationField} | ${coordLabel}${run.coordinator.orchestrationRunId ? ` · \`${run.coordinator.orchestrationRunId}\`` : ''} |`)
  }
  if (run.resolvedScopeSummary) {
    lines.push(`| ${str.reviewScopeField} | \`${truncateInline(run.resolvedScopeSummary, 160)}\` |`)
  }
  if (Array.isArray(run.designDocs) && run.designDocs.length > 0) {
    const docSummary = run.designDocs
      .map(d => `\`${d.relPath || d.name}\`${d.isExternal ? ' (external snapshot)' : ''}`)
      .join(', ')
    lines.push(`| Design docs | ${docSummary} |`)
  }
  const nonDesignModified = Array.from(
    new Set(
      (run.fixHandoff?.queue ?? []).flatMap(s => Array.isArray(s.nonDesignFilesModified) ? s.nonDesignFilesModified : [])
    )
  )
  if (nonDesignModified.length > 0) {
    lines.push(`| Design-only guardrail warning | Non-design file(s) modified: \`${nonDesignModified.slice(0, 6).join('`, `')}${nonDesignModified.length > 6 ? ', …' : ''}\` — review or Undo patch immediately |`)
  }
  if (run.focus) {
    lines.push(`| ${str.focusField} | ${truncateInline(run.focus, 200)} |`)
  }
  const manualExtText = formatManualExtensionsText(run, str)
  if (manualExtText) {
    lines.push(`| ${str.manualExtensionsField} | ${manualExtText} |`)
  }
  const manualContText = formatManualContinuationsText(run, str)
  if (manualContText) {
    lines.push(`| ${str.manualContinuationsField} | ${manualContText} |`)
  }
  if (run.stopRequestedAt) {
    lines.push(`| ${str.stoppedField} | ${new Date(run.stopRequestedAt).toISOString()} |`)
  }
  const elapsedSummary = reviewerElapsedSummary(run, slotLabels, str)
  if (elapsedSummary) {
    lines.push(`| ${str.elapsedField} | ${elapsedSummary} |`)
  }
  const carriedForwardSummary = buildCarriedForwardSummaryText(run, slotLabels, str)
  if (carriedForwardSummary) {
    lines.push(`| ${str.carriedForwardField} | ${carriedForwardSummary} |`)
  }
  const archLensesSummary = buildArchitectureLensesSummaryText(run, slotLabels, str)
  if (archLensesSummary) {
    lines.push(`| ${str.archLensesField} | ${archLensesSummary} |`)
  }
  const archCrossReviewOutcome = formatArchitectureCrossReviewOutcome(run, str)
  if (archCrossReviewOutcome) {
    lines.push(`| ${str.archCrossReviewField} | ${archCrossReviewOutcome} |`)
  }
  const contribSummary = reviewerContributionSummary(run, slotLabels, str)
  if (contribSummary) {
    lines.push(`| ${str.reviewerContribField} | ${contribSummary} |`)
  }
  if (run.leadReviewer) {
    const leadLabel = slotLabels.get(run.leadReviewer) ?? run.leadReviewer
    const lc = run.leadConfirmation
    if (lc?.phase === 'confirmed') {
      lines.push(
        `| ${str.leadReviewerField} | ${str.leadConfirmedSummary(leadLabel, lc.confirmedCount ?? 0, lc.rejectedCount ?? 0, lc.downgradedCount ?? 0, lc.addedCount ?? 0, lc.upgradedCount ?? 0, lc.mergedCount ?? 0, lc.prunedUnreasonableCount ?? 0)} |`
      )
    } else if (lc?.phase === 'unparsed' || lc?.phase === 'failed' || gate.reason === 'leadConfirmationUnparsed') {
      lines.push(`| ${str.leadReviewerField} | **${str.leadUnparsedNotice(leadLabel, lc?.error)}** |`)
    } else if (lc?.phase === 'confirming' || lc?.phase === 'pending') {
      lines.push(`| ${str.leadReviewerField} | \`${leadLabel}\` · ${str.leadConfirmingTag} |`)
    } else {
      lines.push(`| ${str.leadReviewerField} | \`${leadLabel}\` |`)
    }
  }
  if (run.fixPlanConfirmation && run.fixPlanConfirmation.phase !== 'skipped') {
    const fp = run.fixPlanConfirmation
    const confirmerLabels = (fp.confirmers ?? []).map(s => `\`${slotLabels.get(s) ?? s}\``).join(', ') || '-'
    const statusText = str.fixPlanStatusText(fp.phase, confirmerLabels, fp.attempt || 1, fp.maxAttempts || 2)
    const errSuffix = fp.error && (fp.phase === 'rejected' || fp.phase === 'unparsed' || fp.phase === 'failed')
      ? ` — ${truncateInline(fp.error, 200)}`
      : ''
    lines.push(`| ${str.fixPlanField} | ${statusText}${errSuffix} |`)
  }
  if (gate.unparsedSlots && gate.unparsedSlots.length > 0) {
    const unparsedLabels = gate.unparsedSlots.map(s => `\`${slotLabels.get(s) ?? s}\``).join(', ')
    lines.push(`| ${str.unparsedReportField} | **${str.unparsedReportNotice(unparsedLabels)}** |`)
  }
  if (gate.missingVerificationSlots && gate.missingVerificationSlots.length > 0) {
    const missSlots = gate.missingVerificationSlots.map(s => `\`${slotLabels.get(s) ?? s}\``).join(', ')
    const missIds = (gate.missingVerificationIssueIds || []).map(id => `\`${id}\``).join(', ') || '-'
    lines.push(`| ${str.missingVerificationField} | **${str.missingVerificationNotice(missSlots, missIds)}** |`)
  }
  const showCoverage = runRequiresCoverageDeclaration(run) && run.launched.some(x => x.stage === 'reportReady')
  let hasIncompleteCoverage = false
  if (showCoverage) {
    const covParts: string[] = []
    for (const item of run.launched) {
      if (item.stage !== 'reportReady') continue
      const label = slotLabels.get(slotKeyOf(item)) ?? item.agent
      const cov = item.coverage
      if (cov?.status === 'complete') {
        covParts.push(`\`${label}\`: ${str.coverageComplete}`)
      } else if (cov?.status === 'partial') {
        hasIncompleteCoverage = true
        const skippedStr = (cov.skipped || [])
          .slice(0, 6)
          .map(s => (s.reason ? `\`${s.path}\` (${truncateInline(s.reason, 60)})` : `\`${s.path}\``))
          .join(', ')
        covParts.push(skippedStr ? `\`${label}\`: ${str.coveragePartial} (${skippedStr})` : `\`${label}\`: ${str.coveragePartial}`)
      } else {
        hasIncompleteCoverage = true
        covParts.push(`\`${label}\`: ${str.coverageUndeclared}`)
      }
    }
    if (covParts.length > 0) {
      const covSummary = covParts.join(' · ')
      lines.push(
        `| ${str.coverageField} | ${gate.reason === 'incompleteCoverage' ? `**${str.coverageIncompleteNote(covSummary)}**` : covSummary} |`
      )
    }
  }
  if (run.fixHandoff?.phase === 'skipped' && (gate.blocking > 0 || gate.anyBlockedVerdict)) {
    const dismissReason = run.fixHandoff.reason || run.fixHandoff.queue?.find(s => s.phase === 'skipped' && s.reason)?.reason
    lines.push(`| ${str.rejectedFindingsField} | **${str.rejectedFindingsNotice(dismissReason ? truncateInline(dismissReason, 200) : undefined)}** |`)
  }
  if (gate.reason === 'userSignedOff' && run.userSignOff) {
    const signIso = new Date(run.userSignOff.signedOffAt).toISOString().replace(/\.\d{3}Z$/, 'Z')
    lines.push(`| ${str.userSignOffField} | **${str.userSignOffSummary(signIso, run.userSignOff.reason ? truncateInline(run.userSignOff.reason, 200) : undefined)}** |`)
  }
  if (
    isRunConvergenceLocked(run) &&
    run.findingsLedger &&
    typeof gate.trackedBlockingCount === 'number' &&
    gate.trackedBlockingCount > 0 &&
    stats.verdict !== 'IN_PROGRESS'
  ) {
    lines.push(
      `| ${str.regressionNoticeField} | ${str.regressionVerifiedProgress(gate.verifiedBlockingCount ?? 0, gate.trackedBlockingCount)} |`
    )
  } else if (isRunConvergenceLocked(run) && (stats.verdict === 'PASS' || stats.verdict === 'PASS_WITH_NOTES')) {
    const regNote =
      typeof run.previousBlockingCount === 'number' && run.previousBlockingCount > 0
        ? str.regressionVerifiedWithCount(run.previousBlockingCount)
        : str.regressionVerifiedGeneric
    lines.push(`| ${str.regressionNoticeField} | ${regNote} |`)
  }
  if (isSingleReviewerUnverifiedFix(run)) {
    lines.push(`| ${str.unverifiedFixField} | **${str.unverifiedFixNotice}** |`)
  }
  if (run.convergenceHalted) {
    const ch = run.convergenceHalted
    const filesNote = ch.files && ch.files.length > 0 ? ` · ${ch.files.slice(0, 3).map(f => `\`${f}\``).join(', ')}` : ''
    const haltText = str.convergenceHaltText(
      ch.reason === 'oscillation',
      ch.previousRound,
      ch.previousBlocking,
      run.round,
      ch.currentBlocking,
      filesNote
    )
    lines.push(`| ${str.convergenceHaltField} | **${haltText}** |`)
  }
  if (hasIncompleteCoverage) {
    lines.push('', `> ${str.coverageIncompleteTip}`)
  }

  lines.push(
    '',
    str.reviewerResultsHeading,
    '',
    str.reviewerTableHeader,
    '| --- | --- | --- | --- | --- | --- |'
  )
  for (const item of run.launched) {
    const sKey = slotKeyOf(item)
    const reviewerLabel = slotLabels.get(sKey) ?? item.agent
    const modelStr = [item.effective.model || item.requested.model || 'default', item.effective.effort || item.requested.effort].filter(Boolean).join(' · ')
    const f = item.findings
    const verdictStr = item.stage === 'reportReady'
      ? (isUnparsedNonBlockedReport(item) ? 'UNPARSED' : (f?.verdict?.toUpperCase() || 'REPORT'))
      : item.status.toUpperCase()
    const countsStr = f?.parsed ? `${f.high} / ${f.medium} / ${f.low} / ${f.info}` : '-'
    const closeStr = item.carriedForward
      ? str.carriedForwardTag
      : formatCloseStatusLabel(item.sessionCloseStatus, item.agent, uiLocale)
    const relReport = relativeArtifactPath(run.reportDir, item.reportPath)
    const lensId = resolveItemArchitectureLens(run, item)
    const lensSuffix = lensId ? ` (${str.archLensNames[lensId]})` : ''
    lines.push(`| \`${reviewerLabel}\`${lensSuffix} | ${modelStr} | ${verdictStr} | ${countsStr} | ${closeStr} | [\`${relReport}\`](./${relReport}) |`)
  }

  const deduped = Array.isArray(run.dedupedFindings) && run.dedupedFindings.length > 0
    ? run.dedupedFindings
    : recomputeRunDedupedFindings(run)
  const ledgerEntries = run.findingsLedger && Array.isArray(run.findingsLedger.entries) && run.findingsLedger.entries.length > 0
    ? sortLedgerEntriesByPriority(run.findingsLedger.entries)
    : null
  if (ledgerEntries) {
    lines.push(
      '',
      str.dedupedFindingsHeading,
      '',
      str.ledgerTableHeader,
      '| --- | --- | --- | --- | --- | --- |'
    )
    for (const e of ledgerEntries) {
      const idCell = typeof e.leadRank === 'number' ? `#${e.leadRank} · \`${e.issueId}\`` : `\`${e.issueId}\``
      const sev = formatSeverityDisplay(e)
      const loc = e.file ? `\`${e.file}${e.line && e.line > 0 ? ':' + e.line : ''}\`` : '-'
      const noEvBadge = e.missingEvidence ? ` \`[${str.noEvidenceTag}]\`` : ''
      const title = truncateInline(e.title, 130).replace(/\|/g, '\\|') + noEvBadge
      const stateStr = formatLedgerEntryState(e, str).replace(/\|/g, '\\|')
      const consensus = e.sources.length >= 2 ? `**${e.sources.length}x** · ` : ''
      const sourcesStr = e.sources.map(s => `\`${slotLabels.get(s) ?? s}\``).join(', ')
      lines.push(`| ${idCell} | ${sev} | ${loc} | ${title} | ${stateStr} | ${consensus}${sourcesStr} |`)
    }
  } else if (deduped.length > 0) {
    lines.push(
      '',
      str.dedupedFindingsHeading,
      '',
      str.dedupedTableHeader,
      '| --- | --- | --- | --- |'
    )
    for (const f of deduped.slice(0, 30)) {
      const sev = f.severity.toUpperCase()
      const loc = f.file ? `\`${f.file}${f.line && f.line > 0 ? ':' + f.line : ''}\`` : '-'
      const title = truncateInline(f.title, 140).replace(/\|/g, '\\|')
      const consensus = f.sources.length >= 2 ? `**${f.sources.length}x** · ` : ''
      const sourcesStr = f.sources.map(s => `\`${slotLabels.get(s) ?? s}\``).join(', ')
      lines.push(`| **${sev}** | ${loc} | ${title} | ${consensus}${sourcesStr} |`)
    }
  } else {
    lines.push('', str.keyDigestHeading, '')
    for (const item of run.launched) {
      const sKey = slotKeyOf(item)
      const raw = item.stage === 'reportReady' ? readTextPrefix(item.reportPath, MAX_REPORT_PARSE_BYTES) : ''
      const highlights = raw ? extractConciseReportHighlights(raw, SUMMARY_MAX_HIGHLIGHTS_PER_REPORT) : []
      lines.push(`### ${slotLabels.get(sKey) ?? item.agent}`)
      if (highlights.length > 0) {
        for (const h of highlights) lines.push(`- ${h}`)
      } else if (item.error) {
        lines.push(`- ${str.noteLabel}: ${truncateInline(item.error, 200)}`)
      } else if (item.stage === 'reportReady') {
        lines.push(str.noBlockingIssues)
      } else {
        lines.push(str.reportNotAvailable)
      }
      lines.push('')
    }
  }

  const renderLeadRecommendationSections = (
    leadArchRec: NonNullable<NonNullable<Run['leadConfirmation']>['architectureRecommendation']>,
    includeLeadSummaryQuote: boolean
  ) => {
    if (includeLeadSummaryQuote && run.leadConfirmation?.summary) {
      const leadLabel = slotLabels.get(run.leadConfirmation.slotId) ?? run.leadConfirmation.slotId
      lines.push(`> **${leadLabel}**: ${truncateInline(run.leadConfirmation.summary, 360)}`, '')
    }
    if (leadArchRec.confirmedOptimizations && leadArchRec.confirmedOptimizations.length > 0) {
      lines.push(str.leadArchConfirmedOptHeading)
      for (const opt of leadArchRec.confirmedOptimizations) lines.push(`- ${opt}`)
      lines.push('')
    }
    if (leadArchRec.adjudicatedDisagreements && leadArchRec.adjudicatedDisagreements.length > 0) {
      lines.push(str.leadArchAdjudicatedHeading)
      for (const d of leadArchRec.adjudicatedDisagreements) {
        lines.push(`- **${d.topic}**: ${d.resolution}${d.rationale ? ` — ${d.rationale}` : ''}`)
      }
      lines.push('')
    }
    if (leadArchRec.rejectedProposals && leadArchRec.rejectedProposals.length > 0) {
      lines.push(str.leadArchRejectedHeading)
      for (const rp of leadArchRec.rejectedProposals) {
        const catPrefix = rp.category ? `**[${str.ledgerStateLabels.leadRejectionCategories[rp.category]}]** ` : ''
        lines.push(`- ${catPrefix}${rp.proposal}${rp.reason ? ` — ${rp.reason}` : ''}`)
      }
      lines.push('')
    }
    if (leadArchRec.remainingTradeOffs && leadArchRec.remainingTradeOffs.length > 0) {
      lines.push(str.leadArchTradeOffsHeading)
      for (const to of leadArchRec.remainingTradeOffs) lines.push(`- [ ] ${to}`)
      lines.push('')
    }
    if (leadArchRec.simplerAlternative || leadArchRec.falsificationCondition) {
      lines.push(str.archAlternativesHeading)
      if (leadArchRec.simplerAlternative) lines.push(`- **${str.archSimplerAltLabel}**: ${leadArchRec.simplerAlternative}`)
      if (leadArchRec.falsificationCondition) lines.push(`- **${str.archFalsificationLabel}**: ${leadArchRec.falsificationCondition}`)
      lines.push('')
    }
  }

  const hasLeadRecommendationContent = (
    rec: NonNullable<Run['leadConfirmation']>['architectureRecommendation'] | undefined
  ): rec is NonNullable<NonNullable<Run['leadConfirmation']>['architectureRecommendation']> =>
    Boolean(
      rec &&
      ((rec.confirmedOptimizations && rec.confirmedOptimizations.length > 0) ||
        (rec.adjudicatedDisagreements && rec.adjudicatedDisagreements.length > 0) ||
        (rec.rejectedProposals && rec.rejectedProposals.length > 0) ||
        (rec.remainingTradeOffs && rec.remainingTradeOffs.length > 0) ||
        Boolean(rec.simplerAlternative) ||
        Boolean(rec.falsificationCondition))
    )

  if (!isArch && run.leadConfirmation && (run.leadConfirmation.phase === 'confirmed' || run.leadConfirmation.phase === 'unparsed' || run.leadConfirmation.phase === 'failed')) {
    const lc = run.leadConfirmation
    const leadLabel = slotLabels.get(lc.slotId) ?? lc.slotId
    lines.push('', str.leadConfirmationHeading, '')
    if (lc.phase === 'confirmed') {
      lines.push(
        `- ${str.leadConfirmedSummary(leadLabel, lc.confirmedCount ?? 0, lc.rejectedCount ?? 0, lc.downgradedCount ?? 0, lc.addedCount ?? 0, lc.upgradedCount ?? 0, lc.mergedCount ?? 0, lc.prunedUnreasonableCount ?? 0)}`
      )
      if (lc.summary) lines.push(`- ${truncateInline(lc.summary, 300)}`)
      if (ledgerEntries) {
        const mergedItems = ledgerEntries.filter(e => e.leadDecision === 'merged' && e.mergedInto)
        if (mergedItems.length > 0) {
          const mergedDesc = mergedItems
            .map(e => `\`${e.issueId}\` → \`${e.mergedInto}\`${e.leadReason ? ` (${truncateInline(e.leadReason, 80)})` : ''}`)
            .join('; ')
          lines.push(`- **${str.leadMergedSummaryLabel}**: ${mergedDesc}`)
        }
        const prunedItems = ledgerEntries.filter(
          e => e.leadDecision === 'rejected' && e.validityActor !== 'user' && e.dispositionActor !== 'user'
        )
        if (prunedItems.length > 0) {
          const prunedDesc = prunedItems
            .map(e => {
              const cat = e.leadRejectionCategory
                ? str.ledgerStateLabels.leadRejectionCategories[e.leadRejectionCategory]
                : str.ledgerStateLabels.leadRejected
              return `\`${e.issueId}\` [${cat}]${e.leadReason ? `: ${truncateInline(e.leadReason, 80)}` : ''}`
            })
            .join('; ')
          lines.push(`- **${str.leadPrunedSummaryLabel}**: ${prunedDesc}`)
        }
      }
      if (hasLeadRecommendationContent(lc.architectureRecommendation)) {
        lines.push('', str.leadArchRecommendationHeading, '')
        renderLeadRecommendationSections(lc.architectureRecommendation, false)
      }
    } else {
      lines.push(`- **${str.leadUnparsedNotice(leadLabel, lc.error)}**`)
    }
    const leadRel = path.relative(run.reportDir, lc.reportPath).replace(/\\/g, '/')
    if (leadRel && !leadRel.startsWith('..') && hasSafeRunArtifact(run.reportDir, leadRel)) {
      lines.push(`- ${str.leadConfirmationReportLabel}: [\`${leadRel}\`](./${leadRel})`)
    }
  }

  const collectCrossReviewHighlights = (): string[] => {
    const out: string[] = []
    for (const item of run.launched) {
      if (item.stage !== 'reportReady') continue
      const cross = resolveItemCrossReview(run, item)
      if (!cross) continue
      const sKey = slotKeyOf(item)
      const label = slotLabels.get(sKey) ?? item.agent
      const parts: string[] = []
      if (cross.agreements.length > 0) {
        parts.push(`**${str.archAgreementsLabel}**: ${cross.agreements.slice(0, 3).map(a => truncateInline(a, 120)).join('; ')}`)
      }
      const materialDisagreements = cross.disagreements.filter(d => d.material !== false)
      if (materialDisagreements.length > 0) {
        parts.push(`**${str.archDisagreementsLabel}**: ${materialDisagreements.slice(0, 3).map(d => truncateInline(d.topic, 120)).join('; ')}`)
      }
      if (cross.additions.length > 0) {
        parts.push(`**${str.archAdditionsLabel}**: ${cross.additions.slice(0, 2).map(a => truncateInline(a, 120)).join('; ')}`)
      }
      if (parts.length > 0) {
        out.push(`- **\`${label}\`** — ${parts.join(' · ')}`)
      }
    }
    return out
  }

  const collectAlternativeReflections = (): string[] => {
    const out: string[] = []
    for (const item of run.launched) {
      if (item.stage !== 'reportReady') continue
      const crossMeta = resolveItemCrossReview(run, item)
      const reportMeta = resolveItemArchitectureLensReport(run, item)
      const simplerAlternative = crossMeta?.simplerAlternative ?? reportMeta?.simplerAlternative
      const falsificationCondition = crossMeta?.falsificationCondition ?? reportMeta?.falsificationCondition
      if (!simplerAlternative && !falsificationCondition) continue
      const sKey = slotKeyOf(item)
      const label = slotLabels.get(sKey) ?? item.agent
      const lensId = resolveItemArchitectureLens(run, item) ?? reportMeta?.lens
      const lensTag = lensId ? ` (${str.archLensNames[lensId]})` : ''
      const details: string[] = []
      if (simplerAlternative) {
        details.push(`**${str.archSimplerAltLabel}**: ${truncateInline(simplerAlternative, 260)}`)
      }
      if (falsificationCondition) {
        details.push(`**${str.archFalsificationLabel}**: ${truncateInline(falsificationCondition, 260)}`)
      }
      out.push(`- **\`${label}\`**${lensTag} — ${details.join(' · ')}`)
    }
    return out
  }

  if (!isArch && run.architectureCrossReview && !run.leadReviewer) {
    const crossHighlights = collectCrossReviewHighlights()
    const altReflections = collectAlternativeReflections()
    const consensusEntries = (ledgerEntries ?? []).filter(
      e => e.validity === 'confirmed' && !e.withdrawnWithEvidence && e.validityActor !== 'user'
    )
    const withdrawnEntries = (ledgerEntries ?? []).filter(
      e => e.validity === 'rejected' && e.withdrawnWithEvidence === true
    )
    const downgradedEntries = (ledgerEntries ?? []).filter(
      e => Boolean(e.originalSeverity && e.originalSeverity !== e.severity && e.validity !== 'rejected')
    )
    const disputedEntries = (ledgerEntries ?? []).filter(e => e.validity === 'disputed')
    const openTopics = run.architectureCrossReview.openDisagreementTopics ?? []
    const hasUnifiedCrossSection =
      crossHighlights.length > 0 ||
      altReflections.length > 0 ||
      consensusEntries.length > 0 ||
      withdrawnEntries.length > 0 ||
      downgradedEntries.length > 0 ||
      disputedEntries.length > 0 ||
      openTopics.length > 0
    if (hasUnifiedCrossSection) {
      lines.push('', str.archSynthesisHeading, '')
      if (consensusEntries.length > 0) {
        lines.push(str.archConsensusHeading)
        for (const e of consensusEntries.slice(0, 12)) {
          const loc = e.file ? ` \`${e.file}${e.line && e.line > 0 ? ':' + e.line : ''}\`` : ''
          lines.push(`- **[${e.severity.toUpperCase()}]** \`${e.issueId}\`${loc} ${truncateInline(e.title, 140)}`)
        }
        lines.push('')
      }
      if (withdrawnEntries.length > 0 || downgradedEntries.length > 0) {
        lines.push(str.archCrossReviewHighlightsHeading)
        for (const e of withdrawnEntries.slice(0, 10)) {
          lines.push(
            `- \`${e.issueId}\` (${str.ledgerStateLabels.withdrawn}): ${truncateInline(e.title, 120)}${e.validityReason ? ` — ${truncateInline(e.validityReason, 120)}` : ''}`
          )
        }
        for (const e of downgradedEntries.slice(0, 10)) {
          lines.push(
            `- \`${e.issueId}\` (${String(e.originalSeverity).toUpperCase()} → ${e.severity.toUpperCase()}): ${truncateInline(e.title, 120)}${e.validityReason ? ` — ${truncateInline(e.validityReason, 120)}` : ''}`
          )
        }
        lines.push('')
      }
      if (disputedEntries.length > 0 || openTopics.length > 0) {
        lines.push(str.archDivergentHeading)
        for (const e of disputedEntries.slice(0, 10)) {
          lines.push(
            `- [ ] **[${e.severity.toUpperCase()}]** \`${e.issueId}\` ${truncateInline(e.title, 130)}${e.validityReason ? ` — ${truncateInline(e.validityReason, 140)}` : ''}`
          )
        }
        for (const topic of openTopics.slice(0, 10)) {
          lines.push(`- [ ] ${truncateInline(topic, 180)}`)
        }
        lines.push('')
      }
      if (crossHighlights.length > 0) {
        if (withdrawnEntries.length === 0 && downgradedEntries.length === 0) {
          lines.push(str.archCrossReviewHighlightsHeading)
        }
        lines.push(...crossHighlights, '')
      }
      if (altReflections.length > 0) {
        lines.push(str.archAlternativesHeading, ...altReflections, '')
      }
    }
  }

  if (isArch) {
    const archBrief = readSafeArchitectureBrief(run.reportDir)
    const leadArchRec = run.leadConfirmation?.phase === 'confirmed' ? run.leadConfirmation.architectureRecommendation : undefined
    lines.push('', leadArchRec ? str.leadArchRecommendationHeading : str.archSynthesisHeading, '')
    if (leadArchRec) {
      renderLeadRecommendationSections(leadArchRec, true)
    } else if (archBrief) {
      // Embed the coordinator-authored 3-section architecture-brief.md deterministically so post-session-close
      // rewrites of review-summary.md and LATEST-SUMMARY.md always preserve it without write races.
      const normalizedBody = archBrief.content
        .replace(/^<!--[\s\S]*?-->\s*/g, '')
        .replace(/^#\s+[^\r\n]+\r?\n+/, '')
        .trim()
      lines.push(normalizedBody || archBrief.content)
    } else {
      const isSingleReviewer = run.expected.length <= 1 && run.launched.length <= 1
      if (isSingleReviewer) {
        lines.push(`> ${str.archSingleReviewerNote}`, '')
      }
      const consensusItems = deduped.filter(f => f.sources.length >= 2)
      const singleSourceBlocking = deduped.filter(f => f.sources.length < 2 && (f.severity === 'high' || f.severity === 'medium'))
      const blockingItems = deduped.filter(f => f.severity === 'high' || f.severity === 'medium')

      lines.push(str.archConsensusHeading)
      if (isSingleReviewer) {
        lines.push(`- ${str.archSingleReviewerNote}`)
      } else if (consensusItems.length > 0) {
        for (const f of consensusItems.slice(0, 12)) {
          const loc = f.file ? ` \`${f.file}${f.line && f.line > 0 ? ':' + f.line : ''}\`` : ''
          const srcs = f.sources.map(s => `\`${slotLabels.get(s) ?? s}\``).join(', ')
          lines.push(`- **[${f.severity.toUpperCase()} · ${f.sources.length}x]**${loc} ${truncateInline(f.title, 140)} (${srcs})`)
        }
      } else {
        lines.push(str.archNoConsensusItems)
      }

      lines.push('', str.archDivergentHeading)
      if (isSingleReviewer) {
        lines.push(str.archSingleDivergentFallback)
      } else if (singleSourceBlocking.length > 0) {
        for (const f of singleSourceBlocking.slice(0, 10)) {
          const loc = f.file ? ` \`${f.file}${f.line && f.line > 0 ? ':' + f.line : ''}\`` : ''
          const srcs = f.sources.map(s => `\`${slotLabels.get(s) ?? s}\``).join(', ')
          lines.push(`- **[${f.severity.toUpperCase()}]**${loc} ${truncateInline(f.title, 140)} (${srcs})`)
        }
      } else {
        lines.push(str.archDivergentFallback)
      }

      lines.push('', str.archOpenDecisionsHeading)
      if (blockingItems.length > 0) {
        for (const f of blockingItems.slice(0, 12)) {
          const loc = f.file ? ` \`${f.file}${f.line && f.line > 0 ? ':' + f.line : ''}\`` : ''
          lines.push(`- [ ] **[${f.severity.toUpperCase()}]**${loc} ${truncateInline(f.title, 140)}`)
        }
      } else if (stats.blocking > 0 || stats.verdict === 'BLOCKED') {
        lines.push(str.archOpenDecisionsUnparsedBlocking(stats.blocking))
      } else {
        lines.push(str.archOpenDecisionsClean)
      }
      const crossHighlights = collectCrossReviewHighlights()
      if (crossHighlights.length > 0) {
        lines.push('', str.archCrossReviewHighlightsHeading, ...crossHighlights)
      }
    }
    if (run.architectureCrossReview?.nextRunId) {
      lines.push('', str.archNextCrossReviewLabel(run.architectureCrossReview.nextRunId))
    }
    const lensReflections = collectAlternativeReflections()
    if (lensReflections.length > 0) {
      lines.push('', str.archAlternativesHeading, ...lensReflections)
    }
    lines.push('')
  }

  if (run.fixHandoff) {
    const steps: CrFixStep[] = Array.isArray(run.fixHandoff.queue) && run.fixHandoff.queue.length > 0
      ? run.fixHandoff.queue
      : [{
          agent: run.fixHandoff.fixer,
          phase: run.fixHandoff.phase === 'fixApplied' || run.fixHandoff.phase === 'reReviewTriggered' || run.fixHandoff.phase === 'completed'
            ? 'fixed'
            : run.fixHandoff.phase === 'skipped'
              ? 'skipped'
              : run.fixHandoff.phase === 'halted'
                ? 'halted'
                : run.fixHandoff.phase === 'failed'
                  ? 'failed'
                  : run.fixHandoff.phase === 'stopped'
                    ? 'stopped'
                    : 'fixing',
          reportPath: run.fixHandoff.reportPath,
          filesChanged: run.fixHandoff.filesChanged,
          testsPassed: run.fixHandoff.testsPassed,
          reason: run.fixHandoff.reason,
          error: run.fixHandoff.error
        }]
    lines.push('', str.selfFixHeading, '')
    for (const step of steps) {
      const relFix = relativeArtifactPath(run.reportDir, step.reportPath)
      const relPatch = step.patchPath ? relativeArtifactPath(run.reportDir, step.patchPath) : ''
      const metaParts = [
        `status=${step.revertedAt ? 'reverted' : step.phase}`,
        Array.isArray(step.ownedIssueIds) && step.ownedIssueIds.length > 0 ? `issues=${step.ownedIssueIds.join(',')}` : '',
        step.filesChanged !== undefined ? `files=${step.filesChanged}` : '',
        step.testsPassed !== undefined ? `tests=${step.testsPassed ? 'pass' : 'fail'}` : '',
        `${str.sessionLabel}=${formatCloseStatusLabel(step.sessionCloseStatus, step.agent, uiLocale)}`
      ].filter(Boolean).join(' · ')
      const patchLink = relPatch ? ` · [\`${relPatch}\`](./${relPatch})` : ''
      const stepKey = slotKeyOf(step)
      const stepLabel = slotLabels.get(stepKey) ?? stepKey
      lines.push(`### ${stepLabel} (${metaParts}) · [\`${relFix}\`](./${relFix})${patchLink}`)
      const rawFix = readTextPrefix(step.reportPath, MAX_REPORT_PARSE_BYTES)
      const fixHighlights = rawFix ? extractConciseReportHighlights(rawFix, SUMMARY_MAX_HIGHLIGHTS_PER_FIX) : []
      if (fixHighlights.length > 0) {
        for (const h of fixHighlights) lines.push(`- ${h}`)
      } else if (step.reason) {
        lines.push(`- ${truncateInline(step.reason, 200)}`)
      } else if (step.error) {
        lines.push(`- ${truncateInline(step.error, 200)}`)
      } else {
        lines.push(str.noFixSummaryYet)
      }
      lines.push('')
    }
    if (run.fixHandoff.nextRunId) {
      lines.push(str.nextCrossReviewLabel(run.fixHandoff.nextRunId), '')
    }
  }

  lines.push(str.artifactsHeading, '')
  const isInPlaceExtended = Boolean(
    typeof run.manualContinueRound === 'number' &&
    run.manualContinueRound === run.round
  )
  const resolvedLeadArtifact = resolveLeadConfirmationFilePath(run.reportDir, {
    round: run.round,
    ...(isInPlaceExtended ? { strictRoundSubdir: true } : {})
  })
  if (resolvedLeadArtifact) {
    const relLead = path.relative(run.reportDir, resolvedLeadArtifact).replace(/\\/g, '/')
    if (relLead && !relLead.startsWith('..')) {
      lines.push(`- ${str.leadConfirmationReportLabel}: [\`${relLead}\`](./${relLead})`)
    }
  }
  const activePlanDir = isInPlaceExtended ? path.join(run.reportDir, `round-${run.round}`) : run.reportDir
  const fixPlanArtifact = resolveRegularFileInsideDir(
    run.reportDir,
    run.fixPlanConfirmation?.planPath || path.join(activePlanDir, FIX_PLAN_FILENAME)
  )
  if (fixPlanArtifact) {
    const relPlan = path.relative(run.reportDir, fixPlanArtifact.path).replace(/\\/g, '/')
    if (relPlan && !relPlan.startsWith('..')) {
      lines.push(`- ${str.fixPlanDocLabel}: [\`${relPlan}\`](./${relPlan})`)
    }
  }
  for (const confirmer of run.fixPlanConfirmation?.confirmers ?? []) {
    const apprArtifact = resolveRegularFileInsideDir(
      run.reportDir,
      path.join(activePlanDir, resolveFixPlanApprovalFileName(confirmer))
    )
    if (apprArtifact) {
      const relAppr = path.relative(run.reportDir, apprArtifact.path).replace(/\\/g, '/')
      if (relAppr && !relAppr.startsWith('..')) {
        lines.push(`- ${str.fixPlanDocLabel} (${slotLabels.get(confirmer) ?? confirmer}): [\`${relAppr}\`](./${relAppr})`)
      }
    }
  }
  if (hasSafeRunArtifact(run.reportDir, 'architecture-brief.md')) {
    lines.push(`- ${str.architectureBriefLabel}: [\`architecture-brief.md\`](./architecture-brief.md)`)
  }
  if (hasSafeRunArtifact(run.reportDir, 'proposal-brief.md')) {
    lines.push(`- ${str.proposalBriefLabel}: [\`proposal-brief.md\`](./proposal-brief.md)`)
  }
  if (hasSafeRunArtifact(run.reportDir, 'revised-proposal.md')) {
    lines.push(`- Revised proposal: [\`revised-proposal.md\`](./revised-proposal.md)`)
  }
  if (Array.isArray(run.proposalSnapshots)) {
    for (const snap of run.proposalSnapshots) {
      if (snap.diffPath) {
        const relDiff = path.relative(run.reportDir, snap.diffPath).replace(/\\/g, '/')
        if (relDiff && !relDiff.startsWith('..') && resolveRegularFileInsideDir(run.reportDir, snap.diffPath)) {
          lines.push(`- Proposal diff (R${snap.round}): [\`${relDiff}\`](./${relDiff})`)
        }
      }
    }
  }
  if (Array.isArray(run.designDocs)) {
    for (const doc of run.designDocs) {
      if (doc.snapshotPath) {
        const relSnap = path.relative(run.reportDir, doc.snapshotPath).replace(/\\/g, '/')
        if (relSnap && !relSnap.startsWith('..') && resolveRegularFileInsideDir(run.reportDir, doc.snapshotPath)) {
          lines.push(`- Design doc (${doc.relPath || doc.name}): [\`${relSnap}\`](./${relSnap})`)
        }
      } else if (doc.relPath || doc.inputPath) {
        lines.push(`- Design doc (${doc.name}): \`${doc.relPath || doc.inputPath}\``)
      }
    }
  }
  if (hasSafeRunArtifact(run.reportDir, FINDINGS_LEDGER_FILENAME)) {
    lines.push(`- ${str.ledgerFindingsHeading.replace(/^#+\s*/, '')}: [\`${FINDINGS_LEDGER_FILENAME}\`](./${FINDINGS_LEDGER_FILENAME})`)
  }
  if (!run.clientRequestId.startsWith('external-')) {
    lines.push(`- ${str.runMetadataLabel}: [\`run-meta.json\`](./run-meta.json)`)
  }
  lines.push(`- ${str.projectHistoryLabel}: [\`HISTORY.md\`](../HISTORY.md)`)
  lines.push('')
  return lines.join('\n')
}

function buildHistoryEntryMarkdown(run: Run, uiLocale: SupportedUiLocale): string {
  const str = reviewDocStrings(uiLocale)
  const gate = evaluateGate(run)
  const stats = computeRunSummaryVerdict(run)
  const sessions = countClosedSessions(run)
  const slotLabels = buildSlotLabelMap(run)
  const iso = new Date(run.completedAt || resolveActiveRunStartedAt(run) || Date.now()).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const startMarker = `<!-- reviewdock-run:${run.runId} -->`
  const endMarker = `<!-- /reviewdock-run:${run.runId} -->`

  const topHighlights: string[] = []
  const deduped = Array.isArray(run.dedupedFindings) && run.dedupedFindings.length > 0
    ? run.dedupedFindings
    : recomputeRunDedupedFindings(run)
  const historyLedgerEntries =
    run.findingsLedger && Array.isArray(run.findingsLedger.entries) && run.findingsLedger.entries.length > 0
      ? sortLedgerEntriesByPriority(run.findingsLedger.entries)
      : null
  if (historyLedgerEntries) {
    // Preserve ranked/active findings first while keeping user-triaged, Lead-curated, and disputed entries visible.
    const mustPreserve = historyLedgerEntries.filter(
      e =>
        (e.validity === 'rejected' && e.validityActor === 'user') ||
        e.disposition === 'accepted_risk' ||
        e.leadDecision === 'rejected' ||
        e.leadDecision === 'merged' ||
        e.leadDecision === 'upgraded' ||
        e.leadDecision === 'downgraded' ||
        e.validity === 'disputed' ||
        (e.validity === 'rejected' && !e.withdrawnWithEvidence)
    )
    const remaining = historyLedgerEntries.filter(e => !mustPreserve.includes(e))
    const selectedSet = new Set([...remaining.slice(0, 4), ...mustPreserve])
    const selected = historyLedgerEntries.filter(e => selectedSet.has(e)).slice(0, Math.max(4, mustPreserve.length))
    for (const e of selected) {
      const rankPrefix = typeof e.leadRank === 'number' ? `#${e.leadRank} · ` : ''
      const sevText = e.originalSeverity && e.originalSeverity !== e.severity
        ? `**[${e.severity.toUpperCase()} (${capSeverity(e.originalSeverity)} → ${capSeverity(e.severity)})]**`
        : `**[${e.severity.toUpperCase()}]**`
      const loc = e.file ? ` \`${e.file}${e.line && e.line > 0 ? ':' + e.line : ''}\`` : ''
      const noEv = e.missingEvidence ? ` [${str.noEvidenceTag}]` : ''
      const stateStr = formatLedgerEntryState(e, str)
      const srcStr = e.sources.map(s => slotLabels.get(s) ?? s).join('+')
      topHighlights.push(`${rankPrefix}\`${e.issueId}\` ${sevText}${loc} ${truncateInline(e.title, 110)}${noEv} — ${stateStr} (${srcStr})`)
    }
  } else if (deduped.length > 0) {
    for (const f of deduped.slice(0, 4)) {
      const loc = f.file ? ` \`${f.file}${f.line && f.line > 0 ? ':' + f.line : ''}\`` : ''
      const srcStr = f.sources.map(s => slotLabels.get(s) ?? s).join('+')
      topHighlights.push(`**[${f.severity.toUpperCase()}]**${loc} ${truncateInline(f.title, 130)} (${srcStr})`)
    }
  } else {
    for (const item of run.launched) {
      if (topHighlights.length >= 4) break
      if (item.stage !== 'reportReady') continue
      const sKey = slotKeyOf(item)
      const hs = extractConciseReportHighlights(readTextPrefix(item.reportPath, MAX_REPORT_PARSE_BYTES), 2)
      for (const h of hs) {
        topHighlights.push(`\`${slotLabels.get(sKey) ?? item.agent}\`: ${h}`)
        if (topHighlights.length >= 4) break
      }
    }
  }

  const archPrefix = run.reviewMode === 'architecture' ? `[${str.historyArchitectureTag}] ` : ''
  const lines: string[] = [
    startMarker,
    `## ${iso} · ${archPrefix}${str.historyRoundLabel(run.round, run.maxRounds)} · ${stats.verdict} (${stats.high}H / ${stats.medium}M / ${stats.low}L)`,
    `- **${str.historyBranchLabel}**: \`${run.branch || '(detached)'}\` · **${str.historyReviewersLabel}**: \`${run.expected.join(', ')}\` · **${str.historyClosedLabel}**: ${sessions.closed}/${sessions.totalOwned} · [${str.historySummaryLinkLabel}](./${run.runId}/review-summary.md)`
  ]
  if (run.coordinator) {
    const defaultSurface = run.coordinator.strategy === 'focused-chat' ? 'chat' : 'terminal'
    const coordLabel = run.coordinator.reusedExisting
      ? str.reusedCoordinator(run.coordinator.agent || defaultSurface, defaultSurface)
      : str.singleCoordinator(run.coordinator.agent || 'agent')
    lines.push(`- **${str.historyOrchestrationLabel}**: ${coordLabel}${run.coordinator.orchestrationRunId ? ` · \`${run.coordinator.orchestrationRunId}\`` : ''}`)
  }
  if (run.resolvedScopeSummary) {
    lines.push(`- **${str.historyScopeLabel}**: \`${truncateInline(run.resolvedScopeSummary, 140)}\``)
  }
  if (run.focus) {
    lines.push(`- **${str.historyFocusLabel}**: ${truncateInline(run.focus, 140)}`)
  }
  const historyManualExt = formatManualExtensionsText(run, str)
  if (historyManualExt) {
    lines.push(`- **${str.historyManualExtensionsLabel}**: ${historyManualExt}`)
  }
  const historyManualCont = formatManualContinuationsText(run, str)
  if (historyManualCont) {
    lines.push(`- **${str.historyManualContinuationsLabel}**: ${historyManualCont}`)
  }
  const historyElapsed = reviewerElapsedSummary(run, slotLabels, str)
  if (historyElapsed) {
    lines.push(`- **${str.historyElapsedLabel}**: ${historyElapsed}`)
  }
  const historyCarried = buildCarriedForwardSummaryText(run, slotLabels, str)
  if (historyCarried) {
    lines.push(`- **${str.historyCarriedForwardLabel}**: ${historyCarried}`)
  }
  const historyArchLenses = buildArchitectureLensesSummaryText(run, slotLabels, str)
  if (historyArchLenses) {
    lines.push(`- **${str.historyArchLensesLabel}**: ${historyArchLenses}`)
  }
  const historyArchOutcome = formatArchitectureCrossReviewOutcome(run, str)
  if (historyArchOutcome) {
    const nextRef = run.architectureCrossReview?.nextRunId ? ` → \`${run.architectureCrossReview.nextRunId}\`` : ''
    lines.push(`- **${str.historyArchOutcomeLabel}**: ${historyArchOutcome}${nextRef}`)
  }
  const historyContrib = reviewerContributionSummary(run, slotLabels, str)
  if (historyContrib) {
    lines.push(`- **${str.historyReviewerContribLabel}**: ${historyContrib}`)
  }
  if (run.leadConfirmation) {
    const lc = run.leadConfirmation
    const leadLabel = slotLabels.get(lc.slotId) ?? lc.slotId
    if (lc.phase === 'confirmed') {
      lines.push(
        `- **${str.historyLeadConfirmationLabel}**: ${str.leadConfirmedSummary(leadLabel, lc.confirmedCount ?? 0, lc.rejectedCount ?? 0, lc.downgradedCount ?? 0, lc.addedCount ?? 0, lc.upgradedCount ?? 0, lc.mergedCount ?? 0, lc.prunedUnreasonableCount ?? 0)}`
      )
    } else if (lc.phase === 'unparsed' || lc.phase === 'failed') {
      lines.push(`- **${str.historyLeadConfirmationLabel}**: ${str.leadUnparsedNotice(leadLabel, lc.error)}`)
    }
  }
  for (const h of topHighlights) {
    lines.push(`- ${h}`)
  }
  if (gate.reason === 'userSignedOff' && run.userSignOff) {
    const signIso = new Date(run.userSignOff.signedOffAt).toISOString().replace(/\.\d{3}Z$/, 'Z')
    lines.push(`- **${str.historyUserSignOffLabel}**: ${str.userSignOffSummary(signIso, run.userSignOff.reason ? truncateInline(run.userSignOff.reason, 140) : undefined)}`)
  }
  if (
    isRunConvergenceLocked(run) &&
    run.findingsLedger &&
    typeof gate.trackedBlockingCount === 'number' &&
    gate.trackedBlockingCount > 0 &&
    stats.verdict !== 'IN_PROGRESS'
  ) {
    lines.push(`- **${str.historyRegressionNoteLabel}**: ${str.regressionVerifiedProgress(gate.verifiedBlockingCount ?? 0, gate.trackedBlockingCount)}`)
  } else if (isRunConvergenceLocked(run) && (stats.verdict === 'PASS' || stats.verdict === 'PASS_WITH_NOTES')) {
    const regNote =
      typeof run.previousBlockingCount === 'number' && run.previousBlockingCount > 0
        ? str.regressionVerifiedWithCount(run.previousBlockingCount)
        : str.regressionVerifiedGeneric
    lines.push(`- **${str.historyRegressionNoteLabel}**: ${regNote}`)
  }
  if (isSingleReviewerUnverifiedFix(run)) {
    lines.push(`- **${str.historyUnverifiedFixLabel}**: ${str.unverifiedFixNotice}`)
  }
  if (run.fixHandoff?.queue?.length) {
    const slotLabels = buildSlotLabelMap(run)
    const fixSummary = run.fixHandoff.queue
      .map(s => {
        const sKey = slotKeyOf(s)
        return `${slotLabels.get(sKey) ?? sKey}:${s.phase}${s.filesChanged !== undefined ? `(${s.filesChanged}f)` : ''}`
      })
      .join(', ')
    lines.push(`- **${str.historySelfFixLabel}**: ${fixSummary}${run.fixHandoff.nextRunId ? ` → \`${run.fixHandoff.nextRunId}\`` : ''}`)
  }
  lines.push(endMarker)
  return lines.join('\n')
}

function upsertProjectHistoryMarkdown(bucketDir: string, run: Run, uiLocale: SupportedUiLocale): string {
  const historyPath = path.join(bucketDir, 'HISTORY.md')
  const header = reviewDocStrings(uiLocale).historyHeader(run.project)

  const newEntry = buildHistoryEntryMarkdown(run, uiLocale)
  const existingBlocks: Array<{ runId: string; text: string }> = []
  try {
    const info = fs.lstatSync(historyPath, { throwIfNoEntry: false })
    if (info?.isFile()) {
      const existing = fs.readFileSync(historyPath, 'utf8')
      const re = /<!-- reviewdock-run:([^\s>]+) -->[\s\S]*?<!-- \/reviewdock-run:\1 -->/g
      let m: RegExpExecArray | null
      while ((m = re.exec(existing)) !== null) {
        if (m[1] !== run.runId) existingBlocks.push({ runId: m[1], text: m[0] })
      }
    }
  } catch {
    // Recreate cleanly if unreadable
  }

  const combined = [newEntry, ...existingBlocks.map(b => b.text)].slice(0, HISTORY_MAX_ENTRIES)
  atomicWriteFile(historyPath, header + combined.join('\n\n') + '\n')
  return historyPath
}

export function writeRunSummaryArtifacts(
  run: Run,
  uiLocale: SupportedUiLocale = 'en',
  options?: { updateLatest?: boolean }
): {
  summaryDocPath: string
  historyDocPath: string
  updatedAt: number
  summaryFingerprint: string
} {
  const reportDir = assertReportDirInsideRoot(run.reportDir)
  const bucketDir = path.dirname(reportDir)
  assertReportDirInsideRoot(bucketDir)
  const updatedAt = Date.now()
  const summaryFingerprint = computeSummaryFingerprint(run)
  const markdown = buildRunSummaryMarkdown(run, uiLocale, { summaryUpdatedAt: updatedAt })
  const summaryDocPath = path.join(reportDir, 'review-summary.md')
  atomicWriteFile(summaryDocPath, markdown)
  const shouldUpdateLatest = options?.updateLatest ?? (!run.fixHandoff?.nextRunId && !run.architectureCrossReview?.nextRunId)
  if (shouldUpdateLatest) {
    const latestSummaryPath = path.join(bucketDir, 'LATEST-SUMMARY.md')
    atomicWriteFile(latestSummaryPath, markdown)
  }
  const historyDocPath = upsertProjectHistoryMarkdown(bucketDir, run, uiLocale)
  return { summaryDocPath, historyDocPath, updatedAt, summaryFingerprint }
}

export function readRunReportDocument(
  run: Run,
  options: {
    kind: 'summary' | 'brief' | 'lead' | 'fixPlan' | 'proposal' | 'proposalDiff' | 'designDoc' | 'report' | 'agent' | 'crossReview' | 'notes' | 'fix' | 'patch' | 'history'
    docId?: string
    agent?: ReviewerSlotId
    slotId?: ReviewerSlotId
    targetRunId?: string
    targetReportDir?: string
    targetRound?: number
  }
): CrReadReportResult {
  let reportDir: string
  let bucketDir: string
  try {
    reportDir = assertReportDirInsideRoot(run.reportDir)
    bucketDir = assertReportDirInsideRoot(path.dirname(reportDir))
  } catch (err) {
    return { ok: false, error: String((err as Error)?.message || err) }
  }

  const targetSlot = options.slotId ?? options.agent

  // Whitelisted historical-round reader when `targetRound` is explicitly provided.
  if (options.targetRound !== undefined) {
    const node = resolveLineageNodeForReport(run, {
      targetRound: options.targetRound,
      ...(options.targetRunId ? { targetRunId: options.targetRunId } : {})
    })
    if (!node) {
      return { ok: false, error: `Requested round ${String(options.targetRound)} is not part of this review lineage` }
    }
    const nodeArtifactDir = assertReportDirInsideRoot(node.artifactDir)
    const nodeParentDir = assertReportDirInsideRoot(node.parentRunDir)

    type ResolvedHistDoc = CrReportDocEntry & { fullPath: string }
    const histDocs: ResolvedHistDoc[] = []
    const seenHist = new Set<string>()
    const pushHist = (doc: ResolvedHistDoc) => {
      if (seenHist.has(doc.id)) return
      seenHist.add(doc.id)
      histDocs.push(doc)
    }

    // 1. Summary doc (archived round-snapshots/review-summary-r<k>.md or matching root review-summary.md)
    const archivedSum = resolveRegularFileInsideDir(nodeParentDir, frozenReviewSummaryPath(nodeParentDir, node.round))
    let summaryInfo = archivedSum
    if (!summaryInfo) {
      const rootSum = resolveRegularFileInsideDir(nodeParentDir, path.join(nodeParentDir, 'review-summary.md'))
      if (rootSum) {
        const hdrMatch = readTextPrefix(rootSum.path, 2048).match(/<!--\s*reviewdock-run-summary\s+(\{[\s\S]*?\})\s*-->/i)
        let matchesRound = node.storageKind === 'sibling'
        if (hdrMatch?.[1]) {
          try {
            const parsedHdr = JSON.parse(hdrMatch[1]) as { round?: unknown }
            if (typeof parsedHdr.round === 'number') matchesRound = parsedHdr.round === node.round
          } catch { /* ignore */ }
        }
        if (matchesRound) summaryInfo = rootSum
      }
    }
    if (summaryInfo) {
      pushHist({
        id: 'summary',
        kind: 'summary',
        fileName: path.basename(summaryInfo.path),
        mtimeMs: summaryInfo.mtimeMs,
        size: summaryInfo.size,
        fullPath: summaryInfo.path
      })
    }

    // 2. Architecture brief / lead confirmation / proposal / owner notes
    const briefInfo = resolveRegularFileInsideDir(nodeArtifactDir, path.join(nodeArtifactDir, 'architecture-brief.md'))
    if (briefInfo) {
      pushHist({ id: 'brief', kind: 'brief', fileName: path.basename(briefInfo.path), mtimeMs: briefInfo.mtimeMs, size: briefInfo.size, fullPath: briefInfo.path })
    }
    const leadInfo = resolveRegularFileInsideDir(nodeArtifactDir, path.join(nodeArtifactDir, LEAD_CONFIRMATION_FILENAME))
    if (leadInfo) {
      const leadSlotId = run.leadReviewer
      pushHist({
        id: 'lead',
        kind: 'lead',
        ...(leadSlotId ? { agent: baseAgentOf(leadSlotId), slotId: leadSlotId } : {}),
        fileName: path.basename(leadInfo.path),
        mtimeMs: leadInfo.mtimeMs,
        size: leadInfo.size,
        fullPath: leadInfo.path
      })
    }
    const histFixPlanInfo = resolveRegularFileInsideDir(nodeArtifactDir, path.join(nodeArtifactDir, FIX_PLAN_FILENAME))
    if (histFixPlanInfo) {
      pushHist({
        id: 'fixPlan',
        kind: 'fixPlan',
        fileName: path.basename(histFixPlanInfo.path),
        mtimeMs: histFixPlanInfo.mtimeMs,
        size: histFixPlanInfo.size,
        fullPath: histFixPlanInfo.path
      })
    }
    const propInfo =
      resolveRegularFileInsideDir(nodeArtifactDir, path.join(nodeArtifactDir, 'revised-proposal.md')) ??
      resolveRegularFileInsideDir(nodeArtifactDir, path.join(nodeArtifactDir, 'proposal-brief.md'))
    if (propInfo) {
      pushHist({ id: 'proposal', kind: 'proposal', fileName: path.basename(propInfo.path), mtimeMs: propInfo.mtimeMs, size: propInfo.size, fullPath: propInfo.path })
    }
    // Owner notes: prefer outgoing round-<k+1>/owner-notes.md (notes passed from round k -> k+1), else incoming round-<k>/owner-notes.md
    const notesInfo =
      resolveRegularFileInsideDir(nodeParentDir, path.join(nodeParentDir, `round-${node.round + 1}`, 'owner-notes.md')) ??
      resolveRegularFileInsideDir(nodeArtifactDir, path.join(nodeArtifactDir, 'owner-notes.md'))
    if (notesInfo) {
      pushHist({ id: 'notes', kind: 'notes', fileName: path.basename(notesInfo.path), mtimeMs: notesInfo.mtimeMs, size: notesInfo.size, fullPath: notesInfo.path })
    }

    // 3. Scan directory for reviewer reports, cross-review reports, fix summaries, and patches
    let dirFiles: string[] = []
    try { dirFiles = fs.readdirSync(nodeArtifactDir).sort() } catch { dirFiles = [] }
    const slotLabels = buildSlotLabelMap(run)

    const discoveredAgentSlots: ReviewerSlotId[] = []
    for (const name of dirFiles) {
      const m = name.match(/^([a-z0-9_-]+)-review\.md$/)
      if (m && isValidReviewerSlotId(m[1]) && !discoveredAgentSlots.includes(m[1])) {
        discoveredAgentSlots.push(m[1])
      }
    }
    for (const sKey of discoveredAgentSlots) {
      const info = resolveRegularFileInsideDir(nodeArtifactDir, path.join(nodeArtifactDir, `${sKey}-review.md`))
      if (info) {
        pushHist({
          id: `agent:${sKey}`,
          kind: 'agent',
          agent: baseAgentOf(sKey),
          ...(isExtraSlotId(sKey) ? { slotId: sKey } : {}),
          ...(slotLabels.get(sKey) ? { displayLabel: slotLabels.get(sKey) } : {}),
          fileName: path.basename(info.path),
          mtimeMs: info.mtimeMs,
          size: info.size,
          fullPath: info.path
        })
      }
      const crossInfo = resolveRegularFileInsideDir(nodeArtifactDir, path.join(nodeArtifactDir, `${sKey}-cross-review.md`))
      if (crossInfo) {
        pushHist({
          id: `crossReview:${sKey}`,
          kind: 'crossReview',
          agent: baseAgentOf(sKey),
          ...(isExtraSlotId(sKey) ? { slotId: sKey } : {}),
          ...(slotLabels.get(sKey) ? { displayLabel: slotLabels.get(sKey) } : {}),
          fileName: path.basename(crossInfo.path),
          mtimeMs: crossInfo.mtimeMs,
          size: crossInfo.size,
          fullPath: crossInfo.path
        })
      }
    }

    for (const name of dirFiles) {
      const fm = name.match(/^fix-summary-([a-z0-9_-]+)\.md$/)
      if (fm && isValidReviewerSlotId(fm[1])) {
        const sKey = fm[1]
        const info = resolveRegularFileInsideDir(nodeArtifactDir, path.join(nodeArtifactDir, name))
        if (info) {
          pushHist({
            id: `fix:${sKey}`,
            kind: 'fix',
            agent: baseAgentOf(sKey),
            ...(isExtraSlotId(sKey) ? { slotId: sKey } : {}),
            ...(slotLabels.get(sKey) ? { displayLabel: slotLabels.get(sKey) } : {}),
            fileName: path.basename(info.path),
            mtimeMs: info.mtimeMs,
            size: info.size,
            fullPath: info.path
          })
        }
      }
    }

    for (const name of dirFiles) {
      if (!/^fix-[a-z0-9_-]+\.patch$/i.test(name)) continue
      const info = resolveRegularFileInsideDir(nodeArtifactDir, path.join(nodeArtifactDir, name))
      if (!info) continue
      let patchSlot: ReviewerSlotId | undefined
      const revMatch = name.match(/^fix-reviewer-([a-z0-9_-]+)\.patch$/i)
      const directMatch = name.match(/^fix-([a-z0-9_-]+)\.patch$/i)
      if (revMatch && isValidReviewerSlotId(revMatch[1])) patchSlot = revMatch[1]
      else if (directMatch && directMatch[1] !== 'origin' && isValidReviewerSlotId(directMatch[1])) patchSlot = directMatch[1]
      const docId = patchSlot ? `patch:${patchSlot}` : 'patch:origin'
      pushHist({
        id: docId,
        kind: 'patch',
        ...(patchSlot ? { agent: baseAgentOf(patchSlot), ...(isExtraSlotId(patchSlot) ? { slotId: patchSlot } : {}) } : {}),
        ...(patchSlot && slotLabels.get(patchSlot) ? { displayLabel: slotLabels.get(patchSlot) } : {}),
        fileName: path.basename(info.path),
        mtimeMs: info.mtimeMs,
        size: info.size,
        fullPath: info.path
      })
    }

    let selectedHist: ResolvedHistDoc | undefined
    if (options.kind === 'agent') {
      if (!targetSlot || !isValidReviewerSlotId(targetSlot)) return { ok: false, error: 'Invalid reviewer agent' }
      selectedHist = histDocs.find(d => d.id === `agent:${targetSlot}`)
      if (!selectedHist) return { ok: false, error: 'Report file is not ready yet' }
    } else if (options.kind === 'fix') {
      if (targetSlot) {
        if (!isValidReviewerSlotId(targetSlot)) return { ok: false, error: 'Invalid fixer agent' }
        selectedHist = histDocs.find(d => d.id === `fix:${targetSlot}`)
      } else {
        selectedHist = histDocs.find(d => d.kind === 'fix')
      }
      if (!selectedHist) return { ok: false, error: 'Fix summary file is not available for this round' }
    } else if (options.kind === 'patch') {
      if (targetSlot && isValidReviewerSlotId(targetSlot)) {
        selectedHist =
          histDocs.find(d => d.id === `patch:${targetSlot}`) ??
          histDocs.find(d => d.fileName === resolveFixPatchFileName('reviewer', targetSlot)) ??
          histDocs.find(d => d.id === 'patch:origin') ??
          histDocs.find(d => d.kind === 'patch')
      } else {
        selectedHist = histDocs.find(d => d.id === 'patch:origin') ?? histDocs.find(d => d.kind === 'patch')
      }
      if (!selectedHist) return { ok: false, error: 'Patch file is not available for this round' }
    } else if (options.kind === 'crossReview') {
      if (!targetSlot || !isValidReviewerSlotId(targetSlot)) return { ok: false, error: 'Invalid reviewer agent' }
      selectedHist = histDocs.find(d => d.id === `crossReview:${targetSlot}`)
      if (!selectedHist) return { ok: false, error: 'Cross-review report file is not available for this round' }
    } else if (options.kind === 'notes') {
      selectedHist = histDocs.find(d => d.id === 'notes')
      if (!selectedHist) return { ok: false, error: 'Owner notes file is not available for this round' }
    } else if (options.kind === 'brief') {
      selectedHist = histDocs.find(d => d.id === 'brief')
      if (!selectedHist) return { ok: false, error: 'Architecture brief is not available for this round' }
    } else if (options.kind === 'lead') {
      selectedHist = histDocs.find(d => d.id === 'lead')
      if (!selectedHist) return { ok: false, error: 'Lead confirmation report is not available for this round' }
    } else if (options.kind === 'fixPlan') {
      selectedHist = histDocs.find(d => d.id === 'fixPlan') ?? histDocs.find(d => d.kind === 'fixPlan')
      if (!selectedHist) return { ok: false, error: 'Fix plan document is not available for this round' }
    } else if (options.kind === 'proposal') {
      selectedHist = histDocs.find(d => d.id === 'proposal')
      if (!selectedHist) return { ok: false, error: 'Proposal brief is not available for this round' }
    } else if (options.kind === 'summary') {
      selectedHist = histDocs.find(d => d.kind === 'summary') || histDocs.find(d => d.kind === 'agent') || histDocs[0]
    } else {
      selectedHist = histDocs.find(d => d.kind === 'agent') || histDocs.find(d => d.kind === 'summary') || histDocs[0]
    }

    if (!selectedHist) {
      return { ok: false, error: 'No review report file is available for this round' }
    }
    try {
      const { content, truncated } = readBoundedUtf8(selectedHist.fullPath, MAX_READER_BYTES)
      return {
        ok: true,
        activeId: selectedHist.id,
        fileName: selectedHist.fileName,
        content,
        truncated,
        docs: histDocs.map(({ fullPath: _ignore, ...entry }) => entry)
      }
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message || err) }
    }
  }

  // Support reading a historical round's fix summary when clicking a cross-round fixHistory entry (M8).
  if (options.kind === 'fix' && (options.targetRunId || options.targetReportDir)) {
    if (!targetSlot || !isValidReviewerSlotId(targetSlot)) {
      return { ok: false, error: 'Invalid fixer agent' }
    }
    const matchedHistory = Array.isArray(run.fixHistory)
      ? run.fixHistory.find(
          h =>
            slotKeyOf(h) === targetSlot &&
            ((options.targetRunId && h.runId === options.targetRunId) ||
              (options.targetReportDir && h.reportDir === options.targetReportDir))
        )
      : undefined
    const candidateDir = matchedHistory?.reportDir || options.targetReportDir || (options.targetRunId ? path.join(bucketDir, path.basename(options.targetRunId)) : undefined)
    if (candidateDir) {
      try {
        const safeTargetDir = assertReportDirInsideRoot(candidateDir)
        const isValidSameRunRoundSubdir =
          safeTargetDir === reportDir ||
          (path.dirname(safeTargetDir) === reportDir && /^round-\d+$/i.test(path.basename(safeTargetDir)))
        if (path.dirname(safeTargetDir) !== bucketDir && !isValidSameRunRoundSubdir) {
          return { ok: false, error: 'Target report directory does not belong to this project bucket' }
        }
        const fixInfo = resolveRegularFileInsideDir(safeTargetDir, matchedHistory?.reportPath || path.join(safeTargetDir, `fix-summary-${targetSlot}.md`))
        if (!fixInfo) return { ok: false, error: 'Fix summary file is not ready yet' }
        const { content, truncated } = readBoundedUtf8(fixInfo.path, MAX_READER_BYTES)
        const docId = `fix:${targetSlot}:r${matchedHistory?.round || 1}`
        const base = baseAgentOf(targetSlot)
        return {
          ok: true,
          activeId: docId,
          fileName: path.basename(fixInfo.path),
          content,
          truncated,
          docs: [{
            id: docId,
            kind: 'fix',
            agent: base,
            ...(isExtraSlotId(targetSlot) ? { slotId: targetSlot } : {}),
            fileName: path.basename(fixInfo.path),
            mtimeMs: fixInfo.mtimeMs,
            size: fixInfo.size
          }]
        }
      } catch (err) {
        return { ok: false, error: String((err as Error)?.message || err) }
      }
    }
  }

  type ResolvedDoc = CrReportDocEntry & { fullPath: string }
  const docs: ResolvedDoc[] = []
  const seenIds = new Set<string>()
  const pushDoc = (doc: ResolvedDoc) => {
    if (seenIds.has(doc.id)) return
    seenIds.add(doc.id)
    docs.push(doc)
  }

  const summaryInfo = resolveRegularFileInsideDir(reportDir, run.summaryDocPath || path.join(reportDir, 'review-summary.md'))
  if (summaryInfo) {
    pushDoc({
      id: 'summary',
      kind: 'summary',
      fileName: path.basename(summaryInfo.path),
      mtimeMs: summaryInfo.mtimeMs,
      size: summaryInfo.size,
      fullPath: summaryInfo.path
    })
  }

  const archBriefInfo = resolveRegularFileInsideDir(reportDir, path.join(reportDir, 'architecture-brief.md'))
  if (archBriefInfo) {
    pushDoc({
      id: 'brief',
      kind: 'brief',
      fileName: path.basename(archBriefInfo.path),
      mtimeMs: archBriefInfo.mtimeMs,
      size: archBriefInfo.size,
      fullPath: archBriefInfo.path
    })
  }

  const isInPlaceExt = Boolean(
    typeof run.manualContinueRound === 'number' &&
    run.manualContinueRound === run.round
  )
  const resolvedLeadFile = resolveLeadConfirmationFilePath(reportDir, {
    round: run.round,
    ...(run.leadConfirmation?.reportPath ? { explicitPath: run.leadConfirmation.reportPath } : {}),
    ...(isInPlaceExt ? { strictRoundSubdir: true } : {})
  })
  const leadInfo = resolvedLeadFile ? resolveRegularFileInsideDir(reportDir, resolvedLeadFile) : null
  if (leadInfo) {
    const leadSlotId = run.leadConfirmation?.slotId ?? run.leadReviewer
    pushDoc({
      id: 'lead',
      kind: 'lead',
      ...(leadSlotId ? { agent: baseAgentOf(leadSlotId), slotId: leadSlotId } : {}),
      fileName: path.basename(leadInfo.path),
      mtimeMs: leadInfo.mtimeMs,
      size: leadInfo.size,
      fullPath: leadInfo.path
    })
  }

  const activeRoundDirForDocs = isInPlaceExt ? path.join(reportDir, `round-${run.round}`) : reportDir
  const fixPlanInfo = resolveRegularFileInsideDir(
    reportDir,
    run.fixPlanConfirmation?.planPath || path.join(activeRoundDirForDocs, FIX_PLAN_FILENAME)
  )
  if (fixPlanInfo) {
    pushDoc({
      id: 'fixPlan',
      kind: 'fixPlan',
      fileName: path.basename(fixPlanInfo.path),
      mtimeMs: fixPlanInfo.mtimeMs,
      size: fixPlanInfo.size,
      fullPath: fixPlanInfo.path
    })
  }
  const slotLabelsForPlan = buildSlotLabelMap(run)
  try {
    for (const name of fs.readdirSync(activeRoundDirForDocs).sort()) {
      const am = name.match(/^fix-plan-approval-([a-z0-9_-]+)\.md$/i)
      if (!am || !isValidReviewerSlotId(am[1])) continue
      const apprInfo = resolveRegularFileInsideDir(reportDir, path.join(activeRoundDirForDocs, name))
      if (!apprInfo) continue
      const aSlot = am[1]
      pushDoc({
        id: `fixPlan:${aSlot}`,
        kind: 'fixPlan',
        agent: baseAgentOf(aSlot),
        ...(isExtraSlotId(aSlot) ? { slotId: aSlot } : {}),
        ...(slotLabelsForPlan.get(aSlot) ? { displayLabel: slotLabelsForPlan.get(aSlot) } : {}),
        fileName: path.basename(apprInfo.path),
        mtimeMs: apprInfo.mtimeMs,
        size: apprInfo.size,
        fullPath: apprInfo.path
      })
    }
  } catch { /* ignore */ }
  const revisedProposalInfo = resolveRegularFileInsideDir(reportDir, path.join(activeRoundDirForDocs, 'revised-proposal.md')) ??
    resolveRegularFileInsideDir(reportDir, path.join(reportDir, 'revised-proposal.md'))
  const briefProposalInfo =
    resolveRegularFileInsideDir(reportDir, path.join(activeRoundDirForDocs, 'proposal-brief.md')) ??
    resolveRegularFileInsideDir(reportDir, path.join(reportDir, 'proposal-brief.md'))
  if (revisedProposalInfo) {
    pushDoc({
      id: 'proposal',
      kind: 'proposal',
      displayLabel: 'Revised plan',
      fileName: path.basename(revisedProposalInfo.path),
      mtimeMs: revisedProposalInfo.mtimeMs,
      size: revisedProposalInfo.size,
      fullPath: revisedProposalInfo.path
    })
  }
  if (briefProposalInfo && (!revisedProposalInfo || briefProposalInfo.path !== revisedProposalInfo.path)) {
    pushDoc({
      id: revisedProposalInfo ? 'proposal:brief' : 'proposal',
      kind: 'proposal',
      displayLabel: 'Proposal brief',
      fileName: path.basename(briefProposalInfo.path),
      mtimeMs: briefProposalInfo.mtimeMs,
      size: briefProposalInfo.size,
      fullPath: briefProposalInfo.path
    })
  }

  // Expose proposal revision diffs (proposal-r<n>.diff) inside reportDir safely.
  try {
    for (const name of fs.readdirSync(reportDir).sort()) {
      const dm = name.match(/^proposal-r(\d+)\.diff$/i)
      if (!dm) continue
      const diffInfo = resolveRegularFileInsideDir(reportDir, path.join(reportDir, name))
      if (!diffInfo || diffInfo.size <= 0) continue
      pushDoc({
        id: `proposalDiff:r${dm[1]}`,
        kind: 'proposalDiff',
        displayLabel: `Plan diff R${dm[1]}`,
        fileName: path.basename(diffInfo.path),
        mtimeMs: diffInfo.mtimeMs,
        size: diffInfo.size,
        fullPath: diffInfo.path
      })
    }
  } catch { /* ignore */ }

  // Expose versioned proposal snapshots (proposal-v<n>.md) if no revised-proposal.md was directly found.
  try {
    const snapDirs = activeRoundDirForDocs !== reportDir
      ? [path.join(activeRoundDirForDocs, 'design-inputs'), path.join(reportDir, 'design-inputs')]
      : [path.join(reportDir, 'design-inputs')]
    const addedSnapPaths = new Set<string>()
    if (Array.isArray(run.designDocs)) {
      run.designDocs.forEach((doc, idx) => {
        const info = resolveRegularFileInsideDir(reportDir, doc.snapshotPath)
        if (!info) return
        addedSnapPaths.add(info.path)
        pushDoc({
          id: `designDoc:${idx}`,
          kind: 'designDoc',
          displayLabel: doc.relPath || doc.name,
          fileName: path.basename(info.path),
          mtimeMs: info.mtimeMs,
          size: info.size,
          fullPath: info.path
        })
      })
    }
    for (const sDir of snapDirs) {
      if (!fs.lstatSync(sDir, { throwIfNoEntry: false })?.isDirectory()) continue
      for (const name of fs.readdirSync(sDir).sort()) {
        const info = resolveRegularFileInsideDir(reportDir, path.join(sDir, name))
        if (!info || addedSnapPaths.has(info.path)) continue
        addedSnapPaths.add(info.path)
        pushDoc({
          id: `designDoc:${name}`,
          kind: 'designDoc',
          displayLabel: name,
          fileName: path.basename(info.path),
          mtimeMs: info.mtimeMs,
          size: info.size,
          fullPath: info.path
        })
      }
    }
  } catch { /* ignore */ }

  const ownerNotesCandidate = run.ownerNotesPath
    ? path.join(reportDir, run.ownerNotesPath)
    : path.join(activeRoundDirForDocs, 'owner-notes.md')
  const ownerNotesInfo = resolveRegularFileInsideDir(reportDir, ownerNotesCandidate)
  if (ownerNotesInfo) {
    pushDoc({
      id: 'notes',
      kind: 'notes',
      fileName: path.basename(ownerNotesInfo.path),
      mtimeMs: ownerNotesInfo.mtimeMs,
      size: ownerNotesInfo.size,
      fullPath: ownerNotesInfo.path
    })
  }

  const slotLabels = buildSlotLabelMap(run)
  const sameBaseCounts = new Map<AgentId, number>()
  for (const item of run.launched) {
    sameBaseCounts.set(item.agent, (sameBaseCounts.get(item.agent) ?? 0) + 1)
  }

  for (const item of run.launched) {
    const sKey = slotKeyOf(item)
    const info = resolveRegularFileInsideDir(reportDir, item.reportPath || path.join(reportDir, `${sKey}-review.md`))
    if (info) {
      const resolvedLabel = (sameBaseCounts.get(item.agent) ?? 1) > 1 ? slotLabels.get(sKey) : item.displayLabel
      pushDoc({
        id: `agent:${sKey}`,
        kind: 'agent',
        agent: item.agent,
        ...(item.slotId || isExtraSlotId(sKey) ? { slotId: sKey } : {}),
        ...(resolvedLabel ? { displayLabel: resolvedLabel } : {}),
        ...(item.carriedForward ? { carriedForward: true } : {}),
        fileName: path.basename(info.path),
        mtimeMs: info.mtimeMs,
        size: info.size,
        fullPath: info.path
      })
    }
    const crossCandidate = item.crossReviewReportPath || path.join(activeRoundDirForDocs, `${sKey}-cross-review.md`)
    const crossInfo = resolveRegularFileInsideDir(reportDir, crossCandidate)
    if (crossInfo) {
      const resolvedLabel = (sameBaseCounts.get(item.agent) ?? 1) > 1 ? slotLabels.get(sKey) : item.displayLabel
      pushDoc({
        id: `crossReview:${sKey}`,
        kind: 'crossReview',
        agent: item.agent,
        ...(item.slotId || isExtraSlotId(sKey) ? { slotId: sKey } : {}),
        ...(resolvedLabel ? { displayLabel: resolvedLabel } : {}),
        fileName: path.basename(crossInfo.path),
        mtimeMs: crossInfo.mtimeMs,
        size: crossInfo.size,
        fullPath: crossInfo.path
      })
    }
  }

  const fixSlots = new Set<ReviewerSlotId>()
  if (run.coordinator?.agent) {
    fixSlots.add(run.coordinator.agent)
  }
  if (Array.isArray(run.fixHandoff?.queue)) {
    for (const step of run.fixHandoff.queue) fixSlots.add(slotKeyOf(step))
  } else if (run.fixHandoff?.fixer) {
    fixSlots.add(run.fixHandoff.fixerSlotId ?? run.fixHandoff.fixer)
  }
  for (const item of run.launched) fixSlots.add(slotKeyOf(item))
  for (const slot of fixSlots) {
    const step = run.fixHandoff?.queue?.find(s => slotKeyOf(s) === slot)
    const fixerKey = run.fixHandoff ? (run.fixHandoff.fixerSlotId ?? run.fixHandoff.fixer) : undefined
    const fallbackPath = fixerKey === slot ? run.fixHandoff!.reportPath : path.join(reportDir, `fix-summary-${slot}.md`)
    const info = resolveRegularFileInsideDir(reportDir, step?.reportPath || fallbackPath)
    if (info) {
      const fixBase = baseAgentOf(slot)
      const fixLabel = (sameBaseCounts.get(fixBase) ?? 1) > 1 ? slotLabels.get(slot) : undefined
      pushDoc({
        id: `fix:${slot}`,
        kind: 'fix',
        agent: fixBase,
        ...(isExtraSlotId(slot) ? { slotId: slot } : {}),
        ...(fixLabel ? { displayLabel: fixLabel } : {}),
        fileName: path.basename(info.path),
        mtimeMs: info.mtimeMs,
        size: info.size,
        fullPath: info.path
      })
    }
  }

  const historyInfo = resolveRegularFileInsideDir(bucketDir, run.historyDocPath || path.join(bucketDir, 'HISTORY.md'))
  if (historyInfo) {
    pushDoc({
      id: 'history',
      kind: 'history',
      fileName: path.basename(historyInfo.path),
      mtimeMs: historyInfo.mtimeMs,
      size: historyInfo.size,
      fullPath: historyInfo.path
    })
  }

  // Also expose patch files from the active round directory when kind === 'patch' is requested on the latest round.
  try {
    const patchScanDir = activeRoundDirForDocs
    for (const name of fs.readdirSync(patchScanDir).sort()) {
      if (!/^fix-[a-z0-9_-]+\.patch$/i.test(name)) continue
      const pInfo = resolveRegularFileInsideDir(reportDir, path.join(patchScanDir, name))
      if (!pInfo) continue
      let pSlot: ReviewerSlotId | undefined
      const revMatch = name.match(/^fix-reviewer-([a-z0-9_-]+)\.patch$/i)
      const directMatch = name.match(/^fix-([a-z0-9_-]+)\.patch$/i)
      if (revMatch && isValidReviewerSlotId(revMatch[1])) pSlot = revMatch[1]
      else if (directMatch && directMatch[1] !== 'origin' && isValidReviewerSlotId(directMatch[1])) pSlot = directMatch[1]
      pushDoc({
        id: pSlot ? `patch:${pSlot}` : 'patch:origin',
        kind: 'patch',
        ...(pSlot ? { agent: baseAgentOf(pSlot), ...(isExtraSlotId(pSlot) ? { slotId: pSlot } : {}) } : {}),
        ...(pSlot && (sameBaseCounts.get(baseAgentOf(pSlot)) ?? 1) > 1 ? { displayLabel: slotLabels.get(pSlot) } : {}),
        fileName: path.basename(pInfo.path),
        mtimeMs: pInfo.mtimeMs,
        size: pInfo.size,
        fullPath: pInfo.path
      })
    }
  } catch { /* ignore */ }

  let selected: ResolvedDoc | undefined
  if (options.docId && typeof options.docId === 'string') {
    selected = docs.find(d => d.id === options.docId)
  }
  if (selected) {
    // Explicit docId matched
  } else if (options.kind === 'agent') {
    if (!targetSlot || !isValidReviewerSlotId(targetSlot)) {
      return { ok: false, error: 'Invalid reviewer agent' }
    }
    selected = docs.find(d => d.id === `agent:${targetSlot}`)
    if (!selected) return { ok: false, error: 'Report file is not ready yet' }
  } else if (options.kind === 'fix') {
    if (!targetSlot || !isValidReviewerSlotId(targetSlot)) {
      return { ok: false, error: 'Invalid fixer agent' }
    }
    selected = docs.find(d => d.id === `fix:${targetSlot}`)
    if (!selected) return { ok: false, error: 'Fix summary file is not ready yet' }
  } else if (options.kind === 'patch') {
    if (targetSlot && isValidReviewerSlotId(targetSlot)) {
      selected =
        docs.find(d => d.id === `patch:${targetSlot}`) ??
        docs.find(d => d.id === 'patch:origin') ??
        docs.find(d => d.kind === 'patch')
    } else {
      selected = docs.find(d => d.id === 'patch:origin') ?? docs.find(d => d.kind === 'patch')
    }
    if (!selected) return { ok: false, error: 'Patch file is not available yet' }
  } else if (options.kind === 'crossReview') {
    if (!targetSlot || !isValidReviewerSlotId(targetSlot)) {
      return { ok: false, error: 'Invalid reviewer agent' }
    }
    selected = docs.find(d => d.id === `crossReview:${targetSlot}`)
    if (!selected) return { ok: false, error: 'Cross-review report file is not ready yet' }
  } else if (options.kind === 'notes') {
    selected = docs.find(d => d.id === 'notes')
    if (!selected) return { ok: false, error: 'Owner notes file is not available for this round' }
  } else if (options.kind === 'brief') {
    selected = docs.find(d => d.id === 'brief')
    if (!selected) return { ok: false, error: 'Architecture brief is not available yet' }
  } else if (options.kind === 'lead') {
    selected = docs.find(d => d.id === 'lead')
    if (!selected) return { ok: false, error: 'Lead confirmation report is not available yet' }
  } else if (options.kind === 'fixPlan') {
    selected =
      (targetSlot && isValidReviewerSlotId(targetSlot) ? docs.find(d => d.id === `fixPlan:${targetSlot}`) : undefined) ??
      docs.find(d => d.id === 'fixPlan') ??
      docs.find(d => d.kind === 'fixPlan')
    if (!selected) return { ok: false, error: 'Fix plan document is not available yet' }
  } else if (options.kind === 'proposal') {
    selected = docs.find(d => d.id === 'proposal') ?? docs.find(d => d.kind === 'proposal')
    if (!selected) return { ok: false, error: 'Proposal brief is not available yet' }
  } else if (options.kind === 'proposalDiff') {
    selected = docs.find(d => d.kind === 'proposalDiff')
    if (!selected) return { ok: false, error: 'Proposal revision diff is not available yet' }
  } else if (options.kind === 'designDoc') {
    selected = docs.find(d => d.kind === 'designDoc')
    if (!selected) return { ok: false, error: 'Attached design document snapshot is not available' }
  } else if (options.kind === 'history') {
    selected = docs.find(d => d.id === 'history')
    if (!selected) return { ok: false, error: 'History document is not available yet' }
  } else if (options.kind === 'summary') {
    selected = docs.find(d => d.kind === 'summary') || docs.find(d => d.kind === 'agent') || docs[0]
  } else {
    // kind === 'report': open the first reviewer detailed report directly (with tabs for all other reports & summary)
    selected = docs.find(d => d.kind === 'agent') || docs.find(d => d.kind === 'summary') || docs[0]
  }

  if (!selected) {
    return { ok: false, error: 'No review report file is ready yet' }
  }

  try {
    const { content, truncated } = readBoundedUtf8(selected.fullPath, MAX_READER_BYTES)
    return {
      ok: true,
      activeId: selected.id,
      fileName: selected.fileName,
      content,
      truncated,
      docs: docs.map(({ fullPath: _ignore, ...entry }) => entry)
    }
  } catch (err) {
    return { ok: false, error: String((err as Error)?.message || err) }
  }
}
