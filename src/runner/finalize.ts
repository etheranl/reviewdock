import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { baseAgentOf, DEFAULT_AGENT_ORDER, isExtraSlotId, slotKeyOf } from '../config'
import { tryAcquireExclusiveLock } from '../lock'
import type {
  AgentId,
  CrFindingsLedger,
  CrFixHandoffState,
  CrFixStep,
  CrStopReviewResult,
  CrUserSignOff,
  FixerRole,
  LedgerFindingEntry,
  LiveAgentState,
  NativeSessionCleanStatus,
  ReviewerSlotId,
  SessionCloseStatus,
  StopCoordinatorDelivery,
  SupportedUiLocale,
  UserFindingDecisionAction
} from '../protocol'
import { reviewDocStrings } from '../review-i18n'
import { readCoordinatorState } from './coordinator-state'
import {
  collectUnparsedReportSlots,
  evaluateGate,
  isArchitectureCrossReviewAwaitingNextRound,
  isFixPlanConfirmationRequired,
  isIntraRoundArchCrossReviewEnabled,
  isLeadConfirmationEnabled,
  isRunActive,
  orchestratedWaitStale,
  resolveEffectiveFixPlan,
  resolveFixPlanConfirmers,
  summarize
} from './gate'
import {
  applyUserFindingDecision,
  buildOrReconcileFindingsLedger,
  collectRunLedgerInputs,
  readFindingsLedger,
  syncRunFindingsLedger,
  writeFindingsLedger
} from './ledger'
import {
  cleanupNativeClientSessionForItem,
  extractOrcaSessionUuid,
  isItemEligibleForNativeSessionCleanup,
  MAX_NATIVE_CLEAN_ATTEMPTS,
  type NativeSessionCleanupOutcome
} from './native-session-cleanup'
import { captureIncrementalFixPatch } from './patch'
import { isPairedRemoteHostId } from './remote-host'
import {
  assertReportDirInsideRoot,
  execute,
  FINALIZE_LOCK_TTL_MS,
  readJson,
  readStopRequested,
  REPORT_LANGUAGE_NAMES,
  resolveActiveRunStartedAt,
  resolveOrcaCliBin,
  writeExternalRunSidecar,
  writeStopRequested
} from './paths'
import { isReportActivelyBeingWritten, recomputeRunDedupedFindings } from './report-parse'
import {
  reconcileExternalRunState,
  reconcileRunStatus,
  refreshDispatchEvidenceFromDisk,
  resolveOrchestrationTarget
} from './reconcile'
import { collectCycleFixHistory, mutateRunMeta } from './run-store'
import {
  computeSummaryFingerprint,
  countClosedSessions,
  isPrimaryResultSession,
  latestEvidenceTimestamp,
  writeRunSummaryArtifacts
} from './summary'
import type { AgentResult, Execute, Run } from './types'

const DEFAULT_WORKER_RELEASE_SETTLE_GRACE_MS = 45_000
const DEFAULT_WORKER_RELEASE_RETRY_BACKOFF_MS = 2_500
const MAX_WORKER_RELEASE_ATTEMPTS = 20

export function buildStopReviewPrompt(item: AgentResult, run: Run, uiLocale: SupportedUiLocale = 'en'): string {
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const str = reviewDocStrings(uiLocale)
  return [
    str.stopReviewHeading(round, run.maxRounds),
    ...str.stopReviewBody(reportLang, round, item.reportPath)
  ].join('\n\n')
}

export function buildStopSingleLinePrompt(item: AgentResult, run: Run, uiLocale: SupportedUiLocale = 'en'): string {
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const maxRounds = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : 3
  return reviewDocStrings(uiLocale).stopSingleLine(round, maxRounds, item.reportPath)
}

function buildStopFixPrompt(fix: CrFixHandoffState, run: Run, uiLocale: SupportedUiLocale = 'en'): string {
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  const str = reviewDocStrings(uiLocale)
  return [
    str.stopFixHeading(run.round, run.maxRounds),
    ...str.stopFixBody(reportLang, fix.reportPath)
  ].join('\n\n')
}

type CloseOutcome = { status: SessionCloseStatus | 'pending'; error?: string }

type ListedOrchestrationWorker = {
  dispatchId?: string
  id?: string
  taskId?: string
  state?: string
  liveness?: string
  agent?: string
  slotId?: string
  specFile?: string
  specPath?: string
  taskTitle?: string
  title?: string
  prompt?: string
  terminal?: string
  handle?: string
  assigneeHandle?: string
  orcaSessionId?: string
  terminalState?: string
}

const SAFE_ORCA_ID_RE = /^[a-zA-Z0-9._:-]+$/
const MAX_WORKER_LIST_PAGES = 5

function normalizeDispatchId(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().replace(/^dispatch:/, '')
  if (!clean || !SAFE_ORCA_ID_RE.test(clean)) return null
  return clean
}

function inferAgentIdFromWorkerField(raw: string | undefined): AgentId | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const lower = raw.trim().toLowerCase()
  const base = lower.split('/')[0]?.trim() || lower
  if (DEFAULT_AGENT_ORDER.includes(base as AgentId)) return base as AgentId
  for (const id of DEFAULT_AGENT_ORDER) {
    if (lower === id || lower.startsWith(`${id}/`) || lower.startsWith(`${id}:`)) return id
  }
  return undefined
}

function isCoordinatorSelfWorker(worker: ListedOrchestrationWorker, run: Run): boolean {
  const coordHandle = run.coordinator?.handle?.trim()
  if (!coordHandle) return false
  const coordUuid = extractOrcaSessionUuid(coordHandle)
  const candidates = [worker.terminal, worker.handle, worker.assigneeHandle, worker.orcaSessionId]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map(v => v.trim())
  for (const cand of candidates) {
    if (cand === coordHandle) return true
    if (coordHandle === `orca_session_id:${cand}` || `orca_session_id:${coordHandle}` === cand) return true
    if (coordUuid) {
      const candUuid = extractOrcaSessionUuid(cand)
      if (candUuid && candUuid === coordUuid) return true
    }
  }
  return false
}

async function runWorkerReleaseOnce(
  cli: string,
  cleanDispatch: string,
  cwd: string,
  invoke: Execute
): Promise<CloseOutcome> {
  try {
    const { stdout, stderr } = await invoke(
      cli,
      ['orchestration', 'worker-release', '--environment', 'local', '--dispatch', cleanDispatch, '--json'],
      cwd
    )
    return classifyWorkerReleaseText((stdout || stderr || '').trim())
  } catch (err) {
    const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).slice(0, 300)
    if (/already_released|already closed|not found/i.test(msg)) return { status: 'alreadyClosed' }
    if (isWorkerNotYetSettledMessage(msg)) return { status: 'pending', error: msg }
    return { status: 'failed', error: msg }
  }
}

async function runWorkerStopOnce(
  cli: string,
  cleanDispatch: string,
  cwd: string,
  invoke: Execute
): Promise<{ stopped: boolean; error?: string }> {
  try {
    const { stdout, stderr } = await invoke(
      cli,
      ['orchestration', 'worker-stop', '--environment', 'local', '--dispatch', cleanDispatch, '--json'],
      cwd
    )
    const text = (stdout || stderr || '').trim()
    let ok = true
    let errMsg = ''
    try {
      const parsed = JSON.parse(text) as { ok?: boolean; error?: string | { code?: string; message?: string } }
      if (parsed && typeof parsed.ok === 'boolean') {
        ok = parsed.ok
        if (!ok) {
          errMsg = typeof parsed.error === 'string'
            ? parsed.error
            : `${parsed.error?.code || ''} ${parsed.error?.message || ''}`.trim()
        }
      }
    } catch {
      // Non-JSON exit 0 counts as stopped
    }
    if (!ok && /already_stopped|already_released|already\s+exited|not_found|not\s+found/i.test(errMsg)) {
      return { stopped: true }
    }
    return ok ? { stopped: true } : { stopped: false, error: errMsg.slice(0, 300) }
  } catch (err) {
    const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).slice(0, 300)
    if (/already_stopped|already_released|already\s+exited|not_found|not\s+found/i.test(msg)) {
      return { stopped: true }
    }
    return { stopped: false, error: msg }
  }
}

async function listRunOrchestrationWorkers(
  cli: string,
  orchestrationRunId: string,
  cwd: string,
  invoke: Execute
): Promise<ListedOrchestrationWorker[]> {
  const all: ListedOrchestrationWorker[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < MAX_WORKER_LIST_PAGES; page++) {
    const args = ['orchestration', 'worker-list', '--environment', 'local', '--run', orchestrationRunId, '--json']
    if (cursor) args.push('--cursor', cursor)
    let stdout = ''
    let stderr = ''
    try {
      ;({ stdout, stderr } = await invoke(cli, args, cwd))
    } catch {
      break
    }
    let parsed: {
      ok?: boolean
      workers?: ListedOrchestrationWorker[]
      nextCursor?: string
      result?: {
        workers?: ListedOrchestrationWorker[]
        items?: ListedOrchestrationWorker[]
        nextCursor?: string
      }
    } | null = null
    try {
      parsed = JSON.parse((stdout || stderr || '').trim())
    } catch {
      break
    }
    if (!parsed || parsed.ok === false) break
    const rows = Array.isArray(parsed.result?.workers)
      ? parsed.result.workers
      : Array.isArray(parsed.result?.items)
        ? parsed.result.items
        : Array.isArray(parsed.workers)
          ? parsed.workers
          : []
    for (const row of rows) {
      if (row && typeof row === 'object') all.push(row)
    }
    const nextCursor = typeof parsed.result?.nextCursor === 'string'
      ? parsed.result.nextCursor.trim()
      : (typeof parsed.nextCursor === 'string' ? parsed.nextCursor.trim() : '')
    if (!nextCursor || seenCursors.has(nextCursor)) break
    seenCursors.add(nextCursor)
    cursor = nextCursor
  }
  return all
}

function applyCloseOutcomeToEntry(
  entry: {
    sessionCloseStatus?: SessionCloseStatus
    sessionClosedAt?: number
    sessionCloseError?: string
    sessionCloseDeferredAt?: number
    sessionCloseLastAttemptAt?: number
    sessionCloseAttempts?: number
  },
  res: CloseOutcome,
  now: number
): boolean {
  if (res.status === 'pending') {
    entry.sessionCloseDeferredAt = entry.sessionCloseDeferredAt ?? now
    entry.sessionCloseLastAttemptAt = now
    entry.sessionCloseAttempts = (entry.sessionCloseAttempts ?? 0) + 1
    if (res.error) entry.sessionCloseError = res.error
    return false
  }
  entry.sessionCloseStatus = res.status
  entry.sessionClosedAt = now
  if (res.status === 'closed' || res.status === 'alreadyClosed') {
    delete entry.sessionCloseError
    delete entry.sessionCloseDeferredAt
    delete entry.sessionCloseLastAttemptAt
    delete entry.sessionCloseAttempts
    return true
  }
  if (res.error) entry.sessionCloseError = res.error
  return false
}

function applyNativeCleanOutcomeToEntry(
  entry: {
    nativeSessionCleanStatus?: NativeSessionCleanStatus
    nativeSessionCleanedAt?: number
    nativeSessionCleanAttempts?: number
    nativeSessionIds?: string[]
    nativeSessionCleanError?: string
  },
  outcome: NativeSessionCleanupOutcome
): void {
  // L7: Seal `nativeSessionCleanedAt` only on terminal outcomes (`deleted`, `archived`, `skipped`)
  // or once `MAX_NATIVE_CLEAN_ATTEMPTS` is reached, allowing bounded retries for transient `failed` / `notFound`.
  const nextAttempts = (entry.nativeSessionCleanAttempts ?? 0) + 1
  entry.nativeSessionCleanAttempts = nextAttempts
  entry.nativeSessionCleanStatus = outcome.status
  const isTerminal =
    outcome.status === 'deleted' ||
    outcome.status === 'archived' ||
    outcome.status === 'skipped' ||
    nextAttempts >= MAX_NATIVE_CLEAN_ATTEMPTS
  if (isTerminal) {
    entry.nativeSessionCleanedAt = outcome.cleanedAt
  } else {
    delete entry.nativeSessionCleanedAt
  }
  if (Array.isArray(outcome.sessionIds) && outcome.sessionIds.length > 0) {
    entry.nativeSessionIds = [...outcome.sessionIds]
  }
  if (outcome.error) {
    entry.nativeSessionCleanError = outcome.error
  } else {
    delete entry.nativeSessionCleanError
  }
}

