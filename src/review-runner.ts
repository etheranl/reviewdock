import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_AGENT_ORDER, DEFAULT_REVIEW_SCOPE, inferSpeedFromModelId, isReviewScopeMode } from './config'
import { deduplicateFindings, extractStructuredFindings, normalizeWorkspaceRelativePath } from './findings'
import { tryAcquireExclusiveLock } from './lock'
import type {
  AgentId,
  CrCatalog,
  CrConfig,
  CrConvergenceHalt,
  CrCoordinatorInfo,
  CrFixHandoffState,
  CrFixHistoryEntry,
  CrFixStep,
  CrGateReason,
  CrGateVerdict,
  CrReadReportResult,
  CrReportDocEntry,
  CrReviewAgentLaunchResult as AgentResult,
  CrReviewLaunchResult as Run,
  CrReviewPolicy,
  CrRunGate,
  CrScopePreview,
  CrStopReviewResult,
  CrStructuredFinding,
  FixDecisionStatus,
  LaunchCapability,
  LaunchSettings,
  LiveAgentState,
  ReportFindingsSummary,
  ReviewerSelection,
  ReviewScopeMode,
  ReviewVerdict,
  SessionCloseStatus,
  StopCoordinatorDelivery,
  SupportedUiLocale
} from './protocol'

const exec = promisify(execFile)

export const STATUS_LOCK_TTL_MS = 30_000
export const FINALIZE_LOCK_TTL_MS = 180_000
const DEFAULT_FIX_IDLE_GRACE_MS = 2 * 60 * 1000
const DEFAULT_FIX_STALE_MS = 30 * 60 * 1000

function resolveFixIdleGraceMs(): number {
  const raw = process.env.CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS?.trim()
  if (raw) {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) return n
  }
  return DEFAULT_FIX_IDLE_GRACE_MS
}

function resolveFixStaleMs(): number {
  const raw = process.env.CR_MODEL_SWITCHER_FIX_STALE_MS?.trim()
  if (raw) {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) return n
  }
  return DEFAULT_FIX_STALE_MS
}

export const REPORT_LANGUAGE_NAMES: Record<SupportedUiLocale, string> = {
  en: 'English',
  zh: 'Simplified Chinese (简体中文)',
  'zh-Hant': 'Traditional Chinese (繁體中文)',
  ko: 'Korean (한국어)',
  ja: 'Japanese (日本語)',
  es: 'Spanish (Español)',
  fr: 'French (Français)',
  pt: 'Portuguese (Português)',
  ru: 'Russian (Русский)',
  tr: 'Turkish (Türkçe)',
  de: 'German (Deutsch)'
}

export type FocusedWorkspaceInfo = {
  workspaceId: string; path: string; displayName: string; project: string; branch: string
  kind: 'folder' | 'worktree'; hostId: string
}
const orcaAgent = (effort: boolean): LaunchCapability => ({ route: 'agent', model: true, effort, variant: true, fast: false, serviceTier: false })
export const launchCapabilities: Record<AgentId, LaunchCapability> = {
  codex: { route: 'agent', model: true, effort: true, variant: false, fast: false, serviceTier: false },
  devin: { route: 'agent', model: true, effort: false, variant: true, fast: false, serviceTier: false },
  claude: orcaAgent(true), antigravity: orcaAgent(true), pi: orcaAgent(true),
  cursor: orcaAgent(false), opencode: orcaAgent(false),
  'mimo-code': { route: 'agent', model: false, effort: false, variant: false, fast: false, serviceTier: false }
}

export function resolveOrcaCliBin() {
  return process.env.CR_MODEL_SWITCHER_ORCA_BIN || process.env.ORCA_CLI_COMMAND ||
    (fs.existsSync('/Applications/Orca.app/Contents/Resources/bin/orca') ? '/Applications/Orca.app/Contents/Resources/bin/orca' : 'orca')
}

function sameFile(a: fs.Stats, b: fs.Stats) { return a.dev === b.dev && a.ino === b.ino }

export function validateProjectReviewPath(raw: string, botHomes: string[] = []): { ok: true; resolved: string } | { ok: false; reason: string } {
  try {
    if (!path.isAbsolute(raw)) throw Error('Target path must be an absolute directory')
    const resolved = fs.realpathSync(raw)
    const target = fs.statSync(resolved)
    if (!target.isDirectory()) throw Error('Target path must be a directory')
    const home = os.homedir()
    if (sameFile(target, fs.statSync(home)) || resolved === path.parse(resolved).root) throw Error('Select a specific project directory')
    const blocked = ['/tmp', '/var/tmp', '/var/folders', path.join(home, '.orca/bots'), path.join(home, '.codex'), path.join(home, 'orca/workspaces'), ...botHomes]
    const roots = blocked.map(p => fs.statSync(p, { throwIfNoEntry: false })).filter((s): s is fs.Stats => !!s)
    for (let p = resolved; p !== path.dirname(p); p = path.dirname(p)) {
      const parent = fs.statSync(p)
      if (roots.some(root => sameFile(root, parent))) throw Error('Target lies inside a temporary directory, internal workspace, or Bot Home')
    }
    return { ok: true, resolved }
  } catch (err) { return { ok: false, reason: String(err) } }
}

type WorkspaceRow = { id: string; name: string; path: string; kind: 'folder' | 'worktree'; hostId: string | null; project?: string | null; branch: string | null }
export function selectWorkspace(ctx: { workspaceId?: string; displayName: string; branch: string }, list: { workspaces: WorkspaceRow[]; truncated: boolean }): FocusedWorkspaceInfo {
  const matches = list.workspaces.filter(w => ctx.workspaceId ? w.id === ctx.workspaceId :
    ctx.displayName && w.name === ctx.displayName && (w.branch || '') === ctx.branch)
  if (list.truncated || matches.length !== 1) throw Error('Could not uniquely identify the focused workspace. Please select a project again.')
  const w = matches[0]
  if (!w.id || !w.path || (w.hostId !== 'local' && !(w.hostId === null && w.kind === 'folder'))) throw Error('Please select a local project workspace')
  return { workspaceId: w.id, hostId: 'local', kind: w.kind, path: w.path, displayName: w.name, project: w.project || w.name, branch: w.branch || '' }
}

type MetaRow = { worktreeId: string; workspaceKind: string; path: string; hostId: string; repo?: string; botHome?: boolean; bot?: string; address?: { worktree?: string } }
export async function verifyWorkspace(w: FocusedWorkspaceInfo): Promise<FocusedWorkspaceInfo> {
  const cli = resolveOrcaCliBin()
  const query = async (args: string[]) => {
    const out = await exec(cli, ['worktree', ...args, '--environment', 'local', '--json'], { timeout: 8000, maxBuffer: 16 * 1024 * 1024 })
    const reply = JSON.parse(out.stdout)
    if (reply.ok !== true) throw Error('Orca could not verify the target workspace')
    return reply.result
  }
  const [show, list] = await Promise.all([query(['show', '--worktree', w.workspaceId]), query(['ps', '--limit', '1000'])])
  const actual = show.worktree
  if (list.truncated || !Array.isArray(list.worktrees) || !actual?.id || actual.hostId !== 'local') throw Error('Workspace metadata is incomplete or host does not match')
  const rows: MetaRow[] = list.worktrees
  const match = rows.filter(r => r.worktreeId === actual.id && r.hostId === w.hostId)
  const identityMatches = w.workspaceId.startsWith('identity:') ? match[0]?.address?.worktree === w.workspaceId :
    actual.id === w.workspaceId.replace(/^id:/, '')
  if (!identityMatches) throw Error('Host returned a different workspace identity')
  const bot = (r: MetaRow) => r.botHome === true || !!r.bot || r.workspaceKind === 'folder-workspace' && r.repo === 'Bots'
  if (match.length !== 1 || match[0].workspaceKind !== (w.kind === 'folder' ? 'folder-workspace' : 'git') || bot(match[0])) throw Error('Workspace identity changed or points to a Bot Home')
  const valid = validateProjectReviewPath(w.path, rows.filter(r => r.hostId === 'local' && bot(r)).map(r => r.path))
  if (!valid.ok) throw Error(valid.reason)
  for (const candidate of [actual.path, match[0].path]) {
    if (!path.isAbsolute(candidate) || !sameFile(fs.statSync(valid.resolved), fs.statSync(candidate))) throw Error('Workspace directory changed during verification')
  }
  return { ...w, path: valid.resolved }
}

export function evaluateGate(run: Pick<
  Run,
  | 'round'
  | 'maxRounds'
  | 'allowPassAtMaxRoundsWithoutMediumOrHigh'
  | 'dispatchSettled'
  | 'stopRequestedAt'
  | 'stopReason'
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

  if (activeCount > 0 || run.dispatchSettled === false) {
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

export type CrossReviewHandoffContext = {
  fixedBy: AgentId
  fixedByAgents?: AgentId[]
  previousRunId: string
  previousReports: string[]
  previousReportsByAgent?: Partial<Record<AgentId, string>>
  fixReportPath: string
  fixReportsByAgent?: Partial<Record<AgentId, string>>
  originReviewers: AgentId[]
  nextRound: number
  baselineScopeSummary?: string
}

export type ResolvedGitScope = {
  preview: CrScopePreview
  promptText: string
  statusDigest?: string
}

const MAX_STATUS_PREVIEW_LINES = 200
const BASELINE_REF_CANDIDATES = ['origin/main', 'main', 'origin/master', 'master'] as const
const FULL_REPO_SKIP_PATTERNS =
  '`.gitignore` ignored entries, dependency directories (`node_modules/`, `vendor/`, `.venv/`), build/cache artifacts (`dist/`, `build/`, `out/`, `target/`, `.next/`, `.cache/`), binary/media files, and symlinks pointing outside the repository'

// 检查目标目录（受 GIT_CEILING_DIRECTORIES 约束）是否存在 .git 标记，以区分无 git 环境下的普通目录与真实仓库。
function hasEnclosingGitMarker(dir: string): boolean {
  const ceilings = new Set(
    String(process.env.GIT_CEILING_DIRECTORIES || '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((p) => {
        try { return fs.realpathSync(p) } catch { return path.resolve(p) }
      })
  )
  let cur: string
  try { cur = fs.realpathSync(dir) } catch { cur = path.resolve(dir) }
  for (;;) {
    if (fs.lstatSync(path.join(cur, '.git'), { throwIfNoEntry: false })) return true
    const parent = path.dirname(cur)
    if (parent === cur || ceilings.has(parent)) return false
    cur = parent
  }
}

function buildFullRepoDirectives(dir: string, hasFocus = false): string {
  return [
    'Scope mode: full-repo (entire repository source code — NOT limited to any Git diff)',
    `Audit the entire repository source code, configuration, and tests inside ${dir}. Do NOT restrict your review to a Git diff, branch range, or latest commit.`,
    `Automatically skip ${FULL_REPO_SKIP_PATTERNS}.`,
    hasFocus
      ? 'Additional Focus Notes are provided below: prioritize and thoroughly inspect those target directories, modules, or concerns on top of the full-repository baseline.'
      : 'If Additional Focus Notes are provided below, layer those focus directories, modules, or concerns on top of the full-repository baseline.'
  ].join('\n')
}

function makeFullRepoScopeResult(
  dir: string,
  gitFacts?: { head: string; branch: string; rawStatus: string }
): ResolvedGitScope {
  if (!gitFacts) {
    return {
      preview: {
        requestedMode: 'full-repo',
        effectiveMode: 'full-repo',
        isGit: false,
        uncommittedCount: 0,
        summary: 'full-repo (non-git)'
      },
      promptText: buildFullRepoDirectives(dir)
    }
  }
  const { head, branch, rawStatus } = gitFacts
  const headShort = head ? head.slice(0, 7) : ''
  const statusLines = rawStatus ? rawStatus.split(/\r?\n/).filter(Boolean) : []
  const uncommittedCount = statusLines.length
  const summaryParts: string[] = []
  if (branch && headShort) summaryParts.push(`full-repo (${branch}@${headShort})`)
  else if (headShort) summaryParts.push(`full-repo (${headShort})`)
  else if (branch) summaryParts.push(`full-repo (${branch}, no commits yet)`)
  else summaryParts.push('full-repo')
  if (uncommittedCount > 0) summaryParts.push(`+${uncommittedCount} uncommitted`)

  const lines = [
    buildFullRepoDirectives(dir),
    `Current HEAD: ${head || 'no commits yet'}${branch ? ` (${branch})` : ''}`
  ]
  if (uncommittedCount > 0) {
    lines.push(`Working tree currently has ${uncommittedCount} uncommitted path(s); review them together with the rest of the repository source.`)
  }
  return {
    preview: {
      requestedMode: 'full-repo',
      effectiveMode: 'full-repo',
      isGit: true,
      ...(branch ? { branch } : {}),
      ...(headShort ? { headShort } : {}),
      uncommittedCount,
      summary: summaryParts.join(' · ')
    },
    statusDigest: digest(rawStatus),
    promptText: lines.join('\n')
  }
}

function makeNonGitScopeResult(dir: string, requestedMode: ReviewScopeMode): ResolvedGitScope {
  if (requestedMode === 'full-repo') return makeFullRepoScopeResult(dir)
  return {
    preview: {
      requestedMode,
      effectiveMode: 'non-git',
      isGit: false,
      uncommittedCount: 0,
      summary: 'non-git (project source files)'
    },
    promptText: `Review project source code, configuration, and tests inside ${dir}. Skip generated artifacts, dependency caches, and symlinks pointing outside the directory.`
  }
}

function isNonGitProbeError(err: unknown, dir: string): boolean {
  if (String((err as { stderr?: string })?.stderr || '').includes('not a git repository')) return true
  if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && !hasEnclosingGitMarker(dir)) return true
  return false
}

type GitScopeFacts = {
  requestedMode: ReviewScopeMode
  head: string
  branch: string
  rawStatus: string
  baseline: string
  base: string
  aheadCommits: number
  reachableCommits: number
  commitSubject: string
  parent: string
  missingParentHistory: boolean
}

function assembleGitScopeResult(facts: GitScopeFacts): ResolvedGitScope {
  const {
    requestedMode,
    head,
    branch,
    rawStatus,
    baseline,
    base,
    aheadCommits,
    reachableCommits,
    commitSubject,
    parent,
    missingParentHistory
  } = facts
  const headShort = head ? head.slice(0, 7) : ''
  const baseShort = base ? base.slice(0, 7) : ''
  // 提交说明属仓库自有内容，先剥掉控制字符与引号/反引号再嵌入评审简报，避免破坏引用或注入提示文本。
  const commitSubjectSafe = commitSubject.replace(/[\r\n\t"\\`]/g, ' ').replace(/\s{2,}/g, ' ').trim()
  const statusLines = rawStatus ? rawStatus.split(/\r?\n/).filter(Boolean) : []
  const uncommittedCount = statusLines.length
  const statusBlock = statusLines.length > MAX_STATUS_PREVIEW_LINES
    ? statusLines.slice(0, MAX_STATUS_PREVIEW_LINES).join('\n') + `\n... (${statusLines.length - MAX_STATUS_PREVIEW_LINES} more paths)`
    : statusLines.join('\n')

  const makeBranchResult = (autoTag: boolean): ResolvedGitScope => {
    if (baseline && !base) throw Error(`Cannot compare HEAD with ${baseline}: no common ancestor is available locally.`)
    const modePrefix = autoTag ? 'auto → branch' : 'branch'
    const commitCount = !baseline && head ? reachableCommits : aheadCommits
    const hasCommitsAhead = Boolean(base && head && base !== head)
    const range = hasCommitsAhead ? `${baseShort}..${headShort}` : undefined
    const lines = [
      `Scope mode: ${modePrefix} (branch commits vs mainline baseline + working tree)`,
      `Current HEAD: ${head || 'no commits yet'}${branch ? ` (${branch})` : ''}`
    ]
    if (hasCommitsAhead) {
      lines.push(
        `Baseline: ${baseline} (merge-base ${base}). Review all ${aheadCommits || 1} commit(s) and the net diff in ${base}..${head}.`,
        'Include staged, unstaged, and untracked project files.'
      )
    } else if (baseline) {
      if (uncommittedCount > 0) {
        lines.push(
          `Baseline: ${baseline} (merge-base ${base} == HEAD). There are 0 committed changes ahead of ${baseline}; review all working-tree changes below.`,
          'Include staged, unstaged, and untracked project files.'
        )
      } else {
        // 主干无超前提交且工作区干净时给出明确结论说明，避免各评审代理自行扩大审阅范围。
        lines.push(
          `Baseline: ${baseline} (merge-base ${base} == HEAD). There are 0 committed changes ahead of ${baseline} and the working tree is clean (0 uncommitted changes). Report cleanly that there are no changes ahead of ${baseline} unless Additional Focus Notes specify a target.`
        )
      }
    } else {
      lines.push(
        'No mainline baseline detected; review all reachable commits on the current branch.',
        'Include staged, unstaged, and untracked project files.'
      )
    }
    if (statusBlock) lines.push(statusBlock)
    const summaryParts: string[] = []
    if (hasCommitsAhead && baseline) {
      summaryParts.push(`${baseline}..${branch || 'HEAD'} (${aheadCommits || 1} commit${(aheadCommits || 1) === 1 ? '' : 's'})`)
    } else if (baseline) {
      summaryParts.push(`${baseline}..${branch || 'HEAD'} (0 commits)`)
    } else {
      summaryParts.push(`${branch || 'HEAD'} (${commitCount} reachable commits)`)
    }
    if (uncommittedCount > 0) summaryParts.push(`+${uncommittedCount} uncommitted`)
    return {
      preview: {
        requestedMode,
        effectiveMode: 'branch',
        isGit: true,
        ...(branch ? { branch } : {}),
        ...(baseline ? { baseline } : {}),
        ...(headShort ? { headShort } : {}),
        ...(range ? { range } : {}),
        uncommittedCount,
        commitCount,
        summary: summaryParts.join(' · ')
      },
      statusDigest: digest(rawStatus),
      promptText: lines.join('\n')
    }
  }

  const makeUncommittedResult = (autoTag: boolean): ResolvedGitScope => {
    const modePrefix = autoTag ? 'auto → uncommitted' : 'uncommitted'
    const lines = [
      `Scope mode: ${modePrefix} (working tree changes only)`,
      `Current HEAD: ${head || 'no commits yet'}${branch ? ` (${branch})` : ''}`,
      uncommittedCount > 0
        ? `Review ONLY uncommitted working-tree changes (${uncommittedCount} path(s)): staged (\`git diff --cached\`), unstaged (\`git diff\`), and untracked project files. Do NOT expand scope to already-committed history.`
        : 'Working tree is currently clean (0 staged, unstaged, or untracked changes). Report cleanly that there are no uncommitted changes unless Additional Focus Notes specify a target.'
    ]
    if (statusBlock) lines.push(statusBlock)
    return {
      preview: {
        requestedMode,
        effectiveMode: 'uncommitted',
        isGit: true,
        ...(branch ? { branch } : {}),
        ...(baseline ? { baseline } : {}),
        ...(headShort ? { headShort } : {}),
        uncommittedCount,
        summary: uncommittedCount > 0 ? `uncommitted (${uncommittedCount} paths)` : 'uncommitted (clean)'
      },
      statusDigest: digest(rawStatus),
      promptText: lines.join('\n')
    }
  }

  const makeLastCommitResult = (autoTag: boolean): ResolvedGitScope => {
    const modePrefix = autoTag ? 'auto → last-commit' : 'last-commit'
    if (!head) {
      return {
        preview: {
          requestedMode,
          effectiveMode: 'empty',
          isGit: true,
          ...(branch ? { branch } : {}),
          uncommittedCount,
          commitCount: 0,
          summary: 'no commits yet'
        },
        promptText: 'There is no commit to review. Select the uncommitted scope to review local files.'
      }
    }
    if (parent) {
      const range = `${parent.slice(0, 7)}..${headShort}`
      const lines = [
        `Scope mode: ${modePrefix} (latest commit only${autoTag ? '; HEAD equals mainline and working tree is clean' : ''})`,
        `Current HEAD: ${head}${branch ? ` (${branch})` : ''}`,
        `Target range: ${parent}..${head} (HEAD~1..HEAD${commitSubjectSafe ? ` — "${commitSubjectSafe}"` : ''}). Review the full net diff of commit ${headShort} (\`git diff ${parent}..${head}\`). All reviewers MUST audit this exact commit range so verdicts stay consistent.`
      ]
      if (!autoTag && uncommittedCount > 0) {
        lines.push(`Note: ${uncommittedCount} uncommitted working-tree path(s) also exist; mention them only if directly impacted or requested in Additional Focus Notes.`)
      }
      return {
        preview: {
          requestedMode,
          effectiveMode: 'last-commit',
          isGit: true,
          ...(branch ? { branch } : {}),
          ...(baseline ? { baseline } : {}),
          headShort,
          range,
          uncommittedCount,
          commitCount: 1,
          summary: `last-commit ${range}`
        },
        promptText: lines.join('\n')
      }
    }
    if (missingParentHistory) {
      throw Error('The parent of the latest commit is unavailable locally. Load its history before reviewing this commit.')
    }
    return {
      preview: {
        requestedMode,
        effectiveMode: 'last-commit',
        isGit: true,
        ...(branch ? { branch } : {}),
        ...(baseline ? { baseline } : {}),
        headShort,
        range: headShort,
        uncommittedCount,
        commitCount: 1,
        summary: `initial-commit ${headShort}`
      },
      promptText: [
        `Scope mode: ${modePrefix} (initial commit)`,
        `Current HEAD: ${head}${branch ? ` (${branch})` : ''}`,
        `Review all files introduced in the initial commit (\`git show --root ${head}\`). All reviewers MUST audit this exact commit so verdicts stay consistent.`
      ].join('\n')
    }
  }

  if (requestedMode === 'uncommitted') return makeUncommittedResult(false)
  if (requestedMode === 'branch') return makeBranchResult(false)
  if (requestedMode === 'last-commit') return makeLastCommitResult(false)

  if (baseline && (!base || base !== head)) return makeBranchResult(true)
  if (uncommittedCount > 0) return makeUncommittedResult(true)
  if (head) return makeLastCommitResult(true)
  return {
    preview: {
      requestedMode: 'auto',
      effectiveMode: 'empty',
      isGit: true,
      ...(branch ? { branch } : {}),
      uncommittedCount: 0,
      commitCount: 0,
      summary: 'empty (no commits or changes)'
    },
    promptText: 'Current HEAD: no commits yet. Working tree is clean; review project source files or wait for changes.'
  }
}

function finalizeResolvedScope(dir: string, workspaceId: string, result: ResolvedGitScope): ResolvedGitScope {
  result.preview.scopeToken = digest(JSON.stringify([workspaceId, fs.realpathSync(dir), result.preview, result.promptText, result.statusDigest]))
  return result
}

function readGitScope(dir: string, requestedModeRaw: ReviewScopeMode): ResolvedGitScope {
  const requestedMode: ReviewScopeMode = isReviewScopeMode(requestedModeRaw) ? requestedModeRaw : DEFAULT_REVIEW_SCOPE
  const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8',
    timeout: 3000,
    env: { ...process.env, LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe']
  }).replace(/\r?\n$/, '')

  try {
    git('rev-parse', '--git-dir')
  } catch (err) {
    if (requestedMode === 'full-repo' && (isNonGitProbeError(err, dir) || (err as NodeJS.ErrnoException)?.code === 'ENOENT')) {
      return makeFullRepoScopeResult(dir)
    }
    if (!isNonGitProbeError(err, dir)) throw err
    return makeNonGitScopeResult(dir, requestedMode)
  }

  const ref = (...args: string[]) => { try { return git(...args) } catch { return '' } }
  const head = ref('rev-parse', '--verify', 'HEAD')
  const branch = ref('symbolic-ref', '--short', 'HEAD')
  if (requestedMode === 'full-repo') {
    const rawStatus = ref('status', '--porcelain=v1', '--untracked-files=all')
    return makeFullRepoScopeResult(dir, { head, branch, rawStatus })
  }
  const rawStatus = git('status', '--porcelain=v1', '--untracked-files=all')
  const refs = [ref('symbolic-ref', '--short', 'refs/remotes/origin/HEAD'), ...BASELINE_REF_CANDIDATES]
  const baseline = head && refs.find(name => name && ref('rev-parse', '--verify', name + '^{commit}')) || ''
  const base = baseline ? ref('merge-base', head, baseline) : ''
  const aheadCommits = base && head && base !== head
    ? Number(git('rev-list', '--count', `${base}..${head}`))
    : 0
  const reachableCommits = !baseline && head && requestedMode === 'branch'
    ? Number(git('rev-list', '--count', head))
    : 0
  const commitSubject = head ? ref('log', '-1', '--format=%s', head).slice(0, 120) : ''
  const needLastCommitCheck = Boolean(head && (requestedMode === 'last-commit' || (requestedMode === 'auto' && !(baseline && (!base || base !== head)) && !rawStatus)))
  const parent = needLastCommitCheck ? ref('rev-parse', '--verify', `${head}~1^{commit}`) : ''
  const missingParentHistory = Boolean(needLastCommitCheck && !parent && /^parent /m.test(git('cat-file', '-p', head).split('\n\n', 1)[0]))

  return assembleGitScopeResult({
    requestedMode,
    head,
    branch,
    rawStatus,
    baseline,
    base,
    aheadCommits,
    reachableCommits,
    commitSubject,
    parent,
    missingParentHistory
  })
}

// 异步解析 Git 审阅范围，避免在插件 Worker 主线程同步串行阻塞事件循环。
async function readGitScopeAsync(dir: string, requestedModeRaw: ReviewScopeMode): Promise<ResolvedGitScope> {
  const requestedMode: ReviewScopeMode = isReviewScopeMode(requestedModeRaw) ? requestedModeRaw : DEFAULT_REVIEW_SCOPE
  const gitAsync = async (...args: string[]) => {
    const { stdout } = await exec('git', ['--no-optional-locks', '-C', dir, ...args], {
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' }
    })
    return stdout.replace(/\r?\n$/, '')
  }

  try {
    await gitAsync('rev-parse', '--git-dir')
  } catch (err) {
    if (requestedMode === 'full-repo' && (isNonGitProbeError(err, dir) || (err as NodeJS.ErrnoException)?.code === 'ENOENT')) {
      return makeFullRepoScopeResult(dir)
    }
    if (!isNonGitProbeError(err, dir)) throw err
    return makeNonGitScopeResult(dir, requestedMode)
  }

  const refAsync = async (...args: string[]) => {
    try { return await gitAsync(...args) } catch { return '' }
  }
  if (requestedMode === 'full-repo') {
    const [head, branch, rawStatus] = await Promise.all([
      refAsync('rev-parse', '--verify', 'HEAD'),
      refAsync('symbolic-ref', '--short', 'HEAD'),
      refAsync('status', '--porcelain=v1', '--untracked-files=all')
    ])
    return makeFullRepoScopeResult(dir, { head, branch, rawStatus })
  }
  const [head, branch, rawStatus, originHead] = await Promise.all([
    refAsync('rev-parse', '--verify', 'HEAD'),
    refAsync('symbolic-ref', '--short', 'HEAD'),
    gitAsync('status', '--porcelain=v1', '--untracked-files=all'),
    refAsync('symbolic-ref', '--short', 'refs/remotes/origin/HEAD')
  ])

  let baseline = ''
  if (head) {
    for (const name of [originHead, ...BASELINE_REF_CANDIDATES]) {
      if (name && await refAsync('rev-parse', '--verify', name + '^{commit}')) {
        baseline = name
        break
      }
    }
  }
  const [base, commitSubject] = head
    ? await Promise.all([
        baseline ? refAsync('merge-base', head, baseline) : Promise.resolve(''),
        refAsync('log', '-1', '--format=%s', head).then(s => s.slice(0, 120))
      ])
    : ['', '']
  const aheadCommits = base && head && base !== head
    ? Number(await gitAsync('rev-list', '--count', `${base}..${head}`))
    : 0
  const reachableCommits = !baseline && head && requestedMode === 'branch'
    ? Number(await gitAsync('rev-list', '--count', head))
    : 0
  const needLastCommitCheck = Boolean(head && (requestedMode === 'last-commit' || (requestedMode === 'auto' && !(baseline && (!base || base !== head)) && !rawStatus)))
  const parent = needLastCommitCheck ? await refAsync('rev-parse', '--verify', `${head}~1^{commit}`) : ''
  let missingParentHistory = false
  if (needLastCommitCheck && !parent) {
    const headers = (await gitAsync('cat-file', '-p', head)).split('\n\n', 1)[0]
    missingParentHistory = /^parent /m.test(headers)
  }

  return assembleGitScopeResult({
    requestedMode,
    head,
    branch,
    rawStatus,
    baseline,
    base,
    aheadCommits,
    reachableCommits,
    commitSubject,
    parent,
    missingParentHistory
  })
}

export function resolveGitScope(dir: string, mode: ReviewScopeMode = DEFAULT_REVIEW_SCOPE, workspaceId = ''): ResolvedGitScope {
  return finalizeResolvedScope(dir, workspaceId, readGitScope(dir, mode))
}

export async function resolveGitScopeAsync(dir: string, mode: ReviewScopeMode = DEFAULT_REVIEW_SCOPE, workspaceId = ''): Promise<ResolvedGitScope> {
  return finalizeResolvedScope(dir, workspaceId, await readGitScopeAsync(dir, mode))
}

export function previewWorkspaceScope(dir: string, requestedMode: ReviewScopeMode = DEFAULT_REVIEW_SCOPE, workspaceId = ''): CrScopePreview {
  return resolveGitScope(dir, requestedMode, workspaceId).preview
}

export async function previewWorkspaceScopeAsync(dir: string, requestedMode: ReviewScopeMode = DEFAULT_REVIEW_SCOPE, workspaceId = ''): Promise<CrScopePreview> {
  return (await resolveGitScopeAsync(dir, requestedMode, workspaceId)).preview
}

export function buildReviewSpecMarkdown(
  agent: AgentId,
  run: Run,
  scope: string,
  report: string,
  uiLocale: SupportedUiLocale = 'en',
  handoffContext?: CrossReviewHandoffContext,
  specOptions?: {
    readOnlyOverride?: boolean
    previousReports?: string[]
    previousRunId?: string
    sameScopeConfirmed?: boolean
  }
) {
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const originLineup = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  const isSingleDirectFix = Boolean(!specOptions?.readOnlyOverride && run.allowDirectFixAndReReview && originLineup.length === 1 && !run.fixedBy)
  const isMultiCrossReview = Boolean(run.allowDirectFixAndReReview && originLineup.length >= 2)
  const title = isSingleDirectFix
    ? `# ${agent} Code Review & Direct Fix (Round ${round} / ${run.maxRounds})`
    : run.fixedBy
      ? `# ${agent} Independent Cross-Review After Fix (Round ${round} / ${run.maxRounds})`
      : `# ${agent} Independent Read-Only Code Review (Round ${round} / ${run.maxRounds})`

  const previousReports = Array.isArray(specOptions?.previousReports)
    ? specOptions!.previousReports.filter(p => typeof p === 'string' && p.trim().length > 0)
    : []
  const hasPreviousReportContext = Boolean(specOptions?.sameScopeConfirmed && previousReports.length > 0)
  const shouldApplyConvergenceLock = Boolean(handoffContext) || (round >= 2 && hasPreviousReportContext)

  const isFullRepo = run.reviewScope === 'full-repo'
  const baselineScopeText = handoffContext
    ? (handoffContext.baselineScopeSummary
        ? `Review the peer fixes listed below in the working tree (initial baseline scope reference: ${handoffContext.baselineScopeSummary}).`
        : 'Review the peer fixes listed below in the working tree.')
    : isFullRepo && !shouldApplyConvergenceLock && !scope.includes('Scope mode: full-repo')
      ? [buildFullRepoDirectives(run.workspacePath, Boolean(run.focus)), scope].filter(Boolean).join('\n')
      : scope
  const focusNotesText = run.focus
    ? (isFullRepo && !shouldApplyConvergenceLock
        ? `${run.focus}\n\nFocus layering rule: apply these notes on top of the full-repository baseline — prioritize the listed directories, modules, or concerns without dropping repository-wide awareness.`
        : run.focus)
    : 'None'

  const sections: string[] = [
    title,
    `Project directory: ${run.workspacePath}`,
    `Expected reviewers: ${run.expected.join(', ')}`,
    ...(handoffContext?.previousRunId
      ? [`Previous run: ${handoffContext.previousRunId}`]
      : specOptions?.previousRunId
        ? [`Previous run: ${specOptions.previousRunId}`]
        : []),
    `Before starting, check ${path.join(path.dirname(report), 'stop-requested.json')}. If it exists, end this task without starting a review or applying changes.`,
    '## Baseline Review Scope',
    baselineScopeText,
    '## Additional Focus Notes',
    focusNotesText
  ]

  if (handoffContext) {
    const allFixers = handoffContext.fixedByAgents && handoffContext.fixedByAgents.length > 0
      ? handoffContext.fixedByAgents
      : [handoffContext.fixedBy]
    const peerFixers = allFixers.filter(a => a !== agent)
    const targetFixers = peerFixers.length > 0 ? peerFixers : allFixers
    const fixLines = targetFixers.map((fixerId) => {
      const fixRep = handoffContext.fixReportsByAgent?.[fixerId] || handoffContext.fixReportPath
      const revRep = handoffContext.previousReportsByAgent?.[fixerId]
      const patchFile = path.join(path.dirname(fixRep), `fix-${fixerId}.patch`)
      const patch = fs.lstatSync(patchFile, { throwIfNoEntry: false })?.isFile() ? ` · peer patch ${patchFile}` : ''
      return `- ${fixerId}: fix summary ${fixRep}${revRep ? ` (from ${revRep})` : ''}${patch}`
    })
    const inlinePeerSummaries: string[] = []
    for (const fixerId of targetFixers) {
      const fixRep = handoffContext.fixReportsByAgent?.[fixerId] || handoffContext.fixReportPath
      const excerpt = fixRep ? readTextPrefix(fixRep, 6 * 1024).trim() : ''
      if (excerpt) {
        inlinePeerSummaries.push(`### Fix Summary From ${fixerId}\n${excerpt}`)
      }
    }
    sections.push(
      '## Cross-Review Handoff Context',
      [
        `Peer fixes to cross-review (applied by other reviewers): ${targetFixers.join(', ')}`,
        'Fix summaries from peer reviewers:',
        ...fixLines,
        'Previous round review reports:',
        ...(Array.isArray(handoffContext.previousReports) ? handoffContext.previousReports : []).map(p => `- ${p}`),
        `Independently verify that every finding fixed by ${targetFixers.join(', ')} after Round ${Math.max(1, round - 1)} was properly resolved without introducing regressions in the working tree.`,
        ...(inlinePeerSummaries.length > 0 ? ['', ...inlinePeerSummaries] : [])
      ].join('\n')
    )
  } else if (round >= 2 && hasPreviousReportContext) {
    sections.push(
      '## Previous Round Context',
      [
        ...(specOptions?.previousRunId ? [`Previous run ID: ${specOptions.previousRunId}`] : []),
        'Previous round review reports (same confirmed review scope):',
        ...previousReports.map(p => `- ${p}`),
        `Verify whether the High/Medium findings reported in Round ${Math.max(1, round - 1)} are resolved without introducing regressions.`
      ].join('\n')
    )
  }

  if (isSingleDirectFix) {
    sections.push(
      [
        '## Direct Fix & Verification Mode (Single Reviewer)',
        '1. First audit all changes in the baseline review scope using the Objective Severity Rubric below.',
        '2. Directly fix ONLY confirmed objective blocking issues (**High / Medium**) inside the project workspace with the **minimal surgical patch** needed (never perform opportunistic refactors; leave Low/Info items as advisory notes). Run relevant typechecks, builds, and tests to verify.',
        '3. HARD GUARDRAIL: Never run `git commit`, `git push`, `git reset --hard`, or switch branches. Leave all edits cleanly in the working tree so the owner can review the `git diff`.',
        '4. Re-review your own net diff for regressions before writing the final report.',
        `5. Write the report in ${reportLang} (matching the active Orca client language). Include sections for Applied Fixes (files/lines), Verification Results, and Remaining Issues. The summary counts on line 1 must reflect ONLY unresolved issues remaining AFTER your fixes.`,
        '6. Whenever you modified any workspace files, ALSO include a single-line machine-readable fix comment (either right below line 1 or in `fix-summary-' + agent + '.md` in the same directory) listing every modified workspace-relative file in `changedFiles` so ReviewDock can capture a guarded patch for Undo/Reapply:\n<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":0,"changedFiles":["<workspace-relative path>"],"testsPassed":true} -->'
      ].join('\n')
    )
  } else {
    sections.push(
      `Do not modify project files, commit, push, or switch branches. Write the report in ${reportLang} (matching the active Orca client language). Include verdict, severity, file/line locations, and verification steps.`
    )
    if (isMultiCrossReview && !run.fixedBy) {
      sections.push(
        `Direct-fix & cross-review mode is ENABLED (Single-Author mode): stay strictly read-only across EVERY round — only the coordinator / original conversation agent edits code so reviewers never fight over edits. Once all audit reports land, the single author triages and applies minimal patches ONLY for confirmed High/Medium findings, then dispatches Round ${Math.min(round + 1, run.maxRounds)} regression verification.`
      )
    }
  }

  sections.push(
    [
      '## Objective Severity Rubric (Anti-Ping-Pong Policy)',
      '- **High**: reproducible crash/hang, data loss or corruption, security vulnerability, or deterministic core logic failure.',
      '- **Medium**: concrete functional, state, or edge-case defect on a real execution path — you MUST cite a specific trigger path and failure consequence. Never rate style preferences, refactoring taste, or hypothetical defensive checks as `Medium`.',
      '- **Low / Info**: naming, style, minor cleanup, or optional hardening — **advisory only**; NEVER blocks and NEVER triggers automated fixes or another review round.'
    ].join('\n')
  )

  if (shouldApplyConvergenceLock) {
    sections.push(
      [
        '## Round 2+ Convergence Lock (Strict Regression-Only Verification)',
        '1. **Verify ONLY two things**: (a) whether the previous round’s confirmed High/Medium findings are actually resolved, and (b) whether the fix patch itself introduced any **new, objectively demonstrable High/Medium regression**.',
        isFullRepo
          ? '2. **Do NOT expand scope or re-scan the entire repository**: never re-scan the full repository or re-audit untouched code from earlier rounds to hunt for fresh issues.'
          : '2. **Do NOT expand scope**: never re-audit untouched code from earlier rounds to hunt for fresh issues.',
        '3. **Never block on style or alternative designs**: if the fix is correct, safe, and tests pass — even if you would implement it differently — rate `PASS` or `PASS_WITH_NOTES` and place alternative suggestions under `Info` (NEVER `Medium` or `High`).'
      ].join('\n')
    )
  }

  sections.push(
    `At the very first line of your report, include this machine-readable summary comment with your exact issue counts (keep it valid single-line JSON):\n<!-- reviewdock-summary {"round":${round},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
    'When you report any findings, also include a compact fenced JSON array (`reviewdock-findings`) for deterministic cross-agent deduplication and editor jump links (use workspace-relative file paths):\n```reviewdock-findings\n[{"severity":"high","file":"src/example.ts","line":42,"title":"Short defect summary","detail":"Root cause and suggested fix"}]\n```',
    'Only objective unresolved **High / Medium** findings block and trigger fixes or follow-up rounds (Low / Info items are advisory only). Keep the run incomplete if any expected report is missing; substituting a reviewer requires explicit user authorization.',
    `Round: ${round} / ${run.maxRounds}. Max rounds: ${run.maxRounds}. ` + (
      roundGate(run, run.maxRounds, 0, 1, true) === 'passWithNotes'
        ? 'At or above the round limit with no unresolved Medium / High findings, pass without blocking and list remaining Low / Info items.'
        : 'At or above the round limit, remaining items must still be resolved or explicitly confirmed by the user.'
    ),
    `Write to a temporary file in the same directory first, then publish atomically via exclusive hard link to ${report}. Preserve any existing target file.`,
    `If you were launched as a supervised Orca orchestration worker (your prompt includes Task and Dispatch IDs), immediately report completion after publishing the report via \`"\${ORCA_CLI_COMMAND:-orca}" orchestration send --environment local --type worker_done --outcome succeeded --report-path "${report}" --subject "[CR R${round}] ${agent} report ready" --body "Report written to ${report}"\` and end your turn.`,
    ''
  )

  return sections.join('\n\n')
}

function shellSingleQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function isSingleAuthorCoordinatorFix(
  run: Pick<Run, 'allowDirectFixAndReReview' | 'coordinator' | 'dispatchMode'>,
  coordCtx?: { reusedExisting?: boolean; agent?: AgentId }
): boolean {
  if (!run.allowDirectFixAndReReview) return false
  if (coordCtx) return true
  return Boolean(run.dispatchMode === 'orchestrated' && run.coordinator)
}

export function buildCoordinatorSpecMarkdown(
  run: Run,
  config: CrConfig,
  catalog: CrCatalog,
  uiLocale: SupportedUiLocale = 'en',
  coordCtx?: { reusedExisting: boolean; agent?: AgentId }
): string {
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const isZh = uiLocale === 'zh' || uiLocale === 'zh-Hant'
  const originLineup = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  const singleAuthorFix = isSingleAuthorCoordinatorFix(run, coordCtx)
  const multiFixMode = Boolean(run.allowDirectFixAndReReview && originLineup.length >= 2 && !run.fixedBy)
  const runMetaFile = path.join(run.reportDir, 'orchestration-run.json')
  const stopFile = path.join(run.reportDir, 'stop-requested.json')
  const objective = `[CR R${round}] ${run.project}${run.branch ? ' (' + run.branch + ')' : ''}`

  const reviewerRows: string[] = []
  const launchCmds: string[] = []
  const waitVars: string[] = []

  run.launched.forEach((item, idx) => {
    const eff = launchSettings(item.agent, config, catalog)
    const specPath = path.join(run.reportDir, `spec-${item.agent}.md`)
    const outPath = path.join(run.reportDir, `dispatch-${item.agent}.out`)
    const errPath = path.join(run.reportDir, `dispatch-${item.agent}.err`)
    const pVar = `p${idx + 1}`
    waitVars.push(`"$${pVar}"`)
    const modelNote = eff.model
      ? (item.agent === 'devin' ? `${eff.model} (injected via ReviewDock agent.launch.before hook)` : `${eff.model}${eff.effort ? ' · ' + eff.effort : ''}`)
      : 'default'
    reviewerRows.push(`- \`${item.agent}\`: model=\`${modelNote}\`, spec=\`${specPath}\`, report=\`${item.reportPath}\``)

    const parts = [
      `"$ORCA"`, 'orchestration', 'worker-start',
      '--environment', 'local',
      '--worktree', 'current',
      '--agent', item.agent
    ]
    if (item.agent !== 'devin' && eff.model) {
      parts.push('--model', shellSingleQuote(eff.model))
      if (eff.effort) parts.push('--effort', shellSingleQuote(eff.effort))
    }
    parts.push(
      '--spec-file', shellSingleQuote(specPath),
      '--task-title', shellSingleQuote(`[CR R${round}] ${run.project} (${item.agent})`),
      '--json',
      '${RUN_ID:+--run "$RUN_ID"}'
    )
    launchCmds.push(`[ ! -e ${shellSingleQuote(stopFile)} ] && ${parts.join(' ')} >${shellSingleQuote(outPath)} 2>${shellSingleQuote(errPath)} & ${pVar}=$!`)
  })

  const isFullRepo = run.reviewScope === 'full-repo'
  const isRegressionRound = Boolean(run.fixedBy || run.previousRunId)
  const fullRepoCoordSections: string[] = isFullRepo
    ? (!isRegressionRound && round < 2
        ? [
            '## Full-Repository Review Scope',
            [
              '- **Entire repository source**: reviewers audit the entire repository source code, configuration, and tests — do NOT limit the review to any Git diff, branch range, or latest commit.',
              `- **Automatic exclusions**: skip ${FULL_REPO_SKIP_PATTERNS}.`,
              run.focus
                ? '- **Layered focus notes**: prioritize the Additional review focus notes above on top of the full-repository baseline without losing repository-wide context.'
                : '- **Layered focus notes**: if Additional review focus notes are given, layer those directories, modules, or concerns on top of the full-repository baseline.'
            ].join('\n')
          ]
        : isRegressionRound
          ? [
              '## Round 2+ Full-Repository Convergence Lock',
              '- Do **NOT** re-scan the entire repository from Round 2 onward: verify only that prior confirmed High/Medium findings are fixed and that the fix patch introduced no new objective High/Medium regressions.'
            ]
          : [
              '## Full-Repository Review Scope',
              [
                '- **Entire repository source**: reviewers audit the entire repository source code, configuration, and tests — do NOT limit the review to any Git diff, branch range, or latest commit.',
                `- **Automatic exclusions**: skip ${FULL_REPO_SKIP_PATTERNS}.`
              ].join('\n')
            ])
    : []

  const sections: string[] = [
    `# ReviewDock Orchestration Coordinator Brief — Round ${round} / ${run.maxRounds}`,
    `Project: ${run.project} (${run.branch || 'detached'})`,
    `Workspace: ${run.workspacePath}`,
    ...(run.resolvedScopeSummary ? [`Review scope: ${run.resolvedScopeSummary}`] : []),
    `Report directory: ${run.reportDir}`,
    `Report language: ${reportLang}`,
    ...(run.focus ? [`Additional review focus: ${run.focus}`] : []),
    `Before starting reviewers, applying fixes or opening a follow-up round, check ${stopFile}. If it exists, stop this review immediately. Apply this check again after every wake-up.`,
    ...fullRepoCoordSections,
    '## Frozen Reviewer Lineup (Do NOT Substitute Silently)',
    reviewerRows.join('\n'),
    '## Step 1 — Dispatch All Reviewers In Parallel Via Orca Orchestration',
    [
      'Run the single parallel command below to create an Orca Orchestration Run and dispatch every frozen reviewer natively through Orca:',
      '- Orca automatically runs each reviewer using the user’s Orca Chat/CLI preference (background structured chat or managed terminal) and automatically releases finished workers when done (zero leftover tabs).',
      '- Saving each receipt to `dispatch-<agent>.out` lets the ReviewDock sidebar display live progress, deduplicated findings, clickable `file:line` jumps, and one-click `Stop` / `Undo`.',
      '- After starting all workers, **end your turn immediately** and wait for Orca to wake you with each `worker_done` report (never poll or sleep).',
      '```sh',
      'ORCA="${ORCA_CLI_COMMAND:-orca}"',
      `[ ! -e ${shellSingleQuote(stopFile)} ] || exit 0`,
      `"$ORCA" orchestration run-create --environment local --objective ${shellSingleQuote(objective)} --json >${shellSingleQuote(runMetaFile)}`,
      `RUN_ID="$(sed -En 's/.*"runId"[[:space:]]*:[[:space:]]*"([^"]*)".*/\\1/p' ${shellSingleQuote(runMetaFile)} | head -n1)"`,
      `[ -z "$RUN_ID" ] && RUN_ID="$(sed -En 's/.*"id"[[:space:]]*:[[:space:]]*"(run_[^"]*)".*/\\1/p' ${shellSingleQuote(runMetaFile)} | head -n1)"`,
      ...launchCmds,
      `wait ${waitVars.join(' ')}`,
      '```'
    ].join('\n'),
    '## Step 2 — Collect All Reports & Verify Completeness',
    [
      '1. Wait until every reviewer has sent `worker_done` (or escalated) and verify that every expected `<agent>-review.md` report file exists and is non-empty.',
      '2. Never fabricate a missing report or silently replace an unavailable reviewer with another agent; if any reviewer fails, report its exact error and keep the run incomplete.',
      '3. Round gate: unresolved Medium/High findings block every round. ' + (
        roundGate(run, run.maxRounds, 0, 1, true) === 'passWithNotes'
          ? `At Round >= ${run.maxRounds} with zero unresolved Medium/High findings, pass with notes and list remaining Low/Info items.`
          : `At Round >= ${run.maxRounds}, remaining items still require fixes or explicit user confirmation.`
      ),
      ...(run.autoCloseCompletedSessions !== false
        ? ['4. Sub-reviewer cleanup: never pass `--keep-open` for sub-reviewers; once each sub-reviewer has sent `worker_done` (settled), release it promptly via `"$ORCA" orchestration worker-release --environment local --dispatch <dispatchId> --json` (and keep this coordinator conversation open to present the final summary).']
        : [])
    ].join('\n')
  ]

  if (singleAuthorFix) {
    const bucketDir = path.dirname(run.reportDir)
    const nextRound = Math.min(run.maxRounds, round + 1)
    const authorAgent: AgentId = coordCtx?.agent || run.coordinator?.agent || originLineup[0]
    const authorFixSummaryPath = path.join(run.reportDir, `fix-summary-${authorAgent}.md`)
    const decisionFilePath = path.join(run.reportDir, 'coordinator-decision.json')
    const authorPatchPath = path.join(run.reportDir, `fix-${authorAgent}.patch`)
    const isReusedOrig = coordCtx ? Boolean(coordCtx.reusedExisting) : Boolean(run.coordinator?.reusedExisting)
    const verifyPeers = originLineup.filter(a => a !== authorAgent)
    const effectiveVerifyReviewers = verifyPeers.length > 0 ? verifyPeers : originLineup
    sections.push(
      '## Step 3 — Single-Author Minimal Fix, Convergence Lock & Circuit Breaker (Enabled)',
      [
        `Direct-fix & verification mode is ENABLED under **Single-Author Convergence Rules** (${isReusedOrig ? `original conversation agent \`${authorAgent}\`` : `single coordinator \`${authorAgent}\``} is the SOLE code author across ALL rounds; reviewer workers stay strictly read-only in EVERY round to prevent A↔B edit ping-pong):`,
        '1. **High/Medium-Only Gate & Mandatory Decision Signal (Low/Info NEVER trigger fixes or another round)**:',
        '   - Triage all reports strictly against the Objective Severity Rubric. Discard false positives, style/refactoring preferences, and Low/Info nits (list Low/Info notes in your final summary without editing code).',
        `   - If reviewers flagged High/Medium findings but your triage determines ALL of them are false positives (so NO code edits are needed), you MUST STILL atomically write either \`${authorFixSummaryPath}\` with line 1 \`<!-- reviewdock-fix-summary {"status":"skipped","filesChanged":0,"changedFiles":[],"reason":"<concise triage reason>"} -->\` OR \`${decisionFilePath}\` with \`{"decision":"skipped","reason":"<concise triage reason>","round":${round}}\` — then STOP and report PASS / PASS_WITH_NOTES immediately.`,
        '   - If ZERO objective **High / Medium** blocking defects were reported at all, **STOP and report PASS / PASS_WITH_NOTES immediately** — do NOT edit code or start another round for Low/Info items.',
        '2. **Oscillation & Conflict Circuit Breaker (Hard Stop + Mandatory Halted Signal for Human Decision)**:',
        `   - If reviewers directly contradict each other on how to fix the same file/design, OR if in Round \`R >= 2\` the count of blocking (**High + Medium**) findings did **not decrease** compared to Round \`R - 1\`, **HALT the auto-fix loop immediately**. Do NOT keep editing; atomically write either \`${authorFixSummaryPath}\` with line 1 \`<!-- reviewdock-fix-summary {"status":"halted","filesChanged":0,"changedFiles":[],"reason":"<conflict or non-convergence reason>"} -->\` OR \`${decisionFilePath}\` with \`{"decision":"halted","reason":"<conflict or non-convergence reason>","round":${round}}\` and present the exact conflict or non-converging blockers to the user for human decision.`,
        `3. **Single-Author Minimal Surgical Fix (YOU — \`${authorAgent}\` — across ALL rounds)**:`,
        `   - Only when Round < ${run.maxRounds} and confirmed objective **High / Medium** findings remain (and the circuit breaker did not trip): fix them directly in the working tree yourself using the **minimal surgical patch** needed (no opportunistic refactoring of untouched code). Never delegate code edits to background reviewer workers.`,
        '   - Run relevant build/typecheck/tests and never run `git commit`, `git push`, `git reset --hard`, or switch branches.',
        `   - Atomically write \`${authorFixSummaryPath}\` with line 1 \`<!-- reviewdock-fix-summary {"status":"fixed|skipped|halted|blocked","filesChanged":0,"changedFiles":["<workspace-relative path>"],"testsPassed":true,"reason":"<optional reason>"} -->\` (listing every modified workspace-relative file in \`changedFiles\` so ReviewDock captures \`${authorPatchPath}\` for one-click Undo/Reapply and refuses patches with missing or undeclared files).`,
        `4. **Round ${nextRound}+ Strict Regression-Only Verification (Convergence Lock & Per-Round Fix Summaries)**:`,
        `   - Once \`${authorFixSummaryPath}\` is written and Round < ${run.maxRounds} (and ${stopFile} does not exist), create a new Round ${nextRound} report directory under \`${bucketDir}/<UTC-compact-timestamp>-r${nextRound}\` (e.g. \`$(date -u +%Y%m%dT%H%M%SZ)-r${nextRound}\`), write strictly read-only \`spec-<peer>.md\` for \`${effectiveVerifyReviewers.join(', ')}\` (including \`(Round ${nextRound} / ${run.maxRounds})\`, \`Project directory: ${run.workspacePath}\`, \`Expected reviewers: ${effectiveVerifyReviewers.join(', ')}\`, \`Previous run: ${run.runId}\`, referencing \`${authorFixSummaryPath}\` and \`${authorPatchPath}\`, setting \`Baseline Review Scope\` to the uncommitted working-tree fixes${run.resolvedScopeSummary ? ` with initial baseline reference \`${run.resolvedScopeSummary}\`` : ''}, and explicitly including the **Round 2+ Convergence Lock**: verify ONLY whether prior High/Medium issues were fixed + whether the patch introduced new objective High/Medium regressions; ${isFullRepo ? 'forbid re-scanning the entire repository, scope expansion, and style/design-preference blocking' : 'forbid scope expansion and style/design-preference blocking'}; Low/Info advisory only), then dispatch them in parallel via \`orca orchestration worker-start\` until clean, halted by the circuit breaker, or Round ${run.maxRounds}.`,
        `   - For Round 2 and every subsequent round \`<roundDir>\` (where \`R < ${run.maxRounds}\`): whenever you apply another fix or make a skip/halt triage decision after that round's reports land, you MUST ALSO atomically write \`<roundDir>/fix-summary-${authorAgent}.md\` (with \`changedFiles\` declared) or \`<roundDir>/coordinator-decision.json\` inside that round's own directory so ReviewDock captures a dedicated per-round patch \`<roundDir>/fix-${authorAgent}.patch\` for cross-round Undo / Reapply.`
      ].join('\n')
    )
  }

  sections.push(
    isZh ? '## 结案汇报' : '## Final Report To User',
    isZh
      ? `全部评审${singleAuthorFix || multiFixMode ? '（及修复复核）' : ''}完成后，直接在当前对话向用户汇报精炼总结（各评审结论、去重后的高/中/低危缺陷与文件行号、修复与验证结果；若触发震荡熔断或评审分歧请并排列出交由用户裁决），并附上 ReviewDock 自动保存的精炼纪要路径 \`${path.join(run.reportDir, 'review-summary.md')}\`。严禁自动执行 \`git commit\` 或 \`git push\`。`
      : `Once all reviews${singleAuthorFix || multiFixMode ? ' (and any single-author fix / verification rounds)' : ''} finish, report a concise summary directly in this conversation (per-reviewer verdicts, deduplicated findings with file:line locations, fixes & verification results, and any circuit-breaker halt or reviewer disagreement needing human decision) and point to ReviewDock’s summary doc at \`${path.join(run.reportDir, 'review-summary.md')}\`. Never run \`git commit\` or \`git push\`.`
  )

  return sections.join('\n\n') + '\n'
}

