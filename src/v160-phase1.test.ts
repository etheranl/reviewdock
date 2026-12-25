import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { clearGitCommonDirCache, createDefaultConfig } from './config'
import type { CrReviewLaunchResult } from './protocol'
import {
  buildCoordinatorSpecMarkdown,
  buildReviewSpecMarkdown,
  buildRunSummaryMarkdown,
  evaluateGate,
  finalizeRunLifecycle,
  getRunStatus,
  latestWorkspaceRun,
  needsPostReviewFinalization,
  parseReviewCoverageBlock,
  parseReviewReportSummary,
  reconcileExternalRunState,
  reconcileRunStatus,
  runMultiAgentReview,
  signOffReviewRun,
  writeCoordinatorState,
  writeRunSummaryArtifacts,
  type FocusedWorkspaceInfo
} from './review-runner'
import { reviewDocStrings } from './review-i18n'
import type { SupportedUiLocale } from './protocol'

async function isolated(job: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-v160-fixture-')))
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

function initGitRepo(dir: string): string {
  const proj = path.join(dir, 'repo')
  fs.mkdirSync(proj, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', proj, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  git('init', '-b', 'main')
  fs.writeFileSync(path.join(proj, 'index.ts'), 'export const x = 1\n')
  git('add', '.')
  git('commit', '-m', 'init')
  return fs.realpathSync(proj)
}

function makeWorkspace(proj: string, id = 'wt-v160'): FocusedWorkspaceInfo {
  return {
    workspaceId: id,
    path: proj,
    displayName: path.basename(proj),
    project: path.basename(proj),
    branch: 'main',
    kind: 'worktree',
    hostId: 'local'
  }
}

function makeOriginChatExec(ws: FocusedWorkspaceInfo, proj: string, sessionId = 'o-chat-1', agent = 'claude') {
  return async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    }
    if (cmd === 'agent list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { agents: [{ kind: 'chat', agent, state: 'idle', orcaSessionId: sessionId, title: 'Main Chat' }] }
        }),
        stderr: ''
      }
    }
    if (cmd === 'worktree ps') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [{ orcaSessionId: sessionId, activity: { listed: true } }] }]
          }
        }),
        stderr: ''
      }
    }
    if (cmd === 'agent send') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { status: 'accepted', receipt: { requestId: `req-${sessionId}`, orcaSessionId: sessionId, delivery: 'immediate' } }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
}

