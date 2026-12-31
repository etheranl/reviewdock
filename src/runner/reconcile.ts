import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { normalizeUiLocale } from '../catalog'
import { baseAgentOf, isExtraSlotId, isValidReviewerSlotId, slotKeyOf } from '../config'
import { isOwnerInstanceAlive, tryAcquireExclusiveLock } from '../lock'
import type {
  AgentId,
  CrCoordinatorState,
  CrFixPlanConfirmationState,
  CrFixPlanConfirmerState,
  CrFixStep,
  CrLeadConfirmationState,
  FixerRole,
  LiveAgentState,
  ParsedFixPlanApproval,
  ReviewerSlotId,
  SupportedUiLocale
} from '../protocol'
import {
  COORDINATOR_STATE_FILENAME,
  readCoordinatorState,
  resolveCoordinatorFixPlanPath,
  resolveCoordinatorFixSummaryPath,
  resolveCoordinatorLeadConfirmationPath
} from './coordinator-state'
import { applyMechanicalConvergenceHalt, evaluateArchitectureCrossReview, evaluateConvergenceHalt, findFollowUpRunInBucket } from './convergence'
import { ensureInitialProposalSnapshot } from './design-docs'
import {
  collectUnparsedReportSlots,
  evaluateGate,
  isArchitectureCrossReviewAwaitingNextRound,
  isDesignProposalRun,
  isFixPlanConfirmationPendingOrActive,
  isFixPlanConfirmationRequired,
  isIntraRoundArchCrossReviewEnabled,
  isIntraRoundArchCrossReviewPendingOrActive,
  isLeadConfirmationPendingOrActive,
  isLeadConfirmationRequiredForRound,
  isLegacyArchCrossReviewRun,
  isProposerSequentialFixPlan,
  itemNeedsSelfFix,
  resolveEffectiveFixPlan,
  resolveFixPlanConfirmers,
  resolveReReviewersForFixPlan,
  summarize
} from './gate'
import { computeProposerFixQueue, isUnreasonableRejectionCategory, resolveActiveRoundArtifactDir, stableJsonEquals, syncRunFindingsLedger, type SlotSummaryBlockingInfo } from './ledger'
import { captureIncrementalFixPatch, captureGitWorktreeTree } from './patch'
import {
  assertReportDirInsideRoot,
  atomicWriteFile,
  execCli,
  execute,
  latestDirFileActivityMs,
  MAX_REPORT_PARSE_BYTES,
  readExternalRunSidecar,
  readJson,
  readStopRequested,
  readTextPrefix,
  requestKey,
  resolveActiveRunStartedAt,
  resolveDispatchMaxAgeMs,
  resolveFixIdleGraceMs,
  resolveFixStaleMs,
  resolveLiveWorkingWindowMs,
  resolveManagedRunIdleStallMs,
  resolveManagedRunMaxAgeMs,
  resolveOrcaCliBin,
  resolveProbeFreshnessMs,
  resolveStopConvergenceTimeoutMs,
  rootDir,
  runActivityTimestamp,
  safeDir,
  STATUS_LOCK_TTL_MS,
  toWorktreeSelector,
  writeExternalRunSidecar
} from './paths'
import {
  assessReportFileReadiness,
  evaluateFixPlanApprovals,
  extractDirectFixDeclaredFiles,
  FIX_PLAN_FILENAME,
  LEAD_CONFIRMATION_FILENAME,
  MAX_FIX_PLAN_ATTEMPTS,
  parseFixSummaryMarkdown,
  parseLaunchReceipt,
  parseOrchestrationDispatchOut,
  parseReviewCrossReviewBlock,
  readCoordinatorDecision,
  readFixPlanApprovalReport,
  readFixPlanReport,
  readLeadConfirmationReport,
  recomputeRunDedupedFindings,
  resolveFixPlanApprovalFileName,
  resolveLeadConfirmationFilePath
} from './report-parse'
import { collectCycleFixHistory, mutateRunMeta, saveRun } from './run-store'
import { applyRemoteProgressToRun, materializeRemoteFederatedBundle, parseRemoteProgressNote } from './remote-federation'
import { envArgsForTarget, isPairedRemoteHostId } from './remote-host'
import type { CoordinatorDecisionRecord, Execute, ListedOrcaAgent, Run } from './types'

export function normalizeLiveAgentState(raw: unknown): LiveAgentState | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase()
  if (s === 'working' || s === 'running' || s === 'busy') return 'working'
  if (s === 'waiting' || s === 'permission' || s === 'needs_input') return 'waiting'
  if (s === 'blocked' || s === 'error' || s === 'failed') return 'blocked'
  if (s === 'done' || s === 'idle' || s === 'completed') return 'done'
  return null
}

export function extractOrcaSessionArg(launchRef?: string): string | null {
  if (!launchRef || typeof launchRef !== 'string') return null
  const trimmed = launchRef.trim()
  if (trimmed.startsWith('orca_session_id:')) return trimmed
  const m = trimmed.match(/^structured-agent-session-([a-zA-Z0-9._-]+)(?::|$)/)
  if (m?.[1]) return 'orca_session_id:' + m[1]
  return null
}

export function resolveOrchestrationTarget(
  item: { dispatchId?: string; launchRef?: string }
): { target: string; isTerminal: boolean } | null {
  if (typeof item.dispatchId === 'string' && item.dispatchId.trim()) {
    const clean = item.dispatchId.trim().replace(/^dispatch:/, '')
    if (/^[a-zA-Z0-9._:-]+$/.test(clean)) return { target: 'dispatch:' + clean, isTerminal: false }
  }
  const sessionArg = extractOrcaSessionArg(item.launchRef)
  if (sessionArg) return { target: sessionArg, isTerminal: false }
  if (typeof item.launchRef === 'string' && /^term_[a-zA-Z0-9._-]+$/.test(item.launchRef.trim())) {
    return { target: item.launchRef.trim(), isTerminal: true }
  }
  return null
}

async function listWorkspaceAgents(
  run: Run,
  invoke: Execute = execute,
  overrideWorkspace?: { workspaceId: string; workspacePath: string }
): Promise<ListedOrcaAgent[]> {
  const wsId = overrideWorkspace?.workspaceId || run.workspaceId
  const wsPath = overrideWorkspace?.workspacePath || run.workspacePath
  const isRemote = isPairedRemoteHostId(run.hostId) && !overrideWorkspace
  const cwd = isRemote ? run.reportDir : wsPath
  try {
    const cli = resolveOrcaCliBin()
    const { stdout } = await invoke(
      cli,
      ['agent', 'list', '--worktree', toWorktreeSelector(wsId), ...envArgsForTarget(isRemote ? run.targetRuntime : undefined), '--json'],
      cwd
    )
    const parsed = JSON.parse(stdout) as { ok?: boolean; result?: { agents?: ListedOrcaAgent[] } }
    if (parsed?.ok === true && Array.isArray(parsed.result?.agents)) {
      return parsed.result.agents
    }
  } catch {
    // Ignore transient agent list failures
  }
  return []
}

function buildDecisionFromCoordinatorState(
  dir: string,
  expectedRound: number,
  defaultSlot?: ReviewerSlotId
): {
  decision: CoordinatorDecisionRecord | null
  stateFixSummaryPath: string | null
} {
  const coordState = readCoordinatorState(dir)
  if (!coordState) return { decision: null, stateFixSummaryPath: null }
  const stateFixSummaryPath = resolveCoordinatorFixSummaryPath(dir, coordState.fixSummaryPath)
  if (coordState.round !== expectedRound && expectedRound >= 1) {
    return { decision: null, stateFixSummaryPath }
  }
  const rawDecision =
    coordState.decision ??
    (coordState.phase === 'skipped' ? 'skipped' : coordState.phase === 'halted' ? 'halted' : undefined)
  if (!rawDecision) {
    return { decision: null, stateFixSummaryPath }
  }
  let filesChanged: number | undefined
  let testsPassed: boolean | undefined
  let changedFiles: string[] | undefined
  const fixSummaryCandidate =
    stateFixSummaryPath ??
    (defaultSlot ? path.join(dir, `fix-summary-${defaultSlot}.md`) : null)
  if (fixSummaryCandidate) {
    const st = fs.lstatSync(fixSummaryCandidate, { throwIfNoEntry: false })
    if (st?.isFile() && st.size > 0) {
      const parsedFix = parseFixSummaryMarkdown(readTextPrefix(fixSummaryCandidate, MAX_REPORT_PARSE_BYTES))
      filesChanged = parsedFix.filesChanged
      testsPassed = parsedFix.testsPassed
      changedFiles = parsedFix.changedFiles
    }
  }
  const defaultAgent = defaultSlot ? baseAgentOf(defaultSlot) : undefined
  return {
    decision: {
      decision: rawDecision,
      ...(coordState.reason ? { reason: coordState.reason } : {}),
      round: coordState.round,
      ...(defaultAgent ? { agent: defaultAgent } : {}),
      ...(defaultSlot && isExtraSlotId(defaultSlot) ? { slotId: defaultSlot } : {}),
      ...(filesChanged !== undefined ? { filesChanged } : {}),
      ...(testsPassed !== undefined ? { testsPassed } : {}),
      ...(changedFiles !== undefined ? { changedFiles } : {}),
      mtimeMs: coordState.updatedAt,
      filePath: path.join(dir, COORDINATOR_STATE_FILENAME)
    },
    stateFixSummaryPath
  }
}

export function readOrchestrationRunIdFromFile(dir: string): string | undefined {
  const runFile = path.join(dir, 'orchestration-run.json')
  const info = fs.lstatSync(runFile, { throwIfNoEntry: false })
  if (!info?.isFile() || info.size === 0) return undefined
  try {
    const parsed = JSON.parse(readTextPrefix(runFile, 64 * 1024)) as {
      runId?: unknown
      id?: unknown
      result?: { runId?: unknown; id?: unknown; run?: { id?: unknown } }
    }
    const candidates = [
      parsed?.result?.runId,
      parsed?.result?.id,
      parsed?.result?.run?.id,
      parsed?.runId,
      parsed?.id
    ]
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim() && /^[a-zA-Z0-9._:-]+$/.test(c.trim())) {
        return c.trim()
      }
    }
  } catch {
    // Ignore partial/malformed file
  }
  return undefined
}

/**
 * Refresh latest orchestration dispatch evidence (`coordinator-state.json`, `orchestration-run.json`,
 * `dispatch-<agent>.out`) into `current` WITHOUT mutating review status/stage or fixHandoff.
 * Used at the entry of `stopActiveReview` so freshly spawned workers' dispatchIds / orchestrationRunId
 * are visible immediately when Stop is clicked seconds after launch.
 */
export function refreshDispatchEvidenceFromDisk(
  current: Run,
  dir: string
): { changed: boolean; orchestrationRunId?: string } {
  let changed = false
  let discoveredOrchRunId = current.coordinator?.orchestrationRunId
  const coordState = readCoordinatorState(dir)
  const stateDispatchMap = new Map(
    (coordState?.dispatches ?? []).map(entry => [slotKeyOf(entry), entry] as const)
  )

  if (coordState && stateDispatchMap.size > 0) {
    for (const entry of stateDispatchMap.values()) {
      if (!discoveredOrchRunId && entry.orchestrationRunId) {
        discoveredOrchRunId = entry.orchestrationRunId
      }
    }
    for (const item of current.launched) {
      const entry = stateDispatchMap.get(slotKeyOf(item))
      if (!entry) continue
      if (entry.orchestrationRunId && current.coordinator && !current.coordinator.orchestrationRunId) {
        current.coordinator.orchestrationRunId = entry.orchestrationRunId
        changed = true
      }
      if (entry.dispatchId && !item.dispatchId) {
        item.dispatchId = entry.dispatchId
        changed = true
      }
      if (entry.taskId && !item.taskId) {
        item.taskId = entry.taskId
        changed = true
      }
      if (entry.handle && !item.launchRef) {
        item.launchRef = entry.handle
        changed = true
      }
      if (entry.workerMode && !item.workerMode) {
        item.workerMode = entry.workerMode
        item.launchSurface = entry.workerMode === 'structured' ? 'chat' : 'terminal'
        changed = true
      }
    }
  }

  if (!discoveredOrchRunId || (current.coordinator && !current.coordinator.orchestrationRunId)) {
    const activeArtifactDir = resolveActiveRoundArtifactDir(current, dir)
    const fileRunId =
      (activeArtifactDir !== dir ? readOrchestrationRunIdFromFile(activeArtifactDir) : undefined) ??
      readOrchestrationRunIdFromFile(dir)
    if (fileRunId) {
      if (!discoveredOrchRunId) discoveredOrchRunId = fileRunId
      if (current.coordinator && !current.coordinator.orchestrationRunId) {
        current.coordinator.orchestrationRunId = fileRunId
        changed = true
      }
    }
  }

  const activeArtifactDirForDispatch = resolveActiveRoundArtifactDir(current, dir)
  for (const item of current.launched) {
    const sKey = slotKeyOf(item)
    const stateEntry = stateDispatchMap.get(sKey)
    const outFile =
      activeArtifactDirForDispatch !== dir && fs.lstatSync(path.join(activeArtifactDirForDispatch, `dispatch-${sKey}.out`), { throwIfNoEntry: false })?.isFile()
        ? path.join(activeArtifactDirForDispatch, `dispatch-${sKey}.out`)
        : path.join(dir, `dispatch-${sKey}.out`)
    const info = fs.lstatSync(outFile, { throwIfNoEntry: false })
    if (!info?.isFile() || info.size === 0) continue
    const parsed = parseOrchestrationDispatchOut(readTextPrefix(outFile, 256 * 1024))
    if (!parsed) continue
    if (parsed.runId) {
      if (!discoveredOrchRunId) discoveredOrchRunId = parsed.runId
      if (current.coordinator && !current.coordinator.orchestrationRunId) {
        current.coordinator.orchestrationRunId = parsed.runId
        changed = true
      }
    }
    if (!stateEntry?.dispatchId && parsed.dispatchId && !item.dispatchId) {
      item.dispatchId = parsed.dispatchId
      changed = true
    }
    if (!stateEntry?.taskId && parsed.taskId && !item.taskId) {
      item.taskId = parsed.taskId
      changed = true
    }
    if (!stateEntry?.handle && parsed.handle && !item.launchRef) {
      item.launchRef = parsed.handle
      changed = true
    }
    if (!stateEntry?.workerMode && parsed.workerMode && !item.workerMode) {
      item.workerMode = parsed.workerMode
      item.launchSurface = parsed.workerMode === 'structured' ? 'chat' : 'terminal'
      changed = true
    }
  }

  // Also hydrate fixer step dispatch evidence (`fixDispatches` & `dispatch-fix-<slotId>.out`)
  // so clicking Stop mid-fix immediately stops the active sequential fixer worker.
  if (Array.isArray(current.fixHandoff?.queue) && current.fixHandoff.queue.length > 0) {
    const fixDispatchMap = new Map(
      (coordState?.fixDispatches ?? []).map(entry => [slotKeyOf(entry), entry] as const)
    )
    for (const step of current.fixHandoff.queue) {
      const sKey = slotKeyOf(step)
      const fEntry = fixDispatchMap.get(sKey)
      if (fEntry) {
        if (fEntry.dispatchId && !step.dispatchId) {
          step.dispatchId = fEntry.dispatchId
          changed = true
        }
        if (fEntry.handle && !step.launchRef) {
          step.launchRef = fEntry.handle
          changed = true
        }
        if (fEntry.workerMode && !step.launchSurface) {
          step.launchSurface = fEntry.workerMode === 'structured' ? 'chat' : 'terminal'
          changed = true
        }
      }
      const fixOutFile =
        activeArtifactDirForDispatch !== dir && fs.lstatSync(path.join(activeArtifactDirForDispatch, `dispatch-fix-${sKey}.out`), { throwIfNoEntry: false })?.isFile()
          ? path.join(activeArtifactDirForDispatch, `dispatch-fix-${sKey}.out`)
          : path.join(dir, `dispatch-fix-${sKey}.out`)
      const fixInfo = fs.lstatSync(fixOutFile, { throwIfNoEntry: false })
      if (fixInfo?.isFile() && fixInfo.size > 0) {
        const parsedFixOut = parseOrchestrationDispatchOut(readTextPrefix(fixOutFile, 256 * 1024))
        if (parsedFixOut) {
          if (parsedFixOut.runId && !discoveredOrchRunId) discoveredOrchRunId = parsedFixOut.runId
          if (parsedFixOut.dispatchId && !step.dispatchId) {
            step.dispatchId = parsedFixOut.dispatchId
            changed = true
          }
          if (parsedFixOut.handle && !step.launchRef) {
            step.launchRef = parsedFixOut.handle
            changed = true
          }
          if (parsedFixOut.workerMode && !step.launchSurface) {
            step.launchSurface = parsedFixOut.workerMode === 'structured' ? 'chat' : 'terminal'
            changed = true
          }
        }
      }
    }
  }

  return { changed, ...(discoveredOrchRunId ? { orchestrationRunId: discoveredOrchRunId } : {}) }
}

