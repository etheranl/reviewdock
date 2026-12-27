import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createDefaultConfig } from './config'
import type { CrCatalog, CrConfig, CrDesignDocRef, CrReviewLaunchResult } from './protocol'
import * as workerMain from './worker'
import {
  buildContinuationCoordinatorSpecMarkdown,
  buildCoordinatorSpecMarkdown,
  buildReviewSpecMarkdown,
  buildRunSummaryMarkdown,
  buildUnifiedTextDiff,
  captureProposalRevisionSnapshot,
  continueFixAndReReview,
  continueNextRound,
  detectNonDesignModifiedFiles,
  ensureInitialProposalSnapshot,
  getRunStatus,
  isDesignProposalRun,
  isFixPlanConfirmationRequired,
  isSensitiveDesignDocPath,
  listWorkspaceDesignDocCandidates,
  MAX_DESIGN_DOC_BYTES,
  readRunReportDocument,
  refreshInRepoDesignDocSnapshots,
  resolveFixPlan,
  resolveGitScope,
  runMultiAgentReview,
  snapshotDesignDocsIntoRun,
  validateDesignDocPath
} from './review-runner'
import { captureIncrementalFixPatch, captureGitWorktreeTree } from './runner/patch'
import { atomicWriteFile } from './runner/paths'
import { saveRun } from './runner/run-store'
import { syncRunFindingsLedger } from './runner/ledger'

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(process.cwd(), `.cr-fixture-${prefix}`))
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
}

function gitCommitAll(dir: string, message: string): void {
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', message], { cwd: dir, stdio: 'ignore' })
}

const TEST_CATALOG: CrCatalog = {
  devinVendors: [],
  agents: {
    codex: [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['medium', 'high'] }],
    claude: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', efforts: ['medium', 'high'] }],
    antigravity: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro', efforts: ['medium', 'high'] }],
    pi: [],
    'mimo-code': [],
    cursor: [],
    opencode: []
  },
  sources: {
    codex: 'builtin',
    claude: 'builtin',
    antigravity: 'builtin',
    pi: 'builtin',
    'mimo-code': 'builtin',
    cursor: 'builtin',
    opencode: 'builtin'
  },
  devinSource: 'builtin',
  updatedAt: Date.now()
}

function makeTestConfig(overrides?: Partial<CrConfig>): CrConfig {
  const base = createDefaultConfig()
  base.reviewers = ['codex', 'claude']
  base.defaultAgent = 'codex'
  base.reviewPolicy.reviewScope = 'conversation'
  base.reviewPolicy.autoFixAndReReview = true
  base.reviewPolicy.fixWithReviewer = false
  return { ...base, ...overrides }
}

