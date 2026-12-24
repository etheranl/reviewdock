import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { clearGitCommonDirCache, createDefaultConfig, getConfigPath, readConfigFile, writeConfig } from './config'
import type { CrReviewLaunchResult, ReviewerSlotId } from './protocol'
import {
  LEAD_CONFIRMATION_FILENAME,
  PREPARE_TRIAGE_SCRIPT_FILENAME,
  continueNextRound,
  getActiveCodexLaunchSlots,
  getActiveDevinLaunchSlots,
  getRunStatus,
  isIntraRoundPeerCrossReviewEnabled,
  isLeadConfirmationRequiredForRound,
  previewWorkspaceScope,
  previewWorkspaceScopeAsync,
  reconcileRunStatus,
  resolveGitScope,
  resolveGitScopeAsync,
  runMultiAgentReview,
  type FocusedWorkspaceInfo
} from './review-runner'
import * as main from './worker'

async function isolated(job: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-unified-review-')))
  const vars: Record<string, string> = {
    CR_MODEL_SWITCHER_CONFIG_PATH: path.join(dir, 'cr-models.json'),
    CR_MODEL_SWITCHER_REPORTS_DIR: path.join(dir, 'reports'),
    CR_MODEL_SWITCHER_SKIP_DISCOVERY: '1',
    CR_MODEL_SWITCHER_ORCA_BIN: path.join(dir, 'mock-orca'),
    GIT_CEILING_DIRECTORIES: process.cwd(),
    CR_MODEL_SWITCHER_REPORT_STABILITY_MS: '0',
    REVIEWDOCK_DEVIN_SESSIONS_DB: path.join(dir, 'no-devin.db'),
    CODEX_HOME: path.join(dir, 'no-codex'),
    REVIEWDOCK_UI_LOCALE: 'en'
  }
  const saved = new Map<string, string | undefined>()
  for (const k of Object.keys(vars)) saved.set(k, process.env[k])
  Object.assign(process.env, vars)
  clearGitCommonDirCache()
  try {
    await job(dir)
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    clearGitCommonDirCache()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function initGitRepo(dir: string, name = 'repo'): string {
  const proj = path.join(dir, name)
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', proj, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  git('init', '-b', 'main')
  fs.writeFileSync(path.join(proj, 'src', 'app.ts'), 'export function run(x: number) { return x * 2 }\n')
  git('add', '.')
  git('commit', '-m', 'init')
  return fs.realpathSync(proj)
}

function makeWorkspace(proj: string, id = 'wt-unified'): FocusedWorkspaceInfo {
  return {
    workspaceId: id,
    hostId: 'local',
    kind: 'worktree',
    path: proj,
    displayName: path.basename(proj),
    project: path.basename(proj),
    branch: 'main'
  }
}

function makeOrchestratedExec(proj: string, sessionId = 'chat-unified-1') {
  return async (_bin: string, args: string[]) => {
    const cmd = `${args[0] || ''} ${args[1] || ''}`.trim()
    if (cmd === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (cmd === 'agent list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { agents: [{ kind: 'chat', agent: 'codex', state: 'idle', orcaSessionId: sessionId, title: 'Design & Code', updatedAt: Date.now() }] }
        }),
        stderr: ''
      }
    }
    if (cmd === 'worktree ps') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              {
                worktreeId: 'wt-unified',
                path: proj,
                hostId: 'local',
                agents: [{ orcaSessionId: sessionId, agentType: 'codex', conversationName: 'Design & Code', updatedAt: Date.now(), activity: { listed: true, sortAt: Date.now() } }]
              }
            ]
          }
        }),
        stderr: ''
      }
    }
    if (cmd === 'agent send') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { status: 'accepted', receipt: { requestId: `req-${randomUUID().slice(0, 8)}`, orcaSessionId: sessionId, delivery: 'immediate' } }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', launchRef: `orca_session_id:${sessionId}`, launchSurface: 'chat' } }), stderr: '' }
  }
}