test('O1: unparsed reports fail closed as INCOMPLETE (unparsedReport), preserve blocked-unparsed, and block shouldPreInitFix', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false
  cfg.reviewPolicy.maxRounds = 2

  const execChat = makeOriginChatExec(ws, proj, 'o1-chat')

  // 1. One valid zero-finding report + one unparsed report -> INCOMPLETE (unparsedReport)
  const run1 = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: `o1-mixed-${randomUUID()}`,
      resetRound: true,
      onSettled: resolve,
      execute: execChat
    })
  })
  fs.writeFileSync(
    run1.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nAll clear.\n'
  )
  fs.writeFileSync(
    run1.launched[1].reportPath,
    'Some unstructured freeform commentary without any structured header or severity counts.\n'
  )
  const rec1 = reconcileRunStatus(run1.clientRequestId)!
  assert.equal(rec1.gate?.verdict, 'INCOMPLETE')
  assert.equal(rec1.gate?.reason, 'unparsedReport')
  assert.equal(rec1.gate?.unparsedCount, 1)
  assert.deepEqual(rec1.gate?.unparsedSlots, ['antigravity'])
  assert.equal(rec1.gate?.needsNextRound, false)
  const sum1 = buildRunSummaryMarkdown(rec1, 'en')
  assert.ok(sum1.includes('Unparsed Report'))
  assert.ok(sum1.includes('`antigravity`'))
  assert.ok(sum1.includes('| UNPARSED |'))

  // 2. All reports unparsed -> INCOMPLETE (unparsedReport)
  const gateAllUnparsed = evaluateGate({
    round: 1,
    maxRounds: 2,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: false, verdict: 'unknown', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } },
      { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: false, verdict: 'unknown', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
    ]
  })
  assert.equal(gateAllUnparsed.verdict, 'INCOMPLETE')
  assert.equal(gateAllUnparsed.reason, 'unparsedReport')
  assert.deepEqual(gateAllUnparsed.unparsedSlots, ['codex', 'antigravity'])

  // 3. Unparsed report with verdict='blocked' + valid zero-finding report -> BLOCKED
  const gateBlockedUnparsed = evaluateGate({
    round: 1,
    maxRounds: 2,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: false, verdict: 'blocked', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } },
      { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
    ]
  })
  assert.equal(gateBlockedUnparsed.verdict, 'BLOCKED')
  assert.equal(gateBlockedUnparsed.reason, 'blockingFindings')
  assert.equal(gateBlockedUnparsed.unparsedCount, 0)

  // 4. Critical guard: 1 Medium report + 1 unparsed report in auto-fix mode must NOT pre-init fixHandoff (fixing)
  const run2 = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: `o1-nofix-${randomUUID()}`,
      resetRound: true,
      onSettled: resolve,
      execute: execChat
    })
  })
  fs.writeFileSync(
    run2.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"medium","file":"index.ts","line":1,"title":"Bug"}]\n```\n'
  )
  fs.writeFileSync(
    run2.launched[1].reportPath,
    'Random text without structured verdict.\n'
  )
  const rec2 = reconcileRunStatus(run2.clientRequestId)!
  assert.equal(rec2.fixPlan?.executor, 'origin')
  assert.equal(rec2.fixHandoff, undefined, 'must not pre-init fixing while another report is unparsed')
  assert.equal(rec2.gate?.verdict, 'INCOMPLETE')
  assert.equal(rec2.gate?.reason, 'unparsedReport')

  // 5. Architecture mode also enforces unparsedReport
  const archCfg = createDefaultConfig()
  archCfg.reviewMode = 'architecture'
  archCfg.reviewers = ['codex', 'antigravity']
  const runArch = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: archCfg,
      catalog,
      clientRequestId: `o1-arch-${randomUUID()}`,
      resetRound: true,
      onSettled: resolve,
      execute: execChat
    })
  })
  fs.writeFileSync(
    runArch.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nDesign looks solid.\n'
  )
  fs.writeFileSync(
    runArch.launched[1].reportPath,
    'Unstructured architecture commentary.\n'
  )
  const recArch = reconcileRunStatus(runArch.clientRequestId)!
  assert.equal(recArch.gate?.verdict, 'INCOMPLETE')
  assert.equal(recArch.gate?.reason, 'unparsedReport')
}))

test('O2: full-repo coverage parsing, JSON isolation, D2 PASS_WITH_NOTES downgrade, and architecture/convergence-lock exemptions', async () => isolated(async (dir) => {
  // 1. Standalone parser: complete, partial, missing, malformed JSON, contradiction
  const covComplete = parseReviewCoverageBlock(
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-coverage\n{"complete":true,"reviewed":["src","tests"],"skipped":[]}\n```\n'
  )
  assert.equal(covComplete.status, 'complete')
  assert.deepEqual(covComplete.reviewed, ['src', 'tests'])
  assert.equal(covComplete.skipped, undefined)

  const covPartial = parseReviewCoverageBlock(
    '```reviewdock-coverage\n{"complete":false,"reviewed":["src/runner"],"skipped":[{"path":"panel","reason":"context limit"}]}\n```\n'
  )
  assert.equal(covPartial.status, 'partial')
  assert.deepEqual(covPartial.skipped, [{ path: 'panel', reason: 'context limit' }])

  const covContradiction = parseReviewCoverageBlock(
    '```reviewdock-coverage\n{"complete":true,"reviewed":["src"],"skipped":[{"path":"panel","reason":"too large"}]}\n```\n'
  )
  assert.equal(covContradiction.status, 'partial')

  assert.equal(parseReviewCoverageBlock('No coverage block here.\n').status, 'undeclared')

  const malformedReport =
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-coverage\n{not valid json\n```\n'
  assert.equal(parseReviewCoverageBlock(malformedReport).status, 'undeclared')
  assert.equal(parseReviewReportSummary(malformedReport).parsed, true, 'malformed coverage JSON must never invalidate findings.parsed')

  // 2. End-to-end full-repo code mode: 1 complete + 1 partial -> PASS_WITH_NOTES (incompleteCoverage)
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy.reviewScope = 'full-repo'
  cfg.reviewPolicy.autoFixAndReReview = false

  const execOk = async () => ({ stdout: JSON.stringify({ ok: true }), stderr: '' })
  const runFull = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: `o2-full-${randomUUID()}`,
      resetRound: true,
      onSettled: resolve,
      execute: execOk
    })
  })
  const specText = fs.readFileSync(path.join(runFull.reportDir, 'spec-codex.md'), 'utf8')
  assert.ok(specText.includes('```reviewdock-coverage'), 'full-repo Round 1 code spec must request reviewdock-coverage')

  fs.writeFileSync(
    runFull.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-coverage\n{"complete":true,"reviewed":["index.ts"],"skipped":[]}\n```\n'
  )
  fs.writeFileSync(
    runFull.launched[1].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-coverage\n{"complete":false,"reviewed":["index.ts"],"skipped":[{"path":"panel","reason":"context limit"}]}\n```\n'
  )
  fs.writeFileSync(path.join(runFull.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(runFull.reportDir, 'antigravity-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  const recFull = reconcileRunStatus(runFull.clientRequestId)!
  assert.equal(recFull.gate?.verdict, 'PASS_WITH_NOTES')
  assert.equal(recFull.gate?.reason, 'incompleteCoverage')
  assert.equal(recFull.gate?.coverageStatus, 'partial')
  const sumFull = buildRunSummaryMarkdown(recFull, 'en')
  assert.ok(sumFull.includes('`panel` (context limit)'))

  // 3. Both complete -> PASS (clean)
  const gateBothComplete = evaluateGate({
    round: 1,
    maxRounds: 2,
    reviewMode: 'code',
    reviewScope: 'full-repo',
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }, coverage: { status: 'complete' } },
      { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }, coverage: { status: 'complete' } }
    ]
  })
  assert.equal(gateBothComplete.verdict, 'PASS')
  assert.equal(gateBothComplete.reason, 'clean')
  assert.equal(gateBothComplete.coverageStatus, 'complete')

  // 4. Non-full-repo scope unaffected; convergence-locked R2 full-repo unaffected & spec omits coverage block
  const gateDiff = evaluateGate({
    round: 1,
    maxRounds: 2,
    reviewMode: 'code',
    reviewScope: 'branch',
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
    ]
  })
  assert.equal(gateDiff.verdict, 'PASS')
  assert.equal(gateDiff.coverageStatus, 'notApplicable')

  const gateConvR2 = evaluateGate({
    round: 2,
    maxRounds: 2,
    reviewMode: 'code',
    reviewScope: 'full-repo',
    previousRunId: runFull.runId,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
    ]
  })
  assert.equal(gateConvR2.verdict, 'PASS')
  assert.equal(gateConvR2.coverageStatus, 'notApplicable')

  const r2Spec = buildReviewSpecMarkdown(
    'codex',
    { ...recFull, round: 2, previousRunId: runFull.runId },
    'Scope mode: full-repo',
    path.join(runFull.reportDir, 'codex-review.md'),
    'en',
    undefined,
    { sameScopeConfirmed: true, previousReports: [runFull.launched[0].reportPath], previousRunId: runFull.runId }
  )
  assert.equal(r2Spec.includes('```reviewdock-coverage'), false, 'convergence-locked Round 2 spec must not request coverage block')

  // 5. Architecture mode whole-repo displays coverage but does NOT downgrade PASS
  const gateArchFull = evaluateGate({
    round: 1,
    maxRounds: 1,
    reviewMode: 'architecture',
    reviewScope: 'auto',
    resolvedScopeSummary: 'architecture-baseline (main@abc1234)',
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 }, coverage: { status: 'partial', skipped: [{ path: 'docs', reason: 'brief' }] } }
    ]
  })
  assert.equal(gateArchFull.verdict, 'PASS')
  assert.equal(gateArchFull.coverageStatus, 'partial')

  const archSpec = buildReviewSpecMarkdown(
    'codex',
    { ...recFull, reviewMode: 'architecture', reviewScope: 'auto' },
    'Scope mode: architecture-baseline (auto requested; clean working tree)',
    path.join(runFull.reportDir, 'codex-review.md'),
    'en'
  )
  assert.ok(archSpec.includes('```reviewdock-coverage'), 'architecture-baseline spec must request coverage declaration')
}))

