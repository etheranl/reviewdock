import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import test from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { createDefaultConfig } from './config'
import type { CrCatalog, CrConfig, CrReviewLaunchResult } from './protocol'
import {
  buildContinuationCoordinatorSpecMarkdown,
  buildCoordinatorSpecMarkdown,
  buildRoundSnapshot,
  buildRunSummaryMarkdown,
  continueFixAndReReview,
  evaluateFixPlanApprovals,
  evaluateGate,
  finalizeRunLifecycle,
  freezePriorRoundSnapshot,
  getActiveCodexLaunchSlots,
  getActiveDevinLaunchSlots,
  getRunStatus,
  isFixPlanConfirmationRequired,
  isRunActive,
  probeRunLiveStates,
  readCoordinatorState,
  readRunReportDocument,
  reconcileRunStatus,
  resolveFixPlanConfirmers,
  runMultiAgentReview,
  stopActiveReview,
  writePrepareTriageScript,
  parseFixPlanApprovalMarkdown,
  parseFixPlanMarkdown
} from './review-runner'
import * as main from './worker'

function isolated(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-prefix-plan-test-')))
    const prevReports = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    const prevConfig = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
    const prevSkipDisc = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    const prevSkipDevin = process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI
    const prevCache = process.env.CR_MODEL_SWITCHER_CACHE_HOME
    const prevStability = process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS
    const prevGrace = process.env.CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS
    const prevStale = process.env.CR_MODEL_SWITCHER_FIX_STALE_MS
    process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(dir, 'reports')
    process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(dir, 'cr-models.json')
    process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
    process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI = '1'
    process.env.CR_MODEL_SWITCHER_CACHE_HOME = path.join(dir, 'orca-cache')
    process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '0'
    fs.mkdirSync(process.env.CR_MODEL_SWITCHER_REPORTS_DIR, { recursive: true })
    fs.mkdirSync(process.env.CR_MODEL_SWITCHER_CACHE_HOME, { recursive: true })
    try {
      await fn(dir)
    } finally {
      if (prevReports === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
      else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReports
      if (prevConfig === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
      else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevConfig
      if (prevSkipDisc === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
      else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkipDisc
      if (prevSkipDevin === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI
      else process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI = prevSkipDevin
      if (prevCache === undefined) delete process.env.CR_MODEL_SWITCHER_CACHE_HOME
      else process.env.CR_MODEL_SWITCHER_CACHE_HOME = prevCache
      if (prevStability === undefined) delete process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS
      else process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = prevStability
      if (prevGrace === undefined) delete process.env.CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS
      else process.env.CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS = prevGrace
      if (prevStale === undefined) delete process.env.CR_MODEL_SWITCHER_FIX_STALE_MS
      else process.env.CR_MODEL_SWITCHER_FIX_STALE_MS = prevStale
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'src', 'auth.ts'), 'export function check(x: any) { return Boolean(x) }\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
  fs.writeFileSync(path.join(repoDir, 'src', 'auth.ts'), 'export function check(x: any) { return x != null }\n')
}

function makeCatalog(): CrCatalog {
  const base = discoverCatalog(true)
  base.agents.codex = [
    {
      id: 'gpt-5.4',
      label: 'GPT-5.4',
      efforts: ['medium', 'high'],
      speeds: [{ value: 'fast', label: 'Fast', kind: 'serviceTier', serviceTier: 'priority' }]
    }
  ]
  return base
}

function makeFocusedChatExec(wsId: string, repoDir: string, sessionId = 'origin-chat-1', agent = 'claude') {
  return async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    }
    if (cmd === 'agent list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { agents: [{ kind: 'chat', agent, state: 'idle', orcaSessionId: sessionId, title: 'Main Feature' }] }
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
                worktreeId: wsId,
                path: repoDir,
                hostId: 'local',
                agents: [{ orcaSessionId: sessionId, activity: { listed: true } }]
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
          result: { status: 'accepted', receipt: { requestId: `req-${randomUUID().slice(0, 6)}`, orcaSessionId: sessionId, delivery: 'immediate' } }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true, result: { released: true, stopped: true } }), stderr: '' }
  }
}

