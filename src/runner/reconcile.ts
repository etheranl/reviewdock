import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { isOwnerInstanceAlive, tryAcquireExclusiveLock } from '../lock'
import type {
  AgentId,
  CrFixStep,
  LiveAgentState
} from '../protocol'
import {
  COORDINATOR_STATE_FILENAME,
  readCoordinatorState,
  resolveCoordinatorFixSummaryPath
} from './coordinator-state'
import { applyMechanicalConvergenceHalt, evaluateConvergenceHalt, findFollowUpRunInBucket } from './convergence'
import { evaluateGate, itemNeedsSelfFix, summarize } from './gate'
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
  resolveDispatchMaxAgeMs,
  resolveFixIdleGraceMs,
  resolveFixStaleMs,
  resolveManagedRunIdleStallMs,
  resolveManagedRunMaxAgeMs,
  resolveOrcaCliBin,
  rootDir,
  runActivityTimestamp,
  safeDir,
  STATUS_LOCK_TTL_MS,
  toWorktreeSelector,
  writeExternalRunSidecar
} from './paths'
import {
  assessReportFileReadiness,
  extractDirectFixDeclaredFiles,
  parseFixSummaryMarkdown,
  parseLaunchReceipt,
  parseOrchestrationDispatchOut,
  readCoordinatorDecision,
  readReportFindings,
  recomputeRunDedupedFindings
} from './report-parse'
import { collectCycleFixHistory, mutateRunMeta, saveRun } from './run-store'
import { isSingleAuthorCoordinatorFix } from './spec'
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