export function reconcileLeadConfirmationState(
  current: Run,
  dir: string,
  coordState: CrCoordinatorState | null
): boolean {
  let changed = false
  if (!current.leadReviewer && coordState?.leadReviewer && isValidReviewerSlotId(coordState.leadReviewer)) {
    current.leadReviewer = coordState.leadReviewer
    changed = true
  }
  const leadRequired = isLeadConfirmationRequiredForRound(current)
  if (!leadRequired) return changed

  const leadSlot = current.leadReviewer!
  const leadAgent = baseAgentOf(leadSlot)
  const nowMs = Date.now()
  const userStopped = Boolean(current.stopRequestedAt && current.stopReason !== 'convergence_halted')
  const activeArtifactDir = resolveActiveRoundArtifactDir(current, dir)
  const isInPlaceExtendedRound = activeArtifactDir !== dir
  const explicitLeadPath = resolveCoordinatorLeadConfirmationPath(dir, coordState?.leadConfirmationPath)
  const leadFilePath = resolveLeadConfirmationFilePath(dir, {
    round: current.round,
    ...(explicitLeadPath && (!isInPlaceExtendedRound || path.dirname(explicitLeadPath) === activeArtifactDir)
      ? { explicitPath: explicitLeadPath }
      : {}),
    ...(isInPlaceExtendedRound ? { strictRoundSubdir: true } : {})
  })
  const defaultReportPath = path.join(activeArtifactDir, LEAD_CONFIRMATION_FILENAME)
  const specLeadPath = path.join(activeArtifactDir, `spec-lead-${leadSlot}.md`)
  const specLeadExists = Boolean(
    fs.lstatSync(specLeadPath, { throwIfNoEntry: false })?.isFile() ||
    (!isInPlaceExtendedRound && fs.lstatSync(path.join(dir, `spec-lead-${leadSlot}.md`), { throwIfNoEntry: false })?.isFile())
  )

  // Read optional relaunch/send dispatch receipt for Lead confirmation
  let leadDispatchId = coordState?.leadDispatch?.dispatchId
  let leadTaskId = coordState?.leadDispatch?.taskId
  let leadHandle = coordState?.leadDispatch?.handle
  let leadSurface: 'terminal' | 'chat' | undefined =
    coordState?.leadDispatch?.workerMode === 'structured'
      ? 'chat'
      : coordState?.leadDispatch?.workerMode === 'terminal'
        ? 'terminal'
        : undefined
  for (const outName of [`dispatch-lead-${leadSlot}.out`, 'dispatch-lead-confirmation.out']) {
    const outFile = path.join(activeArtifactDir, outName)
    const outStat = fs.lstatSync(outFile, { throwIfNoEntry: false })
    if (!outStat?.isFile() || outStat.size === 0) continue
    const parsedOut = parseOrchestrationDispatchOut(readTextPrefix(outFile, 256 * 1024))
    if (!parsedOut) continue
    if (!leadDispatchId && parsedOut.dispatchId) leadDispatchId = parsedOut.dispatchId
    if (!leadTaskId && parsedOut.taskId) leadTaskId = parsedOut.taskId
    if (!leadHandle && parsedOut.handle) leadHandle = parsedOut.handle
    if (!leadSurface && parsedOut.workerMode) {
      leadSurface = parsedOut.workerMode === 'structured' ? 'chat' : 'terminal'
    }
    break
  }

  // Fallback to Lead's initial session handle/dispatchId when reusing live session
  const leadLaunchedItem = current.launched.find(x => slotKeyOf(x) === leadSlot)
  if (!leadDispatchId && leadLaunchedItem?.dispatchId) leadDispatchId = leadLaunchedItem.dispatchId
  if (!leadHandle && leadLaunchedItem?.launchRef) leadHandle = leadLaunchedItem.launchRef
  if (!leadSurface && leadLaunchedItem?.launchSurface) leadSurface = leadLaunchedItem.launchSurface

  const prev = current.leadConfirmation
  const preserveCloseFields = (base: CrLeadConfirmationState): CrLeadConfirmationState => {
    if (!prev) return base
    if (prev.sessionClosedAt !== undefined) base.sessionClosedAt = prev.sessionClosedAt
    if (prev.sessionCloseStatus) base.sessionCloseStatus = prev.sessionCloseStatus
    if (prev.sessionCloseError) base.sessionCloseError = prev.sessionCloseError
    if (prev.sessionCloseDeferredAt !== undefined) base.sessionCloseDeferredAt = prev.sessionCloseDeferredAt
    if (prev.sessionCloseLastAttemptAt !== undefined) base.sessionCloseLastAttemptAt = prev.sessionCloseLastAttemptAt
    if (prev.sessionCloseAttempts !== undefined) base.sessionCloseAttempts = prev.sessionCloseAttempts
    if (prev.liveState) base.liveState = prev.liveState
    if (prev.liveUpdatedAt !== undefined) base.liveUpdatedAt = prev.liveUpdatedAt
    return base
  }

  let next: CrLeadConfirmationState | undefined
  if (userStopped) {
    if (prev && (prev.phase === 'pending' || prev.phase === 'confirming')) {
      next = preserveCloseFields({
        ...prev,
        phase: 'stopped',
        completedAt: prev.completedAt ?? current.stopRequestedAt ?? nowMs
      })
    } else if (leadFilePath && !prev) {
      const parsed = readLeadConfirmationReport(leadFilePath, current.workspacePath)
      const st = fs.lstatSync(leadFilePath, { throwIfNoEntry: false })
      const mtimeMs = st ? Math.floor(st.mtimeMs) : nowMs
      if (parsed?.parsed) {
        const ledgerInvalid =
          current.findingsLedger?.leadConfirmationStatus === 'unparsed' &&
          Boolean(current.findingsLedger.leadValidationError)
        const upgradedCnt = Math.max(
          parsed.items.filter(i => i.decision === 'upgraded').length,
          current.findingsLedger?.leadUpgradedCount ?? 0
        )
        const mergedCnt =
          typeof current.findingsLedger?.leadMergedCount === 'number' && current.findingsLedger.leadMergedCount > 0
            ? current.findingsLedger.leadMergedCount
            : parsed.items.filter(i => i.decision === 'merged').length
        const prunedUnreasonableCnt =
          typeof current.findingsLedger?.leadPrunedUnreasonableCount === 'number' && current.findingsLedger.leadPrunedUnreasonableCount > 0
            ? current.findingsLedger.leadPrunedUnreasonableCount
            : parsed.items.filter(
                i => i.decision === 'rejected' && isUnreasonableRejectionCategory(i.rejectionCategory)
              ).length
        next = preserveCloseFields({
          slotId: leadSlot,
          agent: leadAgent,
          phase: ledgerInvalid ? 'unparsed' : 'confirmed',
          reportPath: leadFilePath,
          ...(leadDispatchId ? { dispatchId: leadDispatchId } : {}),
          ...(leadTaskId ? { taskId: leadTaskId } : {}),
          ...(leadHandle ? { launchRef: leadHandle } : {}),
          ...(leadSurface ? { launchSurface: leadSurface } : {}),
          startedAt: prev?.startedAt ?? mtimeMs,
          completedAt: mtimeMs,
          ...(ledgerInvalid
            ? { error: current.findingsLedger!.leadValidationError }
            : {
                confirmedCount: parsed.items.filter(i => i.decision === 'confirmed').length,
                ...(upgradedCnt > 0 ? { upgradedCount: upgradedCnt } : {}),
                ...(mergedCnt > 0 ? { mergedCount: mergedCnt } : {}),
                rejectedCount: parsed.items.filter(i => i.decision === 'rejected').length,
                ...(prunedUnreasonableCnt > 0 ? { prunedUnreasonableCount: prunedUnreasonableCnt } : {}),
                downgradedCount: parsed.items.filter(i => i.decision === 'downgraded').length,
                addedCount: parsed.addedFindings?.length ?? 0,
                ...(parsed.summary ? { summary: parsed.summary } : {}),
                ...(parsed.architectureRecommendation ? { architectureRecommendation: parsed.architectureRecommendation } : {})
              })
        })
      }
    }
  } else if (leadFilePath) {
    const parsed = readLeadConfirmationReport(leadFilePath, current.workspacePath)
    const st = fs.lstatSync(leadFilePath, { throwIfNoEntry: false })
    const mtimeMs = st ? Math.floor(st.mtimeMs) : nowMs
    if (parsed?.parsed) {
      const ledgerInvalid =
        current.findingsLedger?.leadConfirmationStatus === 'unparsed' &&
        Boolean(current.findingsLedger.leadValidationError)
      const upgradedCnt = Math.max(
        parsed.items.filter(i => i.decision === 'upgraded').length,
        current.findingsLedger?.leadUpgradedCount ?? 0
      )
      const mergedCnt =
        typeof current.findingsLedger?.leadMergedCount === 'number' && current.findingsLedger.leadMergedCount > 0
          ? current.findingsLedger.leadMergedCount
          : parsed.items.filter(i => i.decision === 'merged').length
      const prunedUnreasonableCnt =
        typeof current.findingsLedger?.leadPrunedUnreasonableCount === 'number' && current.findingsLedger.leadPrunedUnreasonableCount > 0
          ? current.findingsLedger.leadPrunedUnreasonableCount
          : parsed.items.filter(
              i => i.decision === 'rejected' && isUnreasonableRejectionCategory(i.rejectionCategory)
            ).length
      next = preserveCloseFields({
        slotId: leadSlot,
        agent: leadAgent,
        phase: ledgerInvalid ? 'unparsed' : 'confirmed',
        reportPath: leadFilePath,
        ...(leadDispatchId ? { dispatchId: leadDispatchId } : {}),
        ...(leadTaskId ? { taskId: leadTaskId } : {}),
        ...(leadHandle ? { launchRef: leadHandle } : {}),
        ...(leadSurface ? { launchSurface: leadSurface } : {}),
        startedAt: prev?.startedAt ?? coordState?.updatedAt ?? mtimeMs,
        completedAt: mtimeMs,
        ...(ledgerInvalid
          ? { error: current.findingsLedger!.leadValidationError }
          : {
              confirmedCount: parsed.items.filter(i => i.decision === 'confirmed').length,
              ...(upgradedCnt > 0 ? { upgradedCount: upgradedCnt } : {}),
              ...(mergedCnt > 0 ? { mergedCount: mergedCnt } : {}),
              rejectedCount: parsed.items.filter(i => i.decision === 'rejected').length,
              ...(prunedUnreasonableCnt > 0 ? { prunedUnreasonableCount: prunedUnreasonableCnt } : {}),
              downgradedCount: parsed.items.filter(i => i.decision === 'downgraded').length,
              addedCount: parsed.addedFindings?.length ?? 0,
              ...(parsed.summary ? { summary: parsed.summary } : {}),
              ...(parsed.architectureRecommendation ? { architectureRecommendation: parsed.architectureRecommendation } : {})
            })
      })
    } else {
      // Fail-closed O1: malformed or missing reviewdock-lead-confirmation JSON block
      next = preserveCloseFields({
        slotId: leadSlot,
        agent: leadAgent,
        phase: 'unparsed',
        reportPath: leadFilePath,
        ...(leadDispatchId ? { dispatchId: leadDispatchId } : {}),
        ...(leadTaskId ? { taskId: leadTaskId } : {}),
        ...(leadHandle ? { launchRef: leadHandle } : {}),
        ...(leadSurface ? { launchSurface: leadSurface } : {}),
        startedAt: prev?.startedAt ?? mtimeMs,
        completedAt: mtimeMs,
        error: parsed?.error || 'Lead confirmation report is missing a valid reviewdock-lead-confirmation JSON block'
      })
    }
  } else {
    const allReportsReady = current.launched.length > 0 && current.launched.every(x => x.stage === 'reportReady')
    const unparsedSlots = collectUnparsedReportSlots(current.launched)
    const hasMissingVer = Boolean(
      current.findingsLedger?.missingVerificationSlots && current.findingsLedger.missingVerificationSlots.length > 0
    )
    const leadDispatchFailed = coordState?.leadDispatch?.status === 'failed'
    const intraArchCrossPending = Boolean(
      isIntraRoundArchCrossReviewEnabled(current) &&
      current.architectureCrossReview?.phase !== 'converged' &&
      current.architectureCrossReview?.phase !== 'completed'
    )
    if (leadDispatchFailed) {
      next = preserveCloseFields({
        slotId: leadSlot,
        agent: leadAgent,
        phase: 'failed',
        reportPath: defaultReportPath,
        ...(leadDispatchId ? { dispatchId: leadDispatchId } : {}),
        ...(leadTaskId ? { taskId: leadTaskId } : {}),
        ...(leadHandle ? { launchRef: leadHandle } : {}),
        ...(leadSurface ? { launchSurface: leadSurface } : {}),
        startedAt: prev?.startedAt ?? coordState?.updatedAt ?? nowMs,
        completedAt: nowMs,
        error: coordState?.leadDispatch?.error || 'Lead Reviewer confirmation dispatch failed'
      })
    } else if (coordState?.phase === 'lead-confirming' || specLeadExists || Boolean(coordState?.leadDispatch)) {
      next = preserveCloseFields({
        slotId: leadSlot,
        agent: leadAgent,
        phase: 'confirming',
        reportPath: defaultReportPath,
        ...(leadDispatchId ? { dispatchId: leadDispatchId } : {}),
        ...(leadTaskId ? { taskId: leadTaskId } : {}),
        ...(leadHandle ? { launchRef: leadHandle } : {}),
        ...(leadSurface ? { launchSurface: leadSurface } : {}),
        startedAt: prev?.startedAt ?? coordState?.updatedAt ?? nowMs
      })
    } else if (!intraArchCrossPending && allReportsReady && unparsedSlots.length === 0 && !hasMissingVer && current.dispatchMode === 'orchestrated') {
      if (coordState?.phase === 'completed' || coordState?.phase === 'skipped') {
        // Coordinator prematurely settled without producing lead-confirmation.md -> fail-closed O1
        next = preserveCloseFields({
          slotId: leadSlot,
          agent: leadAgent,
          phase: 'unparsed',
          reportPath: defaultReportPath,
          ...(leadDispatchId ? { dispatchId: leadDispatchId } : {}),
          ...(leadHandle ? { launchRef: leadHandle } : {}),
          startedAt: prev?.startedAt ?? coordState.updatedAt ?? nowMs,
          completedAt: coordState.updatedAt ?? nowMs,
          error: 'Required Lead Reviewer confirmation report is missing'
        })
      } else {
        const maxReportTs = current.launched.reduce((acc, x) => Math.max(acc, x.completedAt || x.reportMtimeMs || 0), 0)
        next = preserveCloseFields({
          slotId: leadSlot,
          agent: leadAgent,
          phase: 'pending',
          reportPath: defaultReportPath,
          ...(leadDispatchId ? { dispatchId: leadDispatchId } : {}),
          ...(leadHandle ? { launchRef: leadHandle } : {}),
          ...(leadSurface ? { launchSurface: leadSurface } : {}),
          startedAt: prev?.startedAt ?? (maxReportTs || nowMs)
        })
      }
    }
  }

  if (next && !stableJsonEquals(prev || null, next)) {
    current.leadConfirmation = next
    changed = true
  }
  return changed
}

function syncLeadConfirmationStateFromLedger(current: Run): boolean {
  const lc = current.leadConfirmation
  const ledger = current.findingsLedger
  if (!lc || !ledger) return false
  let changed = false
  if (ledger.leadConfirmationStatus === 'unparsed' && lc.phase === 'confirmed') {
    lc.phase = 'unparsed'
    lc.error = ledger.leadValidationError || lc.error || 'Lead confirmation failed ledger validation'
    changed = true
  } else if (ledger.leadConfirmationStatus === 'confirmed' && lc.phase === 'confirmed') {
    if (typeof ledger.leadUpgradedCount === 'number' && ledger.leadUpgradedCount > (lc.upgradedCount ?? 0)) {
      lc.upgradedCount = ledger.leadUpgradedCount
      changed = true
    }
    if (typeof ledger.leadMergedCount === 'number' && ledger.leadMergedCount > 0 && lc.mergedCount !== ledger.leadMergedCount) {
      lc.mergedCount = ledger.leadMergedCount
      changed = true
    }
    if (
      typeof ledger.leadPrunedUnreasonableCount === 'number' &&
      ledger.leadPrunedUnreasonableCount > 0 &&
      lc.prunedUnreasonableCount !== ledger.leadPrunedUnreasonableCount
    ) {
      lc.prunedUnreasonableCount = ledger.leadPrunedUnreasonableCount
      changed = true
    }
  }
  return changed
}

/**
 * Reconcile pre-fix plan negotiation & confirmation state (`fix-plan.md` + `fix-plan-approval-<slotId>.md`)
 * for non-reviewer (`origin`) fixes BEFORE pre-fix git cursor snapshotting and `shouldPreInitFix`.
 * Enforces strict fail-closed semantics:
 * - Unapproved/missing/malformed plan approvals never unlock `fixing` or settle as `PASS`.
 * - Bypass detection: if `origin` writes a non-skipped `fix-summary-*.md` without an approved plan,
 *   keeps `fixPlanConfirmation.phase = 'unparsed'` so the gate stays fail-closed.
 */