test('listWorkspaceDesignDocCandidates ranks 4 tiers and skips boilerplate, build dirs, and symlinks', async () => {
  const tmp = makeTempDir('rd-design-cand-')
  const ws = path.join(tmp, 'sample-app')
  fs.mkdirSync(ws, { recursive: true })
  try {
    initGitRepo(ws)
    fs.mkdirSync(path.join(ws, 'docs'), { recursive: true })
    fs.mkdirSync(path.join(ws, 'plans'), { recursive: true })
    fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true })
    fs.writeFileSync(path.join(ws, 'README.md'), '# Sample App\n', 'utf8')
    fs.writeFileSync(path.join(ws, 'CHANGELOG.md'), '# Changelog\n', 'utf8')
    fs.writeFileSync(path.join(ws, 'LICENSE.md'), 'MIT\n', 'utf8')
    fs.writeFileSync(path.join(ws, 'CONTRIBUTING.md'), 'Contributing\n', 'utf8')
    fs.writeFileSync(path.join(ws, 'ARCHITECTURE.md'), '# Architecture\n', 'utf8')
    fs.writeFileSync(path.join(ws, 'docs', 'existing-rfc.md'), '# Existing RFC\n', 'utf8')
    fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'README.md'), '# Dep\n', 'utf8')
    gitCommitAll(ws, 'init')

    // Create branch-diff doc
    execFileSync('git', ['checkout', '-b', 'feat/design'], { cwd: ws, stdio: 'ignore' })
    fs.writeFileSync(path.join(ws, 'plans', 'branch-plan.md'), '# Branch Plan\n', 'utf8')
    gitCommitAll(ws, 'add branch plan')

    // Create git-dirty untracked doc
    fs.writeFileSync(path.join(ws, 'docs', 'new-dirty-rfc.md'), '# Dirty RFC\n', 'utf8')

    // Create symlink inside docs pointing outside
    const outside = path.join(tmp, 'outside.md')
    fs.writeFileSync(outside, '# Outside\n', 'utf8')
    fs.symlinkSync(outside, path.join(ws, 'docs', 'escape-link.md'))

    const candidates = await listWorkspaceDesignDocCandidates(ws)
    const paths = candidates.map(c => c.relPath)

    assert.equal(candidates[0].relPath, 'docs/new-dirty-rfc.md')
    assert.equal(candidates[0].source, 'git-dirty')
    assert.equal(candidates[0].dirty, true)

    assert.equal(candidates[1].relPath, 'plans/branch-plan.md')
    assert.equal(candidates[1].source, 'branch-diff')

    assert.ok(paths.includes('docs/existing-rfc.md'))
    assert.ok(paths.includes('ARCHITECTURE.md'))
    assert.ok(paths.includes('README.md'))
    // Boilerplate, node_modules, and symlinks excluded
    assert.ok(!paths.includes('CHANGELOG.md'))
    assert.ok(!paths.includes('LICENSE.md'))
    assert.ok(!paths.includes('CONTRIBUTING.md'))
    assert.ok(!paths.includes('node_modules/pkg/README.md'))
    assert.ok(!paths.includes('docs/escape-link.md'))
    // ARCHITECTURE.md ranks ahead of README.md within root-md
    assert.ok(paths.indexOf('ARCHITECTURE.md') < paths.indexOf('README.md'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('validateDesignDocPath enforces fail-closed security, size, binary, symlink, and external classification', () => {
  const tmp = makeTempDir('rd-design-val-')
  const ws = path.join(tmp, 'sample-app')
  const fakeHome = path.join(tmp, 'home')
  fs.mkdirSync(path.join(ws, 'docs'), { recursive: true })
  fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true })
  fs.mkdirSync(path.join(fakeHome, '.aws'), { recursive: true })
  fs.mkdirSync(path.join(fakeHome, '.orca', 'bots', 'helper'), { recursive: true })
  fs.mkdirSync(path.join(fakeHome, '.claude', 'plans'), { recursive: true })
  try {
    const inRepo = path.join(ws, 'docs', 'rfc.md')
    fs.writeFileSync(inRepo, '# RFC\nLine 2\nLine 3\n', 'utf8')

    const extPlan = path.join(fakeHome, '.claude', 'plans', 'feature-plan.md')
    fs.writeFileSync(extPlan, '# Feature Plan\nSteps\n', 'utf8')

    const emptyFile = path.join(ws, 'docs', 'empty.md')
    fs.writeFileSync(emptyFile, '', 'utf8')

    const hugeFile = path.join(ws, 'docs', 'huge.md')
    fs.writeFileSync(hugeFile, 'a'.repeat(MAX_DESIGN_DOC_BYTES + 16), 'utf8')

    const binFile = path.join(ws, 'docs', 'bin.md')
    fs.writeFileSync(binFile, Buffer.from([0x23, 0x20, 0x00, 0x41, 0x42]))

    const dotEnv = path.join(ws, '.env')
    fs.writeFileSync(dotEnv, 'API_KEY=secret\n', 'utf8')

    const secretDoc = path.join(ws, 'docs', 'my-secret-notes.md')
    fs.writeFileSync(secretDoc, 'secret\n', 'utf8')

    const sshKey = path.join(fakeHome, '.ssh', 'id_ed25519')
    fs.writeFileSync(sshKey, 'PRIVATE KEY\n', 'utf8')

    const botSoul = path.join(fakeHome, '.orca', 'bots', 'helper', 'SOUL.md')
    fs.writeFileSync(botSoul, '# Bot Soul\n', 'utf8')

    const claudeSettings = path.join(fakeHome, '.claude', 'settings.json')
    fs.writeFileSync(claudeSettings, '{}', 'utf8')

    // Symlink inside repo pointing to .env
    const envLink = path.join(ws, 'docs', 'innocent.md')
    fs.symlinkSync(dotEnv, envLink)

    // Valid in-repo
    const r1 = validateDesignDocPath(ws, 'docs/rfc.md', { homeDir: fakeHome })
    assert.equal(r1.ok, true)
    if (r1.ok) {
      assert.equal(r1.doc.isExternal, false)
      assert.equal(r1.doc.relPath, 'docs/rfc.md')
      assert.equal(r1.doc.lineCount, 3)
    }

    // Valid external with ~/ expansion (Claude plan allowed!)
    const rExt = validateDesignDocPath(ws, '~/.claude/plans/feature-plan.md', { homeDir: fakeHome })
    assert.equal(rExt.ok, true)
    if (rExt.ok) {
      assert.equal(rExt.doc.isExternal, true)
      assert.equal(rExt.doc.relPath, undefined)
      assert.equal(rExt.doc.name, 'feature-plan.md')
    }

    // Rejections
    const expectFail = (p: string, code: string) => {
      const res = validateDesignDocPath(ws, p, { homeDir: fakeHome })
      assert.equal(res.ok, false, `Expected failure for ${p}`)
      if (!res.ok) assert.equal(res.errorCode, code, `Expected ${code} for ${p}, got ${res.errorCode}`)
    }
    expectFail('', 'empty-path')
    expectFail('docs/missing.md', 'not-found')
    expectFail('docs', 'not-file')
    expectFail('docs/empty.md', 'empty-file')
    expectFail('docs/huge.md', 'too-large')
    expectFail('docs/bin.md', 'binary-file')
    expectFail('.env', 'sensitive-path')
    expectFail('docs/my-secret-notes.md', 'sensitive-path')
    expectFail('~/.ssh/id_ed25519', 'sensitive-path')
    expectFail('~/.orca/bots/helper/SOUL.md', 'sensitive-path')
    expectFail('~/.claude/settings.json', 'sensitive-path')
    expectFail('docs/innocent.md', 'sensitive-path')
    assert.equal(isSensitiveDesignDocPath(path.join(fakeHome, '.orca', 'cr-models.json'), { homeDir: fakeHome }), true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('snapshotDesignDocsIntoRun, refreshInRepoDesignDocSnapshots, and pure TS proposal diff work cleanly', () => {
  const tmp = makeTempDir('rd-design-snap-')
  const ws = path.join(tmp, 'sample-app')
  const extDir = path.join(tmp, 'external-plans')
  const reportDir = path.join(tmp, 'reports', 'run-1')
  const round2Dir = path.join(reportDir, 'round-2')
  fs.mkdirSync(path.join(ws, 'docs'), { recursive: true })
  fs.mkdirSync(extDir, { recursive: true })
  fs.mkdirSync(reportDir, { recursive: true })
  fs.mkdirSync(round2Dir, { recursive: true })
  try {
    const inRepoFile = path.join(ws, 'docs', 'design.md')
    fs.writeFileSync(inRepoFile, '# Design v1\nSection A\n', 'utf8')
    const extFile = path.join(extDir, 'ext-plan.md')
    fs.writeFileSync(extFile, '# External v1\nOriginal\n', 'utf8')

    // Deduplicates duplicate paths cleanly
    const refs = snapshotDesignDocsIntoRun(ws, reportDir, ['docs/design.md', './docs/design.md', extFile])
    assert.equal(refs.length, 2)
    assert.equal(refs[0].isExternal, false)
    assert.equal(refs[0].relPath, 'docs/design.md')
    assert.equal(refs[1].isExternal, true)
    assert.ok(fs.existsSync(refs[0].snapshotPath))
    assert.ok(fs.existsSync(refs[1].snapshotPath))
    assert.ok(fs.existsSync(path.join(reportDir, 'design-manifest.json')))

    // Max 3 docs enforced
    const extra1 = path.join(ws, 'docs', 'd2.md')
    const extra2 = path.join(ws, 'docs', 'd3.md')
    fs.writeFileSync(extra1, '# D2\n', 'utf8')
    fs.writeFileSync(extra2, '# D3\n', 'utf8')
    assert.throws(() => snapshotDesignDocsIntoRun(ws, reportDir, ['docs/design.md', extFile, extra1, extra2]), /At most 3/)

    // Edit both in-repo and external docs, then refresh for Round 2
    fs.writeFileSync(inRepoFile, '# Design v2\nSection A\nSection B\n', 'utf8')
    fs.writeFileSync(extFile, '# External v2 mutated\n', 'utf8')
    const refreshed = refreshInRepoDesignDocSnapshots(ws, round2Dir, refs)
    assert.equal(refreshed.length, 2)
    assert.match(fs.readFileSync(refreshed[0].snapshotPath, 'utf8'), /Design v2/)
    assert.notEqual(refreshed[0].sha256, refs[0].sha256)
    // External doc stays pinned to original v1 snapshot
    assert.match(fs.readFileSync(refreshed[1].snapshotPath, 'utf8'), /External v1/)
    assert.equal(refreshed[1].sha256, refs[1].sha256)

    // Pure TS unified diff & proposal snapshots
    const diff = buildUnifiedTextDiff('line1\nold\nline3\n', 'line1\nnew\nline3\n', 'a/p0.md', 'b/p1.md')
    assert.match(diff, /^--- a\/p0\.md/m)
    assert.match(diff, /^\+\+\+ b\/p1\.md/m)
    assert.match(diff, /^-old$/m)
    assert.match(diff, /^\+new$/m)

    const briefPath = path.join(reportDir, 'proposal-brief.md')
    fs.writeFileSync(briefPath, '# Initial Plan\nOld detail\n', 'utf8')
    const v0 = ensureInitialProposalSnapshot(reportDir, briefPath, [])
    assert.ok(v0)
    assert.equal(v0!.round, 0)
    assert.equal(v0!.phase, 'initial')

    const revisedPath = path.join(reportDir, 'revised-proposal.md')
    fs.writeFileSync(revisedPath, '# Initial Plan\nRevised detail\n', 'utf8')
    const v1 = captureProposalRevisionSnapshot(reportDir, reportDir, 1, [v0!])
    assert.ok(v1)
    assert.equal(v1!.round, 1)
    assert.equal(v1!.phase, 'revised')
    assert.ok(v1!.diffPath && fs.existsSync(v1!.diffPath))
    assert.match(fs.readFileSync(v1!.diffPath!, 'utf8'), /^\+Revised detail$/m)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('isDesignProposalRun, resolveFixPlan non-git design support, and skipping plan-confirming for design runs', () => {
  assert.equal(isDesignProposalRun({ reviewScope: 'conversation' }), true)
  assert.equal(isDesignProposalRun({ reviewScope: 'auto', resolvedEffectiveMode: 'conversation' }), true)
  assert.equal(isDesignProposalRun({ reviewScope: 'auto', resolvedScopeSummary: 'conversation (clean workspace)' }), true)
  assert.equal(isDesignProposalRun({ reviewScope: 'conversation', isBotHomeOnly: true }), false)
  assert.equal(isDesignProposalRun({ reviewScope: 'uncommitted', resolvedEffectiveMode: 'uncommitted' }), false)

  // Non-git design proposal allows auto-revise (origin with reused chat, or reviewer)
  const nonGitDesignOrigin = resolveFixPlan({
    policy: { autoFixAndReReview: true, fixWithReviewer: false },
    isGitWorkspace: false,
    isDesignProposal: true,
    dispatchMode: 'orchestrated',
    coordinatorStrategy: 'focused-chat',
    coordinatorAgent: 'codex',
    reviewers: ['codex', 'claude']
  })
  assert.equal(nonGitDesignOrigin.executor, 'origin')
  assert.equal(nonGitDesignOrigin.reason, 'ok')

  // Non-git CODE review still downgrades to read-only non-git
  const nonGitCode = resolveFixPlan({
    policy: { autoFixAndReReview: true, fixWithReviewer: false },
    isGitWorkspace: false,
    isDesignProposal: false,
    dispatchMode: 'orchestrated',
    coordinatorStrategy: 'focused-chat',
    coordinatorAgent: 'codex',
    reviewers: ['codex', 'claude']
  })
  assert.equal(nonGitCode.executor, 'none')
  assert.equal(nonGitCode.reason, 'non-git')

  // Bot Home stays strictly read-only even with isDesignProposal: true
  const botDesign = resolveFixPlan({
    policy: { autoFixAndReReview: true, fixWithReviewer: true },
    isGitWorkspace: false,
    isDesignProposal: true,
    dispatchMode: 'orchestrated',
    coordinatorStrategy: 'focused-chat',
    reviewers: ['codex'],
    isBotHomeOnly: true
  })
  assert.equal(botDesign.executor, 'none')
  assert.equal(botDesign.reason, 'bot-home-readonly')

  // isFixPlanConfirmationRequired returns false for design runs, true for code runs
  const baseRun = {
    reviewMode: 'code' as const,
    dispatchMode: 'orchestrated' as const,
    fixPlan: {
      executor: 'origin' as const,
      agent: 'codex' as const,
      reason: 'ok' as const,
      autoFixRequested: true,
      fixWithReviewerRequested: false,
      hasIndependentReReview: true
    },
    round: 1,
    maxRounds: 3,
    expected: ['codex', 'claude'],
    launched: [
      {
        agent: 'codex' as const,
        status: 'accepted' as const,
        stage: 'reportReady' as const,
        requested: {},
        effective: {},
        reportPath: '/tmp/codex-review.md',
        findings: { parsed: true, verdict: 'blocked' as const, high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 }
      }
    ]
  }
  assert.equal(isFixPlanConfirmationRequired({ ...baseRun, reviewScope: 'uncommitted' }), true)
  assert.equal(isFixPlanConfirmationRequired({ ...baseRun, reviewScope: 'conversation' }), false)
  assert.equal(isFixPlanConfirmationRequired({
    ...baseRun,
    reviewScope: 'auto',
    designDocs: [{
      inputPath: 'docs/plan.md',
      resolvedPath: '/sample/docs/plan.md',
      relPath: 'docs/plan.md',
      name: 'plan.md',
      isExternal: false,
      snapshotPath: '/tmp/01-plan.md',
      sha256: 'abc',
      bytes: 10,
      lineCount: 1
    }]
  }), false)
})

test('Step 0 Hybrid 4 cases, Pre-Implementation Rubric, Design-Only Revision Guardrail, and skip Step 2.8 in specs', () => {
  const tmp = makeTempDir('rd-design-spec-')
  const ws = path.join(tmp, 'sample-app')
  const reportDir = path.join(tmp, 'reports', 'r1')
  fs.mkdirSync(path.join(ws, 'docs'), { recursive: true })
  fs.mkdirSync(reportDir, { recursive: true })
  try {
    const cfg = makeTestConfig()
    const inRepoDoc: CrDesignDocRef = {
      inputPath: 'docs/plan.md',
      resolvedPath: path.join(ws, 'docs', 'plan.md'),
      relPath: 'docs/plan.md',
      name: 'plan.md',
      isExternal: false,
      snapshotPath: path.join(reportDir, 'design-inputs', '01-plan.md'),
      sha256: 'abc123',
      bytes: 120,
      lineCount: 15
    }
    const extDoc: CrDesignDocRef = {
      inputPath: '/tmp/ext-plan.md',
      resolvedPath: '/tmp/ext-plan.md',
      name: 'ext-plan.md',
      isExternal: true,
      snapshotPath: path.join(reportDir, 'design-inputs', '01-ext-plan.md'),
      sha256: 'def456',
      bytes: 200,
      lineCount: 25
    }
    const makeRun = (docs?: CrDesignDocRef[], focus = ''): CrReviewLaunchResult => ({
      runId: '20261227T010000Z-test',
      revision: 1,
      clientRequestId: 'req-design-spec-1234',
      round: 1,
      reportDir,
      project: 'sample-app',
      workspacePath: ws,
      dispatchSettled: true,
      ownerPid: process.pid,
      workspaceId: 'ws-sample',
      hostId: 'local',
      kind: 'worktree',
      branch: 'main',
      focus,
      reviewMode: 'code',
      reviewScope: 'conversation',
      resolvedEffectiveMode: 'conversation',
      resolvedScopeSummary: 'conversation (main@abc1234)',
      ...(docs ? { designDocs: docs } : {}),
      maxRounds: 3,
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      autoFixAndReReview: true,
      fixWithReviewer: false,
      allowDirectFixAndReReview: true,
      fixPlan: {
        executor: 'origin',
        agent: 'codex',
        reason: 'ok',
        autoFixRequested: true,
        fixWithReviewerRequested: false,
        hasIndependentReReview: true
      },
      dispatchMode: 'orchestrated',
      originReviewers: ['codex', 'claude'],
      selectionSource: 'configured',
      authorizedSubstitutes: [],
      expected: ['codex', 'claude'],
      actual: ['codex', 'claude'],
      failed: [],
      reportsComplete: false,
      launched: [
        { agent: 'codex', status: 'accepted', stage: 'promptDelivered', requested: {}, effective: {}, reportPath: path.join(reportDir, 'codex-review.md') },
        { agent: 'claude', status: 'accepted', stage: 'promptDelivered', requested: {}, effective: {}, reportPath: path.join(reportDir, 'claude-review.md') }
      ]
    })

    // Case A: designDocs + reusedExisting === true -> Hybrid delta-only Step 0, skips Step 2.8, includes Design-Only Guardrail (in-repo doc target)
    const runA = makeRun([inRepoDoc])
    const coordA = buildCoordinatorSpecMarkdown(runA, cfg, TEST_CATALOG, 'en', { reusedExisting: true, agent: 'codex' })
    assert.match(coordA, /Step 0 — Distill Conversation Delta & Decisions/)
    assert.match(coordA, /DO NOT rewrite, summarize, or copy the full design document text/)
    assert.ok(!coordA.includes('Step 2.8 — Pre-Fix Plan Negotiation'))
    assert.match(coordA, /DESIGN-ONLY REVISION GUARDRAIL/)
    assert.match(coordA, /Revise ONLY the attached in-repo design document\(s\) in place: `docs\/plan\.md`/)

    const revA = buildReviewSpecMarkdown('codex', runA, 'Scope mode: conversation', path.join(reportDir, 'codex-review.md'), 'en', undefined, { coordinatorReused: true })
    assert.match(revA, /Pre-Implementation Design & Plan Review/)
    assert.match(revA, /Mandatory Read-Only Codebase Grounding/)
    assert.match(revA, /Do NOT report "not yet implemented" as a defect/)
    assert.match(revA, /docs\/plan\.md/)
    assert.match(revA, /latest chat decision takes precedence/)

    // Case B: designDocs + reusedExisting === false -> NO Step 0; reviewer spec explicitly notes no distilled chat context
    const coordB = buildCoordinatorSpecMarkdown(runA, cfg, TEST_CATALOG, 'en', { reusedExisting: false, agent: 'codex' })
    assert.ok(!coordB.includes('## Step 0'))
    const revB = buildReviewSpecMarkdown('codex', runA, 'Scope mode: conversation', path.join(reportDir, 'codex-review.md'), 'en', undefined, { coordinatorReused: false })
    assert.match(revB, /No distilled chat context/)
    assert.match(revB, /docs\/plan\.md/)

    // Case C: no designDocs + reusedExisting === true -> full Step 0 distillation; report-dir-only write boundary
    const runC = makeRun(undefined)
    const coordC = buildCoordinatorSpecMarkdown(runC, cfg, TEST_CATALOG, 'en', { reusedExisting: true, agent: 'codex' })
    assert.match(coordC, /Step 0 — Distill Conversation Proposal Into `proposal-brief\.md`/)
    assert.match(coordC, /Allowed Write Target \(Report Directory ONLY/)

    // External-only doc also enforces Report Directory ONLY write boundary
    const runExt = makeRun([extDoc])
    const coordExt = buildCoordinatorSpecMarkdown(runExt, cfg, TEST_CATALOG, 'en', { reusedExisting: false, agent: 'codex' })
    assert.match(coordExt, /Allowed Write Target \(Report Directory ONLY/)
    assert.match(coordExt, /NEVER.*modify, create, or delete production source code/i)

    // Case D: no designDocs + reusedExisting === false + focus -> NO Step 0; reviewer spec explicitly notes no distilled chat context
    const runD = makeRun(undefined, 'Migrate auth middleware to stateless JWT')
    const revD = buildReviewSpecMarkdown('codex', runD, 'Scope mode: conversation', path.join(reportDir, 'codex-review.md'), 'en', undefined, { coordinatorReused: false })
    assert.match(revD, /No distilled chat context/)
    assert.ok(!revD.includes('Read `' + path.join(reportDir, 'proposal-brief.md') + '` thoroughly'))

    // Reviewer proposer-sequential mode also includes DESIGN-ONLY REVISION GUARDRAIL
    const revFixPlan = {
      executor: 'reviewer' as const,
      reviewerFixMode: 'proposer-sequential' as const,
      reason: 'ok' as const,
      autoFixRequested: true,
      fixWithReviewerRequested: true,
      hasIndependentReReview: true
    }
    const coordRevFix = buildCoordinatorSpecMarkdown({ ...runA, fixPlan: revFixPlan, fixWithReviewer: true }, cfg, TEST_CATALOG, 'en', { reusedExisting: true, agent: 'codex', fixPlan: revFixPlan })
    assert.match(coordRevFix, /DESIGN-ONLY REVISION GUARDRAIL/)

    // Continuation spec skips Step 1.0 plan-confirming and includes DESIGN-ONLY REVISION GUARDRAIL
    const contSpec = buildContinuationCoordinatorSpecMarkdown(runA, cfg, TEST_CATALOG, 'en', {
      fromRound: 1,
      fromMaxRounds: 3,
      nextRound: 2,
      newMaxRounds: 3,
      roundDir: path.join(reportDir, 'round-2'),
      previousLedgerPath: path.join(reportDir, 'round-2', 'previous-ledger.json'),
      previousReportPaths: [path.join(reportDir, 'codex-review.md')],
      remainingHigh: 1,
      remainingMedium: 0,
      reusedExisting: true,
      coordinatorAgent: 'codex'
    })
    assert.ok(!contSpec.includes('Step 1.0 — Pre-Fix Plan Negotiation'))
    assert.match(contSpec, /DESIGN-ONLY REVISION GUARDRAIL/)
    assert.match(contSpec, /Pre-Fix Meta-Plan Skipped/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('mechanical git-diff whitelist detects nonDesignFilesModified and summary/reader expose design artifacts', () => {
  const tmp = makeTempDir('rd-design-guard-')
  const ws = path.join(tmp, 'sample-app')
  const prevReportsRoot = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  const reportsRoot = path.join(tmp, 'cr-reports')
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = reportsRoot
  const reportDir = path.join(reportsRoot, 'sample-app-1234', '20261227T020000Z-run1')
  fs.mkdirSync(path.join(ws, 'docs'), { recursive: true })
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
  fs.mkdirSync(reportDir, { recursive: true })
  try {
    initGitRepo(ws)
    fs.writeFileSync(path.join(ws, 'docs', 'plan.md'), '# Plan v1\n', 'utf8')
    fs.writeFileSync(path.join(ws, 'src', 'app.ts'), 'export const x = 1\n', 'utf8')
    gitCommitAll(ws, 'init')

    const docs = snapshotDesignDocsIntoRun(ws, reportDir, ['docs/plan.md'])
    assert.deepEqual(detectNonDesignModifiedFiles(['docs/plan.md'], docs), [])
    assert.deepEqual(detectNonDesignModifiedFiles(['docs/plan.md', 'src/app.ts'], docs), ['src/app.ts'])

    // Capture baseline tree
    const baseTree = captureGitWorktreeTree(ws, path.join(reportDir, '.git-idx-base'))
    assert.ok(baseTree)
    atomicWriteFile(path.join(reportDir, '.fix-tree-start.txt'), baseTree! + '\n')
    atomicWriteFile(path.join(reportDir, '.fix-tree-cursor.txt'), baseTree! + '\n')

    // Simulate a misbehaving fixer that edits BOTH docs/plan.md AND src/app.ts, plus writes revised-proposal.md
    fs.writeFileSync(path.join(ws, 'docs', 'plan.md'), '# Plan v2\nUpdated\n', 'utf8')
    fs.writeFileSync(path.join(ws, 'src', 'app.ts'), 'export const x = 2\n', 'utf8')
    fs.writeFileSync(path.join(reportDir, 'proposal-brief.md'), '# Plan v1\n', 'utf8')
    ensureInitialProposalSnapshot(reportDir, path.join(reportDir, 'proposal-brief.md'), [])
    fs.writeFileSync(path.join(reportDir, 'revised-proposal.md'), '# Plan v2\nUpdated\n', 'utf8')

    const step = {
      agent: 'codex' as const,
      role: 'origin' as const,
      phase: 'fixed' as const,
      reportPath: path.join(reportDir, 'fix-summary-codex.md')
    }
    const run: CrReviewLaunchResult = {
      runId: '20261227T020000Z-run1',
      revision: 1,
      clientRequestId: 'req-guard-test-1234',
      round: 1,
      reportDir,
      project: 'sample-app',
      workspacePath: ws,
      dispatchSettled: true,
      ownerPid: process.pid,
      workspaceId: 'ws-sample',
      hostId: 'local',
      kind: 'worktree',
      branch: 'main',
      focus: '',
      reviewMode: 'code',
      reviewScope: 'conversation',
      resolvedEffectiveMode: 'conversation',
      resolvedScopeSummary: 'conversation (main)',
      designDocs: docs,
      maxRounds: 3,
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      autoFixAndReReview: true,
      fixWithReviewer: false,
      fixPlan: { executor: 'origin', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true },
      fixHandoff: {
        mode: 'singleDirectFix',
        owner: 'originalSession',
        fixerRole: 'origin',
        fixer: 'codex',
        queue: [step],
        reReviewers: ['codex'],
        phase: 'fixApplied',
        startedAt: Date.now(),
        reportPath: step.reportPath
      },
      selectionSource: 'configured',
      authorizedSubstitutes: [],
      expected: ['codex'],
      actual: ['codex'],
      failed: [],
      reportsComplete: true,
      launched: [
        {
          agent: 'codex',
          status: 'accepted',
          stage: 'reportReady',
          requested: {},
          effective: {},
          reportPath: path.join(reportDir, 'codex-review.md'),
          findings: { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 }
        }
      ]
    }

    captureIncrementalFixPatch(run, step, reportDir)
    assert.ok(step.patchPath && fs.existsSync(step.patchPath))
    assert.deepEqual(step.nonDesignFilesModified, ['src/app.ts'])
    assert.ok(Array.isArray(run.proposalSnapshots) && run.proposalSnapshots.some(s => s.phase === 'revised' && Boolean(s.diffPath)))

    const summaryMd = buildRunSummaryMarkdown(run, 'en')
    assert.match(summaryMd, /Design docs/)
    assert.match(summaryMd, /Design-only guardrail warning/)
    assert.match(summaryMd, /`src\/app\.ts`/)
    assert.match(summaryMd, /revised-proposal\.md/)

    // Report Reader exposes proposal, proposalDiff, and designDoc
    const readRevised = readRunReportDocument(run, { kind: 'proposal' })
    assert.equal(readRevised.ok, true)
    assert.match(readRevised.content || '', /Plan v2/)
    assert.ok(readRevised.docs?.some(d => d.kind === 'proposalDiff'))
    assert.ok(readRevised.docs?.some(d => d.kind === 'designDoc'))

    const readDiff = readRunReportDocument(run, { kind: 'proposalDiff' })
    assert.equal(readDiff.ok, true)
    assert.match(readDiff.content || '', /\+Updated/)

    const readSnap = readRunReportDocument(run, { kind: 'designDoc' })
    assert.equal(readSnap.ok, true)
    assert.match(readSnap.content || '', /Plan v1/)
  } finally {
    if (prevReportsRoot === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReportsRoot
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('continueFixAndReReview and continueNextRound carry revised-proposal.md and refresh in-repo designDocs', async () => {
  const tmp = makeTempDir('rd-design-cont-')
  const ws = path.join(tmp, 'sample-app')
  const prevReportsRoot = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  const reportsRoot = path.join(tmp, 'cr-reports')
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = reportsRoot
  fs.mkdirSync(path.join(ws, 'docs'), { recursive: true })
  try {
    initGitRepo(ws)
    fs.writeFileSync(path.join(ws, 'docs', 'spec.md'), '# Spec R1\nInitial\n', 'utf8')
    gitCommitAll(ws, 'init')

    const cfg = makeTestConfig({ reviewers: ['codex', 'claude'] })
    cfg.reviewPolicy.maxRounds = 1
    const resolvedScope = resolveGitScope(ws, 'conversation', 'ws-sample', 'code')
    const fakeExec = async (_bin: string, args: string[]) => {
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              agents: [{ orcaSessionId: 'chat-origin-1', kind: 'chat', agent: 'codex', worktreeId: 'ws-sample', title: 'Design Chat' }]
            }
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
                worktreeId: 'ws-sample',
                path: fs.realpathSync(ws),
                agents: [{ orcaSessionId: 'chat-origin-1', conversationName: 'Design Chat', activity: { listed: true } }]
              }]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'terminal' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { terminals: [] } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { status: 'accepted', receipt: { requestId: 'req-send-1', orcaSessionId: 'orca_session_id:chat-origin-1', delivery: 'delivered' } }
          }),
          stderr: ''
        }
      }
      return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }

    const r1 = runMultiAgentReview({
      config: cfg,
      catalog: TEST_CATALOG,
      workspace: {
        workspaceId: 'ws-sample',
        path: ws,
        displayName: 'sample-app',
        project: 'sample-app',
        branch: 'main',
        kind: 'worktree',
        hostId: 'local'
      },
      clientRequestId: 'req-design-cont-0001',
      scope: 'conversation',
      resolvedScope,
      designDocs: ['docs/spec.md'],
      execute: fakeExec
    })

    // Wait briefly for setImmediate orchestrated dispatch to settle
    await new Promise(r => setTimeout(r, 120))
    const settledR1 = getRunStatus(r1.clientRequestId) ?? r1

    // Simulate Round 1 reports + revised-proposal.md + manual edit to in-repo doc
    const blockedReport = [
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->',
      '```reviewdock-findings',
      '[{"severity":"high","file":"docs/spec.md","line":1,"title":"Missing idempotency key","detail":"Add idempotency key","evidence":"Duplicate retry creates double charge"}]',
      '```'
    ].join('\n')
    const crossReviewDoc = [
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->',
      '```reviewdock-cross-review',
      '{"round":1,"converged":true,"agreements":["Idempotency key required"],"disagreements":[],"additions":[]}',
      '```'
    ].join('\n')
    for (const item of settledR1.launched) {
      fs.writeFileSync(item.reportPath, blockedReport, 'utf8')
      fs.writeFileSync(path.join(settledR1.reportDir, `${item.agent}-cross-review.md`), crossReviewDoc, 'utf8')
      item.stage = 'reportReady'
      item.status = 'accepted'
      item.findings = { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 }
    }
    settledR1.dispatchSettled = true
    settledR1.reportsComplete = true
    settledR1.architectureCrossReview = { phase: 'converged', round: 1, maxRounds: 1, intraRound: true }
    syncRunFindingsLedger(settledR1, settledR1.reportDir, { force: true })
    fs.writeFileSync(path.join(settledR1.reportDir, 'proposal-brief.md'), '# Old Brief R1\n', 'utf8')
    fs.writeFileSync(path.join(settledR1.reportDir, 'revised-proposal.md'), '# Revised Proposal R1\nAdded idempotency\n', 'utf8')
    fs.writeFileSync(path.join(ws, 'docs', 'spec.md'), '# Spec R2\nUpdated in-repo\n', 'utf8')
    saveRun(settledR1)

    // 1) continueFixAndReReview: skips plan-confirming, carries revised-proposal.md -> round-2/proposal-brief.md, refreshes docs/spec.md
    const r2Fix = await continueFixAndReReview({
      run: settledR1,
      config: cfg,
      catalog: TEST_CATALOG,
      execute: fakeExec
    })
    assert.equal(r2Fix.round, 2)
    assert.equal(r2Fix.fixPlanConfirmation, undefined)
    assert.ok(r2Fix.fixHandoff)
    assert.match(fs.readFileSync(path.join(r1.reportDir, 'round-2', 'proposal-brief.md'), 'utf8'), /Revised Proposal R1/)
    assert.ok(r2Fix.designDocs && r2Fix.designDocs.length === 1)
    assert.match(fs.readFileSync(r2Fix.designDocs![0].snapshotPath, 'utf8'), /Spec R2/)

    // Simulate Round 2 settled cleanly (with mandatory reviewdock-verification for RD-001), then test continueNextRound (Round 3 read-only)
    const r2BlockedReport = [
      '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->',
      '```reviewdock-verification',
      '[{"issueId":"RD-001","result":"not_fixed","note":"Still missing idempotency key","evidence":"docs/spec.md:1"}]',
      '```',
      '```reviewdock-findings',
      '[]',
      '```'
    ].join('\n')
    const crossReviewDocR2 = crossReviewDoc.replace(/"round":1/g, '"round":2')
    for (const item of r2Fix.launched) {
      fs.writeFileSync(item.reportPath, r2BlockedReport, 'utf8')
      fs.writeFileSync(path.join(r1.reportDir, 'round-2', `${item.agent}-cross-review.md`), crossReviewDocR2, 'utf8')
      item.stage = 'reportReady'
      item.status = 'accepted'
      item.findings = { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 }
    }
    r2Fix.dispatchSettled = true
    r2Fix.reportsComplete = true
    r2Fix.fixHandoff = undefined
    r2Fix.architectureCrossReview = { phase: 'converged', round: 2, maxRounds: 2, intraRound: true }
    fs.writeFileSync(path.join(r1.reportDir, 'round-2', 'revised-proposal.md'), '# Revised Proposal R2\nFurther refined\n', 'utf8')
    fs.writeFileSync(path.join(ws, 'docs', 'spec.md'), '# Spec R3\nManual edit\n', 'utf8')
    saveRun(r2Fix)

    const r3Ro = await continueNextRound({
      run: r2Fix,
      config: cfg,
      catalog: TEST_CATALOG,
      execute: fakeExec
    })
    assert.equal(r3Ro.round, 3)
    assert.match(fs.readFileSync(path.join(r1.reportDir, 'round-3', 'proposal-brief.md'), 'utf8'), /Revised Proposal R2/)
    assert.ok(r3Ro.designDocs && r3Ro.designDocs.length === 1)
    assert.match(fs.readFileSync(r3Ro.designDocs![0].snapshotPath, 'utf8'), /Spec R3/)
  } finally {
    if (prevReportsRoot === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReportsRoot
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker RPCs cr.listDesignDocs, cr.validateDesignDoc, and cr.runReview Case D fail-closed DESIGN_INPUT_REQUIRED', async () => {
  const dir = makeTempDir('rpc-')
  const ws = path.join(dir, 'sample-app')
  const cfgPath = path.join(dir, 'cr-models.json')
  const reportsDir = path.join(dir, 'cr-reports')
  const fakeOrca = path.join(dir, 'orca')
  const prevCfg = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevReports = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  const prevSkip = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const prevOrca = process.env.CR_MODEL_SWITCHER_ORCA_BIN
  const prevLocale = process.env.REVIEWDOCK_UI_LOCALE
  fs.mkdirSync(path.join(ws, 'docs'), { recursive: true })
  fs.mkdirSync(reportsDir, { recursive: true })
  try {
    initGitRepo(ws)
    fs.writeFileSync(path.join(ws, 'docs', 'api-design.md'), '# API Design\n\nDetails here.\n', 'utf8')
    fs.writeFileSync(path.join(ws, '.env'), 'SECRET=1\n', 'utf8')
    gitCommitAll(ws, 'init')
    const realWs = fs.realpathSync(ws)

    fs.writeFileSync(
      fakeOrca,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'terminal' && args[1] === 'list') {
  process.stdout.write(JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }));
} else if (args[0] === 'agent' && args[1] === 'list') {
  process.stdout.write(JSON.stringify({ ok: true, result: { agents: [] } }));
} else if (args[0] === 'worktree' && args[1] === 'show') {
  process.stdout.write(JSON.stringify({ ok: true, result: { worktree: { id: 'repoS::ws1', hostId: 'local', path: ${JSON.stringify(realWs)} } } }));
} else if (args[0] === 'worktree' && args[1] === 'ps') {
  process.stdout.write(JSON.stringify({ ok: true, result: { truncated: false, worktrees: [{ worktreeId: 'repoS::ws1', hostId: 'local', path: ${JSON.stringify(realWs)}, workspaceKind: 'git' }] } }));
} else {
  process.stdout.write(JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', handle: 'orca_session_id:fake-w' }, prompt: { outcome: 'journaled' }, operationId: 'op-1', dispatchId: 'disp-1' } }));
}
`,
      { mode: 0o755 }
    )

    process.env.CR_MODEL_SWITCHER_CONFIG_PATH = cfgPath
    process.env.CR_MODEL_SWITCHER_REPORTS_DIR = reportsDir
    process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
    process.env.CR_MODEL_SWITCHER_ORCA_BIN = fakeOrca
    process.env.REVIEWDOCK_UI_LOCALE = 'en'

    const workspaces = [
      { id: 'repoS::ws1', name: 'sample-app', path: ws, kind: 'worktree' as const, hostId: 'local', project: 'sample-app', branch: 'main' }
    ]
    const host = mockHost()
    host.respond('workspace.readContext', () => ({
      workspaceId: 'repoS::ws1',
      displayName: 'sample-app',
      branch: 'main',
      terminals: []
    }))
    host.respond('workspace.list', () => ({ workspaces, truncated: false }))

    const worker = await mountWorker(workerMain, { host })
    const s0 = await worker.request('cr.getState')

    const listed = await worker.request('cr.listDesignDocs')
    assert.equal(listed.hasFocusedConversation, false)
    assert.ok(listed.candidates.some(c => c.relPath === 'docs/api-design.md'))

    const okVal = await worker.request('cr.validateDesignDoc', { path: 'docs/api-design.md' })
    assert.equal(okVal.ok, true)
    if (okVal.ok) assert.equal(okVal.doc.relPath, 'docs/api-design.md')

    const badVal = await worker.request('cr.validateDesignDoc', { path: '.env' })
    assert.equal(badVal.ok, false)
    if (!badVal.ok) assert.equal(badVal.errorCode, 'sensitive-path')

    // Case D fail-closed: 0 designDocs + empty focus + no focused conversation -> rejects DESIGN_INPUT_REQUIRED
    await assert.rejects(
      worker.request('cr.runReview', {
        clientRequestId: 'req-design-case-d-empty',
        expectedRevision: s0.revision,
        scope: 'conversation',
        focus: ''
      }),
      /DESIGN_INPUT_REQUIRED/
    )

    // With attached designDoc, Case B launches cleanly even without a focused conversation!
    const launched = await worker.request('cr.runReview', {
      clientRequestId: 'req-design-case-b-doc',
      expectedRevision: s0.revision,
      scope: 'conversation',
      designDocs: ['docs/api-design.md']
    })
    assert.ok(Array.isArray(launched.designDocs) && launched.designDocs.length === 1)
    assert.equal(launched.designDocs![0].relPath, 'docs/api-design.md')
    assert.ok(fs.existsSync(launched.designDocs![0].snapshotPath))

    // Verify designDocs was NEVER persisted into cr-models.json workspaceProfiles!
    if (fs.existsSync(cfgPath)) {
      const cfgRaw = fs.readFileSync(cfgPath, 'utf8')
      assert.ok(!cfgRaw.includes('designDocs'))
      assert.ok(!cfgRaw.includes('api-design.md'))
    }
  } finally {
    workerMain.deactivate()
    if (prevCfg === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
    else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevCfg
    if (prevReports === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReports
    if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
    if (prevOrca === undefined) delete process.env.CR_MODEL_SWITCHER_ORCA_BIN
    else process.env.CR_MODEL_SWITCHER_ORCA_BIN = prevOrca
    if (prevLocale === undefined) delete process.env.REVIEWDOCK_UI_LOCALE
    else process.env.REVIEWDOCK_UI_LOCALE = prevLocale
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
