import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { detectActiveWorkspaceTabForWorkspace } from '../catalog'
import { resolveAgentCliBin } from '../cli-probe'
import {
  baseAgentOf,
  DEFAULT_AGENT_ORDER,
  DEFAULT_REVIEW_SCOPE,
  disambiguateSlotDisplayLabels,
  formatSlotDisplayLabel,
  getSlotChoice,
  isExtraSlotId,
  isKnownSlotInConfig,
  isReviewMode,
  isReviewScopeMode,
  isValidReviewerSlotId,
  normalizeLeadReviewer,
  normalizeReviewMode,
  parseReviewerSlotId,
  resolveEffectiveSlotChoice,
  slotKeyOf
} from '../config'
import { isOwnerInstanceAlive, PROCESS_INSTANCE_ID, PROCESS_STARTED_AT, tryAcquireExclusiveLock } from '../lock'
import type {
  AgentId,
  ArchitectureLensId,
  CoordinatorStrategy,
  CrCatalog,
  CrConfig,
  CrDesignDocRef,
  CrFindingsLedger,
  CrFixHandoffState,
  CrFixPlan,
  CrFixPlanConfirmationState,
  CrManualContinuationEntry,
  CrManualExtensionEntry,
  CrProposalSnapshot,
  CrTargetRuntime,
  LaunchSettings,
  ReviewerSlotId,
  ReviewMode,
  ReviewScopeMode,
  SupportedUiLocale
} from '../protocol'
import { reviewDocStrings } from '../review-i18n'
import { assignArchitectureLenses } from './architecture-lens'
import {
  readCoordinatorState,
  resolveCoordinatorNextRoundDir,
  writeCoordinatorState
} from './coordinator-state'
import {
  ensureInitialProposalSnapshot,
  refreshInRepoDesignDocSnapshots,
  snapshotDesignDocsIntoRun
} from './design-docs'
import {
  countRemainingActionableBlocking,
  evaluateContinueFixAndReReview,
  evaluateContinueNextRound,
  evaluateGate,
  isArchitectureCrossReviewEnabled,
  isDesignProposalRun,
  isExplicitDesignProposalRun,
  isFixPlanConfirmationPendingOrActive,
  isIntraRoundArchCrossReviewEnabled,
  isLegacyArchCrossReviewRun,
  isProposerSequentialFixPlan,
  isRunActive,
  needsMoreCycles,
  resolveEffectiveFixPlan,
  resolveEffectiveMaxRounds,
  resolveFixPlan,
  resolveFixPlanConfirmers,
  resolveNextRound,
  resolveReReviewersForFixPlan,
  summarize
} from './gate'
import { captureGitWorktreeTree } from './patch'
import {
  assertReportDirInsideRoot,
  atomicWriteFile,
  execCli,
  execute,
  parseRunIdTimestamp,
  readJson,
  readStopRequested,
  renameSyncWithRetry,
  requestKey,
  resolveActiveRunStartedAt,
  resolveDispatchMaxAgeMs,
  resolveManagedRunMaxAgeMs,
  resolveMaxBucketScanDirs,
  resolveOrcaCliBin,
  resolveRegularFileInsideDir,
  rootDir,
  safeDir,
  sameFile,
  sameLocalWorkspacePath,
  sanitizeProjectKey,
  segment,
  selectRecentBucketEntries,
  STATUS_LOCK_TTL_MS,
  toWorktreeSelector,
  validateProjectReviewPath,
  workspaceKey
} from './paths'
import { reconcileRunStatus } from './reconcile'
import {
  countRunBlockingFindings,
  FIX_PLAN_FILENAME,
  LEAD_CONFIRMATION_FILENAME,
  MAX_FIX_PLAN_ATTEMPTS,
  parseLaunchReceipt,
  parseSpecMetadata,
  readRunDirBlockingCount,
  recomputeRunDedupedFindings,
  resolveFixPlanApprovalFileName
} from './report-parse'
import {
  collectCycleFixHistory,
  collectCycleRunIds,
  getRunStatus,
  latestWorkspaceRun,
  mutateRunMeta,
  pruneOldRunsInBucket,
  saveRun
} from './run-store'
import { previewWorkspaceScopeAsync, resolveGitScope, resolveGitScopeAsync, sanitizeInlineRepoValue } from './scope'
import {
  buildContinuationCoordinatorSpecMarkdown,
  buildCoordinatorSpecMarkdown,
  buildReadOnlyContinuationCoordinatorSpecMarkdown,
  buildRemoteFederatedCoordinatorSpecMarkdown,
  buildReviewSpecMarkdown,
  launchCapabilities,
  launchSettings,
  resolveEffectiveServiceTier,
  resolveOrchestrationModelEffortArgs,
  SAFE_SERVICE_TIER_RE
} from './spec'
import {
  buildSeededLedgerForRetry,
  computeProposerFixQueue,
  readFindingsLedger,
  resolveActiveRoundArtifactDir,
  syncRunFindingsLedger,
  writeFindingsLedger
} from './ledger'
import { clearRoundIndexCache, freezePriorRoundSnapshot } from './round-history'
import {
  buildRemoteScopeToken,
  computeRemoteCapabilities,
  createPairedRemoteTargetRuntime,
  extractEnvironmentIdFromHostId,
  isPairedRemoteHostId,
  normalizeRemoteWorkspacePath,
  sameRemoteWorkspacePath,
  validateRemoteRelativePath
} from './remote-host'
import { planRetryCarryForward } from './retry-plan'
import { writeRunSummaryArtifacts } from './summary'
import { writePrepareTriageScript } from './triage-script'
import type {
  AgentResult,
  ChatSendResult,
  CrossReviewHandoffContext,
  Execute,
  FocusedConversationDetection,
  FocusedWorkspaceInfo,
  ListedOrcaAgent,
  MetaRow,
  Run,
  StartOptions,
  TerminalListEntry,
  WorkspaceRow,
  WorktreePsAgent
} from './types'

const SUBWORKER_CR_TITLE_RE = /^\[CR(?:\s+(?:R\d+|Fix))?\]/i

export function selectWorkspace(
  ctx: { workspaceId?: string; displayName: string; branch: string },
  list: { workspaces: WorkspaceRow[]; truncated: boolean }
): FocusedWorkspaceInfo {
  const matches = list.workspaces.filter(w => ctx.workspaceId ? w.id === ctx.workspaceId :
    ctx.displayName && w.name === ctx.displayName && (w.branch || '') === ctx.branch)
  if (list.truncated || matches.length !== 1) throw Error('Could not uniquely identify the focused workspace. Please select a project again.')
  const w = matches[0]
  if (!w.id || !w.path || (w.hostId !== 'local' && !(w.hostId === null && w.kind === 'folder'))) throw Error('Please select a local project workspace')
  return {
    workspaceId: w.id,
    hostId: 'local',
    kind: w.kind,
    path: w.path,
    displayName: w.name,
    project: w.project || w.name,
    ...(typeof w.projectId === 'string' && w.projectId.trim() ? { projectId: w.projectId.trim() } : {}),
    branch: w.branch || ''
  }
}

