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

test('Batch 4.3: architecture specs emit shared Part A baseline + distinct Part B specialist lenses + O8 isolation, coordinator maps lenses, and code mode stays unchanged', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)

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
    now: new Date('2026-01-02T10:00:00.000Z'),
    execute: async () => ({ stdout: replyAccepted('c1'), stderr: '' })
  })
  await tick()
  assert.equal(codeRun.architectureLenses, undefined)
  assert.equal(codeRun.launched[0].architectureLens, undefined)
  assert.equal(codeRun.launched[1].architectureLens, undefined)
  const codeSpec = fs.readFileSync(path.join(codeRun.reportDir, 'spec-codex.md'), 'utf8')
  assert.equal(codeSpec.includes('Assigned architecture lens'), false)
  assert.equal(codeSpec.includes('Part A · Shared Core Decision Baseline'), false)
  assert.equal(codeSpec.includes('reviewdock-architecture-lens'), false)

  // 2. Single-reviewer architecture mode -> balanced-synthesis
  const cfgSingle = createDefaultConfig()
  cfgSingle.reviewMode = 'architecture'
  cfgSingle.reviewers = ['codex']
  const singleRun = runMultiAgentReview({
    workspace: ws,
    config: cfgSingle,
    catalog,
    clientRequestId: 'req-arch-single-lens',
    mode: 'architecture',
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date('2026-01-02T10:05:00.000Z'),
    execute: async () => ({ stdout: replyAccepted('s1'), stderr: '' })
  })
  await tick()
  assert.deepEqual(singleRun.architectureLenses, { codex: 'balanced-synthesis' })
  assert.equal(singleRun.launched[0].architectureLens, 'balanced-synthesis')
  const singleSpec = fs.readFileSync(path.join(singleRun.reportDir, 'spec-codex.md'), 'utf8')
  assert.ok(singleSpec.includes('Assigned architecture lens: `balanced-synthesis`'))
  assert.ok(singleSpec.includes('## Part A · Shared Core Decision Baseline'))
  assert.ok(singleSpec.includes('Simpler / Lower-Cost Alternative'))
  assert.ok(singleSpec.includes('Falsification / Reversal Condition'))
  assert.ok(singleSpec.includes('## Part B · Your Assigned Specialist Lens: Balanced Architecture Synthesis (`balanced-synthesis`)'))
  assert.ok(singleSpec.includes('reviewdock-architecture-lens'))
  assert.ok(singleSpec.includes('Independent Review Isolation'))

  // 3. Multi-reviewer (3 slots) architecture mode -> distinct specialist lenses + coordinator synthesis discipline
  const cfgMulti = createDefaultConfig()
  cfgMulti.reviewMode = 'architecture'
  cfgMulti.reviewers = ['codex', 'antigravity', 'claude']
  const multiRun = runMultiAgentReview({
    workspace: ws,
    config: cfgMulti,
    catalog,
    clientRequestId: 'req-arch-multi-lens',
    mode: 'architecture',
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date('2026-01-02T10:10:00.000Z'),
    execute: async () => ({ stdout: replyAccepted('m1'), stderr: '' })
  })
  await tick()
  assert.deepEqual(multiRun.architectureLenses, {
    codex: 'failure-consistency',
    antigravity: 'security-trust',
    claude: 'simplicity-alternatives'
  })
  const codexSpec = fs.readFileSync(path.join(multiRun.reportDir, 'spec-codex.md'), 'utf8')
  const agySpec = fs.readFileSync(path.join(multiRun.reportDir, 'spec-antigravity.md'), 'utf8')
  const claudeSpec = fs.readFileSync(path.join(multiRun.reportDir, 'spec-claude.md'), 'utf8')
  for (const [specText, expectedLens, expectedTitle] of [
    [codexSpec, 'failure-consistency', 'Failure Modes, State & Consistency'],
    [agySpec, 'security-trust', 'Security, Trust Boundaries & Data Integrity'],
    [claudeSpec, 'simplicity-alternatives', 'Simplicity, Cost & Simpler Alternatives']
  ] as const) {
    assert.ok(specText.includes(`Assigned architecture lens: \`${expectedLens}\``))
    assert.ok(specText.includes('## Part A · Shared Core Decision Baseline'))
    assert.ok(specText.includes('Falsification / Reversal Condition'))
    assert.ok(specText.includes(`## Part B · Your Assigned Specialist Lens: ${expectedTitle} (\`${expectedLens}\`)`))
    assert.ok(specText.includes('*-review.md') && specText.includes('spec-*.md'))
    assert.ok(specText.includes(`"lens":"${expectedLens}"`))
  }
  // Distinct checklists across slots
  assert.notEqual(codexSpec, agySpec)
  assert.notEqual(agySpec, claudeSpec)

  // Coordinator spec maps every slot to its lens and distinguishes shared consensus vs specialist-only findings
  const coordSpec = buildCoordinatorSpecMarkdown(multiRun, cfgMulti, catalog, 'en', { reusedExisting: true, agent: 'codex' })
  assert.ok(coordSpec.includes('lens=`failure-consistency`'))
  assert.ok(coordSpec.includes('lens=`security-trust`'))
  assert.ok(coordSpec.includes('lens=`simplicity-alternatives`'))
  assert.ok(coordSpec.includes('## Architecture Lens Allocation & Synthesis Discipline'))
  assert.ok(coordSpec.includes('Shared Baseline Consensus vs. Disagreement'))
  assert.ok(coordSpec.includes('Simpler Alternatives & Falsification Conditions'))

  // Bundled skills/cr/SKILL.md stays pure English and documents Batch 4 architecture lens rules
  const skillMd = fs.readFileSync(path.resolve('skills/cr/SKILL.md'), 'utf8')
  assert.equal(/[\u4e00-\u9fff]/.test(skillMd), false, 'skills/cr/SKILL.md must remain pure English')
  assert.ok(skillMd.includes('Part A · Shared Core Decision Baseline'))
  assert.ok(skillMd.includes('falsification / reversal condition'))
  assert.ok(skillMd.includes('failure-consistency') && skillMd.includes('security-trust') && skillMd.includes('simplicity-alternatives') && skillMd.includes('evolution-operability') && skillMd.includes('balanced-synthesis'))
  assert.ok(skillMd.includes('reviewdock-architecture-lens'))
}))

