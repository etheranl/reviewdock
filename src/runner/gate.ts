import type {
  CrGateReason,
  CrGateVerdict,
  CrReviewPolicy,
  CrRunGate,
  ReviewScopeMode
} from '../protocol'
import { ROUND_CARRYOVER_WINDOW_MS } from './paths'
import type { AgentResult, FocusedWorkspaceInfo, Run } from './types'

// Upper bound for orchestrated convergence waits that depend on an external actor
// (the coordinator creating the next-round directory, or a follow-up round producing
// reports). 'fixing' phases are deliberately NOT bounded — a live fixer may still be
// working — but once every fixer has finished, the coordinator's remaining actions are
// quick, so a wait with zero new activity beyond this window is treated as abandoned.
export const ORCHESTRATED_CONVERGENCE_STALE_MS = 45 * 60 * 1000

export function orchestratedWaitStale(sinceTs: number | undefined | null, now = Date.now()): boolean {
  return typeof sinceTs === 'number' && sinceTs > 0 && now - sinceTs > ORCHESTRATED_CONVERGENCE_STALE_MS
}

export function evaluateGate(run: Pick<
  Run,
  | 'round'
  | 'maxRounds'
  | 'allowPassAtMaxRoundsWithoutMediumOrHigh'
  | 'dispatchSettled'
  | 'stopRequestedAt'
  | 'stopReason'
  | 'stalledAt'
  | 'convergenceHalted'
  | 'fixHandoff'
  | 'launched'
>): CrRunGate {
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const maxRounds = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : 3
  const canAutoPass = Boolean(run.allowPassAtMaxRoundsWithoutMediumOrHigh)
  const launched = Array.isArray(run.launched) ? run.launched : []

  let high = 0
  let medium = 0
  let low = 0
  let info = 0
  let parsedCount = 0
  let anyBlockedVerdict = false
  let doneCount = 0
  let failedCount = 0
  let activeCount = 0

  for (const item of launched) {
    if (item.stage === 'reportReady') doneCount++
    else if (item.status === 'failed' || item.status === 'cancelled') failedCount++
    else activeCount++

    const f = item.findings
    if (!f) continue
    if (f.parsed) {
      parsedCount++
      high += Math.max(0, Math.trunc(f.high || 0))
      medium += Math.max(0, Math.trunc(f.medium || 0))
      low += Math.max(0, Math.trunc(f.low || 0))
      info += Math.max(0, Math.trunc(f.info || 0))
    } else if (f.verdict === 'blocked') {
      anyBlockedVerdict = true
    }
  }

  const blocking = high + medium
  const advisory = low + info
  const total = blocking + advisory
  const reportsComplete = launched.length > 0 && doneCount === launched.length && failedCount === 0
  const fix = run.fixHandoff
  const userStopped = Boolean(run.stopRequestedAt && run.stopReason !== 'convergence_halted')
  const isFixing = Boolean(
    fix &&
    !run.stopRequestedAt &&
    !run.stalledAt &&
    (fix.phase === 'fixing' || (fix.phase === 'fixApplied' && !orchestratedWaitStale(fix.completedAt || fix.startedAt)))
  )

  const make = (
    verdict: CrGateVerdict,
    reason: CrGateReason,
    needsNextRound: boolean,
    nextRound: number
  ): CrRunGate => ({
    verdict,
    reason,
    high,
    medium,
    low,
    info,
    blocking,
    advisory,
    total,
    parsedCount,
    reportsComplete,
    anyBlockedVerdict,
    needsNextRound,
    nextRound: Math.max(1, Math.min(maxRounds, nextRound)),
    canAutoPass
  })

  if (run.stalledAt && !reportsComplete) {
    return make('INCOMPLETE', 'stalled', false, round)
  }
  if (activeCount > 0 || (run.dispatchSettled === false && !userStopped)) {
    return make('IN_PROGRESS', userStopped ? 'stopped' : 'active', false, round)
  }
  if (isFixing) {
    return make('IN_PROGRESS', 'fixing', false, round)
  }
  if (userStopped && (!reportsComplete || fix?.phase === 'stopped')) {
    return make('STOPPED', 'stopped', false, round)
  }
  if (!reportsComplete || failedCount > 0 || launched.length === 0) {
    return make('INCOMPLETE', 'incomplete', false, round)
  }
  if (run.convergenceHalted) {
    return make('BLOCKED', 'convergenceHalted', false, round)
  }
  if (fix?.phase === 'failed') {
    return make('BLOCKED', 'fixFailed', round < maxRounds, round + 1)
  }
  if (fix?.phase === 'halted') {
    return make('BLOCKED', 'fixHalted', false, round)
  }
  if (blocking > 0 || anyBlockedVerdict) {
    if (fix?.phase === 'skipped') {
      return make('BLOCKED', 'blockingFindings', false, round)
    }
    return make('BLOCKED', 'blockingFindings', round < maxRounds, round + 1)
  }
  // Low / Info findings are advisory only and NEVER block or force Round 2.
  if (low > 0) {
    if (round >= maxRounds && !canAutoPass) {
      return make('NEEDS_SIGN_OFF', 'manualSignOffRequired', false, 1)
    }
    return make('PASS_WITH_NOTES', 'advisoryOnly', false, 1)
  }
  if (info > 0) {
    return make('PASS_WITH_NOTES', 'advisoryOnly', false, 1)
  }
  return make('PASS', 'clean', false, 1)
}

