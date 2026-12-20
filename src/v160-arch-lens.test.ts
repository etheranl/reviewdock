import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { clearGitCommonDirCache, createDefaultConfig } from './config'
import type { CrReviewLaunchResult, SupportedUiLocale } from './protocol'
import { reviewDocStrings } from './review-i18n'
import {
  ALL_ARCHITECTURE_LENS_IDS,
  ARCHITECTURE_LENS_CATALOG,
  MULTI_REVIEWER_ARCHITECTURE_LENSES,
  SINGLE_REVIEWER_ARCHITECTURE_LENS,
  assessReportFileReadiness,
  assignArchitectureLenses,
  buildCoordinatorSpecMarkdown,
  buildRunSummaryMarkdown,
  isArchitectureLensId,
  normalizeArchitectureLensId,
  parseReviewArchitectureLensBlock,
  parseReviewReportSummary,
  planRetryCarryForward,
  reconcileRunStatus,
  resolveGitScope,
  runMultiAgentReview,
  writeRunSummaryArtifacts,
  type FocusedWorkspaceInfo
} from './review-runner'
import * as main from './worker'

async function isolated(job: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-v160-arch-lens-')))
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
  const proj = path.join(dir, 'arch-repo')
  fs.mkdirSync(proj, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', proj, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  git('init', '-b', 'main')
  fs.writeFileSync(path.join(proj, 'docs-rfc.md'), '# Architecture Proposal\nEvent-driven worker queue.\n')
  git('add', '.')
  git('commit', '-m', 'init')
  return fs.realpathSync(proj)
}

function makeWorkspace(proj: string, id = 'wt-arch-lens'): FocusedWorkspaceInfo {
  return {
    workspaceId: id,
    hostId: 'local',
    kind: 'worktree',
    path: proj,
    displayName: path.basename(proj),
    project: 'arch-lens-demo',
    branch: 'main'
  }
}

const replyAccepted = (id = 'session-1') => JSON.stringify({
  ok: true,
  result: { status: 'accepted', launchRef: `orca_session_id:${id}`, launchSurface: 'chat' }
})

const tick = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms))

test('Batch 4.1: assignArchitectureLenses deterministically assigns balanced-synthesis for 1 reviewer, cycles 4 specialist lenses for 2+, and returns empty for code mode', () => {
  // Code mode never assigns architecture lenses
  assert.deepEqual(assignArchitectureLenses(['codex'], 'code'), {})
  assert.deepEqual(assignArchitectureLenses(['codex', 'antigravity'], 'code'), {})
  assert.deepEqual(assignArchitectureLenses(['codex', 'antigravity'], undefined), {})
  assert.deepEqual(assignArchitectureLenses([], 'architecture'), {})

  // Single reviewer -> balanced-synthesis
  assert.deepEqual(assignArchitectureLenses(['codex'], 'architecture'), {
    codex: SINGLE_REVIEWER_ARCHITECTURE_LENS
  })

  // Two reviewers -> failure-consistency + security-trust
  assert.deepEqual(assignArchitectureLenses(['codex', 'antigravity'], 'architecture'), {
    codex: 'failure-consistency',
    antigravity: 'security-trust'
  })

  // Three reviewers -> adds simplicity-alternatives
  assert.deepEqual(assignArchitectureLenses(['codex', 'antigravity', 'claude'], 'architecture'), {
    codex: 'failure-consistency',
    antigravity: 'security-trust',
    claude: 'simplicity-alternatives'
  })

  // Four+ reviewers (including extra slots) -> adds evolution-operability and cycles deterministically
  assert.deepEqual(
    assignArchitectureLenses(['codex', 'antigravity', 'claude', 'devin', 'antigravity__2', 'codex__2'], 'architecture'),
    {
      codex: 'failure-consistency',
      antigravity: 'security-trust',
      claude: 'simplicity-alternatives',
      devin: 'evolution-operability',
      antigravity__2: 'failure-consistency',
      codex__2: 'security-trust'
    }
  )

  // Catalog completeness and normalization helpers
  assert.equal(MULTI_REVIEWER_ARCHITECTURE_LENSES.length, 4)
  for (const id of ALL_ARCHITECTURE_LENS_IDS) {
    assert.equal(isArchitectureLensId(id), true)
    assert.ok(ARCHITECTURE_LENS_CATALOG[id].title.length > 0)
    assert.ok(ARCHITECTURE_LENS_CATALOG[id].checklist.length >= 3)
  }
  assert.equal(normalizeArchitectureLensId('  Security_Trust  '), 'security-trust')
  assert.equal(normalizeArchitectureLensId('unknown-lens'), undefined)
  assert.equal(isArchitectureLensId('unknown-lens'), false)
})

