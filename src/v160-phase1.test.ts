import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { clearGitCommonDirCache, createDefaultConfig } from './config'
import type { CrReviewLaunchResult } from './protocol'
import {
  buildReviewSpecMarkdown,
  buildRunSummaryMarkdown,
  evaluateGate,
  parseReviewCoverageBlock,
  parseReviewReportSummary,
  reconcileRunStatus,
  runMultiAgentReview,
  type FocusedWorkspaceInfo
} from './review-runner'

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

test('O1: unparsed reports fail closed as INCOMPLETE (unparsedReport), preserve blocked-unparsed, and block shouldPreInitFix', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false
  cfg.reviewPolicy.maxRounds = 2

  const execChat = async (_bin: string, args: string[]) => {
    if (args[0] === 'agent' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agents: [{ agent: 'claude', kind: 'chat', orcaSessionId: 'orca_session_id:o1-chat', state: 'idle', worktreeId: ws.workspaceId }]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', requestId: 'req-o1' } }), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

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