export async function stopActiveReview(options: {
  run: Run
  uiLocale?: SupportedUiLocale
  execute?: Execute
}): Promise<CrStopReviewResult> {
  const uiLocale: SupportedUiLocale = options.uiLocale ?? 'en'
  const invoke = options.execute ?? execute
  const targetRun = structuredClone(options.run)
  const reportDir = assertReportDirInsideRoot(targetRun.reportDir)
  const requestedAt = Date.now()
  const cli = resolveOrcaCliBin()
  const metaPath = path.join(reportDir, 'run-meta.json')
  const isManagedRun = fs.lstatSync(metaPath, { throwIfNoEntry: false })?.isFile() && !targetRun.clientRequestId.startsWith('external-')

  if (targetRun.executionMode === 'paired-remote-federated' || isPairedRemoteHostId(targetRun.hostId)) {
    const cleanCoordDispatch = normalizeDispatchId(targetRun.coordinatorDispatchId || targetRun.coordinator?.handle)
    const abortedSlots: ReviewerSlotId[] = targetRun.launched
      .filter(item => item.status === 'pending' || item.status === 'unknown' || (item.status === 'accepted' && item.stage !== 'reportReady'))
      .map(item => slotKeyOf(item))
    const errors: string[] = []
    let stoppedCoord = false
    if (cleanCoordDispatch) {
      const stopRes = await runWorkerStopOnce(cli, cleanCoordDispatch, reportDir, invoke)
      if (stopRes.stopped) stoppedCoord = true
      else if (stopRes.error) errors.push(stopRes.error)
      await runWorkerReleaseOnce(cli, cleanCoordDispatch, reportDir, invoke).catch(() => undefined)
    }
    const coordDelivery: StopCoordinatorDelivery = stoppedCoord ? 'delivered' : 'checkpointOnly'
    writeStopRequested(reportDir, {
      requestedAt,
      notifiedAgents: [],
      abortedAgents: abortedSlots,
      reason: 'user',
      coordinatorDelivery: coordDelivery,
      ...(errors.length > 0 ? { coordinatorError: errors.join('; ').slice(0, 500) } : {})
    })
    const applyRemoteStop = (disk: Run): boolean => {
      disk.stopRequestedAt = requestedAt
      disk.stopReason = 'user'
      disk.stopCoordinatorDelivery = coordDelivery
      if (errors.length > 0) disk.stopCoordinatorError = errors.join('; ').slice(0, 500)
      disk.stopNotifiedAgents = []
      for (const item of disk.launched) {
        if (item.stage !== 'reportReady') {
          item.status = 'cancelled'
          item.completedAt = item.completedAt ?? requestedAt
        }
      }
      if (disk.fixHandoff && (disk.fixHandoff.phase === 'fixing' || disk.fixHandoff.phase === 'fixApplied')) {
        disk.fixHandoff.phase = 'stopped'
        disk.fixHandoff.completedAt = disk.fixHandoff.completedAt ?? requestedAt
      }
      if (disk.architectureCrossReview && disk.architectureCrossReview.phase !== 'completed' && disk.architectureCrossReview.phase !== 'converged') {
        disk.architectureCrossReview.phase = 'stopped'
        disk.architectureCrossReview.updatedAt = requestedAt
      }
      disk.completedAt = disk.completedAt ?? requestedAt
      summarize(disk)
      return true
    }
    const updatedRun = isManagedRun
      ? mutateRunMeta(reportDir, applyRemoteStop)
      : (() => { applyRemoteStop(targetRun); return targetRun })()
    return {
      ok: true,
      run: updatedRun,
      notified: [],
      aborted: abortedSlots,
      coordinatorDelivery: coordDelivery,
      ...(errors.length > 0 ? { coordinatorError: errors.join('; ').slice(0, 500) } : {})
    }
  }

  // 1. Refresh latest dispatch evidence from disk (`coordinator-state.json`, `orchestration-run.json`,
  //    `dispatch-*.out`, and missing dispatch metadata in `run-meta.json`) before stopping so freshly
  //    spawned workers' dispatchIds / orchestrationRunId are never missed when Stop is clicked early.
  const refreshedDisk = refreshDispatchEvidenceFromDisk(targetRun, reportDir)
  let orchestrationRunId = targetRun.coordinator?.orchestrationRunId || refreshedDisk.orchestrationRunId
  if (isManagedRun) {
    try {
      const diskMeta = readJson(metaPath) as Run
      if (diskMeta && diskMeta.runId === targetRun.runId) {
        if (!orchestrationRunId && diskMeta.coordinator?.orchestrationRunId) {
          orchestrationRunId = diskMeta.coordinator.orchestrationRunId
        }
        if (targetRun.coordinator && !targetRun.coordinator.orchestrationRunId && diskMeta.coordinator?.orchestrationRunId) {
          targetRun.coordinator.orchestrationRunId = diskMeta.coordinator.orchestrationRunId
        }
        if (targetRun.coordinator && !targetRun.coordinator.handle && diskMeta.coordinator?.handle) {
          targetRun.coordinator.handle = diskMeta.coordinator.handle
        }
        for (const item of targetRun.launched) {
          const sKey = slotKeyOf(item)
          const dItem = diskMeta.launched?.find(x => slotKeyOf(x) === sKey)
          if (!dItem) continue
          if (!item.dispatchId && dItem.dispatchId) item.dispatchId = dItem.dispatchId
          if (!item.taskId && dItem.taskId) item.taskId = dItem.taskId
          if (!item.launchRef && dItem.launchRef) item.launchRef = dItem.launchRef
          if (!item.workerMode && dItem.workerMode) {
            item.workerMode = dItem.workerMode
            item.launchSurface = dItem.launchSurface ?? (dItem.workerMode === 'structured' ? 'chat' : 'terminal')
          }
        }
      }
    } catch {
      // Ignore unreadable run-meta.json snapshot
    }
  }

  const activeItems = targetRun.launched.filter(
    item => item.status === 'pending' || item.status === 'unknown' || (item.status === 'accepted' && item.stage !== 'reportReady')
  )
  const sharedChat = targetRun.coordinator?.strategy === 'focused-chat'
  const awaitingDispatch = !targetRun.dispatchSettled && !targetRun.dispatchMode
  if (!readStopRequested(reportDir)) {
    writeStopRequested(reportDir, requestedAt, targetRun.stopNotifiedAgents || [], [], { reason: 'user' })
  }

  const notified: ReviewerSlotId[] = []
  const aborted: ReviewerSlotId[] = []
  const failed: { agent: AgentId; slotId?: ReviewerSlotId; reason: string }[] = []
  const deferredToCoordinator: ReviewerSlotId[] = []
  const deferredFixersToCoordinator: ReviewerSlotId[] = []
  const dispatchCleanupState = new Map<string, { stopped: boolean; release?: CloseOutcome }>()
  const itemReleaseOutcomes = new Map<ReviewerSlotId, CloseOutcome>()
  const fixStepReleaseOutcomes = new Map<ReviewerSlotId, CloseOutcome>()
  const pushFailed = (slot: ReviewerSlotId, reason: string) => {
    const base = baseAgentOf(slot)
    if (!failed.some(f => (f.slotId ?? f.agent) === slot)) {
      failed.push({ agent: base, ...(isExtraSlotId(slot) ? { slotId: slot } : {}), reason })
    }
  }
  const resolvedCoordinatorTarget =
    targetRun.dispatchMode === 'orchestrated' && targetRun.coordinator?.handle
      ? resolveOrchestrationTarget({ launchRef: targetRun.coordinator.handle })
      : null

  const stopAndReleaseDispatch = async (
    cleanDispatch: string,
    opts?: { skipStopIfAlreadyExited?: boolean }
  ): Promise<{ stopped: boolean; release?: CloseOutcome }> => {
    const existing = dispatchCleanupState.get(cleanDispatch)
    if (existing?.stopped && (existing.release?.status === 'closed' || existing.release?.status === 'alreadyClosed')) {
      return existing
    }
    let stopped = existing?.stopped ?? false
    if (!stopped && !opts?.skipStopIfAlreadyExited) {
      const stopRes = await runWorkerStopOnce(cli, cleanDispatch, targetRun.workspacePath, invoke)
      stopped = stopRes.stopped
    } else if (opts?.skipStopIfAlreadyExited) {
      stopped = true
    }
    if (!stopped) {
      dispatchCleanupState.set(cleanDispatch, { stopped: false })
      return { stopped: false }
    }
    const release = await runWorkerReleaseOnce(cli, cleanDispatch, targetRun.workspacePath, invoke)
    const state = { stopped: true, release }
    dispatchCleanupState.set(cleanDispatch, state)
    return state
  }

  await Promise.all(
    activeItems.map(async (item) => {
      const sKey = slotKeyOf(item)
      // 共用聊天中已派发的子评审直接 worker-stop + worker-release；尚未回传 dispatchId 的归入主控停止通知队列（M9）。
      if (sharedChat && !item.dispatchId) {
        if (resolvedCoordinatorTarget) deferredToCoordinator.push(sKey)
        return
      }
      if (awaitingDispatch && !item.dispatchId) return
      const cleanDispatch = normalizeDispatchId(item.dispatchId)
      if (cleanDispatch) {
        const res = await stopAndReleaseDispatch(cleanDispatch)
        if (res.stopped) {
          if (!aborted.includes(sKey)) aborted.push(sKey)
          if (res.release) itemReleaseOutcomes.set(sKey, res.release)
          return
        }
      }

      // L11: Stop only explicitly bound handles (dispatchId / launchRef / coordinator.handle) — never guess sessions by title.
      const resolved = resolveOrchestrationTarget(item)
      if (!resolved) {
        if (resolvedCoordinatorTarget) {
          deferredToCoordinator.push(sKey)
          return
        }
        pushFailed(sKey, 'No active Orca session handle found for this reviewer')
        return
      }

      const promptFile = path.join(reportDir, `stop-prompt-${sKey}-${requestedAt}-${randomUUID().slice(0, 8)}.md`)
      fs.writeFileSync(promptFile, buildStopReviewPrompt(item, targetRun, uiLocale), { flag: 'wx', mode: 0o600 })
      const subject = `[ReviewDock] Stop Round ${targetRun.round} & list current defects`
      const sendArgs = [
        'orchestration', 'send',
        '--environment', 'local',
        '--to', resolved.target,
        '--from', 'reviewdock',
        '--type', 'handoff',
        '--subject', subject,
        '--body-file', promptFile,
        '--json'
      ]

      let delivered = false
      let lastReason = ''
      try {
        const { stdout, stderr } = await invoke(cli, sendArgs, targetRun.workspacePath)
        let ok = true
        try {
          const parsed = JSON.parse(stdout || stderr) as { ok?: boolean; error?: { message?: string } }
          if (parsed && typeof parsed.ok === 'boolean') {
            ok = parsed.ok
            if (!ok) lastReason = parsed.error?.message || 'Orchestration send rejected'
          }
        } catch {
          // Non-JSON exit 0 is treated as delivered
        }
        delivered = ok
      } catch (err) {
        lastReason = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).slice(0, 300)
      }

      if (!delivered && resolved.isTerminal) {
        try {
          const termArgs = [
            'terminal', 'send',
            '--environment', 'local',
            '--terminal', resolved.target,
            '--text', buildStopSingleLinePrompt(item, targetRun, uiLocale),
            '--enter',
            '--interrupt',
            '--json'
          ]
          const { stdout, stderr } = await invoke(cli, termArgs, targetRun.workspacePath)
          let ok = true
          try {
            const parsed = JSON.parse(stdout || stderr) as { ok?: boolean; error?: { message?: string } }
            if (parsed && typeof parsed.ok === 'boolean') {
              ok = parsed.ok
              if (!ok) lastReason = parsed.error?.message || 'Terminal send rejected'
            }
          } catch {
            // Non-JSON exit 0 is treated as delivered
          }
          delivered = ok
        } catch (err) {
          lastReason = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).slice(0, 300)
        }
      }

      if (delivered) notified.push(sKey)
      else pushFailed(sKey, lastReason || 'Failed to deliver stop directive')
    })
  )

  const coordForCross = readCoordinatorState(reportDir)
  const hadActiveArchCross = Boolean(
    (targetRun.architectureCrossReview &&
      (targetRun.architectureCrossReview.phase === 'awaitingCrossReview' ||
        targetRun.architectureCrossReview.phase === 'crossReviewing')) ||
    coordForCross?.phase === 'cross-reviewing' ||
    (Array.isArray(coordForCross?.crossReviewDispatches) && coordForCross.crossReviewDispatches.length > 0)
  )
  if (hadActiveArchCross) {
    const crossDispatches: Array<{ slot: ReviewerSlotId; dispatchId: string }> = []
    const seenCrossIds = new Set<string>()
    for (const item of targetRun.launched) {
      const sKey = slotKeyOf(item)
      const cId = normalizeDispatchId(item.crossReviewDispatchId)
      if (cId && !seenCrossIds.has(cId)) {
        seenCrossIds.add(cId)
        crossDispatches.push({ slot: sKey, dispatchId: cId })
      }
    }
    for (const entry of coordForCross?.crossReviewDispatches ?? []) {
      const sKey = slotKeyOf(entry)
      const cId = normalizeDispatchId(entry.dispatchId)
      if (cId && !seenCrossIds.has(cId)) {
        seenCrossIds.add(cId)
        crossDispatches.push({ slot: sKey, dispatchId: cId })
      }
    }
    for (const cd of crossDispatches) {
      const res = await stopAndReleaseDispatch(cd.dispatchId)
      if (res.stopped && !aborted.includes(cd.slot)) {
        aborted.push(cd.slot)
      }
    }
  }

  const hadActiveLead = Boolean(
    targetRun.leadConfirmation &&
    (targetRun.leadConfirmation.phase === 'confirming' || targetRun.leadConfirmation.phase === 'pending')
  )
  let leadReleaseOutcome: CloseOutcome | undefined
  if (hadActiveLead && targetRun.leadConfirmation) {
    const lc = targetRun.leadConfirmation
    const leadSlot = lc.slotId
    const leadDispatch = normalizeDispatchId(lc.dispatchId)
    if (leadDispatch) {
      const res = await stopAndReleaseDispatch(leadDispatch)
      if (res.stopped) {
        if (!aborted.includes(leadSlot)) aborted.push(leadSlot)
        if (res.release) leadReleaseOutcome = res.release
      }
    } else if (lc.launchRef) {
      const resolvedLead = resolveOrchestrationTarget({ launchRef: lc.launchRef })
      if (!resolvedLead && resolvedCoordinatorTarget && !deferredToCoordinator.includes(leadSlot)) {
        deferredToCoordinator.push(leadSlot)
      }
    }
  }

  const hadActivePlanConfirm = Boolean(
    targetRun.fixPlanConfirmation &&
    (targetRun.fixPlanConfirmation.phase === 'pending' ||
      targetRun.fixPlanConfirmation.phase === 'confirming' ||
      targetRun.fixPlanConfirmation.phase === 'revising')
  )
  const planReleaseOutcomes = new Map<ReviewerSlotId, CloseOutcome>()
  if (hadActivePlanConfirm && targetRun.fixPlanConfirmation) {
    for (const appr of targetRun.fixPlanConfirmation.approvals ?? []) {
      const pSlot = appr.slotId
      const pDispatch = normalizeDispatchId(appr.dispatchId)
      if (pDispatch) {
        const res = await stopAndReleaseDispatch(pDispatch)
        if (res.stopped) {
          if (!aborted.includes(pSlot)) aborted.push(pSlot)
          if (res.release) planReleaseOutcomes.set(pSlot, res.release)
        }
      } else if (appr.launchRef) {
        const resolvedPlan = resolveOrchestrationTarget({ launchRef: appr.launchRef })
        if (!resolvedPlan && resolvedCoordinatorTarget && !deferredToCoordinator.includes(pSlot)) {
          deferredToCoordinator.push(pSlot)
        }
      }
    }
  }

  const hadActiveFix = Boolean(
    targetRun.fixHandoff &&
    (targetRun.fixHandoff.phase === 'fixing' || targetRun.fixHandoff.phase === 'fixApplied' || targetRun.fixHandoff.phase === 'reReviewTriggered')
  )
  if (hadActiveFix && targetRun.fixHandoff) {
    const fix = targetRun.fixHandoff
    const activeFixSteps: Array<{ agent: AgentId; slotId?: ReviewerSlotId; role?: FixerRole; reportPath: string; dispatchId?: string; launchRef?: string }> =
      Array.isArray(fix.queue) && fix.queue.length > 0
        ? (() => {
            const fixingSteps = fix.queue.filter(s => s.phase === 'fixing')
            if (fixingSteps.length > 0) return fixingSteps
            const firstQueued = fix.queue.find(s => s.phase === 'queued')
            return firstQueued ? [firstQueued] : []
          })()
        : [{ agent: fix.fixer, ...(fix.fixerSlotId ? { slotId: fix.fixerSlotId } : {}), role: fix.fixerRole, reportPath: fix.reportPath, dispatchId: fix.dispatchId, launchRef: fix.launchRef }]

    for (const step of activeFixSteps) {
      const stepKey = slotKeyOf(step)
      // L4: When the fix step belongs to the original conversation (`role === 'origin'`), NEVER look up
      // `targetRun.launched.find(agent)` — doing so collides with same-agent reviewer workers (e.g. codex chat + codex reviewer).
      const isOriginFixStep =
        step.role === 'origin' ||
        (!step.role && (fix.fixerRole === 'origin' || fix.owner === 'originalSession' || targetRun.fixPlan?.executor === 'origin'))
      if (isOriginFixStep) {
        if (resolvedCoordinatorTarget) {
          deferredFixersToCoordinator.push(stepKey)
          continue
        }
      }
      const launchedMatch = isOriginFixStep ? undefined : targetRun.launched.find(x => slotKeyOf(x) === stepKey)
      const fixRootSlot = fix.fixerSlotId ?? fix.fixer
      const effDispatchId =
        step.dispatchId ||
        (fixRootSlot === stepKey ? fix.dispatchId : undefined) ||
        launchedMatch?.dispatchId
      const effLaunchRef =
        step.launchRef ||
        (fixRootSlot === stepKey ? fix.launchRef : undefined) ||
        launchedMatch?.launchRef

      if (sharedChat && !effDispatchId) {
        if (resolvedCoordinatorTarget) deferredFixersToCoordinator.push(stepKey)
        continue
      }
      let stoppedViaWorkerStop = false
      const cleanDispatch = targetRun.dispatchMode === 'orchestrated' ? normalizeDispatchId(effDispatchId) : null
      if (cleanDispatch) {
        if (aborted.includes(stepKey) && dispatchCleanupState.get(cleanDispatch)?.stopped) {
          stoppedViaWorkerStop = true
          const existingRelease = dispatchCleanupState.get(cleanDispatch)?.release
          if (existingRelease) fixStepReleaseOutcomes.set(stepKey, existingRelease)
        } else {
          const res = await stopAndReleaseDispatch(cleanDispatch)
          if (res.stopped) {
            if (!aborted.includes(stepKey)) aborted.push(stepKey)
            if (res.release) fixStepReleaseOutcomes.set(stepKey, res.release)
            stoppedViaWorkerStop = true
          }
        }
      }

      if (stoppedViaWorkerStop) continue

      const resolvedFix = resolveOrchestrationTarget({ dispatchId: effDispatchId, launchRef: effLaunchRef })
      if (!resolvedFix) {
        if (resolvedCoordinatorTarget) {
          deferredFixersToCoordinator.push(stepKey)
        } else {
          pushFailed(stepKey, 'No active Orca session handle found for this fixer')
        }
        continue
      }

      const stepFixState: CrFixHandoffState = { ...fix, fixer: step.agent, ...(step.slotId ? { fixerSlotId: step.slotId } : {}), reportPath: step.reportPath }
      const fixPromptFile = path.join(reportDir, `stop-fix-${stepKey}-${requestedAt}-${randomUUID().slice(0, 8)}.md`)
      fs.writeFileSync(fixPromptFile, buildStopFixPrompt(stepFixState, targetRun, uiLocale), { flag: 'wx', mode: 0o600 })
      const sendArgs = [
        'orchestration', 'send',
        '--environment', 'local',
        '--to', resolvedFix.target,
        '--from', 'reviewdock',
        '--type', 'handoff',
        '--subject', `[ReviewDock] Stop Round ${targetRun.round} fix handoff`,
        '--body-file', fixPromptFile,
        '--json'
      ]
      let delivered = false
      let lastReason = ''
      try {
        const { stdout, stderr } = await invoke(cli, sendArgs, targetRun.workspacePath)
        let ok = true
        try {
          const parsed = JSON.parse(stdout || stderr) as { ok?: boolean; error?: { message?: string } }
          if (parsed && typeof parsed.ok === 'boolean') {
            ok = parsed.ok
            if (!ok) lastReason = parsed.error?.message || 'Orchestration send rejected'
          }
        } catch { /* exit 0 */ }
        delivered = ok
      } catch (err) {
        lastReason = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).slice(0, 300)
      }
      if (!delivered && resolvedFix.isTerminal) {
        try {
          const termArgs = [
            'terminal', 'send',
            '--environment', 'local',
            '--terminal', resolvedFix.target,
            '--text', `[ReviewDock] Stop fixing now and summarize current status to ${step.reportPath}`,
            '--enter',
            '--interrupt',
            '--json'
          ]
          const { stdout, stderr } = await invoke(cli, termArgs, targetRun.workspacePath)
          let ok = true
          try {
            const parsed = JSON.parse(stdout || stderr) as { ok?: boolean; error?: { message?: string } }
            if (parsed && typeof parsed.ok === 'boolean') ok = parsed.ok
          } catch { /* exit 0 */ }
          delivered = ok
        } catch (err) {
          lastReason = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).slice(0, 300)
        }
      }
      if (delivered) {
        if (!notified.includes(stepKey)) notified.push(stepKey)
      } else {
        pushFailed(stepKey, lastReason || 'Failed to deliver stop directive to fixer')
      }
    }
  }

  // 3. Run-level sweep via `orca orchestration worker-list --run <orchestrationRunId>` to catch
  //    straggler sub-workers whose `dispatch-<slotId>.out` was not yet reconciled into run-meta.json,
  //    or already-exited workers still sitting in `reclaimable` / `active` state.
  if (orchestrationRunId && SAFE_ORCA_ID_RE.test(orchestrationRunId)) {
    refreshDispatchEvidenceFromDisk(targetRun, reportDir)
    const runWorkers = await listRunOrchestrationWorkers(cli, orchestrationRunId, targetRun.workspacePath, invoke)
    const matchedSweepSlots = new Set<ReviewerSlotId>()
    const resolveWorkerSlotMatch = (worker: ListedOrchestrationWorker, cleanDispatch: string): AgentResult | undefined => {
      const byDispatch = targetRun.launched.find(x => normalizeDispatchId(x.dispatchId) === cleanDispatch)
      if (byDispatch) return byDispatch

      const cleanTaskId = typeof worker.taskId === 'string' ? worker.taskId.trim() : ''
      if (cleanTaskId) {
        const byTask = targetRun.launched.find(x => x.taskId && x.taskId.trim() === cleanTaskId)
        if (byTask) return byTask
      }

      const handleCandidates = [worker.terminal, worker.handle, worker.assigneeHandle, worker.orcaSessionId]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map(v => v.trim())
      if (handleCandidates.length > 0) {
        const byHandle = targetRun.launched.find(
          x => x.launchRef && handleCandidates.includes(x.launchRef.trim())
        )
        if (byHandle) return byHandle
      }

      const explicitSlotCandidates: ReviewerSlotId[] = []
      if (typeof worker.slotId === 'string' && worker.slotId.trim()) {
        explicitSlotCandidates.push(worker.slotId.trim().toLowerCase())
      }
      for (const textField of [worker.specFile, worker.specPath, worker.prompt]) {
        if (typeof textField !== 'string' || !textField) continue
        const m = textField.match(/spec-([a-z0-9_-]+)\.md/i)
        if (m?.[1]) explicitSlotCandidates.push(m[1].toLowerCase())
      }
      for (const candidateSlot of explicitSlotCandidates) {
        const bySlot = targetRun.launched.find(
          x => slotKeyOf(x) === candidateSlot && !matchedSweepSlots.has(slotKeyOf(x)) && !isPrimaryResultSession(targetRun, x)
        )
        if (bySlot) return bySlot
      }

      const inferredAgent = inferAgentIdFromWorkerField(worker.agent)
      const unboundPool = targetRun.launched.filter(
        x =>
          (!inferredAgent || x.agent === inferredAgent) &&
          !x.dispatchId &&
          !matchedSweepSlots.has(slotKeyOf(x)) &&
          !isPrimaryResultSession(targetRun, x)
      )

      for (const titleField of [worker.taskTitle, worker.title]) {
        if (typeof titleField !== 'string' || !titleField.trim()) continue
        const trimmedTitle = titleField.trim()
        const titleMatches = unboundPool.filter(x => {
          const sKey = slotKeyOf(x)
          const label = x.displayLabel?.trim()
          return (
            (label && trimmedTitle.includes(`(${label})`)) ||
            trimmedTitle.includes(`(${sKey})`)
          )
        })
        if (titleMatches.length === 1) return titleMatches[0]
      }

      // M8: Never guess slot attribution when multiple sibling slots of the same tool remain unbound.
      if (inferredAgent && unboundPool.length === 1) {
        return unboundPool[0]
      }
      return undefined
    }

    for (const worker of runWorkers) {
      if (worker.terminalState === 'released') continue
      if (isCoordinatorSelfWorker(worker, targetRun)) continue
      const cleanDispatch = normalizeDispatchId(worker.dispatchId || worker.id)
      if (!cleanDispatch) continue

      const already = dispatchCleanupState.get(cleanDispatch)
      if (already?.release && (already.release.status === 'closed' || already.release.status === 'alreadyClosed')) {
        continue
      }
      const skipStop = worker.liveness === 'exited'
      const sweepRes = await stopAndReleaseDispatch(cleanDispatch, { skipStopIfAlreadyExited: skipStop })

      const matchedItem = resolveWorkerSlotMatch(worker, cleanDispatch)

      if (matchedItem && !isPrimaryResultSession(targetRun, matchedItem)) {
        const mKey = slotKeyOf(matchedItem)
        matchedSweepSlots.add(mKey)
        if (!matchedItem.dispatchId) matchedItem.dispatchId = cleanDispatch
        if (!matchedItem.taskId && typeof worker.taskId === 'string' && worker.taskId.trim()) {
          matchedItem.taskId = worker.taskId.trim()
        }
        const wHandle = worker.terminal || worker.handle || worker.assigneeHandle
        if (!matchedItem.launchRef && typeof wHandle === 'string' && wHandle.trim()) {
          matchedItem.launchRef = wHandle.trim()
        }
        if (sweepRes.release) {
          itemReleaseOutcomes.set(mKey, sweepRes.release)
        }
        if (sweepRes.stopped && matchedItem.stage !== 'reportReady') {
          if (!aborted.includes(mKey)) aborted.push(mKey)
          const failIdx = failed.findIndex(f => (f.slotId ?? f.agent) === mKey)
          if (failIdx >= 0) failed.splice(failIdx, 1)
          const defIdx = deferredToCoordinator.indexOf(mKey)
          if (defIdx >= 0) deferredToCoordinator.splice(defIdx, 1)
        }
      }
    }
  }

  let coordinatorNotified: boolean | undefined
  let coordinatorDelivery: StopCoordinatorDelivery | undefined
  let coordinatorError: string | undefined

  // M9: Always notify coordinator — including reused native Chat (`sharedChat`) — via `orca agent send --now`.
  if (resolvedCoordinatorTarget) {
    const stopFilePath = path.join(reportDir, 'stop-requested.json')
    const coordStopMsg = reviewDocStrings(uiLocale).coordStopNotice(targetRun.round, targetRun.maxRounds, stopFilePath)
    let coordDelivered = false
    let coordReason = ''
    let agentSendUnsupported = false
    const isChatSessionTarget = !resolvedCoordinatorTarget.isTerminal && resolvedCoordinatorTarget.target.startsWith('orca_session_id:')
    if (isChatSessionTarget) {
      try {
        const agentSendArgs = [
          'agent', 'send',
          '--environment', 'local',
          '--id', resolvedCoordinatorTarget.target,
          '--text', coordStopMsg,
          '--now',
          '--json'
        ]
        const { stdout, stderr } = await invoke(cli, agentSendArgs, targetRun.workspacePath)
        let ok = true
        try {
          const parsed = JSON.parse(stdout || stderr) as {
            ok?: boolean
            result?: { status?: string; message?: string }
            error?: { code?: string; message?: string }
          }
          if (parsed && parsed.ok === false) {
            ok = false
            coordReason = parsed.error?.message || 'Agent send rejected'
            if (parsed.error?.code && ['incompatible_runtime', 'unknown_command', 'unsupported_command', 'method_not_found'].includes(parsed.error.code)) {
              agentSendUnsupported = true
            }
          } else if (parsed?.result?.status === 'refused') {
            ok = false
            coordReason = parsed.result.message || 'Agent send refused'
          }
        } catch { /* exit 0 */ }
        coordDelivered = ok
      } catch (err) {
        const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).slice(0, 300)
        coordReason = msg
        if (/unknown command|unrecognized command|incompatible_runtime|unsupported_command/i.test(msg)) {
          agentSendUnsupported = true
        }
      }
    }
    if (!coordDelivered && (!sharedChat || agentSendUnsupported)) {
      try {
        // L5: Include `--interrupt` when stopping a focused-terminal coordinator so an active CLI turn halts promptly.
        const coordArgs = resolvedCoordinatorTarget.isTerminal
          ? ['terminal', 'send', '--environment', 'local', '--terminal', resolvedCoordinatorTarget.target, '--text', coordStopMsg, '--enter', '--interrupt', '--json']
          : [
              'orchestration', 'send',
              '--environment', 'local',
              '--to', resolvedCoordinatorTarget.target,
              '--from', 'reviewdock',
              '--type', 'handoff',
              '--subject', `[ReviewDock] Stop Round ${targetRun.round} coordinator`,
              '--body', coordStopMsg,
              '--json'
            ]
        const { stdout, stderr } = await invoke(cli, coordArgs, targetRun.workspacePath)
        let ok = true
        try {
          const parsed = JSON.parse(stdout || stderr) as { ok?: boolean; error?: { message?: string } }
          if (parsed && typeof parsed.ok === 'boolean') {
            ok = parsed.ok
            if (!ok) coordReason = parsed.error?.message || 'Coordinator stop notice rejected'
          }
        } catch { /* exit 0 */ }
        coordDelivered = ok
      } catch (err) {
        coordReason = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).slice(0, 300)
      }
    }

    coordinatorNotified = coordDelivered
    coordinatorDelivery = coordDelivered ? 'delivered' : 'checkpointOnly'
    if (!coordDelivered && coordReason) coordinatorError = coordReason

    if (coordDelivered) {
      if (targetRun.coordinator?.agent && !aborted.includes(targetRun.coordinator.agent) && !notified.includes(targetRun.coordinator.agent)) {
        notified.push(targetRun.coordinator.agent)
      }
      for (const slot of [...deferredToCoordinator, ...deferredFixersToCoordinator]) {
        if (!aborted.includes(slot) && !notified.includes(slot)) notified.push(slot)
      }
      for (const item of activeItems) {
        const sKey = slotKeyOf(item)
        if (!aborted.includes(sKey) && !notified.includes(sKey) && !failed.some(f => (f.slotId ?? f.agent) === sKey)) {
          notified.push(sKey)
        }
      }
    } else {
      const unreached = [...deferredToCoordinator, ...deferredFixersToCoordinator]
      if (unreached.length === 0 && targetRun.coordinator?.agent) {
        unreached.push(targetRun.coordinator.agent)
      }
      for (const slot of unreached) {
        if (!aborted.includes(slot) && !notified.includes(slot)) {
          pushFailed(slot, coordReason || 'Failed to deliver stop directive to coordinator')
        }
      }
    }
  }

  // L5: When stopping mid-fix in a Git workspace with a baseline snapshot, capture a final partial patch
  // so the user can cleanly one-click Undo edits already written before the interruption.
  const stoppedFixPatchCaptures = new Map<
    ReviewerSlotId,
    {
      role?: FixerRole
      patchPath: string
      patchLines?: number
      patchFiles?: string[]
      changedFiles?: string[]
      filesChanged?: number
    }
  >()
  if (hadActiveFix && targetRun.fixHandoff) {
    const hasBaselineSnapshot =
      Boolean(fs.lstatSync(path.join(reportDir, '.fix-tree-cursor.txt'), { throwIfNoEntry: false })?.isFile()) ||
      Boolean(fs.lstatSync(path.join(reportDir, '.fix-tree-start.txt'), { throwIfNoEntry: false })?.isFile())
    if (hasBaselineSnapshot) {
      const fix = targetRun.fixHandoff
      const fallbackRole: FixerRole | undefined =
        fix.fixerRole ??
        (targetRun.fixPlan?.executor === 'origin' || targetRun.fixPlan?.executor === 'reviewer'
          ? targetRun.fixPlan.executor
          : fix.owner === 'originalSession'
            ? 'origin'
            : undefined)
      const stepCandidate: CrFixStep | undefined =
        fix.queue?.find(s => s.phase === 'fixing' && !s.patchPath) ??
        fix.queue?.find(s => !s.patchPath) ??
        (fix.fixer
          ? {
              agent: fix.fixer,
              ...(fix.fixerSlotId ? { slotId: fix.fixerSlotId } : {}),
              ...(fallbackRole ? { role: fallbackRole } : {}),
              phase: 'stopped',
              reportPath: fix.reportPath
            }
          : undefined)
      if (stepCandidate && !stepCandidate.patchPath) {
        const scratchStep: CrFixStep = structuredClone(stepCandidate)
        if (!scratchStep.role && fallbackRole) scratchStep.role = fallbackRole
        captureIncrementalFixPatch(targetRun, scratchStep, reportDir)
        if (scratchStep.patchPath) {
          const changedFiles =
            Array.isArray(scratchStep.changedFiles) && scratchStep.changedFiles.length > 0
              ? scratchStep.changedFiles
              : Array.isArray(scratchStep.patchFiles) && scratchStep.patchFiles.length > 0
                ? [...scratchStep.patchFiles]
                : undefined
          const filesChanged = scratchStep.filesChanged ?? changedFiles?.length
          stoppedFixPatchCaptures.set(slotKeyOf(scratchStep), {
            ...(scratchStep.role ? { role: scratchStep.role } : {}),
            patchPath: scratchStep.patchPath,
            ...(scratchStep.patchLines !== undefined ? { patchLines: scratchStep.patchLines } : {}),
            ...(scratchStep.patchFiles ? { patchFiles: [...scratchStep.patchFiles] } : {}),
            ...(changedFiles ? { changedFiles } : {}),
            ...(filesChanged !== undefined ? { filesChanged } : {})
          })
        }
      }
    }
  }

  // Only settle fixHandoff to 'stopped' when stop delivery did NOT fail on a shared-chat coordinator (M9 honesty).
  if (hadActiveFix && targetRun.fixHandoff && coordinatorDelivery !== 'checkpointOnly') {
    const fix = targetRun.fixHandoff
    fix.phase = 'stopped'
    fix.completedAt = requestedAt
    if (Array.isArray(fix.queue)) {
      for (const step of fix.queue) {
        if (step.phase === 'fixing' || step.phase === 'queued') {
          step.phase = 'stopped'
          step.completedAt = requestedAt
        }
      }
    }
  }

  const mergedNotified = Array.from(new Set([...(targetRun.stopNotifiedAgents || []), ...notified]))
  writeStopRequested(reportDir, requestedAt, mergedNotified, aborted, {
    reason: 'user',
    ...(coordinatorDelivery ? { coordinatorDelivery } : {}),
    ...(coordinatorError ? { coordinatorError } : {})
  })

  targetRun.stopRequestedAt = requestedAt
  targetRun.stopReason = 'user'
  targetRun.stopNotifiedAgents = mergedNotified
  if (coordinatorDelivery) targetRun.stopCoordinatorDelivery = coordinatorDelivery
  if (coordinatorError) targetRun.stopCoordinatorError = coordinatorError

  let updatedRun: Run = targetRun
  if (isManagedRun) {
    const refreshed = reconcileRunStatus(targetRun.clientRequestId)
    if (refreshed) updatedRun = refreshed
  } else {
    updatedRun.revision = Math.max(updatedRun.revision + 1, Math.floor(requestedAt) * 10 + 1)
    for (const item of updatedRun.launched) {
      if (item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled') continue
      if (aborted.includes(slotKeyOf(item))) {
        item.status = 'cancelled'
        item.completedAt = item.completedAt ?? requestedAt
      }
    }
    summarize(updatedRun)
  }

  // Hydrate freshly discovered dispatch/task/handle metadata onto `updatedRun` before native cleanup
  // so strong fingerprints (`taskId`, Orca session UUID) discovered by disk refresh / worker-list sweep are available.
  let hydratedNewDispatchMeta = false
  if (orchestrationRunId && updatedRun.coordinator && !updatedRun.coordinator.orchestrationRunId) {
    updatedRun.coordinator.orchestrationRunId = orchestrationRunId
    hydratedNewDispatchMeta = true
  }
  for (const srcItem of targetRun.launched) {
    const sKey = slotKeyOf(srcItem)
    const dstItem = updatedRun.launched.find(x => slotKeyOf(x) === sKey)
    if (!dstItem) continue
    if (!dstItem.dispatchId && srcItem.dispatchId) {
      dstItem.dispatchId = srcItem.dispatchId
      hydratedNewDispatchMeta = true
    }
    if (!dstItem.taskId && srcItem.taskId) {
      dstItem.taskId = srcItem.taskId
      hydratedNewDispatchMeta = true
    }
    if (!dstItem.launchRef && srcItem.launchRef) {
      dstItem.launchRef = srcItem.launchRef
      hydratedNewDispatchMeta = true
    }
  }

  // 4. Native client session cleanup for stopped Devin / Codex sub-reviewers (Scheme A),
  //    strictly respecting `autoCloseCompletedSessions !== false` and never touching the coordinator.
  const nativeCleanOutcomes = new Map<ReviewerSlotId, NativeSessionCleanupOutcome>()
  if (updatedRun.autoCloseCompletedSessions !== false) {
    const cleanupTargets = updatedRun.launched.filter(item => isItemEligibleForNativeSessionCleanup(updatedRun, item))
    if (cleanupTargets.length > 0) {
      await Promise.all(
        cleanupTargets.map(async (item) => {
          const outcome = await cleanupNativeClientSessionForItem(updatedRun, structuredClone(item), { now: requestedAt })
          nativeCleanOutcomes.set(slotKeyOf(item), outcome)
        })
      )
    }
  }

  // 5. Persist refreshed dispatch metadata, worker-release outcomes, mid-fix partial patches, and native cleanup results.
  const hasStopMetadataToPersist =
    hydratedNewDispatchMeta ||
    itemReleaseOutcomes.size > 0 ||
    fixStepReleaseOutcomes.size > 0 ||
    planReleaseOutcomes.size > 0 ||
    Boolean(leadReleaseOutcome) ||
    Boolean(hadActiveLead) ||
    Boolean(hadActivePlanConfirm) ||
    stoppedFixPatchCaptures.size > 0 ||
    nativeCleanOutcomes.size > 0

  const mergeStopOutcomes = (target: Run): void => {
    let closedAnything = false
    if (orchestrationRunId && target.coordinator && !target.coordinator.orchestrationRunId) {
      target.coordinator.orchestrationRunId = orchestrationRunId
    }
    for (const srcItem of targetRun.launched) {
      const sKey = slotKeyOf(srcItem)
      const dstItem = target.launched.find(x => slotKeyOf(x) === sKey)
      if (!dstItem) continue
      if (!dstItem.dispatchId && srcItem.dispatchId) dstItem.dispatchId = srcItem.dispatchId
      if (!dstItem.taskId && srcItem.taskId) dstItem.taskId = srcItem.taskId
      if (!dstItem.launchRef && srcItem.launchRef) dstItem.launchRef = srcItem.launchRef
    }
    for (const [slotKey, outcome] of itemReleaseOutcomes.entries()) {
      const dstItem = target.launched.find(x => slotKeyOf(x) === slotKey)
      if (dstItem && !isPrimaryResultSession(target, dstItem)) {
        if (applyCloseOutcomeToEntry(dstItem, outcome, requestedAt)) closedAnything = true
      }
    }
    if (Array.isArray(target.fixHandoff?.queue)) {
      for (const [slotKey, outcome] of fixStepReleaseOutcomes.entries()) {
        const dstStep = target.fixHandoff.queue.find(s => slotKeyOf(s) === slotKey)
        if (dstStep && !isPrimaryResultSession(target, dstStep)) {
          if (applyCloseOutcomeToEntry(dstStep, outcome, requestedAt)) closedAnything = true
        }
      }
    }
    if (stoppedFixPatchCaptures.size > 0 && target.fixHandoff) {
      const queue = target.fixHandoff.queue ?? (target.fixHandoff.queue = [{
        agent: target.fixHandoff.fixer,
        ...(target.fixHandoff.fixerSlotId ? { slotId: target.fixHandoff.fixerSlotId } : {}),
        ...(target.fixHandoff.fixerRole ? { role: target.fixHandoff.fixerRole } : {}),
        phase: target.fixHandoff.phase === 'stopped' ? 'stopped' : 'fixing',
        reportPath: target.fixHandoff.reportPath,
        startedAt: target.fixHandoff.startedAt,
        ...(target.fixHandoff.completedAt !== undefined ? { completedAt: target.fixHandoff.completedAt } : {})
      }])
      for (const [slotKey, captured] of stoppedFixPatchCaptures.entries()) {
        const dstStep = queue.find(s => slotKeyOf(s) === slotKey) ?? queue[0]
        if (dstStep && !dstStep.patchPath) {
          if (captured.role && !dstStep.role) dstStep.role = captured.role
          dstStep.patchPath = captured.patchPath
          if (captured.patchLines !== undefined) dstStep.patchLines = captured.patchLines
          if (captured.patchFiles) dstStep.patchFiles = [...captured.patchFiles]
          if (captured.changedFiles && (!dstStep.changedFiles || dstStep.changedFiles.length === 0)) {
            dstStep.changedFiles = [...captured.changedFiles]
          }
          if (captured.filesChanged !== undefined && dstStep.filesChanged === undefined) {
            dstStep.filesChanged = captured.filesChanged
            target.fixHandoff.filesChanged = target.fixHandoff.filesChanged ?? captured.filesChanged
          }
        }
      }
      const refreshedHistory = collectCycleFixHistory(target)
      if (refreshedHistory.length > 0) target.fixHistory = refreshedHistory
    }
    if (target.leadConfirmation && (target.leadConfirmation.phase === 'confirming' || target.leadConfirmation.phase === 'pending')) {
      target.leadConfirmation.phase = 'stopped'
      target.leadConfirmation.completedAt = target.leadConfirmation.completedAt ?? requestedAt
    }
    if (
      target.fixPlanConfirmation &&
      (target.fixPlanConfirmation.phase === 'pending' ||
        target.fixPlanConfirmation.phase === 'confirming' ||
        target.fixPlanConfirmation.phase === 'revising')
    ) {
      target.fixPlanConfirmation.phase = 'stopped'
      target.fixPlanConfirmation.completedAt = target.fixPlanConfirmation.completedAt ?? requestedAt
    }
    if (planReleaseOutcomes.size > 0 && Array.isArray(target.fixPlanConfirmation?.approvals)) {
      for (const [slotKey, outcome] of planReleaseOutcomes.entries()) {
        const dstAppr = target.fixPlanConfirmation.approvals.find(a => a.slotId === slotKey)
        if (dstAppr && !isPrimaryResultSession(target, dstAppr)) {
          if (applyCloseOutcomeToEntry(dstAppr, outcome, requestedAt)) closedAnything = true
        }
      }
    }
    if (
      target.architectureCrossReview &&
      (target.architectureCrossReview.phase === 'independent' ||
        target.architectureCrossReview.phase === 'awaitingCrossReview' ||
        target.architectureCrossReview.phase === 'crossReviewing')
    ) {
      target.architectureCrossReview.phase = 'stopped'
      target.architectureCrossReview.updatedAt = target.architectureCrossReview.updatedAt ?? requestedAt
    }
    if (leadReleaseOutcome && target.leadConfirmation) {
      if (applyCloseOutcomeToEntry(target.leadConfirmation, leadReleaseOutcome, requestedAt)) closedAnything = true
    }
    for (const [slotKey, outcome] of nativeCleanOutcomes.entries()) {
      const dstItem = target.launched.find(x => slotKeyOf(x) === slotKey)
      if (dstItem && dstItem.nativeSessionCleanedAt === undefined) {
        applyNativeCleanOutcomeToEntry(dstItem, outcome)
      }
    }
    const counts = countClosedSessions(target)
    target.sessionsClosedCount = counts.closed
    if (closedAnything && counts.closed > 0) {
      target.sessionsClosedAt = requestedAt
    }
  }

  if (hasStopMetadataToPersist) {
    if (isManagedRun) {
      try {
        updatedRun = mutateRunMeta(reportDir, (disk) => {
          mergeStopOutcomes(disk)
          return true
        })
      } catch {
        mergeStopOutcomes(updatedRun)
        summarize(updatedRun)
      }
    } else {
      mergeStopOutcomes(updatedRun)
      summarize(updatedRun)
      try {
        writeExternalRunSidecar(updatedRun)
      } catch {
        // Ignore sidecar write error for synthetic/non-persisted runs
      }
    }
  }

  return {
    run: updatedRun,
    notified,
    aborted,
    failed,
    ...(coordinatorNotified !== undefined ? { coordinatorNotified } : {}),
    ...(coordinatorDelivery ? { coordinatorDelivery } : {}),
    ...(coordinatorError ? { coordinatorError } : {})
  }
}