test('Batch 4.2: parseReviewArchitectureLensBlock parses valid blocks, handles missing/malformed JSON gracefully, and never invalidates findings.parsed', () => {
  // Valid full block
  const validMd = [
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":1,"info":0} -->',
    '## Blocking Design Flaws & Risks',
    'None.',
    '```reviewdock-architecture-lens',
    JSON.stringify({
      lens: 'security-trust',
      coreVerdict: 'Sound design once IPC validation is enforced at the host boundary.',
      simplerAlternative: 'Reuse the existing signed RPC channel instead of adding a second local socket.',
      falsificationCondition: 'If third-party untrusted plugins are supported later, move to OS-level sandboxing.'
    }),
    '```'
  ].join('\n')
  const parsed = parseReviewArchitectureLensBlock(validMd)
  assert.deepEqual(parsed, {
    lens: 'security-trust',
    coreVerdict: 'Sound design once IPC validation is enforced at the host boundary.',
    simplerAlternative: 'Reuse the existing signed RPC channel instead of adding a second local socket.',
    falsificationCondition: 'If third-party untrusted plugins are supported later, move to OS-level sandboxing.'
  })
  assert.equal(parseReviewReportSummary(validMd).parsed, true)

  // Partial fields (only falsificationCondition)
  const partialMd = [
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->',
    '```reviewdock-architecture-lens',
    '{"reversalCondition":"If write volume exceeds 200 req/s, replace SQLite with Postgres."}',
    '```'
  ].join('\n')
  assert.deepEqual(parseReviewArchitectureLensBlock(partialMd), {
    falsificationCondition: 'If write volume exceeds 200 req/s, replace SQLite with Postgres.'
  })

  // Malformed JSON inside reviewdock-architecture-lens must return undefined and NEVER break findings.parsed
  const malformedMd = [
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->',
    '```reviewdock-architecture-lens',
    '{ broken json',
    '```'
  ].join('\n')
  assert.equal(parseReviewArchitectureLensBlock(malformedMd), undefined)
  const malformedFindings = parseReviewReportSummary(malformedMd)
  assert.equal(malformedFindings.parsed, true)
  assert.equal(malformedFindings.verdict, 'pass')

  // Legacy report without any lens block returns undefined and parses normally
  const legacyMd = '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nLegacy architecture report.\n'
  assert.equal(parseReviewArchitectureLensBlock(legacyMd), undefined)
  const legacyFindings = parseReviewReportSummary(legacyMd)
  assert.equal(legacyFindings.parsed, true)
  assert.equal(legacyFindings.high, 1)

  // Placeholder values or empty object return undefined
  const emptyObjMd = '```reviewdock-architecture-lens\n{"lens":"unknown","coreVerdict":"<fill>","simplerAlternative":"   "}\n```'
  assert.equal(parseReviewArchitectureLensBlock(emptyObjMd), undefined)

  // assessReportFileReadiness attaches architectureLensReport without interfering with findings.parsed
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-arch-lens-'))
  const prevStability = process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS
  process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '0'
  try {
    const validPath = path.join(tmpDir, 'codex-review.md')
    fs.writeFileSync(validPath, validMd)
    const validReadiness = assessReportFileReadiness(validPath, fs.lstatSync(validPath), { liveState: 'done' })
    assert.equal(validReadiness.ready, true)
    assert.equal(validReadiness.findings?.parsed, true)
    assert.equal(validReadiness.architectureLensReport?.lens, 'security-trust')
    assert.ok(validReadiness.architectureLensReport?.falsificationCondition?.includes('sandboxing'))

    const malformedPath = path.join(tmpDir, 'devin-review.md')
    fs.writeFileSync(malformedPath, malformedMd)
    const malformedReadiness = assessReportFileReadiness(malformedPath, fs.lstatSync(malformedPath), { liveState: 'done' })
    assert.equal(malformedReadiness.ready, true)
    assert.equal(malformedReadiness.findings?.parsed, true)
    assert.equal(malformedReadiness.architectureLensReport, undefined)
  } finally {
    if (prevStability === undefined) delete process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS
    else process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = prevStability
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Batch 4.3: active per-slot lens division is removed — all architecture reviewers receive the unified full rubric with O8 isolation, and code mode stays unchanged', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)
  const baseNow = new Date(Date.now() - 120_000)

  // 1. Code mode: zero architecture lenses, spec unchanged
  const cfgCode = createDefaultConfig()
  cfgCode.reviewMode = 'code'
  cfgCode.reviewers = ['codex', 'antigravity']
  const codeRun = runMultiAgentReview({
    workspace: ws,
    config: cfgCode,
    catalog,
    clientRequestId: 'req-code-no-lens',
    mode: 'code',
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date(baseNow.getTime()),
    execute: async () => ({ stdout: replyAccepted('c1'), stderr: '' })
  })
  await tick()
  assert.equal(codeRun.architectureLenses, undefined)
  assert.equal(codeRun.launched[0].architectureLens, undefined)
  assert.equal(codeRun.launched[1].architectureLens, undefined)
  const codeSpec = fs.readFileSync(path.join(codeRun.reportDir, 'spec-codex.md'), 'utf8')
  assert.equal(codeSpec.includes('Assigned architecture lens'), false)
  assert.equal(codeSpec.includes('reviewdock-architecture-lens'), false)

  // 2. Single-reviewer architecture mode -> unified full rubric, effective maxRounds = 1, NO lens assignment
  const cfgSingle = createDefaultConfig()
  cfgSingle.reviewMode = 'architecture'
  cfgSingle.reviewers = ['codex']
  cfgSingle.reviewPolicy.maxRounds = 3
  const singleRun = runMultiAgentReview({
    workspace: ws,
    config: cfgSingle,
    catalog,
    clientRequestId: 'req-arch-single-unified',
    mode: 'architecture',
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date(baseNow.getTime() + 10_000),
    execute: async () => ({ stdout: replyAccepted('s1'), stderr: '' })
  })
  await tick()
  assert.equal(singleRun.architectureLenses, undefined)
  assert.equal(singleRun.launched[0].architectureLens, undefined)
  assert.equal(singleRun.maxRounds, 3, 'single-reviewer architecture honors configured maxRounds (non-Bot-Home)')
  const singleSpec = fs.readFileSync(path.join(singleRun.reportDir, 'spec-codex.md'), 'utf8')
  assert.equal(singleSpec.includes('Assigned architecture lens'), false)
  assert.equal(singleSpec.includes('Part B · Your Assigned Specialist Lens'), false)
  assert.equal(singleSpec.includes('reviewdock-architecture-lens'), false)
  assert.ok(singleSpec.includes('## Unified Full Architecture & Design Review Rubric (Complete Balanced Audit)'))
  assert.ok(singleSpec.includes('Independent Review Isolation'))

  // 3. Multi-reviewer (3 slots) architecture mode -> EVERY slot gets the SAME unified full rubric, respects maxRounds, NO lens division
  const cfgMulti = createDefaultConfig()
  cfgMulti.reviewMode = 'architecture'
  cfgMulti.reviewers = ['codex', 'antigravity', 'claude']
  cfgMulti.reviewPolicy.maxRounds = 3
  const multiRun = runMultiAgentReview({
    workspace: ws,
    config: cfgMulti,
    catalog,
    clientRequestId: 'req-arch-multi-unified',
    mode: 'architecture',
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date(baseNow.getTime() + 20_000),
    execute: async () => ({ stdout: replyAccepted('m1'), stderr: '' })
  })
  await tick()
  assert.equal(multiRun.architectureLenses, undefined)
  assert.equal(multiRun.maxRounds, 3)
  const codexSpec = fs.readFileSync(path.join(multiRun.reportDir, 'spec-codex.md'), 'utf8')
  const agySpec = fs.readFileSync(path.join(multiRun.reportDir, 'spec-antigravity.md'), 'utf8')
  const claudeSpec = fs.readFileSync(path.join(multiRun.reportDir, 'spec-claude.md'), 'utf8')
  for (const specText of [codexSpec, agySpec, claudeSpec]) {
    assert.equal(specText.includes('Assigned architecture lens'), false)
    assert.equal(specText.includes('Part B · Your Assigned Specialist Lens'), false)
    assert.equal(specText.includes('reviewdock-architecture-lens'), false)
    assert.ok(specText.includes('## Unified Full Architecture & Design Review Rubric (Complete Balanced Audit)'))
    assert.ok(specText.includes('*-review.md') && specText.includes('spec-*.md'))
  }

  // Coordinator spec omits lens allocation and documents intra-round peer cross-review + unified final synthesis
  const coordSpec = buildCoordinatorSpecMarkdown(multiRun, cfgMulti, catalog, 'en', { reusedExisting: true, agent: 'codex' })
  assert.equal(coordSpec.includes('## Architecture Lens Allocation & Synthesis Discipline'), false)
  assert.equal(coordSpec.includes('lens=`failure-consistency`'), false)
  assert.ok(coordSpec.includes('Step 2.2 — Sub-phase 1.2 Intra-Round Peer Cross-Review'))
  assert.ok(coordSpec.includes('Final Architecture Optimization Recommendation'))

  // Bundled skills/cr/SKILL.md stays pure English and documents unified rubric + multi-round peer cross-review
  const skillMd = fs.readFileSync(path.resolve('skills/cr/SKILL.md'), 'utf8')
  assert.equal(/[\u4e00-\u9fff]/.test(skillMd), false, 'skills/cr/SKILL.md must remain pure English')
  assert.ok(skillMd.includes('Unified Full Architecture Rubric'))
  assert.ok(skillMd.includes('reviewdock-cross-review'))
  assert.ok(skillMd.includes('Final Architecture Optimization Recommendation'))
}))