export async function verifyWorkspace(
  w: FocusedWorkspaceInfo,
  options?: { allowBotWorkspace?: boolean; exec?: Execute }
): Promise<FocusedWorkspaceInfo> {
  const allowBotWorkspace = Boolean(options?.allowBotWorkspace)
  const cli = resolveOrcaCliBin()

  if (isPairedRemoteHostId(w.hostId)) {
    const environmentId = w.environmentId || extractEnvironmentIdFromHostId(w.hostId)
    if (!environmentId) throw Error('Paired remote workspace is missing a valid environment identifier')
    const hostPlatform =
      w.hostPlatform ??
      (w.targetRuntime?.kind === 'paired-remote' ? w.targetRuntime.hostPlatform : 'unknown')
    const invokeQuery = async (args: string[]) => {
      const out = options?.exec
        ? await options.exec(cli, ['worktree', ...args, '--environment', environmentId, '--json'], process.cwd())
        : await execCli(cli, ['worktree', ...args, '--environment', environmentId, '--json'], {
            timeout: 8000,
            maxBuffer: 16 * 1024 * 1024
          })
      const reply = JSON.parse(out.stdout) as { ok?: boolean; result?: Record<string, unknown>; error?: { message?: string } }
      if (reply.ok !== true || !reply.result) {
        throw Error(reply.error?.message || `Paired host "${w.environmentName || environmentId}" could not verify the target workspace`)
      }
      return reply.result
    }
    const show = (await invokeQuery(['show', '--worktree', toWorktreeSelector(w.workspaceId)])) as {
      worktree?: { id?: string; path?: string; branch?: string; displayName?: string; repoId?: string; git?: { path?: string; branch?: string } }
    }
    const actual = show.worktree
    const actualPath = actual?.path || actual?.git?.path
    if (!actual?.id || !actualPath) {
      throw Error(`Paired host "${w.environmentName || environmentId}" returned incomplete workspace metadata`)
    }
    const norm = normalizeRemoteWorkspacePath(actualPath, hostPlatform)
    if (!norm.ok) {
      throw Error(norm.reason)
    }
    if (w.path && !sameRemoteWorkspacePath(norm.normalized, w.path, norm.hostPlatform)) {
      throw Error('Remote workspace directory changed during verification')
    }
    const targetRuntime =
      w.targetRuntime?.kind === 'paired-remote'
        ? { ...w.targetRuntime, hostPlatform: norm.hostPlatform }
        : createPairedRemoteTargetRuntime({
            environmentId,
            environmentName: w.environmentName || environmentId,
            hostPlatform: norm.hostPlatform,
            ...(typeof w.remoteReviewDockInstalled === 'boolean'
              ? { remoteReviewDockInstalled: w.remoteReviewDockInstalled }
              : {})
          })
    return {
      ...w,
      workspaceId: actual.id,
      path: norm.normalized,
      hostId: targetRuntime.hostId,
      environmentId,
      environmentName: targetRuntime.environmentName,
      hostPlatform: norm.hostPlatform,
      targetRuntime,
      ...(actual.branch || actual.git?.branch
        ? { branch: String(actual.branch || actual.git?.branch).replace(/^refs\/heads\//, '') }
        : {})
    }
  }

  const query = async (args: string[]) => {
    const out = options?.exec
      ? await options.exec(cli, ['worktree', ...args, '--environment', 'local', '--json'], process.cwd())
      : await execCli(cli, ['worktree', ...args, '--environment', 'local', '--json'], { timeout: 8000, maxBuffer: 16 * 1024 * 1024 })
    const reply = JSON.parse(out.stdout)
    if (reply.ok !== true) throw Error('Orca could not verify the target workspace')
    return reply.result
  }
  const [show, list] = await Promise.all([query(['show', '--worktree', toWorktreeSelector(w.workspaceId)]), query(['ps', '--limit', '1000'])])
  const actual = show.worktree
  if (list.truncated || !Array.isArray(list.worktrees) || !actual?.id || actual.hostId !== 'local') throw Error('Workspace metadata is incomplete or host does not match')
  const rows: MetaRow[] = list.worktrees
  const match = rows.filter(r => r.worktreeId === actual.id && r.hostId === w.hostId)
  const identityMatches = w.workspaceId.startsWith('identity:') ? match[0]?.address?.worktree === w.workspaceId :
    actual.id === w.workspaceId.replace(/^id:/, '')
  if (!identityMatches) throw Error('Host returned a different workspace identity')
  const bot = (r: MetaRow) => r.botHome === true || (r.workspaceKind === 'folder-workspace' && (r.repo === 'Bots' || !!r.bot))
  if (match.length !== 1 || match[0].workspaceKind !== (w.kind === 'folder' ? 'folder-workspace' : 'git') || (!allowBotWorkspace && bot(match[0]))) {
    throw Error('Workspace identity changed or points to a Bot Home')
  }
  const otherBotHomes = rows
    .filter(r => r.hostId === 'local' && bot(r) && (!allowBotWorkspace || r.worktreeId !== match[0].worktreeId))
    .map(r => r.path)
  const valid = validateProjectReviewPath(w.path, otherBotHomes, { allowBotWorkspace })
  if (!valid.ok) throw Error(valid.reason)
  for (const candidate of [actual.path, match[0].path]) {
    if (
      !path.isAbsolute(candidate) ||
      !(sameFile(fs.statSync(valid.resolved, { bigint: true }), fs.statSync(candidate, { bigint: true })) || sameLocalWorkspacePath(valid.resolved, candidate))
    ) {
      throw Error('Workspace directory changed during verification')
    }
  }
  return { ...w, path: valid.resolved }
}

// 双向归一化工作区标识（兼容裸 worktreeId、id: 前缀与 identity: 地址）。
function matchesWorkspaceIdentity(candidateId: string | undefined, targetWorkspaceId: string): boolean {
  if (!candidateId || !targetWorkspaceId) return false
  const a = candidateId.trim()
  const b = targetWorkspaceId.trim()
  if (!a || !b) return false
  if (a === b || toWorktreeSelector(a) === toWorktreeSelector(b)) return true
  return a.replace(/^id:/, '') === b.replace(/^id:/, '')
}

function findActiveHandleInLayout(node: unknown, activeTabId?: string, activeLeafId?: string): string | undefined {
  if (!node || typeof node !== 'object') return undefined
  const n = node as Record<string, unknown>
  if (n.type === 'terminal' && typeof n.handle === 'string') {
    if (n.active === true) return n.handle
    if (activeLeafId && n.leafId === activeLeafId) return n.handle
    if (activeTabId && n.tabId === activeTabId && !activeLeafId) return n.handle
    return undefined
  }
  if (Array.isArray(n.tabs)) {
    const targetTabId = typeof n.activeTabId === 'string' ? n.activeTabId : activeTabId
    const tabs = n.tabs as Array<Record<string, unknown>>
    const activeTab = (targetTabId ? tabs.find(t => t.tabId === targetTabId) : undefined) || tabs[0]
    if (activeTab) {
      const leafId = typeof activeTab.activeLeafId === 'string' ? activeTab.activeLeafId : activeLeafId
      const hit = findActiveHandleInLayout(activeTab.panes, typeof activeTab.tabId === 'string' ? activeTab.tabId : targetTabId, leafId)
      if (hit) return hit
    }
  }
  if (Array.isArray(n.children)) {
    for (const child of n.children) {
      const hit = findActiveHandleInLayout(child, activeTabId, activeLeafId)
      if (hit) return hit
    }
  }
  if (n.root) return findActiveHandleInLayout(n.root, activeTabId, activeLeafId)
  if (n.panes) return findActiveHandleInLayout(n.panes, activeTabId, activeLeafId)
  return undefined
}

function inferKnownAgentId(raw?: string): AgentId | undefined {
  if (!raw) return undefined
  const lower = raw.toLowerCase()
  for (const id of DEFAULT_AGENT_ORDER) {
    if (lower === id || new RegExp(`(?:^|[^a-z0-9-])${id.replace('-', '[-\\s]?')}(?:$|[^a-z0-9-])`).test(lower)) {
      return id
    }
  }
  if (/\bagy\b/.test(lower)) return 'antigravity'
  return undefined
}

type DetectFocusedConversationOptions = {
  cacheHome?: string
  allowHostProfileLookup?: boolean
}

async function detectFocusedConversation(
  run: Pick<Run, 'workspaceId' | 'workspacePath' | 'coordinatorWorkspaceId' | 'coordinatorWorkspacePath'>,
  invoke: Execute,
  signal?: AbortSignal,
  options?: DetectFocusedConversationOptions
): Promise<FocusedConversationDetection> {
  const cli = resolveOrcaCliBin()
  const coordWorkspaceId = run.coordinatorWorkspaceId?.trim() || run.workspaceId
  const coordWorkspacePath = run.coordinatorWorkspacePath?.trim() || run.workspacePath
  const selector = toWorktreeSelector(coordWorkspaceId)
  let terminals: TerminalListEntry[] = []
  let activeHandle: string | undefined
  let terminalWorktreeId: string | undefined
  let agents: ListedOrcaAgent[] = []

  const loadTerminals = async () => {
    try {
      const { stdout } = await invoke(
        cli,
        ['terminal', 'list', '--worktree', selector, '--include-visual-layouts', '--environment', 'local', '--json'],
        coordWorkspacePath,
        signal
      )
      const parsed = JSON.parse(stdout) as {
        ok?: boolean
        result?: {
          terminals?: TerminalListEntry[]
          visualLayouts?: Array<{ worktreeId?: string; worktreePath?: string; root?: unknown }>
        }
      }
      if (parsed?.ok === true && parsed.result) {
        if (Array.isArray(parsed.result.terminals)) {
          terminals = parsed.result.terminals.filter(t =>
            typeof t.handle === 'string' &&
            /^term_[a-zA-Z0-9._-]+$/.test(t.handle) &&
            t.connected !== false &&
            t.writable !== false &&
            !t.orphaned
          )
          const firstWt = terminals.find(t => typeof t.worktreeId === 'string' && t.worktreeId.trim())?.worktreeId?.trim()
          if (firstWt) terminalWorktreeId = firstWt
        }
        if (Array.isArray(parsed.result.visualLayouts)) {
          const layout =
            parsed.result.visualLayouts.find(v =>
              matchesWorkspaceIdentity(v.worktreeId, coordWorkspaceId) ||
              sameLocalWorkspacePath(v.worktreePath, coordWorkspacePath)
            ) ||
            (parsed.result.visualLayouts.length === 1 && !parsed.result.visualLayouts[0]?.worktreeId
              ? parsed.result.visualLayouts[0]
              : undefined)
          if (typeof layout?.worktreeId === 'string' && layout.worktreeId.trim() && !terminalWorktreeId) {
            terminalWorktreeId = layout.worktreeId.trim()
          }
          if (layout?.root) {
            activeHandle = findActiveHandleInLayout(layout.root)
          }
        }
      }
    } catch {
      // Ignore probe errors and fall back gracefully.
    }
  }

  const loadAgents = async () => {
    try {
      const { stdout } = await invoke(
        cli,
        ['agent', 'list', '--worktree', selector, '--environment', 'local', '--json'],
        coordWorkspacePath,
        signal
      )
      const parsed = JSON.parse(stdout) as { ok?: boolean; result?: { agents?: ListedOrcaAgent[]; truncated?: boolean } }
      if (parsed?.ok === true && !parsed.result?.truncated && Array.isArray(parsed.result?.agents)) {
        agents = parsed.result.agents
      }
    } catch {
      // Ignore probe errors.
    }
  }

  await Promise.all([loadTerminals(), loadAgents()])
  if (signal?.aborted) return { found: false, hasNativeChat: false }

  const chatAgents = agents.filter(a =>
    a.kind === 'chat' &&
    typeof a.orcaSessionId === 'string' &&
    /^[a-zA-Z0-9._:-]+$/.test(a.orcaSessionId.trim())
  )
  const hasNativeChat = chatAgents.length > 0
  const terminalAgents = agents.filter(a => a.kind === 'terminal')
  const agentWorktreeId = agents.find(a => typeof a.worktreeId === 'string' && a.worktreeId.trim())?.worktreeId?.trim()
  let hasBusyTerminal = false

  const psBySessionId = new Map<string, WorktreePsAgent>()
  let matchedWorktreeId: string | undefined
  let chatCandidates: ListedOrcaAgent[] = []
  let chatCandidatesComplete = false

  if (hasNativeChat) {
    try {
      const { stdout } = await invoke(
        cli,
        ['worktree', 'ps', '--limit', '1000', '--environment', 'local', '--json'],
        coordWorkspacePath,
        signal
      )
      const parsed = JSON.parse(stdout) as {
        ok?: boolean
        result?: {
          worktrees?: Array<{
            worktreeId?: string
            hostId?: string
            path?: string
            address?: { worktree?: string }
            agents?: WorktreePsAgent[]
          }>
        }
      }
      if (parsed?.ok === true && Array.isArray(parsed.result?.worktrees)) {
        const wsRow =
          parsed.result.worktrees.find(w =>
            matchesWorkspaceIdentity(w.worktreeId, coordWorkspaceId) ||
            matchesWorkspaceIdentity(w.address?.worktree, coordWorkspaceId)
          ) ||
          parsed.result.worktrees.find(w =>
            (!w.hostId || w.hostId === 'local') &&
            sameLocalWorkspacePath(w.path, coordWorkspacePath) &&
            (coordWorkspaceId.startsWith('identity:') || !w.worktreeId)
          )
        if (wsRow) {
          if (typeof wsRow.worktreeId === 'string' && wsRow.worktreeId.trim()) {
            matchedWorktreeId = wsRow.worktreeId.trim()
          }
          if (Array.isArray(wsRow.agents)) {
            for (const entry of wsRow.agents) {
              if (typeof entry.orcaSessionId === 'string' && entry.orcaSessionId.trim()) {
                psBySessionId.set(entry.orcaSessionId.trim(), entry)
              }
            }
          }
        }
      }
    } catch {
      // Missing hierarchy metadata falls back to independent session dispatch.
    }

    if (signal?.aborted) return { found: false, hasNativeChat }

    // Exclude orchestration sub-workers (`parentPaneKey` / `activity.childOf`) and explicitly
    // ReviewDock-tagged temporary sessions (`[CR ...]` prefix or ReviewDock spec paths).
    // Note: `structuredHostOwned: true` is present on all active Orca top-level native chats,
    // so it must never exclude candidates. Likewise, only inspect `ps.prompt` when every title
    // field is empty/missing so titled user chats reused by ReviewDock remain reusable across rounds.
    const REVIEWDOCK_SPEC_MARKER_RE = /\bReviewDock\b|coordinator-(?:spec|continue(?:-readonly)?-r\d+)\.md|spec-(?:fix-|lead-|cross-|plan-)?[a-z0-9_-]+\.md/i
    chatCandidates = chatAgents.filter(chat => {
      const ps = psBySessionId.get(chat.orcaSessionId!.trim())
      if (!ps || ps.activity?.listed !== true) return false
      if (typeof ps.parentPaneKey === 'string' && ps.parentPaneKey.trim().length > 0) return false
      if (typeof ps.activity.childOf === 'string' && ps.activity.childOf.trim().length > 0) return false
      const titles = [chat.title, ps.taskTitle, ps.conversationName, ps.activity?.title]
        .filter((title): title is string => typeof title === 'string' && title.trim().length > 0)
        .map(title => title.trim())
      if (titles.some(title => SUBWORKER_CR_TITLE_RE.test(title) || REVIEWDOCK_SPEC_MARKER_RE.test(title))) {
        return false
      }
      if (titles.length === 0 && typeof ps.prompt === 'string') {
        const trimmedPrompt = ps.prompt.trim()
        if (trimmedPrompt && (SUBWORKER_CR_TITLE_RE.test(trimmedPrompt) || REVIEWDOCK_SPEC_MARKER_RE.test(trimmedPrompt))) {
          return false
        }
      }
      return true
    })
    chatCandidatesComplete = chatAgents.every(
      chat => typeof psBySessionId.get(chat.orcaSessionId!.trim())?.activity?.listed === 'boolean'
    )
  }

  // M6: Only allow terminal prompt injection (`terminal send --enter`) when the terminal agent's
  // observed state is explicitly 'done' or 'idle'. Reject 'working', 'waiting', 'permission',
  // 'running', or missing/unknown states to avoid corrupting active prompts or auto-approving TUI prompts.
  const isTerminalAgentReusableState = (state: unknown): boolean => {
    if (typeof state !== 'string') return false
    const normalized = state.trim().toLowerCase()
    return normalized === 'done' || normalized === 'idle'
  }

  const matchesTerminalAgent = (a: ListedOrcaAgent, term: TerminalListEntry): boolean => {
    if (a.terminalHandle === term.handle || a.handle === term.handle) return true
    const paneKey = typeof a.paneKey === 'string' ? a.paneKey.trim() : ''
    if (!paneKey) return false
    // Orca 1.4.301+ formats terminal agent paneKey as `<tabId>:<leafId>`.
    if (term.tabId && term.leafId && paneKey === `${term.tabId}:${term.leafId}`) return true
    if (term.ptyId && paneKey.includes(term.ptyId)) return true
    return false
  }

  const matchAgentForTerminal = (term: TerminalListEntry): { agent?: AgentId; busy?: boolean } => {
    // Only terminals corroborated by `orca agent list` may be treated as agent sessions.
    // A plain shell whose title merely contains an agent token (`~/pi`, `cursor`, …)
    // must NEVER receive a coordinator prompt — title heuristics only disambiguate the
    // agent id on terminals already proven to belong to an agent.
    const direct = terminalAgents.find(a => matchesTerminalAgent(a, term))
    if (!direct) return {}
    if (typeof direct.title === 'string' && SUBWORKER_CR_TITLE_RE.test(direct.title.trim())) {
      return {}
    }
    if (typeof direct.orcaSessionId === 'string' && direct.orcaSessionId.trim()) {
      const ps = psBySessionId.get(direct.orcaSessionId.trim())
      if (
        (typeof ps?.parentPaneKey === 'string' && ps.parentPaneKey.trim().length > 0) ||
        (typeof ps?.activity?.childOf === 'string' && ps.activity.childOf.trim().length > 0)
      ) {
        return {}
      }
    }
    if (!isTerminalAgentReusableState(direct.state)) {
      return { busy: true }
    }
    return { agent: inferKnownAgentId(direct.agent) || inferKnownAgentId(direct.title) || 'codex' }
  }

  // Authoritative unified active-tab lookup from Orca's profile-state.db (supports Orca 1.4.301+
  // sharded `profile_state_document_parts` and legacy `profile_state_documents`).
  // Checked BEFORE terminal-only `visualLayouts`, because `orca terminal list --include-visual-layouts`
  // keeps reporting `active: true` on a background terminal pane even when the user is focused on a
  // native Chat, editor, or browser tab.
  const explicitCacheHome = options?.cacheHome?.trim() || undefined
  const envCacheHome = process.env.CR_MODEL_SWITCHER_CACHE_HOME?.trim() || undefined
  const allowProfileLookup = Boolean(explicitCacheHome || envCacheHome) || options?.allowHostProfileLookup !== false
  if (allowProfileLookup) {
    const workspaceIds = [coordWorkspaceId, matchedWorktreeId, terminalWorktreeId, agentWorktreeId].filter(
      (id): id is string => typeof id === 'string' && id.trim().length > 0
    )
    const activeTab = detectActiveWorkspaceTabForWorkspace(
      workspaceIds,
      coordWorkspacePath,
      explicitCacheHome
    )
    if (activeTab.matchedWorkspace) {
      if (activeTab.kind === 'chat') {
        if (hasNativeChat && chatCandidatesComplete) {
          const normalizedTarget = activeTab.sessionId.trim().toLowerCase()
          const matchedCandidates = chatCandidates.filter(chat => {
            const rawId = chat.orcaSessionId!.trim()
            const strippedId = rawId.replace(/^(?:orca_session_id:|structured-agent-session-)/i, '')
            return (
              rawId === activeTab.sessionId ||
              rawId.toLowerCase() === normalizedTarget ||
              strippedId === activeTab.sessionId ||
              strippedId.toLowerCase() === normalizedTarget
            )
          })
          if (matchedCandidates.length === 1) {
            const chosen = matchedCandidates[0]
            return {
              found: true,
              surface: 'chat',
              handle: 'orca_session_id:' + chosen.orcaSessionId!.trim(),
              agent: inferKnownAgentId(chosen.agent),
              hasNativeChat: true
            }
          }
        }
        // Focused chat tab is excluded (e.g. [CR] / sub-worker) or not listed -> fail closed.
        return { found: false, hasNativeChat }
      }

      if (activeTab.kind === 'terminal') {
        let matchedTerm: TerminalListEntry | undefined
        if (activeTab.ptyId) {
          matchedTerm = terminals.find(t => t.ptyId === activeTab.ptyId)
        }
        if (!matchedTerm && activeTab.tabId && activeTab.leafId) {
          matchedTerm = terminals.find(t => t.tabId === activeTab.tabId && t.leafId === activeTab.leafId)
        }
        if (!matchedTerm && activeTab.tabId) {
          const sameTabTerms = terminals.filter(t => t.tabId === activeTab.tabId)
          if (activeHandle) {
            matchedTerm = sameTabTerms.find(t => t.handle === activeHandle)
          }
          if (!matchedTerm && sameTabTerms.length === 1) {
            matchedTerm = sameTabTerms[0]
          }
        }
        if (matchedTerm?.handle) {
          const matched = matchAgentForTerminal(matchedTerm)
          if (matched.agent) {
            return {
              found: true,
              surface: 'terminal',
              handle: matchedTerm.handle,
              agent: matched.agent,
              hasNativeChat
            }
          }
          if (matched.busy) {
            return { found: false, hasNativeChat, hasBusyTerminal: true }
          }
        }
        // Focused terminal tab is an empty shell or closed/excluded -> fail closed (never hijack background chat).
        return { found: false, hasNativeChat }
      }

      // Focused tab is explicitly non-agent (file/browser/diff) or multi-group ambiguous -> fail closed.
      return { found: false, hasNativeChat }
    }
  }

  // Fallback when profile-state.db active-tab metadata is unavailable:
  // Priority 1: An actively focused terminal pane from visualLayouts proven to be running an idle/done agent.
  if (activeHandle && terminals.length > 0) {
    const activeTerm = terminals.find(t => t.handle === activeHandle)
    if (activeTerm) {
      const matched = matchAgentForTerminal(activeTerm)
      if (matched.agent) {
        return { found: true, surface: 'terminal', handle: activeHandle, agent: matched.agent, hasNativeChat }
      }
      if (matched.busy) {
        hasBusyTerminal = true
      }
    }
  }

  // Priority 2: Single unambiguous top-level user native Chat when profile-state.db had no active-tab record.
  if (hasNativeChat && chatCandidatesComplete && chatCandidates.length === 1) {
    const chosen = chatCandidates[0]
    return {
      found: true,
      surface: 'chat',
      handle: 'orca_session_id:' + chosen.orcaSessionId!.trim(),
      agent: inferKnownAgentId(chosen.agent),
      hasNativeChat: true
    }
  }

  // Priority 3: If no native chat is open and there is a single unambiguous idle/done terminal agent, reuse it.
  // The candidate handle must still be corroborated — matching terminalHandle/handle or paneKey —
  // AND its observed state must be explicitly 'done' or 'idle' (M6).
  if (!hasNativeChat && terminals.length > 0 && terminalAgents.length === 1) {
    const ta = terminalAgents[0]
    const matchedTerm = terminals.find(t => matchesTerminalAgent(ta, t))
    if (matchedTerm?.handle) {
      const matched = matchAgentForTerminal(matchedTerm)
      if (matched.agent) {
        return {
          found: true,
          surface: 'terminal',
          handle: matchedTerm.handle,
          agent: matched.agent,
          hasNativeChat
        }
      }
      if (matched.busy) {
        hasBusyTerminal = true
      }
    }
  }

  return { found: false, hasNativeChat, ...(hasBusyTerminal ? { hasBusyTerminal: true } : {}) }
}

export async function detectFocusedConversationForWorkspace(
  workspace: Pick<FocusedWorkspaceInfo, 'workspaceId' | 'path' | 'coordinatorWorkspaceId' | 'coordinatorWorkspacePath'>,
  signal?: AbortSignal,
  options?: { cacheHome?: string }
): Promise<FocusedConversationDetection> {
  const previewInvoke: Execute = async (bin, args, cwd, sig) => {
    const out = await execCli(bin, args, {
      cwd,
      timeout: 2500,
      maxBuffer: 4 * 1024 * 1024,
      signal: sig
    })
    return { stdout: out.stdout, stderr: out.stderr }
  }
  return detectFocusedConversation(
    {
      workspaceId: workspace.workspaceId,
      workspacePath: workspace.path,
      ...(workspace.coordinatorWorkspaceId ? { coordinatorWorkspaceId: workspace.coordinatorWorkspaceId } : {}),
      ...(workspace.coordinatorWorkspacePath ? { coordinatorWorkspacePath: workspace.coordinatorWorkspacePath } : {})
    },
    previewInvoke,
    signal,
    options
  )
}

function parseChatSend(stdout: string, stderr: string, target: string): ChatSendResult {
  for (const text of [stdout, stderr]) {
    try {
      const reply = JSON.parse(text)
      const result = reply?.result
      const receipt = result?.receipt
      const requestId = receipt?.requestId ?? result?.requestId ?? reply?.error?.details?.requestId ?? reply?.error?.data?.requestId ?? reply?.requestId
      const id = typeof requestId === 'string' && /^[a-zA-Z0-9._:-]+$/.test(requestId) ? requestId : undefined
      if (reply?.ok === true && result?.status === 'accepted' && id &&
          (receipt?.orcaSessionId === target || 'orca_session_id:' + receipt?.orcaSessionId === target)) {
        return { state: 'accepted', requestId: id, delivery: receipt.delivery }
      }
      if (result?.status === 'refused' || (reply?.ok === false &&
          ['incompatible_runtime', 'unknown_command', 'unsupported_command', 'method_not_found', 'invalid_params', 'permission_denied'].includes(reply?.error?.code))) {
        return { state: 'refused', requestId: id }
      }
      if (id) return { state: 'unknown', requestId: id }
    } catch { /* 另一个输出流可能包含回执。 */ }
  }
  if (/unknown command[^\n]*agent send|unrecognized command[^\n]*agent send/i.test(stderr)) return { state: 'refused' }
  return { state: 'unknown' }
}

async function sendNativeChat(invoke: Execute, cli: string, cwd: string, args: string[], target: string) {
  const attempts = []
  let result: ChatSendResult = { state: 'unknown' }
  for (let attempt = 0; attempt < 2; attempt++) {
    const command = attempt === 0 ? args : [...args, '--retry-request', result.requestId!]
    let stdout = '', stderr = '', error: string | undefined
    try { ({ stdout, stderr } = await invoke(cli, command, cwd)) }
    catch (err) {
      const failure = err as Error & { stdout?: string; stderr?: string }
      stdout = failure.stdout || ''
      stderr = failure.stderr || ''
      error = failure.message
    }
    attempts.push({ args: command, stdout, stderr, error })
    const parsed = parseChatSend(stdout, stderr, target)
    if (attempt === 1 && (parsed.state !== 'accepted' || parsed.requestId !== result.requestId)) break
    result = parsed
    if (result.state !== 'unknown' || !result.requestId) break
  }
  return { result, attempts }
}

// 解析终端投递回执，区分确认接收、明确拒绝与未知状态，支持携带请求号时幂等重放。
function parseTerminalSend(stdout: string, stderr: string, target: string, failureCode?: number | string): ChatSendResult {
  for (const text of [stdout, stderr]) {
    if (!text || !text.trim()) continue
    try {
      const reply = JSON.parse(text)
      const result = reply?.result
      const sendInfo = result?.send
      const requestId =
        sendInfo?.requestId ??
        result?.receipt?.requestId ??
        result?.requestId ??
        reply?.error?.details?.requestId ??
        reply?.error?.data?.requestId ??
        reply?.requestId
      const id = typeof requestId === 'string' && /^[a-zA-Z0-9._:-]+$/.test(requestId) ? requestId : undefined
      const returnedHandle = sendInfo?.terminal ?? result?.terminal?.handle ?? result?.handle
      if (typeof returnedHandle === 'string' && returnedHandle.trim() && returnedHandle.trim() !== target) {
        return { state: 'unknown', requestId: id }
      }
      if (reply?.ok === true && sendInfo?.accepted !== false && result?.status !== 'refused') {
        const delivery = sendInfo?.delivery ?? sendInfo?.state ?? result?.delivery
        return {
          state: 'accepted',
          requestId: id,
          ...(typeof delivery === 'string' ? { delivery } : {})
        }
      }
      if (
        sendInfo?.accepted === false ||
        result?.status === 'refused' ||
        (reply?.ok === false &&
          [
            'not_found',
            'terminal_not_found',
            'terminal_closed',
            'not_writable',
            'incompatible_runtime',
            'unknown_command',
            'unsupported_command',
            'method_not_found',
            'invalid_params',
            'invalid_argument',
            'permission_denied'
          ].includes(reply?.error?.code))
      ) {
        return { state: 'refused', requestId: id }
      }
      if (id) return { state: 'unknown', requestId: id }
    } catch { /* 另一个输出流可能包含有效 JSON 回执。 */ }
  }
  if (failureCode === 'ENOENT' || /unknown command[^\n]*terminal send|unrecognized command[^\n]*terminal send/i.test(stderr)) {
    return { state: 'refused' }
  }
  return { state: 'unknown' }
}

async function sendAgentTerminal(invoke: Execute, cli: string, cwd: string, args: string[], target: string) {
  const attempts = []
  let result: ChatSendResult = { state: 'unknown' }
  for (let attempt = 0; attempt < 2; attempt++) {
    const command = attempt === 0 ? args : [...args, '--retry-request', result.requestId!]
    let stdout = '', stderr = '', error: string | undefined, code: number | string | undefined
    try { ({ stdout, stderr } = await invoke(cli, command, cwd)) }
    catch (err) {
      const failure = err as Error & { code?: number | string; stdout?: string; stderr?: string }
      stdout = failure.stdout || ''
      stderr = failure.stderr || ''
      error = failure.message
      code = failure.code
    }
    attempts.push({ args: command, stdout, stderr, error })
    const parsed = parseTerminalSend(stdout, stderr, target, code)
    if (attempt === 1 && (parsed.state !== 'accepted' || parsed.requestId !== result.requestId)) break
    result = parsed
    if (result.state !== 'unknown' || !result.requestId) break
  }
  return { result, attempts }
}

async function dispatchOrchestratedRun(
  run: Run,
  config: CrConfig,
  catalog: CrCatalog,
  uiLocale: SupportedUiLocale,
  modeOption: 'auto' | 'orchestrated',
  invoke: Execute,
  isGitWorkspace: boolean,
  scope = '',
  handoffContext?: CrossReviewHandoffContext,
  signal?: AbortSignal,
  prevSpecOpts?: { previousReports?: string[]; previousRunId?: string; previousLedger?: CrFindingsLedger | null; sameScopeConfirmed?: boolean },
  cliProbe?: (agent: AgentId) => string | null,
  platform: NodeJS.Platform = process.platform
): Promise<{ handled: boolean }> {
  const bin = resolveOrcaCliBin()
  const rerunItems = run.launched.filter(x => x.carriedForward !== true)
  const focused = await detectFocusedConversation(run, invoke, signal, {
    allowHostProfileLookup: invoke === execute
  })
  if (signal?.aborted || readStopRequested(run.reportDir)) {
    for (const item of rerunItems) item.status = 'cancelled'
    return { handled: true }
  }
  const shouldOrchestrate =
    modeOption === 'orchestrated' ||
    focused.found ||
    focused.hasNativeChat ||
    Boolean(focused.hasBusyTerminal) ||
    run.launched.length >= 2
  if (!shouldOrchestrate) return { handled: false }

  const coordSpecPath = path.join(run.reportDir, 'coordinator-spec.md')
  const writeSpecsForStrategy = (
    strategy: CoordinatorStrategy,
    reusedExisting: boolean,
    coordAgent?: AgentId
  ): CrFixPlan => {
    // Always compute fixPlan over the FULL selected lineup (carried-forward + rerun),
    // never just the rerun subset, so multi-reviewer fix legality is preserved accurately.
    const frozenPlan = resolveFixPlan({
      policy: config.reviewPolicy,
      isGitWorkspace,
      isDesignProposal: isExplicitDesignProposalRun(run),
      dispatchMode: 'orchestrated',
      coordinatorStrategy: strategy,
      coordinatorAgent: coordAgent,
      reviewers: run.launched.map(x => slotKeyOf(x)),
      reviewMode: run.reviewMode,
      isBotHomeOnly: Boolean(run.isBotHomeOnly)
    })
    run.fixPlan = frozenPlan
    run.allowDirectFixAndReReview = frozenPlan.executor !== 'none'
    atomicWriteFile(
      coordSpecPath,
      buildCoordinatorSpecMarkdown(run, config, catalog, uiLocale, {
        reusedExisting,
        agent: coordAgent,
        fixPlan: frozenPlan,
        platform
      })
    )
    if (scope) {
      for (const item of rerunItems) {
        const sKey = slotKeyOf(item)
        atomicWriteFile(
          path.join(run.reportDir, 'spec-' + sKey + '.md'),
          buildReviewSpecMarkdown(sKey, run, scope, item.reportPath, uiLocale, handoffContext, {
            ...prevSpecOpts,
            readOnlyOverride: true,
            fixPlanOverride: frozenPlan,
            coordinatorReused: reusedExisting,
            platform
          })
        )
      }
    }
    return frozenPlan
  }

  const roundTag = run.round > 1 ? ` R${run.round}` : ''
  const safeProject = sanitizeInlineRepoValue(run.project, 80) || 'project'
  const safeBranch = sanitizeInlineRepoValue(run.branch, 80)
  const promptTitle = `[CR${roundTag}] ${safeProject}${safeBranch ? ' (' + safeBranch + ')' : ''}`
  const coordPrompt = `${promptTitle} — Read and execute the ReviewDock orchestration coordinator brief at ${coordSpecPath}`

  type ProcessFailure = Error & { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string }

  // Strategy 1a: Reuse the user's open, active native Chat via `orca agent send` (zero extra tabs!).
  if (focused.found && focused.surface === 'chat' && focused.handle) {
    writeSpecsForStrategy('focused-chat', true, focused.agent)
    const sendArgs = [
      'agent', 'send',
      '--environment', 'local',
      '--id', focused.handle,
      '--text', coordPrompt,
      '--json'
    ]
    const { result, attempts } = await sendNativeChat(invoke, bin, run.workspacePath, sendArgs, focused.handle)
    const evidence = path.join(run.reportDir, 'receipt-coordinator.json')
    fs.writeFileSync(evidence, JSON.stringify({ strategy: 'focused-chat', bin, cwd: run.workspacePath, ...attempts[0], attempts, result }), { flag: 'wx', mode: 0o600 })

    if (result.state !== 'refused') {
      const accepted = result.state === 'accepted'
      const queued = accepted && /^queued(?:$|[_-])/.test(result.delivery ?? '')
      run.dispatchMode = 'orchestrated'
      run.coordinator = {
        strategy: 'focused-chat',
        reusedExisting: true,
        agent: focused.agent,
        handle: focused.handle,
        launchSurface: 'chat',
        specPath: coordSpecPath,
        sendRequestId: result.requestId,
        sendDelivery: result.delivery,
        ...(accepted && !queued ? { deliveredAt: Date.now() } : {})
      }
      for (const item of rerunItems) {
        item.effective = launchSettings(slotKeyOf(item), config, catalog)
        item.effectiveVerified = false
        item.status = queued ? 'pending' : accepted ? 'accepted' : 'unknown'
        item.stage = queued ? 'queued' : accepted ? 'promptDelivered' : 'submitting'
        if (!accepted) item.error = 'Coordinator delivery is unconfirmed. Inspect the original request.'
        item.recovery = evidence
      }
      return { handled: true }
    }
    // 只有明确拒绝才允许改用其他调度方式。
    if (modeOption === 'auto' && run.launched.length === 1) {
      return { handled: false }
    }
  }

  // Strategy 1b: Reuse the user's currently focused running agent terminal (zero extra tabs!).
  if (focused.found && focused.surface === 'terminal' && focused.handle) {
    if (signal?.aborted || readStopRequested(run.reportDir)) {
      for (const item of rerunItems) item.status = 'cancelled'
      return { handled: true }
    }
    writeSpecsForStrategy('focused-terminal', true, focused.agent)
    const sendArgs = [
      'terminal', 'send',
      '--environment', 'local',
      '--terminal', focused.handle,
      '--text', coordPrompt,
      '--enter',
      '--wait-submit', '10',
      '--json'
    ]
    const { result, attempts } = await sendAgentTerminal(invoke, bin, run.workspacePath, sendArgs, focused.handle)
    const evidence = path.join(run.reportDir, 'receipt-coordinator.json')
    try {
      fs.writeFileSync(evidence, JSON.stringify({ strategy: 'focused-terminal', bin, cwd: run.workspacePath, ...attempts[0], attempts, result }), { flag: 'wx', mode: 0o600 })
    } catch { /* ignore */ }

    if (result.state !== 'refused') {
      const accepted = result.state === 'accepted'
      const queued = accepted && /^queued(?:$|[_-])/.test(result.delivery ?? '')
      run.dispatchMode = 'orchestrated'
      run.coordinator = {
        strategy: 'focused-terminal',
        reusedExisting: true,
        ...(focused.agent ? { agent: focused.agent } : {}),
        handle: focused.handle,
        launchSurface: 'terminal',
        specPath: coordSpecPath,
        ...(result.requestId ? { sendRequestId: result.requestId } : {}),
        ...(result.delivery ? { sendDelivery: result.delivery } : {}),
        ...(accepted && !queued ? { deliveredAt: Date.now() } : {})
      }
      for (const item of rerunItems) {
        item.effective = launchSettings(slotKeyOf(item), config, catalog)
        item.effectiveVerified = false
        item.status = queued ? 'pending' : accepted ? 'accepted' : 'unknown'
        item.stage = queued ? 'queued' : accepted ? 'promptDelivered' : 'submitting'
        if (!accepted) item.error = 'Coordinator terminal delivery is unconfirmed. Inspect the original terminal.'
        item.recovery = evidence
      }
      return { handled: true }
    }
    // 只有终端明确拒绝（如面板已关闭）才允许回退到新建会话或直接派发。
    if (modeOption === 'auto' && run.launched.length === 1) {
      return { handled: false }
    }
  }

  if (signal?.aborted || readStopRequested(run.reportDir)) {
    for (const item of rerunItems) item.status = 'cancelled'
    return { handled: true }
  }
  // Strategy 2: Fallback to launching ONE Orca coordinator session (honoring user's Chat/CLI setting) that fans out all reviewers via Orca Orchestration.
  // For partial retries, prefer picking the fallback coordinator from rerunItems so carried-forward slots
  // (e.g. a carried-forward Devin slot) do not trigger unnecessary launches or hook bindings.
  const coordCandidatePool = rerunItems.length > 0 ? rerunItems : run.launched
  let coordinatorItem = coordCandidatePool[0]
  let cliFallbackFromSlot: ReviewerSlotId | undefined
  if (cliProbe && run.launched.length >= 2 && !cliProbe(coordinatorItem.agent)) {
    const availableCandidate =
      coordCandidatePool.slice(1).find(item => Boolean(cliProbe(item.agent))) ??
      run.launched.find(item => item !== coordinatorItem && Boolean(cliProbe(item.agent)))
    if (availableCandidate) {
      cliFallbackFromSlot = slotKeyOf(coordinatorItem)
      coordinatorItem = availableCandidate
    }
  }
  const coordinatorSlot: ReviewerSlotId = slotKeyOf(coordinatorItem)
  const coordinatorAgent: AgentId = coordinatorItem.agent
  writeSpecsForStrategy('launched-session', false, coordinatorAgent)
  const coordSettings = launchSettings(coordinatorSlot, config, catalog)
  // L12: Always normalize --worktree selector via toWorktreeSelector across all Orca CLI calls.
  const launchArgs = ['agent', 'launch', '--environment', 'local', '--worktree', toWorktreeSelector(run.workspaceId), '--agent', coordinatorAgent]
  const coordCliArgs = resolveOrchestrationModelEffortArgs(coordinatorSlot, coordSettings.model, coordSettings.effort)
  if (coordCliArgs.model) launchArgs.push('--model', coordCliArgs.model)
  if (coordCliArgs.effort) launchArgs.push('--effort', coordCliArgs.effort)
  launchArgs.push('--prompt', coordPrompt, '--json')

  let stdout = '', stderr = '', failure: ProcessFailure | undefined
  try { ({ stdout, stderr } = await invoke(bin, launchArgs, run.workspacePath)) }
  catch (err) { failure = err as ProcessFailure; stdout = failure?.stdout || ''; stderr = failure?.stderr || '' }

  const evidenceName = fs.existsSync(path.join(run.reportDir, 'receipt-coordinator.json'))
    ? 'receipt-coordinator-fallback.json'
    : 'receipt-coordinator.json'
  const evidence = path.join(run.reportDir, evidenceName)
  try {
    fs.writeFileSync(
      evidence,
      JSON.stringify({
        strategy: 'launched-session',
        selectedCoordinatorSlot: coordinatorSlot,
        ...(cliFallbackFromSlot ? { cliFallbackFromSlot } : {}),
        bin,
        args: launchArgs,
        cwd: run.workspacePath,
        stdout,
        stderr,
        error: failure?.message
      }),
      { flag: 'wx', mode: 0o600 }
    )
  } catch { /* ignore */ }

  const receipt = parseLaunchReceipt(stdout || stderr)
  const nowMs = Date.now()
  const missingTerminalCli = Boolean(
    !failure &&
    receipt.status === 'accepted' &&
    receipt.launchSurface === 'terminal' &&
    cliProbe &&
    !cliProbe(coordinatorAgent)
  )
  run.dispatchMode = 'orchestrated'
  run.coordinator = {
    strategy: 'launched-session',
    reusedExisting: false,
    agent: coordinatorAgent,
    ...(receipt.launchRef ? { handle: receipt.launchRef } : {}),
    ...(receipt.launchSurface === 'chat' || receipt.launchSurface === 'terminal' ? { launchSurface: receipt.launchSurface } : {}),
    specPath: coordSpecPath,
    ...(receipt.status === 'accepted' && !missingTerminalCli ? { deliveredAt: nowMs } : {}),
    ...(missingTerminalCli
      ? { note: 'cli-missing' }
      : cliFallbackFromSlot
        ? { note: 'cli-fallback-coordinator' }
        : focused.hasNativeChat
          ? { note: 'native-chat-fallback' }
          : {})
  }

  if (missingTerminalCli) {
    const missingErr = reviewDocStrings(uiLocale).missingTerminalCliError(coordinatorAgent)
    for (const item of rerunItems) {
      item.effective = launchSettings(slotKeyOf(item), config, catalog)
      item.effectiveVerified = false
      item.status = 'failed'
      item.stage = 'cliExited'
      item.error = missingErr
      item.recovery = receipt.recovery || evidence
      if (receipt.operationId) item.operationId = receipt.operationId
    }
    return { handled: true }
  }

  if (failure) {
    const timedOut = failure.killed || failure.signal || failure.code === 'ETIMEDOUT' || failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    const knownFailure = failure.code === 'ENOENT' ||
      (!timedOut && /"code"\s*:\s*"(invalid_params|invalid_argument|incompatible_runtime|permission_denied)"/.test(stdout + stderr) && !receipt.operationId && !receipt.launchRef)
    const errText = (stderr || failure.message).slice(0, 1000)
    for (const item of rerunItems) {
      item.effective = launchSettings(slotKeyOf(item), config, catalog)
      item.effectiveVerified = false
      item.status = knownFailure ? 'failed' : 'unknown'
      item.stage = receipt.stage || 'submitting'
      item.error = errText
      item.recovery = receipt.recovery || evidence
      if (receipt.operationId) item.operationId = receipt.operationId
    }
    return { handled: true }
  }

  for (const item of rerunItems) {
    item.effective = launchSettings(slotKeyOf(item), config, catalog)
    item.effectiveVerified = false
    item.status = receipt.status ?? 'unknown'
    item.stage = receipt.status === 'accepted' ? 'promptDelivered' : (receipt.stage || 'submitting')
    if (receipt.operationId) item.operationId = receipt.operationId
    if (receipt.error && receipt.status !== 'accepted') item.error = receipt.error
    item.recovery = receipt.recovery || evidence
  }
  return { handled: true }
}

async function dispatch(
  item: AgentResult,
  run: Run,
  settings: LaunchSettings,
  invoke: Execute,
  uiLocale: SupportedUiLocale = 'en',
  cliProbe?: (agent: AgentId) => string | null
) {
  const slotKey = slotKeyOf(item)
  const spec = path.join(run.reportDir, 'spec-' + slotKey + '.md')
  const plan = resolveEffectiveFixPlan(run)
  const isSingleDirectFix = Boolean(plan.executor === 'reviewer' && plan.reason === 'single-reviewer-direct' && !run.fixedBy)
  // L12: Always normalize --worktree selector and never force `--surface terminal` via autoCloseCompletedSessions.
  const args = ['agent', 'launch', '--environment', 'local', '--worktree', toWorktreeSelector(run.workspaceId), '--agent', item.agent]
  const cliArgs = resolveOrchestrationModelEffortArgs(slotKey, settings.model, settings.effort)
  if (cliArgs.model) args.push('--model', cliArgs.model)
  if (cliArgs.effort) args.push('--effort', cliArgs.effort)
  const roundTag = run.round > 1 ? ` R${run.round}` : ''
  const safeProject = sanitizeInlineRepoValue(run.project, 80) || 'project'
  const safeBranch = sanitizeInlineRepoValue(run.branch, 80)
  const promptTitle = `[CR${roundTag}] ${safeProject}${safeBranch ? ' (' + safeBranch + ')' : ''}`
  const promptBody = run.reviewMode === 'architecture'
    ? `${promptTitle} — Read and execute the read-only architecture review spec file at ${spec}`
    : isSingleDirectFix
      ? `${promptTitle} — Read and execute the code review & direct-fix spec file at ${spec}`
      : run.fixedBy
        ? `${promptTitle} — Read and execute the independent cross-review spec file at ${spec}`
        : `${promptTitle} — Read and execute the read-only review spec file at ${spec}`
  args.push('--prompt', promptBody, '--json')
  const bin = resolveOrcaCliBin()
  type ProcessFailure = Error & { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string }
  let stdout = '', stderr = '', failure: ProcessFailure | undefined
  try { ({ stdout, stderr } = await invoke(bin, args, run.workspacePath)) }
  catch (err) { failure = err as ProcessFailure; stdout = failure?.stdout || ''; stderr = failure?.stderr || '' }
  const code = failure ? (typeof failure.code === 'number' ? failure.code : undefined) : 0
  const evidence = path.join(run.reportDir, 'receipt-' + slotKey + '.json')
  fs.writeFileSync(evidence, JSON.stringify({ bin, args, cwd: run.workspacePath, stdout, stderr, exitCode: code, error: failure?.message }), { flag: 'wx', mode: 0o600 })
  const receipt = parseLaunchReceipt(stdout || stderr)
  if (failure) {
    const timedOut = failure.killed || failure.signal || failure.code === 'ETIMEDOUT' || failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    const knownFailure = failure.code === 'ENOENT' ||
      !timedOut && /"code"\s*:\s*"(invalid_params|invalid_argument|incompatible_runtime|permission_denied)"/.test(stdout + stderr) && !receipt.operationId && !receipt.launchRef
    return { ...receipt, exitCode: code, status: knownFailure ? 'failed' : 'unknown', stage: receipt.stage,
      error: (stderr || failure.message).slice(0, 1000),
      recovery: receipt.recovery || evidence } as Partial<AgentResult>
  }
  if (receipt.status === 'accepted' && receipt.launchSurface === 'terminal' && cliProbe && !cliProbe(item.agent)) {
    return {
      ...receipt,
      exitCode: 0,
      status: 'failed',
      stage: 'cliExited',
      error: reviewDocStrings(uiLocale).missingTerminalCliError(item.agent),
      recovery: receipt.recovery || evidence
    } as Partial<AgentResult>
  }
  return { ...receipt, exitCode: 0 }
}

export type ActiveDevinSlotEntry = {
  slotId: ReviewerSlotId
  model?: string
  useClientDefault?: boolean
}

export type ActiveDevinLaunchSlots = {
  runId: string
  reportDir: string
  workspacePath?: string
  phase?: 'review' | 'lead' | 'planConfirm' | 'fix' | 'followUp'
  coordinatorStarting?: boolean
  coordinatorSlotId?: ReviewerSlotId
  coordinatorModel?: string
  coordinatorUseClientDefault?: boolean
  slots: ActiveDevinSlotEntry[]
}

export type ActiveCodexSlotEntry = {
  slotId: ReviewerSlotId
  model?: string
  effort?: string
  serviceTier?: string
}

export type ActiveCodexLaunchSlots = {
  runId: string
  reportDir: string
  workspacePath?: string
  phase?: 'review' | 'lead' | 'planConfirm' | 'fix' | 'followUp'
  coordinatorStarting?: boolean
  coordinatorSlotId?: ReviewerSlotId
  coordinatorModel?: string
  coordinatorEffort?: string
  coordinatorServiceTier?: string
  slots: ActiveCodexSlotEntry[]
}

/**
 * Pure read-only lookup for active Devin slots in the latest managed ReviewDock run
 * for `workspaceId` (covering Round 1 review, Strategy 2 coordinator startup,
 * `fixHandoff.phase === 'fixing'`, and Round 2+ orchestrated follow-up directories).
 * Retains client-default (`default`) Devin slots in order so fixed-model sibling copies
 * never bleed into a default primary slot.
 */
type FollowUpCandidateDir = {
  dir: string
  runId: string
  estTs?: number
}

/**
 * Resolve Round 2+ follow-up directories strictly bound to `run`'s lineage.
 * 1. Explicit pointers (`run.fixHandoff.nextRunId`, parent `coordinator-state.json` `nextRoundDir`) take strict precedence;
 *    when valid explicit targets exist, unrelated sibling directories in the same bucket are never scanned.
 * 2. Fallback bucket scan prioritizes child directories declaring `previousRunId === run.runId` and rejects any directory
 *    declaring a different `previousRunId` or an independent Round 1 run (`round === 1` without matching `previousRunId`).
 */
function canScanFollowUpForRun(run: Run): boolean {
  if (run.dispatchMode !== 'orchestrated' || run.convergenceHalted) return false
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
    const roundNum = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
    const maxRoundsNum = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : 1
    return roundNum < maxRoundsNum || Boolean(run.architectureCrossReview?.nextRunId)
  }
  const fixEnabled = run.fixPlan ? run.fixPlan.executor !== 'none' : Boolean(run.allowDirectFixAndReReview)
  if (!fixEnabled) return false
  const roundNum = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const maxRoundsNum = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : 3
  const hasRemainingRounds = roundNum < maxRoundsNum || Boolean(run.fixHandoff?.nextRunId)
  const fixPhase = run.fixHandoff?.phase
  const fixTransitionActive =
    hasRemainingRounds &&
    (fixPhase === 'fixing' || fixPhase === 'fixApplied' || fixPhase === 'reReviewTriggered')
  const allMetaReportsReady = run.launched.every(x => x.stage === 'reportReady')
  return Boolean(
    needsMoreCycles(run) ||
    !allMetaReportsReady ||
    Boolean(run.fixHandoff?.nextRunId) ||
    fixTransitionActive
  )
}

function collectLineageFollowUpCandidates(run: Run, now: number, maxAgeMs: number): FollowUpCandidateDir[] {
  const MAX_SPEC_HINT_BYTES = 32 * 1024
  const MAX_SPEC_HINT_FILES = 4

  const readDirMetaState = (subDir: string): Partial<Run> | null | 'stopped' => {
    try {
      const metaPath = path.join(subDir, 'run-meta.json')
      if (!fs.lstatSync(metaPath, { throwIfNoEntry: false })?.isFile()) return null
      const subMeta = readJson(metaPath) as Partial<Run> & { status?: unknown }
      if (subMeta?.stopRequestedAt || subMeta?.stalledAt || subMeta?.status === 'stopped') return 'stopped'
      return subMeta
    } catch {
      return null
    }
  }

  const readSpecLineageHints = (
    subDir: string,
    bucketDir: string,
    subId: string
  ): { round?: number; previousRunIds: string[] } => {
    const prevIds = new Set<string>()
    let round: number | undefined
    let names: string[] = []
    try {
      names = fs.readdirSync(subDir)
    } catch {
      return { previousRunIds: [] }
    }
    const specFiles = names
      .filter(n => n === 'coordinator-spec.md' || /^spec-[a-z0-9_-]+\.md$/i.test(n))
      .sort((a, b) => {
        const rank = (name: string) =>
          name === 'coordinator-spec.md' ? 0 : /^spec-devin(?:__|\.)/i.test(name) ? 1 : 2
        return rank(a) - rank(b) || a.localeCompare(b)
      })
      .slice(0, MAX_SPEC_HINT_FILES)

    for (const fileName of specFiles) {
      const fullPath = path.join(subDir, fileName)
      try {
        const st = fs.lstatSync(fullPath, { throwIfNoEntry: false })
        if (!st?.isFile() || st.size <= 0) continue
        const fd = fs.openSync(fullPath, 'r')
        let text = ''
        try {
          const buf = Buffer.alloc(Math.min(st.size, MAX_SPEC_HINT_BYTES))
          const readBytes = fs.readSync(fd, buf, 0, buf.length, 0)
          text = buf.toString('utf8', 0, readBytes)
        } finally {
          fs.closeSync(fd)
        }
        const parsed = parseSpecMetadata(text, bucketDir)
        if (round === undefined && typeof parsed.round === 'number' && Number.isSafeInteger(parsed.round)) {
          round = parsed.round
        }
        for (const pid of parsed.previousRunIds ?? []) {
          const trimmed = pid.trim()
          if (trimmed && trimmed !== subId) prevIds.add(trimmed)
        }
        const mdPrevRe = /^(?:[-*]\s+)?\*{0,2}(?:(?:Previous|Parent)\s+run(?:\s+ID)?|previousRunId)\*{0,2}\s*:\s*`?([a-zA-Z0-9._-]+)`?\s*$/gmi
        let pm: RegExpExecArray | null
        while ((pm = mdPrevRe.exec(text)) !== null) {
          const trimmed = pm[1]?.trim()
          if (trimmed && trimmed !== subId) prevIds.add(trimmed)
        }
      } catch {
        // Ignore unreadable spec files
      }
    }
    return { ...(round !== undefined ? { round } : {}), previousRunIds: Array.from(prevIds) }
  }

  const bucketDir = path.dirname(run.reportDir)
  const maxRoundsNum = Number.isSafeInteger(run.maxRounds) && run.maxRounds >= 1 ? run.maxRounds : 3
  const maxHops = Math.max(20, maxRoundsNum)

  // 1. Bounded multi-hop explicit lineage traversal (A1 -> A2 -> A3 ...)
  const lineageRunIds = new Set<string>([run.runId])
  const visitedDirs = new Set<string>([path.resolve(run.reportDir)])
  const explicitChain: FollowUpCandidateDir[] = []
  const explicitDirSet = new Set<string>()
  let hadExplicitTargetOnDisk = false

  let currentDir = run.reportDir
  let currentMeta: Partial<Run> | null = run
  let currentCoord = readCoordinatorState(run.reportDir)

  for (let hop = 0; hop < maxHops; hop++) {
    const rawPointers = [
      currentMeta?.fixHandoff?.nextRunId,
      currentMeta?.architectureCrossReview?.nextRunId,
      currentCoord?.nextRoundDir
    ]
    let advanced = false
    let hitStoppedTerminal = false
    for (const rawNext of rawPointers) {
      const resolved = resolveCoordinatorNextRoundDir(currentDir, rawNext)
      if (!resolved) continue
      const normResolvedDir = path.resolve(resolved.dir)
      if (visitedDirs.has(normResolvedDir)) continue
      hadExplicitTargetOnDisk = true
      visitedDirs.add(normResolvedDir)

      const subCoord = readCoordinatorState(resolved.dir)
      if (subCoord?.previousRunId && !lineageRunIds.has(subCoord.previousRunId)) {
        continue
      }
      const subMetaState = readDirMetaState(resolved.dir)
      if (readStopRequested(resolved.dir) || subMetaState === 'stopped') {
        hitStoppedTerminal = true
        break
      }
      lineageRunIds.add(resolved.runId)
      explicitChain.push({ dir: resolved.dir, runId: resolved.runId })
      explicitDirSet.add(normResolvedDir)
      currentDir = resolved.dir
      currentMeta = subMetaState
      currentCoord = subCoord
      advanced = true
      break
    }
    if (hitStoppedTerminal || !advanced) break
  }

  // 2. Scan recent bucket subdirectories and run a bounded oldest-to-newest fixed-point closure on previousRunId
  const recentSubs = selectRecentBucketEntries(bucketDir, resolveMaxBucketScanDirs())
  type InspectedBucketSub = {
    entry: { dir: string; runId: string; estTs?: number }
    normDir: string
    subCoord: ReturnType<typeof readCoordinatorState>
    subMetaState: Partial<Run> | null
    specHints: { round?: number; previousRunIds: string[] } | null
    declaredPrevIds: string[]
  }
  const inspectedSubs: InspectedBucketSub[] = []
  for (const entry of recentSubs) {
    const subId = entry.runId
    if (!subId || subId.startsWith('.') || subId === run.runId) continue
    const subDir = entry.dir
    if (readStopRequested(subDir)) continue
    const idTs = parseRunIdTimestamp(subId)
    if (idTs && (idTs + 1000 < (run.startedAt || 0) || now - idTs > maxAgeMs)) continue
    const subMetaState = readDirMetaState(subDir)
    if (subMetaState === 'stopped') continue
    const subCoord = readCoordinatorState(subDir)
    const specHints = !subCoord && !subMetaState ? readSpecLineageHints(subDir, bucketDir, subId) : null
    const declaredPrevIds = subCoord?.previousRunId
      ? [subCoord.previousRunId]
      : (specHints?.previousRunIds ?? [])
    inspectedSubs.push({
      entry,
      normDir: path.resolve(subDir),
      subCoord,
      subMetaState,
      specHints,
      declaredPrevIds
    })
  }

  // Fixed-point closure (oldest -> newest) so A1 -> A2 -> A3 is captured even without nextRoundDir pointers
  const oldestFirst = [...inspectedSubs].reverse()
  const maxClosurePasses = Math.min(oldestFirst.length + 1, maxHops)
  for (let pass = 0; pass < maxClosurePasses; pass++) {
    let added = false
    for (const sub of oldestFirst) {
      if (lineageRunIds.has(sub.entry.runId)) continue
      if (sub.declaredPrevIds.some(pid => lineageRunIds.has(pid))) {
        lineageRunIds.add(sub.entry.runId)
        added = true
      }
    }
    if (!added) break
  }

  // 3. Explicit chain (newest hop first) takes strict precedence; only append explicitly lineage-linked bucket children
  if (explicitChain.length > 0) {
    const orderedExplicit = [...explicitChain].reverse()
    const extraLinked: FollowUpCandidateDir[] = []
    for (const sub of inspectedSubs) {
      if (explicitDirSet.has(sub.normDir)) continue
      if (sub.declaredPrevIds.some(pid => lineageRunIds.has(pid))) {
        extraLinked.push({ dir: sub.entry.dir, runId: sub.entry.runId, estTs: sub.entry.estTs })
      }
    }
    return [...orderedExplicit, ...extraLinked]
  }

  // If the parent explicitly declared a nextRunId / nextRoundDir on disk and every target was stopped or mismatched,
  // do NOT fall back to arbitrary sibling runs in the same project bucket.
  if (hadExplicitTargetOnDisk) return []

  // 4. Fallback bucket scan with strict lineage & Round 1 exclusion (including spec-only directories)
  const linkedTier: FollowUpCandidateDir[] = []
  const unlinkedTier: FollowUpCandidateDir[] = []
  for (const sub of inspectedSubs) {
    const linkedToLineage = sub.declaredPrevIds.some(pid => lineageRunIds.has(pid))
    if (linkedToLineage) {
      linkedTier.push({ dir: sub.entry.dir, runId: sub.entry.runId, estTs: sub.entry.estTs })
      continue
    }
    // Reject directories pointing to a different lineage or explicitly declaring an independent Round 1 run
    if (sub.declaredPrevIds.length > 0) continue
    if (sub.subCoord && sub.subCoord.round === 1) continue
    if (sub.subMetaState) {
      if (sub.subMetaState.round === 1) continue
      if (sub.subMetaState.clientRequestId && sub.subMetaState.clientRequestId !== run.clientRequestId) continue
    }
    if (sub.specHints?.round === 1) continue
    unlinkedTier.push({ dir: sub.entry.dir, runId: sub.entry.runId, estTs: sub.entry.estTs })
  }
  return [...linkedTier, ...unlinkedTier]
}

export function getActiveDevinLaunchSlots(workspaceId: string | null | undefined): ActiveDevinLaunchSlots | null {
  if (!workspaceId) return null
  try {
    const pointersDir = path.join(rootDir(false), '.workspaces')
    const st = fs.lstatSync(pointersDir, { throwIfNoEntry: false })
    if (!st?.isDirectory()) return null
    const now = Date.now()
    const MAX_AGE_MS = resolveManagedRunMaxAgeMs()
    const fileReady = (p?: string): boolean => {
      if (!p) return false
      try {
        const info = fs.lstatSync(p)
        return info.isFile() && info.size > 0
      } catch {
        return false
      }
    }
    const buildSlotEntry = (slotId: ReviewerSlotId, rawModelRaw: string | undefined): ActiveDevinSlotEntry => {
      const rawModel = (rawModelRaw || '').trim()
      if (!rawModel || rawModel === 'default') {
        return { slotId, useClientDefault: true }
      }
      return { slotId, model: rawModel }
    }
    let best: { startedAt: number; data: ActiveDevinLaunchSlots } | null = null
    for (const file of fs.readdirSync(pointersDir)) {
      if (!file.endsWith('.json')) continue
      try {
        const ptr = readJson(path.join(pointersDir, file)) as { clientRequestId?: unknown }
        if (typeof ptr?.clientRequestId !== 'string') continue
        const run = getRunStatus(ptr.clientRequestId)
        if (!run) continue
        if (!matchesWorkspaceIdentity(run.workspaceId, workspaceId)) continue
        if (run.stopRequestedAt || run.stalledAt) continue
        const activeStartedAt = resolveActiveRunStartedAt(run)
        if (activeStartedAt && now - activeStartedAt > MAX_AGE_MS) continue
        let ownerDead = false
        if (!run.dispatchSettled) {
          const alive = isOwnerInstanceAlive({
            pid: run.ownerPid,
            instanceId: run.ownerInstanceId,
            ownerStartedAt: run.ownerStartedAt
          })
          const dispatchExpired = Boolean(activeStartedAt && now - activeStartedAt > resolveDispatchMaxAgeMs())
          ownerDead = !alive || dispatchExpired
        }

        const firstItem = run.launched.find(x => x.carriedForward !== true) ?? run.launched[0]
        const coordSlotId = firstItem?.agent === 'devin' && firstItem.carriedForward !== true ? slotKeyOf(firstItem) : undefined
        const coordRawModel = coordSlotId && firstItem
          ? (firstItem.effective?.model || firstItem.requested?.model || '').trim()
          : ''
        const coordinatorUseClientDefault = Boolean(coordSlotId && (!coordRawModel || coordRawModel === 'default'))
        const coordinatorModel = coordSlotId && !coordinatorUseClientDefault ? coordRawModel : undefined
        const activeRoundDirDevin = resolveActiveRoundArtifactDir(run, run.reportDir)
        const coordinatorStarting = Boolean(
          !ownerDead &&
          !run.dispatchSettled &&
          coordSlotId &&
          (run.launched.length >= 2 ||
            fileReady(path.join(run.reportDir, 'coordinator-spec.md')) ||
            fileReady(path.join(run.reportDir, `coordinator-continue-r${run.round}.md`)) ||
            fileReady(path.join(run.reportDir, `coordinator-continue-readonly-r${run.round}.md`))) &&
          (!run.coordinator || (!run.coordinator.reusedExisting && run.coordinator.agent === 'devin' && !run.coordinator.deliveredAt))
        )

        // 0.75 / 1.75. Active Fix-Plan Confirmation phase (`spec-plan-devin*.md` fallback or continuation launch).
        // Checked BEFORE Step 1 review so in-place `continueFixAndReReview` Step 1.0 uses its own isolated
        // `${run.runId}:plan:${run.round}:a${attempt}` cursor and never pollutes Round N+1 review cursors.
        const planCoordStateDevin = readCoordinatorState(run.reportDir)
        const planAttemptDevin = run.fixPlanConfirmation?.attempt ?? planCoordStateDevin?.fixPlanAttempt ?? 1
        const planConfirmActiveDevin = Boolean(
          isFixPlanConfirmationPendingOrActive(run, now) ||
          planCoordStateDevin?.phase === 'plan-confirming'
        )
        const planDevinSlots: ActiveDevinSlotEntry[] = []
        const seenPlanDevin = new Set<ReviewerSlotId>()
        const pushPlanDevinSlot = (sId: ReviewerSlotId) => {
          if (baseAgentOf(sId) !== 'devin' || seenPlanDevin.has(sId)) return
          seenPlanDevin.add(sId)
          const frozenItem = run.launched.find(x => slotKeyOf(x) === sId)
          planDevinSlots.push(
            frozenItem
              ? buildSlotEntry(sId, frozenItem.effective?.model || frozenItem.requested?.model)
              : { slotId: sId }
          )
        }
        if (planConfirmActiveDevin) {
          const confirmers =
            run.fixPlanConfirmation?.confirmers && run.fixPlanConfirmation.confirmers.length > 0
              ? run.fixPlanConfirmation.confirmers
              : resolveFixPlanConfirmers(run, run.findingsLedger)
          for (const sId of confirmers) {
            if (baseAgentOf(sId) !== 'devin') continue
            const apprState = run.fixPlanConfirmation?.approvals?.find(a => a.slotId === sId)
            if (apprState?.parsed === true && apprState.attempt === planAttemptDevin && apprState.decision === 'approved') {
              continue
            }
            pushPlanDevinSlot(sId)
          }
        }
        try {
          for (const fname of fs.readdirSync(activeRoundDirDevin)) {
            const pm = fname.match(/^spec-plan-(devin(?:__(?:[2-9]|[1-9]\d))?)\.md$/)
            if (pm && isValidReviewerSlotId(pm[1]) && fileReady(path.join(activeRoundDirDevin, fname))) {
              if (
                run.fixPlanConfirmation?.phase !== 'approved' &&
                run.fixPlanConfirmation?.phase !== 'rejected' &&
                run.fixPlanConfirmation?.phase !== 'stopped' &&
                run.fixPlanConfirmation?.phase !== 'skipped'
              ) {
                pushPlanDevinSlot(pm[1])
              }
            }
          }
        } catch { /* ignore */ }
        if (planDevinSlots.length > 0) {
          const ts = run.fixPlanConfirmation?.startedAt || planCoordStateDevin?.updatedAt || activeStartedAt || 0
          if (!best || ts >= best.startedAt) {
            best = {
              startedAt: ts,
              data: {
                runId: `${run.runId}:plan:${run.round}:a${planAttemptDevin}`,
                reportDir: activeRoundDirDevin,
                workspacePath: run.workspacePath,
                phase: 'planConfirm',
                slots: planDevinSlots
              }
            }
          }
          continue
        }

        // 1. Active review slots in the primary round (excluding carried-forward slots; preserving default-model slots in order).
        const reviewSlots: ActiveDevinSlotEntry[] = []
        for (const item of run.launched) {
          if (item.agent !== 'devin') continue
          if (item.carriedForward === true) continue
          if (item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled') continue
          if (ownerDead && (item.status === 'pending' || item.status === 'unknown')) continue
          if (fileReady(item.reportPath)) continue
          reviewSlots.push(buildSlotEntry(slotKeyOf(item), item.effective?.model || item.requested?.model))
        }
        if (reviewSlots.length > 0) {
          const ts = activeStartedAt || 0
          if (!best || ts >= best.startedAt) {
            best = {
              startedAt: ts,
              data: {
                runId: `${run.runId}:r${run.round}`,
                reportDir: run.reportDir,
                workspacePath: run.workspacePath,
                phase: 'review',
                ...(coordinatorStarting ? { coordinatorStarting: true } : {}),
                ...(coordSlotId ? { coordinatorSlotId: coordSlotId } : {}),
                ...(coordinatorModel ? { coordinatorModel } : {}),
                ...(coordinatorUseClientDefault ? { coordinatorUseClientDefault: true } : {}),
                slots: reviewSlots
              }
            }
          }
          continue
        }

        // 1.25. Intra-round Architecture r.2 peer cross-review phase (`spec-cross-devin*.md` fallback relaunch).
        if (isIntraRoundArchCrossReviewEnabled(run)) {
          const crossDevinSlots: ActiveDevinSlotEntry[] = []
          for (const item of run.launched) {
            if (item.agent !== 'devin') continue
            const sId = slotKeyOf(item)
            const crossPath = item.crossReviewReportPath || path.join(activeRoundDirDevin, `${sId}-cross-review.md`)
            if (fileReady(crossPath)) continue
            if (
              fileReady(path.join(activeRoundDirDevin, `spec-cross-${sId}.md`)) ||
              run.architectureCrossReview?.phase === 'crossReviewing' ||
              run.architectureCrossReview?.phase === 'awaitingCrossReview'
            ) {
              crossDevinSlots.push(buildSlotEntry(sId, item.effective?.model || item.requested?.model))
            }
          }
          if (crossDevinSlots.length > 0) {
            const ts = run.architectureCrossReview?.updatedAt || activeStartedAt || 0
            if (!best || ts >= best.startedAt) {
              best = {
                startedAt: ts,
                data: {
                  runId: `${run.runId}:cross`,
                  reportDir: run.reportDir,
                  workspacePath: run.workspacePath,
                  phase: 'review',
                  slots: crossDevinSlots
                }
              }
            }
            continue
          }
        }

        // 1.5. Active Lead Reviewer confirmation phase (relaunch fallback if Lead's live session exited).
        const leadCoordStateDevin = readCoordinatorState(run.reportDir)
        const leadSlotDevin =
          (run.leadReviewer && baseAgentOf(run.leadReviewer) === 'devin' ? run.leadReviewer : undefined) ??
          (leadCoordStateDevin?.leadReviewer && baseAgentOf(leadCoordStateDevin.leadReviewer) === 'devin'
            ? leadCoordStateDevin.leadReviewer
            : undefined)
        const leadReportDoneDevin =
          activeRoundDirDevin !== run.reportDir
            ? fileReady(path.join(activeRoundDirDevin, LEAD_CONFIRMATION_FILENAME))
            : (fileReady(path.join(run.reportDir, LEAD_CONFIRMATION_FILENAME)) ||
                fileReady(path.join(run.reportDir, `round-${run.round}`, LEAD_CONFIRMATION_FILENAME)))
        const isLeadConfirmingDevin = Boolean(
          leadSlotDevin &&
          !leadReportDoneDevin &&
          (leadCoordStateDevin?.phase === 'lead-confirming' ||
            run.leadConfirmation?.phase === 'confirming' ||
            fileReady(path.join(activeRoundDirDevin, `spec-lead-${leadSlotDevin}.md`)) ||
            fileReady(path.join(run.reportDir, `spec-lead-${leadSlotDevin}.md`)))
        )
        if (isLeadConfirmingDevin && leadSlotDevin) {
          const frozenLead = run.launched.find(x => slotKeyOf(x) === leadSlotDevin)
          const leadEntry = frozenLead
            ? buildSlotEntry(leadSlotDevin, frozenLead.effective?.model || frozenLead.requested?.model)
            : { slotId: leadSlotDevin }
          const ts = run.leadConfirmation?.startedAt || leadCoordStateDevin?.updatedAt || activeStartedAt || 0
          if (!best || ts >= best.startedAt) {
            best = {
              startedAt: ts,
              data: {
                runId: `${run.runId}:lead:${leadSlotDevin}`,
                reportDir: run.reportDir,
                workspacePath: run.workspacePath,
                phase: 'lead',
                slots: [leadEntry]
              }
            }
          }
          continue
        }

        // 2. Active fix phase (`fixHandoff.phase === 'fixing'`, `coordinator-state.json` `activeFixSlot`,
        //    `spec-fix-devin*.md` on disk, or pre-reconcile `proposerFixQueue`): resolve the exact fixing Devin slot model.
        const fixPlanForRun = resolveEffectiveFixPlan(run)
        const canHaveReviewerDevinFix =
          !run.convergenceHalted &&
          (run.fixHandoff?.phase === 'fixing' ||
            (fixPlanForRun.executor === 'reviewer' &&
              (!run.fixHandoff || run.fixHandoff.phase === 'fixing')))
        if (canHaveReviewerDevinFix) {
          const orderedFixSlotIds: ReviewerSlotId[] = []
          const pushFixSlot = (s: ReviewerSlotId | undefined) => {
            if (!s || baseAgentOf(s) !== 'devin') return
            if (fileReady(path.join(activeRoundDirDevin, `fix-summary-${s}.md`))) return
            if (!orderedFixSlotIds.includes(s)) orderedFixSlotIds.push(s)
          }
          // 2a. Explicit activeFixSlot from coordinator-state.json takes highest precedence.
          const fixCoordState = readCoordinatorState(run.reportDir)
          if (fixCoordState?.phase === 'fixing' && fixCoordState.activeFixSlot) {
            pushFixSlot(fixCoordState.activeFixSlot)
          }
          // 2b. On-disk `spec-fix-devin*.md` without a completed `fix-summary-devin*.md`.
          let dirNames: string[] = []
          try { dirNames = fs.readdirSync(activeRoundDirDevin) } catch { /* ignore */ }
          const specFixDevinSlots: ReviewerSlotId[] = []
          for (const fname of dirNames) {
            const fm = fname.match(/^spec-fix-(devin(?:__(?:[2-9]|[1-9]\d))?)\.md$/)
            if (fm && isValidReviewerSlotId(fm[1]) && fileReady(path.join(activeRoundDirDevin, fname))) {
              if (!fileReady(path.join(activeRoundDirDevin, `fix-summary-${fm[1]}.md`))) {
                specFixDevinSlots.push(fm[1])
              }
            }
          }
          const launchOrder = new Map<ReviewerSlotId, number>()
          run.launched.forEach((item, idx) => launchOrder.set(slotKeyOf(item), idx))
          specFixDevinSlots.sort((a, b) => (launchOrder.get(a) ?? 999) - (launchOrder.get(b) ?? 999) || a.localeCompare(b))
          for (const s of specFixDevinSlots) pushFixSlot(s)
          // 2c. Active or next-up Devin step in `fixHandoff.queue`.
          if (run.fixHandoff && run.fixHandoff.phase === 'fixing') {
            if (Array.isArray(run.fixHandoff.queue) && run.fixHandoff.queue.length > 0) {
              for (let idx = 0; idx < run.fixHandoff.queue.length; idx++) {
                const step = run.fixHandoff.queue[idx]
                if (step.agent !== 'devin' || fileReady(step.reportPath)) continue
                if (
                  step.phase === 'fixing' ||
                  (step.phase === 'queued' &&
                    run.fixHandoff.queue.slice(0, idx).every(prev =>
                      prev.phase === 'fixed' ||
                      prev.phase === 'skipped' ||
                      (prev.phase === 'fixing' && fileReady(prev.reportPath))
                    ))
                ) {
                  pushFixSlot(slotKeyOf(step))
                }
              }
            } else if (run.fixHandoff.fixer === 'devin' && !fileReady(run.fixHandoff.reportPath)) {
              pushFixSlot(run.fixHandoff.fixerSlotId ?? run.fixHandoff.fixer)
            }
          }
          // 2d. Pre-reconcile proposerFixQueue in findings-ledger.json (coordinator ran prepare-triage.mjs before first poll).
          if (orderedFixSlotIds.length === 0 && !run.fixHandoff && fixPlanForRun.executor === 'reviewer') {
            const diskLedger = run.findingsLedger ?? readFindingsLedger(run.reportDir)
            if (diskLedger?.proposerFixQueue && diskLedger.proposerFixQueue.length > 0) {
              const firstPending = diskLedger.proposerFixQueue.find(
                q => !fileReady(path.join(run.reportDir, `fix-summary-${q.slotId}.md`))
              )
              if (firstPending && firstPending.agent === 'devin') {
                pushFixSlot(firstPending.slotId)
              }
            }
          }
          if (orderedFixSlotIds.length > 0) {
            const primaryFixSlot = orderedFixSlotIds[0]
            // Include all frozen Devin slots from this run (with active slot first) so explicit
            // `spec-fix-<slotId>.md` matching resolves any Devin slot's frozen model deterministically.
            const fixEntries: ActiveDevinSlotEntry[] = orderedFixSlotIds.map(sId => {
              const frozenItem = run.launched.find(x => slotKeyOf(x) === sId)
              return frozenItem
                ? buildSlotEntry(sId, frozenItem.effective?.model || frozenItem.requested?.model)
                : { slotId: sId }
            })
            const ts = run.fixHandoff?.startedAt || fixCoordState?.updatedAt || activeStartedAt || 0
            if (!best || ts >= best.startedAt) {
              best = {
                startedAt: ts,
                data: {
                  runId: `${run.runId}:fix:${primaryFixSlot}`,
                  reportDir: run.reportDir,
                  workspacePath: run.workspacePath,
                  phase: 'fix',
                  slots: fixEntries
                }
              }
            }
            continue
          }
        }

        // 3. Orchestrated Round 2+ follow-up directory scan: preserve per-slot frozen Devin models across rounds.
        if (canScanFollowUpForRun(run)) {
          const candidates = collectLineageFollowUpCandidates(run, now, MAX_AGE_MS)
          const slotOrder = new Map<ReviewerSlotId, number>()
          run.launched.forEach((item, idx) => slotOrder.set(slotKeyOf(item), idx))
          for (const entry of candidates) {
            const subId = entry.runId
            const subDir = entry.dir
            const idTs = parseRunIdTimestamp(subId)
            let subEntries: string[] = []
            try { subEntries = fs.readdirSync(subDir) } catch { continue }
            const pendingSlotIds: ReviewerSlotId[] = []
            for (const subName of subEntries) {
              const sm = subName.match(/^spec-(devin(?:__(?:[2-9]|[1-9]\d))?)\.md$/)
              if (sm && isValidReviewerSlotId(sm[1])) {
                const sId = sm[1]
                if (fileReady(path.join(subDir, subName)) && !fileReady(path.join(subDir, `${sId}-review.md`))) {
                  pendingSlotIds.push(sId)
                }
                continue
              }
              const lm = subName.match(/^spec-lead-(devin(?:__(?:[2-9]|[1-9]\d))?)\.md$/)
              if (lm && isValidReviewerSlotId(lm[1])) {
                const sId = lm[1]
                if (fileReady(path.join(subDir, subName)) && !fileReady(path.join(subDir, LEAD_CONFIRMATION_FILENAME))) {
                  if (!pendingSlotIds.includes(sId)) pendingSlotIds.push(sId)
                }
                continue
              }
              const cm = subName.match(/^spec-cross-(devin(?:__(?:[2-9]|[1-9]\d))?)\.md$/)
              if (cm && isValidReviewerSlotId(cm[1])) {
                const sId = cm[1]
                if (fileReady(path.join(subDir, subName)) && !fileReady(path.join(subDir, `${sId}-cross-review.md`))) {
                  if (!pendingSlotIds.includes(sId)) pendingSlotIds.push(sId)
                }
                continue
              }
              const pm = subName.match(/^spec-plan-(devin(?:__(?:[2-9]|[1-9]\d))?)\.md$/)
              if (pm && isValidReviewerSlotId(pm[1])) {
                const sId = pm[1]
                if (fileReady(path.join(subDir, subName)) && !fileReady(path.join(subDir, resolveFixPlanApprovalFileName(sId)))) {
                  if (!pendingSlotIds.includes(sId)) pendingSlotIds.push(sId)
                }
              }
            }
            if (pendingSlotIds.length === 0) continue
            pendingSlotIds.sort((a, b) => {
              const oa = slotOrder.get(a)
              const ob = slotOrder.get(b)
              if (oa !== undefined && ob !== undefined) return oa - ob
              if (oa !== undefined) return -1
              if (ob !== undefined) return 1
              const pa = parseReviewerSlotId(a)?.instanceNumber ?? 999
              const pb = parseReviewerSlotId(b)?.instanceNumber ?? 999
              return pa - pb || a.localeCompare(b)
            })
            let subMetaLaunched: Run['launched'] | undefined
            try {
              const subMeta = readJson(path.join(subDir, 'run-meta.json')) as Partial<Run>
              if (Array.isArray(subMeta?.launched)) subMetaLaunched = subMeta.launched
            } catch { /* follow-up dir may not have run-meta.json */ }
            const followUpSlots: ActiveDevinSlotEntry[] = pendingSlotIds.map(sId => {
              const subItem = subMetaLaunched?.find(x => slotKeyOf(x) === sId)
              const baseItem = subItem ?? run.launched.find(x => slotKeyOf(x) === sId)
              if (baseItem) {
                return buildSlotEntry(sId, baseItem.effective?.model || baseItem.requested?.model)
              }
              return { slotId: sId }
            })
            const ts = idTs || entry.estTs || activeStartedAt || 0
            if (!best || ts >= best.startedAt) {
              best = {
                startedAt: ts,
                data: {
                  runId: `${run.runId}:followup:${subId}`,
                  reportDir: subDir,
                  workspacePath: run.workspacePath,
                  phase: 'followUp',
                  slots: followUpSlots
                }
              }
            }
            break
          }
        }
      } catch {
        // Ignore unreadable pointer entries
      }
    }
    return best?.data ?? null
  } catch {
    return null
  }
}

/**
 * Pure read-only lookup for active Codex slots in the latest managed ReviewDock run
 * for `workspaceId` (covering Round 1 review, Strategy 2 coordinator startup,
 * active reviewer self-fix steps, and Round 2+ orchestrated follow-up directories).
 * Preserves per-slot frozen `model`, `effort`, and validated `serviceTier` so
 * `agent.launch.before` can inject `-c service_tier=<tier>` only for active Fast Codex slots.
 */
export function getActiveCodexLaunchSlots(
  workspaceId: string | null | undefined,
  catalog?: CrCatalog
): ActiveCodexLaunchSlots | null {
  if (!workspaceId) return null
  try {
    const pointersDir = path.join(rootDir(false), '.workspaces')
    const st = fs.lstatSync(pointersDir, { throwIfNoEntry: false })
    if (!st?.isDirectory()) return null
    const now = Date.now()
    const MAX_AGE_MS = resolveManagedRunMaxAgeMs()
    const fileReady = (p?: string): boolean => {
      if (!p) return false
      try {
        const info = fs.lstatSync(p)
        return info.isFile() && info.size > 0
      } catch {
        return false
      }
    }
    const sanitizeTier = (raw: string | undefined): string | undefined => {
      const trimmed = typeof raw === 'string' ? raw.trim() : ''
      if (!trimmed || trimmed.toLowerCase() === 'default') return undefined
      return SAFE_SERVICE_TIER_RE.test(trimmed) ? trimmed : undefined
    }
    const buildSlotEntry = (slotId: ReviewerSlotId, item: AgentResult | undefined): ActiveCodexSlotEntry => {
      if (!item) return { slotId }
      const eff = item.effective
      const hasEffective = Boolean(eff && Object.keys(eff).length > 0)
      const model = (eff?.model || item.requested?.model || '').trim() || undefined
      const effort = (eff?.effort || item.requested?.effort || '').trim() || undefined
      let serviceTier: string | undefined
      if (hasEffective) {
        serviceTier = sanitizeTier(eff?.serviceTier)
      } else if (catalog) {
        serviceTier = sanitizeTier(resolveEffectiveServiceTier('codex', item.requested, catalog)?.serviceTier)
      }
      return {
        slotId,
        ...(model && model !== 'default' ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(serviceTier ? { serviceTier } : {})
      }
    }

    let best: { startedAt: number; data: ActiveCodexLaunchSlots } | null = null
    for (const file of fs.readdirSync(pointersDir)) {
      if (!file.endsWith('.json')) continue
      try {
        const ptr = readJson(path.join(pointersDir, file)) as { clientRequestId?: unknown }
        if (typeof ptr?.clientRequestId !== 'string') continue
        const run = getRunStatus(ptr.clientRequestId)
        if (!run) continue
        if (!matchesWorkspaceIdentity(run.workspaceId, workspaceId)) continue
        if (run.stopRequestedAt || run.stalledAt) continue
        const activeStartedAt = resolveActiveRunStartedAt(run)
        if (activeStartedAt && now - activeStartedAt > MAX_AGE_MS) continue
        let ownerDead = false
        if (!run.dispatchSettled) {
          const alive = isOwnerInstanceAlive({
            pid: run.ownerPid,
            instanceId: run.ownerInstanceId,
            ownerStartedAt: run.ownerStartedAt
          })
          const dispatchExpired = Boolean(activeStartedAt && now - activeStartedAt > resolveDispatchMaxAgeMs())
          ownerDead = !alive || dispatchExpired
        }

        const firstItem = run.launched.find(x => x.carriedForward !== true) ?? run.launched[0]
        const coordSlotId = firstItem?.agent === 'codex' && firstItem.carriedForward !== true ? slotKeyOf(firstItem) : undefined
        const coordEntry = coordSlotId ? buildSlotEntry(coordSlotId, firstItem) : undefined
        const activeRoundDirCodex = resolveActiveRoundArtifactDir(run, run.reportDir)
        const coordinatorStarting = Boolean(
          !ownerDead &&
          !run.dispatchSettled &&
          coordSlotId &&
          (run.launched.length >= 2 ||
            fileReady(path.join(run.reportDir, 'coordinator-spec.md')) ||
            fileReady(path.join(run.reportDir, `coordinator-continue-r${run.round}.md`)) ||
            fileReady(path.join(run.reportDir, `coordinator-continue-readonly-r${run.round}.md`))) &&
          (!run.coordinator || (!run.coordinator.reusedExisting && run.coordinator.agent === 'codex' && !run.coordinator.deliveredAt))
        )

        // 0.75 / 1.75. Active Fix-Plan Confirmation phase (`spec-plan-codex*.md` fallback or continuation launch).
        // Checked BEFORE Step 1 review so in-place `continueFixAndReReview` Step 1.0 uses its own isolated
        // `${run.runId}:plan:${run.round}:a${attempt}` cursor and never pollutes Round N+1 review cursors.
        const planCoordStateCodex = readCoordinatorState(run.reportDir)
        const planAttemptCodex = run.fixPlanConfirmation?.attempt ?? planCoordStateCodex?.fixPlanAttempt ?? 1
        const planConfirmActiveCodex = Boolean(
          isFixPlanConfirmationPendingOrActive(run, now) ||
          planCoordStateCodex?.phase === 'plan-confirming'
        )
        const planCodexSlots: ActiveCodexSlotEntry[] = []
        const seenPlanCodex = new Set<ReviewerSlotId>()
        const pushPlanCodexSlot = (sId: ReviewerSlotId) => {
          if (baseAgentOf(sId) !== 'codex' || seenPlanCodex.has(sId)) return
          seenPlanCodex.add(sId)
          planCodexSlots.push(buildSlotEntry(sId, run.launched.find(x => slotKeyOf(x) === sId)))
        }
        if (planConfirmActiveCodex) {
          const confirmers =
            run.fixPlanConfirmation?.confirmers && run.fixPlanConfirmation.confirmers.length > 0
              ? run.fixPlanConfirmation.confirmers
              : resolveFixPlanConfirmers(run, run.findingsLedger)
          for (const sId of confirmers) {
            if (baseAgentOf(sId) !== 'codex') continue
            const apprState = run.fixPlanConfirmation?.approvals?.find(a => a.slotId === sId)
            if (apprState?.parsed === true && apprState.attempt === planAttemptCodex && apprState.decision === 'approved') {
              continue
            }
            pushPlanCodexSlot(sId)
          }
        }
        try {
          for (const fname of fs.readdirSync(activeRoundDirCodex)) {
            const pm = fname.match(/^spec-plan-(codex(?:__(?:[2-9]|[1-9]\d))?)\.md$/)
            if (pm && isValidReviewerSlotId(pm[1]) && fileReady(path.join(activeRoundDirCodex, fname))) {
              if (
                run.fixPlanConfirmation?.phase !== 'approved' &&
                run.fixPlanConfirmation?.phase !== 'rejected' &&
                run.fixPlanConfirmation?.phase !== 'stopped' &&
                run.fixPlanConfirmation?.phase !== 'skipped'
              ) {
                pushPlanCodexSlot(pm[1])
              }
            }
          }
        } catch { /* ignore */ }
        if (planCodexSlots.length > 0) {
          const ts = run.fixPlanConfirmation?.startedAt || planCoordStateCodex?.updatedAt || activeStartedAt || 0
          if (!best || ts >= best.startedAt) {
            best = {
              startedAt: ts,
              data: {
                runId: `${run.runId}:plan:${run.round}:a${planAttemptCodex}`,
                reportDir: activeRoundDirCodex,
                workspacePath: run.workspacePath,
                phase: 'planConfirm',
                slots: planCodexSlots
              }
            }
          }
          continue
        }

        // 1. Active review slots in the primary round.
        const reviewSlots: ActiveCodexSlotEntry[] = []
        for (const item of run.launched) {
          if (item.agent !== 'codex') continue
          if (item.carriedForward === true) continue
          if (item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled') continue
          if (ownerDead && (item.status === 'pending' || item.status === 'unknown')) continue
          if (fileReady(item.reportPath)) continue
          reviewSlots.push(buildSlotEntry(slotKeyOf(item), item))
        }
        if (reviewSlots.length > 0) {
          const ts = activeStartedAt || 0
          if (!best || ts >= best.startedAt) {
            best = {
              startedAt: ts,
              data: {
                runId: `${run.runId}:r${run.round}`,
                reportDir: run.reportDir,
                workspacePath: run.workspacePath,
                phase: 'review',
                ...(coordinatorStarting ? { coordinatorStarting: true } : {}),
                ...(coordSlotId ? { coordinatorSlotId: coordSlotId } : {}),
                ...(coordEntry?.model ? { coordinatorModel: coordEntry.model } : {}),
                ...(coordEntry?.effort ? { coordinatorEffort: coordEntry.effort } : {}),
                ...(coordEntry?.serviceTier ? { coordinatorServiceTier: coordEntry.serviceTier } : {}),
                slots: reviewSlots
              }
            }
          }
          continue
        }

        // 1.25. Intra-round Architecture r.2 peer cross-review phase (`spec-cross-codex*.md` fallback relaunch).
        if (isIntraRoundArchCrossReviewEnabled(run)) {
          const crossCodexSlots: ActiveCodexSlotEntry[] = []
          for (const item of run.launched) {
            if (item.agent !== 'codex') continue
            const sId = slotKeyOf(item)
            const crossPath = item.crossReviewReportPath || path.join(activeRoundDirCodex, `${sId}-cross-review.md`)
            if (fileReady(crossPath)) continue
            if (
              fileReady(path.join(activeRoundDirCodex, `spec-cross-${sId}.md`)) ||
              run.architectureCrossReview?.phase === 'crossReviewing' ||
              run.architectureCrossReview?.phase === 'awaitingCrossReview'
            ) {
              crossCodexSlots.push(buildSlotEntry(sId, item))
            }
          }
          if (crossCodexSlots.length > 0) {
            const ts = run.architectureCrossReview?.updatedAt || activeStartedAt || 0
            if (!best || ts >= best.startedAt) {
              best = {
                startedAt: ts,
                data: {
                  runId: `${run.runId}:cross`,
                  reportDir: run.reportDir,
                  workspacePath: run.workspacePath,
                  phase: 'review',
                  slots: crossCodexSlots
                }
              }
            }
            continue
          }
        }

        // 1.5. Active Lead Reviewer confirmation phase (relaunch fallback if Lead's live session exited).
        const leadCoordStateCodex = readCoordinatorState(run.reportDir)
        const leadSlotCodex =
          (run.leadReviewer && baseAgentOf(run.leadReviewer) === 'codex' ? run.leadReviewer : undefined) ??
          (leadCoordStateCodex?.leadReviewer && baseAgentOf(leadCoordStateCodex.leadReviewer) === 'codex'
            ? leadCoordStateCodex.leadReviewer
            : undefined)
        const leadReportDoneCodex =
          activeRoundDirCodex !== run.reportDir
            ? fileReady(path.join(activeRoundDirCodex, LEAD_CONFIRMATION_FILENAME))
            : (fileReady(path.join(run.reportDir, LEAD_CONFIRMATION_FILENAME)) ||
                fileReady(path.join(run.reportDir, `round-${run.round}`, LEAD_CONFIRMATION_FILENAME)))
        const isLeadConfirmingCodex = Boolean(
          leadSlotCodex &&
          !leadReportDoneCodex &&
          (leadCoordStateCodex?.phase === 'lead-confirming' ||
            run.leadConfirmation?.phase === 'confirming' ||
            fileReady(path.join(activeRoundDirCodex, `spec-lead-${leadSlotCodex}.md`)) ||
            fileReady(path.join(run.reportDir, `spec-lead-${leadSlotCodex}.md`)))
        )
        if (isLeadConfirmingCodex && leadSlotCodex) {
          const leadEntry = buildSlotEntry(leadSlotCodex, run.launched.find(x => slotKeyOf(x) === leadSlotCodex))
          const ts = run.leadConfirmation?.startedAt || leadCoordStateCodex?.updatedAt || activeStartedAt || 0
          if (!best || ts >= best.startedAt) {
            best = {
              startedAt: ts,
              data: {
                runId: `${run.runId}:lead:${leadSlotCodex}`,
                reportDir: run.reportDir,
                workspacePath: run.workspacePath,
                phase: 'lead',
                slots: [leadEntry]
              }
            }
          }
          continue
        }

        // 2. Active fix phase (`fixHandoff`, `coordinator-state.json` `activeFixSlot`, `spec-fix-codex*.md`, `proposerFixQueue`).
        const fixPlanForRun = resolveEffectiveFixPlan(run)
        const canHaveReviewerCodexFix =
          !run.convergenceHalted &&
          (run.fixHandoff?.phase === 'fixing' ||
            (fixPlanForRun.executor === 'reviewer' &&
              (!run.fixHandoff || run.fixHandoff.phase === 'fixing')))
        if (canHaveReviewerCodexFix) {
          const orderedFixSlotIds: ReviewerSlotId[] = []
          const pushFixSlot = (s: ReviewerSlotId | undefined) => {
            if (!s || baseAgentOf(s) !== 'codex') return
            if (fileReady(path.join(activeRoundDirCodex, `fix-summary-${s}.md`))) return
            if (!orderedFixSlotIds.includes(s)) orderedFixSlotIds.push(s)
          }
          const fixCoordState = readCoordinatorState(run.reportDir)
          if (fixCoordState?.phase === 'fixing' && fixCoordState.activeFixSlot) {
            pushFixSlot(fixCoordState.activeFixSlot)
          }
          let dirNames: string[] = []
          try { dirNames = fs.readdirSync(activeRoundDirCodex) } catch { /* ignore */ }
          const specFixCodexSlots: ReviewerSlotId[] = []
          for (const fname of dirNames) {
            const fm = fname.match(/^spec-fix-(codex(?:__(?:[2-9]|[1-9]\d))?)\.md$/)
            if (fm && isValidReviewerSlotId(fm[1]) && fileReady(path.join(activeRoundDirCodex, fname))) {
              if (!fileReady(path.join(activeRoundDirCodex, `fix-summary-${fm[1]}.md`))) {
                specFixCodexSlots.push(fm[1])
              }
            }
          }
          const launchOrder = new Map<ReviewerSlotId, number>()
          run.launched.forEach((item, idx) => launchOrder.set(slotKeyOf(item), idx))
          specFixCodexSlots.sort((a, b) => (launchOrder.get(a) ?? 999) - (launchOrder.get(b) ?? 999) || a.localeCompare(b))
          for (const s of specFixCodexSlots) pushFixSlot(s)
          if (run.fixHandoff && run.fixHandoff.phase === 'fixing') {
            if (Array.isArray(run.fixHandoff.queue) && run.fixHandoff.queue.length > 0) {
              for (let idx = 0; idx < run.fixHandoff.queue.length; idx++) {
                const step = run.fixHandoff.queue[idx]
                if (step.agent !== 'codex' || fileReady(step.reportPath)) continue
                if (
                  step.phase === 'fixing' ||
                  (step.phase === 'queued' &&
                    run.fixHandoff.queue.slice(0, idx).every(prev =>
                      prev.phase === 'fixed' ||
                      prev.phase === 'skipped' ||
                      (prev.phase === 'fixing' && fileReady(prev.reportPath))
                    ))
                ) {
                  pushFixSlot(slotKeyOf(step))
                }
              }
            } else if (run.fixHandoff.fixer === 'codex' && !fileReady(run.fixHandoff.reportPath)) {
              pushFixSlot(run.fixHandoff.fixerSlotId ?? run.fixHandoff.fixer)
            }
          }
          if (orderedFixSlotIds.length === 0 && !run.fixHandoff && fixPlanForRun.executor === 'reviewer') {
            const diskLedger = run.findingsLedger ?? readFindingsLedger(run.reportDir)
            if (diskLedger?.proposerFixQueue && diskLedger.proposerFixQueue.length > 0) {
              const firstPending = diskLedger.proposerFixQueue.find(
                q => !fileReady(path.join(run.reportDir, `fix-summary-${q.slotId}.md`))
              )
              if (firstPending && firstPending.agent === 'codex') {
                pushFixSlot(firstPending.slotId)
              }
            }
          }
          if (orderedFixSlotIds.length > 0) {
            const primaryFixSlot = orderedFixSlotIds[0]
            const fixEntries: ActiveCodexSlotEntry[] = orderedFixSlotIds.map(sId =>
              buildSlotEntry(sId, run.launched.find(x => slotKeyOf(x) === sId))
            )
            const ts = run.fixHandoff?.startedAt || fixCoordState?.updatedAt || activeStartedAt || 0
            if (!best || ts >= best.startedAt) {
              best = {
                startedAt: ts,
                data: {
                  runId: `${run.runId}:fix:${primaryFixSlot}`,
                  reportDir: run.reportDir,
                  workspacePath: run.workspacePath,
                  phase: 'fix',
                  slots: fixEntries
                }
              }
            }
            continue
          }
        }

        // 3. Orchestrated Round 2+ follow-up directory scan: preserve per-slot frozen Codex settings across rounds.
        if (canScanFollowUpForRun(run)) {
          const candidates = collectLineageFollowUpCandidates(run, now, MAX_AGE_MS)
          const slotOrder = new Map<ReviewerSlotId, number>()
          run.launched.forEach((item, idx) => slotOrder.set(slotKeyOf(item), idx))
          for (const entry of candidates) {
            const subId = entry.runId
            const subDir = entry.dir
            const idTs = parseRunIdTimestamp(subId)
            let subEntries: string[] = []
            try { subEntries = fs.readdirSync(subDir) } catch { continue }
            const pendingSlotIds: ReviewerSlotId[] = []
            for (const subName of subEntries) {
              const sm = subName.match(/^spec-(codex(?:__(?:[2-9]|[1-9]\d))?)\.md$/)
              if (sm && isValidReviewerSlotId(sm[1])) {
                const sId = sm[1]
                if (fileReady(path.join(subDir, subName)) && !fileReady(path.join(subDir, `${sId}-review.md`))) {
                  pendingSlotIds.push(sId)
                }
                continue
              }
              const lm = subName.match(/^spec-lead-(codex(?:__(?:[2-9]|[1-9]\d))?)\.md$/)
              if (lm && isValidReviewerSlotId(lm[1])) {
                const sId = lm[1]
                if (fileReady(path.join(subDir, subName)) && !fileReady(path.join(subDir, LEAD_CONFIRMATION_FILENAME))) {
                  if (!pendingSlotIds.includes(sId)) pendingSlotIds.push(sId)
                }
                continue
              }
              const cm = subName.match(/^spec-cross-(codex(?:__(?:[2-9]|[1-9]\d))?)\.md$/)
              if (cm && isValidReviewerSlotId(cm[1])) {
                const sId = cm[1]
                if (fileReady(path.join(subDir, subName)) && !fileReady(path.join(subDir, `${sId}-cross-review.md`))) {
                  if (!pendingSlotIds.includes(sId)) pendingSlotIds.push(sId)
                }
                continue
              }
              const pm = subName.match(/^spec-plan-(codex(?:__(?:[2-9]|[1-9]\d))?)\.md$/)
              if (pm && isValidReviewerSlotId(pm[1])) {
                const sId = pm[1]
                if (fileReady(path.join(subDir, subName)) && !fileReady(path.join(subDir, resolveFixPlanApprovalFileName(sId)))) {
                  if (!pendingSlotIds.includes(sId)) pendingSlotIds.push(sId)
                }
              }
            }
            if (pendingSlotIds.length === 0) continue
            pendingSlotIds.sort((a, b) => {
              const oa = slotOrder.get(a)
              const ob = slotOrder.get(b)
              if (oa !== undefined && ob !== undefined) return oa - ob
              if (oa !== undefined) return -1
              if (ob !== undefined) return 1
              const pa = parseReviewerSlotId(a)?.instanceNumber ?? 999
              const pb = parseReviewerSlotId(b)?.instanceNumber ?? 999
              return pa - pb || a.localeCompare(b)
            })
            let subMetaLaunched: Run['launched'] | undefined
            try {
              const subMeta = readJson(path.join(subDir, 'run-meta.json')) as Partial<Run>
              if (Array.isArray(subMeta?.launched)) subMetaLaunched = subMeta.launched
            } catch { /* follow-up dir may not have run-meta.json */ }
            const followUpSlots: ActiveCodexSlotEntry[] = pendingSlotIds.map(sId => {
              const subItem = subMetaLaunched?.find(x => slotKeyOf(x) === sId)
              const baseItem = subItem ?? run.launched.find(x => slotKeyOf(x) === sId)
              return buildSlotEntry(sId, baseItem)
            })
            const ts = idTs || entry.estTs || activeStartedAt || 0
            if (!best || ts >= best.startedAt) {
              best = {
                startedAt: ts,
                data: {
                  runId: `${run.runId}:followup:${subId}`,
                  reportDir: subDir,
                  workspacePath: run.workspacePath,
                  phase: 'followUp',
                  slots: followUpSlots
                }
              }
            }
            break
          }
        }
      } catch {
        // Ignore unreadable pointer entries
      }
    }
    return best?.data ?? null
  } catch {
    return null
  }
}

/**
 * Pure read-only check used inside the `agent.launch.before` hook to scope `DEVIN_MODEL` injection.
 * Uses pure read-only `getRunStatus` (zero locks, zero file writes, zero git calls).
 */
export function hasActiveReviewForAgent(workspaceId: string | null | undefined, agent: AgentId): boolean {
  if (!workspaceId) return false
  try {
    const pointersDir = path.join(rootDir(false), '.workspaces')
    const st = fs.lstatSync(pointersDir, { throwIfNoEntry: false })
    if (!st?.isDirectory()) return false
    const now = Date.now()
    const MAX_AGE_MS = resolveManagedRunMaxAgeMs()
    const fileReady = (p?: string): boolean => {
      if (!p) return false
      try {
        const info = fs.lstatSync(p)
        return info.isFile() && info.size > 0
      } catch {
        return false
      }
    }
    for (const file of fs.readdirSync(pointersDir)) {
      if (!file.endsWith('.json')) continue
      try {
        const ptr = readJson(path.join(pointersDir, file)) as { clientRequestId?: unknown }
        if (typeof ptr?.clientRequestId !== 'string') continue
        const run = getRunStatus(ptr.clientRequestId)
        if (!run) continue
        if (!matchesWorkspaceIdentity(run.workspaceId, workspaceId)) continue
        if (run.stopRequestedAt || run.stalledAt) continue
        const activeStartedAt = resolveActiveRunStartedAt(run)
        if (activeStartedAt && now - activeStartedAt > MAX_AGE_MS) continue
        // L8: Verify owner identity (pid + instanceId + startTime) and dispatch timeout instead of bare kill(pid, 0).
        let ownerDead = false
        if (!run.dispatchSettled) {
          const alive = isOwnerInstanceAlive({
            pid: run.ownerPid,
            instanceId: run.ownerInstanceId,
            ownerStartedAt: run.ownerStartedAt
          })
          const dispatchExpired = Boolean(activeStartedAt && now - activeStartedAt > resolveDispatchMaxAgeMs())
          ownerDead = !alive || dispatchExpired
        }
        const itemActive = run.launched.some(
          item =>
            item.agent === agent &&
            item.carriedForward !== true &&
            item.stage !== 'reportReady' &&
            item.status !== 'failed' &&
            item.status !== 'cancelled' &&
            !(ownerDead && (item.status === 'pending' || item.status === 'unknown')) &&
            !fileReady(item.reportPath)
        )
        const activeRoundDirAny = resolveActiveRoundArtifactDir(run, run.reportDir)
        const fixerActive = (() => {
          if (run.fixHandoff && run.fixHandoff.phase === 'fixing') {
            if (run.fixHandoff.fixer === agent && !fileReady(run.fixHandoff.reportPath)) return true
            if (Array.isArray(run.fixHandoff.queue)) {
              for (let idx = 0; idx < run.fixHandoff.queue.length; idx++) {
                const step = run.fixHandoff.queue[idx]
                if (step.agent !== agent) continue
                if (!fileReady(step.reportPath)) {
                  if (step.phase === 'fixing') return true
                  if (
                    step.phase === 'queued' &&
                    run.fixHandoff.queue.slice(0, idx).every(prev =>
                      prev.phase === 'fixed' ||
                      prev.phase === 'skipped' ||
                      (prev.phase === 'fixing' && fileReady(prev.reportPath))
                    )
                  ) {
                    return true
                  }
                }
              }
            }
          }
          if (!run.convergenceHalted && resolveEffectiveFixPlan(run).executor === 'reviewer') {
            const cState = readCoordinatorState(run.reportDir)
            if (
              cState?.phase === 'fixing' &&
              cState.activeFixSlot &&
              baseAgentOf(cState.activeFixSlot) === agent &&
              !fileReady(path.join(activeRoundDirAny, `fix-summary-${cState.activeFixSlot}.md`))
            ) {
              return true
            }
            try {
              for (const fname of fs.readdirSync(activeRoundDirAny)) {
                const fm = fname.match(/^spec-fix-([a-z0-9_-]+)\.md$/)
                if (!fm || !isValidReviewerSlotId(fm[1]) || baseAgentOf(fm[1]) !== agent) continue
                if (
                  fileReady(path.join(activeRoundDirAny, fname)) &&
                  !fileReady(path.join(activeRoundDirAny, `fix-summary-${fm[1]}.md`))
                ) {
                  return true
                }
              }
            } catch { /* ignore */ }
          }
          return false
        })()
        const crossReviewActive = Boolean(
          isIntraRoundArchCrossReviewEnabled(run) &&
          run.launched.some((item) => {
            if (item.agent !== agent) return false
            const sId = slotKeyOf(item)
            const crossPath = item.crossReviewReportPath || path.join(activeRoundDirAny, `${sId}-cross-review.md`)
            if (fileReady(crossPath)) return false
            return Boolean(
              fileReady(path.join(activeRoundDirAny, `spec-cross-${sId}.md`)) ||
              run.architectureCrossReview?.phase === 'crossReviewing' ||
              run.architectureCrossReview?.phase === 'awaitingCrossReview'
            )
          })
        )
        const leadActive = (() => {
          const cState = readCoordinatorState(run.reportDir)
          const leadSlot = run.leadReviewer ?? cState?.leadReviewer
          if (!leadSlot || baseAgentOf(leadSlot) !== agent) return false
          const leadDone =
            activeRoundDirAny !== run.reportDir
              ? fileReady(path.join(activeRoundDirAny, LEAD_CONFIRMATION_FILENAME))
              : (fileReady(path.join(run.reportDir, LEAD_CONFIRMATION_FILENAME)) ||
                  fileReady(path.join(run.reportDir, `round-${run.round}`, LEAD_CONFIRMATION_FILENAME)))
          if (leadDone) return false
          return Boolean(
            cState?.phase === 'lead-confirming' ||
            run.leadConfirmation?.phase === 'confirming' ||
            fileReady(path.join(activeRoundDirAny, `spec-lead-${leadSlot}.md`)) ||
            fileReady(path.join(run.reportDir, `spec-lead-${leadSlot}.md`))
          )
        })()
        const followUpActive = (() => {
          if (!canScanFollowUpForRun(run)) return false
          const candidates = collectLineageFollowUpCandidates(run, now, MAX_AGE_MS)
          for (const entry of candidates) {
            const subDir = entry.dir
            let subEntries: string[] = []
            try { subEntries = fs.readdirSync(subDir) } catch { continue }
            for (const subName of subEntries) {
              const sm = subName.match(/^spec-([a-z0-9_-]+)\.md$/)
              if (sm && isValidReviewerSlotId(sm[1]) && baseAgentOf(sm[1]) === agent) {
                const subSpec = path.join(subDir, subName)
                if (fileReady(subSpec) && !fileReady(path.join(subDir, `${sm[1]}-review.md`))) return true
              }
              const lm = subName.match(/^spec-lead-([a-z0-9_-]+)\.md$/)
              if (lm && isValidReviewerSlotId(lm[1]) && baseAgentOf(lm[1]) === agent) {
                const subSpec = path.join(subDir, subName)
                if (fileReady(subSpec) && !fileReady(path.join(subDir, LEAD_CONFIRMATION_FILENAME))) return true
              }
              const cm = subName.match(/^spec-cross-([a-z0-9_-]+)\.md$/)
              if (cm && isValidReviewerSlotId(cm[1]) && baseAgentOf(cm[1]) === agent) {
                const subSpec = path.join(subDir, subName)
                if (fileReady(subSpec) && !fileReady(path.join(subDir, `${cm[1]}-cross-review.md`))) return true
              }
            }
          }
          return false
        })()
        const coordStarting = Boolean(
          run.coordinator &&
          !run.coordinator.reusedExisting &&
          run.coordinator.agent === agent &&
          !run.coordinator.deliveredAt
        )
        if (itemActive || crossReviewActive || leadActive || fixerActive || followUpActive || coordStarting) return true
      } catch {
        // Skip unreadable or stale pointer entries
      }
    }
  } catch {
    // Reports dir may not exist yet
  }
  return false
}

function assertRemoteReviewersInstalled(
  selected: ReviewerSlotId[],
  catalog: CrCatalog,
  environmentName: string
): void {
  const installed = catalog.installedAgents
  if (!installed) return
  const missing: AgentId[] = []
  for (const slotId of selected) {
    const base = baseAgentOf(slotId)
    if (installed[base] === false && !missing.includes(base)) {
      missing.push(base)
    }
  }
  if (missing.length > 0) {
    throw Error(
      `REMOTE_AGENTS_UNAVAILABLE: Agent(s) ${missing.join(', ')} are not installed on paired remote host "${environmentName}".`
    )
  }
}

function pickRemoteCoordinatorSlot(
  selected: ReviewerSlotId[],
  config: CrConfig,
  catalog: CrCatalog
): ReviewerSlotId {
  const installed = catalog.installedAgents
  const isAvailable = (slot: ReviewerSlotId): boolean =>
    !installed || installed[baseAgentOf(slot)] !== false
  const def = config.defaultAgent
  if (def && selected.includes(def) && isAvailable(def)) return def
  const firstAvail = selected.find(isAvailable)
  if (firstAvail) return firstAvail
  return selected[0]
}

function parseOrchestrationRunCreateOutput(raw: string): { runId?: string; error?: string } {
  const text = raw.trim()
  if (!text) return {}
  try {
    const parsed = JSON.parse(text) as {
      ok?: boolean
      runId?: unknown
      id?: unknown
      error?: string | { message?: string; code?: string }
      result?: { runId?: unknown; id?: unknown; run?: { id?: unknown } }
    }
    if (parsed?.ok === false) {
      const msg = typeof parsed.error === 'string'
        ? parsed.error
        : parsed.error?.message || parsed.error?.code || 'run-create failed'
      return { error: msg }
    }
    const candidates = [parsed?.result?.runId, parsed?.result?.id, parsed?.result?.run?.id, parsed?.runId, parsed?.id]
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim() && /^[a-zA-Z0-9._:-]+$/.test(c.trim())) {
        return { runId: c.trim() }
      }
    }
  } catch { /* fallback below */ }
  const m = text.match(/\brun_[a-zA-Z0-9._-]+\b/)
  return m ? { runId: m[0] } : {}
}

function parseRemoteWorkerStartOutput(raw: string): {
  dispatchId?: string
  taskId?: string
  runId?: string
  launchRef?: string
  error?: string
} {
  const text = raw.trim()
  if (!text) return {}
  try {
    const parsed = JSON.parse(text) as {
      ok?: boolean
      dispatchId?: unknown
      dispatch_id?: unknown
      taskId?: unknown
      task_id?: unknown
      runId?: unknown
      run_id?: unknown
      handle?: unknown
      error?: string | { message?: string; code?: string }
      result?: {
        dispatchId?: unknown
        dispatch_id?: unknown
        taskId?: unknown
        task_id?: unknown
        runId?: unknown
        run_id?: unknown
        handle?: unknown
        terminal?: unknown
        orcaSessionId?: unknown
      }
    }
    if (parsed?.ok === false) {
      const msg = typeof parsed.error === 'string'
        ? parsed.error
        : parsed.error?.message || parsed.error?.code || 'worker-start failed'
      return { error: msg }
    }
    const r = parsed?.result ?? parsed
    const pickStr = (...vals: unknown[]): string | undefined => {
      for (const v of vals) {
        if (typeof v === 'string' && v.trim()) return v.trim()
      }
      return undefined
    }
    const rawDispatch = pickStr(r?.dispatchId, r?.dispatch_id, parsed?.dispatchId, parsed?.dispatch_id)
    const dispatchId = rawDispatch ? rawDispatch.replace(/^dispatch:/, '') : undefined
    const taskId = pickStr(r?.taskId, r?.task_id, parsed?.taskId, parsed?.task_id)
    const runId = pickStr(r?.runId, r?.run_id, parsed?.runId, parsed?.run_id)
    const launchRef = pickStr(
      (r as { orcaSessionId?: unknown })?.orcaSessionId,
      (r as { handle?: unknown })?.handle,
      (r as { terminal?: unknown })?.terminal,
      parsed?.handle
    )
    return { dispatchId, taskId, runId, launchRef }
  } catch { /* fallback below */ }
  const receipt = parseLaunchReceipt(text)
  const dm = text.match(/\b(?:dispatch:)?(ctx_[a-zA-Z0-9._-]+)\b/)
  const tm = text.match(/\b(task_[a-zA-Z0-9._-]+)\b/)
  const rm = text.match(/\b(run_[a-zA-Z0-9._-]+)\b/)
  return {
    ...(dm?.[1] ? { dispatchId: dm[1] } : {}),
    ...(tm?.[1] ? { taskId: tm[1] } : {}),
    ...(rm?.[1] ? { runId: rm[1] } : {}),
    ...(receipt.launchRef ? { launchRef: receipt.launchRef } : {}),
    ...(receipt.error ? { error: receipt.error } : {})
  }
}

export function summarizeLedgerForRemoteContinuation(ledger: CrFindingsLedger | null | undefined): string | undefined {
  if (!ledger || !Array.isArray(ledger.entries) || ledger.entries.length === 0) return undefined
  const lines = ledger.entries.slice(0, 25).map((e) => {
    const loc = e.file ? `${e.file}${e.line ? `:${e.line}` : ''}` : 'general'
    const tags: string[] = [
      e.severity,
      `validity=${e.validity}`,
      `disposition=${e.disposition}`,
      `verification=${e.verification}`
    ]
    if (e.validityActor === 'user' || e.dispositionActor === 'user') {
      const userParts: string[] = []
      if (e.validityActor === 'user') userParts.push(`validity:${e.validity}`)
      if (e.dispositionActor === 'user') userParts.push(`disposition:${e.disposition}`)
      tags.push(`user:${userParts.join(',')}`)
    }
    if (typeof e.leadDecision === 'string' && e.leadDecision.trim()) {
      tags.push(`lead:${e.leadDecision.trim()}`)
    }
    return `- ${e.issueId} (${tags.join(', ')}) ${loc}: ${e.title}`
  })
  return lines.join('\n')
}

async function dispatchRemoteFederatedCoordinator(options: {
  run: Run
  config: CrConfig
  catalog: CrCatalog
  uiLocale: SupportedUiLocale
  invoke: Execute
  reportDir: string
  specFilename: string
  receiptFilename: string
  continuation?: {
    previousRunId: string
    previousRound: number
    remoteReportDir?: string
    ownerNote?: string
    fixAndReReview?: boolean
    previousLedgerSummary?: string
  }
}): Promise<{
  coordinator: NonNullable<Run['coordinator']>
  coordinatorDispatchId?: string
  orchestrationRunId?: string
  dispatchStatus: AgentResult['status']
  dispatchStage: AgentResult['stage']
  dispatchError?: string
  receiptPath: string
}> {
  const { run, config, catalog, uiLocale, invoke, reportDir, specFilename, receiptFilename, continuation } = options
  const target = run.targetRuntime
  if (!target || target.kind !== 'paired-remote') {
    throw Error('Remote federated dispatch requires a paired-remote targetRuntime')
  }
  const bin = resolveOrcaCliBin()
  const selected = run.launched.map(x => slotKeyOf(x))
  const coordSlot = pickRemoteCoordinatorSlot(selected, config, catalog)
  const coordAgent = baseAgentOf(coordSlot)
  const coordSettings = launchSettings(coordSlot, config, catalog)
  const coordCliArgs = resolveOrchestrationModelEffortArgs(coordSlot, coordSettings.model, coordSettings.effort)

  const specPath = path.join(reportDir, specFilename)
  const receiptPath = path.join(reportDir, receiptFilename)
  const remoteDesignDocPaths = (run.designDocs ?? []).map(d => d.relPath || d.inputPath).filter(Boolean)
  atomicWriteFile(
    specPath,
    buildRemoteFederatedCoordinatorSpecMarkdown(run, config, catalog, uiLocale, {
      targetPlatform: target.hostPlatform,
      ...(remoteDesignDocPaths.length > 0 ? { remoteDesignDocPaths } : {}),
      ...(continuation ? { continuation } : {})
    })
  )

  // Step 1: Create a local federated orchestration Run so inbox/task-list/worker-stop track the remote coordinator cleanly.
  // ALWAYS pass local reportDir as cwd (NEVER the remote workspacePath!).
  let orchestrationRunId: string | undefined
  let runCreateStdout = ''
  let runCreateStderr = ''
  let runCreateError: string | undefined
  const safeProj = sanitizeInlineRepoValue(run.project, 60) || 'project'
  const objective = `[ReviewDock Remote R${run.round}/${run.maxRounds}] ${safeProj} on ${target.environmentName}`
  try {
    const res = await invoke(
      bin,
      ['orchestration', 'run-create', '--environment', 'local', '--objective', objective, '--json'],
      reportDir
    )
    runCreateStdout = res.stdout
    runCreateStderr = res.stderr
    const parsed = parseOrchestrationRunCreateOutput(res.stdout || res.stderr)
    orchestrationRunId = parsed.runId
    if (parsed.error) runCreateError = parsed.error
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string }
    runCreateStdout = e.stdout || ''
    runCreateStderr = e.stderr || ''
    runCreateError = (e.stderr || e.message || String(err)).slice(0, 500)
  }

  if (orchestrationRunId) {
    atomicWriteFile(path.join(reportDir, 'orchestration-run.json'), JSON.stringify({ runId: orchestrationRunId }))
  }

  // Step 2: Launch the remote coordinator via official Orca federation (`--on <environmentId>` + `--spec-file <localPath>`).
  const remoteSelector = run.remoteWorkspaceSelector || toWorktreeSelector(run.workspaceId)
  const taskTitle = `[CR Remote R${run.round}/${run.maxRounds}] ${safeProj}`
  const startArgs: string[] = [
    'orchestration', 'worker-start',
    '--environment', 'local',
    ...(orchestrationRunId ? ['--run', orchestrationRunId] : []),
    '--on', target.environmentId,
    '--worktree', remoteSelector,
    '--agent', coordAgent
  ]
  if (coordCliArgs.model) startArgs.push('--model', coordCliArgs.model)
  if (coordCliArgs.effort) startArgs.push('--effort', coordCliArgs.effort)
  startArgs.push('--spec-file', specPath, '--task-title', taskTitle, '--json')

  type ProcessFailure = Error & { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string }
  let stdout = ''
  let stderr = ''
  let failure: ProcessFailure | undefined
  try {
    ;({ stdout, stderr } = await invoke(bin, startArgs, reportDir))
  } catch (err) {
    failure = err as ProcessFailure
    stdout = failure?.stdout || ''
    stderr = failure?.stderr || ''
  }

  const parsedStart = parseRemoteWorkerStartOutput(stdout || stderr)
  const resolvedRunId = parsedStart.runId || orchestrationRunId
  const coordinatorDispatchId = parsedStart.dispatchId
  if (resolvedRunId && resolvedRunId !== orchestrationRunId) {
    atomicWriteFile(path.join(reportDir, 'orchestration-run.json'), JSON.stringify({ runId: resolvedRunId }))
  }

  atomicWriteFile(
    receiptPath,
    JSON.stringify({
      strategy: 'remote-federated',
      environmentId: target.environmentId,
      environmentName: target.environmentName,
      hostPlatform: target.hostPlatform,
      selectedCoordinatorSlot: coordSlot,
      bin,
      runCreate: { orchestrationRunId, stdout: runCreateStdout, stderr: runCreateStderr, error: runCreateError },
      args: startArgs,
      cwd: reportDir,
      stdout,
      stderr,
      parsed: parsedStart,
      error: failure?.message
    })
  )

  let dispatchStatus: AgentResult['status']
  let dispatchStage: AgentResult['stage']
  let dispatchError: string | undefined

  if (failure || parsedStart.error) {
    dispatchStatus = 'failed'
    dispatchStage = 'submitting'
    dispatchError = (parsedStart.error || stderr || failure?.message || 'Failed to launch remote federated coordinator').slice(0, 1000)
  } else if (coordinatorDispatchId || parsedStart.taskId || parsedStart.launchRef) {
    dispatchStatus = 'accepted'
    dispatchStage = 'promptDelivered'
  } else {
    dispatchStatus = 'unknown'
    dispatchStage = 'submitting'
    dispatchError = 'Remote federated coordinator launch did not return a dispatch identifier.'
  }

  const coordinator: NonNullable<Run['coordinator']> = {
    strategy: 'launched-session',
    reusedExisting: false,
    agent: coordAgent,
    ...(parsedStart.launchRef
      ? { handle: parsedStart.launchRef }
      : coordinatorDispatchId
        ? { handle: `dispatch:${coordinatorDispatchId}` }
        : {}),
    ...(resolvedRunId ? { orchestrationRunId: resolvedRunId } : {}),
    specPath,
    ...(dispatchStatus === 'accepted' ? { deliveredAt: Date.now() } : {})
  }

  return {
    coordinator,
    ...(coordinatorDispatchId ? { coordinatorDispatchId } : {}),
    ...(resolvedRunId ? { orchestrationRunId: resolvedRunId } : {}),
    dispatchStatus,
    dispatchStage,
    ...(dispatchError ? { dispatchError } : {}),
    receiptPath
  }
}

export function runMultiAgentReview(options: StartOptions): Run {
  const { workspace: w, clientRequestId, signal, handoffContext } = options
  const uiLocale: SupportedUiLocale = options.uiLocale ?? 'en'
  const config = structuredClone(options.config)
  const existing = getRunStatus(clientRequestId)
  if (existing) return existing
  const isBotHomeOnly = Boolean(w.isBotHomeOnly)
  const isPairedRemote = isPairedRemoteHostId(w.hostId)
  let resolvedWorkspacePath: string
  let targetRuntime: CrTargetRuntime | undefined
  if (isPairedRemote) {
    const envId = w.environmentId || extractEnvironmentIdFromHostId(w.hostId)
    if (!envId) throw Error('Project validation failed: invalid paired remote environment')
    const hostPlatform = w.hostPlatform ?? w.targetRuntime?.hostPlatform ?? 'unknown'
    const normRemote = normalizeRemoteWorkspacePath(w.path, hostPlatform)
    if (!normRemote.ok) throw Error('Project validation failed: ' + normRemote.reason)
    resolvedWorkspacePath = normRemote.normalized
    targetRuntime = w.targetRuntime?.kind === 'paired-remote'
      ? w.targetRuntime
      : createPairedRemoteTargetRuntime({
          environmentId: envId,
          environmentName: w.environmentName || envId,
          hostPlatform,
          ...(typeof w.remoteReviewDockInstalled === 'boolean'
            ? { remoteReviewDockInstalled: w.remoteReviewDockInstalled }
            : {})
        })
  } else {
    const valid = validateProjectReviewPath(w.path, [], { allowBotWorkspace: isBotHomeOnly })
    if (!valid.ok || w.hostId !== 'local') throw Error('Project validation failed: ' + (valid.ok ? 'unsupported host' : valid.reason))
    resolvedWorkspacePath = valid.resolved
  }
  const expected = options.selection?.reviewers ?? config.reviewers
  const authorizedSubstitutes = options.selection?.authorizedSubstitutes ?? []
  if (!Array.isArray(expected)) throw Error('Invalid reviewer lineup')
  if (expected.length === 0) throw Error('Select at least 1 reviewer before starting a review')
  if (expected.some(id => !isValidReviewerSlotId(id) || !isKnownSlotInConfig(config, id)) ||
      new Set(expected).size !== expected.length) throw Error('Invalid reviewer lineup')
  const replacements = new Map<ReviewerSlotId, ReviewerSlotId>()
  for (const sub of authorizedSubstitutes) {
    if (!expected.includes(sub.expected) || !isValidReviewerSlotId(sub.actual) || !isKnownSlotInConfig(config, sub.actual) || typeof sub.authorization !== 'string' ||
        !sub.authorization.trim() || sub.actual === sub.expected || replacements.has(sub.expected)) throw Error('Substitutes require explicit agents and user authorization')
    replacements.set(sub.expected, sub.actual)
  }
  const selected = expected.map(slot => replacements.get(slot) ?? slot)
  if (new Set(selected).size !== selected.length) throw Error('Substitutes cannot duplicate another selected reviewer')
  if (isPairedRemote && targetRuntime?.kind === 'paired-remote') {
    assertRemoteReviewersInstalled(selected, options.catalog, targetRuntime.environmentName)
  }
  const name = segment(w.project)
  const hash = workspaceKey(w).slice(0, 16)
  const projectKey = sanitizeProjectKey(w.project, hash)
  const reviewMode: ReviewMode = isReviewMode(options.mode)
    ? options.mode
    : normalizeReviewMode(config.reviewMode)
  const isArchitecture = reviewMode === 'architecture'
  const isReadOnlyLocked = isBotHomeOnly
  const scopeMode: ReviewScopeMode = isReviewScopeMode(options.scope)
    ? options.scope
    : isReviewScopeMode(config.reviewPolicy.reviewScope)
      ? config.reviewPolicy.reviewScope
      : DEFAULT_REVIEW_SCOPE
  const resolvedScope =
    options.resolvedScope ??
    (isPairedRemote && targetRuntime?.kind === 'paired-remote'
      ? {
          preview: {
            requestedMode: scopeMode,
            reviewMode,
            effectiveMode: isBotHomeOnly
              ? ('non-git' as const)
              : scopeMode === 'conversation'
                ? ('conversation' as const)
                : ('remote' as const),
            isGit: !isBotHomeOnly,
            uncommittedCount: 0,
            summary: isBotHomeOnly
              ? `Remote Bot Home (${targetRuntime.environmentName}) — strictly read-only`
              : `Remote host (${targetRuntime.environmentName}) — git scope resolved on remote host at launch`,
            scopeToken: buildRemoteScopeToken(targetRuntime.hostId, scopeMode, reviewMode),
            isRemoteUnprobed: true,
            targetRuntime,
            remoteCapabilities: computeRemoteCapabilities(targetRuntime)
          },
          promptText: isBotHomeOnly
            ? `Remote Bot Home (${targetRuntime.environmentName}) — strictly read-only conversation review.`
            : `Remote host (${targetRuntime.environmentName}) — resolve ${scopeMode} scope natively on remote host.`
        }
      : resolveGitScope(resolvedWorkspacePath, handoffContext ? 'uncommitted' : scopeMode, w.workspaceId, reviewMode, { isBotHomeOnly }))
  if (!isPairedRemote && !handoffContext && !isArchitecture && !isBotHomeOnly && scopeMode === 'last-commit' && resolvedScope.preview.effectiveMode === 'empty') {
    throw Error('There is no commit to review.')
  }
  const scope = resolvedScope.promptText
  const nowDate = options.now || new Date()
  const nowMs = nowDate.getTime()
  let previousRun = latestWorkspaceRun(w, config.reviewPolicy.maxRounds)
  if (previousRun && !previousRun.clientRequestId.startsWith('external-') && isRunActive(previousRun)) {
    previousRun = reconcileRunStatus(previousRun.clientRequestId) ?? previousRun
  }
  const sourceRun = options.sourceRun !== undefined ? options.sourceRun : previousRun
  const baseMaxRounds = resolveEffectiveMaxRounds({
    reviewMode,
    isBotHomeOnly,
    configuredMaxRounds: config.reviewPolicy.maxRounds,
    reviewerCount: selected.length
  })
  const sourceHasManualExtension = Boolean(
    !options.resetRound &&
    sourceRun &&
    !isReadOnlyLocked &&
    ((Array.isArray(sourceRun.manualExtensions) && sourceRun.manualExtensions.length > 0) ||
      (typeof sourceRun.manualContinueRound === 'number' && sourceRun.manualContinueRound >= 1))
  )
  const sourceRetryableIncomplete = Boolean(
    sourceHasManualExtension &&
    sourceRun &&
    !isRunActive(sourceRun) &&
    (() => {
      const g = evaluateGate(sourceRun)
      return g.verdict === 'INCOMPLETE' || g.verdict === 'STOPPED'
    })()
  )
  const maxRounds = sourceRetryableIncomplete && sourceRun
    ? Math.max(baseMaxRounds, sourceRun.maxRounds)
    : baseMaxRounds
  const round = isBotHomeOnly
    ? 1
    : handoffContext?.nextRound !== undefined
      ? Math.min(maxRounds, Math.max(1, Math.trunc(handoffContext.nextRound)))
      : resolveNextRound(sourceRun, w, nowMs, options.resetRound, {
          scopeToken: resolvedScope.preview.scopeToken,
          headSha: resolvedScope.headSha,
          baselineDigest: resolvedScope.baselineDigest,
          reviewScope: scopeMode,
          reviewMode,
          isBotHomeOnly,
          maxRounds
        })
  const retryPlan = !handoffContext && authorizedSubstitutes.length === 0
    ? planRetryCarryForward({
        sourceRun,
        selectedSlots: selected,
        config,
        catalog: options.catalog,
        workspace: {
          workspaceId: w.workspaceId,
          path: resolvedWorkspacePath,
          branch: w.branch,
          isBotHomeOnly,
          ...(w.coordinatorWorkspaceId ? { coordinatorWorkspaceId: w.coordinatorWorkspaceId } : {})
        },
        reviewMode,
        reviewScope: scopeMode,
        targetRound: round,
        scopeToken: resolvedScope.preview.scopeToken,
        headSha: resolvedScope.headSha,
        baselineDigest: resolvedScope.baselineDigest,
        retryScope: options.retryScope,
        resetRound: options.resetRound,
        nowMs
      })
    : null
  const isRetryOfPrevious = Boolean(
    sourceRun &&
    retryPlan &&
    (retryPlan.eligible ||
      retryPlan.fallbackReason === 'forced-all' ||
      retryPlan.fallbackReason === 'baseline-changed' ||
      retryPlan.fallbackReason === 'no-eligible-reports')
  )
  const root = rootDir(true)
  const index = safeDir(root, '.requests', true)
  const pointers = safeDir(root, '.workspaces', true)
  const bucket = safeDir(root, projectKey, true)

  // Reconstruct R2+ convergence context when retrying a convergence-locked round so rerun reviewers
  // receive the exact same prior-round reports, fix summaries, tracked issueIds, and O12 disputes.
  let effectiveHandoffContext: CrossReviewHandoffContext | undefined = handoffContext
  const inheritedPrevRunId = !isReadOnlyLocked && retryPlan?.inheritConvergenceContext
    ? retryPlan.inheritedPreviousRunId
    : undefined
  let inheritedPrevReports: string[] = []
  if (
    !effectiveHandoffContext &&
    !isReadOnlyLocked &&
    inheritedPrevRunId &&
    path.basename(inheritedPrevRunId) === inheritedPrevRunId
  ) {
    const prevDir = path.join(bucket, inheritedPrevRunId)
    try {
      const names = fs.readdirSync(prevDir).sort()
      const prevBySlot: Partial<Record<ReviewerSlotId, string>> = {}
      const fixBySlot: Partial<Record<ReviewerSlotId, string>> = {}
      for (const fname of names) {
        const rm = fname.match(/^([a-z0-9_-]+)-review\.md$/i)
        if (rm && isValidReviewerSlotId(rm[1])) {
          const full = path.join(prevDir, fname)
          if (fs.lstatSync(full, { throwIfNoEntry: false })?.isFile()) {
            inheritedPrevReports.push(full)
            prevBySlot[rm[1]] = full
          }
          continue
        }
        const fm = fname.match(/^fix-summary-([a-z0-9_-]+)\.md$/i)
        if (fm && isValidReviewerSlotId(fm[1])) {
          const full = path.join(prevDir, fname)
          if (fs.lstatSync(full, { throwIfNoEntry: false })?.isFile()) {
            fixBySlot[fm[1]] = full
          }
        }
      }
      if (retryPlan?.inheritedFixedBy) {
        const primaryFixPath =
          fixBySlot[retryPlan.inheritedFixedBy] ??
          Object.values(fixBySlot)[0] ??
          path.join(prevDir, `fix-summary-${retryPlan.inheritedFixedBy}.md`)
        if (fs.lstatSync(primaryFixPath, { throwIfNoEntry: false })?.isFile()) {
          effectiveHandoffContext = {
            fixedBy: retryPlan.inheritedFixedBy,
            ...(retryPlan.inheritedFixedByAgents ? { fixedByAgents: retryPlan.inheritedFixedByAgents } : {}),
            previousRunId: inheritedPrevRunId,
            previousReports: inheritedPrevReports,
            ...(Object.keys(prevBySlot).length > 0 ? { previousReportsByAgent: prevBySlot } : {}),
            fixReportPath: primaryFixPath,
            ...(Object.keys(fixBySlot).length > 0 ? { fixReportsByAgent: fixBySlot } : {}),
            originReviewers: retryPlan.inheritedOriginReviewers ?? [...selected],
            nextRound: round,
            ...(retryPlan.inheritedResolvedScopeSummary
              ? { baselineScopeSummary: retryPlan.inheritedResolvedScopeSummary }
              : {})
          }
        }
      }
    } catch {
      // Fall back cleanly if ancestor directory is unreadable.
    }
  }

  const sameScopePrevReports =
    !isReadOnlyLocked &&
    !effectiveHandoffContext &&
    round >= 2 &&
    previousRun &&
    previousRun.reportsComplete &&
    previousRun.failed.length === 0 &&
    !previousRun.stopRequestedAt &&
    (previousRun.reviewMode ?? 'code') === reviewMode &&
    (!previousRun.reviewScope || previousRun.reviewScope === scopeMode) &&
    (!previousRun.scopeToken || previousRun.scopeToken === resolvedScope.preview.scopeToken)
      ? previousRun.launched.filter(x => x.stage === 'reportReady').map(x => x.reportPath)
      : []
  const prevSpecOpts =
    sameScopePrevReports.length > 0
      ? {
          sameScopeConfirmed: true,
          previousReports: sameScopePrevReports,
          previousRunId: previousRun!.runId
        }
      : !effectiveHandoffContext && retryPlan?.inheritConvergenceContext && inheritedPrevRunId
        ? {
            sameScopeConfirmed: true,
            previousReports: inheritedPrevReports,
            previousRunId: inheritedPrevRunId
          }
        : undefined
  const stamp = nowDate.toISOString().replace(/[-:.]/g, '')
  let runId: string, dir: string
  for (;;) {
    runId = stamp + '-' + segment((options.uuid || randomUUID)())
    dir = path.join(bucket, runId)
    try { fs.mkdirSync(dir, { recursive: false, mode: 0o700 }); break }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
  }
  safeDir(bucket, runId, false)

  // Snapshot attached design docs (or carry forward from sourceRun on partial retry) into dir/design-inputs/.
  let snappedDesignDocs: CrDesignDocRef[] = []
  if (!isBotHomeOnly) {
    if (isPairedRemote) {
      const rawPaths =
        Array.isArray(options.designDocs) && options.designDocs.length > 0
          ? options.designDocs
          : (retryPlan?.eligible && Array.isArray(sourceRun?.designDocs)
              ? sourceRun.designDocs.map(d => d.relPath || d.inputPath)
              : [])
      for (const rawDoc of rawPaths) {
        const lex = validateRemoteRelativePath(rawDoc)
        if (!lex.ok) throw Error(`Invalid remote design document (${rawDoc}): ${lex.error}`)
        snappedDesignDocs.push({
          inputPath: rawDoc.trim(),
          resolvedPath: lex.relPath,
          relPath: lex.relPath,
          name: lex.relPath.split('/').pop() || lex.relPath,
          isExternal: false,
          bytes: 0,
          lineCount: 0,
          mtimeMs: nowMs
        })
      }
    } else if (Array.isArray(options.designDocs) && options.designDocs.length > 0) {
      snappedDesignDocs = snapshotDesignDocsIntoRun(resolvedWorkspacePath, dir, options.designDocs, {
        platform: options.platform
      })
    } else if (retryPlan?.eligible && Array.isArray(sourceRun?.designDocs) && sourceRun.designDocs.length > 0) {
      snappedDesignDocs = refreshInRepoDesignDocSnapshots(resolvedWorkspacePath, dir, sourceRun.designDocs, {
        platform: options.platform
      })
    }
  }

  // Copy proposal-brief.md from sourceRun when carrying forward (e.g. architecture or bot-chat mode)
  // so rerun reviewers audit the exact same distilled proposal brief without mutating sourceRun.
  const initialProposalSnapshots: CrProposalSnapshot[] = []
  if (retryPlan?.eligible && sourceRun?.reportDir) {
    try {
      const srcBrief = resolveRegularFileInsideDir(
        sourceRun.reportDir,
        path.join(sourceRun.reportDir, 'proposal-brief.md')
      )
      if (srcBrief && srcBrief.size > 0) {
        const destBrief = path.join(dir, 'proposal-brief.md')
        fs.copyFileSync(srcBrief.path, destBrief)
        if (!isBotHomeOnly) {
          const v0 = ensureInitialProposalSnapshot(dir, destBrief, initialProposalSnapshots)
          if (v0) initialProposalSnapshots.push(v0)
        }
      }
    } catch {
      // Non-fatal if proposal-brief.md is absent or unreadable.
    }
  }

  const multiSlotLabelInputs: Array<{
    slotId: ReviewerSlotId
    baseLabel: string
    choice?: LaunchSettings
  }> = []
  for (const slotId of selected) {
    const baseAgent = baseAgentOf(slotId)
    const sameBaseCount = selected.filter(s => baseAgentOf(s) === baseAgent).length
    if (sameBaseCount <= 1) continue
    const choice = resolveEffectiveSlotChoice(slotId, config, options.catalog)
    const customLabel = isExtraSlotId(slotId) ? config.extraSlots?.[slotId]?.label : undefined
    const canSpecifyModel = launchCapabilities[baseAgent].model
    const labelChoice = canSpecifyModel ? choice : undefined
    multiSlotLabelInputs.push({
      slotId,
      baseLabel: formatSlotDisplayLabel(slotId, labelChoice, options.catalog, selected, customLabel),
      choice: labelChoice
    })
  }
  const disambiguatedLabels = disambiguateSlotDisplayLabels(multiSlotLabelInputs, options.catalog)

  const carriedMetaBySlot = new Map(
    (retryPlan?.eligible ? retryPlan.carriedForwardMeta : []).map(m => [m.slotId, m] as const)
  )
  const sourceItemBySlot = new Map(
    (sourceRun?.launched ?? []).map(item => [slotKeyOf(item), item] as const)
  )

  const frozenLeadReviewer = normalizeLeadReviewer(
    config.leadReviewer ?? (retryPlan?.eligible ? sourceRun?.leadReviewer : undefined),
    selected
  )
  const launched: AgentResult[] = selected.map(slotId => {
    const baseAgent = baseAgentOf(slotId)
    const choice = resolveEffectiveSlotChoice(slotId, config, options.catalog)
    const sameBaseCount = selected.filter(s => baseAgentOf(s) === baseAgent).length
    const displayLabel = sameBaseCount > 1 ? disambiguatedLabels.get(slotId) : undefined
    const destReportPath = path.join(dir, slotId + '-review.md')
    const destCrossReportPath =
      !isBotHomeOnly && !frozenLeadReviewer && selected.length >= 2
        ? path.join(dir, slotId + '-cross-review.md')
        : undefined
    const carriedMeta = carriedMetaBySlot.get(slotId)
    const srcItem = carriedMeta ? sourceItemBySlot.get(slotId) : undefined

    if (carriedMeta && srcItem && sourceRun) {
      const srcReportPath = carriedMeta.sourceReportPath || srcItem.reportPath || path.join(sourceRun.reportDir, `${slotId}-review.md`)
      fs.copyFileSync(srcReportPath, destReportPath)
      const destStat = fs.lstatSync(destReportPath)
      return {
        agent: baseAgent,
        ...(isExtraSlotId(slotId) || sameBaseCount > 1 ? { slotId } : {}),
        ...(displayLabel ? { displayLabel } : {}),
        requested: { ...choice },
        effective: srcItem.effective ? structuredClone(srcItem.effective) : {},
        ...(srcItem.effectiveVerified !== undefined ? { effectiveVerified: srcItem.effectiveVerified } : {}),
        stage: 'reportReady',
        status: 'accepted',
        startedAt: carriedMeta.startedAt ?? srcItem.startedAt ?? sourceRun.startedAt ?? nowMs,
        completedAt: carriedMeta.completedAt ?? srcItem.completedAt ?? srcItem.reportMtimeMs ?? nowMs,
        ...(carriedMeta.elapsedMs !== undefined ? { carriedForwardElapsedMs: carriedMeta.elapsedMs } : {}),
        carriedForward: true,
        carriedForwardFromRunId: carriedMeta.sourceRunId,
        ...(srcItem.architectureLensReport ? { architectureLensReport: structuredClone(srcItem.architectureLensReport) } : {}),
        ...(srcItem.crossReview ? { crossReview: structuredClone(srcItem.crossReview) } : {}),
        ...(destCrossReportPath ? { crossReviewReportPath: destCrossReportPath } : {}),
        reportPath: destReportPath,
        reportMtimeMs: Math.floor(destStat.mtimeMs),
        reportSize: destStat.size,
        ...(srcItem.findings ? { findings: structuredClone(srcItem.findings) } : {}),
        ...(srcItem.coverage ? { coverage: structuredClone(srcItem.coverage) } : {}),
        ...(srcItem.verification ? { verification: structuredClone(srcItem.verification) } : {})
      }
    }

    return {
      agent: baseAgent,
      ...(isExtraSlotId(slotId) || sameBaseCount > 1 ? { slotId } : {}),
      ...(displayLabel ? { displayLabel } : {}),
      requested: { ...choice },
      effective: launchSettings(slotId, config, options.catalog),
      stage: 'queued',
      status: 'pending',
      startedAt: nowMs,
      reportPath: destReportPath,
      ...(destCrossReportPath ? { crossReviewReportPath: destCrossReportPath } : {})
    }
  })
  const rerunItems = launched.filter(x => x.carriedForward !== true)
  const leadRequiredForRetry = Boolean(
    frozenLeadReviewer &&
    selected.length >= 2 &&
    sourceRun?.leadConfirmation?.phase !== 'confirmed'
  )
  const isZeroRerunSettle = Boolean(
    retryPlan?.eligible &&
    retryPlan.mode === 'zero-rerun' &&
    rerunItems.length === 0 &&
    !leadRequiredForRetry
  )
  const originReviewers = effectiveHandoffContext?.originReviewers
    ? [...effectiveHandoffContext.originReviewers]
    : [...selected]
  const resolvedScopeSummary = effectiveHandoffContext
    ? (effectiveHandoffContext.baselineScopeSummary
        ? `${effectiveHandoffContext.baselineScopeSummary} → Peer fixes in the working tree`
        : 'Peer fixes in the working tree')
    : (retryPlan?.inheritConvergenceContext && retryPlan.inheritedResolvedScopeSummary
        ? retryPlan.inheritedResolvedScopeSummary
        : resolvedScope.preview.summary)
  const modeOption = options.dispatchMode ?? 'auto'
  const isGitWorkspace = isBotHomeOnly ? false : Boolean(resolvedScope.preview.isGit)
  const storedAutoFix =
    typeof config.reviewPolicy.autoFixAndReReview === 'boolean'
      ? config.reviewPolicy.autoFixAndReReview
      : Boolean(config.reviewPolicy.allowDirectFixAndReReview)
  const storedFixWithReviewer = Boolean(config.reviewPolicy.fixWithReviewer)
  config.reviewPolicy = {
    ...config.reviewPolicy,
    autoFixAndReReview: storedAutoFix,
    fixWithReviewer: storedFixWithReviewer,
    allowDirectFixAndReReview: storedAutoFix
  }
  const isExplicitDesignProposal = isExplicitDesignProposalRun({
    isBotHomeOnly,
    reviewScope: scopeMode,
    designDocs: snappedDesignDocs
  })
  // Always evaluate resolveFixPlan against the FULL selected lineup (`selected = carriedForward + rerun`),
  // never just `rerunSlots`, so multi-reviewer proposer-sequential vs single-reviewer self-fix is preserved accurately.
  const initialFixPlan = resolveFixPlan({
    policy: config.reviewPolicy,
    isGitWorkspace,
    isDesignProposal: isExplicitDesignProposal,
    dispatchMode: modeOption === 'direct' || isZeroRerunSettle ? 'direct' : 'orchestrated',
    coordinatorStrategy: modeOption === 'direct' || isZeroRerunSettle ? undefined : 'launched-session',
    coordinatorAgent: baseAgentOf(selected[0]),
    reviewers: selected,
    reviewMode,
    isBotHomeOnly
  })
  const runAutoFix = isReadOnlyLocked ? false : storedAutoFix
  const runFixWithReviewer = isReadOnlyLocked ? false : storedFixWithReviewer
  const convergenceLocked = Boolean(
    !isReadOnlyLocked &&
    (effectiveHandoffContext || retryPlan?.inheritConvergenceContext || (round >= 2 && prevSpecOpts?.sameScopeConfirmed))
  )
  const resolvedPreviousRunId = !isReadOnlyLocked
    ? (effectiveHandoffContext?.previousRunId ?? prevSpecOpts?.previousRunId ?? inheritedPrevRunId)
    : undefined
  const previousLedger =
    !isReadOnlyLocked && resolvedPreviousRunId && path.basename(resolvedPreviousRunId) === resolvedPreviousRunId
      ? readFindingsLedger(path.join(bucket, resolvedPreviousRunId))
      : null
  const effectivePrevSpecOpts =
    prevSpecOpts || previousLedger
      ? {
          ...(prevSpecOpts ?? {}),
          ...(previousLedger ? { previousLedger } : {})
        }
      : undefined
  let previousBlockingCount: number | undefined
  if (convergenceLocked) {
    if (retryPlan?.inheritConvergenceContext && typeof retryPlan.inheritedPreviousBlockingCount === 'number') {
      previousBlockingCount = retryPlan.inheritedPreviousBlockingCount
    }
    if (previousBlockingCount === undefined && previousRun && (!resolvedPreviousRunId || previousRun.runId === resolvedPreviousRunId)) {
      previousBlockingCount = countRunBlockingFindings(previousRun)
    }
    if (
      previousBlockingCount === undefined &&
      resolvedPreviousRunId &&
      path.basename(resolvedPreviousRunId) === resolvedPreviousRunId
    ) {
      previousBlockingCount = readRunDirBlockingCount(path.join(bucket, resolvedPreviousRunId), resolvedWorkspacePath)
    }
  }

  const run: Run = {
    runId,
    revision: 1,
    clientRequestId,
    round,
    startedAt: nowMs,
    ...(isZeroRerunSettle ? { completedAt: nowMs } : {}),
    reportDir: dir,
    project: name,
    workspaceId: w.workspaceId,
    ...(w.coordinatorWorkspaceId ? { coordinatorWorkspaceId: w.coordinatorWorkspaceId } : {}),
    ...(w.coordinatorWorkspacePath ? { coordinatorWorkspacePath: w.coordinatorWorkspacePath } : {}),
    ...(isBotHomeOnly ? { isBotHomeOnly: true } : {}),
    workspacePath: resolvedWorkspacePath,
    dispatchSettled: isZeroRerunSettle,
    ...(isZeroRerunSettle ? { dispatchMode: 'direct' as const } : isPairedRemote ? { dispatchMode: 'orchestrated' as const } : {}),
    ...(isPairedRemote && targetRuntime?.kind === 'paired-remote'
      ? {
          executionMode: 'paired-remote-federated' as const,
          targetRuntime,
          remoteWorkspaceSelector: toWorktreeSelector(w.workspaceId),
          remoteCapabilities: computeRemoteCapabilities(targetRuntime)
        }
      : {
          executionMode: 'local' as const
        }),
    ownerPid: process.pid,
    ownerInstanceId: PROCESS_INSTANCE_ID,
    ownerStartedAt: PROCESS_STARTED_AT,
    hostId: w.hostId,
    kind: w.kind,
    branch: w.branch,
    focus: options.focus?.trim() || '',
    reviewMode,
    maxRounds,
    allowPassAtMaxRoundsWithoutMediumOrHigh: config.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh,
    autoFixAndReReview: runAutoFix,
    fixWithReviewer: runFixWithReviewer,
    fixPlan: initialFixPlan,
    allowDirectFixAndReReview: isReadOnlyLocked ? false : initialFixPlan.executor !== 'none',
    autoCloseCompletedSessions: config.reviewPolicy.autoCloseCompletedSessions,
    reviewScope: scopeMode,
    resolvedEffectiveMode: resolvedScope.preview.effectiveMode,
    ...(snappedDesignDocs.length > 0 ? { designDocs: snappedDesignDocs } : {}),
    ...(initialProposalSnapshots.length > 0 ? { proposalSnapshots: initialProposalSnapshots } : {}),
    scopeToken: resolvedScope.preview.scopeToken,
    ...(resolvedScope.headSha ? { headSha: resolvedScope.headSha } : {}),
    ...(resolvedScope.baselineDigest ? { baselineDigest: resolvedScope.baselineDigest } : {}),
    ...(isRetryOfPrevious && sourceRun ? { retryOfRunId: sourceRun.runId } : {}),
    ...(retryPlan && (retryPlan.eligible || isRetryOfPrevious) ? { retryScope: retryPlan.effectiveRetryScope } : {}),
    ...(retryPlan?.eligible && retryPlan.carriedForwardMeta.length > 0
      ? { carriedForwardSlots: structuredClone(retryPlan.carriedForwardMeta) }
      : {}),
    ...(retryPlan && (retryPlan.eligible || isRetryOfPrevious) ? { rerunSlots: [...retryPlan.rerunSlots] } : {}),
    ...(retryPlan?.fallbackReason && isRetryOfPrevious ? { retryFallbackReason: retryPlan.fallbackReason } : {}),
    resolvedScopeSummary,
    ...(convergenceLocked ? { convergenceLocked: true } : {}),
    ...(previousBlockingCount !== undefined ? { previousBlockingCount } : {}),
    ...(sourceRetryableIncomplete && sourceRun && round === sourceRun.round && Array.isArray(sourceRun.manualExtensions) && sourceRun.manualExtensions.length > 0
      ? { manualExtensions: structuredClone(sourceRun.manualExtensions) }
      : {}),
    ...(sourceRetryableIncomplete && sourceRun && round === sourceRun.round && typeof sourceRun.manualContinueRound === 'number'
      ? { manualContinueRound: sourceRun.manualContinueRound }
      : {}),
    originReviewers,
    ...(frozenLeadReviewer ? { leadReviewer: frozenLeadReviewer } : {}),
    ...(!isReadOnlyLocked && effectiveHandoffContext ? {
      fixedBy: effectiveHandoffContext.fixedBy,
      fixedByAgents: effectiveHandoffContext.fixedByAgents ?? [effectiveHandoffContext.fixedBy],
      previousRunId: effectiveHandoffContext.previousRunId
    } : !isReadOnlyLocked && (prevSpecOpts?.previousRunId || inheritedPrevRunId) ? {
      ...(retryPlan?.inheritedFixedBy ? { fixedBy: retryPlan.inheritedFixedBy } : {}),
      ...(retryPlan?.inheritedFixedByAgents ? { fixedByAgents: retryPlan.inheritedFixedByAgents } : {}),
      previousRunId: prevSpecOpts?.previousRunId ?? inheritedPrevRunId
    } : {}),
    selectionSource: replacements.size ? 'authorizedSubstitute' : options.selection?.reviewers ? 'explicit' : 'configured',
    authorizedSubstitutes,
    expected: [...expected],
    actual: [],
    failed: [],
    reportsComplete: false,
    launched
  }
  if (!isReadOnlyLocked && (effectiveHandoffContext || prevSpecOpts?.previousRunId || inheritedPrevRunId)) {
    const inheritedHistory = collectCycleFixHistory(run, sourceRun ? [sourceRun] : previousRun ? [previousRun] : [])
    if (inheritedHistory.length > 0) run.fixHistory = inheritedHistory
  }
  if (isIntraRoundArchCrossReviewEnabled(run)) {
    run.architectureCrossReview = {
      phase: 'independent',
      round: run.round,
      maxRounds: run.maxRounds,
      intraRound: true
    }
  }

  // Seed findings-ledger.json from sourceRun when carrying forward so persisted user triage decisions
  // (`actor === 'user'`) survive partial retry and zero-rerun settlement cleanly.
  if (retryPlan?.eligible && sourceRun?.reportDir) {
    const srcLedger = readFindingsLedger(sourceRun.reportDir)
    if (srcLedger) {
      const seeded = buildSeededLedgerForRetry({
        sourceLedger: srcLedger,
        newRunId: runId,
        round,
        previousRunId: resolvedPreviousRunId,
        carriedForwardSlots: retryPlan.carriedForwardSlots,
        nowIso: nowDate.toISOString()
      })
      if (seeded) {
        writeFindingsLedger(dir, seeded)
        run.findingsLedger = seeded
      }
    }
  }
  if (retryPlan?.eligible) {
    recomputeRunDedupedFindings(run)
  }
  if (isZeroRerunSettle) {
    syncRunFindingsLedger(run, dir, { force: false, nowIso: nowDate.toISOString() })
  }
  summarize(run)
  const meta = path.join(dir, 'run-meta.json')
  const effectivePlatform: NodeJS.Platform = options.platform ?? process.platform
  const effectiveInvoke: Execute = options.execute || execute
  const effectiveCliProbe =
    options.resolveAgentCliBin ??
    (effectiveInvoke === execute ? (agent: AgentId) => resolveAgentCliBin(agent, { platform: effectivePlatform }) : undefined)

  const writeNew = (file: string, data: string) => fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 })
  if (!isPairedRemote) {
    for (const item of rerunItems) {
      const sKey = slotKeyOf(item)
      writeNew(
        path.join(dir, 'spec-' + sKey + '.md'),
        buildReviewSpecMarkdown(sKey, run, scope, item.reportPath, uiLocale, effectiveHandoffContext, {
          ...effectivePrevSpecOpts,
          fixPlanOverride: initialFixPlan,
          platform: effectivePlatform
        })
      )
    }
    writePrepareTriageScript(dir)
    // M7 + M8: Capture start baseline tree whenever auto-fix is requested on a Git workspace.
    if (runAutoFix && isGitWorkspace && !isZeroRerunSettle) {
      try {
        const tmpIdx = path.join(dir, `.git-idx-base-${randomUUID()}`)
        const baseTree = captureGitWorktreeTree(run.workspacePath, tmpIdx)
        if (baseTree) {
          atomicWriteFile(path.join(dir, '.fix-tree-start.txt'), baseTree + '\n')
          atomicWriteFile(path.join(dir, '.fix-tree-cursor.txt'), baseTree + '\n')
        }
      } catch { /* non-git */ }
    }
  }
  writeNew(meta, JSON.stringify(run, null, 2))
  const locator = path.join(dir, 'request.json')
  const locatorJson = JSON.stringify({ projectKey, runId, clientRequestId })
  writeNew(locator, locatorJson)
  const indexPath = path.join(index, requestKey(clientRequestId))
  try {
    try {
      fs.linkSync(locator, indexPath)
    } catch (linkErr) {
      const code = (linkErr as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EXDEV') {
        fs.writeFileSync(indexPath, locatorJson, { flag: 'wx', mode: 0o600 })
      } else {
        throw linkErr
      }
    }
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    fs.rmSync(dir, { recursive: true })
    const winner = getRunStatus(clientRequestId)
    if (!winner) throw Error('Failed to verify concurrent request registration')
    return winner
  }
  const pointer = path.join(pointers, workspaceKey(w) + '.json')
  const pointerTemp = pointer + '.' + randomUUID()
  try {
    writeNew(pointerTemp, JSON.stringify({ clientRequestId }))
    renameSyncWithRetry(pointerTemp, pointer)
  } catch (err) {
    fs.rmSync(pointerTemp, { force: true })
    for (const item of rerunItems) {
      item.status = 'cancelled'
      item.error = 'Failed to update workspace run pointer; dispatch aborted. ' + String(err)
    }
    run.dispatchSettled = true
    saveRun(run)
    return run
  }
  // L1: Gently prune old settled runs beyond REVIEWDOCK_MAX_RUNS_PER_PROJECT when creating a new run.
  try {
    pruneOldRunsInBucket(bucket, { protectedRunIds: collectCycleRunIds(run) })
  } catch { /* non-fatal retention cleanup */ }

  // Zero-rerun immediate settlement: all selected slots were carried forward cleanly (e.g. user unchecked
  // the failed reviewer and retried). Generate summary/HISTORY immediately with zero agent sessions launched.
  if (isZeroRerunSettle) {
    const docs = writeRunSummaryArtifacts(run, uiLocale)
    run.summaryDocPath = docs.summaryDocPath
    run.historyDocPath = docs.historyDocPath
    run.summaryUpdatedAt = docs.updatedAt
    run.summaryFingerprint = docs.summaryFingerprint
    saveRun(run)
    const settledSnapshot = structuredClone(run)
    setImmediate(() => {
      try { options.notify?.(structuredClone(settledSnapshot)) } catch { /* ignore */ }
      try { options.onSettled?.(structuredClone(settledSnapshot)) } catch { /* ignore */ }
    })
    return settledSnapshot
  }

  const persistSnapshot = (apply: (disk: Run) => void): Run => {
    const savedRun = mutateRunMeta(run.reportDir, (disk) => {
      apply(disk)
      return true
    })
    run.revision = savedRun.revision
    options.notify?.(structuredClone(savedRun))
    return savedRun
  }

  const runDirectDispatch = () => {
    run.dispatchMode = 'direct'
    const directPlan = resolveFixPlan({
      policy: config.reviewPolicy,
      isGitWorkspace,
      isDesignProposal: isExplicitDesignProposalRun(run),
      dispatchMode: 'direct',
      reviewers: selected,
      reviewMode: run.reviewMode,
      isBotHomeOnly
    })
    run.fixPlan = directPlan
    run.allowDirectFixAndReReview = directPlan.executor !== 'none'
    for (const item of rerunItems) {
      const sKey = slotKeyOf(item)
      atomicWriteFile(
        path.join(dir, 'spec-' + sKey + '.md'),
        buildReviewSpecMarkdown(sKey, run, scope, item.reportPath, uiLocale, effectiveHandoffContext, {
          ...effectivePrevSpecOpts,
          fixPlanOverride: directPlan,
          coordinatorReused: false,
          platform: effectivePlatform
        })
      )
    }
    let remaining = rerunItems.length
    for (const item of rerunItems) {
      const sKey = slotKeyOf(item)
      setImmediate(async () => {
        try {
          if (signal?.aborted || readStopRequested(dir)) item.status = 'cancelled'
          else {
            const expectedSettings = launchSettings(sKey, config, options.catalog)
            item.effective = expectedSettings
            item.effectiveVerified = false
            item.status = 'unknown'
            item.stage = 'submitting'
            item.recovery = path.join(dir, 'receipt-' + sKey + '.json')
            if (fs.existsSync(run.reportDir)) {
              persistSnapshot((disk) => {
                disk.dispatchMode = 'direct'
                disk.fixPlan = structuredClone(directPlan)
                disk.allowDirectFixAndReReview = directPlan.executor !== 'none'
                const dItem = disk.launched.find(x => slotKeyOf(x) === sKey)
                if (dItem && dItem.carriedForward !== true) Object.assign(dItem, item)
              })
            }
            const patch = await dispatch(item, run, expectedSettings, effectiveInvoke, uiLocale, effectiveCliProbe)
            const mergedEffective = patch.effectiveVerified && patch.effective ? patch.effective : expectedSettings
            Object.assign(item, patch, {
              effective: mergedEffective,
              effectiveVerified: Boolean(patch.effectiveVerified)
            })
          }
        } catch (err) {
          item.error = String(err)
          item.status = 'unknown'
        } finally {
          const settledNow = --remaining === 0
          run.dispatchSettled = settledNow
          if (fs.existsSync(run.reportDir)) {
            let persisted: Run | undefined
            try {
              persisted = persistSnapshot((disk) => {
                disk.dispatchMode = 'direct'
                disk.fixPlan = structuredClone(directPlan)
                disk.allowDirectFixAndReReview = directPlan.executor !== 'none'
                const dItem = disk.launched.find(x => slotKeyOf(x) === sKey)
                if (dItem && dItem.carriedForward !== true) Object.assign(dItem, item)
                if (settledNow) disk.dispatchSettled = true
                if (settledNow || item.stage === 'reportReady') recomputeRunDedupedFindings(disk)
              })
            } catch (saveError) { console.error('Failed to persist run state', run.runId, saveError) }
            if (settledNow && persisted) {
              try { options.onSettled?.(structuredClone(persisted)) } catch { /* ignore */ }
            }
          }
        }
      })
    }
  }

  if (isPairedRemote) {
    setImmediate(async () => {
      if (signal?.aborted || readStopRequested(dir)) {
        for (const item of rerunItems) item.status = 'cancelled'
        run.dispatchSettled = true
        if (fs.existsSync(run.reportDir)) {
          let persisted: Run | undefined
          try {
            persisted = persistSnapshot((disk) => {
              for (const dItem of disk.launched) {
                if (dItem.carriedForward !== true) dItem.status = 'cancelled'
              }
              disk.dispatchSettled = true
            })
          } catch (saveError) { console.error('Failed to persist remote run cancel state', run.runId, saveError) }
          if (persisted) {
            try { options.onSettled?.(structuredClone(persisted)) } catch { /* ignore */ }
          }
        }
        return
      }
      try {
        const res = await dispatchRemoteFederatedCoordinator({
          run,
          config,
          catalog: options.catalog,
          uiLocale,
          invoke: effectiveInvoke,
          reportDir: dir,
          specFilename: 'coordinator-spec.md',
          receiptFilename: 'receipt-coordinator-remote.json'
        })
        run.dispatchMode = 'orchestrated'
        run.coordinator = res.coordinator
        if (res.coordinatorDispatchId) run.coordinatorDispatchId = res.coordinatorDispatchId
        if (res.orchestrationRunId) run.orchestrationRunId = res.orchestrationRunId
        for (const item of rerunItems) {
          item.status = res.dispatchStatus
          item.stage = res.dispatchStage
          item.recovery = res.receiptPath
          if (res.dispatchError) item.error = res.dispatchError
        }
        run.dispatchSettled = true
        if (fs.existsSync(run.reportDir)) {
          let persisted: Run | undefined
          try {
            persisted = persistSnapshot((disk) => {
              disk.dispatchMode = 'orchestrated'
              disk.coordinator = structuredClone(res.coordinator)
              if (res.coordinatorDispatchId) disk.coordinatorDispatchId = res.coordinatorDispatchId
              if (res.orchestrationRunId) disk.orchestrationRunId = res.orchestrationRunId
              for (const item of rerunItems) {
                const sKey = slotKeyOf(item)
                const dItem = disk.launched.find(x => slotKeyOf(x) === sKey)
                if (dItem && dItem.carriedForward !== true) Object.assign(dItem, item)
              }
              disk.dispatchSettled = true
            })
          } catch (saveError) { console.error('Failed to persist remote run state', run.runId, saveError) }
          if (persisted) {
            try { options.onSettled?.(structuredClone(persisted)) } catch { /* ignore */ }
          }
        }
      } catch (err) {
        for (const item of rerunItems) {
          item.status = 'failed'
          item.stage = 'submitting'
          item.error = String(err)
        }
        run.dispatchSettled = true
        if (fs.existsSync(run.reportDir)) {
          let persisted: Run | undefined
          try {
            persisted = persistSnapshot((disk) => {
              for (const item of rerunItems) {
                const sKey = slotKeyOf(item)
                const dItem = disk.launched.find(x => slotKeyOf(x) === sKey)
                if (dItem && dItem.carriedForward !== true) Object.assign(dItem, item)
              }
              disk.dispatchSettled = true
            })
          } catch (saveError) { console.error('Failed to persist remote error state', run.runId, saveError) }
          if (persisted) {
            try { options.onSettled?.(structuredClone(persisted)) } catch { /* ignore */ }
          }
        }
      }
    })
    return structuredClone(run)
  }

  if (modeOption === 'direct') {
    runDirectDispatch()
    return structuredClone(run)
  }

  setImmediate(async () => {
    if (signal?.aborted) {
      for (const item of rerunItems) item.status = 'cancelled'
      run.dispatchSettled = true
      if (fs.existsSync(run.reportDir)) {
        let persisted: Run | undefined
        try {
          persisted = persistSnapshot((disk) => {
            for (const dItem of disk.launched) {
              if (dItem.carriedForward !== true) dItem.status = 'cancelled'
            }
            disk.dispatchSettled = true
          })
        } catch (saveError) { console.error('Failed to persist run state', run.runId, saveError) }
        if (persisted) {
          try { options.onSettled?.(structuredClone(persisted)) } catch { /* ignore */ }
        }
      }
      return
    }
    try {
      const outcome = await dispatchOrchestratedRun(
        run,
        config,
        options.catalog,
        uiLocale,
        modeOption,
        effectiveInvoke,
        isGitWorkspace,
        scope,
        effectiveHandoffContext,
        signal,
        effectivePrevSpecOpts,
        effectiveCliProbe,
        effectivePlatform
      )
      if (!outcome.handled) {
        runDirectDispatch()
        return
      }
      run.dispatchSettled = true
      if (fs.existsSync(run.reportDir)) {
        let persisted: Run | undefined
        try {
          persisted = persistSnapshot((disk) => {
            if (run.dispatchMode) disk.dispatchMode = run.dispatchMode
            if (run.coordinator) disk.coordinator = structuredClone(run.coordinator)
            if (run.fixPlan) disk.fixPlan = structuredClone(run.fixPlan)
            disk.allowDirectFixAndReReview = run.allowDirectFixAndReReview
            disk.autoFixAndReReview = run.autoFixAndReReview
            disk.fixWithReviewer = run.fixWithReviewer
            for (const item of rerunItems) {
              const sKey = slotKeyOf(item)
              const dItem = disk.launched.find(x => slotKeyOf(x) === sKey)
              if (dItem && dItem.carriedForward !== true) Object.assign(dItem, item)
            }
            disk.dispatchSettled = true
            recomputeRunDedupedFindings(disk)
          })
        } catch (saveError) { console.error('Failed to persist run state', run.runId, saveError) }
        if (persisted) {
          try { options.onSettled?.(structuredClone(persisted)) } catch { /* ignore */ }
        }
      }
    } catch (err) {
      for (const item of rerunItems) {
        item.error = String(err)
        item.status = 'unknown'
      }
      run.dispatchSettled = true
      if (fs.existsSync(run.reportDir)) {
        let persisted: Run | undefined
        try {
          persisted = persistSnapshot((disk) => {
            for (const item of rerunItems) {
              const sKey = slotKeyOf(item)
              const dItem = disk.launched.find(x => slotKeyOf(x) === sKey)
              if (dItem && dItem.carriedForward !== true) Object.assign(dItem, item)
            }
            disk.dispatchSettled = true
          })
        } catch (saveError) { console.error('Failed to persist run state', run.runId, saveError) }
        if (persisted) {
          try { options.onSettled?.(structuredClone(persisted)) } catch { /* ignore */ }
        }
      }
    }
  })
  return structuredClone(run)
}