function isWorkerNotYetSettledMessage(text: string): boolean {
  return /dispatch_inactive|only a settled worker can release|\bis (?:ready|running|starting|dispatched)\b|release_pending/i.test(text)
}

function classifyWorkerReleaseText(text: string): { status: SessionCloseStatus | 'pending'; error?: string } {
  if (/already_released/i.test(text)) return { status: 'alreadyClosed' }
  try {
    const parsed = JSON.parse(text) as {
      ok?: boolean
      error?: { code?: string; message?: string } | string
      result?: { state?: string; status?: string; releaseState?: string; terminalState?: string }
      state?: string
      status?: string
      releaseState?: string
    }
    if (parsed && parsed.ok === false) {
      const msg = typeof parsed.error === 'string'
        ? parsed.error.trim()
        : `${parsed.error?.code || ''} ${parsed.error?.message || ''}`.trim() || 'worker-release rejected'
      if (/already_released|already closed|not found/i.test(msg)) return { status: 'alreadyClosed' }
      if (isWorkerNotYetSettledMessage(msg)) return { status: 'pending', error: msg.slice(0, 300) }
      return { status: 'failed', error: msg.slice(0, 300) }
    }
    const states = [
      parsed?.result?.releaseState,
      parsed?.result?.terminalState,
      parsed?.result?.state,
      parsed?.result?.status,
      parsed?.releaseState,
      parsed?.state,
      parsed?.status
    ].filter((s): s is string => typeof s === 'string')
    if (states.some(s => /already_released/i.test(s))) return { status: 'alreadyClosed' }
    if (states.some(s => /release_pending/i.test(s))) return { status: 'pending', error: 'worker-release pending' }
    return { status: 'closed' }
  } catch {
    if (/release_pending/i.test(text)) return { status: 'pending', error: text.slice(0, 300) }
    return { status: 'closed' }
  }
}

