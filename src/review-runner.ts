// Thin public barrel for the ReviewDock runner modules under src/runner/.
// Preserves 100% of existing public exports while exposing pure read-only getRunStatus,
// explicit reconcileRunStatus / reconcileExternalRunState, and coordinator-state.json helpers.

export type {
  CoordinatorDecisionRecord,
  CrossReviewHandoffContext,
  FocusedWorkspaceInfo,
  ResolvedGitScope
} from './runner/types'

export {
  FINALIZE_LOCK_TTL_MS, REPORT_LANGUAGE_NAMES, STATUS_LOCK_TTL_MS,
  buildWindowsCmdCommandLine, escapeWindowsCmdArg, execCli, isConcreteBotWorkspacePath,
  resolveActiveRunStartedAt, resolveOrcaCliBin, resolveStopConvergenceTimeoutMs, sameLocalWorkspacePath,
  validateProjectReviewPath, type ValidateProjectReviewPathOptions
} from './runner/paths'

export {
  buildPairedRemoteWorkspaceKey, buildRemoteScopeToken, computeRemoteCapabilities, createLocalTargetRuntime,
  createPairedRemoteTargetRuntime, envArgsForTarget, extractEnvironmentIdFromHostId,
  isHostNamespacedWorkspaceKey, isNonLocalHostId, isPairedRemoteHostId,
  normalizeRemoteWorkspacePath, normalizeTargetHostPlatform, remoteWorkspaceBaseName,
  sameRemoteWorkspacePath, validateRemoteRelativePath,
  type NormalizedRemoteWorkspacePathResult, type ValidateRemoteRelativePathResult
} from './runner/remote-host'

export { COORDINATOR_STATE_FILENAME, readCoordinatorState, writeCoordinatorState } from './runner/coordinator-state'

export {
  previewWorkspaceScope, previewWorkspaceScopeAsync, resolveGitScope,
  resolveGitScopeAsync, sanitizeInlineRepoValue, wrapUntrustedRepoData
} from './runner/scope'

export {
  ALL_ARCHITECTURE_LENS_IDS, ARCHITECTURE_LENS_CATALOG, MULTI_REVIEWER_ARCHITECTURE_LENSES,
  SINGLE_REVIEWER_ARCHITECTURE_LENS, assignArchitectureLenses, isArchitectureLensId,
  normalizeArchitectureLensId, type ArchitectureLensSpec
} from './runner/architecture-lens'

export {
  assessReportFileReadiness, evaluateFixPlanApprovals, FIX_PLAN_FILENAME, isReportActivelyBeingWritten, LEAD_CONFIRMATION_FILENAME, MAX_FIX_PLAN_ATTEMPTS, normalizeLeadRejectionCategory, parseFixPlanApprovalMarkdown, parseFixPlanMarkdown, parseFixSummaryMarkdown,
  parseLaunchReceipt, parseLeadConfirmationMarkdown, parseOrchestrationDispatchOut, parseReviewArchitectureLensBlock,
  parseReviewCoverageBlock, parseReviewCrossReviewBlock, parseReviewReportSummary,
  parseReviewVerificationBlock, readCoordinatorDecision, readFixPlanApprovalReport, readFixPlanReport, readLeadConfirmationReport, recomputeRunDedupedFindings,
  resolveFixPlanApprovalFileName, resolveLeadConfirmationFilePath,
  type FixPlanApprovalAggregateStatus, type FixPlanApprovalEvaluation
} from './runner/report-parse'

export {
  FINDINGS_LEDGER_FILENAME, applyLeadConfirmationToLedger, applyUserFindingDecision, buildOrReconcileFindingsLedger, buildSeededLedgerForRetry,
  computeLedgerVerificationProgress, computeProposerFixQueue, computeReviewerContributions, formatIssueId,
  isBlockingEntryResolved, isBlockingSeverity, isEntryAuthorRejectedOrDisputed, isEntryConfirmedValid,
  isEntryEligibleForProposerFix, isEntryExcludedByLead, isLedgerEntryClosed, isUnreasonableRejectionCategory, readFindingsLedger,
  sortLedgerEntriesByPriority, syncRunFindingsLedger, writeFindingsLedger,
  type ReviewerContributionStat, type SlotSummaryBlockingInfo
} from './runner/ledger'
export { PREPARE_TRIAGE_SCRIPT_FILENAME, buildPrepareTriageScript, writePrepareTriageScript } from './runner/triage-script'

export {
  buildUnifiedTextDiff, captureProposalRevisionSnapshot, detectNonDesignModifiedFiles,
  ensureInitialProposalSnapshot, expandTildePath, isSensitiveDesignDocPath,
  listWorkspaceDesignDocCandidates, MAX_DESIGN_CANDIDATES, MAX_DESIGN_DOC_BYTES, MAX_DESIGN_DOCS,
  refreshInRepoDesignDocSnapshots, snapshotDesignDocsIntoRun, validateDesignDocPath
} from './runner/design-docs'