test('Item #119 parsers & prepare-triage.mjs --check-fix-plan: replay protection, item override, multi-confirmer merge, max-2 cap & fail-closed unparsed', isolated(async (dir) => {
  // 1. parseFixPlanMarkdown
  assert.equal(parseFixPlanMarkdown('').parsed, false)
  assert.equal(parseFixPlanMarkdown('<!-- reviewdock-fix-plan {"round":1} -->\nNo attempt').parsed, false)
  const validPlan = parseFixPlanMarkdown(
    '<!-- reviewdock-fix-plan {"round":1,"attempt":1,"fixer":"claude","targetIssueIds":["RD-001","RD-002"],"confirmers":["codex","devin"]} -->\n# Plan\n'
  )
  assert.equal(validPlan.parsed, true)
  assert.equal(validPlan.attempt, 1)
  assert.deepEqual(validPlan.targetIssueIds, ['RD-001', 'RD-002'])
  assert.deepEqual(validPlan.confirmers, ['codex', 'devin'])

  // 2. parseFixPlanApprovalMarkdown item-level override & fail-closed
  assert.equal(parseFixPlanApprovalMarkdown('# Missing fence').parsed, false)
  assert.equal(parseFixPlanApprovalMarkdown('```reviewdock-fix-plan-approval\n{"attempt":1,"decision":"approved"}\n').parsed, false)
  assert.equal(parseFixPlanApprovalMarkdown('```reviewdock-fix-plan-approval\n{"decision":"approved"}\n```').parsed, false)
  const itemOverrideRevise = parseFixPlanApprovalMarkdown(
    '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"codex","decision":"approved","items":[{"issueId":"RD-001","decision":"revise","note":"Handle null"}]}\n```\n'
  )
  assert.equal(itemOverrideRevise.parsed, true)
  assert.equal(itemOverrideRevise.decision, 'revise')
  const itemOverrideReject = parseFixPlanApprovalMarkdown(
    '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"codex","decision":"revise","items":[{"issueId":"RD-001","decision":"rejected","note":"Breaks contract"}]}\n```\n'
  )
  assert.equal(itemOverrideReject.parsed, true)
  assert.equal(itemOverrideReject.decision, 'rejected')

  // 3. Multi-confirmer aggregation + attempt replay protection + max-2 cap
  const staleCheck = evaluateFixPlanApprovals({
    plan: { present: true, parsed: true, round: 1, attempt: 2, confirmers: ['codex'] },
    confirmers: ['codex'],
    approvalsBySlot: new Map([
      ['codex', { present: true, parsed: true, attempt: 1, decision: 'approved', items: [] }]
    ])
  })
  assert.equal(staleCheck.status, 'pending')
  assert.deepEqual(staleCheck.staleSlots, ['codex'])

  const multiMergeReject = evaluateFixPlanApprovals({
    plan: validPlan,
    confirmers: ['codex', 'devin'],
    approvalsBySlot: new Map([
      ['codex', { present: true, parsed: true, attempt: 1, decision: 'approved', items: [] }],
      ['devin', { present: true, parsed: true, attempt: 1, decision: 'rejected', items: [] }]
    ])
  })
  assert.equal(multiMergeReject.status, 'rejected')

  const capReached = evaluateFixPlanApprovals({
    plan: { present: true, parsed: true, round: 1, attempt: 2, confirmers: ['codex'] },
    confirmers: ['codex'],
    approvalsBySlot: new Map([
      ['codex', { present: true, parsed: true, attempt: 2, decision: 'revise', items: [] }]
    ]),
    maxAttempts: 2
  })
  assert.equal(capReached.status, 'rejected')
  assert.equal(capReached.capReached, true)
  assert.equal(capReached.canRevise, false)

  // 4. prepare-triage.mjs --check-fix-plan CLI parity
  const runDir = path.join(dir, 'run-check')
  fs.mkdirSync(runDir, { recursive: true })
  const scriptPath = writePrepareTriageScript(runDir)
  fs.writeFileSync(
    path.join(runDir, 'fix-plan.md'),
    '<!-- reviewdock-fix-plan {"round":1,"attempt":1,"fixer":"claude","targetIssueIds":["RD-001"],"confirmers":["codex","devin"]} -->\nPlan v1\n'
  )
  fs.writeFileSync(
    path.join(runDir, 'fix-plan-approval-codex.md'),
    '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"codex","decision":"approved","summary":"LGTM"}\n```\n'
  )
  fs.writeFileSync(
    path.join(runDir, 'fix-plan-approval-devin.md'),
    '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"devin","decision":"revise","summary":"Add lock release"}\n```\n'
  )
  const out1 = JSON.parse(execFileSync(process.execPath, [scriptPath, '--dir', runDir, '--check-fix-plan'], { encoding: 'utf8' }))
  assert.equal(out1.ok, false)
  assert.equal(out1.status, 'revise')
  assert.equal(out1.canRevise, true)
  assert.deepEqual(out1.reviseSlots, ['devin'])

  // Attempt 2: codex still has attempt 1 approval (stale!), devin approves attempt 2 -> pending until codex also matches attempt 2
  fs.writeFileSync(
    path.join(runDir, 'fix-plan.md'),
    '<!-- reviewdock-fix-plan {"round":1,"attempt":2,"fixer":"claude","targetIssueIds":["RD-001"],"confirmers":["codex","devin"]} -->\nPlan v2\n'
  )
  fs.writeFileSync(
    path.join(runDir, 'fix-plan-approval-devin.md'),
    '```reviewdock-fix-plan-approval\n{"round":1,"attempt":2,"reviewerSlotId":"devin","decision":"approved","summary":"Good now"}\n```\n'
  )
  const outStale = JSON.parse(execFileSync(process.execPath, [scriptPath, '--dir', runDir, '--check-fix-plan'], { encoding: 'utf8' }))
  assert.equal(outStale.ok, false)
  assert.equal(outStale.status, 'pending')
  assert.deepEqual(outStale.staleSlots, ['codex'])

  // Both approve attempt 2 -> ok: true, status: 'approved'
  fs.writeFileSync(
    path.join(runDir, 'fix-plan-approval-codex.md'),
    '```reviewdock-fix-plan-approval\n{"round":1,"attempt":2,"reviewerSlotId":"codex","decision":"approved","summary":"Approved v2"}\n```\n'
  )
  const outOk = JSON.parse(execFileSync(process.execPath, [scriptPath, '--dir', runDir, '--check-fix-plan'], { encoding: 'utf8' }))
  assert.equal(outOk.ok, true)
  assert.equal(outOk.status, 'approved')
}))

