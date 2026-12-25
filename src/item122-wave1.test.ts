import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { discoverCatalog } from './catalog'
import { createDefaultConfig, formatStatusSummary } from './config'
import type { CrReviewLaunchResult, ReviewerSlotId } from './protocol'
import {
  clearRoundIndexCache,
  continueFixAndReReview,
  evaluateGate,
  finalizeRunLifecycle,
  getRunStatus,
  mutateRunMeta,
  reapplyFixerPatch,
  reconcileRunStatus,
  revertFixerPatch,
  runMultiAgentReview,
  type FocusedWorkspaceInfo
} from './review-runner'

async function isolated(fn: (dir: string, repo: string) => Promise<void> | void): Promise<void> {
  const prevHome = process.env.HOME
  const prevReports = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  const prevConfig = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevCache = process.env.CR_MODEL_SWITCHER_CACHE_HOME
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-item122-')))
  const prevCeiling = process.env.GIT_CEILING_DIRECTORIES
  const prevStability = process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS
  process.env.GIT_CEILING_DIRECTORIES = process.cwd()
  process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '0'
  const repo = path.join(dir, 'repo')
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function calc(x: number) { return x + 1 }\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function calc(x: number) { return x + 2 }\n')

  process.env.HOME = dir
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(dir, 'reports')
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(dir, 'cr-models.json')
  process.env.CR_MODEL_SWITCHER_CACHE_HOME = path.join(dir, 'cache')
  clearRoundIndexCache()

  try {
    await fn(dir, repo)
  } finally {
    clearRoundIndexCache()
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevReports === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReports
    if (prevConfig === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
    else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevConfig
    if (prevCache === undefined) delete process.env.CR_MODEL_SWITCHER_CACHE_HOME
    else process.env.CR_MODEL_SWITCHER_CACHE_HOME = prevCache
    if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
    else process.env.GIT_CEILING_DIRECTORIES = prevCeiling
    if (prevStability === undefined) delete process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS
    else process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = prevStability
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function makeWs(repo: string): FocusedWorkspaceInfo {
  return {
    workspaceId: 'ws-item122',
    hostId: 'local',
    kind: 'worktree',
    path: repo,
    project: 'demo-item122',
    branch: 'main',
    displayName: 'demo-item122'
  }
}

function makeFocusedChatExec(repo: string) {
  const sessionUuid = '11111111-2222-4333-8444-555555555555'
  return async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    }
    if (cmd === 'agent list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agents: [
              {
                kind: 'chat',
                agent: 'antigravity',
                state: 'idle',
                orcaSessionId: sessionUuid,
                title: 'Main Dev Chat'
              }
            ]
          }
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
                worktreeId: 'ws-item122',
                hostId: 'local',
                path: repo,
                agents: [
                  {
                    orcaSessionId: sessionUuid,
                    parentPaneKey: null,
                    structuredHostOwned: true,
                    conversationName: 'Main Dev Chat',
                    prompt: 'Fix wallet issue',
                    activity: { listed: true }
                  }
                ]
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
          result: { status: 'accepted', receipt: { requestId: 'req-chat-1', orcaSessionId: sessionUuid, delivery: 'handed_to_agent' } }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
}

async function waitForSettled(reqId: string): Promise<CrReviewLaunchResult> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const st = getRunStatus(reqId)
    if (st && st.dispatchSettled) return st
    await new Promise(r => setTimeout(r, 15))
  }
  throw Error('Timed out waiting for dispatch settlement')
}