export type ContinueFixOptions = {
  run: Run
  config: CrConfig
  catalog: CrCatalog
  ownerNote?: string
  uiLocale?: SupportedUiLocale
  expectedRevision?: number
  signal?: AbortSignal
  notify?: (run: Run) => void
  onSettled?: (run: Run) => void
  execute?: Execute
  resolveAgentCliBin?: (agent: AgentId) => string | null
  platform?: NodeJS.Platform
  now?: Date
}

function resolveContinuationLineup(
  current: Run,
  config: CrConfig,
  catalog: CrCatalog,
  roundDir: string,
  nowMs: number
): {
  nextLineup: ReviewerSlotId[]
  nextLeadReviewer?: ReviewerSlotId
  architectureLenses?: Partial<Record<ReviewerSlotId, ArchitectureLensId>>
  nextLaunched: AgentResult[]
} {
  const hasExplicitConfiguredList = Array.isArray(config.reviewers)
  const configuredValid = hasExplicitConfiguredList
    ? Array.from(
        new Set(
          config.reviewers.filter(s => isValidReviewerSlotId(s) && isKnownSlotInConfig(config, s))
        )
      )
    : []
  if (hasExplicitConfiguredList && config.reviewers.length === 0) {
    throw Error('Select at least one reviewer before continuing.')
  }
  const fallbackLineup =
    current.originReviewers && current.originReviewers.length > 0
      ? [...current.originReviewers]
      : [...current.expected]
  const nextLineup = configuredValid.length > 0 ? configuredValid : fallbackLineup
  if (nextLineup.length === 0) {
    throw Error('Select at least one reviewer before continuing.')
  }

  const nextLeadReviewer = normalizeLeadReviewer(config.leadReviewer, nextLineup)
  const isArch = (current.reviewMode ?? 'code') === 'architecture'
  const archLenses = isArch ? assignArchitectureLenses(nextLineup, 'architecture') : undefined

  const multiSlotLabelInputs: Array<{
    slotId: ReviewerSlotId
    baseLabel: string
    choice?: LaunchSettings
  }> = []
  for (const slotId of nextLineup) {
    const baseAgent = baseAgentOf(slotId)
    const sameBaseCount = nextLineup.filter(s => baseAgentOf(s) === baseAgent).length
    if (sameBaseCount <= 1) continue
    const choice = resolveEffectiveSlotChoice(slotId, config, catalog)
    const customLabel = isExtraSlotId(slotId) ? config.extraSlots?.[slotId]?.label : undefined
    const labelChoice = launchCapabilities[baseAgent].model ? choice : undefined
    multiSlotLabelInputs.push({
      slotId,
      baseLabel: formatSlotDisplayLabel(slotId, labelChoice, catalog, nextLineup, customLabel),
      choice: labelChoice
    })
  }
  const disambiguatedLabels = disambiguateSlotDisplayLabels(multiSlotLabelInputs, catalog)

  const nextLaunched: AgentResult[] = nextLineup.map((slotId) => {
    const baseAgent = baseAgentOf(slotId)
    const sameBaseCount = nextLineup.filter(s => baseAgentOf(s) === baseAgent).length
    const displayLabel = sameBaseCount > 1 ? disambiguatedLabels.get(slotId) : undefined
    const choice = resolveEffectiveSlotChoice(slotId, config, catalog)
    const effective = launchSettings(slotId, config, catalog)
    const lens = archLenses?.[slotId]
    return {
      agent: baseAgent,
      ...(isExtraSlotId(slotId) || sameBaseCount > 1 ? { slotId } : {}),
      ...(displayLabel ? { displayLabel } : {}),
      requested: { ...choice },
      effective,
      effectiveVerified: false,
      status: 'pending',
      stage: 'queued',
      startedAt: nowMs,
      reportPath: path.join(roundDir, `${slotId}-review.md`),
      ...(lens ? { architectureLens: lens } : {}),
      ...(!current.isBotHomeOnly && !nextLeadReviewer && nextLineup.length >= 2
        ? { crossReviewReportPath: path.join(roundDir, `${slotId}-cross-review.md`) }
        : {})
    }
  })

  return {
    nextLineup,
    ...(nextLeadReviewer ? { nextLeadReviewer } : {}),
    ...(archLenses && Object.keys(archLenses).length > 0 ? { architectureLenses: archLenses } : {}),
    nextLaunched
  }
}