export function reconcileFixPlanConfirmationState(
  current: Run,
  dir: string,
  coordState: CrCoordinatorState | null
): boolean {
  const required = isFixPlanConfirmationRequired(current, current.findingsLedger)
  if (!required && !current.fixPlanConfirmation) return false

  const activeArtifactDir = resolveActiveRoundArtifactDir(current, dir)
  const isInPlaceExtendedRound = activeArtifactDir !== dir
  const userStopped = Boolean(current.stopRequestedAt && current.stopReason !== 'convergence_halted')
  const nowMs = Date.now()

  // Wait until audit reports + cross-review + Lead confirmation have settled before initializing in-round plan confirmation.
  const allReportsReady = current.launched.length > 0 && current.launched.every(x => x.stage === 'reportReady')
  const unparsedSlots = collectUnparsedReportSlots(current.launched)
  const hasMissingVer = Boolean(
    current.findingsLedger?.missingVerificationSlots && current.findingsLedger.missingVerificationSlots.length > 0
  )
  const archCrossBlocking = Boolean(
    !isInPlaceExtendedRound &&
    isIntraRoundArchCrossReviewEnabled(current) &&
    current.architectureCrossReview?.phase !== 'converged' &&
    current.architectureCrossReview?.phase !== 'completed'
  )
  const leadBlocking = Boolean(
    !isInPlaceExtendedRound &&
    isLeadConfirmationRequiredForRound(current) &&
    current.leadConfirmation?.phase !== 'confirmed'
  )
  const upstreamReady = isInPlaceExtendedRound || (allReportsReady && unparsedSlots.length === 0 && !hasMissingVer && !archCrossBlocking && !leadBlocking)
  if (!upstreamReady && !current.fixPlanConfirmation) return false

  const prev = current.fixPlanConfirmation
  const lineup = current.expected.length > 0 ? current.expected : current.launched.map(x => slotKeyOf(x))
  const confirmers =
    prev?.confirmers && prev.confirmers.length > 0 && prev.confirmers.every(s => lineup.includes(s))
      ? [...prev.confirmers]
      : resolveFixPlanConfirmers(current, current.findingsLedger)
  if (confirmers.length === 0 && !prev) return false

  const explicitPlanPath = resolveCoordinatorFixPlanPath(dir, coordState?.fixPlanPath)
  const defaultPlanPath = path.join(activeArtifactDir, FIX_PLAN_FILENAME)
  const planPath =
    explicitPlanPath && (!isInPlaceExtendedRound || path.dirname(explicitPlanPath) === activeArtifactDir)
      ? explicitPlanPath
      : defaultPlanPath

  const planExists = Boolean(
    fs.lstatSync(planPath, { throwIfNoEntry: false })?.isFile() &&
    (fs.lstatSync(planPath, { throwIfNoEntry: false })?.size ?? 0) > 0
  )
  const parsedPlan = planExists ? readFixPlanReport(planPath) : null

  const prevApprovalsBySlot = new Map<ReviewerSlotId, CrFixPlanConfirmerState>(
    (prev?.approvals ?? []).map(a => [a.slotId, a] as const)
  )
  const coordPlanDispatches = new Map(
    (coordState?.fixPlanDispatches ?? []).map(d => [slotKeyOf(d), d] as const)
  )

  const approvalsBySlot = new Map<ReviewerSlotId, ParsedFixPlanApproval | null>()
  const approvalStates: CrFixPlanConfirmerState[] = []
  let anySpecPlanExists = false
  let anyDispatchFailed = false
  let dispatchFailError: string | undefined
  let maxApprovalMtime = 0

  for (const slotId of confirmers) {
    const apprPath = path.join(activeArtifactDir, resolveFixPlanApprovalFileName(slotId))
    const apprStat = fs.lstatSync(apprPath, { throwIfNoEntry: false })
    const apprExists = Boolean(apprStat?.isFile() && apprStat.size > 0)
    const parsedAppr = apprExists ? readFixPlanApprovalReport(apprPath) : null
    if (apprExists && apprStat) {
      maxApprovalMtime = Math.max(maxApprovalMtime, Math.floor(apprStat.mtimeMs))
    }
    approvalsBySlot.set(slotId, parsedAppr)

    const specPlanPath = path.join(activeArtifactDir, `spec-plan-${slotId}.md`)
    if (fs.lstatSync(specPlanPath, { throwIfNoEntry: false })?.isFile()) {
      anySpecPlanExists = true
    }

    const prevSlot = prevApprovalsBySlot.get(slotId)
    const cDisp = coordPlanDispatches.get(slotId)
    if (cDisp?.status === 'failed') {
      anyDispatchFailed = true
      if (!dispatchFailError) dispatchFailError = cDisp.error || `Fix-plan confirmation dispatch failed for ${slotId}`
    }

    let dispatchId = cDisp?.dispatchId ?? prevSlot?.dispatchId
    let taskId = cDisp?.taskId ?? prevSlot?.taskId
    let launchRef = cDisp?.handle ?? prevSlot?.launchRef
    let launchSurface: 'terminal' | 'chat' | undefined =
      cDisp?.workerMode === 'structured'
        ? 'chat'
        : cDisp?.workerMode === 'terminal'
          ? 'terminal'
          : prevSlot?.launchSurface

    const planOutFile = path.join(activeArtifactDir, `dispatch-plan-${slotId}.out`)
    const planOutStat = fs.lstatSync(planOutFile, { throwIfNoEntry: false })
    if (planOutStat?.isFile() && planOutStat.size > 0) {
      const parsedOut = parseOrchestrationDispatchOut(readTextPrefix(planOutFile, 256 * 1024))
      if (parsedOut) {
        if (!dispatchId && parsedOut.dispatchId) dispatchId = parsedOut.dispatchId
        if (!taskId && parsedOut.taskId) taskId = parsedOut.taskId
        if (!launchRef && parsedOut.handle) launchRef = parsedOut.handle
        if (!launchSurface && parsedOut.workerMode) {
          launchSurface = parsedOut.workerMode === 'structured' ? 'chat' : 'terminal'
        }
        if (!cDisp?.status && parsedOut.ok === false) {
          anyDispatchFailed = true
          if (!dispatchFailError) dispatchFailError = parsedOut.error || `Fix-plan confirmation dispatch failed for ${slotId}`
        }
      }
    }

    // In-round live session reuse fallback: reuse the reviewer's initial dispatchId/handle when not relaunched
    if (!isInPlaceExtendedRound) {
      const launchedItem = current.launched.find(x => slotKeyOf(x) === slotId)
      if (!dispatchId && launchedItem?.dispatchId) dispatchId = launchedItem.dispatchId
      if (!launchRef && launchedItem?.launchRef) launchRef = launchedItem.launchRef
      if (!launchSurface && launchedItem?.launchSurface) launchSurface = launchedItem.launchSurface
    }

    const entry: CrFixPlanConfirmerState = {
      slotId,
      agent: baseAgentOf(slotId),
      approvalPath: apprPath,
      ...(parsedAppr?.parsed && parsedAppr.decision ? { decision: parsedAppr.decision } : {}),
      ...(parsedAppr?.parsed && parsedAppr.attempt !== undefined ? { attempt: parsedAppr.attempt } : {}),
      ...(parsedAppr?.parsed && parsedAppr.summary ? { summary: parsedAppr.summary } : {}),
      ...(parsedAppr ? { parsed: parsedAppr.parsed } : {}),
      ...(parsedAppr && !parsedAppr.parsed && parsedAppr.error ? { error: parsedAppr.error } : {}),
      ...(dispatchId ? { dispatchId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(launchRef ? { launchRef } : {}),
      ...(launchSurface ? { launchSurface } : {}),
      ...(prevSlot?.liveState ? { liveState: prevSlot.liveState } : {}),
      ...(prevSlot?.liveUpdatedAt !== undefined ? { liveUpdatedAt: prevSlot.liveUpdatedAt } : {}),
      ...(apprExists && apprStat ? { completedAt: Math.floor(apprStat.mtimeMs) } : prevSlot?.completedAt !== undefined ? { completedAt: prevSlot.completedAt } : {}),
      ...(prevSlot?.sessionClosedAt !== undefined ? { sessionClosedAt: prevSlot.sessionClosedAt } : {}),
      ...(prevSlot?.sessionCloseStatus ? { sessionCloseStatus: prevSlot.sessionCloseStatus } : {}),
      ...(prevSlot?.sessionCloseError ? { sessionCloseError: prevSlot.sessionCloseError } : {}),
      ...(prevSlot?.sessionCloseDeferredAt !== undefined ? { sessionCloseDeferredAt: prevSlot.sessionCloseDeferredAt } : {}),
      ...(prevSlot?.sessionCloseLastAttemptAt !== undefined ? { sessionCloseLastAttemptAt: prevSlot.sessionCloseLastAttemptAt } : {}),
      ...(prevSlot?.sessionCloseAttempts !== undefined ? { sessionCloseAttempts: prevSlot.sessionCloseAttempts } : {})
    }
    approvalStates.push(entry)
  }

  // Detect whether origin wrote a fix-summary file (distinguishing all-rejected `skipped` vs unauthorized bypass).
  const candidateOriginSlots = Array.from(
    new Set<ReviewerSlotId>([
      ...(current.coordinator?.agent ? [current.coordinator.agent] : []),
      ...(current.fixPlan?.agent ? [current.fixPlan.agent] : []),
      ...lineup
    ])
  )
  let detectedFixSummaryStatus: 'fixed' | 'skipped' | 'halted' | 'blocked' | null = null
  let detectedFixSummaryMtime = 0
  for (const s of candidateOriginSlots) {
    const fpath = path.join(activeArtifactDir, `fix-summary-${s}.md`)
    const st = fs.lstatSync(fpath, { throwIfNoEntry: false })
    if (!st?.isFile() || st.size === 0) continue
    const parsedFix = parseFixSummaryMarkdown(readTextPrefix(fpath, MAX_REPORT_PARSE_BYTES))
    detectedFixSummaryStatus = parsedFix.status
    detectedFixSummaryMtime = Math.floor(st.mtimeMs)
    break
  }
  const coordSkipped =
    coordState?.round === current.round &&
    (coordState.phase === 'skipped' || coordState.decision === 'skipped')
  const coordFixed =
    coordState?.round === current.round &&
    coordState.decision === 'fixed'
  const coordHalted =
    coordState?.round === current.round &&
    (coordState.phase === 'halted' || coordState.decision === 'halted')

  const maxAttempts = prev?.maxAttempts ?? MAX_FIX_PLAN_ATTEMPTS
  const evalRes = evaluateFixPlanApprovals({
    plan: parsedPlan,
    confirmers,
    approvalsBySlot,
    maxAttempts
  })
  const currentAttempt = parsedPlan?.parsed && parsedPlan.attempt
    ? parsedPlan.attempt
    : (coordState?.fixPlanAttempt ?? prev?.attempt ?? 1)
  const targetIssueIds = parsedPlan?.parsed && parsedPlan.targetIssueIds?.length
    ? parsedPlan.targetIssueIds
    : prev?.targetIssueIds

  const maxReportTs = current.launched.reduce((acc, x) => Math.max(acc, x.completedAt || x.reportMtimeMs || 0), 0)
  const defaultStartedAt =
    prev?.startedAt ??
    current.leadConfirmation?.completedAt ??
    (maxReportTs || coordState?.updatedAt || nowMs)

  // If pre-fix plan confirmation is no longer required (e.g. policy switched to read-only or all
  // blocking findings resolved), never fail-closed an obsolete pending state.
  if (!required && prev) {
    if (prev.phase === 'pending' || prev.phase === 'confirming' || prev.phase === 'revising') {
      current.fixPlanConfirmation = {
        ...prev,
        phase: userStopped ? 'stopped' : 'skipped',
        completedAt: prev.completedAt ?? nowMs
      }
      return true
    }
    return false
  }

  let next: CrFixPlanConfirmationState | undefined

  if (userStopped) {
    if (prev && (prev.phase === 'pending' || prev.phase === 'confirming' || prev.phase === 'revising')) {
      next = {
        ...prev,
        phase: 'stopped',
        attempt: currentAttempt,
        maxAttempts,
        confirmers,
        planPath,
        ...(targetIssueIds ? { targetIssueIds } : {}),
        approvals: approvalStates,
        completedAt: prev.completedAt ?? current.stopRequestedAt ?? nowMs
      }
    }
  } else if (evalRes.status === 'approved') {
    const firstSummary = approvalStates.find(a => a.summary)?.summary
    next = {
      phase: 'approved',
      attempt: evalRes.attempt,
      maxAttempts,
      confirmers,
      planPath,
      ...(targetIssueIds ? { targetIssueIds } : {}),
      approvals: approvalStates,
      ...(firstSummary ? { summary: firstSummary } : {}),
      startedAt: defaultStartedAt,
      completedAt: maxApprovalMtime || nowMs
    }
  } else if (
    (detectedFixSummaryStatus === 'skipped' || coordSkipped) &&
    detectedFixSummaryStatus !== 'fixed' &&
    !coordFixed &&
    evalRes.status !== 'rejected'
  ) {
    // All blockers dismissed as false positives (zero edits) -> plan confirmation skipped cleanly.
    next = {
      phase: 'skipped',
      attempt: currentAttempt,
      maxAttempts,
      confirmers,
      planPath,
      ...(targetIssueIds ? { targetIssueIds } : {}),
      approvals: approvalStates,
      summary: coordState?.reason || 'Skipped: author assessed all blocking findings as false positives',
      startedAt: defaultStartedAt,
      completedAt: detectedFixSummaryMtime || coordState?.updatedAt || nowMs
    }
  } else if (detectedFixSummaryStatus === 'fixed' || coordFixed) {
    // Fail-closed bypass detection: origin wrote fix-summary / applied fix WITHOUT approved plan!
    next = {
      phase: 'unparsed',
      attempt: currentAttempt,
      maxAttempts,
      confirmers,
      planPath,
      ...(targetIssueIds ? { targetIssueIds } : {}),
      approvals: approvalStates,
      error: evalRes.error || 'Fix was applied without required reviewer fix-plan approval (fail-closed)',
      startedAt: defaultStartedAt,
      completedAt: detectedFixSummaryMtime || nowMs
    }
  } else if (evalRes.status === 'rejected') {
    const firstSummary = approvalStates.find(a => a.decision === 'rejected' && a.summary)?.summary
      ?? approvalStates.find(a => a.summary)?.summary
    next = {
      phase: 'rejected',
      attempt: evalRes.attempt,
      maxAttempts,
      confirmers,
      planPath,
      ...(targetIssueIds ? { targetIssueIds } : {}),
      approvals: approvalStates,
      ...(firstSummary ? { summary: firstSummary } : {}),
      error: evalRes.error || 'Fix plan was rejected by reviewer(s)',
      startedAt: defaultStartedAt,
      completedAt: maxApprovalMtime || nowMs
    }
  } else if (evalRes.status === 'unparsed') {
    next = {
      phase: 'unparsed',
      attempt: evalRes.attempt,
      maxAttempts,
      confirmers,
      planPath,
      ...(targetIssueIds ? { targetIssueIds } : {}),
      approvals: approvalStates,
      error: evalRes.error || 'Fix plan or reviewer approval block is malformed',
      startedAt: defaultStartedAt,
      completedAt: nowMs
    }
  } else if (anyDispatchFailed) {
    next = {
      phase: 'failed',
      attempt: currentAttempt,
      maxAttempts,
      confirmers,
      planPath,
      ...(targetIssueIds ? { targetIssueIds } : {}),
      approvals: approvalStates,
      error: dispatchFailError || 'Fix-plan confirmation dispatch failed',
      startedAt: defaultStartedAt,
      completedAt: nowMs
    }
  } else if (evalRes.status === 'revise') {
    const revSummary = approvalStates.find(a => a.decision === 'revise' && a.summary)?.summary
    next = {
      phase: 'revising',
      attempt: evalRes.attempt,
      maxAttempts,
      confirmers,
      planPath,
      ...(targetIssueIds ? { targetIssueIds } : {}),
      approvals: approvalStates,
      ...(revSummary ? { summary: revSummary } : {}),
      startedAt: defaultStartedAt
    }
  } else if (coordHalted && !planExists) {
    next = {
      phase: 'rejected',
      attempt: currentAttempt,
      maxAttempts,
      confirmers,
      planPath,
      ...(targetIssueIds ? { targetIssueIds } : {}),
      approvals: approvalStates,
      error: coordState?.reason || 'Halted during pre-fix plan negotiation',
      startedAt: defaultStartedAt,
      completedAt: coordState?.updatedAt ?? nowMs
    }
  } else if (planExists || coordState?.phase === 'plan-confirming' || anySpecPlanExists || Boolean(coordState?.fixPlanDispatches?.length)) {
    next = {
      phase: 'confirming',
      attempt: currentAttempt,
      maxAttempts,
      confirmers,
      planPath,
      ...(targetIssueIds ? { targetIssueIds } : {}),
      approvals: approvalStates,
      startedAt: defaultStartedAt
    }
  } else if (coordState?.round === current.round && coordState.phase === 'completed') {
    // Coordinator prematurely settled without producing fix-plan.md or skipping -> fail-closed
    next = {
      phase: 'unparsed',
      attempt: currentAttempt,
      maxAttempts,
      confirmers,
      planPath,
      ...(targetIssueIds ? { targetIssueIds } : {}),
      approvals: approvalStates,
      error: 'Required pre-fix plan confirmation is missing',
      startedAt: defaultStartedAt,
      completedAt: coordState.updatedAt ?? nowMs
    }
  } else if (required && upstreamReady) {
    next = {
      phase: 'pending',
      attempt: currentAttempt,
      maxAttempts,
      confirmers,
      planPath,
      ...(targetIssueIds ? { targetIssueIds } : {}),
      approvals: approvalStates,
      startedAt: defaultStartedAt
    }
  }

  if (next && !stableJsonEquals(prev || null, next)) {
    current.fixPlanConfirmation = next
    return true
  }
  return false
}

export function reconcileOrchestrationArtifacts(current: Run, dir: string): boolean {
  let changed = false
  const coordState = readCoordinatorState(dir)
  if (coordState && coordState.updatedAt > (current.reconciledCoordinatorUpdatedAt ?? 0)) {
    current.reconciledCoordinatorUpdatedAt = coordState.updatedAt
    changed = true
  }
  const stateDispatchMap = new Map(
    (coordState?.dispatches ?? []).map(entry => [slotKeyOf(entry), entry] as const)
  )
  const isCoordinatedStrategy =
    current.coordinator?.strategy === 'focused-chat' ||
    current.coordinator?.strategy === 'focused-terminal' ||
    current.coordinator?.strategy === 'launched-session'

  // 1. Consume structured coordinator-state.json dispatch records FIRST.
  if (coordState && stateDispatchMap.size > 0) {
    for (const item of current.launched) {
      const entry = stateDispatchMap.get(slotKeyOf(item))
      if (!entry) continue
      if (entry.orchestrationRunId && current.coordinator && !current.coordinator.orchestrationRunId) {
        current.coordinator.orchestrationRunId = entry.orchestrationRunId
        changed = true
      }
      if (entry.dispatchId && item.dispatchId !== entry.dispatchId) {
        item.dispatchId = entry.dispatchId
        changed = true
      }
      if (entry.taskId && item.taskId !== entry.taskId) {
        item.taskId = entry.taskId
        changed = true
      }
      if (
        isCoordinatedStrategy &&
        entry.status !== 'failed' &&
        (entry.dispatchId || entry.status === 'dispatched' || entry.status === 'completed') &&
        (item.status === 'unknown' || item.status === 'pending' || item.stage === 'queued')
      ) {
        item.status = 'accepted'
        item.stage = 'promptDelivered'
        if (!item.startedAt) item.startedAt = coordState.updatedAt || Date.now()
        delete item.error
        changed = true
      }
      if (entry.handle && item.launchRef !== entry.handle) {
        item.launchRef = entry.handle
        changed = true
      }
      if (entry.workerMode && item.workerMode !== entry.workerMode) {
        item.workerMode = entry.workerMode
        item.launchSurface = entry.workerMode === 'structured' ? 'chat' : 'terminal'
        changed = true
      }
      if (entry.status === 'failed' && item.stage !== 'reportReady' && item.status !== 'failed' && item.status !== 'cancelled') {
        item.status = 'failed'
        item.error = (entry.error || 'Orca orchestration worker-start failed').slice(0, 600)
        changed = true
      }
    }
  }

  // 2. Fallback / supplement from orchestration-run.json and dispatch-<slotId>.out.
  const activeArtifactDir = resolveActiveRoundArtifactDir(current, dir)
  const isInPlaceExtendedRound = activeArtifactDir !== dir
  if (current.coordinator && !current.coordinator.orchestrationRunId) {
    const fileRunId =
      (isInPlaceExtendedRound ? readOrchestrationRunIdFromFile(activeArtifactDir) : undefined) ??
      readOrchestrationRunIdFromFile(dir)
    if (fileRunId) {
      current.coordinator.orchestrationRunId = fileRunId
      changed = true
    }
  }

  for (const item of current.launched) {
    const sKey = slotKeyOf(item)
    const stateEntry = stateDispatchMap.get(sKey)
    const outFile = path.join(activeArtifactDir, `dispatch-${sKey}.out`)
    const info = fs.lstatSync(outFile, { throwIfNoEntry: false })
    if (!info?.isFile() || info.size === 0) continue
    const parsed = parseOrchestrationDispatchOut(readTextPrefix(outFile, 256 * 1024))
    if (!parsed) continue
    if (parsed.runId && current.coordinator && !current.coordinator.orchestrationRunId) {
      current.coordinator.orchestrationRunId = parsed.runId
      changed = true
    }
    if (!stateEntry?.dispatchId && parsed.dispatchId && item.dispatchId !== parsed.dispatchId) {
      item.dispatchId = parsed.dispatchId
      changed = true
    }
    if (!stateEntry?.taskId && parsed.taskId && item.taskId !== parsed.taskId) {
      item.taskId = parsed.taskId
      changed = true
    }
    if (
      !stateEntry?.status &&
      isCoordinatedStrategy &&
      parsed.ok === true &&
      parsed.dispatchId &&
      (item.status === 'unknown' || item.status === 'pending' || item.stage === 'queued')
    ) {
      item.status = 'accepted'
      item.stage = 'promptDelivered'
      if (!item.startedAt) item.startedAt = Math.floor(info.mtimeMs) || Date.now()
      delete item.error
      changed = true
    }
    if (!stateEntry?.handle && parsed.handle && item.launchRef !== parsed.handle) {
      item.launchRef = parsed.handle
      changed = true
    }
    if (!stateEntry?.workerMode && parsed.workerMode && item.workerMode !== parsed.workerMode) {
      item.workerMode = parsed.workerMode
      item.launchSurface = parsed.workerMode === 'structured' ? 'chat' : 'terminal'
      changed = true
    }
    if (!stateEntry?.status && parsed.ok === false && item.stage !== 'reportReady' && item.status !== 'failed' && item.status !== 'cancelled') {
      item.status = 'failed'
      item.error = (parsed.error || 'Orca orchestration worker-start failed').slice(0, 600)
      changed = true
    }
  }

  // 2.2. Reconcile intra-round Architecture Mode r.2 cross-review dispatches (coordinator-state + dispatch-cross-<slot>.out).
  // Also capture initial proposal-v0.md snapshot once proposal-brief.md lands in a Design / Plan run.
  if (isDesignProposalRun(current)) {
    const initBrief = path.join(dir, 'proposal-brief.md')
    const initSnap = ensureInitialProposalSnapshot(dir, initBrief, current.proposalSnapshots)
    if (initSnap) {
      current.proposalSnapshots = [...(current.proposalSnapshots ?? []), initSnap]
      changed = true
    }
  }
  const crossDispatchMap = new Map(
    (coordState?.crossReviewDispatches ?? []).map(entry => [slotKeyOf(entry), entry] as const)
  )
  for (const item of current.launched) {
    const sKey = slotKeyOf(item)
    const cEntry = crossDispatchMap.get(sKey)
    if (cEntry?.dispatchId && item.crossReviewDispatchId !== cEntry.dispatchId) {
      item.crossReviewDispatchId = cEntry.dispatchId
      changed = true
    }
    const crossOutFile = path.join(activeArtifactDir, `dispatch-cross-${sKey}.out`)
    const crossOutStat = fs.lstatSync(crossOutFile, { throwIfNoEntry: false })
    if (crossOutStat?.isFile() && crossOutStat.size > 0) {
      const parsedCross = parseOrchestrationDispatchOut(readTextPrefix(crossOutFile, 256 * 1024))
      if (parsedCross?.dispatchId && !cEntry?.dispatchId && item.crossReviewDispatchId !== parsedCross.dispatchId) {
        item.crossReviewDispatchId = parsedCross.dispatchId
        changed = true
      }
    }
  }

  // 2.5. Reconcile Lead Reviewer confirmation state BEFORE fix-handoff evaluation so ReviewDock
  // never falsely enters 'fixing' or settles a round before Lead confirmation completes.
  if (reconcileLeadConfirmationState(current, dir, coordState)) {
    changed = true
  }

  // 2.8. Reconcile Pre-Fix Plan Confirmation state (for non-reviewer `origin` fixes) right after Lead
  // and BEFORE pre-fix worktree cursor capture and `shouldPreInitFix` so we never falsely start fixing
  // or trip the 120s origin idle watchdog while waiting for reviewer plan approval.
  if (reconcileFixPlanConfirmationState(current, dir, coordState)) {
    changed = true
  }

  // In orchestrated mode with an active fixPlan (`origin` or `reviewer`), re-snapshot baseline right before
  // entering fix phase, enforce mechanical convergence halt, accept skipped/halted/blocked/fixed coordinator
  // decisions, capture per-fixer role-named patches incrementally, and guard fixing with an idle watchdog.
  const userStopped = Boolean(current.stopRequestedAt && current.stopReason !== 'convergence_halted')
  const fixPlan = resolveEffectiveFixPlan(current)
  const isCurrentRoundReadOnlyContinuation = Boolean(
    Array.isArray(current.manualContinuations) &&
    current.manualContinuations.some(c => c.toRound === current.round)
  )
  if (
    current.dispatchMode === 'orchestrated' &&
    fixPlan.executor !== 'none' &&
    !userStopped &&
    !isCurrentRoundReadOnlyContinuation
  ) {
    const fixerRole: FixerRole = fixPlan.executor === 'reviewer' ? 'reviewer' : 'origin'
    const allReportsReady = current.launched.length > 0 && current.launched.every(x => x.stage === 'reportReady')
    const runFixReconcile = allReportsReady || (isInPlaceExtendedRound && (Boolean(current.fixHandoff) || Boolean(current.fixPlanConfirmation)))
    if (runFixReconcile) {
      const originReviewers = current.originReviewers && current.originReviewers.length > 0 ? current.originReviewers : current.expected
      const isProposerSeq = isProposerSequentialFixPlan(fixPlan)
      const summaryBlockingBySlot: SlotSummaryBlockingInfo[] = current.launched
        .filter(item => item.stage === 'reportReady' && item.findings)
        .map(item => ({
          slotId: slotKeyOf(item),
          high: Math.max(0, Math.trunc(item.findings!.high || 0)),
          medium: Math.max(0, Math.trunc(item.findings!.medium || 0)),
          blocking: Math.max(0, Math.trunc(item.findings!.blocking || 0)),
          verdict: item.findings!.verdict
        }))
      const proposerQueue = computeProposerFixQueue(current.findingsLedger, originReviewers, summaryBlockingBySlot, {
        ...(current.leadReviewer ? { leadReviewer: current.leadReviewer } : {})
      })
      const proposerSlots = proposerQueue.map(q => q.slotId)
      const ownedIdsBySlot = new Map<ReviewerSlotId, string[]>(proposerQueue.map(q => [q.slotId, q.issueIds]))
      const fixNeededSlots = current.launched.filter(item => itemNeedsSelfFix(item, current)).map(item => slotKeyOf(item))
      const candidateFixSlots: ReviewerSlotId[] = []
      const planFixerSlot = fixPlan.slotId || fixPlan.agent
      if (fixerRole === 'reviewer' && planFixerSlot) {
        candidateFixSlots.push(planFixerSlot)
      } else if (fixerRole === 'origin' && current.coordinator?.agent) {
        candidateFixSlots.push(current.coordinator.agent)
      }
      for (const s of proposerSlots) {
        if (!candidateFixSlots.includes(s)) candidateFixSlots.push(s)
      }
      for (const item of current.launched) {
        const sKey = slotKeyOf(item)
        if (!candidateFixSlots.includes(sKey)) candidateFixSlots.push(sKey)
      }
      const detectedFixFiles: Array<{ slot: ReviewerSlotId; agent: AgentId; path: string; mtimeMs: number }> = []
      for (const slot of candidateFixSlots) {
        const fpath = path.join(activeArtifactDir, `fix-summary-${slot}.md`)
        const st = fs.lstatSync(fpath, { throwIfNoEntry: false })
        if (st?.isFile() && st.size > 0) {
          detectedFixFiles.push({ slot, agent: baseAgentOf(slot), path: fpath, mtimeMs: Math.floor(st.mtimeMs) })
        }
      }

      // Consume coordinator-state.json decision & fixSummaryPath FIRST, then fall back to coordinator-decision.json.
      const defaultDecisionSlot: ReviewerSlotId =
        fixerRole === 'reviewer'
          ? (coordState?.activeFixSlot || planFixerSlot || proposerSlots[0] || originReviewers[0])
          : (current.coordinator?.agent || planFixerSlot || originReviewers[0])
      const stateInfo = buildDecisionFromCoordinatorState(dir, current.round, defaultDecisionSlot)
      if (stateInfo.stateFixSummaryPath) {
        const already = detectedFixFiles.some(df => path.resolve(df.path) === path.resolve(stateInfo.stateFixSummaryPath!))
        if (!already) {
          const st = fs.lstatSync(stateInfo.stateFixSummaryPath, { throwIfNoEntry: false })
          if (st?.isFile() && st.size > 0) {
            detectedFixFiles.push({ slot: defaultDecisionSlot, agent: baseAgentOf(defaultDecisionSlot), path: stateInfo.stateFixSummaryPath, mtimeMs: Math.floor(st.mtimeMs) })
          }
        }
      }
      detectedFixFiles.sort((a, b) => a.mtimeMs - b.mtimeMs)
      const decision =
        stateInfo.decision ??
        readCoordinatorDecision(activeArtifactDir, current.round) ??
        (isInPlaceExtendedRound ? readCoordinatorDecision(dir, current.round) : null)
      const latestCoordEvidenceTs = Math.max(
        current.reconciledCoordinatorUpdatedAt ?? 0,
        coordState?.updatedAt ?? 0,
        decision?.mtimeMs ?? 0,
        detectedFixFiles.reduce((acc, df) => Math.max(acc, df.mtimeMs), 0)
      )
      if (latestCoordEvidenceTs > (current.reconciledCoordinatorUpdatedAt ?? 0)) {
        current.reconciledCoordinatorUpdatedAt = latestCoordEvidenceTs
        changed = true
      }

      const haltCheck = evaluateConvergenceHalt(current)
      if (haltCheck) {
        if (applyMechanicalConvergenceHalt(current, dir, haltCheck)) {
          changed = true
        }
      } else if (current.convergenceHalted && current.stopReason !== 'convergence_halted') {
        delete current.convergenceHalted
        changed = true
      }

      const unparsedSlots = collectUnparsedReportSlots(current.launched)
      const hasMissingVerification = Boolean(
        current.findingsLedger?.missingVerificationSlots && current.findingsLedger.missingVerificationSlots.length > 0
      )
      const isSingleReviewerSelfFix = fixerRole === 'reviewer' && fixPlan.hasIndependentReReview === false
      const roundAllowsFix =
        current.round < current.maxRounds ||
        (isSingleReviewerSelfFix && current.round <= current.maxRounds) ||
        isInPlaceExtendedRound
      const archCrossBlocksFixStart = Boolean(
        !isInPlaceExtendedRound &&
        isIntraRoundArchCrossReviewEnabled(current) &&
        current.architectureCrossReview?.phase !== 'converged' &&
        current.architectureCrossReview?.phase !== 'completed'
      )
      const leadBlocksFixStart = Boolean(
        archCrossBlocksFixStart ||
        (!isInPlaceExtendedRound &&
          isLeadConfirmationRequiredForRound(current) &&
          current.leadConfirmation?.phase !== 'confirmed')
      )
      const planBlocksFixStart = Boolean(
        isFixPlanConfirmationRequired(current, current.findingsLedger) &&
        current.fixPlanConfirmation?.phase !== 'approved' &&
        current.fixPlanConfirmation?.phase !== 'skipped'
      )

      // M7: Re-snapshot worktree tree right when all audit reports (and Lead + pre-fix plan confirmation)
      // are ready and fixing is about to start, shrinking the diff baseline window down to actual edits.
      const cursorFile = path.join(activeArtifactDir, '.fix-tree-cursor.txt')
      const preFixMarker = path.join(activeArtifactDir, '.fix-tree-pre-fix.marker')
      const shouldRefreshPreFixCursor =
        !isInPlaceExtendedRound &&
        !leadBlocksFixStart &&
        !planBlocksFixStart &&
        !current.fixHandoff &&
        detectedFixFiles.length === 0 &&
        !decision &&
        !fs.lstatSync(preFixMarker, { throwIfNoEntry: false })?.isFile()
      if (
        shouldRefreshPreFixCursor ||
        (!leadBlocksFixStart && !planBlocksFixStart && !fs.lstatSync(cursorFile, { throwIfNoEntry: false })?.isFile())
      ) {
        try {
          const tmpIdx = path.join(activeArtifactDir, `.git-idx-prefix-${randomUUID()}`)
          const baseTree = captureGitWorktreeTree(current.workspacePath, tmpIdx)
          if (baseTree) {
            atomicWriteFile(cursorFile, baseTree + '\n')
            if (shouldRefreshPreFixCursor) {
              atomicWriteFile(preFixMarker, String(Date.now()) + '\n')
            }
          }
        } catch { /* non-git */ }
      }

      const hasActionableFixes = isProposerSeq
        ? proposerSlots.length > 0
        : isSingleReviewerSelfFix && current.findingsLedger
          ? proposerSlots.length > 0
          : current.findingsLedger?.leadConfirmationStatus === 'confirmed'
            ? proposerSlots.length > 0
            : isInPlaceExtendedRound
              ? Boolean(current.fixPlanConfirmation?.phase === 'approved')
              : fixNeededSlots.length > 0
      const shouldPreInitFix =
        (!isInPlaceExtendedRound || current.fixPlanConfirmation?.phase === 'approved') &&
        !current.fixHandoff &&
        !current.convergenceHalted &&
        !leadBlocksFixStart &&
        !planBlocksFixStart &&
        unparsedSlots.length === 0 &&
        !hasMissingVerification &&
        roundAllowsFix &&
        hasActionableFixes

      // Allow initializing fixHandoff when plan is approved (normal flow) OR when an explicit fix/decision
      // artifact already exists on disk (so skipped/halted coordinator decisions settle cleanly and unauthorized
      // bypass edits still capture undo patches while evaluateGate keeps the run fail-closed at fixPlanUnparsed).
      const hasExplicitFixArtifact = detectedFixFiles.length > 0 || Boolean(decision)
      if (!current.fixHandoff && !leadBlocksFixStart && (shouldPreInitFix || hasExplicitFixArtifact)) {
        const decisionSlot = decision?.slotId || decision?.agent
        let queueSlots: ReviewerSlotId[]
        if (isProposerSeq) {
          // Proposer-owned sequential queue: ONLY slots owning actionable blocking findings
          // (in configured slot order), plus any explicit coordinator fixQueue / already-written fix files.
          const orderedSeed: ReviewerSlotId[] = []
          const pushQ = (s?: ReviewerSlotId) => {
            if (s && !orderedSeed.includes(s)) orderedSeed.push(s)
          }
          for (const s of proposerSlots) pushQ(s)
          if (Array.isArray(coordState?.fixQueue)) {
            for (const s of coordState.fixQueue) pushQ(s)
          }
          for (const df of detectedFixFiles) pushQ(df.slot)
          if (orderedSeed.length === 0 && decisionSlot) pushQ(decisionSlot)
          if (orderedSeed.length === 0 && originReviewers[0]) pushQ(originReviewers[0])
          queueSlots = orderedSeed
        } else {
          const authorSlot: ReviewerSlotId =
            fixerRole === 'reviewer'
              ? (planFixerSlot || decisionSlot || originReviewers[0])
              : (decisionSlot || current.coordinator?.agent || planFixerSlot || originReviewers[0])
          queueSlots = Array.from(new Set<ReviewerSlotId>([authorSlot, ...detectedFixFiles.map(x => x.slot)]))
        }
        // L3: Compute reReviewers through the single authoritative resolveReReviewersForFixPlan helper.
        const reReviewers = resolveReReviewersForFixPlan(current, queueSlots)
        const maxReportTs = current.launched.reduce((acc, x) => Math.max(acc, x.completedAt || x.reportMtimeMs || 0), 0)
        const startTs = detectedFixFiles[0]?.mtimeMs ?? decision?.mtimeMs ?? (maxReportTs || Date.now())
        const firstSlot = queueSlots[0]
        current.fixHandoff = {
          mode: originReviewers.length > 1 ? 'multiAgentCrossReview' : 'singleDirectFix',
          ...(fixerRole === 'origin' ? { owner: 'originalSession' as const } : {}),
          fixerRole,
          fixer: baseAgentOf(firstSlot),
          ...(isExtraSlotId(firstSlot) ? { fixerSlotId: firstSlot } : {}),
          queue: queueSlots.map((slot, idx) => {
            const owned = ownedIdsBySlot.get(slot)
            return {
              agent: baseAgentOf(slot),
              ...(isExtraSlotId(slot) ? { slotId: slot } : {}),
              role: fixerRole,
              ...(owned && owned.length > 0 ? { ownedIssueIds: [...owned] } : {}),
              phase: idx === 0 ? 'fixing' : 'queued',
              reportPath: path.join(activeArtifactDir, `fix-summary-${slot}.md`),
              ...(idx === 0 ? { startedAt: startTs } : {})
            }
          }),
          reReviewers,
          phase: 'fixing',
          startedAt: startTs,
          reportPath: path.join(activeArtifactDir, `fix-summary-${firstSlot}.md`)
        }
        changed = true
      }

      if (current.fixHandoff) {
        if (!current.fixHandoff.fixerRole) {
          current.fixHandoff.fixerRole = fixerRole
          changed = true
        }
        const queue = current.fixHandoff.queue ?? (current.fixHandoff.queue = [])
        const fixDispatchMap = new Map(
          (coordState?.fixDispatches ?? []).map(entry => [slotKeyOf(entry), entry] as const)
        )
        for (const existingStep of queue) {
          if (!existingStep.role) {
            existingStep.role = current.fixHandoff.fixerRole
            changed = true
          }
          const sKey = slotKeyOf(existingStep)
          const owned = ownedIdsBySlot.get(sKey)
          if (owned && owned.length > 0 && (!existingStep.ownedIssueIds || existingStep.ownedIssueIds.length === 0)) {
            existingStep.ownedIssueIds = [...owned]
            changed = true
          }
          const fDispatch = fixDispatchMap.get(sKey)
          if (fDispatch) {
            if (fDispatch.dispatchId && existingStep.dispatchId !== fDispatch.dispatchId) {
              existingStep.dispatchId = fDispatch.dispatchId
              changed = true
            }
            if (fDispatch.handle && existingStep.launchRef !== fDispatch.handle) {
              existingStep.launchRef = fDispatch.handle
              changed = true
            }
            if (fDispatch.workerMode) {
              const surf = fDispatch.workerMode === 'structured' ? 'chat' : 'terminal'
              if (existingStep.launchSurface !== surf) {
                existingStep.launchSurface = surf
                changed = true
              }
            }
          }
          const fixOutPath = path.join(activeArtifactDir, `dispatch-fix-${sKey}.out`)
          const fixOutStat = fs.lstatSync(fixOutPath, { throwIfNoEntry: false })
          if (fixOutStat?.isFile() && fixOutStat.size > 0) {
            const parsedFixOut = parseOrchestrationDispatchOut(readTextPrefix(fixOutPath, 256 * 1024))
            if (parsedFixOut) {
              if (parsedFixOut.dispatchId && !fDispatch?.dispatchId && existingStep.dispatchId !== parsedFixOut.dispatchId) {
                existingStep.dispatchId = parsedFixOut.dispatchId
                changed = true
              }
              if (parsedFixOut.handle && !fDispatch?.handle && existingStep.launchRef !== parsedFixOut.handle) {
                existingStep.launchRef = parsedFixOut.handle
                changed = true
              }
              if (parsedFixOut.workerMode && !fDispatch?.workerMode) {
                const surf = parsedFixOut.workerMode === 'structured' ? 'chat' : 'terminal'
                if (existingStep.launchSurface !== surf) {
                  existingStep.launchSurface = surf
                  changed = true
                }
              }
            }
          }
        }
        const handoffWatchdogHalted = Boolean(
          !current.convergenceHalted &&
          current.fixHandoff.phase === 'halted' &&
          current.fixHandoff.haltSource === 'watchdog'
        )
        const clearWatchdogState = () => {
          if (current.fixHandoff?.haltSource === 'watchdog') {
            delete current.fixHandoff.haltSource
            delete current.fixHandoff.reason
          }
          if (current.fixHandoff) {
            delete current.fixHandoff.idleSince
            delete current.fixHandoff.idleCheckedAt
          }
          if (current.stalledAt !== undefined) delete current.stalledAt
          if (current.stalledReason !== undefined) delete current.stalledReason
        }

        for (const df of detectedFixFiles) {
          let step = queue.find(s => slotKeyOf(s) === df.slot)
          if (!step) {
            step = {
              agent: df.agent,
              ...(isExtraSlotId(df.slot) ? { slotId: df.slot } : {}),
              role: fixerRole,
              phase: 'queued',
              reportPath: df.path
            }
            queue.push(step)
            changed = true
          }
          const stepWatchdogHalted = Boolean(
            !current.convergenceHalted &&
            step.phase === 'halted' &&
            (step.haltSource === 'watchdog' || handoffWatchdogHalted)
          )
          if (
            stepWatchdogHalted ||
            (step.phase !== 'fixed' && step.phase !== 'skipped' && step.phase !== 'halted' && step.phase !== 'failed')
          ) {
            const parsedFix = parseFixSummaryMarkdown(readTextPrefix(df.path, MAX_REPORT_PARSE_BYTES))
            if (stepWatchdogHalted) {
              delete step.haltSource
              delete step.reason
              clearWatchdogState()
            }
            step.completedAt = df.mtimeMs
            step.startedAt = step.startedAt ?? df.mtimeMs
            if (parsedFix.reason) step.reason = parsedFix.reason
            if (parsedFix.filesChanged !== undefined) {
              step.filesChanged = parsedFix.filesChanged
              current.fixHandoff.filesChanged = parsedFix.filesChanged
            }
            if (parsedFix.testsPassed !== undefined) {
              step.testsPassed = parsedFix.testsPassed
              current.fixHandoff.testsPassed = parsedFix.testsPassed
            }
            if (parsedFix.changedFiles !== undefined) {
              step.changedFiles = parsedFix.changedFiles
            }
            if (parsedFix.status === 'skipped') {
              step.phase = 'skipped'
              current.fixHandoff.reason = parsedFix.reason ?? current.fixHandoff.reason
            } else if (parsedFix.status === 'halted') {
              step.phase = 'halted'
              step.haltSource = 'coordinator'
              current.fixHandoff.haltSource = 'coordinator'
              current.fixHandoff.reason = parsedFix.reason ?? current.fixHandoff.reason
            } else if (parsedFix.status === 'blocked') {
              step.phase = 'failed'
              step.error = parsedFix.reason || `Fixer (${step.agent}) reported unresolved blockers`
            } else {
              step.phase = 'fixed'
              captureIncrementalFixPatch(current, step, activeArtifactDir)
            }
            changed = true
          } else if (step.phase === 'fixed') {
            const needsMetaBackfill =
              !Array.isArray(step.changedFiles) ||
              step.changedFiles.length === 0 ||
              step.filesChanged === undefined ||
              step.testsPassed === undefined
            if (needsMetaBackfill) {
              const parsedFix = parseFixSummaryMarkdown(readTextPrefix(df.path, MAX_REPORT_PARSE_BYTES))
              if (parsedFix.changedFiles && parsedFix.changedFiles.length > 0 && (!step.changedFiles || step.changedFiles.length === 0)) {
                step.changedFiles = parsedFix.changedFiles
                changed = true
              }
              if (parsedFix.filesChanged !== undefined && step.filesChanged === undefined) {
                step.filesChanged = parsedFix.filesChanged
                current.fixHandoff.filesChanged = parsedFix.filesChanged
                changed = true
              }
              if (parsedFix.testsPassed !== undefined && step.testsPassed === undefined) {
                step.testsPassed = parsedFix.testsPassed
                current.fixHandoff.testsPassed = parsedFix.testsPassed
                changed = true
              }
              if (parsedFix.reason && !step.reason) {
                step.reason = parsedFix.reason
                changed = true
              }
            }
            if (!step.patchPath) {
              captureIncrementalFixPatch(current, step, activeArtifactDir)
              if (step.patchPath) changed = true
            }
          }
        }

        // M3 + Wave 3 + R2-M2: Support standalone coordinator-state.json or coordinator-decision.json
        // (and allow recovering from watchdog-triggered halt when a real coordinator decision lands).
        const canApplyDecision =
          current.fixHandoff.phase === 'fixing' ||
          current.fixHandoff.phase === 'fixApplied' ||
          handoffWatchdogHalted
        if (decision && canApplyDecision) {
          const targetSlot = decision.slotId || decision.agent || current.fixHandoff.fixerSlotId || current.fixHandoff.fixer
          let step =
            queue.find(s => slotKeyOf(s) === targetSlot) ||
            queue.find(s => s.phase === 'fixing') ||
            (handoffWatchdogHalted ? queue.find(s => s.phase === 'halted' && (s.haltSource === 'watchdog' || handoffWatchdogHalted)) : undefined) ||
            queue[0]
          if (!step) {
            step = {
              agent: baseAgentOf(targetSlot),
              ...(isExtraSlotId(targetSlot) ? { slotId: targetSlot } : {}),
              role: fixerRole,
              phase: 'fixing',
              reportPath: path.join(dir, `fix-summary-${targetSlot}.md`)
            }
            queue.push(step)
            changed = true
          }
          if (decision.decision === 'skipped' || decision.decision === 'halted' || decision.decision === 'blocked') {
            const targetPhase = decision.decision === 'blocked' ? 'failed' : decision.decision
            const wasWatchdog = handoffWatchdogHalted || step.haltSource === 'watchdog'
            if (wasWatchdog) {
              delete step.haltSource
              delete step.reason
              clearWatchdogState()
            }
            if (step.phase !== targetPhase || wasWatchdog) {
              step.phase = targetPhase
              step.completedAt = decision.mtimeMs
              if (targetPhase === 'halted') step.haltSource = 'coordinator'
              if (decision.reason) step.reason = decision.reason
              if (targetPhase === 'failed') step.error = decision.reason || `Coordinator (${step.agent}) reported unresolved blockers`
              changed = true
            }
            if (current.fixHandoff.phase !== targetPhase || wasWatchdog) {
              current.fixHandoff.phase = targetPhase
              current.fixHandoff.completedAt = decision.mtimeMs
              if (targetPhase === 'halted') current.fixHandoff.haltSource = 'coordinator'
              if (decision.reason) current.fixHandoff.reason = decision.reason
              if (targetPhase === 'failed') current.fixHandoff.error = decision.reason || 'Coordinator reported unresolved blockers'
              delete current.fixHandoff.idleSince
              delete current.fixHandoff.idleCheckedAt
              changed = true
            }
          } else if (decision.decision === 'fixed') {
            const stepWatchdogHalted = Boolean(
              !current.convergenceHalted &&
              step.phase === 'halted' &&
              (step.haltSource === 'watchdog' || handoffWatchdogHalted)
            )
            if (step.phase !== 'fixed' || stepWatchdogHalted) {
              if (stepWatchdogHalted) {
                delete step.haltSource
                delete step.reason
                clearWatchdogState()
              }
              step.phase = 'fixed'
              step.completedAt = decision.mtimeMs
              if (decision.filesChanged !== undefined) {
                step.filesChanged = decision.filesChanged
                current.fixHandoff.filesChanged = decision.filesChanged
              }
              if (decision.testsPassed !== undefined) {
                step.testsPassed = decision.testsPassed
                current.fixHandoff.testsPassed = decision.testsPassed
              }
              if (decision.changedFiles !== undefined) step.changedFiles = decision.changedFiles
              captureIncrementalFixPatch(current, step, activeArtifactDir)
              delete current.fixHandoff.idleSince
              delete current.fixHandoff.idleCheckedAt
              changed = true
            } else {
              // R2-M1: Backfill missing declared files / metrics / patch when step was already projected as fixed.
              if (decision.changedFiles && decision.changedFiles.length > 0 && (!step.changedFiles || step.changedFiles.length === 0)) {
                step.changedFiles = decision.changedFiles
                changed = true
              }
              if (decision.filesChanged !== undefined && step.filesChanged === undefined) {
                step.filesChanged = decision.filesChanged
                current.fixHandoff.filesChanged = decision.filesChanged
                changed = true
              }
              if (decision.testsPassed !== undefined && step.testsPassed === undefined) {
                step.testsPassed = decision.testsPassed
                current.fixHandoff.testsPassed = decision.testsPassed
                changed = true
              }
              if (!step.patchPath) {
                captureIncrementalFixPatch(current, step, activeArtifactDir)
                if (step.patchPath) changed = true
              }
            }
          }
        }

        // M3 + R2-M2: Idle / inactivity watchdog for fixing phase with probe-freshness & live-working guards.
        if (current.fixHandoff.phase === 'fixing' && detectedFixFiles.length === 0 && !decision) {
          const nowMs = Date.now()
          const idleGraceMs = resolveFixIdleGraceMs()
          const staleMs = resolveFixStaleMs()
          const probeFreshMs = resolveProbeFreshnessMs(idleGraceMs)
          const liveWorkingWindowMs = resolveLiveWorkingWindowMs()
          const idleProbeFresh = Boolean(
            current.fixHandoff.idleCheckedAt !== undefined &&
            nowMs - current.fixHandoff.idleCheckedAt <= probeFreshMs
          )
          const idleTimedOut = Boolean(
            current.fixHandoff.idleSince !== undefined &&
            idleProbeFresh &&
            current.fixHandoff.liveState !== 'working' &&
            nowMs - current.fixHandoff.idleSince >= idleGraceMs
          )
          const fixProbeAt = Math.max(current.fixHandoff.liveUpdatedAt || 0, current.fixHandoff.idleCheckedAt || 0)
          const fixerActivelyWorking = Boolean(
            current.fixHandoff.liveState === 'working' &&
            fixProbeAt > 0 &&
            nowMs - fixProbeAt <= liveWorkingWindowMs
          )
          const activeFixRoundDir = resolveActiveRoundArtifactDir(current, dir)
          const lastActivity = Math.max(
            current.fixHandoff.startedAt || 0,
            latestDirFileActivityMs(dir),
            activeFixRoundDir !== dir ? latestDirFileActivityMs(activeFixRoundDir) : 0
          )
          const staleTimedOut = Boolean(!fixerActivelyWorking && lastActivity > 0 && nowMs - lastActivity >= staleMs)
          if (idleTimedOut || staleTimedOut) {
            const reason = idleTimedOut
              ? 'Coordinator session became idle without writing a fix summary or decision; awaiting human confirmation'
              : 'Auto-fix timed out with no file activity; awaiting human confirmation'
            current.fixHandoff.phase = 'halted'
            current.fixHandoff.haltSource = 'watchdog'
            current.fixHandoff.reason = reason
            current.fixHandoff.completedAt = nowMs
            for (const step of queue) {
              if (step.phase === 'fixing' || step.phase === 'queued') {
                step.phase = 'halted'
                step.haltSource = 'watchdog'
                step.reason = reason
                step.completedAt = nowMs
              }
            }
            changed = true
          }
        }

        // Aggregate filesChanged & testsPassed across all fixed steps in the sequential queue.
        const fixedStepsWithCount = queue.filter(s => s.phase === 'fixed' && typeof s.filesChanged === 'number')
        if (fixedStepsWithCount.length > 0) {
          const totalFilesChanged = fixedStepsWithCount.reduce((sum, s) => sum + (s.filesChanged ?? 0), 0)
          if (current.fixHandoff.filesChanged !== totalFilesChanged) {
            current.fixHandoff.filesChanged = totalFilesChanged
            changed = true
          }
        }
        const fixedStepsWithTests = queue.filter(s => s.phase === 'fixed' && typeof s.testsPassed === 'boolean')
        if (fixedStepsWithTests.length > 0) {
          const aggTestsPassed = fixedStepsWithTests.every(s => s.testsPassed === true)
          if (current.fixHandoff.testsPassed !== aggTestsPassed) {
            current.fixHandoff.testsPassed = aggTestsPassed
            changed = true
          }
        }

        // Strict sequential progression: when the current fixer step finishes (`fixed` or `skipped`)
        // and no step failed/halted, promote the next `queued` step to `fixing` one at a time —
        // UNLESS coordinator-state.json explicitly advanced to `phase: 'verifying'` (meaning the
        // coordinator already concluded Step 3 fixing and opened Round 2 verification).
        const hasFailedOrHalted = queue.some(s => s.phase === 'failed' || s.phase === 'halted')
        const hasActiveFixing = queue.some(s => s.phase === 'fixing')
        const hasAnyFixed = queue.some(s => s.phase === 'fixed')
        if (!hasFailedOrHalted && !hasActiveFixing && coordState?.phase === 'verifying' && hasAnyFixed) {
          const doneTs = coordState.updatedAt || Date.now()
          for (const s of queue) {
            if (s.phase === 'queued') {
              s.phase = 'skipped'
              s.completedAt = s.completedAt ?? doneTs
              changed = true
            }
          }
        } else if (!hasFailedOrHalted && !hasActiveFixing) {
          const preferredNext =
            coordState?.phase === 'fixing' && coordState.activeFixSlot
              ? queue.find(s => s.phase === 'queued' && slotKeyOf(s) === coordState.activeFixSlot)
              : undefined
          const nextQueued = preferredNext ?? queue.find(s => s.phase === 'queued')
          if (nextQueued) {
            const nextSlot = slotKeyOf(nextQueued)
            const lastCompletedTs = queue.reduce((acc, s) => Math.max(acc, s.completedAt || 0), 0)
            nextQueued.phase = 'fixing'
            nextQueued.startedAt = nextQueued.startedAt ?? (lastCompletedTs || Date.now())
            current.fixHandoff.fixer = nextQueued.agent
            if (isExtraSlotId(nextSlot)) current.fixHandoff.fixerSlotId = nextSlot
            else delete current.fixHandoff.fixerSlotId
            current.fixHandoff.reportPath = nextQueued.reportPath
            if (nextQueued.dispatchId) current.fixHandoff.dispatchId = nextQueued.dispatchId
            else delete current.fixHandoff.dispatchId
            if (nextQueued.launchRef) current.fixHandoff.launchRef = nextQueued.launchRef
            else delete current.fixHandoff.launchRef
            delete current.fixHandoff.idleSince
            delete current.fixHandoff.idleCheckedAt
            changed = true
          }
        }

        const anyFailed = queue.some(s => s.phase === 'failed')
        const anyHalted = queue.some(s => s.phase === 'halted')
        const allSkipped = queue.length > 0 && queue.every(s => s.phase === 'skipped')
        const anyQueuedOrFixing = queue.some(s => s.phase === 'queued' || s.phase === 'fixing')
        if (anyFailed && current.fixHandoff.phase !== 'failed') {
          const nowTs = Date.now()
          for (const s of queue) {
            if (s.phase === 'queued') {
              s.phase = 'stopped'
              s.completedAt = s.completedAt ?? nowTs
            }
          }
          current.fixHandoff.phase = 'failed'
          current.fixHandoff.completedAt = nowTs
          delete current.fixHandoff.haltSource
          delete current.fixHandoff.idleSince
          delete current.fixHandoff.idleCheckedAt
          changed = true
        } else if (anyHalted && current.fixHandoff.phase !== 'halted') {
          const haltedStep = queue.find(s => s.phase === 'halted')
          const haltTs = haltedStep?.completedAt ?? Date.now()
          for (const s of queue) {
            if (s.phase === 'queued') {
              s.phase = 'halted'
              if (haltedStep?.haltSource) s.haltSource = haltedStep.haltSource
              s.completedAt = s.completedAt ?? haltTs
            }
          }
          current.fixHandoff.phase = 'halted'
          if (haltedStep?.haltSource) current.fixHandoff.haltSource = haltedStep.haltSource
          current.fixHandoff.completedAt = haltTs
          if (haltedStep?.reason && !current.fixHandoff.reason) current.fixHandoff.reason = haltedStep.reason
          delete current.fixHandoff.idleSince
          delete current.fixHandoff.idleCheckedAt
          changed = true
        } else if (allSkipped && current.fixHandoff.phase !== 'skipped') {
          const skippedStep = queue.find(s => s.phase === 'skipped')
          current.fixHandoff.phase = 'skipped'
          current.fixHandoff.completedAt = skippedStep?.completedAt ?? Date.now()
          delete current.fixHandoff.haltSource
          if (skippedStep?.reason && !current.fixHandoff.reason) current.fixHandoff.reason = skippedStep.reason
          delete current.fixHandoff.idleSince
          delete current.fixHandoff.idleCheckedAt
          changed = true
        } else if (!anyFailed && !anyHalted && !allSkipped && !anyQueuedOrFixing && queue.length > 0) {
          const fixedSlots = queue.filter(s => s.phase === 'fixed').map(s => slotKeyOf(s))
          // L3: Use the single authoritative resolveReReviewersForFixPlan calculation.
          const reReviewers = fixedSlots.length > 0 ? resolveReReviewersForFixPlan(current, fixedSlots) : []
          if (JSON.stringify(current.fixHandoff.reReviewers || []) !== JSON.stringify(reReviewers)) {
            current.fixHandoff.reReviewers = reReviewers
            changed = true
          }
          const doneTs = queue.reduce((acc, s) => Math.max(acc, s.completedAt || 0), 0) || Date.now()
          const needsPeerCrossReview = !isInPlaceExtendedRound && reReviewers.length > 0 && current.round < current.maxRounds
          const recoveringWatchdogHalt = current.fixHandoff.phase === 'halted' && current.fixHandoff.haltSource !== 'coordinator' && current.fixHandoff.haltSource !== 'convergence'
          if (isInPlaceExtendedRound) {
            const reReviewStartedOrSettled =
              allReportsReady ||
              coordState?.phase === 'collecting' ||
              coordState?.phase === 'verifying' ||
              coordState?.phase === 'lead-confirming' ||
              coordState?.phase === 'completed' ||
              current.launched.some(x => Boolean(x.dispatchId) || x.stage === 'reportReady')
            if (reReviewStartedOrSettled) {
              if (current.fixHandoff.phase === 'fixing' || current.fixHandoff.phase === 'fixApplied' || recoveringWatchdogHalt) {
                current.fixHandoff.phase = 'completed'
                current.fixHandoff.completedAt = recoveringWatchdogHalt ? doneTs : (current.fixHandoff.completedAt ?? doneTs)
                clearWatchdogState()
                changed = true
              }
            } else if (current.fixHandoff.phase === 'fixing' || recoveringWatchdogHalt) {
              current.fixHandoff.phase = 'fixApplied'
              current.fixHandoff.completedAt = doneTs
              clearWatchdogState()
              changed = true
            }
          } else if (!needsPeerCrossReview) {
            if (current.fixHandoff.phase === 'fixing' || current.fixHandoff.phase === 'fixApplied' || recoveringWatchdogHalt) {
              current.fixHandoff.phase = 'completed'
              current.fixHandoff.completedAt = recoveringWatchdogHalt ? doneTs : (current.fixHandoff.completedAt ?? doneTs)
              clearWatchdogState()
              changed = true
            }
          } else {
            const followUp = findFollowUpRunInBucket(current, dir)
            if (followUp) {
              if (current.fixHandoff.phase !== 'reReviewTriggered' || current.fixHandoff.nextRunId !== followUp.nextRunId) {
                current.fixHandoff.phase = 'reReviewTriggered'
                current.fixHandoff.nextRunId = followUp.nextRunId
                current.fixHandoff.completedAt = recoveringWatchdogHalt ? doneTs : (current.fixHandoff.completedAt ?? doneTs)
                clearWatchdogState()
                changed = true
              }
            } else if (current.fixHandoff.phase === 'fixing' || recoveringWatchdogHalt) {
              current.fixHandoff.phase = 'fixApplied'
              current.fixHandoff.completedAt = doneTs
              clearWatchdogState()
              changed = true
            }
          }
        }
      }
    }
  }
  return changed
}

/**
 * Explicit side-effecting reconciliation engine for a managed run.
 * Acquires `.status.lock`, advances run state from disk artifacts (`coordinator-state.json`,
 * `dispatch-*.out`, reviewer reports, fix summaries, stop markers), captures incremental git patches,
 * evaluates mechanical convergence halt & stall watchdogs, and persists updates via CAS `saveRun`.
 */
export function reconcileRunStatus(clientRequestId: string): Run | null {
  const key = requestKey(clientRequestId)
  let index: { clientRequestId?: unknown; projectKey?: unknown; runId?: unknown }
  try {
    index = readJson(path.join(safeDir(rootDir(false), '.requests', false), key)) as {
      clientRequestId?: unknown
      projectKey?: unknown
      runId?: unknown
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  if (typeof index?.projectKey !== 'string' || typeof index?.runId !== 'string') {
    throw Error('Run record verification failed')
  }
  const dir = safeDir(safeDir(rootDir(false), index.projectKey, false), index.runId, false)
  const run = readJson(path.join(dir, 'run-meta.json')) as Run
  if (run.clientRequestId !== index.clientRequestId || run.reportDir !== dir || run.runId !== index.runId) {
    throw Error('Run record verification failed')
  }
  let stopped = false
  if (!run.dispatchSettled) {
    // L8: Verify owner process identity (pid + instanceId + startTime) and dispatch timeout instead of bare kill(pid, 0).
    const ownerAlive = isOwnerInstanceAlive({
      pid: run.ownerPid,
      instanceId: run.ownerInstanceId,
      ownerStartedAt: run.ownerStartedAt
    })
    const activeStartedAt = resolveActiveRunStartedAt(run)
    const dispatchExpired = Boolean(activeStartedAt && Date.now() - activeStartedAt > resolveDispatchMaxAgeMs())
    stopped = !ownerAlive || dispatchExpired
    if (!stopped) {
      summarize(run)
      return run
    }
  }
  // Dispatcher has finished writing; subsequent reconciliation only advances existing evidence without re-launching agents.
  const lock = tryAcquireExclusiveLock(path.join(dir, '.status.lock'), STATUS_LOCK_TTL_MS)
  if (!lock) {
    summarize(run)
    return run
  }
  try {
    const current = readJson(path.join(dir, 'run-meta.json')) as Run
    const baseRevision = current.revision
    const nowMs = Date.now()
    let changed = !current.dispatchSettled
    if (!Number.isSafeInteger(current.round) || current.round < 1) {
      current.round = 1
      changed = true
    }
    const diskStopInfo = readStopRequested(dir)
    const preLoopUserStopTs =
      diskStopInfo && diskStopInfo.reason !== 'convergence_halted'
        ? diskStopInfo.requestedAt
        : current.stopRequestedAt && current.stopReason !== 'convergence_halted'
          ? current.stopRequestedAt
          : undefined
    for (const item of current.launched) {
      if (stopped && item.status === 'pending') {
        item.status = 'cancelled'
        item.error = 'Plugin worker exited before submitting this reviewer'
        changed = true
      }
      if (stopped && item.status === 'unknown') {
        const receipt = path.join(dir, 'receipt-' + slotKeyOf(item) + '.json')
        if (fs.lstatSync(receipt, { throwIfNoEntry: false })?.isFile()) {
          const evidence = readJson(receipt) as { stdout?: string; stderr?: string }
          Object.assign(item, parseLaunchReceipt(evidence.stdout || evidence.stderr || ''))
        }
      }
      if (!['accepted', 'unknown'].includes(item.status)) continue
      const info = fs.lstatSync(item.reportPath, { throwIfNoEntry: false })
      const available = Boolean(info?.isFile() && info.size > 0)
      if (item.stage === 'reportReady' && !available) {
        item.stage = 'promptDelivered'
        delete item.findings
        delete item.coverage
        delete item.verification
        delete item.architectureLensReport
        delete item.crossReview
        delete item.reportMtimeMs
        delete item.reportSize
        delete item.completedAt
        changed = true
      } else if (available && info) {
        const mtimeMs = Math.floor(info.mtimeMs)
        const needsCheck = item.stage !== 'reportReady' || !item.findings || item.reportMtimeMs !== mtimeMs || item.reportSize !== info.size
        if (needsCheck) {
          // L3: Require structural completeness, agent completion, or quiet stability window before promoting to reportReady.
          const readiness = assessReportFileReadiness(item.reportPath, info, item, nowMs)
          if (readiness.ready) {
            if (item.stage !== 'reportReady') {
              item.status = 'accepted'
              item.stage = 'reportReady'
              // M3: Any report promoted after user stop records completion at >= stopRequestedAt so gate concludes STOPPED.
              item.completedAt = item.completedAt ?? (
                preLoopUserStopTs !== undefined ? Math.max(mtimeMs, preLoopUserStopTs) : mtimeMs
              )
              changed = true
            }
            if (readiness.findings) {
              item.findings = readiness.findings
              if (readiness.coverage) item.coverage = readiness.coverage
              if (readiness.verification) item.verification = readiness.verification
              else delete item.verification
              if (readiness.architectureLensReport) item.architectureLensReport = readiness.architectureLensReport
              else delete item.architectureLensReport
              if (readiness.crossReview) item.crossReview = readiness.crossReview
              else delete item.crossReview
              item.reportMtimeMs = mtimeMs
              item.reportSize = info.size
              item.completedAt = item.completedAt ?? (
                preLoopUserStopTs !== undefined ? Math.max(mtimeMs, preLoopUserStopTs) : mtimeMs
              )
              changed = true
            }
            // L7: Upgrade effective model verification when report header explicitly reports effective model.
            if (readiness.reportedModel) {
              if (item.effective.model !== readiness.reportedModel || item.effectiveVerified !== true) {
                item.effective = {
                  ...item.effective,
                  model: readiness.reportedModel,
                  ...(readiness.reportedEffort ? { effort: readiness.reportedEffort } : {})
                }
                item.effectiveVerified = true
                changed = true
              }
            }
          }
        }
      }
      // Reconcile intra-round Architecture Mode r.2 peer cross-review file (<activeRoundDir>/<slot>-cross-review.md)
      if (isIntraRoundArchCrossReviewEnabled(current)) {
        const crossPath = item.crossReviewReportPath || path.join(path.dirname(item.reportPath), `${slotKeyOf(item)}-cross-review.md`)
        const crossInfo = fs.lstatSync(crossPath, { throwIfNoEntry: false })
        const crossAvailable = Boolean(crossInfo?.isFile() && crossInfo.size > 0)
        if (!crossAvailable) {
          if (item.crossReviewReady) {
            item.crossReviewReady = false
            delete item.crossReview
            delete item.crossReviewMtimeMs
            delete item.crossReviewSize
            changed = true
          }
        } else if (crossInfo) {
          const cMtime = Math.floor(crossInfo.mtimeMs)
          if (!item.crossReviewReady || item.crossReviewMtimeMs !== cMtime || item.crossReviewSize !== crossInfo.size) {
            const rawCross = readTextPrefix(crossPath, MAX_REPORT_PARSE_BYTES)
            const parsedCross = parseReviewCrossReviewBlock(rawCross)
            item.crossReviewReportPath = crossPath
            item.crossReviewReady = true
            item.crossReviewMtimeMs = cMtime
            item.crossReviewSize = crossInfo.size
            if (parsedCross) item.crossReview = parsedCross
            else delete item.crossReview
            changed = true
          }
        }
      }
    }
    if (syncRunFindingsLedger(current, dir).changed) {
      changed = true
    }
    if (syncLeadConfirmationStateFromLedger(current)) {
      changed = true
    }
    if (
      current.executionMode !== 'paired-remote-federated' &&
      (current.reviewMode === 'architecture' || isIntraRoundArchCrossReviewEnabled(current) || current.architectureCrossReview)
    ) {
      const nextArchCross = evaluateArchitectureCrossReview(current, dir, nowMs)
      if (!stableJsonEquals(current.architectureCrossReview || null, nextArchCross || null)) {
        if (nextArchCross) current.architectureCrossReview = nextArchCross
        else delete current.architectureCrossReview
        changed = true
      }
    }
    if (current.executionMode !== 'paired-remote-federated' && reconcileOrchestrationArtifacts(current, dir)) {
      changed = true
    }
    if (syncRunFindingsLedger(current, dir).changed) {
      changed = true
    }
    if (syncLeadConfirmationStateFromLedger(current)) {
      changed = true
    }
    if (
      current.executionMode !== 'paired-remote-federated' &&
      (current.reviewMode === 'architecture' || isIntraRoundArchCrossReviewEnabled(current) || current.architectureCrossReview)
    ) {
      const nextArchCross = evaluateArchitectureCrossReview(current, dir, nowMs)
      if (!stableJsonEquals(current.architectureCrossReview || null, nextArchCross || null)) {
        if (nextArchCross) current.architectureCrossReview = nextArchCross
        else delete current.architectureCrossReview
        changed = true
      }
    }
    // Single-reviewer direct dispatch direct-fix patch snapshot (M8 + L-1):
    // capture worktree diff once per report mtime so zero-edit runs never re-run synchronous git add/write-tree on every poll.
    const directFixPlan = resolveEffectiveFixPlan(current)
    if (
      current.executionMode !== 'paired-remote-federated' &&
      !isPairedRemoteHostId(current.hostId) &&
      current.dispatchMode === 'direct' &&
      directFixPlan.executor === 'reviewer' &&
      !current.fixedBy &&
      !current.fixHandoff &&
      !current.stopRequestedAt &&
      (current.originReviewers?.length ?? current.expected.length) === 1 &&
      current.launched.length === 1 &&
      current.launched[0].stage === 'reportReady'
    ) {
      const singleItem = current.launched[0]
      const singleSlot = slotKeyOf(singleItem)
      const reportTs = singleItem.reportMtimeMs ?? singleItem.completedAt ?? 0
      if (!current.directFixPatchCheckedAt || reportTs > current.directFixPatchCheckedAt) {
        const fixMeta = extractDirectFixDeclaredFiles(singleItem.reportPath, dir, singleSlot)
        const tempStep: CrFixStep = {
          agent: singleItem.agent,
          ...(isExtraSlotId(singleSlot) ? { slotId: singleSlot } : {}),
          role: 'reviewer',
          phase: 'fixed',
          reportPath: fixMeta.fixReportPath,
          startedAt: singleItem.startedAt ?? (resolveActiveRunStartedAt(current) || current.startedAt),
          completedAt: singleItem.completedAt ?? singleItem.reportMtimeMs ?? nowMs,
          ...(fixMeta.filesChanged !== undefined ? { filesChanged: fixMeta.filesChanged } : {}),
          ...(fixMeta.testsPassed !== undefined ? { testsPassed: fixMeta.testsPassed } : {}),
          ...(fixMeta.changedFiles !== undefined ? { changedFiles: fixMeta.changedFiles } : {})
        }
        captureIncrementalFixPatch(current, tempStep, dir)
        current.directFixPatchCheckedAt = Math.max(nowMs, reportTs)
        if (tempStep.patchPath) {
          current.fixHandoff = {
            mode: 'singleDirectFix',
            fixerRole: 'reviewer',
            fixer: singleItem.agent,
            ...(isExtraSlotId(singleSlot) ? { fixerSlotId: singleSlot } : {}),
            queue: [tempStep],
            reReviewers: [],
            phase: 'completed',
            startedAt: tempStep.startedAt ?? nowMs,
            completedAt: tempStep.completedAt,
            reportPath: tempStep.reportPath,
            ...(tempStep.filesChanged !== undefined ? { filesChanged: tempStep.filesChanged } : {}),
            ...(tempStep.testsPassed !== undefined ? { testsPassed: tempStep.testsPassed } : {})
          }
        }
        changed = true
      }
    }
    const stopInfo = diskStopInfo ?? (
      current.stopRequestedAt && current.stopReason !== 'convergence_halted'
        ? {
            requestedAt: current.stopRequestedAt,
            notifiedAgents: current.stopNotifiedAgents || [],
            ...(current.stopReason ? { reason: current.stopReason } : {}),
            ...(current.stopCoordinatorDelivery ? { coordinatorDelivery: current.stopCoordinatorDelivery } : {}),
            ...(current.stopCoordinatorError ? { coordinatorError: current.stopCoordinatorError } : {})
          }
        : null
    )
    if (stopInfo) {
      if (stopInfo.reason && current.stopReason !== stopInfo.reason) {
        current.stopReason = stopInfo.reason
        changed = true
      }
      if (stopInfo.coordinatorDelivery && current.stopCoordinatorDelivery !== stopInfo.coordinatorDelivery) {
        current.stopCoordinatorDelivery = stopInfo.coordinatorDelivery
        changed = true
      }
      if (stopInfo.coordinatorError && current.stopCoordinatorError !== stopInfo.coordinatorError) {
        current.stopCoordinatorError = stopInfo.coordinatorError
        changed = true
      }
      if (stopInfo.reason === 'convergence_halted') {
        if (stopInfo.convergenceHalted && !current.convergenceHalted) {
          current.convergenceHalted = stopInfo.convergenceHalted
          changed = true
        }
        if (current.stopRequestedAt !== stopInfo.requestedAt) {
          current.stopRequestedAt = stopInfo.requestedAt
          changed = true
        }
        if (current.fixHandoff && (current.fixHandoff.phase === 'fixing' || current.fixHandoff.phase === 'fixApplied')) {
          current.fixHandoff.phase = 'halted'
          current.fixHandoff.haltSource = 'convergence'
          current.fixHandoff.completedAt = current.fixHandoff.completedAt ?? stopInfo.requestedAt
          if (Array.isArray(current.fixHandoff.queue)) {
            for (const step of current.fixHandoff.queue) {
              if (step.phase === 'fixing' || step.phase === 'queued') {
                step.phase = 'halted'
                step.haltSource = 'convergence'
                step.completedAt = step.completedAt ?? stopInfo.requestedAt
              }
            }
          }
          changed = true
        }
      } else {
        const checkpointOnly = stopInfo.coordinatorDelivery === 'checkpointOnly'
        const abortedSet = new Set<ReviewerSlotId>(stopInfo.abortedAgents ?? [])
        const coordState = readCoordinatorState(dir)
        const coordHalted = Boolean(
          coordState &&
          (coordState.phase === 'halted' || coordState.phase === 'stopped' || coordState.decision === 'halted')
        )
        const activeCoordDispatchSlots = new Set<ReviewerSlotId>(
          (coordState?.dispatches ?? [])
            .filter(d => d.status === 'dispatched')
            .map(d => slotKeyOf(d))
        )
        const strategy = current.coordinator?.strategy
        const isCoordinatedStrategy =
          strategy === 'focused-chat' ||
          strategy === 'focused-terminal' ||
          strategy === 'launched-session'
        const isDirectStrategy = !current.coordinator || current.dispatchMode === 'direct'

        if (current.stopRequestedAt !== stopInfo.requestedAt) {
          current.stopRequestedAt = stopInfo.requestedAt
          changed = true
        }
        const prevNotified = JSON.stringify(current.stopNotifiedAgents || [])
        const nextNotified = JSON.stringify(stopInfo.notifiedAgents)
        if (prevNotified !== nextNotified) {
          current.stopNotifiedAgents = stopInfo.notifiedAgents
          changed = true
        }

        const stopConvergeTimedOut = nowMs - stopInfo.requestedAt >= resolveStopConvergenceTimeoutMs()

        for (const item of current.launched) {
          if (item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled') {
            continue
          }
          const sKey = slotKeyOf(item)
          // M2: Bounded convergence timeout after user stop guarantees no run stays permanently stuck in "Stopping…".
          if (stopConvergeTimedOut) {
            item.status = 'cancelled'
            item.completedAt = item.completedAt ?? nowMs
            changed = true
            continue
          }
          if (!checkpointOnly) {
            const hitAborted = abortedSet.has(sKey)
            const undispatchedCoordinated =
              !item.dispatchId &&
              isCoordinatedStrategy &&
              (item.status === 'pending' || item.status === 'unknown' || item.status === 'accepted')
            const undispatchedDirect =
              !item.dispatchId &&
              isDirectStrategy &&
              (item.status === 'pending' || item.status === 'unknown' || !item.launchRef)
            const haltedByCoordinatorState =
              coordHalted &&
              Boolean(current.stopRequestedAt) &&
              !activeCoordDispatchSlots.has(sKey)
            if (hitAborted || undispatchedCoordinated || undispatchedDirect || haltedByCoordinatorState) {
              item.status = 'cancelled'
              item.completedAt = item.completedAt ?? stopInfo.requestedAt
              changed = true
            }
          } else {
            // When coordinator stop delivery failed (checkpointOnly), never prematurely fabricate 'cancelled'
            // for already-accepted running items unless they were explicitly stopped via worker-stop or the
            // coordinator itself confirmed halted/stopped in coordinator-state.json (or stop convergence timeout elapsed).
            const hitAborted = abortedSet.has(sKey)
            const queuedOnly = !item.dispatchId && item.status === 'pending'
            const haltedByCoordinatorState =
              coordHalted &&
              Boolean(current.stopRequestedAt) &&
              !activeCoordDispatchSlots.has(sKey)
            if (hitAborted || queuedOnly || haltedByCoordinatorState) {
              item.status = 'cancelled'
              item.completedAt = item.completedAt ?? stopInfo.requestedAt
              changed = true
            }
          }
        }

        if (
          (!checkpointOnly || coordHalted || stopConvergeTimedOut) &&
          current.fixHandoff &&
          (current.fixHandoff.phase === 'fixing' || current.fixHandoff.phase === 'fixApplied' || current.fixHandoff.phase === 'reReviewTriggered')
        ) {
          current.fixHandoff.phase = 'stopped'
          current.fixHandoff.completedAt = current.fixHandoff.completedAt ?? (stopConvergeTimedOut ? nowMs : stopInfo.requestedAt)
          if (Array.isArray(current.fixHandoff.queue)) {
            for (const step of current.fixHandoff.queue) {
              if (step.phase === 'fixing' || step.phase === 'queued') {
                step.phase = 'stopped'
                step.completedAt = step.completedAt ?? (stopConvergeTimedOut ? nowMs : stopInfo.requestedAt)
              }
            }
          }
          changed = true
        }
        if (
          (!checkpointOnly || coordHalted || stopConvergeTimedOut) &&
          current.leadConfirmation &&
          (current.leadConfirmation.phase === 'confirming' || current.leadConfirmation.phase === 'pending')
        ) {
          current.leadConfirmation.phase = 'stopped'
          current.leadConfirmation.completedAt = current.leadConfirmation.completedAt ?? (stopConvergeTimedOut ? nowMs : stopInfo.requestedAt)
          changed = true
        }
        if (
          (!checkpointOnly || coordHalted || stopConvergeTimedOut) &&
          current.fixPlanConfirmation &&
          (current.fixPlanConfirmation.phase === 'pending' ||
            current.fixPlanConfirmation.phase === 'confirming' ||
            current.fixPlanConfirmation.phase === 'revising')
        ) {
          current.fixPlanConfirmation.phase = 'stopped'
          current.fixPlanConfirmation.completedAt = current.fixPlanConfirmation.completedAt ?? (stopConvergeTimedOut ? nowMs : stopInfo.requestedAt)
          changed = true
        }
        if (
          (!checkpointOnly || coordHalted || stopConvergeTimedOut) &&
          current.architectureCrossReview &&
          (current.architectureCrossReview.phase === 'independent' ||
            current.architectureCrossReview.phase === 'awaitingCrossReview' ||
            current.architectureCrossReview.phase === 'crossReviewing')
        ) {
          current.architectureCrossReview.phase = 'stopped'
          current.architectureCrossReview.updatedAt = current.architectureCrossReview.updatedAt ?? (stopConvergeTimedOut ? nowMs : stopInfo.requestedAt)
          changed = true
        }
      }
    }
    // L9: Lifetime & inactivity stall watchdog for managed active runs.
    const rawFixActive = Boolean(current.fixHandoff && (current.fixHandoff.phase === 'fixing' || current.fixHandoff.phase === 'fixApplied'))
    const rawLeadActive = isLeadConfirmationPendingOrActive(current, nowMs)
    const rawPlanActive = isFixPlanConfirmationPendingOrActive(current, nowMs)
    const rawCrossActive = isIntraRoundArchCrossReviewPendingOrActive(current, nowMs)
    const rawReviewersDone = current.launched.length > 0 && current.launched.every(x => x.stage === 'reportReady' || x.status === 'failed' || x.status === 'cancelled')
    if (!rawFixActive && !rawLeadActive && !rawPlanActive && !rawCrossActive && rawReviewersDone) {
      if (current.stalledAt !== undefined || current.stalledReason !== undefined) {
        delete current.stalledAt
        delete current.stalledReason
        changed = true
      }
    } else if (!current.stopRequestedAt && !current.stalledAt && (current.dispatchSettled || stopped)) {
      const maxAgeMs = resolveManagedRunMaxAgeMs()
      const idleStallMs = resolveManagedRunIdleStallMs()
      const liveWorkingWindowMs = resolveLiveWorkingWindowMs()
      const activeStartedAt = resolveActiveRunStartedAt(current)
      const ageExceeded = Boolean(activeStartedAt && nowMs - activeStartedAt >= maxAgeMs)
      const hasActiveWorkingReviewer = current.launched.some(x => {
        const probeAt = Math.max(x.liveCheckedAt || 0, x.liveUpdatedAt || 0)
        return (
          x.status === 'accepted' &&
          x.stage !== 'reportReady' &&
          x.liveState === 'working' &&
          probeAt > 0 &&
          nowMs - probeAt <= liveWorkingWindowMs
        )
      })
      const fixLiveProbeAt = Math.max(current.fixHandoff?.liveUpdatedAt || 0, current.fixHandoff?.idleCheckedAt || 0)
      const hasActiveWorkingFixer = Boolean(
        rawFixActive &&
        current.fixHandoff?.liveState === 'working' &&
        fixLiveProbeAt > 0 &&
        nowMs - fixLiveProbeAt <= liveWorkingWindowMs
      )
      const leadLiveProbeAt = current.leadConfirmation?.liveUpdatedAt || 0
      const hasActiveWorkingLead = Boolean(
        rawLeadActive &&
        current.leadConfirmation?.liveState === 'working' &&
        leadLiveProbeAt > 0 &&
        nowMs - leadLiveProbeAt <= liveWorkingWindowMs
      )
      const hasActiveWorkingPlanConfirmer = Boolean(
        rawPlanActive &&
        (current.fixPlanConfirmation?.approvals ?? []).some(a =>
          a.liveState === 'working' &&
          typeof a.liveUpdatedAt === 'number' &&
          a.liveUpdatedAt > 0 &&
          nowMs - a.liveUpdatedAt <= liveWorkingWindowMs
        )
      )
      const anyLiveWorking = hasActiveWorkingReviewer || hasActiveWorkingFixer || hasActiveWorkingLead || hasActiveWorkingPlanConfirmer
      const activeWatchdogRoundDir = resolveActiveRoundArtifactDir(current, dir)
      const lastProgressAt = Math.max(
        activeStartedAt || 0,
        current.coordinator?.deliveredAt || 0,
        current.leadConfirmation?.startedAt || 0,
        current.fixPlanConfirmation?.startedAt || 0,
        current.fixHandoff?.startedAt || 0,
        runActivityTimestamp(current),
        latestDirFileActivityMs(dir),
        activeWatchdogRoundDir !== dir ? latestDirFileActivityMs(activeWatchdogRoundDir) : 0
      )
      // L-4: Do not trip inactivity stall while a recent live probe confirms a reviewer or fixer is actively working.
      const idleExceeded = Boolean(!anyLiveWorking && lastProgressAt > 0 && nowMs - lastProgressAt >= idleStallMs)
      if (ageExceeded || idleExceeded) {
        const stallReason = ageExceeded
          ? 'Review run exceeded maximum active lifetime without completing'
          : 'Review run stalled with no progress or file activity within idle timeout'
        current.stalledAt = nowMs
        current.stalledReason = stallReason
        if (current.fixHandoff && (current.fixHandoff.phase === 'fixing' || current.fixHandoff.phase === 'fixApplied')) {
          current.fixHandoff.phase = 'halted'
          current.fixHandoff.haltSource = 'watchdog'
          current.fixHandoff.reason = stallReason
          current.fixHandoff.completedAt = current.fixHandoff.completedAt ?? nowMs
          if (Array.isArray(current.fixHandoff.queue)) {
            for (const step of current.fixHandoff.queue) {
              if (step.phase === 'fixing' || step.phase === 'queued') {
                step.phase = 'halted'
                step.haltSource = 'watchdog'
                step.reason = stallReason
                step.completedAt = step.completedAt ?? nowMs
              }
            }
          }
        }
        changed = true
      }
    }
    const history = collectCycleFixHistory(current)
    if (history.length > 0) {
      if (!stableJsonEquals(current.fixHistory || [], history)) {
        current.fixHistory = history
        changed = true
      }
    }
    const fixInProgress = !current.stalledAt && (current.fixHandoff?.phase === 'fixing' || current.fixHandoff?.phase === 'fixApplied')
    const leadInProgress = !current.stalledAt && isLeadConfirmationPendingOrActive(current, nowMs)
    const planInProgress = !current.stalledAt && isFixPlanConfirmationPendingOrActive(current, nowMs)
    const archCrossInProgress = !current.stalledAt && isArchitectureCrossReviewAwaitingNextRound(current, nowMs)
    const allTerminal = Boolean(current.stalledAt) || (!fixInProgress && !leadInProgress && !planInProgress && !archCrossInProgress && current.launched.every(x => x.stage === 'reportReady' || x.status === 'failed' || x.status === 'cancelled'))
    if (allTerminal && !current.completedAt) {
      const maxDone = current.launched.reduce((acc, x) => Math.max(acc, x.completedAt || 0), Math.max(current.fixHandoff?.completedAt || 0, current.leadConfirmation?.completedAt || 0, current.fixPlanConfirmation?.completedAt || 0, current.stalledAt || 0))
      current.completedAt = maxDone || nowMs
      changed = true
    } else if (!allTerminal && current.completedAt) {
      delete current.completedAt
      changed = true
    }
    const nextGate = evaluateGate(current)
    if (!stableJsonEquals(current.gate || null, nextGate)) {
      current.gate = nextGate
      changed = true
    }
    if (changed) {
      current.dispatchSettled = true
      recomputeRunDedupedFindings(current)
      saveRun(current, baseRevision)
    } else if (!current.dedupedFindings && current.launched.some(x => x.stage === 'reportReady')) {
      recomputeRunDedupedFindings(current)
      saveRun(current, baseRevision)
    } else {
      summarize(current)
    }
    return current
  } finally {
    lock.release()
  }
}

export function reconcileExternalRoundFixArtifacts(run: Run, dir: string, parentDir?: string): boolean {
  // H-01: Legacy read-only architecture mode and Bot-chat-only mode are strictly read-only — never capture git worktree trees,
  // write `.fix-tree-cursor.txt`, or project fixHandoff artifacts.
  if (isLegacyArchCrossReviewRun(run) || run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly') return false
  let changed = false
  if (run.stopRequestedAt && run.stopReason !== 'convergence_halted') return false
  const allReady = run.launched.length > 0 && run.launched.every(x => x.stage === 'reportReady')
  if (!allReady) return false

  const originReviewers = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  const extCoordState = readCoordinatorState(dir)
  const candidateSlots: ReviewerSlotId[] = []
  if (run.coordinator?.agent) candidateSlots.push(run.coordinator.agent)
  if (Array.isArray(extCoordState?.fixQueue)) {
    for (const s of extCoordState.fixQueue) {
      if (!candidateSlots.includes(s)) candidateSlots.push(s)
    }
  }
  for (const s of originReviewers) {
    if (!candidateSlots.includes(s)) candidateSlots.push(s)
  }
  for (const item of run.launched) {
    const sKey = slotKeyOf(item)
    if (!candidateSlots.includes(sKey)) candidateSlots.push(sKey)
  }
  const detectedFixFiles: Array<{ slot: ReviewerSlotId; agent: AgentId; path: string; mtimeMs: number }> = []
  for (const slot of candidateSlots) {
    const fpath = path.join(dir, `fix-summary-${slot}.md`)
    const st = fs.lstatSync(fpath, { throwIfNoEntry: false })
    if (st?.isFile() && st.size > 0) {
      detectedFixFiles.push({ slot, agent: baseAgentOf(slot), path: fpath, mtimeMs: Math.floor(st.mtimeMs) })
    }
  }

  const stateInfo = buildDecisionFromCoordinatorState(dir, run.round, extCoordState?.activeFixSlot || run.coordinator?.agent || originReviewers[0])
  if (stateInfo.stateFixSummaryPath) {
    const already = detectedFixFiles.some(df => path.resolve(df.path) === path.resolve(stateInfo.stateFixSummaryPath!))
    if (!already) {
      const st = fs.lstatSync(stateInfo.stateFixSummaryPath, { throwIfNoEntry: false })
      if (st?.isFile() && st.size > 0) {
        const fallbackSlot = run.coordinator?.agent || originReviewers[0]
        detectedFixFiles.push({ slot: fallbackSlot, agent: baseAgentOf(fallbackSlot), path: stateInfo.stateFixSummaryPath, mtimeMs: Math.floor(st.mtimeMs) })
      }
    }
  }
  detectedFixFiles.sort((a, b) => a.mtimeMs - b.mtimeMs)
  const decision = stateInfo.decision ?? readCoordinatorDecision(dir, run.round)
  const latestExtCoordTs = Math.max(
    run.reconciledCoordinatorUpdatedAt ?? 0,
    decision?.mtimeMs ?? 0,
    detectedFixFiles.reduce((acc, df) => Math.max(acc, df.mtimeMs), 0)
  )
  if (latestExtCoordTs > (run.reconciledCoordinatorUpdatedAt ?? 0)) {
    run.reconciledCoordinatorUpdatedAt = latestExtCoordTs
    changed = true
  }

  // Prepare pre-fix cursor for this external round when reports land and no fix file exists yet.
  const cursorFile = path.join(dir, '.fix-tree-cursor.txt')
  if (!fs.lstatSync(cursorFile, { throwIfNoEntry: false })?.isFile()) {
    if (detectedFixFiles.length === 0) {
      try {
        const tmpIdx = path.join(dir, `.git-idx-ext-base-${randomUUID()}`)
        const baseTree = captureGitWorktreeTree(run.workspacePath, tmpIdx)
        if (baseTree) atomicWriteFile(cursorFile, baseTree + '\n')
      } catch { /* non-git */ }
    } else if (parentDir) {
      // Coordinator already wrote fix-summary before first poll of external R2+: borrow parent round's post-fix tree cursor if available.
      try {
        const parentCursor = path.join(parentDir, '.fix-tree-cursor.txt')
        const st = fs.lstatSync(parentCursor, { throwIfNoEntry: false })
        if (st?.isFile()) {
          const tree = fs.readFileSync(parentCursor, 'utf8').trim()
          if (/^[0-9a-f]{40,64}$/i.test(tree)) atomicWriteFile(cursorFile, tree + '\n')
        }
      } catch { /* ignore */ }
    }
  }

  if (detectedFixFiles.length === 0 && !decision) return false

  const extPlan = resolveEffectiveFixPlan(run)
  const extFixerRole: FixerRole = extPlan.executor === 'reviewer' ? 'reviewer' : 'origin'
  const isExtProposerSeq = isProposerSequentialFixPlan(extPlan)
  const decisionSlot = decision?.slotId || decision?.agent
  const extPlanSlot = extPlan.slotId || extPlan.agent
  const authorSlot: ReviewerSlotId =
    extFixerRole === 'reviewer'
      ? (extCoordState?.activeFixSlot || extPlanSlot || decisionSlot || detectedFixFiles[0]?.slot || originReviewers[0])
      : (decisionSlot || run.coordinator?.agent || detectedFixFiles[0]?.slot || originReviewers[0])
  if (!run.fixHandoff) {
    const queueSlots = isExtProposerSeq
      ? Array.from(new Set<ReviewerSlotId>([
          ...(Array.isArray(extCoordState?.fixQueue) ? extCoordState.fixQueue : []),
          ...detectedFixFiles.map(x => x.slot),
          ...(detectedFixFiles.length === 0 && authorSlot ? [authorSlot] : [])
        ]))
      : Array.from(new Set<ReviewerSlotId>([authorSlot, ...detectedFixFiles.map(x => x.slot)]))
    const startTs = detectedFixFiles[0]?.mtimeMs ?? decision?.mtimeMs ?? Date.now()
    const firstSlot = queueSlots[0]
    run.fixHandoff = {
      mode: originReviewers.length > 1 ? 'multiAgentCrossReview' : 'singleDirectFix',
      ...(extFixerRole === 'origin' ? { owner: 'originalSession' as const } : {}),
      fixerRole: extFixerRole,
      fixer: baseAgentOf(firstSlot),
      ...(isExtraSlotId(firstSlot) ? { fixerSlotId: firstSlot } : {}),
      queue: queueSlots.map((slot, idx) => ({
        agent: baseAgentOf(slot),
        ...(isExtraSlotId(slot) ? { slotId: slot } : {}),
        role: extFixerRole,
        phase: idx === 0 ? 'fixing' : 'queued',
        reportPath: path.join(dir, `fix-summary-${slot}.md`),
        ...(idx === 0 ? { startedAt: startTs } : {})
      })),
      reReviewers: resolveReReviewersForFixPlan(run, queueSlots),
      phase: 'fixing',
      startedAt: startTs,
      reportPath: path.join(dir, `fix-summary-${firstSlot}.md`)
    }
    changed = true
  }

  const queue = run.fixHandoff.queue ?? (run.fixHandoff.queue = [])
  for (const df of detectedFixFiles) {
    let step = queue.find(s => slotKeyOf(s) === df.slot)
    if (!step) {
      step = {
        agent: df.agent,
        ...(isExtraSlotId(df.slot) ? { slotId: df.slot } : {}),
        role: extFixerRole,
        phase: 'queued',
        reportPath: df.path
      }
      queue.push(step)
      changed = true
    }
    if (step.phase !== 'fixed' && step.phase !== 'skipped' && step.phase !== 'halted' && step.phase !== 'failed') {
      const parsedFix = parseFixSummaryMarkdown(readTextPrefix(df.path, MAX_REPORT_PARSE_BYTES))
      step.completedAt = df.mtimeMs
      step.startedAt = step.startedAt ?? df.mtimeMs
      if (parsedFix.reason) step.reason = parsedFix.reason
      if (parsedFix.filesChanged !== undefined) {
        step.filesChanged = parsedFix.filesChanged
      }
      if (parsedFix.testsPassed !== undefined) {
        step.testsPassed = parsedFix.testsPassed
      }
      if (parsedFix.changedFiles !== undefined) step.changedFiles = parsedFix.changedFiles
      if (parsedFix.status === 'skipped') {
        step.phase = 'skipped'
        if (parsedFix.reason) run.fixHandoff.reason = parsedFix.reason
      } else if (parsedFix.status === 'halted') {
        step.phase = 'halted'
        step.haltSource = 'coordinator'
        run.fixHandoff.haltSource = 'coordinator'
        if (parsedFix.reason) run.fixHandoff.reason = parsedFix.reason
      } else if (parsedFix.status === 'blocked') {
        step.phase = 'failed'
        step.error = parsedFix.reason || `Fixer (${step.agent}) reported unresolved blockers`
        run.fixHandoff.error = step.error
      } else {
        step.phase = 'fixed'
        captureIncrementalFixPatch(run, step, dir)
      }
      changed = true
    } else if (step.phase === 'fixed') {
      // R2-M1: Always backfill declared changedFiles / filesChanged / testsPassed from fix-summary-<agent>.md
      // when step was already projected as 'fixed' by coordinator-state.json (so Undo/Reapply has declaredFiles).
      const needsMetaBackfill =
        !Array.isArray(step.changedFiles) ||
        step.changedFiles.length === 0 ||
        step.filesChanged === undefined ||
        step.testsPassed === undefined
      if (needsMetaBackfill) {
        const parsedFix = parseFixSummaryMarkdown(readTextPrefix(df.path, MAX_REPORT_PARSE_BYTES))
        if (parsedFix.changedFiles && parsedFix.changedFiles.length > 0 && (!step.changedFiles || step.changedFiles.length === 0)) {
          step.changedFiles = parsedFix.changedFiles
          changed = true
        }
        if (parsedFix.filesChanged !== undefined && step.filesChanged === undefined) {
          step.filesChanged = parsedFix.filesChanged
          changed = true
        }
        if (parsedFix.testsPassed !== undefined && step.testsPassed === undefined) {
          step.testsPassed = parsedFix.testsPassed
          changed = true
        }
        if (parsedFix.reason && !step.reason) {
          step.reason = parsedFix.reason
          changed = true
        }
      }
      if (!step.patchPath) {
        captureIncrementalFixPatch(run, step, dir)
        if (step.patchPath) changed = true
      }
    }
  }

  if (decision && (run.fixHandoff.phase === 'fixing' || run.fixHandoff.phase === 'fixApplied' || run.fixHandoff.phase === 'completed')) {
    const step = queue.find(s => slotKeyOf(s) === authorSlot) || queue[0]
    if (decision.decision === 'skipped' || decision.decision === 'halted' || decision.decision === 'blocked') {
      const nextPhase = decision.decision === 'blocked' ? 'failed' : decision.decision
      if (step && step.phase !== nextPhase) {
        step.phase = nextPhase
        step.completedAt = decision.mtimeMs
        if (nextPhase === 'halted') step.haltSource = 'coordinator'
        if (decision.reason) step.reason = decision.reason
        if (nextPhase === 'failed') step.error = decision.reason || `Coordinator (${step.agent}) reported unresolved blockers`
      }
      run.fixHandoff.phase = nextPhase
      if (nextPhase === 'halted') run.fixHandoff.haltSource = 'coordinator'
      run.fixHandoff.completedAt = decision.mtimeMs
      if (decision.reason) run.fixHandoff.reason = decision.reason
      if (nextPhase === 'failed') run.fixHandoff.error = decision.reason || 'Coordinator reported unresolved blockers'
      changed = true
    } else if (decision.decision === 'fixed' && step) {
      if (step.phase !== 'fixed') {
        step.phase = 'fixed'
        step.completedAt = decision.mtimeMs
        if (decision.filesChanged !== undefined) step.filesChanged = decision.filesChanged
        if (decision.testsPassed !== undefined) step.testsPassed = decision.testsPassed
        if (decision.changedFiles !== undefined) step.changedFiles = decision.changedFiles
        captureIncrementalFixPatch(run, step, dir)
        changed = true
      } else {
        if (decision.changedFiles && decision.changedFiles.length > 0 && (!step.changedFiles || step.changedFiles.length === 0)) {
          step.changedFiles = decision.changedFiles
          changed = true
        }
        if (decision.filesChanged !== undefined && step.filesChanged === undefined) {
          step.filesChanged = decision.filesChanged
          changed = true
        }
        if (decision.testsPassed !== undefined && step.testsPassed === undefined) {
          step.testsPassed = decision.testsPassed
          changed = true
        }
        if (!step.patchPath) {
          captureIncrementalFixPatch(run, step, dir)
          if (step.patchPath) changed = true
        }
      }
    }
  }

  // Aggregate filesChanged / testsPassed and advance sequential steps for external rounds.
  const extFixedWithCount = queue.filter(s => s.phase === 'fixed' && typeof s.filesChanged === 'number')
  if (extFixedWithCount.length > 0) {
    const totalFiles = extFixedWithCount.reduce((sum, s) => sum + (s.filesChanged ?? 0), 0)
    if (run.fixHandoff.filesChanged !== totalFiles) {
      run.fixHandoff.filesChanged = totalFiles
      changed = true
    }
  }
  const extFixedWithTests = queue.filter(s => s.phase === 'fixed' && typeof s.testsPassed === 'boolean')
  if (extFixedWithTests.length > 0) {
    const aggTests = extFixedWithTests.every(s => s.testsPassed === true)
    if (run.fixHandoff.testsPassed !== aggTests) {
      run.fixHandoff.testsPassed = aggTests
      changed = true
    }
  }
  const extAnyFailed = queue.some(s => s.phase === 'failed')
  const extAnyHalted = queue.some(s => s.phase === 'halted')
  const extAllSkipped = queue.length > 0 && queue.every(s => s.phase === 'skipped')
  if (!extAnyFailed && !extAnyHalted && !queue.some(s => s.phase === 'fixing')) {
    const nextQ = queue.find(s => s.phase === 'queued')
    if (nextQ) {
      const nextSlot = slotKeyOf(nextQ)
      nextQ.phase = 'fixing'
      nextQ.startedAt = nextQ.startedAt ?? Date.now()
      run.fixHandoff.fixer = nextQ.agent
      if (isExtraSlotId(nextSlot)) run.fixHandoff.fixerSlotId = nextSlot
      else delete run.fixHandoff.fixerSlotId
      run.fixHandoff.reportPath = nextQ.reportPath
      changed = true
    }
  }
  const extAnyPending = queue.some(s => s.phase === 'queued' || s.phase === 'fixing')
  if (extAnyFailed) {
    if (run.fixHandoff.phase !== 'failed') {
      run.fixHandoff.phase = 'failed'
      run.fixHandoff.completedAt = queue.reduce((acc, s) => Math.max(acc, s.completedAt || 0), 0) || Date.now()
      changed = true
    }
  } else if (extAnyHalted) {
    if (run.fixHandoff.phase !== 'halted') {
      run.fixHandoff.phase = 'halted'
      run.fixHandoff.completedAt = queue.reduce((acc, s) => Math.max(acc, s.completedAt || 0), 0) || Date.now()
      changed = true
    }
  } else if (extAllSkipped) {
    if (run.fixHandoff.phase !== 'skipped') {
      run.fixHandoff.phase = 'skipped'
      run.fixHandoff.completedAt = queue.reduce((acc, s) => Math.max(acc, s.completedAt || 0), 0) || Date.now()
      changed = true
    }
  } else if (!extAnyPending && queue.length > 0) {
    const fixedSlots = queue.filter(s => s.phase === 'fixed').map(s => slotKeyOf(s))
    const reReviewers = fixedSlots.length > 0 ? resolveReReviewersForFixPlan(run, fixedSlots) : []
    if (JSON.stringify(run.fixHandoff.reReviewers || []) !== JSON.stringify(reReviewers)) {
      run.fixHandoff.reReviewers = reReviewers
      changed = true
    }
    const targetPhase = reReviewers.length > 0 && run.round < run.maxRounds ? 'fixApplied' : 'completed'
    if (run.fixHandoff.phase !== targetPhase) {
      run.fixHandoff.phase = targetPhase
      run.fixHandoff.completedAt = queue.reduce((acc, s) => Math.max(acc, s.completedAt || 0), 0) || Date.now()
      changed = true
    }
  }

  return changed
}

/**
 * Explicit side-effecting reconciliation engine for an external (coordinator-created) run.
 * Consumes `coordinator-state.json` first, advances reports & fix summaries, captures git patches,
 * enforces mechanical convergence halt, and persists `.external-state.json` when mutated.
 */
export function reconcileExternalRunState(run: Run): Run {
  const dir = assertReportDirInsideRoot(run.reportDir)
  const cloned = structuredClone(run)
  const nowMs = Date.now()
  const sidecar = readExternalRunSidecar(dir)
  const coordState = readCoordinatorState(dir)
  const stateDispatchMap = new Map(
    (coordState?.dispatches ?? []).map(entry => [slotKeyOf(entry), entry] as const)
  )
  const stopInfo = readStopRequested(dir)
  const extUserStopTs =
    stopInfo && stopInfo.reason !== 'convergence_halted'
      ? stopInfo.requestedAt
      : cloned.stopRequestedAt && cloned.stopReason !== 'convergence_halted'
        ? cloned.stopRequestedAt
        : undefined

  for (const item of cloned.launched) {
    const sKey = slotKeyOf(item)
    const stateDispatch = stateDispatchMap.get(sKey)
    if (stateDispatch) {
      if (stateDispatch.dispatchId) item.dispatchId = stateDispatch.dispatchId
      if (stateDispatch.taskId) item.taskId = stateDispatch.taskId
      if (stateDispatch.handle) item.launchRef = stateDispatch.handle
      if (stateDispatch.workerMode) {
        item.workerMode = stateDispatch.workerMode
        item.launchSurface = stateDispatch.workerMode === 'structured' ? 'chat' : 'terminal'
      }
      if (stateDispatch.status === 'completed' && !item.liveState) {
        item.liveState = 'done'
      }
      if (stateDispatch.status === 'failed' && item.stage !== 'reportReady' && item.status !== 'cancelled') {
        item.status = 'failed'
        item.error = (stateDispatch.error || 'Orca orchestration worker-start failed').slice(0, 600)
      }
    }

    const outFile = path.join(dir, `dispatch-${sKey}.out`)
    const outStat = fs.lstatSync(outFile, { throwIfNoEntry: false })
    if (outStat?.isFile() && outStat.size > 0) {
      const parsedOut = parseOrchestrationDispatchOut(readTextPrefix(outFile, 256 * 1024))
      if (parsedOut) {
        if (!stateDispatch?.dispatchId && parsedOut.dispatchId) item.dispatchId = parsedOut.dispatchId
        if (!stateDispatch?.taskId && parsedOut.taskId) item.taskId = parsedOut.taskId
        if (!stateDispatch?.handle && parsedOut.handle) item.launchRef = parsedOut.handle
        if (!stateDispatch?.workerMode && parsedOut.workerMode) {
          item.workerMode = parsedOut.workerMode
          item.launchSurface = parsedOut.workerMode === 'structured' ? 'chat' : 'terminal'
        }
        if (!stateDispatch?.status && parsedOut.ok === false && item.stage !== 'reportReady' && item.status !== 'cancelled') {
          item.status = 'failed'
          item.error = (parsedOut.error || 'Orca orchestration worker-start failed').slice(0, 600)
        }
      }
    }
    const closure = sidecar?.itemClosures?.[sKey] ?? (!isExtraSlotId(sKey) ? sidecar?.itemClosures?.[item.agent] : undefined)
    if (closure) {
      if (closure.sessionClosedAt !== undefined) item.sessionClosedAt = closure.sessionClosedAt
      if (closure.sessionCloseStatus) item.sessionCloseStatus = closure.sessionCloseStatus
      if (closure.sessionCloseError) item.sessionCloseError = closure.sessionCloseError
      if (closure.sessionCloseDeferredAt !== undefined) item.sessionCloseDeferredAt = closure.sessionCloseDeferredAt
      if (closure.sessionCloseLastAttemptAt !== undefined) item.sessionCloseLastAttemptAt = closure.sessionCloseLastAttemptAt
      if (closure.sessionCloseAttempts !== undefined) item.sessionCloseAttempts = closure.sessionCloseAttempts
      if (closure.nativeSessionCleanStatus) item.nativeSessionCleanStatus = closure.nativeSessionCleanStatus
      if (closure.nativeSessionCleanedAt !== undefined) item.nativeSessionCleanedAt = closure.nativeSessionCleanedAt
      if (closure.nativeSessionCleanAttempts !== undefined) item.nativeSessionCleanAttempts = closure.nativeSessionCleanAttempts
      if (Array.isArray(closure.nativeSessionIds)) item.nativeSessionIds = [...closure.nativeSessionIds]
      if (closure.nativeSessionCleanError) item.nativeSessionCleanError = closure.nativeSessionCleanError
    }

    // L8: Reuse assessReportFileReadiness so partial/streaming external reports respect the stability quiet window.
    const repStat = fs.lstatSync(item.reportPath, { throwIfNoEntry: false })
    if (repStat?.isFile() && repStat.size > 0) {
      const mtimeMs = Math.floor(repStat.mtimeMs)
      const needsCheck = item.stage !== 'reportReady' || !item.findings || item.reportMtimeMs !== mtimeMs || item.reportSize !== repStat.size
      if (needsCheck) {
        const readiness = assessReportFileReadiness(item.reportPath, repStat, item, nowMs)
        if (readiness.ready) {
          if (item.stage !== 'reportReady') {
            item.status = 'accepted'
            item.stage = 'reportReady'
            item.completedAt = item.completedAt ?? (
              extUserStopTs !== undefined ? Math.max(mtimeMs, extUserStopTs) : mtimeMs
            )
          }
          if (readiness.findings) item.findings = readiness.findings
          if (readiness.coverage) item.coverage = readiness.coverage
          if (readiness.verification) item.verification = readiness.verification
          else delete item.verification
          if (readiness.architectureLensReport) item.architectureLensReport = readiness.architectureLensReport
          else delete item.architectureLensReport
          if (readiness.crossReview) item.crossReview = readiness.crossReview
          else delete item.crossReview
          item.reportMtimeMs = mtimeMs
          item.reportSize = repStat.size
          item.completedAt = item.completedAt ?? (
            extUserStopTs !== undefined ? Math.max(mtimeMs, extUserStopTs) : mtimeMs
          )
          if (readiness.reportedModel) {
            item.effective = {
              ...item.effective,
              model: readiness.reportedModel,
              ...(readiness.reportedEffort ? { effort: readiness.reportedEffort } : {})
            }
            item.effectiveVerified = true
          }
        }
      }
    }
  }
  const isBotReadOnlyExternal = Boolean(cloned.isBotHomeOnly || cloned.fixPlan?.reason === 'bot-home-readonly')
  const isArchExternal = cloned.reviewMode === 'architecture'
  const isLegacyReadOnlyArchExternal = Boolean(isArchExternal && isLegacyArchCrossReviewRun(cloned))
  const isArchWritableExternal = Boolean(
    isArchExternal &&
    !isBotReadOnlyExternal &&
    !isLegacyReadOnlyArchExternal &&
    (cloned.fixPlan ? cloned.fixPlan.executor !== 'none' : Boolean(cloned.autoFixAndReReview ?? cloned.allowDirectFixAndReReview))
  )
  const isReadOnlyLockedExternal = isBotReadOnlyExternal || (isArchExternal && !isArchWritableExternal)
  if (isReadOnlyLockedExternal) {
    if (isBotReadOnlyExternal) {
      cloned.round = 1
      cloned.maxRounds = 1
      delete cloned.previousRunId
    }
    cloned.allowDirectFixAndReReview = false
    cloned.autoFixAndReReview = false
    cloned.fixWithReviewer = false
    cloned.fixPlan = {
      executor: 'none',
      reason: isBotReadOnlyExternal
        ? 'bot-home-readonly'
        : isLegacyReadOnlyArchExternal
          ? 'architecture-mode'
          : (cloned.fixPlan?.reason || 'policy-off'),
      autoFixRequested: Boolean(cloned.fixPlan?.autoFixRequested),
      fixWithReviewerRequested: Boolean(cloned.fixPlan?.fixWithReviewerRequested),
      hasIndependentReReview: false
    }
    delete cloned.fixHandoff
    delete cloned.convergenceHalted
    delete cloned.fixHistory
  }
  if (isIntraRoundArchCrossReviewEnabled(cloned)) {
    for (const item of cloned.launched) {
      const crossPath = item.crossReviewReportPath || path.join(path.dirname(item.reportPath), `${slotKeyOf(item)}-cross-review.md`)
      const crossInfo = fs.lstatSync(crossPath, { throwIfNoEntry: false })
      if (crossInfo?.isFile() && crossInfo.size > 0) {
        const parsedCross = parseReviewCrossReviewBlock(readTextPrefix(crossPath, MAX_REPORT_PARSE_BYTES))
        item.crossReviewReportPath = crossPath
        item.crossReviewReady = true
        item.crossReviewMtimeMs = Math.floor(crossInfo.mtimeMs)
        item.crossReviewSize = crossInfo.size
        if (parsedCross) item.crossReview = parsedCross
      }
    }
  }
  if (sidecar) {
    if (sidecar.summaryDocPath) cloned.summaryDocPath = sidecar.summaryDocPath
    if (sidecar.historyDocPath) cloned.historyDocPath = sidecar.historyDocPath
    if (sidecar.summaryUpdatedAt !== undefined) cloned.summaryUpdatedAt = sidecar.summaryUpdatedAt
    if (sidecar.summaryFingerprint) cloned.summaryFingerprint = sidecar.summaryFingerprint
    if (sidecar.reconciledCoordinatorUpdatedAt !== undefined) {
      cloned.reconciledCoordinatorUpdatedAt = sidecar.reconciledCoordinatorUpdatedAt
    }
    if (sidecar.sessionsClosedCount !== undefined) cloned.sessionsClosedCount = sidecar.sessionsClosedCount
    if (sidecar.sessionsClosedAt !== undefined) cloned.sessionsClosedAt = sidecar.sessionsClosedAt
    if (!isReadOnlyLockedExternal && sidecar.fixHandoff) cloned.fixHandoff = structuredClone(sidecar.fixHandoff)
    if (sidecar.leadReviewer) cloned.leadReviewer = sidecar.leadReviewer
    if (sidecar.leadConfirmation) cloned.leadConfirmation = structuredClone(sidecar.leadConfirmation)
    if (!isBotReadOnlyExternal && sidecar.architectureCrossReview) {
      cloned.architectureCrossReview = structuredClone(sidecar.architectureCrossReview)
    }
    if (!isReadOnlyLockedExternal && sidecar.convergenceHalted) cloned.convergenceHalted = structuredClone(sidecar.convergenceHalted)
    if (!isBotReadOnlyExternal && !isLegacyReadOnlyArchExternal && sidecar.convergenceLocked !== undefined) {
      cloned.convergenceLocked = Boolean(sidecar.convergenceLocked)
    }
    if (
      !isBotReadOnlyExternal &&
      !isLegacyReadOnlyArchExternal &&
      typeof sidecar.previousBlockingCount === 'number' &&
      Number.isSafeInteger(sidecar.previousBlockingCount) &&
      sidecar.previousBlockingCount >= 0
    ) {
      cloned.previousBlockingCount = sidecar.previousBlockingCount
    }
    if (sidecar.userSignOff && sidecar.userSignOff.runId === cloned.runId && sidecar.userSignOff.round === cloned.round) {
      cloned.userSignOff = structuredClone(sidecar.userSignOff)
    }
  }
  if (coordState && coordState.updatedAt > (cloned.reconciledCoordinatorUpdatedAt ?? 0)) {
    cloned.reconciledCoordinatorUpdatedAt = coordState.updatedAt
  }
  let extStopSidecarDirty = false
  if (stopInfo) {
    cloned.stopRequestedAt = stopInfo.requestedAt
    cloned.stopNotifiedAgents = stopInfo.notifiedAgents
    if (stopInfo.reason) cloned.stopReason = stopInfo.reason
    if (stopInfo.coordinatorDelivery) cloned.stopCoordinatorDelivery = stopInfo.coordinatorDelivery
    if (stopInfo.coordinatorError) cloned.stopCoordinatorError = stopInfo.coordinatorError
    if (stopInfo.reason !== 'convergence_halted') {
      const abortedSet = new Set<ReviewerSlotId>(stopInfo.abortedAgents ?? [])
      const coordHalted = Boolean(
        coordState &&
        (coordState.phase === 'halted' || coordState.phase === 'stopped' || coordState.decision === 'halted')
      )
      const activeCoordDispatchSlots = new Set<ReviewerSlotId>(
        (coordState?.dispatches ?? [])
          .filter(d => d.status === 'dispatched')
          .map(d => slotKeyOf(d))
      )
      const stopDeadlineTs = stopInfo.requestedAt + resolveStopConvergenceTimeoutMs()
      const stopConvergeTimedOut = nowMs >= stopDeadlineTs
      for (const item of cloned.launched) {
        if (item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled') continue
        const sKey = slotKeyOf(item)
        const abortedOrHalted = abortedSet.has(sKey) || (coordHalted && !activeCoordDispatchSlots.has(sKey))
        if (abortedOrHalted || stopConvergeTimedOut) {
          item.status = 'cancelled'
          item.completedAt = item.completedAt ?? (abortedOrHalted ? stopInfo.requestedAt : stopDeadlineTs)
        }
      }
      if (
        (stopConvergeTimedOut || coordHalted || stopInfo.coordinatorDelivery !== 'checkpointOnly') &&
        cloned.fixHandoff &&
        (cloned.fixHandoff.phase === 'fixing' || cloned.fixHandoff.phase === 'fixApplied' || cloned.fixHandoff.phase === 'reReviewTriggered')
      ) {
        const directStop = coordHalted || stopInfo.coordinatorDelivery !== 'checkpointOnly'
        const fixStopTs = directStop ? stopInfo.requestedAt : stopDeadlineTs
        cloned.fixHandoff.phase = 'stopped'
        cloned.fixHandoff.completedAt = cloned.fixHandoff.completedAt ?? fixStopTs
        if (Array.isArray(cloned.fixHandoff.queue)) {
          for (const step of cloned.fixHandoff.queue) {
            if (step.phase === 'fixing' || step.phase === 'queued') {
              step.phase = 'stopped'
              step.completedAt = step.completedAt ?? fixStopTs
            }
          }
        }
        extStopSidecarDirty = true
      }
    }
  }
  let extArchCrossChanged = false
  if (isArchExternal || isIntraRoundArchCrossReviewEnabled(cloned) || cloned.architectureCrossReview) {
    const nextArchCross = evaluateArchitectureCrossReview(cloned, dir, nowMs)
    if (!stableJsonEquals(cloned.architectureCrossReview || null, nextArchCross || null)) {
      if (nextArchCross) cloned.architectureCrossReview = nextArchCross
      else delete cloned.architectureCrossReview
      extArchCrossChanged = true
    }
  }
  const extLeadChanged = reconcileLeadConfirmationState(cloned, dir, coordState)
  const allTerm =
    cloned.launched.length > 0 &&
    !isArchitectureCrossReviewAwaitingNextRound(cloned, nowMs) &&
    !isLeadConfirmationPendingOrActive(cloned, nowMs) &&
    cloned.launched.every(x => x.stage === 'reportReady' || x.status === 'failed' || x.status === 'cancelled')
  if (allTerm && !cloned.completedAt) {
    cloned.completedAt = cloned.launched.reduce((acc, x) => Math.max(acc, x.completedAt || 0), cloned.leadConfirmation?.completedAt || 0) || resolveActiveRunStartedAt(cloned) || nowMs
  } else if (!allTerm && cloned.completedAt) {
    delete cloned.completedAt
  }
  const parentDir = !isReadOnlyLockedExternal && cloned.previousRunId ? path.join(path.dirname(dir), path.basename(cloned.previousRunId)) : undefined
  const fixArtifactsChanged = isReadOnlyLockedExternal ? false : reconcileExternalRoundFixArtifacts(cloned, dir, parentDir)
  if (fixArtifactsChanged || extStopSidecarDirty || extArchCrossChanged || extLeadChanged || (!isReadOnlyLockedExternal && !sidecar?.fixHandoff && cloned.fixHandoff)) {
    try { writeExternalRunSidecar(cloned) } catch { /* ignore */ }
  }
  if (cloned.launched.some(x => x.stage === 'reportReady')) {
    recomputeRunDedupedFindings(cloned)
  }
  syncRunFindingsLedger(cloned, dir)
  if (syncLeadConfirmationStateFromLedger(cloned)) {
    try { writeExternalRunSidecar(cloned) } catch { /* ignore */ }
  }
  if (allTerm && !isReadOnlyLockedExternal) {
    const halt = evaluateConvergenceHalt(cloned)
    if (halt) {
      if (applyMechanicalConvergenceHalt(cloned, dir, halt)) {
        try { writeExternalRunSidecar(cloned) } catch { /* ignore */ }
      }
    }
  }
  if (!isReadOnlyLockedExternal) {
    const history = collectCycleFixHistory(cloned)
    if (history.length > 0) cloned.fixHistory = history
  }
  summarize(cloned)
  return cloned
}

type FederatedInboxMessage = {
  type?: string
  outcome?: string
  body?: string
  subject?: string
  dispatchId?: string
  taskId?: string
  from?: string
  sequence?: number
  createdAt?: number
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim())
    if (Number.isFinite(ms)) return ms
  }
  return undefined
}

function extractFederatedInboxMessages(raw: string): FederatedInboxMessage[] {
  try {
    const parsed = JSON.parse(raw) as {
      ok?: boolean
      messages?: unknown[]
      items?: unknown[]
      result?: { messages?: unknown[]; items?: unknown[] }
    }
    const list = Array.isArray(parsed?.result?.messages)
      ? parsed.result.messages
      : Array.isArray(parsed?.result?.items)
        ? parsed.result.items
        : Array.isArray(parsed?.messages)
          ? parsed.messages
          : Array.isArray(parsed?.items)
            ? parsed.items
            : []
    const out: FederatedInboxMessage[] = []
    for (const row of list) {
      if (!row || typeof row !== 'object') continue
      const r = row as Record<string, unknown>
      let payloadObj: Record<string, unknown> | undefined
      if (typeof r.payload === 'string' && r.payload.trim().startsWith('{')) {
        try {
          const decoded = JSON.parse(r.payload) as unknown
          if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
            payloadObj = decoded as Record<string, unknown>
          }
        } catch { /* ignore malformed payload */ }
      } else if (r.payload && typeof r.payload === 'object' && !Array.isArray(r.payload)) {
        payloadObj = r.payload as Record<string, unknown>
      }
      const body = typeof r.body === 'string' ? r.body : (typeof r.content === 'string' ? r.content : undefined)
      const type = typeof r.type === 'string' ? r.type : (typeof r.kind === 'string' ? r.kind : undefined)
      const outcome =
        (typeof r.outcome === 'string' && r.outcome.trim() ? r.outcome.trim() : undefined) ??
        (typeof payloadObj?.outcome === 'string' && payloadObj.outcome.trim() ? payloadObj.outcome.trim() : undefined)
      const subject = typeof r.subject === 'string' ? r.subject : undefined
      const rawDispatch =
        (typeof r.dispatch_id === 'string' && r.dispatch_id.trim() ? r.dispatch_id.trim() : undefined) ??
        (typeof r.dispatchId === 'string' && r.dispatchId.trim() ? r.dispatchId.trim() : undefined) ??
        (typeof payloadObj?.dispatchId === 'string' && payloadObj.dispatchId.trim() ? payloadObj.dispatchId.trim() : undefined) ??
        (typeof payloadObj?.dispatch_id === 'string' && payloadObj.dispatch_id.trim() ? payloadObj.dispatch_id.trim() : undefined)
      const taskId =
        (typeof r.task_id === 'string' && r.task_id.trim() ? r.task_id.trim() : undefined) ??
        (typeof r.taskId === 'string' && r.taskId.trim() ? r.taskId.trim() : undefined) ??
        (typeof payloadObj?.taskId === 'string' && payloadObj.taskId.trim() ? payloadObj.taskId.trim() : undefined) ??
        (typeof payloadObj?.task_id === 'string' && payloadObj.task_id.trim() ? payloadObj.task_id.trim() : undefined)
      const from = typeof r.from_handle === 'string'
        ? r.from_handle
        : (typeof r.from === 'string' ? r.from : undefined)
      const sequence = typeof r.sequence === 'number' && Number.isFinite(r.sequence) ? r.sequence : undefined
      const createdAt = parseTimestampMs(r.created_at) ?? parseTimestampMs(r.createdAt)
      out.push({
        ...(type ? { type } : {}),
        ...(outcome ? { outcome } : {}),
        ...(body ? { body } : {}),
        ...(subject ? { subject } : {}),
        ...(rawDispatch ? { dispatchId: rawDispatch.replace(/^dispatch:/, '') } : {}),
        ...(taskId ? { taskId } : {}),
        ...(from ? { from } : {}),
        ...(sequence !== undefined ? { sequence } : {}),
        ...(createdAt !== undefined ? { createdAt } : {})
      })
    }
    return out
  } catch {
    return []
  }
}

function pickNewestMatchingInboxMessage(
  messages: readonly FederatedInboxMessage[],
  type: string,
  coordDispatch: string
): FederatedInboxMessage | undefined {
  const byType = messages.filter(m => m.type === type)
  if (byType.length === 0) return undefined
  let candidates: FederatedInboxMessage[]
  if (coordDispatch) {
    const exact = byType.filter(m => m.dispatchId === coordDispatch)
    candidates = exact.length > 0 ? exact : byType.filter(m => !m.dispatchId)
  } else {
    candidates = byType
  }
  if (candidates.length === 0) return undefined
  const hasOrderSignal = candidates.some(m => m.sequence !== undefined || m.createdAt !== undefined)
  if (!hasOrderSignal) {
    return candidates[0]
  }
  let best = candidates[0]
  for (let i = 1; i < candidates.length; i++) {
    const cur = candidates[i]
    if (cur.sequence !== undefined && best.sequence !== undefined) {
      if (cur.sequence > best.sequence) best = cur
      continue
    }
    if (cur.sequence !== undefined && best.sequence === undefined) {
      best = cur
      continue
    }
    if (cur.createdAt !== undefined && best.createdAt !== undefined) {
      if (cur.createdAt > best.createdAt) best = cur
      continue
    }
    if (cur.createdAt !== undefined && best.createdAt === undefined) {
      best = cur
    }
  }
  return best
}

function extractFederatedTaskNotes(raw: string): string[] {
  const notes: string[] = []
  try {
    const parsed = JSON.parse(raw) as {
      ok?: boolean
      tasks?: unknown[]
      items?: unknown[]
      result?: { tasks?: unknown[]; items?: unknown[] }
    }
    const list = Array.isArray(parsed?.result?.tasks)
      ? parsed.result.tasks
      : Array.isArray(parsed?.result?.items)
        ? parsed.result.items
        : Array.isArray(parsed?.tasks)
          ? parsed.tasks
          : Array.isArray(parsed?.items)
            ? parsed.items
            : []
    for (const row of list) {
      if (!row || typeof row !== 'object') continue
      const r = row as Record<string, unknown>
      if (typeof r.note === 'string' && r.note.trim()) notes.push(r.note)
      if (typeof r.progressNote === 'string' && r.progressNote.trim()) notes.push(r.progressNote)
      if (Array.isArray(r.notes)) {
        for (const n of r.notes) {
          if (typeof n === 'string' && n.trim()) notes.push(n)
          else if (n && typeof n === 'object' && typeof (n as { note?: unknown }).note === 'string') {
            notes.push((n as { note: string }).note)
          }
        }
      }
    }
  } catch { /* ignore */ }
  return notes
}

async function probeRemoteFederatedRun(
  run: Run,
  customExec?: Execute,
  uiLocale: SupportedUiLocale = 'en'
): Promise<Run> {
  if (!run.dispatchSettled || run.stopRequestedAt || run.completedAt) return run
  const activeItems = run.launched.filter(x => x.status === 'accepted' && x.stage !== 'reportReady')
  if (activeItems.length === 0) return run

  const cli = resolveOrcaCliBin()
  const localCwd = run.reportDir
  const runProbeCli = (args: string[]) =>
    customExec
      ? customExec(cli, args, localCwd)
      : execCli(cli, args, { cwd: localCwd, timeout: 2500, maxBuffer: 8 * 1024 * 1024 })

  const coordDispatch = (run.coordinatorDispatchId || run.coordinator?.handle || '').trim().replace(/^dispatch:/, '')
  const orchRunId = (run.orchestrationRunId || run.coordinator?.orchestrationRunId || '').trim()

  const [workerShowRaw, taskListRaw, inboxRaw] = await Promise.all([
    coordDispatch && /^[a-zA-Z0-9._:-]+$/.test(coordDispatch)
      ? runProbeCli(['orchestration', 'worker-show', '--dispatch', coordDispatch, '--environment', 'local', '--full', '--json'])
          .then(r => r.stdout)
          .catch(() => '')
      : Promise.resolve(''),
    orchRunId && /^[a-zA-Z0-9._:-]+$/.test(orchRunId)
      ? runProbeCli(['orchestration', 'task-list', '--run', orchRunId, '--environment', 'local', '--full', '--json'])
          .then(r => r.stdout)
          .catch(() => '')
      : Promise.resolve(''),
    orchRunId && /^[a-zA-Z0-9._:-]+$/.test(orchRunId)
      ? runProbeCli(['orchestration', 'inbox', '--terminal', `run:${orchRunId}`, '--environment', 'local', '--full', '--json'])
          .then(r => r.stdout)
          .catch(() => '')
      : Promise.resolve('')
  ])

  let workerState: string | undefined
  let dispatchStatus: string | undefined
  let workerOutcome: string | undefined
  let workerLiveness: string | undefined
  let workerWaitingOnHuman = false
  let workerLiveState: LiveAgentState | undefined
  let dispatchProgressNote: string | undefined
  if (workerShowRaw) {
    try {
      const parsed = JSON.parse(workerShowRaw) as {
        ok?: boolean
        result?: {
          state?: string
          liveness?: string
          waitingOnHuman?: unknown
          observation?: { status?: string; agentWait?: unknown }
          dispatch?: { status?: string; progressNote?: unknown }
          worker?: { state?: string }
          projection?: {
            stage?: { worker?: string; dispatch?: string; activity?: string }
            outcome?: string
            liveness?: { verdict?: string } | string
          }
        }
      }
      if (parsed?.ok === true && parsed.result) {
        const res = parsed.result
        workerState = res.state ?? res.worker?.state ?? res.projection?.stage?.worker
        dispatchStatus = res.dispatch?.status ?? res.projection?.stage?.dispatch
        workerOutcome = res.projection?.outcome
        workerLiveness =
          (typeof res.liveness === 'string' ? res.liveness : undefined) ??
          (typeof res.projection?.liveness === 'string'
            ? res.projection.liveness
            : res.projection?.liveness?.verdict) ??
          res.observation?.status
        if (typeof res.dispatch?.progressNote === 'string' && res.dispatch.progressNote.trim()) {
          dispatchProgressNote = res.dispatch.progressNote.trim()
        }
        workerWaitingOnHuman = Boolean(
          (typeof res.waitingOnHuman === 'boolean' && res.waitingOnHuman) ||
          (typeof res.waitingOnHuman === 'string' && !/^(no|none|false|unknown)$/i.test(res.waitingOnHuman)) ||
          res.observation?.agentWait
        )
        const isTerminalState =
          workerState === 'succeeded' ||
          workerState === 'failed' ||
          workerState === 'stopped' ||
          dispatchStatus === 'completed' ||
          dispatchStatus === 'failed' ||
          workerOutcome === 'succeeded' ||
          workerOutcome === 'failed' ||
          workerLiveness === 'exited'
        if (workerWaitingOnHuman) workerLiveState = 'waiting'
        else if (isTerminalState) workerLiveState = 'done'
        else if (
          workerState === 'running' ||
          workerState === 'ready' ||
          workerState === 'starting' ||
          dispatchStatus === 'dispatched' ||
          workerLiveness === 'live'
        ) {
          workerLiveState = 'working'
        }
      }
    } catch { /* ignore */ }
  }

  const inboxMsgs = inboxRaw ? extractFederatedInboxMessages(inboxRaw) : []
  const taskNotes = taskListRaw ? extractFederatedTaskNotes(taskListRaw) : []
  if (dispatchProgressNote) {
    taskNotes.push(dispatchProgressNote)
  }
  // Also collect any REVIEWDOCK_PROGRESS notes sent as status messages in inbox (oldest -> newest so latest wins)
  const sortedProgressMsgs = [...inboxMsgs]
    .filter(m => Boolean(m.body && m.body.includes('REVIEWDOCK_PROGRESS:')))
    .sort((a, b) => {
      if (a.sequence !== undefined && b.sequence !== undefined) return a.sequence - b.sequence
      if (a.createdAt !== undefined && b.createdAt !== undefined) return a.createdAt - b.createdAt
      return 0
    })
  for (const m of sortedProgressMsgs) {
    if (m.body) taskNotes.push(m.body)
  }

  // Pick the NEWEST worker_done / escalation matching this coordinator dispatch (highest sequence / latest createdAt).
  const matchingDone = pickNewestMatchingInboxMessage(inboxMsgs, 'worker_done', coordDispatch)
  const matchingEscalation = !matchingDone
    ? pickNewestMatchingInboxMessage(inboxMsgs, 'escalation', coordDispatch)
    : undefined

  const nowMs = Date.now()
  const latestProgressEvents = taskNotes
    .map(n => parseRemoteProgressNote(n))
    .filter((p): p is NonNullable<ReturnType<typeof parseRemoteProgressNote>> => Boolean(p))

  // Case 1: worker_done arrived -> materialize federated bundle atomically into local reportDir (strictly fail-closed!).
  if (matchingDone) {
    try {
      const updated = mutateRunMeta(run.reportDir, (disk) => {
        if (disk.completedAt || disk.stopRequestedAt) return false
        for (const ev of latestProgressEvents) {
          applyRemoteProgressToRun(disk, ev, nowMs)
        }
        const outcomeFailed = matchingDone.outcome === 'failed'
        if (outcomeFailed) {
          const reason = (matchingDone.body || matchingDone.subject || 'Remote federated coordinator reported failure.').slice(0, 600)
          for (const item of disk.launched) {
            if (item.stage !== 'reportReady') {
              item.status = 'failed'
              item.stage = 'cliExited'
              item.error = reason
              item.completedAt = item.completedAt ?? nowMs
            }
          }
          disk.completedAt = nowMs
          summarize(disk)
          return true
        }
        materializeRemoteFederatedBundle(disk, run.reportDir, matchingDone.body || '', uiLocale, nowMs)
        return true
      })
      return updated
    } catch (err) {
      console.error('probeRemoteFederatedRun bundle materialization failed', run.runId, err)
      return run
    }
  }

  // Case 2: Coordinator worker exited/failed without delivering worker_done -> fail closed as INCOMPLETE (never PASS!).
  const workerExited = Boolean(
    workerState === 'failed' ||
    workerState === 'stopped' ||
    workerState === 'succeeded' ||
    dispatchStatus === 'completed' ||
    dispatchStatus === 'failed' ||
    workerOutcome === 'succeeded' ||
    workerOutcome === 'failed' ||
    workerLiveness === 'exited'
  )
  if (workerExited) {
    const exitReason = matchingEscalation?.body
      ? `Remote federated coordinator escalated: ${matchingEscalation.body.slice(0, 400)}`
      : `Remote federated coordinator exited (${workerState || workerLiveness || 'exited'}) without delivering a review bundle.`
    try {
      const updated = mutateRunMeta(run.reportDir, (disk) => {
        if (disk.completedAt || disk.stopRequestedAt) return false
        for (const ev of latestProgressEvents) {
          applyRemoteProgressToRun(disk, ev, nowMs)
        }
        for (const item of disk.launched) {
          if (item.stage !== 'reportReady') {
            item.status = 'failed'
            item.stage = 'cliExited'
            item.error = exitReason
            item.completedAt = item.completedAt ?? nowMs
          }
        }
        disk.completedAt = nowMs
        summarize(disk)
        return true
      })
      return updated
    } catch (err) {
      console.error('probeRemoteFederatedRun bundle materialization failed', run.runId, err)
      return run
    }
  }

  // Case 3: Still running -> apply live progress notes + coordinator liveState to local run-meta.json.
  if (latestProgressEvents.length > 0 || workerLiveState) {
    try {
      const updated = mutateRunMeta(run.reportDir, (disk) => {
        if (disk.completedAt || disk.stopRequestedAt) return false
        let mutated = false
        for (const ev of latestProgressEvents) {
          if (applyRemoteProgressToRun(disk, ev, nowMs)) mutated = true
        }
        if (workerLiveState) {
          for (const item of disk.launched) {
            if (item.status === 'accepted' && item.stage !== 'reportReady') {
              if (item.liveState !== workerLiveState || item.waitingOnHuman !== workerWaitingOnHuman) {
                item.liveState = workerLiveState
                item.liveUpdatedAt = nowMs
                item.liveCheckedAt = nowMs
                item.waitingOnHuman = workerWaitingOnHuman
                mutated = true
              }
            }
          }
        }
        return mutated
      })
      return updated
    } catch (err) {
      console.error('probeRemoteFederatedRun bundle materialization failed', run.runId, err)
      return run
    }
  }

  return run
}

export async function probeRunLiveStates(
  run: Run | null,
  customExec?: Execute,
  options?: { uiLocale?: SupportedUiLocale | string }
): Promise<Run | null> {
  if (!run) return null
  if (run.executionMode === 'paired-remote-federated' && !run.clientRequestId.startsWith('external-')) {
    const resolvedLocale: SupportedUiLocale = options?.uiLocale ? normalizeUiLocale(options.uiLocale) : 'en'
    return probeRemoteFederatedRun(run, customExec, resolvedLocale)
  }
  const activeItems = run.launched.filter(x => x.status === 'accepted' && x.stage !== 'reportReady')
  const activePlan = isFixPlanConfirmationPendingOrActive(run) ? run.fixPlanConfirmation : null
  const activeFix = !activePlan && run.fixHandoff?.phase === 'fixing' ? run.fixHandoff : null
  if (activeItems.length === 0 && !activeFix && !activePlan) return run
  const cli = resolveOrcaCliBin()
  const runProbeCli = (args: string[]) =>
    customExec
      ? customExec(cli, args, run.workspacePath)
      : execCli(cli, args, { timeout: 1500, maxBuffer: 2 * 1024 * 1024 })
  const enriched = structuredClone(run)
  // L11 + Fable L-4: Only query workspace agent list when an explicit term_* handle needs live terminal state lookup.
  // When probing a reused coordinator terminal in a separate Bot workspace, query coordinatorWorkspaceId as well.
  const hasReviewerTerminalToProbe = enriched.launched.some(
    x => x.status === 'accepted' && x.stage !== 'reportReady' && typeof x.launchRef === 'string' && /^term_/.test(x.launchRef.trim())
  )
  const activeFixIsOrigin = Boolean(
    activeFix && (
      activeFix.fixerRole === 'origin' ||
      (!activeFix.fixerRole && activeFix.owner === 'originalSession')
    )
  )
  const activeFixTermRef = activeFix
    ? (
        activeFix.queue?.find(s => s.phase === 'fixing')?.launchRef ||
        activeFix.launchRef ||
        (activeFixIsOrigin ? enriched.coordinator?.handle : undefined)
      )
    : undefined
  const hasActiveFixTerminalToProbe = typeof activeFixTermRef === 'string' && /^term_/.test(activeFixTermRef.trim())
  const coordinatorUsesSeparateWorkspace = Boolean(
    activeFixIsOrigin &&
    enriched.coordinator?.reusedExisting &&
    enriched.coordinatorWorkspaceId &&
    enriched.coordinatorWorkspaceId !== enriched.workspaceId
  )
  const listInvoke = customExec ?? execute
  const needsTargetWorkspaceList = hasReviewerTerminalToProbe || (hasActiveFixTerminalToProbe && !coordinatorUsesSeparateWorkspace)
  const needsCoordinatorWorkspaceList = hasActiveFixTerminalToProbe && coordinatorUsesSeparateWorkspace
  const [targetDiscoveredAgents, coordDiscoveredAgents] = await Promise.all([
    needsTargetWorkspaceList ? listWorkspaceAgents(enriched, listInvoke) : Promise.resolve([]),
    needsCoordinatorWorkspaceList
      ? listWorkspaceAgents(enriched, listInvoke, {
          workspaceId: enriched.coordinatorWorkspaceId!,
          workspacePath: enriched.coordinatorWorkspacePath || enriched.workspacePath
        })
      : Promise.resolve([])
  ])
  const discoveredAgents = [...coordDiscoveredAgents, ...targetDiscoveredAgents]

  const matchTerminalInDiscovered = (ref: string, agent: AgentId): ListedOrcaAgent | null => {
    const clean = ref.trim()
    return discoveredAgents.find(
      a => a && a.agent === agent && (a.terminalHandle === clean || a.handle === clean || (typeof a.paneKey === 'string' && a.paneKey.includes(clean)))
    ) ?? null
  }

  const probeSession = async (sessionArg: string): Promise<{ state?: LiveAgentState; updatedAt?: number } | null> => {
    try {
      const { stdout } = await runProbeCli(['agent', 'show', sessionArg, '--environment', 'local', '--json'])
      const parsed = JSON.parse(stdout) as {
        ok?: boolean
        result?: {
          state?: string
          updatedAt?: number
          places?: Array<{ state?: string; updatedAt?: number }>
        }
      }
      if (parsed?.ok !== true || !parsed.result) return null
      const place = Array.isArray(parsed.result.places) && parsed.result.places.length > 0 ? parsed.result.places[0] : parsed.result
      const state = normalizeLiveAgentState(place?.state) ?? undefined
      const updatedAt = typeof place?.updatedAt === 'number' && Number.isFinite(place.updatedAt) ? place.updatedAt : undefined
      return { state, updatedAt }
    } catch {
      return null
    }
  }

  const probeOrchestrationWorker = async (dispatchId: string): Promise<{
    state?: LiveAgentState
    waitingOnHuman?: boolean
    released?: boolean
  } | null> => {
    const clean = dispatchId.trim().replace(/^dispatch:/, '')
    if (!/^[a-zA-Z0-9._:-]+$/.test(clean)) return null
    try {
      const { stdout } = await runProbeCli(['orchestration', 'worker-show', '--dispatch', clean, '--environment', 'local', '--json'])
      const parsed = JSON.parse(stdout) as {
        ok?: boolean
        result?: {
          state?: string
          liveness?: string
          terminalState?: string
          waitingOnHuman?: unknown
          observation?: { agentWait?: unknown }
        }
      }
      if (parsed?.ok !== true || !parsed.result) return null
      const r = parsed.result
      const waitingOnHuman = Boolean(
        (typeof r.waitingOnHuman === 'boolean' && r.waitingOnHuman) ||
        (typeof r.waitingOnHuman === 'string' && !/^(no|none|false|unknown)$/i.test(r.waitingOnHuman)) ||
        (r.observation && r.observation.agentWait)
      )
      const released = r.terminalState === 'released'
      let state: LiveAgentState | undefined
      if (waitingOnHuman) state = 'waiting'
      else if (r.state === 'succeeded' || r.state === 'failed' || r.state === 'stopped' || r.liveness === 'exited') state = 'done'
      else if (r.state === 'running' || r.state === 'ready' || r.state === 'starting' || r.liveness === 'live') state = 'working'
      return { state, waitingOnHuman, released }
    } catch {
      return null
    }
  }

  const observedReviewerStates = new Map<ReviewerSlotId, { state: LiveAgentState; updatedAt?: number; checkedAt: number; waitingOnHuman?: boolean; released?: boolean }>()
  const observedPlanStates = new Map<ReviewerSlotId, { state: LiveAgentState; updatedAt: number }>()

  await Promise.all([
    ...(activePlan && Array.isArray(enriched.fixPlanConfirmation?.approvals)
      ? enriched.fixPlanConfirmation.approvals.map(async (appr) => {
          // Only probe confirmers that have not yet produced an approval matching the current attempt.
          if (appr.parsed === true && appr.attempt === activePlan.attempt) return
          let state: LiveAgentState | undefined
          if (typeof appr.dispatchId === 'string' && appr.dispatchId.trim()) {
            const wres = await probeOrchestrationWorker(appr.dispatchId)
            if (wres?.state) state = wres.state
          }
          if (!state) {
            const sessionArg = extractOrcaSessionArg(appr.launchRef)
            if (sessionArg) {
              const sres = await probeSession(sessionArg)
              if (sres?.state) state = sres.state
            }
          }
          if (state) {
            const probeTs = Date.now()
            appr.liveState = state
            appr.liveUpdatedAt = probeTs
            observedPlanStates.set(appr.slotId, { state, updatedAt: probeTs })
          }
        })
      : []),
    ...enriched.launched.map(async (item) => {
      if (item.status !== 'accepted' || item.stage === 'reportReady') return
      const sKey = slotKeyOf(item)
      if (typeof item.dispatchId === 'string' && item.dispatchId.trim()) {
        const wres = await probeOrchestrationWorker(item.dispatchId)
        if (wres) {
          const probeTs = Date.now()
          if (wres.state) {
            if (item.liveState !== wres.state || !item.liveUpdatedAt) {
              item.liveUpdatedAt = probeTs
            }
            item.liveState = wres.state
            item.liveCheckedAt = probeTs
            observedReviewerStates.set(sKey, {
              state: wres.state,
              updatedAt: item.liveUpdatedAt,
              checkedAt: probeTs,
              waitingOnHuman: Boolean(wres.waitingOnHuman),
              released: Boolean(wres.released)
            })
          }
          item.waitingOnHuman = Boolean(wres.waitingOnHuman)
          if (wres.released && !item.sessionCloseStatus) {
            item.sessionCloseStatus = 'alreadyClosed'
            item.sessionClosedAt = item.sessionClosedAt ?? probeTs
          }
          return
        }
      }
      const sessionArg = extractOrcaSessionArg(item.launchRef)
      if (!sessionArg) {
        if (typeof item.launchRef === 'string' && /^term_/.test(item.launchRef.trim())) {
          const termMatch = matchTerminalInDiscovered(item.launchRef, item.agent)
          if (termMatch) {
            const state = normalizeLiveAgentState(termMatch.state)
            const probeTs = Date.now()
            if (state) {
              item.liveState = state
              item.liveCheckedAt = probeTs
              const updatedAt =
                typeof termMatch.updatedAt === 'number' && Number.isFinite(termMatch.updatedAt)
                  ? termMatch.updatedAt
                  : undefined
              if (updatedAt !== undefined) item.liveUpdatedAt = updatedAt
              observedReviewerStates.set(sKey, { state, ...(updatedAt !== undefined ? { updatedAt } : {}), checkedAt: probeTs })
            }
          }
        }
        return
      }
      const res = await probeSession(sessionArg)
      if (res?.state) {
        const probeTs = Date.now()
        item.liveState = res.state
        item.liveCheckedAt = probeTs
        if (res.updatedAt !== undefined) item.liveUpdatedAt = res.updatedAt
        observedReviewerStates.set(sKey, {
          state: res.state,
          ...(res.updatedAt !== undefined ? { updatedAt: res.updatedAt } : {}),
          checkedAt: probeTs
        })
      }
    }),
    (async () => {
      if (!activeFix || !enriched.fixHandoff || enriched.fixHandoff.phase !== 'fixing') return
      const activeStep = enriched.fixHandoff.queue?.find(s => s.phase === 'fixing')
      // M-2: Only fall back to probing coordinator.handle when the original session owns the fix.
      // Under reviewer-delegated fixes (fixerRole === 'reviewer'), the coordinator intentionally idles
      // waiting for worker_done; probing it would trip the 120s idle watchdog falsely.
      const isOriginFix =
        enriched.fixHandoff.fixerRole === 'origin' ||
        (!enriched.fixHandoff.fixerRole && enriched.fixHandoff.owner === 'originalSession')
      const fixDispatchId = activeStep?.dispatchId || enriched.fixHandoff.dispatchId
      const ref =
        activeStep?.launchRef ||
        enriched.fixHandoff.launchRef ||
        (enriched.dispatchMode === 'orchestrated' && isOriginFix ? enriched.coordinator?.handle : undefined)
      let observedState: LiveAgentState | undefined
      let observedUpdatedAt: number | undefined
      if (typeof fixDispatchId === 'string' && fixDispatchId.trim()) {
        const wres = await probeOrchestrationWorker(fixDispatchId)
        if (wres?.state) {
          observedState = wres.state
        }
      }
      if (!observedState) {
        const sessionArg = extractOrcaSessionArg(ref)
        if (!sessionArg) {
          if (typeof ref === 'string' && /^term_/.test(ref.trim())) {
            const termMatch = matchTerminalInDiscovered(ref, activeStep?.agent || enriched.fixHandoff.fixer)
            if (termMatch) {
              observedState = normalizeLiveAgentState(termMatch.state) ?? undefined
              if (typeof termMatch.updatedAt === 'number' && Number.isFinite(termMatch.updatedAt)) {
                observedUpdatedAt = termMatch.updatedAt
              }
            }
          }
        } else {
          const res = await probeSession(sessionArg)
          if (res?.state) {
            observedState = res.state
            observedUpdatedAt = res.updatedAt
          }
        }
      }

      if (observedState) {
        const nowMs = Date.now()
        enriched.fixHandoff.liveState = observedState
        if (observedUpdatedAt !== undefined) enriched.fixHandoff.liveUpdatedAt = observedUpdatedAt
        enriched.fixHandoff.idleCheckedAt = nowMs
        if (activeStep) {
          activeStep.liveState = observedState
          if (observedUpdatedAt !== undefined) activeStep.liveUpdatedAt = observedUpdatedAt
        }

        // Idle watchdog for fixing phase (M3 + R2-M2):
        // - Always stamp idleCheckedAt & liveState so stale idleSince after a blind gap never falsely trips.
        // - If a blind gap exceeded probeFreshMs before seeing 'done' again, reset idleSince instead of halting immediately.
        // - Tag watchdog-induced halts with haltSource='watchdog' so late-arriving fix summaries/decisions can recover cleanly.
        if (!enriched.clientRequestId.startsWith('external-')) {
          const idleGraceMs = resolveFixIdleGraceMs()
          const probeFreshMs = resolveProbeFreshnessMs(idleGraceMs)
          const liveWorkingWindowMs = resolveLiveWorkingWindowMs()
          const persistIntervalMs = Math.min(60_000, Math.max(100, Math.floor(liveWorkingWindowMs / 3)))
          if (observedState === 'done') {
            try {
              const updated = mutateRunMeta(enriched.reportDir, (disk) => {
                if (!disk.fixHandoff || disk.fixHandoff.phase !== 'fixing' || disk.stopRequestedAt) return false
                const dStep = disk.fixHandoff.queue?.find(s => s.phase === 'fixing')
                const checkPath = dStep?.reportPath || disk.fixHandoff.reportPath
                const hasFixFile = Boolean(fs.lstatSync(checkPath, { throwIfNoEntry: false })?.isFile() && fs.lstatSync(checkPath).size > 0)
                const stateDecision = buildDecisionFromCoordinatorState(disk.reportDir, disk.round, disk.coordinator?.agent).decision
                if (hasFixFile || stateDecision || readCoordinatorDecision(disk.reportDir, disk.round)) return false
                const prevCheckedAt = disk.fixHandoff.idleCheckedAt
                const hadUnmonitoredGap = Boolean(
                  disk.fixHandoff.idleSince !== undefined &&
                  (prevCheckedAt === undefined || nowMs - prevCheckedAt > probeFreshMs)
                )
                const idleSince = hadUnmonitoredGap ? nowMs : (disk.fixHandoff.idleSince ?? nowMs)
                disk.fixHandoff.idleSince = idleSince
                disk.fixHandoff.idleCheckedAt = nowMs
                disk.fixHandoff.liveState = 'done'
                if (observedUpdatedAt !== undefined) disk.fixHandoff.liveUpdatedAt = observedUpdatedAt
                if (dStep) {
                  dStep.liveState = 'done'
                  if (observedUpdatedAt !== undefined) dStep.liveUpdatedAt = observedUpdatedAt
                }
                if (nowMs - idleSince >= idleGraceMs) {
                  const reason = 'Coordinator session became idle without writing a fix summary or decision; awaiting human confirmation'
                  disk.fixHandoff.phase = 'halted'
                  disk.fixHandoff.haltSource = 'watchdog'
                  disk.fixHandoff.reason = reason
                  disk.fixHandoff.completedAt = nowMs
                  if (dStep) {
                    dStep.phase = 'halted'
                    dStep.haltSource = 'watchdog'
                    dStep.reason = reason
                    dStep.completedAt = nowMs
                  }
                  disk.completedAt = disk.completedAt ?? nowMs
                  const history = collectCycleFixHistory(disk)
                  if (history.length > 0) disk.fixHistory = history
                }
                return true
              })
              enriched.revision = updated.revision
              enriched.fixHandoff = updated.fixHandoff
              enriched.completedAt = updated.completedAt
              enriched.fixHistory = updated.fixHistory
              enriched.gate = updated.gate
            } catch {
              // Ignore transient lock/IO errors during live probe watchdog persistence
            }
          } else if (observedState === 'working' || observedState === 'waiting') {
            const needsPersist =
              enriched.fixHandoff.idleSince !== undefined ||
              run.fixHandoff?.liveState !== observedState ||
              !run.fixHandoff?.idleCheckedAt ||
              nowMs - run.fixHandoff.idleCheckedAt >= persistIntervalMs
            if (needsPersist) {
              try {
                const updated = mutateRunMeta(enriched.reportDir, (disk) => {
                  if (!disk.fixHandoff || disk.fixHandoff.phase !== 'fixing') return false
                  delete disk.fixHandoff.idleSince
                  disk.fixHandoff.idleCheckedAt = nowMs
                  disk.fixHandoff.liveState = observedState
                  if (observedUpdatedAt !== undefined) disk.fixHandoff.liveUpdatedAt = observedUpdatedAt
                  const dStep = disk.fixHandoff.queue?.find(s => s.phase === 'fixing')
                  if (dStep) {
                    dStep.liveState = observedState
                    if (observedUpdatedAt !== undefined) dStep.liveUpdatedAt = observedUpdatedAt
                  }
                  return true
                })
                enriched.revision = updated.revision
                enriched.fixHandoff = updated.fixHandoff
              } catch {
                // Ignore transient errors
              }
            }
          }
        }
      }
    })()
  ])

  // L-4: Throttled persistence of observed live reviewer states so L9 stall watchdog sees active 'working' reviewers.
  if (!enriched.clientRequestId.startsWith('external-') && observedReviewerStates.size > 0) {
    const nowMs = Date.now()
    const liveWorkingWindowMs = resolveLiveWorkingWindowMs()
    const persistIntervalMs = Math.min(60_000, Math.max(100, Math.floor(liveWorkingWindowMs / 3)))
    let shouldPersistReviewers = false
    for (const [slotKey, obs] of observedReviewerStates.entries()) {
      const prev = run.launched.find(x => slotKeyOf(x) === slotKey)
      if (!prev) continue
      if (
        prev.liveState !== obs.state ||
        !prev.liveCheckedAt ||
        nowMs - prev.liveCheckedAt >= persistIntervalMs
      ) {
        shouldPersistReviewers = true
        break
      }
    }
    if (shouldPersistReviewers) {
      try {
        const updated = mutateRunMeta(enriched.reportDir, (disk) => {
          let mutated = false
          for (const [slotKey, obs] of observedReviewerStates.entries()) {
            const diskItem = disk.launched.find(x => slotKeyOf(x) === slotKey)
            if (!diskItem || diskItem.status !== 'accepted' || diskItem.stage === 'reportReady') continue
            if (
              diskItem.liveState !== obs.state ||
              !diskItem.liveCheckedAt ||
              nowMs - diskItem.liveCheckedAt >= persistIntervalMs
            ) {
              diskItem.liveState = obs.state
              diskItem.liveCheckedAt = obs.checkedAt
              if (obs.updatedAt !== undefined) diskItem.liveUpdatedAt = obs.updatedAt
              if (obs.waitingOnHuman !== undefined) diskItem.waitingOnHuman = obs.waitingOnHuman
              mutated = true
            }
          }
          return mutated
        })
        enriched.revision = updated.revision
      } catch {
        // Ignore transient lock contention during throttled live-state persistence
      }
    }
  }

  if (!enriched.clientRequestId.startsWith('external-') && observedPlanStates.size > 0) {
    try {
      const updated = mutateRunMeta(enriched.reportDir, (disk) => {
        if (!disk.fixPlanConfirmation || !Array.isArray(disk.fixPlanConfirmation.approvals)) return false
        let mutated = false
        for (const [slotId, obs] of observedPlanStates.entries()) {
          const target = disk.fixPlanConfirmation.approvals.find(a => a.slotId === slotId)
          if (!target) continue
          if (target.liveState !== obs.state || !target.liveUpdatedAt || obs.updatedAt - target.liveUpdatedAt >= 15_000) {
            target.liveState = obs.state
            target.liveUpdatedAt = obs.updatedAt
            mutated = true
          }
        }
        return mutated
      })
      enriched.revision = updated.revision
    } catch {
      // Ignore transient lock contention during live-state persistence
    }
  }

  return enriched
}
