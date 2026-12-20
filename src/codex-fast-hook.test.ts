import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { discoverCatalog, normalizeStandardAgentModels } from './catalog'
import { extractCodexModelAndEffort, injectCodexServiceTierIntoCommand } from './codex-launch-hook'
import { createDefaultConfig } from './config'
import type { CrReviewLaunchResult } from './protocol'
import {
  buildCoordinatorSpecMarkdown,
  getActiveCodexLaunchSlots,
  launchCapabilities,
  launchSettings,
  resolveEffectiveServiceTier,
  runMultiAgentReview,
  writeCoordinatorState
} from './review-runner'
import main from './worker'

function isolated(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-codex-fast-'))
    const envKeys = [
      'CR_MODEL_SWITCHER_CONFIG_PATH',
      'CR_MODEL_SWITCHER_REPORTS_DIR',
      'CR_MODEL_SWITCHER_SKIP_DISCOVERY',
      'CR_MODEL_SWITCHER_SKIP_DEVIN_CLI',
      'CR_MODEL_SWITCHER_CACHE_HOME'
    ] as const
    const prev = Object.fromEntries(envKeys.map(k => [k, process.env[k]]))
    process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(dir, 'cr-models.json')
    process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(dir, 'cr-reports')
    process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
    process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI = '1'
    process.env.CR_MODEL_SWITCHER_CACHE_HOME = path.join(dir, 'cache')
    try {
      await fn(dir)
    } finally {
      for (const k of envKeys) {
        if (prev[k] === undefined) delete process.env[k]
        else process.env[k] = prev[k]
      }
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

const mkWorkspace = (dir: string, id = 'ws-codex-fast') => ({
  workspaceId: id,
  hostId: 'local',
  kind: 'worktree' as const,
  path: dir,
  displayName: 'codex-fast-proj',
  project: 'codex-fast-proj',
  branch: 'feat/codex-fast'
})

const makeReceipt = (id = 'sess-codex-1') =>
  JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { orcaSessionId: id, delivery: 'handed-to-terminal' } } })