test('Batch 4.4: architecture partial retry carries proposal-brief.md + valid reports cleanly without lens division and stays compatible with reordered lineups and legacy runs', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy.maxRounds = 3
  const baseNow = new Date(Date.now() - 120_000)

  const srcRun = runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: 'req-arch-retry-src',
    mode: 'architecture',
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date(baseNow.getTime()),
    execute: async (_bin, args) => {
      if (args.includes('antigravity')) throw Object.assign(Error('timeout'), { code: 'ENOENT' })
      return { stdout: replyAccepted('arch-1'), stderr: '' }
    }
  })
  await tick()
  const briefText = '# Proposal Brief\nAsync reconciliation queue design.\n'
  fs.writeFileSync(path.join(srcRun.reportDir, 'proposal-brief.md'), briefText)
  fs.writeFileSync(
    srcRun.launched[0].reportPath,
    [
      '<!-- reviewdock-summary {"round":1,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":1,"info":0} -->',
      'Unified architecture review complete.',
      '```reviewdock-cross-review',
      JSON.stringify({
        round: 1,
        converged: false,
        agreements: [],
        disagreements: [],
        additions: [],
        simplerAlternative: 'Use atomic temp-file rename without a background daemon.',
        falsificationCondition: 'If multi-host concurrent writes exceed 100/s, add a coordinator DB.'
      }),
      '```'
    ].join('\n')
  )
  const reconciledSrc = reconcileRunStatus(srcRun.clientRequestId)!
  assert.equal(reconciledSrc.launched[0].architectureLens, undefined)
  assert.equal(reconciledSrc.launched[0].crossReview?.simplerAlternative, 'Use atomic temp-file rename without a background daemon.')

  // Partial retry with same lineup: codex carried forward, antigravity reruns with unified rubric!
  const retryRun = runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: 'req-arch-retry-2',
    mode: 'architecture',
    dispatchMode: 'direct',
    now: new Date(baseNow.getTime() + 10_000),
    execute: async () => ({ stdout: replyAccepted('arch-2'), stderr: '' })
  })
  await tick()

  assert.equal(retryRun.retryOfRunId, srcRun.runId)
  assert.deepEqual(retryRun.rerunSlots, ['antigravity'])
  assert.equal(retryRun.architectureLenses, undefined)
  assert.equal(retryRun.launched[0].carriedForward, true)
  assert.equal(
    retryRun.launched[0].crossReview?.simplerAlternative,
    'Use atomic temp-file rename without a background daemon.'
  )
  assert.equal(retryRun.launched[1].carriedForward, undefined)

  const rerunSpec = fs.readFileSync(path.join(retryRun.reportDir, 'spec-antigravity.md'), 'utf8')
  assert.equal(rerunSpec.includes('Assigned architecture lens'), false)
  assert.ok(rerunSpec.includes('## Unified Full Architecture & Design Review Rubric (Complete Balanced Audit)'))
  assert.equal(fs.readFileSync(path.join(retryRun.reportDir, 'proposal-brief.md'), 'utf8'), briefText)
  assert.equal(fs.existsSync(path.join(retryRun.reportDir, 'spec-codex.md')), false, 'carried-forward slot should not regenerate spec')

  // Lineup reorder STILL carries forward codex cleanly (no bogus lens-change invalidation!)
  const scope = resolveGitScope(proj, 'auto', ws.workspaceId, 'architecture')
  const reorderedPlan = planRetryCarryForward({
    sourceRun: reconciledSrc,
    selectedSlots: ['antigravity', 'codex'],
    config: cfg,
    catalog,
    workspace: ws,
    reviewMode: 'architecture',
    reviewScope: 'auto',
    targetRound: 1,
    scopeToken: scope.preview.scopeToken,
    headSha: scope.headSha,
    baselineDigest: scope.baselineDigest,
    nowMs: baseNow.getTime() + 20_000
  })
  assert.equal(reorderedPlan.eligible, true)
  assert.deepEqual(reorderedPlan.carriedForwardSlots, ['codex'])
  assert.deepEqual(reorderedPlan.rerunSlots, ['antigravity'])

  // Legacy source run carrying old Batch 4 architectureLenses / architectureLens still carries forward safely without crashing
  const legacySrc: CrReviewLaunchResult = structuredClone(reconciledSrc)
  legacySrc.architectureLenses = { codex: 'failure-consistency', antigravity: 'security-trust' }
  legacySrc.launched[0].architectureLens = 'failure-consistency'
  legacySrc.launched[1].architectureLens = 'security-trust'
  const legacyPlan = planRetryCarryForward({
    sourceRun: legacySrc,
    selectedSlots: ['codex', 'antigravity'],
    config: cfg,
    catalog,
    workspace: ws,
    reviewMode: 'architecture',
    reviewScope: 'auto',
    targetRound: 1,
    scopeToken: scope.preview.scopeToken,
    headSha: scope.headSha,
    baselineDigest: scope.baselineDigest,
    nowMs: baseNow.getTime() + 30_000
  })
  assert.equal(legacyPlan.eligible, true)
  assert.deepEqual(legacyPlan.carriedForwardSlots, ['codex'])
  assert.deepEqual(legacyPlan.rerunSlots, ['antigravity'])
}))

