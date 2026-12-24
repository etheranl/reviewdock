import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { mockHost, mountWorker } from 'orca/testing'
import { createDefaultConfig, getConfigPath, readConfigFile, writeConfig } from './config'
import { discoverCatalog } from './catalog'
import * as main from './worker'
import type { CrCatalog, CrReviewLaunchResult } from './protocol'
import {
  buildCoordinatorSpecMarkdown,
  buildReadOnlyContinuationCoordinatorSpecMarkdown,
  buildRunSummaryMarkdown,
  continueFixAndReReview,
  continueNextRound,
  evaluateContinueFixAndReReview,
  evaluateContinueNextRound,
  evaluateGate,
  getActiveCodexLaunchSlots,
  getActiveDevinLaunchSlots,
  getRunStatus,
  isLeadConfirmationRequiredForRound,
  LEAD_CONFIRMATION_FILENAME,
  MAX_OWNER_NOTE_BYTES,
  mutateRunMeta,
  needsMoreCycles,
  normalizeOwnerContinueNote,
  PREPARE_TRIAGE_SCRIPT_FILENAME,
  readFindingsLedger,
  readRunReportDocument,
  reapplyFixerPatch,
  reconcileRunStatus,
  resolveEffectiveMaxRounds,
  resolveFixPlan,
  revertFixerPatch,
  runMultiAgentReview,
  setRunFindingDecision,
  stopActiveReview,
  writeCoordinatorState,
  writeRunSummaryArtifacts,
  type FocusedWorkspaceInfo
} from './review-runner'

async function isolated(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-arch-loop-')))
  const vars: Record<string, string> = {
    CR_MODEL_SWITCHER_REPORTS_DIR: path.join(dir, 'reports'),
    CR_MODEL_SWITCHER_CONFIG_PATH: path.join(dir, 'cr-models.json'),
    CR_MODEL_SWITCHER_SKIP_DISCOVERY: '1',
    GIT_CEILING_DIRECTORIES: process.cwd(),
    CR_MODEL_SWITCHER_REPORT_STABILITY_MS: '0',
    REVIEWDOCK_DEVIN_SESSIONS_DB: path.join(dir, 'no-devin.db'),
    CODEX_HOME: path.join(dir, 'no-codex'),
    REVIEWDOCK_UI_LOCALE: 'en'
  }
  const saved = new Map<string, string | undefined>()
  for (const k of Object.keys(vars)) saved.set(k, process.env[k])
  Object.assign(process.env, vars)
  try {
    await fn(dir)
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function initGitRepo(root: string, name = 'arch-loop-repo'): string {
  const repo = path.join(root, name)
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'service.ts'), 'export function processOrder(x: number) { return x + 1 }\n')
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }, stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim()
  git('init', '-b', 'main')
  git('add', '.')
  git('commit', '-m', 'init')
  return fs.realpathSync(repo)
}

function makeWorkspace(repoPath: string, id = 'wt-arch-loop', extra?: Partial<FocusedWorkspaceInfo>): FocusedWorkspaceInfo {
  return {
    workspaceId: id,
    path: repoPath,
    displayName: path.basename(repoPath),
    project: path.basename(repoPath),
    branch: 'main',
    kind: 'worktree',
    hostId: 'local',
    ...extra
  }
}