export function buildFixHandoffSpecMarkdown(
  fixer: AgentId,
  run: Run,
  reReviewers: AgentId[],
  fixReportPath: string,
  uiLocale: SupportedUiLocale = 'en',
  priorFixReports: Array<{ agent: AgentId; reportPath: string }> = []
): string {
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const ownReport = run.launched.find(x => x.agent === fixer)?.reportPath || path.join(run.reportDir, fixer + '-review.md')
  const peerReviewers = reReviewers.filter(a => a !== fixer)
  const crossList = (peerReviewers.length > 0 ? peerReviewers : reReviewers).join(', ')
  const ownReportExcerpt = readTextPrefix(ownReport, 12 * 1024).trim()
  const blocks: string[] = [
    `# ${fixer} Self-Fix Handoff — Own Findings Only (Round ${round} / ${run.maxRounds})`,
    `Project directory: ${run.workspacePath}`,
    `Other reviewers awaiting Round ${round + 1} cross-review of your fixes: ${crossList}`,
    '## Your Own Review Report To Fix',
    `- ${ownReport}`,
    ...(ownReportExcerpt ? ['', '### Excerpt Of Your Own Report', ownReportExcerpt] : [])
  ]
  if (priorFixReports.length > 0) {
    const priorExcerpts = priorFixReports
      .map(p => {
        const text = readTextPrefix(p.reportPath, 4 * 1024).trim()
        return text ? `### Prior Fix Summary (${p.agent})\n${text}` : ''
      })
      .filter(Boolean)
    blocks.push(
      '## Earlier Fixes Already Applied In This Round (Context Only)',
      [
        'Read these earlier fix summaries first so you know what was already updated in the working tree — do NOT revert or duplicate already-resolved fixes:',
        ...priorFixReports.map(p => `- ${p.agent}: ${p.reportPath}`),
        ...(priorExcerpts.length > 0 ? ['', ...priorExcerpts] : [])
      ].join('\n')
    )
  }
  blocks.push(
    '## Fix & Verification Directives',
    [
      `1. Read YOUR OWN review report (${ownReport}) and address ONLY confirmed objective **High / Medium** blocking findings that YOU reported.`,
      '2. Apply the **minimal surgical patch** needed for confirmed High / Medium bugs (skip any item already fixed earlier; leave Low/Info items as advisory notes without opportunistic refactoring).',
      '3. Run the project’s relevant typecheck, build, and test commands after applying fixes to verify zero regressions.',
      '4. HARD GUARDRAIL: Never run `git commit`, `git push`, `git reset --hard`, or switch branches. Leave all fixes cleanly in the working tree so peer reviewers and the owner can inspect the `git diff`.',
      `5. Write your fix summary in ${reportLang} including: fixed items (with file paths and line numbers), verification commands and results, and any findings already resolved or unable to fix.`,
      '6. At the very first line of your fix summary, include this single-line machine-readable comment (the `changedFiles` array must list every file you actually modified — ReviewDock refuses to Undo patches touching undeclared files):',
      '<!-- reviewdock-fix-summary {"status":"fixed|blocked","filesChanged":0,"changedFiles":["<workspace-relative path>"],"testsPassed":true} -->',
      `7. Write to a temporary file in the same directory first, then publish atomically via exclusive hard link to ${fixReportPath}. Preserve any existing target file. Once published, ReviewDock will capture a per-fixer git patch snapshot and automatically continue the sequential fix queue or hand back to peer reviewers (${crossList}) for Round ${round + 1} cross-review.`
    ].join('\n'),
    ''
  )
  return blocks.join('\n\n')
}

function normalizeFixDecisionStatus(raw: unknown): FixDecisionStatus {
  if (typeof raw !== 'string') return 'fixed'
  const s = raw.trim().toLowerCase()
  if (/^(?:skipped|skip|no[-_ ]?fix|false[-_ ]?positive|dismissed)$/.test(s)) return 'skipped'
  if (/^(?:halted|halt|conflict|disagreement|paused|needs[-_ ]?human|needs[-_ ]?decision)$/.test(s)) return 'halted'
  if (/blocked|failed|unable/.test(s)) return 'blocked'
  return 'fixed'
}

export function parseFixSummaryMarkdown(markdown: string): {
  status: FixDecisionStatus
  reason?: string
  filesChanged?: number
  testsPassed?: boolean
  changedFiles?: string[]
} {
  const raw = String(markdown || '').trim()
  if (!raw) return { status: 'blocked' }
  const match = raw.match(/<!--\s*reviewdock-fix-summary\s*(\{[\s\S]*?\})\s*-->/i)
  if (match) {
    try {
      const obj = JSON.parse(match[1]) as Record<string, unknown>
      const status = normalizeFixDecisionStatus(obj.status)
      const reason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim().slice(0, 400) : undefined
      const filesChanged = typeof obj.filesChanged === 'number' && Number.isSafeInteger(obj.filesChanged) && obj.filesChanged >= 0
        ? obj.filesChanged
        : undefined
      const testsPassed = typeof obj.testsPassed === 'boolean' ? obj.testsPassed : undefined
      const changedFiles = Array.isArray(obj.changedFiles)
        ? Array.from(new Set(
            obj.changedFiles
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map(x => x.trim())
          )).slice(0, 200)
        : undefined
      return {
        status,
        ...(reason ? { reason } : {}),
        ...(filesChanged !== undefined ? { filesChanged } : {}),
        ...(testsPassed !== undefined ? { testsPassed } : {}),
        ...(changedFiles !== undefined ? { changedFiles } : {})
      }
    } catch {
      // Fall through to prose check
    }
  }
  const head = raw.split(/\r?\n/).slice(0, 20).join('\n').replace(/[*_`]/g, '')
  if (/(?:status\s*[:：]\s*skipped|all\s+false\s+positives|无需修复|無需修復)/i.test(head)) {
    return { status: 'skipped' }
  }
  if (/(?:status\s*[:：]\s*halted|circuit\s+breaker|reviewers?\s+disagree|暂停自动修复|暫停自動修復)/i.test(head)) {
    return { status: 'halted' }
  }
  if (/(?:status\s*[:：]\s*blocked|unable\s+to\s+fix|cannot\s+fix|无法修复|無法修復)/i.test(head)) {
    return { status: 'blocked' }
  }
  return { status: 'fixed' }
}

export type CoordinatorDecisionRecord = {
  decision: FixDecisionStatus
  reason?: string
  round?: number
  agent?: AgentId
  filesChanged?: number
  testsPassed?: boolean
  changedFiles?: string[]
  mtimeMs: number
  filePath: string
}

export function readCoordinatorDecision(dir: string, expectedRound?: number): CoordinatorDecisionRecord | null {
  const filePath = path.join(dir, 'coordinator-decision.json')
  try {
    const info = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (!info?.isFile() || info.size === 0) return null
    const resolved = fs.realpathSync(filePath)
    if (resolved !== path.resolve(filePath)) return null
    const obj = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    const rawDecision = typeof obj.decision === 'string' ? obj.decision : (typeof obj.status === 'string' ? obj.status : undefined)
    if (!rawDecision) return null
    const decision = normalizeFixDecisionStatus(rawDecision)
    const round = typeof obj.round === 'number' && Number.isSafeInteger(obj.round) && obj.round >= 1 ? obj.round : undefined
    if (expectedRound !== undefined && round !== undefined && round !== expectedRound) return null
    const reason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim().slice(0, 400) : undefined
    const agent = typeof obj.agent === 'string' && DEFAULT_AGENT_ORDER.includes(obj.agent as AgentId) ? (obj.agent as AgentId) : undefined
    const filesChanged = typeof obj.filesChanged === 'number' && Number.isSafeInteger(obj.filesChanged) && obj.filesChanged >= 0
      ? obj.filesChanged
      : undefined
    const testsPassed = typeof obj.testsPassed === 'boolean' ? obj.testsPassed : undefined
    const changedFiles = Array.isArray(obj.changedFiles)
      ? Array.from(new Set(
          obj.changedFiles
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map(x => x.trim())
        )).slice(0, 200)
      : undefined
    return {
      decision,
      ...(reason ? { reason } : {}),
      ...(round !== undefined ? { round } : {}),
      ...(agent ? { agent } : {}),
      ...(filesChanged !== undefined ? { filesChanged } : {}),
      ...(testsPassed !== undefined ? { testsPassed } : {}),
      ...(changedFiles !== undefined ? { changedFiles } : {}),
      mtimeMs: Math.floor(info.mtimeMs),
      filePath
    }
  } catch {
    return null
  }
}

function extractDirectFixDeclaredFiles(reportPath: string, dir: string, agent: AgentId): {
  changedFiles?: string[]
  filesChanged?: number
  testsPassed?: boolean
  fixReportPath: string
} {
  const dedicatedFixPath = path.join(dir, `fix-summary-${agent}.md`)
  const dedicatedStat = fs.lstatSync(dedicatedFixPath, { throwIfNoEntry: false })
  if (dedicatedStat?.isFile() && dedicatedStat.size > 0) {
    const parsed = parseFixSummaryMarkdown(readTextPrefix(dedicatedFixPath, MAX_REPORT_PARSE_BYTES))
    return {
      ...(parsed.changedFiles !== undefined ? { changedFiles: parsed.changedFiles } : {}),
      ...(parsed.filesChanged !== undefined ? { filesChanged: parsed.filesChanged } : {}),
      ...(parsed.testsPassed !== undefined ? { testsPassed: parsed.testsPassed } : {}),
      fixReportPath: dedicatedFixPath
    }
  }
  const rawReport = readTextPrefix(reportPath, MAX_REPORT_PARSE_BYTES)
  if (!rawReport) return { fixReportPath: reportPath }
  const fixMatch = rawReport.match(/<!--\s*reviewdock-fix-summary\s*(\{[\s\S]*?\})\s*-->/i)
  if (fixMatch) {
    const parsed = parseFixSummaryMarkdown(fixMatch[0])
    return {
      ...(parsed.changedFiles !== undefined ? { changedFiles: parsed.changedFiles } : {}),
      ...(parsed.filesChanged !== undefined ? { filesChanged: parsed.filesChanged } : {}),
      ...(parsed.testsPassed !== undefined ? { testsPassed: parsed.testsPassed } : {}),
      fixReportPath: reportPath
    }
  }
  const sumMatch = rawReport.match(/<!--\s*reviewdock-summary\s*(\{[\s\S]*?\})\s*-->/i)
  if (sumMatch) {
    try {
      const obj = JSON.parse(sumMatch[1]) as Record<string, unknown>
      const changedFiles = Array.isArray(obj.changedFiles)
        ? Array.from(new Set(
            obj.changedFiles
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map(x => x.trim())
          )).slice(0, 200)
        : undefined
      const filesChanged = typeof obj.filesChanged === 'number' && Number.isSafeInteger(obj.filesChanged) && obj.filesChanged >= 0
        ? obj.filesChanged
        : changedFiles?.length
      const testsPassed = typeof obj.testsPassed === 'boolean' ? obj.testsPassed : undefined
      return {
        ...(changedFiles !== undefined ? { changedFiles } : {}),
        ...(filesChanged !== undefined ? { filesChanged } : {}),
        ...(testsPassed !== undefined ? { testsPassed } : {}),
        fixReportPath: reportPath
      }
    } catch {
      // Ignore malformed JSON
    }
  }
  return { fixReportPath: reportPath }
}

const MAX_REPORT_PARSE_BYTES = 256 * 1024
const ROUND_CARRYOVER_WINDOW_MS = 24 * 60 * 60 * 1000

function normalizeParsedVerdict(raw?: string): ReviewVerdict {
  if (!raw) return 'unknown'
  const text = raw.replace(/[*_`]/g, '').trim()
  if (!text) return 'unknown'
  if (/pass[_\s-]?with[_\s-]?notes|满轮放行|滿輪放行|有条件通过|有條件通過/i.test(text)) return 'passWithNotes'
  if (/\bblocked?\b|\bneeds[_\s-]?fix\b|阻断|阻斷|不通过|不通過|未通过|未通過|需修复|需修復/i.test(text)) return 'blocked'
  if (/\bincomplete\b|未完成|缺失报告|缺失報告/i.test(text)) return 'incomplete'
  if (/(?:^|[\s:：(\[（【·—-])pass(?:$|[\s.。,，)\]）】·—-])|(?<![不未])通过|(?<![不未])通過/i.test(text)) return 'pass'
  return 'unknown'
}

function classifySeverityToken(token: string): 'high' | 'medium' | 'low' | 'info' | null {
  const t = token.trim().toLowerCase()
  if (!t) return null
  if (/^(blocker|critical|high|高危|高严重度|高嚴重度|严重|嚴重)$/.test(t)) return 'high'
  if (/^(major|medium|中危|中等)$/.test(t)) return 'medium'
  if (/^(minor|nit|low|低优|低優|低危|轻微|輕微)$/.test(t)) return 'low'
  if (/^(info|提示|建议|建議)$/.test(t)) return 'info'
  return null
}

function makeSummary(
  parsed: boolean,
  verdict: ReviewVerdict,
  counts: { high: number; medium: number; low: number; info: number },
  round?: number
): ReportFindingsSummary {
  const high = Math.max(0, Math.trunc(counts.high))
  const medium = Math.max(0, Math.trunc(counts.medium))
  const low = Math.max(0, Math.trunc(counts.low))
  const info = Math.max(0, Math.trunc(counts.info))
  const blocking = high + medium
  const total = blocking + low + info
  let finalVerdict = verdict
  if (parsed && blocking > 0) finalVerdict = 'blocked'
  else if (parsed && total === 0 && finalVerdict === 'unknown') finalVerdict = 'pass'
  return {
    parsed,
    verdict: finalVerdict,
    high,
    medium,
    low,
    info,
    blocking,
    total,
    ...(round !== undefined && Number.isSafeInteger(round) && round >= 1 ? { round } : {})
  }
}