test('Item #122 Wave 1.1: continueFixAndReReview keeps queued re-reviewers at stage=queued (no startedAt), clears stale fixedBy, and promotes cleanly once dispatched', async () => isolated(async (_dir, repo) => {
  const ws = makeWs(repo)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  cfg.leadReviewer = 'antigravity' as ReviewerSlotId
  cfg.reviewPolicy.maxRounds = 1
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false

  const reqId = `item122-cont-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: reqId,
    dispatchMode: 'orchestrated',
    resetRound: true,
    execute: makeFocusedChatExec(repo)
  })
  const r1 = await waitForSettled(reqId)

  // Settle R1 with 1 high blocker + Lead confirmation + stale fixedBy to prove continuation clears it
  fs.writeFileSync(
    path.join(r1.reportDir, 'codex-review.md'),
    [
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->',
      '```reviewdock-findings',
      JSON.stringify([{ severity: 'high', file: 'src/app.ts', line: 1, title: 'Off-by-one increment' }]),
      '```'
    ].join('\n') + '\n'
  )
  fs.writeFileSync(
    path.join(r1.reportDir, 'antigravity-review.md'),
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n'
  )
  fs.writeFileSync(
    path.join(r1.reportDir, 'lead-confirmation.md'),
    [
      '# Lead',
      '```reviewdock-lead-confirmation',
      JSON.stringify({ round: 1, leadSlotId: 'antigravity', summary: 'Confirmed high blocker', decisions: [{ issueId: 'RD-001', decision: 'confirmed', severity: 'high', rank: 1, reason: 'Real bug' }] }),
      '```'
    ].join('\n') + '\n'
  )
  mutateRunMeta(r1.reportDir, (disk) => {
    disk.fixedBy = 'codex'
    disk.fixedByAgents = ['codex']
    return true
  })
  const settledR1 = reconcileRunStatus(reqId)!
  assert.equal(settledR1.gate?.verdict, 'BLOCKED')

  // Continue into Round 2 (origin fix mode -> starts in plan-confirming before re-reviewers dispatch)
  const r2 = await continueFixAndReReview({
    run: settledR1,
    config: cfg,
    catalog,
    execute: makeFocusedChatExec(repo)
  })
  assert.equal(r2.round, 2)
  assert.equal(r2.fixedBy, undefined, 'continueFixAndReReview must clear stale fixedBy from prior round')
  assert.equal(r2.fixedByAgents, undefined, 'continueFixAndReReview must clear stale fixedByAgents from prior round')
  assert.equal(r2.fixPlanConfirmation?.phase, 'pending')
  for (const slot of r2.launched) {
    assert.equal(slot.status, 'accepted')
    assert.equal(slot.stage, 'queued', `queued re-reviewer ${slot.agent} must stay at stage=queued during pre-fix phase`)
    assert.equal(slot.startedAt, undefined, `queued re-reviewer ${slot.agent} must not start review timer before dispatch`)
  }

  // Once coordinator dispatches codex for Round 2 re-review, reconcile promotes codex to promptDelivered + stamps startedAt
  const round2Dir = path.join(r2.reportDir, 'round-2')
  fs.writeFileSync(
    path.join(round2Dir, 'dispatch-codex.out'),
    JSON.stringify({ ok: true, result: { dispatchId: 'ctx_r2_codex', handle: 'orca_session_id:aaaa-bbbb', mode: 'structured' } })
  )
  const midR2 = reconcileRunStatus(reqId)!
  const codexSlot = midR2.launched.find(x => x.agent === 'codex')!
  const agySlot = midR2.launched.find(x => x.agent === 'antigravity')!
  assert.equal(codexSlot.stage, 'promptDelivered', 'dispatched re-reviewer promotes cleanly from queued -> promptDelivered')
  assert.equal(typeof codexSlot.startedAt, 'number', 'dispatched re-reviewer receives real startedAt timestamp')
  assert.equal(agySlot.stage, 'queued', 'undispatched peer re-reviewer remains queued')
  assert.equal(agySlot.startedAt, undefined)
}))