function makeOrchestratedExec(repoPath: string, sessionId = 'sess-arch-coord') {
  return async (_bin: string, args: string[]) => {
    if (args[0] === 'terminal' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { agents: [{ kind: 'chat', agent: 'claude', orcaSessionId: sessionId, title: 'Design Chat' }] }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [{
              worktreeId: 'wt-arch-loop',
              hostId: 'local',
              path: repoPath,
              agents: [{ orcaSessionId: sessionId, activity: { listed: true, title: 'Design Chat' } }]
            }]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { status: 'accepted', receipt: { orcaSessionId: `orca_session_id:${sessionId}`, requestId: 'req-send', delivery: 'delivered' } }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { status: 'accepted', launchRef: `orca_session_id:${sessionId}`, launchSurface: 'chat' }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
  }
}

async function waitForSettled(clientRequestId: string): Promise<CrReviewLaunchResult> {
  for (let i = 0; i < 80; i++) {
    const cur = getRunStatus(clientRequestId)
    if (cur?.dispatchSettled) return cur
    await new Promise(r => setTimeout(r, 15))
  }
  throw Error(`Run ${clientRequestId} did not settle in time`)
}

function makeReport(opts: {
  round: number
  verdict: 'PASS' | 'PASS_WITH_NOTES' | 'BLOCKED'
  findings?: Array<{ severity: 'high' | 'medium' | 'low'; file: string; line: number; title: string; detail?: string; evidence?: string }>
  crossReview?: Record<string, unknown>
}): string {
  const f = opts.findings ?? []
  const high = f.filter(x => x.severity === 'high').length
  const medium = f.filter(x => x.severity === 'medium').length
  const low = f.filter(x => x.severity === 'low').length
  const lines = [
    `<!-- reviewdock-summary {"round":${opts.round},"verdict":"${opts.verdict}","high":${high},"medium":${medium},"low":${low},"info":0} -->`,
    `# Review Round ${opts.round}`
  ]
  if (f.length > 0) {
    lines.push('```reviewdock-findings', JSON.stringify(f, null, 2), '```')
  }
  if (opts.crossReview) {
    lines.push('```reviewdock-cross-review', JSON.stringify(opts.crossReview, null, 2), '```')
  }
  return lines.join('\n') + '\n'
}

// ── Test 1: Unified Single-Round Automatic Convergence (no-Lead -> r.1 + r.2 cross-review + hooks + stop; with-Lead -> r.1 + Lead, skips cross-review) ──
test('Arch Round Loop 1: Single round runs r.1 independent -> r.2 intra-round cross-review when no Lead (with Devin/Codex hooks & stop), and skips cross-review when Lead is selected', () => isolated(async (dir) => {
  const repo = initGitRepo(dir, 'arch-intra-round')
  const ws = makeWorkspace(repo)
  const catalog = discoverCatalog(true)
  catalog.agents.codex = [
    {
      id: 'gpt-5.4',
      label: 'gpt-5.4',
      efforts: [{ value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }],
      speeds: [{ value: 'fast', label: 'Fast', kind: 'serviceTier', serviceTier: 'priority' }]
    }
  ]
  // Part A: 3 reviewers WITHOUT Lead -> automatic r.1 independent -> r.2 intra-round peer cross-review
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex', 'claude', 'devin']
  cfg.leadReviewer = undefined
  cfg.agents.codex.model = 'gpt-5.4'
  cfg.agents.codex.speed = 'fast'
  cfg.agents.devin.model = 'claude-opus-4-6'
  cfg.reviewPolicy.maxRounds = 3
  cfg.reviewPolicy.autoFixAndReReview = false
  cfg.reviewPolicy.allowDirectFixAndReReview = false

  const reqId = `arch-intra-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: reqId,
    mode: 'architecture',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 45_000),
    execute: makeOrchestratedExec(repo)
  })
  let run = await waitForSettled(reqId)
  assert.equal(run.round, 1)
  assert.equal(run.maxRounds, 3)

  // Active Devin & Codex hooks resolve spec-cross-<slot>.md during Round 1.2!
  const devinSlots = getActiveDevinLaunchSlots(ws.workspaceId)
  const codexSlots = getActiveCodexLaunchSlots(ws.workspaceId, catalog)
  assert.ok(devinSlots && devinSlots.slots.some(s => s.slotId === 'devin'), 'active Devin hook must resolve devin slot for spec-cross-devin.md')
  assert.ok(codexSlots && codexSlots.slots.some(s => s.slotId === 'codex' && s.serviceTier === 'priority'), 'active Codex hook must resolve fast codex slot')

  // Sub-phase 1.1: Independent reports land -> MUST hold at awaitingCrossReview!
  fs.writeFileSync(
    path.join(run.reportDir, 'codex-review.md'),
    makeReport({
      round: 1,
      verdict: 'BLOCKED',
      findings: [{ severity: 'high', file: 'src/service.ts', line: 1, title: 'Missing idempotency key on order write', evidence: 'Retries duplicate orders' }]
    })
  )
  fs.writeFileSync(
    path.join(run.reportDir, 'claude-review.md'),
    makeReport({
      round: 1,
      verdict: 'PASS_WITH_NOTES',
      findings: [{ severity: 'low', file: 'src/service.ts', line: 1, title: 'Document retry backoff' }]
    })
  )
  fs.writeFileSync(
    path.join(run.reportDir, 'devin-review.md'),
    makeReport({
      round: 1,
      verdict: 'PASS',
      findings: []
    })
  )

  run = reconcileRunStatus(reqId)!
  assert.equal(run.architectureCrossReview?.intraRound, true)
  assert.equal(run.architectureCrossReview?.phase, 'awaitingCrossReview')
  assert.equal(run.gate?.verdict, 'IN_PROGRESS')
  assert.equal(run.gate?.reason, 'crossReviewing')
  assert.equal(isLeadConfirmationRequiredForRound(run), false, 'no Lead selected -> cross-review only')

  const triageAfterR11 = JSON.parse(
    execFileSync(process.execPath, [path.join(run.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME), '--dir', run.reportDir], { encoding: 'utf8' })
  )
  assert.equal(triageAfterR11.architectureCrossReview.action, 'run-intra-round-cross-review')
  assert.ok(!triageAfterR11.leadConfirmationRequired)

  // Sub-phase 1.2: Peer cross-review reports land INSIDE Round 1 (merging a new medium finding surfaced during cross-review!)
  fs.writeFileSync(
    path.join(run.reportDir, 'codex-cross-review.md'),
    makeReport({
      round: 1,
      verdict: 'BLOCKED',
      crossReview: { round: 1, converged: true, agreements: ['Add idempotency key'], disagreements: [], additions: [] }
    })
  )
  fs.writeFileSync(
    path.join(run.reportDir, 'claude-cross-review.md'),
    makeReport({
      round: 1,
      verdict: 'BLOCKED',
      findings: [{ severity: 'medium', file: 'docs/rpc-timeout.md', line: 0, title: 'Downstream RPC lacks circuit-breaker timeout budget', evidence: 'Worker pool exhausts under stall' }],
      crossReview: { round: 1, converged: true, agreements: ['Add idempotency key'], disagreements: [], additions: ['Bound downstream timeout'] }
    })
  )
  fs.writeFileSync(
    path.join(run.reportDir, 'devin-cross-review.md'),
    makeReport({
      round: 1,
      verdict: 'PASS',
      crossReview: { round: 1, converged: true, agreements: ['Add idempotency key', 'Bound downstream timeout'], disagreements: [], additions: [] }
    })
  )

  const triageAfterR12 = JSON.parse(
    execFileSync(process.execPath, [path.join(run.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME), '--dir', run.reportDir], { encoding: 'utf8' })
  )
  assert.equal(triageAfterR12.architectureCrossReview.intraRound, true)
  assert.equal(triageAfterR12.architectureCrossReview.action, 'synthesize-converged')
  assert.ok(!triageAfterR12.leadConfirmationRequired)
  const ledgerAfterR12 = readFindingsLedger(run.reportDir)!
  assert.equal(ledgerAfterR12.entries.length, 3, 'r.2 cross-review finding must be merged into shared ledger')

  run = reconcileRunStatus(reqId)!
  assert.equal(run.round, 1)
  assert.equal(run.architectureCrossReview?.phase, 'converged')
  assert.equal(run.gate?.verdict, 'BLOCKED')
  assert.equal(run.canContinueNextRound, true, 'Settled read-only run offers Continue to Round 2')

  // Part B: 2+ reviewers WITH Lead -> skips intra-round peer cross-review, goes directly from r.1 to Lead curation!
  const cfgLead = structuredClone(cfg)
  cfgLead.reviewers = ['codex', 'claude']
  cfgLead.leadReviewer = 'codex'
  const leadReqId = `arch-lead-no-cross-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfgLead,
    catalog,
    clientRequestId: leadReqId,
    mode: 'architecture',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 30_000),
    execute: makeOrchestratedExec(repo)
  })
  let leadRun = await waitForSettled(leadReqId)
  fs.writeFileSync(
    path.join(leadRun.reportDir, 'codex-review.md'),
    makeReport({
      round: 1,
      verdict: 'BLOCKED',
      findings: [{ severity: 'high', file: 'src/service.ts', line: 1, title: 'Missing idempotency key on order write', evidence: 'Retries duplicate orders' }]
    })
  )
  fs.writeFileSync(path.join(leadRun.reportDir, 'claude-review.md'), makeReport({ round: 1, verdict: 'PASS' }))
  const triageLeadR1 = JSON.parse(
    execFileSync(process.execPath, [path.join(leadRun.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME), '--dir', leadRun.reportDir], { encoding: 'utf8' })
  )
  assert.equal(triageLeadR1.architectureCrossReview, undefined, 'Lead selected -> NO intra-round peer cross-review')
  assert.equal(triageLeadR1.leadConfirmationRequired, true, 'Lead curation runs directly after r.1')
  leadRun = reconcileRunStatus(leadReqId)!
  assert.equal(leadRun.architectureCrossReview, undefined)
  assert.equal(leadRun.gate?.verdict, 'IN_PROGRESS')
  assert.equal(leadRun.gate?.reason, 'leadConfirming')

  fs.writeFileSync(
    path.join(leadRun.reportDir, LEAD_CONFIRMATION_FILENAME),
    [
      '# Lead Curation Round 1',
      '```reviewdock-lead-confirmation',
      JSON.stringify({
        round: 1,
        leadSlotId: 'codex',
        summary: 'Confirmed idempotency key (#1).',
        priorityOrder: ['RD-001'],
        decisions: [{ issueId: 'RD-001', decision: 'confirmed', rank: 1, reason: 'Critical write safety' }],
        architectureRecommendation: {
          confirmedOptimizations: ['Enforce idempotency key'],
          adjudicatedDisagreements: [],
          rejectedProposals: [],
          remainingTradeOffs: []
        }
      }, null, 2),
      '```'
    ].join('\n')
  )
  const triageLeadApplied = JSON.parse(
    execFileSync(process.execPath, [path.join(leadRun.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME), '--dir', leadRun.reportDir, '--apply-lead'], { encoding: 'utf8' })
  )
  assert.equal(triageLeadApplied.leadConfirmationStatus, 'confirmed')
  leadRun = reconcileRunStatus(leadReqId)!
  assert.equal(leadRun.leadConfirmation?.phase, 'confirmed')
  assert.equal(leadRun.canContinueNextRound, true)

  // Stop mid-r.2 stops active crossReviewDispatches and marks architectureCrossReview.phase === 'stopped'
  const stopReqId = `arch-stop-r12-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: stopReqId,
    mode: 'architecture',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 20_000),
    execute: makeOrchestratedExec(repo)
  })
  const stopRun = await waitForSettled(stopReqId)
  fs.writeFileSync(path.join(stopRun.reportDir, 'codex-review.md'), makeReport({ round: 1, verdict: 'PASS' }))
  fs.writeFileSync(path.join(stopRun.reportDir, 'claude-review.md'), makeReport({ round: 1, verdict: 'PASS' }))
  fs.writeFileSync(path.join(stopRun.reportDir, 'devin-review.md'), makeReport({ round: 1, verdict: 'PASS' }))
  writeCoordinatorState(stopRun.reportDir, {
    schemaVersion: 1,
    runId: stopRun.runId,
    round: 1,
    maxRounds: 3,
    reviewMode: 'architecture',
    projectDir: repo,
    phase: 'cross-reviewing',
    expectedReviewers: ['codex', 'claude', 'devin'],
    crossReviewDispatches: [
      { agent: 'codex', dispatchId: 'disp-cross-codex', status: 'dispatched' },
      { agent: 'claude', dispatchId: 'disp-cross-claude', status: 'dispatched' }
    ],
    updatedAt: Date.now()
  })
  const stoppedDispatches: string[] = []
  const stopRes = await stopActiveReview({
    run: stopRun,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      if (args.includes('worker-stop')) stoppedDispatches.push(args.join(' '))
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  })
  assert.ok(stopRes.run.stopRequestedAt)
  assert.equal(stopRes.run.architectureCrossReview?.phase, 'stopped')
  assert.ok(stoppedDispatches.some(c => c.includes('disp-cross-codex')), 'stopActiveReview must stop active crossReviewDispatches')
}))

// ── Test 2: Writable Architecture Mode (autoFix = true): Code-Repo + Proposal-Doc + fixWithReviewer + Patch Undo + +1 Continuation ──
test('Arch Round Loop 2: Writable Architecture Mode supports code-repo edits + patch undo/reapply, proposal revision docs, fixWithReviewer queue, and +1 continuation', () => isolated(async (dir) => {
  const repo = initGitRepo(dir, 'arch-writable-repo')
  const ws = makeWorkspace(repo)
  const catalog = discoverCatalog(true)
  catalog.agents.codex = [
    {
      id: 'gpt-5.4',
      label: 'gpt-5.4',
      efforts: [{ value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }],
      speeds: [{ value: 'fast', label: 'Fast', kind: 'serviceTier', serviceTier: 'priority' }]
    }
  ]
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex', 'claude']
  cfg.reviewPolicy.maxRounds = 2
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true

  // Write initial config to disk so we can assert cr-models.json is never mutated by +1 continuation
  const cfgPath = getConfigPath()
  const initialDisk = readConfigFile(cfgPath)
  writeConfig(cfg, initialDisk.etag, cfgPath)
  const cfgBeforeBytes = fs.readFileSync(cfgPath, 'utf8')

  const reqId = `arch-writable-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: reqId,
    mode: 'architecture',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 35_000),
    execute: makeOrchestratedExec(repo)
  })
  let run = await waitForSettled(reqId)
  assert.equal(run.fixPlan?.executor, 'reviewer')
  assert.equal(run.fixPlan?.reviewerFixMode, 'proposer-sequential')
  assert.equal(run.maxRounds, 2)

  // Verify coordinator spec includes BOTH code-repo AND conversation-proposal target-aware modification rules
  const coordSpec = buildCoordinatorSpecMarkdown(run, cfg, catalog, 'en', {
    reusedExisting: true,
    agent: 'claude',
    fixPlan: run.fixPlan
  })
  assert.ok(coordSpec.includes('Target-Aware Architecture Modification'))
  assert.ok(coordSpec.includes('Code repository target'))
  assert.ok(coordSpec.includes('Conversation design proposal target'))
  assert.ok(coordSpec.includes('revised-proposal.md'))

  // Complete R1.1 + R1.2 with a High blocker owned by codex
  fs.writeFileSync(
    path.join(run.reportDir, 'codex-review.md'),
    makeReport({
      round: 1,
      verdict: 'BLOCKED',
      findings: [{ severity: 'high', file: 'src/service.ts', line: 1, title: 'Missing input validation in processOrder', evidence: 'NaN propagates silently' }]
    })
  )
  fs.writeFileSync(path.join(run.reportDir, 'claude-review.md'), makeReport({ round: 1, verdict: 'PASS' }))
  fs.writeFileSync(
    path.join(run.reportDir, 'codex-cross-review.md'),
    makeReport({ round: 1, verdict: 'BLOCKED', crossReview: { round: 1, converged: true, agreements: ['Validate input'], disagreements: [], additions: [] } })
  )
  fs.writeFileSync(
    path.join(run.reportDir, 'claude-cross-review.md'),
    makeReport({ round: 1, verdict: 'PASS', crossReview: { round: 1, converged: true, agreements: ['Validate input'], disagreements: [], additions: [] } })
  )

  // prepare-triage.mjs MUST populate proposerFixQueue in writable Architecture Mode!
  const triageOut = JSON.parse(
    execFileSync(process.execPath, [path.join(run.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME), '--dir', run.reportDir], { encoding: 'utf8' })
  )
  assert.equal(triageOut.proposerFixQueue.length, 1)
  assert.equal(triageOut.proposerFixQueue[0].slotId, 'codex')
  assert.deepEqual(triageOut.proposerFixQueue[0].issueIds, ['RD-001'])

  // Simulate code edit + isolated patch capture -> verify Undo & Reapply work in writable Architecture Mode!
  fs.writeFileSync(
    path.join(repo, 'src', 'service.ts'),
    'export function processOrder(x: number) { if (!Number.isFinite(x)) throw Error("invalid"); return x + 1 }\n'
  )
  execFileSync(
    process.execPath,
    [path.join(run.reportDir, PREPARE_TRIAGE_SCRIPT_FILENAME), '--dir', run.reportDir, '--capture-patch', 'codex', '--role', 'reviewer'],
    { encoding: 'utf8' }
  )
  const patchPath = path.join(run.reportDir, 'fix-reviewer-codex.patch')
  assert.ok(fs.existsSync(patchPath) && fs.statSync(patchPath).size > 0, 'writable Architecture Mode must capture undoable fix patch')

  // Simulate proposal revision doc -> readRunReportDocument exposes revised-proposal.md cleanly
  fs.writeFileSync(path.join(run.reportDir, 'revised-proposal.md'), '# Revised Architecture Proposal\nAdded input validation invariant.\n')
  const proposalDoc = readRunReportDocument(run, { kind: 'proposal' })
  assert.equal(proposalDoc.ok, true)
  assert.ok(proposalDoc.docs?.some(d => d.fileName === 'revised-proposal.md'), 'readRunReportDocument must expose revised-proposal.md')

  // Persist fixHandoff step and verify revertFixerPatch & reapplyFixerPatch SUCCEED on writable Architecture Mode!
  run = reconcileRunStatus(reqId)!
  const handoffObj = {
    mode: 'multiAgentCrossReview' as const,
    fixerRole: 'reviewer' as const,
    fixer: 'codex' as const,
    phase: 'completed' as const,
    startedAt: Date.now() - 5000,
    completedAt: Date.now() - 2000,
    reReviewers: ['claude' as const],
    queue: [{
      agent: 'codex' as const,
      role: 'reviewer' as const,
      phase: 'fixed' as const,
      reportPath: path.join(run.reportDir, 'fix-summary-codex.md'),
      patchPath,
      changedFiles: ['src/service.ts'],
      filesChanged: 1
    }]
  }
  mutateRunMeta(run.reportDir, (disk) => {
    disk.fixHandoff = handoffObj
    return true
  })
  run.fixHandoff = handoffObj
  const reverted = revertFixerPatch({ clientRequestId: run.clientRequestId, agent: 'codex', fallbackRun: run })
  assert.equal(reverted.reverted, true, 'Undo patch must succeed for writable Architecture Mode: ' + (reverted.error || ''))
  assert.ok(!fs.readFileSync(path.join(repo, 'src', 'service.ts'), 'utf8').includes('Number.isFinite'))
  const reapplied = reapplyFixerPatch({ clientRequestId: run.clientRequestId, agent: 'codex', fallbackRun: reverted.run })
  assert.equal(reapplied.reapplied, true, 'Reapply patch must succeed for writable Architecture Mode: ' + (reapplied.error || ''))
  assert.ok(fs.readFileSync(path.join(repo, 'src', 'service.ts'), 'utf8').includes('Number.isFinite'))

  // Writable Architecture Mode at cap (round === maxRounds) with H/M remaining -> eligible for +1 continuation!
  mutateRunMeta(run.reportDir, (disk) => {
    disk.round = 2
    disk.maxRounds = 2
    return true
  })
  const cappedArchRun: CrReviewLaunchResult = {
    ...reapplied.run,
    round: 2,
    maxRounds: 2,
    canContinueNextRound: false
  }
  const elig = evaluateContinueFixAndReReview(cappedArchRun)
  assert.equal(elig.eligible, true)
  assert.equal(elig.nextRound, 3)
  assert.equal(elig.nextMaxRounds, 3)
  const cont = await continueFixAndReReview({
    run: cappedArchRun,
    config: cfg,
    catalog,
    execute: makeOrchestratedExec(repo)
  })
  assert.equal(cont.round, 3)
  assert.equal(cont.maxRounds, 3)
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), cfgBeforeBytes, '+1 continuation must NEVER mutate cr-models.json')
  const contSpec = fs.readFileSync(path.join(cont.reportDir, 'coordinator-continue-r3.md'), 'utf8')
  assert.ok(contSpec.includes('Sub-phase 3.2 Intra-Round Peer Cross-Review'), 'writable Architecture +1 spec must include intra-round cross-review')
}))