export function parseReviewReportSummary(markdown: string): ReportFindingsSummary {
  const raw = String(markdown || '')
  if (!raw.trim()) return makeSummary(false, 'unknown', { high: 0, medium: 0, low: 0, info: 0 })

  // 1. Deterministic machine-readable summary comment written by ReviewDock spec
  const commentMatch = raw.match(/<!--\s*reviewdock-summary\s*(\{[\s\S]*?\})\s*-->/i)
  if (commentMatch) {
    try {
      const obj = JSON.parse(commentMatch[1]) as Record<string, unknown>
      const h = obj.high, m = obj.medium, l = obj.low
      const i = obj.info === undefined ? 0 : obj.info
      const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
      if (isNonNegInt(h) && isNonNegInt(m) && isNonNegInt(l) && isNonNegInt(i)) {
        const verdict = normalizeParsedVerdict(typeof obj.verdict === 'string' ? obj.verdict : undefined)
        const round = isNonNegInt(obj.round) && obj.round >= 1 ? obj.round : undefined
        return makeSummary(true, verdict, { high: h, medium: m, low: l, info: i }, round)
      }
    } catch {
      // Fall through to structured Markdown parsing if comment JSON was malformed
    }
  }

  const lines = raw.split(/\r?\n/)
  const topLines = lines.slice(0, 40)
  let topVerdict: ReviewVerdict = 'unknown'
  for (const line of topLines) {
    const clean = line.replace(/[*_`]/g, '').trim()
    if (!clean) continue
    if (/verdict|结论|結論|门禁|門禁|\bblocked?\b|\bneeds[_\s-]?fix\b|\bpass[_\s-]?with[_\s-]?notes\b|\bpass\b|阻断|阻斷|不通过|不通過/i.test(clean)) {
      const candidate = normalizeParsedVerdict(clean)
      if (candidate !== 'unknown') {
        topVerdict = candidate
        break
      }
    }
  }

  // 2. Markdown summary table (e.g. | 高危 High | 中危 Medium | 低优 Low | 阻断项合计 |)
  const scanLimit = Math.min(lines.length, 80)
  for (let idx = 0; idx + 2 < scanLimit; idx++) {
    const head = lines[idx].trim()
    const sep = lines[idx + 1].trim()
    const data = lines[idx + 2].trim()
    if (!head.includes('|') || !data.includes('|') || !/^\|?[\s:|\-]+\|?$/.test(sep) || !sep.includes('-')) continue
    const splitCells = (row: string) => row.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.replace(/[*_`]/g, '').trim())
    const headers = splitCells(head)
    const values = splitCells(data)
    if (headers.length < 2 || values.length < 2) continue
    const tableCounts = { high: 0, medium: 0, low: 0, info: 0 }
    let matchedCols = 0
    for (let c = 0; c < Math.min(headers.length, values.length); c++) {
      const col = headers[c]
      if (/合计|合計|总计|總計|total|blocking|阻断|阻斷/i.test(col)) continue
      const numMatch = values[c].match(/^\d+$/)
      if (!numMatch) continue
      const n = Number(numMatch[0])
      if (/(?:高危|高严重|blocker|critical|\bhigh\b)/i.test(col)) { tableCounts.high += n; matchedCols++ }
      else if (/(?:中危|major|\bmedium\b)/i.test(col)) { tableCounts.medium += n; matchedCols++ }
      else if (/(?:低优|低優|低危|minor|\bnit\b|\blow\b)/i.test(col)) { tableCounts.low += n; matchedCols++ }
      else if (/(?:提示|建议|建議|\binfo\b)/i.test(col)) { tableCounts.info += n; matchedCols++ }
    }
    if (matchedCols >= 2) {
      return makeSummary(true, topVerdict, tableCounts)
    }
  }

  // 3. Explicit inline counts in the top summary lines (e.g. "0 High · 2 Medium · 3 Low / Info" or "2 项高危和 4 项中危")
  const inlineCounts = { high: 0, medium: 0, low: 0, info: 0 }
  const seenBuckets = new Set<'high' | 'medium' | 'low' | 'info'>()
  let inFence = false
  for (const rawLine of topLines) {
    if (/^\s*```/.test(rawLine)) { inFence = !inFence; continue }
    if (inFence) continue
    const clean = rawLine.replace(/[*_`]/g, '')
    if (/^\s*#{1,6}\s/.test(clean)) continue
    let line = clean
    const lineBuckets: Partial<Record<'high' | 'medium' | 'low' | 'info', number>> = {}
    // Handle combined "3 Low / Info" or "3 低优/建议" without double counting
    line = line.replace(/(\d+)\s*(?:项|項|个|個|条|條|件)?\s*(?:low\s*\/\s*info|低优\s*\/\s*(?:建议|提示)|低優\s*\/\s*(?:建議|提示))/gi, (_, nStr) => {
      lineBuckets.low = (lineBuckets.low ?? 0) + Number(nStr)
      return ' '
    })
    const beforeRe = /(\d+)\s*(?:项|項|个|個|条|條|件)?\s*(blocker|critical|high|高危|高严重度|高嚴重度|严重|嚴重|major|medium|中危|中等|minor|nit|low|低优|低優|低危|轻微|輕微|info|提示|建议|建議)(?![a-zA-Z])/gi
    let m: RegExpExecArray | null
    while ((m = beforeRe.exec(line)) !== null) {
      const bucket = classifySeverityToken(m[2])
      if (bucket) lineBuckets[bucket] = (lineBuckets[bucket] ?? 0) + Number(m[1])
    }
    const afterRe = /(blocker|critical|high|高危|major|medium|中危|minor|nit|low|低优|低優|低危|info|提示|建议|建議)\s*(?:[（(][^）)]{1,20}[）)])?\s*[:：]\s*(\d+)/gi
    while ((m = afterRe.exec(line)) !== null) {
      const bucket = classifySeverityToken(m[1])
      if (bucket && lineBuckets[bucket] === undefined) lineBuckets[bucket] = Number(m[2])
    }
    for (const bucket of ['high', 'medium', 'low', 'info'] as const) {
      if (lineBuckets[bucket] !== undefined && !seenBuckets.has(bucket)) {
        seenBuckets.add(bucket)
        inlineCounts[bucket] = lineBuckets[bucket]!
      }
    }
    // Stop scanning once a summary line has given us severity metrics
    if (seenBuckets.size >= 2) break
  }
  if (seenBuckets.size > 0) {
    return makeSummary(true, topVerdict, inlineCounts)
  }

  // 4. Structured severity headings fallback (### H1, ### [M1] Medium, or ### under ## 高危 / ## Medium)
  const headingCounts = { high: 0, medium: 0, low: 0, info: 0 }
  let headingMatches = 0
  let sectionBucket: 'high' | 'medium' | 'low' | 'info' | null = null
  inFence = false
  for (const rawLine of lines) {
    if (/^\s*```/.test(rawLine)) { inFence = !inFence; continue }
    if (inFence) continue
    const h2 = rawLine.match(/^##\s+(.+)$/)
    if (h2) {
      const title = h2[1].replace(/[*_`]/g, '')
      if (/无中高危|無中高危|no\s+medium\s*\/\s*high/i.test(title)) sectionBucket = null
      else if (/(?:高危|blocker|critical|\bhigh\b)/i.test(title) && !/(?:中危|\bmedium\b)/i.test(title)) sectionBucket = 'high'
      else if (/(?:中危|major|\bmedium\b)/i.test(title)) sectionBucket = 'medium'
      else if (/(?:低优|低優|低危|minor|\bnit\b|\blow\b)/i.test(title)) sectionBucket = 'low'
      else if (/(?:提示|建议|建議|\binfo\b)/i.test(title)) sectionBucket = 'info'
      else sectionBucket = null
      continue
    }
    const h3 = rawLine.match(/^#{3,4}\s+(.+)$/)
    if (h3) {
      const title = h3[1].replace(/[*_`]/g, '').trim()
      if (/^\[?(?:B|C|H)\d+\]?(?:\s|[·:：.\-]|$)/i.test(title) || /\b(?:blocker|critical|high)\b|高危/i.test(title)) {
        headingCounts.high++; headingMatches++
      } else if (/^\[?M\d+\]?(?:\s|[·:：.\-]|$)/i.test(title) || /\b(?:major|medium)\b|中危/i.test(title)) {
        headingCounts.medium++; headingMatches++
      } else if (/^\[?(?:L|N)\d+\]?(?:\s|[·:：.\-]|$)/i.test(title) || /\b(?:minor|nit|low)\b|低优|低優|低危/i.test(title)) {
        headingCounts.low++; headingMatches++
      } else if (/^\[?I\d+\]?(?:\s|[·:：.\-]|$)/i.test(title) || /\binfo\b/i.test(title)) {
        headingCounts.info++; headingMatches++
      } else if (sectionBucket) {
        headingCounts[sectionBucket]++; headingMatches++
      }
    }
  }
  if (headingMatches > 0) {
    return makeSummary(true, topVerdict, headingCounts)
  }

  // 5. Explicit clean pass with zero findings
  const topText = topLines.join('\n').replace(/[*_`]/g, '')
  if (topVerdict === 'pass' || /(?:0\s*(?:issues?|findings?|problems?|问题|問題|项|項)|no\s+(?:issues?|findings?|bugs?)\s+found|未发现(?:任何)?问题|未發現(?:任何)?問題|无(?:阻断|未决)?问题|零问题)/i.test(topText)) {
    return makeSummary(true, topVerdict === 'unknown' ? 'pass' : topVerdict, { high: 0, medium: 0, low: 0, info: 0 })
  }

  return makeSummary(false, topVerdict, { high: 0, medium: 0, low: 0, info: 0 })
}

function readReportFindings(reportPath: string): ReportFindingsSummary | undefined {
  try {
    const fd = fs.openSync(reportPath, 'r')
    try {
      const buf = Buffer.allocUnsafe(MAX_REPORT_PARSE_BYTES)
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0)
      return parseReviewReportSummary(buf.subarray(0, bytes).toString('utf8'))
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return undefined
  }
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

const CR_SESSION_TITLE_RE = /\[CR\b|review spec|read-only review|code review|代码评审|代码审查|独立复审|独立评审|复审|reviewdock/i

type ListedOrcaAgent = {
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

function toWorktreeSelector(workspaceId: string): string {
  const id = workspaceId.trim()
  if (/^(?:id:|identity:|folder:|path:|name:|branch:)/.test(id)) return id
  return 'id:' + id
}

function sanitizeProjectKey(project: string, hash: string): string {
  const name = segment(project)
  return name.normalize('NFC').replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 40) + '-' + hash
}

function parseRunIdTimestamp(runId: string): number | null {
  const m = runId.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})?Z\b/)
  if (!m) return null
  const ms = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
    m[7] ? Number(m[7]) : 0
  )
  return Number.isFinite(ms) ? ms : null
}

function runStartTimestamp(run: Run): number {
  return run.startedAt || parseRunIdTimestamp(run.runId) || 0
}

function runActivityTimestamp(run: Run): number {
  let maxTs = Math.max(run.startedAt || 0, run.completedAt || 0, run.stopRequestedAt || 0)
  for (const item of run.launched) {
    maxTs = Math.max(maxTs, item.startedAt || 0, item.completedAt || 0, item.reportMtimeMs || 0)
  }
  return maxTs
}

type StopRequestedRecord = {
  requestedAt: number
  notifiedAgents: AgentId[]
  abortedAgents?: AgentId[]
  reason?: 'user' | 'convergence_halted'
  convergenceHalted?: CrConvergenceHalt
  coordinatorDelivery?: StopCoordinatorDelivery
  coordinatorError?: string
}

function readStopRequested(dir: string): StopRequestedRecord | null {
  const file = path.join(dir, 'stop-requested.json')
  try {
    const info = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!info?.isFile()) return null
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      requestedAt?: unknown
      notifiedAgents?: unknown
      abortedAgents?: unknown
      reason?: unknown
      convergenceHalted?: unknown
      coordinatorDelivery?: unknown
      coordinatorError?: unknown
    }
    if (typeof raw?.requestedAt !== 'number' || !Number.isFinite(raw.requestedAt)) return null
    const notifiedAgents = Array.isArray(raw.notifiedAgents)
      ? raw.notifiedAgents.filter((a): a is AgentId => typeof a === 'string' && DEFAULT_AGENT_ORDER.includes(a as AgentId))
      : []
    const abortedAgents = Array.isArray(raw.abortedAgents)
      ? raw.abortedAgents.filter((a): a is AgentId => typeof a === 'string' && DEFAULT_AGENT_ORDER.includes(a as AgentId))
      : undefined
    const reason = raw.reason === 'convergence_halted' || raw.reason === 'user' ? raw.reason : undefined
    const coordinatorDelivery =
      raw.coordinatorDelivery === 'delivered' || raw.coordinatorDelivery === 'checkpointOnly'
        ? raw.coordinatorDelivery
        : undefined
    const coordinatorError = typeof raw.coordinatorError === 'string' && raw.coordinatorError.trim() ? raw.coordinatorError.trim() : undefined
    const convergenceHalted =
      raw.convergenceHalted && typeof raw.convergenceHalted === 'object' && !Array.isArray(raw.convergenceHalted)
        ? (raw.convergenceHalted as CrConvergenceHalt)
        : undefined
    return {
      requestedAt: raw.requestedAt,
      notifiedAgents,
      ...(abortedAgents ? { abortedAgents } : {}),
      ...(reason ? { reason } : {}),
      ...(convergenceHalted ? { convergenceHalted } : {}),
      ...(coordinatorDelivery ? { coordinatorDelivery } : {}),
      ...(coordinatorError ? { coordinatorError } : {})
    }
  } catch {
    return null
  }
}

function writeStopRequested(
  dir: string,
  requestedAt: number,
  notifiedAgents: AgentId[],
  abortedAgents: AgentId[],
  extra?: {
    reason?: 'user' | 'convergence_halted'
    convergenceHalted?: CrConvergenceHalt
    coordinatorDelivery?: StopCoordinatorDelivery
    coordinatorError?: string
  }
) {
  if (fs.realpathSync(dir) !== dir) throw Error('Report directory identity changed')
  const file = path.join(dir, 'stop-requested.json')
  const tmp = file + '.' + randomUUID()
  const payload = {
    requestedAt,
    notifiedAgents,
    abortedAgents,
    ...(extra?.reason ? { reason: extra.reason } : {}),
    ...(extra?.convergenceHalted ? { convergenceHalted: extra.convergenceHalted } : {}),
    ...(extra?.coordinatorDelivery ? { coordinatorDelivery: extra.coordinatorDelivery } : {}),
    ...(extra?.coordinatorError ? { coordinatorError: extra.coordinatorError } : {})
  }
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { flag: 'wx', mode: 0o600 })
  fs.renameSync(tmp, file)
}

function readTextPrefix(file: string, maxBytes = 16 * 1024): string {
  try {
    const info = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!info?.isFile()) return ''
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(1, info.size)))
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0)
      return buf.subarray(0, bytes).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

function parseSpecMetadata(markdown: string, bucketDir?: string): {
  workspacePath?: string
  expected?: AgentId[]
  round?: number
  maxRounds?: number
  focus?: string
  allowPassAtMaxRoundsWithoutMediumOrHigh?: boolean
  previousRunIds?: string[]
} {
  const out: {
    workspacePath?: string
    expected?: AgentId[]
    round?: number
    maxRounds?: number
    focus?: string
    allowPassAtMaxRoundsWithoutMediumOrHigh?: boolean
    previousRunIds?: string[]
  } = {}
  const dirMatch = markdown.match(/^(?:[-*]\s+)?(?:Project directory|Workspace path):\s*(.+)$/mi)
  if (dirMatch?.[1]?.trim()) out.workspacePath = dirMatch[1].trim()

  const expMatch = markdown.match(/^(?:[-*]\s+)?Expected reviewers:\s*(.+)$/mi)
  if (expMatch?.[1]) {
    const parsed = expMatch[1]
      .split(/[,，、\s]+/)
      .map(s => s.trim().toLowerCase())
      .filter((s): s is AgentId => DEFAULT_AGENT_ORDER.includes(s as AgentId))
    if (parsed.length > 0) out.expected = Array.from(new Set(parsed))
  }

  const prevRunSet = new Set<string>()
  const prevLineRe = /^(?:[-*]\s+)?(?:Previous run(?: ID)?|previousRunId)\s*:\s*([a-zA-Z0-9._-]+)\s*$/gmi
  let pm: RegExpExecArray | null
  while ((pm = prevLineRe.exec(markdown)) !== null) {
    if (pm[1]?.trim()) prevRunSet.add(pm[1].trim())
  }
  const artifactRefRe = /([0-9]{8}T[0-9]{6}(?:[0-9]{3})?Z-[a-zA-Z0-9._-]+)[/\\](?:fix-summary-[a-z0-9-]+\.md|fix-[a-z0-9-]+\.patch|[a-z0-9-]+-review\.md|review-summary\.md)/gi
  while ((pm = artifactRefRe.exec(markdown)) !== null) {
    if (pm[1]?.trim()) prevRunSet.add(pm[1].trim())
  }
  if (bucketDir) {
    const bucketBase = path.basename(bucketDir)
    if (bucketBase) {
      const escapedBucket = bucketBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const bucketRefRe = new RegExp(`${escapedBucket}[/\\\\]([^/\\\\\\s\`'")]+)[/\\\\](?:fix-summary-[a-z0-9-]+\\.md|fix-[a-z0-9-]+\\.patch|[a-z0-9-]+-review\\.md|review-summary\\.md)`, 'gi')
      while ((pm = bucketRefRe.exec(markdown)) !== null) {
        if (pm[1]?.trim()) prevRunSet.add(pm[1].trim())
      }
    }
  }
  if (prevRunSet.size > 0) out.previousRunIds = Array.from(prevRunSet)

  const roundPatterns = [
    /\(Round\s+(\d+)\s*\/\s*(\d+)\)/i,
    /^(?:[-*]\s+)?Round:\s*(\d+)\s*(?:of|\/)\s*(\d+)/mi,
    /第\s*(\d+)\s*\/\s*(\d+)\s*轮/,
    /第\s*(\d+)\s*轮[（(]共\s*(\d+)\s*轮/
  ]
  for (const re of roundPatterns) {
    const m = markdown.match(re)
    if (m) {
      const r = Number(m[1])
      const maxR = Number(m[2])
      if (Number.isSafeInteger(r) && r >= 1) out.round = r
      if (Number.isSafeInteger(maxR) && maxR >= 1 && maxR <= 20) out.maxRounds = maxR
      break
    }
  }
  if (!out.maxRounds) {
    const maxMatch = markdown.match(/Max rounds:\s*(\d+)/i)
    if (maxMatch) {
      const maxR = Number(maxMatch[1])
      if (Number.isSafeInteger(maxR) && maxR >= 1 && maxR <= 20) out.maxRounds = maxR
    }
  }

  const focusMatch = markdown.match(/##\s*Additional Focus Notes\s*\r?\n+([^\n#]+)/i)
  if (focusMatch?.[1]) {
    const f = focusMatch[1].trim()
    if (f && !/^(none|n\/a|无|無)$/i.test(f)) out.focus = f
  }
  if (/pass without blocking/i.test(markdown)) out.allowPassAtMaxRoundsWithoutMediumOrHigh = true
  return out
}

function listCandidateBucketDirs(root: string, w: FocusedWorkspaceInfo): Array<{ dir: string; unhashed: boolean }> {
  const hash = workspaceKey(w).slice(0, 16)
  const exactKey = sanitizeProjectKey(w.project, hash)
  const plainKey = segment(w.project).normalize('NFC').replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 40)
  const seen = new Set<string>()
  const buckets: Array<{ dir: string; unhashed: boolean }> = []
  const addIfSafeDir = (name: string, unhashed: boolean) => {
    if (!name || name.startsWith('.') || seen.has(name)) return
    const full = path.join(root, name)
    try {
      const st = fs.lstatSync(full)
      if (!st.isDirectory() || fs.realpathSync(full) !== full) return
      seen.add(name)
      buckets.push({ dir: full, unhashed })
    } catch {
      // Ignore missing or unreadable entries.
    }
  }
  addIfSafeDir(exactKey, false)
  let entries: string[] = []
  try { entries = fs.readdirSync(root) } catch { return buckets }
  for (const name of entries) {
    if (name.endsWith('-' + hash)) addIfSafeDir(name, false)
  }
  if (plainKey && plainKey !== exactKey) addIfSafeDir(plainKey, true)
  return buckets
}

type ExternalRunSidecarState = {
  summaryDocPath?: string
  historyDocPath?: string
  summaryUpdatedAt?: number
  sessionsClosedCount?: number
  sessionsClosedAt?: number
  fixHandoff?: CrFixHandoffState
  convergenceHalted?: CrConvergenceHalt
  itemClosures?: Partial<Record<AgentId, {
    sessionClosedAt?: number
    sessionCloseStatus?: SessionCloseStatus
    sessionCloseError?: string
    sessionCloseDeferredAt?: number
    sessionCloseLastAttemptAt?: number
    sessionCloseAttempts?: number
  }>>
}

function readExternalRunSidecar(dir: string): ExternalRunSidecarState | null {
  try {
    const file = path.join(dir, '.external-state.json')
    const info = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!info?.isFile()) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? (parsed as ExternalRunSidecarState) : null
  } catch {
    return null
  }
}

function writeExternalRunSidecar(run: Run): void {
  const dir = assertReportDirInsideRoot(run.reportDir)
  const itemClosures: NonNullable<ExternalRunSidecarState['itemClosures']> = {}
  for (const item of run.launched) {
    if (item.sessionCloseStatus || item.sessionCloseDeferredAt || item.sessionCloseAttempts) {
      itemClosures[item.agent] = {
        ...(item.sessionClosedAt !== undefined ? { sessionClosedAt: item.sessionClosedAt } : {}),
        ...(item.sessionCloseStatus ? { sessionCloseStatus: item.sessionCloseStatus } : {}),
        ...(item.sessionCloseError ? { sessionCloseError: item.sessionCloseError } : {}),
        ...(item.sessionCloseDeferredAt !== undefined ? { sessionCloseDeferredAt: item.sessionCloseDeferredAt } : {}),
        ...(item.sessionCloseLastAttemptAt !== undefined ? { sessionCloseLastAttemptAt: item.sessionCloseLastAttemptAt } : {}),
        ...(item.sessionCloseAttempts !== undefined ? { sessionCloseAttempts: item.sessionCloseAttempts } : {})
      }
    }
  }
  const payload: ExternalRunSidecarState = {
    ...(run.summaryDocPath ? { summaryDocPath: run.summaryDocPath } : {}),
    ...(run.historyDocPath ? { historyDocPath: run.historyDocPath } : {}),
    ...(run.summaryUpdatedAt !== undefined ? { summaryUpdatedAt: run.summaryUpdatedAt } : {}),
    ...(run.sessionsClosedCount !== undefined ? { sessionsClosedCount: run.sessionsClosedCount } : {}),
    ...(run.sessionsClosedAt !== undefined ? { sessionsClosedAt: run.sessionsClosedAt } : {}),
    ...(run.fixHandoff ? { fixHandoff: run.fixHandoff } : {}),
    ...(run.convergenceHalted ? { convergenceHalted: run.convergenceHalted } : {}),
    ...(Object.keys(itemClosures).length > 0 ? { itemClosures } : {})
  }
  atomicWriteFile(path.join(dir, '.external-state.json'), JSON.stringify(payload, null, 2) + '\n')
}

function fixStepsToHistoryEntries(run: Pick<Run, 'runId' | 'clientRequestId' | 'round' | 'reportDir' | 'fixHandoff'>): CrFixHistoryEntry[] {
  const fx = run.fixHandoff
  if (!fx) return []
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const steps: CrFixStep[] = Array.isArray(fx.queue) && fx.queue.length > 0
    ? fx.queue
    : [{
        agent: fx.fixer,
        phase: fx.phase === 'fixApplied' || fx.phase === 'reReviewTriggered' || fx.phase === 'completed'
          ? 'fixed'
          : fx.phase === 'skipped'
            ? 'skipped'
            : fx.phase === 'halted'
              ? 'halted'
              : fx.phase === 'failed'
                ? 'failed'
                : fx.phase === 'stopped'
                  ? 'stopped'
                  : 'fixing',
        reportPath: fx.reportPath,
        startedAt: fx.startedAt,
        completedAt: fx.completedAt,
        filesChanged: fx.filesChanged,
        testsPassed: fx.testsPassed,
        reason: fx.reason,
        error: fx.error
      }]
  return steps.map(step => ({
    round,
    agent: step.agent,
    runId: run.runId,
    ...(run.clientRequestId ? { clientRequestId: run.clientRequestId } : {}),
    reportDir: run.reportDir,
    phase: step.phase,
    reportPath: step.reportPath,
    ...(step.patchPath ? { patchPath: step.patchPath } : {}),
    ...(step.patchLines !== undefined ? { patchLines: step.patchLines } : {}),
    ...(Array.isArray(step.patchFiles) ? { patchFiles: [...step.patchFiles] } : {}),
    ...(Array.isArray(step.changedFiles) ? { declaredFiles: [...step.changedFiles] } : {}),
    ...(step.filesChanged !== undefined ? { filesChanged: step.filesChanged } : {}),
    ...(step.testsPassed !== undefined ? { testsPassed: step.testsPassed } : {}),
    ...(step.reason ? { reason: step.reason } : {}),
    ...(step.completedAt !== undefined ? { completedAt: step.completedAt } : {}),
    ...(step.revertedAt !== undefined ? { revertedAt: step.revertedAt } : {})
  }))
}

function readHistoricalRunFixInfo(dir: string): Pick<Run, 'runId' | 'clientRequestId' | 'round' | 'reportDir' | 'previousRunId' | 'fixHandoff' | 'fixHistory'> | null {
  try {
    const resolvedDir = assertReportDirInsideRoot(dir)
    const metaPath = path.join(resolvedDir, 'run-meta.json')
    const metaStat = fs.lstatSync(metaPath, { throwIfNoEntry: false })
    if (metaStat?.isFile() && metaStat.size > 0) {
      const meta = readJson(metaPath) as Run
      if (meta && typeof meta.runId === 'string') return meta
    }
    const sidecar = readExternalRunSidecar(resolvedDir)
    if (sidecar?.fixHandoff) {
      const runId = path.basename(resolvedDir)
      const roundMatch = runId.match(/(?:^|[-_])r(\d+)(?:$|[-_])/i)
      const round = roundMatch ? Math.max(1, Number(roundMatch[1])) : 1
      return {
        runId,
        clientRequestId: 'external-' + digest(resolvedDir).slice(0, 24),
        round,
        reportDir: resolvedDir,
        fixHandoff: sidecar.fixHandoff
      }
    }
  } catch {
    // Ignore unreadable ancestor directories
  }
  return null
}

function collectCycleFixHistory(run: Run, extraAncestors: Array<Run | null | undefined> = []): CrFixHistoryEntry[] {
  const byKey = new Map<string, CrFixHistoryEntry>()
  const upsert = (entry: CrFixHistoryEntry) => {
    const key = `${entry.runId}::${entry.agent}`
    byKey.set(key, entry)
  }

  // Seed with any previously persisted history entries (will be refreshed from disk below when available)
  if (Array.isArray(run.fixHistory)) {
    for (const entry of run.fixHistory) {
      if (entry && entry.runId && entry.agent && entry.reportDir) {
        upsert(entry)
      }
    }
  }

  let bucketDir = ''
  try {
    bucketDir = path.dirname(assertReportDirInsideRoot(run.reportDir))
  } catch {
    bucketDir = ''
  }

  // Walk ancestor chain via previousRunId + extraAncestors (e.g. pointerRun)
  const visited = new Set<string>([run.runId])
  const queue: Array<Pick<Run, 'runId' | 'clientRequestId' | 'round' | 'reportDir' | 'previousRunId' | 'fixHandoff' | 'fixHistory'>> = []
  for (const anc of extraAncestors) {
    if (anc && anc.runId && !visited.has(anc.runId)) {
      visited.add(anc.runId)
      queue.push(anc)
    }
  }
  const enqueueRunId = (prevId?: string) => {
    if (!prevId || !bucketDir || visited.has(prevId)) return
    const safeName = path.basename(prevId)
    if (!safeName || safeName === '.' || safeName === '..' || safeName !== prevId) return
    visited.add(prevId)
    const loaded = readHistoricalRunFixInfo(path.join(bucketDir, safeName))
    if (loaded) queue.push(loaded)
  }
  enqueueRunId(run.previousRunId)

  let hops = 0
  const maxHops = Math.max(20, run.maxRounds || 3)
  while (queue.length > 0 && hops < maxHops) {
    hops++
    const anc = queue.shift()!
    // Refresh from disk so revertedAt / patchPath changes on ancestor runs are always reflected live!
    const refreshed = anc.reportDir ? readHistoricalRunFixInfo(anc.reportDir) : null
    const source = refreshed ?? anc
    for (const entry of fixStepsToHistoryEntries(source)) {
      upsert(entry)
    }
    if (Array.isArray(source.fixHistory)) {
      for (const h of source.fixHistory) {
        if (h && h.runId && h.agent) {
          const diskAnc = h.reportDir ? readHistoricalRunFixInfo(h.reportDir) : null
          if (diskAnc) {
            for (const de of fixStepsToHistoryEntries(diskAnc)) upsert(de)
          } else {
            upsert(h)
          }
        }
      }
    }
    enqueueRunId(source.previousRunId)
  }

  // Also refresh any seeded history entries from their own on-disk metadata
  for (const [key, entry] of Array.from(byKey.entries())) {
    if (entry.runId === run.runId) continue
    const diskRec = entry.reportDir ? readHistoricalRunFixInfo(entry.reportDir) : null
    if (diskRec) {
      const fresh = fixStepsToHistoryEntries(diskRec).find(e => e.agent === entry.agent)
      if (fresh) byKey.set(key, fresh)
    }
  }

  // Current run's own fix steps always take precedence
  for (const entry of fixStepsToHistoryEntries(run)) {
    upsert(entry)
  }

  return Array.from(byKey.values()).sort(
    (a, b) => a.round - b.round || (a.completedAt || 0) - (b.completedAt || 0) || a.agent.localeCompare(b.agent)
  )
}

function collectCycleRunIds(run: Run): Set<string> {
  const ids = new Set<string>([run.runId])
  let bucketDir = ''
  try {
    bucketDir = path.dirname(assertReportDirInsideRoot(run.reportDir))
  } catch {
    return ids
  }
  let curPrev = run.previousRunId
  let hops = 0
  while (curPrev && hops < 20 && !ids.has(curPrev)) {
    hops++
    ids.add(curPrev)
    const safeName = path.basename(curPrev)
    if (!safeName || safeName !== curPrev) break
    const loaded = readHistoricalRunFixInfo(path.join(bucketDir, safeName))
    curPrev = loaded?.previousRunId
  }
  return ids
}

function reconcileExternalRoundFixArtifacts(run: Run, dir: string, parentDir?: string): boolean {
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
  detectedFixFiles.sort((a, b) => a.mtimeMs - b.mtimeMs)
  const decision = readCoordinatorDecision(dir, run.round)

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

  const originReviewers = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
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
    }
  }

  return changed
}

