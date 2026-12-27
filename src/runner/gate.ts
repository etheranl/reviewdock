import { baseAgentOf, isExtraSlotId, isValidReviewerSlotId, slotKeyOf } from '../config'
import type {
  AgentId,
  CoordinatorStrategy,
  CrContinueFixEligibility,
  CrContinueNextRoundEligibility,
  CrFixPlan,
  CrGateReason,
  CrGateVerdict,
  CrReviewPolicy,
  CrRunGate,
  FixerRole,
  ReviewerSlotId,
  ReviewMode,
  ReviewScopeMode
} from '../protocol'
import {
  computeLedgerVerificationProgress,
  isBlockingEntryResolved,
  isBlockingSeverity,
  isEntryAuthorRejectedOrDisputed,
  isEntryEligibleForProposerFix,
  isEntryExcludedByLead,
  isLedgerEntryClosed,
  sortLedgerEntriesByPriority
} from './ledger'
import { resolveActiveRunStartedAt, ROUND_CARRYOVER_WINDOW_MS } from './paths'
import type { AgentResult, FocusedWorkspaceInfo, Run } from './types'

export type ResolveFixPlanInput = {
  policy:
    | Pick<CrReviewPolicy, 'autoFixAndReReview' | 'fixWithReviewer'>
    | (Pick<CrReviewPolicy, 'allowDirectFixAndReReview'> & {
        autoFixAndReReview?: boolean
        fixWithReviewer?: boolean
      })
  isGitWorkspace: boolean
  isDesignProposal?: boolean
  dispatchMode: 'orchestrated' | 'direct'
  coordinatorStrategy?: CoordinatorStrategy
  coordinatorAgent?: AgentId
  reviewers: readonly ReviewerSlotId[]
  reviewMode?: ReviewMode
  isBotHomeOnly?: boolean
}

/**
 * Single authoritative pure predicate determining whether a run is a pre-implementation
 * Design / Plan proposal review (outside Bot Home), including `auto` clean-repo fallback.
 */
