// The panel <-> worker contract, declared once: panel/index.html and src/worker.ts share this schema.

export type StandardAgentId =
  | 'codex'
  | 'claude'
  | 'antigravity'
  | 'pi'
  | 'mimo-code'
  | 'cursor'
  | 'opencode'

export type AgentId = StandardAgentId | 'devin'

/**
 * Reviewer slot identifier: either a built-in primary `AgentId` (e.g. `'antigravity'`)
 * or an extra copy slot `<baseAgent>__<n>` (`n` in `2..99`, e.g. `'antigravity__2'`).
 */
export type ReviewerSlotId = string

export type CrExtraSlot = {
  id: ReviewerSlotId
  baseAgent: AgentId
  label?: string
  choice: AgentModelSelection
}

export type SpeedOptionKind = 'variant' | 'serviceTier' | 'fastMode'

export type CatalogSpeedOption = {
  /** Stable speed value stored in config: e.g. 'fast', 'ultrafast', 'ultraspeed', 'flex' */
  value: string
  /** Display label shown in UI: e.g. 'Fast', 'UltraSpeed', 'Ultrafast', 'Flex' */
  label: string
  /** Optional hint (e.g. '2x speed, increased usage') */
  description?: string
  /** How this speed option takes effect */
  kind: SpeedOptionKind
  /** For kind === 'variant': concrete model ID when selected */
  modelId?: string
  /** For kind === 'serviceTier': provider service tier value (e.g. 'priority') */
  serviceTier?: string
}

export type AgentModelChoice = {
  model: string
  effort?: string
  /** Selected non-default speed value; omitted when using standard speed */
  speed?: string
  /** True when a fast/priority/ultrafast/ultraspeed tier is selected; false/omitted by default */
  fast?: boolean
  /** Provider service tier when applicable (e.g. 'priority' for Codex Fast) */
  serviceTier?: string
  /** True when this slot tracks the channel's latest discovered model automatically; omitted when pinned */
  followLatest?: boolean
}

export type DevinModelChoice = {
  vendor: string
  family: string
  model: string
  speed?: string
  fast?: boolean
  /** True when this slot tracks the selected vendor's latest discovered model family automatically; omitted when pinned */
  followLatest?: boolean
}

export type AgentModelSelection = AgentModelChoice | DevinModelChoice

export type CrAgentSelections = {
  devin: DevinModelChoice
} & Record<StandardAgentId, AgentModelChoice>

export type PresetName = 'fast' | 'balanced' | 'deep' | (string & {})

export type CrPresetEntry = {
  label: string
  description: string
  agents: CrAgentSelections
}

export type CrPresetApplyAgentResult = {
  agent: AgentId
  status: 'changed' | 'unchanged' | 'skipped'
  from?: string
  to?: string
}

export type CrPresetApplyResult = {
  preset: string
  changed: number
  unchanged: number
  skipped: number
  agents: CrPresetApplyAgentResult[]
}

export type ReviewMode = 'code' | 'architecture'
export type ArchitectureLensId =
  | 'failure-consistency'
  | 'security-trust'
  | 'simplicity-alternatives'
  | 'evolution-operability'
  | 'balanced-synthesis'
export type ReviewScopeMode = 'auto' | 'uncommitted' | 'branch' | 'last-commit' | 'full-repo' | 'conversation'

export type CrDesignDocCandidateSource = 'git-dirty' | 'branch-diff' | 'design-dir' | 'root-md'

export type CrDesignDocCandidate = {
  relPath: string
  mtimeMs: number
  size: number
  dirty?: boolean
  source: CrDesignDocCandidateSource
}

export type CrDesignDocRef = {
  inputPath: string
  resolvedPath: string
  relPath?: string
  name: string
  isExternal: boolean
  snapshotPath?: string
  sha256?: string
  bytes: number
  lineCount: number
}

export type CrProposalSnapshot = {
  round: number
  phase: 'initial' | 'revised'
  path: string
  diffPath?: string
  sha256: string
  updatedAt: string
}

export type CrListDesignDocsResult = {
  workspacePath: string
  candidates: CrDesignDocCandidate[]
  hasFocusedConversation: boolean
}

export type CrValidateDesignDocErrorCode =
  | 'empty-path'
  | 'not-found'
  | 'not-file'
  | 'empty-file'
  | 'too-large'
  | 'binary-file'
  | 'sensitive-path'
  | 'unreadable'

export type CrValidateDesignDocResult =
  | {
      ok: true
      doc: {
        inputPath: string
        resolvedPath: string
        relPath?: string
        name: string
        isExternal: boolean
        bytes: number
        lineCount: number
        mtimeMs: number
      }
    }
  | {
      ok: false
      errorCode: CrValidateDesignDocErrorCode
      error: string
    }
export type RetryScope = 'missing' | 'all'
export type RetryFallbackReason =
  | 'forced-all'
  | 'not-retryable-verdict'
  | 'workspace-mismatch'
  | 'mode-mismatch'
  | 'scope-mismatch'
  | 'round-mismatch'
  | 'baseline-changed'
  | 'expired'
  | 'no-eligible-reports'

export type CrCarriedForwardSlotMeta = {
  slotId: ReviewerSlotId
  sourceRunId: string
  sourceReportPath?: string
  startedAt?: number
  completedAt?: number
  elapsedMs?: number
  architectureLens?: ArchitectureLensId
}

export type CrRetryPreview = {
  eligible: boolean
  sourceRunId?: string
  sourceRound?: number
  carriedForwardSlots: ReviewerSlotId[]
  rerunSlots: ReviewerSlotId[]
  fallbackReason?: RetryFallbackReason
  zeroRerunSettle?: boolean
}

export type FixExecutorKind = 'none' | 'origin' | 'reviewer'
export type ReviewerFixMode = 'proposer-sequential' | 'single-self-fix'
export type FixPlanReason = 'policy-off' | 'no-origin-session' | 'non-git' | 'single-reviewer-direct' | 'reviewer-fix-needs-peer' | 'architecture-mode' | 'bot-home-readonly' | 'ok'
export type FixerRole = 'origin' | 'reviewer'

export type CrFixPlan = {
  executor: FixExecutorKind
  agent?: AgentId
  slotId?: ReviewerSlotId
  /** Multi-reviewer proposer-owned sequential self-fix vs single-reviewer self-fix (omitted on legacy runs). */
  reviewerFixMode?: ReviewerFixMode
  reason: FixPlanReason
  autoFixRequested: boolean
  fixWithReviewerRequested: boolean
  hasIndependentReReview: boolean
}

export type CrTargetHostPlatform = 'win32' | 'darwin' | 'linux' | 'unknown'

export type CrTargetRuntime =
  | {
      kind: 'local'
      hostId: 'local'
      hostPlatform: CrTargetHostPlatform
    }
  | {
      kind: 'paired-remote'
      hostId: string
      environmentId: string
      environmentName: string
      hostPlatform: CrTargetHostPlatform
      remoteReviewDockInstalled?: boolean
    }

export type CrRemoteCapabilities = {
  scopePreview: boolean
  designDocScan: boolean
  patchUndo: boolean
  remoteHooksAvailable: boolean
}

export type CrExecutionMode = 'local' | 'paired-remote-federated'

export type CrRemoteHostError = {
  code: 'offline' | 'not-found' | 'unsupported'
  hostId: string
  environmentId: string
  environmentName?: string
  message: string
}

