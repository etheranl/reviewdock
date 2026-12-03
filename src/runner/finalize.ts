import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { tryAcquireExclusiveLock } from '../lock'
import type {
  AgentId,
  CrFixHandoffState,
  CrStopReviewResult,
  LiveAgentState,
  SessionCloseStatus,
  StopCoordinatorDelivery,
  SupportedUiLocale
} from '../protocol'
import { reviewDocStrings } from '../review-i18n'
import { itemNeedsSelfFix, summarize } from './gate'
import {
  assertReportDirInsideRoot,
  execute,
  FINALIZE_LOCK_TTL_MS,
  readStopRequested,
  REPORT_LANGUAGE_NAMES,
  resolveOrcaCliBin,
  writeExternalRunSidecar,
  writeStopRequested
} from './paths'
import { isReportActivelyBeingWritten, recomputeRunDedupedFindings } from './report-parse'
import {
  reconcileExternalRunState,
  reconcileRunStatus,
  resolveOrchestrationTarget
} from './reconcile'
import { mutateRunMeta } from './run-store'
import { isSingleAuthorCoordinatorFix } from './spec'
import {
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

  const activeItems = targetRun.launched.filter(
    item => item.status === 'pending' || item.status === 'unknown' || (item.status === 'accepted' && item.stage !== 'reportReady')
  )
  const sharedChat = targetRun.coordinator?.strategy === 'focused-chat'
  const awaitingDispatch = !targetRun.dispatchSettled && !targetRun.dispatchMode
  if (!readStopRequested(reportDir)) {
    writeStopRequested(reportDir, requestedAt, targetRun.stopNotifiedAgents || [], [], { reason: 'user' })
  }

  const notified: AgentId[] = []
  const aborted: AgentId[] = []
  const failed: { agent: AgentId; reason: string }[] = []
  const deferredToCoordinator: AgentId[] = []
  const deferredFixersToCoordinator: AgentId[] = []
  const resolvedCoordinatorTarget =
    targetRun.dispatchMode === 'orchestrated' && targetRun.coordinator?.handle
      ? resolveOrchestrationTarget({ launchRef: targetRun.coordinator.handle })
      : null

  await Promise.all(
    activeItems.map(async (item) => {
      // 共用聊天中已派发的子评审直接 worker-stop；尚未回传 dispatchId 的归入主控停止通知队列（M9）。
      if (sharedChat && !item.dispatchId) {
        if (resolvedCoordinatorTarget) deferredToCoordinator.push(item.agent)
        return
      }
      if (awaitingDispatch && !item.dispatchId) return
      if (typeof item.dispatchId === 'string' && item.dispatchId.trim()) {
        const cleanDispatch = item.dispatchId.trim().replace(/^dispatch:/, '')
        if (/^[a-zA-Z0-9._:-]+$/.test(cleanDispatch)) {
          try {
            const { stdout, stderr } = await invoke(
              cli,
              ['orchestration', 'worker-stop', '--environment', 'local', '--dispatch', cleanDispatch, '--json'],
              targetRun.workspacePath
            )
            let ok = true
            try {
              const parsed = JSON.parse(stdout || stderr) as { ok?: boolean }
              if (parsed && typeof parsed.ok === 'boolean') ok = parsed.ok
            } catch { /* non-JSON exit 0 */ }
            if (ok) {
              aborted.push(item.agent)
              return
            }
          } catch {
            // Fall through to orchestration send / terminal send fallback.
          }
        }
      }

      // L11: Stop only explicitly bound handles (dispatchId / launchRef / coordinator.handle) — never guess sessions by title.
      const resolved = resolveOrchestrationTarget(item)
      if (!resolved) {
        if (resolvedCoordinatorTarget) {
          deferredToCoordinator.push(item.agent)
          return
        }
        failed.push({
          agent: item.agent,
          reason: 'No active Orca session handle found for this reviewer'
        })
        return
      }

      const promptFile = path.join(reportDir, `stop-prompt-${item.agent}-${requestedAt}-${randomUUID().slice(0, 8)}.md`)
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

      if (delivered) notified.push(item.agent)
      else failed.push({ agent: item.agent, reason: lastReason || 'Failed to deliver stop directive' })
    })
  )

  const hadActiveFix = Boolean(
    targetRun.fixHandoff &&
    (targetRun.fixHandoff.phase === 'fixing' || targetRun.fixHandoff.phase === 'fixApplied' || targetRun.fixHandoff.phase === 'reReviewTriggered')
  )
  if (hadActiveFix && targetRun.fixHandoff) {
    const fix = targetRun.fixHandoff
    const activeFixSteps: Array<{ agent: AgentId; reportPath: string; dispatchId?: string; launchRef?: string }> =
      Array.isArray(fix.queue) && fix.queue.length > 0
        ? (() => {
            const fixingSteps = fix.queue.filter(s => s.phase === 'fixing')
            if (fixingSteps.length > 0) return fixingSteps
            const firstQueued = fix.queue.find(s => s.phase === 'queued')
            return firstQueued ? [firstQueued] : []
          })()
        : [{ agent: fix.fixer, reportPath: fix.reportPath, dispatchId: fix.dispatchId, launchRef: fix.launchRef }]

    for (const step of activeFixSteps) {
      const launchedMatch = targetRun.launched.find(x => x.agent === step.agent)
      const effDispatchId =
        step.dispatchId ||
        (fix.fixer === step.agent ? fix.dispatchId : undefined) ||
        launchedMatch?.dispatchId
      const effLaunchRef =
        step.launchRef ||
        (fix.fixer === step.agent ? fix.launchRef : undefined) ||
        launchedMatch?.launchRef

      if (sharedChat && !effDispatchId) {
        if (resolvedCoordinatorTarget) deferredFixersToCoordinator.push(step.agent)
        continue
      }
      let stoppedViaWorkerStop = false
      if (targetRun.dispatchMode === 'orchestrated' && typeof effDispatchId === 'string' && effDispatchId.trim()) {
        const cleanDispatch = effDispatchId.trim().replace(/^dispatch:/, '')
        if (/^[a-zA-Z0-9._:-]+$/.test(cleanDispatch)) {
          if (aborted.includes(step.agent)) {
            stoppedViaWorkerStop = true
          } else {
            try {
              const { stdout, stderr } = await invoke(
                cli,
                ['orchestration', 'worker-stop', '--environment', 'local', '--dispatch', cleanDispatch, '--json'],
                targetRun.workspacePath
              )
              let stoppedOk = true
              try {
                const parsed = JSON.parse(stdout || stderr) as { ok?: boolean }
                if (parsed && typeof parsed.ok === 'boolean') stoppedOk = parsed.ok
              } catch { /* exit 0 */ }
              if (stoppedOk) {
                aborted.push(step.agent)
                stoppedViaWorkerStop = true
              }
            } catch {
              // Fall through to orchestration send / terminal send fallback.
            }
          }
        }
      }

      if (stoppedViaWorkerStop) continue

      const resolvedFix = resolveOrchestrationTarget({ dispatchId: effDispatchId, launchRef: effLaunchRef })
      if (!resolvedFix) {
        if (resolvedCoordinatorTarget) {
          deferredFixersToCoordinator.push(step.agent)
        } else if (!failed.some(f => f.agent === step.agent)) {
          failed.push({ agent: step.agent, reason: 'No active Orca session handle found for this fixer' })
        }
        continue
      }

      const stepFixState: CrFixHandoffState = { ...fix, fixer: step.agent, reportPath: step.reportPath }
      const fixPromptFile = path.join(reportDir, `stop-fix-${step.agent}-${requestedAt}-${randomUUID().slice(0, 8)}.md`)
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
        if (!notified.includes(step.agent)) notified.push(step.agent)
      } else if (!failed.some(f => f.agent === step.agent)) {
        failed.push({ agent: step.agent, reason: lastReason || 'Failed to deliver stop directive to fixer' })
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
        const coordArgs = resolvedCoordinatorTarget.isTerminal
          ? ['terminal', 'send', '--environment', 'local', '--terminal', resolvedCoordinatorTarget.target, '--text', coordStopMsg, '--enter', '--json']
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
      for (const agent of [...deferredToCoordinator, ...deferredFixersToCoordinator]) {
        if (!aborted.includes(agent) && !notified.includes(agent)) notified.push(agent)
      }
      for (const item of activeItems) {
        if (!aborted.includes(item.agent) && !notified.includes(item.agent) && !failed.some(f => f.agent === item.agent)) {
          notified.push(item.agent)
        }
      }
    } else {
      const unreached = [...deferredToCoordinator, ...deferredFixersToCoordinator]
      if (unreached.length === 0 && targetRun.coordinator?.agent) {
        unreached.push(targetRun.coordinator.agent)
      }
      for (const agent of unreached) {
        if (!aborted.includes(agent) && !notified.includes(agent) && !failed.some(f => f.agent === agent)) {
          failed.push({ agent, reason: coordReason || 'Failed to deliver stop directive to coordinator' })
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

  const metaPath = path.join(reportDir, 'run-meta.json')
  let updatedRun: Run = targetRun
  if (fs.lstatSync(metaPath, { throwIfNoEntry: false })?.isFile() && !targetRun.clientRequestId.startsWith('external-')) {
    const refreshed = reconcileRunStatus(targetRun.clientRequestId)
    if (refreshed) updatedRun = refreshed
  } else {
    updatedRun.revision = Math.max(updatedRun.revision + 1, Math.floor(requestedAt) * 10 + 1)
    summarize(updatedRun)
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
  opts?: { now?: number; settleGraceMs?: number }
): Promise<{ status: SessionCloseStatus | 'pending'; error?: string }> {
  const cli = resolveOrcaCliBin()
  const now = opts?.now ?? Date.now()
  const settleGraceMs = opts?.settleGraceMs ?? DEFAULT_WORKER_RELEASE_SETTLE_GRACE_MS
  const ref = typeof entry.launchRef === 'string' ? entry.launchRef.trim() : ''
  const hasTermRef = /^term_[a-zA-Z0-9._-]+$/.test(ref)

  const runWorkerRelease = async (cleanDispatch: string): Promise<{ status: SessionCloseStatus | 'pending'; error?: string }> => {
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

  if (typeof entry.dispatchId === 'string' && entry.dispatchId.trim()) {
    const cleanDispatch = entry.dispatchId.trim().replace(/^dispatch:/, '')
    if (/^[a-zA-Z0-9._:-]+$/.test(cleanDispatch)) {
      const first = await runWorkerRelease(cleanDispatch)
      if (first.status !== 'pending') return first

      const deferredSince = entry.sessionCloseDeferredAt ?? now
      const nextAttempts = (entry.sessionCloseAttempts ?? 0) + 1
      if (now - deferredSince < settleGraceMs && nextAttempts < MAX_WORKER_RELEASE_ATTEMPTS) {
        return first
      }

      // L3 + L-3: Defer force worker-stop while the reviewer's report file is still being actively streamed.
      if (isReportActivelyBeingWritten(entry.reportPath, now, entry)) {
        return { status: 'pending', error: 'Report file is still actively being written; deferring worker-stop' }
      }

      // Grace period elapsed while the completed sub-reviewer remained ready/active:
      // stop the settled-report worker first, then release it cleanly.
      try {
        await invoke(
          cli,
          ['orchestration', 'worker-stop', '--environment', 'local', '--dispatch', cleanDispatch, '--json'],
          cwd
        )
      } catch {
        // Ignore stop errors and still attempt release / terminal fallback.
      }
      const second = await runWorkerRelease(cleanDispatch)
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

function isReviewerPendingOrRunningSelfFix(run: Run, agent: AgentId): boolean {
  if (run.stopRequestedAt) return false
  if (run.convergenceHalted) return false
  // Under Single-Author coordinator fix mode, background reviewer workers are strictly read-only
  // across ALL rounds and never execute self-fix, even when the coordinator uses the same agent type.
  if (run.fixHandoff?.owner === 'originalSession' || isSingleAuthorCoordinatorFix(run)) return false
  if (Array.isArray(run.fixHandoff?.queue)) {
    const step = run.fixHandoff.queue.find(s => s.agent === agent)
    if (step && (step.phase === 'queued' || step.phase === 'fixing')) return true
  } else if (run.fixHandoff?.phase === 'fixing' && run.fixHandoff.fixer === agent) {
    return true
  }
  const originLineup = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  if (
    run.dispatchMode === 'orchestrated' &&
    run.allowDirectFixAndReReview &&
    !run.fixHandoff &&
    !isSingleAuthorCoordinatorFix(run) &&
    originLineup.length >= 2 &&
    run.round < run.maxRounds
  ) {
    const item = run.launched.find(x => x.agent === agent)
    if (item && itemNeedsSelfFix(item, run)) {
      const fixDoneStat = fs.lstatSync(path.join(run.reportDir, `fix-summary-${agent}.md`), { throwIfNoEntry: false })
      if (!(fixDoneStat?.isFile() && fixDoneStat.size > 0)) return true
    }
  }
  return false
}

export function markManagedAncestorStopped(
  pointerRun: Run | null,
  externalRun: Run,
  notified: AgentId[],
  aborted: AgentId[]
): Run | null {
  if (!pointerRun || pointerRun.stopRequestedAt) return pointerRun
  if (path.dirname(pointerRun.reportDir) !== path.dirname(externalRun.reportDir)) return pointerRun
  if (pointerRun.dispatchMode !== 'orchestrated' || !pointerRun.allowDirectFixAndReReview || !pointerRun.fixHandoff) {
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

export function needsPostReviewFinalization(run: Run | null): boolean {
  if (!run || !run.dispatchSettled) return false
  if (needsConvergenceHaltNotice(run)) return true
  const auditSettled = auditRoundSettledForFinalization(run)
  const hasStopReadyReport = Boolean(run.stopRequestedAt && run.launched.some(x => x.stage === 'reportReady'))
  const hasSettledFixStep = Boolean(
    run.fixHandoff?.queue?.some(s => s.phase === 'fixed' || s.phase === 'skipped' || s.phase === 'halted' || s.phase === 'failed') ||
    (run.fixHandoff && !run.fixHandoff.queue?.length && (run.fixHandoff.phase === 'fixApplied' || run.fixHandoff.phase === 'reReviewTriggered' || run.fixHandoff.phase === 'completed' || run.fixHandoff.phase === 'skipped' || run.fixHandoff.phase === 'halted' || run.fixHandoff.phase === 'failed' || run.fixHandoff.phase === 'stopped'))
  )
  if (!auditSettled && !hasStopReadyReport && !hasSettledFixStep) return false

  const evidenceTs = latestEvidenceTimestamp(run)
  if (!run.summaryDocPath || (evidenceTs > 0 && evidenceTs > (run.summaryUpdatedAt || 0))) {
    return true
  }

  if (run.autoCloseCompletedSessions !== false) {
    for (const item of run.launched) {
      const itemDone = item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled'
      if (
        itemDone &&
        (auditSettled || (run.stopRequestedAt && item.stage === 'reportReady')) &&
        !isPrimaryResultSession(run, item) &&
        !isReviewerPendingOrRunningSelfFix(run, item.agent) &&
        isClosableSessionEntry(item)
      ) {
        return true
      }
    }
    if (Array.isArray(run.fixHandoff?.queue)) {
      for (const step of run.fixHandoff.queue) {
        if ((step.phase === 'fixed' || step.phase === 'skipped' || step.phase === 'halted' || step.phase === 'failed') && !isPrimaryResultSession(run, step) && isClosableSessionEntry(step)) {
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
  if (!current || !needsPostReviewFinalization(current)) return current

  const reportDir = assertReportDirInsideRoot(current.reportDir)
  // M5: Stale-recoverable exclusive lock with pid + token + expiresAt
  const finalizeLock = tryAcquireExclusiveLock(path.join(reportDir, '.finalize.lock'), FINALIZE_LOCK_TTL_MS)
  if (!finalizeLock) return current

  try {
    let fresh = isExternal ? reconcileExternalRunState(current) : (reconcileRunStatus(current.clientRequestId) ?? current)
    if (!needsPostReviewFinalization(fresh)) return fresh

    const evidenceTs = latestEvidenceTimestamp(fresh)
    const needsSummaryWrite = !fresh.summaryDocPath || (evidenceTs > 0 && evidenceTs > (fresh.summaryUpdatedAt || 0))

    // Step 1: Always recompute deduplicated findings & persist concise review-summary.md + LATEST-SUMMARY.md + HISTORY.md BEFORE closing any tab!
    let preAwaitSummaryWritten = false
    let preAwaitDocs: { summaryDocPath: string; historyDocPath: string; updatedAt: number } | undefined
    if (needsSummaryWrite) {
      recomputeRunDedupedFindings(fresh)
      preAwaitDocs = writeRunSummaryArtifacts(fresh, uiLocale)
      preAwaitSummaryWritten = true
      if (isExternal) {
        fresh.summaryDocPath = preAwaitDocs.summaryDocPath
        fresh.historyDocPath = preAwaitDocs.historyDocPath
        fresh.summaryUpdatedAt = Math.max(preAwaitDocs.updatedAt, evidenceTs)
        fresh.sessionsClosedCount = countClosedSessions(fresh).closed
        writeExternalRunSidecar(fresh)
      } else {
        fresh = mutateRunMeta(reportDir, (disk) => {
          recomputeRunDedupedFindings(disk)
          disk.summaryDocPath = preAwaitDocs!.summaryDocPath
          disk.historyDocPath = preAwaitDocs!.historyDocPath
          disk.summaryUpdatedAt = Math.max(preAwaitDocs!.updatedAt, latestEvidenceTimestamp(disk))
          disk.sessionsClosedCount = countClosedSessions(disk).closed
          return true
        })
      }
    }

    // Step 2: Run async CLI operations (close completed worker sessions + mechanical convergence halt coordinator notice)
    // WITHOUT holding `.status.lock` and WITHOUT directly writing the stale pre-await `fresh` snapshot back afterwards (M4).
    type CloseOutcome = { status: SessionCloseStatus | 'pending'; error?: string }
    const itemCloseOutcomes = new Map<AgentId, CloseOutcome>()
    const fixStepCloseOutcomes = new Map<AgentId, CloseOutcome>()
    let haltNotifyOutcome: { notifiedAt?: number; notifyError?: string } | undefined

    const inCooldown = (entry: { sessionCloseLastAttemptAt?: number }) =>
      Boolean(entry.sessionCloseLastAttemptAt && retryBackoffMs > 0 && now - entry.sessionCloseLastAttemptAt < retryBackoffMs)

    const tasks: Promise<void>[] = []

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

    if (fresh.autoCloseCompletedSessions !== false) {
      const auditSettled = auditRoundSettledForFinalization(fresh)

      for (const item of fresh.launched) {
        const itemDone = item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled'
        if (
          itemDone &&
          (auditSettled || (fresh.stopRequestedAt && item.stage === 'reportReady')) &&
          !isPrimaryResultSession(fresh, item) &&
          !isReviewerPendingOrRunningSelfFix(fresh, item.agent) &&
          isClosableSessionEntry(item) &&
          !inCooldown(item)
        ) {
          const itemCopy = structuredClone(item)
          tasks.push(
            closeManagedSession(itemCopy, fresh.workspacePath, invoke, { now, settleGraceMs }).then((res) => {
              itemCloseOutcomes.set(item.agent, res)
            })
          )
        }
      }

      if (Array.isArray(fresh.fixHandoff?.queue)) {
        for (const step of fresh.fixHandoff.queue) {
          if (
            (step.phase === 'fixed' || step.phase === 'skipped' || step.phase === 'halted' || step.phase === 'failed') &&
            !isPrimaryResultSession(fresh, step) &&
            isClosableSessionEntry(step) &&
            !inCooldown(step)
          ) {
            const stepCopy = structuredClone(step)
            tasks.push(
              closeManagedSession(stepCopy, fresh.workspacePath, invoke, { now, settleGraceMs }).then((res) => {
                fixStepCloseOutcomes.set(step.agent, res)
              })
            )
          }
        }
      }
    }

    if (tasks.length > 0) {
      await Promise.all(tasks)
    }

    const hasPostAwaitChanges = itemCloseOutcomes.size > 0 || fixStepCloseOutcomes.size > 0 || Boolean(haltNotifyOutcome)
    if (!preAwaitSummaryWritten && !hasPostAwaitChanges) {
      return fresh
    }

    const applyCloseToEntry = (
      entry: {
        sessionCloseStatus?: SessionCloseStatus
        sessionClosedAt?: number
        sessionCloseError?: string
        sessionCloseDeferredAt?: number
        sessionCloseLastAttemptAt?: number
        sessionCloseAttempts?: number
      },
      res: CloseOutcome
    ): boolean => {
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

    const mergePostAwaitIntoRun = (target: Run): void => {
      let closedAnything = false
      for (const [agent, outcome] of itemCloseOutcomes.entries()) {
        const targetItem = target.launched.find(x => x.agent === agent)
        if (targetItem) {
          if (applyCloseToEntry(targetItem, outcome)) closedAnything = true
        }
      }
      if (Array.isArray(target.fixHandoff?.queue)) {
        for (const [agent, outcome] of fixStepCloseOutcomes.entries()) {
          const targetStep = target.fixHandoff.queue.find(s => s.agent === agent)
          if (targetStep) {
            if (applyCloseToEntry(targetStep, outcome)) closedAnything = true
          }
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
        const refreshedDocs = writeRunSummaryArtifacts(target, uiLocale)
        target.summaryDocPath = refreshedDocs.summaryDocPath
        target.historyDocPath = refreshedDocs.historyDocPath
        target.summaryUpdatedAt = Math.max(refreshedDocs.updatedAt, latestEvidenceTimestamp(target))
      } else if (!target.summaryDocPath && preAwaitDocs) {
        target.summaryDocPath = preAwaitDocs.summaryDocPath
        target.historyDocPath = preAwaitDocs.historyDocPath
        target.summaryUpdatedAt = Math.max(preAwaitDocs.updatedAt, latestEvidenceTimestamp(target))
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
