import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { clearGitCommonDirCache, createDefaultConfig } from './config'
import type { CrReviewLaunchResult, SupportedUiLocale } from './protocol'
import { reviewDocStrings } from './review-i18n'
import {
  applyUserFindingDecision,
  buildCoordinatorSpecMarkdown,
  buildReviewSpecMarkdown,
  buildRunSummaryMarkdown,
  computeProposerFixQueue,
  evaluateConvergenceHalt,
  getActiveDevinLaunchSlots,
  getRunStatus,
  isProposerSequentialFixPlan,
  readFindingsLedger,
  reapplyFixerPatch,
  reconcileRunStatus,
  resolveFixPatchFileName,
  resolveFixPlan,
  resolveReReviewersForFixPlan,
  revertFixerPatch,
  runMultiAgentReview,
  stopActiveReview,
  writeCoordinatorState,
  writeFindingsLedger,
  writeRunSummaryArtifacts,
  type FocusedWorkspaceInfo
} from './review-runner'
import * as main from './worker'

const ALL_11_LOCALES: SupportedUiLocale[] = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de']

async function isolated(job: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-self-fix-fixture-')))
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

function initGitRepo(dir: string, files: Record<string, string>, repoName = 'repo'): string {
  const proj = path.join(dir, repoName)
  fs.mkdirSync(proj, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', proj, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  git('init', '-b', 'main')
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(proj, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
  }
  git('add', '.')
  git('commit', '-m', 'init')
  return fs.realpathSync(proj)
}

function makeWorkspace(proj: string, id = 'wt-self-fix', kind: FocusedWorkspaceInfo['kind'] = 'worktree'): FocusedWorkspaceInfo {
  return {
    workspaceId: id,
    path: proj,
    displayName: path.basename(proj),
    project: path.basename(proj),
    branch: 'main',
    kind,
    hostId: 'local'
  }
}

function makeOrchestratedExec(handlePrefix = 'coord-self-fix') {
  let seq = 0
  return async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    }
    if (cmd === 'agent list') {
      return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    }
    if (cmd === 'worktree ps') {
      return { stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }), stderr: '' }
    }
    if (cmd === 'agent send') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { status: 'accepted', receipt: { requestId: `req-${++seq}`, orcaSessionId: args[args.indexOf('--id') + 1] } }
        }),
        stderr: ''
      }
    }
    if (cmd === 'orchestration send' || cmd === 'orchestration worker-release' || cmd === 'orchestration worker-stop') {
      return { stdout: JSON.stringify({ ok: true, result: { delivered: true, released: true } }), stderr: '' }
    }
    return {
      stdout: JSON.stringify({
        ok: true,
        result: {
          outcome: { kind: 'structured', handle: `orca_session_id:${handlePrefix}-${++seq}` },
          prompt: { outcome: 'journaled' },
          operationId: `op-${seq}`,
          dispatchId: `dispatch-${seq}`
        }
      }),
      stderr: ''
    }
  }
}

function extractHookEnv(res: unknown): Record<string, string | undefined> | undefined {
  if (!res || typeof res !== 'object') return undefined
  const obj = res as { event?: { env?: Record<string, string | undefined> }; env?: Record<string, string | undefined>; result?: { env?: Record<string, string | undefined> } }
  return obj.event?.env ?? obj.env ?? obj.result?.env
}