export type CrScopePreview = {
  scopeToken?: string
  reviewMode?: ReviewMode
  requestedMode: ReviewScopeMode
  effectiveMode: 'uncommitted' | 'branch' | 'last-commit' | 'full-repo' | 'non-git' | 'architecture-baseline' | 'conversation' | 'empty' | 'remote'
  isGit: boolean
  branch?: string
  baseline?: string
  headShort?: string
  range?: string
  uncommittedCount: number
  commitCount?: number
  summary: string
  /** Canonical workspaceKey of the resolved target workspace this preview belongs to */
  workspaceKey?: string | null
  /** Host workspaceId of the resolved target workspace */
  targetWorkspaceId?: string
  /** When resolved from a Bot workspace, the Bot's own workspaceId */
  botWorkspaceId?: string
  /** Present when previewing a paired remote workspace where git scope is resolved remotely at launch */
  isRemoteUnprobed?: boolean
  targetRuntime?: CrTargetRuntime
  remoteCapabilities?: CrRemoteCapabilities
  fixPlanPreview?: CrFixPlan
  retryPreview?: CrRetryPreview
}

export type CrReviewPolicy = {
  /** Maximum back-and-forth CR rounds per single requirement (1..20, default 3) */
  maxRounds: number
  /** When round count reaches maxRounds and no Medium/High bugs remain, do not block; only report remaining low/nit items */
  allowPassAtMaxRoundsWithoutMediumOrHigh: boolean
  /** Option 1: Enable automatic fix & re-review loop (new install default true). */
  autoFixAndReReview: boolean
  /** Option 2: Let each reviewer sequentially fix its own confirmed blocking findings instead of the original conversation (default false; inactive when autoFixAndReReview is false). */
  fixWithReviewer: boolean
  /** Compatibility mirror always synced with autoFixAndReReview for legacy /cr and external readers. */
  allowDirectFixAndReReview: boolean
  /** Close opened review/fix tabs automatically once reports & concise summary docs are saved (default true). */
  autoCloseCompletedSessions: boolean
  /** Review scope strategy: smart auto (default), uncommitted working tree, branch vs baseline, latest commit, or full repository source. */
  reviewScope?: ReviewScopeMode
}

export type CrWorkspaceProfileSource = 'workspace' | 'repo-inherited' | 'global'

export type CrWorkspaceProfile = {
  workspaceKey: string
  repoKey?: string
  displayName?: string
  updatedAt: number
  lastUsedAt: number
  defaultAgent: ReviewerSlotId
  reviewers: ReviewerSlotId[]
  /** Optional single Lead Reviewer slot designated from the selected reviewers roster */
  leadReviewer?: ReviewerSlotId
  agentOrder?: ReviewerSlotId[]
  primaryAgents?: ReviewerSlotId[]
  activePreset: PresetName | 'custom'
  agents: CrAgentSelections
  extraSlots?: Record<string, CrExtraSlot>
  reviewMode?: ReviewMode
  reviewPolicy: CrReviewPolicy
  focus?: string
  inheritGlobal?: boolean
}

export type CrWorkspaceProfileMeta = {
  workspaceKey: string | null
  repoKey?: string | null
  displayName?: string
  source: CrWorkspaceProfileSource
  hasOverride: boolean
  focus: string
}

export type CrBotWorkspaceMeta = {
  workspaceId: string
  name: string
  path: string
}

export type CrFocusedWorkspaceMeta = {
  isBotWorkspace: boolean
  workspaceId?: string
  name?: string
  path?: string
  branch?: string
  hostId?: string
  targetRuntime?: CrTargetRuntime
  remoteCapabilities?: CrRemoteCapabilities
  remoteError?: CrRemoteHostError
}

export type CrConfig = {
  revision: number
  version: number
  defaultAgent: ReviewerSlotId
  /** Ordered list of 1..N reviewer slots selected to run CR (supports multi-agent & multi-instance joint CR) */
  reviewers: ReviewerSlotId[]
  /** Optional single Lead Reviewer slot designated from the selected reviewers roster */
  leadReviewer?: ReviewerSlotId
  agentOrder: ReviewerSlotId[]
  /** Ordered subset of reviewer slots pinned to the top visible "Primary Agents" area */
  primaryAgents: ReviewerSlotId[]
  activePreset: string
  devinLaunchHook: boolean
  reviewMode: ReviewMode
  reviewPolicy: CrReviewPolicy
  agents: CrAgentSelections
  /** Optional extra reviewer slots for running multiple models of the same tool in parallel */
  extraSlots?: Record<string, CrExtraSlot>
  presets: Record<string, CrPresetEntry>
  /** Per-project / per-worktree independent configuration overrides stored centrally in ~/.orca/cr-models.json */
  workspaceProfiles?: Record<string, CrWorkspaceProfile>
  /** Legacy per-Bot target map retained strictly for backward-compatible config load/save (unused at runtime) */
  botTargets?: Record<string, string>
}

export type ReviewerSelection = {
  reviewers?: ReviewerSlotId[]
  authorizedSubstitutes?: { expected: ReviewerSlotId; actual: ReviewerSlotId; authorization: string }[]
}

export type LaunchCapability = { route: 'chat' | 'agent'; model: boolean; effort: boolean; variant: boolean; fast: false; serviceTier: boolean }
export type LaunchSettings = Partial<AgentModelChoice>
export type ReviewState = 'pending' | 'accepted' | 'unknown' | 'failed' | 'cancelled'
export type ReviewVerdict = 'pass' | 'passWithNotes' | 'blocked' | 'incomplete' | 'unknown'
export type LiveAgentState = 'working' | 'waiting' | 'blocked' | 'done'
export type ReportCoverageSkippedEntry = {
  path: string
  reason?: string
}
export type ReportCoverageStatus = 'complete' | 'partial' | 'undeclared'
export type ReportCoverageSummary = {
  status: ReportCoverageStatus
  reviewed?: string[]
  skipped?: ReportCoverageSkippedEntry[]
}
export type ReportFindingsSummary = {
  parsed: boolean
  verdict: ReviewVerdict
  high: number
  medium: number
  low: number
  info: number
  blocking: number
  total: number
  round?: number
}
export type FindingSeverity = 'high' | 'medium' | 'low' | 'info'
export type FindingValidity = 'pending' | 'confirmed' | 'rejected' | 'disputed'
export type FindingDisposition = 'none' | 'to_fix' | 'fixed' | 'deferred' | 'accepted_risk' | 'dismissed'
export type FindingVerification = 'unverified' | 'passed' | 'failed'
export type FindingActor = 'origin' | 'reviewer' | 'lead' | 'user' | ReviewerSlotId
export type ReviewVerificationResult = 'fixed' | 'not_fixed' | 'regressed' | 'upheld' | 'withdrawn'
export type UserFindingDecisionAction = 'to_fix' | 'rejected' | 'accepted_risk' | 'reset'
export type LeadConfirmationDecision = 'confirmed' | 'upgraded' | 'downgraded' | 'merged' | 'rejected'
export type LeadRejectionCategory =
  | 'false-positive'
  | 'unreasonable-change'
  | 'over-engineering'
  | 'out-of-scope'
  | 'duplicate'
export type LeadConfirmationPhase =
  | 'pending'
  | 'confirming'
  | 'confirmed'
  | 'unparsed'
  | 'failed'
  | 'stopped'
  | 'skipped'

export type LeadConfirmationItem = {
  issueId: string
  decision: LeadConfirmationDecision
  severity?: FindingSeverity
  /** Authoritative 1-based execution/review rank assigned by Lead Reviewer */
  rank?: number
  /** Canonical target finding ID when decision === 'merged' */
  mergedInto?: string
  /** Optional structured pruning/rejection category when decision === 'rejected' */
  rejectionCategory?: LeadRejectionCategory
  /** Optional consolidated title formulated by Lead Reviewer on a canonical kept finding */
  revisedTitle?: string
  /** Optional consolidated root-cause summary formulated by Lead Reviewer */
  revisedSummary?: string
  /** Optional minimal recommended fix guidance formulated by Lead Reviewer */
  recommendedFix?: string
  reason?: string
  evidence?: string
}