export function isDesignProposalRun(
  run: Partial<
    Pick<
      Run,
      | 'isBotHomeOnly'
      | 'fixPlan'
      | 'reviewScope'
      | 'resolvedEffectiveMode'
      | 'resolvedScopeSummary'
      | 'designDocs'
    >
  > | null | undefined
): boolean {
  if (!run) return false
  if (run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly') return false
  if (run.reviewScope === 'conversation') return true
  if (run.resolvedEffectiveMode === 'conversation') return true
  if (Array.isArray(run.designDocs) && run.designDocs.length > 0) return true
  if (
    (!run.reviewScope || run.reviewScope === 'auto') &&
    typeof run.resolvedScopeSummary === 'string' &&
    /^conversation\b/i.test(run.resolvedScopeSummary.trim())
  ) {
    return true
  }
  return false
}

/**
 * Pure predicate for runs explicitly configured as Design / Plan (`reviewScope === 'conversation'`
 * or attached `designDocs`), distinct from implicit `auto` clean-repo fallback.
 */
export function isExplicitDesignProposalRun(
  run: Partial<Pick<Run, 'isBotHomeOnly' | 'fixPlan' | 'reviewScope' | 'designDocs'>> | null | undefined
): boolean {
  if (!run) return false
  if (run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly') return false
  if (run.reviewScope === 'conversation') return true
  if (Array.isArray(run.designDocs) && run.designDocs.length > 0) return true
  return false
}

/**
 * Pure dispatch-time resolver that determines and freezes who (if anyone) may edit code/proposals.
 * Guarantees:
 * - Bot-chat-only mode (`isBotHomeOnly`) -> strictly read-only (`bot-home-readonly`, protects Bot Home files)
 * - Both Code Mode AND Architecture Mode honor `autoFixAndReReview` and `fixWithReviewer`!
 * - autoFixAndReReview=false -> read-only (`policy-off`, pauses after round for owner inspection & optional manual continue)
 * - non-Git workspace -> read-only (`non-git`, never mutate without patch rollback protection)
 * - autoFix=true, fixWithReviewer=false -> `origin` ONLY when a reusable user chat/terminal exists;
 *   otherwise downgrades cleanly to read-only (`no-origin-session`), NEVER silently falling back to reviewer edits.
 * - autoFix=true, fixWithReviewer=true ->
 *   - 2+ reviewer slots -> proposer-owned sequential self-fix (`reviewerFixMode: 'proposer-sequential'`, no statically
 *     locked fixer slot; after parallel read-only audit, only slots owning actionable blocking findings fix sequentially).
 *   - 1 reviewer slot -> single-reviewer self-fix (`reviewerFixMode: 'single-self-fix'`, `reason: 'single-reviewer-direct'`,
 *     `hasIndependentReReview: false`; audits first, then directly fixes its own blocking findings with an unverified notice).
 */
export function resolveFixPlan(input: ResolveFixPlanInput): CrFixPlan {
  const autoFixRequested =
    typeof input.policy.autoFixAndReReview === 'boolean'
      ? input.policy.autoFixAndReReview
      : Boolean((input.policy as { allowDirectFixAndReReview?: boolean }).allowDirectFixAndReReview)
  const fixWithReviewerRequested = Boolean(input.policy.fixWithReviewer)

  if (input.isBotHomeOnly) {
    return {
      executor: 'none',
      reason: 'bot-home-readonly',
      autoFixRequested,
      fixWithReviewerRequested,
      hasIndependentReReview: false
    }
  }

  if (!autoFixRequested) {
    return {
      executor: 'none',
      reason: 'policy-off',
      autoFixRequested: false,
      fixWithReviewerRequested,
      hasIndependentReReview: false
    }
  }
  if (!input.isGitWorkspace && !input.isDesignProposal) {
    return {
      executor: 'none',
      reason: 'non-git',
      autoFixRequested: true,
      fixWithReviewerRequested,
      hasIndependentReReview: false
    }
  }
  if (!fixWithReviewerRequested) {
    const hasReusableOrigin =
      input.dispatchMode === 'orchestrated' &&
      (input.coordinatorStrategy === 'focused-chat' || input.coordinatorStrategy === 'focused-terminal')
    if (hasReusableOrigin) {
      return {
        executor: 'origin',
        ...(input.coordinatorAgent ? { agent: input.coordinatorAgent } : {}),
        reason: 'ok',
        autoFixRequested: true,
        fixWithReviewerRequested: false,
        hasIndependentReReview: input.reviewers.length > 0
      }
    }
    return {
      executor: 'none',
      reason: 'no-origin-session',
      autoFixRequested: true,
      fixWithReviewerRequested: false,
      hasIndependentReReview: false
    }
  }

  if (input.reviewers.length === 0) {
    return {
      executor: 'none',
      reason: 'policy-off',
      autoFixRequested: true,
      fixWithReviewerRequested: true,
      hasIndependentReReview: false
    }
  }
  if (input.reviewers.length === 1) {
    const fixerSlot = input.reviewers[0]
    const fixerAgent = baseAgentOf(fixerSlot)
    const includeSlotId = isExtraSlotId(fixerSlot)
    return {
      executor: 'reviewer',
      agent: fixerAgent,
      ...(includeSlotId ? { slotId: fixerSlot } : {}),
      reviewerFixMode: 'single-self-fix',
      reason: 'single-reviewer-direct',
      autoFixRequested: true,
      fixWithReviewerRequested: true,
      hasIndependentReReview: false
    }
  }
  // Multi-reviewer (`>= 2` slots): do NOT statically lock slot #1; after parallel read-only audit,
  // only reviewer slots owning actionable blocking findings execute sequential proposer-owned self-fix.
  return {
    executor: 'reviewer',
    reviewerFixMode: 'proposer-sequential',
    reason: 'ok',
    autoFixRequested: true,
    fixWithReviewerRequested: true,
    hasIndependentReReview: true
  }
}

export function isProposerSequentialFixPlan(plan: CrFixPlan | undefined): boolean {
  if (!plan || plan.executor !== 'reviewer') return false
  if (plan.reviewerFixMode === 'proposer-sequential') return true
  return Boolean(plan.hasIndependentReReview && !plan.slotId && !plan.agent)
}

export function resolveEffectiveFixPlan(
  run: Pick<
    Run,
    | 'reviewMode'
    | 'isBotHomeOnly'
    | 'fixPlan'
    | 'allowDirectFixAndReReview'
    | 'autoFixAndReReview'
    | 'fixWithReviewer'
    | 'dispatchMode'
    | 'coordinator'
    | 'originReviewers'
    | 'expected'
  >
): CrFixPlan {
  if (run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly') {
    const autoFixRequested =
      typeof run.fixPlan?.autoFixRequested === 'boolean'
        ? run.fixPlan.autoFixRequested
        : typeof run.autoFixAndReReview === 'boolean'
          ? run.autoFixAndReReview
          : Boolean(run.allowDirectFixAndReReview)
    const fixWithReviewerRequested =
      typeof run.fixPlan?.fixWithReviewerRequested === 'boolean'
        ? run.fixPlan.fixWithReviewerRequested
        : Boolean(run.fixWithReviewer)
    return {
      executor: 'none',
      reason: 'bot-home-readonly',
      autoFixRequested,
      fixWithReviewerRequested,
      hasIndependentReReview: false
    }
  }
  if (run.fixPlan) return run.fixPlan
  const originLineup = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  const autoFixRequested =
    typeof run.autoFixAndReReview === 'boolean'
      ? run.autoFixAndReReview
      : Boolean(run.allowDirectFixAndReReview)
  const fixWithReviewerRequested = Boolean(run.fixWithReviewer)
  if (!run.allowDirectFixAndReReview) {
    return {
      executor: 'none',
      reason: autoFixRequested && run.coordinator?.strategy === 'launched-session' ? 'no-origin-session' : 'policy-off',
      autoFixRequested,
      fixWithReviewerRequested,
      hasIndependentReReview: false
    }
  }
  if (run.dispatchMode === 'direct') {
    const fixerSlot = originLineup[0]
    const fixerAgent = fixerSlot ? baseAgentOf(fixerSlot) : undefined
    return {
      executor: 'reviewer',
      ...(fixerAgent ? { agent: fixerAgent } : {}),
      ...(fixerSlot && isExtraSlotId(fixerSlot) ? { slotId: fixerSlot } : {}),
      reason: 'single-reviewer-direct',
      autoFixRequested: true,
      fixWithReviewerRequested: true,
      hasIndependentReReview: false
    }
  }
  if (run.coordinator?.strategy === 'focused-chat' || run.coordinator?.strategy === 'focused-terminal') {
    if (fixWithReviewerRequested) {
      const fixerSlot = originLineup[0]
      const fixerAgent = fixerSlot ? baseAgentOf(fixerSlot) : undefined
      const includeSlot = Boolean(
        fixerSlot && (isExtraSlotId(fixerSlot) || originLineup.some(r => r !== fixerSlot && baseAgentOf(r) === fixerAgent))
      )
      return {
        executor: 'reviewer',
        ...(fixerAgent ? { agent: fixerAgent } : {}),
        ...(includeSlot && fixerSlot ? { slotId: fixerSlot } : {}),
        reason: 'ok',
        autoFixRequested: true,
        fixWithReviewerRequested: true,
        hasIndependentReReview: originLineup.length > 1
      }
    }
    return {
      executor: 'origin',
      ...(run.coordinator.agent ? { agent: run.coordinator.agent } : {}),
      reason: 'ok',
      autoFixRequested: true,
      fixWithReviewerRequested: false,
      hasIndependentReReview: originLineup.length > 0
    }
  }
  const fixerSlot = run.coordinator?.agent || originLineup[0]
  const fixerAgent = fixerSlot ? baseAgentOf(fixerSlot) : undefined
  const includeSlot = Boolean(
    fixerSlot && (isExtraSlotId(fixerSlot) || originLineup.some(r => r !== fixerSlot && baseAgentOf(r) === fixerAgent))
  )
  return {
    executor: 'reviewer',
    ...(fixerAgent ? { agent: fixerAgent } : {}),
    ...(includeSlot && fixerSlot ? { slotId: fixerSlot } : {}),
    reason: 'ok',
    autoFixRequested: true,
    fixWithReviewerRequested: true,
    hasIndependentReReview: originLineup.filter(a => a !== fixerSlot).length > 0
  }
}

/**
 * L3: Single authoritative re-reviewer calculation shared by spec generation and reconciliation.
 * - `none`: [] (read-only)
 * - `origin`: ALL configured reviewers stay read-only and verify regressions (even when origin shares an agent type).
 * - `reviewer`: All configured reviewers EXCEPT the fixing reviewer(s) (single-reviewer -> [], self-check only).
 */
export function resolveReReviewersForFixPlan(
  run: Pick<
    Run,
    | 'reviewMode'
    | 'isBotHomeOnly'
    | 'fixPlan'
    | 'allowDirectFixAndReReview'
    | 'autoFixAndReReview'
    | 'fixWithReviewer'
    | 'dispatchMode'
    | 'coordinator'
    | 'originReviewers'
    | 'expected'
  >,
  fixedAgentsOverride?: readonly ReviewerSlotId[]
): ReviewerSlotId[] {
  const plan = resolveEffectiveFixPlan(run)
  if (plan.executor === 'none') return []
  const originLineup = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  if (plan.executor === 'origin') {
    return [...originLineup]
  }
  if (originLineup.length < 2 || plan.hasIndependentReReview === false) {
    return []
  }
  const planFixerKey = plan.slotId || plan.agent
  const fixedSet = new Set<ReviewerSlotId>(
    fixedAgentsOverride && fixedAgentsOverride.length > 0
      ? fixedAgentsOverride
      : planFixerKey
        ? [planFixerKey]
        : []
  )
  const remaining = originLineup.filter(a => !fixedSet.has(a))
  if (remaining.length > 0) return remaining
  // Mutual cross-review when 2+ distinct reviewers produced patches in the same round:
  // each reviewer cross-reviews the other reviewers' edits and checks regressions.
  return fixedSet.size >= 2 && originLineup.length >= 2 ? [...originLineup] : []
}

export function resolveFixPatchFileName(role: FixerRole | undefined, agentOrSlot: ReviewerSlotId): string {
  if (role === 'origin') return 'fix-origin.patch'
  if (role === 'reviewer') return `fix-reviewer-${agentOrSlot}.patch`
  return `fix-${agentOrSlot}.patch`
}

// Upper bound for orchestrated convergence waits that depend on an external actor
// (the coordinator creating the next-round directory, or a follow-up round producing
// reports). 'fixing' phases are deliberately NOT bounded — a live fixer may still be
// working — but once every fixer has finished, the coordinator's remaining actions are
// quick, so a wait with zero new activity beyond this window is treated as abandoned.
export const ORCHESTRATED_CONVERGENCE_STALE_MS = 45 * 60 * 1000

export function orchestratedWaitStale(sinceTs: number | undefined | null, now = Date.now()): boolean {
  return typeof sinceTs === 'number' && sinceTs > 0 && now - sinceTs > ORCHESTRATED_CONVERGENCE_STALE_MS
}

export function isUnparsedNonBlockedReport(
  item: Pick<AgentResult, 'stage' | 'findings'>
): boolean {
  if (item.stage !== 'reportReady') return false
  const f = item.findings
  if (!f) return true
  if (f.parsed) return false
  return f.verdict !== 'blocked'
}

export function collectUnparsedReportSlots(
  launched: readonly Pick<AgentResult, 'agent' | 'slotId' | 'stage' | 'findings'>[]
): ReviewerSlotId[] {
  const slots: ReviewerSlotId[] = []
  for (const item of launched) {
    if (isUnparsedNonBlockedReport(item)) {
      slots.push(slotKeyOf(item))
    }
  }
  return slots
}

export function isRunConvergenceLocked(
  run: Pick<Run, 'round' | 'convergenceLocked' | 'fixedBy' | 'previousRunId' | 'reviewMode' | 'isBotHomeOnly'> &
    Partial<Pick<Run, 'fixPlan' | 'allowDirectFixAndReReview' | 'autoFixAndReReview' | 'fixWithReviewer' | 'dispatchMode' | 'coordinator' | 'originReviewers' | 'expected' | 'architectureCrossReview'>>
): boolean {
  if (run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly') return false
  if (isLegacyArchCrossReviewRun(run)) return false
  if (run.convergenceLocked !== undefined) return Boolean(run.convergenceLocked)
  if (run.reviewMode === 'architecture') {
    const fixEnabled = run.fixPlan
      ? run.fixPlan.executor !== 'none'
      : Boolean(run.autoFixAndReReview ?? run.allowDirectFixAndReReview)
    if (!fixEnabled) return false
  }
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  return Boolean(run.fixedBy || (round >= 2 && Boolean(run.previousRunId)))
}

export function runRequiresCoverageDeclaration(
  run: Pick<Run, 'round' | 'reviewMode' | 'reviewScope' | 'resolvedScopeSummary' | 'convergenceLocked' | 'fixedBy' | 'previousRunId' | 'isBotHomeOnly'> &
    Partial<Pick<Run, 'fixPlan' | 'allowDirectFixAndReReview' | 'autoFixAndReReview' | 'fixWithReviewer' | 'dispatchMode' | 'coordinator' | 'originReviewers' | 'expected' | 'architectureCrossReview'>>
): boolean {
  if (run.isBotHomeOnly || isRunConvergenceLocked(run)) return false
  if (run.reviewMode === 'architecture') {
    return (
      run.reviewScope === 'full-repo' ||
      Boolean(run.resolvedScopeSummary && /(?:architecture-baseline|full-repo)/i.test(run.resolvedScopeSummary))
    )
  }
  return run.reviewScope === 'full-repo'
}

export function isSingleReviewerUnverifiedFix(
  run: Pick<
    Run,
    | 'reviewMode'
    | 'isBotHomeOnly'
    | 'fixPlan'
    | 'allowDirectFixAndReReview'
    | 'autoFixAndReReview'
    | 'fixWithReviewer'
    | 'dispatchMode'
    | 'coordinator'
    | 'originReviewers'
    | 'expected'
    | 'fixHandoff'
  >
): boolean {
  if (run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly') return false
  const plan = resolveEffectiveFixPlan(run)
  if (plan.executor !== 'reviewer' || plan.hasIndependentReReview !== false) return false
  const fh = run.fixHandoff
  if (!fh) return false
  if (fh.phase === 'skipped' || fh.phase === 'halted' || fh.phase === 'failed' || fh.phase === 'stopped') {
    return false
  }
  const hasFixedStep = Array.isArray(fh.queue) && fh.queue.some(s => s.phase === 'fixed' && !s.revertedAt)
  if (hasFixedStep) return true
  return (
    (fh.phase === 'completed' || fh.phase === 'fixApplied') &&
    typeof fh.filesChanged === 'number' &&
    fh.filesChanged > 0
  )
}

export function resolveEffectiveMaxRounds(input: {
  reviewMode?: ReviewMode
  isBotHomeOnly?: boolean
  configuredMaxRounds: number
  reviewerCount: number
}): number {
  const safeMax = Number.isSafeInteger(input.configuredMaxRounds) && input.configuredMaxRounds >= 1
    ? Math.trunc(input.configuredMaxRounds)
    : 3
  if (input.isBotHomeOnly) return 1
  return safeMax
}

/**
 * Returns true ONLY for historical v1.6.2 architecture runs where cross-review ran in Round 2..N
 * as separate read-only rounds (`fixPlan.reason === 'architecture-mode'` or explicit `intraRound === false`).
 */
export function isLegacyArchCrossReviewRun(
  run: Partial<Pick<Run, 'reviewMode' | 'isBotHomeOnly' | 'fixPlan' | 'architectureCrossReview'>>
): boolean {
  if (run.reviewMode !== 'architecture' || run.isBotHomeOnly) return false
  if (run.fixPlan?.reason === 'bot-home-readonly') return false
  if (run.architectureCrossReview?.intraRound === true) return false
  return run.fixPlan?.reason === 'architecture-mode' || run.architectureCrossReview?.intraRound === false
}

/**
 * Returns true for unified-round runs where automatic intra-round peer cross-review (`r.2`) runs
 * INSIDE the same Round `r` right after independent review (`r.1`):
 * - Zero-toggle convergence rule:
 *   - `>= 2` reviewers WITH active Lead Reviewer -> Lead curation runs, NO peer cross-review.
 *   - `>= 2` reviewers WITHOUT active Lead Reviewer -> automatic intra-round peer cross-review runs across ALL scopes.
 *   - `1` reviewer (or `bot-home-readonly` or `direct` dispatch) -> neither Lead nor peer cross-review.
 */
export function isIntraRoundArchCrossReviewEnabled(
  run: Partial<
    Pick<
      Run,
      | 'reviewMode'
      | 'isBotHomeOnly'
      | 'dispatchMode'
      | 'fixPlan'
      | 'architectureCrossReview'
      | 'leadReviewer'
      | 'expected'
      | 'originReviewers'
      | 'launched'
    >
  >
): boolean {
  if (run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly') return false
  if (isLegacyArchCrossReviewRun(run)) return false
  if (run.dispatchMode === 'direct') return false
  if (isLeadConfirmationEnabled(run)) return false
  const lineupCount =
    Array.isArray(run.expected) && run.expected.length > 0
      ? run.expected.length
      : Array.isArray(run.launched) && run.launched.length > 0
        ? run.launched.length
        : Array.isArray(run.originReviewers)
          ? run.originReviewers.length
          : 0
  return lineupCount >= 2
}

export const isIntraRoundPeerCrossReviewEnabled = isIntraRoundArchCrossReviewEnabled

export function isIntraRoundArchCrossReviewPendingOrActive(
  run: Partial<
    Pick<
      Run,
      | 'reviewMode'
      | 'isBotHomeOnly'
      | 'dispatchMode'
      | 'stopRequestedAt'
      | 'stalledAt'
      | 'fixPlan'
      | 'architectureCrossReview'
      | 'leadReviewer'
      | 'expected'
      | 'originReviewers'
      | 'launched'
    >
  >,
  now = Date.now()
): boolean {
  if (!isIntraRoundArchCrossReviewEnabled(run)) return false
  if (run.stopRequestedAt || run.stalledAt) return false
  const acr = run.architectureCrossReview
  if (!acr) return false
  if (acr.phase === 'crossReviewing') return true
  if (acr.phase === 'awaitingCrossReview') return !orchestratedWaitStale(acr.updatedAt, now)
  return false
}

export function isArchitectureCrossReviewEnabled(
  run: Pick<Run, 'reviewMode' | 'isBotHomeOnly' | 'maxRounds' | 'launched'> &
    Partial<Pick<Run, 'expected' | 'originReviewers' | 'fixPlan' | 'architectureCrossReview' | 'dispatchMode' | 'leadReviewer'>>
): boolean {
  if (run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly') return false
  if (isLegacyArchCrossReviewRun(run)) {
    const maxR = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : 1
    if (maxR < 2) return false
    const lineupCount =
      Array.isArray(run.originReviewers) && run.originReviewers.length > 0
        ? run.originReviewers.length
        : Array.isArray(run.expected) && run.expected.length > 0
          ? run.expected.length
          : Array.isArray(run.launched)
            ? run.launched.length
            : 0
    return lineupCount >= 2
  }
  return isIntraRoundArchCrossReviewEnabled(run)
}

export function isArchitectureCrossReviewAwaitingNextRound(
  run: Partial<
    Pick<
      Run,
      | 'reviewMode'
      | 'isBotHomeOnly'
      | 'dispatchMode'
      | 'stopRequestedAt'
      | 'stalledAt'
      | 'fixPlan'
      | 'architectureCrossReview'
      | 'leadReviewer'
      | 'expected'
      | 'originReviewers'
      | 'launched'
    >
  >,
  now = Date.now()
): boolean {
  if (run.isBotHomeOnly) return false
  if (run.stopRequestedAt || run.stalledAt) return false
  if (isIntraRoundArchCrossReviewEnabled(run)) {
    return isIntraRoundArchCrossReviewPendingOrActive(run, now)
  }
  if (run.reviewMode !== 'architecture') return false
  const acr = run.architectureCrossReview
  if (!acr || acr.phase !== 'awaitingCrossReview') return false
  if (run.dispatchMode === 'direct') return false
  return !orchestratedWaitStale(acr.updatedAt, now)
}

export function isLeadConfirmationEnabled(
  run: Partial<Pick<Run, 'leadReviewer' | 'expected' | 'launched'>>
): boolean {
  const lead = run.leadReviewer
  if (!lead || !isValidReviewerSlotId(lead)) return false
  const roundLineup =
    Array.isArray(run.expected) && run.expected.length > 0
      ? run.expected
      : Array.isArray(run.launched)
        ? run.launched.map(item => slotKeyOf(item))
        : []
  return roundLineup.length >= 2 && roundLineup.includes(lead)
}

export function isLeadConfirmationRequiredForRound(
  run: Partial<
    Pick<
      Run,
      | 'leadReviewer'
      | 'leadConfirmation'
      | 'reviewMode'
      | 'isBotHomeOnly'
      | 'round'
      | 'maxRounds'
      | 'expected'
      | 'originReviewers'
      | 'launched'
      | 'fixPlan'
      | 'architectureCrossReview'
    >
  >
): boolean {
  if (!isLeadConfirmationEnabled(run)) return false
  // Legacy v1.6.2 multi-round read-only architecture runs ran Lead only after the final cross-review round settled.
  if (isLegacyArchCrossReviewRun(run)) {
    const maxR = Number.isSafeInteger(run.maxRounds) && (run.maxRounds as number) >= 1 ? (run.maxRounds as number) : 1
    const round = Number.isSafeInteger(run.round) && (run.round as number) >= 1 ? (run.round as number) : 1
    if (maxR < 2 || round >= maxR) return true
    const archPhase = run.architectureCrossReview?.phase
    if (
      archPhase === 'converged' ||
      archPhase === 'maxRoundsReached' ||
      archPhase === 'deadlockHalted' ||
      archPhase === 'completed'
    ) {
      return true
    }
    if (run.leadConfirmation && run.leadConfirmation.phase !== 'skipped') {
      return true
    }
    const launched = Array.isArray(run.launched) ? run.launched : []
    if (
      round >= 2 &&
      launched.length >= 2 &&
      launched.every(
        item => item.stage === 'reportReady' && item.crossReview?.parsed === true && item.crossReview.converged === true
      )
    ) {
      return true
    }
    return false
  }
  // New unified 1-round Architecture Mode (r.1 -> r.2 -> r.3) AND Code Mode run Lead curation in every round.
  return true
}

export function isLeadConfirmationPendingOrActive(
  run: Partial<Pick<Run, 'stopRequestedAt' | 'stalledAt' | 'leadConfirmation'>>,
  now = Date.now()
): boolean {
  if (run.stopRequestedAt || run.stalledAt) return false
  const lc = run.leadConfirmation
  if (!lc) return false
  if (lc.phase === 'confirming') return true
  if (lc.phase === 'pending') return !orchestratedWaitStale(lc.startedAt, now)
  return false
}

/**
 * Determine whether pre-fix plan negotiation & confirmation is required before `origin` edits code/docs.
 * Trigger scope (Item #119):
 * - Strictly when `resolveEffectiveFixPlan(run).executor === 'origin'` (non-reviewer fixer)
 * - Excludes `'none'`, `bot-home-readonly`, `direct` dispatch, read-only manual continuations, and all-rejected `skipped` runs
 * - Requires fixing to be allowed in this round (`round < maxRounds` or `manualContinueRound === round`)
 * - Requires >= 1 actionable High/Medium blocking finding
 */
export function isFixPlanConfirmationRequired(
  run: Partial<
    Pick<
      Run,
      | 'reviewMode'
      | 'reviewScope'
      | 'resolvedEffectiveMode'
      | 'resolvedScopeSummary'
      | 'designDocs'
      | 'isBotHomeOnly'
      | 'dispatchMode'
      | 'fixPlan'
      | 'allowDirectFixAndReReview'
      | 'autoFixAndReReview'
      | 'fixWithReviewer'
      | 'coordinator'
      | 'originReviewers'
      | 'expected'
      | 'launched'
      | 'round'
      | 'maxRounds'
      | 'manualContinueRound'
      | 'manualContinuations'
      | 'previousBlockingCount'
      | 'fixHandoff'
      | 'fixPlanConfirmation'
      | 'findingsLedger'
      | 'convergenceHalted'
    >
  >,
  ledgerOverride?: Run['findingsLedger'] | null
): boolean {
  if (run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly') return false
  // Explicit pre-implementation Design / Plan reviews skip meta-plan `plan-confirming` overhead
  // (revising a design doc/proposal directly under Design-Only Revision Guardrails).
  if (isExplicitDesignProposalRun(run)) return false
  if (run.dispatchMode === 'direct') return false
  if (run.convergenceHalted) return false
  const plan = resolveEffectiveFixPlan({
    reviewMode: run.reviewMode,
    isBotHomeOnly: run.isBotHomeOnly,
    fixPlan: run.fixPlan,
    allowDirectFixAndReReview: run.allowDirectFixAndReReview,
    autoFixAndReReview: run.autoFixAndReReview,
    fixWithReviewer: run.fixWithReviewer,
    dispatchMode: run.dispatchMode,
    coordinator: run.coordinator,
    originReviewers: run.originReviewers,
    expected: run.expected ?? []
  })
  if (plan.executor !== 'origin') return false
  const round = Number.isSafeInteger(run.round) && (run.round as number) >= 1 ? (run.round as number) : 1
  const maxRounds = Number.isSafeInteger(run.maxRounds) && (run.maxRounds as number) >= 1 ? (run.maxRounds as number) : 3
  if (
    Array.isArray(run.manualContinuations) &&
    run.manualContinuations.some(c => c.toRound === round)
  ) {
    return false
  }
  const isManualContinue = typeof run.manualContinueRound === 'number' && run.manualContinueRound === round
  if (!isManualContinue && round >= maxRounds) return false
  if (run.fixHandoff?.phase === 'skipped') return false

  const ledger = ledgerOverride !== undefined ? ledgerOverride : run.findingsLedger
  if (ledger && Array.isArray(ledger.entries)) {
    const actionableInLedger = ledger.entries.some(e =>
      isManualContinue
        ? isBlockingSeverity(e.severity) &&
          !isBlockingEntryResolved(e) &&
          !isEntryAuthorRejectedOrDisputed(e) &&
          e.disposition !== 'deferred'
        : isEntryEligibleForProposerFix(e)
    )
    if (actionableInLedger) return true
    if (ledger.entries.length > 0 || ledger.leadConfirmationStatus === 'confirmed') {
      // Structured ledger exists (or Lead confirmed zero blockers) and zero actionable blockers remain.
      if (isManualContinue && (run.previousBlockingCount ?? 0) > 0 && run.fixPlanConfirmation) {
        return true
      }
      return false
    }
  }

  const launched = Array.isArray(run.launched) ? run.launched : []
  const anyReadyBlocked = launched.some(
    item => item.stage === 'reportReady' && itemNeedsSelfFix(item, run as Run)
  )
  if (anyReadyBlocked) return true
  if (isManualContinue && launched.every(item => item.stage !== 'reportReady')) {
    return (run.previousBlockingCount ?? 0) > 0 || Boolean(run.fixPlanConfirmation)
  }
  return false
}

/**
 * Resolve the authoritative reviewer slot(s) that must confirm an `origin` fix plan before editing:
 * - When Lead Reviewer is active (`isLeadConfirmationEnabled`): Lead Reviewer ONLY.
 * - Otherwise: active reviewer slot(s) that raised >= 1 actionable High/Medium blocking finding
 *   (deduped in active lineup order; fallback to `fixNeededSlots` for summary-only reports, or active
 *   `originLineup` if all original proposers were removed on continuation — NEVER resurrect removed reviewers).
 */
export function resolveFixPlanConfirmers(
  run: Partial<
    Pick<
      Run,
      | 'leadReviewer'
      | 'expected'
      | 'originReviewers'
      | 'launched'
      | 'findingsLedger'
      | 'manualContinueRound'
      | 'round'
    >
  >,
  ledgerOverride?: Run['findingsLedger'] | null
): ReviewerSlotId[] {
  const launched = Array.isArray(run.launched) ? run.launched : []
  const rawLineup =
    Array.isArray(run.expected) && run.expected.length > 0
      ? run.expected
      : Array.isArray(run.originReviewers) && run.originReviewers.length > 0
        ? run.originReviewers
        : launched.map(item => slotKeyOf(item))
  const lineup = Array.from(new Set(rawLineup.filter(s => isValidReviewerSlotId(s))))
  if (lineup.length === 0) return []

  if (isLeadConfirmationEnabled({ leadReviewer: run.leadReviewer, expected: lineup, launched })) {
    return [run.leadReviewer!]
  }

  const ledger = ledgerOverride !== undefined ? ledgerOverride : run.findingsLedger
  const isManualContinue =
    typeof run.manualContinueRound === 'number' &&
    typeof run.round === 'number' &&
    run.manualContinueRound === run.round
  if (ledger && Array.isArray(ledger.entries) && ledger.entries.length > 0) {
    const proposerSet = new Set<ReviewerSlotId>()
    for (const entry of sortLedgerEntriesByPriority(ledger.entries)) {
      const eligible = isManualContinue
        ? isBlockingSeverity(entry.severity) &&
          !isBlockingEntryResolved(entry) &&
          !isEntryAuthorRejectedOrDisputed(entry) &&
          entry.disposition !== 'deferred'
        : isEntryEligibleForProposerFix(entry)
      if (!eligible) continue
      for (const s of entry.sources || []) {
        if (isValidReviewerSlotId(s) && lineup.includes(s)) {
          proposerSet.add(s)
        }
      }
    }
    const orderedProposers = lineup.filter(s => proposerSet.has(s))
    if (orderedProposers.length > 0) return orderedProposers
  }

  const fixNeededSlots = launched
    .filter(item => item.stage === 'reportReady' && itemNeedsSelfFix(item, run as Run))
    .map(item => slotKeyOf(item))
    .filter(s => lineup.includes(s))
  if (fixNeededSlots.length > 0) {
    return lineup.filter(s => fixNeededSlots.includes(s))
  }

  // Fallback (e.g. continuation where user removed all original proposers): active lineup only.
  return lineup
}

export function isFixPlanConfirmationPendingOrActive(
  run: Partial<Pick<Run, 'stopRequestedAt' | 'stalledAt' | 'fixPlanConfirmation'>>,
  now = Date.now()
): boolean {
  if (run.stopRequestedAt || run.stalledAt) return false
  const fp = run.fixPlanConfirmation
  if (!fp) return false
  if (fp.phase === 'confirming' || fp.phase === 'revising') return true
  if (fp.phase === 'pending') return !orchestratedWaitStale(fp.startedAt, now)
  return false
}

export function computeLedgerOpenCounts(
  ledger: Pick<NonNullable<Run['findingsLedger']>, 'entries' | 'leadConfirmationStatus'>,
  launched: readonly Pick<AgentResult, 'agent' | 'slotId' | 'stage' | 'findings'>[],
  round: number,
  rawFallback: { high: number; medium: number; low: number; info: number }
): {
  high: number
  medium: number
  low: number
  info: number
  untrackedHigh: number
  untrackedMedium: number
  hasUntrackedBlockingReport: boolean
} {
  let hasUntrackedBlockingReport = false
  let untrackedHigh = 0
  let untrackedMedium = 0

  for (const item of launched) {
    if (item.stage !== 'reportReady') continue
    const f = item.findings
    if (!f?.parsed) {
      if (f?.verdict === 'blocked') hasUntrackedBlockingReport = true
      continue
    }
    const slotHigh = Math.max(0, Math.trunc(f.high || 0))
    const slotMedium = Math.max(0, Math.trunc(f.medium || 0))
    const slotBlocking = slotHigh + slotMedium
    const requiredTracked = Math.max(slotBlocking, f.verdict === 'blocked' ? 1 : 0)
    if (requiredTracked <= 0) continue
    const slotId = slotKeyOf(item)
    let trackedForSlot = 0
    let trackedHigh = 0
    let trackedMedium = 0
    for (const entry of ledger.entries) {
      const obs = Array.isArray(entry.observations) ? entry.observations : []
      let obsHigh = 0
      let obsMed = 0
      for (const o of obs) {
        if (o.round === round && o.slotId === slotId) {
          if (o.severity === 'high') obsHigh++
          else if (o.severity === 'medium') obsMed++
        }
      }
      const currentRoundBlockingObs = obsHigh + obsMed
      const fallbackCurrentRoundSource =
        obs.length === 0 &&
        entry.lastSeenRound === round &&
        (isBlockingSeverity(entry.severity) ||
          (entry.originalSeverity !== undefined && isBlockingSeverity(entry.originalSeverity)) ||
          entry.leadDecision === 'downgraded' ||
          entry.leadDecision === 'upgraded' ||
          entry.leadDecision === 'merged' ||
          entry.leadDecision === 'rejected') &&
        Array.isArray(entry.sources) &&
        entry.sources.includes(slotId)
          ? 1
          : 0
      const hasNonPassingVote =
        isBlockingSeverity(entry.severity) &&
        Array.isArray(entry.verifications) &&
        entry.verifications.some(
          v =>
            v.round === round &&
            v.slotId === slotId &&
            (v.result === 'not_fixed' || v.result === 'regressed' || v.result === 'upheld')
        )
      const entryTracked = Math.max(currentRoundBlockingObs, fallbackCurrentRoundSource, hasNonPassingVote ? 1 : 0)
      if (entryTracked > 0) {
        trackedForSlot += entryTracked
        if (currentRoundBlockingObs > 0) {
          trackedHigh += obsHigh
          trackedMedium += obsMed
        } else {
          const effOrigSev = entry.originalSeverity ?? entry.severity
          if (effOrigSev === 'high') trackedHigh += entryTracked
          else trackedMedium += entryTracked
        }
      }
    }
    if (trackedForSlot < requiredTracked) {
      hasUntrackedBlockingReport = true
      const blockingDeficit = Math.max(0, slotBlocking - trackedForSlot)
      if (blockingDeficit > 0) {
        const addH = Math.min(blockingDeficit, Math.max(0, slotHigh - trackedHigh))
        const addM = blockingDeficit - addH
        untrackedHigh += addH
        untrackedMedium += addM
      }
    }
  }

  let effHigh = 0
  let effMedium = 0
  let effLow = 0
  let effInfo = 0
  let anyLowEntry = false
  let anyInfoEntry = false
  for (const e of ledger.entries) {
    if (e.severity === 'low') anyLowEntry = true
    else if (e.severity === 'info') anyInfoEntry = true
    if (isLedgerEntryClosed(e)) continue
    if (e.severity === 'high') effHigh++
    else if (e.severity === 'medium') effMedium++
    else if (e.severity === 'low') effLow++
    else if (e.severity === 'info') effInfo++
  }

  return {
    high: effHigh + untrackedHigh,
    medium: effMedium + untrackedMedium,
    low: ledger.leadConfirmationStatus === 'confirmed' || anyLowEntry ? effLow : rawFallback.low,
    info: ledger.leadConfirmationStatus === 'confirmed' || anyInfoEntry ? effInfo : rawFallback.info,
    untrackedHigh,
    untrackedMedium,
    hasUntrackedBlockingReport
  }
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
  | 'reviewMode'
  | 'reviewScope'
  | 'resolvedScopeSummary'
  | 'convergenceLocked'
  | 'fixedBy'
  | 'previousRunId'
  | 'isBotHomeOnly'
> & Partial<Pick<Run, 'runId' | 'userSignOff' | 'findingsLedger' | 'architectureCrossReview' | 'dispatchMode' | 'expected' | 'originReviewers' | 'fixPlan' | 'leadReviewer' | 'leadConfirmation' | 'fixPlanConfirmation' | 'manualContinueRound'>>): CrRunGate {
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const maxRounds = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : 3
  const effectiveAutoCap =
    typeof run.manualContinueRound === 'number' &&
    Number.isSafeInteger(run.manualContinueRound) &&
    run.manualContinueRound >= 1
      ? Math.min(maxRounds, run.manualContinueRound)
      : maxRounds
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
  const unparsedSlots: ReviewerSlotId[] = []

  for (const item of launched) {
    if (item.stage === 'reportReady') doneCount++
    else if (item.status === 'failed' || item.status === 'cancelled') failedCount++
    else activeCount++

    const f = item.findings
    if (f?.parsed) {
      parsedCount++
      high += Math.max(0, Math.trunc(f.high || 0))
      medium += Math.max(0, Math.trunc(f.medium || 0))
      low += Math.max(0, Math.trunc(f.low || 0))
      info += Math.max(0, Math.trunc(f.info || 0))
    } else if (f?.verdict === 'blocked') {
      anyBlockedVerdict = true
    } else if (item.stage === 'reportReady') {
      unparsedSlots.push(slotKeyOf(item))
    }
  }

  const ledger = run.findingsLedger
  // Whenever a structured findings ledger exists (and either Lead confirmed it or at least one report in this
  // round has landed), compute active/open counts strictly from open ledger entries (excluding verified-fixed,
  // dismissed, accepted-risk, user-rejected, reviewer-withdrawn-with-evidence, Lead-rejected, and Lead-merged
  // historical entries) plus any untracked current-round summary-only blocking findings.
  const ledgerOpenCounts =
    ledger && Array.isArray(ledger.entries)
      ? computeLedgerOpenCounts(ledger, launched, round, { high, medium, low, info })
      : null
  const useLedgerCounts = Boolean(
    ledger &&
    Array.isArray(ledger.entries) &&
    (ledger.leadConfirmationStatus === 'confirmed' || (ledger.entries.length > 0 && doneCount > 0))
  )
  if (useLedgerCounts && ledgerOpenCounts) {
    high = ledgerOpenCounts.high
    medium = ledgerOpenCounts.medium
    low = ledgerOpenCounts.low
    info = ledgerOpenCounts.info
  }

  const blocking = high + medium
  const advisory = low + info
  const total = blocking + advisory
  const reportsComplete = launched.length > 0 && doneCount === launched.length && failedCount === 0
  const coverageApplies = runRequiresCoverageDeclaration(run)
  let coverageStatus: CrRunGate['coverageStatus'] = 'notApplicable'
  if (coverageApplies && doneCount > 0) {
    let anyPartial = false
    let anyUndeclared = false
    for (const item of launched) {
      if (item.stage !== 'reportReady') continue
      const st = item.coverage?.status ?? 'undeclared'
      if (st === 'partial') anyPartial = true
      else if (st !== 'complete') anyUndeclared = true
    }
    coverageStatus = anyPartial ? 'partial' : anyUndeclared ? 'undeclared' : 'complete'
  }
  const fix = run.fixHandoff
  const userStopped = Boolean(run.stopRequestedAt && run.stopReason !== 'convergence_halted')
  const planFailedClosed = Boolean(
    run.fixPlanConfirmation &&
    (run.fixPlanConfirmation.phase === 'unparsed' ||
      run.fixPlanConfirmation.phase === 'rejected' ||
      run.fixPlanConfirmation.phase === 'failed')
  )
  const isFixing = Boolean(
    fix &&
    !run.stopRequestedAt &&
    !run.stalledAt &&
    !planFailedClosed &&
    (fix.phase === 'fixing' || (fix.phase === 'fixApplied' && !orchestratedWaitStale(fix.completedAt || fix.startedAt)))
  )
  const missingVerificationSlots = ledger?.missingVerificationSlots && ledger.missingVerificationSlots.length > 0
    ? [...ledger.missingVerificationSlots]
    : []
  const missingVerificationIssueIds = ledger?.missingVerificationIssueIds && ledger.missingVerificationIssueIds.length > 0
    ? [...ledger.missingVerificationIssueIds]
    : []
  const verProgress = computeLedgerVerificationProgress(ledger)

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
    unparsedCount: unparsedSlots.length,
    ...(unparsedSlots.length > 0 ? { unparsedSlots } : {}),
    ...(missingVerificationSlots.length > 0 ? { missingVerificationSlots } : {}),
    ...(missingVerificationIssueIds.length > 0 ? { missingVerificationIssueIds } : {}),
    ...(verProgress ? { verifiedBlockingCount: verProgress.verified, trackedBlockingCount: verProgress.total } : {}),
    coverageStatus,
    reportsComplete,
    anyBlockedVerdict,
    needsNextRound,
    nextRound: Math.max(1, Math.min(maxRounds, nextRound)),
    canAutoPass
  })

  const isArch = run.reviewMode === 'architecture' && !run.isBotHomeOnly && run.fixPlan?.reason !== 'bot-home-readonly'
  const isLegacyArch = isLegacyArchCrossReviewRun(run)
  const isIntraArch = isIntraRoundArchCrossReviewEnabled(run)
  const archCrossEnabled = isArchitectureCrossReviewEnabled(run)
  const archPhase = run.architectureCrossReview?.phase
  const isAwaitingArchCrossReview = isArchitectureCrossReviewAwaitingNextRound(run)
  const archTerminalStop =
    archPhase === 'converged' ||
    archPhase === 'maxRoundsReached' ||
    archPhase === 'deadlockHalted' ||
    archPhase === 'completed' ||
    archPhase === 'stopped'
  const archAllReadyConverged =
    doneCount > 0 &&
    launched.every(
      item => item.stage === 'reportReady' && item.crossReview?.parsed === true && item.crossReview.converged === true
    )
  const archNeedsNextRound = Boolean(
    isLegacyArch &&
    archCrossEnabled &&
    !userStopped &&
    !run.stalledAt &&
    !archTerminalStop &&
    round < maxRounds &&
    (round === 1 || !archAllReadyConverged)
  )
  const archOpenTradeOffsAtStop = Boolean(
    isArch &&
    (archPhase === 'deadlockHalted' ||
      (archPhase === 'maxRoundsReached' && (run.architectureCrossReview?.unconvergedSlots?.length ?? 0) > 0))
  )
  const blockingNeedsNextRound = isLegacyArch
    ? archNeedsNextRound
    : (run.fixPlan?.executor === 'none' ? false : round < effectiveAutoCap)
  const blockingNextRound = blockingNeedsNextRound ? round + 1 : round

  if (run.stalledAt && !reportsComplete) {
    return make('INCOMPLETE', 'stalled', false, round)
  }
  if (
    typeof run.manualContinueRound === 'number' &&
    run.manualContinueRound === round &&
    doneCount === 0 &&
    !userStopped
  ) {
    const fp = run.fixPlanConfirmation
    if (fp) {
      if (fp.phase === 'unparsed' || fp.phase === 'failed') return make('INCOMPLETE', 'fixPlanUnparsed', false, round)
      if (fp.phase === 'rejected') return make('BLOCKED', 'fixPlanRejected', false, round)
      if (isFixPlanConfirmationPendingOrActive(run)) return make('IN_PROGRESS', 'planConfirming', false, round)
      if (fp.phase === 'pending') return make('INCOMPLETE', 'fixPlanUnparsed', false, round)
    }
    if (fix?.phase === 'halted') return make('BLOCKED', 'fixHalted', false, round)
    if (fix?.phase === 'failed') return make('BLOCKED', 'fixFailed', false, round)
  }
  if (isFixing && fix?.phase === 'fixing' && !userStopped && run.dispatchSettled !== false) {
    return make('IN_PROGRESS', 'fixing', false, round)
  }
  if (activeCount > 0 || (run.dispatchSettled === false && !userStopped)) {
    const activeReason: CrGateReason = userStopped
      ? 'stopped'
      : isLegacyArch && round >= 2
        ? 'crossReviewing'
        : 'active'
    return make('IN_PROGRESS', activeReason, false, round)
  }
  if (isFixing) {
    return make('IN_PROGRESS', 'fixing', false, round)
  }
  // M3: If the user manually stopped the run and ANY reviewer is incomplete OR ANY report landed at/after
  // stopRequestedAt, the run MUST conclude as STOPPED (never PASS) while still preserving all parsed findings.
  const anyReportLandedAtOrAfterStop = Boolean(
    userStopped &&
    typeof run.stopRequestedAt === 'number' &&
    launched.some(item => {
      if (item.stage !== 'reportReady') return false
      const reportTs = Math.max(item.reportMtimeMs || 0, item.completedAt || 0)
      return reportTs >= run.stopRequestedAt!
    })
  )
  if (userStopped && (!reportsComplete || fix?.phase === 'stopped' || run.leadConfirmation?.phase === 'stopped' || run.fixPlanConfirmation?.phase === 'stopped' || archPhase === 'stopped' || anyReportLandedAtOrAfterStop)) {
    return make('STOPPED', 'stopped', false, round)
  }
  if (!reportsComplete || failedCount > 0 || launched.length === 0) {
    return make('INCOMPLETE', 'incomplete', false, round)
  }
  if (unparsedSlots.length > 0) {
    return make('INCOMPLETE', 'unparsedReport', false, round)
  }
  if (missingVerificationSlots.length > 0) {
    return make('INCOMPLETE', 'missingVerification', false, round)
  }
  if (isIntraArch) {
    if (isIntraRoundArchCrossReviewPendingOrActive(run)) {
      return make('IN_PROGRESS', 'crossReviewing', false, round)
    }
    if (archPhase === 'awaitingCrossReview') {
      return make('INCOMPLETE', 'stalled', false, round)
    }
  } else if (isLegacyArch && isAwaitingArchCrossReview && round < maxRounds) {
    return make('IN_PROGRESS', 'crossReviewing', true, round + 1)
  }
  const leadRequiredNow = isLeadConfirmationRequiredForRound(run)
  if (leadRequiredNow) {
    if (
      run.leadConfirmation?.phase === 'unparsed' ||
      run.leadConfirmation?.phase === 'failed' ||
      ledger?.leadConfirmationStatus === 'unparsed'
    ) {
      return make('INCOMPLETE', 'leadConfirmationUnparsed', false, round)
    }
    if (isLeadConfirmationPendingOrActive(run)) {
      return make('IN_PROGRESS', 'leadConfirming', false, round)
    }
    if (run.leadConfirmation?.phase === 'pending') {
      // Stale/abandoned pending Lead confirmation: fail-closed (never falsely settle as PASS).
      return make('INCOMPLETE', 'leadConfirmationUnparsed', false, round)
    }
  }
  const fp = run.fixPlanConfirmation
  if (fp && fp.phase !== 'approved' && fp.phase !== 'skipped') {
    if (fp.phase === 'unparsed' || fp.phase === 'failed') {
      return make('INCOMPLETE', 'fixPlanUnparsed', false, round)
    }
    if (fp.phase === 'rejected') {
      return make('BLOCKED', 'fixPlanRejected', false, round)
    }
    if (isFixPlanConfirmationPendingOrActive(run)) {
      return make('IN_PROGRESS', 'planConfirming', false, round)
    }
    if (fp.phase === 'pending') {
      // Stale/abandoned pending fix-plan confirmation: fail-closed.
      return make('INCOMPLETE', 'fixPlanUnparsed', false, round)
    }
  }
  if (run.convergenceHalted) {
    return make('BLOCKED', 'convergenceHalted', false, round)
  }
  if (fix?.phase === 'failed') {
    return make('BLOCKED', 'fixFailed', round < effectiveAutoCap, round + 1)
  }
  if (fix?.phase === 'halted') {
    return make('BLOCKED', 'fixHalted', false, round)
  }
  const hasValidUserSignOff = (expectedReason: 'authorRejectedFindings' | 'manualSignOffRequired'): boolean => {
    const so = run.userSignOff
    if (!so || typeof so.signedOffAt !== 'number' || !Number.isFinite(so.signedOffAt)) return false
    if (run.runId && so.runId !== run.runId) return false
    if (so.round !== round) return false
    if (so.previousReason && so.previousReason !== expectedReason) return false
    if (blocking > so.signedOffBlockingCount) return false
    if (low > so.signedOffLowCount) return false
    return true
  }

  if (ledger && Array.isArray(ledger.entries)) {
    const blockingEntries = ledger.entries.filter(e => isBlockingSeverity(e.severity))
    const unresolvedBlockers = blockingEntries.filter(e => !isBlockingEntryResolved(e))
    const unresolvedActionable = unresolvedBlockers.filter(e => !isEntryAuthorRejectedOrDisputed(e))
    const unresolvedDisputed = unresolvedBlockers.filter(e => isEntryAuthorRejectedOrDisputed(e))
    const hasUserResolvedOverride = blockingEntries.some(
      e => (e.validity === 'rejected' && e.validityActor === 'user') || e.disposition === 'accepted_risk' || e.disposition === 'dismissed'
    )

    // Detect any current-round blocking signal not accounted for in `blockingEntries`:
    // 1. Any unparsed report carrying an explicit `verdict: 'blocked'` (`anyBlockedVerdict`), OR
    // 2. Any parsed report whose current-round blocking declaration (High+Medium count or explicit
    //    `verdict: 'blocked'`) exceeds the current-round blocking observations / non-passing
    //    verification votes tracked for that slot in `blockingEntries` (e.g. a Round 2+ regression
    //    flagged in `reviewdock-summary` with missing/malformed `reviewdock-findings` while
    //    inherited Round 1 entries are already resolved).
    const hasUntrackedBlockingReport = Boolean(anyBlockedVerdict || ledgerOpenCounts?.hasUntrackedBlockingReport)

    if (unresolvedActionable.length > 0) {
      const hasExplicitUnresolvedFix = unresolvedActionable.some(
        e => (e.disposition === 'to_fix' && e.dispositionActor === 'user') || e.verification === 'failed'
      )
      if (fix?.phase === 'skipped' && !hasExplicitUnresolvedFix) {
        if (hasValidUserSignOff('authorRejectedFindings')) {
          return make('PASS_WITH_NOTES', 'userSignedOff', false, round)
        }
        return make('NEEDS_SIGN_OFF', 'authorRejectedFindings', false, round)
      }
      return make('BLOCKED', 'blockingFindings', blockingNeedsNextRound, blockingNextRound)
    }

    if (hasUntrackedBlockingReport) {
      if (fix?.phase === 'skipped') {
        if (hasValidUserSignOff('authorRejectedFindings')) {
          return make('PASS_WITH_NOTES', 'userSignedOff', false, round)
        }
        return make('NEEDS_SIGN_OFF', 'authorRejectedFindings', false, round)
      }
      return make('BLOCKED', 'blockingFindings', blockingNeedsNextRound, blockingNextRound)
    }

    if (unresolvedDisputed.length > 0) {
      if (hasValidUserSignOff('authorRejectedFindings')) {
        return make('PASS_WITH_NOTES', 'userSignedOff', false, round)
      }
      return make('NEEDS_SIGN_OFF', 'authorRejectedFindings', false, round)
    }

    // All blocking ledger entries are resolved!
    const lowEntries = ledger.entries.filter(
      e => e.severity === 'low' && !isEntryExcludedByLead(e)
    )
    const effectiveLowCount = ledger.leadConfirmationStatus === 'confirmed'
      ? lowEntries.filter(e => !isLedgerEntryClosed(e)).length
      : lowEntries.length > 0
        ? lowEntries.filter(e => !isLedgerEntryClosed(e)).length
        : low
    if (effectiveLowCount > 0) {
      if (!canAutoPass) {
        if (hasValidUserSignOff('manualSignOffRequired')) {
          return make('PASS_WITH_NOTES', 'userSignedOff', false, 1)
        }
        return make('NEEDS_SIGN_OFF', 'manualSignOffRequired', false, 1)
      }
      return make('PASS_WITH_NOTES', 'advisoryOnly', false, 1)
    }
    if (hasUserResolvedOverride) {
      return make('PASS_WITH_NOTES', 'userTriaged', false, 1)
    }
    if (info > 0) {
      return make('PASS_WITH_NOTES', 'advisoryOnly', false, 1)
    }
    if (archOpenTradeOffsAtStop) {
      return make('PASS_WITH_NOTES', 'advisoryOnly', false, round)
    }
    if (
      !isLegacyArch &&
      run.reviewScope === 'full-repo' &&
      coverageApplies &&
      coverageStatus !== 'complete'
    ) {
      return make('PASS_WITH_NOTES', 'incompleteCoverage', false, 1)
    }
    return make('PASS', 'clean', archNeedsNextRound, archNeedsNextRound ? round + 1 : 1)
  }

  if (blocking > 0 || anyBlockedVerdict) {
    if (fix?.phase === 'skipped') {
      if (hasValidUserSignOff('authorRejectedFindings')) {
        return make('PASS_WITH_NOTES', 'userSignedOff', false, round)
      }
      return make('NEEDS_SIGN_OFF', 'authorRejectedFindings', false, round)
    }
    return make('BLOCKED', 'blockingFindings', blockingNeedsNextRound, blockingNextRound)
  }
  // O6 (D1 default): Low / Info findings are advisory only and NEVER block or force Round 2.
  // When allowPassAtMaxRoundsWithoutMediumOrHigh is false, Low-only runs require sign-off on EVERY round.
  if (low > 0) {
    if (!canAutoPass) {
      if (hasValidUserSignOff('manualSignOffRequired')) {
        return make('PASS_WITH_NOTES', 'userSignedOff', false, 1)
      }
      return make('NEEDS_SIGN_OFF', 'manualSignOffRequired', false, 1)
    }
    return make('PASS_WITH_NOTES', 'advisoryOnly', archNeedsNextRound, archNeedsNextRound ? round + 1 : 1)
  }
  if (info > 0 || archOpenTradeOffsAtStop) {
    return make('PASS_WITH_NOTES', 'advisoryOnly', archNeedsNextRound, archNeedsNextRound ? round + 1 : 1)
  }
  // O2 (D2 default): In full-repo unified mode outside convergence lock (and excluding legacy read-only architecture),
  // partial or undeclared coverage prevents an unqualified PASS and caps verdict at PASS_WITH_NOTES.
  if (
    !isLegacyArch &&
    run.reviewScope === 'full-repo' &&
    coverageApplies &&
    coverageStatus !== 'complete'
  ) {
    return make('PASS_WITH_NOTES', 'incompleteCoverage', false, 1)
  }
  return make('PASS', 'clean', archNeedsNextRound, archNeedsNextRound ? round + 1 : 1)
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
  | 'reviewMode'
  | 'isBotHomeOnly'
  | 'round'
  | 'maxRounds'
  | 'allowDirectFixAndReReview'
  | 'fixPlan'
  | 'allowPassAtMaxRoundsWithoutMediumOrHigh'
  | 'dispatchSettled'
  | 'stopRequestedAt'
  | 'stopReason'
  | 'stalledAt'
  | 'convergenceHalted'
  | 'fixHandoff'
  | 'launched'
> & Partial<Pick<Run, 'findingsLedger' | 'architectureCrossReview' | 'expected' | 'originReviewers' | 'dispatchMode' | 'manualContinueRound'>>): boolean {
  if (run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly') return false
  if (run.stopRequestedAt || run.stalledAt) return false
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const maxRounds = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : 3
  if (round >= maxRounds) return false
  if (
    typeof run.manualContinueRound === 'number' &&
    Number.isSafeInteger(run.manualContinueRound) &&
    run.manualContinueRound >= 1 &&
    round >= run.manualContinueRound
  ) {
    return false
  }
  if (isLegacyArchCrossReviewRun(run)) {
    if (!isArchitectureCrossReviewEnabled(run)) return false
    const archPhase = run.architectureCrossReview?.phase
    if (
      archPhase === 'converged' ||
      archPhase === 'maxRoundsReached' ||
      archPhase === 'deadlockHalted' ||
      archPhase === 'completed' ||
      archPhase === 'stopped'
    ) {
      return false
    }
    if (archPhase === 'awaitingCrossReview') return true
    const launched = Array.isArray(run.launched) ? run.launched : []
    const allReady = launched.length >= 2 && launched.every(x => x.stage === 'reportReady')
    if (!allReady) return false
    if (collectUnparsedReportSlots(launched).length > 0) return false
    if (round === 1) return true
    return !launched.every(x => x.crossReview?.parsed === true && x.crossReview.converged === true)
  }
  const fixEnabled = run.fixPlan ? run.fixPlan.executor !== 'none' : Boolean(run.allowDirectFixAndReReview)
  if (!fixEnabled) return false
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
    headSha?: string
    baselineDigest?: string
    reviewScope?: ReviewScopeMode
    reviewMode?: ReviewMode
    isBotHomeOnly?: boolean
    maxRounds?: number
  }
): number {
  if (options?.isBotHomeOnly || w.isBotHomeOnly) return 1
  if (resetRound || !previous) return 1
  if (options?.reviewMode && (previous.reviewMode ?? 'code') !== options.reviewMode) return 1
  if ((previous.branch || '') !== (w.branch || '')) return 1
  const prevRound = Number.isSafeInteger(previous.round) && previous.round >= 1 ? previous.round : 1
  const prevMaxRounds = Number.isSafeInteger(previous.maxRounds) && previous.maxRounds >= 1 ? previous.maxRounds : 3
  const hasManualExtension = Boolean(
    (Array.isArray(previous.manualExtensions) && previous.manualExtensions.length > 0) ||
    (Array.isArray(previous.manualContinuations) && previous.manualContinuations.length > 0) ||
    (typeof previous.manualContinueRound === 'number' && previous.manualContinueRound >= 1)
  )
  const configuredMaxRounds =
    Number.isSafeInteger(options?.maxRounds) && (options!.maxRounds as number) >= 1
      ? (options!.maxRounds as number)
      : prevMaxRounds
  const maxRounds = Math.max(1, hasManualExtension ? Math.max(configuredMaxRounds, prevMaxRounds) : configuredMaxRounds)
  const prevStartedAt = resolveActiveRunStartedAt(previous)
  if (prevStartedAt && nowMs - prevStartedAt > ROUND_CARRYOVER_WINDOW_MS) return 1
  // Scope mode or baseline/working-tree scope token changed -> start fresh at Round 1.
  // For convergence-locked R2+ runs (which resolve handoff scope as 'uncommitted' while storing the user's
  // configured reviewScope), allow an unchanged baselineDigest + headSha to keep the current round on retry.
  if (options?.reviewScope && previous.reviewScope && previous.reviewScope !== options.reviewScope) return 1
  const exactConvergenceBaselineMatch = Boolean(
    isRunConvergenceLocked(previous) &&
    previous.baselineDigest &&
    options?.baselineDigest &&
    previous.baselineDigest === options.baselineDigest &&
    (!previous.headSha || !options?.headSha || previous.headSha === options.headSha)
  )
  if (
    options?.scopeToken &&
    previous.scopeToken &&
    previous.scopeToken !== options.scopeToken &&
    !exactConvergenceBaselineMatch
  ) {
    return 1
  }
  // Incomplete, failed, or manually stopped previous round -> retry stays at current round (never increments).
  if ((previous.stopRequestedAt && previous.stopReason !== 'convergence_halted') || !previous.reportsComplete || previous.failed.length > 0) {
    return Math.min(maxRounds, prevRound)
  }
  const gate = evaluateGate(previous)
  if (gate.verdict === 'IN_PROGRESS' || gate.verdict === 'STOPPED' || gate.verdict === 'INCOMPLETE') {
    return Math.min(maxRounds, prevRound)
  }
  if (options?.reviewMode === 'architecture') {
    const prevFixEnabled = previous.fixPlan
      ? previous.fixPlan.executor !== 'none'
      : Boolean(previous.autoFixAndReReview ?? previous.allowDirectFixAndReReview)
    if (!prevFixEnabled) return 1
  }
  if (gate.verdict === 'BLOCKED') {
    return Math.min(maxRounds, prevRound + 1)
  }
  return 1
}

export function isRunActive(run: Run | null): boolean {
  if (!run || run.stalledAt) return false
  if (isArchitectureCrossReviewAwaitingNextRound(run)) return true
  if (isLeadConfirmationPendingOrActive(run)) return true
  if (isFixPlanConfirmationPendingOrActive(run)) return true
  if (
    typeof run.manualContinueRound === 'number' &&
    run.manualContinueRound === run.round &&
    (run.fixHandoff?.phase === 'halted' ||
      run.fixHandoff?.phase === 'failed' ||
      run.fixPlanConfirmation?.phase === 'rejected' ||
      run.fixPlanConfirmation?.phase === 'unparsed' ||
      run.fixPlanConfirmation?.phase === 'failed') &&
    run.launched.every(x => x.stage !== 'reportReady')
  ) {
    return false
  }
  if (run.fixHandoff && (run.fixHandoff.phase === 'fixing' || run.fixHandoff.phase === 'fixApplied')) {
    if (run.stopRequestedAt) return false
    if (
      run.fixPlanConfirmation &&
      (run.fixPlanConfirmation.phase === 'unparsed' ||
        run.fixPlanConfirmation.phase === 'rejected' ||
        run.fixPlanConfirmation.phase === 'failed')
    ) {
      return false
    }
    if (run.fixHandoff.phase === 'fixApplied' && orchestratedWaitStale(run.fixHandoff.completedAt || run.fixHandoff.startedAt)) return false
    return true
  }
  return run.launched.some(
    x => x.status === 'pending' || x.status === 'unknown' || (x.status === 'accepted' && x.stage !== 'reportReady')
  )
}

export function countRemainingActionableBlocking(
  run: Pick<Run, 'findingsLedger' | 'dedupedFindings' | 'launched' | 'round' | 'maxRounds' | 'allowPassAtMaxRoundsWithoutMediumOrHigh' | 'dispatchSettled' | 'stopRequestedAt' | 'stopReason' | 'stalledAt' | 'convergenceHalted' | 'fixHandoff' | 'reviewMode' | 'reviewScope' | 'resolvedScopeSummary' | 'convergenceLocked' | 'fixedBy' | 'previousRunId' | 'isBotHomeOnly'> &
    Partial<Pick<Run, 'runId' | 'userSignOff' | 'architectureCrossReview' | 'dispatchMode' | 'expected' | 'originReviewers' | 'fixPlan' | 'leadReviewer' | 'leadConfirmation' | 'manualContinueRound'>>,
  precomputedGate?: CrRunGate
): { high: number; medium: number; total: number; issueIds: string[] } {
  const gate = precomputedGate ?? evaluateGate(run)
  const ledger = run.findingsLedger
  if (ledger && Array.isArray(ledger.entries)) {
    const ordered = sortLedgerEntriesByPriority(ledger.entries)
    let high = 0
    let medium = 0
    const issueIds: string[] = []
    for (const entry of ordered) {
      if (!isBlockingSeverity(entry.severity)) continue
      if (isBlockingEntryResolved(entry)) continue
      if (isEntryAuthorRejectedOrDisputed(entry)) continue
      if (entry.disposition === 'deferred') continue
      if (entry.severity === 'high') high++
      else if (entry.severity === 'medium') medium++
      issueIds.push(entry.issueId)
    }
    if (high + medium > 0 || ledger.entries.length > 0) {
      return { high, medium, total: high + medium, issueIds }
    }
    // Ledger exists with 0 structured entries (summary-only legacy reports)
    if (gate.verdict === 'BLOCKED' && gate.parsedCount > 0 && gate.high + gate.medium > 0) {
      return { high: gate.high, medium: gate.medium, total: gate.high + gate.medium, issueIds: [] }
    }
    return { high: 0, medium: 0, total: 0, issueIds: [] }
  }

  if (Array.isArray(run.dedupedFindings) && run.dedupedFindings.length > 0) {
    let high = 0
    let medium = 0
    const issueIds: string[] = []
    for (const f of run.dedupedFindings) {
      if (f.status === 'resolved') continue
      if (f.severity === 'high') {
        high++
        if (f.issueId) issueIds.push(f.issueId)
      } else if (f.severity === 'medium') {
        medium++
        if (f.issueId) issueIds.push(f.issueId)
      }
    }
    return { high, medium, total: high + medium, issueIds }
  }

  if (gate.verdict === 'BLOCKED' && gate.parsedCount > 0 && gate.high + gate.medium > 0) {
    return { high: gate.high, medium: gate.medium, total: gate.high + gate.medium, issueIds: [] }
  }
  return { high: 0, medium: 0, total: 0, issueIds: [] }
}

/**
 * Authoritative fail-closed eligibility evaluator for manual "+1 round" Fix & Re-Review continuation.
 * Strictly requires ALL of:
 * 1. Non-Bot-Home run (both Code Mode AND writable Architecture Mode are supported!).
 * 2. Writable fix plan enabled (`resolveEffectiveFixPlan(run).executor !== 'none'`; rejects legacy read-only `'architecture-mode'`).
 * 3. Run is NOT active, NOT incomplete/unparsed/stopped-by-user, and settled at maxRounds (or halted).
 * 4. Remaining actionable `High + Medium` blocking findings > 0 (honoring user triage & Lead curation).
 */
export function evaluateContinueFixAndReReview(
  run: Run,
  precomputedGate?: CrRunGate,
  options?: { targetFixPlan?: CrFixPlan }
): CrContinueFixEligibility {
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const maxRounds = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : 3
  const nextRound = round + 1
  const nextMaxRounds = round >= maxRounds ? maxRounds + 1 : Math.max(maxRounds, nextRound)
  const fail = (
    reason: CrContinueFixEligibility['reason'],
    remainingHigh = 0,
    remainingMedium = 0
  ): CrContinueFixEligibility => ({
    eligible: false,
    remainingHigh,
    remainingMedium,
    nextRound,
    nextMaxRounds,
    reason
  })

  if (run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly') {
    return fail('bot-home-readonly')
  }
  if (run.fixPlan?.reason === 'architecture-mode' || (run.fixPlan as { source?: string } | undefined)?.source === 'architectureMode') {
    return fail('architecture-mode')
  }
  const historicalPlan = resolveEffectiveFixPlan(run)
  const plan = options?.targetFixPlan ?? historicalPlan
  if (plan.executor === 'none') {
    if (plan.reason === 'bot-home-readonly') return fail('bot-home-readonly')
    if (plan.reason === 'architecture-mode') return fail('architecture-mode')
    if (plan.reason === 'non-git') return fail('non-git')
    if (plan.reason === 'no-origin-session') return fail('no-origin-session')
    return fail('fix-disabled')
  }
  if (isRunActive(run)) {
    return fail('run-active')
  }
  const gate = precomputedGate ?? evaluateGate(run)
  if (gate.verdict === 'IN_PROGRESS') {
    return fail('run-active')
  }
  const userStopped = Boolean(run.stopRequestedAt && run.stopReason !== 'convergence_halted')
  const reportsComplete = run.launched.length > 0 && run.launched.every(x => x.stage === 'reportReady')
  const intraArchIncomplete = Boolean(
    isIntraRoundArchCrossReviewEnabled(run) &&
    run.architectureCrossReview &&
    run.architectureCrossReview.phase !== 'converged' &&
    run.architectureCrossReview.phase !== 'completed'
  )
  if (
    userStopped ||
    run.stalledAt ||
    !reportsComplete ||
    intraArchIncomplete ||
    gate.verdict === 'STOPPED' ||
    gate.verdict === 'INCOMPLETE' ||
    collectUnparsedReportSlots(run.launched).length > 0 ||
    (gate.missingVerificationSlots?.length ?? 0) > 0 ||
    (isLeadConfirmationRequiredForRound(run) && run.leadConfirmation?.phase !== 'confirmed')
  ) {
    return fail('incomplete-run')
  }

  const remaining = countRemainingActionableBlocking(run, gate)
  if (
    gate.verdict === 'PASS' ||
    gate.verdict === 'PASS_WITH_NOTES' ||
    gate.verdict === 'NEEDS_SIGN_OFF' ||
    remaining.total <= 0
  ) {
    return fail('no-blocking-findings', remaining.high, remaining.medium)
  }

  const wasReadOnlyPaused = historicalPlan.executor === 'none'
  const reachedCapOrHalted =
    wasReadOnlyPaused ||
    round >= maxRounds ||
    (typeof run.manualContinueRound === 'number' &&
      Number.isSafeInteger(run.manualContinueRound) &&
      round >= run.manualContinueRound) ||
    Boolean(run.convergenceHalted) ||
    run.stopReason === 'convergence_halted' ||
    run.fixPlanConfirmation?.phase === 'rejected' ||
    run.fixHandoff?.phase === 'halted' ||
    run.fixHandoff?.phase === 'failed'

  if (!reachedCapOrHalted) {
    return fail('not-settled-at-cap', remaining.high, remaining.medium)
  }

  return {
    eligible: true,
    remainingHigh: remaining.high,
    remainingMedium: remaining.medium,
    nextRound,
    nextMaxRounds,
    reason: 'ok'
  }
}

/**
 * Authoritative fail-closed eligibility evaluator for manual read-only next-round continuation
 * (`cr.continueNextRound`) with optional owner supplementary notes (`owner-notes.md`).
 * Applies to ANY non-Bot-Home settled/paused/halted Code or Architecture run when no active run
 * is running — including `autoFix = true` runs that stopped at `maxRounds` or halted (allowing
 * strictly read-only re-review of manual edits without running another automatic fix phase).
 */
export function evaluateContinueNextRound(run: Run, precomputedGate?: CrRunGate): CrContinueNextRoundEligibility {
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const maxRounds = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : 3
  const nextRound = round + 1
  const nextMaxRounds = Math.max(maxRounds, nextRound)
  const fail = (reason: CrContinueNextRoundEligibility['reason']): CrContinueNextRoundEligibility => ({
    eligible: false,
    nextRound,
    nextMaxRounds,
    reason
  })

  if (run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly') {
    return fail('bot-home-readonly')
  }
  if (isRunActive(run)) {
    return fail('run-active')
  }
  const gate = precomputedGate ?? evaluateGate(run)
  if (gate.verdict === 'IN_PROGRESS') {
    return fail('run-active')
  }
  const userStopped = Boolean(run.stopRequestedAt && run.stopReason !== 'convergence_halted')
  const reportsComplete = run.launched.length > 0 && run.launched.every(x => x.stage === 'reportReady')
  const intraArchIncomplete = Boolean(
    isIntraRoundArchCrossReviewEnabled(run) &&
    run.architectureCrossReview &&
    run.architectureCrossReview.phase !== 'converged' &&
    run.architectureCrossReview.phase !== 'completed'
  )
  if (
    userStopped ||
    run.stalledAt ||
    !reportsComplete ||
    intraArchIncomplete ||
    gate.verdict === 'STOPPED' ||
    gate.verdict === 'INCOMPLETE' ||
    collectUnparsedReportSlots(run.launched).length > 0 ||
    (gate.missingVerificationSlots?.length ?? 0) > 0 ||
    (isLeadConfirmationRequiredForRound(run) && run.leadConfirmation?.phase !== 'confirmed')
  ) {
    return fail('incomplete-run')
  }

  return {
    eligible: true,
    nextRound,
    nextMaxRounds,
    reason: 'ok'
  }
}

export function summarize(run: Run): Run {
  run.actual = run.launched.filter(x => x.status === 'accepted').map(x => slotKeyOf(x))
  run.failed = run.launched.filter(x => x.status === 'failed' || x.status === 'cancelled').map(x => slotKeyOf(x))
  run.reportsComplete = run.launched.length > 0 && run.launched.every(x => x.stage === 'reportReady')
  run.gate = evaluateGate(run)
  const continueElig = evaluateContinueFixAndReReview(run, run.gate)
  run.canContinueFixAndReReview = continueElig.eligible
  run.continueFixEligibility = continueElig
  const nextRoundElig = evaluateContinueNextRound(run, run.gate)
  run.canContinueNextRound = nextRoundElig.eligible
  run.continueNextRoundEligibility = nextRoundElig
  return run
}

export function itemNeedsSelfFix(item: AgentResult, _run: Run): boolean {
  const f = item.findings
  if (!f) return false
  if (f.parsed) return f.blocking > 0
  return f.verdict === 'blocked'
}