// ── 1. Capabilities, catalog discovery & effective serviceTier resolution ──
test('codex serviceTier capability, catalog discovery, and effective resolution (selected, unselected, unsupported model, claude fastMode gated)', () => {
  // Capabilities: codex enables serviceTier only; fast stays false for all agents (Claude fastMode stays gated)
  assert.equal(launchCapabilities.codex.serviceTier, true)
  assert.equal(launchCapabilities.codex.fast, false)
  assert.equal(launchCapabilities.codex.variant, false)
  assert.equal(launchCapabilities.claude.serviceTier, false)
  assert.equal(launchCapabilities.claude.fast, false)
  assert.equal(launchCapabilities.devin.serviceTier, false)

  // Catalog normalization preserves Codex serviceTiers as kind: 'serviceTier' and Claude supportsFastMode as kind: 'fastMode'
  const codexModels = normalizeStandardAgentModels('codex', [
    {
      id: 'gpt-6.3-astra',
      label: 'GPT-6.3-Astra',
      efforts: [{ value: 'high' }, { value: 'ultra' }],
      supportsFastMode: true,
      serviceTiers: [{ value: 'priority', label: 'Fast', description: '2x speed, increased usage' }]
    },
    {
      id: 'gpt-legacy-plain',
      label: 'GPT Legacy Plain',
      efforts: [{ value: 'medium' }]
    }
  ])
  assert.deepEqual(codexModels[0].speeds, [
    {
      value: 'fast',
      label: 'Fast',
      description: '2x speed, increased usage',
      kind: 'serviceTier',
      serviceTier: 'priority'
    }
  ])
  assert.equal(codexModels[1].speeds, undefined)

  const catalog = discoverCatalog(true)
  catalog.agents.codex = codexModels

  // Unselected by default -> effective.serviceTier is undefined
  const cfgDefault = createDefaultConfig()
  cfgDefault.agents.codex = { model: 'gpt-6.3-astra', effort: 'high' }
  const effDefault = launchSettings('codex', cfgDefault, catalog)
  assert.equal(effDefault.model, 'gpt-6.3-astra')
  assert.equal(effDefault.effort, 'high')
  assert.equal(effDefault.serviceTier, undefined)
  assert.equal(effDefault.speed, undefined)

  // Explicit fast: false -> effective.serviceTier is undefined
  cfgDefault.agents.codex = { model: 'gpt-6.3-astra', effort: 'high', fast: false }
  assert.equal(launchSettings('codex', cfgDefault, catalog).serviceTier, undefined)

  // Fast selected on supported model -> resolves to 'priority'
  cfgDefault.agents.codex = { model: 'gpt-6.3-astra', effort: 'ultra', speed: 'fast', fast: true, serviceTier: 'priority' }
  const effFast = launchSettings('codex', cfgDefault, catalog)
  assert.equal(effFast.serviceTier, 'priority')
  assert.equal(effFast.speed, 'fast')

  // Switching to a Codex model that does NOT advertise serviceTier cleanly ignores/clears effective.serviceTier
  cfgDefault.agents.codex = { model: 'gpt-legacy-plain', effort: 'medium', speed: 'fast', fast: true, serviceTier: 'priority' }
  const effUnsupported = launchSettings('codex', cfgDefault, catalog)
  assert.equal(effUnsupported.model, 'gpt-legacy-plain')
  assert.equal(effUnsupported.serviceTier, undefined)
  assert.equal(effUnsupported.speed, undefined)

  // Claude fastMode stays disabled at runtime even if fast: true is stored
  cfgDefault.agents.claude = { model: 'claude-opus-5-5', effort: 'high', speed: 'fast', fast: true }
  const effClaude = launchSettings('claude', cfgDefault, catalog)
  assert.equal(effClaude.serviceTier, undefined)
  assert.equal(effClaude.fast, undefined)
  assert.equal(effClaude.speed, undefined)

  // Unsafe serviceTier values fail closed
  assert.equal(
    resolveEffectiveServiceTier('codex', { model: 'gpt-6.3-astra', serviceTier: 'priority; rm -rf /' }, catalog),
    undefined
  )
})