export type LeadAddedFinding = {
  /** Optional explicit RD-NNN issueId so mergedInto / priorityOrder can target a newly synthesized canonical finding */
  issueId?: string
  severity: FindingSeverity
  rank?: number
  file?: string
  line?: number
  isDirectory?: boolean
  title: string
  detail?: string
  recommendedFix?: string
  evidence?: string
}

export type LeadArchitectureDisagreementResolution = {
  topic: string
  resolution: string
  rationale?: string
}

export type LeadArchitectureRejectedProposal = {
  proposal: string
  category?: LeadRejectionCategory
  reason?: string
}

export type LeadArchitectureRecommendation = {
  confirmedOptimizations?: string[]
  adjudicatedDisagreements?: LeadArchitectureDisagreementResolution[]
  rejectedProposals?: LeadArchitectureRejectedProposal[]
  remainingTradeOffs?: string[]
  simplerAlternative?: string
  falsificationCondition?: string
}

export type ParsedLeadConfirmation = {
  present: boolean
  parsed: boolean
  round?: number
  leadSlotId?: ReviewerSlotId
  summary?: string
  /** Authoritative ordered list of canonical RD-NNN issue IDs for execution & display */
  priorityOrder?: string[]
  items: LeadConfirmationItem[]
  addedFindings?: LeadAddedFinding[]
  architectureRecommendation?: LeadArchitectureRecommendation
  error?: string
}

export type CrLeadConfirmationState = {
  slotId: ReviewerSlotId
  agent: AgentId
  phase: LeadConfirmationPhase
  reportPath: string
  dispatchId?: string
  taskId?: string
  launchRef?: string
  launchSurface?: 'terminal' | 'chat'
  liveState?: LiveAgentState
  liveUpdatedAt?: number
  startedAt?: number
  completedAt?: number
  confirmedCount?: number
  upgradedCount?: number
  mergedCount?: number
  rejectedCount?: number
  prunedUnreasonableCount?: number
  downgradedCount?: number
  addedCount?: number
  summary?: string
  architectureRecommendation?: LeadArchitectureRecommendation
  error?: string
  sessionClosedAt?: number
  sessionCloseStatus?: SessionCloseStatus
  sessionCloseError?: string
  sessionCloseDeferredAt?: number
  sessionCloseLastAttemptAt?: number
  sessionCloseAttempts?: number
}

export type FixPlanConfirmationPhase =
  | 'pending'
  | 'confirming'
  | 'revising'
  | 'approved'
  | 'rejected'
  | 'unparsed'
  | 'failed'
  | 'stopped'
  | 'skipped'

export type CrFixPlanApprovalDecision = 'approved' | 'revise' | 'rejected'

export type CrFixPlanApprovalItem = {
  issueId: string
  decision: CrFixPlanApprovalDecision
  note?: string
}

export type ParsedFixPlan = {
  present: boolean
  parsed: boolean
  round?: number
  attempt?: number
  fixer?: ReviewerSlotId
  targetIssueIds?: string[]
  confirmers?: ReviewerSlotId[]
  error?: string
}

export type ParsedFixPlanApproval = {
  present: boolean
  parsed: boolean
  round?: number
  attempt?: number
  reviewerSlotId?: ReviewerSlotId
  decision?: CrFixPlanApprovalDecision
  summary?: string
  items: CrFixPlanApprovalItem[]
  error?: string
}

export type CrFixPlanConfirmerState = {
  slotId: ReviewerSlotId
  agent: AgentId
  approvalPath: string
  decision?: CrFixPlanApprovalDecision
  attempt?: number
  summary?: string
  parsed?: boolean
  error?: string
  dispatchId?: string
  taskId?: string
  launchRef?: string
  launchSurface?: 'terminal' | 'chat'
  liveState?: LiveAgentState
  liveUpdatedAt?: number
  completedAt?: number
  sessionClosedAt?: number
  sessionCloseStatus?: SessionCloseStatus
  sessionCloseError?: string
  sessionCloseDeferredAt?: number
  sessionCloseLastAttemptAt?: number
  sessionCloseAttempts?: number
}

export type CrFixPlanConfirmationState = {
  phase: FixPlanConfirmationPhase
  attempt: number
  maxAttempts: number
  confirmers: ReviewerSlotId[]
  planPath: string
  targetIssueIds?: string[]
  approvals?: CrFixPlanConfirmerState[]
  summary?: string
  error?: string
  startedAt?: number
  completedAt?: number
}

export type CrStructuredFinding = {
  id: string
  issueId?: string
  severity: FindingSeverity
  file?: string
  line?: number
  isDirectory?: boolean
  title: string
  detail?: string
  evidence?: string
  sources: ReviewerSlotId[]
  status: 'open' | 'fixed' | 'resolved'
}

export type FixSummaryDisposition = {
  issueId: string
  action: 'accepted' | 'rejected'
  reason?: string
  counterEvidence?: string
}

export type ParsedVerificationItem = {
  issueId: string
  result: ReviewVerificationResult
  note?: string
  evidence?: string
}

export type ReportVerificationSummary = {
  present: boolean
  parsed: boolean
  items: ParsedVerificationItem[]
}

export type ReportArchitectureLensSummary = {
  lens?: ArchitectureLensId
  coreVerdict?: string
  simplerAlternative?: string
  falsificationCondition?: string
}

export type ReportCrossReviewDisagreement = {
  topic: string
  peer?: ReviewerSlotId
  stance?: string
  tradeOff?: string
  material?: boolean
}

export type ReportCrossReviewIssueStance = 'confirm' | 'downgrade' | 'withdraw' | 'dispute'

export type ReportCrossReviewIssueResolution = {
  issueId: string
  stance: ReportCrossReviewIssueStance
  severity?: FindingSeverity
  evidence?: string
  reason?: string
}

export type ReportCrossReviewSummary = {
  present: boolean
  parsed: boolean
  round?: number
  converged?: boolean
  agreements: string[]
  disagreements: ReportCrossReviewDisagreement[]
  additions: string[]
  issueResolutions?: ReportCrossReviewIssueResolution[]
  simplerAlternative?: string
  falsificationCondition?: string
}

export type ArchitectureCrossReviewPhase =
  | 'independent'
  | 'awaitingCrossReview'
  | 'crossReviewing'
  | 'converged'
  | 'maxRoundsReached'
  | 'deadlockHalted'
  | 'completed'
  | 'stopped'

export type ArchitectureCrossReviewAction =
  | 'continue-cross-review'
  | 'synthesize-converged'
  | 'synthesize-max-rounds'
  | 'synthesize-deadlock'
  | 'synthesize-single-round'

export type CrArchitectureCrossReviewState = {
  phase: ArchitectureCrossReviewPhase
  round: number
  maxRounds: number
  /** True for the unified 1-round model (r.1 independent -> r.2 intra-round peer cross-review -> r.3 Lead). Omitted/false on legacy v1.6.2 runs. */
  intraRound?: boolean
  readySlots?: ReviewerSlotId[]
  pendingSlots?: ReviewerSlotId[]
  convergedSlots?: ReviewerSlotId[]
  unconvergedSlots?: ReviewerSlotId[]
  openDisagreementTopics?: string[]
  previousOpenDisagreementTopics?: string[]
  nextRunId?: string
  reason?: string
  updatedAt?: number
}