export {
  computeLedgerOpenCounts, countRemainingActionableBlocking, evaluateContinueFixAndReReview, evaluateContinueNextRound, evaluateGate,
  isArchitectureCrossReviewAwaitingNextRound, isArchitectureCrossReviewEnabled,
  isDesignProposalRun, isExplicitDesignProposalRun, isFixPlanConfirmationPendingOrActive, isFixPlanConfirmationRequired,
  isIntraRoundArchCrossReviewEnabled, isIntraRoundArchCrossReviewPendingOrActive, isIntraRoundPeerCrossReviewEnabled,
  isLeadConfirmationEnabled, isLeadConfirmationPendingOrActive, isLeadConfirmationRequiredForRound,
  isLegacyArchCrossReviewRun, isProposerSequentialFixPlan, isRunActive, needsMoreCycles,
  resolveEffectiveFixPlan, resolveEffectiveMaxRounds, resolveFixPatchFileName, resolveFixPlan,
  resolveFixPlanConfirmers, resolveNextRound, resolveReReviewersForFixPlan, roundGate
} from './runner/gate'

export {
  planRetryCarryForward, toRetryPreview, type PlanRetryCarryForwardInput, type RetryCarryForwardPlan
} from './runner/retry-plan'

export {
  buildContinuationCoordinatorSpecMarkdown, buildCoordinatorSpecMarkdown, buildReadOnlyContinuationCoordinatorSpecMarkdown, buildRemoteFederatedCoordinatorSpecMarkdown, buildReviewSpecMarkdown, launchCapabilities,
  launchSettings, resolveEffectiveServiceTier, resolveOrchestrationModelEffortArgs, SAFE_SERVICE_TIER_RE,
  type OrcaCliModelEffortArgs, type RemoteFederatedSpecOptions
} from './runner/spec'

export {
  REMOTE_BUNDLE_FILENAME, REMOTE_PROGRESS_PREFIX, applyRemoteProgressToRun, isAllowedRemoteSectionFilename,
  materializeRemoteFederatedBundle, parseRemoteFederatedBundle, parseRemoteProgressNote,
  type ParsedRemoteFederatedBundle, type ParseRemoteFederatedBundleResult,
  type RemoteBundleFixSummary, type RemoteBundleSlotResult, type RemoteProgressPayload,
  type RemoteProgressSlotUpdate
} from './runner/remote-federation'

export {
  RunRevisionConflictError, clearWorkspaceRun, getRunStatus, latestWorkspaceRun,
  mutateRunMeta, pruneOldRunsInBucket, reuseRunRequest, saveRun, workspacePointerRun
} from './runner/run-store'

export {
  buildRunSummaryMarkdown, computeSummaryFingerprint, readRunReportDocument, writeRunSummaryArtifacts
} from './runner/summary'

export {
  ROUND_SNAPSHOTS_DIR, attachAvailableRounds, buildAvailableRoundsIndex, buildRoundSnapshot,
  clearRoundIndexCache, freezePriorRoundSnapshot, frozenReviewSummaryPath, frozenRoundSnapshotPath,
  readFrozenRoundSnapshot, resolveLineageNodeForReport, resolveRunRoundLineage,
  type FrozenRoundSnapshotFile, type ResolvedRoundNode
} from './runner/round-history'

export { reapplyFixerPatch, revertFixerPatch } from './runner/patch'

export { evaluateArchitectureCrossReview, evaluateConvergenceHalt } from './runner/convergence'

export { probeRunLiveStates, reconcileExternalRunState, reconcileFixPlanConfirmationState, reconcileRunStatus } from './runner/reconcile'

export {
  buildStopReviewPrompt, buildStopSingleLinePrompt, finalizeRunLifecycle,
  markManagedAncestorStopped, needsPostReviewFinalization, setRunFindingDecision,
  signOffReviewRun, stopActiveReview
} from './runner/finalize'

export {
  MAX_NATIVE_CLEAN_ATTEMPTS, cleanupNativeClientSessionForItem, extractOrcaSessionUuid,
  hasPersistedReviewSummary, isItemEligibleForNativeSessionCleanup, resolveCodexBin,
  resolveDevinBin, resolveSqlite3Bin
} from './runner/native-session-cleanup'

export {
  continueFixAndReReview, continueNextRound, detectFocusedConversationForWorkspace, getActiveCodexLaunchSlots, getActiveDevinLaunchSlots,
  hasActiveReviewForAgent, MAX_OWNER_NOTE_BYTES, normalizeOwnerContinueNote, runMultiAgentReview, selectWorkspace, summarizeLedgerForRemoteContinuation, verifyWorkspace,
  type ActiveCodexLaunchSlots, type ActiveCodexSlotEntry, type ActiveDevinLaunchSlots, type ActiveDevinSlotEntry,
  type ContinueFixOptions, type ContinueNextRoundOptions
} from './runner/dispatch'