// ── 2. Command rewriting & option extraction (POSIX + Windows + injection guards) ──
test('injectCodexServiceTierIntoCommand handles POSIX, Windows PowerShell/cmd, deduplication, prompts, and injection guards', () => {
  // Bare codex
  assert.equal(injectCodexServiceTierIntoCommand('codex', 'priority'), 'codex -c service_tier=priority')

  // Standard Orca POSIX launch with model, effort, and -- prompt
  const posixCmd = ` codex -m gpt-6.2-astra -c 'model_reasoning_effort="high"' -- '[CR] Proj — Read /tmp/spec-codex.md'`
  assert.equal(
    injectCodexServiceTierIntoCommand(posixCmd, 'priority'),
    ` codex -c service_tier=priority -m gpt-6.2-astra -c 'model_reasoning_effort="high"' -- '[CR] Proj — Read /tmp/spec-codex.md'`
  )
  assert.deepEqual(extractCodexModelAndEffort(posixCmd), { model: 'gpt-6.2-astra', effort: 'high' })

  // Leading env assignment + full path + subcommand
  const envSubCmd = `CODEX_HOME=/tmp/c /opt/homebrew/bin/codex exec -m gpt-6.3-astra '[CR] review'`
  assert.equal(
    injectCodexServiceTierIntoCommand(envSubCmd, 'priority'),
    `CODEX_HOME=/tmp/c /opt/homebrew/bin/codex -c service_tier=priority exec -m gpt-6.3-astra '[CR] review'`
  )

  // Windows PowerShell call operator & quoted exe path + Orca Windows backslash splices
  const winPsCmd = String.raw`& 'C:\Users\dev\codex.exe' -m gpt-6.2-astra -c 'model_reasoning_effort="ultra"' -- '[CR] Read C:'"\\"'Users'"\\"'dev'"\\"'spec-codex.md'`
  assert.equal(
    injectCodexServiceTierIntoCommand(winPsCmd, 'priority'),
    String.raw`& 'C:\Users\dev\codex.exe' -c service_tier=priority -m gpt-6.2-astra -c 'model_reasoning_effort="ultra"' -- '[CR] Read C:'"\\"'Users'"\\"'dev'"\\"'spec-codex.md'`
  )
  assert.deepEqual(extractCodexModelAndEffort(winPsCmd), { model: 'gpt-6.2-astra', effort: 'ultra' })

  // Windows cmd.exe double-quoted exe with spaces
  const winCmdExe = `"C:\\Program Files\\Codex\\codex.cmd" -m gpt-6.2-astra -- "[CR] review"`
  assert.equal(
    injectCodexServiceTierIntoCommand(winCmdExe, 'priority'),
    `"C:\\Program Files\\Codex\\codex.cmd" -c service_tier=priority -m gpt-6.2-astra -- "[CR] review"`
  )

  // Replaces existing -c service_tier=default and deduplicates multiple occurrences cleanly
  assert.equal(
    injectCodexServiceTierIntoCommand(`codex -m gpt-6.2-astra -c service_tier=default -- '[CR] hi'`, 'priority'),
    `codex -m gpt-6.2-astra -c service_tier=priority -- '[CR] hi'`
  )
  assert.equal(
    injectCodexServiceTierIntoCommand(
      `codex --config service_tier="default" -m gpt-6.2-astra --config=service_tier=flex -- '[CR] hi'`,
      'priority'
    ),
    `codex -c service_tier=priority -m gpt-6.2-astra -- '[CR] hi'`
  )

  // Must NOT touch -c service_tier=default appearing inside positional prompt text
  const promptMention = `codex -m gpt-6.2-astra -- 'Inspect -c service_tier=default in docs'`
  assert.equal(
    injectCodexServiceTierIntoCommand(promptMention, 'priority'),
    `codex -c service_tier=priority -m gpt-6.2-astra -- 'Inspect -c service_tier=default in docs'`
  )
  const barePromptMention = `codex 'Inspect -c service_tier=default in docs'`
  assert.equal(
    injectCodexServiceTierIntoCommand(barePromptMention, 'priority'),
    `codex -c service_tier=priority 'Inspect -c service_tier=default in docs'`
  )

  // Fail-closed guards: non-codex binary, default tier, empty tier, shell metacharacters
  assert.equal(injectCodexServiceTierIntoCommand('devin --model gpt-6', 'priority'), null)
  assert.equal(injectCodexServiceTierIntoCommand('bash -c "codex"', 'priority'), null)
  assert.equal(injectCodexServiceTierIntoCommand('codex -m gpt-6.2-astra', 'default'), null)
  assert.equal(injectCodexServiceTierIntoCommand('codex -m gpt-6.2-astra', ''), null)
  assert.equal(injectCodexServiceTierIntoCommand('codex -m gpt-6.2-astra', 'priority; touch /tmp/pwn'), null)
  assert.equal(injectCodexServiceTierIntoCommand('codex -m gpt-6.2-astra', 'priority --yolo'), null)
  assert.equal(injectCodexServiceTierIntoCommand('codex -m gpt-6.2-astra', '$(whoami)'), null)
})