export type FindingStateTransition = {
  field: 'validity' | 'disposition' | 'verification'
  from: string
  to: string
  actor: FindingActor
  reason?: string
  counterEvidence?: string
  at: string
}

export type LedgerObservation = {
  slotId: ReviewerSlotId
  severity: FindingSeverity
  file?: string
  line?: number
  isDirectory?: boolean
  title: string
  detail?: string
  evidence?: string
  round: number
}

export type LedgerVerificationVote = {
  slotId: ReviewerSlotId
  round: number
  result: ReviewVerificationResult
  note?: string
  evidence?: string
  at: string
}

export type LedgerFindingEntry = {
  issueId: string
  severity: FindingSeverity
  file?: string
  line?: number
  isDirectory?: boolean
  title: string
  detail?: string
  evidence?: string
  missingEvidence?: boolean
  firstSeenRound: number
  lastSeenRound: number
  sources: ReviewerSlotId[]
  observations: LedgerObservation[]
  validity: FindingValidity
  validityActor?: FindingActor
  validityReason?: string
  counterEvidence?: string
  validityUpdatedAt?: string
  /** True only when all valid R2+ reviewers withdrew this finding with verified counter-evidence */
  withdrawnWithEvidence?: boolean
  disposition: FindingDisposition
  dispositionActor?: FindingActor
  dispositionReason?: string
  dispositionUpdatedAt?: string
  verification: FindingVerification
  verificationActor?: FindingActor
  verificationReason?: string
  verificationUpdatedAt?: string
  verifications?: LedgerVerificationVote[]
  /** True for blocking findings carried over from a previous round that require R2+ verification */
  requiresVerification?: boolean
  /** Original pre-Lead severity preserved when Lead upgrades or downgrades severity */
  originalSeverity?: FindingSeverity
  /** Lead Reviewer final confirmation decision recorded for this finding */
  leadDecision?: LeadConfirmationDecision
  /** Severity verified, upgraded, or downgraded by the Lead Reviewer */
  leadSeverity?: FindingSeverity
  /** Authoritative 1-based execution/review rank assigned by the Lead Reviewer */
  leadRank?: number
  /** Canonical target finding ID when this duplicate/symptom entry was merged away by Lead */
  mergedInto?: string
  /** Duplicate/symptom finding IDs absorbed into this canonical entry by Lead */
  mergedFrom?: string[]
  /** Structured pruning/rejection category recorded by the Lead Reviewer */
  leadRejectionCategory?: LeadRejectionCategory
  /** Consolidated root-cause summary formulated by the Lead Reviewer */
  leadRevisedSummary?: string
  /** Minimal recommended fix guidance formulated by the Lead Reviewer */
  leadRecommendedFix?: string
  /** Concise Lead Reviewer confirmation/rejection/downgrade/merge rationale */
  leadReason?: string
  /** Slot ID of the Lead Reviewer that adjudicated this finding */
  leadSlotId?: ReviewerSlotId
  /** Timestamp when Lead Reviewer decision was recorded */
  leadUpdatedAt?: string
  history: FindingStateTransition[]
}

export type ProposerFixQueueEntry = {
  slotId: ReviewerSlotId
  agent: AgentId
  issueIds: string[]
  findingCount: number
  highCount: number
  mediumCount: number
}

export type CrFindingsLedger = {
  schemaVersion: 1
  runId: string
  round: number
  previousRunId?: string
  updatedAt: string
  leadReviewer?: ReviewerSlotId
  leadConfirmationStatus?: 'pending' | 'confirmed' | 'unparsed' | 'skipped'
  leadConfirmationSummary?: string
  leadPriorityOrder?: string[]
  leadMergedCount?: number
  leadUpgradedCount?: number
  leadPrunedUnreasonableCount?: number
  leadValidationError?: string
  missingVerificationSlots?: ReviewerSlotId[]
  missingVerificationIssueIds?: string[]
  proposerFixQueue?: ProposerFixQueueEntry[]
  /** Present when an oversized ledger was compacted for panel IPC transport (disk ledger remains complete) */
  truncatedForTransport?: boolean
  /** Original total entry count before transport compaction */
  totalEntryCount?: number
  entries: LedgerFindingEntry[]
}

export type SessionCloseStatus = 'closed' | 'alreadyClosed' | 'unsupportedChatSurface' | 'failed'
export type NativeSessionCleanStatus = 'deleted' | 'archived' | 'notFound' | 'skipped' | 'failed'
export type CoordinatorStrategy = 'focused-chat' | 'focused-terminal' | 'launched-session'
export type CrCoordinatorInfo = {
  strategy: CoordinatorStrategy
  reusedExisting: boolean
  agent?: AgentId
  handle?: string
  launchSurface?: 'terminal' | 'chat'
  specPath: string
  sendRequestId?: string
  sendDelivery?: string
  orchestrationRunId?: string
  deliveredAt?: number
  note?: string
  sessionClosedAt?: number
  sessionCloseStatus?: SessionCloseStatus
  sessionCloseError?: string
  sessionCloseDeferredAt?: number
  sessionCloseLastAttemptAt?: number
  sessionCloseAttempts?: number
}

export type CrCoordinatorDispatchEntry = {
  agent: AgentId
  slotId?: ReviewerSlotId
  dispatchId?: string
  taskId?: string
  handle?: string
  workerMode?: 'structured' | 'terminal'
  orchestrationRunId?: string
  status?: 'dispatched' | 'completed' | 'failed'
  error?: string
}

export type CrCoordinatorState = {
  schemaVersion: 1
  runId: string
  round: number
  maxRounds: number
  projectDir: string
  previousRunId?: string
  reviewMode?: ReviewMode
  phase: 'dispatching' | 'collecting' | 'triaging' | 'lead-confirming' | 'plan-confirming' | 'fixing' | 'verifying' | 'cross-reviewing' | 'completed' | 'halted' | 'stopped' | 'skipped'
  convergenceOutcome?: 'converged' | 'maxRoundsReached' | 'deadlockHalted' | 'continue'
  decision?: FixDecisionStatus
  reason?: string
  expectedReviewers: ReviewerSlotId[]
  expectedSlots?: ReviewerSlotId[]
  leadReviewer?: ReviewerSlotId
  leadConfirmationPath?: string
  leadDispatch?: CrCoordinatorDispatchEntry
  fixPlanPath?: string
  fixPlanAttempt?: number
  fixPlanDispatches?: CrCoordinatorDispatchEntry[]
  dispatches?: CrCoordinatorDispatchEntry[]
  crossReviewDispatches?: CrCoordinatorDispatchEntry[]
  fixDispatches?: CrCoordinatorDispatchEntry[]
  activeFixSlot?: ReviewerSlotId
  fixQueue?: ReviewerSlotId[]
  fixSummaryPath?: string
  ownerNotesPath?: string
  nextRoundDir?: string
  updatedAt: number
}
export type CrReviewAgentLaunchResult = {
  agent: AgentId
  slotId?: ReviewerSlotId
  displayLabel?: string
  status: ReviewState
  stage: 'queued' | 'submitting' | 'sessionCreated' | 'terminalCreated' | 'promptDelivered' | 'cliExited' | 'reportReady'
  requested: LaunchSettings
  effective: LaunchSettings
  /** L7: true only when receipt or report explicitly verified the effective model; false when inferred from requested settings. */
  effectiveVerified?: boolean
  reportPath: string
  launchRef?: string
  launchSurface?: 'terminal' | 'chat'
  workerMode?: 'structured' | 'terminal'
  waitingOnHuman?: boolean
  dispatchId?: string
  taskId?: string
  operationId?: string
  exitCode?: number
  error?: string
  recovery?: string
  startedAt?: number
  completedAt?: number
  carriedForward?: boolean
  carriedForwardFromRunId?: string
  carriedForwardElapsedMs?: number
  architectureLens?: ArchitectureLensId
  architectureLensReport?: ReportArchitectureLensSummary
  crossReview?: ReportCrossReviewSummary
  crossReviewReportPath?: string
  crossReviewReady?: boolean
  crossReviewDispatchId?: string
  crossReviewMtimeMs?: number
  crossReviewSize?: number
  liveState?: LiveAgentState
  liveUpdatedAt?: number
  liveCheckedAt?: number
  findings?: ReportFindingsSummary
  coverage?: ReportCoverageSummary
  verification?: ReportVerificationSummary
  reportMtimeMs?: number
  reportSize?: number
  sessionClosedAt?: number
  sessionCloseStatus?: SessionCloseStatus
  sessionCloseError?: string
  sessionCloseDeferredAt?: number
  sessionCloseLastAttemptAt?: number
  sessionCloseAttempts?: number
  nativeSessionCleanStatus?: NativeSessionCleanStatus
  nativeSessionCleanedAt?: number
  nativeSessionCleanAttempts?: number
  nativeSessionIds?: string[]
  nativeSessionCleanError?: string
}
export type FixDecisionStatus = 'fixed' | 'skipped' | 'halted' | 'blocked'
export type FixHandoffPhase = 'fixing' | 'fixApplied' | 'reReviewTriggered' | 'completed' | 'skipped' | 'halted' | 'failed' | 'stopped'
export type FixStepPhase = 'queued' | 'fixing' | 'fixed' | 'skipped' | 'halted' | 'failed' | 'stopped'
export type FixHaltSource = 'watchdog' | 'coordinator' | 'convergence'