function isClosableSessionEntry(entry: {
  agent: AgentId
  launchRef?: string
  dispatchId?: string
  sessionClosedAt?: number
  sessionCloseStatus?: SessionCloseStatus
  sessionCloseAttempts?: number
}): boolean {
  if (entry.sessionClosedAt || entry.sessionCloseStatus) return false
  if ((entry.sessionCloseAttempts ?? 0) >= MAX_WORKER_RELEASE_ATTEMPTS) return false
  return Boolean(
    (typeof entry.dispatchId === 'string' && entry.dispatchId.trim()) ||
    (typeof entry.launchRef === 'string' && entry.launchRef.trim())
  )
}

async function closeManagedSession(
  entry: {
    agent: AgentId
    launchRef?: string
    dispatchId?: string
    reportPath?: string
    liveState?: LiveAgentState
    sessionCloseStatus?: SessionCloseStatus
    sessionCloseDeferredAt?: number
    sessionCloseAttempts?: number
  },
  cwd: string,
  invoke: Execute,
  opts?: { now?: number; settleGraceMs?: number; forceImmediateStop?: boolean }
): Promise<CloseOutcome> {
  const cli = resolveOrcaCliBin()
  const now = opts?.now ?? Date.now()
  const settleGraceMs = opts?.settleGraceMs ?? DEFAULT_WORKER_RELEASE_SETTLE_GRACE_MS
  const forceImmediateStop = Boolean(opts?.forceImmediateStop)
  const ref = typeof entry.launchRef === 'string' ? entry.launchRef.trim() : ''
  const hasTermRef = /^term_[a-zA-Z0-9._-]+$/.test(ref)

  if (typeof entry.dispatchId === 'string' && entry.dispatchId.trim()) {
    const cleanDispatch = normalizeDispatchId(entry.dispatchId)
    if (cleanDispatch) {
      const first = await runWorkerReleaseOnce(cli, cleanDispatch, cwd, invoke)
      if (first.status !== 'pending') return first

      const nextAttempts = (entry.sessionCloseAttempts ?? 0) + 1
      if (!forceImmediateStop) {
        const deferredSince = entry.sessionCloseDeferredAt ?? now
        if (now - deferredSince < settleGraceMs && nextAttempts < MAX_WORKER_RELEASE_ATTEMPTS) {
          return first
        }

        // L3 + L-3: Defer force worker-stop while the reviewer's report file is still being actively streamed.
        if (isReportActivelyBeingWritten(entry.reportPath, now, entry)) {
          return { status: 'pending', error: 'Report file is still actively being written; deferring worker-stop' }
        }
      }

      // Grace period elapsed (or user explicitly stopped the review with forceImmediateStop):
      // stop the worker first, then release it cleanly without waiting 45s.
      await runWorkerStopOnce(cli, cleanDispatch, cwd, invoke)
      const second = await runWorkerReleaseOnce(cli, cleanDispatch, cwd, invoke)
      if (second.status === 'closed' || second.status === 'alreadyClosed') return second
      if (!hasTermRef) {
        if (nextAttempts >= MAX_WORKER_RELEASE_ATTEMPTS) {
          return { status: 'failed', error: second.error || first.error }
        }
        return second
      }
      // Fall through to safe terminal close below when a term_* handle exists.
    }
  }

  if (hasTermRef) {
    try {
      const { stdout, stderr } = await invoke(
        cli,
        ['terminal', 'close', '--environment', 'local', '--terminal', ref, '--tab', '--json'],
        cwd
      )
      const text = (stdout || stderr || '').trim()
      try {
        const parsed = JSON.parse(text) as { ok?: boolean; error?: { code?: string; message?: string } }
        if (parsed && parsed.ok === false) {
          const msg = `${parsed.error?.code || ''} ${parsed.error?.message || ''}`.trim()
          if (/not_found|not found|already|closed|unknown/i.test(msg)) return { status: 'alreadyClosed' }
          return { status: 'failed', error: msg.slice(0, 300) }
        }
      } catch {
        // Non-JSON exit 0 counts as closed
      }
      return { status: 'closed' }
    } catch (err) {
      const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).slice(0, 300)
      if (/not_found|not found|already|closed|unknown/i.test(msg)) return { status: 'alreadyClosed' }
      return { status: 'failed', error: msg }
    }
  }

  if (/^(?:structured-agent-session-|orca_session_id:)/.test(ref)) {
    return { status: 'unsupportedChatSurface' }
  }
  return { status: 'failed', error: 'No closable Orca handle recorded for this session' }
}