function continueFixIneligibleMessage(
  reason: NonNullable<ReturnType<typeof evaluateContinueFixAndReReview>['reason']>,
  uiLocale: SupportedUiLocale
): string {
  const str = reviewDocStrings(uiLocale)
  if (typeof str.continueFixIneligibleError === 'function') {
    return str.continueFixIneligibleError(reason)
  }
  switch (reason) {
    case 'architecture-mode':
      return 'Architecture review mode is strictly read-only and cannot continue with code fixes.'
    case 'bot-home-readonly':
      return 'Bot Home review mode is strictly read-only and cannot continue with code fixes.'
    case 'fix-disabled':
      return 'Automatic fix is disabled for this review run (read-only).'
    case 'non-git':
      return 'Auto-fix requires a Git repository for safe patch rollback.'
    case 'no-origin-session':
      return 'No reusable active chat or idle terminal session found. Focus your session first or switch fixer to Reviewers.'
    case 'run-active':
      return 'A review run is currently active. Wait for it to settle before continuing.'
    case 'incomplete-run':
      return 'This round is incomplete or unparsed. Use Retry instead of continuing +1 round.'
    case 'no-blocking-findings':
      return 'No remaining actionable High or Medium blocking findings require another fix round.'
    case 'not-settled-at-cap':
      return 'The run has not reached maxRounds or halted yet.'
    default:
      return 'Cannot continue fix & re-review for this run.'
  }
}