function synthesizeExternalRun(
  dir: string,
  runId: string,
  w: FocusedWorkspaceInfo,
  realWorkspace: string,
  requireWorkspaceMatch: boolean,
  fallbackRound: number,
  defaultMaxRounds: number,
  pointerRun?: Run | null
): Run | null {
  let entries: string[]
  try { entries = fs.readdirSync(dir) } catch { return null }
  const specAgents = new Map<AgentId, { file: string; mtimeMs: number }>()
  const reportAgents = new Map<AgentId, { file: string; mtimeMs: number; size: number }>()
  for (const name of entries) {
    const specMatch = name.match(/^spec-([a-z0-9-]+)\.md$/)
    if (specMatch && DEFAULT_AGENT_ORDER.includes(specMatch[1] as AgentId)) {
      const full = path.join(dir, name)
      const st = fs.lstatSync(full, { throwIfNoEntry: false })
      if (st?.isFile()) specAgents.set(specMatch[1] as AgentId, { file: full, mtimeMs: Math.floor(st.mtimeMs) })
      continue
    }
    const repMatch = name.match(/^([a-z0-9-]+)-review\.md$/)
    if (repMatch && DEFAULT_AGENT_ORDER.includes(repMatch[1] as AgentId)) {
      const full = path.join(dir, name)
      const st = fs.lstatSync(full, { throwIfNoEntry: false })
      if (st?.isFile()) reportAgents.set(repMatch[1] as AgentId, { file: full, mtimeMs: Math.floor(st.mtimeMs), size: st.size })
    }
  }
  if (specAgents.size === 0 && reportAgents.size === 0) return null

  let parsedWorkspacePath: string | undefined
  let parsedExpected: AgentId[] | undefined
  let round: number | undefined
  let maxRounds: number | undefined
  let focus = ''
  let parsedAllowPass: boolean | undefined

  for (const [, info] of specAgents) {
    const meta = parseSpecMetadata(readTextPrefix(info.file))
    if (!parsedWorkspacePath && meta.workspacePath) parsedWorkspacePath = meta.workspacePath
    if (!parsedExpected && meta.expected) parsedExpected = meta.expected
    if (!round && meta.round) round = meta.round
    if (!maxRounds && meta.maxRounds) maxRounds = meta.maxRounds
    if (!focus && meta.focus) focus = meta.focus
    if (meta.allowPassAtMaxRoundsWithoutMediumOrHigh !== undefined) {
      parsedAllowPass = meta.allowPassAtMaxRoundsWithoutMediumOrHigh
    }
  }

  if (requireWorkspaceMatch) {
    if (!parsedWorkspacePath) return null
    try {
      if (fs.realpathSync(parsedWorkspacePath) !== realWorkspace) return null
    } catch {
      return null
    }
  }

  const orderedAgents: AgentId[] = []
  const pushAgent = (a: AgentId) => { if (!orderedAgents.includes(a)) orderedAgents.push(a) }
  for (const a of parsedExpected || []) pushAgent(a)
  for (const a of DEFAULT_AGENT_ORDER) {
    if (specAgents.has(a) || reportAgents.has(a)) pushAgent(a)
  }
  if (orderedAgents.length === 0) return null

  const idTs = parseRunIdTimestamp(runId)
  let minContentTs = Number.POSITIVE_INFINITY
  let maxContentTs = 0
  for (const info of specAgents.values()) {
    minContentTs = Math.min(minContentTs, info.mtimeMs)
    maxContentTs = Math.max(maxContentTs, info.mtimeMs)
  }
  for (const info of reportAgents.values()) {
    minContentTs = Math.min(minContentTs, info.mtimeMs)
    maxContentTs = Math.max(maxContentTs, info.mtimeMs)
  }
  const startedAt = idTs ?? (Number.isFinite(minContentTs) ? minContentTs : Date.now())

  let orchestrationRunId: string | undefined
  const orchRunFile = path.join(dir, 'orchestration-run.json')
  const orchRunStat = fs.lstatSync(orchRunFile, { throwIfNoEntry: false })
  if (orchRunStat?.isFile() && orchRunStat.size > 0) {
    try {
      const parsed = JSON.parse(readTextPrefix(orchRunFile, 64 * 1024)) as { result?: { runId?: string; id?: string; run?: { id?: string } } }
      const oid = parsed?.result?.runId || parsed?.result?.id || parsed?.result?.run?.id
      if (typeof oid === 'string' && oid.trim()) orchestrationRunId = oid.trim()
    } catch { /* ignore partial file */ }
  }

  const sidecar = readExternalRunSidecar(dir)

  const launched: AgentResult[] = orderedAgents.map((agent) => {
    const specInfo = specAgents.get(agent)
    const repInfo = reportAgents.get(agent)
    const reportPath = path.join(dir, agent + '-review.md')
    const item: AgentResult = repInfo && repInfo.size > 0
      ? (() => {
          const findings = readReportFindings(reportPath)
          if (!round && findings?.round) round = findings.round
          return {
            agent,
            status: 'accepted',
            stage: 'reportReady',
            requested: {},
            effective: {},
            reportPath,
            startedAt: specInfo?.mtimeMs ?? startedAt,
            completedAt: repInfo.mtimeMs,
            reportMtimeMs: repInfo.mtimeMs,
            reportSize: repInfo.size,
            ...(findings ? { findings } : {})
          }
        })()
      : {
          agent,
          status: 'accepted',
          stage: 'promptDelivered',
          requested: {},
          effective: {},
          reportPath,
          startedAt: specInfo?.mtimeMs ?? startedAt
        }

    const outFile = path.join(dir, `dispatch-${agent}.out`)
    const outStat = fs.lstatSync(outFile, { throwIfNoEntry: false })
    if (outStat?.isFile() && outStat.size > 0) {
      const parsedOut = parseOrchestrationDispatchOut(readTextPrefix(outFile, 256 * 1024))
      if (parsedOut) {
        if (parsedOut.runId && !orchestrationRunId) orchestrationRunId = parsedOut.runId
        if (parsedOut.dispatchId) item.dispatchId = parsedOut.dispatchId
        if (parsedOut.handle) item.launchRef = parsedOut.handle
        if (parsedOut.workerMode) {
          item.workerMode = parsedOut.workerMode
          item.launchSurface = parsedOut.workerMode === 'structured' ? 'chat' : 'terminal'
        }
        if (parsedOut.ok === false && item.stage !== 'reportReady') {
          item.status = 'failed'
          item.error = (parsedOut.error || 'Orca orchestration worker-start failed').slice(0, 600)
        }
      }
    }

    const closure = sidecar?.itemClosures?.[agent]
    if (closure) {
      if (closure.sessionClosedAt !== undefined) item.sessionClosedAt = closure.sessionClosedAt
      if (closure.sessionCloseStatus) item.sessionCloseStatus = closure.sessionCloseStatus
      if (closure.sessionCloseError) item.sessionCloseError = closure.sessionCloseError
      if (closure.sessionCloseDeferredAt !== undefined) item.sessionCloseDeferredAt = closure.sessionCloseDeferredAt
      if (closure.sessionCloseLastAttemptAt !== undefined) item.sessionCloseLastAttemptAt = closure.sessionCloseLastAttemptAt
      if (closure.sessionCloseAttempts !== undefined) item.sessionCloseAttempts = closure.sessionCloseAttempts
    }
    return item
  })

  const effectiveRound = round ?? Math.max(1, fallbackRound)
  const isOrchestratedFollowUp = Boolean(
    pointerRun &&
    path.dirname(pointerRun.reportDir) === path.dirname(dir) &&
    pointerRun.dispatchMode === 'orchestrated' &&
    pointerRun.allowDirectFixAndReReview &&
    pointerRun.fixHandoff &&
    effectiveRound > pointerRun.round &&
    startedAt >= (pointerRun.startedAt || 0)
  )

  const stopInfo = readStopRequested(dir)
  if (stopInfo) maxContentTs = Math.max(maxContentTs, stopInfo.requestedAt)
  const readyCount = launched.filter(x => x.stage === 'reportReady').length
  const terminalCount = launched.filter(x => x.stage === 'reportReady' || x.status === 'failed' || x.status === 'cancelled').length
  const completedAt = terminalCount === launched.length
    ? launched.reduce((acc, x) => Math.max(acc, x.completedAt || 0), 0) || startedAt
    : undefined
  const baseTs = Math.max(startedAt, maxContentTs, completedAt || 0, sidecar?.summaryUpdatedAt || 0, sidecar?.sessionsClosedAt || 0)
  const revision = Math.max(1, Math.floor(baseTs) * 10 + readyCount + (stopInfo ? 1 : 0))

  const fixedAgents = isOrchestratedFollowUp && pointerRun?.fixHandoff
    ? (Array.isArray(pointerRun.fixHandoff.queue) && pointerRun.fixHandoff.queue.some(s => s.phase === 'fixed')
        ? pointerRun.fixHandoff.queue.filter(s => s.phase === 'fixed').map(s => s.agent)
        : [pointerRun.fixHandoff.fixer])
    : []

  const run: Run = {
    runId,
    revision,
    clientRequestId: 'external-' + digest(dir).slice(0, 24),
    round: effectiveRound,
    startedAt,
    ...(completedAt ? { completedAt } : {}),
    ...(stopInfo
      ? {
          stopRequestedAt: stopInfo.requestedAt,
          stopNotifiedAgents: stopInfo.notifiedAgents,
          ...(stopInfo.reason ? { stopReason: stopInfo.reason } : {}),
          ...(stopInfo.coordinatorDelivery ? { stopCoordinatorDelivery: stopInfo.coordinatorDelivery } : {}),
          ...(stopInfo.coordinatorError ? { stopCoordinatorError: stopInfo.coordinatorError } : {})
        }
      : {}),
    project: segment(w.project),
    workspacePath: realWorkspace,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: w.workspaceId,
    hostId: w.hostId,
    kind: w.kind,
    branch: w.branch,
    reportDir: dir,
    focus: focus || (isOrchestratedFollowUp ? pointerRun!.focus : ''),
    maxRounds: maxRounds ?? (isOrchestratedFollowUp ? pointerRun!.maxRounds : defaultMaxRounds),
    allowPassAtMaxRoundsWithoutMediumOrHigh:
      parsedAllowPass ?? (isOrchestratedFollowUp ? pointerRun!.allowPassAtMaxRoundsWithoutMediumOrHigh : false),
    ...(isOrchestratedFollowUp
      ? {
          dispatchMode: 'orchestrated' as const,
          allowDirectFixAndReReview: pointerRun!.allowDirectFixAndReReview,
          autoCloseCompletedSessions: pointerRun!.autoCloseCompletedSessions,
          ...(pointerRun!.reviewScope ? { reviewScope: pointerRun!.reviewScope } : {}),
          resolvedScopeSummary: pointerRun!.resolvedScopeSummary
            ? `${pointerRun!.resolvedScopeSummary} → Peer fixes in the working tree`
            : 'Peer fixes in the working tree',
          originReviewers: pointerRun!.originReviewers ? [...pointerRun!.originReviewers] : [...pointerRun!.expected],
          previousRunId: pointerRun!.runId,
          ...(fixedAgents.length > 0 ? { fixedBy: fixedAgents[0], fixedByAgents: fixedAgents } : {}),
          ...(pointerRun!.coordinator
            ? {
                coordinator: {
                  ...pointerRun!.coordinator,
                  ...(orchestrationRunId ? { orchestrationRunId } : {})
                }
              }
            : {})
        }
      : {}),
    ...(sidecar?.fixHandoff ? { fixHandoff: structuredClone(sidecar.fixHandoff) } : {}),
    ...(sidecar?.convergenceHalted ? { convergenceHalted: structuredClone(sidecar.convergenceHalted) } : {}),
    ...(sidecar?.summaryDocPath ? { summaryDocPath: sidecar.summaryDocPath } : {}),
    ...(sidecar?.historyDocPath ? { historyDocPath: sidecar.historyDocPath } : {}),
    ...(sidecar?.summaryUpdatedAt !== undefined ? { summaryUpdatedAt: sidecar.summaryUpdatedAt } : {}),
    ...(sidecar?.sessionsClosedCount !== undefined ? { sessionsClosedCount: sidecar.sessionsClosedCount } : {}),
    ...(sidecar?.sessionsClosedAt !== undefined ? { sessionsClosedAt: sidecar.sessionsClosedAt } : {}),
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: [...orderedAgents],
    actual: [],
    failed: [],
    reportsComplete: false,
    launched
  }
  if (reconcileExternalRoundFixArtifacts(run, dir, isOrchestratedFollowUp ? pointerRun!.reportDir : undefined)) {
    try { writeExternalRunSidecar(run) } catch { /* ignore */ }
  }
  const history = collectCycleFixHistory(run, isOrchestratedFollowUp ? [pointerRun] : [])
  if (history.length > 0) run.fixHistory = history
  summarize(run)
  if (run.launched.some(x => x.stage === 'reportReady')) {
    recomputeRunDedupedFindings(run)
  }
  return run
}

function inspectRunDirSortTimestamp(dir: string, runId: string): { sortTs: number; hasMeta: boolean; valid: boolean } {
  const metaPath = path.join(dir, 'run-meta.json')
  const metaStat = fs.lstatSync(metaPath, { throwIfNoEntry: false })
  if (metaStat?.isFile()) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { startedAt?: unknown }
      const ts = typeof meta?.startedAt === 'number' && Number.isFinite(meta.startedAt)
        ? meta.startedAt
        : parseRunIdTimestamp(runId) ?? Math.floor(metaStat.mtimeMs)
      return { sortTs: ts, hasMeta: true, valid: true }
    } catch {
      return { sortTs: parseRunIdTimestamp(runId) ?? Math.floor(metaStat.mtimeMs), hasMeta: true, valid: true }
    }
  }
  let entries: string[]
  try { entries = fs.readdirSync(dir) } catch { return { sortTs: 0, hasMeta: false, valid: false } }
  let maxMtime = 0
  let hasReviewFile = false
  for (const name of entries) {
    const specMatch = name.match(/^spec-([a-z0-9-]+)\.md$/)
    const repMatch = name.match(/^([a-z0-9-]+)-review\.md$/)
    const agent = specMatch?.[1] || repMatch?.[1]
    if (agent && DEFAULT_AGENT_ORDER.includes(agent as AgentId)) {
      hasReviewFile = true
      const st = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })
      if (st?.isFile()) maxMtime = Math.max(maxMtime, Math.floor(st.mtimeMs))
    }
  }
  if (!hasReviewFile) return { sortTs: 0, hasMeta: false, valid: false }
  const idTs = parseRunIdTimestamp(runId)
  return { sortTs: idTs ?? maxMtime, hasMeta: false, valid: true }
}