function runPrepareTriage(reportDir: string, extraArgs: string[] = []): string {
  const scriptPath = path.join(reportDir, 'prepare-triage.mjs')
  assert.ok(fs.existsSync(scriptPath), 'prepare-triage.mjs must exist in reportDir')
  return execFileSync(process.execPath, [scriptPath, ...extraArgs], {
    cwd: reportDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

test('proposer-sequential: when only Slot #2 reports blocking findings, ONLY Slot #2 fixes (never Slot #1) with exact Devin model routing', async () =>
  isolated(async dir => {
    const proj = initGitRepo(dir, {
      'src/service.ts': 'export function fetchUser(id: string) { return id }\n',
      'src/helper.ts': 'export const ok = true\n'
    })
    const ws = makeWorkspace(proj, 'wt-slot2-only')
    const catalog = discoverCatalog(true)
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'devin']
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = true
    cfg.reviewPolicy.maxRounds = 3
    cfg.agents.devin = { model: 'claude-opus-4-6-max' }

    const run = await new Promise<CrReviewLaunchResult>(resolve =>
      runMultiAgentReview({
        workspace: ws,
        config: cfg,
        catalog,
        clientRequestId: randomUUID(),
        dispatchMode: 'orchestrated',
        now: new Date(Date.now() - 4 * 60 * 1000),
        onSettled: resolve,
        execute: makeOrchestratedExec('slot2')
      })
    )

    assert.equal(run.fixPlan?.executor, 'reviewer')
    assert.equal(run.fixPlan?.reviewerFixMode, 'proposer-sequential')
    assert.equal(run.fixPlan?.agent, undefined, 'Multi-reviewer plan must NOT statically lock slot #1')
    assert.equal(run.fixPlan?.slotId, undefined)
    assert.equal(isProposerSequentialFixPlan(run.fixPlan), true)

    // Phase 1: Slot #1 (codex) finds 0 blocking issues; Slot #2 (devin) reports 2 Medium blocking findings
    fs.writeFileSync(
      run.launched[0].reportPath,
      [
        '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":1,"info":0} -->',
        '```reviewdock-findings',
        '[{"severity":"low","file":"src/helper.ts","line":1,"title":"Minor naming suggestion"}]',
        '```',
        'No blocking issues.'
      ].join('\n'),
      'utf8'
    )
    fs.writeFileSync(
      run.launched[1].reportPath,
      [
        '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":2,"low":0,"info":0} -->',
        '```reviewdock-findings',
        '[{"severity":"medium","file":"src/service.ts","line":1,"title":"Missing null guard for empty user id"},{"severity":"medium","file":"src/helper.ts","line":1,"title":"Unbounded retry timeout"}]',
        '```',
        'Found 2 Medium blockers.'
      ].join('\n'),
      'utf8'
    )

    // Phase 1.2: intra-round peer cross-review reports land (2 reviewers without Lead)
    fs.writeFileSync(path.join(run.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n', 'utf8')
    fs.writeFileSync(path.join(run.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":2,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n', 'utf8')

    // Phase 2: prepare-triage.mjs computes proposerFixQueue with ONLY devin
    const triageOut = JSON.parse(runPrepareTriage(run.reportDir)) as {
      proposerFixQueue: Array<{ slotId: string; agent: string; issueIds: string[]; findingCount: number; highCount: number; mediumCount: number }>
      blockingCount: number
    }
    assert.equal(triageOut.blockingCount, 2)
    assert.deepEqual(triageOut.proposerFixQueue, [
      { slotId: 'devin', agent: 'devin', issueIds: ['RD-001', 'RD-002'], findingCount: 2, highCount: 0, mediumCount: 2 }
    ])
    const persistedLedger = readFindingsLedger(run.reportDir)!
    assert.deepEqual(persistedLedger.proposerFixQueue, [
      { slotId: 'devin', agent: 'devin', issueIds: ['RD-001', 'RD-002'], findingCount: 2, highCount: 0, mediumCount: 2 }
    ])

    // Reconcile run: fixHandoff queue must contain ONLY devin (NOT codex!) and reReviewers = ['codex']
    const fixing = reconcileRunStatus(run.clientRequestId)!
    assert.equal(fixing.fixHandoff?.phase, 'fixing')
    assert.equal(fixing.fixHandoff?.fixerRole, 'reviewer')
    assert.equal(fixing.fixHandoff?.fixer, 'devin')
    assert.equal(fixing.fixHandoff?.queue.length, 1)
    assert.equal(fixing.fixHandoff?.queue[0].agent, 'devin')
    assert.deepEqual(fixing.fixHandoff?.queue[0].ownedIssueIds, ['RD-001', 'RD-002'])
    assert.deepEqual(fixing.fixHandoff?.reReviewers, ['codex'])

    // Verify Devin active fixer slot routing and agent.launch.before DEVIN_MODEL injection
    fs.writeFileSync(path.join(run.reportDir, 'spec-fix-devin.md'), '# Fix spec for devin\nFix RD-001 and RD-002.\n', 'utf8')
    const activeDevin = getActiveDevinLaunchSlots(ws.workspaceId)
    assert.ok(activeDevin)
    assert.deepEqual(activeDevin!.slots, [{ slotId: 'devin', model: 'claude-opus-4-6-max' }])

    const host = mockHost()
    host.respond('workspace.readContext', () => ({ workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] }))
    host.respond('workspace.list', () => ({
      workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', path: proj, branch: 'main', hostId: 'local', project: ws.project }],
      truncated: false
    }))
    host.respond('statusBar.update', () => ({ ok: true }))
    const worker = await mountWorker(main, { host })
    try {
      const hookRes = await worker.hooks.fire('agent.launch.before', {
        agent: 'devin',
        workspaceId: ws.workspaceId,
        workspaceKind: 'worktree',
        command: `devin "[CR Fix] read ${path.join(run.reportDir, 'spec-fix-devin.md')}"`,
        env: {}
      })
      assert.equal(extractHookEnv(hookRes)?.DEVIN_MODEL, 'claude-opus-4-6-max')
    } finally {
      await worker.deactivate()
    }

    // Phase 3: devin applies minimal fix, captures isolated patch via prepare-triage.mjs --capture-patch devin, writes fix-summary-devin.md
    fs.writeFileSync(path.join(proj, 'src/service.ts'), 'export function fetchUser(id: string) { if (!id) throw new Error("empty"); return id }\n', 'utf8')
    const capOut = JSON.parse(runPrepareTriage(run.reportDir, ['--capture-patch', 'devin', '--role', 'reviewer'])) as {
      ok: boolean
      changed: boolean
      patchPath: string
    }
    assert.equal(capOut.ok, true)
    assert.equal(capOut.changed, true)
    assert.equal(path.basename(capOut.patchPath), 'fix-reviewer-devin.patch')
    assert.ok(fs.existsSync(capOut.patchPath))

    fs.writeFileSync(
      path.join(run.reportDir, 'fix-summary-devin.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/service.ts"],"testsPassed":true} -->\nFixed RD-001 & RD-002.\n',
      'utf8'
    )
    const afterFix = reconcileRunStatus(run.clientRequestId)!
    assert.equal(afterFix.fixHandoff?.phase, 'fixApplied')
    assert.equal(afterFix.fixHandoff?.queue.length, 1)
    assert.equal(afterFix.fixHandoff?.queue[0].phase, 'fixed')
    assert.equal(path.basename(afterFix.fixHandoff?.queue[0].patchPath || ''), 'fix-reviewer-devin.patch')
    assert.equal(fs.existsSync(path.join(run.reportDir, 'fix-reviewer-codex.patch')), false, 'Slot #1 must never produce a fix patch')
  }))

test('proposer-sequential: consensus ownership, duplicate same-agent slots (devin+devin__2 & antigravity+antigravity__2), sequential patches, zero-edit safety, summary & convergence', async () =>
  isolated(async dir => {
    const proj = initGitRepo(dir, {
      'src/shared.ts': 'export const shared = 1\n',
      'src/a.ts': 'export const a = 1\n',
      'src/b.ts': 'export const b = 1\n'
    })
    const ws = makeWorkspace(proj, 'wt-multi-devin')
    const catalog = discoverCatalog(true)
    const cfg = createDefaultConfig()
    cfg.reviewers = ['devin', 'devin__2']
    cfg.extraSlots = {
      devin__2: { id: 'devin__2', baseAgent: 'devin', choice: { model: 'gpt-5-4-high' } }
    }
    cfg.agents.devin = { model: 'claude-opus-4-6-max' }
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = true
    cfg.reviewPolicy.maxRounds = 3

    const run = await new Promise<CrReviewLaunchResult>(resolve =>
      runMultiAgentReview({
        workspace: ws,
        config: cfg,
        catalog,
        clientRequestId: randomUUID(),
        dispatchMode: 'orchestrated',
        now: new Date(Date.now() - 5 * 60 * 1000),
        onSettled: resolve,
        execute: makeOrchestratedExec('dual-devin')
      })
    )

    // Both devin and devin__2 report a shared consensus High finding on src/shared.ts:1 plus distinct Mediums
    fs.writeFileSync(
      run.launched[0].reportPath,
      [
        '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->',
        '```reviewdock-findings',
        '[{"severity":"high","file":"src/shared.ts","line":1,"title":"Shared race condition"},{"severity":"medium","file":"src/a.ts","line":1,"title":"Missing validation in a.ts"}]',
        '```',
        'Devin #1 report.'
      ].join('\n'),
      'utf8'
    )
    fs.writeFileSync(
      run.launched[1].reportPath,
      [
        '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->',
        '```reviewdock-findings',
        '[{"severity":"high","file":"src/shared.ts","line":1,"title":"Shared race condition"},{"severity":"medium","file":"src/b.ts","line":1,"title":"Resource leak in b.ts"}]',
        '```',
        'Devin #2 report.'
      ].join('\n'),
      'utf8'
    )

    // Phase 1.2: intra-round peer cross-review reports land (2 reviewers without Lead)
    fs.writeFileSync(path.join(run.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n', 'utf8')
    fs.writeFileSync(path.join(run.reportDir, 'devin__2-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":1,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n', 'utf8')

    // prepare-triage.mjs assigns consensus RD-001 ONLY to first proposer (`devin`), never duplicated in `devin__2`
    const triage = JSON.parse(runPrepareTriage(run.reportDir)) as {
      proposerFixQueue: Array<{ slotId: string; agent: string; issueIds: string[]; findingCount: number; highCount: number; mediumCount: number }>
    }
    assert.deepEqual(triage.proposerFixQueue, [
      { slotId: 'devin', agent: 'devin', issueIds: ['RD-001', 'RD-002'], findingCount: 2, highCount: 1, mediumCount: 1 },
      { slotId: 'devin__2', agent: 'devin', issueIds: ['RD-003'], findingCount: 1, highCount: 0, mediumCount: 1 }
    ])

    // Initial reconciliation starts ONLY devin (`fixing`) while devin__2 stays `queued`
    const step1 = reconcileRunStatus(run.clientRequestId)!
    assert.equal(step1.fixHandoff?.phase, 'fixing')
    assert.equal(step1.fixHandoff?.fixer, 'devin')
    assert.equal(step1.fixHandoff?.fixerSlotId, undefined)
    assert.deepEqual(
      step1.fixHandoff?.queue.map(s => [s.slotId ?? s.agent, s.phase, s.ownedIssueIds]),
      [
        ['devin', 'fixing', ['RD-001', 'RD-002']],
        ['devin__2', 'queued', ['RD-003']]
      ]
    )

    // Verify Devin hook resolves slot 1 model for spec-fix-devin.md and slot 2 model for spec-fix-devin__2.md
    fs.writeFileSync(path.join(run.reportDir, 'spec-fix-devin.md'), '# Fix devin\n', 'utf8')
    const host = mockHost()
    host.respond('workspace.readContext', () => ({ workspaceId: ws.workspaceId, displayName: ws.displayName, branch: ws.branch, terminals: [] }))
    host.respond('workspace.list', () => ({
      workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', path: proj, branch: 'main', hostId: 'local', project: ws.project }],
      truncated: false
    }))
    host.respond('statusBar.update', () => ({ ok: true }))
    const worker = await mountWorker(main, { host })
    try {
      const hook1 = await worker.hooks.fire('agent.launch.before', {
        agent: 'devin',
        workspaceId: ws.workspaceId,
        workspaceKind: 'worktree',
        command: `devin "[CR Fix] read ${path.join(run.reportDir, 'spec-fix-devin.md')}"`,
        env: {}
      })
      assert.equal(extractHookEnv(hook1)?.DEVIN_MODEL, 'claude-opus-4-6-max', 'Fixer #1 must receive devin slot model')

      // Fixer #1 edits shared.ts & a.ts, captures isolated patch, writes fix-summary-devin.md
      fs.writeFileSync(path.join(proj, 'src/shared.ts'), 'export const shared = 2\n', 'utf8')
      fs.writeFileSync(path.join(proj, 'src/a.ts'), 'export const a = 2\n', 'utf8')
      const cap1 = JSON.parse(runPrepareTriage(run.reportDir, ['--capture-patch', 'devin', '--role', 'reviewer'])) as {
        changed: boolean
        patchPath: string
      }
      assert.equal(cap1.changed, true)
      assert.equal(path.basename(cap1.patchPath), 'fix-reviewer-devin.patch')
      fs.writeFileSync(
        path.join(run.reportDir, 'fix-summary-devin.md'),
        '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":2,"changedFiles":["src/shared.ts","src/a.ts"],"testsPassed":true} -->\nFixed RD-001, RD-002.\n',
        'utf8'
      )

      // Reconcile promotes devin__2 strictly sequentially
      const step2 = reconcileRunStatus(run.clientRequestId)!
      assert.equal(step2.fixHandoff?.phase, 'fixing')
      assert.equal(step2.fixHandoff?.fixer, 'devin')
      assert.equal(step2.fixHandoff?.fixerSlotId, 'devin__2')
      assert.deepEqual(
        step2.fixHandoff?.queue.map(s => [s.slotId ?? s.agent, s.phase]),
        [
          ['devin', 'fixed'],
          ['devin__2', 'fixing']
        ]
      )

      // Now spec-fix-devin__2.md is active -> Devin hook must inject devin__2's exact frozen model!
      fs.writeFileSync(path.join(run.reportDir, 'spec-fix-devin__2.md'), '# Fix devin__2\n', 'utf8')
      const hook2 = await worker.hooks.fire('agent.launch.before', {
        agent: 'devin',
        workspaceId: ws.workspaceId,
        workspaceKind: 'worktree',
        command: `devin "[CR Fix] read ${path.join(run.reportDir, 'spec-fix-devin__2.md')}"`,
        env: {}
      })
      assert.equal(extractHookEnv(hook2)?.DEVIN_MODEL, 'gpt-5-4-high', 'Fixer #2 must receive devin__2 slot model without slot #1 cross-talk')
    } finally {
      await worker.deactivate()
    }

    // Fixer #2 edits src/b.ts, captures distinct fix-reviewer-devin__2.patch, writes fix-summary-devin__2.md
    fs.writeFileSync(path.join(proj, 'src/b.ts'), 'export const b = 2\n', 'utf8')
    const cap2 = JSON.parse(runPrepareTriage(run.reportDir, ['--capture-patch', 'devin__2', '--role', 'reviewer'])) as {
      changed: boolean
      patchPath: string
    }
    assert.equal(cap2.changed, true)
    assert.equal(path.basename(cap2.patchPath), 'fix-reviewer-devin__2.patch')
    fs.writeFileSync(
      path.join(run.reportDir, 'fix-summary-devin__2.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/b.ts"],"testsPassed":true} -->\nFixed RD-003.\n',
      'utf8'
    )

    const doneR1 = reconcileRunStatus(run.clientRequestId)!
    assert.equal(doneR1.fixHandoff?.phase, 'fixApplied')
    assert.equal(doneR1.fixHandoff?.filesChanged, 3, 'filesChanged aggregates across sequential fixers')
    assert.equal(doneR1.fixHandoff?.testsPassed, true)
    assert.equal(path.basename(doneR1.fixHandoff!.queue[0].patchPath!), 'fix-reviewer-devin.patch')
    assert.equal(path.basename(doneR1.fixHandoff!.queue[1].patchPath!), 'fix-reviewer-devin__2.patch')
    assert.ok(fs.readFileSync(doneR1.fixHandoff!.queue[0].patchPath!, 'utf8').includes('src/a.ts'))
    assert.equal(fs.readFileSync(doneR1.fixHandoff!.queue[0].patchPath!, 'utf8').includes('src/b.ts'), false)
    assert.ok(fs.readFileSync(doneR1.fixHandoff!.queue[1].patchPath!, 'utf8').includes('src/b.ts'))
    assert.equal(fs.readFileSync(doneR1.fixHandoff!.queue[1].patchPath!, 'utf8').includes('src/a.ts'), false)

    // Summary markdown records both sequential fixers and their owned issue IDs
    const summaryMd = buildRunSummaryMarkdown(doneR1, 'en')
    assert.ok(summaryMd.includes('issues=RD-001,RD-002'))
    assert.ok(summaryMd.includes('issues=RD-003'))

    // Phase 4: Round 2 convergence oscillation check aggregates files modified across ALL sequential fixers (including src/b.ts from Fixer #2!)
    const r2Probe: CrReviewLaunchResult = {
      ...doneR1,
      runId: `${doneR1.runId}-r2`,
      round: 2,
      previousRunId: doneR1.runId,
      dedupedFindings: [{ id: 'osc-b', severity: 'medium', file: 'src/b.ts', line: 1, title: 'Regression on b.ts', sources: ['devin'] }]
    }
    const osc = evaluateConvergenceHalt(r2Probe)
    assert.ok(osc, 'Convergence guard must detect oscillation on file modified only by sequential Fixer #2')
    assert.equal(osc!.reason, 'oscillation')
    assert.ok(osc!.files?.includes('src/b.ts'))

    // Duplicate same-agent slots ['antigravity', 'antigravity__2']: zero-edit second fixer must NEVER re-capture Fixer #1's diff
    const proj2 = initGitRepo(dir, { 'src/x.ts': 'export const x = 1\n' }, 'repo-zero-edit')
    const ws2 = makeWorkspace(proj2, 'wt-ag-zero-edit')
    const cfgAg = createDefaultConfig()
    cfgAg.reviewers = ['antigravity', 'antigravity__2']
    cfgAg.extraSlots = { antigravity__2: { id: 'antigravity__2', baseAgent: 'antigravity', choice: { model: 'gemini-3-1-pro' } } }
    cfgAg.reviewPolicy.autoFixAndReReview = true
    cfgAg.reviewPolicy.fixWithReviewer = true
    const agRun = await new Promise<CrReviewLaunchResult>(resolve =>
      runMultiAgentReview({
        workspace: ws2,
        config: cfgAg,
        catalog,
        clientRequestId: randomUUID(),
        dispatchMode: 'orchestrated',
        now: new Date(Date.now() - 3 * 60 * 1000),
        onSettled: resolve,
        execute: makeOrchestratedExec('dual-ag')
      })
    )
    fs.writeFileSync(
      agRun.launched[0].reportPath,
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/x.ts","line":1,"title":"Bug in x.ts"}]\n```\n',
      'utf8'
    )
    fs.writeFileSync(
      agRun.launched[1].reportPath,
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"medium","file":"src/x.ts","line":1,"title":"Already covered by Fixer #1"}]\n```\n',
      'utf8'
    )
    reconcileRunStatus(agRun.clientRequestId)
    fs.writeFileSync(path.join(proj2, 'src/x.ts'), 'export const x = 42\n', 'utf8')
    fs.writeFileSync(
      path.join(agRun.reportDir, 'fix-summary-antigravity.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/x.ts"],"testsPassed":true} -->\nFixed.\n',
      'utf8'
    )
    const agAfter1 = reconcileRunStatus(agRun.clientRequestId)!
    assert.equal(path.basename(agAfter1.fixHandoff!.queue[0].patchPath!), 'fix-reviewer-antigravity.patch')
    // Fixer #2 makes NO edits (e.g. already resolved by Fixer #1)
    fs.writeFileSync(
      path.join(agRun.reportDir, 'fix-summary-antigravity__2.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":0,"changedFiles":[],"testsPassed":true} -->\nAlready fixed by Fixer #1.\n',
      'utf8'
    )
    const agAfter2 = reconcileRunStatus(agRun.clientRequestId)!
    assert.equal(agAfter2.fixHandoff?.phase, 'fixApplied')
    assert.equal(agAfter2.fixHandoff?.queue[1].patchPath, undefined, 'Zero-edit Fixer #2 must NOT re-capture Fixer #1 diff')
    assert.equal(fs.existsSync(path.join(agRun.reportDir, 'fix-reviewer-antigravity__2.patch')), false)
  }))

test('proposer-sequential: user triage dismissal excludes slot from proposerFixQueue, and stop cancels remaining sequential fixers', async () =>
  isolated(async dir => {
    const proj = initGitRepo(dir, { 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = 1\n' })
    const ws = makeWorkspace(proj, 'wt-triage-stop')
    const catalog = discoverCatalog(true)
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'antigravity']
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = true

    const run = await new Promise<CrReviewLaunchResult>(resolve =>
      runMultiAgentReview({
        workspace: ws,
        config: cfg,
        catalog,
        clientRequestId: randomUUID(),
        dispatchMode: 'orchestrated',
        now: new Date(Date.now() - 3 * 60 * 1000),
        onSettled: resolve,
        execute: makeOrchestratedExec('triage-stop')
      })
    )
    fs.writeFileSync(
      run.launched[0].reportPath,
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"medium","file":"src/a.ts","line":1,"title":"Issue A"}]\n```\n',
      'utf8'
    )
    fs.writeFileSync(
      run.launched[1].reportPath,
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"medium","file":"src/b.ts","line":1,"title":"Issue B"}]\n```\n',
      'utf8'
    )
    runPrepareTriage(run.reportDir)
    const ledgerBefore = readFindingsLedger(run.reportDir)!
    assert.equal(ledgerBefore.proposerFixQueue?.length, 2)
    const agIssue = ledgerBefore.entries.find(e => e.file === 'src/b.ts')!
    assert.ok(agIssue)

    // User rejects Slot #2's only finding -> Slot #2 must be excluded from proposerFixQueue and survive prepare-triage.mjs re-run
    const updatedLedger = applyUserFindingDecision(ledgerBefore, {
      issueId: agIssue.issueId,
      action: 'rejected',
      reason: 'Intended behavior',
      expectedSlots: ['codex', 'antigravity']
    })
    writeFindingsLedger(run.reportDir, updatedLedger)
    assert.deepEqual(
      updatedLedger.proposerFixQueue,
      [{ slotId: 'codex', agent: 'codex', issueIds: [ledgerBefore.entries.find(e => e.file === 'src/a.ts')!.issueId], findingCount: 1, highCount: 0, mediumCount: 1 }]
    )
    const rerunTriage = JSON.parse(runPrepareTriage(run.reportDir)) as {
      proposerFixQueue: Array<{ slotId: string; issueIds: string[] }>
    }
    assert.deepEqual(rerunTriage.proposerFixQueue.map(q => q.slotId), ['codex'])

    // Pure computeProposerFixQueue check: excludes accepted_risk, deferred, resolved, low, info
    const qCheck = computeProposerFixQueue(
      {
        ...updatedLedger,
        entries: [
          ...updatedLedger.entries,
          {
            issueId: 'RD-099',
            key: 'src/c.ts|1|low',
            severity: 'low',
            file: 'src/c.ts',
            line: 1,
            title: 'Nit',
            sources: ['antigravity'],
            introducedInRound: 1,
            lastSeenRound: 1,
            status: 'open',
            disposition: 'open'
          }
        ]
      },
      ['codex', 'antigravity']
    )
    assert.deepEqual(qCheck.map(q => q.slotId), ['codex'])

    // Stop between sequential fixers: start a 2-fixer run, finish Fixer #1, stop while Fixer #2 is active
    const run2 = await new Promise<CrReviewLaunchResult>(resolve =>
      runMultiAgentReview({
        workspace: ws,
        config: cfg,
        catalog,
        clientRequestId: randomUUID(),
        dispatchMode: 'orchestrated',
        resetRound: true,
        now: new Date(Date.now() - 2 * 60 * 1000),
        onSettled: resolve,
        execute: makeOrchestratedExec('mid-stop')
      })
    )
    fs.writeFileSync(
      run2.launched[0].reportPath,
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/a.ts","line":1,"title":"Fixer 1 bug"}]\n```\n',
      'utf8'
    )
    fs.writeFileSync(
      run2.launched[1].reportPath,
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/b.ts","line":1,"title":"Fixer 2 bug"}]\n```\n',
      'utf8'
    )
    reconcileRunStatus(run2.clientRequestId)
    fs.writeFileSync(path.join(proj, 'src/a.ts'), 'export const a = 2\n', 'utf8')
    fs.writeFileSync(
      path.join(run2.reportDir, 'fix-summary-codex.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/a.ts"],"testsPassed":true} -->\nDone.\n',
      'utf8'
    )
    const midRun = reconcileRunStatus(run2.clientRequestId)!
    assert.equal(midRun.fixHandoff?.queue[0].phase, 'fixed')
    assert.equal(midRun.fixHandoff?.queue[1].phase, 'fixing')

    const stopped = await stopActiveReview({
      run: midRun,
      execute: makeOrchestratedExec('stop-call')
    })
    assert.ok(stopped.run.stopRequestedAt)
    const afterStop = getRunStatus(run2.clientRequestId)!
    assert.equal(afterStop.fixHandoff?.phase, 'stopped')
    assert.equal(afterStop.fixHandoff?.queue[0].phase, 'fixed', 'Already-completed Fixer #1 must stay fixed')
    assert.equal(afterStop.fixHandoff?.queue[1].phase, 'stopped', 'Active Fixer #2 must transition to stopped')
  }))

test('multi-patch rollback: overlapping sequential patches fail closed with LIFO/FIFO guidance and undo/reapply cleanly in order', async () =>
  isolated(async dir => {
    const proj = initGitRepo(dir, {
      'src/overlap.ts': ['export function calc(v: number) {', '  const step1 = v + 1', '  return step1', '}', ''].join('\n')
    })
    const ws = makeWorkspace(proj, 'wt-overlap-undo')
    const catalog = discoverCatalog(true)
    const cfg = createDefaultConfig()
    cfg.reviewers = ['antigravity', 'antigravity__2']
    cfg.extraSlots = { antigravity__2: { id: 'antigravity__2', baseAgent: 'antigravity', choice: { model: 'gemini-3-1-pro' } } }
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = true

    const run = await new Promise<CrReviewLaunchResult>(resolve =>
      runMultiAgentReview({
        workspace: ws,
        config: cfg,
        catalog,
        clientRequestId: randomUUID(),
        dispatchMode: 'orchestrated',
        now: new Date(Date.now() - 3 * 60 * 1000),
        onSettled: resolve,
        execute: makeOrchestratedExec('overlap')
      })
    )
    fs.writeFileSync(
      run.launched[0].reportPath,
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"high","file":"src/overlap.ts","line":2,"title":"Wrong arithmetic in step1"}]\n```\n',
      'utf8'
    )
    fs.writeFileSync(
      run.launched[1].reportPath,
      '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":0,"medium":1,"low":0,"info":0} -->\n```reviewdock-findings\n[{"severity":"medium","file":"src/overlap.ts","line":3,"title":"Missing clamp on return"}]\n```\n',
      'utf8'
    )
    reconcileRunStatus(run.clientRequestId)

    // Fixer #1 edits line 2 & captures patch 1
    const afterFix1Content = ['export function calc(v: number) {', '  const step1 = v + 10', '  return step1', '}', ''].join('\n')
    fs.writeFileSync(path.join(proj, 'src/overlap.ts'), afterFix1Content, 'utf8')
    runPrepareTriage(run.reportDir, ['--capture-patch', 'antigravity', '--role', 'reviewer'])
    fs.writeFileSync(
      path.join(run.reportDir, 'fix-summary-antigravity.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/overlap.ts"],"testsPassed":true} -->\nFix 1.\n',
      'utf8'
    )
    reconcileRunStatus(run.clientRequestId)

    // Fixer #2 edits overlapping lines 2-3 & captures patch 2
    const afterFix2Content = ['export function calc(v: number) {', '  const step1 = Math.max(0, v + 10)', '  return Math.min(100, step1)', '}', ''].join('\n')
    fs.writeFileSync(path.join(proj, 'src/overlap.ts'), afterFix2Content, 'utf8')
    runPrepareTriage(run.reportDir, ['--capture-patch', 'antigravity__2', '--role', 'reviewer'])
    fs.writeFileSync(
      path.join(run.reportDir, 'fix-summary-antigravity__2.md'),
      '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/overlap.ts"],"testsPassed":true} -->\nFix 2.\n',
      'utf8'
    )
    const bothFixed = reconcileRunStatus(run.clientRequestId)!
    assert.equal(bothFixed.fixHandoff?.phase, 'fixApplied')
    assert.equal(path.basename(bothFixed.fixHandoff!.queue[0].patchPath!), 'fix-reviewer-antigravity.patch')
    assert.equal(path.basename(bothFixed.fixHandoff!.queue[1].patchPath!), 'fix-reviewer-antigravity__2.patch')

    // Attempting to undo Fixer #1 before Fixer #2 MUST fail closed with LIFO guidance naming antigravity__2
    const badUndo = revertFixerPatch({ clientRequestId: run.clientRequestId, agent: 'antigravity', uiLocale: 'en' })
    assert.equal(badUndo.reverted, false)
    assert.ok((badUndo.error || '').includes('antigravity__2'), `Expected LIFO guidance naming antigravity__2, got: ${badUndo.error}`)
    assert.equal(fs.readFileSync(path.join(proj, 'src/overlap.ts'), 'utf8'), afterFix2Content, 'Failed undo must leave workspace intact')

    // Undo in LIFO order (Fixer #2 then Fixer #1) succeeds cleanly
    const undo2 = revertFixerPatch({ clientRequestId: run.clientRequestId, agent: 'antigravity__2', uiLocale: 'en' })
    assert.equal(undo2.reverted, true)
    assert.equal(fs.readFileSync(path.join(proj, 'src/overlap.ts'), 'utf8'), afterFix1Content)

    const undo1 = revertFixerPatch({ clientRequestId: run.clientRequestId, agent: 'antigravity', uiLocale: 'en' })
    assert.equal(undo1.reverted, true)
    assert.equal(
      fs.readFileSync(path.join(proj, 'src/overlap.ts'), 'utf8'),
      ['export function calc(v: number) {', '  const step1 = v + 1', '  return step1', '}', ''].join('\n')
    )

    // Attempting to reapply Fixer #2 before Fixer #1 MUST fail closed with FIFO guidance naming antigravity
    const badReapply = reapplyFixerPatch({ clientRequestId: run.clientRequestId, agent: 'antigravity__2', uiLocale: 'en' })
    assert.equal(badReapply.reapplied, false)
    assert.ok((badReapply.error || '').includes('antigravity'), `Expected FIFO guidance naming antigravity, got: ${badReapply.error}`)

    // Reapply in FIFO order (Fixer #1 then Fixer #2) succeeds cleanly
    const reapply1 = reapplyFixerPatch({ clientRequestId: run.clientRequestId, agent: 'antigravity', uiLocale: 'en' })
    assert.equal(reapply1.reapplied, true)
    const reapply2 = reapplyFixerPatch({ clientRequestId: run.clientRequestId, agent: 'antigravity__2', uiLocale: 'en' })
    assert.equal(reapply2.reapplied, true)
    assert.equal(fs.readFileSync(path.join(proj, 'src/overlap.ts'), 'utf8'), afterFix2Content)
  }))

test('single-reviewer self-fix (1 reviewer), read-only invariants (origin, architecture, bot-home), 11-locale unverified warning & legacy backward compatibility', async () =>
  isolated(async dir => {
    const proj = initGitRepo(dir, { 'src/app.ts': 'export const v = 1\n' })
    const ws = makeWorkspace(proj, 'wt-single-self-fix')
    const catalog = discoverCatalog(true)

    // 1. Invariants: fixWithReviewer=false stays origin/no-origin-session; architecture & bot-home stay strictly read-only
    const originPolicy = { autoFixAndReReview: true, fixWithReviewer: false, maxRounds: 3 }
    assert.equal(
      resolveFixPlan({ policy: originPolicy, isGitWorkspace: true, dispatchMode: 'orchestrated', coordinatorStrategy: 'focused-chat', coordinatorAgent: 'claude', reviewers: ['codex'] }).executor,
      'origin'
    )
    assert.equal(
      resolveFixPlan({ policy: originPolicy, isGitWorkspace: true, dispatchMode: 'direct', reviewers: ['codex'] }).reason,
      'no-origin-session'
    )
    const reviewerPolicy = { autoFixAndReReview: true, fixWithReviewer: true, maxRounds: 3 }
    const archPlan = resolveFixPlan({ policy: reviewerPolicy, reviewMode: 'architecture', isGitWorkspace: true, dispatchMode: 'orchestrated', reviewers: ['codex', 'devin'] })
    assert.equal(archPlan.executor, 'reviewer')
    assert.equal(archPlan.reviewerFixMode, 'proposer-sequential')
    assert.equal(archPlan.reason, 'ok')
    const archPolicyOffPlan = resolveFixPlan({ policy: { autoFixAndReReview: false, fixWithReviewer: true, maxRounds: 3 }, reviewMode: 'architecture', isGitWorkspace: true, dispatchMode: 'orchestrated', reviewers: ['codex', 'devin'] })
    assert.equal(archPolicyOffPlan.executor, 'none')
    assert.equal(archPolicyOffPlan.reason, 'policy-off')
    const botPlan = resolveFixPlan({ policy: reviewerPolicy, isBotHomeOnly: true, isGitWorkspace: true, dispatchMode: 'orchestrated', reviewers: ['codex', 'devin'] })
    assert.equal(botPlan.executor, 'none')
    assert.equal(botPlan.reason, 'bot-home-readonly')

    // 2. Single reviewer + fixWithReviewer=true -> direct self-fix allowed, no peer re-review
    const singleCfg = createDefaultConfig()
    singleCfg.reviewers = ['codex']
    singleCfg.reviewPolicy.autoFixAndReReview = true
    singleCfg.reviewPolicy.fixWithReviewer = true
    singleCfg.reviewPolicy.maxRounds = 1

    const directRun = await new Promise<CrReviewLaunchResult>(resolve =>
      runMultiAgentReview({
        workspace: ws,
        config: singleCfg,
        catalog,
        clientRequestId: randomUUID(),
        dispatchMode: 'direct',
        now: new Date(Date.now() - 4 * 60 * 1000),
        onSettled: resolve,
        execute: makeOrchestratedExec('single-direct')
      })
    )
    assert.equal(directRun.fixPlan?.executor, 'reviewer')
    assert.equal(directRun.fixPlan?.agent, 'codex')
    assert.equal(directRun.fixPlan?.reviewerFixMode, 'single-self-fix')
    assert.equal(directRun.fixPlan?.reason, 'single-reviewer-direct')
    assert.equal(directRun.fixPlan?.hasIndependentReReview, false)
    assert.deepEqual(resolveReReviewersForFixPlan(directRun, ['codex']), [])

    const singleSpec = buildReviewSpecMarkdown(
      'codex',
      directRun,
      'Working tree diff',
      directRun.launched[0].reportPath,
      'en',
      undefined,
      { directFixAndReReview: true, fixPlan: directRun.fixPlan }
    )
    assert.ok(singleSpec.includes('Direct Fix & Verification Mode (Single Reviewer)'))

    // Single reviewer applies a direct fix and reports changedFiles -> summary & HISTORY show unverified notice in ALL 11 locales
    fs.writeFileSync(path.join(proj, 'src/app.ts'), 'export const v = 2 // fixed single-reviewer bug\n', 'utf8')
    fs.writeFileSync(
      directRun.launched[0].reportPath,
      [
        '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->',
        '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/app.ts"],"testsPassed":true} -->',
        'Fixed 1 Medium bug directly and verified locally.'
      ].join('\n'),
      'utf8'
    )
    const directDone = reconcileRunStatus(directRun.clientRequestId)!
    assert.equal(directDone.reportsComplete, true)
    assert.equal(directDone.fixHandoff?.phase, 'completed')
    assert.equal(path.basename(directDone.fixHandoff!.queue[0].patchPath!), 'fix-reviewer-codex.patch')

    for (const loc of ALL_11_LOCALES) {
      const expectedNotice = reviewDocStrings(loc).unverifiedFixNotice
      const md = buildRunSummaryMarkdown(directDone, loc)
      assert.ok(md.includes(expectedNotice), `review-summary.md missing unverifiedFixNotice for locale ${loc}`)
      const artifacts = writeRunSummaryArtifacts(directDone, loc)
      const hist = fs.readFileSync(artifacts.historyDocPath, 'utf8')
      assert.ok(hist.includes(expectedNotice), `HISTORY.md missing unverifiedFixNotice for locale ${loc}`)
    }

    // 3. Clean 0-fix single-reviewer run does NOT emit false unverified warning
    const cleanRun = await new Promise<CrReviewLaunchResult>(resolve =>
      runMultiAgentReview({
        workspace: ws,
        config: singleCfg,
        catalog,
        clientRequestId: randomUUID(),
        dispatchMode: 'direct',
        resetRound: true,
        now: new Date(Date.now() - 2 * 60 * 1000),
        onSettled: resolve,
        execute: makeOrchestratedExec('single-clean')
      })
    )
    fs.writeFileSync(
      cleanRun.launched[0].reportPath,
      '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nAll good.\n',
      'utf8'
    )
    const cleanDone = reconcileRunStatus(cleanRun.clientRequestId)!
    assert.equal(cleanDone.fixHandoff, undefined)
    assert.equal(buildRunSummaryMarkdown(cleanDone, 'en').includes(reviewDocStrings('en').unverifiedFixNotice), false)

    // 4. Backward compatibility: legacy run-meta.json with reason: 'reviewer-fix-needs-peer' OR legacy designated fixPlan + fix-codex.patch
    const legacyNeedsPeerDir = path.join(path.dirname(cleanRun.reportDir), 'legacy-needs-peer-r1')
    fs.mkdirSync(legacyNeedsPeerDir, { recursive: true })
    const legacyNeedsPeerMeta: CrReviewLaunchResult = {
      ...cleanDone,
      clientRequestId: 'legacy-needs-peer-req',
      runId: 'legacy-needs-peer-r1',
      reportDir: legacyNeedsPeerDir,
      fixPlan: {
        executor: 'none',
        reason: 'reviewer-fix-needs-peer',
        autoFixRequested: true,
        fixWithReviewerRequested: true,
        hasIndependentReReview: false
      },
      launched: [{ ...cleanDone.launched[0], reportPath: path.join(legacyNeedsPeerDir, 'codex-review.md') }]
    }
    fs.writeFileSync(path.join(legacyNeedsPeerDir, 'codex-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n', 'utf8')
    fs.writeFileSync(path.join(legacyNeedsPeerDir, 'run-meta.json'), JSON.stringify(legacyNeedsPeerMeta, null, 2), 'utf8')
    const parsedLegacy = JSON.parse(fs.readFileSync(path.join(legacyNeedsPeerDir, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
    assert.equal(parsedLegacy.fixPlan?.reason, 'reviewer-fix-needs-peer')
    assert.ok(buildRunSummaryMarkdown(parsedLegacy, 'en').includes('codex'))

    // Legacy fix-codex.patch naming helper stays intact
    assert.equal(resolveFixPatchFileName(undefined, 'codex'), 'fix-codex.patch')
    assert.equal(resolveFixPatchFileName('reviewer', 'antigravity__2'), 'fix-reviewer-antigravity__2.patch')

    // Coordinator state persistence supports activeFixSlot, fixQueue, fixDispatches
    writeCoordinatorState(cleanRun.reportDir, {
      schemaVersion: 1,
      runId: cleanRun.runId,
      round: 1,
      maxRounds: 1,
      projectDir: proj,
      phase: 'fixing',
      expectedReviewers: ['codex'],
      activeFixSlot: 'codex',
      fixQueue: ['codex'],
      fixDispatches: [{ agent: 'codex', dispatchId: 'd-fix-1', launchRef: 'orca_session_id:fx1', launchSurface: 'chat' }],
      updatedAt: Date.now()
    })
    const coordRaw = JSON.parse(fs.readFileSync(path.join(cleanRun.reportDir, 'coordinator-state.json'), 'utf8')) as Record<string, unknown>
    assert.equal(coordRaw.activeFixSlot, 'codex')
    assert.deepEqual(coordRaw.fixQueue, ['codex'])
    assert.equal(Array.isArray(coordRaw.fixDispatches), true)
  }))

test('cross-platform coordinator spec (POSIX sh & Windows PowerShell) for proposer-sequential and single-self-fix', async () =>
  isolated(async dir => {
    const proj = initGitRepo(dir, { 'src/main.ts': 'export const main = 1\n' }, 'repo with spaces')
    const ws = makeWorkspace(proj, 'wt-xplat')
    const catalog = discoverCatalog(true)
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'antigravity__2', 'devin__2']
    cfg.extraSlots = {
      antigravity__2: { id: 'antigravity__2', baseAgent: 'antigravity', choice: { model: 'gemini-3-1-pro' } },
      devin__2: { id: 'devin__2', baseAgent: 'devin', choice: { model: 'claude-opus-4-6-max' } }
    }
    cfg.reviewPolicy.autoFixAndReReview = true
    cfg.reviewPolicy.fixWithReviewer = true
    cfg.reviewPolicy.maxRounds = 3

    const run = await new Promise<CrReviewLaunchResult>(resolve =>
      runMultiAgentReview({
        workspace: ws,
        config: cfg,
        catalog,
        clientRequestId: randomUUID(),
        dispatchMode: 'orchestrated',
        now: new Date(Date.now() - 2 * 60 * 1000),
        onSettled: resolve,
        execute: makeOrchestratedExec('xplat')
      })
    )

    // POSIX sh
    const posixSpec = buildCoordinatorSpecMarkdown(run, cfg, catalog, 'en', {
      reusedExisting: false,
      agent: 'codex',
      fixPlan: run.fixPlan,
      platform: 'darwin'
    })
    assert.ok(posixSpec.includes('Proposer-Owned Sequential Self-Fix'))
    assert.ok(posixSpec.includes('proposerFixQueue'))
    assert.ok(posixSpec.includes('spec-fix-codex.md'))
    assert.ok(posixSpec.includes('spec-fix-antigravity__2.md'))
    assert.ok(posixSpec.includes('spec-fix-devin__2.md'))
    assert.ok(posixSpec.includes('dispatch-fix-antigravity__2.out'))
    assert.ok(posixSpec.includes('--capture-patch'))
    assert.ok(posixSpec.includes('NEVER launch fixer `i + 1` until fixer `i`'))
    assert.ok(posixSpec.includes('stop-requested.json'))

    // Windows PowerShell
    const winSpec = buildCoordinatorSpecMarkdown(run, cfg, catalog, 'en', {
      reusedExisting: false,
      agent: 'codex',
      fixPlan: run.fixPlan,
      platform: 'win32'
    })
    assert.ok(winSpec.includes('Proposer-Owned Sequential Self-Fix'))
    assert.ok(winSpec.includes('proposerFixQueue'))
    assert.ok(winSpec.includes('spec-fix-codex.md'))
    assert.ok(winSpec.includes('spec-fix-antigravity__2.md'))
    assert.ok(winSpec.includes('spec-fix-devin__2.md'))
    assert.ok(winSpec.includes('dispatch-fix-antigravity__2.out'))
    assert.ok(winSpec.includes('--capture-patch'))
    assert.ok(winSpec.includes('$env:DEVIN_MODEL') || winSpec.includes("'--agent', 'devin'"))

    // Single-reviewer orchestrated spec explicitly closes without Round 2 peer re-review
    const singleCfg = createDefaultConfig()
    singleCfg.reviewers = ['codex']
    singleCfg.reviewPolicy.autoFixAndReReview = true
    singleCfg.reviewPolicy.fixWithReviewer = true
    const singleRun = await new Promise<CrReviewLaunchResult>(resolve =>
      runMultiAgentReview({
        workspace: ws,
        config: singleCfg,
        catalog,
        clientRequestId: randomUUID(),
        dispatchMode: 'orchestrated',
        resetRound: true,
        now: new Date(Date.now() - 60 * 1000),
        onSettled: resolve,
        execute: makeOrchestratedExec('xplat-single')
      })
    )
    const singlePosix = buildCoordinatorSpecMarkdown(singleRun, singleCfg, catalog, 'en', {
      reusedExisting: false,
      agent: 'codex',
      fixPlan: singleRun.fixPlan,
      platform: 'darwin'
    })
    const singleWin = buildCoordinatorSpecMarkdown(singleRun, singleCfg, catalog, 'en', {
      reusedExisting: false,
      agent: 'codex',
      fixPlan: singleRun.fixPlan,
      platform: 'win32'
    })
    assert.ok(singlePosix.includes('Single-Reviewer Self-Fix'))
    assert.ok(singlePosix.includes('without spawning another review round'))
    assert.ok(singleWin.includes('Single-Reviewer Self-Fix'))
    assert.ok(singleWin.includes('without spawning another review round'))
  }))