export type CrGateVerdict =
  | 'IN_PROGRESS'
  | 'STOPPED'
  | 'INCOMPLETE'
  | 'BLOCKED'
  | 'NEEDS_SIGN_OFF'
  | 'PASS_WITH_NOTES'
  | 'PASS'

export type CrGateReason =
  | 'active'
  | 'leadConfirming'
  | 'planConfirming'
  | 'fixing'
  | 'crossReviewing'
  | 'stopped'
  | 'stalled'
  | 'incomplete'
  | 'unparsedReport'
  | 'leadConfirmationUnparsed'
  | 'fixPlanUnparsed'
  | 'fixPlanRejected'
  | 'missingVerification'
  | 'fixFailed'
  | 'fixHalted'
  | 'convergenceHalted'
  | 'blockingFindings'
  | 'authorRejectedFindings'
  | 'manualSignOffRequired'
  | 'userSignedOff'
  | 'userTriaged'
  | 'incompleteCoverage'
  | 'advisoryOnly'
  | 'clean'

export type CrRunGate = {
  verdict: CrGateVerdict
  reason: CrGateReason
  high: number
  medium: number
  low: number
  info: number
  blocking: number
  advisory: number
  total: number
  parsedCount: number
  unparsedCount?: number
  unparsedSlots?: ReviewerSlotId[]
  missingVerificationSlots?: ReviewerSlotId[]
  missingVerificationIssueIds?: string[]
  verifiedBlockingCount?: number
  trackedBlockingCount?: number
  coverageStatus?: 'complete' | 'partial' | 'undeclared' | 'notApplicable'
  reportsComplete: boolean
  anyBlockedVerdict: boolean
  needsNextRound: boolean
  nextRound: number
  canAutoPass: boolean
}

export type CrFixStep = {
  agent: AgentId
  slotId?: ReviewerSlotId
  role?: FixerRole
  ownedIssueIds?: string[]
  phase: FixStepPhase
  reportPath: string
  startedAt?: number
  completedAt?: number
  launchRef?: string
  launchSurface?: 'terminal' | 'chat'
  dispatchId?: string
  operationId?: string
  liveState?: LiveAgentState
  liveUpdatedAt?: number
  filesChanged?: number
  testsPassed?: boolean
  patchPath?: string
  patchLines?: number
  patchFiles?: string[]
  changedFiles?: string[]
  nonDesignFilesModified?: string[]
  reason?: string
  haltSource?: FixHaltSource
  revertedAt?: number
  error?: string
  sessionClosedAt?: number
  sessionCloseStatus?: SessionCloseStatus
  sessionCloseError?: string
  sessionCloseDeferredAt?: number
  sessionCloseLastAttemptAt?: number
  sessionCloseAttempts?: number
}

export type CrFixHistoryEntry = {
  round: number
  agent: AgentId
  slotId?: ReviewerSlotId
  role?: FixerRole
  ownedIssueIds?: string[]
  runId: string
  clientRequestId?: string
  reportDir: string
  phase: FixStepPhase
  reportPath: string
  patchPath?: string
  patchLines?: number
  patchFiles?: string[]
  declaredFiles?: string[]
  nonDesignFilesModified?: string[]
  filesChanged?: number
  testsPassed?: boolean
  reason?: string
  completedAt?: number
  revertedAt?: number
}

export type CrRoundStorageKind = 'sibling' | 'inplace-root' | 'inplace-subdir'

export type CrRoundIndexEntry = {
  round: number
  runId: string
  storageKind: CrRoundStorageKind
  verdict?: CrGateVerdict
  high?: number
  medium?: number
  low?: number
  hasFix?: boolean
  hasOwnerNotes?: boolean
  completedAt?: number
}

export type CrRoundSnapshotSlot = {
  agent: AgentId
  slotId?: ReviewerSlotId
  displayLabel?: string
  status: ReviewState
  stage: CrReviewAgentLaunchResult['stage']
  effective?: LaunchSettings
  requested?: LaunchSettings
  findings?: ReportFindingsSummary
  coverage?: ReportCoverageSummary
  carriedForward?: boolean
  carriedForwardFromRunId?: string
  startedAt?: number
  completedAt?: number
  hasReport: boolean
  hasCrossReview?: boolean
  error?: string
}

export type CrRoundSnapshotLead = {
  slotId: ReviewerSlotId
  agent: AgentId
  phase: LeadConfirmationPhase
  confirmedCount?: number
  upgradedCount?: number
  mergedCount?: number
  rejectedCount?: number
  prunedUnreasonableCount?: number
  downgradedCount?: number
  addedCount?: number
  summary?: string
  error?: string
  hasReport: boolean
}

export type CrRoundSnapshotFinding = {
  issueId: string
  severity: FindingSeverity
  originalSeverity?: FindingSeverity
  file?: string
  line?: number
  isDirectory?: boolean
  title: string
  sources: ReviewerSlotId[]
  firstSeenRound: number
  lastSeenRound: number
  leadDecision?: LeadConfirmationDecision
  leadRank?: number
  mergedInto?: string
  mergedFrom?: string[]
  leadRejectionCategory?: LeadRejectionCategory
  leadReason?: string
  validity: FindingValidity
  validityActor?: FindingActor
  validityReason?: string
  withdrawnWithEvidence?: boolean
  disposition: FindingDisposition
  dispositionActor?: FindingActor
  dispositionReason?: string
  verification: FindingVerification
  verificationReason?: string
  requiresVerification?: boolean
  missingEvidence?: boolean
  roundVerification?: {
    result: ReviewVerificationResult
    voters: ReviewerSlotId[]
    note?: string
  }
}