test('Batch 4.4: architecture partial retry preserves full-lineup lenses, carries proposal-brief.md + lens report, reruns on lens change, and stays compatible with legacy runs', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex', 'antigravity']

  // Run 1: codex (failure-consistency) succeeds with structured lens block; antigravity (security-trust) fails
  const srcRun = runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: 'req-arch-retry-src',
    mode: 'architecture',
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date('2026-01-02T11:00:00.000Z'),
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
      'Core baseline checked.',
      '```reviewdock-architecture-lens',
      JSON.stringify({
        lens: 'failure-consistency',
        coreVerdict: 'Safe if write locks use CAS.',
        simplerAlternative: 'Use atomic temp-file rename without a background daemon.',
        falsificationCondition: 'If multi-host concurrent writes exceed 100/s, add a coordinator DB.'
      }),
      '```'
    ].join('\n')
  )
  const reconciledSrc = reconcileRunStatus(srcRun.clientRequestId)!
  assert.equal(reconciledSrc.launched[0].architectureLens, 'failure-consistency')
  assert.equal(reconciledSrc.launched[0].architectureLensReport?.lens, 'failure-consistency')
  assert.equal(reconciledSrc.launched[1].architectureLens, 'security-trust')

  // Partial retry with same lineup: codex carried forward (failure-consistency), antigravity reruns with security-trust!
  const retryRun = runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: 'req-arch-retry-2',
    mode: 'architecture',
    dispatchMode: 'direct',
    now: new Date('2026-01-02T11:05:00.000Z'),
    execute: async () => ({ stdout: replyAccepted('arch-2'), stderr: '' })
  })
  await tick()

  assert.equal(retryRun.retryOfRunId, srcRun.runId)
  assert.deepEqual(retryRun.rerunSlots, ['antigravity'])
  assert.deepEqual(retryRun.architectureLenses, {
    codex: 'failure-consistency',
    antigravity: 'security-trust'
  })
  assert.equal(retryRun.launched[0].carriedForward, true)
  assert.equal(retryRun.launched[0].architectureLens, 'failure-consistency')
  assert.equal(
    retryRun.launched[0].architectureLensReport?.simplerAlternative,
    'Use atomic temp-file rename without a background daemon.'
  )
  assert.equal(retryRun.launched[1].carriedForward, undefined)
  assert.equal(retryRun.launched[1].architectureLens, 'security-trust')

  // Critical Batch 3 compatibility check: spec-antigravity.md MUST keep security-trust (never balanced-synthesis or failure-consistency!)
  const rerunSpec = fs.readFileSync(path.join(retryRun.reportDir, 'spec-antigravity.md'), 'utf8')
  assert.ok(rerunSpec.includes('Assigned architecture lens: `security-trust`'))
  assert.ok(rerunSpec.includes('Security, Trust Boundaries & Data Integrity'))
  assert.equal(rerunSpec.includes('balanced-synthesis'), false)
  assert.equal(fs.readFileSync(path.join(retryRun.reportDir, 'proposal-brief.md'), 'utf8'), briefText)
  assert.equal(fs.existsSync(path.join(retryRun.reportDir, 'spec-codex.md')), false, 'carried-forward slot should not regenerate spec')

  // Lineup reorder changes codex from failure-consistency -> security-trust: deterministic planner reruns codex instead of duplicating lens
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
    nowMs: new Date('2026-01-02T11:06:00.000Z').getTime()
  })
  assert.equal(reorderedPlan.eligible, false)
  assert.equal(reorderedPlan.fallbackReason, 'no-eligible-reports')
  assert.deepEqual(reorderedPlan.rerunSlots, ['antigravity', 'codex'])
  assert.deepEqual(reorderedPlan.targetArchitectureLenses, {
    antigravity: 'failure-consistency',
    codex: 'security-trust'
  })

  // Legacy architecture source run (no architectureLens fields) carries forward codex without fabricating a lens while rerunning antigravity with security-trust
  const legacySrc: CrReviewLaunchResult = structuredClone(reconciledSrc)
  delete legacySrc.architectureLenses
  delete legacySrc.launched[0].architectureLens
  delete legacySrc.launched[0].architectureLensReport
  delete legacySrc.launched[1].architectureLens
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
    nowMs: new Date('2026-01-02T11:07:00.000Z').getTime()
  })
  assert.equal(legacyPlan.eligible, true)
  assert.deepEqual(legacyPlan.carriedForwardSlots, ['codex'])
  assert.deepEqual(legacyPlan.rerunSlots, ['antigravity'])
  assert.equal(legacyPlan.carriedForwardMeta[0].architectureLens, undefined)
  assert.deepEqual(legacyPlan.targetArchitectureLenses, {
    codex: 'failure-consistency',
    antigravity: 'security-trust'
  })
}))