test('O3: single source of truth summary header, fingerprint-driven R1 HISTORY refresh, LATEST-SUMMARY protection, and coordinator spec parity', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false
  cfg.reviewPolicy.maxRounds = 2
  cfg.reviewPolicy.autoCloseCompletedSessions = false

  const execChat = makeOriginChatExec(ws, proj, 'o3-chat')

  const r1 = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: `o3-r1-${randomUUID()}`,
      resetRound: true,
      onSettled: resolve,
      execute: execChat
    })
  })
  assert.equal(r1.fixPlan?.executor, 'origin')

  // Check coordinator specs across all 3 modes (read-only, origin-fix, reviewer-fix) contain NO self-declare PASS/PASS_WITH_NOTES instruction
  const originCoordSpec = fs.readFileSync(r1.coordinator!.specPath, 'utf8')
  assert.equal(/report\s+PASS\s*\/\s*PASS_WITH_NOTES/i.test(originCoordSpec), false)
  assert.ok(originCoordSpec.includes('reconciledCoordinatorUpdatedAt'))
  assert.ok(originCoordSpec.includes('final === true'))

  const readOnlyCoordSpec = buildCoordinatorSpecMarkdown(
    { ...r1, autoFixAndReReview: false, allowDirectFixAndReReview: false, fixPlan: { executor: 'none', reason: 'policy-off', autoFixRequested: false, fixWithReviewerRequested: false, hasIndependentReReview: false } },
    cfg,
    catalog,
    'en'
  )
  assert.equal(/report\s+PASS\s*\/\s*PASS_WITH_NOTES/i.test(readOnlyCoordSpec), false)
  assert.ok(readOnlyCoordSpec.includes('reviewdock-run-summary'))

  const reviewerFixCoordSpec = buildCoordinatorSpecMarkdown(
    { ...r1, fixWithReviewer: true, fixPlan: { executor: 'reviewer', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: true } },
    cfg,
    catalog,
    'en'
  )
  assert.equal(/report\s+PASS\s*\/\s*PASS_WITH_NOTES/i.test(reviewerFixCoordSpec), false)
  assert.ok(reviewerFixCoordSpec.includes('reviewdock-run-summary'))

  // All 11 locales coordFinalBody reference reviewdock-run-summary & summaryPath, and fix mode points multi-round runs to <finalRoundDir>/review-summary.md
  const locales: SupportedUiLocale[] = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de']
  for (const loc of locales) {
    const bodyFix = reviewDocStrings(loc).coordFinalBody(true, '/tmp/review-summary.md')
    const bodyRo = reviewDocStrings(loc).coordFinalBody(false, '/tmp/review-summary.md')
    assert.ok(bodyFix.includes('reviewdock-run-summary') && bodyFix.includes('verdict'), `locale ${loc} fix body`)
    assert.ok(bodyFix.includes('<finalRoundDir>/review-summary.md'), `locale ${loc} fix body must reference <finalRoundDir>/review-summary.md`)
    assert.ok(bodyRo.includes('reviewdock-run-summary') && bodyRo.includes('verdict'), `locale ${loc} read-only body`)
    assert.equal(bodyRo.includes('<finalRoundDir>/review-summary.md'), false, `locale ${loc} read-only body must not reference follow-up round dir`)
  }
  assert.ok(originCoordSpec.includes('<finalRoundDir>/review-summary.md'), 'multi-round origin coordinator spec must direct final verdict read to <finalRoundDir>/review-summary.md')
  assert.ok(originCoordSpec.includes('<finalRoundDirName>') && originCoordSpec.includes('<finalRound>'), 'multi-round origin coordinator spec must match final round runId and round')
  assert.ok(reviewerFixCoordSpec.includes('<finalRoundDir>/review-summary.md'), 'multi-round reviewer-fix coordinator spec must direct final verdict read to <finalRoundDir>/review-summary.md')
  assert.equal(readOnlyCoordSpec.includes('<finalRoundDir>/review-summary.md'), false, 'read-only coordinator spec must stay pinned to Round 1 review-summary.md')

  // R1 reports arrive with 1 Medium -> auto-fix pre-inits fixing -> summary written with IN_PROGRESS, final: false
  fs.writeFileSync(
    r1.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"medium","file":"index.ts","line":1,"title":"Needs fix"}]\n```\n'
  )
  fs.writeFileSync(
    r1.launched[1].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean.\n'
  )
  fs.writeFileSync(path.join(r1.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(r1.reportDir, 'antigravity-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(r1.reportDir, 'fix-plan.md'), '<!-- reviewdock-fix-plan {"round":1,"attempt":1,"fixer":"claude","targetIssueIds":["RD-001"],"confirmers":["codex"]} -->\nPlan.\n')
  fs.writeFileSync(path.join(r1.reportDir, 'fix-plan-approval-codex.md'), '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"codex","decision":"approved","summary":"OK"}\n```\n')
  const r1Fixing = (await finalizeRunLifecycle({ run: reconcileRunStatus(r1.clientRequestId)!, uiLocale: 'en', execute: execChat }))!
  assert.equal(r1Fixing.gate?.verdict, 'IN_PROGRESS')
  const r1SumBefore = fs.readFileSync(path.join(r1.reportDir, 'review-summary.md'), 'utf8')
  const hBefore = JSON.parse(r1SumBefore.match(/<!-- reviewdock-run-summary (\{[\s\S]*?\}) -->/)![1])
  assert.equal(hBefore.final, false)
  assert.equal(hBefore.verdict, 'IN_PROGRESS')
  assert.equal(hBefore.handoffPhase, 'fixing')

  // Coordinator applies fix and opens external Round 2 directory with its own LATEST-SUMMARY.md
  const bucketDir = path.dirname(r1.reportDir)
  const r2Name = `${new Date(Date.now() + 60_000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-r2`
  const r2Dir = path.join(bucketDir, r2Name)
  fs.mkdirSync(r2Dir, { mode: 0o700 })
  const fixTs = Date.now() + 2000
  fs.writeFileSync(
    path.join(r1.reportDir, 'fix-summary-claude.md'),
    '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["index.ts"],"testsPassed":true} -->\nFixed.\n'
  )
  writeCoordinatorState(r1.reportDir, {
    schemaVersion: 1,
    runId: r1.runId,
    round: 1,
    maxRounds: 2,
    projectDir: proj,
    phase: 'verifying',
    decision: 'fixed',
    expectedReviewers: ['codex', 'antigravity'],
    nextRoundDir: r2Name,
    updatedAt: fixTs
  })
  writeCoordinatorState(r2Dir, {
    schemaVersion: 1,
    runId: r2Name,
    round: 2,
    maxRounds: 2,
    projectDir: proj,
    previousRunId: r1.runId,
    phase: 'collecting',
    expectedReviewers: ['codex', 'antigravity'],
    updatedAt: fixTs + 100
  })
  // Simulate R2 already having written LATEST-SUMMARY.md
  const latestSummaryPath = path.join(bucketDir, 'LATEST-SUMMARY.md')
  fs.writeFileSync(latestSummaryPath, `<!-- reviewdock-run-summary {"runId":"${r2Name}","round":2,"verdict":"PASS","final":true} -->\nR2 latest\n`)

  const r1Settled = reconcileRunStatus(r1.clientRequestId)!
  assert.equal(r1Settled.fixHandoff?.phase, 'reReviewTriggered')
  assert.equal(r1Settled.gate?.verdict, 'BLOCKED')
  assert.ok((r1Settled.reconciledCoordinatorUpdatedAt ?? 0) >= fixTs)
  assert.equal(needsPostReviewFinalization(r1Settled), true, 'verdict transition IN_PROGRESS -> BLOCKED must trigger summary rewrite via fingerprint')

  const r1AfterFinal = (await finalizeRunLifecycle({ run: r1Settled, uiLocale: 'en', execute: execChat }))!
  assert.equal(needsPostReviewFinalization(r1AfterFinal), false)

  const r1SumAfter = fs.readFileSync(path.join(r1.reportDir, 'review-summary.md'), 'utf8')
  const hAfter = JSON.parse(r1SumAfter.match(/<!-- reviewdock-run-summary (\{[\s\S]*?\}) -->/)![1])
  assert.equal(hAfter.final, true)
  assert.equal(hAfter.verdict, 'BLOCKED')
  assert.equal(hAfter.handoffPhase, 'reReviewTriggered')
  assert.ok(hAfter.reconciledCoordinatorUpdatedAt >= fixTs)

  const historyMd = fs.readFileSync(path.join(bucketDir, 'HISTORY.md'), 'utf8')
  assert.ok(historyMd.includes('BLOCKED') && !historyMd.includes('IN_PROGRESS'), 'HISTORY.md R1 entry must update from IN_PROGRESS to BLOCKED')

  const latestAfterR1Refresh = fs.readFileSync(latestSummaryPath, 'utf8')
  assert.ok(latestAfterR1Refresh.includes(r2Name), 're-finalizing superseded R1 must NOT overwrite R2 LATEST-SUMMARY.md')
  // Explicit writeRunSummaryArtifacts with updateLatest: false also preserves LATEST-SUMMARY.md
  writeRunSummaryArtifacts(r1AfterFinal, 'en', { updateLatest: false })
  assert.ok(fs.readFileSync(latestSummaryPath, 'utf8').includes(r2Name))
}))

