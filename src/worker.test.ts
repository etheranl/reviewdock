import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('reads/writes config, switches presets, persists per-agent speed options, and injects DEVIN_MODEL', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-switcher-test-'))
  const tmpCfg = path.join(tmpDir, 'cr-models.json')
  const prevCfg = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevSkip = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = tmpCfg
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'

  try {
    const host = mockHost()
    const worker = await mountWorker(main, { host })

    const initial = await worker.request('cr.getState')
    assert.equal(initial.config.defaultAgent, 'codex')
    assert.equal(initial.config.agents.devin.vendor, 'Claude')
    assert.equal(initial.config.agents.codex.fast, undefined)
    assert.equal(initial.config.agents.codex.speed, undefined)

    // Codex Fast (serviceTier: priority)
    const codexFast = await worker.request('cr.setAgentModel', {
      agent: 'codex',
      model: 'gpt-6.2-astra',
      effort: 'high',
      speed: 'fast',
      fast: true,
      serviceTier: 'priority'
    })
    assert.equal(codexFast.config.agents.codex.speed, 'fast')
    assert.equal(codexFast.config.agents.codex.fast, true)
    assert.equal(codexFast.config.agents.codex.serviceTier, 'priority')

    // Turn Codex Fast off -> clears speed/fast/serviceTier
    const codexStd = await worker.request('cr.setAgentModel', {
      agent: 'codex',
      model: 'gpt-6.2-astra',
      effort: 'high'
    })
    assert.equal(codexStd.config.agents.codex.speed, undefined)
    assert.equal(codexStd.config.agents.codex.fast, undefined)
    assert.equal(codexStd.config.agents.codex.serviceTier, undefined)

    // MiMo Code UltraSpeed variant
    const mimoUltra = await worker.request('cr.setAgentModel', {
      agent: 'mimo-code',
      model: 'xiaomi/mimo-v2.6-pro-ultraspeed',
      speed: 'ultraspeed',
      fast: true
    })
    assert.equal(mimoUltra.config.agents['mimo-code'].model, 'xiaomi/mimo-v2.6-pro-ultraspeed')
    assert.equal(mimoUltra.config.agents['mimo-code'].speed, 'ultraspeed')
    assert.equal(mimoUltra.config.agents['mimo-code'].fast, true)

    const updatedDevin = await worker.request('cr.setDevinModel', {
      vendor: 'Claude',
      family: 'Claude Opus 5.5',
      model: 'claude-opus-5-5-xhigh'
    })
    assert.equal(updatedDevin.config.agents.devin.model, 'claude-opus-5-5-xhigh')
    assert.equal(updatedDevin.config.agents.devin.fast, false)

    const reordered = await worker.request('cr.setAgentLayout', {
      agent: 'claude', group: 'primary', before: 'codex', expectedRevision: updatedDevin.revision
    })
    assert.deepEqual(reordered.config.primaryAgents, ['claude', 'codex', 'devin', 'antigravity', 'cursor'])
    let allPrimary = reordered
    for (const agent of ['pi', 'mimo-code', 'opencode'] as const) {
      allPrimary = await worker.request('cr.setAgentLayout', { agent, group: 'primary', before: null, expectedRevision: allPrimary.revision })
    }
    assert.equal(allPrimary.config.primaryAgents.length, 8)
    // Review policy maxRounds defaults to 3, persists updates, and clamps out-of-range values
    assert.equal(initial.config.reviewPolicy.maxRounds, 3)
    assert.equal(initial.config.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh, true)

    const updatedRounds = await worker.request('cr.setReviewPolicy', { maxRounds: 5 })
    assert.equal(updatedRounds.config.reviewPolicy.maxRounds, 5)
    assert.equal(updatedRounds.config.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh, true)

    const clampedLow = await worker.request('cr.setReviewPolicy', { maxRounds: 0 })
    assert.equal(clampedLow.config.reviewPolicy.maxRounds, 1)

    const clampedHigh = await worker.request('cr.setReviewPolicy', { maxRounds: 99 })
    assert.equal(clampedHigh.config.reviewPolicy.maxRounds, 20)

    const finalRounds = await worker.request('cr.setReviewPolicy', { maxRounds: 4 })
    assert.equal(finalRounds.config.reviewPolicy.maxRounds, 4)

    // Multi-select reviewers: add antigravity & devin, allow toggling down to 0 or resetting to empty, keep order synced with layout
    const rev2 = await worker.request('cr.toggleReviewer', { agent: 'antigravity' })
    assert.deepEqual(rev2.config.reviewers, ['codex', 'antigravity'])
    const rev3 = await worker.request('cr.toggleReviewer', { agent: 'devin' })
    assert.deepEqual(rev3.config.reviewers, ['codex', 'devin', 'antigravity'])
    const revDropCodex = await worker.request('cr.toggleReviewer', { agent: 'codex' })
    assert.deepEqual(revDropCodex.config.reviewers, ['devin', 'antigravity'])
    assert.equal(revDropCodex.config.defaultAgent, 'devin')

    // Reset selected reviewers to empty ([]) and verify persistence across reload & layout edits
    const revReset = await worker.request('cr.setReviewers', { reviewers: [] })
    assert.deepEqual(revReset.config.reviewers, [])
    assert.deepEqual(JSON.parse(fs.readFileSync(tmpCfg, 'utf8')).reviewers, [])
    const reloadedEmpty = await worker.request('cr.getState')
    assert.deepEqual(reloadedEmpty.config.reviewers, [])

    // Reordering layout while 0 reviewers are selected must preserve empty reviewers
    const reorderedWhileEmpty = await worker.request('cr.setAgentLayout', {
      agent: 'claude', group: 'primary', before: null, expectedRevision: reloadedEmpty.revision
    })
    assert.deepEqual(reorderedWhileEmpty.config.reviewers, [])

    // Adding a reviewer from empty selects ONLY that reviewer (does not re-inject defaultAgent)
    const revFromEmpty = await worker.request('cr.toggleReviewer', { agent: 'antigravity' })
    assert.deepEqual(revFromEmpty.config.reviewers, ['antigravity'])
    assert.equal(revFromEmpty.config.defaultAgent, 'antigravity')

    // Toggling off the sole remaining reviewer reaches [] cleanly
    const revToggleToEmpty = await worker.request('cr.toggleReviewer', { agent: 'antigravity' })
    assert.deepEqual(revToggleToEmpty.config.reviewers, [])

    const revSingle = await worker.request('cr.setReviewers', { reviewers: ['codex'] })
    assert.deepEqual(revSingle.config.reviewers, ['codex'])

    // Verify layout, reviewers, and reviewPolicy persisted cleanly to disk
    const persisted = JSON.parse(fs.readFileSync(tmpCfg, 'utf8'))
    assert.equal(persisted.agents.devin.model, 'claude-opus-5-5-xhigh')
    assert.equal(persisted.agents['mimo-code'].model, 'xiaomi/mimo-v2.6-pro-ultraspeed')
    assert.equal(persisted.primaryAgents.length, 8)
    assert.deepEqual(persisted.reviewers, ['codex'])
    assert.equal(persisted.reviewPolicy.maxRounds, 4)
    assert.equal(persisted.reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh, true)

    // Hook injects DEVIN_MODEL for devin without explicit --model
    const hooked = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: 'w1',
      workspaceKind: 'worktree',
      command: 'devin --permission-mode bypass',
      env: {}
    })
    assert.equal(hooked.kind, 'continue')
    assert.equal(hooked.event.env.DEVIN_MODEL, 'claude-opus-5-5-xhigh')

    // Hook does not touch non-devin agents and never injects any proxy/endpoint/OAuth env vars
    for (const safeAgent of ['codex', 'claude', 'antigravity', 'cursor', 'pi', 'mimo-code', 'opencode']) {
      const untouched = await worker.hooks.fire('agent.launch.before', {
        agent: safeAgent,
        workspaceId: 'w1',
        workspaceKind: 'worktree',
        command: safeAgent,
        env: {}
      })
      assert.equal(untouched.kind, 'continue')
      assert.deepEqual(untouched.event.env, {})
    }
    // Even for devin, hook ONLY injects official DEVIN_MODEL and never touches proxy/base-url/auth env vars
    assert.deepEqual(Object.keys(hooked.event.env), ['DEVIN_MODEL'])

    // togglePanel dynamically resolves its installed pluginKey (marketplace or local), opens panel when hidden, and closes via sidebar.right.toggle when visible
    const markerFile = path.join(tmpDir, 'opened-args.txt')
    const fakeCli = path.join(tmpDir, 'fake-orca.sh')
    fs.writeFileSync(
      fakeCli,
      `#!/usr/bin/env python3\nimport json,sys\nargs=sys.argv[1:]\nif args[:2]==['plugin','list']:\n  print(json.dumps({'ok':True,'result':{'plugins':[{'pluginKey':'etheranl.reviewdock','status':'running','panels':[{'id':'reviewdock'}]}]}}))\nelse:\n  with open(${JSON.stringify(markerFile)},'a') as f: print(json.dumps(args),file=f)\n`,
      { mode: 0o755 }
    )
    const prevOrcaBin = process.env.CR_MODEL_SWITCHER_ORCA_BIN
    const prevProbeTimeout = process.env.CR_MODEL_SWITCHER_PROBE_TIMEOUT_MS
    process.env.CR_MODEL_SWITCHER_ORCA_BIN = fakeCli
    process.env.CR_MODEL_SWITCHER_PROBE_TIMEOUT_MS = '30'
    host.respond('commands.run', { ran: true })
    try {
      const openRes = await worker.command('reviewdock.togglePanel')
      assert.equal(openRes, undefined)
      const argsLines = fs.readFileSync(markerFile, 'utf8').trim().split('\n')
      assert.deepEqual(argsLines.map(line => JSON.parse(line)), [['plugin', 'open', 'etheranl.reviewdock', '--panel', 'reviewdock', '--environment', 'local', '--json']])
      assert.deepEqual(host.callsOf('commands.run'), [])

      process.env.CR_MODEL_SWITCHER_PROBE_TIMEOUT_MS = '250'
      const postsBefore = worker.posts.length
      const closePromise = worker.command('reviewdock.togglePanel')
      const pingPost = worker.posts
        .slice(postsBefore)
        .find((p) => p.event === 'cr.pingVisibility')
      assert.ok(pingPost, 'expected worker to post cr.pingVisibility')
      const { nonce } = pingPost.payload as { nonce: string }
      await worker.request('cr.pongVisibility', { nonce, visible: true })
      const closeRes = await closePromise
      assert.equal(closeRes, undefined)
      assert.deepEqual(host.callsOf('commands.run'), [{ action: 'sidebar.right.toggle' }])
      const argsAfterClose = fs.readFileSync(markerFile, 'utf8').trim().split('\n')
      assert.equal(argsAfterClose.length, 1)
    } finally {
      if (prevOrcaBin === undefined) delete process.env.CR_MODEL_SWITCHER_ORCA_BIN
      else process.env.CR_MODEL_SWITCHER_ORCA_BIN = prevOrcaBin
      if (prevProbeTimeout === undefined) delete process.env.CR_MODEL_SWITCHER_PROBE_TIMEOUT_MS
      else process.env.CR_MODEL_SWITCHER_PROBE_TIMEOUT_MS = prevProbeTimeout
    }

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    if (prevCfg === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
    else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevCfg
    if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('normalizes speed options across Codex, Claude, MiMo Code, OpenCode, and unsupported agents', async () => {
  const { normalizeStandardAgentModels } = await import('./catalog')

  // Codex: serviceTiers -> Fast
  const codex = normalizeStandardAgentModels('codex', [
    {
      id: 'gpt-6.2-astra',
      label: 'GPT-6.2-Astra',
      efforts: [{ value: 'high' }, { value: 'ultra' }],
      supportsFastMode: true,
      serviceTiers: [{ value: 'priority', label: 'Fast', description: '2x speed, increased usage' }]
    }
  ])
  assert.deepEqual(codex[0].speeds, [
    {
      value: 'fast',
      label: 'Fast',
      description: '2x speed, increased usage',
      kind: 'serviceTier',
      serviceTier: 'priority'
    }
  ])

  // Claude: only models with supportsFastMode get Fast
  const claude = normalizeStandardAgentModels('claude', [
    { id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: [{ value: 'high' }], supportsFastMode: true },
    { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: [{ value: 'high' }] }
  ])
  assert.deepEqual(claude[0].speeds, [{ value: 'fast', label: 'Fast', kind: 'fastMode' }])
  assert.equal(claude[1].speeds, undefined)

  // MiMo Code: -ultraspeed paired onto base pro model; flash has no speeds
  const mimo = normalizeStandardAgentModels('mimo-code', [
    { id: 'xiaomi/mimo-v2.6-flash', label: 'xiaomi/MiMo-V2.6-Flash' },
    { id: 'xiaomi/mimo-v2.6-pro', label: 'xiaomi/MiMo-V2.6-Pro' },
    { id: 'xiaomi/mimo-v2.6-pro-ultraspeed', label: 'xiaomi/MiMo-V2.6-Pro-UltraSpeed' }
  ])
  assert.equal(mimo.length, 2)
  assert.equal(mimo[0].id, 'xiaomi/mimo-v2.6-flash')
  assert.equal(mimo[0].speeds, undefined)
  assert.equal(mimo[1].id, 'xiaomi/mimo-v2.6-pro')
  assert.deepEqual(mimo[1].speeds, [
    { value: 'ultraspeed', label: 'UltraSpeed', kind: 'variant', modelId: 'xiaomi/mimo-v2.6-pro-ultraspeed' }
  ])

  // OpenCode: -fast and -flex paired onto base openai/gpt-5.4; unpaired lightning-free kept as base model
  const opencode = normalizeStandardAgentModels('opencode', [
    { id: 'opencode/nemotron-3.5-lightning-free', label: 'Nemotron 3.5 Lightning Free' },
    { id: 'openai/gpt-5.4', label: 'openai/GPT-5.4' },
    { id: 'openai/gpt-5.4-fast', label: 'openai/GPT-5.4 Fast' },
    { id: 'openai/gpt-5.4-flex', label: 'openai/GPT-5.4 Flex' }
  ])
  assert.equal(opencode.length, 2)
  assert.equal(opencode[0].id, 'opencode/nemotron-3.5-lightning-free')
  assert.equal(opencode[0].speeds, undefined)
  assert.equal(opencode[1].id, 'openai/gpt-5.4')
  assert.deepEqual(opencode[1].speeds, [
    { value: 'fast', label: 'Fast', kind: 'variant', modelId: 'openai/gpt-5.4-fast' },
    { value: 'flex', label: 'Flex', kind: 'variant', modelId: 'openai/gpt-5.4-flex' }
  ])
})

test('parses Devin vendors without Fusion and pairs speed variants onto base efforts', async () => {
  const { parseDevinConfigOptions } = await import('./catalog')
  const parsed = parseDevinConfigOptions([
    {
      name: 'Claude Fable 5.2',
      options: [
        { value: 'claude-fable-5-2-high', name: 'Claude Fable 5.2 High' },
        { value: 'claude-fable-5-2-low', name: 'Claude Fable 5.2 Low' },
        { value: 'claude-fable-5-2-high-fast', name: 'Claude Fable 5.2 High Fast' }
      ]
    },
    {
      name: 'GPT-6.2 Astra',
      options: [
        { value: 'gpt-6-2-astra-high', name: 'GPT-6.2 Astra High Thinking' },
        { value: 'gpt-6-2-astra-high-priority', name: 'GPT-6.2 Astra High Thinking Fast' }
      ]
    },
    {
      name: 'SWE-2.1',
      options: [
        { value: 'swe-2-1-high', name: 'SWE-2.1 High' },
        { value: 'swe-2-1-high-lightning', name: 'SWE-2.1 Ultrafast High' }
      ]
    },
    {
      name: 'Nemotron 3.5 Lightning',
      options: [
        { value: 'nemotron-3-5-lightning-none', name: 'Nemotron 3.5 Lightning No Thinking' },
        { value: 'nemotron-3-5-lightning-high', name: 'Nemotron 3.5 Lightning High Thinking' }
      ]
    },
    {
      name: 'Fusion',
      options: [{ value: 'fusion-a-sidekick-b', name: 'Fusion (A + B)' }]
    }
  ])
  assert.equal(parsed.length, 4)
  assert.equal(parsed[0].vendor, 'Claude')
  assert.deepEqual(parsed[0].models[0].efforts, [
    { id: 'claude-fable-5-2-low', label: 'Low' },
    {
      id: 'claude-fable-5-2-high',
      label: 'High',
      fastId: 'claude-fable-5-2-high-fast',
      speeds: [{ value: 'fast', label: 'Fast', kind: 'variant', modelId: 'claude-fable-5-2-high-fast' }]
    }
  ])
  assert.equal(parsed[1].vendor, 'OpenAI')
  assert.deepEqual(parsed[1].models[0].efforts, [
    {
      id: 'gpt-6-2-astra-high',
      label: 'High',
      fastId: 'gpt-6-2-astra-high-priority',
      speeds: [{ value: 'fast', label: 'Fast', kind: 'variant', modelId: 'gpt-6-2-astra-high-priority' }]
    }
  ])
  assert.equal(parsed[2].vendor, 'Cognition')
  assert.deepEqual(parsed[2].models[0].efforts, [
    {
      id: 'swe-2-1-high',
      label: 'High',
      fastId: 'swe-2-1-high-lightning',
      speeds: [{ value: 'ultrafast', label: 'Ultrafast', kind: 'variant', modelId: 'swe-2-1-high-lightning' }]
    }
  ])
  assert.equal(parsed[3].vendor, 'Other')
  assert.deepEqual(parsed[3].models[0].efforts, [
    { id: 'nemotron-3-5-lightning-none', label: 'None' },
    { id: 'nemotron-3-5-lightning-high', label: 'High' }
  ])
})