test('Batch 4.5: review-summary.md and HISTORY.md render 11-locale lenses and alternatives/falsification conditions while keeping legacy architecture runs compatible', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex', 'antigravity']

  const run = runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: 'req-arch-summary-11',
    mode: 'architecture',
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date('2026-01-02T12:00:00.000Z'),
    execute: async () => ({ stdout: replyAccepted('sum-1'), stderr: '' })
  })
  await tick()

  fs.writeFileSync(
    run.launched[0].reportPath,
    [
      '<!-- reviewdock-summary {"round":1,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":1,"info":0} -->',
      'Failure-mode audit complete.',
      '```reviewdock-architecture-lens',
      JSON.stringify({
        lens: 'failure-consistency',
        coreVerdict: 'Acceptable with idempotency key.',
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
      'Security boundary audit complete.'
    ].join('\n')
  )
  const reconciled = reconcileRunStatus(run.clientRequestId)!
  assert.equal(reconciled.reportsComplete, true)

  const locales: SupportedUiLocale[] = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de']
  for (const loc of locales) {
    const str = reviewDocStrings(loc)
    const summaryMd = buildRunSummaryMarkdown(reconciled, loc, { summaryUpdatedAt: 1_767_355_500_000 })
    assert.ok(summaryMd.includes(`| ${str.archLensesField} |`), `${loc}: summary Overview must include archLensesField`)
    assert.ok(summaryMd.includes(str.archLensNames['failure-consistency']), `${loc}: summary must include failure-consistency localized name`)
    assert.ok(summaryMd.includes(str.archLensNames['security-trust']), `${loc}: summary must include security-trust localized name`)
    assert.ok(summaryMd.includes(str.archAlternativesHeading), `${loc}: summary must include alternatives/falsification heading`)
    assert.ok(summaryMd.includes(str.archSimplerAltLabel), `${loc}: summary must include simplerAlternative label`)
    assert.ok(summaryMd.includes(str.archFalsificationLabel), `${loc}: summary must include falsificationCondition label`)
    assert.ok(summaryMd.includes('Keep synchronous atomic rename instead of background worker queue.'))
    assert.ok(summaryMd.includes('If write throughput exceeds 100 ops/sec, introduce a dedicated queue.'))

    // Upgraded coordinator arch synthesis body preserves 3-section structure across all 11 locales
    const archBody = str.coordArchFinalBody('/tmp/brief.md', '/tmp/summary.md')
    assert.ok(archBody.includes('Multi-Reviewer Consensus Risks'), `${loc}: coordArchFinalBody keeps section 1`)
    assert.ok(archBody.includes('Divergent Trade-offs & Route Disagreements'), `${loc}: coordArchFinalBody keeps section 2`)
    assert.ok(archBody.includes('Open Decisions Needed From You'), `${loc}: coordArchFinalBody keeps section 3`)
  }

  // Write artifacts & verify HISTORY.md includes localized Lenses line
  const docs = writeRunSummaryArtifacts(reconciled, 'zh')
  const historyMd = fs.readFileSync(docs.historyDocPath, 'utf8')
  assert.ok(historyMd.includes('**视角**: `codex` (失败与一致性) · `antigravity` (安全与信任边界)'))

  // Legacy architecture run without architectureLenses / architectureLens / lens block stays clean and omits empty sections
  const legacyRun: CrReviewLaunchResult = structuredClone(reconciled)
  delete legacyRun.architectureLenses
  for (const item of legacyRun.launched) {
    delete item.architectureLens
    delete item.architectureLensReport
    item.reportPath = path.join(run.reportDir, 'antigravity-review.md')
  }
  const legacySummaryEn = buildRunSummaryMarkdown(legacyRun, 'en', { summaryUpdatedAt: 1_767_355_500_000 })
  assert.equal(legacySummaryEn.includes('| Review Lenses |'), false)
  assert.equal(legacySummaryEn.includes('### Simpler Alternatives & Falsification Conditions'), false)
  assert.equal(legacySummaryEn.includes('(Failure & Consistency)'), false)
}))

