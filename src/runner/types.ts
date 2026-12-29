import type {
  AgentId,
  CrArchitectureCrossReviewState,
  CrCatalog,
  CrConfig,
  CrConvergenceHalt,
  CrFixHandoffState,
  CrLeadConfirmationState,
  CrReviewAgentLaunchResult,
  CrReviewLaunchResult,
  CrScopePreview,
  CrTargetHostPlatform,
  CrTargetRuntime,
  CrUserSignOff,
  FixDecisionStatus,
  FixSummaryDisposition,
  FixerRole,
  NativeSessionCleanStatus,
  ReviewerSelection,
  ReviewerSlotId,
  ReviewMode,
  ReviewScopeMode,
  RetryScope,
  SessionCloseStatus,
  StopCoordinatorDelivery,
  SupportedUiLocale
} from '../protocol'

export type Run = CrReviewLaunchResult
export type AgentResult = CrReviewAgentLaunchResult

export type FocusedWorkspaceInfo = {
  workspaceId: string
  path: string
  displayName: string
  project: string
  projectId?: string
  branch: string
  kind: 'folder' | 'worktree'
  hostId: string
  targetRuntime?: CrTargetRuntime
  environmentId?: string
  environmentName?: string
  hostPlatform?: CrTargetHostPlatform
  remoteReviewDockInstalled?: boolean
  isBotWorkspace?: boolean
  isBotHomeOnly?: boolean
  coordinatorWorkspaceId?: string
  coordinatorWorkspacePath?: string
}

export type WorkspaceRow = {
  id: string
  name: string
  path: string
  kind: 'folder' | 'worktree'
  hostId: string | null
  project?: string | null
  projectId?: string | null
  branch: string | null
}

export type MetaRow = {
  worktreeId: string
  workspaceKind: string
  path: string
  hostId: string
  repo?: string
  botHome?: boolean
  bot?: string
  address?: { worktree?: string }
}

export type CrossReviewHandoffContext = {
  fixedBy: ReviewerSlotId
  fixedByAgents?: ReviewerSlotId[]
  previousRunId: string
  previousReports: string[]
  previousReportsByAgent?: Partial<Record<ReviewerSlotId, string>>
  fixReportPath: string
  fixReportsByAgent?: Partial<Record<ReviewerSlotId, string>>
  originReviewers: ReviewerSlotId[]
  nextRound: number
  baselineScopeSummary?: string
}

export type ResolvedGitScope = {
  preview: CrScopePreview
  promptText: string
  statusDigest?: string
  headSha?: string
  baselineDigest?: string
}

export type CoordinatorDecisionRecord = {
  decision: FixDecisionStatus
  reason?: string
  round?: number
  agent?: AgentId
  slotId?: ReviewerSlotId
  filesChanged?: number
  testsPassed?: boolean
  changedFiles?: string[]
  dispositions?: FixSummaryDisposition[]
  mtimeMs: number
  filePath: string
}

export type Execute = (
  bin: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal
) => Promise<{ stdout: string; stderr: string }>

export type StartOptions = {
  config: CrConfig
  workspace: FocusedWorkspaceInfo
  catalog: CrCatalog
  clientRequestId: string
  uiLocale?: SupportedUiLocale
  focus?: string
  designDocs?: string[]
  mode?: ReviewMode
  scope?: ReviewScopeMode
  resolvedScope?: ResolvedGitScope
  resetRound?: boolean
  retryScope?: RetryScope
  sourceRun?: Run | null
  signal?: AbortSignal
  selection?: ReviewerSelection
  handoffContext?: CrossReviewHandoffContext
  dispatchMode?: 'auto' | 'orchestrated' | 'direct'
  notify?: (run: Run) => void
  onSettled?: (run: Run) => void
  execute?: Execute
  resolveAgentCliBin?: (agent: AgentId) => string | null
  platform?: NodeJS.Platform
  now?: Date
  uuid?: () => string
}

export type StopRequestedRecord = {
  requestedAt: number
  notifiedAgents: ReviewerSlotId[]
  abortedAgents?: ReviewerSlotId[]
  reason?: 'user' | 'convergence_halted'
  convergenceHalted?: CrConvergenceHalt
  coordinatorDelivery?: StopCoordinatorDelivery
  coordinatorError?: string
}

export type ExternalRunSidecarState = {
  summaryDocPath?: string
  historyDocPath?: string
  summaryUpdatedAt?: number
  summaryFingerprint?: string
  reconciledCoordinatorUpdatedAt?: number
  sessionsClosedCount?: number
  sessionsClosedAt?: number
  fixHandoff?: CrFixHandoffState
  leadReviewer?: ReviewerSlotId
  leadConfirmation?: CrLeadConfirmationState
  architectureCrossReview?: CrArchitectureCrossReviewState
  convergenceHalted?: CrConvergenceHalt
  userSignOff?: CrUserSignOff
  convergenceLocked?: boolean
  previousBlockingCount?: number
  itemClosures?: Record<string, {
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
  }>
}

export type ListedOrcaAgent = {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  worktreeId?: string
  hostId?: string
  terminalHandle?: string
  handle?: string
  paneKey?: string
  title?: string
  lastAssistantMessage?: string | null
  updatedAt?: number
}

export type TerminalListEntry = {
  handle?: string
  ptyId?: string
  worktreeId?: string
  tabId?: string
  leafId?: string
  title?: string
  connected?: boolean
  writable?: boolean
  orphaned?: boolean
  preview?: string
}

export type WorktreePsAgent = {
  orcaSessionId?: string
  parentPaneKey?: string | null
  prompt?: string | null
  taskTitle?: string | null
  conversationName?: string | null
  structuredHostOwned?: boolean
  activity?: {
    listed?: boolean
    childOf?: string | null
    title?: string | null
  } | null
}

export type FocusedConversationDetection = {
  found: boolean
  surface?: 'chat' | 'terminal'
  handle?: string
  agent?: AgentId
  hasNativeChat: boolean
  hasBusyTerminal?: boolean
}

export type ChatSendResult = {
  state: 'accepted' | 'refused' | 'unknown'
  requestId?: string
  delivery?: string
}

export type ResolvedPatchTarget = {
  activeRun: Run
  targetDir: string
  targetRunId: string
  isExternalTarget: boolean
  step: {
    agent: AgentId
    slotId?: ReviewerSlotId
    role?: FixerRole
    patchPath?: string
    patchFiles?: string[]
    changedFiles?: string[]
    revertedAt?: number
  }
}