function auditRoundSettledForFinalization(run: Run): boolean {
  if (!run.dispatchSettled) return false
  if (run.reportsComplete) return true
  const allTerminal = run.launched.every(
    x => x.stage === 'reportReady' || x.status === 'failed' || x.status === 'cancelled'
  )
  return allTerminal && run.launched.length > 0
}

function isReviewerPendingOrRunningSelfFix(run: Run, slotKey: ReviewerSlotId): boolean {
  if (run.stopRequestedAt) return false
  if (run.convergenceHalted) return false
  const plan = resolveEffectiveFixPlan(run)
  // Under read-only or origin-author mode, background reviewer workers are strictly read-only
  // across ALL rounds and never execute self-fix, even when the coordinator uses the same agent type.
  if (plan.executor !== 'reviewer') return false
  if (run.fixHandoff?.fixerRole === 'origin' || run.fixHandoff?.owner === 'originalSession') return false
  if (Array.isArray(run.fixHandoff?.queue)) {
    const step = run.fixHandoff.queue.find(s => slotKeyOf(s) === slotKey && s.role !== 'origin')
    if (step && (step.phase === 'queued' || step.phase === 'fixing')) return true
  } else if (run.fixHandoff?.phase === 'fixing' && (run.fixHandoff.fixerSlotId ?? run.fixHandoff.fixer) === slotKey) {
    return true
  }
  return false
}