test('Batch 4.6: worker cr.getLatestRun and cr.getRunStatus expose persisted architectureLenses and per-slot architectureLens without adding config knobs', async () => isolated(async (dir) => {
  const proj = initGitRepo(dir)
  const ws = makeWorkspace(proj, 'wt-worker-arch')
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewMode = 'architecture'
  cfg.reviewers = ['codex', 'antigravity']

  const run = runMultiAgentReview({
    workspace: ws,
    config: cfg,
    catalog,
    clientRequestId: 'req-worker-arch-1',
    mode: 'architecture',
    dispatchMode: 'direct',
    resetRound: true,
    now: new Date('2026-01-02T13:00:00.000Z'),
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
    assert.deepEqual(latest!.architectureLenses, {
      codex: 'failure-consistency',
      antigravity: 'security-trust'
    })
    assert.equal(latest!.launched[0].architectureLens, 'failure-consistency')
    assert.equal(latest!.launched[1].architectureLens, 'security-trust')

    const polled = await worker.request('cr.getRunStatus', {
      clientRequestId: run.clientRequestId
    }) as CrReviewLaunchResult | null
    assert.deepEqual(polled?.architectureLenses, {
      codex: 'failure-consistency',
      antigravity: 'security-trust'
    })
  } finally {
    main.deactivate()
  }
}))