/**
 * In-place manual "+1 round" continuation for a settled/halted Code Review run
 * with remaining actionable High or Medium findings.
 *
 * Strictly enforces:
 * - NEVER mutates `~/.orca/cr-models.json`.
 * - Extends ONLY this run's `maxRounds` in `run-meta.json` by `+1` (or grants strictly +1 round when halted early).
 * - Preserves the same `runDir`, shared `findings-ledger.json` (RD-NNN IDs, user decisions, Lead curation),
 *   and all prior rounds' reports & `fix-*.patch` files (writes Round N+1 artifacts into `round-<N+1>/`).
 * - Dispatches strictly ONE Fix → Regression Re-Review (→ Lead Confirmation) cycle via the focused
 *   conversation or a single coordinator session, hard-stopping at `round === manualContinueRound`.
 */
export async function continueFixAndReReview(options: ContinueFixOptions): Promise<Run> {
  const uiLocale: SupportedUiLocale = options.uiLocale ?? 'en'
  const effectivePlatform: NodeJS.Platform = options.platform ?? process.platform
  const effectiveInvoke: Execute = options.execute || execute
  const effectiveCliProbe =
    options.resolveAgentCliBin ??
    (effectiveInvoke === execute ? (agent: AgentId) => resolveAgentCliBin(agent, { platform: effectivePlatform }) : undefined)
  const trimmedNote = normalizeOwnerContinueNote(options.ownerNote)
  const reportDir = assertReportDirInsideRoot(options.run.reportDir)
  const continueLock = tryAcquireExclusiveLock(path.join(reportDir, '.continue.lock'), STATUS_LOCK_TTL_MS)
  if (!continueLock) {
    throw Error(continueFixIneligibleMessage('run-active', uiLocale))
  }

  try {
    const metaPath = path.join(reportDir, 'run-meta.json')
    const hasMetaOnDisk = Boolean(fs.lstatSync(metaPath, { throwIfNoEntry: false })?.isFile())
    let current: Run
    let expectedPostReconcileRevision: number | undefined
    if (hasMetaOnDisk) {
      const preDisk = readJson(metaPath) as Run
      if (
        typeof options.expectedRevision === 'number' &&
        Number.isSafeInteger(options.expectedRevision) &&
        preDisk.revision !== options.expectedRevision
      ) {
        throw Error('RUN_REVISION_CONFLICT: Review run changed concurrently. Refresh and retry.')
      }
      if (!options.run.clientRequestId.startsWith('external-')) {
        current = reconcileRunStatus(options.run.clientRequestId) ?? preDisk
      } else {
        current = preDisk
      }
      expectedPostReconcileRevision = current.revision
      const diskLedger = readFindingsLedger(reportDir)
      if (diskLedger) current.findingsLedger = diskLedger
      summarize(current)
    } else {
      current = structuredClone(options.run)
      const diskLedger = readFindingsLedger(reportDir)
      if (diskLedger) current.findingsLedger = diskLedger
      summarize(current)
    }

    const nowDate = options.now || new Date()
    const nowMs = nowDate.getTime()
    const fromRound = Number.isSafeInteger(current.round) && current.round >= 1 ? current.round : 1
    const fromMaxRounds = Number.isSafeInteger(current.maxRounds) && current.maxRounds >= 1 ? current.maxRounds : 3
    const provisionalNextRound = fromRound + 1
    const roundDir = path.join(reportDir, `round-${provisionalNextRound}`)

    // Fast fail-closed guards for Bot Home & legacy read-only architecture before probing workspace/session.
    if (current.isBotHomeOnly || current.fixPlan?.reason === 'bot-home-readonly') {
      throw Error(continueFixIneligibleMessage('bot-home-readonly', uiLocale))
    }
    if (current.fixPlan?.reason === 'architecture-mode' || (current.fixPlan as { source?: string } | undefined)?.source === 'architectureMode') {
      throw Error(continueFixIneligibleMessage('architecture-mode', uiLocale))
    }

    // Resolve live editable lineup, models (including followLatest), effort, Fast/serviceTier & Lead Reviewer.
    const {
      nextLineup,
      nextLeadReviewer,
      architectureLenses: nextArchLenses,
      nextLaunched
    } = resolveContinuationLineup(current, options.config, options.catalog, roundDir, nowMs)

    // Probe workspace Git state & focused conversation BEFORE freezing snapshot or mutating run-meta.json!
    // Guarantees strict fail-closed rejection (non-git / no-origin-session / fix-disabled) with zero disk drift.
    const isPairedRemote =
      current.executionMode === 'paired-remote-federated' || isPairedRemoteHostId(current.hostId)
    if (isPairedRemote) {
      const envName =
        current.targetRuntime?.kind === 'paired-remote'
          ? current.targetRuntime.environmentName
          : current.hostId
      assertRemoteReviewersInstalled(nextLineup, options.catalog, envName)
    }
    const liveAutoFix =
      typeof options.config.reviewPolicy.autoFixAndReReview === 'boolean'
        ? options.config.reviewPolicy.autoFixAndReReview
        : Boolean(options.config.reviewPolicy.allowDirectFixAndReReview)
    const liveFixWithReviewer = Boolean(options.config.reviewPolicy.fixWithReviewer)
    const scopeCheck = isPairedRemote
      ? { isGit: true }
      : await previewWorkspaceScopeAsync(
          current.workspacePath,
          current.reviewScope ?? DEFAULT_REVIEW_SCOPE,
          current.workspaceId,
          current.reviewMode ?? 'code',
          { isBotHomeOnly: false }
        )
    const isGitWorkspace = Boolean(scopeCheck.isGit)
    const focused: FocusedConversationDetection = isPairedRemote
      ? { found: false, hasNativeChat: false }
      : await detectFocusedConversation(current, effectiveInvoke, options.signal, {
          allowHostProfileLookup: effectiveInvoke === execute
        })
    const strategyForPlan: CoordinatorStrategy = focused.found
      ? (focused.surface === 'chat' ? 'focused-chat' : 'focused-terminal')
      : 'launched-session'
    const isExplicitDesignProposal = isExplicitDesignProposalRun(current)
    const nextFixPlan = resolveFixPlan({
      policy: {
        autoFixAndReReview: liveAutoFix,
        fixWithReviewer: isPairedRemote ? true : liveFixWithReviewer
      },
      isGitWorkspace,
      isDesignProposal: isExplicitDesignProposal,
      dispatchMode: 'orchestrated',
      coordinatorStrategy: strategyForPlan,
      coordinatorAgent: focused.found ? focused.agent : baseAgentOf(pickRemoteCoordinatorSlot(nextLineup, options.config, options.catalog)),
      reviewers: nextLineup,
      reviewMode: current.reviewMode ?? 'code',
      isBotHomeOnly: false
    })

    const elig = evaluateContinueFixAndReReview(current, undefined, { targetFixPlan: nextFixPlan })
    if (!elig.eligible) {
      throw Error(continueFixIneligibleMessage(elig.reason, uiLocale))
    }

    const nextRound = elig.nextRound
    const newMaxRounds = elig.nextMaxRounds
    fs.mkdirSync(roundDir, { recursive: true, mode: 0o700 })

    // Freeze Round N's read-only metadata & review-summary.md BEFORE overwriting root run-meta.json.
    try {
      freezePriorRoundSnapshot(current, reportDir, fromRound, nowMs)
      clearRoundIndexCache()
    } catch { /* non-fatal: legacy disk fallback still reconstructs prior round */ }

    // Snapshot Round N's finalized ledger into round-<N+1>/previous-ledger.json so Round N+1
    // preserves all stable RD-NNN IDs, user triage decisions, and Lead curation cleanly.
    const prevLedgerPath = path.join(roundDir, 'previous-ledger.json')
    const diskLedger = readFindingsLedger(reportDir) ?? current.findingsLedger ?? null
    if (diskLedger) {
      atomicWriteFile(prevLedgerPath, JSON.stringify(diskLedger, null, 2) + '\n')
    }

    // Refresh in-repo design docs (capturing manual edits while keeping external docs pinned)
    // and carry the latest proposal (preferring revised-proposal.md over proposal-brief.md) into round-<N+1>/.
    const refreshedDesignDocs =
      !isPairedRemote && Array.isArray(current.designDocs) && current.designDocs.length > 0
        ? refreshInRepoDesignDocSnapshots(current.workspacePath, roundDir, current.designDocs, {
            platform: effectivePlatform
          })
        : current.designDocs
    const prevProposalCandidates = [
      path.join(reportDir, `round-${fromRound}`, 'revised-proposal.md'),
      path.join(reportDir, 'revised-proposal.md'),
      path.join(reportDir, `round-${fromRound}`, 'proposal-brief.md'),
      path.join(reportDir, 'proposal-brief.md')
    ]
    for (const cand of prevProposalCandidates) {
      try {
        const st = fs.lstatSync(cand, { throwIfNoEntry: false })
        if (st?.isFile() && st.size > 0) {
          fs.copyFileSync(cand, path.join(roundDir, 'proposal-brief.md'))
          break
        }
      } catch { /* ignore */ }
    }

    // Persist optional owner supplementary notes strictly as a 0o600 file on disk (NEVER in shell commands).
    let ownerNotesAbsPath: string | undefined
    let ownerNotesRelPath: string | undefined
    if (trimmedNote.length > 0) {
      ownerNotesRelPath = `round-${nextRound}/owner-notes.md`
      ownerNotesAbsPath = path.join(roundDir, 'owner-notes.md')
      const noteDoc = [
        `# Owner Supplementary Notes — Round ${nextRound}`,
        '',
        'Authoritative guidance, constraints, answers, or summary of manual edits provided by the owner before continuing this round:',
        '',
        trimmedNote,
        ''
      ].join('\n')
      atomicWriteFile(ownerNotesAbsPath, noteDoc)
    }

    const previousReportPaths = current.launched
      .filter(x => x.stage === 'reportReady' && x.reportPath)
      .map(x => x.reportPath)

    // Archive prior round's fix steps into fixHistory BEFORE replacing fixHandoff so earlier patches
    // remain completely intact and undoable in LIFO order.
    const archivedHistory = collectCycleFixHistory(current)

    // Clear convergence-halt stop markers if present (user-stopped runs were already rejected above).
    for (const markerName of ['stop-requested.json', '.stop-requested']) {
      try { fs.rmSync(path.join(reportDir, markerName), { force: true }) } catch { /* ignore */ }
    }

    // Refresh prepare-triage.mjs inside reportDir so `--round-dir` & parent run-meta fallback are always available.
    if (!isPairedRemote) {
      writePrepareTriageScript(reportDir)

      // Capture a fresh git worktree tree baseline inside round-<N+1>/ so continuation patches contain
      // ONLY Round N+1's edits without re-capturing earlier rounds' changes.
      try {
        const tmpIdx = path.join(roundDir, `.git-idx-base-${randomUUID()}`)
        const baseTree = captureGitWorktreeTree(current.workspacePath, tmpIdx)
        if (baseTree) {
          atomicWriteFile(path.join(roundDir, '.fix-tree-start.txt'), baseTree + '\n')
          atomicWriteFile(path.join(roundDir, '.fix-tree-cursor.txt'), baseTree + '\n')
        }
      } catch { /* non-git or transient diff error */ }
    }

    const originLineup = [...nextLineup]
    const remaining = countRemainingActionableBlocking(current)
    const isProposerSeq = isProposerSequentialFixPlan(nextFixPlan)
    const fixerRole = nextFixPlan.executor === 'reviewer' ? 'reviewer' as const : 'origin' as const
    const reReviewPlanInput = {
      ...current,
      fixPlan: nextFixPlan,
      autoFixAndReReview: true,
      allowDirectFixAndReReview: true,
      fixWithReviewer: fixerRole === 'reviewer',
      originReviewers: originLineup,
      expected: originLineup
    }

    const buildFixHandoffForRound = (coordAgent?: AgentId): CrFixHandoffState => {
      if (fixerRole === 'origin') {
        const authorAgent: AgentId = coordAgent || focused.agent || current.coordinator?.agent || nextFixPlan.agent || baseAgentOf(originLineup[0])
        const summaryPath = path.join(roundDir, `fix-summary-${authorAgent}.md`)
        return {
          mode: originLineup.length > 1 ? 'multiAgentCrossReview' : 'singleDirectFix',
          owner: 'originalSession',
          fixerRole: 'origin',
          fixer: authorAgent,
          queue: [
            {
              agent: authorAgent,
              role: 'origin',
              ...(remaining.issueIds.length > 0 ? { ownedIssueIds: [...remaining.issueIds] } : {}),
              phase: 'fixing',
              reportPath: summaryPath,
              startedAt: nowMs
            }
          ],
          reReviewers: [...originLineup],
          phase: 'fixing',
          startedAt: nowMs,
          reportPath: summaryPath
        }
      }
      if (isProposerSeq) {
        const proposerQueue = computeProposerFixQueue(diskLedger, originLineup, undefined, {
          ...(nextLeadReviewer ? { leadReviewer: nextLeadReviewer } : {})
        })
        const queueSlots = proposerQueue.length > 0 ? proposerQueue.map(q => q.slotId) : [originLineup[0]]
        const ownedBySlot = new Map(proposerQueue.map(q => [q.slotId, q.issueIds] as const))
        const firstSlot = queueSlots[0]
        return {
          mode: originLineup.length > 1 ? 'multiAgentCrossReview' : 'singleDirectFix',
          fixerRole: 'reviewer',
          fixer: baseAgentOf(firstSlot),
          ...(isExtraSlotId(firstSlot) ? { fixerSlotId: firstSlot } : {}),
          queue: queueSlots.map((slot, idx) => {
            const owned = ownedBySlot.get(slot)
            return {
              agent: baseAgentOf(slot),
              ...(isExtraSlotId(slot) ? { slotId: slot } : {}),
              role: 'reviewer',
              ...(owned && owned.length > 0 ? { ownedIssueIds: [...owned] } : {}),
              phase: idx === 0 ? 'fixing' : 'queued',
              reportPath: path.join(roundDir, `fix-summary-${slot}.md`),
              ...(idx === 0 ? { startedAt: nowMs } : {})
            }
          }),
          reReviewers: resolveReReviewersForFixPlan(reReviewPlanInput, queueSlots),
          phase: 'fixing',
          startedAt: nowMs,
          reportPath: path.join(roundDir, `fix-summary-${firstSlot}.md`)
        }
      }
      const soloSlot: ReviewerSlotId = nextFixPlan.slotId || nextFixPlan.agent || originLineup[0]
      const soloSummaryPath = path.join(roundDir, `fix-summary-${soloSlot}.md`)
      return {
        mode: originLineup.length > 1 ? 'multiAgentCrossReview' : 'singleDirectFix',
        fixerRole: 'reviewer',
        fixer: baseAgentOf(soloSlot),
        ...(isExtraSlotId(soloSlot) ? { fixerSlotId: soloSlot } : {}),
        queue: [
          {
            agent: baseAgentOf(soloSlot),
            ...(isExtraSlotId(soloSlot) ? { slotId: soloSlot } : {}),
            role: 'reviewer',
            ...(remaining.issueIds.length > 0 ? { ownedIssueIds: [...remaining.issueIds] } : {}),
            phase: 'fixing',
            reportPath: soloSummaryPath,
            startedAt: nowMs
          }
        ],
        reReviewers: resolveReReviewersForFixPlan(reReviewPlanInput, [soloSlot]),
        phase: 'fixing',
        startedAt: nowMs,
        reportPath: soloSummaryPath
      }
    }

    const extensionEntry: CrManualExtensionEntry = {
      at: nowMs,
      fromRound,
      fromMaxRounds,
      toMaxRounds: newMaxRounds,
      remainingHigh: remaining.high,
      remainingMedium: remaining.medium,
      ...(ownerNotesRelPath ? { hasOwnerNotes: true, ownerNotesPath: ownerNotesRelPath } : {}),
      fixerRole,
      reviewers: [...originLineup],
      ...(nextLeadReviewer ? { leadReviewer: nextLeadReviewer } : {})
    }

    const initialFixHandoff = buildFixHandoffForRound(focused.found ? focused.agent : current.coordinator?.agent)
    const initialFixPlanConfirmers =
      fixerRole === 'origin' && !isExplicitDesignProposal
        ? resolveFixPlanConfirmers(
            {
              leadReviewer: nextLeadReviewer,
              expected: originLineup,
              originReviewers: originLineup,
              launched: nextLaunched,
              findingsLedger: diskLedger ?? undefined,
              manualContinueRound: nextRound,
              round: nextRound
            },
            diskLedger
          )
        : []
    const initialFixPlanConfirmation: CrFixPlanConfirmationState | undefined =
      fixerRole === 'origin' && initialFixPlanConfirmers.length > 0
        ? {
            phase: 'pending',
            attempt: 1,
            maxAttempts: MAX_FIX_PLAN_ATTEMPTS,
            confirmers: initialFixPlanConfirmers,
            planPath: path.join(roundDir, FIX_PLAN_FILENAME),
            ...(remaining.issueIds.length > 0 ? { targetIssueIds: [...remaining.issueIds] } : {}),
            approvals: initialFixPlanConfirmers.map(slot => ({
              slotId: slot,
              agent: baseAgentOf(slot),
              approvalPath: path.join(roundDir, resolveFixPlanApprovalFileName(slot))
            })),
            startedAt: nowMs
          }
        : undefined

    const applyContinueState = (target: Run) => {
      if (!target.startedAt) target.startedAt = nowMs
      target.activeRoundStartedAt = nowMs
      target.round = nextRound
      target.maxRounds = newMaxRounds
      target.manualContinueRound = nextRound
      target.convergenceLocked = true
      target.previousBlockingCount = remaining.total
      target.manualExtensions = [...(Array.isArray(target.manualExtensions) ? target.manualExtensions : []), extensionEntry]
      if (ownerNotesRelPath) target.ownerNotesPath = ownerNotesRelPath
      else delete target.ownerNotesPath
      target.fixPlan = structuredClone(nextFixPlan)
      target.allowDirectFixAndReReview = true
      target.autoFixAndReReview = true
      target.fixWithReviewer = nextFixPlan.executor === 'reviewer'
      target.allowPassAtMaxRoundsWithoutMediumOrHigh = Boolean(options.config.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh)
      target.autoCloseCompletedSessions = options.config.reviewPolicy.autoCloseCompletedSessions
      target.expected = [...originLineup]
      target.originReviewers = [...originLineup]
      if (nextLeadReviewer) target.leadReviewer = nextLeadReviewer
      else delete target.leadReviewer
      if (nextArchLenses && Object.keys(nextArchLenses).length > 0) target.architectureLenses = structuredClone(nextArchLenses)
      else delete target.architectureLenses
      target.dispatchMode = 'orchestrated'
      target.dispatchSettled = false
      target.ownerPid = process.pid
      target.ownerInstanceId = PROCESS_INSTANCE_ID
      target.ownerStartedAt = PROCESS_STARTED_AT
      if (archivedHistory.length > 0) target.fixHistory = structuredClone(archivedHistory)
      if (refreshedDesignDocs && refreshedDesignDocs.length > 0) {
        target.designDocs = structuredClone(refreshedDesignDocs)
      }
      if (initialFixPlanConfirmation) {
        target.fixPlanConfirmation = structuredClone(initialFixPlanConfirmation)
        delete target.fixHandoff
      } else {
        target.fixHandoff = structuredClone(initialFixHandoff)
        delete target.fixPlanConfirmation
      }
      target.launched = structuredClone(nextLaunched)
      if (diskLedger) target.findingsLedger = structuredClone(diskLedger)
      delete target.dedupedFindings
      delete target.stopRequestedAt
      delete target.stopReason
      delete target.stopCoordinatorDelivery
      delete target.stopCoordinatorError
      delete target.stopNotifiedAgents
      delete target.stalledAt
      delete target.stalledReason
      delete target.convergenceHalted
      delete target.completedAt
      delete target.directFixPatchCheckedAt
      delete target.sessionsClosedAt
      delete target.sessionsClosedCount
      delete target.userSignOff
      delete target.leadConfirmation
      if (!target.isBotHomeOnly && !nextLeadReviewer && originLineup.length >= 2) {
        target.architectureCrossReview = {
          phase: 'independent',
          round: nextRound,
          maxRounds: newMaxRounds,
          intraRound: true
        }
      } else {
        delete target.architectureCrossReview
      }
      delete target.fixedBy
      delete target.fixedByAgents
    }

    // Persist initial active state BEFORE dispatching so active Devin/Codex hooks and concurrent callers
    // immediately observe the run as active.
    let persistedRun: Run
    if (hasMetaOnDisk && !current.clientRequestId.startsWith('external-')) {
      persistedRun = mutateRunMeta(reportDir, (disk) => {
        if (
          typeof expectedPostReconcileRevision === 'number' &&
          Number.isSafeInteger(expectedPostReconcileRevision) &&
          disk.revision !== expectedPostReconcileRevision
        ) {
          throw Error('RUN_REVISION_CONFLICT: Review run changed concurrently. Refresh and retry.')
        }
        applyContinueState(disk)
        return true
      })
    } else {
      // Promote external coordinator-created round directory into a first-class managed run in-place.
      const promotedClientRequestId = current.clientRequestId.startsWith('external-')
        ? randomUUID()
        : current.clientRequestId
      const promoted = structuredClone(current)
      promoted.clientRequestId = promotedClientRequestId
      promoted.revision = Math.max(1, Number.isSafeInteger(promoted.revision) ? promoted.revision : 1)
      applyContinueState(promoted)
      summarize(promoted)
      if (hasMetaOnDisk) {
        persistedRun = mutateRunMeta(reportDir, (disk) => {
          if (
            typeof expectedPostReconcileRevision === 'number' &&
            Number.isSafeInteger(expectedPostReconcileRevision) &&
            disk.revision !== expectedPostReconcileRevision
          ) {
            throw Error('RUN_REVISION_CONFLICT: Review run changed concurrently. Refresh and retry.')
          }
          Object.assign(disk, promoted)
          return true
        })
      } else {
        saveRun(promoted, promoted.revision)
        persistedRun = promoted
      }
      const root = rootDir(true)
      const projectKey = path.basename(path.dirname(reportDir))
      const indexDir = safeDir(root, '.requests', true)
      const pointersDir = safeDir(root, '.workspaces', true)
      const locator = path.join(reportDir, 'request.json')
      const locatorJson = JSON.stringify({ projectKey, runId: promoted.runId, clientRequestId: promotedClientRequestId })
      atomicWriteFile(locator, locatorJson)
      atomicWriteFile(path.join(indexDir, requestKey(promotedClientRequestId)), locatorJson)
      const wsKey = workspaceKey({
        workspaceId: promoted.workspaceId,
        hostId: promoted.hostId,
        kind: promoted.kind,
        path: promoted.workspacePath
      })
      atomicWriteFile(path.join(pointersDir, `${wsKey}.json`), JSON.stringify({ clientRequestId: promotedClientRequestId }))
    }

    // Write clean active coordinator-state.json for Round N+1
    const fixQueueSlots = (persistedRun.fixHandoff?.queue ?? []).map(s => slotKeyOf(s))
    writeCoordinatorState(reportDir, {
      schemaVersion: 1,
      runId: persistedRun.runId,
      round: nextRound,
      maxRounds: newMaxRounds,
      projectDir: persistedRun.workspacePath,
      ...(persistedRun.previousRunId ? { previousRunId: persistedRun.previousRunId } : {}),
      reviewMode: persistedRun.reviewMode ?? 'code',
      phase: initialFixPlanConfirmation ? 'plan-confirming' : 'fixing',
      expectedReviewers: [...persistedRun.expected],
      expectedSlots: [...persistedRun.expected],
      ...(persistedRun.leadReviewer ? { leadReviewer: persistedRun.leadReviewer } : {}),
      ...(initialFixPlanConfirmation
        ? { fixPlanPath: `round-${nextRound}/${FIX_PLAN_FILENAME}`, fixPlanAttempt: 1 }
        : {}),
      ...(!initialFixPlanConfirmation && fixQueueSlots.length > 0
        ? { fixQueue: fixQueueSlots, activeFixSlot: fixQueueSlots[0] }
        : {}),
      ...(ownerNotesRelPath ? { ownerNotesPath: ownerNotesRelPath } : {}),
      updatedAt: nowMs
    })

    if (isPairedRemote) {
      const fedRes = await dispatchRemoteFederatedCoordinator({
        run: persistedRun,
        config: options.config,
        catalog: options.catalog,
        uiLocale,
        invoke: effectiveInvoke,
        reportDir,
        specFilename: `coordinator-continue-r${nextRound}.md`,
        receiptFilename: `receipt-coordinator-continue-r${nextRound}.json`,
        continuation: {
          previousRunId: current.runId,
          previousRound: fromRound,
          ...(current.remoteReportDir ? { remoteReportDir: current.remoteReportDir } : {}),
          ...(trimmedNote ? { ownerNote: trimmedNote } : {}),
          fixAndReReview: true,
          ...(diskLedger ? { previousLedgerSummary: summarizeLedgerForRemoteContinuation(diskLedger) } : {})
        }
      })
      const finalRemoteRun = mutateRunMeta(reportDir, (disk) => {
        disk.coordinator = structuredClone(fedRes.coordinator)
        if (fedRes.coordinatorDispatchId) disk.coordinatorDispatchId = fedRes.coordinatorDispatchId
        if (fedRes.orchestrationRunId) disk.orchestrationRunId = fedRes.orchestrationRunId
        if (disk.fixHandoff && fedRes.dispatchStatus === 'failed') {
          disk.fixHandoff.phase = 'failed'
          disk.fixHandoff.completedAt = Date.now()
          if (fedRes.dispatchError) disk.fixHandoff.error = fedRes.dispatchError
        }
        for (const item of disk.launched) {
          item.status = fedRes.dispatchStatus
          item.stage = fedRes.dispatchStatus === 'accepted' ? 'promptDelivered' : fedRes.dispatchStage
          if (fedRes.dispatchError) item.error = fedRes.dispatchError
          item.recovery = fedRes.receiptPath
        }
        disk.dispatchSettled = true
        return true
      })
      const snap = structuredClone(finalRemoteRun)
      try { options.notify?.(structuredClone(snap)) } catch { /* ignore */ }
      try { options.onSettled?.(structuredClone(snap)) } catch { /* ignore */ }
      return snap
    }

    // Dispatch continuation coordinator spec using the pre-probed focused session (Strategy 1a / 1b / 2).
    const continueSpecPath = path.join(reportDir, `coordinator-continue-r${nextRound}.md`)
    const writeContinueSpec = (reusedExisting: boolean, coordAgent?: AgentId) => {
      atomicWriteFile(
        continueSpecPath,
        buildContinuationCoordinatorSpecMarkdown(persistedRun, options.config, options.catalog, uiLocale, {
          fromRound,
          fromMaxRounds,
          nextRound,
          newMaxRounds,
          roundDir,
          previousLedgerPath: prevLedgerPath,
          previousReportPaths,
          remainingHigh: remaining.high,
          remainingMedium: remaining.medium,
          ...(ownerNotesAbsPath ? { ownerNotesPath: ownerNotesAbsPath } : {}),
          reusedExisting,
          coordinatorAgent: coordAgent,
          fixPlan: nextFixPlan,
          platform: effectivePlatform
        })
      )
    }

    const bin = resolveOrcaCliBin()
    const safeProject = sanitizeInlineRepoValue(persistedRun.project, 80) || 'project'
    const safeBranch = sanitizeInlineRepoValue(persistedRun.branch, 80)
    const promptTitle = `[CR +1 R${nextRound}/${newMaxRounds}] ${safeProject}${safeBranch ? ' (' + safeBranch + ')' : ''}`
    const coordPrompt = `${promptTitle} — Read and execute the ReviewDock manual +1 continuation brief at ${continueSpecPath}`
    const receiptPath = path.join(reportDir, `receipt-coordinator-continue-r${nextRound}.json`)

    let dispatched = false
    let finalCoordinator = persistedRun.coordinator
    let updatedFixHandoff = persistedRun.fixHandoff
    let dispatchStatus: AgentResult['status'] = 'accepted'
    let dispatchStage: AgentResult['stage'] = 'promptDelivered'
    let dispatchError: string | undefined

    if (focused.found && focused.surface === 'chat' && focused.handle) {
      if (fixerRole === 'origin' && focused.agent) {
        updatedFixHandoff = buildFixHandoffForRound(focused.agent)
      }
      writeContinueSpec(true, focused.agent)
      const sendArgs = [
        'agent', 'send',
        '--environment', 'local',
        '--id', focused.handle,
        '--text', coordPrompt,
        '--json'
      ]
      const { result, attempts } = await sendNativeChat(effectiveInvoke, bin, persistedRun.workspacePath, sendArgs, focused.handle)
      atomicWriteFile(receiptPath, JSON.stringify({ strategy: 'focused-chat', bin, cwd: persistedRun.workspacePath, ...attempts[0], attempts, result }))
      if (result.state !== 'refused') {
        const accepted = result.state === 'accepted'
        const queued = accepted && /^queued(?:$|[_-])/.test(result.delivery ?? '')
        finalCoordinator = {
          strategy: 'focused-chat',
          reusedExisting: true,
          ...(focused.agent ? { agent: focused.agent } : {}),
          handle: focused.handle,
          launchSurface: 'chat',
          specPath: continueSpecPath,
          ...(result.requestId ? { sendRequestId: result.requestId } : {}),
          ...(result.delivery ? { sendDelivery: result.delivery } : {}),
          ...(accepted && !queued ? { deliveredAt: Date.now() } : {})
        }
        dispatchStatus = queued ? 'pending' : accepted ? 'accepted' : 'unknown'
        dispatchStage = queued ? 'queued' : accepted ? 'promptDelivered' : 'submitting'
        if (!accepted) dispatchError = 'Continuation coordinator delivery is unconfirmed.'
        dispatched = true
      }
    }

    if (!dispatched && focused.found && focused.surface === 'terminal' && focused.handle) {
      if (fixerRole === 'origin' && focused.agent) {
        updatedFixHandoff = buildFixHandoffForRound(focused.agent)
      }
      writeContinueSpec(true, focused.agent)
      const sendArgs = [
        'terminal', 'send',
        '--environment', 'local',
        '--terminal', focused.handle,
        '--text', coordPrompt,
        '--enter',
        '--wait-submit', '10',
        '--json'
      ]
      const { result, attempts } = await sendAgentTerminal(effectiveInvoke, bin, persistedRun.workspacePath, sendArgs, focused.handle)
      atomicWriteFile(receiptPath, JSON.stringify({ strategy: 'focused-terminal', bin, cwd: persistedRun.workspacePath, ...attempts[0], attempts, result }))
      if (result.state !== 'refused') {
        const accepted = result.state === 'accepted'
        const queued = accepted && /^queued(?:$|[_-])/.test(result.delivery ?? '')
        finalCoordinator = {
          strategy: 'focused-terminal',
          reusedExisting: true,
          ...(focused.agent ? { agent: focused.agent } : {}),
          handle: focused.handle,
          launchSurface: 'terminal',
          specPath: continueSpecPath,
          ...(result.requestId ? { sendRequestId: result.requestId } : {}),
          ...(result.delivery ? { sendDelivery: result.delivery } : {}),
          ...(accepted && !queued ? { deliveredAt: Date.now() } : {})
        }
        dispatchStatus = queued ? 'pending' : accepted ? 'accepted' : 'unknown'
        dispatchStage = queued ? 'queued' : accepted ? 'promptDelivered' : 'submitting'
        if (!accepted) dispatchError = 'Continuation coordinator terminal delivery is unconfirmed.'
        dispatched = true
      }
    }

    if (!dispatched && fixerRole === 'origin') {
      // Fail-closed: origin fixer mode MUST NEVER silently fall back to launching a new session as origin.
      dispatchStatus = 'failed'
      dispatchStage = 'submitting'
      dispatchError = continueFixIneligibleMessage('no-origin-session', uiLocale)
    } else if (!dispatched) {
      // Strategy 2 fallback (strictly for reviewer self-fix orchestration): launch ONE Orca coordinator session cleanly.
      let coordItem = persistedRun.launched[0]
      if (effectiveCliProbe && persistedRun.launched.length >= 2 && !effectiveCliProbe(coordItem.agent)) {
        const avail = persistedRun.launched.slice(1).find(x => Boolean(effectiveCliProbe(x.agent)))
        if (avail) coordItem = avail
      }
      const coordSlot = slotKeyOf(coordItem)
      const coordAgent = coordItem.agent
      writeContinueSpec(false, coordAgent)
      const coordSettings =
        coordItem.effective && Object.keys(coordItem.effective).length > 0
          ? coordItem.effective
          : launchSettings(coordSlot, options.config, options.catalog)
      const launchArgs = [
        'agent', 'launch',
        '--environment', 'local',
        '--worktree', toWorktreeSelector(persistedRun.workspaceId),
        '--agent', coordAgent
      ]
      const coordCliArgs = resolveOrchestrationModelEffortArgs(coordSlot, coordSettings.model, coordSettings.effort)
      if (coordCliArgs.model) launchArgs.push('--model', coordCliArgs.model)
      if (coordCliArgs.effort) launchArgs.push('--effort', coordCliArgs.effort)
      launchArgs.push('--prompt', coordPrompt, '--json')

      type ProcessFailure = Error & { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string }
      let stdout = '', stderr = '', failure: ProcessFailure | undefined
      try { ({ stdout, stderr } = await effectiveInvoke(bin, launchArgs, persistedRun.workspacePath)) }
      catch (err) { failure = err as ProcessFailure; stdout = failure?.stdout || ''; stderr = failure?.stderr || '' }

      atomicWriteFile(
        receiptPath,
        JSON.stringify({ strategy: 'launched-session', selectedCoordinatorSlot: coordSlot, bin, args: launchArgs, cwd: persistedRun.workspacePath, stdout, stderr, error: failure?.message })
      )
      const receipt = parseLaunchReceipt(stdout || stderr)
      const missingTerminalCli = Boolean(
        !failure &&
        receipt.status === 'accepted' &&
        receipt.launchSurface === 'terminal' &&
        effectiveCliProbe &&
        !effectiveCliProbe(coordAgent)
      )
      finalCoordinator = {
        strategy: 'launched-session',
        reusedExisting: false,
        agent: coordAgent,
        ...(receipt.launchRef ? { handle: receipt.launchRef } : {}),
        ...(receipt.launchSurface === 'chat' || receipt.launchSurface === 'terminal' ? { launchSurface: receipt.launchSurface } : {}),
        specPath: continueSpecPath,
        ...(receipt.status === 'accepted' && !missingTerminalCli ? { deliveredAt: Date.now() } : {}),
        ...(missingTerminalCli ? { note: 'cli-missing' } : {})
      }
      if (missingTerminalCli) {
        dispatchStatus = 'failed'
        dispatchStage = 'cliExited'
        dispatchError = reviewDocStrings(uiLocale).missingTerminalCliError(coordAgent)
      } else if (failure) {
        const timedOut = failure.killed || failure.signal || failure.code === 'ETIMEDOUT' || failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        const knownFailure = failure.code === 'ENOENT' ||
          (!timedOut && /"code"\s*:\s*"(invalid_params|invalid_argument|incompatible_runtime|permission_denied)"/.test(stdout + stderr) && !receipt.operationId && !receipt.launchRef)
        dispatchStatus = knownFailure ? 'failed' : 'unknown'
        dispatchStage = receipt.stage || 'submitting'
        dispatchError = (stderr || failure.message).slice(0, 1000)
      } else {
        dispatchStatus = receipt.status ?? 'unknown'
        dispatchStage = receipt.status === 'accepted' ? 'promptDelivered' : (receipt.stage || 'submitting')
        if (receipt.error && receipt.status !== 'accepted') dispatchError = receipt.error
      }
    }

    const finalRun = mutateRunMeta(reportDir, (disk) => {
      if (finalCoordinator) disk.coordinator = structuredClone(finalCoordinator)
      if (initialFixPlanConfirmation) {
        if (dispatchStatus === 'failed' && disk.fixPlanConfirmation) {
          disk.fixPlanConfirmation.phase = 'failed'
          disk.fixPlanConfirmation.completedAt = Date.now()
          if (dispatchError) disk.fixPlanConfirmation.error = dispatchError
        }
      } else if (updatedFixHandoff) {
        disk.fixHandoff = structuredClone(updatedFixHandoff)
        if (dispatchStatus === 'failed') {
          disk.fixHandoff.phase = 'failed'
          disk.fixHandoff.completedAt = Date.now()
          if (dispatchError) disk.fixHandoff.error = dispatchError
        }
      }
      const preFixActive = Boolean(dispatchStatus !== 'failed' && (initialFixPlanConfirmation || updatedFixHandoff))
      for (const item of disk.launched) {
        if (preFixActive) {
          item.status = dispatchStatus === 'accepted' ? 'accepted' : dispatchStatus
          item.stage = 'queued'
          delete item.startedAt
        } else {
          item.status = dispatchStatus
          item.stage = dispatchStage
        }
        if (dispatchError) item.error = dispatchError
        item.recovery = receiptPath
      }
      disk.dispatchSettled = true
      return true
    })

    const snap = structuredClone(finalRun)
    try { options.notify?.(structuredClone(snap)) } catch { /* ignore */ }
    try { options.onSettled?.(structuredClone(snap)) } catch { /* ignore */ }
    return snap
  } finally {
    continueLock.release()
  }
}