// ── 3. Live worker agent.launch.before hook: active-run scoping, multi-slot, fix phase, R2+ follow-up, workspace profiles ──
test('agent.launch.before codex hook injects -c service_tier=priority strictly for active Fast Codex slots across review, multi-slot, fix, and R2+ follow-up', async () => isolated(async (dir) => {
  const projA = path.join(dir, 'proj-a')
  const projB = path.join(dir, 'proj-b')
  fs.mkdirSync(projA)
  fs.mkdirSync(projB)
  const wsA = mkWorkspace(projA, 'ws-codex-a')
  const wsB = mkWorkspace(projB, 'ws-codex-b')

  const host = mockHost()
  host.respond('workspace.readContext', () => ({
    workspaceId: wsA.workspaceId,
    displayName: wsA.displayName,
    branch: wsA.branch,
    terminals: []
  }))
  host.respond('workspace.list', () => ({
    workspaces: [
      { id: wsA.workspaceId, name: wsA.displayName, path: projA, kind: 'worktree', hostId: 'local', project: wsA.project, branch: wsA.branch },
      { id: wsB.workspaceId, name: wsB.displayName, path: projB, kind: 'worktree', hostId: 'local', project: wsB.project, branch: wsB.branch }
    ],
    truncated: false
  }))
  const worker = await mountWorker(main, { host })

  try {
    // 3a. No active ReviewDock run -> ordinary user codex launch is NEVER modified
    const ordinary = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: `codex -m gpt-6.2-astra -c 'model_reasoning_effort="high"'`,
      env: {}
    })
    assert.equal(ordinary.kind, 'continue')
    if (ordinary.kind === 'continue') {
      assert.equal(ordinary.event.command, `codex -m gpt-6.2-astra -c 'model_reasoning_effort="high"'`)
    }

    // 3b. Persist Codex Fast via workspace-scoped RPC on extra slot while primary stays Standard
    const init = await worker.request('cr.getState')
    const added = await worker.request('cr.addExtraSlot', {
      baseAgent: 'codex',
      expectedRevision: init.revision
    })
    const fastSet = await worker.request('cr.setAgentModel', {
      agent: 'codex__2',
      model: 'gpt-6.2-astra',
      effort: 'high',
      speed: 'fast',
      fast: true,
      serviceTier: 'priority',
      expectedRevision: added.revision
    })
    assert.equal(fastSet.config.agents.codex.serviceTier, undefined)
    assert.equal(fastSet.config.extraSlots?.codex__2?.choice.serviceTier, 'priority')
    assert.equal(fastSet.config.extraSlots?.codex__2?.choice.fast, true)

    // 3c. Multi-slot active run: codex (Standard, gpt-6.2-astra/high) + codex__2 (Fast, gpt-6.2-astra/high)
    const cfg = createDefaultConfig()
    cfg.reviewers = ['codex', 'codex__2']
    cfg.agents.codex = { model: 'gpt-6.2-astra', effort: 'high', fast: false }
    cfg.extraSlots = {
      codex__2: {
        id: 'codex__2',
        baseAgent: 'codex',
        choice: { model: 'gpt-6.2-astra', effort: 'high', speed: 'fast', fast: true, serviceTier: 'priority' }
      }
    }
    const catalog = discoverCatalog(true)
    const activeRun = await new Promise<CrReviewLaunchResult>((resolve) =>
      runMultiAgentReview({
        workspace: wsA,
        config: cfg,
        catalog,
        clientRequestId: `req_codex_multi_${randomUUID().slice(0, 8)}`,
        dispatchMode: 'orchestrated',
        execute: async () => ({ stdout: makeReceipt(), stderr: '' }),
        onSettled: resolve
      })
    )

    // Coordinator spec staggers same-(model, effort) distinct-serviceTier Codex slots
    const coordSpec = buildCoordinatorSpecMarkdown(activeRun, cfg, catalog, 'en')
    assert.ok(coordSpec.includes('service_tier=priority (terminal hook)'))
    assert.equal(coordSpec.includes('--agent codex --model \'gpt-6.2-astra\' --effort \'high\' --spec-file') && !coordSpec.includes('& p1=$!'), true)

    // Active run lookup captures per-slot frozen serviceTier accurately
    const activeSlots = getActiveCodexLaunchSlots(wsA.workspaceId, catalog)
    assert.ok(activeSlots)
    assert.equal(activeSlots!.slots.length, 2)
    assert.equal(activeSlots!.slots[0].slotId, 'codex')
    assert.equal(activeSlots!.slots[0].serviceTier, undefined)
    assert.equal(activeSlots!.slots[1].slotId, 'codex__2')
    assert.equal(activeSlots!.slots[1].serviceTier, 'priority')

    // Explicit spec-codex.md (Standard) -> NOT injected
    const stdBySpec = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: `codex -m gpt-6.2-astra -c 'model_reasoning_effort="high"' -- '[CR] Read ${path.join(activeRun.reportDir, 'spec-codex.md')}'`,
      env: {}
    })
    assert.equal(stdBySpec.kind, 'continue')
    if (stdBySpec.kind === 'continue') {
      assert.equal(stdBySpec.event.command.includes('service_tier='), false)
    }

    // Explicit spec-codex__2.md (Fast, replacing existing -c service_tier=default) -> injected!
    const fastBySpec = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: `codex -m gpt-6.2-astra -c service_tier=default -c 'model_reasoning_effort="high"' -- '[CR] Read ${path.join(activeRun.reportDir, 'spec-codex__2.md')}'`,
      env: {}
    })
    assert.equal(fastBySpec.kind, 'continue')
    if (fastBySpec.kind === 'continue') {
      assert.ok(fastBySpec.event.command.includes('-c service_tier=priority'))
      assert.equal(fastBySpec.event.command.includes('service_tier=default'), false)
    }

    // Different workspace -> NOT modified
    const otherWs = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: wsB.workspaceId,
      workspaceKind: 'worktree',
      command: `codex -m gpt-6.2-astra -c 'model_reasoning_effort="high"'`,
      env: {}
    })
    assert.equal(otherWs.kind, 'continue')
    if (otherWs.kind === 'continue') {
      assert.equal(otherWs.event.command.includes('service_tier='), false)
    }

    // Unrelated --model during active run -> fails closed, NOT modified
    const unrelatedModel = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: `codex -m gpt-unrelated-model`,
      env: {}
    })
    assert.equal(unrelatedModel.kind, 'continue')
    if (unrelatedModel.kind === 'continue') {
      assert.equal(unrelatedModel.event.command.includes('service_tier='), false)
    }

    // R2-1 foreign/stopped spec path -> NOT modified
    const foreignSpec = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: String.raw`codex -m gpt-6.2-astra -- '[CR] Read C:'"\\"'Users'"\\"'dev'"\\"'stopped-old'"\\"'spec-codex__2.md'`,
      env: {}
    })
    assert.equal(foreignSpec.kind, 'continue')
    if (foreignSpec.kind === 'continue') {
      assert.equal(foreignSpec.event.command.includes('service_tier='), false)
    }

    // 3d. Distinct-model parallel Codex slots (codex=gpt-6.2-sol Standard, codex__2=gpt-6.2-astra Fast) without spec path in argv
    const cfgDistinct = createDefaultConfig()
    cfgDistinct.reviewers = ['codex', 'codex__2']
    cfgDistinct.agents.codex = { model: 'gpt-6.2-sol', effort: 'medium', fast: false }
    cfgDistinct.extraSlots = {
      codex__2: {
        id: 'codex__2',
        baseAgent: 'codex',
        choice: { model: 'gpt-6.2-astra', effort: 'ultra', speed: 'fast', fast: true, serviceTier: 'priority' }
      }
    }
    const distinctRun = await new Promise<CrReviewLaunchResult>((resolve) =>
      runMultiAgentReview({
        workspace: wsA,
        config: cfgDistinct,
        catalog,
        clientRequestId: `req_codex_dist_${randomUUID().slice(0, 8)}`,
        dispatchMode: 'orchestrated',
        execute: async () => ({ stdout: makeReceipt('sess-dist'), stderr: '' }),
        onSettled: resolve
      })
    )
    // Slot 2 launches FIRST without spec path -> matched deterministically by -m gpt-6.2-astra!
    const distFastFirst = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: `codex -m gpt-6.2-astra -c 'model_reasoning_effort="ultra"'`,
      env: {}
    })
    assert.equal(distFastFirst.kind, 'continue')
    if (distFastFirst.kind === 'continue') {
      assert.equal(distFastFirst.event.command, `codex -c service_tier=priority -m gpt-6.2-astra -c 'model_reasoning_effort="ultra"'`)
    }
    // Slot 1 launches SECOND without spec path -> matched deterministically by -m gpt-6.2-sol (Standard, no injection)!
    const distStdSecond = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: `codex -m gpt-6.2-sol -c 'model_reasoning_effort="medium"'`,
      env: {}
    })
    assert.equal(distStdSecond.kind, 'continue')
    if (distStdSecond.kind === 'continue') {
      assert.equal(distStdSecond.event.command, `codex -m gpt-6.2-sol -c 'model_reasoning_effort="medium"'`)
    }

    // 3e. Active reviewer self-fix phase (`spec-fix-codex__2.md` + `coordinator-state.json`)
    fs.writeFileSync(path.join(distinctRun.reportDir, 'codex-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK')
    fs.writeFileSync(path.join(distinctRun.reportDir, 'codex__2-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nBug')
    fs.writeFileSync(path.join(distinctRun.reportDir, 'spec-fix-codex__2.md'), '# Fix codex__2')
    writeCoordinatorState(distinctRun.reportDir, {
      schemaVersion: 1,
      runId: distinctRun.runId,
      round: 1,
      maxRounds: 3,
      projectDir: projA,
      phase: 'fixing',
      activeFixSlot: 'codex__2',
      expectedReviewers: ['codex', 'codex__2'],
      updatedAt: Date.now()
    })
    // Enable reviewer fix plan in run-meta.json so fix-phase lookup activates
    const metaPath = path.join(distinctRun.reportDir, 'run-meta.json')
    const metaJson = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    metaJson.fixPlan = {
      executor: 'reviewer',
      reviewerFixMode: 'proposer-sequential',
      reason: 'ok',
      autoFixRequested: true,
      fixWithReviewerRequested: true,
      hasIndependentReReview: true
    }
    fs.writeFileSync(metaPath, JSON.stringify(metaJson, null, 2))

    const fixHook = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: `& 'C:\\codex.exe' -m gpt-6.2-astra -- '[CR Fix R1] Read ${path.join(distinctRun.reportDir, 'spec-fix-codex__2.md')}'`,
      env: {}
    })
    assert.equal(fixHook.kind, 'continue')
    if (fixHook.kind === 'continue') {
      assert.ok(fixHook.event.command.includes('-c service_tier=priority'))
    }

    // 3f. Round 2+ follow-up directory preserves per-slot frozen serviceTier
    fs.writeFileSync(path.join(distinctRun.reportDir, 'fix-summary-codex__2.md'), '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["a.ts"],"testsPassed":true} -->\nFixed')
    const r2Name = '20261220T160000000Z-r2'
    const r2Dir = path.join(path.dirname(distinctRun.reportDir), r2Name)
    fs.mkdirSync(r2Dir, { recursive: true })
    fs.writeFileSync(path.join(r2Dir, 'spec-codex__2.md'), `# codex__2 R2\nPrevious run: ${distinctRun.runId}\nRound: 2 / 3\n`)
    writeCoordinatorState(distinctRun.reportDir, {
      schemaVersion: 1,
      runId: distinctRun.runId,
      round: 1,
      maxRounds: 3,
      projectDir: projA,
      phase: 'verifying',
      nextRoundDir: r2Name,
      expectedReviewers: ['codex', 'codex__2'],
      updatedAt: Date.now()
    })
    const r2Hook = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: `codex -m gpt-6.2-astra -c 'model_reasoning_effort="ultra"' -- '[CR R2] Read ${path.join(r2Dir, 'spec-codex__2.md')}'`,
      env: {}
    })
    assert.equal(r2Hook.kind, 'continue')
    if (r2Hook.kind === 'continue') {
      assert.ok(r2Hook.event.command.includes('-c service_tier=priority'))
    }

    // 3g. Malformed serviceTier persisted in run-meta.json fails closed (injection guard)
    metaJson.launched[1].effective.serviceTier = 'priority; echo pwned'
    fs.writeFileSync(metaPath, JSON.stringify(metaJson, null, 2))
    const poisoned = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: `codex -m gpt-6.2-astra -- '[CR R2] Read ${path.join(r2Dir, 'spec-codex__2.md')}'`,
      env: {}
    })
    assert.equal(poisoned.kind, 'continue')
    if (poisoned.kind === 'continue') {
      assert.equal(poisoned.event.command.includes('service_tier='), false)
      assert.equal(poisoned.event.command.includes('pwned'), false)
    }
  } finally {
    await worker.deactivate()
  }
}))