function isArchitectureCrossReviewAwaitingReuse(run: Run, now = Date.now()): boolean {
  if (run.stopRequestedAt || run.stalledAt) return false
  if (run.isBotHomeOnly || run.dispatchMode === 'direct') return false
  const intraEnabled = isIntraRoundArchCrossReviewEnabled(run)
  const acr = run.architectureCrossReview
  if (intraEnabled) {
    const allReportsReady = run.launched.length > 0 && run.launched.every(x => x.stage === 'reportReady')
    if (allReportsReady && collectUnparsedReportSlots(run.launched).length > 0) return false
    if (!acr) return true
    if (acr.phase === 'independent') return true
    if (acr.phase === 'awaitingCrossReview') return isArchitectureCrossReviewAwaitingNextRound(run, now)
    if (acr.phase === 'crossReviewing') return !orchestratedWaitStale(acr.updatedAt, now)
    return false
  }
  if (run.reviewMode === 'architecture') {
    if (acr?.phase === 'awaitingCrossReview') return isArchitectureCrossReviewAwaitingNextRound(run, now)
    if (acr?.phase === 'crossReviewing') return !orchestratedWaitStale(acr.updatedAt, now)
  }
  return false
}

function isLeadSessionAwaitingConfirmation(run: Run, slotKey: ReviewerSlotId, now = Date.now()): boolean {
  if (run.stopRequestedAt || run.stalledAt) return false
  if (run.dispatchMode === 'direct') return false
  if (!isLeadConfirmationEnabled(run)) return false
  if (run.leadReviewer !== slotKey) return false
  const lc = run.leadConfirmation
  if (!lc) return true
  if (lc.phase === 'confirming') return true
  if (lc.phase === 'pending') return !orchestratedWaitStale(lc.startedAt, now)
  return false
}

function isReviewerAwaitingFixPlanConfirmation(run: Run, slotKey: ReviewerSlotId, now = Date.now()): boolean {
  if (run.stopRequestedAt || run.stalledAt || run.convergenceHalted) return false
  if (run.dispatchMode === 'direct') return false
  if (!isFixPlanConfirmationRequired(run, run.findingsLedger) && !run.fixPlanConfirmation) return false
  const confirmers =
    run.fixPlanConfirmation?.confirmers && run.fixPlanConfirmation.confirmers.length > 0
      ? run.fixPlanConfirmation.confirmers
      : resolveFixPlanConfirmers(run, run.findingsLedger)
  if (!confirmers.includes(slotKey)) return false
  const fp = run.fixPlanConfirmation
  if (!fp) {
    const latestTs = Math.max(
      run.leadConfirmation?.completedAt ?? 0,
      run.launched.reduce((acc, x) => Math.max(acc, x.completedAt || x.reportMtimeMs || 0), 0)
    )
    return !orchestratedWaitStale(latestTs || undefined, now)
  }
  if (fp.phase === 'confirming' || fp.phase === 'revising') return true
  if (fp.phase === 'pending') return !orchestratedWaitStale(fp.startedAt, now)
  return false
}

export function markManagedAncestorStopped(
  pointerRun: Run | null,
  externalRun: Run,
  notified: ReviewerSlotId[],
  aborted: ReviewerSlotId[]
): Run | null {
  if (!pointerRun || pointerRun.stopRequestedAt) return pointerRun
  if (path.dirname(pointerRun.reportDir) !== path.dirname(externalRun.reportDir)) return pointerRun
  const isArchParent =
    pointerRun.reviewMode === 'architecture' &&
    !pointerRun.isBotHomeOnly &&
    pointerRun.dispatchMode === 'orchestrated' &&
    Boolean(pointerRun.architectureCrossReview || externalRun.previousRunId === pointerRun.runId)
  const fixEnabled = pointerRun.fixPlan ? pointerRun.fixPlan.executor !== 'none' : Boolean(pointerRun.allowDirectFixAndReReview)
  if (!isArchParent && (pointerRun.dispatchMode !== 'orchestrated' || !fixEnabled || !pointerRun.fixHandoff)) {
    return pointerRun
  }
  const dir = assertReportDirInsideRoot(pointerRun.reportDir)
  writeStopRequested(dir, externalRun.stopRequestedAt || Date.now(), notified, aborted)
  return reconcileRunStatus(pointerRun.clientRequestId) ?? pointerRun
}

function needsConvergenceHaltNotice(run: Run): boolean {
  return Boolean(
    run.convergenceHalted &&
    !run.convergenceHalted.notifiedAt &&
    !run.convergenceHalted.notifyError &&
    run.coordinator?.handle
  )
}

async function notifyCoordinatorConvergenceHalt(
  run: Run,
  uiLocale: SupportedUiLocale,
  invoke: Execute
): Promise<{ notifiedAt?: number; notifyError?: string }> {
  const ch = run.convergenceHalted
  const coordHandle = run.coordinator?.handle
  if (!ch || !coordHandle) return {}
  const resolvedTarget = resolveOrchestrationTarget({ launchRef: coordHandle })
  if (!resolvedTarget) return { notifyError: 'Coordinator handle is not directly addressable' }

  const cli = resolveOrcaCliBin()
  const stopFilePath = path.join(run.reportDir, 'stop-requested.json')
  const filesNote = ch.files && ch.files.length > 0 ? ` (${ch.files.slice(0, 3).join(', ')})` : ''
  const msg = reviewDocStrings(uiLocale).convergenceHaltNotice(
    run.round,
    run.maxRounds,
    ch.reason === 'oscillation',
    ch.previousRound,
    ch.previousBlocking,
    ch.currentBlocking,
    filesNote,
    stopFilePath
  )

  let delivered = false
  let lastError = ''
  const isChatTarget = !resolvedTarget.isTerminal && resolvedTarget.target.startsWith('orca_session_id:')
  if (isChatTarget) {
    try {
      const { stdout, stderr } = await invoke(
        cli,
        ['agent', 'send', '--environment', 'local', '--id', resolvedTarget.target, '--text', msg, '--now', '--json'],
        run.workspacePath
      )
      let ok = true
      try {
        const parsed = JSON.parse(stdout || stderr) as { ok?: boolean; result?: { status?: string; message?: string }; error?: { message?: string } }
        if (parsed && parsed.ok === false) {
          ok = false
          lastError = parsed.error?.message || 'Agent send rejected'
        } else if (parsed?.result?.status === 'refused') {
          ok = false
          lastError = parsed.result.message || 'Agent send refused'
        }
      } catch { /* exit 0 */ }
      delivered = ok
    } catch (err) {
      lastError = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).slice(0, 300)
    }
  }
  if (!delivered) {
    try {
      const args = resolvedTarget.isTerminal
        ? ['terminal', 'send', '--environment', 'local', '--terminal', resolvedTarget.target, '--text', msg, '--enter', '--json']
        : [
            'orchestration', 'send',
            '--environment', 'local',
            '--to', resolvedTarget.target,
            '--from', 'reviewdock',
            '--type', 'handoff',
            '--subject', `[ReviewDock] Convergence halt on Round ${run.round}`,
            '--body', msg,
            '--json'
          ]
      const { stdout, stderr } = await invoke(cli, args, run.workspacePath)
      let ok = true
      try {
        const parsed = JSON.parse(stdout || stderr) as { ok?: boolean; error?: { message?: string } }
        if (parsed && typeof parsed.ok === 'boolean') {
          ok = parsed.ok
          if (!ok) lastError = parsed.error?.message || 'Convergence halt notice rejected'
        }
      } catch { /* exit 0 */ }
      delivered = ok
    } catch (err) {
      lastError = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).slice(0, 300)
    }
  }

  return delivered ? { notifiedAt: Date.now() } : { notifyError: lastError || 'Failed to notify coordinator of convergence halt' }
}

export function needsPostReviewFinalization(run: Run | null, now = Date.now()): boolean {
  if (!run || !run.dispatchSettled) return false
  if (needsConvergenceHaltNotice(run)) return true
  const auditSettled = auditRoundSettledForFinalization(run)
  const hasStopTerminalItem = Boolean(
    run.stopRequestedAt &&
    run.launched.some(x => x.stage === 'reportReady' || x.status === 'failed' || x.status === 'cancelled')
  )
  const hasSettledFixStep = Boolean(
    run.fixHandoff?.queue?.some(s => s.phase === 'fixed' || s.phase === 'skipped' || s.phase === 'halted' || s.phase === 'failed' || s.phase === 'stopped') ||
    (run.fixHandoff && !run.fixHandoff.queue?.length && (run.fixHandoff.phase === 'fixApplied' || run.fixHandoff.phase === 'reReviewTriggered' || run.fixHandoff.phase === 'completed' || run.fixHandoff.phase === 'skipped' || run.fixHandoff.phase === 'halted' || run.fixHandoff.phase === 'failed' || run.fixHandoff.phase === 'stopped'))
  )
  if (!auditSettled && !hasStopTerminalItem && !hasSettledFixStep) return false

  const evidenceTs = latestEvidenceTimestamp(run)
  const fingerprintChanged = Boolean(
    run.summaryFingerprint && run.summaryFingerprint !== computeSummaryFingerprint(run)
  )
  const missingSummaryHeaderState = !run.summaryDocPath || (!run.summaryFingerprint && !run.summaryUpdatedAt)
  if (missingSummaryHeaderState || (evidenceTs > 0 && evidenceTs > (run.summaryUpdatedAt || 0)) || fingerprintChanged) {
    return true
  }

  if (run.autoCloseCompletedSessions !== false && !isArchitectureCrossReviewAwaitingReuse(run, now)) {
    if (run.executionMode === 'paired-remote-federated' || isPairedRemoteHostId(run.hostId)) {
      const cleanCoordDispatch = normalizeDispatchId(run.coordinatorDispatchId || run.coordinator?.handle)
      return Boolean(
        cleanCoordDispatch &&
        (auditSettled || Boolean(run.stopRequestedAt)) &&
        !run.coordinator?.sessionCloseStatus
      )
    }
    for (const item of run.launched) {
      const sKey = slotKeyOf(item)
      const itemDone = item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled'
      const pendingSelfFix = isReviewerPendingOrRunningSelfFix(run, sKey)
      const awaitingLead = isLeadSessionAwaitingConfirmation(run, sKey)
      const awaitingPlan = isReviewerAwaitingFixPlanConfirmation(run, sKey)
      if (
        itemDone &&
        (auditSettled || Boolean(run.stopRequestedAt)) &&
        !isPrimaryResultSession(run, item) &&
        !pendingSelfFix &&
        !awaitingLead &&
        !awaitingPlan &&
        isClosableSessionEntry(item)
      ) {
        return true
      }
      if (!awaitingLead && !awaitingPlan && isItemEligibleForNativeSessionCleanup(run, item, { pendingSelfFix })) {
        return true
      }
    }
    const lc = run.leadConfirmation
    if (
      lc &&
      (lc.phase === 'confirmed' || lc.phase === 'unparsed' || lc.phase === 'failed' || lc.phase === 'stopped') &&
      !isReviewerAwaitingFixPlanConfirmation(run, lc.slotId) &&
      !isPrimaryResultSession(run, lc) &&
      isClosableSessionEntry(lc)
    ) {
      const leadItem = run.launched.find(x => slotKeyOf(x) === lc.slotId)
      const distinctSession = Boolean(
        (lc.dispatchId && lc.dispatchId !== leadItem?.dispatchId) ||
        (lc.launchRef && lc.launchRef !== leadItem?.launchRef)
      )
      if (distinctSession) return true
    }
    const fp = run.fixPlanConfirmation
    if (
      fp &&
      (fp.phase === 'approved' || fp.phase === 'rejected' || fp.phase === 'unparsed' || fp.phase === 'failed' || fp.phase === 'stopped' || fp.phase === 'skipped') &&
      Array.isArray(fp.approvals)
    ) {
      for (const appr of fp.approvals) {
        if (isPrimaryResultSession(run, appr) || !isClosableSessionEntry(appr)) continue
        const matchedItem = run.launched.find(x => slotKeyOf(x) === appr.slotId)
        const distinctSession = Boolean(
          (appr.dispatchId && appr.dispatchId !== matchedItem?.dispatchId) ||
          (appr.launchRef && appr.launchRef !== matchedItem?.launchRef)
        )
        if (distinctSession) return true
      }
    }
    if (Array.isArray(run.fixHandoff?.queue)) {
      for (const step of run.fixHandoff.queue) {
        if ((step.phase === 'fixed' || step.phase === 'skipped' || step.phase === 'halted' || step.phase === 'failed' || step.phase === 'stopped') && !isPrimaryResultSession(run, step) && isClosableSessionEntry(step)) {
          return true
        }
      }
    }
    // Policy: always keep 1 coordinator conversation open to present final review results
    // (whether reused or newly launched, chat or terminal). Never auto-close run.coordinator.
  }
  return false
}