export const MAX_OWNER_NOTE_BYTES = 16 * 1024

export function normalizeOwnerContinueNote(raw: unknown): string {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') {
    throw Error('INVALID_OWNER_NOTE: ownerNote must be a string.')
  }
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\x00/g, '').trim()
  if (Buffer.byteLength(normalized, 'utf8') > MAX_OWNER_NOTE_BYTES) {
    throw Error(`OWNER_NOTE_TOO_LONG: Owner supplementary note exceeds the ${MAX_OWNER_NOTE_BYTES / 1024} KiB limit.`)
  }
  return normalized
}

export type ContinueNextRoundOptions = {
  run: Run
  config: CrConfig
  catalog: CrCatalog
  ownerNote?: string
  uiLocale?: SupportedUiLocale
  expectedRevision?: number
  signal?: AbortSignal
  notify?: (run: Run) => void
  onSettled?: (run: Run) => void
  execute?: Execute
  resolveAgentCliBin?: (agent: AgentId) => string | null
  platform?: NodeJS.Platform
  now?: Date
}

function continueNextRoundIneligibleMessage(
  reason: NonNullable<ReturnType<typeof evaluateContinueNextRound>['reason']>,
  uiLocale: SupportedUiLocale
): string {
  const str = reviewDocStrings(uiLocale)
  if (typeof str.continueNextRoundIneligibleError === 'function') {
    return str.continueNextRoundIneligibleError(reason)
  }
  switch (reason) {
    case 'bot-home-readonly':
      return 'Bot Home review mode is strictly single-round read-only and cannot continue to another round.'
    case 'auto-fix-enabled':
      return 'Automatic fix is enabled for this run; use Fix & re-review (+1 round) instead.'
    case 'run-active':
      return 'A review run is currently active. Wait for it to settle before continuing.'
    case 'incomplete-run':
      return 'This round is incomplete or unparsed. Use Retry instead of continuing to the next round.'
    default:
      return 'Cannot continue to the next round for this run.'
  }
}