test('O4: author/fixer rejecting blocking findings as false positives produces NEEDS_SIGN_OFF (authorRejectedFindings)', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false
  cfg.reviewPolicy.maxRounds = 2
  const execChat = makeOriginChatExec(ws, proj, 'o4-chat')

  const run = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: `o4-skip-${randomUUID()}`,
      resetRound: true,
      onSettled: resolve,
      execute: execChat
    })
  })
  fs.writeFileSync(
    run.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":2,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"medium","file":"index.ts","line":1,"title":"Null pointer dereference on empty payload"},{"severity":"medium","file":"index.ts","line":20,"title":"Missing timeout on network socket read"}]\n```\n'
  )
  fs.writeFileSync(
    run.launched[1].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n'
  )
  reconcileRunStatus(run.clientRequestId)
  writeCoordinatorState(run.reportDir, {
    schemaVersion: 1,
    runId: run.runId,
    round: 1,
    maxRounds: 2,
    projectDir: proj,
    phase: 'skipped',
    decision: 'skipped',
    reason: 'Both items are guarded at runtime by upstream schema validation',
    expectedReviewers: ['codex', 'antigravity'],
    updatedAt: Date.now() + 100
  })
  const settled = reconcileRunStatus(run.clientRequestId)!
  assert.equal(settled.fixHandoff?.phase, 'skipped')
  assert.equal(settled.gate?.verdict, 'NEEDS_SIGN_OFF')
  assert.equal(settled.gate?.reason, 'authorRejectedFindings')
  assert.equal(settled.gate?.needsNextRound, false)
  const summaryMd = buildRunSummaryMarkdown(settled, 'en')
  assert.ok(summaryMd.includes('"verdict":"NEEDS_SIGN_OFF"'))
  assert.ok(summaryMd.includes('"reason":"authorRejectedFindings"'))
  assert.ok(summaryMd.includes('Both items are guarded at runtime by upstream schema validation'))
  assert.ok(summaryMd.includes('Null pointer dereference on empty payload') && summaryMd.includes('Missing timeout on network socket read'))

  // Reviewer-fix mode skipped also produces NEEDS_SIGN_OFF (authorRejectedFindings)
  const gateReviewerSkip = evaluateGate({
    round: 1,
    maxRounds: 2,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchSettled: true,
    fixHandoff: {
      mode: 'multiAgentCrossReview',
      fixerRole: 'reviewer',
      fixer: 'codex',
      reReviewers: ['antigravity'],
      phase: 'skipped',
      startedAt: Date.now() - 1000,
      completedAt: Date.now(),
      reportPath: path.join(run.reportDir, 'fix-summary-codex.md'),
      reason: 'Reviewer fixer confirmed false positives'
    },
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'blocked', high: 0, medium: 2, low: 0, info: 0, blocking: 2, total: 2 } },
      { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: '', findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0 } }
    ]
  })
  assert.equal(gateReviewerSkip.verdict, 'NEEDS_SIGN_OFF')
  assert.equal(gateReviewerSkip.reason, 'authorRejectedFindings')
  assert.equal(gateReviewerSkip.needsNextRound, false)
}))