function scanLatestBucketRun(w: FocusedWorkspaceInfo, defaultMaxRounds = 3, pointerRun?: Run | null): Run | null {
  let root: string
  try { root = rootDir(false) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  let realWorkspace: string
  try { realWorkspace = fs.realpathSync(w.path) } catch { return null }
  const buckets = listCandidateBucketDirs(root, w)
  let best: { run: Run; sortTs: number; hasMeta: boolean } | null = null

  for (const bucket of buckets) {
    let subNames: string[]
    try { subNames = fs.readdirSync(bucket.dir) } catch { continue }
    const candidates: Array<{ dir: string; runId: string; sortTs: number; hasMeta: boolean }> = []
    for (const runId of subNames) {
      if (!runId || runId.startsWith('.')) continue
      const full = path.join(bucket.dir, runId)
      let st: fs.Stats
      try {
        st = fs.lstatSync(full)
        if (!st.isDirectory() || fs.realpathSync(full) !== full) continue
      } catch {
        continue
      }
      const info = inspectRunDirSortTimestamp(full, runId)
      if (!info.valid) continue
      candidates.push({ dir: full, runId, sortTs: info.sortTs, hasMeta: info.hasMeta })
    }
    if (candidates.length === 0) continue
    candidates.sort((a, b) => b.sortTs - a.sortTs || b.runId.localeCompare(a.runId))
    for (const cand of candidates) {
      if (best && cand.sortTs < best.sortTs) break
      let run: Run | null = null
      if (cand.hasMeta) {
        try {
          const meta = readJson(path.join(cand.dir, 'run-meta.json')) as { clientRequestId?: unknown; workspacePath?: unknown }
          if (bucket.unhashed && typeof meta?.workspacePath === 'string') {
            try { if (fs.realpathSync(meta.workspacePath) !== realWorkspace) continue } catch { continue }
          }
          if (typeof meta?.clientRequestId === 'string') run = getRunStatus(meta.clientRequestId)
        } catch {
          run = null
        }
      } else {
        run = synthesizeExternalRun(cand.dir, cand.runId, w, realWorkspace, bucket.unhashed, candidates.length, defaultMaxRounds, pointerRun)
      }
      if (!run) continue
      const candidateSortTs = runStartTimestamp(run)
      if (!best || candidateSortTs > best.sortTs || (candidateSortTs === best.sortTs && run.round > best.run.round)) {
        best = { run, sortTs: candidateSortTs, hasMeta: cand.hasMeta }
      }
      break
    }
  }
  return best?.run ?? null
}

export function clearWorkspaceRun(w: FocusedWorkspaceInfo): boolean {
  const existing = latestWorkspaceRun(w)
  let root: string
  try { root = rootDir(false) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
  const pointerDir = safeDir(root, '.workspaces', true)
  const file = path.join(pointerDir, workspaceKey(w) + '.json')
  let hadPointer = false
  try {
    const raw = readJson(file) as { clientRequestId?: unknown }
    if (typeof raw?.clientRequestId === 'string') hadPointer = true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  if (!existing && !hadPointer) return false
  const clearedAt = Math.max(Date.now(), existing ? runActivityTimestamp(existing) : 0)
  const tmp = file + '.' + randomUUID()
  fs.writeFileSync(tmp, JSON.stringify({ clearedAt }), { flag: 'wx', mode: 0o600 })
  fs.renameSync(tmp, file)
  return true
}

function normalizeLiveAgentState(raw: unknown): LiveAgentState | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase()
  if (s === 'working' || s === 'running' || s === 'active' || s === 'thinking') return 'working'
  if (s === 'waiting' || s === 'permission' || s === 'needs_input') return 'waiting'
  if (s === 'blocked') return 'blocked'
  if (s === 'done' || s === 'idle' || s === 'completed') return 'done'
  return null
}

function extractOrcaSessionArg(launchRef?: string): string | null {
  if (!launchRef || typeof launchRef !== 'string') return null
  const ref = launchRef.trim()
  if (/^orca_session_id:[a-zA-Z0-9._:-]+$/.test(ref)) return ref
  const m = ref.match(/^structured-agent-session-([0-9a-fA-F-]{8,64})$/)
  if (m) return 'orca_session_id:' + m[1]
  return null
}

async function listWorkspaceAgents(run: Run, invoke: Execute = execute): Promise<ListedOrcaAgent[]> {
  if (!run.workspaceId) return []
  const cli = resolveOrcaCliBin()
  try {
    const { stdout } = await invoke(
      cli,
      ['agent', 'list', '--worktree', toWorktreeSelector(run.workspaceId), '--environment', 'local', '--json'],
      run.workspacePath
    )
    const parsed = JSON.parse(stdout) as { ok?: boolean; result?: { agents?: ListedOrcaAgent[] } }
    if (parsed?.ok !== true || !Array.isArray(parsed.result?.agents)) return []
    return parsed.result.agents
  } catch {
    return []
  }
}

function findMatchingCrAgentSession(agents: ListedOrcaAgent[], item: AgentResult, run: Run): ListedOrcaAgent | null {
  const minTs = run.startedAt ? run.startedAt - 60_000 : 0
  const matches = agents.filter((a) => {
    if (!a || a.agent !== item.agent) return false
    if (a.hostId && a.hostId !== 'local') return false
    if (typeof a.orcaSessionId !== 'string' || !a.orcaSessionId.trim()) return false
    const title = typeof a.title === 'string' ? a.title : ''
    const lastMsg = typeof a.lastAssistantMessage === 'string' ? a.lastAssistantMessage : ''
    const isCrSession = CR_SESSION_TITLE_RE.test(title) || lastMsg.includes(run.runId) || lastMsg.includes(item.reportPath)
    if (!isCrSession) return false
    if (minTs > 0 && typeof a.updatedAt === 'number' && Number.isFinite(a.updatedAt) && a.updatedAt < minTs) return false
    return true
  })
  if (matches.length === 0) return null
  const rank = (s?: string) => {
    const n = normalizeLiveAgentState(s)
    if (n === 'working') return 3
    if (n === 'waiting' || n === 'blocked') return 2
    return 1
  }
  matches.sort((a, b) => rank(b.state) - rank(a.state) || (b.updatedAt || 0) - (a.updatedAt || 0))
  return matches[0]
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
      : exec(cli, args, { timeout: 1500, maxBuffer: 2 * 1024 * 1024 })
  const enriched = structuredClone(run)
  const needsDiscovery =
    enriched.launched.some(x => x.status === 'accepted' && x.stage !== 'reportReady' && !extractOrcaSessionArg(x.launchRef)) ||
    Boolean(
      activeFix &&
      !extractOrcaSessionArg(
        activeFix.queue?.find(s => s.phase === 'fixing')?.launchRef ||
        activeFix.launchRef ||
        (activeFix.owner === 'originalSession' ? enriched.coordinator?.handle : undefined)
      )
    )
  const discoveredAgents = needsDiscovery && !customExec ? await listWorkspaceAgents(enriched) : []

  const matchTerminalInDiscovered = (ref: string, agent: AgentId): ListedOrcaAgent | null => {
    const clean = ref.trim()
    const exact = discoveredAgents.find(
      a => a && a.agent === agent && (a.terminalHandle === clean || a.handle === clean || (typeof a.paneKey === 'string' && a.paneKey.includes(clean)))
    )
    if (exact) return exact
    return discoveredAgents.find(a => a && a.agent === agent && a.kind === 'terminal' && CR_SESSION_TITLE_RE.test(a.title || '')) ?? null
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
          return
        }
        const match = findMatchingCrAgentSession(discoveredAgents, item, enriched)
        if (match?.orcaSessionId) {
          item.launchRef = 'orca_session_id:' + match.orcaSessionId
          const state = normalizeLiveAgentState(match.state)
          if (state) item.liveState = state
          if (typeof match.updatedAt === 'number' && Number.isFinite(match.updatedAt)) {
            item.liveUpdatedAt = match.updatedAt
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
                if (hasFixFile || readCoordinatorDecision(disk.reportDir, disk.round)) return false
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

function segment(value: string) {
  if (!value.trim() || value === '.' || value === '..' || /[/\\\x00-\x1f]/.test(value)) throw Error('Invalid path segment')
  return value
}
const digest = (v: string) => createHash('sha256').update(v).digest('hex')
const reportsRoot = () => path.resolve(process.env.CR_MODEL_SWITCHER_REPORTS_DIR || path.join(os.homedir(), '.orca/cr-reports'))
function safeDir(parent: string, name: string, create: boolean) {
  const dir = path.join(parent, segment(name))
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700, recursive: false }) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
  }
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) throw Error('Report directory contains a symlink or is invalid')
  return dir
}
function rootDir(create: boolean) {
  const base = reportsRoot()
  if (create) fs.mkdirSync(base, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(base).isDirectory()) throw Error('Report root directory cannot be a symlink')
  return fs.realpathSync(base)
}
function workspaceKey(w: FocusedWorkspaceInfo) {
  return digest(JSON.stringify([w.hostId, w.kind, w.workspaceId, fs.realpathSync(w.path)]))
}

export function workspacePointerRun(w: FocusedWorkspaceInfo): Run | null {
  try {
    const pointer = readJson(path.join(safeDir(rootDir(false), '.workspaces', false), workspaceKey(w) + '.json')) as {
      clientRequestId?: unknown
      clearedAt?: unknown
    }
    if (typeof pointer?.clientRequestId !== 'string') return null
    const run = getRunStatus(pointer.clientRequestId)
    if (!run) return null
    if (typeof pointer?.clearedAt === 'number' && Number.isFinite(pointer.clearedAt) && runActivityTimestamp(run) <= pointer.clearedAt) {
      return null
    }
    return run
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    return null
  }
}

export function latestWorkspaceRun(w: FocusedWorkspaceInfo, defaultMaxRounds = 3): Run | null {
  let clearedAt = 0
  let pointerRun: Run | null = null
  try {
    const pointer = readJson(path.join(safeDir(rootDir(false), '.workspaces', false), workspaceKey(w) + '.json')) as {
      clientRequestId?: unknown
      clearedAt?: unknown
    }
    if (typeof pointer?.clearedAt === 'number' && Number.isFinite(pointer.clearedAt)) {
      clearedAt = pointer.clearedAt
    }
    if (typeof pointer?.clientRequestId === 'string') {
      pointerRun = getRunStatus(pointer.clientRequestId)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  const bucketRun = scanLatestBucketRun(w, defaultMaxRounds, pointerRun)
  const candidates = [pointerRun, bucketRun].filter((r): r is Run => !!r)
  const visible = clearedAt > 0
    ? candidates.filter(r => runActivityTimestamp(r) > clearedAt)
    : candidates
  if (visible.length === 0) return null
  if (visible.length === 1) return visible[0]
  if (visible[0].reportDir === visible[1].reportDir) return visible[0]
  visible.sort((a, b) =>
    runStartTimestamp(b) - runStartTimestamp(a) ||
    b.round - a.round ||
    runActivityTimestamp(b) - runActivityTimestamp(a)
  )
  return visible[0]
}

function requestKey(id: string) {
  if (!/^[a-zA-Z0-9_-]{12,100}$/.test(id)) throw Error('Invalid request identifier format')
  return digest(id) + '.json'
}
function readJson(file: string) {
  if (!fs.lstatSync(file).isFile()) throw Error('Run record is not a regular file')
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}
function summarize(run: Run) {
  run.actual = run.launched.filter(x => x.status === 'accepted').map(x => x.agent)
  run.failed = run.launched.filter(x => x.status === 'failed' || x.status === 'cancelled').map(x => x.agent)
  run.reportsComplete = run.launched.length > 0 && run.launched.every(x => x.stage === 'reportReady')
  run.gate = evaluateGate(run)
  return run
}
export function getRunStatus(clientRequestId: string): Run | null {
  const key = requestKey(clientRequestId)
  let index
  try { index = readJson(path.join(safeDir(rootDir(false), '.requests', false), key)) }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null; throw err }
  const dir = safeDir(safeDir(rootDir(false), index.projectKey, false), index.runId, false)
  const run: Run = readJson(path.join(dir, 'run-meta.json'))
  if (run.clientRequestId !== index.clientRequestId || run.reportDir !== dir || run.runId !== index.runId) throw Error('Run record verification failed')
  let stopped = false
  if (!run.dispatchSettled) {
    try { process.kill(run.ownerPid, 0) } catch (err) { stopped = (err as NodeJS.ErrnoException).code === 'ESRCH' }
    if (!stopped) {
      summarize(run)
      return run
    }
  }
  // Dispatcher has finished writing; subsequent queries only reconcile existing evidence without re-launching agents.
  const lock = tryAcquireExclusiveLock(path.join(dir, '.status.lock'), STATUS_LOCK_TTL_MS)
  if (!lock) {
    summarize(run)
    return run
  }
  try {
    const current: Run = readJson(path.join(dir, 'run-meta.json'))
    const baseRevision = current.revision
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
          const evidence = readJson(receipt)
          Object.assign(item, parseLaunchReceipt(evidence.stdout || evidence.stderr))
        }
      }
      if (item.agent === 'codex' && item.chatLaunch && (item.stage === 'sessionRequired' || item.stage === 'submitting')) {
        const file = path.join(dir, 'codex-chat-receipt.json')
        if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
          const receipt = readJson(file)
          const frozen = item.chatLaunch.settings
          const verified = receipt.ok === true && receipt.policyVersion === 2 && receipt.selector === current.workspaceId &&
            receipt.cwd === current.workspacePath && receipt.model === (frozen.model ?? null) && receipt.effort === (frozen.effort ?? null) &&
            typeof receipt.dispatchId === 'string' && !!receipt.dispatchId && !!receipt.codexThreadId && !!receipt.titleVerification
          Object.assign(item, { status: verified ? 'accepted' : 'unknown', stage: verified ? 'promptDelivered' : 'submitting',
            effective: { ...(receipt.model ? { model: receipt.model } : {}), ...(receipt.effort ? { effort: receipt.effort } : {}) },
            dispatchId: receipt.dispatchId, launchRef: receipt.codexThreadId,
            error: verified ? undefined : 'Chat receipt does not match frozen settings or workspace. Check the original dispatch.' })
          changed = true
          if (!verified) continue
        } else if (item.status === 'failed' && fs.lstatSync(path.join(dir, 'codex-chat.claim'), { throwIfNoEntry: false })) {
          Object.assign(item, { status: 'unknown', stage: 'submitting', error: 'Coordinator session claimed this run. Check the original dispatch.' })
          changed = true
        } else continue
      }
      if (!['accepted', 'unknown'].includes(item.status)) continue
      const info = fs.lstatSync(item.reportPath, { throwIfNoEntry: false })
      const available = info?.isFile() && info.size > 0
      if (item.stage === 'reportReady' && !available) {
        item.stage = 'promptDelivered'
        delete item.findings
        delete item.reportMtimeMs
        delete item.reportSize
        delete item.completedAt
        changed = true
      } else if (available) {
        const mtimeMs = Math.floor(info.mtimeMs)
        if (item.stage !== 'reportReady') {
          item.status = 'accepted'
          item.stage = 'reportReady'
          item.completedAt = item.completedAt ?? mtimeMs
          changed = true
        }
        if (!item.findings || item.reportMtimeMs !== mtimeMs || item.reportSize !== info.size) {
          const parsed = readReportFindings(item.reportPath)
          if (parsed) {
            item.findings = parsed
            item.reportMtimeMs = mtimeMs
            item.reportSize = info.size
            item.completedAt = item.completedAt ?? mtimeMs
            changed = true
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
        completedAt: singleItem.completedAt ?? singleItem.reportMtimeMs ?? Date.now(),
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
          startedAt: tempStep.startedAt ?? Date.now(),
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
    if (current.dispatchMode !== 'orchestrated' && current.fixHandoff && current.fixHandoff.phase === 'fixing') {
      const activeStep = Array.isArray(current.fixHandoff.queue)
        ? current.fixHandoff.queue.find(s => s.phase === 'fixing')
        : undefined
      const checkReportPath = activeStep?.reportPath || current.fixHandoff.reportPath
      const fixInfo = fs.lstatSync(checkReportPath, { throwIfNoEntry: false })
      if (fixInfo?.isFile() && fixInfo.size > 0) {
        const parsedFix = parseFixSummaryMarkdown(readTextPrefix(checkReportPath, MAX_REPORT_PARSE_BYTES))
        const doneAt = Math.floor(fixInfo.mtimeMs)
        if (activeStep) {
          activeStep.completedAt = doneAt
          if (parsedFix.reason) activeStep.reason = parsedFix.reason
          if (parsedFix.filesChanged !== undefined) activeStep.filesChanged = parsedFix.filesChanged
          if (parsedFix.testsPassed !== undefined) activeStep.testsPassed = parsedFix.testsPassed
          if (parsedFix.changedFiles !== undefined) activeStep.changedFiles = parsedFix.changedFiles
          if (parsedFix.status === 'skipped' || parsedFix.status === 'halted') {
            activeStep.phase = parsedFix.status
          } else if (parsedFix.status === 'blocked') {
            activeStep.phase = 'failed'
            activeStep.error = parsedFix.reason || `Fixer (${activeStep.agent}) reported unresolved blockers`
          } else {
            activeStep.phase = 'fixed'
            capturePostFixPatch(current, activeStep)
          }
        }
        if (parsedFix.reason) current.fixHandoff.reason = parsedFix.reason
        if (parsedFix.filesChanged !== undefined) current.fixHandoff.filesChanged = parsedFix.filesChanged
        if (parsedFix.testsPassed !== undefined) current.fixHandoff.testsPassed = parsedFix.testsPassed
        if (parsedFix.status === 'skipped' || parsedFix.status === 'halted') {
          current.fixHandoff.phase = parsedFix.status
          current.fixHandoff.completedAt = doneAt
        } else if (parsedFix.status === 'blocked') {
          current.fixHandoff.phase = 'failed'
          current.fixHandoff.completedAt = doneAt
          current.fixHandoff.error = parsedFix.reason || `Fixer (${activeStep?.agent || current.fixHandoff.fixer}) reported unresolved blockers`
        } else {
          const hasMoreQueued = Array.isArray(current.fixHandoff.queue) && current.fixHandoff.queue.some(s => s.phase === 'queued')
          if (!hasMoreQueued) {
            current.fixHandoff.phase = 'fixApplied'
            current.fixHandoff.completedAt = doneAt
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
    const fixInProgress = current.fixHandoff?.phase === 'fixing' || current.fixHandoff?.phase === 'fixApplied'
    const allTerminal = !fixInProgress && current.launched.every(x => x.stage === 'reportReady' || x.status === 'failed' || x.status === 'cancelled')
    if (allTerminal && !current.completedAt) {
      const maxDone = current.launched.reduce((acc, x) => Math.max(acc, x.completedAt || 0), current.fixHandoff?.completedAt || 0)
      current.completedAt = maxDone || Date.now()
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
  } finally { lock.release() }
}

export function buildStopReviewPrompt(item: AgentResult, run: Run, uiLocale: SupportedUiLocale = 'en'): string {
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  if (uiLocale === 'zh') {
    return [
      `[ReviewDock 停止评审指令 — 第 ${round} / ${run.maxRounds} 轮]`,
      '用户已手动停止本轮代码评审。请**立即停止**继续阅读更多文件、执行命令或扩展分析。',
      '请到此为止，把你**目前为止已经发现的所有缺陷**立即完整列出并汇总：',
      '- 按严重度（High / Medium / Low / Info）分组，写明每项缺陷的精确文件路径、行号、问题描述与修复建议；',
      '- 如目前尚未发现明确缺陷，也请明确说明已检查范围及当前 0 项发现；',
      '- 保持只读，不要修改任何项目文件。',
      `请使用 ${reportLang} 输出，并在报告第一行附上单行机器可读汇总注释：`,
      `<!-- reviewdock-summary {"round":${round},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
      `请立即将这份收尾报告原子发布到：${item.reportPath}（并在当前对话中也完整列出全部已发现缺陷）。`
    ].join('\n\n')
  }
  return [
    `[ReviewDock Stop Review Directive — Round ${round} / ${run.maxRounds}]`,
    'The user has manually stopped this code review round. **Stop immediately** — do not inspect additional files, run more commands, or expand the review.',
    'Conclude right here and immediately list **all defects found so far**:',
    '- Group every defect by severity (High / Medium / Low / Info) with exact file paths, line numbers, root cause, and suggested fix;',
    '- If no defects have been found so far, explicitly state what you checked and report 0 findings;',
    '- Remain strictly read-only and do not modify any project files.',
    `Write the report in ${reportLang} and include this single-line machine-readable summary comment on line 1:`,
    `<!-- reviewdock-summary {"round":${round},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
    `Publish this final summary report immediately to: ${item.reportPath} (and also list all defects found so far in this reply).`
  ].join('\n\n')
}

function buildStopSingleLinePrompt(item: AgentResult, run: Run, uiLocale: SupportedUiLocale = 'en'): string {
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  if (uiLocale === 'zh') {
    return `[ReviewDock 停止评审 — 第 ${round}/${run.maxRounds} 轮] 请立即停止继续分析，到此为止，按 High/Medium/Low/Info 列出目前发现的全部缺陷（含文件路径与行号），在第一行附上 <!-- reviewdock-summary {"round":${round},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} --> 并发布到 ${item.reportPath}`
  }
  return `[ReviewDock Stop Review — Round ${round}/${run.maxRounds}] Stop inspecting additional files immediately. Conclude right here, list all defects found so far grouped by High/Medium/Low/Info with file paths and line numbers, include <!-- reviewdock-summary {"round":${round},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} --> on line 1, and write the report to ${item.reportPath}`
}

function buildStopFixPrompt(fix: CrFixHandoffState, run: Run, uiLocale: SupportedUiLocale = 'en'): string {
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  if (uiLocale === 'zh') {
    return [
      `[ReviewDock 停止修复指令 — 第 ${run.round} / ${run.maxRounds} 轮]`,
      '用户已手动停止自动修复闭环。请**立即停止**继续编辑文件或扩大改动，保持工作区当前改动不被提交（禁止 `git commit` / `git push`）。',
      `请使用 ${reportLang} 立即汇总目前已修改的文件、已验证情况以及尚未修复的剩余缺陷，第一行附：`,
      '<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->',
      `并立即写入：${fix.reportPath}（同时在当前对话中列出所有剩余缺陷）。`
    ].join('\n\n')
  }
  return [
    `[ReviewDock Stop Fix Directive — Round ${run.round} / ${run.maxRounds}]`,
    'The user has manually stopped the automatic fix & re-review loop. **Stop editing immediately** — do not make additional changes, commit, or push.',
    `Write a brief summary in ${reportLang} listing files already modified, verification status, and all remaining defects with this line-1 header:`,
    '<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->',
    `Publish immediately to: ${fix.reportPath} (and also list remaining defects in this reply).`
  ].join('\n\n')
}

function resolveOrchestrationTarget(item: { dispatchId?: string; launchRef?: string }): { target: string; isTerminal: boolean } | null {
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

function assertReportDirInsideRoot(reportDir: string): string {
  const root = rootDir(false)
  const resolved = fs.realpathSync(reportDir)
  if (resolved !== reportDir) throw Error('Report directory contains a symlink or is invalid')
  const rel = path.relative(root, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('Report directory lies outside reports root')
  return resolved
}

const MAX_READER_BYTES = 180 * 1024

function resolveRegularFileInsideDir(baseDir: string, candidate: string | undefined): { path: string; mtimeMs: number; size: number } | null {
  if (!candidate || typeof candidate !== 'string') return null
  try {
    const st = fs.lstatSync(candidate, { throwIfNoEntry: false })
    if (!st?.isFile()) return null
    const resolved = fs.realpathSync(candidate)
    if (resolved !== path.resolve(candidate)) return null
    const rel = path.relative(baseDir, resolved)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
    return { path: resolved, mtimeMs: Math.floor(st.mtimeMs), size: st.size }
  } catch {
    return null
  }
}

function readBoundedUtf8(filePath: string, maxBytes: number): { content: string; truncated: boolean } {
  const fd = fs.openSync(filePath, 'r')
  try {
    const st = fs.fstatSync(fd)
    const toRead = Math.min(st.size, maxBytes)
    const buf = Buffer.allocUnsafe(toRead)
    let offset = 0
    while (offset < toRead) {
      const n = fs.readSync(fd, buf, offset, toRead - offset, offset)
      if (n <= 0) break
      offset += n
    }
    return { content: buf.subarray(0, offset).toString('utf8'), truncated: st.size > maxBytes }
  } finally {
    fs.closeSync(fd)
  }
}

export function readRunReportDocument(
  run: Run,
  options: { kind: 'summary' | 'report' | 'agent' | 'fix' | 'history'; agent?: AgentId; targetRunId?: string; targetReportDir?: string }
): CrReadReportResult {
  let reportDir: string
  let bucketDir: string
  try {
    reportDir = assertReportDirInsideRoot(run.reportDir)
    bucketDir = assertReportDirInsideRoot(path.dirname(reportDir))
  } catch (err) {
    return { ok: false, error: String((err as Error)?.message || err) }
  }

  // Support reading a historical round's fix summary when clicking a cross-round fixHistory entry (M8).
  if (options.kind === 'fix' && (options.targetRunId || options.targetReportDir)) {
    if (!options.agent || !DEFAULT_AGENT_ORDER.includes(options.agent)) {
      return { ok: false, error: 'Invalid fixer agent' }
    }
    const matchedHistory = Array.isArray(run.fixHistory)
      ? run.fixHistory.find(
          h =>
            h.agent === options.agent &&
            ((options.targetRunId && h.runId === options.targetRunId) ||
              (options.targetReportDir && h.reportDir === options.targetReportDir))
        )
      : undefined
    const candidateDir = matchedHistory?.reportDir || options.targetReportDir || (options.targetRunId ? path.join(bucketDir, path.basename(options.targetRunId)) : undefined)
    if (candidateDir) {
      try {
        const safeTargetDir = assertReportDirInsideRoot(candidateDir)
        if (path.dirname(safeTargetDir) !== bucketDir) {
          return { ok: false, error: 'Target report directory does not belong to this project bucket' }
        }
        const fixInfo = resolveRegularFileInsideDir(safeTargetDir, matchedHistory?.reportPath || path.join(safeTargetDir, `fix-summary-${options.agent}.md`))
        if (!fixInfo) return { ok: false, error: 'Fix summary file is not ready yet' }
        const { content, truncated } = readBoundedUtf8(fixInfo.path, MAX_READER_BYTES)
        const docId = `fix:${options.agent}:r${matchedHistory?.round || 1}`
        return {
          ok: true,
          activeId: docId,
          fileName: path.basename(fixInfo.path),
          content,
          truncated,
          docs: [{ id: docId, kind: 'fix', agent: options.agent, fileName: path.basename(fixInfo.path), mtimeMs: fixInfo.mtimeMs, size: fixInfo.size }]
        }
      } catch (err) {
        return { ok: false, error: String((err as Error)?.message || err) }
      }
    }
  }

  type ResolvedDoc = CrReportDocEntry & { fullPath: string }
  const docs: ResolvedDoc[] = []
  const seenIds = new Set<string>()
  const pushDoc = (doc: ResolvedDoc) => {
    if (seenIds.has(doc.id)) return
    seenIds.add(doc.id)
    docs.push(doc)
  }

  const summaryInfo = resolveRegularFileInsideDir(reportDir, run.summaryDocPath || path.join(reportDir, 'review-summary.md'))
  if (summaryInfo) {
    pushDoc({
      id: 'summary',
      kind: 'summary',
      fileName: path.basename(summaryInfo.path),
      mtimeMs: summaryInfo.mtimeMs,
      size: summaryInfo.size,
      fullPath: summaryInfo.path
    })
  }

  for (const item of run.launched) {
    const info = resolveRegularFileInsideDir(reportDir, item.reportPath || path.join(reportDir, `${item.agent}-review.md`))
    if (info) {
      pushDoc({
        id: `agent:${item.agent}`,
        kind: 'agent',
        agent: item.agent,
        fileName: path.basename(info.path),
        mtimeMs: info.mtimeMs,
        size: info.size,
        fullPath: info.path
      })
    }
  }

  const fixAgents = new Set<AgentId>()
  if (run.coordinator?.agent) {
    fixAgents.add(run.coordinator.agent)
  }
  if (Array.isArray(run.fixHandoff?.queue)) {
    for (const step of run.fixHandoff.queue) fixAgents.add(step.agent)
  } else if (run.fixHandoff?.fixer) {
    fixAgents.add(run.fixHandoff.fixer)
  }
  for (const item of run.launched) fixAgents.add(item.agent)
  for (const agent of fixAgents) {
    const step = run.fixHandoff?.queue?.find(s => s.agent === agent)
    const fallbackPath = run.fixHandoff?.fixer === agent ? run.fixHandoff.reportPath : path.join(reportDir, `fix-summary-${agent}.md`)
    const info = resolveRegularFileInsideDir(reportDir, step?.reportPath || fallbackPath)
    if (info) {
      pushDoc({
        id: `fix:${agent}`,
        kind: 'fix',
        agent,
        fileName: path.basename(info.path),
        mtimeMs: info.mtimeMs,
        size: info.size,
        fullPath: info.path
      })
    }
  }

  const historyInfo = resolveRegularFileInsideDir(bucketDir, run.historyDocPath || path.join(bucketDir, 'HISTORY.md'))
  if (historyInfo) {
    pushDoc({
      id: 'history',
      kind: 'history',
      fileName: path.basename(historyInfo.path),
      mtimeMs: historyInfo.mtimeMs,
      size: historyInfo.size,
      fullPath: historyInfo.path
    })
  }

  let selected: ResolvedDoc | undefined
  if (options.kind === 'agent') {
    if (!options.agent || !DEFAULT_AGENT_ORDER.includes(options.agent)) {
      return { ok: false, error: 'Invalid reviewer agent' }
    }
    selected = docs.find(d => d.id === `agent:${options.agent}`)
    if (!selected) return { ok: false, error: 'Report file is not ready yet' }
  } else if (options.kind === 'fix') {
    if (!options.agent || !DEFAULT_AGENT_ORDER.includes(options.agent)) {
      return { ok: false, error: 'Invalid fixer agent' }
    }
    selected = docs.find(d => d.id === `fix:${options.agent}`)
    if (!selected) return { ok: false, error: 'Fix summary file is not ready yet' }
  } else if (options.kind === 'history') {
    selected = docs.find(d => d.id === 'history')
    if (!selected) return { ok: false, error: 'History document is not available yet' }
  } else if (options.kind === 'summary') {
    selected = docs.find(d => d.kind === 'summary') || docs.find(d => d.kind === 'agent') || docs[0]
  } else {
    // kind === 'report': open the first reviewer detailed report directly (with tabs for all other reports & summary)
    selected = docs.find(d => d.kind === 'agent') || docs.find(d => d.kind === 'summary') || docs[0]
  }

  if (!selected) {
    return { ok: false, error: 'No review report file is ready yet' }
  }

  try {
    const { content, truncated } = readBoundedUtf8(selected.fullPath, MAX_READER_BYTES)
    return {
      ok: true,
      activeId: selected.id,
      fileName: selected.fileName,
      content,
      truncated,
      docs: docs.map(({ fullPath: _ignore, ...entry }) => entry)
    }
  } catch (err) {
    return { ok: false, error: String((err as Error)?.message || err) }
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

  const activeItems = targetRun.launched.filter(
    item => item.status === 'pending' || item.status === 'unknown' || (item.status === 'accepted' && item.stage !== 'reportReady')
  )
  const sharedChat = targetRun.coordinator?.strategy === 'focused-chat'
  const awaitingDispatch = !targetRun.dispatchSettled && !targetRun.dispatchMode
  if (!readStopRequested(reportDir)) {
    writeStopRequested(reportDir, requestedAt, targetRun.stopNotifiedAgents || [], [], { reason: 'user' })
  }
  const needsDiscovery = !sharedChat && !awaitingDispatch && activeItems.some(item => !resolveOrchestrationTarget(item))
  const discoveredAgents = needsDiscovery ? await listWorkspaceAgents(targetRun, invoke) : []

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

      if (!resolveOrchestrationTarget(item)) {
        const match = findMatchingCrAgentSession(discoveredAgents, item, targetRun)
        if (match?.orcaSessionId) {
          item.launchRef = 'orca_session_id:' + match.orcaSessionId
          const state = normalizeLiveAgentState(match.state)
          if (state) item.liveState = state
          if (typeof match.updatedAt === 'number' && Number.isFinite(match.updatedAt)) {
            item.liveUpdatedAt = match.updatedAt
          }
        }
      }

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
    const isZh = uiLocale === 'zh' || uiLocale === 'zh-Hant'
    const coordStopMsg = isZh
      ? `[ReviewDock 停止评审 — 第 ${targetRun.round}/${targetRun.maxRounds} 轮] 已写入 ${stopFilePath}。请立即停手：不要再修改任何项目文件，停止继续调度评审员或后续轮次，仅汇总目前已完成的结果。`
      : `[ReviewDock Stop Review — Round ${targetRun.round}/${targetRun.maxRounds}] Written ${stopFilePath}. Stop immediately: do NOT modify any project files, stop dispatching workers or follow-up rounds, and summarize only the findings collected so far.`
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
    const refreshed = getRunStatus(targetRun.clientRequestId)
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

export function reuseRunRequest(clientRequestId: string, previous: Run) {
  const index = safeDir(rootDir(false), '.requests', false)
  try { fs.linkSync(path.join(index, requestKey(previous.clientRequestId)), path.join(index, requestKey(clientRequestId))) }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
  const registered = getRunStatus(clientRequestId)
  if (!registered) throw Error('Registered request not found')
  return registered
}

export class RunRevisionConflictError extends Error {
  readonly expectedRevision: number
  readonly actualRevision: number
  constructor(expectedRevision: number, actualRevision: number) {
    super(`RUN_REVISION_CONFLICT: expected revision ${expectedRevision}, found ${actualRevision}`)
    this.name = 'RunRevisionConflictError'
    this.expectedRevision = expectedRevision
    this.actualRevision = actualRevision
  }
}

export function saveRun(run: Run, expectedRevision?: number) {
  if (fs.realpathSync(run.reportDir) !== run.reportDir) throw Error('Report directory identity changed')
  summarize(run)
  const meta = path.join(run.reportDir, 'run-meta.json')
  const expected = expectedRevision ?? run.revision
  const existingStat = fs.lstatSync(meta, { throwIfNoEntry: false })
  if (existingStat?.isFile()) {
    const disk = readJson(meta) as { revision?: unknown }
    if (typeof disk?.revision === 'number' && Number.isSafeInteger(disk.revision) && disk.revision !== expected) {
      throw new RunRevisionConflictError(expected, disk.revision)
    }
  }
  run.revision = expected + 1
  const tmp = meta + '.' + randomUUID()
  fs.writeFileSync(tmp, JSON.stringify(run, null, 2), { flag: 'wx', mode: 0o600 })
  fs.renameSync(tmp, meta)
}

export function mutateRunMeta(
  reportDir: string,
  mutator: (disk: Run) => Run | boolean | void
): Run {
  const dir = assertReportDirInsideRoot(reportDir)
  const lock = tryAcquireExclusiveLock(path.join(dir, '.status.lock'), STATUS_LOCK_TTL_MS)
  if (!lock) {
    throw Error('Could not acquire run status lock for metadata mutation')
  }
  try {
    const metaPath = path.join(dir, 'run-meta.json')
    const disk = readJson(metaPath) as Run
    const baseRevision = disk.revision
    const result = mutator(disk)
    if (result === false) {
      summarize(disk)
      return disk
    }
    const next = result && typeof result === 'object' ? result : disk
    saveRun(next, baseRevision)
    return next
  } finally {
    lock.release()
  }
}

function launchSettings(agent: AgentId, config: CrConfig, catalog: CrCatalog): LaunchSettings {
  const choice = config.agents[agent]
  if (!launchCapabilities[agent].model || choice.model === 'default') return {}
  const effective: LaunchSettings = { model: choice.model }
  const model = agent !== 'devin' && catalog.agents[agent].find(m => m.id === choice.model || m.speeds?.some(s => s.modelId === choice.model))
  if (launchCapabilities[agent].effort && 'effort' in choice && choice.effort && (!model || model.efforts.includes(choice.effort))) effective.effort = choice.effort
  const variant = launchCapabilities[agent].variant && inferSpeedFromModelId(choice.model)
  if (variant) effective.speed = variant
  return effective
}

export function parseLaunchReceipt(raw: string, route: 'agent' | 'terminal' = 'agent'): Partial<AgentResult> {
  let data
  try { data = JSON.parse(raw) } catch { return { status: 'unknown', error: 'Launch receipt is not valid JSON' } }
  const res = data?.result
  const details = data?.error?.details || data?.error?.data || {}
  const launchRef = route === 'terminal' ? res?.terminal?.handle : res?.outcome?.handle
  const delivered = ['journaled', 'handed-to-terminal'].includes(res?.prompt?.outcome)
  const accepted = data?.ok === true && typeof launchRef === 'string' && !!launchRef && route === 'agent' && delivered
  const outcomeKind = res?.outcome?.kind
  const launchSurface: 'terminal' | 'chat' | undefined =
    route === 'terminal' || outcomeKind === 'terminal' || (typeof launchRef === 'string' && /^term_/.test(launchRef))
      ? 'terminal'
      : outcomeKind === 'structured' || (typeof launchRef === 'string' && /^(?:structured-agent-session-|orca_session_id:)/.test(launchRef))
        ? 'chat'
        : undefined
  return {
    status: accepted ? 'accepted' : 'unknown',
    stage: accepted ? 'promptDelivered' : !launchRef ? 'submitting' : outcomeKind === 'structured' ? 'sessionCreated' : 'terminalCreated',
    ...(typeof launchRef === 'string' ? { launchRef } : {}),
    ...(launchSurface ? { launchSurface } : {}),
    operationId: res?.operationId || details.operationId, dispatchId: res?.dispatchId || details.dispatchId,
    recovery: details.recoveryCommand || (accepted ? undefined : 'Inspect the original workspace, run record, and report. Do not re-dispatch.'),
    ...(accepted ? {} : { error: data?.error?.message || 'Prompt delivery was not confirmed' })
  }
}

type Execute = (bin: string, args: string[], cwd: string, signal?: AbortSignal) => Promise<{ stdout: string; stderr: string }>
const execute: Execute = (bin, args, cwd, signal) =>
  exec(bin, args, { cwd, timeout: 120000, maxBuffer: 8 * 1024 * 1024, ...(signal ? { signal } : {}) })
type StartOptions = {
  workspace: FocusedWorkspaceInfo; config: CrConfig; catalog: CrCatalog; clientRequestId: string
  uiLocale?: SupportedUiLocale
  dispatchMode?: 'auto' | 'orchestrated' | 'direct'
  selection?: ReviewerSelection
  handoffContext?: CrossReviewHandoffContext
  resolvedScope?: ResolvedGitScope
  focus?: string; scope?: ReviewScopeMode; resetRound?: boolean; signal?: AbortSignal; notify?: (run: Run) => void
  onSettled?: (run: Run) => void
  execute?: Execute; now?: Date; uuid?: () => string
}

export function recomputeRunDedupedFindings(run: Run): CrStructuredFinding[] {
  const all: CrStructuredFinding[] = []
  for (const item of run.launched) {
    if (item.stage !== 'reportReady') continue
    const raw = readTextPrefix(item.reportPath, MAX_REPORT_PARSE_BYTES)
    if (!raw) continue
    all.push(...extractStructuredFindings(raw, item.agent, run.workspacePath))
  }
  const deduped = deduplicateFindings(all)
  run.dedupedFindings = deduped
  return deduped
}

function captureGitWorktreeTree(workspacePath: string, tmpIndexPath: string): string | null {
  try {
    const gitDir = execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'rev-parse', '--absolute-git-dir'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
    if (!gitDir) return null
    const env = { ...process.env, LC_ALL: 'C', GIT_INDEX_FILE: tmpIndexPath }
    const realIndex = path.join(gitDir, 'index')
    try {
      if (fs.lstatSync(realIndex, { throwIfNoEntry: false })?.isFile()) {
        fs.copyFileSync(realIndex, tmpIndexPath)
      }
      execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'add', '-A'], {
        encoding: 'utf8',
        timeout: 15000,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      const tree = execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'write-tree'], {
        encoding: 'utf8',
        timeout: 5000,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      }).trim()
      return /^[0-9a-f]{40,64}$/i.test(tree) ? tree : null
    } finally {
      try { fs.unlinkSync(tmpIndexPath) } catch { /* ignore */ }
    }
  } catch {
    return null
  }
}

function unquoteGitPath(raw: string): string {
  const s = raw.trim()
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s
  const inner = s.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'))
      continue
    }
    if (i + 1 >= inner.length) {
      bytes.push(0x5c)
      break
    }
    const oct = inner.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)
    if (oct) {
      bytes.push(parseInt(oct[0], 8) & 0xff)
      i += oct[0].length
      continue
    }
    const next = inner[++i]
    const escMap: Record<string, number> = {
      a: 0x07, b: 0x08, t: 0x09, n: 0x0a, v: 0x0b, f: 0x0c, r: 0x0d, '"': 0x22, '\\': 0x5c
    }
    if (escMap[next] !== undefined) bytes.push(escMap[next])
    else bytes.push(...Buffer.from(next, 'utf8'))
  }
  return Buffer.from(bytes).toString('utf8')
}

function scanQuotedGitToken(line: string, start: number): { token: string; end: number } | null {
  if (line[start] !== '"') return null
  let esc = false
  for (let i = start + 1; i < line.length; i++) {
    const ch = line[i]
    if (esc) {
      esc = false
    } else if (ch === '\\') {
      esc = true
    } else if (ch === '"') {
      return { token: line.slice(start, i + 1), end: i + 1 }
    }
  }
  return null
}

function parsePatchTouchedFiles(patch: string): string[] {
  const out = new Set<string>()
  const stripPrefix = (p: string, prefix: 'a/' | 'b/') => (p.startsWith(prefix) ? p.slice(2) : p)
  for (const rawLine of patch.split(/\r?\n/)) {
    if (!rawLine.startsWith('diff --git ')) continue
    const rest = rawLine.slice('diff --git '.length)
    let aPath = ''
    let bPath = ''
    if (rest.startsWith('"')) {
      const left = scanQuotedGitToken(rest, 0)
      if (!left) continue
      aPath = stripPrefix(unquoteGitPath(left.token), 'a/')
      const rightRaw = rest.slice(left.end).trimStart()
      if (rightRaw.startsWith('"')) {
        const right = scanQuotedGitToken(rightRaw, 0)
        if (right) bPath = stripPrefix(unquoteGitPath(right.token), 'b/')
      } else {
        bPath = stripPrefix(rightRaw, 'b/')
      }
    } else {
      const quotedRightIdx = rest.indexOf(' "b/')
      if (quotedRightIdx > 0) {
        aPath = stripPrefix(rest.slice(0, quotedRightIdx), 'a/')
        const right = scanQuotedGitToken(rest, quotedRightIdx + 1)
        if (right) bPath = stripPrefix(unquoteGitPath(right.token), 'b/')
      } else if (rest.startsWith('a/')) {
        let matchedEqual = false
        let searchFrom = 2
        while (searchFrom < rest.length) {
          const splitAt = rest.indexOf(' b/', searchFrom)
          if (splitAt < 0) break
          const candA = rest.slice(2, splitAt)
          const candB = rest.slice(splitAt + 3)
          if (candA === candB) {
            aPath = candA
            bPath = candB
            matchedEqual = true
            break
          }
          searchFrom = splitAt + 3
        }
        if (!matchedEqual) {
          const firstSplit = rest.indexOf(' b/', 2)
          if (firstSplit > 0) {
            aPath = rest.slice(2, firstSplit)
            bPath = rest.slice(firstSplit + 3)
          }
        }
      }
    }
    if (bPath) out.add(bPath)
    if (aPath && aPath !== bPath) out.add(aPath)
  }
  return [...out].slice(0, 500)
}

function readDiffTouchedFilesFromTrees(workspacePath: string, beforeTree: string, afterTree: string): string[] | null {
  try {
    const raw = execFileSync(
      'git',
      ['--no-optional-locks', '-C', workspacePath, 'diff', '--name-only', '-z', beforeTree, afterTree],
      { encoding: 'utf8', timeout: 10000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    const files = raw.split('\0').filter(Boolean)
    return files.length > 0 ? Array.from(new Set(files)).slice(0, 500) : null
  } catch {
    return null
  }
}

function recordPreFixTreeSnapshot(run: Run, fixer: AgentId): void {
  try {
    const dir = assertReportDirInsideRoot(run.reportDir)
    const tmpIdx = path.join(dir, `.git-idx-${fixer}-${randomUUID()}`)
    const tree = captureGitWorktreeTree(run.workspacePath, tmpIdx)
    if (tree) {
      atomicWriteFile(path.join(dir, `.fix-tree-before-${fixer}.txt`), tree + '\n')
    }
  } catch {
    // Non-Git directory or unavailable git — skip snapshot gracefully.
  }
}

function capturePostFixPatch(run: Run, step: CrFixStep): void {
  if (step.patchPath) return
  try {
    const dir = assertReportDirInsideRoot(run.reportDir)
    const beforeFile = path.join(dir, `.fix-tree-before-${step.agent}.txt`)
    const beforeInfo = fs.lstatSync(beforeFile, { throwIfNoEntry: false })
    if (!beforeInfo?.isFile()) return
    const beforeTree = fs.readFileSync(beforeFile, 'utf8').trim()
    // Only drop the snapshot once a definitive outcome is reached — a failed diff keeps
    // the file so a later reconcile can retry instead of silently losing the patch.
    const dropBeforeFile = () => { try { fs.unlinkSync(beforeFile) } catch { /* ignore */ } }
    if (!/^[0-9a-f]{40,64}$/i.test(beforeTree)) {
      dropBeforeFile()
      return
    }

    const tmpIdx = path.join(dir, `.git-idx-${step.agent}-after-${randomUUID()}`)
    const afterTree = captureGitWorktreeTree(run.workspacePath, tmpIdx)
    if (!afterTree) return
    if (afterTree === beforeTree) {
      dropBeforeFile()
      return
    }

    const diff = execFileSync(
      'git',
      ['--no-optional-locks', '-C', run.workspacePath, 'diff', '--binary', beforeTree, afterTree],
      { encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    if (!diff.trim()) {
      dropBeforeFile()
      return
    }
    const patchPath = path.join(dir, `fix-${step.agent}.patch`)
    atomicWriteFile(patchPath, diff)
    dropBeforeFile()
    const changedLines = diff.split(/\r?\n/).filter(l => (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---'))).length
    step.patchPath = patchPath
    step.patchLines = changedLines
    step.patchFiles = readDiffTouchedFilesFromTrees(run.workspacePath, beforeTree, afterTree) ?? parsePatchTouchedFiles(diff)
  } catch {
    // Non-Git or diff error — keep fix flow resilient.
  }
}

// Extracts the first balanced JSON object from mixed output — dispatch receipts may
// contain warnings or log lines before/after the JSON payload.
function firstBalancedJsonObject(text: string): string | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

export function parseOrchestrationDispatchOut(raw: string): {
  ok?: boolean
  dispatchId?: string
  runId?: string
  handle?: string
  workerMode?: 'structured' | 'terminal'
  error?: string
} | null {
  const text = raw.trim()
  if (!text) return null
  const candidates: string[] = []
  if (text.startsWith('{') && text.endsWith('}')) candidates.push(text)
  const balanced = firstBalancedJsonObject(text)
  if (balanced && !candidates.includes(balanced)) candidates.push(balanced)
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (t.startsWith('{') && !candidates.includes(t)) candidates.push(t)
  }
  if (candidates.length === 0) return null

  type DispatchPayloadScope = {
    dispatchId?: unknown
    runId?: unknown
    terminal?: unknown
    handle?: unknown
    assigneeHandle?: unknown
    orcaSessionId?: unknown
    assigneeOrcaSessionId?: unknown
    mode?: unknown
    dispatch?: { id?: unknown; runId?: unknown; assigneeHandle?: unknown }
    worker?: {
      dispatchId?: unknown
      agentTerminalHandle?: unknown
      startOptions?: { mode?: { mode?: unknown } }
    }
  }
  type ParsedDispatchOut = DispatchPayloadScope & {
    ok?: boolean
    error?: string | { message?: string }
    result?: DispatchPayloadScope
    startResponse?: DispatchPayloadScope & {
      ok?: boolean
      error?: string | { message?: string }
      result?: DispatchPayloadScope
    }
  }

  let parsed: ParsedDispatchOut | null = null
  for (const candidate of candidates) {
    try {
      const obj = JSON.parse(candidate)
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj as ParsedDispatchOut
        break
      }
    } catch {
      // Try the next candidate
    }
  }
  if (!parsed) return null

  const scopes: DispatchPayloadScope[] = [
    parsed.result,
    parsed.startResponse?.result,
    parsed.startResponse,
    parsed
  ].filter((s): s is DispatchPayloadScope => Boolean(s && typeof s === 'object'))

  const pickNonEmpty = (...values: unknown[]): string | undefined => {
    for (const v of values) {
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
    return undefined
  }

  let dispatchId: string | undefined
  let runId: string | undefined
  let handle: string | undefined
  let sessionIdFallback: string | undefined
  let rawMode: string | undefined

  for (const scope of scopes) {
    if (!dispatchId) {
      dispatchId = pickNonEmpty(scope.dispatchId, scope.dispatch?.id, scope.worker?.dispatchId)
    }
    if (!runId) {
      runId = pickNonEmpty(scope.runId, scope.dispatch?.runId)
    }
    if (!handle) {
      const termObjHandle =
        scope.terminal && typeof scope.terminal === 'object'
          ? (scope.terminal as { handle?: unknown }).handle
          : undefined
      handle = pickNonEmpty(
        typeof scope.terminal === 'string' ? scope.terminal : undefined,
        termObjHandle,
        scope.handle,
        scope.dispatch?.assigneeHandle,
        scope.worker?.agentTerminalHandle,
        scope.assigneeHandle
      )
    }
    if (!sessionIdFallback) {
      sessionIdFallback = pickNonEmpty(scope.orcaSessionId, scope.assigneeOrcaSessionId)
    }
    if (!rawMode) {
      const modeObj =
        scope.mode && typeof scope.mode === 'object'
          ? (scope.mode as { mode?: unknown }).mode
          : undefined
      rawMode = pickNonEmpty(
        typeof scope.mode === 'string' ? scope.mode : undefined,
        modeObj,
        scope.worker?.startOptions?.mode?.mode
      )
    }
  }

  if (!handle && sessionIdFallback) {
    handle = /^(?:orca_session_id:|structured-agent-session-|structworker_|term_)/.test(sessionIdFallback)
      ? sessionIdFallback
      : `orca_session_id:${sessionIdFallback}`
  }

  const workerMode: 'structured' | 'terminal' | undefined =
    rawMode === 'structured' || (handle && /^(?:structworker_|orca_session_id:|structured-agent-session-)/.test(handle))
      ? 'structured'
      : rawMode === 'terminal' || (handle && /^term_/.test(handle))
        ? 'terminal'
        : undefined

  const extractError = (err: unknown): string | undefined => {
    if (typeof err === 'string' && err.trim()) return err.trim()
    if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
      const msg = ((err as { message: string }).message).trim()
      if (msg) return msg
    }
    return undefined
  }
  const errorMsg = parsed.ok === false
    ? (extractError(parsed.error) || extractError(parsed.startResponse?.error))
    : undefined

  return {
    ok: parsed.ok,
    ...(dispatchId ? { dispatchId } : {}),
    ...(runId ? { runId } : {}),
    ...(handle ? { handle } : {}),
    ...(workerMode ? { workerMode } : {}),
    ...(errorMsg ? { error: errorMsg } : {})
  }
}

function captureIncrementalFixPatch(run: Run, step: CrFixStep, dir: string): void {
  if (step.patchPath) return
  try {
    const cursorFile = path.join(dir, '.fix-tree-cursor.txt')
    const startFile = path.join(dir, '.fix-tree-start.txt')
    const readValidTree = (f: string): string | null => {
      const st = fs.lstatSync(f, { throwIfNoEntry: false })
      if (!st?.isFile()) return null
      const t = fs.readFileSync(f, 'utf8').trim()
      return /^[0-9a-f]{40,64}$/i.test(t) ? t : null
    }
    let beforeTree = readValidTree(cursorFile)
    const startTree = readValidTree(startFile)
    if (!beforeTree && startTree) beforeTree = startTree
    if (!beforeTree) return

    const tmpIdx = path.join(dir, `.git-idx-inc-${step.agent}-${randomUUID()}`)
    const afterTree = captureGitWorktreeTree(run.workspacePath, tmpIdx)
    if (!afterTree) return
    // If the fixer already finished editing before the pre-fix re-snapshot ran, fall back to
    // the run-start tree snapshot so pre-poll edits are still captured accurately.
    if (afterTree === beforeTree && startTree && startTree !== afterTree) {
      beforeTree = startTree
    }
    if (afterTree === beforeTree) return

    const diff = execFileSync(
      'git',
      ['--no-optional-locks', '-C', run.workspacePath, 'diff', '--binary', beforeTree, afterTree],
      { encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    // Only advance the baseline cursor once the diff is known to have succeeded — a
    // failed diff keeps the old baseline so a later reconcile can retry, instead of
    // losing this fixer's patch and rolling its changes into the next fixer's patch.
    if (!diff.trim()) {
      atomicWriteFile(cursorFile, afterTree + '\n')
      return
    }
    const patchPath = path.join(dir, `fix-${step.agent}.patch`)
    atomicWriteFile(patchPath, diff)
    atomicWriteFile(cursorFile, afterTree + '\n')
    const changedLines = diff.split(/\r?\n/).filter(l => (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---'))).length
    step.patchPath = patchPath
    step.patchLines = changedLines
    step.patchFiles = readDiffTouchedFilesFromTrees(run.workspacePath, beforeTree, afterTree) ?? parsePatchTouchedFiles(diff)
  } catch {
    // Non-Git or diff error — keep flow resilient
  }
}

function latestDirFileActivityMs(dir: string): number {
  let maxTs = 0
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('.status.lock') || name.startsWith('.finalize.lock')) continue
      const st = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })
      if (st?.isFile()) maxTs = Math.max(maxTs, Math.floor(st.mtimeMs))
    }
  } catch { /* ignore */ }
  return maxTs
}

function applyMechanicalConvergenceHalt(current: Run, dir: string, haltCheck: CrConvergenceHalt): boolean {
  let changed = false
  const now = Date.now()
  const mergedHalt: CrConvergenceHalt = {
    ...haltCheck,
    ...(current.convergenceHalted?.stopFileWrittenAt ? { stopFileWrittenAt: current.convergenceHalted.stopFileWrittenAt } : {}),
    ...(current.convergenceHalted?.notifiedAt ? { notifiedAt: current.convergenceHalted.notifiedAt } : {}),
    ...(current.convergenceHalted?.notifyError ? { notifyError: current.convergenceHalted.notifyError } : {})
  }
  const existingStop = readStopRequested(dir)
  if (!existingStop) {
    writeStopRequested(dir, now, current.stopNotifiedAgents || [], [], {
      reason: 'convergence_halted',
      convergenceHalted: mergedHalt
    })
    mergedHalt.stopFileWrittenAt = now
    current.stopRequestedAt = current.stopRequestedAt ?? now
    current.stopReason = 'convergence_halted'
    changed = true
  } else {
    if (!mergedHalt.stopFileWrittenAt) {
      mergedHalt.stopFileWrittenAt = existingStop.requestedAt
      changed = true
    }
    if (existingStop.reason === 'convergence_halted' && current.stopReason !== 'convergence_halted') {
      current.stopReason = 'convergence_halted'
      changed = true
    }
    if (!current.stopRequestedAt) {
      current.stopRequestedAt = existingStop.requestedAt
      changed = true
    }
  }
  if (JSON.stringify(current.convergenceHalted || null) !== JSON.stringify(mergedHalt)) {
    current.convergenceHalted = mergedHalt
    changed = true
  }
  if (current.fixHandoff && (current.fixHandoff.phase === 'fixing' || current.fixHandoff.phase === 'fixApplied')) {
    const haltReason = mergedHalt.reason === 'oscillation'
      ? `Oscillation detected on ${(mergedHalt.files || []).slice(0, 3).join(', ') || 'patched files'} (R${mergedHalt.previousRound}: ${mergedHalt.previousBlocking} -> R${current.round}: ${mergedHalt.currentBlocking})`
      : `Blocking count did not decrease (R${mergedHalt.previousRound}: ${mergedHalt.previousBlocking} -> R${current.round}: ${mergedHalt.currentBlocking})`
    current.fixHandoff.phase = 'halted'
    current.fixHandoff.reason = haltReason
    current.fixHandoff.completedAt = current.fixHandoff.completedAt ?? now
    if (Array.isArray(current.fixHandoff.queue)) {
      for (const step of current.fixHandoff.queue) {
        if (step.phase === 'fixing' || step.phase === 'queued') {
          step.phase = 'halted'
          step.reason = haltReason
          step.completedAt = step.completedAt ?? now
        }
      }
    }
    changed = true
  }
  return changed
}

function reconcileOrchestrationArtifacts(current: Run, dir: string): boolean {
  let changed = false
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
    const outFile = path.join(dir, `dispatch-${item.agent}.out`)
    const info = fs.lstatSync(outFile, { throwIfNoEntry: false })
    if (!info?.isFile() || info.size === 0) continue
    const parsed = parseOrchestrationDispatchOut(readTextPrefix(outFile, 256 * 1024))
    if (!parsed) continue
    if (parsed.runId && current.coordinator && !current.coordinator.orchestrationRunId) {
      current.coordinator.orchestrationRunId = parsed.runId
      changed = true
    }
    if (parsed.dispatchId && item.dispatchId !== parsed.dispatchId) {
      item.dispatchId = parsed.dispatchId
      changed = true
    }
    if (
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
    if (parsed.handle && item.launchRef !== parsed.handle) {
      item.launchRef = parsed.handle
      changed = true
    }
    if (parsed.workerMode && item.workerMode !== parsed.workerMode) {
      item.workerMode = parsed.workerMode
      item.launchSurface = parsed.workerMode === 'structured' ? 'chat' : 'terminal'
      changed = true
    }
    if (parsed.ok === false && item.stage !== 'reportReady' && item.status !== 'failed') {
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
      detectedFixFiles.sort((a, b) => a.mtimeMs - b.mtimeMs)
      const decision = readCoordinatorDecision(dir, current.round)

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

        // M3: Support standalone coordinator-decision.json when no fix-summary-<agent>.md was written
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

function findFollowUpRunInBucket(
  current: Run,
  dir: string
): { nextRunId: string; latestRunId: string; allSettled: boolean } | null {
  const bucketDir = path.dirname(dir)
  const now = Date.now()
  let subNames: string[]
  try {
    subNames = fs.readdirSync(bucketDir)
  } catch {
    return null
  }
  const minAfterTs = Math.max(
    current.startedAt || 0,
    current.launched.reduce((acc, x) => Math.max(acc, x.completedAt || x.reportMtimeMs || 0), 0)
  )
  const cycleRunIds = collectCycleRunIds(current)
  const followUps: Array<{ runId: string; round: number; sortTs: number; settled: boolean }> = []

  for (const subId of subNames) {
    if (!subId || subId.startsWith('.') || subId === current.runId) continue
    const full = path.join(bucketDir, subId)
    try {
      const st = fs.lstatSync(full)
      if (!st.isDirectory() || fs.realpathSync(full) !== full) continue
    } catch {
      continue
    }
    const info = inspectRunDirSortTimestamp(full, subId)
    if (!info.valid) continue

    if (info.hasMeta) {
      try {
        const meta = readJson(path.join(full, 'run-meta.json')) as Partial<Run>
        if (meta.workspacePath && current.workspacePath) {
          try {
            if (fs.realpathSync(meta.workspacePath) !== fs.realpathSync(current.workspacePath)) continue
          } catch {
            continue
          }
        }
        const mRound = typeof meta.round === 'number' && Number.isSafeInteger(meta.round) ? meta.round : 0
        const isFollowUp =
          meta.previousRunId === current.runId ||
          (mRound > current.round && (meta.startedAt || info.sortTs) >= (current.startedAt || 0))
        if (!isFollowUp) continue

        const launched = Array.isArray(meta.launched) ? meta.launched : []
        const stopRequested = Boolean(meta.stopRequestedAt || readStopRequested(full))
        let allTerminal = launched.length > 0
        let activityTs = meta.startedAt || 0
        const metaSt = fs.lstatSync(path.join(full, 'run-meta.json'), { throwIfNoEntry: false })
        if (metaSt?.isFile()) activityTs = Math.max(activityTs, Math.floor(metaSt.mtimeMs))
        const evalLaunched: AgentResult[] = launched.map((item) => {
          const repPath = item.reportPath || path.join(full, `${item.agent}-review.md`)
          const repSt = fs.lstatSync(repPath, { throwIfNoEntry: false })
          const hasRep = Boolean(repSt?.isFile() && repSt.size > 0)
          if (!hasRep && item.status !== 'failed' && item.status !== 'cancelled') {
            allTerminal = false
          } else if (hasRep) {
            activityTs = Math.max(activityTs, Math.floor(repSt!.mtimeMs))
          }
          const f = hasRep ? readReportFindings(repPath) : item.findings
          return {
            ...item,
            stage: hasRep ? 'reportReady' : item.stage,
            status: hasRep ? 'accepted' : item.status,
            ...(f ? { findings: f } : {})
          }
        })
        const effRound = mRound || current.round + 1
        const effMaxRounds = typeof meta.maxRounds === 'number' ? meta.maxRounds : current.maxRounds
        const gate = evaluateGate({
          round: effRound,
          maxRounds: effMaxRounds,
          allowPassAtMaxRoundsWithoutMediumOrHigh:
            meta.allowPassAtMaxRoundsWithoutMediumOrHigh ?? current.allowPassAtMaxRoundsWithoutMediumOrHigh,
          dispatchSettled: true,
          ...(stopRequested ? { stopRequestedAt: meta.stopRequestedAt || now } : {}),
          ...(meta.stopReason ? { stopReason: meta.stopReason } : {}),
          ...(meta.convergenceHalted ? { convergenceHalted: meta.convergenceHalted } : {}),
          ...(meta.fixHandoff ? { fixHandoff: meta.fixHandoff } : {}),
          launched: evalLaunched
        })
        // M2: Only unresolved High/Medium blocking findings (gate.verdict === 'BLOCKED') require further cycles.
        const needsMoreCycles =
          Boolean(meta.allowDirectFixAndReReview ?? current.allowDirectFixAndReReview) &&
          !stopRequested &&
          effRound < effMaxRounds &&
          gate.verdict === 'BLOCKED' &&
          gate.reason !== 'convergenceHalted' &&
          gate.reason !== 'fixHalted'
        const settled = stopRequested || (allTerminal && !needsMoreCycles) || orchestratedWaitStale(activityTs, now)
        followUps.push({ runId: subId, round: effRound, sortTs: meta.startedAt || info.sortTs, settled })
      } catch {
        continue
      }
      continue
    }

    // Coordinator-created cross-review directory without run-meta.json (M11: strict time lower bound & lineage check)
    let entries: string[] = []
    try { entries = fs.readdirSync(full) } catch { continue }
    const specAgents = new Set<AgentId>()
    const reportAgents = new Set<AgentId>()
    let parsedRound: number | undefined
    let parsedMaxRounds: number | undefined
    let parsedExpected: AgentId[] | undefined
    let parsedWorkspacePath: string | undefined
    const specPreviousRunIds = new Set<string>()
    let activityTs = 0
    for (const name of entries) {
      const entrySt = fs.lstatSync(path.join(full, name), { throwIfNoEntry: false })
      if (entrySt?.isFile()) activityTs = Math.max(activityTs, Math.floor(entrySt.mtimeMs))
      const sm = name.match(/^spec-([a-z0-9-]+)\.md$/)
      if (sm && DEFAULT_AGENT_ORDER.includes(sm[1] as AgentId)) {
        const agent = sm[1] as AgentId
        specAgents.add(agent)
        const specMeta = parseSpecMetadata(readTextPrefix(path.join(full, name)), bucketDir)
        if (!parsedRound && specMeta.round) parsedRound = specMeta.round
        if (!parsedMaxRounds && specMeta.maxRounds) parsedMaxRounds = specMeta.maxRounds
        if (!parsedExpected && specMeta.expected) parsedExpected = specMeta.expected
        if (!parsedWorkspacePath && specMeta.workspacePath) parsedWorkspacePath = specMeta.workspacePath
        if (specMeta.previousRunIds) {
          for (const pid of specMeta.previousRunIds) specPreviousRunIds.add(pid)
        }
        continue
      }
      const rm = name.match(/^([a-z0-9-]+)-review\.md$/)
      if (rm && DEFAULT_AGENT_ORDER.includes(rm[1] as AgentId)) {
        const repFile = path.join(full, name)
        if (entrySt?.isFile() && entrySt.size > 0) {
          reportAgents.add(rm[1] as AgentId)
          if (!parsedRound) {
            const rf = readReportFindings(repFile)
            if (rf?.round) parsedRound = rf.round
          }
        }
      }
    }
    if (specAgents.size === 0 && reportAgents.size === 0) continue

    // M11: Enforce time lower bound (must not predate current.startedAt) and workspace match.
    const candTs = info.sortTs || activityTs
    if (current.startedAt && candTs < current.startedAt) continue
    if (parsedWorkspacePath && current.workspacePath && !sameLocalWorkspacePath(parsedWorkspacePath, current.workspacePath)) {
      continue
    }
    // M11: If the external spec explicitly references sibling runId(s) in this bucket, verify lineage belongs to current cycle.
    if (specPreviousRunIds.size > 0) {
      const matchesCurrentCycle = Array.from(specPreviousRunIds).some((refId) => {
        if (cycleRunIds.has(refId)) return true
        const refTs = parseRunIdTimestamp(refId)
        return Boolean(refTs && current.startedAt && refTs >= current.startedAt)
      })
      if (!matchesCurrentCycle) continue
    }

    if (!parsedRound) {
      const dirRoundMatch = subId.match(/(?:^|[-_])r(\d+)(?:$|[-_])/i)
      if (dirRoundMatch) parsedRound = Number(dirRoundMatch[1])
    }
    const isFollowUp =
      (typeof parsedRound === 'number' && parsedRound > current.round && (!current.startedAt || candTs >= current.startedAt)) ||
      (!parsedRound && minAfterTs > 0 && candTs > minAfterTs)
    if (!isFollowUp) continue

    const effRound = parsedRound ?? current.round + 1
    const effMaxRounds = parsedMaxRounds ?? current.maxRounds
    const expectedList = parsedExpected && parsedExpected.length > 0
      ? parsedExpected
      : Array.from(new Set([...specAgents, ...reportAgents]))
    const stopRequested = Boolean(readStopRequested(full))
    const allReportsHere = expectedList.length > 0 && expectedList.every(a => reportAgents.has(a))
    const evalLaunched: AgentResult[] = expectedList.map((a) => {
      const repPath = path.join(full, `${a}-review.md`)
      const hasRep = reportAgents.has(a)
      const f = hasRep ? readReportFindings(repPath) : undefined
      return {
        agent: a,
        status: 'accepted',
        stage: hasRep ? 'reportReady' : 'promptDelivered',
        requested: {},
        effective: {},
        reportPath: repPath,
        ...(f ? { findings: f } : {})
      }
    })
    const gate = evaluateGate({
      round: effRound,
      maxRounds: effMaxRounds,
      allowPassAtMaxRoundsWithoutMediumOrHigh: current.allowPassAtMaxRoundsWithoutMediumOrHigh,
      dispatchSettled: true,
      ...(stopRequested ? { stopRequestedAt: now } : {}),
      launched: evalLaunched
    })
    // M2: Low/Info-only Round 2+ settles immediately (only BLOCKED requires more cycles).
    const needsMoreCycles =
      Boolean(current.allowDirectFixAndReReview) &&
      !stopRequested &&
      effRound < effMaxRounds &&
      gate.verdict === 'BLOCKED'
    const settled = stopRequested || (allReportsHere && !needsMoreCycles) || orchestratedWaitStale(activityTs, now)
    followUps.push({ runId: subId, round: effRound, sortTs: candTs, settled })
  }

  if (followUps.length === 0) return null
  followUps.sort((a, b) => a.round - b.round || a.sortTs - b.sortTs || a.runId.localeCompare(b.runId))
  const first = followUps[0]
  const latest = followUps[followUps.length - 1]
  return {
    nextRunId: first.runId,
    latestRunId: latest.runId,
    allSettled: latest.settled
  }
}

function validatePatchAgainstDeclaredFiles(
  workspacePath: string,
  resolvedPatch: string,
  declaredRaw: unknown,
  cachedPatchFiles: unknown,
  verb: 'revert' | 'reapply'
): { ok: true; declaredFiles: string[]; patchFiles: string[] } | { ok: false; error: string } {
  const normalizeDeclaredFixPath = (raw: unknown): string | undefined => {
    const norm = normalizeWorkspaceRelativePath(raw, workspacePath)
    if (norm) return norm
    if (typeof raw !== 'string') return undefined
    let clean = raw.trim().replace(/^`+|`+$/g, '').replace(/^["']+|["']+$/g, '')
    if (workspacePath) {
      const ws = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '')
      const normalized = clean.replace(/\\/g, '/')
      if (normalized.startsWith(ws + '/')) clean = normalized.slice(ws.length + 1)
    }
    clean = clean.replace(/\\/g, '/').replace(/^\.\//, '')
    // Allow declared top-level extensionless filenames (Makefile, Dockerfile, LICENSE) even when deleted on disk.
    if (/^[A-Za-z0-9_@-]{1,120}$/.test(clean)) return clean
    return undefined
  }

  // M7 fail-closed: missing or empty changedFiles declaration MUST refuse revert/reapply.
  const declaredFiles = Array.isArray(declaredRaw)
    ? Array.from(new Set(
        declaredRaw
          .map(f => normalizeDeclaredFixPath(f))
          .filter((x): x is string => Boolean(x))
      ))
    : []
  if (declaredFiles.length === 0) {
    return {
      ok: false,
      error: `Refusing to ${verb}: the fix summary did not declare changedFiles (missing or empty), which could affect unrelated concurrent edits`
    }
  }

  let repoPrefix = ''
  try {
    const repoRoot = execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
    if (repoRoot) repoPrefix = path.relative(repoRoot, fs.realpathSync(workspacePath)).replace(/\\/g, '/')
  } catch {
    // Not a git workspace — compare raw paths only.
  }

  const patchFiles = Array.isArray(cachedPatchFiles) && cachedPatchFiles.length > 0
    ? (cachedPatchFiles as string[])
    : parsePatchTouchedFiles(fs.readFileSync(resolvedPatch, 'utf8'))
  if (patchFiles.length === 0) {
    return {
      ok: false,
      error: `Refusing to ${verb}: patch file does not contain any recognizable modified file paths`
    }
  }

  const unrelated = patchFiles.filter(p => {
    const wsRel = repoPrefix && p.startsWith(repoPrefix + '/') ? p.slice(repoPrefix.length + 1) : p
    return !declaredFiles.includes(wsRel) && !declaredFiles.includes(p)
  })
  if (unrelated.length > 0) {
    const shown = unrelated.slice(0, 6).join(', ')
    return {
      ok: false,
      error: `Refusing to ${verb}: the patch also touches ${unrelated.length} file(s) the fixer did not declare (${shown}${unrelated.length > 6 ? ', …' : ''}), which may be unrelated concurrent edits`
    }
  }

  return { ok: true, declaredFiles, patchFiles }
}

type ResolvedPatchTarget = {
  activeRun: Run
  targetDir: string
  targetRunId: string
  isExternalTarget: boolean
  step: {
    agent: AgentId
    patchPath?: string
    patchFiles?: string[]
    changedFiles?: string[]
    revertedAt?: number
  }
}

function resolvePatchTarget(options: {
  clientRequestId: string
  agent: AgentId
  targetRunId?: string
  targetReportDir?: string
  fallbackRun?: Run | null
}): ResolvedPatchTarget {
  const activeRun =
    (!options.clientRequestId.startsWith('external-') ? getRunStatus(options.clientRequestId) : null) ??
    options.fallbackRun ??
    null
  if (!activeRun) throw Error('Review run not found')

  const activeDir = assertReportDirInsideRoot(activeRun.reportDir)
  const bucketDir = assertReportDirInsideRoot(path.dirname(activeDir))
  const isCrossRound = Boolean(
    (options.targetRunId && options.targetRunId !== activeRun.runId) ||
    (options.targetReportDir && path.resolve(options.targetReportDir) !== activeDir)
  )

  if (!isCrossRound) {
    const step = activeRun.fixHandoff?.queue?.find(s => s.agent === options.agent)
    const isExt = activeRun.clientRequestId.startsWith('external-')
    return {
      activeRun,
      targetDir: activeDir,
      targetRunId: activeRun.runId,
      isExternalTarget: isExt,
      step: step ?? { agent: options.agent }
    }
  }

  const matchedHistory = Array.isArray(activeRun.fixHistory)
    ? activeRun.fixHistory.find(
        h =>
          h.agent === options.agent &&
          ((options.targetRunId && h.runId === options.targetRunId) ||
            (options.targetReportDir && h.reportDir === options.targetReportDir))
      )
    : undefined

  const rawTargetDir = matchedHistory?.reportDir || options.targetReportDir || (options.targetRunId ? path.join(bucketDir, path.basename(options.targetRunId)) : '')
  if (!rawTargetDir) throw Error('Target historical round directory not found')
  const targetDir = assertReportDirInsideRoot(rawTargetDir)
  if (path.dirname(targetDir) !== bucketDir) {
    throw Error('Target report directory does not belong to this project bucket')
  }

  const metaPath = path.join(targetDir, 'run-meta.json')
  const metaStat = fs.lstatSync(metaPath, { throwIfNoEntry: false })
  if (metaStat?.isFile()) {
    const targetRun = readJson(metaPath) as Run
    const step = targetRun.fixHandoff?.queue?.find(s => s.agent === options.agent)
    return {
      activeRun,
      targetDir,
      targetRunId: targetRun.runId,
      isExternalTarget: false,
      step: step ?? { agent: options.agent }
    }
  }

  const sidecar = readExternalRunSidecar(targetDir)
  const step = sidecar?.fixHandoff?.queue?.find(s => s.agent === options.agent)
  return {
    activeRun,
    targetDir,
    targetRunId: path.basename(targetDir),
    isExternalTarget: true,
    step: step ?? {
      agent: options.agent,
      patchPath: matchedHistory?.patchPath,
      patchFiles: matchedHistory?.patchFiles,
      changedFiles: matchedHistory?.declaredFiles,
      revertedAt: matchedHistory?.revertedAt
    }
  }
}

function persistPatchRevertedTimestamp(
  resolved: ResolvedPatchTarget,
  agent: AgentId,
  revertedAt: number | undefined,
  uiLocale: SupportedUiLocale
): Run {
  const { activeRun, targetDir, isExternalTarget } = resolved
  const applyOnRun = (runObj: Run) => {
    const st = runObj.fixHandoff?.queue?.find(s => s.agent === agent)
    if (st) {
      if (revertedAt !== undefined) st.revertedAt = revertedAt
      else delete st.revertedAt
    }
  }

  if (isExternalTarget) {
    const sidecar = readExternalRunSidecar(targetDir) ?? {}
    if (sidecar.fixHandoff?.queue) {
      const st = sidecar.fixHandoff.queue.find(s => s.agent === agent)
      if (st) {
        if (revertedAt !== undefined) st.revertedAt = revertedAt
        else delete st.revertedAt
      }
      atomicWriteFile(path.join(targetDir, '.external-state.json'), JSON.stringify(sidecar, null, 2) + '\n')
    }
  } else {
    mutateRunMeta(targetDir, (disk) => {
      applyOnRun(disk)
      const history = collectCycleFixHistory(disk)
      if (history.length > 0) disk.fixHistory = history
      const docs = writeRunSummaryArtifacts(disk, uiLocale)
      disk.summaryDocPath = docs.summaryDocPath
      disk.historyDocPath = docs.historyDocPath
      disk.summaryUpdatedAt = Math.max(docs.updatedAt, latestEvidenceTimestamp(disk))
      return true
    })
  }

  // Refresh the active run so its fixHistory and fixHandoff reflect the updated revertedAt immediately.
  if (activeRun.clientRequestId.startsWith('external-')) {
    const refreshed = refreshExternalRunState(activeRun)
    const history = collectCycleFixHistory(refreshed)
    if (history.length > 0) refreshed.fixHistory = history
    if (targetDir === assertReportDirInsideRoot(activeRun.reportDir)) {
      applyOnRun(refreshed)
      const docs = writeRunSummaryArtifacts(refreshed, uiLocale)
      refreshed.summaryDocPath = docs.summaryDocPath
      refreshed.historyDocPath = docs.historyDocPath
      refreshed.summaryUpdatedAt = Math.max(docs.updatedAt, latestEvidenceTimestamp(refreshed))
      writeExternalRunSidecar(refreshed)
    }
    summarize(refreshed)
    return refreshed
  }

  if (targetDir !== assertReportDirInsideRoot(activeRun.reportDir)) {
    return mutateRunMeta(activeRun.reportDir, (disk) => {
      const history = collectCycleFixHistory(disk)
      if (history.length > 0) disk.fixHistory = history
      return true
    })
  }
  return getRunStatus(activeRun.clientRequestId) ?? activeRun
}

export function revertFixerPatch(options: {
  clientRequestId: string
  agent: AgentId
  targetRunId?: string
  targetReportDir?: string
  fallbackRun?: Run | null
  uiLocale?: SupportedUiLocale
}): { reverted: boolean; run: Run; error?: string } {
  const resolved = resolvePatchTarget(options)
  const { activeRun, targetDir, step } = resolved
  if (!step || !step.patchPath) {
    return { reverted: false, run: activeRun, error: 'No saved patch snapshot found for this fixer' }
  }
  if (step.revertedAt) {
    return { reverted: true, run: activeRun }
  }
  const resolvedPatch = fs.realpathSync(step.patchPath)
  const rel = path.relative(targetDir, resolvedPatch)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.lstatSync(resolvedPatch).isFile()) {
    throw Error('Patch file path is invalid or outside the report directory')
  }

  const guard = validatePatchAgainstDeclaredFiles(
    activeRun.workspacePath,
    resolvedPatch,
    step.changedFiles,
    step.patchFiles,
    'revert'
  )
  if (!guard.ok) {
    return { reverted: false, run: activeRun, error: guard.error }
  }

  try {
    execFileSync('git', ['--no-optional-locks', '-C', activeRun.workspacePath, 'apply', '--reverse', '--check', resolvedPatch], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    execFileSync('git', ['--no-optional-locks', '-C', activeRun.workspacePath, 'apply', '--reverse', resolvedPatch], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (err) {
    const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).trim().slice(0, 400)
    return { reverted: false, run: activeRun, error: msg || 'Patch could not be cleanly reversed (working tree may have newer overlapping edits)' }
  }

  const updatedRun = persistPatchRevertedTimestamp(resolved, options.agent, Date.now(), options.uiLocale ?? 'en')
  return { reverted: true, run: updatedRun }
}

export function reapplyFixerPatch(options: {
  clientRequestId: string
  agent: AgentId
  targetRunId?: string
  targetReportDir?: string
  fallbackRun?: Run | null
  uiLocale?: SupportedUiLocale
}): { reapplied: boolean; run: Run; error?: string } {
  const resolved = resolvePatchTarget(options)
  const { activeRun, targetDir, step } = resolved
  if (!step || !step.patchPath) {
    return { reapplied: false, run: activeRun, error: 'No saved patch snapshot found for this fixer' }
  }
  if (!step.revertedAt) {
    return { reapplied: true, run: activeRun }
  }
  const resolvedPatch = fs.realpathSync(step.patchPath)
  const rel = path.relative(targetDir, resolvedPatch)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.lstatSync(resolvedPatch).isFile()) {
    throw Error('Patch file path is invalid or outside the report directory')
  }

  const guard = validatePatchAgainstDeclaredFiles(
    activeRun.workspacePath,
    resolvedPatch,
    step.changedFiles,
    step.patchFiles,
    'reapply'
  )
  if (!guard.ok) {
    return { reapplied: false, run: activeRun, error: guard.error }
  }

  try {
    execFileSync('git', ['--no-optional-locks', '-C', activeRun.workspacePath, 'apply', '--check', resolvedPatch], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    execFileSync('git', ['--no-optional-locks', '-C', activeRun.workspacePath, 'apply', resolvedPatch], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (err) {
    const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).trim().slice(0, 400)
    return { reapplied: false, run: activeRun, error: msg || 'Patch could not be cleanly reapplied (working tree may have conflicting edits)' }
  }

  const updatedRun = persistPatchRevertedTimestamp(resolved, options.agent, undefined, options.uiLocale ?? 'en')
  return { reapplied: true, run: updatedRun }
}

// Upper bound for orchestrated convergence waits that depend on an external actor
// (the coordinator creating the next-round directory, or a follow-up round producing
// reports). 'fixing' phases are deliberately NOT bounded — a live fixer may still be
// working — but once every fixer has finished, the coordinator's remaining actions are
// quick, so a wait with zero new activity beyond this window is treated as abandoned.
const ORCHESTRATED_CONVERGENCE_STALE_MS = 45 * 60 * 1000

function orchestratedWaitStale(sinceTs: number | undefined | null, now = Date.now()): boolean {
  return typeof sinceTs === 'number' && sinceTs > 0 && now - sinceTs > ORCHESTRATED_CONVERGENCE_STALE_MS
}

export function isRunActive(run: Run | null): boolean {
  if (!run) return false
  if (run.fixHandoff && (run.fixHandoff.phase === 'fixing' || run.fixHandoff.phase === 'fixApplied')) {
    if (run.stopRequestedAt) return false
    if (run.fixHandoff.phase === 'fixApplied' && orchestratedWaitStale(run.fixHandoff.completedAt || run.fixHandoff.startedAt)) return false
    return true
  }
  return run.launched.some(
    x => x.stage === 'sessionRequired' || x.status === 'pending' || x.status === 'unknown' || (x.status === 'accepted' && x.stage !== 'reportReady')
  )
}

export function hasActiveReviewForAgent(workspaceId: string | null | undefined, agent: AgentId): boolean {
  if (!workspaceId) return false
  try {
    const pointersDir = path.join(rootDir(false), '.workspaces')
    const st = fs.lstatSync(pointersDir, { throwIfNoEntry: false })
    if (!st?.isDirectory()) return false
    const now = Date.now()
    const MAX_AGE_MS = 2 * 60 * 60 * 1000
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
        // Cheap metadata-only read — deliberately NOT getRunStatus(): this runs inside the
        // agent.launch.before hook where full reconciliation would fire synchronous
        // execFileSync git tree/diff work and stall the whole plugin worker event loop.
        const index = readJson(path.join(safeDir(rootDir(false), '.requests', false), requestKey(ptr.clientRequestId))) as {
          clientRequestId?: unknown; projectKey?: unknown; runId?: unknown
        }
        if (typeof index?.projectKey !== 'string' || typeof index?.runId !== 'string') continue
        const dir = safeDir(safeDir(rootDir(false), index.projectKey, false), index.runId, false)
        const run = readJson(path.join(dir, 'run-meta.json')) as Run
        if (run.clientRequestId !== index.clientRequestId || run.reportDir !== dir) continue
        if (run.workspaceId !== workspaceId) continue
        if (run.stopRequestedAt) continue
        if (run.startedAt && now - run.startedAt > MAX_AGE_MS) continue
        let ownerDead = false
        if (!run.dispatchSettled && typeof run.ownerPid === 'number') {
          try {
            process.kill(run.ownerPid, 0)
          } catch (killErr) {
            ownerDead = (killErr as NodeJS.ErrnoException).code === 'ESRCH'
          }
        }
        const item = run.launched.find(x => x.agent === agent)
        const itemActive = Boolean(
          item &&
          item.stage !== 'reportReady' &&
          item.status !== 'failed' &&
          item.status !== 'cancelled' &&
          !(ownerDead && (item.status === 'pending' || item.status === 'unknown')) &&
          !fileReady(item.reportPath)
        )
        const fixerActive = (() => {
          if (run.fixHandoff && run.fixHandoff.phase === 'fixing') {
            if (run.fixHandoff.fixer === agent && !fileReady(run.fixHandoff.reportPath)) return true
            if (Array.isArray(run.fixHandoff.queue)) {
              const idx = run.fixHandoff.queue.findIndex(s => s.agent === agent)
              if (idx >= 0) {
                const step = run.fixHandoff.queue[idx]
                if (!fileReady(step.reportPath)) {
                  if (step.phase === 'fixing') return true
                  if (
                    step.phase === 'queued' &&
                    run.fixHandoff.queue.slice(0, idx).every(prev =>
                      prev.phase === 'fixed' || (prev.phase === 'fixing' && fileReady(prev.reportPath))
                    )
                  ) {
                    return true
                  }
                }
              }
            }
          }
          // Pre-reconciliation window right after Round audit reports land on disk before the 4s status tick initializes fixHandoff.
          // Under Single-Author Coordinator Fix, background reviewer workers stay strictly read-only and NEVER run self-fix.
          if (
            !run.fixHandoff &&
            !isSingleAuthorCoordinatorFix(run) &&
            run.dispatchMode === 'orchestrated' &&
            run.allowDirectFixAndReReview &&
            run.round < run.maxRounds &&
            (run.originReviewers?.length ?? run.expected.length) >= 2 &&
            run.launched.length > 0 &&
            run.launched.every(x => x.stage === 'reportReady' || fileReady(x.reportPath))
          ) {
            const ownIdx = run.launched.findIndex(x => x.agent === agent)
            if (ownIdx >= 0 && !fileReady(path.join(dir, `fix-summary-${agent}.md`))) {
              const ownItem = run.launched[ownIdx]
              const ownFindings = ownItem.findings ?? readReportFindings(ownItem.reportPath)
              if (ownFindings && itemNeedsSelfFix({ ...ownItem, findings: ownFindings }, run)) {
                const earlierAllDone = run.launched.slice(0, ownIdx).every(prev => {
                  const pf = prev.findings ?? readReportFindings(prev.reportPath)
                  if (!pf || !itemNeedsSelfFix({ ...prev, findings: pf }, run)) return true
                  return fileReady(path.join(dir, `fix-summary-${prev.agent}.md`))
                })
                if (earlierAllDone) return true
              }
            }
          }
          return false
        })()
        const followUpActive = (() => {
          if (run.dispatchMode !== 'orchestrated' || !run.allowDirectFixAndReReview) return false
          const bucketDir = path.dirname(dir)
          let subNames: string[]
          try { subNames = fs.readdirSync(bucketDir) } catch { return false }
          for (const subId of subNames) {
            if (!subId || subId.startsWith('.') || subId === run.runId) continue
            const subDir = path.join(bucketDir, subId)
            try {
              if (!fs.lstatSync(subDir).isDirectory()) continue
            } catch {
              continue
            }
            if (readStopRequested(subDir)) continue
            const subSpec = path.join(subDir, `spec-${agent}.md`)
            const subFixSpec = path.join(subDir, `spec-fix-${agent}.md`)
            const idTs = parseRunIdTimestamp(subId)
            if (idTs && (idTs < (run.startedAt || 0) || now - idTs > MAX_AGE_MS)) continue
            if (fileReady(subSpec) && !fileReady(path.join(subDir, `${agent}-review.md`))) return true
            if (fileReady(subFixSpec) && !fileReady(path.join(subDir, `fix-summary-${agent}.md`))) return true
          }
          return false
        })()
        const coordStarting = Boolean(
          run.coordinator &&
          !run.coordinator.reusedExisting &&
          run.coordinator.agent === agent &&
          !run.coordinator.deliveredAt
        )
        if (itemActive || fixerActive || followUpActive || coordStarting) return true
      } catch {
        // Skip unreadable or stale pointer entries
      }
    }
  } catch {
    // Reports dir may not exist yet
  }
  return false
}

const HISTORY_MAX_ENTRIES = 50
const SUMMARY_MAX_HIGHLIGHTS_PER_REPORT = 8
const SUMMARY_MAX_HIGHLIGHTS_PER_FIX = 6
const SUMMARY_LINE_MAX_CHARS = 160

function atomicWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath)
  if (fs.realpathSync(dir) !== dir) throw Error('Target directory contains a symlink or is invalid')
  const tmp = `${filePath}.${randomUUID()}`
  fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 })
  fs.renameSync(tmp, filePath)
}

function truncateInline(text: string, maxLen = SUMMARY_LINE_MAX_CHARS): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return clean.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…'
}

function extractConciseReportHighlights(markdown: string, maxItems = SUMMARY_MAX_HIGHLIGHTS_PER_REPORT): string[] {
  const stripped = markdown.replace(/^<!--\s*reviewdock-(?:fix-)?summary[\s\S]*?-->\s*/i, '')
  const lines = stripped.split(/\r?\n/)
  const priority: string[] = []
  const fallback: string[] = []
  const seen = new Set<string>()
  let inFence = false

  const severityOrFindingRe = /\b(high|medium|low|critical|blocker|p0|p1|p2|bug|defect|regression|fix|fixed|changed|tests?|verified)\b|高危|中危|低危|严重|阻塞|缺陷|问题|修复|改动|验证|测试/i
  const filePathRe = /(?:^|[\s(`])[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|c|cc|cpp|h|hpp|cs|php|html|css|scss|json|yaml|yml|toml|sql|sh|md)(?::\d+)?/i

  const pushUnique = (bucket: string[], raw: string) => {
    const cleaned = truncateInline(
      raw
        .replace(/^#{1,6}\s+/, '')
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+[.)]\s+/, '')
        .replace(/^\[[ xX]\]\s+/, '')
    )
    if (!cleaned || cleaned.length < 4) return
    if (/^[-|:=\s]+$/.test(cleaned)) return
    const key = cleaned.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    bucket.push(cleaned)
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence || !trimmed || /^---+$/.test(trimmed) || /^\|?[\s:-]+\|/.test(trimmed)) continue
    const isBulletOrHeading = /^(?:#{2,4}\s+|[-*+]\s+|\d+[.)]\s+)/.test(trimmed)
    if (isBulletOrHeading && (severityOrFindingRe.test(trimmed) || filePathRe.test(trimmed))) {
      pushUnique(priority, trimmed)
      if (priority.length >= maxItems) break
    } else if (!trimmed.startsWith('#') && !trimmed.startsWith('|') && fallback.length < 3) {
      pushUnique(fallback, trimmed)
    }
  }
  return (priority.length > 0 ? priority : fallback).slice(0, maxItems)
}

function computeRunSummaryVerdict(run: Run): {
  verdict: CrGateVerdict
  high: number
  medium: number
  low: number
  info: number
  blocking: number
  total: number
} {
  const gate = evaluateGate(run)
  return {
    verdict: gate.verdict,
    high: gate.high,
    medium: gate.medium,
    low: gate.low,
    info: gate.info,
    blocking: gate.blocking,
    total: gate.total
  }
}

function isPrimaryResultSession(
  run: Run,
  entry: { launchRef?: string; dispatchId?: string }
): boolean {
  if (run.coordinator?.handle && entry.launchRef && entry.launchRef.trim() === run.coordinator.handle.trim()) {
    return true
  }
  if (
    !run.coordinator &&
    run.dispatchMode !== 'orchestrated' &&
    !run.clientRequestId.startsWith('external-') &&
    run.launched.length === 1 &&
    !entry.dispatchId
  ) {
    return true
  }
  return false
}

function countClosedSessions(run: Run): { closed: number; totalOwned: number } {
  let closed = 0
  let totalOwned = 0
  const inspect = (entry: { agent: AgentId; launchRef?: string; launchSurface?: string; dispatchId?: string; sessionCloseStatus?: SessionCloseStatus }) => {
    if (entry.launchSurface === 'cli') return
    if (isPrimaryResultSession(run, entry)) return
    if (!entry.launchRef && !entry.dispatchId) return
    totalOwned++
    if (entry.sessionCloseStatus === 'closed' || entry.sessionCloseStatus === 'alreadyClosed') closed++
  }
  for (const item of run.launched) inspect(item)
  if (Array.isArray(run.fixHandoff?.queue)) {
    for (const step of run.fixHandoff.queue) inspect(step)
  }
  // Coordinator conversation is always kept open to display the final review result,
  // so it is never counted among closable worker sessions.
  return { closed, totalOwned }
}

function formatCloseStatusLabel(status: SessionCloseStatus | undefined, _agent: AgentId, isZh: boolean, surface?: string): string {
  if (surface === 'cli') return isZh ? '无常驻对话 (CLI)' : 'CLI'
  if (status === 'closed') return isZh ? '已自动关闭' : 'Closed'
  if (status === 'alreadyClosed') return isZh ? '已关闭' : 'Already closed'
  if (status === 'unsupportedChatSurface') return isZh ? 'Chat 标签 (需手动关)' : 'Chat tab (manual)'
  if (status === 'failed') return isZh ? '关闭失败' : 'Close failed'
  return isZh ? '保持打开' : 'Open'
}

export function buildRunSummaryMarkdown(run: Run, uiLocale: SupportedUiLocale = 'en'): string {
  const isZh = uiLocale === 'zh' || uiLocale === 'zh-Hant'
  const stats = computeRunSummaryVerdict(run)
  const sessions = countClosedSessions(run)
  const originLineup = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  const modeLabel = run.fixedBy
    ? (isZh ? '交叉复审' : 'Peer cross-review')
    : run.allowDirectFixAndReReview
      ? isSingleAuthorCoordinatorFix(run)
        ? (isZh ? '原对话单点修复 → 严格回归复核' : 'Single-author minimal fix → regression-only verification')
        : (originLineup.length > 1
          ? (isZh ? '只读评审 → 高中危最小修复 → 回归复核' : 'Read-only audit → High/Medium fix → Regression verification')
          : (isZh ? '单代理直接修复并自检' : 'Single-agent direct fix & self-check'))
      : (isZh ? '严格只读评审' : 'Read-only audit')

  const headerJson = JSON.stringify({
    runId: run.runId,
    round: run.round,
    maxRounds: run.maxRounds,
    verdict: stats.verdict,
    high: stats.high,
    medium: stats.medium,
    low: stats.low,
    info: stats.info,
    sessionsClosed: sessions.closed
  })

  const lines: string[] = [
    `<!-- reviewdock-run-summary ${headerJson} -->`,
    isZh
      ? `# 代码评审纪要 · ${run.project}（第 ${run.round} / ${run.maxRounds} 轮）`
      : `# Code Review Summary · ${run.project} (Round ${run.round} / ${run.maxRounds})`,
    '',
    isZh ? '## 概要' : '## Overview',
    '',
    isZh ? '| 项目 | 内容 |' : '| Field | Value |',
    '| --- | --- |',
    `| ${isZh ? '结论' : 'Verdict'} | **${stats.verdict}** (${stats.high}H / ${stats.medium}M / ${stats.low}L / ${stats.info}I) |`,
    `| ${isZh ? '分支 / 工作区' : 'Branch / Workspace'} | \`${run.branch || '(detached)'}\` · \`${run.workspacePath}\` |`,
    `| ${isZh ? '模式' : 'Mode'} | ${modeLabel} |`,
    `| ${isZh ? '轮次 / 运行 ID' : 'Round / Run ID'} | ${run.round} / ${run.maxRounds} · \`${run.runId}\` |`,
    `| ${isZh ? '代理核算' : 'Lineup'} | expected: \`${run.expected.join(', ')}\` · actual: \`${run.actual.join(', ') || '-'}\`${run.failed.length ? ` · failed: \`${run.failed.join(', ')}\`` : ''} |`,
    `| ${isZh ? '对话清理' : 'Session Cleanup'} | ${sessions.totalOwned > 0 ? `${sessions.closed} / ${sessions.totalOwned}` : (isZh ? '无需关闭' : 'None needed')} |`
  ]
  if (run.coordinator) {
    const defaultSurface = run.coordinator.strategy === 'focused-chat' ? 'chat' : 'terminal'
    const coordLabel = run.coordinator.reusedExisting
      ? (isZh ? `复用当前对话 (${run.coordinator.agent || defaultSurface}) → Orca Orchestration` : `Reused active ${defaultSurface} (${run.coordinator.agent || defaultSurface}) → Orca Orchestration`)
      : (isZh ? `单主控会话 (${run.coordinator.agent || 'agent'}) → Orca Orchestration` : `Single coordinator (${run.coordinator.agent || 'agent'}) → Orca Orchestration`)
    lines.push(`| ${isZh ? '调度方式' : 'Orchestration'} | ${coordLabel}${run.coordinator.orchestrationRunId ? ` · \`${run.coordinator.orchestrationRunId}\`` : ''} |`)
  }
  if (run.resolvedScopeSummary) {
    lines.push(`| ${isZh ? '审阅范围' : 'Review Scope'} | \`${truncateInline(run.resolvedScopeSummary, 160)}\` |`)
  }
  if (run.focus) {
    lines.push(`| ${isZh ? '补充重点' : 'Focus'} | ${truncateInline(run.focus, 200)} |`)
  }
  if (run.stopRequestedAt) {
    lines.push(`| ${isZh ? '手动停止' : 'Stopped'} | ${new Date(run.stopRequestedAt).toISOString()} |`)
  }
  if (run.convergenceHalted) {
    const ch = run.convergenceHalted
    const filesNote = ch.files && ch.files.length > 0 ? ` · ${ch.files.slice(0, 3).map(f => `\`${f}\``).join(', ')}` : ''
    const haltText = isZh
      ? `${ch.reason === 'oscillation' ? '同文件震荡' : '连续两轮中高危未下降'}（R${ch.previousRound}: ${ch.previousBlocking} → R${run.round}: ${ch.currentBlocking}${filesNote}），已停止自动修复并交由人工裁决`
      : `${ch.reason === 'oscillation' ? 'Oscillation detected' : 'Blocking count did not decrease'} (R${ch.previousRound}: ${ch.previousBlocking} → R${run.round}: ${ch.currentBlocking}${filesNote}); auto-fix paused for human decision`
    lines.push(`| ${isZh ? '收敛熔断' : 'Convergence Halt'} | **${haltText}** |`)
  }

  lines.push(
    '',
    isZh ? '## 各代理评审结果' : '## Reviewer Results',
    '',
    isZh
      ? '| 代理 | 模型 / 强度 | 结论 | H / M / L / I | 对话状态 | 详细报告 |'
      : '| Reviewer | Model / Effort | Verdict | H / M / L / I | Session | Full Report |',
    '| --- | --- | --- | --- | --- | --- |'
  )
  for (const item of run.launched) {
    const modelStr = [item.effective.model || item.requested.model || 'default', item.effective.effort || item.requested.effort].filter(Boolean).join(' · ')
    const f = item.findings
    const verdictStr = item.stage === 'reportReady' ? (f?.verdict?.toUpperCase() || 'REPORT') : item.status.toUpperCase()
    const countsStr = f?.parsed ? `${f.high} / ${f.medium} / ${f.low} / ${f.info}` : '-'
    const closeStr = formatCloseStatusLabel(item.sessionCloseStatus, item.agent, isZh, item.launchSurface)
    const relReport = path.basename(item.reportPath)
    lines.push(`| \`${item.agent}\` | ${modelStr} | ${verdictStr} | ${countsStr} | ${closeStr} | [\`${relReport}\`](./${relReport}) |`)
  }

  const deduped = Array.isArray(run.dedupedFindings) && run.dedupedFindings.length > 0
    ? run.dedupedFindings
    : recomputeRunDedupedFindings(run)
  if (deduped.length > 0) {
    lines.push(
      '',
      isZh ? '## 去重缺陷清单' : '## Deduplicated Findings',
      '',
      isZh
        ? '| 级别 | 位置 | 问题 | 检出代理 |'
        : '| Severity | Location | Issue | Flagged By |',
      '| --- | --- | --- | --- |'
    )
    for (const f of deduped.slice(0, 30)) {
      const sev = f.severity.toUpperCase()
      const loc = f.file ? `\`${f.file}${f.line ? ':' + f.line : ''}\`` : '-'
      const title = truncateInline(f.title, 140).replace(/\|/g, '\\|')
      lines.push(`| **${sev}** | ${loc} | ${title} | ${f.sources.map(s => `\`${s}\``).join(', ')} |`)
    }
  } else {
    lines.push('', isZh ? '## 关键缺陷与结论摘录' : '## Key Findings Digest', '')
    for (const item of run.launched) {
      const raw = item.stage === 'reportReady' ? readTextPrefix(item.reportPath, MAX_REPORT_PARSE_BYTES) : ''
      const highlights = raw ? extractConciseReportHighlights(raw, SUMMARY_MAX_HIGHLIGHTS_PER_REPORT) : []
      lines.push(`### ${item.agent}`)
      if (highlights.length > 0) {
        for (const h of highlights) lines.push(`- ${h}`)
      } else if (item.error) {
        lines.push(`- ${isZh ? '失败/备注' : 'Note'}: ${truncateInline(item.error, 200)}`)
      } else if (item.stage === 'reportReady') {
        lines.push(isZh ? '- 无阻塞问题（详见完整报告）。' : '- No blocking issues noted (see full report).')
      } else {
        lines.push(isZh ? '- 报告未落盘。' : '- Report not available.')
      }
      lines.push('')
    }
  }

  if (run.fixHandoff) {
    const steps: CrFixStep[] = Array.isArray(run.fixHandoff.queue) && run.fixHandoff.queue.length > 0
      ? run.fixHandoff.queue
      : [{
          agent: run.fixHandoff.fixer,
          phase: run.fixHandoff.phase === 'fixApplied' || run.fixHandoff.phase === 'reReviewTriggered' || run.fixHandoff.phase === 'completed'
            ? 'fixed'
            : run.fixHandoff.phase === 'skipped'
              ? 'skipped'
              : run.fixHandoff.phase === 'halted'
                ? 'halted'
                : run.fixHandoff.phase === 'failed'
                  ? 'failed'
                  : run.fixHandoff.phase === 'stopped'
                    ? 'stopped'
                    : 'fixing',
          reportPath: run.fixHandoff.reportPath,
          filesChanged: run.fixHandoff.filesChanged,
          testsPassed: run.fixHandoff.testsPassed,
          reason: run.fixHandoff.reason,
          error: run.fixHandoff.error
        }]
    lines.push('', isZh ? '## 自修记录与复审衔接' : '## Self-Fix & Cross-Review Handoff', '')
    for (const step of steps) {
      const relFix = path.basename(step.reportPath)
      const relPatch = step.patchPath ? path.basename(step.patchPath) : ''
      const metaParts = [
        `status=${step.revertedAt ? 'reverted' : step.phase}`,
        step.filesChanged !== undefined ? `files=${step.filesChanged}` : '',
        step.testsPassed !== undefined ? `tests=${step.testsPassed ? 'pass' : 'fail'}` : '',
        `${isZh ? '对话' : 'session'}=${formatCloseStatusLabel(step.sessionCloseStatus, step.agent, isZh, step.launchSurface)}`
      ].filter(Boolean).join(' · ')
      const patchLink = relPatch ? ` · [\`${relPatch}\`](./${relPatch})` : ''
      lines.push(`### ${step.agent} (${metaParts}) · [\`${relFix}\`](./${relFix})${patchLink}`)
      const rawFix = readTextPrefix(step.reportPath, MAX_REPORT_PARSE_BYTES)
      const fixHighlights = rawFix ? extractConciseReportHighlights(rawFix, SUMMARY_MAX_HIGHLIGHTS_PER_FIX) : []
      if (fixHighlights.length > 0) {
        for (const h of fixHighlights) lines.push(`- ${h}`)
      } else if (step.reason) {
        lines.push(`- ${truncateInline(step.reason, 200)}`)
      } else if (step.error) {
        lines.push(`- ${truncateInline(step.error, 200)}`)
      } else {
        lines.push(isZh ? '- 暂无修复摘录。' : '- No fix summary recorded yet.')
      }
      lines.push('')
    }
    if (run.fixHandoff.nextRunId) {
      lines.push(
        isZh
          ? `- **下一轮交叉复审**：[\`${run.fixHandoff.nextRunId}\`](../${run.fixHandoff.nextRunId}/review-summary.md)`
          : `- **Next Cross-Review Round**: [\`${run.fixHandoff.nextRunId}\`](../${run.fixHandoff.nextRunId}/review-summary.md)`,
        ''
      )
    }
  }

  lines.push(isZh ? '## 归档索引' : '## Artifacts', '')
  if (!run.clientRequestId.startsWith('external-')) {
    lines.push(`- ${isZh ? '运行元数据' : 'Run metadata'}: [\`run-meta.json\`](./run-meta.json)`)
  }
  lines.push(`- ${isZh ? '项目评审历史' : 'Project review history'}: [\`HISTORY.md\`](../HISTORY.md)`)
  lines.push('')
  return lines.join('\n')
}

function buildHistoryEntryMarkdown(run: Run, uiLocale: SupportedUiLocale): string {
  const isZh = uiLocale === 'zh' || uiLocale === 'zh-Hant'
  const stats = computeRunSummaryVerdict(run)
  const sessions = countClosedSessions(run)
  const iso = new Date(run.completedAt || run.startedAt || Date.now()).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const startMarker = `<!-- reviewdock-run:${run.runId} -->`
  const endMarker = `<!-- /reviewdock-run:${run.runId} -->`

  const topHighlights: string[] = []
  const deduped = Array.isArray(run.dedupedFindings) && run.dedupedFindings.length > 0
    ? run.dedupedFindings
    : recomputeRunDedupedFindings(run)
  if (deduped.length > 0) {
    for (const f of deduped.slice(0, 4)) {
      const loc = f.file ? ` \`${f.file}${f.line ? ':' + f.line : ''}\`` : ''
      topHighlights.push(`**[${f.severity.toUpperCase()}]**${loc} ${truncateInline(f.title, 130)} (${f.sources.join('+')})`)
    }
  } else {
    for (const item of run.launched) {
      if (topHighlights.length >= 4) break
      if (item.stage !== 'reportReady') continue
      const hs = extractConciseReportHighlights(readTextPrefix(item.reportPath, MAX_REPORT_PARSE_BYTES), 2)
      for (const h of hs) {
        topHighlights.push(`\`${item.agent}\`: ${h}`)
        if (topHighlights.length >= 4) break
      }
    }
  }

  const lines: string[] = [
    startMarker,
    `## ${iso} · ${isZh ? `第 ${run.round}/${run.maxRounds} 轮` : `Round ${run.round}/${run.maxRounds}`} · ${stats.verdict} (${stats.high}H / ${stats.medium}M / ${stats.low}L)`,
    `- **${isZh ? '分支' : 'Branch'}**: \`${run.branch || '(detached)'}\` · **${isZh ? '代理' : 'Reviewers'}**: \`${run.expected.join(', ')}\` · **${isZh ? '对话关闭' : 'Closed'}**: ${sessions.closed}/${sessions.totalOwned} · [${isZh ? '完整纪要' : 'Summary'}](./${run.runId}/review-summary.md)`
  ]
  if (run.coordinator) {
    const defaultSurface = run.coordinator.strategy === 'focused-chat' ? 'chat' : 'terminal'
    const coordLabel = run.coordinator.reusedExisting
      ? (isZh ? `复用当前对话 (${run.coordinator.agent || defaultSurface}) → Orca Orchestration` : `Reused active ${defaultSurface} (${run.coordinator.agent || defaultSurface}) → Orca Orchestration`)
      : (isZh ? `单主控会话 (${run.coordinator.agent || 'agent'}) → Orca Orchestration` : `Single coordinator (${run.coordinator.agent || 'agent'}) → Orca Orchestration`)
    lines.push(`- **${isZh ? '调度' : 'Orchestration'}**: ${coordLabel}${run.coordinator.orchestrationRunId ? ` · \`${run.coordinator.orchestrationRunId}\`` : ''}`)
  }
  if (run.resolvedScopeSummary) {
    lines.push(`- **${isZh ? '范围' : 'Scope'}**: \`${truncateInline(run.resolvedScopeSummary, 140)}\``)
  }
  if (run.focus) {
    lines.push(`- **${isZh ? '重点' : 'Focus'}**: ${truncateInline(run.focus, 140)}`)
  }
  for (const h of topHighlights) {
    lines.push(`- ${h}`)
  }
  if (run.fixHandoff?.queue?.length) {
    const fixSummary = run.fixHandoff.queue
      .map(s => `${s.agent}:${s.phase}${s.filesChanged !== undefined ? `(${s.filesChanged}f)` : ''}`)
      .join(', ')
    lines.push(`- **${isZh ? '自修' : 'Self-fix'}**: ${fixSummary}${run.fixHandoff.nextRunId ? ` → \`${run.fixHandoff.nextRunId}\`` : ''}`)
  }
  lines.push(endMarker)
  return lines.join('\n')
}

function upsertProjectHistoryMarkdown(bucketDir: string, run: Run, uiLocale: SupportedUiLocale): string {
  const historyPath = path.join(bucketDir, 'HISTORY.md')
  const isZh = uiLocale === 'zh' || uiLocale === 'zh-Hant'
  const header = isZh
    ? `# ReviewDock 评审记录 · ${run.project}\n\n> 审阅完成后自动汇总各轮关键发现、修复结果与报告索引；审阅对话关闭后仍可在此完整回溯上下文。\n\n`
    : `# ReviewDock History · ${run.project}\n\n> Concise rolling ledger of review rounds, key findings, self-fix outcomes, and report links so closing review tabs never loses context.\n\n`

  const newEntry = buildHistoryEntryMarkdown(run, uiLocale)
  const existingBlocks: Array<{ runId: string; text: string }> = []
  try {
    const info = fs.lstatSync(historyPath, { throwIfNoEntry: false })
    if (info?.isFile()) {
      const existing = fs.readFileSync(historyPath, 'utf8')
      const re = /<!-- reviewdock-run:([^\s>]+) -->[\s\S]*?<!-- \/reviewdock-run:\1 -->/g
      let m: RegExpExecArray | null
      while ((m = re.exec(existing)) !== null) {
        if (m[1] !== run.runId) existingBlocks.push({ runId: m[1], text: m[0] })
      }
    }
  } catch {
    // Recreate cleanly if unreadable
  }

  const combined = [newEntry, ...existingBlocks.map(b => b.text)].slice(0, HISTORY_MAX_ENTRIES)
  atomicWriteFile(historyPath, header + combined.join('\n\n') + '\n')
  return historyPath
}

export function writeRunSummaryArtifacts(run: Run, uiLocale: SupportedUiLocale = 'en'): {
  summaryDocPath: string
  historyDocPath: string
  updatedAt: number
} {
  const reportDir = assertReportDirInsideRoot(run.reportDir)
  const bucketDir = path.dirname(reportDir)
  assertReportDirInsideRoot(bucketDir)
  const markdown = buildRunSummaryMarkdown(run, uiLocale)
  const summaryDocPath = path.join(reportDir, 'review-summary.md')
  atomicWriteFile(summaryDocPath, markdown)
  const latestSummaryPath = path.join(bucketDir, 'LATEST-SUMMARY.md')
  atomicWriteFile(latestSummaryPath, markdown)
  const historyDocPath = upsertProjectHistoryMarkdown(bucketDir, run, uiLocale)
  return { summaryDocPath, historyDocPath, updatedAt: Date.now() }
}

const DEFAULT_WORKER_RELEASE_SETTLE_GRACE_MS = 45_000
const DEFAULT_WORKER_RELEASE_RETRY_BACKOFF_MS = 2_500
const MAX_WORKER_RELEASE_ATTEMPTS = 20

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
  launchSurface?: string
  dispatchId?: string
  sessionClosedAt?: number
  sessionCloseStatus?: SessionCloseStatus
  sessionCloseAttempts?: number
}): boolean {
  if (entry.launchSurface === 'cli') return false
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

function latestEvidenceTimestamp(run: Run): number {
  let maxTs = 0
  for (const item of run.launched) {
    if (item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled') {
      maxTs = Math.max(maxTs, item.reportMtimeMs || 0, item.completedAt || 0)
    }
  }
  if (Array.isArray(run.fixHandoff?.queue)) {
    for (const step of run.fixHandoff.queue) {
      if (step.phase === 'fixed' || step.phase === 'skipped' || step.phase === 'halted' || step.phase === 'failed' || step.phase === 'stopped') {
        maxTs = Math.max(maxTs, step.completedAt || 0)
      }
    }
  } else if (run.fixHandoff?.completedAt) {
    maxTs = Math.max(maxTs, run.fixHandoff.completedAt)
  }
  return maxTs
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

export function isOrchestrationCoordinatorStillBusy(run: Run): boolean {
  if (run.stopRequestedAt) return false
  if (run.convergenceHalted) return false
  if (!auditRoundSettledForFinalization(run)) return true
  if (run.fixHandoff) {
    if (run.fixHandoff.phase === 'fixing') return true
    // 'fixApplied' only waits on the coordinator to create the next-round directory —
    // a quick action, so a wait beyond the convergence bound means it is abandoned.
    if (run.fixHandoff.phase === 'fixApplied') return !orchestratedWaitStale(run.fixHandoff.completedAt || run.fixHandoff.startedAt)
    if (run.fixHandoff.phase === 'reReviewTriggered') {
      const followUp = findFollowUpRunInBucket(run, run.reportDir)
      // A vanished follow-up directory is only worth waiting on within the bound.
      if (!followUp) return !orchestratedWaitStale(run.fixHandoff.completedAt || run.fixHandoff.startedAt)
      if (!followUp.allSettled) return true
    }
  } else {
    const originLineup = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
    if (
      run.dispatchMode === 'orchestrated' &&
      run.allowDirectFixAndReReview &&
      !run.fixedBy &&
      (isSingleAuthorCoordinatorFix(run) || originLineup.length >= 2) &&
      run.round < run.maxRounds &&
      run.launched.some(x => itemNeedsSelfFix(x, run)) &&
      !evaluateConvergenceHalt(run)
    ) {
      return true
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
  return getRunStatus(pointerRun.clientRequestId) ?? pointerRun
}

function refreshExternalRunState(run: Run): Run {
  const dir = assertReportDirInsideRoot(run.reportDir)
  const cloned = structuredClone(run)
  const sidecar = readExternalRunSidecar(dir)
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
    const outFile = path.join(dir, `dispatch-${item.agent}.out`)
    const outStat = fs.lstatSync(outFile, { throwIfNoEntry: false })
    if (outStat?.isFile() && outStat.size > 0) {
      const parsedOut = parseOrchestrationDispatchOut(readTextPrefix(outFile, 256 * 1024))
      if (parsedOut) {
        if (parsedOut.dispatchId) item.dispatchId = parsedOut.dispatchId
        if (parsedOut.handle) item.launchRef = parsedOut.handle
        if (parsedOut.workerMode) {
          item.workerMode = parsedOut.workerMode
          item.launchSurface = parsedOut.workerMode === 'structured' ? 'chat' : 'terminal'
        }
        if (parsedOut.ok === false && item.stage !== 'reportReady') {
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
  if (reconcileExternalRoundFixArtifacts(cloned, dir)) {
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
  const isZh = uiLocale === 'zh' || uiLocale === 'zh-Hant'
  const msg = isZh
    ? `[ReviewDock 收敛熔断 — 第 ${run.round}/${run.maxRounds} 轮] 已检测到${ch.reason === 'oscillation' ? '同文件震荡' : '连续两轮中高危缺陷未下降'}（R${ch.previousRound}: ${ch.previousBlocking} → R${run.round}: ${ch.currentBlocking}${filesNote}），并已原子写入 ${stopFilePath}。请立即停止自动修复、严禁继续修改项目文件，并将当前未决阻断项与冲突交由用户人工裁决。`
    : `[ReviewDock Convergence Halt — Round ${run.round}/${run.maxRounds}] ${ch.reason === 'oscillation' ? 'Oscillation detected' : 'Blocking count did not decrease'} (R${ch.previousRound}: ${ch.previousBlocking} -> R${run.round}: ${ch.currentBlocking}${filesNote}). Written ${stopFilePath}. Stop auto-fixing immediately, do NOT modify any project files, and escalate the remaining blockers/conflict to the user for human decision.`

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
  const current = isExternal ? refreshExternalRunState(run) : getRunStatus(run.clientRequestId)
  if (!current || !needsPostReviewFinalization(current)) return current

  const reportDir = assertReportDirInsideRoot(current.reportDir)
  // M5: Stale-recoverable exclusive lock with pid + token + expiresAt
  const finalizeLock = tryAcquireExclusiveLock(path.join(reportDir, '.finalize.lock'), FINALIZE_LOCK_TTL_MS)
  if (!finalizeLock) return current

  try {
    let fresh = isExternal ? refreshExternalRunState(current) : (getRunStatus(current.clientRequestId) ?? current)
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
      finalRun = refreshExternalRunState(fresh)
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

function countBlockingFromFindingsOrReports(run: Run): number {
  const deduped = Array.isArray(run.dedupedFindings) && run.dedupedFindings.length > 0
    ? run.dedupedFindings
    : recomputeRunDedupedFindings(run)
  if (deduped.length > 0) {
    return deduped.filter(f => f.severity === 'high' || f.severity === 'medium').length
  }
  let total = 0
  for (const item of run.launched) {
    if (item.findings?.parsed) total += item.findings.blocking
    else if (item.findings?.verdict === 'blocked') total += 1
  }
  return total
}

function readSiblingRoundMetrics(
  dir: string,
  workspacePath: string
): { round: number; blocking: number; fixedFiles: Set<string>; mtimeMs: number } | null {
  const fixedFiles = new Set<string>()
  let entries: string[]
  try { entries = fs.readdirSync(dir) } catch { return null }

  for (const f of entries) {
    if (/^fix-summary-[a-z0-9-]+\.md$/i.test(f)) {
      const parsed = parseFixSummaryMarkdown(readTextPrefix(path.join(dir, f), MAX_REPORT_PARSE_BYTES))
      for (const cf of parsed.changedFiles || []) {
        const norm = normalizeWorkspaceRelativePath(cf, workspacePath)
        if (norm) fixedFiles.add(norm)
      }
    }
  }

  const metaPath = path.join(dir, 'run-meta.json')
  try {
    const st = fs.lstatSync(metaPath, { throwIfNoEntry: false })
    if (st?.isFile() && st.size > 0) {
      const prev = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Run
      if (typeof prev.round === 'number' && prev.round >= 1) {
        if (Array.isArray(prev.fixHandoff?.queue)) {
          for (const step of prev.fixHandoff.queue) {
            for (const f of [...(step.changedFiles || []), ...(step.patchFiles || [])]) {
              const norm = normalizeWorkspaceRelativePath(f, workspacePath)
              if (norm) fixedFiles.add(norm)
            }
          }
        }
        let blocking = 0
        if (Array.isArray(prev.dedupedFindings) && prev.dedupedFindings.length > 0) {
          blocking = prev.dedupedFindings.filter(f => f.severity === 'high' || f.severity === 'medium').length
        } else if (Array.isArray(prev.launched)) {
          const collected: CrStructuredFinding[] = []
          for (const item of prev.launched) {
            if (item.reportPath && fs.lstatSync(item.reportPath, { throwIfNoEntry: false })?.isFile()) {
              const raw = readTextPrefix(item.reportPath, MAX_REPORT_PARSE_BYTES)
              collected.push(...extractStructuredFindings(raw, item.agent, workspacePath))
            }
          }
          if (collected.length > 0) {
            blocking = deduplicateFindings(collected).filter(f => f.severity === 'high' || f.severity === 'medium').length
          } else {
            for (const item of prev.launched) {
              const fin = item.findings ?? (item.reportPath ? readReportFindings(item.reportPath) : undefined)
              if (fin?.parsed) blocking += fin.blocking
              else if (fin?.verdict === 'blocked') blocking += 1
            }
          }
        }
        return { round: prev.round, blocking, fixedFiles, mtimeMs: Math.floor(st.mtimeMs) }
      }
    }
  } catch { /* fall through to external report scan */ }

  // External round directory without run-meta.json
  const reports = entries.filter(f => /^[a-z0-9-]+-review\.md$/i.test(f))
  if (reports.length === 0) return null
  let round = 0
  let newestMs = 0
  let sumBlocking = 0
  const collected: CrStructuredFinding[] = []
  for (const rf of reports) {
    const full = path.join(dir, rf)
    const st = fs.lstatSync(full, { throwIfNoEntry: false })
    if (!st?.isFile() || st.size === 0) continue
    newestMs = Math.max(newestMs, Math.floor(st.mtimeMs))
    const agent = rf.replace(/-review\.md$/i, '') as AgentId
    const raw = readTextPrefix(full, MAX_REPORT_PARSE_BYTES)
    const fin = parseReviewReportSummary(raw)
    if (fin.round && fin.round > round) round = fin.round
    if (fin.parsed) sumBlocking += fin.blocking
    else if (fin.verdict === 'blocked') sumBlocking += 1
    collected.push(...extractStructuredFindings(raw, agent, workspacePath))
  }
  if (!round) {
    const m = path.basename(dir).match(/-r(\d+)$/i)
    round = m ? Number(m[1]) : 1
  }
  const blocking = collected.length > 0
    ? deduplicateFindings(collected).filter(f => f.severity === 'high' || f.severity === 'medium').length
    : sumBlocking
  return { round, blocking, fixedFiles, mtimeMs: newestMs }
}

export function evaluateConvergenceHalt(run: Run): CrConvergenceHalt | undefined {
  if (!run.allowDirectFixAndReReview) return undefined
  if (run.stopRequestedAt && run.stopReason !== 'convergence_halted') return undefined
  if (!Number.isSafeInteger(run.round) || run.round < 2) return undefined
  const allReady = run.launched.length > 0 && run.launched.every(x => x.stage === 'reportReady')
  if (!allReady) return undefined

  const currentBlocking = countBlockingFromFindingsOrReports(run)
  if (currentBlocking <= 0) return undefined

  let bucketDir: string
  try {
    bucketDir = path.dirname(assertReportDirInsideRoot(run.reportDir))
  } catch {
    return undefined
  }
  const targetPrevRound = run.round - 1
  let prevMetrics: { round: number; blocking: number; fixedFiles: Set<string>; mtimeMs: number } | null = null

  if (run.previousRunId) {
    const candidate = path.join(bucketDir, path.basename(run.previousRunId))
    if (candidate !== run.reportDir) {
      const m = readSiblingRoundMetrics(candidate, run.workspacePath)
      if (m && m.round === targetPrevRound) prevMetrics = m
    }
  }

  if (!prevMetrics) {
    let siblings: string[]
    try { siblings = fs.readdirSync(bucketDir) } catch { siblings = [] }
    for (const name of siblings) {
      if (!name || name.startsWith('.') || name === run.runId) continue
      const full = path.join(bucketDir, name)
      try {
        if (!fs.lstatSync(full).isDirectory()) continue
      } catch {
        continue
      }
      const m = readSiblingRoundMetrics(full, run.workspacePath)
      if (m && m.round === targetPrevRound && (!prevMetrics || m.mtimeMs > prevMetrics.mtimeMs)) {
        prevMetrics = m
      }
    }
  }

  if (!prevMetrics || prevMetrics.blocking <= 0) return undefined
  if (currentBlocking < prevMetrics.blocking) return undefined

  const deduped = Array.isArray(run.dedupedFindings) && run.dedupedFindings.length > 0
    ? run.dedupedFindings
    : recomputeRunDedupedFindings(run)
  const blockingFiles = new Set<string>()
  for (const f of deduped) {
    if ((f.severity === 'high' || f.severity === 'medium') && f.file) {
      const norm = normalizeWorkspaceRelativePath(f.file, run.workspacePath)
      if (norm) blockingFiles.add(norm)
    }
  }
  const oscillatingFiles = Array.from(blockingFiles).filter(f => prevMetrics!.fixedFiles.has(f))

  return {
    reason: oscillatingFiles.length > 0 ? 'oscillation' : 'non-converging',
    previousRound: prevMetrics.round,
    previousBlocking: prevMetrics.blocking,
    currentBlocking,
    ...(oscillatingFiles.length > 0 ? { files: oscillatingFiles.slice(0, 10) } : {})
  }
}

function itemNeedsSelfFix(item: AgentResult, _run: Run): boolean {
  const f = item.findings
  if (!f) return false
  // Only objective High/Medium blocking findings trigger automated fixes and follow-up rounds.
  // Low / Info items are strictly advisory and never trigger edit ping-pong.
  if (f.parsed) return f.blocking > 0
  return f.verdict === 'blocked'
}

export function shouldTriggerMultiAgentFixHandoff(run: Run): {
  fixQueue: AgentId[]
  reReviewers: AgentId[]
  originReviewers: AgentId[]
} | null {
  if (!run.allowDirectFixAndReReview) return null
  if (run.stopRequestedAt) return null
  if (!run.dispatchSettled || !run.reportsComplete || run.failed.length > 0) return null
  if (run.fixHandoff) return null
  if (run.round >= run.maxRounds) return null
  if (run.convergenceHalted || evaluateConvergenceHalt(run)) return null
  const originReviewers = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  if (originReviewers.length < 2) return null

  const fixQueue = run.launched
    .filter(item => itemNeedsSelfFix(item, run))
    .map(item => item.agent)
  if (fixQueue.length === 0) return null

  // Every peer who has at least one OTHER reviewer's fixes to verify participates in Round N+1 cross-review.
  const reReviewers = originReviewers.filter(a => fixQueue.some(f => f !== a))
  if (reReviewers.length === 0) return null
  return { fixQueue, reReviewers, originReviewers: [...originReviewers] }
}

async function dispatchFixHandoff(
  run: Run,
  step: CrFixStep,
  specPath: string,
  settings: LaunchSettings,
  invoke: Execute
): Promise<Partial<CrFixStep>> {
  const args = ['agent', 'launch', '--environment', 'local', '--worktree', run.workspaceId, '--agent', step.agent]
  if (step.agent !== 'devin' && settings.model) args.push('--model', settings.model)
  if (step.agent !== 'devin' && settings.effort) args.push('--effort', settings.effort)
  if (run.autoCloseCompletedSessions !== false) args.push('--surface', 'terminal')
  const promptTitle = `[CR Fix R${run.round}] ${run.project}${run.branch ? ' (' + run.branch + ')' : ''}`
  args.push('--prompt', `${promptTitle} — Read and execute the self-fix handoff spec file at ${specPath}`, '--json')
  const bin = resolveOrcaCliBin()

  type ProcessFailure = Error & { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string }
  let stdout = '', stderr = '', failure: ProcessFailure | undefined
  try { ({ stdout, stderr } = await invoke(bin, args, run.workspacePath)) }
  catch (err) { failure = err as ProcessFailure; stdout = failure?.stdout || ''; stderr = failure?.stderr || '' }

  const code = failure ? (typeof failure.code === 'number' ? failure.code : undefined) : 0
  const evidence = path.join(run.reportDir, 'receipt-fix-' + step.agent + '.json')
  try {
    fs.writeFileSync(evidence, JSON.stringify({ bin, args, cwd: run.workspacePath, stdout, stderr, exitCode: code, error: failure?.message }), { flag: 'wx', mode: 0o600 })
  } catch { /* ignore if receipt already exists */ }

  if (failure) {
    return { phase: 'failed', completedAt: Date.now(), error: (stderr || failure.message).slice(0, 600) }
  }

  const receipt = parseLaunchReceipt(stdout || stderr)
  if (receipt.status === 'accepted') {
    return {
      ...(receipt.launchRef ? { launchRef: receipt.launchRef } : {}),
      ...(receipt.launchSurface ? { launchSurface: receipt.launchSurface } : {}),
      ...(receipt.dispatchId ? { dispatchId: receipt.dispatchId } : {}),
      ...(receipt.operationId ? { operationId: receipt.operationId } : {})
    }
  }
  return {
    phase: 'failed',
    completedAt: Date.now(),
    ...(receipt.launchRef ? { launchRef: receipt.launchRef } : {}),
    ...(receipt.launchSurface ? { launchSurface: receipt.launchSurface } : {}),
    ...(receipt.dispatchId ? { dispatchId: receipt.dispatchId } : {}),
    ...(receipt.operationId ? { operationId: receipt.operationId } : {}),
    error: receipt.error || 'Fix handoff delivery was not confirmed'
  }
}

async function launchQueuedFixStep(
  current: Run,
  stepIdx: number,
  config: CrConfig,
  catalog: CrCatalog,
  uiLocale: SupportedUiLocale,
  invoke: Execute,
  notify?: (run: Run) => void
): Promise<Run> {
  const fix = current.fixHandoff!
  const queue = fix.queue!
  const step = queue[stepIdx]
  const priorFixReports = queue
    .slice(0, stepIdx)
    .filter(s => s.phase === 'fixed')
    .map(s => ({ agent: s.agent, reportPath: s.reportPath }))
  const specPath = path.join(current.reportDir, `spec-fix-${step.agent}.md`)
  const specMarkdown = buildFixHandoffSpecMarkdown(step.agent, current, fix.reReviewers, step.reportPath, uiLocale, priorFixReports)
  // Overwrite deliberately: the step claim above guarantees a single owner, and a spec
  // file orphaned by a crashed previous attempt must not deadlock the queue again.
  fs.writeFileSync(specPath, specMarkdown, { mode: 0o600 })

  // Capture a non-invasive git tree snapshot before this fixer edits files so we can save fix-<agent>.patch afterwards.
  recordPreFixTreeSnapshot(current, step.agent)

  const preSaved = mutateRunMeta(current.reportDir, (disk) => {
    if (!disk.fixHandoff) {
      disk.fixHandoff = structuredClone(fix)
      if (current.originReviewers) disk.originReviewers = [...current.originReviewers]
    }
    const diskFix = disk.fixHandoff
    const diskStep = diskFix.queue?.[stepIdx]
    if (diskStep) {
      diskStep.phase = 'fixing'
      diskStep.startedAt = diskStep.startedAt ?? Date.now()
    }
    diskFix.fixer = step.agent
    diskFix.reportPath = step.reportPath
    delete diskFix.launchRef
    delete diskFix.dispatchId
    delete diskFix.operationId
    delete diskFix.liveState
    delete diskFix.liveUpdatedAt
    delete disk.completedAt
    return true
  })
  notify?.(structuredClone(preSaved))

  const settings = launchSettings(step.agent, config, catalog)
  const patch = await dispatchFixHandoff(preSaved, step, specPath, settings, invoke)
  const reloaded = mutateRunMeta(current.reportDir, (disk) => {
    if (!disk.fixHandoff || disk.fixHandoff.phase === 'stopped') return false
    const reloadedStep = disk.fixHandoff.queue?.[stepIdx]
    if (reloadedStep && reloadedStep.phase !== 'stopped') {
      Object.assign(reloadedStep, patch)
      if (patch.phase === 'fixed') {
        capturePostFixPatch(disk, reloadedStep)
      }
    }
    if (patch.launchRef) disk.fixHandoff.launchRef = patch.launchRef
    if (patch.dispatchId) disk.fixHandoff.dispatchId = patch.dispatchId
    if (patch.operationId) disk.fixHandoff.operationId = patch.operationId
    if (patch.filesChanged !== undefined) disk.fixHandoff.filesChanged = patch.filesChanged
    if (patch.testsPassed !== undefined) disk.fixHandoff.testsPassed = patch.testsPassed
    if (patch.phase === 'failed' || patch.phase === 'stopped') {
      disk.fixHandoff.phase = patch.phase
      disk.fixHandoff.completedAt = patch.completedAt ?? Date.now()
      disk.fixHandoff.error = patch.error
      disk.completedAt = disk.fixHandoff.completedAt
    } else if (patch.phase === 'fixed') {
      const hasMoreQueued = Boolean(disk.fixHandoff.queue?.some(s => s.phase === 'queued'))
      if (!hasMoreQueued) {
        disk.fixHandoff.phase = 'fixApplied'
        disk.fixHandoff.completedAt = patch.completedAt ?? Date.now()
      }
    }
    const history = collectCycleFixHistory(disk)
    if (history.length > 0) disk.fixHistory = history
    return true
  })
  notify?.(structuredClone(reloaded))
  return reloaded
}

const RUN_CLAIM_STALE_MS = 10 * 60 * 1000

// Acquires an exclusive claim file for a fix-loop transition. If a previous claim
// exists but its owner crashed before persisting the corresponding run state, it is
// only preempted once it is expired, unparseable, or written by a dead process —
// a live, unexpired claim always wins so two concurrent ticks can never double-dispatch.
function tryAcquireRunClaim(claimPath: string, payload: Record<string, unknown>, staleMs = RUN_CLAIM_STALE_MS): boolean {
  const body = () => {
    const now = Date.now()
    return JSON.stringify({ ...payload, pid: process.pid, at: now, expiresAt: now + staleMs })
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(claimPath, body(), { flag: 'wx', mode: 0o600 })
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    if (attempt > 0) return false
    let preempt = false
    try {
      const prev = JSON.parse(fs.readFileSync(claimPath, 'utf8')) as { pid?: unknown; at?: unknown; expiresAt?: unknown }
      const now = Date.now()
      if (typeof prev.expiresAt === 'number') {
        preempt = now > prev.expiresAt
      } else {
        preempt = now - (typeof prev.at === 'number' ? prev.at : 0) > staleMs
      }
      if (!preempt && typeof prev.pid === 'number' && prev.pid !== process.pid) {
        try {
          process.kill(prev.pid, 0)
        } catch (killErr) {
          preempt = (killErr as NodeJS.ErrnoException).code === 'ESRCH'
        }
      }
    } catch {
      preempt = true
    }
    if (!preempt) return false
    try { fs.unlinkSync(claimPath) } catch { return false }
  }
  return false
}

export async function advanceAutoFixLoop(options: {
  run: Run | null
  workspace: FocusedWorkspaceInfo
  config: CrConfig
  catalog: CrCatalog
  uiLocale?: SupportedUiLocale
  execute?: Execute
  notify?: (run: Run) => void
  onSettled?: (run: Run) => void
  now?: Date
  uuid?: () => string
}): Promise<Run | null> {
  const { run, workspace, config, catalog } = options
  if (!run || !run.allowDirectFixAndReReview || run.clientRequestId.startsWith('external-')) return run
  const uiLocale: SupportedUiLocale = options.uiLocale ?? 'en'
  const invoke = options.execute ?? execute
  const current = (await finalizeRunLifecycle({ run, uiLocale, execute: invoke, notify: options.notify })) ?? getRunStatus(run.clientRequestId)
  if (!current || current.stopRequestedAt) return current
  // In orchestrated mode, the single-author coordinator session drives minimal High/Medium fixes and regression-only peer verification.
  if (current.dispatchMode === 'orchestrated') return current

  const halt = evaluateConvergenceHalt(current)
  if (halt) {
    const halted = mutateRunMeta(current.reportDir, (disk) => applyMechanicalConvergenceHalt(disk, disk.reportDir, halt))
    options.notify?.(structuredClone(halted))
    return halted
  }

  // Transition 1: Multi-agent audit settled -> build per-reviewer self-fix queue & launch step 0
  const plan = shouldTriggerMultiAgentFixHandoff(current)
  if (plan) {
    const claimPath = path.join(current.reportDir, '.fix-handoff.claim')
    if (!tryAcquireRunClaim(claimPath, { fixQueue: plan.fixQueue })) return current

    const nowMs = Date.now()
    const queue: CrFixStep[] = plan.fixQueue.map((agent, idx) => ({
      agent,
      phase: idx === 0 ? 'fixing' : 'queued',
      reportPath: path.join(current.reportDir, `fix-summary-${agent}.md`),
      ...(idx === 0 ? { startedAt: nowMs } : {})
    }))
    current.originReviewers = plan.originReviewers
    current.fixHandoff = {
      mode: 'multiAgentCrossReview',
      fixer: queue[0].agent,
      queue,
      reReviewers: plan.reReviewers,
      phase: 'fixing',
      startedAt: nowMs,
      reportPath: queue[0].reportPath
    }
    return launchQueuedFixStep(current, 0, config, catalog, uiLocale, invoke, options.notify)
  }

  // Transition 2: Current fixer finished 'fixed' and more reviewers remain queued -> launch next self-fixer sequentially
  if (current.fixHandoff && current.fixHandoff.phase === 'fixing' && Array.isArray(current.fixHandoff.queue) && !current.stopRequestedAt) {
    const activeExists = current.fixHandoff.queue.some(s => s.phase === 'fixing')
    const nextIdx = current.fixHandoff.queue.findIndex(s => s.phase === 'queued')
    if (!activeExists && nextIdx >= 0) {
      const stepClaim = path.join(current.reportDir, `.fix-handoff-step-${nextIdx}.claim`)
      if (!tryAcquireRunClaim(stepClaim, { fixer: current.fixHandoff.queue[nextIdx].agent, step: nextIdx })) return current
      return launchQueuedFixStep(current, nextIdx, config, catalog, uiLocale, invoke, options.notify)
    }
  }

  // Transition 3: All queued self-fixers finished -> automatically launch Round R+1 peer cross-review!
  if (current.fixHandoff && current.fixHandoff.phase === 'fixApplied' && !current.stopRequestedAt) {
    const claimPath = path.join(current.reportDir, '.rereview.claim')
    if (!tryAcquireRunClaim(claimPath, { nextRound: current.round + 1 })) {
      if (current.fixHandoff.nextClientRequestId) {
        return getRunStatus(current.fixHandoff.nextClientRequestId) ?? current
      }
      return current
    }

    const originReviewers = current.originReviewers && current.originReviewers.length > 0 ? current.originReviewers : current.expected
    const fixedSteps = Array.isArray(current.fixHandoff.queue)
      ? current.fixHandoff.queue.filter(s => s.phase === 'fixed')
      : []
    const fixedByAgents: AgentId[] = fixedSteps.length > 0
      ? fixedSteps.map(s => s.agent)
      : [current.fixHandoff.fixer]
    const reReviewers = originReviewers.filter(a => fixedByAgents.some(f => f !== a))
    if (reReviewers.length === 0) return current

    const fixReportsByAgent: Partial<Record<AgentId, string>> = {}
    for (const step of fixedSteps) fixReportsByAgent[step.agent] = step.reportPath
    if (fixedSteps.length === 0) fixReportsByAgent[current.fixHandoff.fixer] = current.fixHandoff.reportPath

    const previousReportsByAgent: Partial<Record<AgentId, string>> = {}
    for (const item of current.launched) previousReportsByAgent[item.agent] = item.reportPath

    const nextClientRequestId = 'rereview-' + digest(`${current.runId}:r${current.round + 1}`).slice(0, 24)
    const nextRun = runMultiAgentReview({
      workspace,
      dispatchMode: 'direct',
      config: {
        ...config,
        reviewPolicy: {
          maxRounds: current.maxRounds,
          allowPassAtMaxRoundsWithoutMediumOrHigh: current.allowPassAtMaxRoundsWithoutMediumOrHigh,
          allowDirectFixAndReReview: true,
          autoCloseCompletedSessions: current.autoCloseCompletedSessions ?? config.reviewPolicy.autoCloseCompletedSessions
        }
      },
      catalog,
      clientRequestId: nextClientRequestId,
      uiLocale,
      focus: current.focus,
      scope: current.reviewScope,
      selection: { reviewers: reReviewers },
      handoffContext: {
        fixedBy: fixedByAgents[0],
        fixedByAgents,
        previousRunId: current.runId,
        previousReports: current.launched.map(x => x.reportPath),
        previousReportsByAgent,
        fixReportPath: current.fixHandoff.reportPath,
        fixReportsByAgent,
        originReviewers: [...originReviewers],
        nextRound: current.round + 1,
        ...(current.resolvedScopeSummary ? { baselineScopeSummary: current.resolvedScopeSummary } : {})
      },
      ...(options.execute ? { execute: options.execute } : {}),
      notify: options.notify,
      onSettled: options.onSettled,
      now: options.now,
      uuid: options.uuid
    })
    mutateRunMeta(current.reportDir, (disk) => {
      if (!disk.fixHandoff) return false
      disk.fixHandoff.phase = 'reReviewTriggered'
      disk.fixHandoff.reReviewers = reReviewers
      disk.fixHandoff.nextRunId = nextRun.runId
      disk.fixHandoff.nextClientRequestId = nextRun.clientRequestId
      disk.completedAt = disk.fixHandoff.completedAt ?? Date.now()
      const finalDocs = writeRunSummaryArtifacts(disk, uiLocale)
      disk.summaryDocPath = finalDocs.summaryDocPath
      disk.historyDocPath = finalDocs.historyDocPath
      disk.summaryUpdatedAt = Math.max(finalDocs.updatedAt, latestEvidenceTimestamp(disk))
      return true
    })
    options.notify?.(structuredClone(nextRun))
    return nextRun
  }

  return current
}

type TerminalListEntry = {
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

type WorktreePsAgent = {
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

type FocusedConversationDetection = {
  found: boolean
  surface?: 'chat' | 'terminal'
  handle?: string
  agent?: AgentId
  hasNativeChat: boolean
  hasBusyTerminal?: boolean
}

const SUBWORKER_CR_TITLE_RE = /^\[CR(?:\s+(?:R\d+|Fix))?\]/i

// 双向归一化工作区标识（兼容裸 worktreeId、id: 前缀与 identity: 地址）。
function matchesWorkspaceIdentity(candidateId: string | undefined, targetWorkspaceId: string): boolean {
  if (!candidateId || !targetWorkspaceId) return false
  const a = candidateId.trim()
  const b = targetWorkspaceId.trim()
  if (!a || !b) return false
  if (a === b || toWorktreeSelector(a) === toWorktreeSelector(b)) return true
  return a.replace(/^id:/, '') === b.replace(/^id:/, '')
}

export function sameLocalWorkspacePath(candidatePath: string | undefined, targetPath: string | undefined): boolean {
  if (!candidatePath || !targetPath || !path.isAbsolute(candidatePath) || !path.isAbsolute(targetPath)) return false
  const normalize = (p: string) => {
    try {
      return fs.realpathSync(p)
    } catch {
      return path.resolve(p)
    }
  }
  return normalize(candidatePath) === normalize(targetPath)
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

async function detectFocusedConversation(run: Run, invoke: Execute, signal?: AbortSignal): Promise<FocusedConversationDetection> {
  const cli = resolveOrcaCliBin()
  const selector = toWorktreeSelector(run.workspaceId)
  let terminals: TerminalListEntry[] = []
  let activeHandle: string | undefined
  let agents: ListedOrcaAgent[] = []

  const loadTerminals = async () => {
    try {
      const { stdout } = await invoke(
        cli,
        ['terminal', 'list', '--worktree', selector, '--include-visual-layouts', '--environment', 'local', '--json'],
        run.workspacePath,
        signal
      )
      const parsed = JSON.parse(stdout) as {
        ok?: boolean
        result?: {
          terminals?: TerminalListEntry[]
          visualLayouts?: Array<{ worktreeId?: string; root?: unknown }>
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
        }
        if (Array.isArray(parsed.result.visualLayouts)) {
          const layout =
            parsed.result.visualLayouts.find(v => matchesWorkspaceIdentity(v.worktreeId, run.workspaceId)) ||
            (parsed.result.visualLayouts.length === 1 && !parsed.result.visualLayouts[0]?.worktreeId
              ? parsed.result.visualLayouts[0]
              : undefined)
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
        run.workspacePath,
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
  let hasBusyTerminal = false

  // M6: Only allow terminal prompt injection (`terminal send --enter`) when the terminal agent's
  // observed state is explicitly 'done' or 'idle'. Reject 'working', 'waiting', 'permission',
  // 'running', or missing/unknown states to avoid corrupting active prompts or auto-approving TUI prompts.
  const isTerminalAgentReusableState = (state: unknown): boolean => {
    if (typeof state !== 'string') return false
    const normalized = state.trim().toLowerCase()
    return normalized === 'done' || normalized === 'idle'
  }

  const matchAgentForTerminal = (term: TerminalListEntry): { agent?: AgentId; busy?: boolean } => {
    // Only terminals corroborated by `orca agent list` may be treated as agent sessions.
    // A plain shell whose title merely contains an agent token (`~/pi`, `cursor`, …)
    // must NEVER receive a coordinator prompt — title heuristics only disambiguate the
    // agent id on terminals already proven to belong to an agent.
    const direct = terminalAgents.find(a =>
      a.terminalHandle === term.handle ||
      a.handle === term.handle ||
      (term.ptyId && typeof a.paneKey === 'string' && a.paneKey.includes(term.ptyId))
    )
    if (!direct) return {}
    if (!isTerminalAgentReusableState(direct.state)) {
      return { busy: true }
    }
    return { agent: inferKnownAgentId(direct.agent) || inferKnownAgentId(direct.title) || 'codex' }
  }

  // Priority 1: An actively focused terminal pane proven to be running an idle/done agent.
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

  // 宿主未提供原生聊天焦点。只复用可确认的唯一顶层聊天。
  if (hasNativeChat) {
    const psBySessionId = new Map<string, WorktreePsAgent>()
    try {
      const { stdout } = await invoke(
        cli,
        ['worktree', 'ps', '--limit', '1000', '--environment', 'local', '--json'],
        run.workspacePath,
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
            matchesWorkspaceIdentity(w.worktreeId, run.workspaceId) ||
            matchesWorkspaceIdentity(w.address?.worktree, run.workspaceId)
          ) ||
          parsed.result.worktrees.find(w =>
            (!w.hostId || w.hostId === 'local') &&
            sameLocalWorkspacePath(w.path, run.workspacePath) &&
            (run.workspaceId.startsWith('identity:') || !w.worktreeId)
          )
        if (wsRow && Array.isArray(wsRow.agents)) {
          for (const entry of wsRow.agents) {
            if (typeof entry.orcaSessionId === 'string' && entry.orcaSessionId.trim()) {
              psBySessionId.set(entry.orcaSessionId.trim(), entry)
            }
          }
        }
      }
    } catch {
      // 缺少层级信息时由独立会话调度。
    }

    if (signal?.aborted) return { found: false, hasNativeChat }

    // 排除子代理、宿主托管协调会话以及历史遗留的 CR 评审对话，避免将新任务注入旧 CR 会话或因其阻碍唯一活跃对话复用。
    const candidates = chatAgents.filter(chat => {
      const ps = psBySessionId.get(chat.orcaSessionId!.trim())
      if (!ps || ps.activity?.listed !== true || ps.parentPaneKey || ps.activity.childOf || ps.structuredHostOwned === true) return false
      if (ps.prompt && /coordinator-spec\.md|spec-(?:fix-)?[a-z0-9-]+\.md/i.test(ps.prompt)) return false
      return ![chat.title, ps.taskTitle, ps.conversationName, ps.activity?.title].some(
        title => title && (SUBWORKER_CR_TITLE_RE.test(title) || CR_SESSION_TITLE_RE.test(title))
      )
    })
    const complete = chatAgents.every(chat => typeof psBySessionId.get(chat.orcaSessionId!.trim())?.activity?.listed === 'boolean')
    if (complete && candidates.length === 1) {
      const chosen = candidates[0]
      return {
        found: true,
        surface: 'chat',
        handle: 'orca_session_id:' + chosen.orcaSessionId!.trim(),
        agent: inferKnownAgentId(chosen.agent),
        hasNativeChat: true
      }
    }
  }

  // Priority 3: If no native chat is open and there is a single unambiguous idle/done terminal agent, reuse it.
  // The candidate handle must still be corroborated — the agent's own term_ handle must be
  // present in the live terminal list, or its paneKey must match a live terminal's ptyId —
  // AND its observed state must be explicitly 'done' or 'idle' (M6).
  if (!hasNativeChat && terminals.length > 0 && terminalAgents.length === 1) {
    const ta = terminalAgents[0]
    const handle = [ta.terminalHandle, ta.handle].find(h =>
      typeof h === 'string' && /^term_[a-zA-Z0-9._-]+$/.test(h) && terminals.some(t => t.handle === h)
    ) || (
      typeof ta.paneKey === 'string' && ta.paneKey
        ? terminals.find(t => t.ptyId && ta.paneKey!.includes(t.ptyId))?.handle
        : undefined
    )
    if (handle) {
      if (isTerminalAgentReusableState(ta.state)) {
        return {
          found: true,
          surface: 'terminal',
          handle,
          agent: inferKnownAgentId(ta.agent) || inferKnownAgentId(ta.title) || 'codex',
          hasNativeChat
        }
      }
      hasBusyTerminal = true
    }
  }

  return { found: false, hasNativeChat, ...(hasBusyTerminal ? { hasBusyTerminal: true } : {}) }
}

type ChatSendResult = {
  state: 'accepted' | 'refused' | 'unknown'
  requestId?: string
  delivery?: string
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
  scope = '',
  handoffContext?: CrossReviewHandoffContext,
  signal?: AbortSignal,
  prevSpecOpts?: { previousReports?: string[]; previousRunId?: string; sameScopeConfirmed?: boolean }
): Promise<{ handled: boolean }> {
  const bin = resolveOrcaCliBin()
  const focused = await detectFocusedConversation(run, invoke, signal)
  if (signal?.aborted || readStopRequested(run.reportDir)) {
    for (const item of run.launched) item.status = 'cancelled'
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
  const initialCoordCtx = focused.found
    ? { reusedExisting: true, agent: focused.agent }
    : { reusedExisting: false, agent: run.launched[0].agent }
  fs.writeFileSync(coordSpecPath, buildCoordinatorSpecMarkdown(run, config, catalog, uiLocale, initialCoordCtx), { flag: 'wx', mode: 0o600 })

  // Under Single-Author Coordinator Fix, every orchestrated background reviewer worker (even a 1-reviewer lineup)
  // stays strictly read-only across all rounds so only the coordinator / original conversation edits code.
  let rewroteSingleSpecReadOnly = false
  const singleOriginItem = run.launched.length === 1 ? run.launched[0] : undefined
  if (singleOriginItem && isSingleAuthorCoordinatorFix(run, initialCoordCtx) && scope) {
    atomicWriteFile(
      path.join(run.reportDir, 'spec-' + singleOriginItem.agent + '.md'),
      buildReviewSpecMarkdown(singleOriginItem.agent, run, scope, singleOriginItem.reportPath, uiLocale, handoffContext, {
        ...prevSpecOpts,
        readOnlyOverride: true
      })
    )
    rewroteSingleSpecReadOnly = true
  }
  const restoreSingleSpecIfNeeded = () => {
    if (!rewroteSingleSpecReadOnly || !singleOriginItem || !scope) return
    atomicWriteFile(
      path.join(run.reportDir, 'spec-' + singleOriginItem.agent + '.md'),
      buildReviewSpecMarkdown(singleOriginItem.agent, run, scope, singleOriginItem.reportPath, uiLocale, handoffContext, prevSpecOpts)
    )
    rewroteSingleSpecReadOnly = false
  }

  const roundTag = run.round > 1 ? ` R${run.round}` : ''
  const promptTitle = `[CR${roundTag}] ${run.project}${run.branch ? ' (' + run.branch + ')' : ''}`
  const coordPrompt = `${promptTitle} — Read and execute the ReviewDock orchestration coordinator brief at ${coordSpecPath}`

  type ProcessFailure = Error & { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string }

  // Strategy 1a: Reuse the user's open, active native Chat via `orca agent send` (zero extra tabs!).
  if (focused.found && focused.surface === 'chat' && focused.handle) {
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
      for (const item of run.launched) {
        item.effective = launchSettings(item.agent, config, catalog)
        item.status = queued ? 'pending' : accepted ? 'accepted' : 'unknown'
        item.stage = queued ? 'queued' : accepted ? 'promptDelivered' : 'submitting'
        if (!accepted) item.error = 'Coordinator delivery is unconfirmed. Inspect the original request.'
        item.recovery = evidence
      }
      return { handled: true }
    }
    // 只有明确拒绝才允许改用其他调度方式。
    if (modeOption === 'auto' && run.launched.length === 1) {
      restoreSingleSpecIfNeeded()
      return { handled: false }
    }
  }

  // Strategy 1b: Reuse the user's currently focused running agent terminal (zero extra tabs!).
  if (focused.found && focused.surface === 'terminal' && focused.handle) {
    if (signal?.aborted || readStopRequested(run.reportDir)) {
      for (const item of run.launched) item.status = 'cancelled'
      return { handled: true }
    }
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
      for (const item of run.launched) {
        item.effective = launchSettings(item.agent, config, catalog)
        item.status = queued ? 'pending' : accepted ? 'accepted' : 'unknown'
        item.stage = queued ? 'queued' : accepted ? 'promptDelivered' : 'submitting'
        if (!accepted) item.error = 'Coordinator terminal delivery is unconfirmed. Inspect the original terminal.'
        item.recovery = evidence
      }
      return { handled: true }
    }
    // 只有终端明确拒绝（如面板已关闭）才允许回退到新建会话或直接派发。
    if (modeOption === 'auto' && run.launched.length === 1) {
      restoreSingleSpecIfNeeded()
      return { handled: false }
    }
  }

  if (signal?.aborted || readStopRequested(run.reportDir)) {
    for (const item of run.launched) item.status = 'cancelled'
    return { handled: true }
  }
  // Strategy 2: Fallback to launching ONE Orca coordinator session (honoring user's Chat/CLI setting) that fans out all reviewers via Orca Orchestration.
  const coordinatorAgent: AgentId = run.launched[0].agent
  if (focused.found) {
    atomicWriteFile(coordSpecPath, buildCoordinatorSpecMarkdown(run, config, catalog, uiLocale, { reusedExisting: false, agent: coordinatorAgent }))
  }
  const coordSettings = launchSettings(coordinatorAgent, config, catalog)
  const launchArgs = ['agent', 'launch', '--environment', 'local', '--worktree', run.workspaceId, '--agent', coordinatorAgent]
  if (coordinatorAgent !== 'devin' && coordSettings.model) launchArgs.push('--model', coordSettings.model)
  if (coordinatorAgent !== 'devin' && coordSettings.effort) launchArgs.push('--effort', coordSettings.effort)
  launchArgs.push('--prompt', coordPrompt, '--json')

  let stdout = '', stderr = '', failure: ProcessFailure | undefined
  try { ({ stdout, stderr } = await invoke(bin, launchArgs, run.workspacePath)) }
  catch (err) { failure = err as ProcessFailure; stdout = failure?.stdout || ''; stderr = failure?.stderr || '' }

  const evidenceName = fs.existsSync(path.join(run.reportDir, 'receipt-coordinator.json'))
    ? 'receipt-coordinator-fallback.json'
    : 'receipt-coordinator.json'
  const evidence = path.join(run.reportDir, evidenceName)
  try {
    fs.writeFileSync(evidence, JSON.stringify({ strategy: 'launched-session', bin, args: launchArgs, cwd: run.workspacePath, stdout, stderr, error: failure?.message }), { flag: 'wx', mode: 0o600 })
  } catch { /* ignore */ }

  const receipt = parseLaunchReceipt(stdout || stderr)
  const nowMs = Date.now()
  run.dispatchMode = 'orchestrated'
  run.coordinator = {
    strategy: 'launched-session',
    reusedExisting: false,
    agent: coordinatorAgent,
    ...(receipt.launchRef ? { handle: receipt.launchRef } : {}),
    ...(receipt.launchSurface === 'chat' || receipt.launchSurface === 'terminal' ? { launchSurface: receipt.launchSurface } : {}),
    specPath: coordSpecPath,
    ...(receipt.status === 'accepted' ? { deliveredAt: nowMs } : {}),
    ...(focused.hasNativeChat ? { note: 'native-chat-fallback' } : {})
  }

  if (failure) {
    const timedOut = failure.killed || failure.signal || failure.code === 'ETIMEDOUT' || failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    const knownFailure = failure.code === 'ENOENT' ||
      (!timedOut && /"code"\s*:\s*"(invalid_params|invalid_argument|incompatible_runtime|permission_denied)"/.test(stdout + stderr) && !receipt.operationId && !receipt.launchRef)
    const errText = (stderr || failure.message).slice(0, 1000)
    for (const item of run.launched) {
      item.effective = launchSettings(item.agent, config, catalog)
      item.status = knownFailure ? 'failed' : 'unknown'
      item.stage = receipt.stage || 'submitting'
      item.error = errText
      item.recovery = receipt.recovery || evidence
      if (receipt.operationId) item.operationId = receipt.operationId
    }
    return { handled: true }
  }

  for (const item of run.launched) {
    item.effective = launchSettings(item.agent, config, catalog)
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
  invoke: Execute
) {
  const spec = path.join(run.reportDir, 'spec-' + item.agent + '.md')
  const originLineup = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  const isSingleDirectFix = Boolean(run.allowDirectFixAndReReview && originLineup.length === 1 && !run.fixedBy)
  const args = ['agent', 'launch', '--environment', 'local', '--worktree', run.workspaceId, '--agent', item.agent]
  if (item.agent !== 'devin' && settings.model) args.push('--model', settings.model)
  if (item.agent !== 'devin' && settings.effort) args.push('--effort', settings.effort)
  if (run.autoCloseCompletedSessions !== false) args.push('--surface', 'terminal')
  const roundTag = run.round > 1 ? ` R${run.round}` : ''
  const promptTitle = `[CR${roundTag}] ${run.project}${run.branch ? ' (' + run.branch + ')' : ''}`
  const promptBody = isSingleDirectFix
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
  const evidence = path.join(run.reportDir, 'receipt-' + item.agent + '.json')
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
  return { ...receipt, exitCode: 0 }
}

export function runMultiAgentReview(options: StartOptions): Run {
  const { workspace: w, clientRequestId, signal, handoffContext } = options
  const uiLocale: SupportedUiLocale = options.uiLocale ?? 'en'
  const config = structuredClone(options.config)
  const existing = getRunStatus(clientRequestId)
  if (existing) return existing
  const valid = validateProjectReviewPath(w.path)
  if (!valid.ok || w.hostId !== 'local') throw Error('Project validation failed: ' + (valid.ok ? 'unsupported host' : valid.reason))
  const expected = options.selection?.reviewers ?? config.reviewers
  const authorizedSubstitutes = options.selection?.authorizedSubstitutes ?? []
  if (!Array.isArray(expected)) throw Error('Invalid reviewer lineup')
  if (expected.length === 0) throw Error('Select at least 1 reviewer before starting a review')
  if (expected.some(id => !DEFAULT_AGENT_ORDER.includes(id)) ||
      new Set(expected).size !== expected.length) throw Error('Invalid reviewer lineup')
  const replacements = new Map<AgentId, AgentId>()
  for (const sub of authorizedSubstitutes) {
    if (!expected.includes(sub.expected) || !DEFAULT_AGENT_ORDER.includes(sub.actual) || typeof sub.authorization !== 'string' ||
        !sub.authorization.trim() || sub.actual === sub.expected || replacements.has(sub.expected)) throw Error('Substitutes require explicit agents and user authorization')
    replacements.set(sub.expected, sub.actual)
  }
  const selected = expected.map(agent => replacements.get(agent) ?? agent)
  if (new Set(selected).size !== selected.length) throw Error('Substitutes cannot duplicate another selected reviewer')
  const name = segment(w.project)
  const hash = workspaceKey(w).slice(0, 16)
  const projectKey = sanitizeProjectKey(w.project, hash)
  const scopeMode: ReviewScopeMode = isReviewScopeMode(options.scope)
    ? options.scope
    : isReviewScopeMode(config.reviewPolicy.reviewScope)
      ? config.reviewPolicy.reviewScope
      : DEFAULT_REVIEW_SCOPE
  const resolvedScope =
    options.resolvedScope ??
    resolveGitScope(valid.resolved, handoffContext ? 'uncommitted' : scopeMode, w.workspaceId)
  if (!handoffContext && scopeMode === 'last-commit' && resolvedScope.preview.effectiveMode === 'empty') {
    throw Error('There is no commit to review.')
  }
  const scope = resolvedScope.promptText
  const nowDate = options.now || new Date()
  const nowMs = nowDate.getTime()
  const previousRun = latestWorkspaceRun(w, config.reviewPolicy.maxRounds)
  const maxRounds = Math.max(1, config.reviewPolicy.maxRounds)
  const round = handoffContext?.nextRound !== undefined
    ? Math.min(maxRounds, Math.max(1, Math.trunc(handoffContext.nextRound)))
    : resolveNextRound(previousRun, w, nowMs, options.resetRound, {
        scopeToken: resolvedScope.preview.scopeToken,
        reviewScope: scopeMode,
        maxRounds
      })
  const sameScopePrevReports =
    !handoffContext &&
    round >= 2 &&
    previousRun &&
    previousRun.reportsComplete &&
    previousRun.failed.length === 0 &&
    !previousRun.stopRequestedAt &&
    (!previousRun.reviewScope || previousRun.reviewScope === scopeMode) &&
    (!previousRun.scopeToken || previousRun.scopeToken === resolvedScope.preview.scopeToken)
      ? previousRun.launched.filter(x => x.stage === 'reportReady').map(x => x.reportPath)
      : []
  const prevSpecOpts = sameScopePrevReports.length > 0
    ? {
        sameScopeConfirmed: true,
        previousReports: sameScopePrevReports,
        previousRunId: previousRun!.runId
      }
    : undefined
  const root = rootDir(true)
  const index = safeDir(root, '.requests', true)
  const pointers = safeDir(root, '.workspaces', true)
  const bucket = safeDir(root, projectKey, true)
  const stamp = nowDate.toISOString().replace(/[-:.]/g, '')
  let runId: string, dir: string
  for (;;) {
    runId = stamp + '-' + segment((options.uuid || randomUUID)())
    dir = path.join(bucket, runId)
    try { fs.mkdirSync(dir, { recursive: false, mode: 0o700 }); break }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
  }
  safeDir(bucket, runId, false)
  const launched: AgentResult[] = selected.map(agent => ({
    agent,
    requested: { ...config.agents[agent] },
    effective: {},
    stage: 'queued',
    status: 'pending',
    startedAt: nowMs,
    reportPath: path.join(dir, agent + '-review.md')
  }))
  const originReviewers = handoffContext?.originReviewers ? [...handoffContext.originReviewers] : [...selected]
  const resolvedScopeSummary = handoffContext
    ? (handoffContext.baselineScopeSummary
        ? `${handoffContext.baselineScopeSummary} → Peer fixes in the working tree`
        : 'Peer fixes in the working tree')
    : resolvedScope.preview.summary
  const run: Run = { runId, revision: 1, clientRequestId, round, startedAt: nowMs, reportDir: dir, project: name, workspaceId: w.workspaceId,
    workspacePath: valid.resolved, dispatchSettled: false, ownerPid: process.pid, hostId: w.hostId, kind: w.kind, branch: w.branch, focus: options.focus?.trim() || '',
    ...config.reviewPolicy, reviewScope: scopeMode, scopeToken: resolvedScope.preview.scopeToken, resolvedScopeSummary, originReviewers,
    ...(handoffContext ? {
      fixedBy: handoffContext.fixedBy,
      fixedByAgents: handoffContext.fixedByAgents ?? [handoffContext.fixedBy],
      previousRunId: handoffContext.previousRunId
    } : prevSpecOpts?.previousRunId ? {
      previousRunId: prevSpecOpts.previousRunId
    } : {}),
    selectionSource: replacements.size ? 'authorizedSubstitute' : options.selection?.reviewers ? 'explicit' : 'configured', authorizedSubstitutes, expected: [...expected], actual: [], failed: [], reportsComplete: false, launched }
  if (handoffContext || prevSpecOpts?.previousRunId) {
    const inheritedHistory = collectCycleFixHistory(run, previousRun ? [previousRun] : [])
    if (inheritedHistory.length > 0) run.fixHistory = inheritedHistory
  }
  summarize(run)
  const meta = path.join(dir, 'run-meta.json')
  const writeNew = (file: string, data: string) => fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 })
  for (const item of launched) writeNew(path.join(dir, 'spec-' + item.agent + '.md'), buildReviewSpecMarkdown(item.agent, run, scope, item.reportPath, uiLocale, handoffContext, prevSpecOpts))
  // M7 + M8: Capture start baseline tree whenever allowDirectFixAndReReview is enabled (including single-reviewer direct dispatch).
  if (run.allowDirectFixAndReReview) {
    try {
      const tmpIdx = path.join(dir, `.git-idx-base-${randomUUID()}`)
      const baseTree = captureGitWorktreeTree(run.workspacePath, tmpIdx)
      if (baseTree) {
        atomicWriteFile(path.join(dir, '.fix-tree-start.txt'), baseTree + '\n')
        atomicWriteFile(path.join(dir, '.fix-tree-cursor.txt'), baseTree + '\n')
      }
    } catch { /* non-git */ }
  }
  writeNew(meta, JSON.stringify(run, null, 2))
  const locator = path.join(dir, 'request.json')
  writeNew(locator, JSON.stringify({ projectKey, runId, clientRequestId }))
  try { fs.linkSync(locator, path.join(index, requestKey(clientRequestId))) }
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
    fs.renameSync(pointerTemp, pointer)
  } catch (err) {
    fs.rmSync(pointerTemp, { force: true })
    for (const item of launched) {
      item.status = 'cancelled'
      item.error = 'Failed to update workspace run pointer; dispatch aborted. ' + String(err)
    }
    run.dispatchSettled = true
    saveRun(run)
    return run
  }
  const modeOption = options.dispatchMode ?? 'auto'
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
    let remaining = launched.length
    for (const item of launched) {
      setImmediate(async () => {
        try {
          if (signal?.aborted || readStopRequested(dir)) item.status = 'cancelled'
          else {
            item.effective = launchSettings(item.agent, config, options.catalog)
            item.status = 'unknown'
            item.stage = 'submitting'
            item.recovery = path.join(dir, 'receipt-' + item.agent + '.json')
            if (fs.existsSync(run.reportDir)) {
              persistSnapshot((disk) => {
                disk.dispatchMode = 'direct'
                const dItem = disk.launched.find(x => x.agent === item.agent)
                if (dItem) Object.assign(dItem, item)
              })
            }
            const patch = await dispatch(item, run, item.effective, options.execute || execute)
            Object.assign(item, patch)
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
                const dItem = disk.launched.find(x => x.agent === item.agent)
                if (dItem) Object.assign(dItem, item)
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

  if (modeOption === 'direct') {
    runDirectDispatch()
    return structuredClone(run)
  }

  setImmediate(async () => {
    if (signal?.aborted) {
      for (const item of launched) item.status = 'cancelled'
      run.dispatchSettled = true
      if (fs.existsSync(run.reportDir)) {
        let persisted: Run | undefined
        try {
          persisted = persistSnapshot((disk) => {
            for (const dItem of disk.launched) dItem.status = 'cancelled'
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
      const outcome = await dispatchOrchestratedRun(run, config, options.catalog, uiLocale, modeOption, options.execute || execute, scope, handoffContext, signal, prevSpecOpts)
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
            for (const item of launched) {
              const dItem = disk.launched.find(x => x.agent === item.agent)
              if (dItem) Object.assign(dItem, item)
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
      for (const item of launched) {
        item.error = String(err)
        item.status = 'unknown'
      }
      run.dispatchSettled = true
      if (fs.existsSync(run.reportDir)) {
        let persisted: Run | undefined
        try {
          persisted = persistSnapshot((disk) => {
            for (const item of launched) {
              const dItem = disk.launched.find(x => x.agent === item.agent)
              if (dItem) Object.assign(dItem, item)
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