export async function finalizeRunLifecycle(options: {
  run: Run | null
  uiLocale?: SupportedUiLocale
  execute?: Execute
  notify?: (run: Run) => void
  now?: number
  settleGraceMs?: number
  retryBackoffMs?: number
  updateLatest?: boolean
}): Promise<Run | null> {
  const { run } = options
  if (!run) return run
  const isExternal = run.clientRequestId.startsWith('external-')
  const uiLocale: SupportedUiLocale = options.uiLocale ?? 'en'
  const invoke = options.execute ?? execute
  const now = options.now ?? Date.now()
  const settleGraceMs = options.settleGraceMs ?? DEFAULT_WORKER_RELEASE_SETTLE_GRACE_MS
  const retryBackoffMs = options.retryBackoffMs ?? DEFAULT_WORKER_RELEASE_RETRY_BACKOFF_MS
  const current = isExternal ? reconcileExternalRunState(run) : reconcileRunStatus(run.clientRequestId)
  if (!current || !needsPostReviewFinalization(current, now)) return current

  const reportDir = assertReportDirInsideRoot(current.reportDir)
  // M5: Stale-recoverable exclusive lock with pid + token + expiresAt
  const finalizeLock = tryAcquireExclusiveLock(path.join(reportDir, '.finalize.lock'), FINALIZE_LOCK_TTL_MS)
  if (!finalizeLock) return current

  try {
    let fresh = isExternal ? reconcileExternalRunState(current) : (reconcileRunStatus(current.clientRequestId) ?? current)
    if (!needsPostReviewFinalization(fresh, now)) return fresh

    const evidenceTs = latestEvidenceTimestamp(fresh)
    const expectedFingerprint = computeSummaryFingerprint(fresh)
    const needsSummaryWrite =
      !fresh.summaryDocPath ||
      (evidenceTs > 0 && evidenceTs > (fresh.summaryUpdatedAt || 0)) ||
      (Boolean(fresh.summaryFingerprint) && fresh.summaryFingerprint !== expectedFingerprint) ||
      (!fresh.summaryFingerprint && !fresh.summaryUpdatedAt)

    // Step 1: Always recompute deduplicated findings & persist concise review-summary.md + LATEST-SUMMARY.md + HISTORY.md BEFORE closing any tab!
    let preAwaitSummaryWritten = false
    let preAwaitDocs: { summaryDocPath: string; historyDocPath: string; updatedAt: number; summaryFingerprint: string } | undefined
    if (needsSummaryWrite) {
      recomputeRunDedupedFindings(fresh)
      preAwaitDocs = writeRunSummaryArtifacts(fresh, uiLocale, { updateLatest: options.updateLatest })
      preAwaitSummaryWritten = true
      if (isExternal) {
        fresh.summaryDocPath = preAwaitDocs.summaryDocPath
        fresh.historyDocPath = preAwaitDocs.historyDocPath
        fresh.summaryUpdatedAt = Math.max(preAwaitDocs.updatedAt, evidenceTs)
        fresh.summaryFingerprint = preAwaitDocs.summaryFingerprint
        fresh.sessionsClosedCount = countClosedSessions(fresh).closed
        writeExternalRunSidecar(fresh)
      } else {
        fresh = mutateRunMeta(reportDir, (disk) => {
          recomputeRunDedupedFindings(disk)
          disk.summaryDocPath = preAwaitDocs!.summaryDocPath
          disk.historyDocPath = preAwaitDocs!.historyDocPath
          disk.summaryUpdatedAt = Math.max(preAwaitDocs!.updatedAt, latestEvidenceTimestamp(disk))
          disk.summaryFingerprint = preAwaitDocs!.summaryFingerprint
          disk.sessionsClosedCount = countClosedSessions(disk).closed
          return true
        })
      }
    }

    // Step 2: Run async CLI operations (close completed worker sessions + native Devin/Codex cleanup
    // + mechanical convergence halt coordinator notice) WITHOUT holding `.status.lock` and WITHOUT
    // directly writing the stale pre-await `fresh` snapshot back afterwards (M4).
    const itemCloseOutcomes = new Map<ReviewerSlotId, CloseOutcome>()
    const fixStepCloseOutcomes = new Map<ReviewerSlotId, CloseOutcome>()
    const planCloseOutcomes = new Map<ReviewerSlotId, CloseOutcome>()
    let leadCloseOutcome: CloseOutcome | undefined
    const nativeCleanOutcomes = new Map<ReviewerSlotId, NativeSessionCleanupOutcome>()
    let haltNotifyOutcome: { notifiedAt?: number; notifyError?: string } | undefined

    // L8: Only user-initiated stop bypasses the 45s settle grace window and active-report streaming guard.
    // Convergence halts must never force-stop a reviewer while its report is still streaming.
    const forceImmediateStop = Boolean(fresh.stopRequestedAt && fresh.stopReason !== 'convergence_halted')
    const inCooldown = (entry: { sessionCloseLastAttemptAt?: number }) => {
      if (!entry.sessionCloseLastAttemptAt || retryBackoffMs <= 0) return false
      if (forceImmediateStop && fresh.stopRequestedAt && entry.sessionCloseLastAttemptAt < fresh.stopRequestedAt) return false
      return now - entry.sessionCloseLastAttemptAt < retryBackoffMs
    }

    const tasks: Promise<void>[] = []

    if (fresh.executionMode === 'paired-remote-federated' || isPairedRemoteHostId(fresh.hostId)) {
      const auditSettled = auditRoundSettledForFinalization(fresh)
      const cleanCoordDispatch = normalizeDispatchId(fresh.coordinatorDispatchId || fresh.coordinator?.handle)
      let remoteCoordRelease: CloseOutcome | undefined
      if (
        cleanCoordDispatch &&
        fresh.autoCloseCompletedSessions !== false &&
        (auditSettled || Boolean(fresh.stopRequestedAt)) &&
        !fresh.coordinator?.sessionCloseStatus
      ) {
        remoteCoordRelease = await runWorkerReleaseOnce(resolveOrcaCliBin(), cleanCoordDispatch, reportDir, invoke)
      }
      if (remoteCoordRelease && !isExternal) {
        const finalRemote = mutateRunMeta(reportDir, (disk) => {
          if (disk.coordinator) {
            applyCloseOutcomeToEntry(disk.coordinator, remoteCoordRelease!, now)
          }
          return true
        })
        options.notify?.(structuredClone(finalRemote))
        return finalRemote
      }
      if (preAwaitSummaryWritten) {
        options.notify?.(structuredClone(fresh))
      }
      return fresh
    }

    if (needsConvergenceHaltNotice(fresh)) {
      const haltSnapshot = structuredClone(fresh)
      tasks.push(
        notifyCoordinatorConvergenceHalt(haltSnapshot, uiLocale, invoke).then((res) => {
          if (res.notifiedAt !== undefined || res.notifyError) {
            haltNotifyOutcome = res
          }
        })
      )
    }

    if (fresh.autoCloseCompletedSessions !== false && !isArchitectureCrossReviewAwaitingReuse(fresh, now)) {
      const auditSettled = auditRoundSettledForFinalization(fresh)
      const freshSnapshot = structuredClone(fresh)

      for (const item of fresh.launched) {
        const sKey = slotKeyOf(item)
        const itemDone = item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled'
        const pendingSelfFix = isReviewerPendingOrRunningSelfFix(fresh, sKey)
        const awaitingLead = isLeadSessionAwaitingConfirmation(fresh, sKey, now)
        const awaitingPlan = isReviewerAwaitingFixPlanConfirmation(fresh, sKey, now)
        const shouldCloseSession = Boolean(
          itemDone &&
          (auditSettled || Boolean(fresh.stopRequestedAt)) &&
          !isPrimaryResultSession(fresh, item) &&
          !pendingSelfFix &&
          !awaitingLead &&
          !awaitingPlan &&
          isClosableSessionEntry(item) &&
          !inCooldown(item)
        )
        // L6: Never run native session cleanup while a previous `worker-release` is still pending cooldown;
        // wait until the release settles into a terminal `sessionCloseStatus`.
        const releaseAwaitingSettlement = Boolean(
          item.sessionCloseDeferredAt !== undefined && !item.sessionCloseStatus
        )
        const eligibleNative = !awaitingLead && !awaitingPlan && isItemEligibleForNativeSessionCleanup(fresh, item, { pendingSelfFix })
        const shouldCleanNative = eligibleNative && (!releaseAwaitingSettlement || shouldCloseSession)
        if (shouldCloseSession || shouldCleanNative) {
          const itemCopy = structuredClone(item)
          tasks.push(
            (async () => {
              let closeRes: CloseOutcome | undefined
              if (shouldCloseSession) {
                closeRes = await closeManagedSession(itemCopy, fresh.workspacePath, invoke, {
                  now,
                  settleGraceMs,
                  forceImmediateStop
                })
                itemCloseOutcomes.set(sKey, closeRes)
              }
              const releaseSettledNow = !releaseAwaitingSettlement || (closeRes !== undefined && closeRes.status !== 'pending')
              if (shouldCleanNative && releaseSettledNow && closeRes?.status !== 'pending') {
                const nativeRes = await cleanupNativeClientSessionForItem(freshSnapshot, itemCopy, {
                  now,
                  pendingSelfFix
                })
                nativeCleanOutcomes.set(sKey, nativeRes)
              }
            })()
          )
        }
      }

      const lc = fresh.leadConfirmation
      if (
        lc &&
        (lc.phase === 'confirmed' || lc.phase === 'unparsed' || lc.phase === 'failed' || lc.phase === 'stopped') &&
        !isReviewerAwaitingFixPlanConfirmation(fresh, lc.slotId, now) &&
        !isPrimaryResultSession(fresh, lc) &&
        isClosableSessionEntry(lc) &&
        !inCooldown(lc)
      ) {
        const leadItem = fresh.launched.find(x => slotKeyOf(x) === lc.slotId)
        const distinctSession = Boolean(
          (lc.dispatchId && lc.dispatchId !== leadItem?.dispatchId) ||
          (lc.launchRef && lc.launchRef !== leadItem?.launchRef)
        )
        if (distinctSession) {
          const lcCopy = structuredClone(lc)
          tasks.push(
            closeManagedSession(lcCopy, fresh.workspacePath, invoke, {
              now,
              settleGraceMs,
              forceImmediateStop
            }).then((res) => {
              leadCloseOutcome = res
            })
          )
        }
      }

      const fp = fresh.fixPlanConfirmation
      if (
        fp &&
        (fp.phase === 'approved' || fp.phase === 'rejected' || fp.phase === 'unparsed' || fp.phase === 'failed' || fp.phase === 'stopped' || fp.phase === 'skipped') &&
        Array.isArray(fp.approvals)
      ) {
        for (const appr of fp.approvals) {
          if (isPrimaryResultSession(fresh, appr) || !isClosableSessionEntry(appr) || inCooldown(appr)) continue
          const matchedItem = fresh.launched.find(x => slotKeyOf(x) === appr.slotId)
          const distinctSession = Boolean(
            (appr.dispatchId && appr.dispatchId !== matchedItem?.dispatchId) ||
            (appr.launchRef && appr.launchRef !== matchedItem?.launchRef)
          )
          if (distinctSession) {
            const apprCopy = structuredClone(appr)
            tasks.push(
              closeManagedSession(apprCopy, fresh.workspacePath, invoke, {
                now,
                settleGraceMs,
                forceImmediateStop
              }).then((res) => {
                planCloseOutcomes.set(appr.slotId, res)
              })
            )
          }
        }
      }

      if (Array.isArray(fresh.fixHandoff?.queue)) {
        for (const step of fresh.fixHandoff.queue) {
          if (
            (step.phase === 'fixed' || step.phase === 'skipped' || step.phase === 'halted' || step.phase === 'failed' || step.phase === 'stopped') &&
            !isPrimaryResultSession(fresh, step) &&
            isClosableSessionEntry(step) &&
            !inCooldown(step)
          ) {
            const stepKey = slotKeyOf(step)
            const stepCopy = structuredClone(step)
            tasks.push(
              closeManagedSession(stepCopy, fresh.workspacePath, invoke, {
                now,
                settleGraceMs,
                forceImmediateStop
              }).then((res) => {
                fixStepCloseOutcomes.set(stepKey, res)
              })
            )
          }
        }
      }
    }

    if (tasks.length > 0) {
      await Promise.all(tasks)
    }

    const hasPostAwaitChanges =
      itemCloseOutcomes.size > 0 ||
      fixStepCloseOutcomes.size > 0 ||
      planCloseOutcomes.size > 0 ||
      Boolean(leadCloseOutcome) ||
      nativeCleanOutcomes.size > 0 ||
      Boolean(haltNotifyOutcome)
    if (!preAwaitSummaryWritten && !hasPostAwaitChanges) {
      return fresh
    }

    const mergePostAwaitIntoRun = (target: Run): void => {
      let closedAnything = false
      for (const [slotKey, outcome] of itemCloseOutcomes.entries()) {
        const targetItem = target.launched.find(x => slotKeyOf(x) === slotKey)
        if (targetItem) {
          if (applyCloseOutcomeToEntry(targetItem, outcome, now)) closedAnything = true
        }
      }
      if (Array.isArray(target.fixHandoff?.queue)) {
        for (const [slotKey, outcome] of fixStepCloseOutcomes.entries()) {
          const targetStep = target.fixHandoff.queue.find(s => slotKeyOf(s) === slotKey)
          if (targetStep) {
            if (applyCloseOutcomeToEntry(targetStep, outcome, now)) closedAnything = true
          }
        }
      }
      if (leadCloseOutcome && target.leadConfirmation) {
        if (applyCloseOutcomeToEntry(target.leadConfirmation, leadCloseOutcome, now)) closedAnything = true
      }
      if (planCloseOutcomes.size > 0 && Array.isArray(target.fixPlanConfirmation?.approvals)) {
        for (const [slotKey, outcome] of planCloseOutcomes.entries()) {
          const dstAppr = target.fixPlanConfirmation.approvals.find(a => a.slotId === slotKey)
          if (dstAppr) {
            if (applyCloseOutcomeToEntry(dstAppr, outcome, now)) closedAnything = true
          }
        }
      }
      for (const [slotKey, outcome] of nativeCleanOutcomes.entries()) {
        const targetItem = target.launched.find(x => slotKeyOf(x) === slotKey)
        if (targetItem && targetItem.nativeSessionCleanedAt === undefined) {
          applyNativeCleanOutcomeToEntry(targetItem, outcome)
        }
      }
      if (haltNotifyOutcome && target.convergenceHalted) {
        if (haltNotifyOutcome.notifiedAt !== undefined) {
          target.convergenceHalted.notifiedAt = haltNotifyOutcome.notifiedAt
          delete target.convergenceHalted.notifyError
        } else if (haltNotifyOutcome.notifyError) {
          target.convergenceHalted.notifyError = haltNotifyOutcome.notifyError
        }
      }
      const counts = countClosedSessions(target)
      target.sessionsClosedCount = counts.closed
      if (closedAnything && counts.closed > 0) {
        target.sessionsClosedAt = now
        const refreshedDocs = writeRunSummaryArtifacts(target, uiLocale, { updateLatest: options.updateLatest })
        target.summaryDocPath = refreshedDocs.summaryDocPath
        target.historyDocPath = refreshedDocs.historyDocPath
        target.summaryUpdatedAt = Math.max(refreshedDocs.updatedAt, latestEvidenceTimestamp(target))
        target.summaryFingerprint = refreshedDocs.summaryFingerprint
      } else if (!target.summaryDocPath && preAwaitDocs) {
        target.summaryDocPath = preAwaitDocs.summaryDocPath
        target.historyDocPath = preAwaitDocs.historyDocPath
        target.summaryUpdatedAt = Math.max(preAwaitDocs.updatedAt, latestEvidenceTimestamp(target))
        target.summaryFingerprint = preAwaitDocs.summaryFingerprint
      } else if (preAwaitDocs && target.summaryFingerprint !== preAwaitDocs.summaryFingerprint) {
        target.summaryFingerprint = preAwaitDocs.summaryFingerprint
      }
    }

    let finalRun: Run
    if (isExternal) {
      // M4: Re-read latest external state from disk before merging post-await outcomes.
      finalRun = reconcileExternalRunState(fresh)
      if (hasPostAwaitChanges) {
        mergePostAwaitIntoRun(finalRun)
        writeExternalRunSidecar(finalRun)
      }
    } else if (hasPostAwaitChanges) {
      // M4: Re-read latest run-meta.json under .status.lock + CAS and merge ONLY finalization fields,
      // preserving any concurrent fixHandoff, patchPath, revertedAt, stopRequestedAt, and fixHistory writes.
      finalRun = mutateRunMeta(reportDir, (disk) => {
        mergePostAwaitIntoRun(disk)
        return true
      })
    } else {
      finalRun = fresh
    }

    options.notify?.(structuredClone(finalRun))
    return finalRun
  } finally {
    finalizeLock.release()
  }
}

