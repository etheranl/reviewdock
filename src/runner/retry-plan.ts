import * as fs from 'node:fs'
import * as path from 'node:path'
import { baseAgentOf, getSlotChoice, slotKeyOf } from '../config'
import type {
  AgentModelSelection,
  ArchitectureLensId,
  CrCarriedForwardSlotMeta,
  CrCatalog,
  CrConfig,
  CrRetryPreview,
  LaunchSettings,
  ReviewerSlotId,
  ReviewMode,
  ReviewScopeMode,
  RetryFallbackReason,
  RetryScope
} from '../protocol'
import { assignArchitectureLenses } from './architecture-lens'
import { evaluateGate, isRunActive, isRunConvergenceLocked } from './gate'
import {
  resolveRegularFileInsideDir,
  ROUND_CARRYOVER_WINDOW_MS,
  sameLocalWorkspacePath
} from './paths'
import { launchSettings } from './spec'
import type { AgentResult, FocusedWorkspaceInfo, Run } from './types'

export type PlanRetryCarryForwardInput = {
  sourceRun: Run | null | undefined
  selectedSlots: readonly ReviewerSlotId[]
  config: CrConfig
  catalog: CrCatalog
  workspace: Pick<
    FocusedWorkspaceInfo,
    'workspaceId' | 'path' | 'branch' | 'isBotHomeOnly' | 'coordinatorWorkspaceId'
  >
  reviewMode: ReviewMode
  reviewScope: ReviewScopeMode
  targetRound: number
  scopeToken?: string
  headSha?: string
  baselineDigest?: string
  retryScope?: RetryScope
  resetRound?: boolean
  nowMs?: number
  /** Optional override for report file readability check (useful in unit tests). */
  checkReportReadable?: (reportPath: string, reportDir: string) => boolean
}

export type RetryCarryForwardPlan = {
  eligible: boolean
  mode: 'partial' | 'zero-rerun' | 'full'
  effectiveRetryScope: RetryScope
  sourceRunId?: string
  sourceRound?: number
  carriedForwardSlots: ReviewerSlotId[]
  carriedForwardMeta: CrCarriedForwardSlotMeta[]
  rerunSlots: ReviewerSlotId[]
  targetArchitectureLenses?: Partial<Record<ReviewerSlotId, ArchitectureLensId>>
  fallbackReason?: RetryFallbackReason
  /** True when retrying an R2+ convergence-locked round so prior ledger & fix context are preserved. */
  inheritConvergenceContext: boolean
  inheritedPreviousRunId?: string
  inheritedFixedBy?: ReviewerSlotId
  inheritedFixedByAgents?: ReviewerSlotId[]
  inheritedPreviousBlockingCount?: number
  inheritedOriginReviewers?: ReviewerSlotId[]
  inheritedResolvedScopeSummary?: string
}

function normalizeWsId(raw?: string): string {
  return typeof raw === 'string' ? raw.trim().replace(/^id:/, '') : ''
}

function sameWorkspaceForRetry(
  sourceRun: Run,
  workspace: PlanRetryCarryForwardInput['workspace']
): boolean {
  if (Boolean(sourceRun.isBotHomeOnly) !== Boolean(workspace.isBotHomeOnly)) return false
  const srcCoord = normalizeWsId(sourceRun.coordinatorWorkspaceId)
  const curCoord = normalizeWsId(workspace.coordinatorWorkspaceId)
  if (srcCoord !== curCoord) return false
  if (sourceRun.workspacePath && workspace.path) {
    if (sameLocalWorkspacePath(sourceRun.workspacePath, workspace.path)) return true
    return false
  }
  const srcId = normalizeWsId(sourceRun.workspaceId)
  const curId = normalizeWsId(workspace.workspaceId)
  return Boolean(srcId && curId && srcId === curId)
}

function normalizeChoiceComparable(
  raw: Partial<AgentModelSelection> & Partial<LaunchSettings>
): {
  model: string
  effort: string
  speed: string
  fast: boolean
  serviceTier: string
  vendor: string
  family: string
} {
  const rec = raw as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  return {
    model: str(rec.model),
    effort: str(rec.effort),
    speed: str(rec.speed).toLowerCase(),
    fast: Boolean(rec.fast),
    serviceTier: str(rec.serviceTier).toLowerCase(),
    vendor: str(rec.vendor),
    family: str(rec.family)
  }
}

function hasAnyRequestedConfig(requested: LaunchSettings | undefined): boolean {
  if (!requested || typeof requested !== 'object') return false
  return Object.values(requested).some(v => v !== undefined && v !== '')
}