test('Item #122 Wave 1.2: revertFixerPatch & reapplyFixerPatch resolve same-runId in-place rounds via targetRound cleanly', async () => isolated(async (_dir, repo) => {
  const ws = makeWs(repo)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex']
  cfg.reviewPolicy.maxRounds = 2
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false

  const reqId = `item122-patch-round-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: reqId,
    dispatchMode: 'orchestrated',
    resetRound: true,
    execute: makeFocusedChatExec(repo)
  })
  const run = await waitForSettled(reqId)

  // Commit clean baseline so git apply --reverse works deterministically
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'base-app'], { cwd: repo, stdio: 'ignore' })

  // Create Round 1 patch (in root reportDir) + Round 2 in-place patch (in round-2/) sharing the SAME runId!
  const r1PatchPath = path.join(run.reportDir, 'fix-origin.patch')
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function calc(x: number) { return x + 10 }\n')
  const r1Diff = execFileSync('git', ['diff', '--', 'src/app.ts'], { cwd: repo, encoding: 'utf8' })
  fs.writeFileSync(r1PatchPath, r1Diff)

  const round2Dir = path.join(run.reportDir, 'round-2')
  fs.mkdirSync(round2Dir, { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'other.ts'), 'export const extra = 1\n')
  execFileSync('git', ['add', 'src/other.ts'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'add-other'], { cwd: repo, stdio: 'ignore' })
  fs.writeFileSync(path.join(repo, 'src', 'other.ts'), 'export const extra = 2\n')
  const r2PatchPath = path.join(round2Dir, 'fix-origin.patch')
  const r2Diff = execFileSync('git', ['diff', '--', 'src/other.ts'], { cwd: repo, encoding: 'utf8' })
  fs.writeFileSync(r2PatchPath, r2Diff)

  mutateRunMeta(run.reportDir, (disk) => {
    disk.round = 3
    disk.maxRounds = 3
    disk.fixHistory = [
      {
        runId: disk.runId,
        round: 1,
        agent: 'antigravity',
        role: 'origin',
        phase: 'fixed',
        reportDir: disk.reportDir,
        patchPath: r1PatchPath,
        declaredFiles: ['src/app.ts'],
        patchFiles: ['src/app.ts']
      },
      {
        runId: disk.runId,
        round: 2,
        agent: 'antigravity',
        role: 'origin',
        phase: 'fixed',
        reportDir: round2Dir,
        patchPath: r2PatchPath,
        declaredFiles: ['src/other.ts'],
        patchFiles: ['src/other.ts']
      }
    ]
    return true
  })

  // Revert Round 1 strictly via targetRound: 1 (no targetReportDir!) -> reverses src/app.ts without touching src/other.ts
  const rev1 = revertFixerPatch({ clientRequestId: reqId, agent: 'antigravity', targetRunId: run.runId, targetRound: 1 })
  assert.equal(rev1.reverted, true, 'revert via targetRound=1 must succeed: ' + rev1.error)
  assert.ok(fs.readFileSync(path.join(repo, 'src', 'app.ts'), 'utf8').includes('return x + 2'))
  assert.ok(fs.readFileSync(path.join(repo, 'src', 'other.ts'), 'utf8').includes('extra = 2'))
  assert.ok(rev1.run.fixHistory?.find(h => h.round === 1)?.revertedAt, 'Round 1 fixHistory entry marked revertedAt')
  assert.equal(rev1.run.fixHistory?.find(h => h.round === 2)?.revertedAt, undefined, 'Round 2 fixHistory entry untouched')

  // Reapply Round 1 via targetRound: 1 -> restores src/app.ts cleanly
  const reapp1 = reapplyFixerPatch({ clientRequestId: reqId, agent: 'antigravity', targetRunId: run.runId, targetRound: 1 })
  assert.equal(reapp1.reapplied, true, 'reapply via targetRound=1 must succeed: ' + reapp1.error)
  assert.ok(fs.readFileSync(path.join(repo, 'src', 'app.ts'), 'utf8').includes('return x + 10'))
  assert.equal(reapp1.run.fixHistory?.find(h => h.round === 1)?.revertedAt, undefined)
}))

test('Item #122 Wave 1.3 (Cat 5 real bugs): spec.ts peer cross-review omits hardcoded architecture mode, finalize.ts holds unified code r.1 sessions for r.2 reuse, config statusBar ignores legacy reviewMode, and full-repo coverage caps uniformly', async () => isolated(async (_dir, repo) => {
  const ws = makeWs(repo)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'code'
  cfg.reviewers = ['codex', 'antigravity']
  cfg.leadReviewer = undefined
  cfg.reviewPolicy.autoFixAndReReview = false
  cfg.reviewPolicy.autoCloseCompletedSessions = true

  const reqId = `item122-cat5-${randomUUID()}`
  runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: reqId,
    dispatchMode: 'orchestrated',
    resetRound: true,
    execute: makeFocusedChatExec(repo)
  })
  const run = await waitForSettled(reqId)

  // 1. spec.ts:1329 must NOT hardcode reviewMode: "architecture" or [CR Arch R1.2] in unified code mode!
  const coordSpec = fs.readFileSync(path.join(run.reportDir, 'coordinator-spec.md'), 'utf8')
  assert.ok(coordSpec.includes('Intra-Round Peer Cross-Review'), 'unified code mode with >=2 reviewers and no Lead includes Step 2.2 peer cross-review')
  assert.equal(coordSpec.includes('`reviewMode: "architecture"`'), false, 'unified code mode Step 2.2 must NEVER hardcode reviewMode: "architecture"')
  assert.equal(coordSpec.includes('[CR Arch R1.2]'), false, 'unified code mode Step 2.2 must use unified [CR R1.2] subject')

  // 2. finalize.ts:1464 must hold r.1 sessions alive across awaitingCrossReview BEFORE r.2 starts in unified code mode!
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_u_codex', mode: 'structured' } }))
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-antigravity.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_u_agy', mode: 'structured' } }))
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  fs.writeFileSync(run.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  const mid = reconcileRunStatus(reqId)!
  assert.equal(mid.architectureCrossReview?.phase, 'awaitingCrossReview')
  const releaseCallsBeforeCross: string[][] = []
  await finalizeRunLifecycle({
    run: mid,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      if (args[0] === 'orchestration' && args[1] === 'worker-release') releaseCallsBeforeCross.push(args)
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  })
  assert.equal(releaseCallsBeforeCross.length, 0, 'finalizeRunLifecycle must keep r.1 sessions alive in unified code mode during awaitingCrossReview so r.2 can reuse them')

  // Once r.2 cross-review reports land -> finalizeRunLifecycle releases both r.1/r.2 sessions cleanly!
  fs.writeFileSync(path.join(run.reportDir, 'codex-cross-review.md'), '```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(run.reportDir, 'antigravity-cross-review.md'), '```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const converged = reconcileRunStatus(reqId)!
  assert.equal(converged.architectureCrossReview?.phase, 'converged')
  const releaseCallsAfterCross: string[][] = []
  await finalizeRunLifecycle({
    run: converged,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      if (args[0] === 'orchestration' && args[1] === 'worker-release') releaseCallsAfterCross.push(args)
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  })
  assert.equal(releaseCallsAfterCross.length, 2, 'finalizeRunLifecycle releases sessions once unified peer cross-review converges')

  // 3. config.ts:2512 unified statusBarSummary ignores legacy reviewMode === 'architecture'
  const legacyCfg = createDefaultConfig()
  legacyCfg.reviewMode = 'architecture'
  legacyCfg.reviewPolicy.maxRounds = 4
  assert.ok(formatStatusSummary(legacyCfg, 'en').tooltip.includes('Max rounds: 4'))
  assert.ok(formatStatusSummary(legacyCfg, 'zh').tooltip.includes('最大评审轮数：4 轮'))

  // 4. gate.ts:1319/1354 full-repo incomplete coverage caps at PASS_WITH_NOTES for non-legacy architecture runs, while keeping legacy v1.6.2 exempt
  const unifiedFullRepoArch = evaluateGate({
    round: 1,
    maxRounds: 3,
    reviewMode: 'architecture',
    reviewScope: 'full-repo',
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }, coverage: { status: 'partial', skipped: [{ path: 'vendor', reason: 'large' }] } }
    ]
  })
  assert.equal(unifiedFullRepoArch.verdict, 'PASS_WITH_NOTES')
  assert.equal(unifiedFullRepoArch.reason, 'incompleteCoverage')

  const legacyFullRepoArch = evaluateGate({
    round: 1,
    maxRounds: 3,
    reviewMode: 'architecture',
    reviewScope: 'full-repo',
    fixPlan: { executor: 'none', reason: 'architecture-mode', autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false },
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }, coverage: { status: 'partial', skipped: [{ path: 'vendor', reason: 'large' }] } }
    ]
  })
  assert.equal(legacyFullRepoArch.verdict, 'PASS', 'legacy v1.6.2 architecture-mode read-only run stays exempt')
}))