/**
 * In-place manual read-only next-round continuation (`cr.continueNextRound`) for BOTH
 * Code Mode and Architecture Mode when `autoFix = false` (read-only) and NOT `bot-home-readonly`.
 *
 * Strictly enforces:
 * - NEVER mutates `~/.orca/cr-models.json`.
 * - Continues in-place inside `reportDir/round-<nextRound>/`, preserving `findings-ledger.json`
 *   (stable `RD-NNN` IDs, `actor === 'user'` triage decisions, Lead curation history) and prior reports.
 * - Persists optional trimmed/bounded `ownerNote` (`<= 16 KiB`) atomically to
 *   `round-<nextRound>/owner-notes.md` (`0o600`), NEVER interpolating raw user text into shell commands.
 * - Re-snapshots current workspace diff/state so manual owner edits made while paused are visible in Round `nextRound`.
 * - Dispatches Round `nextRound` strictly read-only (Architecture: full independent + peer cross-review + Lead;
 *   Code: independent + Lead), then pauses again for owner inspection.
 */
export async function continueNextRound(options: ContinueNextRoundOptions): Promise<Run> {
  const uiLocale: SupportedUiLocale = options.uiLocale ?? 'en'
  const effectivePlatform: NodeJS.Platform = options.platform ?? process.platform
  const effectiveInvoke: Execute = options.execute || execute
  const effectiveCliProbe =
    options.resolveAgentCliBin ??
    (effectiveInvoke === execute ? (agent: AgentId) => resolveAgentCliBin(agent, { platform: effectivePlatform }) : undefined)
  const trimmedNote = normalizeOwnerContinueNote(options.ownerNote)
  const reportDir = assertReportDirInsideRoot(options.run.reportDir)
  const continueLock = tryAcquireExclusiveLock(path.join(reportDir, '.continue.lock'), STATUS_LOCK_TTL_MS)
  if (!continueLock) {
    throw Error('A manual continuation is already in progress for this review run.')
  }

  try {
    const metaPath = path.join(reportDir, 'run-meta.json')
    const hasMetaOnDisk = Boolean(fs.lstatSync(metaPath, { throwIfNoEntry: false })?.isFile())
    let current: Run
    let expectedPostReconcileRevision: number | undefined
    if (hasMetaOnDisk) {
      const preDisk = readJson(metaPath) as Run
      if (
        typeof options.expectedRevision === 'number' &&
        Number.isSafeInteger(options.expectedRevision) &&
        preDisk.revision !== options.expectedRevision
      ) {
        throw Error('RUN_REVISION_CONFLICT: Review run changed concurrently. Refresh and retry.')
      }
      if (!options.run.clientRequestId.startsWith('external-')) {
        current = reconcileRunStatus(options.run.clientRequestId) ?? preDisk
      } else {
        current = preDisk
      }
      expectedPostReconcileRevision = current.revision
      const diskLedger = readFindingsLedger(reportDir)
      if (diskLedger) current.findingsLedger = diskLedger
      summarize(current)
    } else {
      current = structuredClone(options.run)
      const diskLedger = readFindingsLedger(reportDir)
      if (diskLedger) current.findingsLedger = diskLedger
      summarize(current)
    }

    const elig = evaluateContinueNextRound(current)
    if (!elig.eligible) {
      throw Error(continueNextRoundIneligibleMessage(elig.reason, uiLocale))
    }

    const nowDate = options.now || new Date()
    const nowMs = nowDate.getTime()
    const fromRound = Number.isSafeInteger(current.round) && current.round >= 1 ? current.round : 1
    const fromMaxRounds = Number.isSafeInteger(current.maxRounds) && current.maxRounds >= 1 ? current.maxRounds : 3
    const nextRound = elig.nextRound
    const newMaxRounds = elig.nextMaxRounds
    const roundDir = path.join(reportDir, `round-${nextRound}`)

    // Validate live editable lineup BEFORE freezing prior round snapshot or mutating disk state.
    const isPairedRemote =
      current.executionMode === 'paired-remote-federated' || isPairedRemoteHostId(current.hostId)
    const {
      nextLineup,
      nextLeadReviewer,
      architectureLenses: nextArchLenses,
      nextLaunched
    } = resolveContinuationLineup(current, options.config, options.catalog, roundDir, nowMs)
    if (isPairedRemote) {
      const envName =
        current.targetRuntime?.kind === 'paired-remote'
          ? current.targetRuntime.environmentName
          : current.hostId
      assertRemoteReviewersInstalled(nextLineup, options.catalog, envName)
    }

    fs.mkdirSync(roundDir, { recursive: true, mode: 0o700 })

    // Freeze Round N's read-only metadata & review-summary.md BEFORE overwriting root run-meta.json.
    try {
      freezePriorRoundSnapshot(current, reportDir, fromRound, nowMs)
      clearRoundIndexCache()
    } catch { /* non-fatal: legacy disk fallback still reconstructs prior round */ }

    // Snapshot Round N's finalized ledger so Round N+1 preserves all stable RD-NNN IDs & user decisions.
    const prevLedgerPath = path.join(roundDir, 'previous-ledger.json')
    const diskLedger = readFindingsLedger(reportDir) ?? current.findingsLedger ?? null
    if (diskLedger) {
      atomicWriteFile(prevLedgerPath, JSON.stringify(diskLedger, null, 2) + '\n')
    }

    // Refresh in-repo design docs (capturing manual edits while keeping external docs pinned)
    // and carry the latest proposal (preferring revised-proposal.md over proposal-brief.md) into round-<nextRound>/.
    const refreshedDesignDocs =
      !isPairedRemote && Array.isArray(current.designDocs) && current.designDocs.length > 0
        ? refreshInRepoDesignDocSnapshots(current.workspacePath, roundDir, current.designDocs, {
            platform: effectivePlatform
          })
        : current.designDocs
    const prevBriefCandidates = [
      path.join(reportDir, `round-${fromRound}`, 'revised-proposal.md'),
      path.join(reportDir, 'revised-proposal.md'),
      path.join(reportDir, `round-${fromRound}`, 'proposal-brief.md'),
      path.join(reportDir, 'proposal-brief.md')
    ]
    for (const cand of prevBriefCandidates) {
      try {
        const st = fs.lstatSync(cand, { throwIfNoEntry: false })
        if (st?.isFile() && st.size > 0) {
          fs.copyFileSync(cand, path.join(roundDir, 'proposal-brief.md'))
          break
        }
      } catch { /* ignore */ }
    }

    // Persist optional owner supplementary notes strictly as a 0o600 file on disk (NEVER in shell commands).
    let ownerNotesAbsPath: string | undefined
    let ownerNotesRelPath: string | undefined
    if (trimmedNote.length > 0) {
      ownerNotesRelPath = `round-${nextRound}/owner-notes.md`
      ownerNotesAbsPath = path.join(roundDir, 'owner-notes.md')
      const noteDoc = [
        `# Owner Supplementary Notes — Round ${nextRound}`,
        '',
        'Authoritative guidance, constraints, answers, or summary of manual edits provided by the owner before continuing this round:',
        '',
        trimmedNote,
        ''
      ].join('\n')
      atomicWriteFile(ownerNotesAbsPath, noteDoc)
    }

    const previousReportPaths: string[] = []
    for (const item of current.launched) {
      if (item.stage === 'reportReady' && item.reportPath) previousReportPaths.push(item.reportPath)
      if (item.crossReviewReady && item.crossReviewReportPath) previousReportPaths.push(item.crossReviewReportPath)
    }
    if (current.leadConfirmation?.phase === 'confirmed' && current.leadConfirmation.reportPath) {
      previousReportPaths.push(current.leadConfirmation.reportPath)
    }

    // Clear stale stop markers if any.
    for (const markerName of ['stop-requested.json', '.stop-requested']) {
      try { fs.rmSync(path.join(reportDir, markerName), { force: true }) } catch { /* ignore */ }
    }

    if (!isPairedRemote) {
      writePrepareTriageScript(reportDir)
    }

    // Re-snapshot current workspace diff/state so manual owner edits made while paused are reflected cleanly.
    const reviewMode: ReviewMode = current.reviewMode ?? 'code'
    const reviewScope: ReviewScopeMode = current.reviewScope ?? DEFAULT_REVIEW_SCOPE
    const refreshedScope = isPairedRemote
      ? {
          preview: {
            requestedScope: reviewScope,
            effectiveMode: reviewScope === 'conversation' ? ('conversation' as const) : ('remote' as const),
            isGit: true,
            hasUncommitted: false,
            hasBranchCommits: false,
            uncommittedCount: 0,
            branchCommitCount: 0,
            summary: current.resolvedScopeSummary || `Remote host (${current.targetRuntime?.kind === 'paired-remote' ? current.targetRuntime.environmentName : current.hostId}) — git scope resolved on remote host`,
            scopeToken: current.scopeToken || `remote:${current.hostId}:${reviewScope}:${reviewMode}`
          },
          promptText: `Remote host — resolve ${reviewScope} scope natively on remote host.`,
          headSha: current.headSha,
          baselineDigest: current.baselineDigest
        }
      : await resolveGitScopeAsync(
          current.workspacePath,
          reviewScope,
          current.workspaceId,
          reviewMode,
          { isBotHomeOnly: false }
        )

    const priorPlan = resolveEffectiveFixPlan(current)
    const archivedHistory = collectCycleFixHistory(current)
    const wasWritable = priorPlan.executor !== 'none' || archivedHistory.length > 0
    const remainingBefore = wasWritable ? countRemainingActionableBlocking(current) : null
    const originLineup = [...nextLineup]
    const liveAutoFix =
      typeof options.config.reviewPolicy.autoFixAndReReview === 'boolean'
        ? options.config.reviewPolicy.autoFixAndReReview
        : Boolean(options.config.reviewPolicy.allowDirectFixAndReReview)
    const liveFixWithReviewer = Boolean(options.config.reviewPolicy.fixWithReviewer)
    const nextStoredFixPlan: CrFixPlan =
      current.fixPlan?.reason === 'architecture-mode'
        ? structuredClone(current.fixPlan)
        : liveAutoFix
          ? resolveFixPlan({
              policy: {
                autoFixAndReReview: true,
                fixWithReviewer: liveFixWithReviewer
              },
              isGitWorkspace: Boolean(refreshedScope.preview.isGit),
              isDesignProposal: isExplicitDesignProposalRun(current),
              dispatchMode: 'orchestrated',
              coordinatorStrategy: liveFixWithReviewer ? 'launched-session' : 'focused-chat',
              coordinatorAgent: current.coordinator?.agent ?? baseAgentOf(originLineup[0]),
              reviewers: originLineup,
              reviewMode,
              isBotHomeOnly: false
            })
          : {
              executor: 'none',
              reason: 'policy-off',
              autoFixRequested: false,
              fixWithReviewerRequested: liveFixWithReviewer,
              hasIndependentReReview: false
            }

    const continuationEntry: CrManualContinuationEntry = {
      at: nowMs,
      fromRound,
      toRound: nextRound,
      fromMaxRounds,
      toMaxRounds: newMaxRounds,
      hasOwnerNotes: Boolean(ownerNotesRelPath),
      ...(ownerNotesRelPath ? { ownerNotesPath: ownerNotesRelPath } : {}),
      reviewers: [...originLineup],
      ...(nextLeadReviewer ? { leadReviewer: nextLeadReviewer } : {})
    }

    const applyNextRoundState = (target: Run) => {
      if (!target.startedAt) target.startedAt = nowMs
      target.activeRoundStartedAt = nowMs
      target.round = nextRound
      target.maxRounds = newMaxRounds
      target.manualContinueRound = nextRound
      target.manualContinuations = [
        ...(Array.isArray(target.manualContinuations) ? target.manualContinuations : []),
        continuationEntry
      ]
      if (ownerNotesRelPath) target.ownerNotesPath = ownerNotesRelPath
      else delete target.ownerNotesPath
      // Store live fixPlan & policy metadata while keeping this pass strictly read-only via manualContinuations + readOnlyRoundPlan.
      target.fixPlan = structuredClone(nextStoredFixPlan)
      target.allowDirectFixAndReReview = nextStoredFixPlan.executor !== 'none'
      target.autoFixAndReReview = liveAutoFix
      target.fixWithReviewer = liveAutoFix && liveFixWithReviewer
      target.allowPassAtMaxRoundsWithoutMediumOrHigh = Boolean(options.config.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh)
      target.autoCloseCompletedSessions = options.config.reviewPolicy.autoCloseCompletedSessions
      target.expected = [...originLineup]
      target.originReviewers = [...originLineup]
      if (nextLeadReviewer) target.leadReviewer = nextLeadReviewer
      else delete target.leadReviewer
      if (nextArchLenses && Object.keys(nextArchLenses).length > 0) target.architectureLenses = structuredClone(nextArchLenses)
      else delete target.architectureLenses
      target.dispatchMode = 'orchestrated'
      target.dispatchSettled = false
      target.ownerPid = process.pid
      target.ownerInstanceId = PROCESS_INSTANCE_ID
      target.ownerStartedAt = PROCESS_STARTED_AT
      target.scopeToken = refreshedScope.preview.scopeToken
      target.resolvedEffectiveMode = refreshedScope.preview.effectiveMode
      if (refreshedDesignDocs && refreshedDesignDocs.length > 0) {
        target.designDocs = structuredClone(refreshedDesignDocs)
      }
      if (refreshedScope.headSha) target.headSha = refreshedScope.headSha
      if (refreshedScope.baselineDigest) target.baselineDigest = refreshedScope.baselineDigest
      target.resolvedScopeSummary = refreshedScope.preview.summary
      if (archivedHistory.length > 0) target.fixHistory = structuredClone(archivedHistory)
      if (refreshedDesignDocs && refreshedDesignDocs.length > 0) {
        target.designDocs = structuredClone(refreshedDesignDocs)
      }
      target.launched = structuredClone(nextLaunched)
      if (diskLedger) target.findingsLedger = structuredClone(diskLedger)
      delete target.dedupedFindings
      if (wasWritable) {
        target.convergenceLocked = true
        if (remainingBefore) target.previousBlockingCount = remainingBefore.total
      } else {
        delete target.convergenceLocked
      }
      delete target.stopRequestedAt
      delete target.stopReason
      delete target.stopCoordinatorDelivery
      delete target.stopCoordinatorError
      delete target.stopNotifiedAgents
      delete target.stalledAt
      delete target.stalledReason
      delete target.convergenceHalted
      delete target.completedAt
      delete target.directFixPatchCheckedAt
      delete target.sessionsClosedAt
      delete target.sessionsClosedCount
      delete target.userSignOff
      delete target.leadConfirmation
      delete target.fixPlanConfirmation
      if (!target.isBotHomeOnly && !nextLeadReviewer && originLineup.length >= 2) {
        target.architectureCrossReview = {
          phase: 'independent',
          round: nextRound,
          maxRounds: newMaxRounds,
          intraRound: true
        }
      } else {
        delete target.architectureCrossReview
      }
      delete target.fixHandoff
      delete target.fixedBy
      delete target.fixedByAgents
    }

    let persistedRun: Run
    if (hasMetaOnDisk && !current.clientRequestId.startsWith('external-')) {
      persistedRun = mutateRunMeta(reportDir, (disk) => {
        if (
          typeof expectedPostReconcileRevision === 'number' &&
          Number.isSafeInteger(expectedPostReconcileRevision) &&
          disk.revision !== expectedPostReconcileRevision
        ) {
          throw Error('RUN_REVISION_CONFLICT: Review run changed concurrently. Refresh and retry.')
        }
        applyNextRoundState(disk)
        return true
      })
    } else {
      const promotedClientRequestId = current.clientRequestId.startsWith('external-')
        ? randomUUID()
        : current.clientRequestId
      const promoted = structuredClone(current)
      promoted.clientRequestId = promotedClientRequestId
      promoted.revision = Math.max(1, Number.isSafeInteger(promoted.revision) ? promoted.revision : 1)
      applyNextRoundState(promoted)
      summarize(promoted)
      if (hasMetaOnDisk) {
        persistedRun = mutateRunMeta(reportDir, (disk) => {
          if (
            typeof expectedPostReconcileRevision === 'number' &&
            Number.isSafeInteger(expectedPostReconcileRevision) &&
            disk.revision !== expectedPostReconcileRevision
          ) {
            throw Error('RUN_REVISION_CONFLICT: Review run changed concurrently. Refresh and retry.')
          }
          Object.assign(disk, promoted)
          return true
        })
      } else {
        saveRun(promoted, promoted.revision)
        persistedRun = promoted
      }
      const root = rootDir(true)
      const projectKey = path.basename(path.dirname(reportDir))
      const indexDir = safeDir(root, '.requests', true)
      const pointersDir = safeDir(root, '.workspaces', true)
      const locator = path.join(reportDir, 'request.json')
      const locatorJson = JSON.stringify({ projectKey, runId: promoted.runId, clientRequestId: promotedClientRequestId })
      atomicWriteFile(locator, locatorJson)
      atomicWriteFile(path.join(indexDir, requestKey(promotedClientRequestId)), locatorJson)
      const wsKey = workspaceKey({
        workspaceId: promoted.workspaceId,
        hostId: promoted.hostId,
        kind: promoted.kind,
        path: promoted.workspacePath
      })
      atomicWriteFile(path.join(pointersDir, `${wsKey}.json`), JSON.stringify({ clientRequestId: promotedClientRequestId }))
    }

    if (isPairedRemote) {
      const fedRes = await dispatchRemoteFederatedCoordinator({
        run: persistedRun,
        config: options.config,
        catalog: options.catalog,
        uiLocale,
        invoke: effectiveInvoke,
        reportDir,
        specFilename: `coordinator-continue-readonly-r${nextRound}.md`,
        receiptFilename: `receipt-coordinator-continue-readonly-r${nextRound}.json`,
        continuation: {
          previousRunId: current.runId,
          previousRound: fromRound,
          ...(current.remoteReportDir ? { remoteReportDir: current.remoteReportDir } : {}),
          ...(trimmedNote ? { ownerNote: trimmedNote } : {}),
          fixAndReReview: false,
          ...(diskLedger ? { previousLedgerSummary: summarizeLedgerForRemoteContinuation(diskLedger) } : {})
        }
      })
      const finalRemoteRun = mutateRunMeta(reportDir, (disk) => {
        disk.coordinator = structuredClone(fedRes.coordinator)
        if (fedRes.coordinatorDispatchId) disk.coordinatorDispatchId = fedRes.coordinatorDispatchId
        if (fedRes.orchestrationRunId) disk.orchestrationRunId = fedRes.orchestrationRunId
        for (const item of disk.launched) {
          item.status = fedRes.dispatchStatus
          item.stage = fedRes.dispatchStage
          if (fedRes.dispatchError) item.error = fedRes.dispatchError
          item.recovery = fedRes.receiptPath
        }
        disk.dispatchSettled = true
        return true
      })
      const snap = structuredClone(finalRemoteRun)
      try { options.notify?.(structuredClone(snap)) } catch { /* ignore */ }
      try { options.onSettled?.(structuredClone(snap)) } catch { /* ignore */ }
      return snap
    }

    // Write per-reviewer strictly read-only specs inside round-<nextRound>/ (referencing owner-notes.md by path only).
    // Always pass a read-only fixPlanOverride into reviewer specs so this pass never advertises an automatic fix phase,
    // while keeping Round 2+ regression convergence lock active when continuing from a previously writable run.
    const readOnlyRoundPlan: CrFixPlan = {
      executor: 'none',
      reason: 'policy-off',
      autoFixRequested: false,
      fixWithReviewerRequested: false,
      hasIndependentReReview: false
    }
    for (const item of persistedRun.launched) {
      const sKey = slotKeyOf(item)
      const specPath = path.join(roundDir, `spec-${sKey}.md`)
      atomicWriteFile(
        specPath,
        buildReviewSpecMarkdown(sKey, persistedRun, refreshedScope.promptText, item.reportPath, uiLocale, undefined, {
          readOnlyOverride: true,
          previousReports: previousReportPaths,
          ...(wasWritable ? { previousRunId: current.runId, previousLedger: diskLedger, sameScopeConfirmed: true } : {}),
          fixPlanOverride: readOnlyRoundPlan,
          ...(ownerNotesAbsPath ? { ownerNotesPath: ownerNotesAbsPath } : {}),
          platform: effectivePlatform
        })
      )
    }

    writeCoordinatorState(reportDir, {
      schemaVersion: 1,
      runId: persistedRun.runId,
      round: nextRound,
      maxRounds: newMaxRounds,
      projectDir: persistedRun.workspacePath,
      ...(persistedRun.previousRunId ? { previousRunId: persistedRun.previousRunId } : {}),
      reviewMode,
      phase: 'collecting',
      expectedReviewers: [...persistedRun.expected],
      expectedSlots: [...persistedRun.expected],
      ...(persistedRun.leadReviewer ? { leadReviewer: persistedRun.leadReviewer } : {}),
      ...(ownerNotesRelPath ? { ownerNotesPath: ownerNotesRelPath } : {}),
      updatedAt: nowMs
    })

    const continueSpecPath = path.join(reportDir, `coordinator-continue-readonly-r${nextRound}.md`)
    const writeReadOnlySpec = (reusedExisting: boolean, coordAgent?: AgentId) => {
      atomicWriteFile(
        continueSpecPath,
        buildReadOnlyContinuationCoordinatorSpecMarkdown(persistedRun, options.config, options.catalog, uiLocale, {
          fromRound,
          fromMaxRounds,
          nextRound,
          newMaxRounds,
          roundDir,
          previousLedgerPath: prevLedgerPath,
          previousReportPaths,
          ...(ownerNotesAbsPath ? { ownerNotesPath: ownerNotesAbsPath } : {}),
          resolvedScopeSummary: refreshedScope.preview.summary,
          regressionLock: wasWritable,
          reusedExisting,
          coordinatorAgent: coordAgent,
          platform: effectivePlatform
        })
      )
    }

    const bin = resolveOrcaCliBin()
    const focused = await detectFocusedConversation(persistedRun, effectiveInvoke, options.signal, {
      allowHostProfileLookup: effectiveInvoke === execute
    })
    const safeProject = sanitizeInlineRepoValue(persistedRun.project, 80) || 'project'
    const safeBranch = sanitizeInlineRepoValue(persistedRun.branch, 80)
    const promptTitle = `[CR R${nextRound}/${newMaxRounds}] ${safeProject}${safeBranch ? ' (' + safeBranch + ')' : ''}`
    const coordPrompt = `${promptTitle} — Read and execute the ReviewDock read-only continuation brief at ${continueSpecPath}`
    const receiptPath = path.join(reportDir, `receipt-coordinator-continue-readonly-r${nextRound}.json`)

    let dispatched = false
    let finalCoordinator = persistedRun.coordinator
    let dispatchStatus: AgentResult['status'] = 'accepted'
    let dispatchStage: AgentResult['stage'] = 'promptDelivered'
    let dispatchError: string | undefined

    if (focused.found && focused.surface === 'chat' && focused.handle) {
      writeReadOnlySpec(true, focused.agent)
      const sendArgs = [
        'agent', 'send',
        '--environment', 'local',
        '--id', focused.handle,
        '--text', coordPrompt,
        '--json'
      ]
      const { result, attempts } = await sendNativeChat(effectiveInvoke, bin, persistedRun.workspacePath, sendArgs, focused.handle)
      atomicWriteFile(receiptPath, JSON.stringify({ strategy: 'focused-chat', bin, cwd: persistedRun.workspacePath, ...attempts[0], attempts, result }))
      if (result.state !== 'refused') {
        const accepted = result.state === 'accepted'
        const queued = accepted && /^queued(?:$|[_-])/.test(result.delivery ?? '')
        finalCoordinator = {
          strategy: 'focused-chat',
          reusedExisting: true,
          ...(focused.agent ? { agent: focused.agent } : {}),
          handle: focused.handle,
          launchSurface: 'chat',
          specPath: continueSpecPath,
          ...(result.requestId ? { sendRequestId: result.requestId } : {}),
          ...(result.delivery ? { sendDelivery: result.delivery } : {}),
          ...(accepted && !queued ? { deliveredAt: Date.now() } : {})
        }
        dispatchStatus = queued ? 'pending' : accepted ? 'accepted' : 'unknown'
        dispatchStage = queued ? 'queued' : accepted ? 'promptDelivered' : 'submitting'
        if (!accepted) dispatchError = 'Continuation coordinator delivery is unconfirmed.'
        dispatched = true
      }
    }

    if (!dispatched && focused.found && focused.surface === 'terminal' && focused.handle) {
      writeReadOnlySpec(true, focused.agent)
      const sendArgs = [
        'terminal', 'send',
        '--environment', 'local',
        '--terminal', focused.handle,
        '--text', coordPrompt,
        '--enter',
        '--wait-submit', '10',
        '--json'
      ]
      const { result, attempts } = await sendAgentTerminal(effectiveInvoke, bin, persistedRun.workspacePath, sendArgs, focused.handle)
      atomicWriteFile(receiptPath, JSON.stringify({ strategy: 'focused-terminal', bin, cwd: persistedRun.workspacePath, ...attempts[0], attempts, result }))
      if (result.state !== 'refused') {
        const accepted = result.state === 'accepted'
        const queued = accepted && /^queued(?:$|[_-])/.test(result.delivery ?? '')
        finalCoordinator = {
          strategy: 'focused-terminal',
          reusedExisting: true,
          ...(focused.agent ? { agent: focused.agent } : {}),
          handle: focused.handle,
          launchSurface: 'terminal',
          specPath: continueSpecPath,
          ...(result.requestId ? { sendRequestId: result.requestId } : {}),
          ...(result.delivery ? { sendDelivery: result.delivery } : {}),
          ...(accepted && !queued ? { deliveredAt: Date.now() } : {})
        }
        dispatchStatus = queued ? 'pending' : accepted ? 'accepted' : 'unknown'
        dispatchStage = queued ? 'queued' : accepted ? 'promptDelivered' : 'submitting'
        if (!accepted) dispatchError = 'Continuation coordinator terminal delivery is unconfirmed.'
        dispatched = true
      }
    }

    if (!dispatched) {
      let coordItem = persistedRun.launched[0]
      if (effectiveCliProbe && persistedRun.launched.length >= 2 && !effectiveCliProbe(coordItem.agent)) {
        const avail = persistedRun.launched.slice(1).find(x => Boolean(effectiveCliProbe(x.agent)))
        if (avail) coordItem = avail
      }
      const coordSlot = slotKeyOf(coordItem)
      const coordAgent = coordItem.agent
      writeReadOnlySpec(false, coordAgent)
      const coordSettings =
        coordItem.effective && Object.keys(coordItem.effective).length > 0
          ? coordItem.effective
          : launchSettings(coordSlot, options.config, options.catalog)
      const launchArgs = [
        'agent', 'launch',
        '--environment', 'local',
        '--worktree', toWorktreeSelector(persistedRun.workspaceId),
        '--agent', coordAgent
      ]
      const coordCliArgs = resolveOrchestrationModelEffortArgs(coordSlot, coordSettings.model, coordSettings.effort)
      if (coordCliArgs.model) launchArgs.push('--model', coordCliArgs.model)
      if (coordCliArgs.effort) launchArgs.push('--effort', coordCliArgs.effort)
      launchArgs.push('--prompt', coordPrompt, '--json')

      type ProcessFailure = Error & { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string }
      let stdout = '', stderr = '', failure: ProcessFailure | undefined
      try { ({ stdout, stderr } = await effectiveInvoke(bin, launchArgs, persistedRun.workspacePath)) }
      catch (err) { failure = err as ProcessFailure; stdout = failure?.stdout || ''; stderr = failure?.stderr || '' }

      atomicWriteFile(
        receiptPath,
        JSON.stringify({ strategy: 'launched-session', selectedCoordinatorSlot: coordSlot, bin, args: launchArgs, cwd: persistedRun.workspacePath, stdout, stderr, error: failure?.message })
      )
      const receipt = parseLaunchReceipt(stdout || stderr)
      const missingTerminalCli = Boolean(
        !failure &&
        receipt.status === 'accepted' &&
        receipt.launchSurface === 'terminal' &&
        effectiveCliProbe &&
        !effectiveCliProbe(coordAgent)
      )
      finalCoordinator = {
        strategy: 'launched-session',
        reusedExisting: false,
        agent: coordAgent,
        ...(receipt.launchRef ? { handle: receipt.launchRef } : {}),
        ...(receipt.launchSurface === 'chat' || receipt.launchSurface === 'terminal' ? { launchSurface: receipt.launchSurface } : {}),
        specPath: continueSpecPath,
        ...(receipt.status === 'accepted' && !missingTerminalCli ? { deliveredAt: Date.now() } : {}),
        ...(missingTerminalCli ? { note: 'cli-missing' } : {})
      }
      if (missingTerminalCli) {
        dispatchStatus = 'failed'
        dispatchStage = 'cliExited'
        dispatchError = reviewDocStrings(uiLocale).missingTerminalCliError(coordAgent)
      } else if (failure) {
        const timedOut = failure.killed || failure.signal || failure.code === 'ETIMEDOUT' || failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        const knownFailure = failure.code === 'ENOENT' ||
          (!timedOut && /"code"\s*:\s*"(invalid_params|invalid_argument|incompatible_runtime|permission_denied)"/.test(stdout + stderr) && !receipt.operationId && !receipt.launchRef)
        dispatchStatus = knownFailure ? 'failed' : 'unknown'
        dispatchStage = receipt.stage || 'submitting'
        dispatchError = (stderr || failure.message).slice(0, 1000)
      } else {
        dispatchStatus = receipt.status ?? 'unknown'
        dispatchStage = receipt.status === 'accepted' ? 'promptDelivered' : (receipt.stage || 'submitting')
        if (receipt.error && receipt.status !== 'accepted') dispatchError = receipt.error
      }
    }

    const finalRun = mutateRunMeta(reportDir, (disk) => {
      if (finalCoordinator) disk.coordinator = structuredClone(finalCoordinator)
      for (const item of disk.launched) {
        item.status = dispatchStatus
        item.stage = dispatchStage
        if (dispatchError) item.error = dispatchError
        item.recovery = receiptPath
      }
      disk.dispatchSettled = true
      return true
    })

    const snap = structuredClone(finalRun)
    try { options.notify?.(structuredClone(snap)) } catch { /* ignore */ }
    try { options.onSettled?.(structuredClone(snap)) } catch { /* ignore */ }
    return snap
  } finally {
    continueLock.release()
  }
}