export function roundGate(
  policy: Pick<CrReviewPolicy, 'maxRounds' | 'allowPassAtMaxRoundsWithoutMediumOrHigh'>,
  round: number,
  mediumOrHigh: number,
  low: number,
  complete: boolean,
  ownerApproved = false
): 'pass' | 'passWithNotes' | 'needsSignOff' | 'blocked' {
  const safeRound = Number.isSafeInteger(round) && round >= 1 ? round : 1
  const safeMax = Number.isSafeInteger(policy.maxRounds) && policy.maxRounds >= 1 ? policy.maxRounds : 3
  const blocking = Math.max(0, Math.trunc(mediumOrHigh))
  const lowCount = Math.max(0, Math.trunc(low))
  const gate = evaluateGate({
    round: safeRound,
    maxRounds: safeMax,
    allowPassAtMaxRoundsWithoutMediumOrHigh: Boolean(policy.allowPassAtMaxRoundsWithoutMediumOrHigh || ownerApproved),
    dispatchSettled: true,
    launched: [
      {
        agent: 'codex',
        status: complete ? 'accepted' : 'failed',
        stage: complete ? 'reportReady' : 'promptDelivered',
        requested: {},
        effective: {},
        reportPath: '',
        findings: {
          parsed: true,
          verdict: blocking > 0 ? 'blocked' : lowCount > 0 ? 'passWithNotes' : 'pass',
          high: 0,
          medium: blocking,
          low: lowCount,
          info: 0,
          blocking,
          total: blocking + lowCount
        }
      }
    ]
  })
  if (gate.verdict === 'PASS') return 'pass'
  if (gate.verdict === 'PASS_WITH_NOTES') return 'passWithNotes'
  if (gate.verdict === 'NEEDS_SIGN_OFF') return 'needsSignOff'
  return 'blocked'
}

export function needsMoreCycles(run: Pick<
  Run,
  | 'round'
  | 'maxRounds'
  | 'allowDirectFixAndReReview'
  | 'allowPassAtMaxRoundsWithoutMediumOrHigh'
  | 'dispatchSettled'
  | 'stopRequestedAt'
  | 'stopReason'
  | 'stalledAt'
  | 'convergenceHalted'
  | 'fixHandoff'
  | 'launched'
>): boolean {
  if (!run.allowDirectFixAndReReview) return false
  if (run.stopRequestedAt || run.stalledAt) return false
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const maxRounds = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : 3
  if (round >= maxRounds) return false
  const gate = evaluateGate(run)
  return (
    gate.verdict === 'BLOCKED' &&
    gate.reason !== 'convergenceHalted' &&
    gate.reason !== 'fixHalted' &&
    gate.needsNextRound
  )
}

export function resolveNextRound(
  previous: Run | null,
  w: FocusedWorkspaceInfo,
  nowMs: number,
  resetRound?: boolean,
  options?: {
    scopeToken?: string
    reviewScope?: ReviewScopeMode
    maxRounds?: number
  }
): number {
  if (resetRound || !previous) return 1
  if ((previous.branch || '') !== (w.branch || '')) return 1
  const prevRound = Number.isSafeInteger(previous.round) && previous.round >= 1 ? previous.round : 1
  const maxRounds = Math.max(
    1,
    Number.isSafeInteger(options?.maxRounds) && (options!.maxRounds as number) >= 1
      ? (options!.maxRounds as number)
      : (Number.isSafeInteger(previous.maxRounds) && previous.maxRounds >= 1 ? previous.maxRounds : 3)
  )
  if (previous.startedAt && nowMs - previous.startedAt > ROUND_CARRYOVER_WINDOW_MS) return 1
  // Scope mode or baseline/working-tree scope token changed -> start fresh at Round 1.
  if (options?.reviewScope && previous.reviewScope && previous.reviewScope !== options.reviewScope) return 1
  if (options?.scopeToken && previous.scopeToken && previous.scopeToken !== options.scopeToken) return 1
  // Incomplete, failed, or manually stopped previous round -> retry stays at current round (never increments).
  if ((previous.stopRequestedAt && previous.stopReason !== 'convergence_halted') || !previous.reportsComplete || previous.failed.length > 0) {
    return Math.min(maxRounds, prevRound)
  }
  const gate = evaluateGate(previous)
  if (gate.verdict === 'IN_PROGRESS' || gate.verdict === 'STOPPED' || gate.verdict === 'INCOMPLETE') {
    return Math.min(maxRounds, prevRound)
  }
  if (gate.verdict === 'BLOCKED') {
    return Math.min(maxRounds, prevRound + 1)
  }
  return 1
}

export function isRunActive(run: Run | null): boolean {
  if (!run || run.stalledAt) return false
  if (run.fixHandoff && (run.fixHandoff.phase === 'fixing' || run.fixHandoff.phase === 'fixApplied')) {
    if (run.stopRequestedAt) return false
    if (run.fixHandoff.phase === 'fixApplied' && orchestratedWaitStale(run.fixHandoff.completedAt || run.fixHandoff.startedAt)) return false
    return true
  }
  return run.launched.some(
    x => x.status === 'pending' || x.status === 'unknown' || (x.status === 'accepted' && x.stage !== 'reportReady')
  )
}

export function summarize(run: Run): Run {
  run.actual = run.launched.filter(x => x.status === 'accepted').map(x => x.agent)
  run.failed = run.launched.filter(x => x.status === 'failed' || x.status === 'cancelled').map(x => x.agent)
  run.reportsComplete = run.launched.length > 0 && run.launched.every(x => x.stage === 'reportReady')
  run.gate = evaluateGate(run)
  return run
}

export function itemNeedsSelfFix(item: AgentResult, _run: Run): boolean {
  const f = item.findings
  if (!f) return false
  if (f.parsed) return f.blocking > 0
  return f.verdict === 'blocked'
}
