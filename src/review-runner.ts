import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_AGENT_ORDER, inferSpeedFromModelId } from './config'
import {
  buildHeadlessCommand,
  deduplicateFindings,
  extractStructuredFindings,
  normalizeWorkspaceRelativePath,
  resolveHeadlessCliBin,
  runHeadlessSubprocess
} from './headless-engine'
import type {
  AgentId,
  CrCatalog,
  CrConfig,
  CrFixHandoffState,
  CrFixStep,
  CrReviewAgentLaunchResult as AgentResult,
  CrReviewLaunchResult as Run,
  CrReviewPolicy,
  CrStopReviewResult,
  CrStructuredFinding,
  LaunchCapability,
  LaunchSettings,
  LiveAgentState,
  ReportFindingsSummary,
  ReviewerSelection,
  ReviewVerdict,
  SessionCloseStatus,
  SupportedUiLocale
} from './protocol'

const exec = promisify(execFile)
const activeDevinControllers = new Map<string, AbortController>()
const devinControllerKey = (runId: string, agent: AgentId) => `${runId}:${agent}`
type ActiveHeadlessEntry = {
  controller: AbortController
  settled: Promise<void>
}
const activeHeadlessRuns = new Map<string, ActiveHeadlessEntry>()
const headlessKey = (runId: string, agent: AgentId, kind: 'audit' | 'fix' = 'audit') =>
  kind === 'fix' ? `${runId}:fix:${agent}` : `${runId}:${agent}`

export function abortAllActiveHeadlessRuns(): void {
  for (const entry of activeHeadlessRuns.values()) {
    try { entry.controller.abort() } catch { /* ignore */ }
  }
  activeHeadlessRuns.clear()
  for (const ctrl of activeDevinControllers.values()) {
    try { ctrl.abort() } catch { /* ignore */ }
  }
  activeDevinControllers.clear()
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
  devin: { route: 'cli', model: true, effort: false, variant: true, fast: false, serviceTier: false },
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

export function roundGate(
  policy: Pick<CrReviewPolicy, 'maxRounds' | 'allowPassAtMaxRoundsWithoutMediumOrHigh'>,
  round: number,
  mediumOrHigh: number,
  low: number,
  complete: boolean,
  ownerApproved = false
) {
  if (!complete || mediumOrHigh > 0) return 'blocked'
  if (!low) return 'pass'
  if (round >= policy.maxRounds && (policy.allowPassAtMaxRoundsWithoutMediumOrHigh || ownerApproved)) return 'passWithNotes'
  return 'pending'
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
}

function gitScope(dir: string) {
  const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], { encoding: 'utf8', timeout: 3000, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  try { git('rev-parse', '--git-dir') } catch (err) {
    if (!String((err as { stderr?: string }).stderr).includes('not a git repository')) throw err
    return `Review project source code, configuration, and tests inside ${dir}. Skip generated artifacts, dependency caches, and symlinks pointing outside the directory.`
  }
  const ref = (...args: string[]) => { try { return git(...args) } catch { return '' } }
  const head = ref('rev-parse', '--verify', 'HEAD')
  const refs = [ref('symbolic-ref', '--short', 'refs/remotes/origin/HEAD'), 'origin/main', 'main', 'origin/master', 'master']
  const baseline = head && refs.find(name => name && ref('rev-parse', '--verify', name + '^{commit}'))
  const base = baseline ? git('merge-base', head, baseline) : ''
  return [
    `Current HEAD: ${head || 'no commits yet'}`,
    base
      ? `Baseline: ${baseline} (merge-base ${base}). Review all commits and the net diff in ${base}..${head}.`
      : 'No mainline baseline detected; review all reachable commits on the current branch.',
    'Include staged, unstaged, and untracked project files.',
    git('status', '--short')
  ].join('\n')
}

export function buildReviewSpecMarkdown(
  agent: AgentId,
  run: Run,
  scope: string,
  report: string,
  uiLocale: SupportedUiLocale = 'en',
  handoffContext?: CrossReviewHandoffContext
) {
  const reportLang = REPORT_LANGUAGE_NAMES[uiLocale] ?? REPORT_LANGUAGE_NAMES.en
  const round = Number.isSafeInteger(run.round) && run.round >= 1 ? run.round : 1
  const originLineup = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  const isSingleDirectFix = Boolean(run.allowDirectFixAndReReview && originLineup.length === 1 && !run.fixedBy)
  const isMultiCrossReview = Boolean(run.allowDirectFixAndReReview && originLineup.length >= 2)
  const title = isSingleDirectFix
    ? `# ${agent} Code Review & Direct Fix (Round ${round} / ${run.maxRounds})`
    : run.fixedBy
      ? `# ${agent} Independent Cross-Review After Fix (Round ${round} / ${run.maxRounds})`
      : `# ${agent} Independent Read-Only Code Review (Round ${round} / ${run.maxRounds})`

  const sections: string[] = [
    title,
    `Project directory: ${run.workspacePath}`,
    `Expected reviewers: ${run.expected.join(', ')}`,
    '## Baseline Review Scope',
    scope,
    '## Additional Focus Notes',
    run.focus || 'None'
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
      return revRep
        ? `- ${fixerId}: fix summary ${fixRep} (from ${revRep})`
        : `- ${fixerId}: fix summary ${fixRep}`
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
        ...handoffContext.previousReports.map(p => `- ${p}`),
        `Independently verify that every finding fixed by ${targetFixers.join(', ')} after Round ${Math.max(1, round - 1)} was properly resolved without introducing regressions in the working tree.`,
        ...(inlinePeerSummaries.length > 0 ? ['', ...inlinePeerSummaries] : [])
      ].join('\n')
    )
  }

  if (isSingleDirectFix) {
    sections.push(
      [
        '## Direct Fix & Verification Mode (Single Reviewer)',
        '1. First audit all changes in the baseline review scope.',
        '2. Directly fix confirmed blocking issues (High / Medium, plus Low issues when required by the round gate) inside the project workspace, then run relevant typechecks, builds, and tests to verify.',
        '3. HARD GUARDRAIL: Never run `git commit`, `git push`, `git reset --hard`, or switch branches. Leave all edits cleanly in the working tree so the owner can review the `git diff`.',
        '4. Re-review your own net diff for regressions before writing the final report.',
        `5. Write the report in ${reportLang} (matching the active Orca client language). Include sections for Applied Fixes (files/lines), Verification Results, and Remaining Issues. The summary counts on line 1 must reflect ONLY unresolved issues remaining AFTER your fixes.`
      ].join('\n')
    )
  } else {
    sections.push(
      `Do not modify project files, commit, push, or switch branches. Write the report in ${reportLang} (matching the active Orca client language). Include verdict, severity, file/line locations, and verification steps.`
    )
    if (isMultiCrossReview && !run.fixedBy) {
      sections.push(
        `Direct-fix & cross-review mode is ENABLED for this multi-agent lineup: stay strictly read-only during this parallel audit to avoid concurrent write conflicts. Once all peer reports land, each reviewer who found issues will fix its own findings sequentially (one at a time), and then peer reviewers will cross-review each other's fixes in Round ${Math.min(round + 1, run.maxRounds)}.`
      )
    }
  }

  const isHeadless = run.executionMode !== 'orcaTab' || agent === 'devin'
  sections.push(
    `At the very first line of your report, include this machine-readable summary comment with your exact issue counts (keep it valid single-line JSON):\n<!-- reviewdock-summary {"round":${round},"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`,
    'When you report any findings, also include a compact fenced JSON array (`reviewdock-findings`) for deterministic cross-agent deduplication and editor jump links (use workspace-relative file paths):\n```reviewdock-findings\n[{"severity":"high","file":"src/example.ts","line":42,"title":"Short defect summary","detail":"Root cause and suggested fix"}]\n```',
    'Any unresolved Medium / High finding blocks every round. Keep the run incomplete if any expected report is missing; substituting a reviewer requires explicit user authorization.',
    `Round: ${round} / ${run.maxRounds}. Max rounds: ${run.maxRounds}. ` + (
      roundGate(run, run.maxRounds, 0, 1, true) === 'passWithNotes'
        ? 'At or above the round limit with no unresolved Medium / High findings, pass without blocking and list remaining Low / Info items.'
        : 'At or above the round limit, remaining items must still be resolved or explicitly confirmed by the user.'
    ),
    isHeadless
      ? 'Write the complete report to your final response (stdout). The parent process saves the report file atomically.'
      : `Write to a temporary file in the same directory first, then publish atomically via exclusive hard link to ${report}. Preserve any existing target file.`,
    ''
  )

  return sections.join('\n\n')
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
  const lowRequired = round < run.maxRounds || !run.allowPassAtMaxRoundsWithoutMediumOrHigh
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
  const isHeadlessFix = run.executionMode !== 'orcaTab' || fixer === 'devin'
  blocks.push(
    '## Fix & Verification Directives',
    [
      `1. Read YOUR OWN review report (${ownReport}) and address ONLY the confirmed findings that YOU reported.`,
      lowRequired
        ? '2. Directly fix your confirmed High, Medium, and actionable Low findings inside the project workspace (skip any item already fixed by an earlier reviewer in this round).'
        : '2. Directly fix your confirmed High and Medium blocking findings inside the project workspace (Low/Info notes may be fixed if safe or noted clearly).',
      '3. Run the project’s relevant typecheck, build, and test commands after applying fixes to verify zero regressions.',
      '4. HARD GUARDRAIL: Never run `git commit`, `git push`, `git reset --hard`, or switch branches. Leave all fixes cleanly in the working tree so peer reviewers and the owner can inspect the `git diff`.',
      `5. Write your fix summary in ${reportLang} including: fixed items (with file paths and line numbers), verification commands and results, and any findings already resolved or unable to fix.`,
      '6. At the very first line of your fix summary, include this single-line machine-readable comment:',
      '<!-- reviewdock-fix-summary {"status":"fixed|blocked","filesChanged":0,"testsPassed":true} -->',
      isHeadlessFix
        ? '7. Write the complete fix summary to your final response (stdout). The parent process saves the summary file, captures a per-fixer git patch snapshot, and hands off to the next queued fixer or peer cross-reviewers.'
        : `7. Write to a temporary file in the same directory first, then publish atomically via exclusive hard link to ${fixReportPath}. Preserve any existing target file. Once published, ReviewDock will automatically continue the sequential fix queue or hand back to peer reviewers (${crossList}) for Round ${round + 1} cross-review.`
    ].join('\n'),
    ''
  )
  return blocks.join('\n\n')
}