export type CrRoundSnapshotFixStep = {
  agent: AgentId
  slotId?: ReviewerSlotId
  displayLabel?: string
  role?: FixerRole
  ownedIssueIds?: string[]
  phase: FixStepPhase
  filesChanged?: number
  testsPassed?: boolean
  revertedAt?: number
  reason?: string
  error?: string
  summaryExcerpt?: string[]
  hasFixSummary: boolean
  hasPatch: boolean
  patchLines?: number
  patchFiles?: string[]
  completedAt?: number
}

export type CrRoundSnapshotFixPlan = {
  phase: FixPlanConfirmationPhase
  attempt: number
  maxAttempts: number
  confirmers: ReviewerSlotId[]
  hasFixPlan: boolean
  summary?: string
  error?: string
}

export type CrRoundSnapshotFixProcess = {
  timing: 'post-review' | 'pre-rereview'
  steps: CrRoundSnapshotFixStep[]
}

export type CrRoundSnapshot = {
  runId: string
  rootRunId: string
  round: number
  maxRounds: number
  totalRounds: number
  storageKind: CrRoundStorageKind
  isHistorical: boolean
  reviewMode: ReviewMode
  reviewScope?: ReviewScopeMode
  resolvedScopeSummary?: string
  startedAt?: number
  completedAt?: number
  gate: CrRunGate
  hasReviewSummaryDoc: boolean
  launched: CrRoundSnapshotSlot[]
  leadReviewer?: ReviewerSlotId
  leadConfirmation?: CrRoundSnapshotLead
  fixPlanConfirmation?: CrRoundSnapshotFixPlan
  findings: CrRoundSnapshotFinding[]
  findingsTruncated?: boolean
  newInRoundCount: number
  verifiedInRoundCount: number
  fixProcess?: CrRoundSnapshotFixProcess
  outgoingOwnerNote?: {
    toRound: number
    excerpt: string
    hasOwnerNotes: boolean
  }
}

export type CrGetRoundSnapshotResult = {
  ok: boolean
  snapshot?: CrRoundSnapshot
  error?: string
}

export type CrFixHandoffState = {
  mode: 'singleDirectFix' | 'multiAgentCrossReview'
  owner?: 'originalSession'
  fixerRole?: FixerRole
  fixer: AgentId
  fixerSlotId?: ReviewerSlotId
  queue?: CrFixStep[]
  reReviewers: ReviewerSlotId[]
  phase: FixHandoffPhase
  startedAt: number
  completedAt?: number
  idleSince?: number
  idleCheckedAt?: number
  haltSource?: FixHaltSource
  launchRef?: string
  dispatchId?: string
  operationId?: string
  liveState?: LiveAgentState
  liveUpdatedAt?: number
  reportPath: string
  filesChanged?: number
  testsPassed?: boolean
  nextRunId?: string
  reason?: string
  error?: string
}

export type CrUserSignOff = {
  runId: string
  round: number
  signedOffAt: number
  reason?: string
  previousReason: 'authorRejectedFindings' | 'manualSignOffRequired'
  signedOffBlockingCount: number
  signedOffLowCount: number
}

export type CrConvergenceHalt = {
  reason: 'non-converging' | 'oscillation'
  previousRound: number
  previousBlocking: number
  currentBlocking: number
  files?: string[]
  stopFileWrittenAt?: number
  notifiedAt?: number
  notifyError?: string
}

export type CrManualExtensionEntry = {
  at: number
  fromRound: number
  fromMaxRounds: number
  toMaxRounds: number
  remainingHigh: number
  remainingMedium: number
  hasOwnerNotes?: boolean
  ownerNotesPath?: string
  fixerRole?: FixerRole
  reviewers?: ReviewerSlotId[]
  leadReviewer?: ReviewerSlotId
}

export type CrContinueFixEligibilityReason =
  | 'ok'
  | 'architecture-mode'
  | 'bot-home-readonly'
  | 'fix-disabled'
  | 'non-git'
  | 'no-origin-session'
  | 'run-active'
  | 'not-settled-at-cap'
  | 'no-blocking-findings'
  | 'incomplete-run'

export type CrContinueFixEligibility = {
  eligible: boolean
  remainingHigh: number
  remainingMedium: number
  nextRound: number
  nextMaxRounds: number
  reason: CrContinueFixEligibilityReason
}

export type CrManualContinuationEntry = {
  at: number
  fromRound: number
  toRound: number
  fromMaxRounds: number
  toMaxRounds: number
  hasOwnerNotes: boolean
  ownerNotesPath?: string
  fixerRole?: FixerRole
  reviewers?: ReviewerSlotId[]
  leadReviewer?: ReviewerSlotId
}

export type CrContinueNextRoundEligibilityReason =
  | 'ok'
  | 'bot-home-readonly'
  | 'auto-fix-enabled'
  | 'run-active'
  | 'incomplete-run'

export type CrContinueNextRoundEligibility = {
  eligible: boolean
  nextRound: number
  nextMaxRounds: number
  reason: CrContinueNextRoundEligibilityReason
}

export type StopCoordinatorDelivery = 'delivered' | 'checkpointOnly'

export type CrReviewLaunchResult = {
  runId: string
  revision: number
  clientRequestId: string
  round: number
  startedAt?: number
  /** Fresh start timestamp of the current active round (updated on in-place continuations while preserving original `startedAt`) */
  activeRoundStartedAt?: number
  completedAt?: number
  directFixPatchCheckedAt?: number
  stalledAt?: number
  stalledReason?: string
  stopRequestedAt?: number
  stopReason?: 'user' | 'convergence_halted'
  stopCoordinatorDelivery?: StopCoordinatorDelivery
  stopCoordinatorError?: string
  stopNotifiedAgents?: ReviewerSlotId[]
  project: string
  workspacePath: string
  dispatchSettled: boolean
  ownerPid: number
  ownerInstanceId?: string
  ownerStartedAt?: number
  workspaceId: string
  coordinatorWorkspaceId?: string
  coordinatorWorkspacePath?: string
  isBotHomeOnly?: boolean
  hostId: string
  targetRuntime?: CrTargetRuntime
  executionMode?: CrExecutionMode
  remoteReportDir?: string
  remoteWorkspaceSelector?: string
  coordinatorDispatchId?: string
  orchestrationRunId?: string
  remoteCapabilities?: CrRemoteCapabilities
  remoteWarnings?: string[]
  kind: 'folder' | 'worktree'
  branch: string
  reportDir: string
  focus: string
  reviewMode?: ReviewMode
  architectureLenses?: Partial<Record<ReviewerSlotId, ArchitectureLensId>>
  architectureCrossReview?: CrArchitectureCrossReviewState
  reviewScope?: ReviewScopeMode
  resolvedEffectiveMode?: CrScopePreview['effectiveMode']
  resolvedScopeSummary?: string
  designDocs?: CrDesignDocRef[]
  proposalSnapshots?: CrProposalSnapshot[]
  scopeToken?: string
  headSha?: string
  baselineDigest?: string
  retryOfRunId?: string
  retryScope?: RetryScope
  carriedForwardSlots?: CrCarriedForwardSlotMeta[]
  rerunSlots?: ReviewerSlotId[]
  retryFallbackReason?: RetryFallbackReason
  convergenceLocked?: boolean
  previousBlockingCount?: number
  maxRounds: number
  allowPassAtMaxRoundsWithoutMediumOrHigh: boolean
  autoFixAndReReview?: boolean
  fixWithReviewer?: boolean
  allowDirectFixAndReReview?: boolean
  fixPlan?: CrFixPlan
  autoCloseCompletedSessions?: boolean
  dispatchMode?: 'orchestrated' | 'direct'
  coordinator?: CrCoordinatorInfo
  originReviewers?: ReviewerSlotId[]
  /** Optional single Lead Reviewer slot frozen at dispatch time for this run */
  leadReviewer?: ReviewerSlotId
  /** Lead Reviewer final confirmation lifecycle state & structured results */
  leadConfirmation?: CrLeadConfirmationState
  /** Pre-fix plan negotiation & confirmation state when fixer is not a reviewer (origin) */
  fixPlanConfirmation?: CrFixPlanConfirmationState
  fixedBy?: ReviewerSlotId
  fixedByAgents?: ReviewerSlotId[]
  previousRunId?: string
  fixHandoff?: CrFixHandoffState
  fixHistory?: CrFixHistoryEntry[]
  convergenceHalted?: CrConvergenceHalt
  userSignOff?: CrUserSignOff
  /** Authoritative backend eligibility flag for manual "+1 round" fix & re-review continuation */
  canContinueFixAndReReview?: boolean
  /** Detailed backend eligibility & remaining High/Medium counts for manual "+1 round" continuation */
  continueFixEligibility?: CrContinueFixEligibility
  /** Audit trail of explicit user-triggered "+1 round" manual extensions for this run */
  manualExtensions?: CrManualExtensionEntry[]
  /** Authoritative backend eligibility flag for manual read-only next-round continuation (any settled/paused/halted non-Bot-Home Code or Architecture run) */
  canContinueNextRound?: boolean
  /** Detailed backend eligibility for manual read-only next-round continuation */
  continueNextRoundEligibility?: CrContinueNextRoundEligibility
  /** Audit trail of explicit user-triggered read-only manual continuations (with optional owner notes) */
  manualContinuations?: CrManualContinuationEntry[]
  /** Relative path to current round's persisted owner-notes.md when provided via cr.continueNextRound or cr.continueFixAndReReview */
  ownerNotesPath?: string
  /** Round number authorized by manual continuation so convergence halt never trips prematurely before this round settles */
  manualContinueRound?: number
  gate?: CrRunGate
  dedupedFindings?: CrStructuredFinding[]
  findingsLedger?: CrFindingsLedger
  summaryDocPath?: string
  historyDocPath?: string
  summaryUpdatedAt?: number
  summaryFingerprint?: string
  reconciledCoordinatorUpdatedAt?: number
  sessionsClosedCount?: number
  sessionsClosedAt?: number
  /** Lightweight multi-round index populated ONLY when a review cycle has >= 2 rounds */
  availableRounds?: CrRoundIndexEntry[]
  selectionSource: 'configured' | 'explicit' | 'authorizedSubstitute'
  authorizedSubstitutes: NonNullable<ReviewerSelection["authorizedSubstitutes"]>
  expected: ReviewerSlotId[]
  actual: ReviewerSlotId[]
  failed: ReviewerSlotId[]
  reportsComplete: boolean
  launched: CrReviewAgentLaunchResult[]
}