test('Item #119 trigger matrix & confirmer resolution: origin only, Lead vs blocking proposers, never resurrects removed reviewers', () => {
  const baseRun: Partial<CrReviewLaunchResult> = {
    round: 1,
    maxRounds: 3,
    dispatchMode: 'orchestrated',
    expected: ['codex', 'claude', 'devin'],
    originReviewers: ['codex', 'claude', 'devin'],
    fixPlan: {
      executor: 'origin',
      agent: 'claude',
      reason: 'ok',
      autoFixRequested: true,
      fixWithReviewerRequested: false,
      hasIndependentReReview: true
    },
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 } },
      { agent: 'claude', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } },
      { agent: 'devin', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'blocked', high: 0, medium: 1, low: 0, info: 0, blocking: 1, total: 1 } }
    ],
    findingsLedger: {
      schemaVersion: 1,
      runId: 'r1',
      round: 1,
      updatedAt: new Date().toISOString(),
      entries: [
        { issueId: 'RD-001', severity: 'high', title: 'H1', firstSeenRound: 1, lastSeenRound: 1, sources: ['codex'], observations: [], validity: 'pending', disposition: 'none', verification: 'unverified', history: [] },
        { issueId: 'RD-002', severity: 'medium', title: 'M1', firstSeenRound: 1, lastSeenRound: 1, sources: ['devin'], observations: [], validity: 'pending', disposition: 'none', verification: 'unverified', history: [] }
      ]
    }
  }

  assert.equal(isFixPlanConfirmationRequired(baseRun), true)
  // Without Lead -> ONLY blocking proposers (codex & devin), skipping clean claude!
  assert.deepEqual(resolveFixPlanConfirmers(baseRun), ['codex', 'devin'])
  // With Lead -> Lead ONLY!
  assert.deepEqual(resolveFixPlanConfirmers({ ...baseRun, leadReviewer: 'claude' }), ['claude'])
  // Continuation where original proposers were removed -> active lineup only (never resurrects removed codex/devin)
  assert.deepEqual(
    resolveFixPlanConfirmers({
      ...baseRun,
      round: 2,
      manualContinueRound: 2,
      expected: ['cursor'],
      originReviewers: ['cursor'],
      launched: [{ agent: 'cursor', status: 'pending', stage: 'queued', requested: {}, effective: {}, reportPath: '' }]
    }),
    ['cursor']
  )

  // Non-triggers: reviewer executor, none executor, bot-home-readonly, direct dispatch, round >= maxRounds, skipped
  assert.equal(isFixPlanConfirmationRequired({ ...baseRun, fixPlan: { ...baseRun.fixPlan!, executor: 'reviewer' } }), false)
  assert.equal(isFixPlanConfirmationRequired({ ...baseRun, fixPlan: { ...baseRun.fixPlan!, executor: 'none', reason: 'policy-off' } }), false)
  assert.equal(isFixPlanConfirmationRequired({ ...baseRun, isBotHomeOnly: true }), false)
  assert.equal(isFixPlanConfirmationRequired({ ...baseRun, dispatchMode: 'direct' }), false)
  assert.equal(isFixPlanConfirmationRequired({ ...baseRun, round: 3, maxRounds: 3 }), false)
  assert.equal(isFixPlanConfirmationRequired({ ...baseRun, fixHandoff: { mode: 'multiAgentCrossReview', fixer: 'claude', reReviewers: [], phase: 'skipped', startedAt: 1, reportPath: '' } }), false)
})