export function signOffReviewRun(options: {
  clientRequestId: string
  runId: string
  round: number
  reason?: string
  fallbackRun?: Run | null
  uiLocale?: SupportedUiLocale
  now?: number
}): Run {
  const uiLocale: SupportedUiLocale = options.uiLocale ?? 'en'
  const now = options.now ?? Date.now()
  const isExternal = options.clientRequestId.startsWith('external-')
  const current = isExternal
    ? (options.fallbackRun ? reconcileExternalRunState(options.fallbackRun) : null)
    : (reconcileRunStatus(options.clientRequestId) ?? options.fallbackRun ?? null)
  if (!current) {
    throw Error('Review run not found for sign-off')
  }
  if (current.runId !== options.runId || current.round !== options.round) {
    throw Error('Sign-off target does not match the active runId and round')
  }
  const cleanReason = typeof options.reason === 'string' && options.reason.trim()
    ? options.reason.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 300)
    : undefined

  const currentGate = evaluateGate(current)
  if (currentGate.reason === 'userSignedOff' && current.userSignOff?.runId === current.runId && current.userSignOff?.round === current.round) {
    return current
  }
  if (currentGate.verdict !== 'NEEDS_SIGN_OFF') {
    throw Error(`Run verdict is ${currentGate.verdict}; only NEEDS_SIGN_OFF runs can be signed off`)
  }
  const signOffRecord: CrUserSignOff = {
    runId: current.runId,
    round: current.round,
    signedOffAt: now,
    ...(cleanReason ? { reason: cleanReason } : {}),
    previousReason: currentGate.reason === 'authorRejectedFindings' ? 'authorRejectedFindings' : 'manualSignOffRequired',
    signedOffBlockingCount: currentGate.blocking,
    signedOffLowCount: currentGate.low
  }

  if (isExternal) {
    const updated = structuredClone(current)
    updated.userSignOff = signOffRecord
    summarize(updated)
    const docs = writeRunSummaryArtifacts(updated, uiLocale)
    updated.summaryDocPath = docs.summaryDocPath
    updated.historyDocPath = docs.historyDocPath
    updated.summaryUpdatedAt = Math.max(docs.updatedAt, latestEvidenceTimestamp(updated))
    updated.summaryFingerprint = docs.summaryFingerprint
    writeExternalRunSidecar(updated)
    return updated
  }

  return mutateRunMeta(current.reportDir, (disk) => {
    if (disk.runId !== options.runId || disk.round !== options.round) {
      throw Error('Sign-off target does not match persisted run metadata')
    }
    const diskGate = evaluateGate(disk)
    if (diskGate.reason === 'userSignedOff' && disk.userSignOff?.runId === disk.runId && disk.userSignOff?.round === disk.round) {
      return false
    }
    if (diskGate.verdict !== 'NEEDS_SIGN_OFF') {
      throw Error(`Run verdict is ${diskGate.verdict}; only NEEDS_SIGN_OFF runs can be signed off`)
    }
    disk.userSignOff = {
      ...signOffRecord,
      previousReason: diskGate.reason === 'authorRejectedFindings' ? 'authorRejectedFindings' : 'manualSignOffRequired',
      signedOffBlockingCount: diskGate.blocking,
      signedOffLowCount: diskGate.low
    }
    summarize(disk)
    const docs = writeRunSummaryArtifacts(disk, uiLocale)
    disk.summaryDocPath = docs.summaryDocPath
    disk.historyDocPath = docs.historyDocPath
    disk.summaryUpdatedAt = Math.max(docs.updatedAt, latestEvidenceTimestamp(disk))
    disk.summaryFingerprint = docs.summaryFingerprint
    return true
  })
}

const VALID_FINDING_DECISION_ACTIONS = new Set<UserFindingDecisionAction>([
  'to_fix',
  'rejected',
  'accepted_risk',
  'reset'
])

function isLatestRunInBucket(run: Run, reportDir: string): boolean {
  if (run.fixHandoff?.nextRunId || run.architectureCrossReview?.nextRunId) return false
  const bucketDir = path.dirname(reportDir)
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(bucketDir, { withFileTypes: true })
  } catch {
    return true
  }
  const isoPrefixRe = /^\d{8}T\d{6,9}Z/
  const curHasIso = isoPrefixRe.test(run.runId)
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name === run.runId || ent.name.startsWith('.')) continue
    const siblingDir = path.join(bucketDir, ent.name)
    const siblingMetaPath = path.join(siblingDir, 'run-meta.json')
    const metaStat = fs.lstatSync(siblingMetaPath, { throwIfNoEntry: false })
    if (metaStat?.isFile()) {
      try {
        const siblingMeta = readJson(siblingMetaPath) as Partial<Run>
        const siblingStart = resolveActiveRunStartedAt(siblingMeta)
        const currentStart = resolveActiveRunStartedAt(run)
        if (siblingStart > currentStart) {
          return false
        }
        if (siblingMeta.previousRunId === run.runId) {
          return false
        }
        if (siblingStart > 0 && siblingStart < currentStart) {
          continue
        }
      } catch {
        // Fall through to lexicographical check
      }
    }
    const siblingSummaryStat = fs.lstatSync(path.join(siblingDir, 'review-summary.md'), { throwIfNoEntry: false })
    if (
      (metaStat?.isFile() || siblingSummaryStat?.isFile()) &&
      curHasIso &&
      isoPrefixRe.test(ent.name) &&
      ent.name > run.runId
    ) {
      return false
    }
  }
  return true
}

function computeResetBaselineEntry(
  run: Run,
  reportDir: string,
  currentLedger: CrFindingsLedger,
  issueId: string,
  nowIso: string
): LedgerFindingEntry | undefined {
  const sanitized = structuredClone(currentLedger)
  const target = sanitized.entries.find(e => e.issueId === issueId)
  if (!target) return undefined
  target.validity = 'pending'
  delete target.validityActor
  delete target.validityReason
  delete target.counterEvidence
  delete target.withdrawnWithEvidence
  target.disposition = 'none'
  delete target.dispositionActor
  delete target.dispositionReason

  let previousLedger: CrFindingsLedger | null = null
  if (run.previousRunId) {
    const safePrev = path.basename(run.previousRunId)
    if (safePrev && safePrev === run.previousRunId && safePrev !== '.' && safePrev !== '..') {
      previousLedger = readFindingsLedger(path.join(path.dirname(reportDir), safePrev))
    }
  }
  const { reports, fixes } = collectRunLedgerInputs(run, reportDir)
  const allReportsReady = run.launched.length > 0 && run.launched.every(x => x.stage === 'reportReady')
  const rebuilt = buildOrReconcileFindingsLedger({
    runId: run.runId,
    round: Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1,
    ...(run.previousRunId ? { previousRunId: run.previousRunId } : {}),
    previousLedger,
    existingLedger: sanitized,
    reports,
    fixes,
    allReportsReady,
    nowIso
  })
  return rebuilt.entries.find(e => e.issueId === issueId)
}

export function setRunFindingDecision(options: {
  clientRequestId: string
  runId: string
  round: number
  issueId: string
  action: UserFindingDecisionAction
  reason?: string
  fallbackRun?: Run | null
  uiLocale?: SupportedUiLocale
  now?: number
}): Run {
  const uiLocale: SupportedUiLocale = options.uiLocale ?? 'en'
  const now = options.now ?? Date.now()
  const nowIso = new Date(now).toISOString()

  if (!options.clientRequestId || typeof options.clientRequestId !== 'string') {
    throw Error('Missing clientRequestId for finding decision')
  }
  if (!options.runId || typeof options.runId !== 'string') {
    throw Error('Missing runId for finding decision')
  }
  if (!Number.isSafeInteger(options.round) || options.round < 1) {
    throw Error('Invalid round for finding decision')
  }
  if (!options.issueId || typeof options.issueId !== 'string') {
    throw Error('Missing issueId for finding decision')
  }
  if (!VALID_FINDING_DECISION_ACTIONS.has(options.action)) {
    throw Error(`Unsupported finding decision action: ${String(options.action)}`)
  }

  const isExternal = options.clientRequestId.startsWith('external-')
  const current = isExternal
    ? (options.fallbackRun ? reconcileExternalRunState(options.fallbackRun) : null)
    : (reconcileRunStatus(options.clientRequestId) ?? options.fallbackRun ?? null)
  if (!current) {
    throw Error('Review run not found for finding decision')
  }
  if (current.runId !== options.runId || current.round !== options.round) {
    throw Error('Finding decision target does not match the active runId and round')
  }
  if (isRunActive(current) || evaluateGate(current).verdict === 'IN_PROGRESS') {
    throw Error('Cannot triage findings while a review run is actively in progress')
  }

  const reportDir = assertReportDirInsideRoot(current.reportDir)
  const applyOnRun = (target: Run): void => {
    let currentLedger = readFindingsLedger(reportDir)
    if (!currentLedger) {
      currentLedger = syncRunFindingsLedger(target, reportDir, { force: false, nowIso }).ledger
    }
    if (!currentLedger || currentLedger.entries.length === 0) {
      throw Error('Findings ledger not found for this run')
    }
    const normalizedIssueId = options.issueId.trim().toUpperCase()
    const resetBaseline =
      options.action === 'reset'
        ? computeResetBaselineEntry(target, reportDir, currentLedger, normalizedIssueId, nowIso)
        : undefined
    const updatedLedger = applyUserFindingDecision(currentLedger, {
      issueId: normalizedIssueId,
      action: options.action,
      reason: options.reason,
      nowIso,
      resetBaseline,
      expectedSlots: target.expected
    })
    writeFindingsLedger(reportDir, updatedLedger)
    target.findingsLedger = updatedLedger
    summarize(target)
    const updateLatest = isLatestRunInBucket(target, reportDir)
    const docs = writeRunSummaryArtifacts(target, uiLocale, { updateLatest })
    target.summaryDocPath = docs.summaryDocPath
    target.historyDocPath = docs.historyDocPath
    target.summaryUpdatedAt = Math.max(docs.updatedAt, latestEvidenceTimestamp(target))
    target.summaryFingerprint = docs.summaryFingerprint
  }

  if (isExternal) {
    const updated = structuredClone(current)
    applyOnRun(updated)
    writeExternalRunSidecar(updated)
    return updated
  }

  return mutateRunMeta(reportDir, (disk) => {
    if (disk.runId !== options.runId || disk.round !== options.round) {
      throw Error('Finding decision target does not match persisted run metadata')
    }
    if (isRunActive(disk) || evaluateGate(disk).verdict === 'IN_PROGRESS') {
      throw Error('Cannot triage findings while a review run is actively in progress')
    }
    applyOnRun(disk)
    return true
  })
}