export type CrStopReviewResult = {
  run: CrReviewLaunchResult
  notified: ReviewerSlotId[]
  aborted: ReviewerSlotId[]
  failed: { agent: AgentId; slotId?: ReviewerSlotId; reason: string }[]
  coordinatorNotified?: boolean
  coordinatorDelivery?: StopCoordinatorDelivery
  coordinatorError?: string
}

export type CrFocusRunSessionResult = {
  ok: boolean
  focused: boolean
  surface?: 'terminal' | 'chat' | 'workspace' | 'none'
  workspaceSwitched?: boolean
  workspaceId?: string
  terminalId?: string
  sessionHandle?: string
  sessionTitle?: string
  targetRole?: 'coordinator' | 'reviewer' | 'fixer'
  targetAgent?: AgentId
  targetSlotId?: ReviewerSlotId
  round?: number
  maxRounds?: number
  completedCount?: number
  totalCount?: number
  hasReport?: boolean
  reason?: string
  error?: string
}

export type CatalogModel = {
  id: string
  label: string
  efforts: string[]
  /** Supported non-default speed options; empty or omitted means unsupported */
  speeds?: CatalogSpeedOption[]
  /** True when the upstream catalog explicitly marks this model as the channel default */
  isDefault?: boolean
  /** Optional upstream default effort level for this model */
  defaultEffort?: string
}

export type DevinEffortOption = {
  id: string
  label: string
  fastId?: string
  /** Supported non-default speed options; empty or omitted means unsupported */
  speeds?: CatalogSpeedOption[]
}

export type DevinModelGroup = {
  family: string
  efforts: DevinEffortOption[]
}

export type DevinVendorGroup = {
  vendor: string
  models: DevinModelGroup[]
}

export type SupportedUiLocale =
  | 'en'
  | 'zh'
  | 'zh-Hant'
  | 'ko'
  | 'ja'
  | 'es'
  | 'fr'
  | 'pt'
  | 'ru'
  | 'tr'
  | 'de'

export type CatalogSourceKind = 'orca-cache' | 'devin-cache' | 'devin-cli' | 'builtin'

export type CrCatalog = {
  devinVendors: DevinVendorGroup[]
  agents: Record<StandardAgentId, CatalogModel[]>
  sources: Record<StandardAgentId, CatalogSourceKind>
  devinSource: CatalogSourceKind
  /** Optional per-agent model ID currently configured in the upstream CLI/Orca cache */
  configuredModels?: Partial<Record<StandardAgentId, string>>
  /** Optional availability map for agents installed on the active target host (populated for paired remote hosts) */
  installedAgents?: Partial<Record<AgentId, boolean>>
  /** Optional hostId this catalog snapshot was discovered for (omitted for default local host) */
  targetHostId?: string
  updatedAt: number
}

export type CrReportDocKind = 'summary' | 'brief' | 'lead' | 'fixPlan' | 'proposal' | 'proposalDiff' | 'designDoc' | 'agent' | 'crossReview' | 'notes' | 'fix' | 'patch' | 'history'
export type CrReportDocEntry = {
  id: string
  kind: CrReportDocKind
  agent?: AgentId
  slotId?: ReviewerSlotId
  displayLabel?: string
  carriedForward?: boolean
  fileName: string
  mtimeMs: number
  size: number
}
export type CrReadReportResult = {
  ok: boolean
  activeId?: string
  fileName?: string
  content?: string
  truncated?: boolean
  docs?: CrReportDocEntry[]
  error?: string
}

export type CrStateSnapshot = {
  config: CrConfig
  catalog: CrCatalog
  configPath: string
  pluginVersion: string
  revision: number
  uiLocale: SupportedUiLocale
  launchCapabilities: Record<AgentId, LaunchCapability>
  workspaceProfile?: CrWorkspaceProfileMeta
  focusedWorkspace?: CrFocusedWorkspaceMeta
  targetRuntime?: CrTargetRuntime
  remoteCapabilities?: CrRemoteCapabilities
  remoteError?: CrRemoteHostError
  installedAgents?: Partial<Record<AgentId, boolean>>
  isBotWorkspace?: boolean
  botWorkspace?: CrBotWorkspaceMeta
  retryPreview?: CrRetryPreview
}