test('Batch 4.5: review-summary.md and HISTORY.md render 11-locale cross-review convergence outcomes & alternatives while preserving legacy Batch 4 historical lens rendering safely', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy.maxRounds = 3
  const baseNow = new Date(Date.now() - 60_000)

  const run = runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: 'req-arch-summary-11',
    mode: 'architecture',
    dispatchMode: 'direct',
    resetRound: true,
    now: baseNow,
    execute: async () => ({ stdout: replyAccepted('sum-1'), stderr: '' })
  })
  await tick()

  fs.writeFileSync(
    run.launched[0].reportPath,
    [
      '<!-- reviewdock-summary {"round":1,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":1,"info":0} -->',
      'Unified architecture audit complete.',
      '```reviewdock-cross-review',
      JSON.stringify({
        round: 1,
        converged: false,
        agreements: [],
        disagreements: [],
        additions: [],
        simplerAlternative: 'Keep synchronous atomic rename instead of background worker queue.',
        falsificationCondition: 'If write throughput exceeds 100 ops/sec, introduce a dedicated queue.'
      }),
      '```'
    ].join('\n')
  )
  fs.writeFileSync(
    run.launched[1].reportPath,
    [
      '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->',
      'Unified architecture audit complete.'
    ].join('\n')
  )
  const reconciled = reconcileRunStatus(run.clientRequestId)!
  assert.equal(reconciled.reportsComplete, true)
  assert.equal(reconciled.architectureLenses, undefined)

  const locales: SupportedUiLocale[] = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de']
  for (const loc of locales) {
    const str = reviewDocStrings(loc)
    const summaryMd = buildRunSummaryMarkdown(reconciled, loc, { summaryUpdatedAt: Date.now() })
    assert.equal(summaryMd.includes(`| ${str.archLensesField} |`), false, `${loc}: new architecture run must NOT render active Review Lenses row`)
    assert.ok(summaryMd.includes(`| ${str.archCrossReviewField} |`), `${loc}: summary Overview must include archCrossReviewField`)
    assert.ok(summaryMd.includes(str.archAlternativesHeading), `${loc}: summary must include alternatives/falsification heading`)
    assert.ok(summaryMd.includes(str.archSimplerAltLabel), `${loc}: summary must include simplerAlternative label`)
    assert.ok(summaryMd.includes(str.archFalsificationLabel), `${loc}: summary must include falsificationCondition label`)
    assert.ok(summaryMd.includes('Keep synchronous atomic rename instead of background worker queue.'))
    assert.ok(summaryMd.includes('If write throughput exceeds 100 ops/sec, introduce a dedicated queue.'))

    // Upgraded coordinator arch synthesis body instructs unified Final Architecture Optimization Recommendation across all 11 locales
    const archBody = str.coordArchFinalBody('/tmp/brief.md', '/tmp/summary.md')
    assert.ok(archBody.includes('/tmp/brief.md') && archBody.includes('/tmp/summary.md'), `${loc}: coordArchFinalBody references brief and summary paths`)
    assert.ok(archBody.includes('maxRounds'), `${loc}: coordArchFinalBody respects maxRounds`)
  }

  // Write artifacts & verify HISTORY.md includes localized cross-review outcome (and NO active Lenses line)
  const docs = writeRunSummaryArtifacts(reconciled, 'zh')
  const historyMd = fs.readFileSync(docs.historyDocPath, 'utf8')
  assert.ok(historyMd.includes('**交叉评审**:'))
  assert.equal(historyMd.includes('**视角**:'), false)

  // Historical Batch 4 run containing legacy architectureLenses + architectureLensReport still deserializes and renders safely!
  const legacyBatch4Run: CrReviewLaunchResult = structuredClone(reconciled)
  legacyBatch4Run.architectureLenses = { codex: 'failure-consistency', antigravity: 'security-trust' }
  legacyBatch4Run.launched[0].architectureLens = 'failure-consistency'
  legacyBatch4Run.launched[0].architectureLensReport = {
    lens: 'failure-consistency',
    simplerAlternative: 'Legacy simpler alternative.',
    falsificationCondition: 'Legacy reversal condition.'
  }
  delete legacyBatch4Run.launched[0].crossReview
  legacyBatch4Run.launched[1].architectureLens = 'security-trust'
  const legacyBatch4Summary = buildRunSummaryMarkdown(legacyBatch4Run, 'en', { summaryUpdatedAt: Date.now() })
  assert.ok(legacyBatch4Summary.includes('| Review Lenses |'))
  assert.ok(legacyBatch4Summary.includes('Failure & Consistency'))
  assert.ok(legacyBatch4Summary.includes('Legacy simpler alternative.'))
}))