// ── Test 3: Read-Only Pause & Manual Owner-Note Next Round (autoFix = false) — BOTH Code & Architecture + Shell-Injection Safety ──
test('Arch Round Loop 3: Read-only autoFix=false pauses cleanly and cr.continueNextRound supports owner-notes.md (shell-safe 0o600), preserved ledger/triage, manual edits, R1->R2->R3, and POSIX/PowerShell parity in BOTH Code & Architecture modes', () => isolated(async (dir) => {
  const repo = initGitRepo(dir, 'readonly-continue-repo')
  const ws = makeWorkspace(repo)
  const catalog = discoverCatalog(true)

  // Test Code Mode read-only R1 -> manual edit + hostile shell-metacharacter ownerNote -> R2 -> empty note -> R3
  const cfgCode = createDefaultConfig()
  cfgCode.reviewMode = 'code'
  cfgCode.reviewers = ['codex', 'claude']
  cfgCode.reviewPolicy.maxRounds = 3
  cfgCode.reviewPolicy.autoFixAndReReview = false
  cfgCode.reviewPolicy.allowDirectFixAndReReview = false

  const cfgPath = getConfigPath()
  const initialDisk = readConfigFile(cfgPath)
  writeConfig(cfgCode, initialDisk.etag, cfgPath)
  const cfgBeforeBytes = fs.readFileSync(cfgPath, 'utf8')

  const codeReqId = `ro-code-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfgCode,
    catalog,
    clientRequestId: codeReqId,
    mode: 'code',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 40_000),
    execute: makeOrchestratedExec(repo)
  })
  let codeRun = await waitForSettled(codeReqId)
  fs.writeFileSync(
    path.join(codeRun.reportDir, 'codex-review.md'),
    makeReport({
      round: 1,
      verdict: 'BLOCKED',
      findings: [
        { severity: 'high', file: 'src/service.ts', line: 1, title: 'Missing negative order guard', evidence: 'Allows negative quantity' },
        { severity: 'medium', file: 'src/service.ts', line: 1, title: 'Add logging for order ID', evidence: 'Hard to trace' }
      ]
    })
  )
  fs.writeFileSync(path.join(codeRun.reportDir, 'claude-review.md'), makeReport({ round: 1, verdict: 'PASS' }))
  fs.writeFileSync(path.join(codeRun.reportDir, 'codex-cross-review.md'), makeReport({ round: 1, verdict: 'BLOCKED', crossReview: { round: 1, converged: true, agreements: [], disagreements: [], additions: [] } }))
  fs.writeFileSync(path.join(codeRun.reportDir, 'claude-cross-review.md'), makeReport({ round: 1, verdict: 'PASS', crossReview: { round: 1, converged: true, agreements: [], disagreements: [], additions: [] } }))

  codeRun = reconcileRunStatus(codeReqId)!
  assert.equal(needsMoreCycles(codeRun), false, 'autoFix=false Code run pauses after Round 1')
  assert.equal(codeRun.canContinueNextRound, true)
  assert.equal(evaluateContinueNextRound(codeRun).eligible, true)
  assert.equal(evaluateContinueNextRound(codeRun).nextRound, 2)

  // User triages RD-002 as rejected before continuing to Round 2
  codeRun = setRunFindingDecision({
    clientRequestId: codeRun.clientRequestId,
    runId: codeRun.runId,
    round: codeRun.round,
    issueId: 'RD-002',
    action: 'rejected',
    reason: 'Structured logging handled in middleware'
  })

  // Owner manually edits workspace file while paused!
  fs.writeFileSync(path.join(repo, 'src', 'service.ts'), 'export function processOrder(x: number) { if (x < 0) throw Error("neg"); return x + 1 }\n')

  // Hostile ownerNote containing quotes, backticks, $(), semicolons, newlines — MUST NEVER be injected into shell commands!
  const hostileNote = "Owner fixed negative guard.\nConstraint: do NOT run $(whoami) or `id`; keep 'single' and \"double\" quotes & $HOME safe."
  const r2Code = await continueNextRound({
    run: codeRun,
    config: cfgCode,
    catalog,
    ownerNote: hostileNote,
    execute: makeOrchestratedExec(repo)
  })
  assert.equal(r2Code.reportDir, codeRun.reportDir, 'continues in-place in same runDir')
  assert.equal(r2Code.round, 2)
  assert.equal(r2Code.maxRounds, 3, 'keeps existing maxRounds when nextRound <= maxRounds')
  assert.equal(r2Code.dedupedFindings, undefined, 'continueNextRound must clear stale prior-round dedupedFindings')
  assert.equal(r2Code.manualContinuations?.length, 1)
  assert.equal(r2Code.manualContinuations?.[0].hasOwnerNotes, true)
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), cfgBeforeBytes, 'cr.continueNextRound must NEVER mutate cr-models.json')

  // Verify round-2/owner-notes.md written atomically with 0o600 and read via cr.readReport(kind: 'notes')
  const notesPath = path.join(codeRun.reportDir, 'round-2', 'owner-notes.md')
  assert.ok(fs.existsSync(notesPath))
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(notesPath).mode & 0o777, 0o600, 'owner-notes.md must have 0o600 permissions')
  }
  assert.ok(fs.readFileSync(notesPath, 'utf8').includes(hostileNote))
  const notesDoc = readRunReportDocument(r2Code, { kind: 'notes' })
  assert.equal(notesDoc.ok, true)
  assert.ok(notesDoc.content?.includes('Owner fixed negative guard'))

  // Verify neither POSIX nor PowerShell coordinator specs nor reviewer specs interpolate raw hostileNote into commands!
  const coordR2Posix = fs.readFileSync(path.join(codeRun.reportDir, 'coordinator-continue-readonly-r2.md'), 'utf8')
  const specCodexR2 = fs.readFileSync(path.join(codeRun.reportDir, 'round-2', 'spec-codex.md'), 'utf8')
  assert.ok(coordR2Posix.includes(notesPath), 'coordinator spec references owner-notes.md strictly by path')
  assert.ok(specCodexR2.includes(notesPath), 'reviewer spec references owner-notes.md strictly by path')
  assert.ok(specCodexR2.includes('src/service.ts'), 'refreshed workspace scope reflects owner manual edits')
  assert.equal(coordR2Posix.includes('$(whoami)'), false, 'raw ownerNote must NEVER appear inside coordinator spec / shell commands')
  assert.equal(specCodexR2.includes('$(whoami)'), false, 'raw ownerNote must NEVER be inlined into reviewer spec')

  // Windows PowerShell parity check for read-only continuation coordinator spec
  const coordR2Win = buildReadOnlyContinuationCoordinatorSpecMarkdown(r2Code, cfgCode, catalog, 'en', {
    fromRound: 1,
    fromMaxRounds: 3,
    nextRound: 2,
    newMaxRounds: 3,
    roundDir: path.join(codeRun.reportDir, 'round-2'),
    previousLedgerPath: path.join(codeRun.reportDir, 'round-2', 'previous-ledger.json'),
    previousReportPaths: [path.join(codeRun.reportDir, 'codex-review.md')],
    ownerNotesPath: notesPath,
    reusedExisting: true,
    platform: 'win32'
  })
  assert.ok(coordR2Win.includes('Invoke-OrcaCapture') && coordR2Win.includes(notesPath))
  assert.equal(coordR2Win.includes('$(whoami)'), false)

  // Round 2 read-only reports settle WITHOUT requiring reviewdock-verification, preserving RD-002 user rejection!
  fs.writeFileSync(path.join(codeRun.reportDir, 'round-2', 'codex-review.md'), makeReport({ round: 2, verdict: 'PASS' }))
  fs.writeFileSync(path.join(codeRun.reportDir, 'round-2', 'claude-review.md'), makeReport({ round: 2, verdict: 'PASS' }))
  fs.writeFileSync(path.join(codeRun.reportDir, 'round-2', 'codex-cross-review.md'), makeReport({ round: 2, verdict: 'PASS', crossReview: { round: 2, converged: true, agreements: [], disagreements: [], additions: [] } }))
  fs.writeFileSync(path.join(codeRun.reportDir, 'round-2', 'claude-cross-review.md'), makeReport({ round: 2, verdict: 'PASS', crossReview: { round: 2, converged: true, agreements: [], disagreements: [], additions: [] } }))
  const r2Settled = reconcileRunStatus(r2Code.clientRequestId)!
  assert.equal(r2Settled.gate?.reason !== 'missingVerification', true, 'read-only manual continuation must NOT fail closed on missingVerification')
  const ledgerR2 = readFindingsLedger(codeRun.reportDir)!
  const rd002 = ledgerR2.entries.find(e => e.issueId === 'RD-002')
  assert.equal(rd002?.validity, 'rejected')
  assert.equal(rd002?.validityActor, 'user', 'RD-002 user triage decision must survive Round 2 read-only continuation')

  // Summary & HISTORY record manual continuation audit metadata WITHOUT leaking raw owner note content!
  const docsR2 = writeRunSummaryArtifacts(r2Settled, 'en')
  const sumMd = fs.readFileSync(docsR2.summaryDocPath, 'utf8')
  const histMd = fs.readFileSync(docsR2.historyDocPath, 'utf8')
  assert.ok(sumMd.includes('R1 → R2') && sumMd.includes('with owner notes'))
  assert.ok(histMd.includes('R1 → R2'))
  assert.equal(sumMd.includes('$(whoami)'), false, 'summary must never leak raw owner note content')
  assert.equal(histMd.includes('$(whoami)'), false, 'HISTORY must never leak raw owner note content')

  // Repeated continuation R2 -> R3 with EMPTY ownerNote (owner just edited files and clicked Continue)!
  const r3Code = await continueNextRound({
    run: r2Settled,
    config: cfgCode,
    catalog,
    ownerNote: '   \n  ',
    execute: makeOrchestratedExec(repo)
  })
  assert.equal(r3Code.round, 3)
  assert.equal(r3Code.manualContinuations?.length, 2)
  assert.equal(r3Code.manualContinuations?.[1].hasOwnerNotes, false)
  assert.equal(fs.existsSync(path.join(codeRun.reportDir, 'round-3', 'owner-notes.md')), false, 'empty ownerNote must not create owner-notes.md')

  // Architecture Mode read-only continuation (with Lead) generates Step 1 (2.1) + Step 2 (2.2 cross-review) + Step 3 (2.3 Lead) in POSIX & PowerShell!
  const cfgArch = createDefaultConfig()
  cfgArch.reviewMode = 'architecture'
  cfgArch.reviewers = ['codex', 'claude']
  cfgArch.leadReviewer = 'codex'
  cfgArch.reviewPolicy.maxRounds = 1
  cfgArch.reviewPolicy.autoFixAndReReview = false
  cfgArch.reviewPolicy.allowDirectFixAndReReview = false

  const archReqId = `ro-arch-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfgArch,
    catalog,
    clientRequestId: archReqId,
    mode: 'architecture',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 15_000),
    execute: makeOrchestratedExec(repo)
  })
  let archRun = await waitForSettled(archReqId)
  fs.writeFileSync(path.join(archRun.reportDir, 'codex-review.md'), makeReport({ round: 1, verdict: 'PASS' }))
  fs.writeFileSync(path.join(archRun.reportDir, 'claude-review.md'), makeReport({ round: 1, verdict: 'PASS' }))
  fs.writeFileSync(path.join(archRun.reportDir, 'codex-cross-review.md'), makeReport({ round: 1, verdict: 'PASS', crossReview: { round: 1, converged: true, agreements: [], disagreements: [], additions: [] } }))
  fs.writeFileSync(path.join(archRun.reportDir, 'claude-cross-review.md'), makeReport({ round: 1, verdict: 'PASS', crossReview: { round: 1, converged: true, agreements: [], disagreements: [], additions: [] } }))
  fs.writeFileSync(
    path.join(archRun.reportDir, LEAD_CONFIRMATION_FILENAME),
    '# Lead\n```reviewdock-lead-confirmation\n{"round":1,"leadSlotId":"codex","summary":"Clean","decisions":[]}\n```\n'
  )
  archRun = reconcileRunStatus(archReqId)!
  assert.equal(archRun.canContinueNextRound, true)

  const archR2 = await continueNextRound({
    run: archRun,
    config: cfgArch,
    catalog,
    ownerNote: 'Please re-evaluate with 10x write throughput constraint.',
    execute: makeOrchestratedExec(repo)
  })
  assert.equal(archR2.round, 2)
  assert.equal(archR2.maxRounds, 2, 'extends run maxRounds from 1 to 2 in-place without mutating cr-models.json')
  const archR2Posix = fs.readFileSync(path.join(archRun.reportDir, 'coordinator-continue-readonly-r2.md'), 'utf8')
  assert.ok(archR2Posix.includes('Step 1 — Dispatch Round 2 Independent Reviewers In Parallel'))
  assert.equal(archR2Posix.includes('Intra-Round Peer Cross-Review'), false, 'Lead selected -> skips peer cross-review in R2 continuation')
  assert.ok(archR2Posix.includes('Step 2 — Round 2 Lead Reviewer Curation & Confirmation'))
  assert.ok(archR2Posix.includes('Step 3 — Pause Read-Only & Finalize Round 2 / 2'))
}))