declare module 'orca' {
  interface PluginRequests {
    'cr.getState': { output: CrStateSnapshot }
    'cr.refreshCatalog': { output: CrStateSnapshot }
    'cr.setDefaultAgent': { input: { expectedRevision?: number; expectedWorkspaceKey?: string; agent: ReviewerSlotId }; output: CrStateSnapshot }
    'cr.setReviewers': { input: { expectedRevision?: number; expectedWorkspaceKey?: string; reviewers: ReviewerSlotId[] }; output: CrStateSnapshot }
    'cr.toggleReviewer': { input: { expectedRevision?: number; expectedWorkspaceKey?: string; agent: ReviewerSlotId }; output: CrStateSnapshot }
    'cr.setLeadReviewer': { input: { expectedRevision?: number; expectedWorkspaceKey?: string; agent: ReviewerSlotId | null }; output: CrStateSnapshot }
    'cr.addExtraSlot': {
      input: {
        expectedRevision?: number
        expectedWorkspaceKey?: string
        baseAgent: AgentId
        choice?: AgentModelSelection
        label?: string
        selectInReviewers?: boolean
      }
      output: { snapshot: CrStateSnapshot; slotId: ReviewerSlotId }
    }
    'cr.removeExtraSlot': {
      input: {
        expectedRevision?: number
        expectedWorkspaceKey?: string
        slotId: ReviewerSlotId
      }
      output: CrStateSnapshot
    }
    'cr.runReview': {
      input: {
        clientRequestId: string
        expectedRevision: number
        focus?: string
        resetRound?: boolean
        scope?: ReviewScopeMode
        mode?: ReviewMode
        retryScope?: RetryScope
        designDocs?: string[]
        expectedScopeToken?: string
        expectedTargetWorkspaceKey?: string
        /** null pins a direct project launch; omission leaves the origin unspecified. */
        expectedBotWorkspaceId?: string | null
      }
      output: CrReviewLaunchResult
    }
    'cr.getScopePreview': { input: { scope?: ReviewScopeMode; mode?: ReviewMode } | undefined; output: CrScopePreview }
    'cr.getFixPlanPreview': { input: { scope?: ReviewScopeMode; mode?: ReviewMode } | undefined; output: CrFixPlan }
    'cr.listDesignDocs': { output: CrListDesignDocsResult }
    'cr.validateDesignDoc': { input: { path: string }; output: CrValidateDesignDocResult }
    'cr.stopReview': { input: { clientRequestId?: string } | undefined; output: CrStopReviewResult }
    'cr.signOffRun': {
      input: {
        clientRequestId: string
        runId: string
        round: number
        reason?: string
      }
      output: CrReviewLaunchResult
    }
    'cr.setFindingDecision': {
      input: {
        clientRequestId: string
        runId: string
        round: number
        issueId: string
        action: UserFindingDecisionAction
        reason?: string
      }
      output: CrReviewLaunchResult
    }
    'cr.continueFixAndReReview': {
      input: {
        clientRequestId?: string
        runId?: string
        expectedRevision?: number
        ownerNote?: string
      } | undefined
      output: CrReviewLaunchResult
    }
    'cr.continueNextRound': {
      input: {
        clientRequestId?: string
        runId?: string
        expectedRevision?: number
        ownerNote?: string
      } | undefined
      output: CrReviewLaunchResult
    }
    'cr.getLatestRun': { output: CrReviewLaunchResult | null }
    'cr.clearLatestRun': { output: { cleared: boolean } }
    'cr.getRunStatus': { input: { clientRequestId: string }; output: CrReviewLaunchResult | null }
    'cr.getRoundSnapshot': {
      input: { clientRequestId?: string; runId: string; round: number }
      output: CrGetRoundSnapshotResult
    }
    'cr.focusRunSession': { input: { clientRequestId?: string } | undefined; output: CrFocusRunSessionResult }
    'cr.applyPreset': { input: { expectedRevision?: number; expectedWorkspaceKey?: string; preset: string }; output: { snapshot: CrStateSnapshot; result: CrPresetApplyResult } }
    'cr.setAgentModel': {
      input: {
        expectedRevision?: number
        expectedWorkspaceKey?: string
        agent: ReviewerSlotId
        model: string
        effort?: string
        speed?: string
        fast?: boolean
        serviceTier?: string
        followLatest?: boolean
      }
      output: CrStateSnapshot
    }
    'cr.setDevinModel': {
      input: {
        expectedRevision?: number
        expectedWorkspaceKey?: string
        agent?: ReviewerSlotId
        slotId?: ReviewerSlotId
        vendor: string
        family: string
        model: string
        speed?: string
        fast?: boolean
        followLatest?: boolean
      }
      output: CrStateSnapshot
    }
    'cr.setDevinLaunchHook': {
      input: { expectedRevision?: number; enabled: boolean }
      output: CrStateSnapshot
    }
    'cr.setAgentLayout': {
      input: { agent: ReviewerSlotId; group: "primary" | "secondary"; before: ReviewerSlotId | null; expectedRevision: number; expectedWorkspaceKey?: string }
      output: CrStateSnapshot
    }
    'cr.setReviewPolicy': {
      input: {
        expectedRevision?: number
        expectedWorkspaceKey?: string
        maxRounds?: number
        allowPassAtMaxRoundsWithoutMediumOrHigh?: boolean
        autoFixAndReReview?: boolean
        fixWithReviewer?: boolean
        allowDirectFixAndReReview?: boolean
        autoCloseCompletedSessions?: boolean
        reviewScope?: ReviewScopeMode
        reviewMode?: ReviewMode
      }
      output: CrStateSnapshot
    }
    'cr.setReviewMode': {
      input: {
        expectedRevision?: number
        expectedWorkspaceKey?: string
        reviewMode?: ReviewMode
        mode?: ReviewMode
      }
      output: CrStateSnapshot
    }
    'cr.setReviewScope': {
      input: {
        expectedRevision?: number
        expectedWorkspaceKey?: string
        reviewScope?: ReviewScopeMode
        scope?: ReviewScopeMode
      }
      output: CrStateSnapshot
    }
    'cr.setWorkspaceFocus': {
      input: {
        expectedRevision?: number
        expectedWorkspaceKey?: string
        focus: string
      }
      output: CrStateSnapshot
    }
    'cr.saveWorkspaceAsGlobalDefault': {
      input: {
        expectedRevision?: number
        expectedWorkspaceKey?: string
      } | undefined
      output: CrStateSnapshot
    }
    'cr.resetWorkspaceProfile': {
      input: {
        expectedRevision?: number
        expectedWorkspaceKey?: string
        scope?: 'global' | 'inherit'
        toGlobal?: boolean
      } | undefined
      output: CrStateSnapshot
    }
    'cr.openFindingFile': {
      input: { file: string; line?: number; clientRequestId?: string }
      output: { opened: boolean; path?: string; error?: string }
    }
    'cr.readReport': {
      input: {
        kind: 'summary' | 'brief' | 'lead' | 'fixPlan' | 'proposal' | 'proposalDiff' | 'designDoc' | 'report' | 'agent' | 'crossReview' | 'notes' | 'fix' | 'patch' | 'history'
        clientRequestId?: string
        docId?: string
        agent?: ReviewerSlotId
        slotId?: ReviewerSlotId
        targetRunId?: string
        targetReportDir?: string
        targetRound?: number
      }
      output: CrReadReportResult
    }
    'cr.revertFixPatch': {
      input: { clientRequestId: string; agent: ReviewerSlotId; slotId?: ReviewerSlotId; targetRunId?: string; targetReportDir?: string; targetRound?: number }
      output: { reverted: boolean; run: CrReviewLaunchResult; error?: string }
    }
    'cr.reapplyFixPatch': {
      input: { clientRequestId: string; agent: ReviewerSlotId; slotId?: ReviewerSlotId; targetRunId?: string; targetReportDir?: string; targetRound?: number }
      output: { reapplied: boolean; run: CrReviewLaunchResult; error?: string }
    }
    'cr.pongVisibility': {
      input: { nonce: string; visible: boolean }
      output: { ok: true }
    }
  }

  interface PluginPanelEvents {
    'cr.runChanged': CrReviewLaunchResult
    'cr.stateChanged': CrStateSnapshot
    'cr.pingVisibility': { nonce: string }
  }
}