async function waitForSettled(reqId: string): Promise<CrReviewLaunchResult> {
  for (let i = 0; i < 80; i++) {
    const r = getRunStatus(reqId)
    if (r?.dispatchSettled) return r
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw Error(`Timed out waiting for run ${reqId} to settle`)
}

function makeReport(opts: {
  round: number
  verdict: 'PASS' | 'PASS_WITH_NOTES' | 'BLOCKED'
  findings?: Array<{ severity: 'high' | 'medium' | 'low' | 'info'; file: string; line: number; title: string; evidence?: string }>
  crossReview?: { round: number; converged: boolean; agreements: string[]; disagreements: string[]; additions: string[] }
}): string {
  const list = opts.findings ?? []
  const high = list.filter(f => f.severity === 'high').length
  const medium = list.filter(f => f.severity === 'medium').length
  const low = list.filter(f => f.severity === 'low').length
  const info = list.filter(f => f.severity === 'info').length
  const lines = [
    `<!-- reviewdock-summary ${JSON.stringify({ round: opts.round, verdict: opts.verdict, high, medium, low, info })} -->`,
    `# Review Round ${opts.round}`
  ]
  if (list.length > 0) {
    lines.push('```reviewdock-findings', JSON.stringify(list), '```')
  }
  if (opts.crossReview) {
    lines.push('```reviewdock-cross-review', JSON.stringify(opts.crossReview), '```')
  }
  return lines.join('\n') + '\n'
}

test('Unified Stream 1: conversation scope + clean-repo auto fallback + unified rubric + legacy reviewMode backward compatibility', () => isolated(async (dir) => {
  const repo = initGitRepo(dir, 'unified-scope')
  const nonGit = path.join(dir, 'plain-notes')
  fs.mkdirSync(nonGit, { recursive: true })

  // 1. Clean Git repo: auto falls back cleanly to conversation; explicit conversation works on clean & dirty repos
  const cleanAutoSync = resolveGitScope(repo, 'auto')
  const cleanAutoAsync = await resolveGitScopeAsync(repo, 'auto')
  assert.equal(cleanAutoSync.preview.effectiveMode, 'conversation')
  assert.equal(cleanAutoAsync.preview.effectiveMode, 'conversation')
  assert.match(cleanAutoSync.preview.summary, /clean workspace/i)

  const explicitConvClean = resolveGitScope(repo, 'conversation')
  assert.equal(explicitConvClean.preview.requestedMode, 'conversation')
  assert.equal(explicitConvClean.preview.effectiveMode, 'conversation')
  assert.equal(explicitConvClean.preview.isGit, true)

  // Non-Git folder: auto and conversation both resolve cleanly to conversation
  assert.equal(previewWorkspaceScope(nonGit, 'auto').effectiveMode, 'conversation')
  assert.equal((await previewWorkspaceScopeAsync(nonGit, 'conversation')).effectiveMode, 'conversation')

  // Dirty Git repo: auto reviews uncommitted code changes, while explicit conversation still targets conversation/proposal!
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function run(x: number) { return x * 3 }\n')
  const dirtyAuto = resolveGitScope(repo, 'auto')
  assert.equal(dirtyAuto.preview.effectiveMode, 'uncommitted')
  const dirtyConv = resolveGitScope(repo, 'conversation')
  assert.equal(dirtyConv.preview.effectiveMode, 'conversation')

  // Explicit empty code scope still keeps its honest empty-diff guard (clean repo)
  const cleanRepo2 = initGitRepo(dir, 'clean-guard')
  assert.equal(resolveGitScope(cleanRepo2, 'uncommitted').preview.uncommittedCount, 0)

  // 2. Unified rubric + Step 0 proposal-brief.md extraction in conversation scope specs
  const ws = makeWorkspace(repo, 'wt-unified')
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex']
  cfg.reviewPolicy.reviewScope = 'conversation'
  cfg.reviewPolicy.autoFixAndReReview = false
  const reqId = `unified-conv-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: reqId,
    scope: 'conversation',
    dispatchMode: 'orchestrated',
    resetRound: true,
    execute: makeOrchestratedExec(repo)
  })
  const run = await waitForSettled(reqId)
  const reviewerSpec = fs.readFileSync(path.join(run.reportDir, 'spec-codex.md'), 'utf8')
  const coordSpec = fs.readFileSync(path.join(run.reportDir, 'coordinator-spec.md'), 'utf8')
  assert.ok(reviewerSpec.includes('Unified Review Rubric'), 'reviewer spec must inspect both implementation correctness and architectural/design quality')
  assert.ok(reviewerSpec.includes('proposal-brief.md'), 'conversation scope reviewer spec must instruct reading proposal-brief.md')
  assert.ok(coordSpec.includes('proposal-brief.md'), 'conversation scope coordinator spec must include Step 0 proposal-brief.md extraction')

  // 3. Legacy ~/.orca/cr-models.json containing reviewMode: "architecture" + cr.setReviewMode RPC backward compatibility
  const cfgPath = getConfigPath()
  const initDisk = readConfigFile(cfgPath)
  const legacyCfg = createDefaultConfig()
  legacyCfg.reviewMode = 'architecture'
  legacyCfg.reviewPolicy.reviewScope = 'conversation'
  writeConfig(legacyCfg, initDisk.etag, cfgPath)

  const host = mockHost()
  host.respond('workspace.readContext', () => ({ workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] }))
  host.respond('workspace.list', () => ({
    workspaces: [{ id: ws.workspaceId, name: ws.displayName, path: repo, kind: 'worktree', hostId: 'local', project: ws.project, branch: ws.branch }],
    truncated: false
  }))
  const worker = await mountWorker(main, { host })
  try {
    const state = await worker.request('cr.getState')
    assert.equal(state.config.reviewMode, 'architecture', 'legacy reviewMode: architecture loads cleanly')
    assert.equal(state.config.reviewPolicy.reviewScope, 'conversation', 'conversation scope survives config round-trip')
    const switched = await worker.request('cr.setReviewMode', { reviewMode: 'code' })
    assert.equal(switched.config.reviewMode, 'code', 'legacy cr.setReviewMode RPC stays backward-compatible')
  } finally {
    await worker.deactivate()
  }
}))

test('Unified Stream 2: Automatic convergence rule (no-Lead -> auto cross-review on Code & Conversation + R1/R2 live Lead toggle + hooks; Lead -> Lead only; 1 reviewer -> neither)', () => isolated(async (dir) => {
  const repo = initGitRepo(dir, 'auto-conv-rule')
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function run(x: number) { if (x < 0) return -1; return x * 2 }\n')
  const ws = makeWorkspace(repo, 'wt-unified')
  const catalog = discoverCatalog(true)
  catalog.agents.codex = [
    {
      id: 'gpt-5.4',
      label: 'gpt-5.4',
      efforts: [{ value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }],
      speeds: [{ value: 'fast', label: 'Fast', kind: 'serviceTier', serviceTier: 'priority' }]
    }
  ]
  catalog.agents.devin = [
    {
      id: 'claude-opus-4-6',
      label: 'Claude Opus 4.6',
      vendor: 'Anthropic',
      family: 'Claude Opus 4.6'
    }
  ]

  // Case A: Single reviewer -> neither Lead nor peer cross-review
  const cfgSingle = createDefaultConfig()
  cfgSingle.reviewers = ['codex']
  cfgSingle.leadReviewer = 'codex'
  cfgSingle.reviewPolicy.autoFixAndReReview = false
  const singleReq = `unified-single-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfgSingle,
    catalog,
    clientRequestId: singleReq,
    dispatchMode: 'orchestrated',
    resetRound: true,
    execute: makeOrchestratedExec(repo)
  })
  let singleRun = await waitForSettled(singleReq)
  assert.equal(isIntraRoundPeerCrossReviewEnabled(singleRun), false)
  assert.equal(isLeadConfirmationRequiredForRound(singleRun), false)
  fs.writeFileSync(path.join(singleRun.reportDir, 'codex-review.md'), makeReport({ round: 1, verdict: 'PASS' }))
  singleRun = reconcileRunStatus(singleReq)!
  assert.equal(singleRun.architectureCrossReview, undefined)
  assert.equal(singleRun.leadConfirmation, undefined)
  assert.equal(singleRun.gate?.verdict, 'PASS')

  // Case B: >= 2 reviewers WITHOUT Lead on CODE scope (`uncommitted`) -> automatic intra-round peer cross-review + Devin & Codex Fast hooks!
  const cfgNoLeadCode = createDefaultConfig()
  cfgNoLeadCode.reviewMode = 'code'
  cfgNoLeadCode.reviewers = ['codex', 'devin']
  cfgNoLeadCode.leadReviewer = undefined
  cfgNoLeadCode.agents.codex = { model: 'gpt-5.4', effort: 'high', speed: 'fast', fast: true, serviceTier: 'priority', followLatest: false }
  cfgNoLeadCode.agents.devin = { vendor: 'Anthropic', family: 'Claude Opus 4.6', model: 'claude-opus-4-6', followLatest: false }
  cfgNoLeadCode.reviewPolicy.reviewScope = 'uncommitted'
  cfgNoLeadCode.reviewPolicy.autoFixAndReReview = false
  cfgNoLeadCode.reviewPolicy.maxRounds = 3

  const codeCrossReq = `unified-code-cross-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfgNoLeadCode,
    catalog,
    clientRequestId: codeCrossReq,
    scope: 'uncommitted',
    dispatchMode: 'orchestrated',
    resetRound: true,
    execute: makeOrchestratedExec(repo)
  })
  let codeCrossRun = await waitForSettled(codeCrossReq)
  assert.equal(isIntraRoundPeerCrossReviewEnabled(codeCrossRun), true, 'Code scope >=2 reviewers without Lead enables automatic peer cross-review')
  assert.equal(isLeadConfirmationRequiredForRound(codeCrossRun), false)

  // R1.1 independent reports land -> holds at awaitingCrossReview, Devin & Codex Fast hooks stay active for spec-cross-*!
  fs.writeFileSync(
    path.join(codeCrossRun.reportDir, 'codex-review.md'),
    makeReport({ round: 1, verdict: 'BLOCKED', findings: [{ severity: 'high', file: 'src/app.ts', line: 1, title: 'Negative input sentinel', evidence: 'run(-1) returns -1' }] })
  )
  fs.writeFileSync(path.join(codeCrossRun.reportDir, 'devin-review.md'), makeReport({ round: 1, verdict: 'PASS' }))
  codeCrossRun = reconcileRunStatus(codeCrossReq)!
  assert.equal(codeCrossRun.architectureCrossReview?.phase, 'awaitingCrossReview')
  assert.equal(codeCrossRun.gate?.verdict, 'IN_PROGRESS')
  assert.equal(codeCrossRun.gate?.reason, 'crossReviewing')

  const activeDevinCross = getActiveDevinLaunchSlots(ws.workspaceId)
  const activeCodexCross = getActiveCodexLaunchSlots(ws.workspaceId, catalog)
  assert.ok(activeDevinCross?.slots.some(s => s.slotId === 'devin' && s.model === 'claude-opus-4-6'), 'Devin hook active during Code-scope crossReviewing')
  assert.ok(activeCodexCross?.slots.some(s => s.slotId === 'codex' && s.serviceTier === 'priority'), 'Codex Fast hook active during Code-scope crossReviewing')

  const triageR11 = JSON.parse(
    execFileSync(process.execPath, [path.join(codeCrossRun.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME), '--dir', codeCrossRun.reportDir], { encoding: 'utf8' })
  )
  assert.equal(triageR11.architectureCrossReview.action, 'run-intra-round-cross-review')

  // R1.2 peer cross-review reports land -> settles BLOCKED (read-only pause) without needing Lead
  fs.writeFileSync(
    path.join(codeCrossRun.reportDir, 'codex-cross-review.md'),
    makeReport({ round: 1, verdict: 'BLOCKED', crossReview: { round: 1, converged: true, agreements: ['Fix negative sentinel'], disagreements: [], additions: [] } })
  )
  fs.writeFileSync(
    path.join(codeCrossRun.reportDir, 'devin-cross-review.md'),
    makeReport({ round: 1, verdict: 'PASS', crossReview: { round: 1, converged: true, agreements: ['Fix negative sentinel'], disagreements: [], additions: [] } })
  )
  codeCrossRun = reconcileRunStatus(codeCrossReq)!
  assert.equal(codeCrossRun.architectureCrossReview?.phase, 'converged')
  assert.equal(codeCrossRun.gate?.verdict, 'BLOCKED')
  assert.equal(codeCrossRun.canContinueNextRound, true)

  // Case C: Live Item #112 Lead Toggle on Round 2 continuation — ADD Lead (`codex`) for Round 2 -> automatically switches from cross-review to Lead curation!
  const cfgR2WithLead = structuredClone(cfgNoLeadCode)
  cfgR2WithLead.leadReviewer = 'codex' as ReviewerSlotId
  const r2WithLead = await continueNextRound({
    run: codeCrossRun,
    config: cfgR2WithLead,
    catalog,
    ownerNote: 'Fixed negative sentinel; please verify with Lead.',
    execute: makeOrchestratedExec(repo)
  })
  assert.equal(r2WithLead.round, 2)
  assert.equal(isIntraRoundPeerCrossReviewEnabled(r2WithLead), false, 'Adding Lead on R2 disables peer cross-review')
  assert.equal(isLeadConfirmationRequiredForRound(r2WithLead), true, 'Adding Lead on R2 enables Lead curation')
  const r2LeadCoordSpec = fs.readFileSync(path.join(codeCrossRun.reportDir, 'coordinator-continue-readonly-r2.md'), 'utf8')
  assert.equal(r2LeadCoordSpec.includes('Intra-Round Peer Cross-Review'), false)
  assert.ok(r2LeadCoordSpec.includes('Lead Reviewer Curation & Confirmation'))

  // Settle R2 with Lead (no *-cross-review.md needed!)
  fs.writeFileSync(path.join(codeCrossRun.reportDir, 'round-2', 'codex-review.md'), makeReport({ round: 2, verdict: 'PASS' }))
  fs.writeFileSync(path.join(codeCrossRun.reportDir, 'round-2', 'devin-review.md'), makeReport({ round: 2, verdict: 'PASS' }))
  let r2Mid = reconcileRunStatus(r2WithLead.clientRequestId)!
  assert.equal(r2Mid.architectureCrossReview, undefined)
  assert.equal(r2Mid.gate?.verdict, 'IN_PROGRESS')
  assert.equal(r2Mid.gate?.reason, 'leadConfirming')

  fs.writeFileSync(
    path.join(codeCrossRun.reportDir, 'round-2', LEAD_CONFIRMATION_FILENAME),
    '# Lead R2\n```reviewdock-lead-confirmation\n{"round":2,"leadSlotId":"codex","summary":"Verified clean","decisions":[]}\n```\n'
  )
  execFileSync(process.execPath, [path.join(codeCrossRun.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME), '--dir', path.join(codeCrossRun.reportDir, 'round-2'), '--apply-lead'], { encoding: 'utf8' })
  r2Mid = reconcileRunStatus(r2WithLead.clientRequestId)!
  assert.equal(r2Mid.leadConfirmation?.phase, 'confirmed')
  assert.equal(r2Mid.canContinueNextRound, true)

  // Case D: Live Item #112 Lead Toggle on Round 3 continuation — REMOVE Lead -> automatically re-enables intra-round peer cross-review on Round 3!
  const cfgR3NoLead = structuredClone(cfgR2WithLead)
  cfgR3NoLead.leadReviewer = undefined
  const r3NoLead = await continueNextRound({
    run: r2Mid,
    config: cfgR3NoLead,
    catalog,
    ownerNote: 'Double check edge cases via peer cross-review.',
    execute: makeOrchestratedExec(repo)
  })
  assert.equal(r3NoLead.round, 3)
  assert.equal(isIntraRoundPeerCrossReviewEnabled(r3NoLead), true, 'Removing Lead on R3 re-enables automatic peer cross-review')
  assert.equal(isLeadConfirmationRequiredForRound(r3NoLead), false)
  const r3CrossCoordSpec = fs.readFileSync(path.join(codeCrossRun.reportDir, 'coordinator-continue-readonly-r3.md'), 'utf8')
  assert.ok(r3CrossCoordSpec.includes('Intra-Round Peer Cross-Review'))
  assert.equal(r3CrossCoordSpec.includes('Lead Reviewer Curation & Confirmation'), false)
}))
