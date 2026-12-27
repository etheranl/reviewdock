import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { discoverCatalog } from './catalog'
import { createDefaultConfig } from './config'
import type { CrCatalog, CrConfig } from './protocol'
import {
  buildContinuationCoordinatorSpecMarkdown,
  buildCoordinatorSpecMarkdown,
  buildReadOnlyContinuationCoordinatorSpecMarkdown,
  continueFixAndReReview,
  continueNextRound,
  launchSettings,
  mutateRunMeta,
  reconcileRunStatus,
  resolveOrchestrationModelEffortArgs,
  runMultiAgentReview,
  type FocusedWorkspaceInfo
} from './review-runner'
import type { Run } from './runner/types'

function isolated(fn: (dir: string, repo: string) => Promise<void> | void) {
  return async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-agy-xhigh-')))
    const repo = path.join(dir, 'sample-app')
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const value = 1\n')
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Sample Dev'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })

    const envKeys = [
      'CR_MODEL_SWITCHER_CONFIG_PATH',
      'CR_MODEL_SWITCHER_REPORTS_DIR',
      'CR_MODEL_SWITCHER_SKIP_DISCOVERY',
      'CR_MODEL_SWITCHER_SKIP_DEVIN_CLI',
      'CR_MODEL_SWITCHER_CACHE_HOME',
      'CR_MODEL_SWITCHER_REPORT_STABILITY_MS',
      'GIT_CEILING_DIRECTORIES'
    ] as const
    const prev = Object.fromEntries(envKeys.map(k => [k, process.env[k]]))
    process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(dir, 'cr-models.json')
    process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(dir, 'cr-reports')
    process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
    process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI = '1'
    process.env.CR_MODEL_SWITCHER_CACHE_HOME = path.join(dir, 'cache')
    process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '0'
    process.env.GIT_CEILING_DIRECTORIES = process.cwd()
    try {
      await fn(dir, repo)
    } finally {
      for (const k of envKeys) {
        if (prev[k] === undefined) delete process.env[k]
        else process.env[k] = prev[k]
      }
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

function makeWorkspace(repo: string): FocusedWorkspaceInfo {
  return {
    workspaceId: 'ws-sample-app',
    hostId: 'local',
    kind: 'worktree',
    path: repo,
    displayName: 'sample-app',
    project: 'sample-app',
    branch: 'main'
  }
}

function makeCatalog(): CrCatalog {
  const cat = discoverCatalog()
  cat.agents.antigravity = [
    { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'minimal', 'none'] },
    { id: 'gemini-helium', label: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] }
  ]
  cat.agents.codex = [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] }
  ]
  cat.agents.claude = [
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }
  ]
  return cat
}

function makeBaseRun(reportDir: string, workspacePath: string, overrides: Partial<Run> = {}): Run {
  return {
    runId: '20261227T150000Z-r1',
    round: 1,
    maxRounds: 3,
    reviewMode: 'code',
    reviewScope: 'auto',
    autoFixAndReReview: true,
    allowDirectFixAndReReview: true,
    fixWithReviewer: false,
    autoCloseCompletedSessions: true,
    workspaceId: 'ws-sample-app',
    workspacePath,
    project: 'sample-app',
    branch: 'main',
    reportDir,
    expected: ['antigravity', 'antigravity__2', 'codex'],
    originReviewers: ['antigravity', 'antigravity__2', 'codex'],
    launched: [
      {
        agent: 'antigravity',
        slotId: 'antigravity',
        requested: { model: 'gemini-4-neon', effort: 'xhigh' },
        effective: { model: 'gemini-4-neon', effort: 'xhigh' },
        reportPath: path.join(reportDir, 'antigravity-review.md'),
        status: 'accepted',
        stage: 'promptDelivered'
      },
      {
        agent: 'antigravity',
        slotId: 'antigravity__2',
        requested: { model: 'gemini-4-hydrogen', effort: 'high' },
        effective: { model: 'gemini-4-hydrogen', effort: 'high' },
        reportPath: path.join(reportDir, 'antigravity__2-review.md'),
        status: 'accepted',
        stage: 'promptDelivered'
      },
      {
        agent: 'codex',
        slotId: 'codex',
        requested: { model: 'gpt-6.3-astra', effort: 'ultra' },
        effective: { model: 'gpt-6.3-astra', effort: 'ultra' },
        reportPath: path.join(reportDir, 'codex-review.md'),
        status: 'accepted',
        stage: 'promptDelivered'
      }
    ],
    createdAt: Date.now(),
    ...overrides
  }
}