test('Batch 4.6: worker cr.getLatestRun and cr.getRunStatus expose multi-round architecture config without active architectureLenses', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj, 'wt-worker-arch')
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex', 'antigravity']
  cfg.reviewPolicy.maxRounds = 3

  const run = runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: 'req-worker-arch-1',
    mode: 'architecture',
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date(Date.now() - 30_000),
    execute: async () => ({ stdout: replyAccepted('w1'), stderr: '' })
  })
  await tick()

  const host = mockHost()
  host.respond('workspace.readContext', {
    workspaceId: ws.workspaceId,
    displayName: ws.displayName,
    branch: ws.branch,
    terminals: []
  })
  host.respond('workspace.list', {
    workspaces: [{
      id: ws.workspaceId,
      name: ws.displayName,
      path: proj,
      kind: 'worktree',
      hostId: 'local',
      project: ws.project,
      branch: ws.branch
    }],
    truncated: false
  })
  const worker = await mountWorker(main, { host })
  try {
    const latest = await worker.request('cr.getLatestRun') as CrReviewLaunchResult | null
    assert.ok(latest, 'cr.getLatestRun must return latest architecture run')
    assert.equal(latest!.runId, run.runId)
    assert.equal(latest!.maxRounds, 3)
    assert.equal(latest!.architectureLenses, undefined)
    assert.equal(latest!.launched[0].architectureLens, undefined)
    assert.equal(latest!.launched[1].architectureLens, undefined)

    const polled = await worker.request('cr.getRunStatus', {
      clientRequestId: run.clientRequestId
    }) as CrReviewLaunchResult | null
    assert.equal(polled?.maxRounds, 3)
    assert.equal(polled?.architectureLenses, undefined)
  } finally {
    main.deactivate()
  }
}))