function isSlotConfigUnchanged(
  slotId: ReviewerSlotId,
  sourceItem: AgentResult,
  config: CrConfig,
  catalog: CrCatalog
): boolean {
  const baseAgent = baseAgentOf(slotId)
  if (sourceItem.agent !== baseAgent) return false

  const currentChoice = getSlotChoice(config, slotId) ?? config.agents[baseAgent]
  if (hasAnyRequestedConfig(sourceItem.requested)) {
    const src = normalizeChoiceComparable(sourceItem.requested)
    const cur = normalizeChoiceComparable(currentChoice)
    if (src.model !== cur.model) return false
    if (src.effort !== cur.effort) return false
    if (src.speed !== cur.speed) return false
    if (src.fast !== cur.fast) return false
    if (src.serviceTier !== cur.serviceTier) return false
    if (baseAgent === 'devin') {
      if (src.vendor && cur.vendor && src.vendor !== cur.vendor) return false
      if (src.family && cur.family && src.family !== cur.family) return false
    }
    return true
  }

  // External runs synthesized without run-meta.json may only carry `effective` settings.
  if (hasAnyRequestedConfig(sourceItem.effective)) {
    const curEffective = launchSettings(slotId, config, catalog)
    const srcEff = normalizeChoiceComparable(sourceItem.effective)
    const curEff = normalizeChoiceComparable(curEffective)
    if (srcEff.model && curEff.model && srcEff.model !== curEff.model) return false
    if (srcEff.effort && curEff.effort && srcEff.effort !== curEff.effort) return false
    if (srcEff.speed && curEff.speed && srcEff.speed !== curEff.speed) return false
  }
  return true
}

function defaultCheckReportReadable(reportPath: string, reportDir: string): boolean {
  if (!reportPath || !reportDir) return false
  try {
    const resolvedDir = fs.realpathSync(reportDir)
    const targetPath = path.isAbsolute(reportPath) ? reportPath : path.join(resolvedDir, reportPath)
    const info = resolveRegularFileInsideDir(resolvedDir, targetPath)
    if (!info || info.size <= 0) return false
    const content = fs.readFileSync(info.path, 'utf8')
    return content.trim().length > 0
  } catch {
    return false
  }
}

function computePreservedElapsedMs(item: AgentResult): number | undefined {
  if (
    typeof item.carriedForwardElapsedMs === 'number' &&
    Number.isFinite(item.carriedForwardElapsedMs) &&
    item.carriedForwardElapsedMs >= 0
  ) {
    return Math.round(item.carriedForwardElapsedMs)
  }
  if (
    typeof item.startedAt === 'number' &&
    Number.isFinite(item.startedAt) &&
    typeof item.completedAt === 'number' &&
    Number.isFinite(item.completedAt) &&
    item.completedAt >= item.startedAt
  ) {
    return Math.round(item.completedAt - item.startedAt)
  }
  return undefined
}

/**
 * Pure carry-forward planner for same-round retry of INCOMPLETE / STOPPED review runs.
 * Determines which already-completed reviewer reports may be safely carried forward into
 * a fresh retry run and which slots must be re-dispatched (or whether the retry must fall
 * back to a full rerun or can settle immediately with zero new sessions).
 */