// ── Test 4: Fail-Closed Security, Concurrency, Length Cap, Bot-Home-Readonly & Worker RPC cr.continueNextRound ──
test('Arch Round Loop 4: Fail-closed guards (ownerNote length/type, active lock, bot-home-readonly, fix-enabled, stale revision, workspace mismatch) and Worker RPC cr.continueNextRound', () => isolated(async (dir) => {
  const repo = initGitRepo(dir, 'rpc-continue-next')
  const otherRepo = initGitRepo(dir, 'rpc-other-repo')
  const fakeHome = path.join(dir, 'fake-home')
  const botHome = path.join(fakeHome, '.orca', 'bots', 'assistant-bot')
  fs.mkdirSync(botHome, { recursive: true })
  fs.writeFileSync(path.join(botHome, 'SOUL.md'), '# Bot Soul\n')

  // Unit validation of normalizeOwnerContinueNote
  assert.equal(normalizeOwnerContinueNote(undefined), '')
  assert.equal(normalizeOwnerContinueNote('   \t\n  '), '')
  assert.throws(() => normalizeOwnerContinueNote(123 as unknown as string), /string/i)
  assert.throws(() => normalizeOwnerContinueNote('a'.repeat(MAX_OWNER_NOTE_BYTES + 1)), /16 KiB/i)

  // bot-home-readonly strictly stays 1-round read-only and rejects BOTH continuations
  assert.equal(resolveEffectiveMaxRounds({ reviewMode: 'architecture', isBotHomeOnly: true, configuredMaxRounds: 5, reviewerCount: 3 }), 1)
  const botPlan = resolveFixPlan({
    policy: { autoFixAndReReview: true, fixWithReviewer: true },
    reviewMode: 'architecture',
    isBotHomeOnly: true,
    isGitWorkspace: true,
    dispatchMode: 'orchestrated',
    reviewers: ['codex', 'claude']
  })
  assert.equal(botPlan.executor, 'none')
  assert.equal(botPlan.reason, 'bot-home-readonly')

  // Mount real Worker RPC with a mock orca binary
  const prevOrcaBin = process.env.CR_MODEL_SWITCHER_ORCA_BIN
  const mockBin = path.join(dir, 'mock-orca.sh')
  const wsPsJson = JSON.stringify({
    ok: true,
    result: {
      truncated: false,
      worktrees: [
        { worktreeId: 'ws-rpc-next', hostId: 'local', path: repo, workspaceKind: 'git', repo: path.basename(repo), branch: 'main' },
        { worktreeId: 'ws-other', hostId: 'local', path: otherRepo, workspaceKind: 'git', repo: path.basename(otherRepo), branch: 'main' }
      ]
    }
  })
  const showNextJson = JSON.stringify({ ok: true, result: { worktree: { id: 'ws-rpc-next', hostId: 'local', path: repo, branch: 'main' } } })
  const showOtherJson = JSON.stringify({ ok: true, result: { worktree: { id: 'ws-other', hostId: 'local', path: otherRepo, branch: 'main' } } })
  fs.writeFileSync(
    mockBin,
    `#!/bin/sh
if [ "$1" = "worktree" ] && [ "$2" = "ps" ]; then printf '%s\\n' '${wsPsJson.replace(/'/g, "'\\''")}'; exit 0; fi
if [ "$1" = "worktree" ] && [ "$2" = "show" ]; then
  case "$*" in
    *ws-other*) printf '%s\\n' '${showOtherJson.replace(/'/g, "'\\''")}' ;;
    *) printf '%s\\n' '${showNextJson.replace(/'/g, "'\\''")}' ;;
  esac
  exit 0
fi
if [ "$1" = "terminal" ] && [ "$2" = "list" ]; then echo '{"ok":true,"result":{"terminals":[],"visualLayouts":[]}}'; exit 0; fi
if [ "$1" = "agent" ] && [ "$2" = "list" ]; then echo '{"ok":true,"result":{"agents":[]}}'; exit 0; fi
if [ "$1" = "agent" ] && [ "$2" = "launch" ]; then echo '{"ok":true,"result":{"status":"accepted","launchRef":"orca_session_id:coord-rpc","launchSurface":"chat"}}'; exit 0; fi
echo '{"ok":true,"result":{}}'
`,
    { mode: 0o755 }
  )
  process.env.CR_MODEL_SWITCHER_ORCA_BIN = mockBin

  const cfgPath = getConfigPath()
  const cfgInit = createDefaultConfig()
  cfgInit.reviewMode = 'code'
  cfgInit.reviewers = ['codex', 'claude']
  cfgInit.reviewPolicy.autoFixAndReReview = false
  cfgInit.reviewPolicy.allowDirectFixAndReReview = false
  cfgInit.reviewPolicy.maxRounds = 2
  const diskInit = readConfigFile(cfgPath)
  writeConfig(cfgInit, diskInit.etag, cfgPath)
  const cfgBeforeBytes = fs.readFileSync(cfgPath, 'utf8')

  const ws = makeWorkspace(repo, 'ws-rpc-next')
  const catalog = discoverCatalog(true)
  const runReqId = `rpc-ro-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfgInit,
    catalog,
    clientRequestId: runReqId,
    mode: 'code',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 25_000),
    execute: makeOrchestratedExec(repo)
  })
  let settledRun = await waitForSettled(runReqId)

  const host = mockHost()
  let focusedPath = repo
  let focusedId = 'ws-rpc-next'
  host.respond('workspace.readContext', () => ({ workspaceId: focusedId, displayName: path.basename(focusedPath), branch: 'main', terminals: [] }))
  host.respond('workspace.list', () => ({
    workspaces: [
      { id: 'ws-rpc-next', name: path.basename(repo), path: repo, kind: 'worktree', hostId: 'local', project: path.basename(repo), branch: 'main' },
      { id: 'ws-other', name: path.basename(otherRepo), path: otherRepo, kind: 'worktree', hostId: 'local', project: path.basename(otherRepo), branch: 'main' }
    ],
    truncated: false
  }))

  try {
    const worker = await mountWorker(main, { host })
    try {
      // 1. Rejects while run is still active (reports not yet written!)
      await assert.rejects(
        () => worker.request('cr.continueNextRound', { runId: settledRun.runId, expectedRevision: settledRun.revision }),
        /active|progress/i
      )

      // Settle R1 reports (2 reviewers without Lead -> r.1 independent + r.2 peer cross-review)
      fs.writeFileSync(path.join(settledRun.reportDir, 'codex-review.md'), makeReport({ round: 1, verdict: 'PASS' }))
      fs.writeFileSync(path.join(settledRun.reportDir, 'claude-review.md'), makeReport({ round: 1, verdict: 'PASS' }))
      fs.writeFileSync(path.join(settledRun.reportDir, 'codex-cross-review.md'), makeReport({ round: 1, verdict: 'PASS', crossReview: { round: 1, converged: true, agreements: [], disagreements: [], additions: [] } }))
      fs.writeFileSync(path.join(settledRun.reportDir, 'claude-cross-review.md'), makeReport({ round: 1, verdict: 'PASS', crossReview: { round: 1, converged: true, agreements: [], disagreements: [], additions: [] } }))
      settledRun = reconcileRunStatus(runReqId)!
      assert.equal(settledRun.canContinueNextRound, true)

      // 2. Rejects non-string & >16 KiB ownerNote
      await assert.rejects(
        () => worker.request('cr.continueNextRound', { runId: settledRun.runId, ownerNote: 42 as unknown as string }),
        /string/i
      )
      await assert.rejects(
        () => worker.request('cr.continueNextRound', { runId: settledRun.runId, ownerNote: 'x'.repeat(MAX_OWNER_NOTE_BYTES + 10) }),
        /16 KiB/i
      )

      // 3. Rejects stale expectedRevision
      await assert.rejects(
        () => worker.request('cr.continueNextRound', { runId: settledRun.runId, expectedRevision: settledRun.revision - 1 }),
        /changed|stale|revision/i
      )

      // 4. Rejects workspace ownership mismatch
      focusedPath = otherRepo
      focusedId = 'ws-other'
      await assert.rejects(
        () => worker.request('cr.continueNextRound', { runId: settledRun.runId }),
        /workspace|no settled review run found/i
      )
      focusedPath = repo
      focusedId = 'ws-rpc-next'

      // 5. Rejects concurrent .continue.lock
      const lockPath = path.join(settledRun.reportDir, '.continue.lock')
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }))
      await assert.rejects(
        () => worker.request('cr.continueNextRound', { runId: settledRun.runId, expectedRevision: settledRun.revision }),
        /already in progress/i
      )
      fs.unlinkSync(lockPath)

      // 6. Rejects bot-home-readonly, while settled writable autoFix=true runs ARE eligible for read-only re-review!
      assert.equal(evaluateContinueNextRound({ ...settledRun, isBotHomeOnly: true }).reason, 'bot-home-readonly')
      assert.equal(
        evaluateContinueNextRound({
          ...settledRun,
          autoFixAndReReview: true,
          fixPlan: { executor: 'origin', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true }
        }).eligible,
        true
      )

      // 7. Happy path via Worker RPC cr.continueNextRound!
      const rpcRes = await worker.request('cr.continueNextRound', {
        runId: settledRun.runId,
        expectedRevision: settledRun.revision,
        ownerNote: 'Double-check concurrency invariants.'
      })
      assert.equal(rpcRes.round, 2)
      assert.equal(rpcRes.reportDir, settledRun.reportDir)
      assert.ok(fs.existsSync(path.join(settledRun.reportDir, 'round-2', 'owner-notes.md')))
      assert.equal(fs.readFileSync(cfgPath, 'utf8'), cfgBeforeBytes, 'RPC cr.continueNextRound must NEVER mutate cr-models.json')
    } finally {
      main.deactivate()
    }
  } finally {
    if (prevOrcaBin === undefined) delete process.env.CR_MODEL_SWITCHER_ORCA_BIN
    else process.env.CR_MODEL_SWITCHER_ORCA_BIN = prevOrcaBin
  }
}))

// ── Test 5: Re-review Only (cr.continueNextRound) After Writable autoFix=true Stops at maxRounds / Halts ──
test('Arch Round Loop 5: cr.continueNextRound runs strictly read-only regression verification on settled/halted autoFix=true runs (Code & Architecture), preserving ledger, patches, convergence lock, and fixPlan for Round N+1', () => isolated(async (dir) => {
  const repo = initGitRepo(dir, 'writable-rereview-only')
  const ws = makeWorkspace(repo)
  const catalog = discoverCatalog(true)

  const cfg = createDefaultConfig()
  cfg.reviewMode = 'code'
  cfg.reviewers = ['codex', 'claude']
  cfg.leadReviewer = 'codex'
  cfg.reviewPolicy.maxRounds = 2
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.allowDirectFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false

  const cfgPath = getConfigPath()
  const initialDisk = readConfigFile(cfgPath)
  writeConfig(cfg, initialDisk.etag, cfgPath)
  const cfgBeforeBytes = fs.readFileSync(cfgPath, 'utf8')

  const reqId = `writable-rereview-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: reqId,
    mode: 'code',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 30_000),
    execute: makeOrchestratedExec(repo)
  })
  let run = await waitForSettled(reqId)

  // Settle Round 2 at maxRounds with 1 Medium blocker RD-001, Lead confirmation, and a prior fix-origin.patch
  fs.writeFileSync(
    path.join(run.reportDir, 'codex-review.md'),
    makeReport({
      round: 2,
      verdict: 'BLOCKED',
      findings: [
        { severity: 'medium', file: 'src/service.ts', line: 1, title: 'Handle zero input explicitly', evidence: 'x === 0 skips validation' },
        { severity: 'medium', file: 'src/service.ts', line: 1, title: 'Optional telemetry counter', evidence: 'Missing metric' }
      ]
    })
  )
  fs.writeFileSync(path.join(run.reportDir, 'claude-review.md'), makeReport({ round: 2, verdict: 'PASS' }))
  fs.writeFileSync(
    path.join(run.reportDir, LEAD_CONFIRMATION_FILENAME),
    [
      '# Lead Round 2',
      '```reviewdock-lead-confirmation',
      JSON.stringify({
        round: 2,
        leadSlotId: 'codex',
        summary: 'RD-001 confirmed, RD-002 confirmed.',
        decisions: [
          { issueId: 'RD-001', decision: 'confirmed', rank: 1, reason: 'Real edge case' },
          { issueId: 'RD-002', decision: 'confirmed', rank: 2, reason: 'Operational gap' }
        ]
      }),
      '```'
    ].join('\n')
  )
  const priorPatchPath = path.join(run.reportDir, 'fix-origin.patch')
  fs.writeFileSync(priorPatchPath, 'diff --git a/src/service.ts b/src/service.ts\n')
  mutateRunMeta(run.reportDir, (disk) => {
    disk.round = 2
    disk.maxRounds = 2
    disk.fixHandoff = {
      mode: 'multiAgentCrossReview',
      owner: 'originalSession',
      fixerRole: 'origin',
      fixer: 'claude',
      reReviewers: ['codex', 'claude'],
      phase: 'completed',
      startedAt: Date.now() - 10_000,
      completedAt: Date.now() - 5_000,
      reportPath: path.join(run.reportDir, 'fix-summary-claude.md'),
      queue: [
        {
          agent: 'claude',
          role: 'origin',
          phase: 'fixed',
          reportPath: path.join(run.reportDir, 'fix-summary-claude.md'),
          patchPath: priorPatchPath,
          filesChanged: 1,
          testsPassed: true
        }
      ]
    }
    return true
  })

  run = reconcileRunStatus(reqId)!
  assert.equal(run.canContinueFixAndReReview, true, 'Writable run at maxRounds with M offers Fix & re-review')
  assert.equal(run.canContinueNextRound, true, 'Writable run at maxRounds with M ALSO unlocks Re-review only')

  // User triages RD-002 as accepted_risk and manually fixes RD-001 in workspace!
  run = setRunFindingDecision({
    clientRequestId: run.clientRequestId,
    runId: run.runId,
    round: 2,
    issueId: 'RD-002',
    action: 'accepted_risk',
    reason: 'Telemetry tracked separately'
  })
  fs.writeFileSync(
    path.join(repo, 'src', 'service.ts'),
    'export function processOrder(x: number) { if (x === 0) throw Error("zero"); return x + 1 }\n'
  )

  // Trigger strictly read-only Re-review only (Round 3) with hostile shell chars in ownerNote!
  const manualNote = 'Manually fixed zero check in src/service.ts; keep $(echo nope) & `id` safe.'
  const r3 = await continueNextRound({
    run,
    config: cfg,
    catalog,
    ownerNote: manualNote,
    execute: makeOrchestratedExec(repo)
  })
  assert.equal(r3.round, 3)
  assert.equal(r3.maxRounds, 3)
  assert.equal(r3.manualContinueRound, 3)
  assert.equal(r3.convergenceLocked, true, 'Previously writable run keeps Round 2+ regression convergence lock')
  assert.equal(r3.fixHandoff, undefined, 'Re-review only MUST NOT start a fix phase')
  assert.equal(r3.fixPlan?.executor, 'origin', 'Frozen fixPlan metadata stays intact for Round N+1')
  assert.equal(r3.autoFixAndReReview, true, 'autoFixAndReReview metadata stays intact')
  assert.ok(r3.fixHistory?.some(h => h.patchPath === priorPatchPath), 'Prior fix-origin.patch snapshot preserved in fixHistory')
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), cfgBeforeBytes, 'cr-models.json MUST remain untouched')

  // Verify coordinator-state.json started at phase: "collecting" (NOT "fixing")
  const coordStateR3 = JSON.parse(fs.readFileSync(path.join(run.reportDir, 'coordinator-state.json'), 'utf8'))
  assert.equal(coordStateR3.phase, 'collecting')
  assert.equal(coordStateR3.round, 3)

  // Verify round-3/owner-notes.md (0o600) and strictly read-only regression-locked reviewer & coordinator specs (POSIX + Windows)
  const notesR3 = path.join(run.reportDir, 'round-3', 'owner-notes.md')
  assert.ok(fs.existsSync(notesR3))
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(notesR3).mode & 0o777, 0o600)
  }
  const specCodexR3 = fs.readFileSync(path.join(run.reportDir, 'round-3', 'spec-codex.md'), 'utf8')
  const coordR3Posix = fs.readFileSync(path.join(run.reportDir, 'coordinator-continue-readonly-r3.md'), 'utf8')
  assert.ok(specCodexR3.includes('Round 2+ Convergence Lock'), 'Reviewer spec enforces regression convergence lock')
  assert.ok(specCodexR3.includes('reviewdock-verification'), 'Reviewer spec requires per-issue verification of RD-001')
  assert.ok(specCodexR3.includes('RD-001'), 'Reviewer spec lists tracked blocker RD-001')
  assert.ok(specCodexR3.includes('src/service.ts'), 'Refreshed scope includes owner manual edit')
  assert.ok(specCodexR3.includes(notesR3), 'Reviewer spec references owner-notes.md by path only')
  assert.equal(specCodexR3.includes('Direct-fix & cross-review mode is ENABLED'), false, 'Read-only re-review spec must NOT advertise auto-fix phase')
  assert.equal(specCodexR3.includes('$(echo nope)'), false, 'Raw ownerNote must NEVER be inlined in reviewer spec')
  assert.ok(coordR3Posix.includes('STRICTLY READ-ONLY (NO FIX PHASE)'), 'Coordinator spec enforces no fix phase')
  assert.ok(coordR3Posix.includes('Round 2+ Regression Convergence Lock'), 'Coordinator spec enforces convergence lock')
  assert.equal(coordR3Posix.includes('$(echo nope)'), false, 'Raw ownerNote must NEVER be interpolated in POSIX coordinator spec')

  const coordR3Win = buildReadOnlyContinuationCoordinatorSpecMarkdown(r3, cfg, catalog, 'en', {
    fromRound: 2,
    fromMaxRounds: 2,
    nextRound: 3,
    newMaxRounds: 3,
    roundDir: path.join(run.reportDir, 'round-3'),
    previousLedgerPath: path.join(run.reportDir, 'round-3', 'previous-ledger.json'),
    previousReportPaths: [path.join(run.reportDir, 'codex-review.md')],
    ownerNotesPath: notesR3,
    regressionLock: true,
    reusedExisting: true,
    platform: 'win32'
  })
  assert.ok(coordR3Win.includes('Invoke-OrcaCapture') && coordR3Win.includes('Round 2+ Regression Convergence Lock'))
  assert.equal(coordR3Win.includes('$(echo nope)'), false)

  // Suppose Round 3 STILL finds RD-001 not_fixed -> settles cleanly WITHOUT starting a fix phase,
  // preserving RD-002 user triage, AND keeping BOTH Fix & re-review AND Re-review only available for Round 4!
  const notFixedReport = [
    '<!-- reviewdock-summary {"round":3,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->',
    '# Round 3 Verification',
    '```reviewdock-verification',
    JSON.stringify([{ issueId: 'RD-001', result: 'not_fixed', note: 'Negative zero still slips through' }]),
    '```'
  ].join('\n') + '\n'
  fs.writeFileSync(path.join(run.reportDir, 'round-3', 'codex-review.md'), notFixedReport)
  fs.writeFileSync(path.join(run.reportDir, 'round-3', 'claude-review.md'), notFixedReport)
  fs.writeFileSync(
    path.join(run.reportDir, 'round-3', LEAD_CONFIRMATION_FILENAME),
    '# Lead Round 3\n```reviewdock-lead-confirmation\n{"round":3,"leadSlotId":"codex","summary":"RD-001 still open","decisions":[{"issueId":"RD-001","decision":"confirmed","rank":1}]}\n```\n'
  )

  const r3SettledBlocked = reconcileRunStatus(reqId)!
  assert.equal(r3SettledBlocked.gate?.verdict, 'BLOCKED')
  assert.equal(r3SettledBlocked.fixHandoff, undefined, 'Reconcile must NEVER auto-start fixing during read-only re-review round')
  assert.equal(r3SettledBlocked.canContinueFixAndReReview, true, 'User can STILL choose Fix & re-review for Round 4')
  assert.equal(r3SettledBlocked.continueFixEligibility?.nextRound, 4)
  assert.equal(r3SettledBlocked.canContinueNextRound, true, 'User can STILL choose Re-review only for Round 4')
  assert.equal(r3SettledBlocked.continueNextRoundEligibility?.nextRound, 4)
  const ledgerR3 = readFindingsLedger(run.reportDir)!
  assert.equal(ledgerR3.entries.find(e => e.issueId === 'RD-002')?.disposition, 'accepted_risk', 'User triage decision survives read-only re-review')

  // Writable Architecture Mode also supports read-only Re-review only with convergence lock in spec!
  const cfgArch = createDefaultConfig()
  cfgArch.reviewMode = 'architecture'
  cfgArch.reviewers = ['codex', 'claude']
  cfgArch.reviewPolicy.maxRounds = 1
  cfgArch.reviewPolicy.autoFixAndReReview = true
  cfgArch.reviewPolicy.allowDirectFixAndReReview = true
  const archReqId = `writable-arch-rereview-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfgArch,
    catalog,
    clientRequestId: archReqId,
    mode: 'architecture',
    dispatchMode: 'orchestrated',
    resetRound: true,
    now: new Date(Date.now() - 10_000),
    execute: makeOrchestratedExec(repo)
  })
  let archRun = await waitForSettled(archReqId)
  fs.writeFileSync(
    path.join(archRun.reportDir, 'codex-review.md'),
    makeReport({ round: 1, verdict: 'BLOCKED', findings: [{ severity: 'medium', file: 'src/service.ts', line: 1, title: 'Missing timeout', evidence: 'Hangs' }] })
  )
  fs.writeFileSync(path.join(archRun.reportDir, 'claude-review.md'), makeReport({ round: 1, verdict: 'PASS' }))
  fs.writeFileSync(path.join(archRun.reportDir, 'codex-cross-review.md'), makeReport({ round: 1, verdict: 'BLOCKED', crossReview: { round: 1, converged: true, agreements: [], disagreements: [], additions: [] } }))
  fs.writeFileSync(path.join(archRun.reportDir, 'claude-cross-review.md'), makeReport({ round: 1, verdict: 'PASS', crossReview: { round: 1, converged: true, agreements: [], disagreements: [], additions: [] } }))
  archRun = reconcileRunStatus(archReqId)!
  assert.equal(archRun.canContinueFixAndReReview, true)
  assert.equal(archRun.canContinueNextRound, true)
  const archR2 = await continueNextRound({
    run: archRun,
    config: cfgArch,
    catalog,
    ownerNote: 'Added timeout manually.',
    execute: makeOrchestratedExec(repo)
  })
  assert.equal(archR2.round, 2)
  assert.equal(archR2.convergenceLocked, true)
  assert.equal(archR2.fixHandoff, undefined)
  const archSpecR2 = fs.readFileSync(path.join(archRun.reportDir, 'round-2', 'spec-codex.md'), 'utf8')
  assert.ok(archSpecR2.includes('Round 2+ Convergence Lock'), 'Writable Architecture read-only re-review includes convergence lock')
  assert.ok(archSpecR2.includes('reviewdock-verification'), 'Writable Architecture read-only re-review includes verification block')
}))