test('O5: user sign-off persists across managed & external runs, updates summary/HISTORY, and enforces (runId, round) & count-increase guards', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false
  cfg.reviewPolicy.maxRounds = 2
  const execChat = makeOriginChatExec(ws, proj, 'o5-chat')

  // 1. Managed run: O4 skipped -> signOffReviewRun -> PASS_WITH_NOTES (userSignedOff), persists across reconcile
  const run = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: `o5-managed-${randomUUID()}`,
      resetRound: true,
      onSettled: resolve,
      execute: execChat
    })
  })
  fs.writeFileSync(
    run.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":2,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"medium","file":"index.ts","line":1,"title":"Schema check already enforced"},{"severity":"medium","file":"index.ts","line":15,"title":"Timeout handled upstream"}]\n```\n'
  )
  fs.writeFileSync(
    run.launched[1].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n'
  )
  reconcileRunStatus(run.clientRequestId)
  writeCoordinatorState(run.reportDir, {
    schemaVersion: 1,
    runId: run.runId,
    round: 1,
    maxRounds: 2,
    projectDir: proj,
    phase: 'skipped',
    decision: 'skipped',
    reason: 'Verified both constraints in caller middleware',
    expectedReviewers: ['codex', 'antigravity'],
    updatedAt: Date.now() + 100
  })
  const needsSign = reconcileRunStatus(run.clientRequestId)!
  assert.equal(needsSign.gate?.verdict, 'NEEDS_SIGN_OFF')

  // Wrong runId/round must reject
  assert.throws(() => signOffReviewRun({ clientRequestId: run.clientRequestId, runId: 'wrong-id', round: 1 }))
  assert.throws(() => signOffReviewRun({ clientRequestId: run.clientRequestId, runId: run.runId, round: 2 }))

  const signed = signOffReviewRun({
    clientRequestId: run.clientRequestId,
    runId: run.runId,
    round: 1,
    reason: 'Reviewed rationale, safe to ship',
    uiLocale: 'en'
  })
  assert.equal(signed.gate?.verdict, 'PASS_WITH_NOTES')
  assert.equal(signed.gate?.reason, 'userSignedOff')
  assert.equal(signed.userSignOff?.runId, run.runId)
  assert.equal(signed.userSignOff?.reason, 'Reviewed rationale, safe to ship')

  // Reload from disk & re-reconcile -> sign-off persists
  assert.equal(getRunStatus(run.clientRequestId)?.gate?.reason, 'userSignedOff')
  assert.equal(reconcileRunStatus(run.clientRequestId)?.gate?.reason, 'userSignedOff')

  const sumMd = fs.readFileSync(path.join(run.reportDir, 'review-summary.md'), 'utf8')
  assert.ok(sumMd.includes('"verdict":"PASS_WITH_NOTES"') && sumMd.includes('"reason":"userSignedOff"'))
  assert.ok(sumMd.includes('Signed off by user'))
  assert.ok(sumMd.includes('Reviewed rationale, safe to ship'))
  assert.ok(sumMd.includes('Verified both constraints in caller middleware'))
  assert.ok(sumMd.includes('Schema check already enforced') && sumMd.includes('Timeout handled upstream'))

  const histMd = fs.readFileSync(path.join(path.dirname(run.reportDir), 'HISTORY.md'), 'utf8')
  assert.ok(histMd.includes('Signed off by user') && histMd.includes('PASS_WITH_NOTES'))

  // Late report adding a new blocking finding invalidates earlier sign-off
  const lateGate = evaluateGate({
    ...signed,
    launched: [
      { ...signed.launched[0], findings: { parsed: true, verdict: 'blocked', high: 1, medium: 2, low: 0, info: 0, blocking: 3, total: 3 } },
      signed.launched[1]
    ]
  })
  assert.equal(lateGate.verdict, 'NEEDS_SIGN_OFF')
  assert.equal(lateGate.reason, 'authorRejectedFindings')

  // New run never inherits sign-off
  const run2 = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: `o5-fresh-${randomUUID()}`,
      resetRound: true,
      onSettled: resolve,
      execute: execChat
    })
  })
  assert.equal(run2.userSignOff, undefined)

  // 2. External Round 2 run sign-off persists in .external-state.json across latestWorkspaceRun & reconcileExternalRunState
  const bucketDir = path.dirname(run2.reportDir)
  const extR2Name = `${new Date(Date.now() + 120_000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-r2-o5`
  const extR2Dir = path.join(bucketDir, extR2Name)
  fs.mkdirSync(extR2Dir, { mode: 0o700 })
  writeCoordinatorState(extR2Dir, {
    schemaVersion: 1,
    runId: extR2Name,
    round: 2,
    maxRounds: 2,
    projectDir: proj,
    previousRunId: run2.runId,
    phase: 'completed',
    expectedReviewers: ['codex'],
    updatedAt: Date.now() + 200
  })
  fs.writeFileSync(
    path.join(extR2Dir, 'spec-codex.md'),
    `# codex Review (Round 2 / 2)\nReview mode: code\nProject directory: ${proj}\nExpected reviewers: codex\nPrevious run: ${run2.runId}\nAt or above the round limit, remaining items must still be resolved or explicitly confirmed by the user.\n`
  )
  fs.writeFileSync(
    path.join(extR2Dir, 'codex-review.md'),
    '<!-- reviewdock-summary {"round":2,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":1,"info":0} -->\nOne low nit.\n'
  )
  const extPolicy = { ...cfg.reviewPolicy, allowPassAtMaxRoundsWithoutMediumOrHigh: false }
  const discovered = latestWorkspaceRun(ws, extPolicy)!
  assert.equal(discovered.runId, extR2Name)
  assert.equal(discovered.gate?.verdict, 'NEEDS_SIGN_OFF')
  assert.equal(discovered.gate?.reason, 'manualSignOffRequired')

  const signedExt = signOffReviewRun({
    clientRequestId: discovered.clientRequestId,
    runId: discovered.runId,
    round: 2,
    reason: 'Acceptable nit',
    fallbackRun: discovered,
    uiLocale: 'en'
  })
  assert.equal(signedExt.gate?.verdict, 'PASS_WITH_NOTES')
  assert.equal(signedExt.gate?.reason, 'userSignedOff')
  // Reload fresh via latestWorkspaceRun & reconcileExternalRunState -> persists!
  const reloadedExt = latestWorkspaceRun(ws, extPolicy)!
  assert.equal(reloadedExt.gate?.verdict, 'PASS_WITH_NOTES')
  assert.equal(reloadedExt.gate?.reason, 'userSignedOff')
  assert.equal(reconcileExternalRunState(reloadedExt).gate?.reason, 'userSignedOff')
}))

test('O6 (D1 default): Low-only sign-off is round-independent across full truth table and parseSpecMetadata remains backward compatible', async () => {
  const { parseSpecMetadata } = await import('./runner/report-parse')

  // Complete 2 x 2 x 3 truth table: allowPass (true/false) x round (1 / maxRounds=2) x (low-only / info-only / zero)
  for (const allowPass of [true, false]) {
    for (const round of [1, 2]) {
      const makeRun = (low: number, info: number) =>
        evaluateGate({
          round,
          maxRounds: 2,
          allowPassAtMaxRoundsWithoutMediumOrHigh: allowPass,
          dispatchSettled: true,
          launched: [
            {
              agent: 'codex',
              status: 'accepted',
              stage: 'reportReady',
              requested: {},
              effective: {},
              reportPath: '',
              findings: { parsed: true, verdict: low + info > 0 ? 'passWithNotes' : 'pass', high: 0, medium: 0, low, info, blocking: 0, total: low + info }
            }
          ]
        })

      // Low-only
      const gLow = makeRun(2, 0)
      assert.equal(gLow.verdict, allowPass ? 'PASS_WITH_NOTES' : 'NEEDS_SIGN_OFF', `allow=${allowPass} round=${round} low-only`)
      assert.equal(gLow.reason, allowPass ? 'advisoryOnly' : 'manualSignOffRequired')

      // Info-only: always PASS_WITH_NOTES
      const gInfo = makeRun(0, 3)
      assert.equal(gInfo.verdict, 'PASS_WITH_NOTES', `allow=${allowPass} round=${round} info-only`)
      assert.equal(gInfo.reason, 'advisoryOnly')

      // Zero findings: always PASS
      const gZero = makeRun(0, 0)
      assert.equal(gZero.verdict, 'PASS', `allow=${allowPass} round=${round} zero`)
      assert.equal(gZero.reason, 'clean')
    }
  }

  // Backward-compatible parseSpecMetadata for BOTH legacy and new O6 wording
  assert.equal(
    parseSpecMetadata('# codex (Round 1 / 2)\nAt or above the round limit with no unresolved Medium / High findings, pass without blocking.\n').allowPassAtMaxRoundsWithoutMediumOrHigh,
    true
  )
  assert.equal(
    parseSpecMetadata('# codex (Round 1 / 2)\nWhen no unresolved Medium / High findings remain, pass without blocking on any round.\n').allowPassAtMaxRoundsWithoutMediumOrHigh,
    true
  )
  assert.equal(
    parseSpecMetadata('# codex (Round 1 / 2)\nAt or above the round limit, remaining items must still be resolved or explicitly confirmed by the user.\n').allowPassAtMaxRoundsWithoutMediumOrHigh,
    false
  )
  assert.equal(
    parseSpecMetadata('# codex (Round 1 / 2)\nWhen only Low findings remain (no Medium / High), remaining items must be explicitly confirmed by the user on every round.\n').allowPassAtMaxRoundsWithoutMediumOrHigh,
    false
  )
})