export function planRetryCarryForward(input: PlanRetryCarryForwardInput): RetryCarryForwardPlan {
  const selected = [...input.selectedSlots]
  const requestedRetryScope: RetryScope = input.retryScope === 'all' ? 'all' : 'missing'
  const sourceRun = input.sourceRun ?? null
  const nowMs = input.nowMs ?? Date.now()
  const checkReadable = input.checkReportReadable ?? defaultCheckReportReadable
  const targetArchitectureLenses = assignArchitectureLenses(selected, input.reviewMode)
  const hasTargetLenses = Object.keys(targetArchitectureLenses).length > 0

  const buildConvergenceContext = (
    src: Run | null,
    sameContext: boolean
  ): Pick<
    RetryCarryForwardPlan,
    | 'inheritConvergenceContext'
    | 'inheritedPreviousRunId'
    | 'inheritedFixedBy'
    | 'inheritedFixedByAgents'
    | 'inheritedPreviousBlockingCount'
    | 'inheritedOriginReviewers'
    | 'inheritedResolvedScopeSummary'
  > => {
    if (!src || !sameContext || !isRunConvergenceLocked(src)) {
      return { inheritConvergenceContext: false }
    }
    return {
      inheritConvergenceContext: true,
      ...(src.previousRunId ? { inheritedPreviousRunId: src.previousRunId } : {}),
      ...(src.fixedBy ? { inheritedFixedBy: src.fixedBy } : {}),
      ...(Array.isArray(src.fixedByAgents) && src.fixedByAgents.length > 0
        ? { inheritedFixedByAgents: [...src.fixedByAgents] }
        : {}),
      ...(typeof src.previousBlockingCount === 'number'
        ? { inheritedPreviousBlockingCount: src.previousBlockingCount }
        : {}),
      ...(Array.isArray(src.originReviewers) && src.originReviewers.length > 0
        ? { inheritedOriginReviewers: [...src.originReviewers] }
        : {}),
      ...(src.resolvedScopeSummary ? { inheritedResolvedScopeSummary: src.resolvedScopeSummary } : {})
    }
  }

  const makeFull = (
    fallbackReason?: RetryFallbackReason,
    sameContextForConvergence = false
  ): RetryCarryForwardPlan => ({
    eligible: false,
    mode: 'full',
    effectiveRetryScope: 'all',
    ...(sourceRun ? { sourceRunId: sourceRun.runId, sourceRound: sourceRun.round } : {}),
    carriedForwardSlots: [],
    carriedForwardMeta: [],
    rerunSlots: selected,
    ...(hasTargetLenses ? { targetArchitectureLenses } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
    ...buildConvergenceContext(sourceRun, sameContextForConvergence)
  })

  if (input.resetRound || !sourceRun) {
    return makeFull(undefined, false)
  }

  if (isRunActive(sourceRun)) {
    return makeFull('not-retryable-verdict', false)
  }

  const sourceGate = evaluateGate(sourceRun)
  const retryableVerdict = sourceGate.verdict === 'INCOMPLETE' || sourceGate.verdict === 'STOPPED'
  if (!retryableVerdict) {
    return makeFull('not-retryable-verdict', false)
  }

  if (sourceRun.startedAt && nowMs - sourceRun.startedAt > ROUND_CARRYOVER_WINDOW_MS) {
    return makeFull('expired', false)
  }

  if (!sameWorkspaceForRetry(sourceRun, input.workspace)) {
    return makeFull('workspace-mismatch', false)
  }

  const sourceMode: ReviewMode = sourceRun.reviewMode ?? 'code'
  if (sourceMode !== input.reviewMode) {
    return makeFull('mode-mismatch', false)
  }

  if (sourceRun.reviewScope && sourceRun.reviewScope !== input.reviewScope) {
    return makeFull('scope-mismatch', false)
  }

  const sourceRound = Number.isSafeInteger(sourceRun.round) && sourceRun.round >= 1 ? sourceRun.round : 1
  if (input.targetRound !== sourceRound) {
    return makeFull('round-mismatch', false)
  }

  // Code baseline drift guard: never silently carry forward stale reports when workspace code changed.
  const convergenceLocked = isRunConvergenceLocked(sourceRun)
  const branchChanged = (sourceRun.branch || '') !== (input.workspace.branch || '')
  const headChanged = Boolean(sourceRun.headSha && input.headSha && sourceRun.headSha !== input.headSha)
  const baselineDigestChanged = Boolean(
    sourceRun.baselineDigest && input.baselineDigest && sourceRun.baselineDigest !== input.baselineDigest
  )
  const exactConvergenceBaselineMatch = Boolean(
    convergenceLocked &&
    sourceRun.baselineDigest &&
    input.baselineDigest &&
    sourceRun.baselineDigest === input.baselineDigest &&
    (!sourceRun.headSha || !input.headSha || sourceRun.headSha === input.headSha)
  )
  const scopeTokenChanged = Boolean(
    sourceRun.scopeToken &&
    input.scopeToken &&
    sourceRun.scopeToken !== input.scopeToken &&
    !exactConvergenceBaselineMatch
  )
  if (branchChanged || headChanged || baselineDigestChanged || scopeTokenChanged) {
    return makeFull('baseline-changed', false)
  }

  if (requestedRetryScope === 'all') {
    return makeFull('forced-all', true)
  }

  // Build missing-verification set for convergence-locked R2+ rounds.
  const missingVerificationSet = new Set<ReviewerSlotId>([
    ...(sourceGate.missingVerificationSlots ?? []),
    ...(sourceRun.findingsLedger?.missingVerificationSlots ?? [])
  ])
  const ledgerRequiresVerification = Boolean(
    sourceRun.findingsLedger?.entries?.some(e => e.requiresVerification === true)
  )
  const requiredIssueIds = ledgerRequiresVerification
    ? sourceRun.findingsLedger!.entries
        .filter(e => e.requiresVerification === true)
        .map(e => e.issueId)
    : []

  const userStopped = Boolean(sourceRun.stopRequestedAt && sourceRun.stopReason !== 'convergence_halted')
  const sourceItemsBySlot = new Map<ReviewerSlotId, AgentResult>()
  for (const item of sourceRun.launched) {
    sourceItemsBySlot.set(slotKeyOf(item), item)
  }

  const carriedForwardSlots: ReviewerSlotId[] = []
  const carriedForwardMeta: CrCarriedForwardSlotMeta[] = []
  const rerunSlots: ReviewerSlotId[] = []

  for (const slotId of selected) {
    const sourceItem = sourceItemsBySlot.get(slotId)
    if (!sourceItem) {
      rerunSlots.push(slotId)
      continue
    }

    if (!isSlotConfigUnchanged(slotId, sourceItem, input.config, input.catalog)) {
      rerunSlots.push(slotId)
      continue
    }

    // A1: In architecture mode, if a slot's recorded lens changed due to lineup reordering or size change,
    // rerun it under its newly assigned target lens so reports always match assigned lenses and never duplicate.
    // Legacy architecture runs without a recorded source lens remain carry-forward compatible.
    const sourceLens =
      input.reviewMode === 'architecture'
        ? (sourceItem.architectureLens ?? sourceRun.architectureLenses?.[slotId])
        : undefined
    const targetLens = input.reviewMode === 'architecture' ? targetArchitectureLenses[slotId] : undefined
    if (input.reviewMode === 'architecture' && sourceLens && targetLens && sourceLens !== targetLens) {
      rerunSlots.push(slotId)
      continue
    }

    if (sourceItem.stage !== 'reportReady' || sourceItem.findings?.parsed !== true) {
      rerunSlots.push(slotId)
      continue
    }

    // Never carry forward an interrupted partial report that landed at/after user Stop.
    if (userStopped && typeof sourceRun.stopRequestedAt === 'number') {
      const reportTs = Math.max(sourceItem.reportMtimeMs || 0, sourceItem.completedAt || 0)
      if (reportTs >= sourceRun.stopRequestedAt) {
        rerunSlots.push(slotId)
        continue
      }
    }

    // R2+ convergence-locked verification guard: must have submitted valid verification for every required issueId.
    if (convergenceLocked || missingVerificationSet.size > 0) {
      if (missingVerificationSet.has(slotId)) {
        rerunSlots.push(slotId)
        continue
      }
      if (requiredIssueIds.length > 0) {
        const ver = sourceItem.verification
        if (!ver || !ver.parsed) {
          rerunSlots.push(slotId)
          continue
        }
        const reportedIds = new Set(ver.items.map(i => i.issueId))
        if (requiredIssueIds.some(id => !reportedIds.has(id))) {
          rerunSlots.push(slotId)
          continue
        }
      }
    }

    const reportPath = sourceItem.reportPath || path.join(sourceRun.reportDir, `${slotId}-review.md`)
    if (!checkReadable(reportPath, sourceRun.reportDir)) {
      rerunSlots.push(slotId)
      continue
    }

    const elapsedMs = computePreservedElapsedMs(sourceItem)
    carriedForwardSlots.push(slotId)
    carriedForwardMeta.push({
      slotId,
      sourceRunId: sourceItem.carriedForwardFromRunId ?? sourceRun.runId,
      sourceReportPath: reportPath,
      ...(typeof sourceItem.startedAt === 'number' ? { startedAt: sourceItem.startedAt } : {}),
      ...(typeof sourceItem.completedAt === 'number' ? { completedAt: sourceItem.completedAt } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      ...(sourceLens ? { architectureLens: sourceLens } : {})
    })
  }

  const convCtx = buildConvergenceContext(sourceRun, true)

  if (carriedForwardSlots.length === 0) {
    return makeFull('no-eligible-reports', true)
  }

  const mode: RetryCarryForwardPlan['mode'] = rerunSlots.length === 0 ? 'zero-rerun' : 'partial'
  return {
    eligible: true,
    mode,
    effectiveRetryScope: 'missing',
    sourceRunId: sourceRun.runId,
    sourceRound,
    carriedForwardSlots,
    carriedForwardMeta,
    rerunSlots,
    ...(hasTargetLenses ? { targetArchitectureLenses } : {}),
    ...convCtx
  }
}

export function toRetryPreview(plan: RetryCarryForwardPlan): CrRetryPreview {
  return {
    eligible: plan.eligible,
    ...(plan.sourceRunId ? { sourceRunId: plan.sourceRunId } : {}),
    ...(plan.sourceRound !== undefined ? { sourceRound: plan.sourceRound } : {}),
    carriedForwardSlots: [...plan.carriedForwardSlots],
    rerunSlots: [...plan.rerunSlots],
    ...(plan.fallbackReason ? { fallbackReason: plan.fallbackReason } : {}),
    ...(plan.mode === 'zero-rerun' ? { zeroRerunSettle: true } : {})
  }
}