test('resolveOrchestrationModelEffortArgs normalizes Antigravity extended efforts to leveled model IDs without --effort', () => {
  // Extended efforts -> leveled model ID, omit effort
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-4-neon', 'xhigh'), {
    model: 'gemini-4-neon-xhigh'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity__2', 'gemini-4-neon', 'xhigh'), {
    model: 'gemini-4-neon-xhigh'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-helium', 'xhigh'), {
    model: 'gemini-helium-xhigh'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-4-hydrogen', 'xhigh'), {
    model: 'gemini-4-hydrogen-xhigh'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-4-neon', 'max'), {
    model: 'gemini-4-neon-max'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-4-neon', 'minimal'), {
    model: 'gemini-4-neon-minimal'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-4-neon', 'none'), {
    model: 'gemini-4-neon-none'
  })
  // Case-insensitive & trimmed effort
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', ' gemini-4-neon ', ' XHigh '), {
    model: 'gemini-4-neon-xhigh'
  })

  // Already-leveled model IDs: never double-suffix, omit effort, replace mismatched suffix cleanly
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-4-neon-xhigh', 'xhigh'), {
    model: 'gemini-4-neon-xhigh'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-4-neon-XHIGH', 'xhigh'), {
    model: 'gemini-4-neon-xhigh'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-4-neon:xhigh', 'xhigh'), {
    model: 'gemini-4-neon:xhigh'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-4-neon-high', 'xhigh'), {
    model: 'gemini-4-neon-xhigh'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-4-neon-xhigh'), {
    model: 'gemini-4-neon-xhigh'
  })

  // Static Antigravity efforts (low/medium/high) remain unchanged
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-4-neon', 'high'), {
    model: 'gemini-4-neon',
    effort: 'high'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-4-neon', 'medium'), {
    model: 'gemini-4-neon',
    effort: 'medium'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'gemini-4-neon', 'low'), {
    model: 'gemini-4-neon',
    effort: 'low'
  })

  // Default / empty model returns empty
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', 'default', 'xhigh'), {})
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', '', 'xhigh'), {})
  assert.deepEqual(resolveOrchestrationModelEffortArgs('antigravity', undefined, 'xhigh'), {})

  // Non-Antigravity agents remain 100% unaffected
  assert.deepEqual(resolveOrchestrationModelEffortArgs('codex', 'gpt-6.3-astra', 'ultra'), {
    model: 'gpt-6.3-astra',
    effort: 'ultra'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('codex', 'gpt-6.3-astra', 'xhigh'), {
    model: 'gpt-6.3-astra',
    effort: 'xhigh'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('codex__2', 'gpt-6.3-astra', 'persistent'), {
    model: 'gpt-6.3-astra',
    effort: 'persistent'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('claude', 'claude-opus-5-5', 'max'), {
    model: 'claude-opus-5-5',
    effort: 'max'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('pi', 'gemini-2.5-pro', 'xhigh'), {
    model: 'gemini-2.5-pro',
    effort: 'xhigh'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('cursor', 'composer-2', 'xhigh'), {
    model: 'composer-2'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('opencode', 'openai/gpt-5.4', 'xhigh'), {
    model: 'openai/gpt-5.4'
  })
  assert.deepEqual(resolveOrchestrationModelEffortArgs('devin', 'claude-fable-5-2-xhigh', 'xhigh'), {})
  assert.deepEqual(resolveOrchestrationModelEffortArgs('mimo-code', 'mimo-v2', 'high'), {})
})

test('buildCoordinatorSpecMarkdown emits leveled Antigravity xhigh model without --effort across Step 1, Lead, Plan Confirmer, Cross-Review, and Fixer (POSIX & PowerShell)', isolated((dir, repo) => {
  const catalog = makeCatalog()
  const config: CrConfig = createDefaultConfig()
  config.reviewers = ['antigravity', 'antigravity__2', 'codex']
  config.agents.antigravity = { model: 'gemini-4-neon', effort: 'xhigh' }
  config.agents.codex = { model: 'gpt-6.3-astra', effort: 'ultra' }
  config.extraSlots = {
    antigravity__2: {
      id: 'antigravity__2',
      baseAgent: 'antigravity',
      choice: { model: 'gemini-4-hydrogen', effort: 'high' }
    }
  }

  // launchSettings preserves human-readable model + effort for config/UI/reports
  assert.deepEqual(launchSettings('antigravity', config, catalog), { model: 'gemini-4-neon', effort: 'xhigh' })
  assert.deepEqual(launchSettings('antigravity__2', config, catalog), { model: 'gemini-4-hydrogen', effort: 'high' })

  const reportDir = path.join(dir, 'run-r1')
  fs.mkdirSync(reportDir, { recursive: true })

  // 1) Lead Reviewer + Origin Fixer (Step 1 + Step 2.5 Lead fallback + Step 2.8 Plan Confirmer fallback)
  const runWithLead = makeBaseRun(reportDir, repo, {
    leadReviewer: 'antigravity',
    fixPlan: { executor: 'origin', agent: 'codex', hasIndependentReReview: true, reason: 'origin-session' }
  })
  for (const platform of ['darwin', 'win32'] as const) {
    const spec = buildCoordinatorSpecMarkdown(runWithLead, config, catalog, 'en', {
      reusedExisting: true,
      agent: 'codex',
      fixPlan: runWithLead.fixPlan,
      platform
    })
    assert.ok(spec.includes('gemini-4-neon · xhigh'), `${platform}: human-readable display must keep gemini-4-neon · xhigh`)
    assert.ok(!spec.includes(`--effort 'xhigh'`), `${platform}: must never emit POSIX --effort 'xhigh'`)
    assert.ok(!spec.includes(`'--effort', 'xhigh'`), `${platform}: must never emit PowerShell '--effort', 'xhigh'`)

    if (platform === 'darwin') {
      assert.ok(spec.includes(`--agent antigravity --model 'gemini-4-neon-xhigh' --spec-file`), 'POSIX Step 1/Lead/Plan must use leveled gemini-4-neon-xhigh without --effort')
      assert.ok(spec.includes(`--agent antigravity --model 'gemini-4-hydrogen' --effort 'high' --spec-file`), 'POSIX antigravity high must preserve --effort high')
      assert.ok(spec.includes(`--agent codex --model 'gpt-6.3-astra' --effort 'ultra' --spec-file`), 'POSIX codex ultra must remain untouched')
      // Lead fallback and plan confirmer fallback both reference spec-lead-antigravity.md and spec-plan-antigravity.md
      assert.ok(spec.includes(`--model 'gemini-4-neon-xhigh' --spec-file '${path.join(reportDir, 'spec-lead-antigravity.md')}'`))
      assert.ok(spec.includes(`--model 'gemini-4-neon-xhigh' --spec-file '${path.join(reportDir, 'spec-plan-antigravity.md')}'`))
    } else {
      assert.ok(spec.includes(`'--agent', 'antigravity', '--model', 'gemini-4-neon-xhigh', '--spec-file'`), 'Win Step 1/Lead/Plan must use leveled gemini-4-neon-xhigh without --effort')
      assert.ok(spec.includes(`'--agent', 'antigravity', '--model', 'gemini-4-hydrogen', '--effort', 'high', '--spec-file'`), 'Win antigravity high must preserve --effort high')
      assert.ok(spec.includes(`'--agent', 'codex', '--model', 'gpt-6.3-astra', '--effort', 'ultra', '--spec-file'`), 'Win codex ultra must remain untouched')
      assert.ok(spec.includes(`'--model', 'gemini-4-neon-xhigh', '--spec-file', '${path.join(reportDir, 'spec-lead-antigravity.md')}'`))
      assert.ok(spec.includes(`'--model', 'gemini-4-neon-xhigh', '--spec-file', '${path.join(reportDir, 'spec-plan-antigravity.md')}'`))
    }
  }

  // 2) Intra-round Peer Cross-Review (no Lead) + Reviewer Fixer (fixWithReviewer: true) with extra slot antigravity__2 on xhigh!
  config.extraSlots.antigravity__2 = {
    id: 'antigravity__2',
    baseAgent: 'antigravity',
    choice: { model: 'gemini-helium', effort: 'xhigh' }
  }
  const runCrossAndFixer = makeBaseRun(reportDir, repo, {
    fixWithReviewer: true,
    fixPlan: {
      executor: 'reviewer',
      mode: 'proposer-sequential',
      hasIndependentReReview: true,
      reason: 'reviewer-proposer-sequential'
    }
  })
  runCrossAndFixer.launched[1].requested = { model: 'gemini-helium', effort: 'xhigh' }
  runCrossAndFixer.launched[1].effective = { model: 'gemini-helium', effort: 'xhigh' }

  for (const platform of ['darwin', 'win32'] as const) {
    const spec = buildCoordinatorSpecMarkdown(runCrossAndFixer, config, catalog, 'en', {
      reusedExisting: true,
      agent: 'codex',
      fixPlan: runCrossAndFixer.fixPlan,
      platform
    })
    assert.ok(!spec.includes(`--effort 'xhigh'`), `${platform}: cross-review/fixer must never emit --effort 'xhigh'`)
    assert.ok(!spec.includes(`'--effort', 'xhigh'`), `${platform}: cross-review/fixer must never emit PowerShell '--effort', 'xhigh'`)
    if (platform === 'darwin') {
      assert.ok(spec.includes(`--model 'gemini-helium-xhigh' --spec-file '${path.join(reportDir, 'spec-cross-antigravity__2.md')}'`), 'POSIX extra slot cross-review fallback must use gemini-helium-xhigh')
      assert.ok(spec.includes(`--model 'gemini-helium-xhigh' --spec-file '${path.join(reportDir, 'spec-fix-antigravity__2.md')}'`), 'POSIX extra slot fixer must use gemini-helium-xhigh')
    } else {
      assert.ok(spec.includes(`'--model', 'gemini-helium-xhigh', '--spec-file', '${path.join(reportDir, 'spec-cross-antigravity__2.md')}'`), 'Win extra slot cross-review fallback must use gemini-helium-xhigh')
      assert.ok(spec.includes(`'--model', 'gemini-helium-xhigh', '--spec-file', '${path.join(reportDir, 'spec-fix-antigravity__2.md')}'`), 'Win extra slot fixer must use gemini-helium-xhigh')
    }
  }
}))

test('continuation coordinator specs (read-only and fix+re-review) emit leveled Antigravity xhigh model without --effort (POSIX & PowerShell)', isolated((dir, repo) => {
  const catalog = makeCatalog()
  const config: CrConfig = createDefaultConfig()
  config.reviewers = ['antigravity', 'antigravity__2']
  config.agents.antigravity = { model: 'gemini-4-neon', effort: 'xhigh' }
  config.extraSlots = {
    antigravity__2: {
      id: 'antigravity__2',
      baseAgent: 'antigravity',
      choice: { model: 'gemini-helium', effort: 'xhigh' }
    }
  }

  const reportDir = path.join(dir, 'run-r1')
  const roundDir = path.join(reportDir, 'round-2')
  fs.mkdirSync(roundDir, { recursive: true })
  const run = makeBaseRun(reportDir, repo, {
    expected: ['antigravity', 'antigravity__2'],
    originReviewers: ['antigravity', 'antigravity__2'],
    leadReviewer: 'antigravity__2',
    launched: [
      {
        agent: 'antigravity',
        slotId: 'antigravity',
        requested: { model: 'gemini-4-neon', effort: 'xhigh' },
        effective: { model: 'gemini-4-neon', effort: 'xhigh' },
        reportPath: path.join(reportDir, 'antigravity-review.md'),
        status: 'accepted',
        stage: 'promptDelivered'
      },
      {
        agent: 'antigravity',
        slotId: 'antigravity__2',
        requested: { model: 'gemini-helium', effort: 'xhigh' },
        effective: { model: 'gemini-helium', effort: 'xhigh' },
        reportPath: path.join(reportDir, 'antigravity__2-review.md'),
        status: 'accepted',
        stage: 'promptDelivered'
      }
    ]
  })

  for (const platform of ['darwin', 'win32'] as const) {
    const roSpec = buildReadOnlyContinuationCoordinatorSpecMarkdown(run, config, catalog, 'en', {
      fromRound: 1,
      nextRound: 2,
      newMaxRounds: 2,
      roundDir,
      previousLedgerPath: path.join(reportDir, 'findings-ledger.json'),
      previousReportPaths: [path.join(reportDir, 'antigravity-review.md')],
      reusedExisting: false,
      coordinatorAgent: 'antigravity',
      regressionLock: true,
      platform
    })
    assert.ok(!roSpec.includes(`--effort 'xhigh'`), `${platform}: read-only continuation must omit --effort xhigh`)
    assert.ok(!roSpec.includes(`'--effort', 'xhigh'`), `${platform}: read-only continuation must omit PS --effort xhigh`)
    assert.ok(roSpec.includes('gemini-4-neon-xhigh'), `${platform}: read-only continuation must emit gemini-4-neon-xhigh`)
    assert.ok(roSpec.includes('gemini-helium-xhigh'), `${platform}: read-only continuation must emit gemini-helium-xhigh`)

    const fixSpec = buildContinuationCoordinatorSpecMarkdown(run, config, catalog, 'en', {
      fromRound: 1,
      fromMaxRounds: 1,
      nextRound: 2,
      newMaxRounds: 2,
      roundDir,
      previousLedgerPath: path.join(reportDir, 'findings-ledger.json'),
      previousReportPaths: [path.join(reportDir, 'antigravity-review.md')],
      remainingHigh: 1,
      remainingMedium: 0,
      reusedExisting: true,
      coordinatorAgent: 'codex',
      fixPlan: { executor: 'origin', agent: 'codex', hasIndependentReReview: true, reason: 'origin-session' },
      platform
    })
    assert.ok(!fixSpec.includes(`--effort 'xhigh'`), `${platform}: fix continuation must omit --effort xhigh`)
    assert.ok(!fixSpec.includes(`'--effort', 'xhigh'`), `${platform}: fix continuation must omit PS --effort xhigh`)
    assert.ok(fixSpec.includes('gemini-4-neon-xhigh'), `${platform}: fix continuation must emit gemini-4-neon-xhigh`)
    assert.ok(fixSpec.includes('gemini-helium-xhigh'), `${platform}: fix continuation must emit gemini-helium-xhigh`)
  }
}))

test('runMultiAgentReview Strategy 2 launched-session, direct single-item dispatch, and continuation Strategy 2 emit leveled Antigravity xhigh model without --effort', isolated(async (dir, repo) => {
  const catalog = makeCatalog()
  const config: CrConfig = createDefaultConfig()
  config.reviewers = ['antigravity', 'antigravity__2']
  config.defaultAgent = 'antigravity'
  config.reviewPolicy.autoFixAndReReview = false
  config.reviewPolicy.allowDirectFixAndReReview = false
  config.reviewPolicy.fixWithReviewer = false
  config.agents.antigravity = { model: 'gemini-4-neon', effort: 'xhigh' }
  config.extraSlots = {
    antigravity__2: {
      id: 'antigravity__2',
      baseAgent: 'antigravity',
      choice: { model: 'gemini-helium', effort: 'xhigh' }
    }
  }

  const capturedLaunchArgs: string[][] = []
  const execute = async (_bin: string, args: string[]) => {
    if (args[0] === 'agent' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    }
    if (args[0] === 'terminal' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { terminals: [] } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      capturedLaunchArgs.push([...args])
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            status: 'accepted',
            receipt: { orcaSessionId: 'sess-agy-1', delivery: 'handed-to-chat', surface: 'chat' }
          }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
  }

  const ws = makeWorkspace(repo)

  // 1) Strategy 2 launched-session coordinator launch
  const roReqId = `req_agy_s2_${randomUUID().slice(0, 8)}`
  const run = await new Promise<Run>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config,
      catalog,
      clientRequestId: roReqId,
      dispatchMode: 'orchestrated',
      execute,
      resolveAgentCliBin: () => '/usr/local/bin/agy',
      uiLocale: 'en',
      onSettled: resolve
    })
  })

  assert.equal(capturedLaunchArgs.length, 1, 'Strategy 2 should invoke orca agent launch once')
  const args = capturedLaunchArgs[0]
  assert.equal(args[args.indexOf('--agent') + 1], 'antigravity')
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-neon-xhigh')
  assert.equal(args.includes('--effort'), false, 'orca agent launch must omit --effort for Antigravity xhigh')

  // Persisted run metadata still keeps clean human-readable model + effort
  assert.deepEqual(run.launched[0].effective, { model: 'gemini-4-neon', effort: 'xhigh' })
  assert.deepEqual(run.launched[1].effective, { model: 'gemini-helium', effort: 'xhigh' })

  // 2) Direct dispatch (orca agent launch per item)
  capturedLaunchArgs.length = 0
  await new Promise<Run>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config,
      catalog,
      clientRequestId: `req_agy_direct_${randomUUID().slice(0, 8)}`,
      dispatchMode: 'direct',
      execute,
      resolveAgentCliBin: () => '/usr/local/bin/agy',
      uiLocale: 'en',
      onSettled: resolve
    })
  })
  assert.equal(capturedLaunchArgs.length, 2, 'direct mode should invoke orca agent launch for both Antigravity slots')
  const directModels = capturedLaunchArgs.map(a => a[a.indexOf('--model') + 1]).sort()
  assert.deepEqual(directModels, ['gemini-4-neon-xhigh', 'gemini-helium-xhigh'])
  assert.ok(capturedLaunchArgs.every(a => !a.includes('--effort')), 'direct mode must omit --effort for Antigravity xhigh')

  // 3) Read-only continuation Strategy 2 launch
  const report1 = [
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->',
    '# Review',
    '```reviewdock-findings',
    JSON.stringify([{ severity: 'high', file: 'src/index.ts', line: 1, title: 'Bug', detail: 'Needs fix', evidence: 'line 1' }]),
    '```'
  ].join('\n')
  const cross1 = [
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->',
    '# Cross-Review',
    '```reviewdock-cross-review',
    JSON.stringify({ round: 1, converged: true, agreements: ['Agreed on Bug'], disagreements: [], additions: [] }),
    '```'
  ].join('\n')
  fs.writeFileSync(run.launched[0].reportPath, report1)
  fs.writeFileSync(run.launched[1].reportPath, report1)
  fs.writeFileSync(path.join(run.reportDir, 'antigravity-cross-review.md'), cross1)
  fs.writeFileSync(path.join(run.reportDir, 'antigravity__2-cross-review.md'), cross1)
  const settledRoRun = reconcileRunStatus(roReqId)
  assert.ok(settledRoRun, 'reconcileRunStatus should load settled read-only run')

  capturedLaunchArgs.length = 0
  const roCont = await continueNextRound({
    run: settledRoRun,
    config,
    catalog,
    execute,
    resolveAgentCliBin: () => '/usr/local/bin/agy',
    uiLocale: 'en'
  })
  assert.equal(roCont.round, 2)
  assert.equal(capturedLaunchArgs.length, 1, 'continueNextRound Strategy 2 should invoke orca agent launch once')
  assert.equal(capturedLaunchArgs[0][capturedLaunchArgs[0].indexOf('--model') + 1], 'gemini-4-neon-xhigh')
  assert.equal(capturedLaunchArgs[0].includes('--effort'), false, 'continueNextRound Strategy 2 must omit --effort for Antigravity xhigh')

  // 4) Fix+re-review continuation Strategy 2 launch (reviewer fixer mode)
  const fixConfig: CrConfig = structuredClone(config)
  fixConfig.reviewPolicy.autoFixAndReReview = true
  fixConfig.reviewPolicy.allowDirectFixAndReReview = true
  fixConfig.reviewPolicy.fixWithReviewer = true
  fixConfig.reviewPolicy.maxReviewRounds = 1
  const fixReqId = `req_agy_fix_${randomUUID().slice(0, 8)}`
  const fixRun = await new Promise<Run>((resolve) => {
    runMultiAgentReview({
      workspace: ws,
      config: fixConfig,
      catalog,
      clientRequestId: fixReqId,
      dispatchMode: 'orchestrated',
      resetRound: true,
      execute,
      resolveAgentCliBin: () => '/usr/local/bin/agy',
      uiLocale: 'en',
      onSettled: resolve
    })
  })
  fs.writeFileSync(fixRun.launched[0].reportPath, report1)
  fs.writeFileSync(fixRun.launched[1].reportPath, report1)
  fs.writeFileSync(path.join(fixRun.reportDir, 'antigravity-cross-review.md'), cross1)
  fs.writeFileSync(path.join(fixRun.reportDir, 'antigravity__2-cross-review.md'), cross1)
  mutateRunMeta(fixRun.reportDir, (disk) => {
    disk.round = disk.maxRounds
    return true
  })
  const settledFixRun = reconcileRunStatus(fixReqId)
  assert.ok(settledFixRun, 'reconcileRunStatus should load settled fix run')

  capturedLaunchArgs.length = 0
  const fixCont = await continueFixAndReReview({
    run: settledFixRun,
    config: fixConfig,
    catalog,
    execute,
    resolveAgentCliBin: () => '/usr/local/bin/agy',
    uiLocale: 'en'
  })
  assert.equal(fixCont.round, settledFixRun.maxRounds + 1)
  assert.equal(capturedLaunchArgs.length, 1, 'continueFixAndReReview Strategy 2 should invoke orca agent launch once')
  assert.equal(capturedLaunchArgs[0][capturedLaunchArgs[0].indexOf('--model') + 1], 'gemini-4-neon-xhigh')
  assert.equal(capturedLaunchArgs[0].includes('--effort'), false, 'continueFixAndReReview Strategy 2 must omit --effort for Antigravity xhigh')
}))