test('Item #119 lifecycle: planBlocksFixStart, idle watchdog safety, finalize confirmer keepalive (non-confirmer release), 2-attempt negotiation, bypass fail-closed & unified cross-review keepalive', isolated(async (dir) => {
  process.env.CR_MODEL_SWITCHER_FIX_IDLE_GRACE_MS = '30'
  process.env.CR_MODEL_SWITCHER_FIX_STALE_MS = '60000'
  const repoDir = path.join(dir, 'repo')
  initGitRepo(repoDir)
  const ws = { workspaceId: 'id:ws-119', hostId: 'local', kind: 'worktree' as const, path: repoDir, displayName: 'repo', project: 'repo', branch: 'main' }
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.reviewPolicy.maxRounds = 3
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false
  cfg.reviewPolicy.autoCloseCompletedSessions = true
  const catalog = makeCatalog()
  const execChat = makeFocusedChatExec(ws.workspaceId, repoDir, 'chat-119', 'claude')

  const run = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: `req_119_${randomUUID().slice(0, 8)}`, onSettled: resolve, execute: execChat })
  )
  assert.equal(run.fixPlan?.executor, 'origin')

  // Verify POSIX & PowerShell coordinator specs contain Step 2.8 pre-fix plan instructions
  const posixCoord = fs.readFileSync(run.coordinator!.specPath, 'utf8')
  assert.match(posixCoord, /Step 2\.8 — Pre-Fix Plan Negotiation/)
  assert.match(posixCoord, /--check-fix-plan/)
  const winCoord = buildCoordinatorSpecMarkdown(run, cfg, catalog, 'en', { reusedExisting: true, agent: 'claude', fixPlan: run.fixPlan, platform: 'win32' })
  assert.match(winCoord, /Step 2\.8 — Pre-Fix Plan Negotiation/)
  assert.match(winCoord, /spec-plan-\$slotId\.md/)
  assert.match(winCoord, /Invoke-OrcaCapture/)

  // Record dispatches & reports: codex raises High blocker, devin is clean PASS!
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_119_codex', mode: 'structured' } }))
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-devin.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_119_devin', mode: 'structured' } }))
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/auth.ts","line":1,"title":"Null check bug","evidence":"null passes"}]\n```\n')
  fs.writeFileSync(run.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')

  // Verify bonus fix: when unified code-mode cross-review is actively running (spec-cross-* on disk), finalize holds sessions open!
  fs.writeFileSync(path.join(run.reportDir, 'spec-cross-codex.md'), '# cross\n')
  const duringCross = reconcileRunStatus(run.clientRequestId)!
  assert.equal(duringCross.architectureCrossReview?.phase, 'crossReviewing')
  const releasedDuringCross: string[] = []
  await finalizeRunLifecycle({
    run: duringCross,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      if (args[0] === 'orchestration' && args[1] === 'worker-release') releasedDuringCross.push(args[args.indexOf('--dispatch') + 1])
      return { stdout: JSON.stringify({ ok: true, result: { released: true } }), stderr: '' }
    }
  })
  assert.deepEqual(releasedDuringCross, [], 'Unified code-mode active cross-review must hold sessions open')

  // Cross-review finishes -> enters plan-confirming (NOT fixing!), pre-fix marker NOT written yet!
  fs.writeFileSync(path.join(run.reportDir, 'codex-cross-review.md'), '```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(run.reportDir, 'devin-cross-review.md'), '```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const planPending = reconcileRunStatus(run.clientRequestId)!
  assert.equal(planPending.fixPlanConfirmation?.phase, 'pending')
  assert.deepEqual(planPending.fixPlanConfirmation?.confirmers, ['codex'])
  assert.equal(planPending.fixHandoff, undefined, 'planBlocksFixStart must prevent premature fixing')
  assert.equal(fs.existsSync(path.join(run.reportDir, '.fix-tree-pre-fix.marker')), false, 'pre-fix cursor must wait for plan approval')
  assert.equal(planPending.gate?.verdict, 'IN_PROGRESS')
  assert.equal(planPending.gate?.reason, 'planConfirming')
  assert.equal(isRunActive(planPending), true)

  // finalizeRunLifecycle MUST hold confirmer `codex` open while releasing non-confirmer `devin` promptly!
  const releasedDuringPlan: string[] = []
  await finalizeRunLifecycle({
    run: planPending,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      if (args[0] === 'orchestration' && args[1] === 'worker-release') releasedDuringPlan.push(args[args.indexOf('--dispatch') + 1])
      return { stdout: JSON.stringify({ ok: true, result: { released: true } }), stderr: '' }
    }
  })
  assert.deepEqual(releasedDuringPlan, ['ctx_119_devin'], 'Non-confirmer devin releases promptly while confirmer codex stays alive')

  // Watchdog safety: while waiting for reviewer plan approval, probeRunLiveStates probes confirmer dispatchId (NOT coordinator.handle!)
  // and NEVER trips the 30ms origin idle watchdog even when coordinator is idle/done!
  const probedCmds: string[][] = []
  const probeExec = async (_bin: string, args: string[]) => {
    probedCmds.push(args)
    if (args[0] === 'orchestration' && args[1] === 'worker-show') {
      return { stdout: JSON.stringify({ ok: true, result: { state: 'running', liveness: 'live' } }), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true, result: { state: 'done', updatedAt: Date.now() } }), stderr: '' }
  }
  await probeRunLiveStates(getRunStatus(run.clientRequestId)!, probeExec)
  await new Promise(r => setTimeout(r, 50))
  await probeRunLiveStates(getRunStatus(run.clientRequestId)!, probeExec)
  assert.ok(probedCmds.some(a => a[0] === 'orchestration' && a[1] === 'worker-show' && a.includes('ctx_119_codex')))
  assert.equal(probedCmds.some(a => a[0] === 'agent' && a[1] === 'show' && a.includes('orca_session_id:chat-119')), false)
  assert.equal(getRunStatus(run.clientRequestId)?.fixHandoff, undefined)
  assert.equal(getRunStatus(run.clientRequestId)?.fixPlanConfirmation?.phase, 'pending')

  // Attempt 1: origin writes fix-plan.md -> codex requests revise -> phase becomes revising (still no fixing!)
  fs.writeFileSync(
    path.join(run.reportDir, 'fix-plan.md'),
    '<!-- reviewdock-fix-plan {"round":1,"attempt":1,"fixer":"claude","targetIssueIds":["RD-001"],"confirmers":["codex"]} -->\n# Plan v1\n'
  )
  fs.writeFileSync(
    path.join(run.reportDir, 'fix-plan-approval-codex.md'),
    '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"codex","decision":"revise","summary":"Also handle empty string"}\n```\n'
  )
  const revising = reconcileRunStatus(run.clientRequestId)!
  assert.equal(revising.fixPlanConfirmation?.phase, 'revising')
  assert.equal(revising.fixHandoff, undefined)
  assert.equal(revising.gate?.reason, 'planConfirming')

  // Attempt 2: origin revises fix-plan.md -> codex approves -> unlocks fixing & captures pre-fix cursor & releases codex!
  fs.writeFileSync(
    path.join(run.reportDir, 'fix-plan.md'),
    '<!-- reviewdock-fix-plan {"round":1,"attempt":2,"fixer":"claude","targetIssueIds":["RD-001"],"confirmers":["codex"]} -->\n# Plan v2\n'
  )
  fs.writeFileSync(
    path.join(run.reportDir, 'fix-plan-approval-codex.md'),
    '```reviewdock-fix-plan-approval\n{"round":1,"attempt":2,"reviewerSlotId":"codex","decision":"approved","summary":"Approved v2"}\n```\n'
  )
  const approved = reconcileRunStatus(run.clientRequestId)!
  assert.equal(approved.fixPlanConfirmation?.phase, 'approved')
  assert.equal(approved.fixPlanConfirmation?.attempt, 2)
  assert.equal(approved.fixHandoff?.phase, 'fixing')
  assert.ok(fs.existsSync(path.join(run.reportDir, '.fix-tree-pre-fix.marker')))

  // Summary & readRunReportDocument(kind: 'fixPlan') expose fix plan
  const sumMd = buildRunSummaryMarkdown(approved, 'en')
  assert.ok(sumMd.includes('"fixPlanConfirmationPhase":"approved"'))
  assert.ok(sumMd.includes('fix-plan.md'))
  const planDoc = readRunReportDocument(approved, { kind: 'fixPlan' })
  assert.equal(planDoc.ok, true)
  assert.equal(planDoc.activeId, 'fixPlan')
  assert.ok(planDoc.content?.includes('Plan v2'))

  // Now finalize releases codex cleanly since plan confirmation is approved!
  const releasedAfterApprove: string[] = []
  await finalizeRunLifecycle({
    run: approved,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      if (args[0] === 'orchestration' && args[1] === 'worker-release') releasedAfterApprove.push(args[args.indexOf('--dispatch') + 1])
      return { stdout: JSON.stringify({ ok: true, result: { released: true } }), stderr: '' }
    }
  })
  assert.deepEqual(releasedAfterApprove, ['ctx_119_codex'])

  // Test bypass detection in a fresh run: origin writes fix-summary WITHOUT approved plan -> fail-closed fixPlanUnparsed!
  const runBypass = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({ workspace: ws, config: cfg, catalog, resetRound: true, clientRequestId: `req_119_byp_${randomUUID().slice(0, 8)}`, onSettled: resolve, execute: execChat })
  )
  fs.writeFileSync(runBypass.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/auth.ts","line":1,"title":"Bug","evidence":"repro"}]\n```\n')
  fs.writeFileSync(runBypass.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  fs.writeFileSync(path.join(runBypass.reportDir, 'codex-cross-review.md'), '```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(runBypass.reportDir, 'devin-cross-review.md'), '```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(runBypass.reportDir, 'fix-summary-claude.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/auth.ts"]} -->\nBypassed!\n')
  const bypassed = reconcileRunStatus(runBypass.clientRequestId)!
  assert.equal(bypassed.fixPlanConfirmation?.phase, 'unparsed')
  assert.equal(bypassed.gate?.verdict, 'INCOMPLETE')
  assert.equal(bypassed.gate?.reason, 'fixPlanUnparsed')
  assert.equal(isRunActive(bypassed), false)
}))

test('Item #119 Devin/Codex Step 1.75 planConfirm hooks (spec-plan-<slotId>.md) & continueFixAndReReview Step 1.0 POSIX/PowerShell + round snapshot', isolated(async (dir) => {
  const repoDir = path.join(dir, 'repo-hook')
  initGitRepo(repoDir)
  const ws = { workspaceId: 'id:ws-119-hook', hostId: 'local', kind: 'worktree' as const, path: repoDir, displayName: 'repo-hook', project: 'repo-hook', branch: 'main' }
  const cfg: CrConfig = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  cfg.leadReviewer = undefined
  cfg.agents.codex = { model: 'gpt-5.4', effort: 'high', speed: 'fast', fast: true, serviceTier: 'priority' }
  cfg.agents.devin = { vendor: 'OpenAI', family: 'GPT', model: 'gpt-5.4-devin' }
  cfg.reviewPolicy.maxRounds = 1
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false
  const catalog = makeCatalog()
  const execChat = makeFocusedChatExec(ws.workspaceId, repoDir, 'chat-119-cont', 'claude')

  const r1 = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: `req_119_cont_${randomUUID().slice(0, 8)}`, onSettled: resolve, execute: execChat })
  )
  // Settle R1 at maxRounds=1 with blocking findings from both codex and devin
  fs.writeFileSync(r1.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/auth.ts","line":1,"title":"Bug A","evidence":"repro A"}]\n```\n')
  fs.writeFileSync(r1.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"medium","file":"src/auth.ts","line":1,"title":"Bug B","evidence":"repro B"}]\n```\n')
  fs.writeFileSync(path.join(r1.reportDir, 'codex-cross-review.md'), '```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(r1.reportDir, 'devin-cross-review.md'), '```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const settledR1 = reconcileRunStatus(r1.clientRequestId)!
  assert.equal(settledR1.canContinueFixAndReReview, true)

  // Manual +1 continuation in origin mode MUST start in plan-confirming (NOT fixing)!
  const continued = await continueFixAndReReview({ run: settledR1, config: cfg, catalog, execute: execChat })
  assert.equal(continued.round, 2)
  assert.equal(continued.fixPlanConfirmation?.phase, 'pending')
  assert.deepEqual(continued.fixPlanConfirmation?.confirmers, ['codex', 'devin'])
  assert.equal(continued.fixHandoff, undefined)
  assert.equal(readCoordinatorState(r1.reportDir)?.phase, 'plan-confirming')
  assert.equal(evaluateGate(continued).reason, 'planConfirming')

  // Verify POSIX & PowerShell continuation specs contain Step 1.0 plan confirmation & Step 1.1 fix
  const posixContSpec = fs.readFileSync(path.join(r1.reportDir, 'coordinator-continue-r2.md'), 'utf8')
  assert.match(posixContSpec, /Step 1\.0 — Pre-Fix Plan Negotiation/)
  assert.match(posixContSpec, /Step 1\.1 — Workspace Baseline Check/)
  assert.match(posixContSpec, /spec-plan-codex\.md/)
  assert.match(posixContSpec, /spec-plan-devin\.md/)
  const winContSpec = buildContinuationCoordinatorSpecMarkdown(continued, cfg, catalog, 'en', {
    fromRound: 1,
    fromMaxRounds: 1,
    nextRound: 2,
    newMaxRounds: 2,
    roundDir: path.join(r1.reportDir, 'round-2'),
    previousLedgerPath: path.join(r1.reportDir, 'round-2', 'previous-ledger.json'),
    previousReportPaths: [r1.launched[0].reportPath],
    remainingHigh: 1,
    remainingMedium: 1,
    reusedExisting: true,
    coordinatorAgent: 'claude',
    fixPlan: continued.fixPlan,
    platform: 'win32'
  })
  assert.match(winContSpec, /Step 1\.0 — Pre-Fix Plan Negotiation/)
  assert.match(winContSpec, /```powershell/)

  // Verify Step 1.75 active Devin & Codex hook slots use isolated `:plan:2:a1` cursor namespace!
  const devinSlots = getActiveDevinLaunchSlots(ws.workspaceId)
  assert.equal(devinSlots?.phase, 'planConfirm')
  assert.equal(devinSlots?.runId, `${r1.runId}:plan:2:a1`)
  assert.equal(devinSlots?.slots[0]?.model, 'gpt-5.4-devin')

  const codexSlots = getActiveCodexLaunchSlots(ws.workspaceId, catalog)
  assert.equal(codexSlots?.phase, 'planConfirm')
  assert.equal(codexSlots?.runId, `${r1.runId}:plan:2:a1`)
  assert.equal(codexSlots?.slots[0]?.serviceTier, 'priority')

  // Mount real worker and verify agent.launch.before binds spec-plan-codex.md & spec-plan-devin.md!
  const host = mockHost()
  host.respond('workspace.readContext', { workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] })
  host.respond('workspace.list', { workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', branch: ws.branch, path: repoDir, hostId: 'local' }], truncated: false })
  const worker = await mountWorker(main, { host })
  try {
    const codexSpec = path.join(r1.reportDir, 'round-2', 'spec-plan-codex.md')
    const devinSpec = path.join(r1.reportDir, 'round-2', 'spec-plan-devin.md')
    fs.writeFileSync(codexSpec, '# plan codex\n')
    fs.writeFileSync(devinSpec, '# plan devin\n')

    const codexHookRes = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `codex --model gpt-5.4 "Read ${codexSpec}"`,
      env: {}
    })
    assert.equal(codexHookRes.kind, 'continue')
    if (codexHookRes.kind === 'continue') {
      assert.ok(codexHookRes.event.command.includes('-c service_tier=priority'), 'Codex Fast hook must inject service_tier for spec-plan-codex.md')
    }

    const devinHookRes = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `devin acp "Read ${devinSpec}"`,
      env: {}
    })
    assert.equal(devinHookRes.kind, 'continue')
    if (devinHookRes.kind === 'continue') {
      assert.equal(devinHookRes.event.env?.DEVIN_MODEL, 'gpt-5.4-devin', 'Devin hook must inject DEVIN_MODEL for spec-plan-devin.md')
    }
  } finally {
    await worker.deactivate()
  }

  // Test rejection on continuation -> BLOCKED (fixPlanRejected), zero edits, and freeze snapshot preserves fixPlanConfirmation!
  fs.writeFileSync(
    path.join(r1.reportDir, 'round-2', 'fix-plan.md'),
    '<!-- reviewdock-fix-plan {"round":2,"attempt":1,"fixer":"claude","targetIssueIds":["RD-001","RD-002"],"confirmers":["codex","devin"]} -->\n# Plan R2\n'
  )
  fs.writeFileSync(
    path.join(r1.reportDir, 'round-2', 'fix-plan-approval-codex.md'),
    '```reviewdock-fix-plan-approval\n{"round":2,"attempt":1,"reviewerSlotId":"codex","decision":"rejected","summary":"Approach risks data loss"}\n```\n'
  )
  const rejectedR2 = reconcileRunStatus(r1.clientRequestId)!
  assert.equal(rejectedR2.fixPlanConfirmation?.phase, 'rejected')
  assert.equal(rejectedR2.gate?.verdict, 'BLOCKED')
  assert.equal(rejectedR2.gate?.reason, 'fixPlanRejected')
  assert.equal(isRunActive(rejectedR2), false)

  freezePriorRoundSnapshot(rejectedR2, r1.reportDir, 2)
  const snapRes = buildRoundSnapshot(rejectedR2, { runId: rejectedR2.runId, round: 2 })
  assert.equal(snapRes.ok, true)
  assert.equal(snapRes.snapshot?.fixPlanConfirmation?.phase, 'rejected')
  assert.equal(snapRes.snapshot?.fixPlanConfirmation?.hasFixPlan, true)

  // Verify stopActiveReview transitions pending plan confirmation to stopped cleanly
  const rStop = await new Promise<CrReviewLaunchResult>(resolve =>
    runMultiAgentReview({ workspace: ws, config: { ...cfg, reviewPolicy: { ...cfg.reviewPolicy, maxRounds: 3 } }, catalog, resetRound: true, clientRequestId: `req_119_stop_${randomUUID().slice(0, 8)}`, onSettled: resolve, execute: execChat })
  )
  fs.writeFileSync(rStop.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/auth.ts","line":1,"title":"Bug","evidence":"repro"}]\n```\n')
  fs.writeFileSync(rStop.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  fs.writeFileSync(path.join(rStop.reportDir, 'codex-cross-review.md'), '```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(rStop.reportDir, 'devin-cross-review.md'), '```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const activePlan = reconcileRunStatus(rStop.clientRequestId)!
  assert.equal(activePlan.fixPlanConfirmation?.phase, 'pending')
  const stoppedRes = await stopActiveReview({ run: activePlan, uiLocale: 'en', execute: execChat })
  assert.equal(stoppedRes.run.fixPlanConfirmation?.phase, 'stopped')
}))