export function parseFixSummaryMarkdown(markdown: string): {
  status: 'fixed' | 'blocked'
  filesChanged?: number
  testsPassed?: boolean
} {
  const raw = String(markdown || '').trim()
  if (!raw) return { status: 'blocked' }
  const match = raw.match(/<!--\s*reviewdock-fix-summary\s*(\{[\s\S]*?\})\s*-->/i)
  if (match) {
    try {
      const obj = JSON.parse(match[1]) as Record<string, unknown>
      const status = typeof obj.status === 'string' && /blocked|failed|unable/i.test(obj.status) ? 'blocked' : 'fixed'
      const filesChanged = typeof obj.filesChanged === 'number' && Number.isSafeInteger(obj.filesChanged) && obj.filesChanged >= 0
        ? obj.filesChanged
        : undefined
      const testsPassed = typeof obj.testsPassed === 'boolean' ? obj.testsPassed : undefined
      return { status, ...(filesChanged !== undefined ? { filesChanged } : {}), ...(testsPassed !== undefined ? { testsPassed } : {}) }
    } catch {
      // Fall through to prose check
    }
  }
  const head = raw.split(/\r?\n/).slice(0, 20).join('\n').replace(/[*_`]/g, '')
  if (/(?:status\s*[:：]\s*blocked|unable\s+to\s+fix|cannot\s+fix|无法修复|無法修復)/i.test(head)) {
    return { status: 'blocked' }
  }
  return { status: 'fixed' }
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

function resolveNextRound(previous: Run | null, w: FocusedWorkspaceInfo, nowMs: number, resetRound?: boolean): number {
  if (resetRound || !previous) return 1
  if ((previous.branch || '') !== (w.branch || '')) return 1
  const prevRound = Number.isSafeInteger(previous.round) && previous.round >= 1 ? previous.round : 1
  if (previous.startedAt && nowMs - previous.startedAt > ROUND_CARRYOVER_WINDOW_MS) return 1
  if (!previous.reportsComplete || previous.failed.length > 0) return prevRound + 1
  let blocking = 0
  let low = 0
  let anyParsed = false
  let anyBlockedVerdict = false
  for (const item of previous.launched) {
    if (item.findings?.parsed) {
      anyParsed = true
      blocking += item.findings.blocking
      low += item.findings.low
      if (item.findings.verdict === 'blocked') anyBlockedVerdict = true
    } else if (item.findings?.verdict === 'blocked') {
      anyBlockedVerdict = true
    }
  }
  if (anyBlockedVerdict || blocking > 0) return prevRound + 1
  if (anyParsed) {
    const gate = roundGate(previous, prevRound, blocking, low, true)
    return gate === 'pass' || gate === 'passWithNotes' ? 1 : prevRound + 1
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

function readStopRequested(dir: string): { requestedAt: number; notifiedAgents: AgentId[] } | null {
  const file = path.join(dir, 'stop-requested.json')
  try {
    const info = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!info?.isFile()) return null
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { requestedAt?: unknown; notifiedAgents?: unknown }
    if (typeof raw?.requestedAt !== 'number' || !Number.isFinite(raw.requestedAt)) return null
    const notifiedAgents = Array.isArray(raw.notifiedAgents)
      ? raw.notifiedAgents.filter((a): a is AgentId => typeof a === 'string' && DEFAULT_AGENT_ORDER.includes(a as AgentId))
      : []
    return { requestedAt: raw.requestedAt, notifiedAgents }
  } catch {
    return null
  }
}

function writeStopRequested(dir: string, requestedAt: number, notifiedAgents: AgentId[], abortedAgents: AgentId[]) {
  if (fs.realpathSync(dir) !== dir) throw Error('Report directory identity changed')
  const file = path.join(dir, 'stop-requested.json')
  const tmp = file + '.' + randomUUID()
  fs.writeFileSync(
    tmp,
    JSON.stringify({ requestedAt, notifiedAgents, abortedAgents }, null, 2),
    { flag: 'wx', mode: 0o600 }
  )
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

function parseSpecMetadata(markdown: string): {
  workspacePath?: string
  expected?: AgentId[]
  round?: number
  maxRounds?: number
  focus?: string
  allowPassAtMaxRoundsWithoutMediumOrHigh?: boolean
} {
  const out: {
    workspacePath?: string
    expected?: AgentId[]
    round?: number
    maxRounds?: number
    focus?: string
    allowPassAtMaxRoundsWithoutMediumOrHigh?: boolean
  } = {}
  const dirMatch = markdown.match(/^Project directory:\s*(.+)$/mi)
  if (dirMatch?.[1]?.trim()) out.workspacePath = dirMatch[1].trim()

  const expMatch = markdown.match(/^Expected reviewers:\s*(.+)$/mi)
  if (expMatch?.[1]) {
    const parsed = expMatch[1]
      .split(/[,，、\s]+/)
      .map(s => s.trim().toLowerCase())
      .filter((s): s is AgentId => DEFAULT_AGENT_ORDER.includes(s as AgentId))
    if (parsed.length > 0) out.expected = Array.from(new Set(parsed))
  }

  const roundPatterns = [
    /\(Round\s+(\d+)\s*\/\s*(\d+)\)/i,
    /^Round:\s*(\d+)\s*(?:of|\/)\s*(\d+)/mi,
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

function synthesizeExternalRun(
  dir: string,
  runId: string,
  w: FocusedWorkspaceInfo,
  realWorkspace: string,
  requireWorkspaceMatch: boolean,
  fallbackRound: number,
  defaultMaxRounds: number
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
  let allowPassAtMaxRoundsWithoutMediumOrHigh = false

  for (const [, info] of specAgents) {
    const meta = parseSpecMetadata(readTextPrefix(info.file))
    if (!parsedWorkspacePath && meta.workspacePath) parsedWorkspacePath = meta.workspacePath
    if (!parsedExpected && meta.expected) parsedExpected = meta.expected
    if (!round && meta.round) round = meta.round
    if (!maxRounds && meta.maxRounds) maxRounds = meta.maxRounds
    if (!focus && meta.focus) focus = meta.focus
    if (meta.allowPassAtMaxRoundsWithoutMediumOrHigh) allowPassAtMaxRoundsWithoutMediumOrHigh = true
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

  const launched: AgentResult[] = orderedAgents.map((agent) => {
    const specInfo = specAgents.get(agent)
    const repInfo = reportAgents.get(agent)
    const reportPath = path.join(dir, agent + '-review.md')
    if (repInfo && repInfo.size > 0) {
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
    }
    return {
      agent,
      status: 'accepted',
      stage: 'promptDelivered',
      requested: {},
      effective: {},
      reportPath,
      startedAt: specInfo?.mtimeMs ?? startedAt
    }
  })

  const stopInfo = readStopRequested(dir)
  if (stopInfo) maxContentTs = Math.max(maxContentTs, stopInfo.requestedAt)
  const readyCount = launched.filter(x => x.stage === 'reportReady').length
  const completedAt = readyCount === launched.length
    ? launched.reduce((acc, x) => Math.max(acc, x.completedAt || 0), 0) || undefined
    : undefined
  const baseTs = Math.max(startedAt, maxContentTs, completedAt || 0)
  const revision = Math.max(1, Math.floor(baseTs) * 10 + readyCount + (stopInfo ? 1 : 0))

  const run: Run = {
    runId,
    revision,
    clientRequestId: 'external-' + digest(dir).slice(0, 24),
    round: round ?? Math.max(1, fallbackRound),
    startedAt,
    ...(completedAt ? { completedAt } : {}),
    ...(stopInfo ? { stopRequestedAt: stopInfo.requestedAt, stopNotifiedAgents: stopInfo.notifiedAgents } : {}),
    project: segment(w.project),
    workspacePath: realWorkspace,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: w.workspaceId,
    hostId: w.hostId,
    kind: w.kind,
    branch: w.branch,
    reportDir: dir,
    focus,
    maxRounds: maxRounds ?? defaultMaxRounds,
    allowPassAtMaxRoundsWithoutMediumOrHigh,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: [...orderedAgents],
    actual: [],
    failed: [],
    reportsComplete: false,
    launched
  }
  return summarize(run)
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

function scanLatestBucketRun(w: FocusedWorkspaceInfo, defaultMaxRounds = 3): Run | null {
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
        run = synthesizeExternalRun(cand.dir, cand.runId, w, realWorkspace, bucket.unhashed, candidates.length, defaultMaxRounds)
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

export async function probeRunLiveStates(run: Run | null): Promise<Run | null> {
  if (!run) return null
  const activeItems = run.launched.filter(x => x.status === 'accepted' && x.stage !== 'reportReady')
  const activeFix = run.fixHandoff?.phase === 'fixing' ? run.fixHandoff : null
  if (activeItems.length === 0 && !activeFix) return run
  const cli = resolveOrcaCliBin()
  const enriched = structuredClone(run)
  const needsDiscovery =
    enriched.launched.some(x => x.status === 'accepted' && x.stage !== 'reportReady' && !extractOrcaSessionArg(x.launchRef)) ||
    Boolean(activeFix && !extractOrcaSessionArg(activeFix.queue?.find(s => s.phase === 'fixing')?.launchRef || activeFix.launchRef))
  const discoveredAgents = needsDiscovery ? await listWorkspaceAgents(enriched) : []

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
      const { stdout } = await exec(cli, ['agent', 'show', sessionArg, '--environment', 'local', '--json'], {
        timeout: 1500,
        maxBuffer: 2 * 1024 * 1024
      })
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

  await Promise.all([
    ...enriched.launched.map(async (item) => {
      if (item.status !== 'accepted' || item.stage === 'reportReady') return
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
      const ref = activeStep?.launchRef || enriched.fixHandoff.launchRef
      const sessionArg = extractOrcaSessionArg(ref)
      if (!sessionArg) {
        if (typeof ref === 'string' && /^term_/.test(ref.trim())) {
          const termMatch = matchTerminalInDiscovered(ref, activeStep?.agent || enriched.fixHandoff.fixer)
          if (termMatch) {
            const state = normalizeLiveAgentState(termMatch.state)
            if (state) {
              enriched.fixHandoff.liveState = state
              if (activeStep) activeStep.liveState = state
            }
            if (typeof termMatch.updatedAt === 'number' && Number.isFinite(termMatch.updatedAt)) {
              enriched.fixHandoff.liveUpdatedAt = termMatch.updatedAt
              if (activeStep) activeStep.liveUpdatedAt = termMatch.updatedAt
            }
          }
        }
        return
      }
      const res = await probeSession(sessionArg)
      if (res?.state) {
        enriched.fixHandoff.liveState = res.state
        if (res.updatedAt !== undefined) enriched.fixHandoff.liveUpdatedAt = res.updatedAt
        if (activeStep) {
          activeStep.liveState = res.state
          if (res.updatedAt !== undefined) activeStep.liveUpdatedAt = res.updatedAt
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
  const bucketRun = scanLatestBucketRun(w, defaultMaxRounds)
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
  run.reportsComplete = run.launched.every(x => x.stage === 'reportReady')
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
    if (!stopped) return run
  }
  // Dispatcher has finished writing; subsequent queries only reconcile existing evidence without re-launching agents.
  const lock = path.join(dir, '.status.lock')
  let fd: number
  try { fd = fs.openSync(lock, 'wx', 0o600) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return run
    throw err
  }
  try {
    const current: Run = readJson(path.join(dir, 'run-meta.json'))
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
          if (item.agent !== 'devin') Object.assign(item, parseLaunchReceipt(evidence.stdout || evidence.stderr))
          else if (evidence.exitCode === 0 && evidence.stdout?.trim() &&
            fs.lstatSync(item.reportPath, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(item.reportPath, 'utf8') === evidence.stdout) {
            Object.assign(item, { status: 'accepted', stage: 'reportReady', exitCode: 0 })
          }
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
        item.stage = item.agent === 'devin' ? 'cliExited' : 'promptDelivered'
        delete item.findings
        delete item.reportMtimeMs
        delete item.reportSize
        delete item.completedAt
        changed = true
      } else if (available && (item.agent !== 'devin' || item.exitCode === 0)) {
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
    const stopInfo = readStopRequested(dir)
    if (stopInfo) {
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
      if (current.fixHandoff?.phase === 'fixing') {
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
    if (current.fixHandoff && current.fixHandoff.phase === 'fixing') {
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
          if (parsedFix.filesChanged !== undefined) activeStep.filesChanged = parsedFix.filesChanged
          if (parsedFix.testsPassed !== undefined) activeStep.testsPassed = parsedFix.testsPassed
          if (parsedFix.status === 'blocked') {
            activeStep.phase = 'failed'
            activeStep.error = `Fixer (${activeStep.agent}) reported unresolved blockers`
          } else {
            activeStep.phase = 'fixed'
            capturePostFixPatch(current, activeStep)
          }
        }
        if (parsedFix.filesChanged !== undefined) current.fixHandoff.filesChanged = parsedFix.filesChanged
        if (parsedFix.testsPassed !== undefined) current.fixHandoff.testsPassed = parsedFix.testsPassed
        if (parsedFix.status === 'blocked') {
          current.fixHandoff.phase = 'failed'
          current.fixHandoff.completedAt = doneAt
          current.fixHandoff.error = `Fixer (${activeStep?.agent || current.fixHandoff.fixer}) reported unresolved blockers`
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
    if (changed) {
      current.dispatchSettled = true
      recomputeRunDedupedFindings(current)
      saveRun(current)
    } else if (!current.dedupedFindings && current.launched.some(x => x.stage === 'reportReady')) {
      recomputeRunDedupedFindings(current)
      saveRun(current)
    }
    return current
  } finally { fs.closeSync(fd); fs.unlinkSync(lock) }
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
  const hasRunningHeadless = (agent: AgentId, kind: 'audit' | 'fix' = 'audit') =>
    activeHeadlessRuns.has(headlessKey(targetRun.runId, agent, kind))
  const needsDiscovery = activeItems.some(
    item => item.agent !== 'devin' && !hasRunningHeadless(item.agent, 'audit') && !resolveOrchestrationTarget(item)
  )
  const discoveredAgents = needsDiscovery ? await listWorkspaceAgents(targetRun, invoke) : []

  const notified: AgentId[] = []
  const aborted: AgentId[] = []
  const failed: { agent: AgentId; reason: string }[] = []

  const waitBounded = (p: Promise<void>, ms = 3500) =>
    Promise.race([p.catch(() => {}), new Promise<void>(ok => setTimeout(ok, ms))])

  await Promise.all(
    activeItems.map(async (item) => {
      const headlessEntry = activeHeadlessRuns.get(headlessKey(targetRun.runId, item.agent, 'audit'))
      if (headlessEntry) {
        headlessEntry.controller.abort()
        await waitBounded(headlessEntry.settled)
        aborted.push(item.agent)
        return
      }
      if (item.agent === 'devin') {
        const controller = activeDevinControllers.get(devinControllerKey(targetRun.runId, item.agent))
        if (controller) {
          controller.abort()
          aborted.push(item.agent)
          return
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
        failed.push({
          agent: item.agent,
          reason: item.agent === 'devin'
            ? 'Devin CLI is not running in this worker process'
            : 'No active Orca session handle found for this reviewer'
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

  if (targetRun.fixHandoff?.phase === 'fixing') {
    const fix = targetRun.fixHandoff
    let handled = false
    const headlessFix = activeHeadlessRuns.get(headlessKey(targetRun.runId, fix.fixer, 'fix'))
    if (headlessFix) {
      headlessFix.controller.abort()
      await waitBounded(headlessFix.settled)
      aborted.push(fix.fixer)
      handled = true
    } else if (fix.fixer === 'devin') {
      const controller = activeDevinControllers.get(devinControllerKey(targetRun.runId + ':fix', fix.fixer))
      if (controller) {
        controller.abort()
        aborted.push(fix.fixer)
        handled = true
      }
    }
    if (!handled) {
      const resolvedFix = resolveOrchestrationTarget(fix)
      if (resolvedFix) {
        const fixPromptFile = path.join(reportDir, `stop-fix-${fix.fixer}-${requestedAt}-${randomUUID().slice(0, 8)}.md`)
        fs.writeFileSync(fixPromptFile, buildStopFixPrompt(fix, targetRun, uiLocale), { flag: 'wx', mode: 0o600 })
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
        if (delivered) notified.push(fix.fixer)
        else failed.push({ agent: fix.fixer, reason: lastReason || 'Failed to deliver stop directive to fixer' })
      }
    }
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
  writeStopRequested(reportDir, requestedAt, mergedNotified, aborted)

  targetRun.stopRequestedAt = requestedAt
  targetRun.stopNotifiedAgents = mergedNotified

  const metaPath = path.join(reportDir, 'run-meta.json')
  let updatedRun: Run = targetRun
  if (fs.lstatSync(metaPath, { throwIfNoEntry: false })?.isFile() && !targetRun.clientRequestId.startsWith('external-')) {
    const refreshed = getRunStatus(targetRun.clientRequestId)
    if (refreshed) updatedRun = refreshed
  } else {
    updatedRun.revision = Math.max(updatedRun.revision + 1, Math.floor(requestedAt) * 10 + 1)
  }

  return { run: updatedRun, notified, aborted, failed }
}

export function reuseRunRequest(clientRequestId: string, previous: Run) {
  const index = safeDir(rootDir(false), '.requests', false)
  try { fs.linkSync(path.join(index, requestKey(previous.clientRequestId)), path.join(index, requestKey(clientRequestId))) }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err }
  const registered = getRunStatus(clientRequestId)
  if (!registered) throw Error('Registered request not found')
  return registered
}

function saveRun(run: Run) {
  if (fs.realpathSync(run.reportDir) !== run.reportDir) throw Error('Report directory identity changed')
  summarize(run)
  run.revision++
  const meta = path.join(run.reportDir, 'run-meta.json')
  const tmp = meta + '.' + randomUUID()
  fs.writeFileSync(tmp, JSON.stringify(run, null, 2), { flag: 'wx', mode: 0o600 })
  fs.renameSync(tmp, meta)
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
  exec(bin, args, { cwd, timeout: bin === 'devin' ? 1800000 : 120000, maxBuffer: 8 * 1024 * 1024, ...(signal ? { signal } : {}) })
type HeadlessRunner = typeof runHeadlessSubprocess
type StartOptions = {
  workspace: FocusedWorkspaceInfo; config: CrConfig; catalog: CrCatalog; clientRequestId: string
  uiLocale?: SupportedUiLocale
  selection?: ReviewerSelection
  handoffContext?: CrossReviewHandoffContext
  focus?: string; resetRound?: boolean; signal?: AbortSignal; notify?: (run: Run) => void
  onSettled?: (run: Run) => void
  execute?: Execute; runHeadless?: HeadlessRunner; now?: Date; uuid?: () => string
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
    try { fs.unlinkSync(beforeFile) } catch { /* ignore */ }
    if (!/^[0-9a-f]{40,64}$/i.test(beforeTree)) return

    const tmpIdx = path.join(dir, `.git-idx-${step.agent}-after-${randomUUID()}`)
    const afterTree = captureGitWorktreeTree(run.workspacePath, tmpIdx)
    if (!afterTree || afterTree === beforeTree) return

    const diff = execFileSync(
      'git',
      ['--no-optional-locks', '-C', run.workspacePath, 'diff', '--binary', beforeTree, afterTree],
      { encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    if (!diff.trim()) return
    const patchPath = path.join(dir, `fix-${step.agent}.patch`)
    atomicWriteFile(patchPath, diff)
    const changedLines = diff.split(/\r?\n/).filter(l => (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---'))).length
    step.patchPath = patchPath
    step.patchLines = changedLines
  } catch {
    // Non-Git or diff error — keep fix flow resilient.
  }
}

export function revertFixerPatch(options: {
  clientRequestId: string
  agent: AgentId
  uiLocale?: SupportedUiLocale
}): { reverted: boolean; run: Run; error?: string } {
  const run = getRunStatus(options.clientRequestId)
  if (!run) throw Error('Review run not found')
  const step = run.fixHandoff?.queue?.find(s => s.agent === options.agent)
  if (!step || !step.patchPath) {
    return { reverted: false, run, error: 'No saved patch snapshot found for this fixer' }
  }
  if (step.revertedAt) {
    return { reverted: true, run }
  }
  const reportDir = assertReportDirInsideRoot(run.reportDir)
  const resolvedPatch = fs.realpathSync(step.patchPath)
  const rel = path.relative(reportDir, resolvedPatch)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.lstatSync(resolvedPatch).isFile()) {
    throw Error('Patch file path is invalid or outside the report directory')
  }
  try {
    execFileSync('git', ['--no-optional-locks', '-C', run.workspacePath, 'apply', '--reverse', '--check', resolvedPatch], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    execFileSync('git', ['--no-optional-locks', '-C', run.workspacePath, 'apply', '--reverse', resolvedPatch], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (err) {
    const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).trim().slice(0, 400)
    return { reverted: false, run, error: msg || 'Patch could not be cleanly reversed (working tree may have newer overlapping edits)' }
  }
  step.revertedAt = Date.now()
  const docs = writeRunSummaryArtifacts(run, options.uiLocale ?? 'en')
  run.summaryDocPath = docs.summaryDocPath
  run.historyDocPath = docs.historyDocPath
  run.summaryUpdatedAt = Math.max(docs.updatedAt, latestEvidenceTimestamp(run))
  saveRun(run)
  return { reverted: true, run }
}

export function isRunActive(run: Run | null): boolean {
  if (!run) return false
  if (run.fixHandoff && (run.fixHandoff.phase === 'fixing' || run.fixHandoff.phase === 'fixApplied')) return true
  return run.launched.some(
    x => x.stage === 'sessionRequired' || x.status === 'pending' || x.status === 'unknown' || (x.status === 'accepted' && x.stage !== 'reportReady')
  )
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
  verdict: 'PASS' | 'PASS_WITH_NOTES' | 'BLOCKED' | 'STOPPED' | 'INCOMPLETE'
  high: number
  medium: number
  low: number
  info: number
  blocking: number
  total: number
} {
  let high = 0
  let medium = 0
  let low = 0
  let info = 0
  let anyBlocked = false
  for (const item of run.launched) {
    const f = item.findings
    if (!f) continue
    if (f.verdict === 'blocked') anyBlocked = true
    if (f.parsed) {
      high += f.high
      medium += f.medium
      low += f.low
      info += f.info
    }
  }
  const blocking = high + medium
  const total = high + medium + low + info
  let verdict: 'PASS' | 'PASS_WITH_NOTES' | 'BLOCKED' | 'STOPPED' | 'INCOMPLETE'
  if (run.stopRequestedAt && !run.reportsComplete) {
    verdict = 'STOPPED'
  } else if (!run.reportsComplete || run.failed.length > 0) {
    verdict = 'INCOMPLETE'
  } else if (anyBlocked || blocking > 0) {
    verdict = 'BLOCKED'
  } else if (low > 0) {
    verdict = roundGate(run, run.round, 0, low, true) === 'passWithNotes' ? 'PASS_WITH_NOTES' : 'BLOCKED'
  } else if (info > 0) {
    verdict = 'PASS_WITH_NOTES'
  } else {
    verdict = 'PASS'
  }
  return { verdict, high, medium, low, info, blocking, total }
}

function countClosedSessions(run: Run): { closed: number; totalOwned: number } {
  let closed = 0
  let totalOwned = 0
  const inspect = (entry: { agent: AgentId; launchRef?: string; launchSurface?: string; dispatchId?: string; sessionCloseStatus?: SessionCloseStatus }) => {
    if (entry.agent === 'devin' || entry.launchSurface === 'headless' || entry.launchSurface === 'cli') return
    if (!entry.launchRef && !entry.dispatchId) return
    totalOwned++
    if (entry.sessionCloseStatus === 'closed' || entry.sessionCloseStatus === 'alreadyClosed') closed++
  }
  for (const item of run.launched) inspect(item)
  if (Array.isArray(run.fixHandoff?.queue)) {
    for (const step of run.fixHandoff.queue) inspect(step)
  }
  return { closed, totalOwned }
}

function formatCloseStatusLabel(status: SessionCloseStatus | undefined, agent: AgentId, isZh: boolean, surface?: string): string {
  if (surface === 'headless') return isZh ? '无头后台 (0 标签)' : 'Headless (0 tabs)'
  if (agent === 'devin' || surface === 'cli') return isZh ? '无常驻对话 (CLI)' : 'Headless CLI'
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
      ? (originLineup.length > 1
        ? (isZh ? '只读评审 → 各自串行自修 → 交叉复审' : 'Read-only audit → Sequential self-fix → Cross-review')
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
  if (run.focus) {
    lines.push(`| ${isZh ? '补充重点' : 'Focus'} | ${truncateInline(run.focus, 200)} |`)
  }
  if (run.stopRequestedAt) {
    lines.push(`| ${isZh ? '手动停止' : 'Stopped'} | ${new Date(run.stopRequestedAt).toISOString()} |`)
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
          phase: run.fixHandoff.phase === 'fixApplied' || run.fixHandoff.phase === 'reReviewTriggered' ? 'fixed' : run.fixHandoff.phase === 'failed' ? 'failed' : run.fixHandoff.phase === 'stopped' ? 'stopped' : 'fixing',
          reportPath: run.fixHandoff.reportPath,
          filesChanged: run.fixHandoff.filesChanged,
          testsPassed: run.fixHandoff.testsPassed,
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
  lines.push(`- ${isZh ? '运行元数据' : 'Run metadata'}: [\`run-meta.json\`](./run-meta.json)`)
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

function isClosableSessionEntry(entry: {
  agent: AgentId
  launchRef?: string
  launchSurface?: string
  dispatchId?: string
  sessionClosedAt?: number
  sessionCloseStatus?: SessionCloseStatus
}): boolean {
  if (entry.agent === 'devin' || entry.launchSurface === 'headless' || entry.launchSurface === 'cli') return false
  if (entry.sessionClosedAt || entry.sessionCloseStatus) return false
  return Boolean(
    (typeof entry.dispatchId === 'string' && entry.dispatchId.trim()) ||
    (typeof entry.launchRef === 'string' && entry.launchRef.trim())
  )
}

async function closeManagedSession(
  entry: { agent: AgentId; launchRef?: string; dispatchId?: string },
  cwd: string,
  invoke: Execute
): Promise<{ status: SessionCloseStatus; error?: string }> {
  const cli = resolveOrcaCliBin()
  if (typeof entry.dispatchId === 'string' && entry.dispatchId.trim()) {
    const cleanDispatch = entry.dispatchId.trim().replace(/^dispatch:/, '')
    if (/^[a-zA-Z0-9._:-]+$/.test(cleanDispatch)) {
      try {
        const { stdout, stderr } = await invoke(
          cli,
          ['orchestration', 'worker-release', '--environment', 'local', '--dispatch', cleanDispatch, '--json'],
          cwd
        )
        const text = (stdout || stderr || '').trim()
        if (/already_released/i.test(text)) return { status: 'alreadyClosed' }
        try {
          const parsed = JSON.parse(text) as { ok?: boolean; error?: { message?: string } }
          if (parsed && parsed.ok === false) {
            const msg = parsed.error?.message || 'worker-release rejected'
            if (/already|not found|unknown/i.test(msg)) return { status: 'alreadyClosed' }
            return { status: 'failed', error: msg.slice(0, 300) }
          }
        } catch {
          // Non-JSON exit 0 counts as closed
        }
        return { status: 'closed' }
      } catch (err) {
        const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).slice(0, 300)
        if (/already_released|already closed|not found/i.test(msg)) return { status: 'alreadyClosed' }
        return { status: 'failed', error: msg }
      }
    }
  }

  const ref = typeof entry.launchRef === 'string' ? entry.launchRef.trim() : ''
  if (/^term_[a-zA-Z0-9._-]+$/.test(ref)) {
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
      if (step.phase === 'fixed' || step.phase === 'failed' || step.phase === 'stopped') {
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

export function needsPostReviewFinalization(run: Run | null): boolean {
  if (!run || run.clientRequestId.startsWith('external-') || !run.dispatchSettled) return false
  const auditSettled = auditRoundSettledForFinalization(run)
  const hasStopReadyReport = Boolean(run.stopRequestedAt && run.launched.some(x => x.stage === 'reportReady'))
  const hasSettledFixStep = Boolean(
    run.fixHandoff?.queue?.some(s => s.phase === 'fixed' || s.phase === 'failed') ||
    (run.fixHandoff && !run.fixHandoff.queue?.length && (run.fixHandoff.phase === 'fixApplied' || run.fixHandoff.phase === 'reReviewTriggered' || run.fixHandoff.phase === 'failed'))
  )
  if (!auditSettled && !hasStopReadyReport && !hasSettledFixStep) return false

  const evidenceTs = latestEvidenceTimestamp(run)
  if (!run.summaryDocPath || (evidenceTs > 0 && evidenceTs > (run.summaryUpdatedAt || 0))) {
    return true
  }

  if (run.autoCloseCompletedSessions !== false) {
    for (const item of run.launched) {
      const itemDone = item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled'
      if (itemDone && (auditSettled || (run.stopRequestedAt && item.stage === 'reportReady')) && isClosableSessionEntry(item)) {
        return true
      }
    }
    if (Array.isArray(run.fixHandoff?.queue)) {
      for (const step of run.fixHandoff.queue) {
        if ((step.phase === 'fixed' || step.phase === 'failed') && isClosableSessionEntry(step)) {
          return true
        }
      }
    }
  }
  return false
}

export async function finalizeRunLifecycle(options: {
  run: Run | null
  uiLocale?: SupportedUiLocale
  execute?: Execute
  notify?: (run: Run) => void
}): Promise<Run | null> {
  const { run } = options
  if (!run || run.clientRequestId.startsWith('external-')) return run
  const uiLocale: SupportedUiLocale = options.uiLocale ?? 'en'
  const invoke = options.execute ?? execute
  const current = getRunStatus(run.clientRequestId)
  if (!current || !needsPostReviewFinalization(current)) return current

  const reportDir = assertReportDirInsideRoot(current.reportDir)
  const lock = path.join(reportDir, '.finalize.lock')
  let fd: number
  try {
    fd = fs.openSync(lock, 'wx', 0o600)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return current
    throw err
  }

  try {
    const fresh = getRunStatus(current.clientRequestId) ?? current
    if (!needsPostReviewFinalization(fresh)) return fresh

    // Step 1: Always recompute deduplicated findings & persist concise review-summary.md + LATEST-SUMMARY.md + HISTORY.md BEFORE closing any tab!
    recomputeRunDedupedFindings(fresh)
    const docs = writeRunSummaryArtifacts(fresh, uiLocale)
    fresh.summaryDocPath = docs.summaryDocPath
    fresh.historyDocPath = docs.historyDocPath
    fresh.summaryUpdatedAt = Math.max(docs.updatedAt, latestEvidenceTimestamp(fresh))

    // Step 2: Close completed owned review/fix sessions once reports & summary docs are durably saved on disk.
    let closedAnything = false
    if (fresh.autoCloseCompletedSessions !== false) {
      const auditSettled = auditRoundSettledForFinalization(fresh)
      const tasks: Promise<void>[] = []

      for (const item of fresh.launched) {
        const itemDone = item.stage === 'reportReady' || item.status === 'failed' || item.status === 'cancelled'
        if (itemDone && (auditSettled || (fresh.stopRequestedAt && item.stage === 'reportReady')) && isClosableSessionEntry(item)) {
          tasks.push(
            closeManagedSession(item, fresh.workspacePath, invoke).then((res) => {
              item.sessionCloseStatus = res.status
              item.sessionClosedAt = Date.now()
              if (res.error) item.sessionCloseError = res.error
              closedAnything = true
            })
          )
        }
      }

      if (Array.isArray(fresh.fixHandoff?.queue)) {
        for (const step of fresh.fixHandoff.queue) {
          if ((step.phase === 'fixed' || step.phase === 'failed') && isClosableSessionEntry(step)) {
            tasks.push(
              closeManagedSession(step, fresh.workspacePath, invoke).then((res) => {
                step.sessionCloseStatus = res.status
                step.sessionClosedAt = Date.now()
                if (res.error) step.sessionCloseError = res.error
                closedAnything = true
              })
            )
          }
        }
      }

      if (tasks.length > 0) {
        await Promise.all(tasks)
      }
    }

    const counts = countClosedSessions(fresh)
    fresh.sessionsClosedCount = counts.closed
    if (closedAnything && counts.closed > 0) {
      fresh.sessionsClosedAt = Date.now()
      const refreshedDocs = writeRunSummaryArtifacts(fresh, uiLocale)
      fresh.summaryDocPath = refreshedDocs.summaryDocPath
      fresh.historyDocPath = refreshedDocs.historyDocPath
      fresh.summaryUpdatedAt = Math.max(refreshedDocs.updatedAt, latestEvidenceTimestamp(fresh))
    }

    saveRun(fresh)
    options.notify?.(structuredClone(fresh))
    return fresh
  } finally {
    fs.closeSync(fd)
    try { fs.unlinkSync(lock) } catch { /* ignore */ }
  }
}

function itemNeedsSelfFix(item: AgentResult, run: Run): boolean {
  const f = item.findings
  if (!f) return false
  if (f.verdict === 'blocked') return true
  if (f.parsed) {
    if (f.blocking > 0) return true
    if (f.low > 0 && roundGate(run, run.round, 0, f.low, true) === 'pending') return true
  }
  return false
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

function writeReportIfAbsent(targetPath: string, content: string): void {
  const existing = fs.lstatSync(targetPath, { throwIfNoEntry: false })
  if (existing?.isFile() && existing.size > 0) return
  atomicWriteFile(targetPath, content)
}

function formatAbortedPartialReport(agent: AgentId, round: number, partialText: string, uiLocale: SupportedUiLocale): string {
  const clean = partialText.trim()
  const hasHeader = /<!--\s*reviewdock-summary\s*\{/i.test(clean)
  const note = uiLocale === 'zh' || uiLocale === 'zh-Hant'
    ? `> 已由用户手动停止（第 ${round} 轮），以下为中止前已流式捕获的部分评审内容。`
    : `> Stopped early by user (Round ${round}). Partial findings captured prior to termination:`
  if (hasHeader) return `${clean}\n\n${note}\n`
  return `<!-- reviewdock-summary {"round":${round},"verdict":"INCOMPLETE","high":0,"medium":0,"low":0,"info":0} -->\n\n# ${agent} Partial Review (Stopped)\n\n${note}\n\n${clean}\n`
}

async function dispatchFixHandoff(
  run: Run,
  step: CrFixStep,
  specPath: string,
  specMarkdown: string,
  settings: LaunchSettings,
  invoke: Execute,
  options: {
    hasCustomExecute: boolean
    runHeadless?: HeadlessRunner
    onLiveUpdate?: (patch: Partial<CrFixStep>) => void
  }
): Promise<Partial<CrFixStep>> {
  const wantsHeadless = run.executionMode !== 'orcaTab' && (Boolean(options.runHeadless) || !options.hasCustomExecute)
  const headlessBin = wantsHeadless ? resolveHeadlessCliBin(step.agent) : null
  if (headlessBin || options.runHeadless) {
    const runner = options.runHeadless ?? runHeadlessSubprocess
    const bin = headlessBin ?? step.agent
    const lastMsgFile = step.agent === 'codex' ? path.join(run.reportDir, `.codex-fix-last-${step.agent}.txt`) : undefined
    const cmd = buildHeadlessCommand({
      agent: step.agent,
      bin,
      mode: 'fix',
      cwd: run.workspacePath,
      specPath,
      specMarkdown,
      settings,
      lastMessageFile: lastMsgFile
    })
    const controller = new AbortController()
    let markSettled!: () => void
    const settled = new Promise<void>(ok => { markSettled = ok })
    const key = headlessKey(run.runId, step.agent, 'fix')
    activeHeadlessRuns.set(key, { controller, settled })

    options.onLiveUpdate?.({
      executionMode: 'headless',
      launchSurface: 'headless',
      liveState: 'working',
      liveActivity: 'Starting headless self-fix…',
      liveUpdatedAt: Date.now()
    })

    let res: Awaited<ReturnType<HeadlessRunner>>
    try {
      res = await runner({
        command: cmd,
        cwd: run.workspacePath,
        signal: controller.signal,
        timeoutMs: step.agent === 'devin' ? 1800000 : 1500000,
        onProgress: (u) => {
          options.onLiveUpdate?.({
            executionMode: 'headless',
            launchSurface: 'headless',
            liveState: 'working',
            ...(u.activity ? { liveActivity: u.activity } : {}),
            ...(u.threadId ? { threadId: u.threadId } : {}),
            liveUpdatedAt: Date.now()
          })
        }
      })
    } finally {
      activeHeadlessRuns.delete(key)
      markSettled()
      if (lastMsgFile) {
        try { fs.unlinkSync(lastMsgFile) } catch { /* ignore */ }
      }
    }

    const evidence = path.join(run.reportDir, 'receipt-fix-' + step.agent + '.json')
    try {
      fs.writeFileSync(
        evidence,
        JSON.stringify({
          mode: 'headless',
          bin: cmd.bin,
          args: cmd.args,
          cwd: run.workspacePath,
          exitCode: res.exitCode,
          signal: res.signal,
          aborted: res.aborted,
          timedOut: res.timedOut,
          threadId: res.threadId,
          tokensUsed: res.tokensUsed,
          eventCount: res.eventCount,
          stderr: res.stderrTail.slice(-4000),
          error: res.authError || res.apiError || res.spawnError
        }),
        { flag: 'wx', mode: 0o600 }
      )
    } catch { /* ignore if receipt exists */ }

    if (res.aborted) {
      if (res.partialText.trim()) {
        try {
          writeReportIfAbsent(
            step.reportPath,
            `<!-- reviewdock-fix-summary {"status":"blocked","filesChanged":0,"testsPassed":false} -->\n\n${res.partialText.trim()}\n`
          )
        } catch { /* ignore */ }
      }
      return {
        phase: 'stopped',
        executionMode: 'headless',
        launchSurface: 'headless',
        liveState: 'done',
        liveActivity: undefined,
        completedAt: Date.now(),
        ...(res.threadId ? { threadId: res.threadId } : {}),
        error: 'Stopped by user'
      }
    }
    if (res.authError || res.apiError || res.spawnError || res.timedOut) {
      return {
        phase: 'failed',
        executionMode: 'headless',
        launchSurface: 'headless',
        liveState: 'done',
        liveActivity: undefined,
        completedAt: Date.now(),
        ...(res.threadId ? { threadId: res.threadId } : {}),
        error: res.authError || res.apiError || res.spawnError || 'Headless self-fix timed out'
      }
    }

    const diskExists = fs.lstatSync(step.reportPath, { throwIfNoEntry: false })?.isFile()
    const outputText = res.finalText.trim()
    if (!diskExists && !outputText) {
      return {
        phase: 'failed',
        executionMode: 'headless',
        launchSurface: 'headless',
        liveState: 'done',
        liveActivity: undefined,
        completedAt: Date.now(),
        error: (res.stderrTail.trim() || `${step.agent} self-fix returned an empty summary`).slice(0, 600)
      }
    }
    if (outputText) {
      try { writeReportIfAbsent(step.reportPath, outputText + '\n') }
      catch (err) {
        return { phase: 'failed', executionMode: 'headless', launchSurface: 'headless', completedAt: Date.now(), error: 'Failed to write fix summary: ' + String(err) }
      }
    }
    const content = readTextPrefix(step.reportPath, MAX_REPORT_PARSE_BYTES) || outputText
    const parsedFix = parseFixSummaryMarkdown(content)
    return {
      phase: parsedFix.status === 'blocked' ? 'failed' : 'fixed',
      executionMode: 'headless',
      launchSurface: 'headless',
      liveState: 'done',
      liveActivity: undefined,
      completedAt: Date.now(),
      ...(res.threadId ? { threadId: res.threadId } : {}),
      ...(parsedFix.filesChanged !== undefined ? { filesChanged: parsedFix.filesChanged } : {}),
      ...(parsedFix.testsPassed !== undefined ? { testsPassed: parsedFix.testsPassed } : {}),
      ...(parsedFix.status === 'blocked' ? { error: `Fixer (${step.agent}) reported unresolved blockers` } : {})
    }
  }

  const devin = step.agent === 'devin'
  const args = devin
    ? ['-p', '--permission-mode', 'accept-edits']
    : ['agent', 'launch', '--environment', 'local', '--worktree', run.workspaceId, '--agent', step.agent]
  if (settings.model) args.push('--model', settings.model)
  if (settings.effort) args.push('--effort', settings.effort)
  if (!devin && run.autoCloseCompletedSessions !== false) args.push('--surface', 'terminal')
  const promptTitle = `[CR Fix R${run.round}] ${run.project}${run.branch ? ' (' + run.branch + ')' : ''}`
  if (devin) args.push('--prompt-file', specPath)
  else args.push('--prompt', `${promptTitle} — Read and execute the self-fix handoff spec file at ${specPath}`, '--json')
  const bin = devin ? 'devin' : resolveOrcaCliBin()
  const devinController = devin ? new AbortController() : undefined
  if (devinController) activeDevinControllers.set(devinControllerKey(run.runId + ':fix', step.agent), devinController)

  type ProcessFailure = Error & { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string }
  let stdout = '', stderr = '', failure: ProcessFailure | undefined
  try { ({ stdout, stderr } = await invoke(bin, args, run.workspacePath, devinController?.signal)) }
  catch (err) { failure = err as ProcessFailure; stdout = failure?.stdout || ''; stderr = failure?.stderr || '' }
  finally { if (devinController) activeDevinControllers.delete(devinControllerKey(run.runId + ':fix', step.agent)) }

  const code = failure ? (typeof failure.code === 'number' ? failure.code : undefined) : 0
  const evidence = path.join(run.reportDir, 'receipt-fix-' + step.agent + '.json')
  try {
    fs.writeFileSync(evidence, JSON.stringify({ bin, args, cwd: run.workspacePath, stdout, stderr, exitCode: code, error: failure?.message }), { flag: 'wx', mode: 0o600 })
  } catch { /* ignore if receipt already exists */ }

  if (failure) {
    if (devinController?.signal.aborted) {
      return { phase: 'stopped', completedAt: Date.now(), error: 'Stopped by user' }
    }
    const msg = devin && /not logged in|unauthenticated|authentication required/i.test(stdout + stderr)
      ? 'Run `devin auth login` in your terminal'
      : (stderr || failure.message).slice(0, 600)
    return { phase: 'failed', completedAt: Date.now(), error: msg }
  }

  if (!devin) {
    const receipt = parseLaunchReceipt(stdout || stderr)
    if (receipt.status === 'accepted') {
      return {
        executionMode: 'orcaTab',
        ...(receipt.launchRef ? { launchRef: receipt.launchRef } : {}),
        ...(receipt.launchSurface ? { launchSurface: receipt.launchSurface } : {}),
        ...(receipt.dispatchId ? { dispatchId: receipt.dispatchId } : {}),
        ...(receipt.operationId ? { operationId: receipt.operationId } : {})
      }
    }
    return {
      phase: 'failed',
      executionMode: 'orcaTab',
      completedAt: Date.now(),
      ...(receipt.launchRef ? { launchRef: receipt.launchRef } : {}),
      ...(receipt.launchSurface ? { launchSurface: receipt.launchSurface } : {}),
      ...(receipt.dispatchId ? { dispatchId: receipt.dispatchId } : {}),
      ...(receipt.operationId ? { operationId: receipt.operationId } : {}),
      error: receipt.error || 'Fix handoff delivery was not confirmed'
    }
  }

  if (!stdout.trim()) {
    return { phase: 'failed', completedAt: Date.now(), error: 'Devin fixer returned an empty summary' }
  }
  try {
    fs.writeFileSync(step.reportPath, stdout, { flag: 'wx', mode: 0o600 })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      return { phase: 'failed', completedAt: Date.now(), error: 'Failed to write fix summary: ' + String(err) }
    }
  }
  const parsedFix = parseFixSummaryMarkdown(stdout)
  return {
    phase: parsedFix.status === 'blocked' ? 'failed' : 'fixed',
    launchSurface: 'cli',
    completedAt: Date.now(),
    ...(parsedFix.filesChanged !== undefined ? { filesChanged: parsedFix.filesChanged } : {}),
    ...(parsedFix.testsPassed !== undefined ? { testsPassed: parsedFix.testsPassed } : {}),
    ...(parsedFix.status === 'blocked' ? { error: `Fixer (${step.agent}) reported unresolved blockers` } : {})
  }
}

async function launchQueuedFixStep(
  current: Run,
  stepIdx: number,
  config: CrConfig,
  catalog: CrCatalog,
  uiLocale: SupportedUiLocale,
  invoke: Execute,
  hasCustomExecute: boolean,
  runHeadless?: HeadlessRunner,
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
  fs.writeFileSync(specPath, specMarkdown, { flag: 'wx', mode: 0o600 })

  // Capture a non-invasive git tree snapshot before this fixer edits files so we can save fix-<agent>.patch afterwards.
  recordPreFixTreeSnapshot(current, step.agent)

  step.phase = 'fixing'
  step.startedAt = step.startedAt ?? Date.now()
  fix.fixer = step.agent
  fix.reportPath = step.reportPath
  delete fix.launchRef
  delete fix.dispatchId
  delete fix.operationId
  delete fix.liveState
  delete fix.liveUpdatedAt
  delete current.completedAt
  saveRun(current)
  notify?.(structuredClone(current))

  const settings = launchSettings(step.agent, config, catalog)
  const patch = await dispatchFixHandoff(current, step, specPath, specMarkdown, settings, invoke, {
    hasCustomExecute,
    runHeadless,
    onLiveUpdate: (livePatch) => {
      Object.assign(step, livePatch)
      if (livePatch.liveState) fix.liveState = livePatch.liveState
      if (livePatch.liveUpdatedAt) fix.liveUpdatedAt = livePatch.liveUpdatedAt
      try {
        saveRun(current)
        notify?.(structuredClone(current))
      } catch { /* ignore transient save contention */ }
    }
  })
  const reloaded = getRunStatus(current.clientRequestId) ?? current
  if (reloaded.fixHandoff && reloaded.fixHandoff.phase !== 'stopped') {
    const reloadedStep = reloaded.fixHandoff.queue?.[stepIdx]
    if (reloadedStep && reloadedStep.phase !== 'stopped') {
      Object.assign(reloadedStep, patch)
      if (patch.phase === 'fixed') {
        capturePostFixPatch(reloaded, reloadedStep)
      }
    }
    if (patch.launchRef) reloaded.fixHandoff.launchRef = patch.launchRef
    if (patch.dispatchId) reloaded.fixHandoff.dispatchId = patch.dispatchId
    if (patch.operationId) reloaded.fixHandoff.operationId = patch.operationId
    if (patch.filesChanged !== undefined) reloaded.fixHandoff.filesChanged = patch.filesChanged
    if (patch.testsPassed !== undefined) reloaded.fixHandoff.testsPassed = patch.testsPassed
    if (patch.phase === 'failed' || patch.phase === 'stopped') {
      reloaded.fixHandoff.phase = patch.phase
      reloaded.fixHandoff.completedAt = patch.completedAt ?? Date.now()
      reloaded.fixHandoff.error = patch.error
      reloaded.completedAt = reloaded.fixHandoff.completedAt
    } else if (patch.phase === 'fixed') {
      const hasMoreQueued = Boolean(reloaded.fixHandoff.queue?.some(s => s.phase === 'queued'))
      if (!hasMoreQueued) {
        reloaded.fixHandoff.phase = 'fixApplied'
        reloaded.fixHandoff.completedAt = patch.completedAt ?? Date.now()
      }
    }
    saveRun(reloaded)
    notify?.(structuredClone(reloaded))
  }
  return reloaded
}

export async function advanceAutoFixLoop(options: {
  run: Run | null
  workspace: FocusedWorkspaceInfo
  config: CrConfig
  catalog: CrCatalog
  uiLocale?: SupportedUiLocale
  execute?: Execute
  runHeadless?: HeadlessRunner
  notify?: (run: Run) => void
  onSettled?: (run: Run) => void
  now?: Date
  uuid?: () => string
}): Promise<Run | null> {
  const { run, workspace, config, catalog } = options
  if (!run || !run.allowDirectFixAndReReview || run.clientRequestId.startsWith('external-')) return run
  const uiLocale: SupportedUiLocale = options.uiLocale ?? 'en'
  const invoke = options.execute ?? execute
  const hasCustomExecute = Boolean(options.execute)
  const current = (await finalizeRunLifecycle({ run, uiLocale, execute: invoke, notify: options.notify })) ?? getRunStatus(run.clientRequestId)
  if (!current || current.stopRequestedAt) return current

  // Transition 1: Multi-agent audit settled -> build per-reviewer self-fix queue & launch step 0
  const plan = shouldTriggerMultiAgentFixHandoff(current)
  if (plan) {
    const claimPath = path.join(current.reportDir, '.fix-handoff.claim')
    try {
      fs.writeFileSync(claimPath, JSON.stringify({ fixQueue: plan.fixQueue, at: Date.now() }), { flag: 'wx', mode: 0o600 })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return current
      throw err
    }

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
    const afterStep0 = await launchQueuedFixStep(current, 0, config, catalog, uiLocale, invoke, hasCustomExecute, options.runHeadless, options.notify)
    // If step 0 completed synchronously (headless or Devin), advance immediately to next queued fixer or Round R+1!
    if (afterStep0.fixHandoff?.phase === 'fixApplied' ||
        (afterStep0.fixHandoff?.phase === 'fixing' && !afterStep0.fixHandoff.queue?.some(s => s.phase === 'fixing') && afterStep0.fixHandoff.queue?.some(s => s.phase === 'queued'))) {
      return advanceAutoFixLoop({ ...options, run: afterStep0 })
    }
    return afterStep0
  }

  // Transition 2: Current fixer finished 'fixed' and more reviewers remain queued -> launch next self-fixer sequentially
  if (current.fixHandoff && current.fixHandoff.phase === 'fixing' && Array.isArray(current.fixHandoff.queue) && !current.stopRequestedAt) {
    const activeExists = current.fixHandoff.queue.some(s => s.phase === 'fixing')
    const nextIdx = current.fixHandoff.queue.findIndex(s => s.phase === 'queued')
    if (!activeExists && nextIdx >= 0) {
      const stepClaim = path.join(current.reportDir, `.fix-handoff-step-${nextIdx}.claim`)
      try {
        fs.writeFileSync(stepClaim, JSON.stringify({ fixer: current.fixHandoff.queue[nextIdx].agent, at: Date.now() }), { flag: 'wx', mode: 0o600 })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') return current
        throw err
      }
      const afterNext = await launchQueuedFixStep(current, nextIdx, config, catalog, uiLocale, invoke, hasCustomExecute, options.runHeadless, options.notify)
      if (afterNext.fixHandoff?.phase === 'fixApplied' ||
          (afterNext.fixHandoff?.phase === 'fixing' && !afterNext.fixHandoff.queue?.some(s => s.phase === 'fixing') && afterNext.fixHandoff.queue?.some(s => s.phase === 'queued'))) {
        return advanceAutoFixLoop({ ...options, run: afterNext })
      }
      return afterNext
    }
  }

  // Transition 3: All queued self-fixers finished -> automatically launch Round R+1 peer cross-review!
  if (current.fixHandoff && current.fixHandoff.phase === 'fixApplied' && !current.stopRequestedAt) {
    const claimPath = path.join(current.reportDir, '.rereview.claim')
    try {
      fs.writeFileSync(claimPath, JSON.stringify({ nextRound: current.round + 1, at: Date.now() }), { flag: 'wx', mode: 0o600 })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        if (current.fixHandoff.nextClientRequestId) {
          return getRunStatus(current.fixHandoff.nextClientRequestId) ?? current
        }
        return current
      }
      throw err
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
      config: {
        ...config,
        reviewPolicy: {
          maxRounds: current.maxRounds,
          allowPassAtMaxRoundsWithoutMediumOrHigh: current.allowPassAtMaxRoundsWithoutMediumOrHigh,
          allowDirectFixAndReReview: true,
          autoCloseCompletedSessions: current.autoCloseCompletedSessions ?? config.reviewPolicy.autoCloseCompletedSessions,
          executionMode: current.executionMode ?? config.reviewPolicy.executionMode
        }
      },
      catalog,
      clientRequestId: nextClientRequestId,
      uiLocale,
      focus: current.focus,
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
        nextRound: current.round + 1
      },
      ...(options.execute ? { execute: options.execute } : {}),
      ...(options.runHeadless ? { runHeadless: options.runHeadless } : {}),
      notify: options.notify,
      onSettled: options.onSettled,
      now: options.now,
      uuid: options.uuid
    })
    current.fixHandoff.phase = 'reReviewTriggered'
    current.fixHandoff.reReviewers = reReviewers
    current.fixHandoff.nextRunId = nextRun.runId
    current.fixHandoff.nextClientRequestId = nextRun.clientRequestId
    current.completedAt = current.fixHandoff.completedAt ?? Date.now()
    const finalDocs = writeRunSummaryArtifacts(current, uiLocale)
    current.summaryDocPath = finalDocs.summaryDocPath
    current.historyDocPath = finalDocs.historyDocPath
    current.summaryUpdatedAt = Math.max(finalDocs.updatedAt, latestEvidenceTimestamp(current))
    saveRun(current)
    options.notify?.(structuredClone(nextRun))
    return nextRun
  }

  return current
}

async function dispatch(
  item: AgentResult,
  run: Run,
  settings: LaunchSettings,
  invoke: Execute,
  options: {
    hasCustomExecute: boolean
    runHeadless?: HeadlessRunner
    uiLocale: SupportedUiLocale
    onLiveUpdate?: (patch: Partial<AgentResult>) => void
  }
) {
  const spec = path.join(run.reportDir, 'spec-' + item.agent + '.md')
  const originLineup = run.originReviewers && run.originReviewers.length > 0 ? run.originReviewers : run.expected
  const isSingleDirectFix = Boolean(run.allowDirectFixAndReReview && originLineup.length === 1 && !run.fixedBy)
  const wantsHeadless = run.executionMode !== 'orcaTab' && (Boolean(options.runHeadless) || !options.hasCustomExecute)
  const headlessBin = wantsHeadless ? resolveHeadlessCliBin(item.agent) : null

  if (headlessBin || options.runHeadless) {
    const runner = options.runHeadless ?? runHeadlessSubprocess
    const bin = headlessBin ?? item.agent
    const specMarkdown = fs.readFileSync(spec, 'utf8')
    const lastMsgFile = item.agent === 'codex' ? path.join(run.reportDir, `.codex-last-${item.agent}.txt`) : undefined
    const cmd = buildHeadlessCommand({
      agent: item.agent,
      bin,
      mode: isSingleDirectFix ? 'fix' : 'audit',
      cwd: run.workspacePath,
      specPath: spec,
      specMarkdown,
      settings,
      lastMessageFile: lastMsgFile
    })
    const controller = new AbortController()
    let markSettled!: () => void
    const settled = new Promise<void>(ok => { markSettled = ok })
    const key = headlessKey(run.runId, item.agent, 'audit')
    activeHeadlessRuns.set(key, { controller, settled })

    options.onLiveUpdate?.({
      status: 'accepted',
      stage: 'promptDelivered',
      executionMode: 'headless',
      launchSurface: 'headless',
      liveState: 'working',
      liveActivity: isSingleDirectFix ? 'Auditing & fixing…' : 'Auditing in read-only sandbox…',
      liveUpdatedAt: Date.now()
    })

    let res: Awaited<ReturnType<HeadlessRunner>>
    try {
      res = await runner({
        command: cmd,
        cwd: run.workspacePath,
        signal: controller.signal,
        timeoutMs: item.agent === 'devin' ? 1800000 : 1500000,
        onProgress: (u) => {
          options.onLiveUpdate?.({
            status: 'accepted',
            stage: 'promptDelivered',
            executionMode: 'headless',
            launchSurface: 'headless',
            liveState: 'working',
            ...(u.activity ? { liveActivity: u.activity } : {}),
            ...(u.threadId ? { threadId: u.threadId } : {}),
            ...(u.tokensUsed !== undefined ? { tokensUsed: u.tokensUsed } : {}),
            streamEventCount: u.eventCount,
            liveUpdatedAt: Date.now()
          })
        }
      })
    } finally {
      activeHeadlessRuns.delete(key)
      markSettled()
      if (lastMsgFile) {
        try { fs.unlinkSync(lastMsgFile) } catch { /* ignore */ }
      }
    }

    const evidence = path.join(run.reportDir, 'receipt-' + item.agent + '.json')
    try {
      fs.writeFileSync(
        evidence,
        JSON.stringify({
          mode: 'headless',
          bin: cmd.bin,
          args: cmd.args,
          cwd: run.workspacePath,
          exitCode: res.exitCode,
          signal: res.signal,
          aborted: res.aborted,
          timedOut: res.timedOut,
          threadId: res.threadId,
          tokensUsed: res.tokensUsed,
          eventCount: res.eventCount,
          stderr: res.stderrTail.slice(-4000),
          error: res.authError || res.apiError || res.spawnError
        }),
        { flag: 'wx', mode: 0o600 }
      )
    } catch { /* ignore */ }

    if (res.aborted) {
      if (res.partialText.trim()) {
        try {
          const partialReport = formatAbortedPartialReport(item.agent, run.round, res.partialText, options.uiLocale)
          writeReportIfAbsent(item.reportPath, partialReport)
          const stat = fs.lstatSync(item.reportPath, { throwIfNoEntry: false })
          return {
            status: 'accepted' as const,
            stage: 'reportReady' as const,
            executionMode: 'headless' as const,
            launchSurface: 'headless' as const,
            liveState: 'done' as const,
            liveActivity: undefined,
            exitCode: res.exitCode ?? undefined,
            completedAt: stat ? Math.floor(stat.mtimeMs) : Date.now(),
            reportMtimeMs: stat ? Math.floor(stat.mtimeMs) : undefined,
            reportSize: stat?.size,
            findings: parseReviewReportSummary(partialReport),
            ...(res.threadId ? { threadId: res.threadId } : {}),
            ...(res.tokensUsed !== undefined ? { tokensUsed: res.tokensUsed } : {}),
            streamEventCount: res.eventCount
          }
        } catch { /* fall through to cancelled */ }
      }
      return {
        status: 'cancelled' as const,
        stage: 'cliExited' as const,
        executionMode: 'headless' as const,
        launchSurface: 'headless' as const,
        liveState: 'done' as const,
        liveActivity: undefined,
        exitCode: res.exitCode ?? undefined,
        completedAt: Date.now(),
        error: 'Stopped by user'
      }
    }

    if (res.authError || res.apiError || res.spawnError || res.timedOut) {
      return {
        status: 'failed' as const,
        stage: 'cliExited' as const,
        executionMode: 'headless' as const,
        launchSurface: 'headless' as const,
        liveState: 'done' as const,
        liveActivity: undefined,
        exitCode: res.exitCode ?? undefined,
        completedAt: Date.now(),
        ...(res.threadId ? { threadId: res.threadId } : {}),
        error: res.authError || res.apiError || res.spawnError || 'Headless review timed out',
        recovery: evidence
      }
    }

    const diskExists = fs.lstatSync(item.reportPath, { throwIfNoEntry: false })?.isFile()
    const outputText = res.finalText.trim()
    if (!diskExists && !outputText) {
      return {
        status: 'failed' as const,
        stage: 'cliExited' as const,
        executionMode: 'headless' as const,
        launchSurface: 'headless' as const,
        liveState: 'done' as const,
        liveActivity: undefined,
        exitCode: res.exitCode ?? undefined,
        completedAt: Date.now(),
        error: (res.stderrTail.trim() || `${item.agent} returned an empty review report`).slice(0, 1000),
        recovery: evidence
      }
    }

    if (outputText) {
      try { writeReportIfAbsent(item.reportPath, outputText + '\n') }
      catch (err) {
        return {
          status: 'failed' as const,
          stage: 'cliExited' as const,
          executionMode: 'headless' as const,
          launchSurface: 'headless' as const,
          liveState: 'done' as const,
          liveActivity: undefined,
          exitCode: res.exitCode ?? 0,
          error: 'Failed to write report: ' + String(err),
          recovery: evidence
        }
      }
    }
    const stat = fs.lstatSync(item.reportPath, { throwIfNoEntry: false })
    const savedContent = readTextPrefix(item.reportPath, MAX_REPORT_PARSE_BYTES) || outputText
    return {
      status: 'accepted' as const,
      stage: 'reportReady' as const,
      executionMode: 'headless' as const,
      launchSurface: 'headless' as const,
      liveState: 'done' as const,
      liveActivity: undefined,
      exitCode: res.exitCode ?? 0,
      completedAt: stat ? Math.floor(stat.mtimeMs) : Date.now(),
      reportMtimeMs: stat ? Math.floor(stat.mtimeMs) : undefined,
      reportSize: stat?.size,
      findings: parseReviewReportSummary(savedContent),
      ...(res.threadId ? { threadId: res.threadId } : {}),
      ...(res.tokensUsed !== undefined ? { tokensUsed: res.tokensUsed } : {}),
      streamEventCount: res.eventCount
    }
  }

  const devin = item.agent === 'devin'
  const args = devin ? ['-p', '--permission-mode', isSingleDirectFix ? 'accept-edits' : 'auto'] : ['agent', 'launch', '--environment', 'local', '--worktree', run.workspaceId, '--agent', item.agent]
  if (settings.model) args.push('--model', settings.model)
  if (settings.effort) args.push('--effort', settings.effort)
  if (!devin && run.autoCloseCompletedSessions !== false) args.push('--surface', 'terminal')
  const roundTag = run.round > 1 ? ` R${run.round}` : ''
  const promptTitle = `[CR${roundTag}] ${run.project}${run.branch ? ' (' + run.branch + ')' : ''}`
  const promptBody = isSingleDirectFix
    ? `${promptTitle} — Read and execute the code review & direct-fix spec file at ${spec}`
    : run.fixedBy
      ? `${promptTitle} — Read and execute the independent cross-review spec file at ${spec}`
      : `${promptTitle} — Read and execute the read-only review spec file at ${spec}`
  if (devin) args.push('--prompt-file', spec)
  else args.push('--prompt', promptBody, '--json')
  const bin = devin ? 'devin' : resolveOrcaCliBin()
  const devinController = devin ? new AbortController() : undefined
  if (devinController) activeDevinControllers.set(devinControllerKey(run.runId, item.agent), devinController)
  type ProcessFailure = Error & { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string }
  let stdout = '', stderr = '', failure: ProcessFailure | undefined
  try { ({ stdout, stderr } = await invoke(bin, args, run.workspacePath, devinController?.signal)) }
  catch (err) { failure = err as ProcessFailure; stdout = failure?.stdout || ''; stderr = failure?.stderr || '' }
  finally { if (devinController) activeDevinControllers.delete(devinControllerKey(run.runId, item.agent)) }
  const code = failure ? (typeof failure.code === 'number' ? failure.code : undefined) : 0
  const evidence = path.join(run.reportDir, 'receipt-' + item.agent + '.json')
  fs.writeFileSync(evidence, JSON.stringify({ bin, args, cwd: run.workspacePath, stdout, stderr, exitCode: code, error: failure?.message }), { flag: 'wx', mode: 0o600 })
  const receipt = parseLaunchReceipt(stdout || stderr)
  if (failure) {
    if (devinController?.signal.aborted) {
      return { status: 'cancelled' as const, stage: 'cliExited' as const, exitCode: code, error: 'Stopped by user' }
    }
    const timedOut = failure.killed || failure.signal || failure.code === 'ETIMEDOUT' || failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    const knownFailure = failure.code === 'ENOENT' || devin && !timedOut && code !== undefined ||
      !timedOut && /"code"\s*:\s*"(invalid_params|invalid_argument|incompatible_runtime|permission_denied)"/.test(stdout + stderr) && !receipt.operationId && !receipt.launchRef
    return { ...receipt, exitCode: code, status: knownFailure ? 'failed' : 'unknown', stage: devin && code !== undefined ? 'cliExited' : receipt.stage,
      error: devin && /not logged in|unauthenticated|authentication required/i.test(stdout + stderr) ? 'Run `devin auth login` in your terminal' : (stderr || failure.message).slice(0, 1000),
      recovery: receipt.recovery || evidence } as Partial<AgentResult>
  }
  if (!devin) return { ...receipt, executionMode: 'orcaTab' as const, exitCode: 0 }
  if (!stdout.trim()) return { status: 'failed' as const, stage: 'cliExited' as const, exitCode: 0, error: 'Devin returned an empty report' }
  try { fs.writeFileSync(item.reportPath, stdout, { flag: 'wx', mode: 0o600 }) }
  catch (err) { return { status: 'failed' as const, stage: 'cliExited' as const, exitCode: 0, error: 'Failed to write report: ' + String(err), recovery: evidence } }
  const stat = fs.lstatSync(item.reportPath, { throwIfNoEntry: false })
  return {
    status: 'accepted' as const,
    stage: 'reportReady' as const,
    executionMode: 'headless' as const,
    launchSurface: 'cli' as const,
    exitCode: 0,
    completedAt: stat ? Math.floor(stat.mtimeMs) : Date.now(),
    reportMtimeMs: stat ? Math.floor(stat.mtimeMs) : undefined,
    reportSize: stat?.size,
    findings: parseReviewReportSummary(stdout)
  }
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
  const scope = gitScope(valid.resolved)
  const nowDate = options.now || new Date()
  const nowMs = nowDate.getTime()
  const previousRun = latestWorkspaceRun(w, config.reviewPolicy.maxRounds)
  const round = handoffContext?.nextRound ?? resolveNextRound(previousRun, w, nowMs, options.resetRound)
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
  const run: Run = { runId, revision: 1, clientRequestId, round, startedAt: nowMs, reportDir: dir, project: name, workspaceId: w.workspaceId,
    workspacePath: valid.resolved, dispatchSettled: false, ownerPid: process.pid, hostId: w.hostId, kind: w.kind, branch: w.branch, focus: options.focus?.trim() || '',
    ...config.reviewPolicy, originReviewers,
    ...(handoffContext ? {
      fixedBy: handoffContext.fixedBy,
      fixedByAgents: handoffContext.fixedByAgents ?? [handoffContext.fixedBy],
      previousRunId: handoffContext.previousRunId
    } : {}),
    selectionSource: replacements.size ? 'authorizedSubstitute' : options.selection?.reviewers ? 'explicit' : 'configured', authorizedSubstitutes, expected: [...expected], actual: [], failed: [], reportsComplete: false, launched }
  const meta = path.join(dir, 'run-meta.json')
  const writeNew = (file: string, data: string) => fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 })
  for (const item of launched) writeNew(path.join(dir, 'spec-' + item.agent + '.md'), buildReviewSpecMarkdown(item.agent, run, scope, item.reportPath, uiLocale, handoffContext))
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
  let remaining = launched.length
  const save = () => {
    saveRun(run)
    options.notify?.(structuredClone(run))
  }
  for (const item of launched) {
    setImmediate(async () => {
      try {
        if (signal?.aborted) item.status = 'cancelled'
        else {
          item.effective = launchSettings(item.agent, config, options.catalog)
          item.status = 'unknown'
          item.stage = 'submitting'
          item.recovery = path.join(dir, 'receipt-' + item.agent + '.json')
          save()
          const patch = await dispatch(item, run, item.effective, options.execute || execute, {
            hasCustomExecute: Boolean(options.execute),
            runHeadless: options.runHeadless,
            uiLocale,
            onLiveUpdate: (livePatch) => {
              Object.assign(item, livePatch)
              try { save() } catch { /* ignore transient save contention */ }
            }
          })
          Object.assign(item, patch)
          if (item.stage === 'reportReady') {
            recomputeRunDedupedFindings(run)
          }
        }
      } catch (err) {
        item.error = String(err)
        item.status = 'unknown'
      } finally {
        run.dispatchSettled = --remaining === 0
        if (run.dispatchSettled) recomputeRunDedupedFindings(run)
        if (fs.existsSync(run.reportDir)) {
          try { save() } catch (saveError) { console.error('Failed to persist run state', run.runId, saveError) }
          if (run.dispatchSettled) {
            try { options.onSettled?.(structuredClone(run)) } catch { /* ignore */ }
          }
        }
      }
    })
  }
  return structuredClone(run)
}