test('O7: convergence-locked re-review pass states verified prior blocking count and caches it for external rounds', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex']
  cfg.reviewPolicy.maxRounds = 3
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false
  cfg.reviewPolicy.allowDirectFixAndReReview = true

  const execChat = makeOriginChatExec(ws, proj, 'o7-chat')
  const r1ReqId = `o7-r1-${randomUUID()}`
  const r1 = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      config: cfg,
      workspace: ws,
      catalog,
      clientRequestId: r1ReqId,
      dispatchMode: 'orchestrated',
      resetRound: true,
      onSettled: resolve,
      execute: execChat
    })
  })
  assert.equal(r1.convergenceLocked, undefined)
  assert.equal(r1.previousBlockingCount, undefined)

  // Write R1 report with 2 distinct blocking findings
  fs.writeFileSync(
    r1.launched[0].reportPath,
    [
      '<!-- reviewdock-summary {"round":1,"verdict":"blocked","high":1,"medium":1,"low":0,"info":0} -->',
      '```reviewdock-findings',
      '[{"severity":"high","file":"src/a.ts","line":10,"title":"Missing null check in parser"},{"severity":"medium","file":"src/b.ts","line":25,"title":"Unbounded retry loop"}]',
      '```'
    ].join('\n')
  )
  const r1Reconciled = reconcileRunStatus(r1ReqId)!
  assert.equal(r1Reconciled.gate?.verdict, 'IN_PROGRESS')
  assert.equal(r1Reconciled.dedupedFindings?.length, 2)

  // Round 1 clean run should never show regression notice
  const r1PassMock = {
    ...r1Reconciled,
    launched: [{
      ...r1Reconciled.launched[0],
      findings: { verdict: 'pass' as const, high: 0, medium: 0, low: 0, info: 0, blocking: 0, advisory: 0, total: 0, parsed: true }
    }],
    fixHandoff: undefined
  }
  const r1PassSummary = buildRunSummaryMarkdown(r1PassMock, 'en')
  assert.ok(!/Regression check passed/i.test(r1PassSummary))

  // Managed Round 2 via handoffContext captures convergenceLocked & previousBlockingCount=2
  const r2ReqId = `o7-r2-managed-${randomUUID()}`
  const r2Managed = await new Promise<CrReviewLaunchResult>((resolve) => {
    runMultiAgentReview({
      config: cfg,
      workspace: ws,
      catalog,
      clientRequestId: r2ReqId,
      dispatchMode: 'direct',
      handoffContext: {
        fixedBy: 'codex',
        previousRunId: r1.runId,
        previousReports: [r1.launched[0].reportPath],
        fixReportPath: path.join(r1.reportDir, 'fix-summary-codex.md'),
        originReviewers: ['codex'],
        nextRound: 2
      },
      onSettled: resolve,
      execute: async () => ({ stdout: JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', handle: 'orca_session_id:o7-direct' }, prompt: { outcome: 'journaled' } } }), stderr: '' })
    })
  })
  assert.equal(r2Managed.convergenceLocked, true)
  assert.equal(r2Managed.previousBlockingCount, 2)
  fs.writeFileSync(
    r2Managed.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":2,"verdict":"pass","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-verification\n[{"issueId":"RD-001","result":"fixed"},{"issueId":"RD-002","result":"fixed"}]\n```\nVerified fixes.\n'
  )
  const r2Settled = reconcileRunStatus(r2ReqId)!
  assert.equal(r2Settled.gate?.verdict, 'PASS')
  const r2SummaryEn = buildRunSummaryMarkdown(r2Settled, 'en')
  assert.match(r2SummaryEn, /Verified 2 \/ 2 blocking findings; full scope was not re-reviewed/i)
  const r2SummaryZh = buildRunSummaryMarkdown(r2Settled, 'zh')
  assert.match(r2SummaryZh, /已验证 2 \/ 2 条阻断级发现；本轮没有重新审阅全部范围/)

  // Historical run without findings-ledger.json preserves legacy N-count wording
  const legacyNoLedgerEn = buildRunSummaryMarkdown({ ...r2Settled, findingsLedger: undefined }, 'en')
  assert.match(legacyNoLedgerEn, /Regression check passed: verified 2 blocking findings from the previous round; full scope was not re-reviewed/i)
  const legacyNoLedgerZh = buildRunSummaryMarkdown({ ...r2Settled, findingsLedger: undefined }, 'zh')
  assert.match(legacyNoLedgerZh, /回归复核通过：已验证上轮 2 项阻塞问题，未重新全量审阅/)

  // External Round 2 synthesized from coordinator-state.json computes & caches previousBlockingCount in .external-state.json
  // Simulate pre-ledger historical R1 directory so external R2 verifies legacy fallback + caching.
  fs.rmSync(path.join(r1.reportDir, 'findings-ledger.json'), { force: true })
  const bucketDir = path.dirname(r1.reportDir)
  const extR2RunId = `${new Date(Date.now() + 60_000).toISOString().replace(/[-:.]/g, '')}-r2`
  const extR2Dir = path.join(bucketDir, extR2RunId)
  fs.mkdirSync(extR2Dir, { recursive: true })
  fs.writeFileSync(
    path.join(extR2Dir, 'coordinator-state.json'),
    JSON.stringify({
      schemaVersion: 1,
      runId: extR2RunId,
      round: 2,
      maxRounds: 3,
      projectDir: fs.realpathSync(proj),
      previousRunId: r1.runId,
      expectedReviewers: ['codex'],
      phase: 'completed',
      updatedAt: Date.now()
    })
  )
  fs.writeFileSync(
    path.join(extR2Dir, 'codex-review.md'),
    '<!-- reviewdock-summary {"round":2,"verdict":"pass","high":0,"medium":0,"low":1,"info":0} -->\nAll blockers fixed; 1 low note.\n'
  )
  const extRun = latestWorkspaceRun(ws, 3)!
  assert.equal(extRun.runId, extR2RunId)
  assert.equal(extRun.convergenceLocked, true)
  assert.equal(extRun.previousBlockingCount, 2)
  await finalizeRunLifecycle({
    run: extRun,
    uiLocale: 'en',
    execute: async () => ({ stdout: JSON.stringify({ ok: true }), stderr: '' })
  })

  // Verify cached in .external-state.json and survives even if R1 directory is removed
  const sidecar = JSON.parse(fs.readFileSync(path.join(extR2Dir, '.external-state.json'), 'utf8'))
  assert.equal(sidecar.convergenceLocked, true)
  assert.equal(sidecar.previousBlockingCount, 2)
  fs.rmSync(r1.reportDir, { recursive: true, force: true })
  const extRunCached = latestWorkspaceRun(ws, 3)!
  assert.equal(extRunCached.previousBlockingCount, 2)
  const historyMd = fs.readFileSync(path.join(bucketDir, 'HISTORY.md'), 'utf8')
  assert.match(historyMd, /verified 2 blocking findings from the previous round/i)

  // Graceful fallback when previousBlockingCount is unavailable
  const genericSummary = buildRunSummaryMarkdown({ ...extRun, previousBlockingCount: undefined }, 'en')
  assert.match(genericSummary, /Regression check passed: verified fixes from the previous round; full scope was not re-reviewed/i)
}))

test('O8: reviewer specs forbid reading sibling reports in current round dir while permitting spec-referenced artifacts', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const reportDir = path.join(dir, 'reports', 'run-o8')
  fs.mkdirSync(reportDir, { recursive: true })
  const baseRun: CrReviewLaunchResult = {
    runId: 'run-o8',
    revision: 1,
    clientRequestId: 'o8-spec-check-req',
    round: 1,
    startedAt: Date.now(),
    reportDir,
    project: ws.project,
    workspaceId: ws.workspaceId,
    workspacePath: ws.path,
    dispatchSettled: true,
    ownerPid: process.pid,
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    focus: '',
    reviewMode: 'code',
    maxRounds: 2,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex', 'claude'],
    actual: [],
    failed: [],
    reportsComplete: false,
    launched: []
  }

  // 1. Code Round 1
  const codeR1 = buildReviewSpecMarkdown('codex', baseRun, 'Changed files: index.ts', path.join(reportDir, 'codex-review.md'), 'en')
  assert.match(codeR1, /Do NOT read, inspect, or reference sibling reviewers' `\*?-review\.md` or `spec-\*\.md` files inside the current round directory/i)
  assert.ok(codeR1.includes(reportDir))
  assert.match(codeR1, /previous-round reports from earlier directories/i)

  // 2. Code Round 2 (still references previous round report & fix summary while isolating current round dir)
  const prevReport = path.join(dir, 'reports', 'run-o8-r1', 'codex-review.md')
  const prevFix = path.join(dir, 'reports', 'run-o8-r1', 'fix-summary-claude.md')
  const codeR2 = buildReviewSpecMarkdown(
    'codex',
    { ...baseRun, round: 2 },
    'Working tree fixes',
    path.join(reportDir, 'codex-review.md'),
    'en',
    {
      fixedBy: 'claude',
      previousRunId: 'run-o8-r1',
      previousReports: [prevReport],
      fixReportPath: prevFix,
      originReviewers: ['codex', 'claude'],
      nextRound: 2
    }
  )
  assert.ok(codeR2.includes(prevReport))
  assert.ok(codeR2.includes(prevFix))
  assert.match(codeR2, /Do NOT read, inspect, or reference sibling reviewers/i)
  assert.ok(codeR2.includes(reportDir))

  // 3. Architecture mode (still allows proposal-brief.md while isolating current round dir)
  const archSpec = buildReviewSpecMarkdown(
    'codex',
    { ...baseRun, reviewMode: 'architecture', maxRounds: 1 },
    'Architecture review',
    path.join(reportDir, 'codex-review.md'),
    'en'
  )
  assert.ok(archSpec.includes('proposal-brief.md'))
  assert.match(archSpec, /Do NOT read, inspect, or reference sibling reviewers/i)
  assert.ok(archSpec.includes(reportDir))
}))

test('O12 Req 9: single-reviewer reviewer-fix with applied fix surfaces unverified-fix notice in summary and HISTORY', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const reportDir = path.join(dir, 'reports', 'repo-o12', '20261213T040000Z-r1')
  fs.mkdirSync(reportDir, { recursive: true })
  const reportPath = path.join(reportDir, 'codex-review.md')
  fs.writeFileSync(
    reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"pass","high":0,"medium":0,"low":0,"info":0} -->\nFixed issue.\n'
  )

  const baseRun: CrReviewLaunchResult = {
    runId: '20261213T040000Z-r1',
    revision: 2,
    clientRequestId: 'o12-r9-test-req',
    round: 1,
    startedAt: Date.now(),
    completedAt: Date.now(),
    reportDir,
    project: ws.project,
    workspaceId: ws.workspaceId,
    workspacePath: ws.path,
    dispatchSettled: true,
    ownerPid: process.pid,
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    focus: '',
    reviewMode: 'code',
    maxRounds: 2,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoFixAndReReview: true,
    fixWithReviewer: true,
    allowDirectFixAndReReview: true,
    fixPlan: {
      executor: 'reviewer',
      agent: 'codex',
      slotId: 'codex',
      reason: 'ok',
      autoFixRequested: true,
      fixWithReviewerRequested: true,
      hasIndependentReReview: false
    },
    fixHandoff: {
      mode: 'singleDirectFix',
      fixerRole: 'reviewer',
      fixer: 'codex',
      queue: [{
        agent: 'codex',
        role: 'reviewer',
        phase: 'fixed',
        reportPath: path.join(reportDir, 'fix-summary-codex.md'),
        filesChanged: 1,
        changedFiles: ['index.ts'],
        completedAt: Date.now()
      }],
      reReviewers: [],
      phase: 'completed',
      startedAt: Date.now(),
      completedAt: Date.now(),
      reportPath: path.join(reportDir, 'fix-summary-codex.md'),
      filesChanged: 1
    },
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex'],
    actual: ['codex'],
    failed: [],
    reportsComplete: true,
    launched: [{
      agent: 'codex',
      requested: { model: 'gpt-5.4' },
      effective: { model: 'gpt-5.4' },
      stage: 'reportReady',
      status: 'accepted',
      reportPath,
      findings: { verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, parsed: true }
    }]
  }

  // 1. Single-reviewer reviewer-fix with applied fix -> shows notice in EN, ZH, and HISTORY.md
  const sumEn = buildRunSummaryMarkdown(baseRun, 'en')
  assert.match(sumEn, /Fix was not independently re-verified \(single-reviewer fix mode\)/i)
  const sumZh = buildRunSummaryMarkdown(baseRun, 'zh')
  assert.match(sumZh, /该修复未经独立复审验证（单评审者直接修复模式）/)
  writeRunSummaryArtifacts(baseRun, 'en')
  const historyMd = fs.readFileSync(path.join(path.dirname(reportDir), 'HISTORY.md'), 'utf8')
  assert.match(historyMd, /Fix was not independently re-verified/i)

  // 2. Single-reviewer clean run (no fix applied) -> no unverified-fix warning
  const noFixRun: CrReviewLaunchResult = {
    ...baseRun,
    fixHandoff: {
      ...baseRun.fixHandoff!,
      queue: [],
      filesChanged: 0,
      phase: 'completed'
    }
  }
  assert.ok(!/not independently re-verified/i.test(buildRunSummaryMarkdown(noFixRun, 'en')))

  // 3. Multi-reviewer reviewer-fix (hasIndependentReReview: true) -> no unverified-fix warning
  const multiRevRun: CrReviewLaunchResult = {
    ...baseRun,
    fixPlan: { ...baseRun.fixPlan!, hasIndependentReReview: true }
  }
  assert.ok(!/not independently re-verified/i.test(buildRunSummaryMarkdown(multiRevRun, 'en')))

  // 4. Origin-fix mode -> no unverified-fix warning
  const originFixRun: CrReviewLaunchResult = {
    ...baseRun,
    fixPlan: { ...baseRun.fixPlan!, executor: 'origin', hasIndependentReReview: true }
  }
  assert.ok(!/not independently re-verified/i.test(buildRunSummaryMarkdown(originFixRun, 'en')))
}))

test('O2 coverage tip: 11-locale review-summary.md guidance renders only on partial/undeclared coverage and omits on complete/notApplicable', async () => isolated(async (dir) => {
  const allLocales: SupportedUiLocale[] = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de']
  const expectedEn = 'Tip: For large or skipped files, use diff or module-scoped reviews; splitting oversized core files by responsibility can also improve review depth.'
  const expectedZh = '提示：对跳过或抽查的大文件，可改用变更范围或按模块定向深审；长期也可按职责拆分超大核心文件以提升审阅深度。'

  assert.equal(reviewDocStrings('en').coverageIncompleteTip, expectedEn)
  assert.equal(reviewDocStrings('zh').coverageIncompleteTip, expectedZh)
  for (const loc of allLocales) {
    const tip = reviewDocStrings(loc).coverageIncompleteTip
    assert.ok(typeof tip === 'string' && tip.trim().length > 0, `${loc} must define non-empty coverageIncompleteTip`)
    if (loc !== 'en') {
      assert.notEqual(tip, expectedEn, `${loc}.coverageIncompleteTip must be localized, not untranslated English`)
    }
  }

  const proj = initGitRepo(dir)
  const reportDir = path.join(dir, 'reports', 'demo', 'run-cov-tip')
  fs.mkdirSync(reportDir, { recursive: true })
  const reportPath = path.join(reportDir, 'codex-review.md')
  fs.writeFileSync(reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')

  const makeRun = (
    reviewScope: CrReviewLaunchResult['reviewScope'],
    coverage: CrReviewLaunchResult['launched'][number]['coverage'],
    extra?: Partial<Pick<CrReviewLaunchResult, 'round' | 'previousRunId' | 'convergenceLocked'>>
  ): CrReviewLaunchResult => ({
    runId: 'run-cov-tip',
    revision: 1,
    clientRequestId: 'cov-tip-req',
    project: 'demo',
    workspaceId: 'ws-cov-tip',
    workspacePath: proj,
    ownerPid: process.pid,
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    focus: '',
    dispatchMode: 'direct',
    dispatchSettled: true,
    reviewScope,
    reportDir,
    startedAt: Date.now(),
    round: 1,
    maxRounds: 2,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    allowDirectFixAndReReview: false,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex'],
    actual: ['codex'],
    failed: [],
    reportsComplete: true,
    launched: [{
      agent: 'codex',
      requested: { model: 'gpt-5.4' },
      effective: { model: 'gpt-5.4' },
      stage: 'reportReady',
      status: 'accepted',
      reportPath,
      findings: { verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, parsed: true },
      ...(coverage !== undefined ? { coverage } : {})
    }],
    ...extra
  })

  // 1. Partial coverage on full-repo -> includes localized 1-line tip right below Overview table across all 11 locales
  const partialRun = makeRun('full-repo', {
    status: 'partial',
    skipped: [{ path: 'panel/index.html', reason: 'oversized file sampled' }]
  })
  for (const loc of allLocales) {
    const md = buildRunSummaryMarkdown(partialRun, loc)
    const tip = reviewDocStrings(loc).coverageIncompleteTip
    assert.ok(md.includes(`> ${tip}`), `${loc}: partial coverage summary must include tip`)
    const covIdx = md.indexOf(`| ${reviewDocStrings(loc).coverageField} |`)
    const tipIdx = md.indexOf(`> ${tip}`)
    const revIdx = md.indexOf(reviewDocStrings(loc).reviewerResultsHeading)
    assert.ok(covIdx > 0 && tipIdx > covIdx && tipIdx < revIdx, `${loc}: tip must appear between Overview coverage row and Reviewer Results`)
  }

  // 2. Undeclared coverage on full-repo -> includes localized tip
  const undeclaredRun = makeRun('full-repo', undefined)
  for (const loc of ['en', 'zh'] as SupportedUiLocale[]) {
    const md = buildRunSummaryMarkdown(undeclaredRun, loc)
    assert.ok(md.includes(`> ${reviewDocStrings(loc).coverageIncompleteTip}`), `${loc}: undeclared coverage summary must include tip`)
  }

  // 3. Complete coverage on full-repo -> omits tip
  const completeRun = makeRun('full-repo', { status: 'complete' })
  for (const loc of allLocales) {
    const md = buildRunSummaryMarkdown(completeRun, loc)
    assert.equal(md.includes(reviewDocStrings(loc).coverageIncompleteTip), false, `${loc}: complete coverage summary must omit tip`)
  }

  // 4. Non-full-repo scope (notApplicable) and convergence-locked R2 (notApplicable) -> omit tip
  const branchRun = makeRun('branch', { status: 'partial', skipped: [{ path: 'a.ts', reason: 'large' }] })
  assert.equal(buildRunSummaryMarkdown(branchRun, 'en').includes(expectedEn), false, 'branch scope (notApplicable) must omit tip')
  assert.equal(buildRunSummaryMarkdown(branchRun, 'zh').includes(expectedZh), false, 'branch scope zh (notApplicable) must omit tip')

  const convLockedRun = makeRun('full-repo', undefined, { round: 2, previousRunId: 'run-prev', convergenceLocked: true })
  assert.equal(buildRunSummaryMarkdown(convLockedRun, 'en').includes(expectedEn), false, 'convergence-locked R2 (notApplicable) must omit tip')
}))