async function listWorkspaceAgents(run: Run, invoke: Execute = execute): Promise<ListedOrcaAgent[]> {
  try {
    const cli = resolveOrcaCliBin()
    const { stdout } = await invoke(
      cli,
      ['agent', 'list', '--worktree', toWorktreeSelector(run.workspaceId), '--environment', 'local', '--json'],
      run.workspacePath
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
  defaultAgent?: AgentId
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
  if (stateFixSummaryPath) {
    const st = fs.lstatSync(stateFixSummaryPath, { throwIfNoEntry: false })
    if (st?.isFile() && st.size > 0) {
      const parsedFix = parseFixSummaryMarkdown(readTextPrefix(stateFixSummaryPath, MAX_REPORT_PARSE_BYTES))
      filesChanged = parsedFix.filesChanged
      testsPassed = parsedFix.testsPassed
      changedFiles = parsedFix.changedFiles
    }
  }
  return {
    decision: {
      decision: rawDecision,
      ...(coordState.reason ? { reason: coordState.reason } : {}),
      round: coordState.round,
      ...(defaultAgent ? { agent: defaultAgent } : {}),
      ...(filesChanged !== undefined ? { filesChanged } : {}),
      ...(testsPassed !== undefined ? { testsPassed } : {}),
      ...(changedFiles !== undefined ? { changedFiles } : {}),
      mtimeMs: coordState.updatedAt,
      filePath: path.join(dir, COORDINATOR_STATE_FILENAME)
    },
    stateFixSummaryPath
  }
}

export function reconcileOrchestrationArtifacts(current: Run, dir: string): boolean {
  let changed = false
  const coordState = readCoordinatorState(dir)
  const stateDispatchMap = new Map(
    (coordState?.dispatches ?? []).map(entry => [entry.agent, entry] as const)
  )

  // 1. Consume structured coordinator-state.json dispatch records FIRST.
  if (coordState && stateDispatchMap.size > 0) {
    for (const item of current.launched) {
      const entry = stateDispatchMap.get(item.agent)
      if (!entry) continue
      if (entry.orchestrationRunId && current.coordinator && !current.coordinator.orchestrationRunId) {
        current.coordinator.orchestrationRunId = entry.orchestrationRunId
        changed = true
      }
      if (entry.dispatchId && item.dispatchId !== entry.dispatchId) {
        item.dispatchId = entry.dispatchId
        changed = true
      }
      if (
        (current.coordinator?.strategy === 'focused-chat' || current.coordinator?.strategy === 'focused-terminal') &&
        entry.status !== 'failed' &&
        (entry.dispatchId || entry.status === 'dispatched' || entry.status === 'completed') &&
        (item.status === 'unknown' || item.status === 'pending')
      ) {
        item.status = 'accepted'
        item.stage = 'promptDelivered'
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
      if (entry.status === 'failed' && item.stage !== 'reportReady' && item.status !== 'failed') {
        item.status = 'failed'
        item.error = (entry.error || 'Orca orchestration worker-start failed').slice(0, 600)
        changed = true
      }
    }
  }

  // 2. Fallback / supplement from orchestration-run.json and dispatch-<agent>.out.
  if (current.coordinator && !current.coordinator.orchestrationRunId) {
    const runFile = path.join(dir, 'orchestration-run.json')
    const info = fs.lstatSync(runFile, { throwIfNoEntry: false })
    if (info?.isFile() && info.size > 0) {
      try {
        const parsed = JSON.parse(readTextPrefix(runFile, 64 * 1024)) as { result?: { runId?: string; id?: string; run?: { id?: string } } }
        const oid = parsed?.result?.runId || parsed?.result?.id || parsed?.result?.run?.id
        if (typeof oid === 'string' && oid.trim()) {
          current.coordinator.orchestrationRunId = oid.trim()
          changed = true
        }
      } catch { /* ignore partial file */ }
    }
  }

  for (const item of current.launched) {
    const stateEntry = stateDispatchMap.get(item.agent)
    const outFile = path.join(dir, `dispatch-${item.agent}.out`)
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
    if (
      !stateEntry?.status &&
      (current.coordinator?.strategy === 'focused-chat' || current.coordinator?.strategy === 'focused-terminal') &&
      parsed.ok === true &&
      parsed.dispatchId &&
      (item.status === 'unknown' || item.status === 'pending')
    ) {
      item.status = 'accepted'
      item.stage = 'promptDelivered'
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
    if (!stateEntry?.status && parsed.ok === false && item.stage !== 'reportReady' && item.status !== 'failed') {
      item.status = 'failed'
      item.error = (parsed.error || 'Orca orchestration worker-start failed').slice(0, 600)
      changed = true
    }
  }

  // In orchestrated mode with direct-fix enabled, re-snapshot baseline right before entering fix phase,
  // enforce mechanical convergence halt, accept skipped/halted/blocked/fixed coordinator decisions,
  // capture per-fixer patches incrementally, and guard fixing with an idle watchdog.
  const userStopped = Boolean(current.stopRequestedAt && current.stopReason !== 'convergence_halted')
  if (current.dispatchMode === 'orchestrated' && current.allowDirectFixAndReReview && !userStopped) {
    const allReportsReady = current.launched.length > 0 && current.launched.every(x => x.stage === 'reportReady')
    if (allReportsReady) {
      const originReviewers = current.originReviewers && current.originReviewers.length > 0 ? current.originReviewers : current.expected
      const fixNeededAgents = current.launched.filter(item => itemNeedsSelfFix(item, current)).map(item => item.agent)
      const singleAuthorFix = isSingleAuthorCoordinatorFix(current)
      const candidateFixAgents: AgentId[] = []
      if (current.coordinator?.agent) {
        candidateFixAgents.push(current.coordinator.agent)
      }
      for (const item of current.launched) {
        if (!candidateFixAgents.includes(item.agent)) candidateFixAgents.push(item.agent)
      }
      const detectedFixFiles: Array<{ agent: AgentId; path: string; mtimeMs: number }> = []
      for (const agent of candidateFixAgents) {
        const fpath = path.join(dir, `fix-summary-${agent}.md`)
        const st = fs.lstatSync(fpath, { throwIfNoEntry: false })
        if (st?.isFile() && st.size > 0) {
          detectedFixFiles.push({ agent, path: fpath, mtimeMs: Math.floor(st.mtimeMs) })
        }
      }

      // Consume coordinator-state.json decision & fixSummaryPath FIRST, then fall back to coordinator-decision.json.
      const stateInfo = buildDecisionFromCoordinatorState(dir, current.round, current.coordinator?.agent)
      if (stateInfo.stateFixSummaryPath) {
        const already = detectedFixFiles.some(df => path.resolve(df.path) === path.resolve(stateInfo.stateFixSummaryPath!))
        if (!already) {
          const st = fs.lstatSync(stateInfo.stateFixSummaryPath, { throwIfNoEntry: false })
          if (st?.isFile() && st.size > 0) {
            const fallbackAgent = current.coordinator?.agent || originReviewers[0]
            detectedFixFiles.push({ agent: fallbackAgent, path: stateInfo.stateFixSummaryPath, mtimeMs: Math.floor(st.mtimeMs) })
          }
        }
      }
      detectedFixFiles.sort((a, b) => a.mtimeMs - b.mtimeMs)
      const decision = stateInfo.decision ?? readCoordinatorDecision(dir, current.round)

      // M7: Re-snapshot worktree tree right when all audit reports are ready and fixing is about to start,
      // shrinking the diff baseline window from the 10–30 min review start down to the fix start.
      const cursorFile = path.join(dir, '.fix-tree-cursor.txt')
      const preFixMarker = path.join(dir, '.fix-tree-pre-fix.marker')
      const shouldRefreshPreFixCursor =
        !current.fixHandoff &&
        detectedFixFiles.length === 0 &&
        !decision &&
        !fs.lstatSync(preFixMarker, { throwIfNoEntry: false })?.isFile()
      if (shouldRefreshPreFixCursor || !fs.lstatSync(cursorFile, { throwIfNoEntry: false })?.isFile()) {
        try {
          const tmpIdx = path.join(dir, `.git-idx-prefix-${randomUUID()}`)
          const baseTree = captureGitWorktreeTree(current.workspacePath, tmpIdx)
          if (baseTree) {
            atomicWriteFile(cursorFile, baseTree + '\n')
            if (shouldRefreshPreFixCursor) {
              atomicWriteFile(preFixMarker, String(Date.now()) + '\n')
            }
          }
        } catch { /* non-git */ }
      }

      const haltCheck = evaluateConvergenceHalt(current)
      if (haltCheck) {
        if (applyMechanicalConvergenceHalt(current, dir, haltCheck)) {
          changed = true
        }
      } else if (current.convergenceHalted) {
        delete current.convergenceHalted
        changed = true
      }

      const shouldPreInitFix =
        !current.fixHandoff &&
        !current.convergenceHalted &&
        (singleAuthorFix || (!current.fixedBy && originReviewers.length >= 2)) &&
        current.round < current.maxRounds &&
        fixNeededAgents.length > 0

      if (!current.fixHandoff && (shouldPreInitFix || detectedFixFiles.length > 0 || Boolean(decision))) {
        const authorAgent: AgentId = decision?.agent || current.coordinator?.agent || originReviewers[0]
        const queueAgents = singleAuthorFix
          ? Array.from(new Set([authorAgent, ...detectedFixFiles.map(x => x.agent)]))
          : Array.from(new Set([...fixNeededAgents, ...detectedFixFiles.map(x => x.agent)]))
        const peerReReviewers = originReviewers.filter(a => queueAgents.some(f => f !== a))
        const canSelfReVerify = Boolean(current.coordinator?.reusedExisting) || originReviewers.length >= 2
        const reReviewers = peerReReviewers.length > 0 ? peerReReviewers : (singleAuthorFix && canSelfReVerify) ? [...originReviewers] : []
        const maxReportTs = current.launched.reduce((acc, x) => Math.max(acc, x.completedAt || x.reportMtimeMs || 0), 0)
        const startTs = detectedFixFiles[0]?.mtimeMs ?? decision?.mtimeMs ?? (maxReportTs || Date.now())
        current.fixHandoff = {
          mode: originReviewers.length > 1 ? 'multiAgentCrossReview' : 'singleDirectFix',
          owner: singleAuthorFix ? 'originalSession' : 'reviewers',
          fixer: queueAgents[0],
          queue: queueAgents.map((agent, idx) => ({
            agent,
            phase: idx === 0 ? 'fixing' : 'queued',
            reportPath: path.join(dir, `fix-summary-${agent}.md`),
            ...(idx === 0 ? { startedAt: startTs } : {})
          })),
          reReviewers,
          phase: 'fixing',
          startedAt: startTs,
          reportPath: path.join(dir, `fix-summary-${queueAgents[0]}.md`)
        }
        changed = true
      }

      if (current.fixHandoff) {
        const queue = current.fixHandoff.queue ?? (current.fixHandoff.queue = [])
        for (const df of detectedFixFiles) {
          let step = queue.find(s => s.agent === df.agent)
          if (!step) {
            step = { agent: df.agent, phase: 'queued', reportPath: df.path }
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
              current.fixHandoff.reason = parsedFix.reason ?? current.fixHandoff.reason
            } else if (parsedFix.status === 'blocked') {
              step.phase = 'failed'
              step.error = parsedFix.reason || `Fixer (${step.agent}) reported unresolved blockers`
            } else {
              step.phase = 'fixed'
              captureIncrementalFixPatch(current, step, dir)
            }
            changed = true
          }
        }

        // M3 + Wave 3: Support standalone coordinator-state.json or coordinator-decision.json when no fix-summary-<agent>.md was written.
        if (decision && (current.fixHandoff.phase === 'fixing' || current.fixHandoff.phase === 'fixApplied')) {
          const targetAgent = decision.agent || current.fixHandoff.fixer
          let step = queue.find(s => s.agent === targetAgent) || queue.find(s => s.phase === 'fixing') || queue[0]
          if (!step) {
            step = { agent: targetAgent, phase: 'fixing', reportPath: path.join(dir, `fix-summary-${targetAgent}.md`) }
            queue.push(step)
            changed = true
          }
          if (decision.decision === 'skipped' || decision.decision === 'halted' || decision.decision === 'blocked') {
            const targetPhase = decision.decision === 'blocked' ? 'failed' : decision.decision
            if (step.phase !== targetPhase) {
              step.phase = targetPhase
              step.completedAt = decision.mtimeMs
              if (decision.reason) step.reason = decision.reason
              if (targetPhase === 'failed') step.error = decision.reason || `Coordinator (${step.agent}) reported unresolved blockers`
              changed = true
            }
            if (current.fixHandoff.phase !== targetPhase) {
              current.fixHandoff.phase = targetPhase
              current.fixHandoff.completedAt = decision.mtimeMs
              if (decision.reason) current.fixHandoff.reason = decision.reason
              if (targetPhase === 'failed') current.fixHandoff.error = decision.reason || 'Coordinator reported unresolved blockers'
              delete current.fixHandoff.idleSince
              changed = true
            }
          } else if (decision.decision === 'fixed' && step.phase !== 'fixed') {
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
            captureIncrementalFixPatch(current, step, dir)
            delete current.fixHandoff.idleSince
            changed = true
          }
        }

        // M3: Idle / inactivity watchdog for fixing phase so it can never spin forever.
        if (current.fixHandoff.phase === 'fixing' && detectedFixFiles.length === 0 && !decision) {
          const nowMs = Date.now()
          const idleGraceMs = resolveFixIdleGraceMs()
          const staleMs = resolveFixStaleMs()
          const idleTimedOut = Boolean(current.fixHandoff.idleSince && nowMs - current.fixHandoff.idleSince >= idleGraceMs)
          const lastActivity = Math.max(current.fixHandoff.startedAt || 0, latestDirFileActivityMs(dir))
          const staleTimedOut = Boolean(lastActivity > 0 && nowMs - lastActivity >= staleMs)
          if (idleTimedOut || staleTimedOut) {
            const reason = idleTimedOut
              ? 'Coordinator session became idle without writing a fix summary or decision; awaiting human confirmation'
              : 'Auto-fix timed out with no file activity; awaiting human confirmation'
            current.fixHandoff.phase = 'halted'
            current.fixHandoff.reason = reason
            current.fixHandoff.completedAt = nowMs
            for (const step of queue) {
              if (step.phase === 'fixing' || step.phase === 'queued') {
                step.phase = 'halted'
                step.reason = reason
                step.completedAt = nowMs
              }
            }
            changed = true
          }
        }

        const anyFailed = queue.some(s => s.phase === 'failed')
        const anyHalted = queue.some(s => s.phase === 'halted')
        const allSkipped = queue.length > 0 && queue.every(s => s.phase === 'skipped')
        if (!anyFailed && !anyHalted && !allSkipped && !queue.some(s => s.phase === 'fixing')) {
          const nextQueued = queue.find(s => s.phase === 'queued')
          if (nextQueued) {
            nextQueued.phase = 'fixing'
            nextQueued.startedAt = nextQueued.startedAt ?? Date.now()
            current.fixHandoff.fixer = nextQueued.agent
            current.fixHandoff.reportPath = nextQueued.reportPath
            changed = true
          }
        }

        const anyQueuedOrFixing = queue.some(s => s.phase === 'queued' || s.phase === 'fixing')
        if (anyFailed && current.fixHandoff.phase !== 'failed') {
          current.fixHandoff.phase = 'failed'
          current.fixHandoff.completedAt = Date.now()
          delete current.fixHandoff.idleSince
          changed = true
        } else if (anyHalted && current.fixHandoff.phase !== 'halted') {
          const haltedStep = queue.find(s => s.phase === 'halted')
          current.fixHandoff.phase = 'halted'
          current.fixHandoff.completedAt = haltedStep?.completedAt ?? Date.now()
          if (haltedStep?.reason && !current.fixHandoff.reason) current.fixHandoff.reason = haltedStep.reason
          delete current.fixHandoff.idleSince
          changed = true
        } else if (allSkipped && current.fixHandoff.phase !== 'skipped') {
          const skippedStep = queue.find(s => s.phase === 'skipped')
          current.fixHandoff.phase = 'skipped'
          current.fixHandoff.completedAt = skippedStep?.completedAt ?? Date.now()
          if (skippedStep?.reason && !current.fixHandoff.reason) current.fixHandoff.reason = skippedStep.reason
          delete current.fixHandoff.idleSince
          changed = true
        } else if (!anyFailed && !anyHalted && !allSkipped && !anyQueuedOrFixing && queue.length > 0) {
          const fixedAgents = queue.filter(s => s.phase === 'fixed').map(s => s.agent)
          const peerReReviewers = originReviewers.filter(a => fixedAgents.some(f => f !== a))
          const canSelfReVerify = Boolean(current.coordinator?.reusedExisting) || originReviewers.length >= 2
          const reReviewers =
            peerReReviewers.length > 0
              ? peerReReviewers
              : current.fixHandoff.owner === 'originalSession' && fixedAgents.length > 0 && canSelfReVerify
                ? [...originReviewers]
                : []
          if (JSON.stringify(current.fixHandoff.reReviewers || []) !== JSON.stringify(reReviewers)) {
            current.fixHandoff.reReviewers = reReviewers
            changed = true
          }
          const doneTs = queue.reduce((acc, s) => Math.max(acc, s.completedAt || 0), 0) || Date.now()
          const needsPeerCrossReview = reReviewers.length > 0 && current.round < current.maxRounds
          if (!needsPeerCrossReview) {
            if (current.fixHandoff.phase === 'fixing' || current.fixHandoff.phase === 'fixApplied') {
              current.fixHandoff.phase = 'completed'
              current.fixHandoff.completedAt = current.fixHandoff.completedAt ?? doneTs
              delete current.fixHandoff.idleSince
              changed = true
            }
          } else {
            const followUp = findFollowUpRunInBucket(current, dir)
            if (followUp) {
              if (current.fixHandoff.phase !== 'reReviewTriggered' || current.fixHandoff.nextRunId !== followUp.nextRunId) {
                current.fixHandoff.phase = 'reReviewTriggered'
                current.fixHandoff.nextRunId = followUp.nextRunId
                current.fixHandoff.completedAt = current.fixHandoff.completedAt ?? doneTs
                delete current.fixHandoff.idleSince
                changed = true
              }
            } else if (current.fixHandoff.phase === 'fixing') {
              current.fixHandoff.phase = 'fixApplied'
              current.fixHandoff.completedAt = doneTs
              delete current.fixHandoff.idleSince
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
    const dispatchExpired = Boolean(run.startedAt && Date.now() - run.startedAt > resolveDispatchMaxAgeMs())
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
    for (const item of current.launched) {
      if (stopped && item.status === 'pending') {
        item.status = 'cancelled'
        item.error = 'Plugin worker exited before submitting this reviewer'
        changed = true
      }
      if (stopped && item.status === 'unknown') {
        const receipt = path.join(dir, 'receipt-' + item.agent + '.json')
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
              item.completedAt = item.completedAt ?? mtimeMs
              changed = true
            }
            if (readiness.findings) {
              item.findings = readiness.findings
              item.reportMtimeMs = mtimeMs
              item.reportSize = info.size
              item.completedAt = item.completedAt ?? mtimeMs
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
    }
    if (reconcileOrchestrationArtifacts(current, dir)) {
      changed = true
    }
    // Single-reviewer direct dispatch direct-fix patch snapshot (M8): capture worktree diff from start cursor when report lands.
    if (
      current.dispatchMode === 'direct' &&
      current.allowDirectFixAndReReview &&
      !current.fixedBy &&
      !current.fixHandoff &&
      !current.stopRequestedAt &&
      (current.originReviewers?.length ?? current.expected.length) === 1 &&
      current.launched.length === 1 &&
      current.launched[0].stage === 'reportReady'
    ) {
      const singleItem = current.launched[0]
      const fixMeta = extractDirectFixDeclaredFiles(singleItem.reportPath, dir, singleItem.agent)
      const tempStep: CrFixStep = {
        agent: singleItem.agent,
        phase: 'fixed',
        reportPath: fixMeta.fixReportPath,
        startedAt: singleItem.startedAt ?? current.startedAt,
        completedAt: singleItem.completedAt ?? singleItem.reportMtimeMs ?? nowMs,
        ...(fixMeta.filesChanged !== undefined ? { filesChanged: fixMeta.filesChanged } : {}),
        ...(fixMeta.testsPassed !== undefined ? { testsPassed: fixMeta.testsPassed } : {}),
        ...(fixMeta.changedFiles !== undefined ? { changedFiles: fixMeta.changedFiles } : {})
      }
      captureIncrementalFixPatch(current, tempStep, dir)
      if (tempStep.patchPath) {
        current.fixHandoff = {
          mode: 'singleDirectFix',
          fixer: singleItem.agent,
          queue: [tempStep],
          reReviewers: [],
          phase: 'completed',
          startedAt: tempStep.startedAt ?? nowMs,
          completedAt: tempStep.completedAt,
          reportPath: tempStep.reportPath,
          ...(tempStep.filesChanged !== undefined ? { filesChanged: tempStep.filesChanged } : {}),
          ...(tempStep.testsPassed !== undefined ? { testsPassed: tempStep.testsPassed } : {})
        }
        changed = true
      }
    }
    const stopInfo = readStopRequested(dir)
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
          current.fixHandoff.completedAt = current.fixHandoff.completedAt ?? stopInfo.requestedAt
          if (Array.isArray(current.fixHandoff.queue)) {
            for (const step of current.fixHandoff.queue) {
              if (step.phase === 'fixing' || step.phase === 'queued') {
                step.phase = 'halted'
                step.completedAt = step.completedAt ?? stopInfo.requestedAt
              }
            }
          }
          changed = true
        }
      } else {
        const checkpointOnly = stopInfo.coordinatorDelivery === 'checkpointOnly'
        if (current.coordinator?.strategy === 'focused-chat') {
          for (const item of current.launched) {
            if (!item.dispatchId) {
              // When coordinator stop delivery failed (checkpointOnly), never prematurely fabricate 'cancelled' for already-accepted running items.
              const canCancel = checkpointOnly
                ? item.status === 'pending'
                : (item.status === 'pending' || item.status === 'unknown' || (item.status === 'accepted' && item.stage !== 'reportReady'))
              if (canCancel) {
                item.status = 'cancelled'
                item.completedAt = stopInfo.requestedAt
                changed = true
              }
            }
          }
        } else if (current.coordinator?.strategy === 'focused-terminal') {
          for (const item of current.launched) {
            if (!item.dispatchId && (item.status === 'pending' || item.status === 'unknown')) {
              item.status = 'cancelled'
              item.completedAt = stopInfo.requestedAt
              changed = true
            }
          }
        }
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
        if (
          !checkpointOnly &&
          current.fixHandoff &&
          (current.fixHandoff.phase === 'fixing' || current.fixHandoff.phase === 'fixApplied' || current.fixHandoff.phase === 'reReviewTriggered')
        ) {
          current.fixHandoff.phase = 'stopped'
          current.fixHandoff.completedAt = current.fixHandoff.completedAt ?? stopInfo.requestedAt
          if (Array.isArray(current.fixHandoff.queue)) {
            for (const step of current.fixHandoff.queue) {
              if (step.phase === 'fixing' || step.phase === 'queued') {
                step.phase = 'stopped'
                step.completedAt = step.completedAt ?? stopInfo.requestedAt
              }
            }
          }
          changed = true
        }
      }
    }
    // L9: Lifetime & inactivity stall watchdog for managed active runs.
    const rawFixActive = Boolean(current.fixHandoff && (current.fixHandoff.phase === 'fixing' || current.fixHandoff.phase === 'fixApplied'))
    const rawReviewersDone = current.launched.length > 0 && current.launched.every(x => x.stage === 'reportReady' || x.status === 'failed' || x.status === 'cancelled')
    if (!rawFixActive && rawReviewersDone) {
      if (current.stalledAt !== undefined || current.stalledReason !== undefined) {
        delete current.stalledAt
        delete current.stalledReason
        changed = true
      }
    } else if (!current.stopRequestedAt && !current.stalledAt && (current.dispatchSettled || stopped)) {
      const maxAgeMs = resolveManagedRunMaxAgeMs()
      const idleStallMs = resolveManagedRunIdleStallMs()
      const ageExceeded = Boolean(current.startedAt && nowMs - current.startedAt >= maxAgeMs)
      const lastProgressAt = Math.max(
        current.startedAt || 0,
        current.coordinator?.deliveredAt || 0,
        current.fixHandoff?.startedAt || 0,
        runActivityTimestamp(current),
        latestDirFileActivityMs(dir)
      )
      const idleExceeded = Boolean(lastProgressAt > 0 && nowMs - lastProgressAt >= idleStallMs)
      if (ageExceeded || idleExceeded) {
        const stallReason = ageExceeded
          ? 'Review run exceeded maximum active lifetime without completing'
          : 'Review run stalled with no progress or file activity within idle timeout'
        current.stalledAt = nowMs
        current.stalledReason = stallReason
        if (current.fixHandoff && (current.fixHandoff.phase === 'fixing' || current.fixHandoff.phase === 'fixApplied')) {
          current.fixHandoff.phase = 'halted'
          current.fixHandoff.reason = stallReason
          current.fixHandoff.completedAt = current.fixHandoff.completedAt ?? nowMs
          if (Array.isArray(current.fixHandoff.queue)) {
            for (const step of current.fixHandoff.queue) {
              if (step.phase === 'fixing' || step.phase === 'queued') {
                step.phase = 'halted'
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
      if (JSON.stringify(current.fixHistory || []) !== JSON.stringify(history)) {
        current.fixHistory = history
        changed = true
      }
    }
    const fixInProgress = !current.stalledAt && (current.fixHandoff?.phase === 'fixing' || current.fixHandoff?.phase === 'fixApplied')
    const allTerminal = Boolean(current.stalledAt) || (!fixInProgress && current.launched.every(x => x.stage === 'reportReady' || x.status === 'failed' || x.status === 'cancelled'))
    if (allTerminal && !current.completedAt) {
      const maxDone = current.launched.reduce((acc, x) => Math.max(acc, x.completedAt || 0), Math.max(current.fixHandoff?.completedAt || 0, current.stalledAt || 0))
      current.completedAt = maxDone || nowMs
      changed = true
    } else if (!allTerminal && current.completedAt) {
      delete current.completedAt
      changed = true
    }
    const nextGate = evaluateGate(current)
    if (JSON.stringify(current.gate || null) !== JSON.stringify(nextGate)) {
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
  let changed = false
  if (run.stopRequestedAt && run.stopReason !== 'convergence_halted') return false
  const allReady = run.launched.length > 0 && run.launched.every(x => x.stage === 'reportReady')
  if (!allReady) return false

  const candidateAgents: AgentId[] = []
  if (run.coordinator?.agent) candidateAgents.push(run.coordinator.agent)
  for (const item of run.launched) {
    if (!candidateAgents.includes(item.agent)) candidateAgents.push(item.agent)
  }
  const detectedFixFiles: Array<{ agent: AgentId; path: string; mtimeMs: number }> = []
  for (const agent of candidateAgents) {
    const fpath = path.join(dir, `fix-summary-${agent}.md`)
    const st = fs.lstatSync(fpath, { throwIfNoEntry: false })
    if (st?.isFile() && st.size > 0) {
      detectedFixFiles.push({ agent, path: fpath, mtimeMs: Math.floor(st.mtimeMs) })
    }
  }

  const originReviewers = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  const stateInfo = buildDecisionFromCoordinatorState(dir, run.round, run.coordinator?.agent)
  if (stateInfo.stateFixSummaryPath) {
    const already = detectedFixFiles.some(df => path.resolve(df.path) === path.resolve(stateInfo.stateFixSummaryPath!))
    if (!already) {
      const st = fs.lstatSync(stateInfo.stateFixSummaryPath, { throwIfNoEntry: false })
      if (st?.isFile() && st.size > 0) {
        const fallbackAgent = run.coordinator?.agent || originReviewers[0]
        detectedFixFiles.push({ agent: fallbackAgent, path: stateInfo.stateFixSummaryPath, mtimeMs: Math.floor(st.mtimeMs) })
      }
    }
  }
  detectedFixFiles.sort((a, b) => a.mtimeMs - b.mtimeMs)
  const decision = stateInfo.decision ?? readCoordinatorDecision(dir, run.round)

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

  const authorAgent: AgentId = decision?.agent || run.coordinator?.agent || detectedFixFiles[0]?.agent || originReviewers[0]
  if (!run.fixHandoff) {
    const queueAgents = Array.from(new Set([authorAgent, ...detectedFixFiles.map(x => x.agent)]))
    const startTs = detectedFixFiles[0]?.mtimeMs ?? decision?.mtimeMs ?? Date.now()
    run.fixHandoff = {
      mode: originReviewers.length > 1 ? 'multiAgentCrossReview' : 'singleDirectFix',
      owner: 'originalSession',
      fixer: queueAgents[0],
      queue: queueAgents.map((agent, idx) => ({
        agent,
        phase: idx === 0 ? 'fixing' : 'queued',
        reportPath: path.join(dir, `fix-summary-${agent}.md`),
        ...(idx === 0 ? { startedAt: startTs } : {})
      })),
      reReviewers: originReviewers.filter(a => queueAgents.some(f => f !== a)),
      phase: 'fixing',
      startedAt: startTs,
      reportPath: path.join(dir, `fix-summary-${queueAgents[0]}.md`)
    }
    changed = true
  }

  const queue = run.fixHandoff.queue ?? (run.fixHandoff.queue = [])
  for (const df of detectedFixFiles) {
    let step = queue.find(s => s.agent === df.agent)
    if (!step) {
      step = { agent: df.agent, phase: 'queued', reportPath: df.path }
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
        run.fixHandoff.filesChanged = parsedFix.filesChanged
      }
      if (parsedFix.testsPassed !== undefined) {
        step.testsPassed = parsedFix.testsPassed
        run.fixHandoff.testsPassed = parsedFix.testsPassed
      }
      if (parsedFix.changedFiles !== undefined) step.changedFiles = parsedFix.changedFiles
      if (parsedFix.status === 'skipped') {
        step.phase = 'skipped'
        run.fixHandoff.phase = 'skipped'
        run.fixHandoff.reason = parsedFix.reason
        run.fixHandoff.completedAt = df.mtimeMs
      } else if (parsedFix.status === 'halted') {
        step.phase = 'halted'
        run.fixHandoff.phase = 'halted'
        run.fixHandoff.reason = parsedFix.reason
        run.fixHandoff.completedAt = df.mtimeMs
      } else if (parsedFix.status === 'blocked') {
        step.phase = 'failed'
        step.error = parsedFix.reason || `Fixer (${step.agent}) reported unresolved blockers`
        run.fixHandoff.phase = 'failed'
        run.fixHandoff.completedAt = df.mtimeMs
        run.fixHandoff.error = step.error
      } else {
        step.phase = 'fixed'
        captureIncrementalFixPatch(run, step, dir)
        run.fixHandoff.phase = run.round < run.maxRounds ? 'fixApplied' : 'completed'
        run.fixHandoff.completedAt = df.mtimeMs
      }
      changed = true
    } else if (step.phase === 'fixed' && !step.patchPath) {
      captureIncrementalFixPatch(run, step, dir)
      if (step.patchPath) changed = true
    }
  }

  if (decision && (run.fixHandoff.phase === 'fixing' || run.fixHandoff.phase === 'fixApplied')) {
    const step = queue.find(s => s.agent === authorAgent) || queue[0]
    if (decision.decision === 'skipped' || decision.decision === 'halted' || decision.decision === 'blocked') {
      const nextPhase = decision.decision === 'blocked' ? 'failed' : decision.decision
      if (step && step.phase !== nextPhase) {
        step.phase = nextPhase
        step.completedAt = decision.mtimeMs
        if (decision.reason) step.reason = decision.reason
        if (nextPhase === 'failed') step.error = decision.reason || `Coordinator (${step.agent}) reported unresolved blockers`
      }
      run.fixHandoff.phase = nextPhase
      run.fixHandoff.completedAt = decision.mtimeMs
      if (decision.reason) run.fixHandoff.reason = decision.reason
      if (nextPhase === 'failed') run.fixHandoff.error = decision.reason || 'Coordinator reported unresolved blockers'
      changed = true
    } else if (decision.decision === 'fixed' && step && step.phase !== 'fixed') {
      step.phase = 'fixed'
      step.completedAt = decision.mtimeMs
      if (decision.filesChanged !== undefined) {
        step.filesChanged = decision.filesChanged
        run.fixHandoff.filesChanged = decision.filesChanged
      }
      if (decision.testsPassed !== undefined) {
        step.testsPassed = decision.testsPassed
        run.fixHandoff.testsPassed = decision.testsPassed
      }
      if (decision.changedFiles !== undefined) step.changedFiles = decision.changedFiles
      captureIncrementalFixPatch(run, step, dir)
      run.fixHandoff.phase = run.round < run.maxRounds ? 'fixApplied' : 'completed'
      run.fixHandoff.completedAt = decision.mtimeMs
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
  const sidecar = readExternalRunSidecar(dir)
  const coordState = readCoordinatorState(dir)
  const stateDispatchMap = new Map(
    (coordState?.dispatches ?? []).map(entry => [entry.agent, entry] as const)
  )

  for (const item of cloned.launched) {
    const repStat = fs.lstatSync(item.reportPath, { throwIfNoEntry: false })
    if (repStat?.isFile() && repStat.size > 0) {
      const mtimeMs = Math.floor(repStat.mtimeMs)
      item.status = 'accepted'
      item.stage = 'reportReady'
      item.completedAt = item.completedAt ?? mtimeMs
      if (!item.findings || item.reportMtimeMs !== mtimeMs || item.reportSize !== repStat.size) {
        const findings = readReportFindings(item.reportPath)
        if (findings) item.findings = findings
        item.reportMtimeMs = mtimeMs
        item.reportSize = repStat.size
      }
    }

    const stateDispatch = stateDispatchMap.get(item.agent)
    if (stateDispatch) {
      if (stateDispatch.dispatchId) item.dispatchId = stateDispatch.dispatchId
      if (stateDispatch.handle) item.launchRef = stateDispatch.handle
      if (stateDispatch.workerMode) {
        item.workerMode = stateDispatch.workerMode
        item.launchSurface = stateDispatch.workerMode === 'structured' ? 'chat' : 'terminal'
      }
      if (stateDispatch.status === 'failed' && item.stage !== 'reportReady') {
        item.status = 'failed'
        item.error = (stateDispatch.error || 'Orca orchestration worker-start failed').slice(0, 600)
      }
    }

    const outFile = path.join(dir, `dispatch-${item.agent}.out`)
    const outStat = fs.lstatSync(outFile, { throwIfNoEntry: false })
    if (outStat?.isFile() && outStat.size > 0) {
      const parsedOut = parseOrchestrationDispatchOut(readTextPrefix(outFile, 256 * 1024))
      if (parsedOut) {
        if (!stateDispatch?.dispatchId && parsedOut.dispatchId) item.dispatchId = parsedOut.dispatchId
        if (!stateDispatch?.handle && parsedOut.handle) item.launchRef = parsedOut.handle
        if (!stateDispatch?.workerMode && parsedOut.workerMode) {
          item.workerMode = parsedOut.workerMode
          item.launchSurface = parsedOut.workerMode === 'structured' ? 'chat' : 'terminal'
        }
        if (!stateDispatch?.status && parsedOut.ok === false && item.stage !== 'reportReady') {
          item.status = 'failed'
          item.error = (parsedOut.error || 'Orca orchestration worker-start failed').slice(0, 600)
        }
      }
    }
    const closure = sidecar?.itemClosures?.[item.agent]
    if (closure) {
      if (closure.sessionClosedAt !== undefined) item.sessionClosedAt = closure.sessionClosedAt
      if (closure.sessionCloseStatus) item.sessionCloseStatus = closure.sessionCloseStatus
      if (closure.sessionCloseError) item.sessionCloseError = closure.sessionCloseError
      if (closure.sessionCloseDeferredAt !== undefined) item.sessionCloseDeferredAt = closure.sessionCloseDeferredAt
      if (closure.sessionCloseLastAttemptAt !== undefined) item.sessionCloseLastAttemptAt = closure.sessionCloseLastAttemptAt
      if (closure.sessionCloseAttempts !== undefined) item.sessionCloseAttempts = closure.sessionCloseAttempts
    }
  }
  const stopInfo = readStopRequested(dir)
  if (stopInfo) {
    cloned.stopRequestedAt = stopInfo.requestedAt
    cloned.stopNotifiedAgents = stopInfo.notifiedAgents
    if (stopInfo.reason) cloned.stopReason = stopInfo.reason
    if (stopInfo.coordinatorDelivery) cloned.stopCoordinatorDelivery = stopInfo.coordinatorDelivery
    if (stopInfo.coordinatorError) cloned.stopCoordinatorError = stopInfo.coordinatorError
  }
  if (sidecar) {
    if (sidecar.summaryDocPath) cloned.summaryDocPath = sidecar.summaryDocPath
    if (sidecar.historyDocPath) cloned.historyDocPath = sidecar.historyDocPath
    if (sidecar.summaryUpdatedAt !== undefined) cloned.summaryUpdatedAt = sidecar.summaryUpdatedAt
    if (sidecar.sessionsClosedCount !== undefined) cloned.sessionsClosedCount = sidecar.sessionsClosedCount
    if (sidecar.sessionsClosedAt !== undefined) cloned.sessionsClosedAt = sidecar.sessionsClosedAt
    if (sidecar.fixHandoff) cloned.fixHandoff = structuredClone(sidecar.fixHandoff)
    if (sidecar.convergenceHalted) cloned.convergenceHalted = structuredClone(sidecar.convergenceHalted)
  }
  const allTerm = cloned.launched.length > 0 && cloned.launched.every(x => x.stage === 'reportReady' || x.status === 'failed' || x.status === 'cancelled')
  if (allTerm && !cloned.completedAt) {
    cloned.completedAt = cloned.launched.reduce((acc, x) => Math.max(acc, x.completedAt || 0), 0) || cloned.startedAt || Date.now()
  }
  const parentDir = cloned.previousRunId ? path.join(path.dirname(dir), path.basename(cloned.previousRunId)) : undefined
  if (reconcileExternalRoundFixArtifacts(cloned, dir, parentDir)) {
    try { writeExternalRunSidecar(cloned) } catch { /* ignore */ }
  }
  if (cloned.launched.some(x => x.stage === 'reportReady')) {
    recomputeRunDedupedFindings(cloned)
  }
  if (allTerm) {
    const halt = evaluateConvergenceHalt(cloned)
    if (halt) {
      if (applyMechanicalConvergenceHalt(cloned, dir, halt)) {
        try { writeExternalRunSidecar(cloned) } catch { /* ignore */ }
      }
    }
  }
  const history = collectCycleFixHistory(cloned)
  if (history.length > 0) cloned.fixHistory = history
  summarize(cloned)
  return cloned
}

export async function probeRunLiveStates(run: Run | null, customExec?: Execute): Promise<Run | null> {
  if (!run) return null
  const activeItems = run.launched.filter(x => x.status === 'accepted' && x.stage !== 'reportReady')
  const activeFix = run.fixHandoff?.phase === 'fixing' ? run.fixHandoff : null
  if (activeItems.length === 0 && !activeFix) return run
  const cli = resolveOrcaCliBin()
  const runProbeCli = (args: string[]) =>
    customExec
      ? customExec(cli, args, run.workspacePath)
      : execCli(cli, args, { timeout: 1500, maxBuffer: 2 * 1024 * 1024 })
  const enriched = structuredClone(run)
  // L11: Only query workspace agent list when an explicit term_* handle needs live terminal state lookup.
  // Never guess or bind to unrelated sessions by title heuristics.
  const hasExplicitTerminalToProbe =
    enriched.launched.some(x => x.status === 'accepted' && x.stage !== 'reportReady' && typeof x.launchRef === 'string' && /^term_/.test(x.launchRef.trim())) ||
    Boolean(
      activeFix &&
      (() => {
        const ref =
          activeFix.queue?.find(s => s.phase === 'fixing')?.launchRef ||
          activeFix.launchRef ||
          (activeFix.owner === 'originalSession' ? enriched.coordinator?.handle : undefined)
        return typeof ref === 'string' && /^term_/.test(ref.trim())
      })()
    )
  const discoveredAgents = hasExplicitTerminalToProbe && !customExec ? await listWorkspaceAgents(enriched) : []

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

  await Promise.all([
    ...enriched.launched.map(async (item) => {
      if (item.status !== 'accepted' || item.stage === 'reportReady') return
      if (typeof item.dispatchId === 'string' && item.dispatchId.trim()) {
        const wres = await probeOrchestrationWorker(item.dispatchId)
        if (wres) {
          if (wres.state) {
            if (item.liveState !== wres.state || !item.liveUpdatedAt) {
              item.liveUpdatedAt = Date.now()
            }
            item.liveState = wres.state
          }
          item.waitingOnHuman = Boolean(wres.waitingOnHuman)
          if (wres.released && !item.sessionCloseStatus) {
            item.sessionCloseStatus = 'alreadyClosed'
            item.sessionClosedAt = item.sessionClosedAt ?? Date.now()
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
            if (state) item.liveState = state
            if (typeof termMatch.updatedAt === 'number' && Number.isFinite(termMatch.updatedAt)) {
              item.liveUpdatedAt = termMatch.updatedAt
            }
          }
        }
        return
      }
      const res = await probeSession(sessionArg)
      if (res?.state) {
        item.liveState = res.state
        if (res.updatedAt !== undefined) item.liveUpdatedAt = res.updatedAt
      }
    }),
    (async () => {
      if (!enriched.fixHandoff || enriched.fixHandoff.phase !== 'fixing') return
      const activeStep = enriched.fixHandoff.queue?.find(s => s.phase === 'fixing')
      const ref =
        activeStep?.launchRef ||
        enriched.fixHandoff.launchRef ||
        (enriched.fixHandoff.owner === 'originalSession' ? enriched.coordinator?.handle : undefined)
      let observedState: LiveAgentState | undefined
      let observedUpdatedAt: number | undefined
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

      if (observedState) {
        enriched.fixHandoff.liveState = observedState
        if (observedUpdatedAt !== undefined) enriched.fixHandoff.liveUpdatedAt = observedUpdatedAt
        if (activeStep) {
          activeStep.liveState = observedState
          if (observedUpdatedAt !== undefined) activeStep.liveUpdatedAt = observedUpdatedAt
        }

        // Idle watchdog for fixing phase (M3): when the coordinator/fixer session becomes idle ('done')
        // and stays idle beyond the grace window without writing a fix summary or decision file,
        // automatically downgrade to 'halted' awaiting human confirmation.
        if (!enriched.clientRequestId.startsWith('external-')) {
          const nowMs = Date.now()
          const idleGraceMs = resolveFixIdleGraceMs()
          if (observedState === 'done') {
            try {
              const updated = mutateRunMeta(enriched.reportDir, (disk) => {
                if (!disk.fixHandoff || disk.fixHandoff.phase !== 'fixing' || disk.stopRequestedAt) return false
                const dStep = disk.fixHandoff.queue?.find(s => s.phase === 'fixing')
                const checkPath = dStep?.reportPath || disk.fixHandoff.reportPath
                const hasFixFile = Boolean(fs.lstatSync(checkPath, { throwIfNoEntry: false })?.isFile() && fs.lstatSync(checkPath).size > 0)
                const stateDecision = buildDecisionFromCoordinatorState(disk.reportDir, disk.round, disk.coordinator?.agent).decision
                if (hasFixFile || stateDecision || readCoordinatorDecision(disk.reportDir, disk.round)) return false
                const idleSince = disk.fixHandoff.idleSince ?? nowMs
                if (disk.fixHandoff.idleSince === undefined) {
                  disk.fixHandoff.idleSince = idleSince
                }
                if (nowMs - idleSince >= idleGraceMs) {
                  const reason = 'Coordinator session became idle without writing a fix summary or decision; awaiting human confirmation'
                  disk.fixHandoff.phase = 'halted'
                  disk.fixHandoff.reason = reason
                  disk.fixHandoff.completedAt = nowMs
                  if (dStep) {
                    dStep.phase = 'halted'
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
          } else if (observedState === 'working' && enriched.fixHandoff.idleSince !== undefined) {
            try {
              const updated = mutateRunMeta(enriched.reportDir, (disk) => {
                if (!disk.fixHandoff || disk.fixHandoff.idleSince === undefined) return false
                delete disk.fixHandoff.idleSince
                return true
              })
              enriched.revision = updated.revision
              if (enriched.fixHandoff) delete enriched.fixHandoff.idleSince
            } catch {
              // Ignore transient errors
            }
          }
        }
      }
    })()
  ])
  return enriched
}
