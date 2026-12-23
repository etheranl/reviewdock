import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { discoverCatalog, parseDevinCliModelsList, parseDevinConfigOptions } from './catalog'
import { BOT_CHAT_TARGET_KEY, createDefaultConfig, formatStatusSummary, MAX_BOT_TARGETS, normalizeConfig, readConfigFile, writeConfig } from './config'
import type { CrCatalog, CrReviewLaunchResult, StandardAgentId } from './protocol'
import { finalizeRunLifecycle, getRunStatus, latestWorkspaceRun, mutateRunMeta, needsPostReviewFinalization, parseOrchestrationDispatchOut, reconcileRunStatus, workspacePointerRun, writeCoordinatorState } from './review-runner'
import * as main from './worker'
import { isCatalogDegraded, mergeHigherQualityCatalog } from './worker'

const manifestPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'orca-plugin.json')
const manifestVersion = String((JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { version?: string }).version || '').trim()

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
    assert.ok(manifestVersion.length > 0, 'orca-plugin.json must define a non-empty version')
    assert.equal(initial.pluginVersion, manifestVersion)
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

    // Review scope supports full-repo via both cr.setReviewPolicy and cr.setReviewScope with revision & lock guards
    const scopeViaPolicy = await worker.request('cr.setReviewPolicy', { reviewScope: 'full-repo', expectedRevision: finalRounds.revision })
    assert.equal(scopeViaPolicy.config.reviewPolicy.reviewScope, 'full-repo')
    assert.ok(scopeViaPolicy.revision > finalRounds.revision)
    assert.equal(JSON.parse(fs.readFileSync(tmpCfg, 'utf8')).reviewPolicy.reviewScope, 'full-repo')

    const scopeViaMethod = await worker.request('cr.setReviewScope', { reviewScope: 'branch', expectedRevision: scopeViaPolicy.revision })
    assert.equal(scopeViaMethod.config.reviewPolicy.reviewScope, 'branch')
    const scopeBackFull = await worker.request('cr.setReviewScope', { scope: 'full-repo', expectedRevision: scopeViaMethod.revision })
    assert.equal(scopeBackFull.config.reviewPolicy.reviewScope, 'full-repo')
    assert.ok(scopeBackFull.revision > scopeViaMethod.revision)
    assert.equal(fs.existsSync(tmpCfg + '.lock'), false, 'write lock must be released after saving reviewScope')
    await assert.rejects(
      worker.request('cr.setReviewScope', { reviewScope: 'full-repo', expectedRevision: scopeViaPolicy.revision }),
      /Config revision changed/
    )
    await assert.rejects(
      worker.request('cr.setReviewScope', { reviewScope: 'not-a-scope' as never, expectedRevision: scopeBackFull.revision }),
      /Invalid review scope/
    )
    const reloadedScope = await worker.request('cr.getState')
    assert.equal(reloadedScope.config.reviewPolicy.reviewScope, 'full-repo')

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

    // L7: By default (devinLaunchHook: false), ordinary non-review Devin sessions are NOT modified.
    assert.equal(persisted.devinLaunchHook, false)
    const ordinaryDevin = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: 'w1',
      workspaceKind: 'worktree',
      command: 'devin --permission-mode bypass',
      env: {}
    })
    assert.equal(ordinaryDevin.kind, 'continue')
    assert.deepEqual(ordinaryDevin.event.env, {})

    // ReviewDock-initiated Devin review ALWAYS receives DEVIN_MODEL even when devinLaunchHook is false.
    const reviewDevin = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: 'w1',
      workspaceKind: 'worktree',
      command: 'devin -- "[CR] proj — Read /tmp/spec-devin.md"',
      env: {}
    })
    assert.equal(reviewDevin.kind, 'continue')
    assert.equal(reviewDevin.event.env.DEVIN_MODEL, 'claude-opus-5-5-xhigh')
    assert.deepEqual(Object.keys(reviewDevin.event.env), ['DEVIN_MODEL'])

    // When user explicitly enables devinLaunchHook (deprecated; set via direct config write),
    // ordinary Devin launches also inject DEVIN_MODEL (and nothing else).
    const hookDisk = readConfigFile()
    writeConfig({ ...hookDisk.config, devinLaunchHook: true }, hookDisk.etag)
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

test('reads pluginVersion dynamically from orca-plugin.json and falls back safely when missing or invalid', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-version-test-'))
  const tmpCfg = path.join(tmpDir, 'cr-models.json')
  const prevCfg = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevSkip = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const prevManifest = process.env.CR_MODEL_SWITCHER_MANIFEST_PATH
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = tmpCfg
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  delete process.env.CR_MODEL_SWITCHER_MANIFEST_PATH

  try {
    assert.equal(main.readPluginVersion(), manifestVersion)
    assert.equal(main.readPluginVersion(''), '')
    assert.equal(main.readPluginVersion(path.join(tmpDir, 'missing.json')), '')

    const malformed = path.join(tmpDir, 'malformed.json')
    fs.writeFileSync(malformed, '{not-json')
    assert.equal(main.readPluginVersion(malformed), '')

    const emptyVer = path.join(tmpDir, 'empty-version.json')
    fs.writeFileSync(emptyVer, JSON.stringify({ version: '   ' }))
    assert.equal(main.readPluginVersion(emptyVer), '')

    const nonStringVer = path.join(tmpDir, 'non-string-version.json')
    fs.writeFileSync(nonStringVer, JSON.stringify({ version: 123 }))
    assert.equal(main.readPluginVersion(nonStringVer), '')

    const missingField = path.join(tmpDir, 'no-version.json')
    fs.writeFileSync(missingField, JSON.stringify({ name: 'ReviewDock' }))
    assert.equal(main.readPluginVersion(missingField), '')

    const customManifest = path.join(tmpDir, 'custom.json')
    fs.writeFileSync(customManifest, JSON.stringify({ version: '  9.8.7  ' }))
    assert.equal(main.readPluginVersion(customManifest), '9.8.7')

    process.env.CR_MODEL_SWITCHER_MANIFEST_PATH = path.join(tmpDir, 'missing.json')
    const missingWorker = await mountWorker(main, { host: mockHost() })
    const missingSnap = await missingWorker.request('cr.getState')
    assert.equal(missingSnap.pluginVersion, '')
    await missingWorker.deactivate()

    process.env.CR_MODEL_SWITCHER_MANIFEST_PATH = customManifest
    const customWorker = await mountWorker(main, { host: mockHost() })
    const customSnap = await customWorker.request('cr.getState')
    assert.equal(customSnap.pluginVersion, '9.8.7')
    await customWorker.deactivate()
  } finally {
    if (prevCfg === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
    else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevCfg
    if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
    if (prevManifest === undefined) delete process.env.CR_MODEL_SWITCHER_MANIFEST_PATH
    else process.env.CR_MODEL_SWITCHER_MANIFEST_PATH = prevManifest
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('focuses active terminal or switches workspace and returns native chat metadata for cr.focusRunSession', async () => {
  const baseRun = (overrides: Partial<CrReviewLaunchResult>): CrReviewLaunchResult => ({
    runId: 'run-focus-1',
    revision: 2,
    clientRequestId: 'req_focus_terminal_0001',
    round: 1,
    maxRounds: 3,
    project: 'demo',
    workspacePath: '/example/demo',
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'ws-review',
    hostId: 'local',
    kind: 'worktree',
    branch: 'feat/test',
    reportDir: '',
    focus: '',
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex', 'antigravity'],
    actual: ['codex', 'antigravity'],
    failed: [],
    reportsComplete: false,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', reportPath: 'codex-review.md', requested: { model: 'm' }, effective: { model: 'm' }, launchRef: 'term_rev_done' },
      { agent: 'antigravity', status: 'accepted', stage: 'promptDelivered', liveState: 'working', reportPath: 'antigravity-review.md', requested: { model: 'm' }, effective: { model: 'm' }, launchRef: 'term_rev_working' }
    ],
    ...overrides
  })

  // Priority unit checks: coordinator term -> working reviewer term -> active fixer term -> native chat
  const t1 = main.collectRunFocusTargets(baseRun({
    coordinator: { strategy: 'focused-terminal', reusedExisting: true, agent: 'codex', handle: 'term_coord_1', launchSurface: 'terminal', specPath: 'c.md' },
    fixHandoff: { mode: 'singleDirectFix', fixer: 'codex', reReviewers: [], phase: 'fixing', startedAt: Date.now(), launchRef: 'term_fixer_1', reportPath: 'f.md' }
  }))
  assert.deepEqual(t1.terminals.map(x => [x.terminalId, x.role]), [
    ['term_coord_1', 'coordinator'],
    ['term_rev_working', 'reviewer'],
    ['term_fixer_1', 'fixer'],
    ['term_rev_done', 'reviewer']
  ])

  const t2 = main.collectRunFocusTargets(baseRun({
    coordinator: { strategy: 'focused-chat', reusedExisting: true, agent: 'antigravity', handle: 'orca_session_id:chat-coord', launchSurface: 'chat', specPath: 'c.md' },
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'reportReady', reportPath: 'codex-review.md', requested: { model: 'm' }, effective: { model: 'm' } },
      { agent: 'antigravity', status: 'accepted', stage: 'reportReady', reportPath: 'antigravity-review.md', requested: { model: 'm' }, effective: { model: 'm' } }
    ],
    fixHandoff: {
      mode: 'multiAgentCrossReview',
      fixer: 'codex',
      reReviewers: ['antigravity'],
      phase: 'fixing',
      startedAt: Date.now(),
      reportPath: 'f.md',
      queue: [{ agent: 'codex', phase: 'fixing', reportPath: 'f.md', launchRef: 'term_fix_queue' }]
    }
  }))
  assert.deepEqual(t2.terminals.map(x => [x.terminalId, x.role]), [['term_fix_queue', 'fixer']])
  assert.deepEqual(t2.sessions.map(x => [x.handle, x.role]), [['orca_session_id:chat-coord', 'coordinator']])

  // End-to-end worker tests for terminal focus & native chat fallback
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-focus-test-')))
  const tmpCfg = path.join(tmpDir, 'cr-models.json')
  const tmpReports = path.join(tmpDir, 'reports')
  fs.mkdirSync(tmpReports, { mode: 0o700 })
  const reqDir = path.join(tmpReports, '.requests')
  const projDir = path.join(tmpReports, 'demo-proj')
  fs.mkdirSync(reqDir, { mode: 0o700 })
  fs.mkdirSync(projDir, { mode: 0o700 })

  const persistRun = (run: CrReviewLaunchResult) => {
    const runDir = path.join(projDir, run.runId)
    fs.mkdirSync(runDir, { mode: 0o700 })
    const launched = run.launched.map(item => {
      const fullReportPath = path.isAbsolute(item.reportPath) ? item.reportPath : path.join(runDir, item.reportPath)
      if (item.stage === 'reportReady') {
        fs.writeFileSync(fullReportPath, '# Review Report\n\nVerdict: PASS\n', { mode: 0o600 })
      }
      return { ...item, reportPath: fullReportPath }
    })
    const savedRun: CrReviewLaunchResult = { ...run, reportDir: runDir, launched }
    fs.writeFileSync(path.join(runDir, 'run-meta.json'), JSON.stringify(savedRun, null, 2), { mode: 0o600 })
    const reqHash = createHash('sha256').update(savedRun.clientRequestId).digest('hex') + '.json'
    fs.writeFileSync(path.join(reqDir, reqHash), JSON.stringify({ projectKey: 'demo-proj', runId: savedRun.runId, clientRequestId: savedRun.clientRequestId }), { mode: 0o600 })
    return savedRun
  }

  const fakeCli = path.join(tmpDir, 'fake-orca-show.sh')
  fs.writeFileSync(
    fakeCli,
    `#!/usr/bin/env python3\nimport json,sys\nargs=sys.argv[1:]\nif args[:2]==['agent','show']:\n  print(json.dumps({'ok':True,'result':{'orcaSessionId':'chat-native-123','kind':'chat','places':[{'title':'Feature Audit Thread','kind':'chat','state':'working'}]}}))\nelse:\n  print(json.dumps({'ok':False}))\n`,
    { mode: 0o755 }
  )

  const prevCfg = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevSkip = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const prevReports = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  const prevOrcaBin = process.env.CR_MODEL_SWITCHER_ORCA_BIN
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = tmpCfg
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = tmpReports
  process.env.CR_MODEL_SWITCHER_ORCA_BIN = fakeCli

  try {
    // Case 1: Coordinator terminal focus + workspace switch from ws-other -> ws-review
    persistRun(baseRun({
      runId: 'run-coord-term',
      clientRequestId: 'req_focus_coord_term_01',
      coordinator: { strategy: 'focused-terminal', reusedExisting: true, agent: 'codex', handle: 'term_coord_99', launchSurface: 'terminal', specPath: 'c.md' }
    }))
    // Case 2: Coordinator is chat, active working reviewer has terminal handle
    persistRun(baseRun({
      runId: 'run-rev-term',
      clientRequestId: 'req_focus_rev_term_02',
      coordinator: { strategy: 'focused-chat', reusedExisting: true, agent: 'codex', handle: 'orca_session_id:chat-coord-02', launchSurface: 'chat', specPath: 'c.md' }
    }))
    // Case 3: Pure Native Chat mode (no term_ handles)
    persistRun(baseRun({
      runId: 'run-native-chat',
      clientRequestId: 'req_focus_native_chat_03',
      round: 2,
      maxRounds: 4,
      summaryDocPath: path.join(projDir, 'run-native-chat', 'review-summary.md'),
      coordinator: { strategy: 'focused-chat', reusedExisting: true, agent: 'antigravity', handle: 'orca_session_id:chat-native-123', launchSurface: 'chat', specPath: 'c.md' },
      launched: [
        { agent: 'codex', status: 'accepted', stage: 'reportReady', reportPath: 'codex-review.md', requested: { model: 'm' }, effective: { model: 'm' } },
        { agent: 'antigravity', status: 'accepted', stage: 'promptDelivered', liveState: 'working', reportPath: 'antigravity-review.md', requested: { model: 'm' }, effective: { model: 'm' }, launchRef: 'orca_session_id:rev-chat-456' }
      ]
    }))

    const host = mockHost()
    host.respond('workspace.readContext', { workspaceId: 'ws-other', branch: 'main', displayName: 'other', terminals: [] })
    host.respond('workspace.open', { opened: true })
    host.respond('terminal.focus', { focused: true })
    host.respond('terminal.list', {
      terminals: [
        { id: 'term_coord_99', title: 'ReviewDock Coordinator' },
        { id: 'term_rev_working', title: 'Antigravity Audit' }
      ],
      truncated: false
    })

    const worker = await mountWorker(main, { host })

    const resCoord = await worker.request('cr.focusRunSession', { clientRequestId: 'req_focus_coord_term_01' })
    assert.equal(resCoord.ok, true)
    assert.equal(resCoord.focused, true)
    assert.equal(resCoord.surface, 'terminal')
    assert.equal(resCoord.workspaceSwitched, true)
    assert.equal(resCoord.terminalId, 'term_coord_99')
    assert.equal(resCoord.sessionTitle, 'ReviewDock Coordinator')
    assert.equal(resCoord.targetRole, 'coordinator')
    assert.equal(resCoord.round, 1)
    assert.equal(resCoord.maxRounds, 3)
    assert.equal(resCoord.completedCount, 1)
    assert.equal(resCoord.totalCount, 2)
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'ws-review' }])
    assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'term_coord_99' }])

    // Switch focused context to ws-review -> no workspace.open needed, focuses working reviewer terminal
    host.respond('workspace.readContext', { workspaceId: 'ws-review', branch: 'feat/test', displayName: 'demo', terminals: [] })
    const resRev = await worker.request('cr.focusRunSession', { clientRequestId: 'req_focus_rev_term_02' })
    assert.equal(resRev.ok, true)
    assert.equal(resRev.focused, true)
    assert.equal(resRev.surface, 'terminal')
    assert.equal(resRev.workspaceSwitched, false)
    assert.equal(resRev.terminalId, 'term_rev_working')
    assert.equal(resRev.sessionTitle, 'Antigravity Audit')
    assert.equal(resRev.targetRole, 'reviewer')
    assert.equal(resRev.targetAgent, 'antigravity')
    assert.equal(host.callsOf('workspace.open').length, 1)
    assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'term_coord_99' }, { terminalId: 'term_rev_working' }])

    // Pure Native Chat mode from different workspace -> switches workspace, does NOT call terminal.focus, returns live title & progress
    host.respond('workspace.readContext', { workspaceId: 'ws-other', branch: 'main', displayName: 'other', terminals: [] })
    const resChat = await worker.request('cr.focusRunSession', { clientRequestId: 'req_focus_native_chat_03' })
    assert.equal(resChat.ok, true)
    assert.equal(resChat.focused, false)
    assert.equal(resChat.surface, 'chat')
    assert.equal(resChat.workspaceSwitched, true)
    assert.equal(resChat.sessionHandle, 'orca_session_id:chat-native-123')
    assert.equal(resChat.sessionTitle, 'Feature Audit Thread')
    assert.equal(resChat.targetRole, 'coordinator')
    assert.equal(resChat.targetAgent, 'antigravity')
    assert.equal(resChat.round, 2)
    assert.equal(resChat.maxRounds, 4)
    assert.equal(resChat.completedCount, 1)
    assert.equal(resChat.totalCount, 2)
    assert.equal(resChat.hasReport, true)
    assert.equal(host.callsOf('workspace.open').length, 2)
    assert.equal(host.callsOf('terminal.focus').length, 2)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    if (prevCfg === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
    else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevCfg
    if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
    if (prevReports === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReports
    if (prevOrcaBin === undefined) delete process.env.CR_MODEL_SWITCHER_ORCA_BIN
    else process.env.CR_MODEL_SWITCHER_ORCA_BIN = prevOrcaBin
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('parses wrapped dispatch-codex.out, retries worker-release after dispatch_inactive, and keeps 1 coordinator/result session open', async () => {
  // 1. parseOrchestrationDispatchOut unit coverage (native + codex_cr_session.py top-level + nested startResponse + error string)
  const nativeOut = parseOrchestrationDispatchOut(JSON.stringify({
    ok: true,
    result: { dispatchId: 'ctx_native_1', runId: 'run_1', terminal: 'structworker_111', mode: 'structured' }
  }))
  assert.deepEqual(nativeOut, { ok: true, dispatchId: 'ctx_native_1', runId: 'run_1', handle: 'structworker_111', workerMode: 'structured' })

  const wrappedTopLevel = parseOrchestrationDispatchOut(JSON.stringify({
    ok: true,
    policyVersion: 2,
    dispatchId: 'ctx_33faf032be09',
    runId: 'run_2a3c620b387d',
    terminal: 'structworker_06e42f3e-81e2-4e34-a7ff-a40eb7023d9d',
    orcaSessionId: '6fe44f91-e624-4cb4-8fb5-33f8e88c442f'
  }, null, 2))
  assert.deepEqual(wrappedTopLevel, {
    ok: true,
    dispatchId: 'ctx_33faf032be09',
    runId: 'run_2a3c620b387d',
    handle: 'structworker_06e42f3e-81e2-4e34-a7ff-a40eb7023d9d',
    workerMode: 'structured'
  })

  const wrappedNested = parseOrchestrationDispatchOut(JSON.stringify({
    ok: true,
    startResponse: {
      ok: true,
      result: { dispatchId: 'ctx_nested_2', runId: 'run_nested_2', terminal: 'term_nested_2', mode: 'terminal' }
    }
  }))
  assert.deepEqual(wrappedNested, {
    ok: true,
    dispatchId: 'ctx_nested_2',
    runId: 'run_nested_2',
    handle: 'term_nested_2',
    workerMode: 'terminal'
  })

  const wrappedSessionOnly = parseOrchestrationDispatchOut(JSON.stringify({
    ok: true,
    dispatchId: 'ctx_sess_only',
    orcaSessionId: 'abc-123'
  }))
  assert.deepEqual(wrappedSessionOnly, {
    ok: true,
    dispatchId: 'ctx_sess_only',
    handle: 'orca_session_id:abc-123',
    workerMode: 'structured'
  })

  const wrappedErr = parseOrchestrationDispatchOut(JSON.stringify({
    ok: false,
    error: 'consumer_fenced: drop --from'
  }))
  assert.deepEqual(wrappedErr, { ok: false, error: 'consumer_fenced: drop --from' })

  // 2. End-to-end finalizeRunLifecycle:
  //    - reads wrapped dispatch-codex.out (top-level dispatchId/terminal)
  //    - retries dispatch_inactive (is ready; only a settled worker can release) instead of permanently marking failed
  //    - stops & releases stuck worker after settle grace period
  //    - keeps newly launched coordinator (reusedExisting: false) open to display results!
  //    - keeps sole single-agent direct session open!
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-close-policy-')))
  const tmpReports = path.join(tmpDir, 'reports')
  fs.mkdirSync(tmpReports, { mode: 0o700 })
  const reqDir = path.join(tmpReports, '.requests')
  const projDir = path.join(tmpReports, 'demo-proj')
  fs.mkdirSync(reqDir, { mode: 0o700 })
  fs.mkdirSync(projDir, { mode: 0o700 })

  const prevReports = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  const prevDevinDb = process.env.REVIEWDOCK_DEVIN_SESSIONS_DB
  const prevCodexHome = process.env.CODEX_HOME
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = tmpReports
  process.env.REVIEWDOCK_DEVIN_SESSIONS_DB = path.join(tmpDir, 'no-devin.db')
  process.env.CODEX_HOME = path.join(tmpDir, 'no-codex')

  try {
    const runDir = path.join(projDir, 'run-close-1')
    fs.mkdirSync(runDir, { mode: 0o700 })
    const codexReport = path.join(runDir, 'codex-review.md')
    const agyReport = path.join(runDir, 'antigravity-review.md')
    const devinReport = path.join(runDir, 'devin-review.md')
    fs.writeFileSync(codexReport, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
    fs.writeFileSync(agyReport, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
    fs.writeFileSync(devinReport, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')

    // Wrapper JSON format for Codex (top-level dispatchId & terminal, NO result wrapper)
    fs.writeFileSync(path.join(runDir, 'dispatch-codex.out'), JSON.stringify({
      ok: true,
      policyVersion: 2,
      dispatchId: 'ctx_codex_wrapped',
      runId: 'run_orch_wrapped',
      terminal: 'structworker_codex_wrapped',
      orcaSessionId: '6fe44f91-e624-4cb4-8fb5-33f8e88c442f'
    }, null, 2))
    fs.writeFileSync(path.join(runDir, 'dispatch-antigravity.out'), JSON.stringify({
      ok: true,
      result: { dispatchId: 'ctx_agy_ready_first', runId: 'run_orch_wrapped', terminal: 'structworker_agy_1', mode: 'structured' }
    }))
    fs.writeFileSync(path.join(runDir, 'dispatch-devin.out'), JSON.stringify({
      ok: true,
      result: { dispatchId: 'ctx_devin_stuck', runId: 'run_orch_wrapped', terminal: 'structworker_devin_1', mode: 'structured' }
    }))

    const clientId = 'req_close_policy_0001'
    const run: CrReviewLaunchResult = {
      runId: 'run-close-1',
      revision: 1,
      clientRequestId: clientId,
      round: 1,
      maxRounds: 3,
      project: 'demo',
      workspacePath: tmpDir,
      dispatchSettled: true,
      ownerPid: process.pid,
      workspaceId: 'ws-demo',
      hostId: 'local',
      kind: 'worktree',
      branch: 'main',
      reportDir: runDir,
      focus: '',
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      autoCloseCompletedSessions: true,
      dispatchMode: 'orchestrated',
      coordinator: {
        strategy: 'launched-session',
        reusedExisting: false,
        agent: 'codex',
        handle: 'term_coord_launched_keep',
        launchSurface: 'terminal',
        specPath: path.join(runDir, 'coordinator-spec.md')
      },
      selectionSource: 'configured',
      authorizedSubstitutes: [],
      expected: ['codex', 'antigravity', 'devin'],
      actual: ['codex', 'antigravity', 'devin'],
      failed: [],
      reportsComplete: true,
      launched: [
        { agent: 'codex', status: 'accepted', stage: 'reportReady', reportPath: codexReport, requested: { model: 'm' }, effective: { model: 'm' } },
        { agent: 'antigravity', status: 'accepted', stage: 'reportReady', reportPath: agyReport, requested: { model: 'm' }, effective: { model: 'm' } },
        { agent: 'devin', status: 'accepted', stage: 'reportReady', reportPath: devinReport, requested: { model: 'm' }, effective: { model: 'm' } }
      ]
    }
    fs.writeFileSync(path.join(runDir, 'run-meta.json'), JSON.stringify(run, null, 2), { mode: 0o600 })
    const reqHash = createHash('sha256').update(clientId).digest('hex') + '.json'
    fs.writeFileSync(path.join(reqDir, reqHash), JSON.stringify({ projectKey: 'demo-proj', runId: run.runId, clientRequestId: clientId }), { mode: 0o600 })

    // Verify reconcileRunStatus parses wrapped dispatch-codex.out immediately
    const reconciled = reconcileRunStatus(clientId)!
    assert.equal(reconciled.launched[0].dispatchId, 'ctx_codex_wrapped')
    assert.equal(reconciled.launched[0].launchRef, 'structworker_codex_wrapped')
    assert.equal(reconciled.launched[0].workerMode, 'structured')

    const calls: string[][] = []
    let agyReleaseAttempts = 0
    let devinStopped = false
    const mockExec = async (_bin: string, args: string[]) => {
      calls.push(args)
      const dispatch = args[args.indexOf('--dispatch') + 1]
      if (args[0] === 'orchestration' && args[1] === 'worker-stop') {
        if (dispatch === 'ctx_devin_stuck') devinStopped = true
        return { stdout: JSON.stringify({ ok: true, result: { stopped: true } }), stderr: '' }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-release') {
        if (dispatch === 'ctx_codex_wrapped') {
          return { stdout: JSON.stringify({ ok: true, result: { released: true } }), stderr: '' }
        }
        if (dispatch === 'ctx_agy_ready_first') {
          agyReleaseAttempts++
          if (agyReleaseAttempts === 1) {
            return {
              stdout: JSON.stringify({
                ok: false,
                error: {
                  code: 'dispatch_inactive',
                  message: 'Dispatch ctx_agy_ready_first is ready; only a settled worker can release. Use worker-stop to cancel an active worker.'
                }
              }),
              stderr: ''
            }
          }
          return { stdout: JSON.stringify({ ok: true, result: { released: true } }), stderr: '' }
        }
        if (dispatch === 'ctx_devin_stuck') {
          if (!devinStopped) {
            const err = Object.assign(new Error('worker-release failed'), {
              stderr: 'error: dispatch_inactive: Dispatch ctx_devin_stuck is ready; only a settled worker can release.'
            })
            throw err
          }
          return { stdout: JSON.stringify({ ok: true, result: { released: true } }), stderr: '' }
        }
      }
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }

    const t0 = 1_800_000_000_000
    // Tick 1: Codex closes immediately; Antigravity & Devin hit dispatch_inactive (ready) -> deferred, NOT marked failed!
    const afterT1 = (await finalizeRunLifecycle({ run: reconciled, uiLocale: 'zh', execute: mockExec, now: t0, settleGraceMs: 45_000, retryBackoffMs: 2_500 }))!
    assert.equal(afterT1.launched[0].sessionCloseStatus, 'closed', 'Wrapped Codex worker must be released on tick 1')
    assert.equal(afterT1.launched[1].sessionCloseStatus, undefined, 'Ready Antigravity worker must NOT be permanently marked failed')
    assert.equal(afterT1.launched[1].sessionClosedAt, undefined)
    assert.equal(afterT1.launched[1].sessionCloseDeferredAt, t0)
    assert.equal(afterT1.launched[1].sessionCloseAttempts, 1)
    assert.equal(afterT1.launched[2].sessionCloseStatus, undefined)
    assert.equal(afterT1.sessionsClosedCount, 1)
    assert.equal(needsPostReviewFinalization(afterT1), true, 'Pending deferred workers must keep finalization active')
    assert.equal(calls.filter(a => a[0] === 'terminal' && a[1] === 'close').length, 0)

    // Tick 2 (t0 + 4s, past backoff, within grace): Antigravity now settled -> closes cleanly! Devin still ready -> stays deferred (not yet stopped).
    const afterT2 = (await finalizeRunLifecycle({ run: afterT1, uiLocale: 'zh', execute: mockExec, now: t0 + 4_000, settleGraceMs: 45_000, retryBackoffMs: 2_500 }))!
    assert.equal(afterT2.launched[1].sessionCloseStatus, 'closed', 'Antigravity must close automatically once settled')
    assert.equal(afterT2.launched[1].sessionCloseError, undefined)
    assert.equal(afterT2.launched[1].sessionCloseDeferredAt, undefined)
    assert.equal(afterT2.launched[2].sessionCloseStatus, undefined)
    assert.equal(devinStopped, false, 'Must not force worker-stop before grace period expires')
    assert.equal(afterT2.sessionsClosedCount, 2)
    assert.equal(needsPostReviewFinalization(afterT2), true)

    // Tick 3 (t0 + 50s, past 45s grace period): Devin still stuck in ready -> worker-stop then worker-release -> closes cleanly!
    const afterT3 = (await finalizeRunLifecycle({ run: afterT2, uiLocale: 'zh', execute: mockExec, now: t0 + 50_000, settleGraceMs: 45_000, retryBackoffMs: 2_500 }))!
    assert.equal(devinStopped, true, 'Stuck worker past grace period must be stopped before release')
    assert.equal(afterT3.launched[2].sessionCloseStatus, 'closed')
    assert.equal(afterT3.sessionsClosedCount, 3)
    assert.equal(needsPostReviewFinalization(afterT3), false, 'All 3 sub-reviewers released -> finalization complete')
    assert.equal(calls.filter(a => a[0] === 'terminal' && a[1] === 'close').length, 0, 'Coordinator terminal must NEVER be closed')

    // 3. Single-agent direct mode without coordinator keeps its sole result conversation open
    const singleDir = path.join(projDir, 'run-single-direct')
    fs.mkdirSync(singleDir, { mode: 0o700 })
    const singleReport = path.join(singleDir, 'codex-review.md')
    fs.writeFileSync(singleReport, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
    const singleId = 'req_single_direct_keep_01'
    const singleRun: CrReviewLaunchResult = {
      ...run,
      runId: 'run-single-direct',
      clientRequestId: singleId,
      reportDir: singleDir,
      dispatchMode: 'direct',
      coordinator: undefined,
      expected: ['codex'],
      actual: ['codex'],
      launched: [
        { agent: 'codex', status: 'accepted', stage: 'reportReady', launchRef: 'term_single_keep', launchSurface: 'terminal', reportPath: singleReport, requested: { model: 'm' }, effective: { model: 'm' } }
      ]
    }
    fs.writeFileSync(path.join(singleDir, 'run-meta.json'), JSON.stringify(singleRun, null, 2), { mode: 0o600 })
    const singleHash = createHash('sha256').update(singleId).digest('hex') + '.json'
    fs.writeFileSync(path.join(reqDir, singleHash), JSON.stringify({ projectKey: 'demo-proj', runId: singleRun.runId, clientRequestId: singleId }), { mode: 0o600 })
    const singleCalls: string[][] = []
    const singleSettled = (await finalizeRunLifecycle({
      run: singleRun,
      uiLocale: 'zh',
      execute: async (_b, args) => { singleCalls.push(args); return { stdout: JSON.stringify({ ok: true }), stderr: '' } }
    }))!
    assert.equal(singleCalls.length, 0, 'Single-agent direct mode must keep its sole review conversation open')
    assert.equal(singleSettled.sessionsClosedCount, 0)
    assert.equal(singleSettled.launched[0].sessionCloseStatus, undefined)
    assert.ok(singleSettled.summaryDocPath && fs.existsSync(singleSettled.summaryDocPath))

    // 4. External Round 2 run (.external-state.json sidecar) preserves pending dispatch_inactive deferral and succeeds on retry
    const extDir = path.join(projDir, '20261202T163520Z-r2')
    fs.mkdirSync(extDir, { mode: 0o700 })
    const extAgyReport = path.join(extDir, 'antigravity-review.md')
    fs.writeFileSync(extAgyReport, '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nLGTM\n')
    fs.writeFileSync(path.join(extDir, 'dispatch-antigravity.out'), JSON.stringify({
      ok: true,
      result: { dispatchId: 'ctx_ext_r2_agy', runId: 'run_ext_r2', terminal: 'structworker_ext_agy', mode: 'structured' }
    }))
    const extRun: CrReviewLaunchResult = {
      ...run,
      runId: '20261202T163520Z-r2',
      clientRequestId: 'external-test-r2-retry-0001',
      round: 2,
      reportDir: extDir,
      expected: ['antigravity'],
      actual: ['antigravity'],
      launched: [
        { agent: 'antigravity', status: 'accepted', stage: 'reportReady', reportPath: extAgyReport, requested: {}, effective: {} }
      ]
    }
    let extAttempt = 0
    const extExec = async (_b: string, args: string[]) => {
      if (args[0] === 'orchestration' && args[1] === 'worker-release') {
        extAttempt++
        if (extAttempt === 1) {
          throw Object.assign(new Error('dispatch_inactive'), {
            stderr: 'error: dispatch_inactive: Dispatch ctx_ext_r2_agy is ready; only a settled worker can release.'
          })
        }
        return { stdout: JSON.stringify({ ok: true, result: { released: true } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    const extT1 = (await finalizeRunLifecycle({ run: extRun, uiLocale: 'zh', execute: extExec, now: t0, retryBackoffMs: 2_500 }))!
    assert.equal(extT1.launched[0].sessionCloseStatus, undefined, 'External R2 worker must stay pending on dispatch_inactive')
    assert.equal(extT1.launched[0].sessionCloseDeferredAt, t0)
    assert.equal(needsPostReviewFinalization(extT1), true)
    const sidecarT1 = JSON.parse(fs.readFileSync(path.join(extDir, '.external-state.json'), 'utf8'))
    assert.equal(sidecarT1.itemClosures?.antigravity?.sessionCloseStatus, undefined)
    assert.equal(sidecarT1.itemClosures?.antigravity?.sessionCloseDeferredAt, t0)

    const extT2 = (await finalizeRunLifecycle({ run: extRun, uiLocale: 'zh', execute: extExec, now: t0 + 4_000, retryBackoffMs: 2_500 }))!
    assert.equal(extT2.launched[0].sessionCloseStatus, 'closed', 'External R2 worker must close cleanly on retry after settlement')
    assert.equal(extT2.sessionsClosedCount, 1)
    assert.equal(needsPostReviewFinalization(extT2), false)
    const sidecarT2 = JSON.parse(fs.readFileSync(path.join(extDir, '.external-state.json'), 'utf8'))
    assert.equal(sidecarT2.itemClosures?.antigravity?.sessionCloseStatus, 'closed')
    assert.equal(sidecarT2.itemClosures?.antigravity?.sessionCloseError, undefined)
  } finally {
    if (prevReports === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReports
    if (prevDevinDb === undefined) delete process.env.REVIEWDOCK_DEVIN_SESSIONS_DB
    else process.env.REVIEWDOCK_DEVIN_SESSIONS_DB = prevDevinDb
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = prevCodexHome
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('normalizes structured-agent-session handles and resolves identity workspaceId via workspace.list in cr.focusRunSession', async () => {
  // 1. normalizeSessionHandle unit checks
  assert.equal(
    main.normalizeSessionHandle('orca_session_id:dcd53ea2-3da1-45f3-9829-755c4b438a48'),
    'orca_session_id:dcd53ea2-3da1-45f3-9829-755c4b438a48'
  )
  assert.equal(
    main.normalizeSessionHandle('  structured-agent-session-dcd53ea2-3da1-45f3-9829-755c4b438a48  '),
    'orca_session_id:dcd53ea2-3da1-45f3-9829-755c4b438a48'
  )
  assert.equal(
    main.normalizeSessionHandle('structured-agent-session-dcd53ea2-3da1-45f3-9829-755c4b438a48:pane-42'),
    'orca_session_id:dcd53ea2-3da1-45f3-9829-755c4b438a48'
  )
  assert.equal(main.normalizeSessionHandle('orca_session_id:'), null)
  assert.equal(main.normalizeSessionHandle('structured-agent-session-'), null)
  assert.equal(main.normalizeSessionHandle('structured-agent-session-:pane-42'), null)
  assert.equal(main.normalizeSessionHandle('structured-agent-session-dcd53ea2:'), null)
  assert.equal(main.normalizeSessionHandle('structured-agent-session-abc def'), null)
  assert.equal(main.normalizeSessionHandle('term_12345'), null)
  assert.equal(main.normalizeSessionHandle('structworker_12345'), null)
  assert.equal(main.normalizeSessionHandle(null), null)

  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-focus-edge-test-')))
  const repoPath = path.join(tmpDir, 'repo-demo')
  const otherRepoPath = path.join(tmpDir, 'repo-other')
  fs.mkdirSync(repoPath, { mode: 0o700 })
  fs.mkdirSync(otherRepoPath, { mode: 0o700 })

  const baseRun = (overrides: Partial<CrReviewLaunchResult>): CrReviewLaunchResult => ({
    runId: 'run-focus-edge-1',
    revision: 2,
    clientRequestId: 'req_focus_edge_0001',
    round: 1,
    maxRounds: 3,
    project: 'repo-demo',
    workspacePath: repoPath,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'identity:wt2:local:be931b24-1a44-4ce7-9a06-5e61b14cf571',
    hostId: 'local',
    kind: 'worktree',
    branch: 'feat/edge',
    reportDir: '',
    focus: '',
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['antigravity'],
    actual: ['antigravity'],
    failed: [],
    reportsComplete: false,
    launched: [
      {
        agent: 'antigravity',
        status: 'accepted',
        stage: 'promptDelivered',
        liveState: 'working',
        reportPath: 'antigravity-review.md',
        requested: { model: 'm' },
        effective: { model: 'm' }
      }
    ],
    ...overrides
  })

  // 2. collectRunFocusTargets normalizes structured-agent-session-* (with/without :paneId) and deduplicates
  const collected = main.collectRunFocusTargets(baseRun({
    coordinator: {
      strategy: 'launched-session',
      reusedExisting: false,
      agent: 'antigravity',
      handle: 'structured-agent-session-dcd53ea2-3da1-45f3-9829-755c4b438a48:pane-coord',
      launchSurface: 'chat',
      specPath: 'coordinator-spec.md'
    },
    launched: [
      {
        agent: 'antigravity',
        status: 'accepted',
        stage: 'promptDelivered',
        liveState: 'working',
        reportPath: 'antigravity-review.md',
        requested: { model: 'm' },
        effective: { model: 'm' },
        launchRef: 'orca_session_id:dcd53ea2-3da1-45f3-9829-755c4b438a48'
      },
      {
        agent: 'codex',
        status: 'accepted',
        stage: 'promptDelivered',
        liveState: 'working',
        reportPath: 'codex-review.md',
        requested: { model: 'm' },
        effective: { model: 'm' },
        launchRef: 'structured-agent-session-11111111-2222-3333-4444-555555555555'
      }
    ]
  }))
  assert.deepEqual(collected.terminals, [])
  assert.deepEqual(collected.sessions.map(x => [x.handle, x.role]), [
    ['orca_session_id:dcd53ea2-3da1-45f3-9829-755c4b438a48', 'coordinator'],
    ['orca_session_id:11111111-2222-3333-4444-555555555555', 'reviewer']
  ])

  const tmpCfg = path.join(tmpDir, 'cr-models.json')
  const tmpReports = path.join(tmpDir, 'reports')
  const reqDir = path.join(tmpReports, '.requests')
  const projDir = path.join(tmpReports, 'repo-demo')
  fs.mkdirSync(tmpReports, { mode: 0o700 })
  fs.mkdirSync(reqDir, { mode: 0o700 })
  fs.mkdirSync(projDir, { mode: 0o700 })

  const persistRun = (run: CrReviewLaunchResult) => {
    const runDir = path.join(projDir, run.runId)
    fs.mkdirSync(runDir, { mode: 0o700 })
    const launched = run.launched.map(item => ({
      ...item,
      reportPath: path.isAbsolute(item.reportPath) ? item.reportPath : path.join(runDir, item.reportPath)
    }))
    const savedRun: CrReviewLaunchResult = { ...run, reportDir: runDir, launched }
    fs.writeFileSync(path.join(runDir, 'run-meta.json'), JSON.stringify(savedRun, null, 2), { mode: 0o600 })
    const reqHash = createHash('sha256').update(savedRun.clientRequestId).digest('hex') + '.json'
    fs.writeFileSync(path.join(reqDir, reqHash), JSON.stringify({ projectKey: 'repo-demo', runId: savedRun.runId, clientRequestId: savedRun.clientRequestId }), { mode: 0o600 })
    return savedRun
  }

  const fakeCli = path.join(tmpDir, 'fake-orca-show-edge.sh')
  const cliLog = path.join(tmpDir, 'cli-calls.log')
  fs.writeFileSync(
    fakeCli,
    [
      '#!/usr/bin/env python3',
      'import json,sys',
      'args=sys.argv[1:]',
      `with open(${JSON.stringify(cliLog)}, "a") as fh: fh.write(json.dumps(args) + "\\n")`,
      'if args[:3]==["agent","show","orca_session_id:dcd53ea2-3da1-45f3-9829-755c4b438a48"]:',
      '  print(json.dumps({"ok":True,"result":{"orcaSessionId":"dcd53ea2-3da1-45f3-9829-755c4b438a48","kind":"chat","places":[{"title":"Launched Coordinator Chat","kind":"chat","state":"working"}]}}))',
      'elif args[:2]==["agent","list"]:',
      '  print(json.dumps({"ok":True,"result":{"agents":[{"orcaSessionId":"e1e2e3e4-3da1-45f3-9829-755c4b438a48","title":"Agent List Fallback Chat","kind":"chat","state":"working"}]}}))',
      'else:',
      '  print(json.dumps({"ok":False}))'
    ].join('\n') + '\n',
    { mode: 0o755 }
  )

  const prevCfg = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevSkip = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const prevReports = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  const prevOrcaBin = process.env.CR_MODEL_SWITCHER_ORCA_BIN
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = tmpCfg
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = tmpReports
  process.env.CR_MODEL_SWITCHER_ORCA_BIN = fakeCli

  try {
    // Run 1: bare structured-agent-session-<uuid> + identity:wt2 workspaceId
    persistRun(baseRun({
      runId: 'run-launched-session-bare',
      clientRequestId: 'req_focus_launched_bare_01',
      coordinator: {
        strategy: 'launched-session',
        reusedExisting: false,
        agent: 'antigravity',
        handle: 'structured-agent-session-dcd53ea2-3da1-45f3-9829-755c4b438a48',
        launchSurface: 'chat',
        specPath: 'coordinator-spec.md'
      }
    }))
    // Run 2: structured-agent-session-<uuid>:<paneId> falling back to agents.list title
    persistRun(baseRun({
      runId: 'run-launched-session-pane',
      clientRequestId: 'req_focus_launched_pane_02',
      coordinator: {
        strategy: 'launched-session',
        reusedExisting: false,
        agent: 'antigravity',
        handle: 'structured-agent-session-e1e2e3e4-3da1-45f3-9829-755c4b438a48:pane-99',
        launchSurface: 'chat',
        specPath: 'coordinator-spec.md'
      }
    }))
    // Run 3: structured-agent-session-<uuid>:<paneId> resolved via inspectAgentSession
    persistRun(baseRun({
      runId: 'run-launched-session-pane-show',
      clientRequestId: 'req_focus_launched_pane_03',
      coordinator: {
        strategy: 'launched-session',
        reusedExisting: false,
        agent: 'antigravity',
        handle: 'structured-agent-session-dcd53ea2-3da1-45f3-9829-755c4b438a48:ce721b51-pane',
        launchSurface: 'chat',
        specPath: 'coordinator-spec.md'
      }
    }))

    const hostWsId = `repo-1::${repoPath}`
    const otherWsId = `repo-other::${otherRepoPath}`
    const host = mockHost()
    host.respond('workspace.list', {
      workspaces: [
        { id: `ssh-box::${repoPath}`, kind: 'worktree', name: 'remote-demo', path: repoPath, branch: 'feat/edge', hostId: 'ssh:box' },
        { id: hostWsId, kind: 'worktree', name: 'repo-demo', path: repoPath, branch: 'feat/edge', hostId: 'local' },
        { id: otherWsId, kind: 'worktree', name: 'repo-other', path: otherRepoPath, branch: 'main', hostId: 'local' }
      ],
      truncated: false
    })
    host.respond('workspace.readContext', { workspaceId: hostWsId, branch: 'feat/edge', displayName: 'repo-demo', terminals: [] })
    host.respond('workspace.open', { opened: true })

    const worker = await mountWorker(main, { host })

    // Case A: Same workspace (identity:wt2 resolves to hostWsId matching currentCtx.workspaceId) -> NO workspace.open, title from inspectAgentSession
    const resSame = await worker.request('cr.focusRunSession', { clientRequestId: 'req_focus_launched_bare_01' })
    assert.equal(resSame.ok, true)
    assert.equal(resSame.focused, false)
    assert.equal(resSame.surface, 'chat')
    assert.equal(resSame.workspaceSwitched, false)
    assert.equal(resSame.workspaceId, hostWsId)
    assert.equal(resSame.sessionHandle, 'orca_session_id:dcd53ea2-3da1-45f3-9829-755c4b438a48')
    assert.equal(resSame.sessionTitle, 'Launched Coordinator Chat')
    assert.equal(resSame.targetRole, 'coordinator')
    assert.equal(resSame.targetAgent, 'antigravity')
    assert.deepEqual(host.callsOf('workspace.open'), [])

    // Case B: Different workspace + :paneId handle + agent list fallback -> workspace.open receives hostWsId (NOT identity:wt2:...)
    host.respond('workspace.readContext', { workspaceId: otherWsId, branch: 'main', displayName: 'repo-other', terminals: [] })
    const resCrossFallback = await worker.request('cr.focusRunSession', { clientRequestId: 'req_focus_launched_pane_02' })
    assert.equal(resCrossFallback.ok, true)
    assert.equal(resCrossFallback.focused, false)
    assert.equal(resCrossFallback.surface, 'chat')
    assert.equal(resCrossFallback.workspaceSwitched, true)
    assert.equal(resCrossFallback.workspaceId, hostWsId)
    assert.equal(resCrossFallback.sessionHandle, 'orca_session_id:e1e2e3e4-3da1-45f3-9829-755c4b438a48')
    assert.equal(resCrossFallback.sessionTitle, 'Agent List Fallback Chat')
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: hostWsId }])
    const loggedCalls = fs.readFileSync(cliLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[])
    assert.ok(
      loggedCalls.some(args => args[0] === 'agent' && args[1] === 'list' && args[2] === '--worktree' && args[3] === `id:${hostWsId}`),
      'fallback agent list must target the resolved host workspace selector'
    )

    // Case C: Different workspace + :paneId handle resolved via inspectAgentSession
    const resCrossShow = await worker.request('cr.focusRunSession', { clientRequestId: 'req_focus_launched_pane_03' })
    assert.equal(resCrossShow.ok, true)
    assert.equal(resCrossShow.surface, 'chat')
    assert.equal(resCrossShow.workspaceSwitched, true)
    assert.equal(resCrossShow.sessionHandle, 'orca_session_id:dcd53ea2-3da1-45f3-9829-755c4b438a48')
    assert.equal(resCrossShow.sessionTitle, 'Launched Coordinator Chat')
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: hostWsId }, { workspaceId: hostWsId }])

    // Case D: workspace.list returns no match for identity:wt2:... -> MUST NOT pass raw identity:... to workspace.open
    host.respond('workspace.list', { workspaces: [], truncated: false })
    const resUnresolved = await worker.request('cr.focusRunSession', { clientRequestId: 'req_focus_launched_bare_01' })
    assert.equal(resUnresolved.ok, true)
    assert.equal(resUnresolved.surface, 'chat')
    assert.equal(resUnresolved.workspaceSwitched, false)
    assert.equal(resUnresolved.sessionHandle, 'orca_session_id:dcd53ea2-3da1-45f3-9829-755c4b438a48')
    assert.equal(resUnresolved.sessionTitle, 'Launched Coordinator Chat')
    assert.equal(host.callsOf('workspace.open').length, 2)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    if (prevCfg === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
    else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevCfg
    if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
    if (prevReports === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReports
    if (prevOrcaBin === undefined) delete process.env.CR_MODEL_SWITCHER_ORCA_BIN
    else process.env.CR_MODEL_SWITCHER_ORCA_BIN = prevOrcaBin
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})


const ENV_KEYS = [
  'CR_MODEL_SWITCHER_CONFIG_PATH',
  'CR_MODEL_SWITCHER_CACHE_HOME',
  'CR_MODEL_SWITCHER_SKIP_DISCOVERY',
  'CR_MODEL_SWITCHER_SKIP_DEVIN_CLI',
  'CR_MODEL_SWITCHER_CATALOG_RECHECK_COOLDOWN_MS',
  'REVIEWDOCK_UI_LOCALE',
  'PATH'
] as const

async function withIsolatedEnv<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-devin-cat-fix-'))
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  try {
    return await fn(dir)
  } finally {
    try { main.deactivate() } catch { /* ignore */ }
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function sqlQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

const SAMPLE_OPUS_55_GROUP = {
  group: 'claude-opus-5-5',
  name: 'Claude Opus 5.5',
  options: [
    { value: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 Medium' },
    { value: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 Low' },
    { value: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 High' },
    { value: 'claude-opus-5-5-xhigh', name: 'Claude Opus 5.5 XHigh' },
    { value: 'claude-opus-5-5-max', name: 'Claude Opus 5.5 Max' },
    { value: 'claude-opus-5-5-low-fast', name: 'Claude Opus 5.5 Low Fast' },
    { value: 'claude-opus-5-5-medium-fast', name: 'Claude Opus 5.5 Medium Fast' },
    { value: 'claude-opus-5-5-high-fast', name: 'Claude Opus 5.5 High Fast' },
    { value: 'claude-opus-5-5-xhigh-fast', name: 'Claude Opus 5.5 XHigh Fast' },
    { value: 'claude-opus-5-5-max-fast', name: 'Claude Opus 5.5 Max Fast' }
  ]
}

const SAMPLE_DEVIN_INFO_JSON = JSON.stringify({
  configOptions: [
    {
      id: 'model',
      category: 'model',
      options: [
        {
          group: 'adaptive',
          name: 'Adaptive',
          options: [{ value: 'adaptive', name: 'Adaptive' }]
        },
        {
          group: 'swe-2-1',
          name: 'SWE-2.1',
          options: [
            { value: 'swe-2-1-medium', name: 'SWE-2.1 Medium' },
            { value: 'swe-2-1', name: 'SWE-2.1' },
            { value: 'swe-2-1-low', name: 'SWE-2.1 Low' },
            { value: 'swe-2-1-high', name: 'SWE-2.1 High' },
            { value: 'swe-2-1-xhigh', name: 'SWE-2.1 XHigh' },
            { value: 'swe-2-1-max', name: 'SWE-2.1 Max' },
            { value: 'swe-2-1-low-lightning', name: 'SWE-2.1 Ultrafast Low' },
            { value: 'swe-2-1-medium-lightning', name: 'SWE-2.1 Ultrafast Medium' },
            { value: 'swe-2-1-lightning', name: 'SWE-2.1 Ultrafast' },
            { value: 'swe-2-1-high-lightning', name: 'SWE-2.1 Ultrafast High' },
            { value: 'swe-2-1-xhigh-lightning', name: 'SWE-2.1 Ultrafast XHigh' },
            { value: 'swe-2-1-max-lightning', name: 'SWE-2.1 Ultrafast Max' }
          ]
        },
        SAMPLE_OPUS_55_GROUP,
        {
          group: 'gpt-6-2-astra',
          name: 'GPT-6.2 Astra',
          options: [
            { value: 'gpt-6-2-astra-medium', name: 'GPT-6.2 Astra Medium Thinking' },
            { value: 'gpt-6-2-astra-low', name: 'GPT-6.2 Astra Low Thinking' },
            { value: 'gpt-6-2-astra-high', name: 'GPT-6.2 Astra High Thinking' },
            { value: 'gpt-6-2-astra-xhigh', name: 'GPT-6.2 Astra XHigh Thinking' },
            { value: 'gpt-6-2-astra-max', name: 'GPT-6.2 Astra Max Thinking' },
            { value: 'gpt-6-2-astra-low-priority', name: 'GPT-6.2 Astra Low Thinking Fast' },
            { value: 'gpt-6-2-astra-medium-priority', name: 'GPT-6.2 Astra Medium Thinking Fast' },
            { value: 'gpt-6-2-astra-high-priority', name: 'GPT-6.2 Astra High Thinking Fast' },
            { value: 'gpt-6-2-astra-xhigh-priority', name: 'GPT-6.2 Astra XHigh Thinking Fast' },
            { value: 'gpt-6-2-astra-max-priority', name: 'GPT-6.2 Astra Max Thinking Fast' }
          ]
        },
        {
          group: 'fusion',
          name: 'Fusion',
          options: [
            {
              value: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-medium',
              name: 'Fusion (Claude Opus 5.5 Medium + SWE-2 Medium)'
            }
          ]
        }
      ]
    }
  ]
})

const REALISTIC_DEVIN_CLI_STDOUT = [
  'Available models (5 families)',
  '',
  'Adaptive (adaptive)',
  '  adaptive                                                                   Adaptive  [$0.5 / 1M Input · $0.1 / 1M Cached input · $2 / 1M Output]',
  '',
  'SWE-2.1 (swe-2.1)',
  '  aliases: swe',
  '  swe-2-1-medium                                                             SWE-2.1 Medium  [262K context, Free]',
  '  swe-2-1                                                                    SWE-2.1  [262K context, Free]',
  '  swe-2-1-low                                                                SWE-2.1 Low  [262K context, Free]',
  '  swe-2-1-high                                                               SWE-2.1 High  [262K context, Free]',
  '  swe-2-1-xhigh                                                              SWE-2.1 XHigh  [262K context, Free]',
  '  swe-2-1-max                                                                SWE-2.1 Max  [262K context, Free]',
  '  swe-2-1-low-lightning                                                      SWE-2.1 Ultrafast Low  [262K context, $5 / 1M Input · $25 / 1M Output]',
  '  swe-2-1-medium-lightning                                                   SWE-2.1 Ultrafast Medium  [262K context, $5 / 1M Input · $25 / 1M Output]',
  '  swe-2-1-lightning                                                          SWE-2.1 Ultrafast  [262K context, $5 / 1M Input · $25 / 1M Output]',
  '  swe-2-1-high-lightning                                                     SWE-2.1 Ultrafast High  [262K context, $5 / 1M Input · $25 / 1M Output]',
  '  swe-2-1-xhigh-lightning                                                    SWE-2.1 Ultrafast XHigh  [262K context, $5 / 1M Input · $25 / 1M Output]',
  '  swe-2-1-max-lightning                                                      SWE-2.1 Ultrafast Max  [262K context, $5 / 1M Input · $25 / 1M Output]',
  '',
  'Claude Opus 5.5 (claude-opus-5.5)',
  '  aliases: opus, claude-opus',
  '  claude-opus-5-5-medium                                                     Claude Opus 5.5 Medium  [1M context, $4 / 1M Input · $20 / 1M Output]',
  '  claude-opus-5-5-low                                                        Claude Opus 5.5 Low  [1M context, $4 / 1M Input · $20 / 1M Output]',
  '  claude-opus-5-5-high                                                       Claude Opus 5.5 High  [1M context, $4 / 1M Input · $20 / 1M Output]',
  '  claude-opus-5-5-xhigh                                                      Claude Opus 5.5 XHigh  [1M context, $4 / 1M Input · $20 / 1M Output]',
  '  claude-opus-5-5-max                                                        Claude Opus 5.5 Max  [1M context, $4 / 1M Input · $20 / 1M Output]',
  '  claude-opus-5-5-low-fast                                                   Claude Opus 5.5 Low Fast  [1M context, $8 / 1M Input · $40 / 1M Output]',
  '  claude-opus-5-5-medium-fast                                                Claude Opus 5.5 Medium Fast  [1M context, $8 / 1M Input · $40 / 1M Output]',
  '  claude-opus-5-5-high-fast                                                  Claude Opus 5.5 High Fast  [1M context, $8 / 1M Input · $40 / 1M Output]',
  '  claude-opus-5-5-xhigh-fast                                                 Claude Opus 5.5 XHigh Fast  [1M context, $8 / 1M Input · $40 / 1M Output]',
  '  claude-opus-5-5-max-fast                                                   Claude Opus 5.5 Max Fast  [1M context, $8 / 1M Input · $40 / 1M Output]',
  '  claude-opus-5-5-fusion-preview                                             Claude Opus 5.5 Fusion Preview  [1M context]',
  '',
  'GPT-6.2 Astra (gpt-6.2-astra)',
  '  gpt-6-2-astra-medium                                                       GPT-6.2 Astra Medium Thinking  [1.05M context, $8 / 1M Input · $40 / 1M Output]',
  '  gpt-6-2-astra-low                                                          GPT-6.2 Astra Low Thinking  [1.05M context, $8 / 1M Input · $40 / 1M Output]',
  '  gpt-6-2-astra-high                                                         GPT-6.2 Astra High Thinking  [1.05M context, $8 / 1M Input · $40 / 1M Output]',
  '  gpt-6-2-astra-xhigh                                                        GPT-6.2 Astra XHigh Thinking  [1.05M context, $8 / 1M Input · $40 / 1M Output]',
  '  gpt-6-2-astra-max                                                          GPT-6.2 Astra Max Thinking  [1.05M context, $8 / 1M Input · $40 / 1M Output]',
  '  gpt-6-2-astra-low-priority                                                 GPT-6.2 Astra Low Thinking Fast  [1.05M context, $16 / 1M Input · $80 / 1M Output]',
  '  gpt-6-2-astra-medium-priority                                              GPT-6.2 Astra Medium Thinking Fast  [1.05M context, $16 / 1M Input · $80 / 1M Output]',
  '  gpt-6-2-astra-high-priority                                                GPT-6.2 Astra High Thinking Fast  [1.05M context, $16 / 1M Input · $80 / 1M Output]',
  '  gpt-6-2-astra-xhigh-priority                                               GPT-6.2 Astra XHigh Thinking Fast  [1.05M context, $16 / 1M Input · $80 / 1M Output]',
  '  gpt-6-2-astra-max-priority                                                 GPT-6.2 Astra Max Thinking Fast  [1.05M context, $16 / 1M Input · $80 / 1M Output]',
  '',
  'Fusion (fusion)',
  '  fusion-claude-opus-5-5-medium-sidekick-swe-2-medium                        Fusion (Claude Opus 5.5 Medium + SWE-2 Medium)  [1M context, Sidekick: Free]',
  '',
  'Pass a family slug, alias, or model UID to `--model` (e.g. `--model opus`)',
  'or switch models in a session with `/model <name>`.'
].join('\n')

function createClosedWalDevinDb(cacheHome: string, filename = 'closed-wal.db', infoJson = SAMPLE_DEVIN_INFO_JSON): string {
  const dir = path.join(cacheHome, 'Devin', 'User', 'acp-messages')
  fs.mkdirSync(dir, { recursive: true })
  const dbPath = path.join(dir, filename)
  execFileSync(
    'sqlite3',
    [
      dbPath,
      [
        'PRAGMA journal_mode=WAL;',
        'CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);',
        `INSERT INTO meta(key, value) VALUES('info', ${sqlQuote(infoJson)});`,
        'PRAGMA wal_checkpoint(TRUNCATE);'
      ].join('\n')
    ],
    { encoding: 'utf8' }
  )
  // Cleanly closed WAL DB should have no -shm/-wal sidecars; remove if sqlite3 left an empty one.
  for (const suffix of ['-shm', '-wal']) {
    const sidecar = `${dbPath}${suffix}`
    if (fs.existsSync(sidecar)) fs.rmSync(sidecar, { force: true })
  }
  return dbPath
}

function createPartialOrcaCatalogDb(
  cacheHome: string,
  options?: { includeAllStandard?: boolean; includePartialDevin?: boolean }
): string {
  const orcaDir = path.join(cacheHome, 'orca')
  fs.mkdirSync(orcaDir, { recursive: true })
  const dbPath = path.join(orcaDir, 'agent-model-catalog.db')
  const rows: string[] = []
  if (options?.includeAllStandard) {
    const stdAgents: StandardAgentId[] = ['codex', 'claude', 'antigravity', 'pi', 'mimo-code', 'cursor', 'opencode']
    for (const agent of stdAgents) {
      rows.push(
        JSON.stringify({
          agent,
          discovered: {
            models: [{ id: `${agent}-live-model`, label: `${agent} Live`, efforts: [{ value: 'high' }] }]
          }
        })
      )
    }
  }
  if (options?.includePartialDevin !== false) {
    rows.push(
      JSON.stringify({
        agent: 'devin',
        discovered: {
          models: [
            { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5', efforts: [] }
          ]
        }
      })
    )
  }
  const inserts = rows
    .map((val, idx) => `INSERT INTO rows(seq, value) VALUES(${idx + 1}, ${sqlQuote(val)});`)
    .join('\n')
  execFileSync(
    'sqlite3',
    [dbPath, `CREATE TABLE rows(seq INTEGER, value TEXT);\n${inserts}`],
    { encoding: 'utf8' }
  )
  return dbPath
}

function assertOpus55Complete(catalog: CrCatalog): void {
  const claudeVendor = catalog.devinVendors.find((v) => v.vendor === 'Claude')
  assert.ok(claudeVendor, 'Claude vendor must be present')
  const opus = claudeVendor!.models.find((m) => m.family === 'Claude Opus 5.5')
  assert.ok(opus, 'Claude Opus 5.5 family must be present')
  assert.deepEqual(
    opus!.efforts.map((e) => e.label),
    ['Low', 'Medium', 'High', 'XHigh', 'Max'],
    'Claude Opus 5.5 must expose all 5 thinking effort levels in standard order'
  )
  assert.deepEqual(
    opus!.efforts.map((e) => e.id),
    [
      'claude-opus-5-5-low',
      'claude-opus-5-5-medium',
      'claude-opus-5-5-high',
      'claude-opus-5-5-xhigh',
      'claude-opus-5-5-max'
    ]
  )
  for (const effort of opus!.efforts) {
    assert.equal(effort.fastId, `${effort.id}-fast`, `${effort.id} must pair its -fast variant`)
    assert.equal(effort.speeds?.length, 1)
    assert.equal(effort.speeds?.[0]?.value, 'fast')
    assert.equal(effort.speeds?.[0]?.label, 'Fast')
    assert.equal(effort.speeds?.[0]?.modelId, `${effort.id}-fast`)
  }
}

// ── Test 1: Closed WAL database reproduction & immutable=1 read-only fallback ──
test('Devin catalog fix (1): reads closed WAL acp-messages DB without -shm/-wal and creates zero sidecar files', async () => withIsolatedEnv(async (dir) => {
  delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const cacheHome = path.join(dir, 'cache')
  const dbPath = createClosedWalDevinDb(cacheHome)
  const acpDir = path.dirname(dbPath)

  // Confirm SQLite header indicates WAL mode (bytes 18..19 === 0x02, 0x02) and no -shm/-wal exist
  const header = fs.readFileSync(dbPath).subarray(0, 24)
  assert.equal(header[18], 2, 'WAL write version byte must be 2')
  assert.equal(header[19], 2, 'WAL read version byte must be 2')
  assert.equal(fs.existsSync(`${dbPath}-shm`), false, 'closed WAL DB must have no -shm file before read')
  assert.equal(fs.existsSync(`${dbPath}-wal`), false, 'closed WAL DB must have no -wal file before read')

  // Reproduce root cause: plain ?mode=ro fails on a closed WAL DB without -shm (SQLITE_CANTOPEN 14)
  const normalized = process.platform === 'win32'
    ? '/' + dbPath.replace(/\\/g, '/').replace(/^\/+/, '')
    : dbPath
  let plainRoFailed = false
  try {
    execFileSync('sqlite3', ['-cmd', '.timeout 1000', `file:${normalized}?mode=ro`, "SELECT value FROM meta WHERE key = 'info';"], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch {
    plainRoFailed = true
  }
  assert.equal(plainRoFailed, true, 'plain ?mode=ro should fail on closed WAL DB without -shm')

  // Also place a standard Orca DB alongside to confirm normal DB reads stay healthy
  createPartialOrcaCatalogDb(cacheHome, { includeAllStandard: true, includePartialDevin: true })

  let cliCalled = false
  const catalog = discoverCatalog(false, cacheHome, 2500, {
    devinCliRunner: () => {
      cliCalled = true
      return REALISTIC_DEVIN_CLI_STDOUT
    }
  })

  assert.equal(catalog.devinSource, 'devin-cache', 'closed WAL DB must resolve via devin-cache immutable fallback')
  assert.equal(cliCalled, false, 'devinCliRunner must not be invoked when devin-cache succeeds')
  assert.equal(catalog.sources.codex, 'orca-cache', 'normal Orca SQLite DB reads must stay unaffected')
  assertOpus55Complete(catalog)

  // Verify zero -shm/-wal files were created inside acp-messages
  const entriesAfter = fs.readdirSync(acpDir)
  assert.deepEqual(
    entriesAfter.filter((name) => name.endsWith('-shm') || name.endsWith('-wal')),
    [],
    'reading closed WAL DB via immutable=1 must not create any -shm or -wal files'
  )
}))

// ── Test 2: Active uncheckpointed WAL database keeps ?mode=ro primary path ──
test('Devin catalog fix (2): reads uncheckpointed active WAL DB via ?mode=ro before immutable=1', async () => withIsolatedEnv(async (dir) => {
  delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const cacheHome = path.join(dir, 'cache-active-wal')
  const acpDir = path.join(cacheHome, 'Devin', 'User', 'acp-messages')
  fs.mkdirSync(acpDir, { recursive: true })
  const dbPath = path.join(acpDir, 'active-wal.db')

  // Spawn an interactive sqlite3 writer that enables WAL with autocheckpoint disabled
  // and keeps the connection open so `meta` exists ONLY in the -wal file.
  const writer = spawn('sqlite3', [dbPath], { stdio: ['pipe', 'pipe', 'pipe'] })
  try {
    let stdoutBuf = ''
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for active WAL sqlite3 setup')), 5000)
      writer.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8')
        if (stdoutBuf.includes('WAL_READY')) {
          clearTimeout(timer)
          resolve()
        }
      })
      writer.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      writer.on('exit', (code) => {
        if (!stdoutBuf.includes('WAL_READY')) {
          clearTimeout(timer)
          reject(new Error(`sqlite3 writer exited early with code ${code}`))
        }
      })
    })

    writer.stdin.write(
      [
        'PRAGMA journal_mode=WAL;',
        'PRAGMA wal_autocheckpoint=0;',
        'CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);',
        `INSERT INTO meta(key, value) VALUES('info', ${sqlQuote(SAMPLE_DEVIN_INFO_JSON)});`,
        "SELECT 'WAL_READY';",
        ''
      ].join('\n')
    )
    await ready

    assert.equal(fs.existsSync(`${dbPath}-wal`), true, 'active WAL DB must have a -wal file')
    assert.ok(fs.statSync(`${dbPath}-wal`).size > 0, 'uncheckpointed data must live in -wal')
    assert.equal(fs.existsSync(`${dbPath}-shm`), true, 'active WAL DB must have a -shm file')

    // Prove immutable=1 alone CANNOT see the uncheckpointed meta table
    const normalized = process.platform === 'win32'
      ? '/' + dbPath.replace(/\\/g, '/').replace(/^\/+/, '')
      : dbPath
    let immutableFailed = false
    try {
      const immOut = execFileSync(
        'sqlite3',
        ['-cmd', '.timeout 1000', `file:${normalized}?mode=ro&immutable=1`, "SELECT value FROM meta WHERE key = 'info';"],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      )
      if (!immOut.trim()) immutableFailed = true
    } catch {
      immutableFailed = true
    }
    assert.equal(immutableFailed, true, 'immutable=1 must fail to read uncheckpointed WAL table, proving ?mode=ro ran first')

    const catalog = discoverCatalog(false, cacheHome, 2500)
    assert.equal(catalog.devinSource, 'devin-cache', 'active uncheckpointed WAL DB must succeed via ?mode=ro')
    assertOpus55Complete(catalog)
  } finally {
    try {
      writer.stdin.write('.quit\n')
      writer.stdin.end()
    } catch { /* ignore */ }
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try { writer.kill('SIGKILL') } catch { /* ignore */ }
        resolve()
      }, 1500)
      writer.once('close', () => {
        clearTimeout(killTimer)
        resolve()
      })
    })
  }
}))

// ── Test 3: parseDevinCliModelsList parity + devin-cli priority, fallback & test isolation ──
test('Devin catalog fix (3): parseDevinCliModelsList matches parseDevinConfigOptions and enforces 4-tier Devin fallback with strict test isolation', async () => withIsolatedEnv(async (dir) => {
  delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  delete process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI

  // 3a. Pure parser parity against parseDevinConfigOptions (including ANSI codes, aliases, pricing brackets, Fusion filtering, footer text)
  const expectedFromDesktop = parseDevinConfigOptions(
    (JSON.parse(SAMPLE_DEVIN_INFO_JSON) as { configOptions: Array<{ options: unknown }> }).configOptions[0].options
  )
  const ansiWrapped = `\x1b[1m${REALISTIC_DEVIN_CLI_STDOUT}\x1b[0m`
  const parsedFromCli = parseDevinCliModelsList(ansiWrapped)
  assert.deepEqual(
    parsedFromCli,
    expectedFromDesktop,
    'parseDevinCliModelsList must produce identical vendor/family/effort/speed structure to parseDevinConfigOptions'
  )
  // Double-check vendor ordering & Fusion filtering
  assert.deepEqual(
    parsedFromCli.map((v) => v.vendor),
    ['Claude', 'OpenAI', 'Cognition'],
    'vendors must follow VENDOR_ORDER'
  )
  const allCliIds = parsedFromCli.flatMap((v) => v.models.flatMap((m) => m.efforts.flatMap((e) => [e.id, e.fastId ?? ''])))
  assert.equal(allCliIds.some((id) => /fusion/i.test(id)), false, 'both Fusion family and in-family Fusion entries must be filtered out')

  // Verify speed pairing for -fast, -priority, and -lightning
  const gptAstra = parsedFromCli.find((v) => v.vendor === 'OpenAI')?.models.find((m) => m.family === 'GPT-6.2 Astra')
  assert.ok(gptAstra)
  assert.deepEqual(gptAstra!.efforts.map((e) => e.label), ['Low', 'Medium', 'High', 'XHigh', 'Max'])
  assert.equal(gptAstra!.efforts[0]?.fastId, 'gpt-6-2-astra-low-priority')
  assert.equal(gptAstra!.efforts[0]?.speeds?.[0]?.value, 'fast')

  const swe21 = parsedFromCli.find((v) => v.vendor === 'Cognition')?.models.find((m) => m.family === 'SWE-2.1')
  assert.ok(swe21)
  assert.deepEqual(swe21!.efforts.map((e) => e.label), ['Default', 'Low', 'Medium', 'High', 'XHigh', 'Max'])
  assert.equal(swe21!.efforts[0]?.id, 'swe-2-1')
  assert.equal(swe21!.efforts[0]?.fastId, 'swe-2-1-lightning')
  assert.equal(swe21!.efforts[0]?.speeds?.[0]?.value, 'ultrafast')

  // Empty / garbage / fusion-only outputs return []
  assert.deepEqual(parseDevinCliModelsList(''), [])
  assert.deepEqual(parseDevinCliModelsList('Available models (1 families)\n\nFusion (fusion)\n  fusion-x  Fusion X  [1M]\n'), [])

  // 3b. Without Desktop cache, discoverCatalog prefers devin-cli over partial orca-cache
  const cacheHome = path.join(dir, 'cache-priority')
  createPartialOrcaCatalogDb(cacheHome, { includeAllStandard: true, includePartialDevin: true })

  let runnerCalls = 0
  let seenTimeout = 0
  const cliCat = discoverCatalog(false, cacheHome, 1200, {
    devinCliRunner: (timeoutMs) => {
      runnerCalls++
      seenTimeout = timeoutMs
      return REALISTIC_DEVIN_CLI_STDOUT
    }
  })
  assert.equal(cliCat.devinSource, 'devin-cli', 'devin-cli must outrank partial orca-cache when desktop cache is absent')
  assert.equal(runnerCalls, 1)
  assert.ok(seenTimeout >= 1500 && seenTimeout <= 3000, `CLI timeout budget must be bounded in [1500, 3000], got ${seenTimeout}`)
  assertOpus55Complete(cliCat)

  // 3c. Strict test isolation: custom cacheHome without devinCliRunner must NOT call host devin binary
  const isolatedOrcaCat = discoverCatalog(false, cacheHome, 1200)
  assert.equal(isolatedOrcaCat.devinSource, 'orca-cache', 'custom cacheHome must not invoke host devin CLI implicitly')

  // 3d. CR_MODEL_SWITCHER_SKIP_DEVIN_CLI=1 disables devin-cli even when runner is passed
  process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI = '1'
  let skippedRunnerCalled = false
  const skippedCat = discoverCatalog(false, cacheHome, 1200, {
    devinCliRunner: () => {
      skippedRunnerCalled = true
      return REALISTIC_DEVIN_CLI_STDOUT
    }
  })
  assert.equal(skippedRunnerCalled, false)
  assert.equal(skippedCat.devinSource, 'orca-cache')
  delete process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI

  // 3e. budgetMs <= 0 skips devin-cli runner
  let zeroBudgetRunnerCalled = false
  const zeroBudgetCat = discoverCatalog(false, cacheHome, 0, {
    devinCliRunner: () => {
      zeroBudgetRunnerCalled = true
      return REALISTIC_DEVIN_CLI_STDOUT
    }
  })
  assert.equal(zeroBudgetRunnerCalled, false)
  assert.equal(zeroBudgetCat.devinSource, 'builtin')

  // 3f. devin-cli failure / empty output smoothly degrades to orca-cache -> builtin
  const failingRunnerCat = discoverCatalog(false, cacheHome, 1200, {
    devinCliRunner: () => { throw new Error('simulated cli failure') }
  })
  assert.equal(failingRunnerCat.devinSource, 'orca-cache', 'throwing CLI runner must degrade cleanly to orca-cache')

  const emptyCache = path.join(dir, 'empty-cache')
  fs.mkdirSync(emptyCache, { recursive: true })
  const builtinFallbackCat = discoverCatalog(false, emptyCache, 1200, {
    devinCliRunner: () => ''
  })
  assert.equal(builtinFallbackCat.devinSource, 'builtin', 'empty CLI output without orca-cache must degrade cleanly to builtin')

  // 3g. ENOENT PATH caching when host devin binary is absent
  const emptyBinDir = path.join(dir, 'no-devin-bin')
  fs.mkdirSync(emptyBinDir, { recursive: true })
  process.env.PATH = emptyBinDir
  const missingCliCat1 = discoverCatalog(false, emptyCache, 1200, { allowHostDevinCli: true })
  const missingCliCat2 = discoverCatalog(false, emptyCache, 1200, { allowHostDevinCli: true })
  assert.equal(missingCliCat1.devinSource, 'builtin')
  assert.equal(missingCliCat2.devinSource, 'builtin')

  // 3h. Once Desktop cache is present, devin-cache wins and devinCliRunner is NEVER invoked
  process.env.PATH = process.env.PATH ? `${emptyBinDir}:/usr/bin:/bin` : '/usr/bin:/bin'
  createClosedWalDevinDb(cacheHome)
  let runnerCallsWithDesktop = 0
  const desktopWinsCat = discoverCatalog(false, cacheHome, 1200, {
    devinCliRunner: () => {
      runnerCallsWithDesktop++
      return REALISTIC_DEVIN_CLI_STDOUT
    }
  })
  assert.equal(desktopWinsCat.devinSource, 'devin-cache')
  assert.equal(runnerCallsWithDesktop, 0, 'devinCliRunner must never run when devin-cache already succeeded')
}))

// ── Test 4: Throttled degraded catalog auto-recheck in worker.ts ──
test('Devin catalog fix (4): worker throttles degraded auto-recheck, auto-recovers after cooldown, skips recheck when optimal, and honors immediate manual refresh', async () => withIsolatedEnv(async (dir) => {
  // 4a. Pure helper semantics: isCatalogDegraded & mergeHigherQualityCatalog
  const baseBuiltin = discoverCatalog(true)
  assert.equal(isCatalogDegraded(baseBuiltin), true)

  const allOrcaWithDevinCli: CrCatalog = {
    ...baseBuiltin,
    devinSource: 'devin-cli',
    sources: {
      codex: 'orca-cache',
      claude: 'orca-cache',
      antigravity: 'orca-cache',
      pi: 'orca-cache',
      'mimo-code': 'orca-cache',
      cursor: 'orca-cache',
      opencode: 'orca-cache'
    }
  }
  assert.equal(isCatalogDegraded(allOrcaWithDevinCli), false, 'devin-cli + all orca-cache standard agents is not degraded')

  const degradedDevinOnly: CrCatalog = { ...allOrcaWithDevinCli, devinSource: 'orca-cache' }
  assert.equal(isCatalogDegraded(degradedDevinOnly), true, 'orca-cache Devin is considered degraded')

  const upgraded = mergeHigherQualityCatalog(degradedDevinOnly, {
    ...baseBuiltin,
    devinSource: 'devin-cache',
    updatedAt: degradedDevinOnly.updatedAt + 100
  })
  assert.equal(upgraded.upgraded, true)
  assert.equal(upgraded.catalog.devinSource, 'devin-cache')
  assert.equal(upgraded.catalog.sources.codex, 'orca-cache', 'higher-quality existing standard agents must never downgrade')

  const noDowngrade = mergeHigherQualityCatalog(upgraded.catalog, baseBuiltin)
  assert.equal(noDowngrade.upgraded, false, 'lower-quality candidate must not downgrade cachedCatalog')
  assert.equal(noDowngrade.catalog, upgraded.catalog)

  // 4b. End-to-end worker mount: degraded at startup -> throttled during cooldown -> auto-recovers after cooldown -> zero re-scan once optimal
  const cacheHome = path.join(dir, 'worker-cache')
  createPartialOrcaCatalogDb(cacheHome, { includeAllStandard: true, includePartialDevin: true })
  // Pre-build the closed WAL DB in a staging location so activating it inside the cooldown window
  // is an instantaneous renameSync rather than spawning sqlite3 while the cooldown clock ticks.
  const stagedHome = path.join(dir, 'staged-wal')
  const stagedWalDb = createClosedWalDevinDb(stagedHome, 'closed-wal.db')

  delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI = '1'
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(dir, 'cr-models.json')
  process.env.CR_MODEL_SWITCHER_CACHE_HOME = cacheHome
  process.env.CR_MODEL_SWITCHER_CATALOG_RECHECK_COOLDOWN_MS = '350'
  process.env.REVIEWDOCK_UI_LOCALE = 'en'

  const host = mockHost()
  const worker = await mountWorker(main, { host })

  const snap0 = await worker.request('cr.getState')
  assert.equal(snap0.catalog.devinSource, 'orca-cache', 'startup should start degraded at orca-cache when desktop DB is missing')
  assert.equal(snap0.catalog.sources.codex, 'orca-cache')

  // Immediately move closed-WAL Devin Desktop cache into place while STILL inside cooldown window
  const acpDir = path.join(cacheHome, 'Devin', 'User', 'acp-messages')
  fs.mkdirSync(acpDir, { recursive: true })
  const walDbPath = path.join(acpDir, 'closed-wal.db')
  fs.renameSync(stagedWalDb, walDbPath)
  const snapDuringCooldown = await worker.request('cr.getState')
  assert.equal(
    snapDuringCooldown.catalog.devinSource,
    'orca-cache',
    'must not rescan disk before cooldown interval elapses'
  )
  assert.equal(snapDuringCooldown.revision, snap0.revision)

  // Wait past cooldown -> next cr.getState must auto-recheck and upgrade to devin-cache
  await new Promise((resolve) => setTimeout(resolve, 420))
  const snapRecovered = await worker.request('cr.getState')
  assert.equal(
    snapRecovered.catalog.devinSource,
    'devin-cache',
    'cr.getState after cooldown must auto-recover degraded Devin catalog to devin-cache'
  )
  assert.ok(snapRecovered.revision > snapDuringCooldown.revision, 'upgraded catalog must bump snapshot revision')
  assertOpus55Complete(snapRecovered.catalog)

  // Once optimal (devin-cache + all standard agents orca-cache), removing DB & waiting past cooldown must NOT re-scan
  fs.rmSync(walDbPath, { force: true })
  await new Promise((resolve) => setTimeout(resolve, 420))
  const snapSteady = await worker.request('cr.getState')
  assert.equal(snapSteady.catalog.devinSource, 'devin-cache')
  assert.equal(snapSteady.catalog.updatedAt, snapRecovered.catalog.updatedAt, 'optimal catalog must reuse cache with zero rescan overhead')

  // 4c. Manual cr.refreshCatalog & reviewdock.refreshCatalog ALWAYS bypass cooldown immediately
  main.deactivate()
  const cacheHome2 = path.join(dir, 'worker-cache-manual')
  fs.mkdirSync(cacheHome2, { recursive: true })
  process.env.CR_MODEL_SWITCHER_CACHE_HOME = cacheHome2
  process.env.CR_MODEL_SWITCHER_CATALOG_RECHECK_COOLDOWN_MS = '60000'

  const host2 = mockHost()
  const worker2 = await mountWorker(main, { host: host2 })
  const initialBuiltin = await worker2.request('cr.getState')
  assert.equal(initialBuiltin.catalog.devinSource, 'builtin')

  // Populate closed WAL DB right away and verify cr.refreshCatalog ignores the 60s cooldown
  createClosedWalDevinDb(cacheHome2)
  const stillThrottled = await worker2.request('cr.getState')
  assert.equal(stillThrottled.catalog.devinSource, 'builtin', 'getState remains throttled inside 60s cooldown')

  const manuallyRefreshed = await worker2.request('cr.refreshCatalog')
  assert.equal(manuallyRefreshed.catalog.devinSource, 'devin-cache', 'cr.refreshCatalog must ignore cooldown and refresh immediately')
  assertOpus55Complete(manuallyRefreshed.catalog)

  // Also verify reviewdock.refreshCatalog command bypasses cooldown
  const cmdResult = await worker2.command('reviewdock.refreshCatalog')
  assert.equal(typeof cmdResult, 'string')
  assert.ok((cmdResult as string).includes('4 Devin families'), `unexpected command output: ${cmdResult}`)
}))

test('reviewMode persistence, 3-tier workspaceProfiles inheritance, Save/Reset Global Default, validation, and cr.openFindingFile line:0 handling', async () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.cr-fixture-'))
  const cfgPath = path.join(dir, 'cr-models.json')
  const prevCfg = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevSkip = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const prevOrcaBin = process.env.CR_MODEL_SWITCHER_ORCA_BIN
  const prevLocale = process.env.REVIEWDOCK_UI_LOCALE
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = cfgPath
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  process.env.REVIEWDOCK_UI_LOCALE = 'en'

  try {
    // 1. Normalization & backward compatibility when reviewMode is omitted or unknown
    const legacy = createDefaultConfig()
    const legacyRaw = JSON.parse(JSON.stringify(legacy)) as Record<string, unknown>
    delete legacyRaw.reviewMode
    assert.equal(normalizeConfig(legacyRaw).reviewMode, 'code', 'omitted reviewMode must default to code')
    assert.equal(normalizeConfig({ ...legacyRaw, reviewMode: 'architecture' }).reviewMode, 'architecture')
    assert.equal(normalizeConfig({ ...legacyRaw, reviewMode: 'future-mode' }).reviewMode, 'code', 'unknown string reviewMode normalizes safely to code')

    // Non-string reviewMode fails closed without corrupting config
    fs.writeFileSync(cfgPath, JSON.stringify({ ...legacyRaw, reviewMode: 123 }, null, 2))
    assert.throws(() => readConfigFile(cfgPath), /Invalid reviewMode/i)

    // Unknown string on disk reads cleanly and normalizes to 'code'
    fs.writeFileSync(cfgPath, JSON.stringify({ ...legacyRaw, reviewMode: 'experimental-future' }, null, 2))
    const parsedUnknown = readConfigFile(cfgPath)
    assert.equal(parsedUnknown.config.reviewMode, 'code')
    // Restore clean default file
    fs.rmSync(cfgPath, { force: true })

    // Create a git repo with two worktrees (wsA, wsB) sharing repoKey + unrelated repo (wsC)
    const repoMain = path.join(dir, 'repo-alpha-main')
    const repoSibling = path.join(dir, 'repo-alpha-wt2')
    const repoOther = path.join(dir, 'repo-beta')
    fs.mkdirSync(repoMain, { recursive: true })
    fs.mkdirSync(repoOther, { recursive: true })
    const runGit = (cwd: string, ...args: string[]) => execFileSync(
      'git',
      ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }, stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim()
    runGit(repoMain, 'init', '-b', 'main')
    fs.mkdirSync(path.join(repoMain, 'docs'), { recursive: true })
    fs.writeFileSync(path.join(repoMain, 'docs', 'rfc.md'), '# RFC\n\nArchitecture design\n')
    fs.mkdirSync(path.join(repoMain, 'src', 'runner'), { recursive: true })
    fs.writeFileSync(path.join(repoMain, 'src', 'runner', 'index.ts'), 'export const ok = true\n')
    runGit(repoMain, 'add', '.')
    runGit(repoMain, 'commit', '-m', 'init alpha')
    runGit(repoMain, 'worktree', 'add', '-b', 'feat/arch', repoSibling)

    runGit(repoOther, 'init', '-b', 'main')
    fs.writeFileSync(path.join(repoOther, 'app.ts'), 'export const beta = 1\n')
    runGit(repoOther, 'add', '.')
    runGit(repoOther, 'commit', '-m', 'init beta')

    // Fake orca CLI recording invocations and answering `file open` / `agent` / `terminal` / `worktree`
    const cliLog = path.join(dir, 'orca-cli.log')
    const fakeOrca = path.join(dir, 'orca')
    const realMain = fs.realpathSync(repoMain)
    fs.writeFileSync(
      fakeOrca,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify(args) + '\\n');
if (args[0] === 'terminal' && args[1] === 'list') {
  process.stdout.write(JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }));
} else if (args[0] === 'agent' && args[1] === 'list') {
  process.stdout.write(JSON.stringify({ ok: true, result: { agents: [] } }));
} else if (args[0] === 'worktree' && args[1] === 'show') {
  process.stdout.write(JSON.stringify({ ok: true, result: { worktree: { id: 'repoA::wsA', hostId: 'local', path: ${JSON.stringify(realMain)} } } }));
} else if (args[0] === 'worktree' && args[1] === 'ps') {
  process.stdout.write(JSON.stringify({ ok: true, result: { truncated: false, worktrees: [{ worktreeId: 'repoA::wsA', hostId: 'local', path: ${JSON.stringify(realMain)}, workspaceKind: 'git' }] } }));
} else if (args[0] === 'file' && args[1] === 'open') {
  process.stdout.write(JSON.stringify({ ok: true, result: { opened: true } }));
} else {
  process.stdout.write(JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', handle: 'orca_session_id:fake-worker' }, prompt: { outcome: 'journaled' }, operationId: 'op-1', dispatchId: 'disp-1' } }));
}
`,
      { mode: 0o755 }
    )
    process.env.CR_MODEL_SWITCHER_ORCA_BIN = fakeOrca

    const workspaces = [
      { id: 'repoA::wsA', name: 'alpha-main', path: repoMain, kind: 'worktree' as const, hostId: 'local', project: 'alpha', branch: 'main' },
      { id: 'repoA::wsB', name: 'alpha-wt2', path: repoSibling, kind: 'worktree' as const, hostId: 'local', project: 'alpha', branch: 'feat/arch' },
      { id: 'repoB::wsC', name: 'beta', path: repoOther, kind: 'worktree' as const, hostId: 'local', project: 'beta', branch: 'main' }
    ]
    let activeIdx = 0
    const host = mockHost()
    host.respond('workspace.readContext', () => ({
      workspaceId: workspaces[activeIdx].id,
      displayName: workspaces[activeIdx].name,
      branch: workspaces[activeIdx].branch,
      terminals: []
    }))
    host.respond('workspace.list', () => ({ workspaces, truncated: false }))

    const worker = await mountWorker(main, { host })
    const s0 = await worker.request('cr.getState')
    assert.equal(s0.config.reviewMode, 'code')
    assert.equal(s0.workspaceProfile?.source, 'global')

    // 2. Reject invalid RPC payloads without corrupting config
    await assert.rejects(
      worker.request('cr.setReviewMode', { expectedRevision: s0.revision, reviewMode: 'invalid-mode' as never }),
      /Invalid review mode/i
    )
    await assert.rejects(
      worker.request('cr.setReviewPolicy', { expectedRevision: s0.revision, reviewMode: 'invalid-mode' as never }),
      /Invalid reviewMode/i
    )
    await assert.rejects(
      worker.request('cr.runReview', { clientRequestId: 'bad-mode-req', expectedRevision: s0.revision, mode: 'bogus' as never }),
      /Invalid review mode/i
    )

    // Set non-default Code policy on wsA, then switch wsA to architecture mode
    const sPol = await worker.request('cr.setReviewPolicy', {
      expectedRevision: s0.revision,
      maxRounds: 5,
      autoFixAndReReview: true,
      fixWithReviewer: true
    })
    const sArchA = await worker.request('cr.setReviewMode', {
      expectedRevision: sPol.revision,
      reviewMode: 'architecture'
    })
    assert.equal(sArchA.config.reviewMode, 'architecture')
    assert.equal(sArchA.workspaceProfile?.source, 'workspace')
    // Stored Code policy values remain untouched
    assert.equal(sArchA.config.reviewPolicy.maxRounds, 5)
    assert.equal(sArchA.config.reviewPolicy.autoFixAndReReview, true)
    assert.equal(sArchA.config.reviewPolicy.fixWithReviewer, true)

    // 3. Layer 2: Same-repo sibling wsB inherits reviewMode='architecture' (read-only)
    activeIdx = 1
    const sB = await worker.request('cr.getState')
    assert.equal(sB.workspaceProfile?.source, 'repo-inherited')
    assert.equal(sB.config.reviewMode, 'architecture')

    // Layer 3: Unrelated repo wsC stays on global 'code'
    activeIdx = 2
    const sC = await worker.request('cr.getState')
    assert.equal(sC.workspaceProfile?.source, 'global')
    assert.equal(sC.config.reviewMode, 'code')

    // 4. Save wsA as Global Default -> global becomes 'architecture', wsC inherits 'architecture'
    activeIdx = 0
    const sABack = await worker.request('cr.getState')
    const sSavedGlobal = await worker.request('cr.saveWorkspaceAsGlobalDefault', { expectedRevision: sABack.revision })
    assert.equal(sSavedGlobal.config.reviewMode, 'architecture')
    activeIdx = 2
    const sCAfterGlobal = await worker.request('cr.getState')
    assert.equal(sCAfterGlobal.config.reviewMode, 'architecture')

    // Reset global back to 'code' via wsC, then reset wsA to Global Default -> wsA restores 'code'
    const sCBackCode = await worker.request('cr.setReviewMode', { expectedRevision: sCAfterGlobal.revision, reviewMode: 'code' })
    const sGlobalCode = await worker.request('cr.saveWorkspaceAsGlobalDefault', { expectedRevision: sCBackCode.revision })
    assert.equal(sGlobalCode.config.reviewMode, 'code')
    activeIdx = 0
    const sABeforeReset = await worker.request('cr.getState')
    const sAReset = await worker.request('cr.resetWorkspaceProfile', { expectedRevision: sABeforeReset.revision, scope: 'global' })
    assert.equal(sAReset.workspaceProfile?.source, 'global')
    assert.equal(sAReset.config.reviewMode, 'code')

    // 5. cr.openFindingFile handles line: 0 -> jumps to line 1 for real & extensionless files, fails gracefully on directories
    fs.writeFileSync(path.join(repoMain, 'CODEOWNERS'), '* @arch-reviewers\n')
    fs.mkdirSync(path.join(repoMain, 'scripts'), { recursive: true })
    fs.writeFileSync(path.join(repoMain, 'scripts', 'deploy'), '#!/bin/sh\necho ok\n')
    fs.mkdirSync(path.join(repoMain, 'backend'), { recursive: true })

    const openZero = await worker.request('cr.openFindingFile', { file: 'docs/rfc.md', line: 0 })
    assert.equal(openZero.opened, true)
    const openExtlessTop = await worker.request('cr.openFindingFile', { file: 'CODEOWNERS', line: 0 })
    assert.equal(openExtlessTop.opened, true, 'M-06: top-level extensionless file CODEOWNERS must open')
    const openExtlessNested = await worker.request('cr.openFindingFile', { file: 'scripts/deploy', line: 0 })
    assert.equal(openExtlessNested.opened, true, 'M-06: nested extensionless file scripts/deploy must open')
    const logged = fs.readFileSync(cliLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[])
    assert.ok(
      logged.some(a => a[0] === 'file' && a[1] === 'open' && a.includes('docs/rfc.md') && a.includes('--line') && a.includes('1')),
      'line: 0 on a real file must jump to line 1'
    )
    assert.ok(
      logged.some(a => a[0] === 'file' && a[1] === 'open' && a.includes('scripts/deploy') && a.includes('--line') && a.includes('1')),
      'line: 0 on extensionless scripts/deploy must jump to line 1'
    )
    const openDir = await worker.request('cr.openFindingFile', { file: 'src/runner', line: 0 })
    assert.equal(openDir.opened, false, 'directory/module path must fail gracefully without throwing')
    const openTopDir = await worker.request('cr.openFindingFile', { file: 'backend', line: 0 })
    assert.equal(openTopDir.opened, false, 'M-06: top-level directory backend must fail gracefully without opening as file')

    // 6. H-02 + Fable M2: cr.runReview rejects mismatched expectedScopeToken across modes, does NOT cross-reuse active runs across modes, and reuses legacy Code active run
    const sNow = await worker.request('cr.getState')
    const codePreview = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'code' })
    const archPreview = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'architecture' })
    assert.ok(codePreview.scopeToken && archPreview.scopeToken)
    assert.notEqual(codePreview.scopeToken, archPreview.scopeToken, 'Code and Architecture scopeTokens must differ')
    await assert.rejects(
      worker.request('cr.runReview', {
        clientRequestId: 'req-mismatch-token',
        expectedRevision: sNow.revision,
        mode: 'architecture',
        scope: 'auto',
        expectedScopeToken: codePreview.scopeToken
      }),
      /REVIEW_SCOPE_CHANGED/
    )

    // Launch a real Code run and verify: (a) equivalent Code request reuses active run, (b) Architecture request does NOT cross-reuse active Code run
    const reportsDir = path.join(dir, 'reports')
    const prevReports = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    process.env.CR_MODEL_SWITCHER_REPORTS_DIR = reportsDir
    try {
      const codeLaunch = await worker.request('cr.runReview', {
        clientRequestId: 'req-code-active-1',
        expectedRevision: sNow.revision,
        mode: 'code',
        scope: 'auto',
        expectedScopeToken: codePreview.scopeToken
      })
      assert.equal(codeLaunch.reviewMode ?? 'code', 'code')
      const codeReuse = await worker.request('cr.runReview', {
        clientRequestId: 'req-code-active-reuse',
        expectedRevision: sNow.revision,
        mode: 'code',
        scope: 'auto',
        expectedScopeToken: codePreview.scopeToken
      })
      assert.equal(codeReuse.runId, codeLaunch.runId, 'Equivalent active Code run must be reused')

      const archSeparate = await worker.request('cr.runReview', {
        clientRequestId: 'req-arch-separate-1',
        expectedRevision: sNow.revision,
        mode: 'architecture',
        scope: 'auto',
        expectedScopeToken: archPreview.scopeToken
      })
      assert.notEqual(archSeparate.runId, codeLaunch.runId, 'Active Code run must NEVER be cross-reused by Architecture mode')
      assert.equal(archSeparate.reviewMode, 'architecture')
      assert.equal(archSeparate.maxRounds, 5)
    } finally {
      if (prevReports === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
      else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReports
    }

    // 7. L-02 + I3: writeConfig rejects non-string reviewMode cleanly (matching readConfigFile), and status bar tooltip shows read-only 1-round in Architecture mode
    const disk = readConfigFile(cfgPath)
    assert.throws(
      () => writeConfig({ ...disk.config, reviewMode: 123 as unknown as 'code' }, disk.etag, cfgPath),
      /Invalid reviewMode value/i
    )
    const written = writeConfig({ ...disk.config, reviewMode: 'architecture' }, disk.etag, cfgPath)
    assert.equal(written.config.reviewMode, 'architecture')
    assert.equal(readConfigFile(cfgPath).config.reviewMode, 'architecture')
    const archTipEn = formatStatusSummary(written.config, 'en').tooltip
    const archTipZh = formatStatusSummary(written.config, 'zh').tooltip
    assert.ok(/Architecture.*read-only.*1 round/i.test(archTipEn), 'I3: EN status bar tooltip shows Architecture read-only 1 round: ' + archTipEn)
    assert.ok(archTipZh.includes('架构方案') && archTipZh.includes('1 轮'), 'I3: ZH status bar tooltip shows Architecture read-only 1 round: ' + archTipZh)
  } finally {
    main.deactivate()
    if (prevCfg === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
    else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevCfg
    if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
    if (prevOrcaBin === undefined) delete process.env.CR_MODEL_SWITCHER_ORCA_BIN
    else process.env.CR_MODEL_SWITCHER_ORCA_BIN = prevOrcaBin
    if (prevLocale === undefined) delete process.env.REVIEWDOCK_UI_LOCALE
    else process.env.REVIEWDOCK_UI_LOCALE = prevLocale
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Orca Bots workspace always targets current conversation in bot-home-readonly mode, ignores legacy botTargets, preserves config compatibility, and supports Devin hook', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-bots-worker-')))
  const fakeHome = path.join(dir, 'fake-home')
  const tradeBotDir = path.join(fakeHome, '.orca', 'bots', 'trade')
  const tradeContractDir = path.join(fakeHome, 'orca', 'workspaces', 'trade-contract', 'main')
  const nocturneDir = path.join(fakeHome, 'orca', 'workspaces', 'nocturne-wallet', 'main')
  const cfgPath = path.join(dir, 'cr-models.json')
  const reportsDir = path.join(dir, 'reports')
  const cliLog = path.join(dir, 'cli.jsonl')
  const fakeCli = path.join(dir, 'fake-orca')

  for (const d of [tradeBotDir, tradeContractDir, nocturneDir]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(tradeBotDir, 'SOUL.md'), '# Trade Bot\n')
  fs.writeFileSync(path.join(tradeBotDir, 'MEMORY.md'), '# Private Memory\n')
  fs.writeFileSync(path.join(tradeBotDir, 'bot.json'), '{"name":"trade"}\n')
  fs.writeFileSync(path.join(tradeContractDir, 'README.md'), '# Trade Contract\n')
  fs.mkdirSync(path.join(tradeContractDir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(tradeContractDir, 'src', 'vault.ts'), 'export const vault = true\n')

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
  for (const repo of [tradeContractDir, nocturneDir]) {
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'user.email', 'test@example.com')
    git(repo, 'config', 'user.name', 'Test')
    fs.writeFileSync(path.join(repo, 'init.txt'), 'init\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'init')
  }

  fs.writeFileSync(
    fakeCli,
    `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
with open(${JSON.stringify(cliLog)}, "a") as f:
  f.write(json.dumps(args) + "\\n")
if args[:2] == ["worktree", "show"]:
  wt = args[args.index("--worktree") + 1]
  if wt == "folder:bot-trade":
    print(json.dumps({"ok": True, "result": {"worktree": {"id": "folder:bot-trade", "hostId": "local", "path": ${JSON.stringify(tradeBotDir)}}}}))
  else:
    print(json.dumps({"ok": True, "result": {"worktree": {"id": "wt-trade-contract", "hostId": "local", "path": ${JSON.stringify(tradeContractDir)}}}}))
elif args[:2] == ["worktree", "ps"]:
  print(json.dumps({"ok": True, "result": {"truncated": False, "worktrees": [
    {"worktreeId": "folder:bot-trade", "workspaceKind": "folder-workspace", "repo": "Bots", "bot": "trade", "path": ${JSON.stringify(tradeBotDir)}, "hostId": "local", "agents": [{"orcaSessionId": "bot-chat-42", "activity": {"listed": True, "title": "Trade Strategy"}}]},
    {"worktreeId": "wt-trade-contract", "workspaceKind": "git", "repo": "trade-contract", "path": ${JSON.stringify(tradeContractDir)}, "hostId": "local", "agents": []}
  ]}}))
elif args[:2] == ["terminal", "list"]:
  print(json.dumps({"ok": True, "result": {"terminals": [], "visualLayouts": []}}))
elif args[:2] == ["agent", "list"]:
  wt = args[args.index("--worktree") + 1] if "--worktree" in args else ""
  if wt == "folder:bot-trade":
    print(json.dumps({"ok": True, "result": {"agents": [{"kind": "chat", "agent": "claude", "state": "done", "orcaSessionId": "bot-chat-42", "worktreeId": "folder:bot-trade", "title": "Trade Strategy"}]}}))
  else:
    print(json.dumps({"ok": True, "result": {"agents": []}}))
elif args[:2] == ["agent", "send"]:
  print(json.dumps({"ok": True, "result": {"status": "accepted", "receipt": {"requestId": "req-bot-send", "orcaSessionId": "bot-chat-42", "delivery": "delivered"}}}))
elif args[:2] == ["agent", "show"]:
  print(json.dumps({"ok": True, "result": {"title": "Trade Strategy"}}))
elif args[:2] == ["file", "open"]:
  print(json.dumps({"ok": True}))
else:
  print(json.dumps({"ok": True, "result": {"outcome": {"kind": "structured", "handle": "orca_session_id:sub-1"}, "prompt": {"outcome": "journaled"}, "operationId": "op-1"}}))
`,
    { mode: 0o700 }
  )

  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevCfg = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevSkip = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const prevReports = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  const prevOrcaBin = process.env.CR_MODEL_SWITCHER_ORCA_BIN
  const prevLocale = process.env.REVIEWDOCK_UI_LOCALE

  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = cfgPath
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = reportsDir
  process.env.CR_MODEL_SWITCHER_ORCA_BIN = fakeCli
  process.env.REVIEWDOCK_UI_LOCALE = 'en'

  // Pre-seed legacy ~/.orca/cr-models.json containing an old botTargets entry pointing to tradeContractDir!
  const legacySeed = createDefaultConfig()
  legacySeed.reviewPolicy.autoFixAndReReview = true
  legacySeed.reviewPolicy.allowDirectFixAndReReview = true
  legacySeed.reviewPolicy.maxRounds = 5
  legacySeed.botTargets = {
    'folder:bot-trade': tradeContractDir,
    'folder:bot-other': BOT_CHAT_TARGET_KEY
  }
  writeConfig(legacySeed, readConfigFile(cfgPath).etag, cfgPath)

  type MockRow = {
    id: string
    name: string
    kind: 'worktree' | 'folder'
    path: string
    branch: string | null
    hostId: string | null
    project?: string | null
  }
  const rows: MockRow[] = [
    { id: 'folder:bot-trade', name: 'trade', kind: 'folder', path: tradeBotDir, branch: null, hostId: null, project: 'Bots' },
    { id: 'wt-nocturne', name: 'main', kind: 'worktree', path: nocturneDir, branch: 'main', hostId: 'local', project: 'nocturne-wallet' },
    { id: 'wt-trade-contract', name: 'main', kind: 'worktree', path: tradeContractDir, branch: 'main', hostId: 'local', project: 'trade-contract' }
  ]
  let activeId = 'folder:bot-trade'
  const openedWorkspaces: string[] = []

  const host = mockHost()
  host.respond('workspace.readContext', () => {
    const row = rows.find(r => r.id === activeId)
    return row ? { workspaceId: row.id, displayName: row.name, branch: row.branch ?? '', terminals: [] } : null
  })
  host.respond('workspace.list', () => ({ workspaces: rows, truncated: false }))
  host.respond('workspace.open', (arg: { workspaceId: string }) => {
    openedWorkspaces.push(arg.workspaceId)
    activeId = arg.workspaceId
    return { opened: true }
  })

  const worker = await mountWorker(main, { host })
  try {
    // 1. Bot workspace ALWAYS targets current Bot conversation (never routes to legacy botTargets[bot])!
    const initBot = await worker.request('cr.getState')
    assert.equal(initBot.isBotWorkspace, true)
    assert.equal(initBot.focusedWorkspace?.isBotWorkspace, true)
    assert.equal(initBot.botWorkspace?.workspaceId, 'folder:bot-trade')
    assert.equal(initBot.botWorkspace?.name, 'trade')
    assert.equal(initBot.botWorkspace?.path, tradeBotDir)
    assert.equal(initBot.workspaceProfile?.workspaceKey, tradeBotDir, 'legacy botTargets must never redirect workspace profile away from Bot Home')
    assert.equal((initBot.config as Record<string, unknown>).botTargets, undefined, 'legacy botTargets must not be leaked into panel config')

    // Scope preview & fix plan ALWAYS return non-git bot-home-readonly (never routes to legacy tradeContractDir!)
    const botScope = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'code' })
    assert.equal(botScope.isGit, false)
    assert.equal(botScope.workspaceKey, tradeBotDir)
    assert.equal(botScope.targetWorkspaceId, 'folder:bot-trade')
    assert.equal(botScope.botWorkspaceId, 'folder:bot-trade')
    assert.equal(botScope.fixPlanPreview?.executor, 'none')
    assert.equal(botScope.fixPlanPreview?.reason, 'bot-home-readonly')

    // 2. Configure Devin for this Bot workspace and verify legacy botTargets survives config save cleanly without corruption
    const botRevSnap = await worker.request('cr.setReviewers', {
      expectedRevision: initBot.revision,
      reviewers: ['devin']
    })
    const botDevinSnap = await worker.request('cr.setDevinModel', {
      expectedRevision: botRevSnap.revision,
      vendor: 'Claude',
      family: 'Claude Sonnet 5.5',
      model: 'claude-sonnet-5-5-high'
    })
    const persisted = readConfigFile(cfgPath).config
    assert.equal(persisted.botTargets?.['folder:bot-trade'], tradeContractDir, 'legacy botTargets on disk must remain backward-compatible and uncorrupted on save')
    assert.equal(persisted.botTargets?.['folder:bot-other'], BOT_CHAT_TARGET_KEY)

    // 3. Launch Bot review in Code mode -> strictly read-only 1 round, targets folder:bot-trade (never legacy trade-contract!), reuses Bot chat, protects Bot Home files!
    const codePreview = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'code' })
    const botCodeLaunch = await worker.request('cr.runReview', {
      clientRequestId: 'req-bot-chat-code-1',
      expectedRevision: botDevinSnap.revision,
      mode: 'code',
      scope: 'auto',
      expectedScopeToken: codePreview.scopeToken,
      expectedTargetWorkspaceKey: tradeBotDir,
      expectedBotWorkspaceId: 'folder:bot-trade'
    })
    for (let i = 0; i < 60 && !getRunStatus('req-bot-chat-code-1')?.dispatchSettled; i++) {
      await new Promise(r => setTimeout(r, 15))
    }
    const settledBotRun = getRunStatus('req-bot-chat-code-1') ?? botCodeLaunch
    assert.equal(settledBotRun.workspaceId, 'folder:bot-trade')
    assert.equal(settledBotRun.workspacePath, tradeBotDir)
    assert.equal(settledBotRun.isBotHomeOnly, true)
    assert.equal(settledBotRun.maxRounds, 1)
    assert.equal(settledBotRun.fixPlan?.executor, 'none')
    assert.equal(settledBotRun.fixPlan?.reason, 'bot-home-readonly')
    assert.equal(settledBotRun.coordinator?.strategy, 'focused-chat')
    assert.equal(settledBotRun.coordinator?.handle, 'orca_session_id:bot-chat-42')

    const coordSpec = fs.readFileSync(path.join(settledBotRun.reportDir, 'coordinator-spec.md'), 'utf8')
    assert.ok(coordSpec.includes('proposal-brief.md'), 'Bot review coordinator spec must instruct Step 0 proposal-brief.md distillation')
    assert.ok(coordSpec.includes('SOUL.md') && coordSpec.includes('MEMORY.md') && coordSpec.includes('bot.json'), 'Bot review coordinator spec must protect Bot Home files')
    assert.equal(fs.readFileSync(path.join(tradeBotDir, 'SOUL.md'), 'utf8'), '# Trade Bot\n')
    assert.equal(fs.readFileSync(path.join(tradeBotDir, 'MEMORY.md'), 'utf8'), '# Private Memory\n')
    assert.equal(fs.readFileSync(path.join(tradeBotDir, 'bot.json'), 'utf8'), '{"name":"trade"}\n')

    // cr.focusRunSession stays on Bot workspace (and switches back from another workspace)
    openedWorkspaces.length = 0
    const focusFromBot = await worker.request('cr.focusRunSession', { clientRequestId: 'req-bot-chat-code-1' })
    assert.equal(focusFromBot.ok, true)
    assert.equal(focusFromBot.workspaceId, 'folder:bot-trade')
    assert.equal(focusFromBot.workspaceSwitched, false, 'already in Bot workspace — must NOT yank user away')
    assert.equal(openedWorkspaces.length, 0)

    activeId = 'wt-nocturne'
    const focusFromOther = await worker.request('cr.focusRunSession', { clientRequestId: 'req-bot-chat-code-1' })
    assert.equal(focusFromOther.workspaceId, 'folder:bot-trade')
    assert.equal(focusFromOther.workspaceSwitched, true)
    assert.deepEqual(openedWorkspaces, ['folder:bot-trade'])

    // DEVIN_MODEL hook fires cleanly in folder:bot-trade
    const hookBotOnly = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: 'folder:bot-trade',
      workspaceKind: 'folder',
      command: 'devin',
      env: {}
    })
    assert.equal(hookBotOnly.kind, 'continue')
    if (hookBotOnly.kind === 'continue') {
      assert.equal(hookBotOnly.event.env.DEVIN_MODEL, 'claude-sonnet-5-5-high', 'DEVIN_MODEL hook must fire for active Bot-chat Devin runs')
    }

    // 4. Architecture mode in Bot workspace also enforces bot-home-readonly (1 round)
    activeId = 'folder:bot-trade'
    const archPreview = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'architecture' })
    assert.equal(archPreview.fixPlanPreview?.reason, 'bot-home-readonly')
    const curSnap = await worker.request('cr.getState')
    const botArchLaunch = await worker.request('cr.runReview', {
      clientRequestId: 'req-bot-chat-arch-1',
      expectedRevision: curSnap.revision,
      mode: 'architecture',
      scope: 'auto',
      expectedScopeToken: archPreview.scopeToken,
      expectedBotWorkspaceId: 'folder:bot-trade'
    })
    assert.equal(botArchLaunch.isBotHomeOnly, true)
    assert.equal(botArchLaunch.maxRounds, 1)
    assert.equal(botArchLaunch.fixPlan?.reason, 'bot-home-readonly')

    // 5. Legacy botTargets LRU cap (100) + prototype-pollution sanitization in config.ts stays intact
    const manyEntries: string[] = []
    for (let i = 0; i < MAX_BOT_TARGETS + 25; i++) {
      manyEntries.push(`"folder:bot-${i}":"/repo/proj-${i}"`)
    }
    manyEntries.push(`"__proto__":"/evil"`, `"constructor":"/evil2"`, `"prototype":"/evil3"`)
    const rawWithProto = JSON.parse(`{"botTargets":{${manyEntries.join(',')}}}`) as Record<string, unknown>
    const normalized = normalizeConfig(rawWithProto)
    assert.equal(Object.keys(normalized.botTargets ?? {}).length, MAX_BOT_TARGETS, 'legacy botTargets must cap at 100 entries')
    assert.equal(Object.hasOwn(normalized.botTargets ?? {}, '__proto__'), false)
    assert.equal(Object.hasOwn(normalized.botTargets ?? {}, 'constructor'), false)
    assert.equal(Object.hasOwn(normalized.botTargets ?? {}, 'prototype'), false)
    assert.equal(
      normalized.botTargets?.[`folder:bot-${MAX_BOT_TARGETS + 24}`],
      String(`/repo/proj-${MAX_BOT_TARGETS + 24}`),
      'LRU keeps newest entries'
    )
    assert.equal(normalized.botTargets?.['folder:bot-0'], undefined, 'LRU evicts oldest entries')
  } finally {
    main.deactivate()
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prevUserProfile
    if (prevCfg === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
    else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevCfg
    if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
    if (prevReports === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReports
    if (prevOrcaBin === undefined) delete process.env.CR_MODEL_SWITCHER_ORCA_BIN
    else process.env.CR_MODEL_SWITCHER_ORCA_BIN = prevOrcaBin
    if (prevLocale === undefined) delete process.env.REVIEWDOCK_UI_LOCALE
    else process.env.REVIEWDOCK_UI_LOCALE = prevLocale
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('R2 security & concurrency guards: B-M05 Bot parent-Git isolation, B-H02 atomic CAS etag, B-H03 launch identity & generation guards, R3-M04 & R4-M01 multi-hop ancestor resolution, B-L02 tooltip, Fable L-5 displayName', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-bots-r2-')))
  const fakeHome = path.join(dir, 'home')
  // Place Bot Home INSIDE a parent Git repo to test B-M05 isolation!
  fs.mkdirSync(fakeHome, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: fakeHome })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: fakeHome })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: fakeHome })
  fs.writeFileSync(path.join(fakeHome, 'parent.txt'), 'parent\n')
  execFileSync('git', ['add', '.'], { cwd: fakeHome })
  execFileSync('git', ['commit', '-m', 'parent init'], { cwd: fakeHome })

  const botADir = path.join(fakeHome, '.orca', 'bots', 'bot-a')
  const botBDir = path.join(fakeHome, '.orca', 'bots', 'bot-b')
  const botSlashDir = path.join(fakeHome, '.orca', 'bots', 'bot-slash')
  fs.mkdirSync(botADir, { recursive: true })
  fs.mkdirSync(botBDir, { recursive: true })
  fs.mkdirSync(botSlashDir, { recursive: true })
  fs.writeFileSync(path.join(botADir, 'SOUL.md'), '# Bot A\n')
  fs.writeFileSync(path.join(botBDir, 'SOUL.md'), '# Bot B\n')
  fs.writeFileSync(path.join(botSlashDir, 'SOUL.md'), '# Bot Slash\n')

  const projP = path.join(dir, 'proj-p')
  const projQ = path.join(dir, 'proj-q')
  for (const repo of [projP, projQ]) {
    fs.mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
    fs.writeFileSync(path.join(repo, 'index.ts'), 'export const x = 1\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo })
  }

  const cfgPath = path.join(dir, 'cr-models.json')
  const reportsDir = path.join(dir, 'reports')
  fs.mkdirSync(reportsDir, { recursive: true })

  // Fake Orca CLI that simulates Strategy 2 (no focused chat in Bot workspace -> launched-session in target project!)
  const fakeCli = path.join(dir, 'fake-orca-r2.js')
  const probeLog = path.join(dir, 'conversation-probes')
  const cliScript = `#!/usr/bin/env node
const args = process.argv.slice(2);
const cmd = args.slice(0, 2).join(' ');
if (cmd === 'terminal list' || cmd === 'agent list') require('node:fs').appendFileSync(${JSON.stringify(probeLog)}, cmd + '\\n');
if (cmd === 'worktree show') {
  const wtIdx = args.indexOf('--worktree');
  const wt = wtIdx >= 0 ? args[wtIdx + 1] : (args[2] || '');
  const map = ${JSON.stringify({
    'folder:bot-a': fs.realpathSync(botADir),
    'folder:bot-b': fs.realpathSync(botBDir),
    'folder:bot-slash': fs.realpathSync(botSlashDir),
    'id:wt-proj-p': fs.realpathSync(projP),
    'wt-proj-p': fs.realpathSync(projP),
    'id:wt-proj-q': fs.realpathSync(projQ),
    'wt-proj-q': fs.realpathSync(projQ)
  })};
  const p = map[wt] || ${JSON.stringify(fs.realpathSync(projP))};
  process.stdout.write(JSON.stringify({ ok: true, result: { worktree: { id: wt.replace(/^id:/, ''), hostId: 'local', path: p } } }));
} else if (cmd === 'terminal list') {
  process.stdout.write(JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }));
} else if (cmd === 'agent list') {
  process.stdout.write(JSON.stringify({ ok: true, result: { agents: [] } }));
} else if (cmd === 'worktree ps') {
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      truncated: false,
      worktrees: [
        { worktreeId: 'folder:bot-a', hostId: 'local', path: ${JSON.stringify(fs.realpathSync(botADir))}, workspaceKind: 'folder-workspace', repo: 'Bots', botHome: true },
        { worktreeId: 'folder:bot-b', hostId: 'local', path: ${JSON.stringify(fs.realpathSync(botBDir))}, workspaceKind: 'folder-workspace', repo: 'Bots', botHome: true },
        { worktreeId: 'folder:bot-slash', hostId: 'local', path: ${JSON.stringify(fs.realpathSync(botSlashDir))}, workspaceKind: 'folder-workspace', repo: 'Bots', botHome: true },
        { worktreeId: 'wt-proj-p', hostId: 'local', path: ${JSON.stringify(fs.realpathSync(projP))}, workspaceKind: 'git', repo: 'proj-p', botHome: false },
        { worktreeId: 'wt-proj-q', hostId: 'local', path: ${JSON.stringify(fs.realpathSync(projQ))}, workspaceKind: 'git', repo: 'proj-q', botHome: false }
      ]
    }
  }));
} else if (cmd === 'agent launch') {
  const wtIdx = args.indexOf('--worktree');
  const wt = wtIdx >= 0 ? args[wtIdx + 1] : '';
  process.stdout.write(JSON.stringify({ ok: true, result: { status: 'accepted', launchSurface: 'chat', launchRef: 'orca_session_id:coord-' + wt.replace(/[^a-zA-Z0-9_-]/g, '_') } }));
} else if (cmd === 'agent show') {
  process.stdout.write(JSON.stringify({ ok: true, result: { state: 'working', title: 'Strategy 2 Coord Session' } }));
} else {
  process.stdout.write(JSON.stringify({ ok: true, result: {} }));
}
`
  fs.writeFileSync(fakeCli, cliScript, { mode: 0o755 })

  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevCfg = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevSkip = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const prevReports = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  const prevOrcaBin = process.env.CR_MODEL_SWITCHER_ORCA_BIN
  const prevLocale = process.env.REVIEWDOCK_UI_LOCALE
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = cfgPath
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = reportsDir
  process.env.CR_MODEL_SWITCHER_ORCA_BIN = fakeCli
  process.env.REVIEWDOCK_UI_LOCALE = 'en'

  const realFakeHome = fs.realpathSync(fakeHome)
  const realProjP = fs.realpathSync(projP)
  const realProjQ = fs.realpathSync(projQ)
  const realBotADir = fs.realpathSync(botADir)
  const realBotBDir = fs.realpathSync(botBDir)
  const realBotSlashDir = fs.realpathSync(botSlashDir)

  // Seed parent Git repo sibling profile (for B-M05 test) + maxRounds=5 (for B-L02 tooltip test)
  const parentRepoKey = `git:${path.join(realFakeHome, '.git')}`
  const seedCfg = createDefaultConfig()
  seedCfg.reviewPolicy.maxRounds = 5
  seedCfg.workspaceProfiles = {
    [realFakeHome]: {
      workspaceKey: realFakeHome,
      repoKey: parentRepoKey,
      displayName: 'parent-home',
      updatedAt: 1000,
      lastUsedAt: 1000,
      defaultAgent: 'claude',
      reviewers: ['claude', 'devin'],
      activePreset: 'deep',
      agents: structuredClone(seedCfg.agents),
      reviewMode: 'architecture',
      reviewPolicy: { ...seedCfg.reviewPolicy, maxRounds: 9, autoCloseCompletedSessions: false, allowPassAtMaxRoundsWithoutMediumOrHigh: false },
      focus: 'PARENT-GIT-SECRET-FOCUS'
    }
  }
  writeConfig(seedCfg, readConfigFile(cfgPath).etag, cfgPath)

  let activeId = 'folder:bot-a'
  const rows = [
    { id: 'folder:bot-a', kind: 'folder' as const, path: realBotADir, hostId: 'local' as const, name: 'Bot A', project: 'Bots', branch: null },
    { id: 'folder:bot-b', kind: 'folder' as const, path: realBotBDir, hostId: 'local' as const, name: 'Bot B', project: 'Bots', branch: null },
    { id: 'folder:bot-slash', kind: 'folder' as const, path: realBotSlashDir, hostId: 'local' as const, name: 'Team/Alpha\\Bot', project: 'Bots', branch: null },
    { id: 'wt-proj-p', kind: 'worktree' as const, path: realProjP, hostId: 'local' as const, name: 'main', project: 'proj-p', branch: 'main' },
    { id: 'wt-proj-q', kind: 'worktree' as const, path: realProjQ, hostId: 'local' as const, name: 'main', project: 'proj-q', branch: 'main' }
  ]

  let pauseNextReadContext: (() => void) | null = null
  let holdReadContext = false
  let duringLookup: ((method: string) => void) | undefined
  const openedWorkspaces: string[] = []
  const statusUpdates: Array<{ text?: string; tooltip?: string }> = []

  const host = mockHost()
  host.respond('workspace.readContext', async () => {
    duringLookup?.('workspace.readContext')
    if (holdReadContext) {
      holdReadContext = false
      await new Promise<void>(resolve => { pauseNextReadContext = resolve })
    }
    const cur = rows.find(r => r.id === activeId)!
    return { workspaceId: cur.id, displayName: cur.name, branch: cur.branch || '', terminals: [] }
  })
  host.respond('workspace.list', () => {
    duringLookup?.('workspace.list')
    return { workspaces: rows, truncated: false }
  })
  host.respond('workspace.open', (arg: { workspaceId: string }) => {
    openedWorkspaces.push(arg.workspaceId)
    activeId = arg.workspaceId
    return { opened: true }
  })
  host.respond('statusBar.update', (arg: { text?: string; tooltip?: string }) => {
    statusUpdates.push({ text: arg?.text, tooltip: arg?.tooltip })
    return { ok: true }
  })

  const worker = await mountWorker(main, { host, events: ['workspace.changed'] })
  try {
    // 1. B-M05: Bot Home inside a parent Git repo must NEVER inherit parent repo's workspaceProfiles!
    const botAInit = await worker.request('cr.getState')
    assert.equal(botAInit.isBotWorkspace, true)
    assert.equal(botAInit.workspaceProfile?.source, 'global', 'B-M05: Bot Home must NOT inherit parent Git repo sibling profile')
    assert.equal(botAInit.workspaceProfile?.repoKey, null, 'B-M05: Bot Home must have repoKey=null')
    assert.equal(botAInit.workspaceProfile?.focus, '', 'B-M05: parent Git repo focus must not leak into Bot Home')
    assert.deepEqual(botAInit.config.reviewers, ['codex'], 'B-M05: parent Git repo reviewers must not leak into Bot Home')

    const botExternal = path.join(reportsDir, 'bot-a', 'external-bot-run')
    fs.mkdirSync(botExternal, { recursive: true })
    fs.writeFileSync(path.join(botExternal, 'spec-codex.md'), `# Review\nProject directory: ${realBotADir}\n`)
    const botDefaults = latestWorkspaceRun({
      workspaceId: activeId, path: realBotADir, kind: 'folder', hostId: 'local', project: 'bot-a', displayName: 'Bot A', branch: ''
    }, 1)
    assert.equal(botDefaults?.autoCloseCompletedSessions, true, 'L01: external Bot Home defaults skip the parent Git profile')
    assert.equal(botDefaults?.allowPassAtMaxRoundsWithoutMediumOrHigh, true)

    // B-L02: Status bar tooltip in Bot-chat-only Code mode shows read-only 1-round instead of saved maxRounds=5!
    const lastStatus = statusUpdates[statusUpdates.length - 1]
    assert.ok(lastStatus?.tooltip?.includes('Bot Chat (read-only · 1 round'), 'B-L02: Bot-chat-only tooltip must report read-only 1 round, got: ' + lastStatus?.tooltip)
    assert.equal(lastStatus?.tooltip?.includes('Max rounds: 5'), false, 'B-L02: Bot-chat-only tooltip must not report saved Code maxRounds=5')
    const directBotTip = formatStatusSummary(botAInit.config, 'zh', { isBotHomeOnly: true }).tooltip
    assert.ok(directBotTip.includes('Bot 对话（严格只读 · 1 轮'), 'B-L02: zh tooltip reports Bot read-only 1 round')

    // N-L1: A read-only Bot preview does not need a live conversation probe.
    const botChatPreview = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'code' })
    assert.equal(botChatPreview.botWorkspaceId, 'folder:bot-a')
    assert.equal(botChatPreview.workspaceKey, realBotADir)
    assert.equal(botChatPreview.fixPlanPreview?.reason, 'bot-home-readonly')
    assert.equal((await worker.request('cr.getFixPlanPreview')).reason, 'bot-home-readonly')
    assert.equal(fs.existsSync(probeLog), false, 'Bot previews must not list terminals or agents')

    const readsBefore = host.callsOf('workspace.readContext').length
    for (const invalid of [{}, { expectedRevision: '1' }, { expectedRevision: 1.5 }, { expectedRevision: Number.MAX_SAFE_INTEGER + 1 }]) {
      await assert.rejects(worker.request('cr.setAgentLayout', {
        agent: 'claude', group: 'primary', before: 'codex', ...invalid
      } as never), /Invalid expectedRevision/)
      await assert.rejects(worker.request('cr.runReview', {
        clientRequestId: 'req-missing-revision', ...invalid
      } as never), /Invalid expectedRevision/)
    }
    assert.equal(host.callsOf('workspace.readContext').length, readsBefore, 'R3-M05: reject before workspace lookup')

    // 2. B-H02: External disk update (E2) during async workspace lookup + interleaved cr.getState reload() MUST NOT be overwritten by stale C1!
    activeId = 'folder:bot-a'
    const snapBeforeExt = await worker.request('cr.getState')
    holdReadContext = true
    const staleWritePromise = worker.request('cr.setReviewers', {
      expectedRevision: snapBeforeExt.revision,
      reviewers: ['claude']
    })
    for (let i = 0; i < 30 && !pauseNextReadContext; i++) await new Promise(r => setTimeout(r, 5))
    assert.ok(pauseNextReadContext, 'cr.setReviewers paused on workspace.readContext')

    // Simulate external process writing C2 (E2) to disk while write is paused, AND cr.getState refreshing shared `saved` to E2!
    const onDisk = readConfigFile(cfgPath)
    const externalUpdated = structuredClone(onDisk.config)
    externalUpdated.devinLaunchHook = true
    externalUpdated.botTargets = { 'folder:bot-ext': realProjQ }
    writeConfig(externalUpdated, onDisk.etag, cfgPath)
    // Fire cr.getState without awaiting its test-harness settle() before resuming pauseNextReadContext:
    // cr.getState executes reloadSnapshot() synchronously at handler entry, refreshing shared `saved` to E2!
    const getStateWhilePaused = worker.request('cr.getState')
    await new Promise(r => setTimeout(r, 20))

    const resumeWrite = pauseNextReadContext!
    pauseNextReadContext = null
    resumeWrite()
    await assert.rejects(staleWritePromise, /modified elsewhere|revision/i)
    await getStateWhilePaused
    const afterCas = readConfigFile(cfgPath).config
    assert.equal(afterCas.devinLaunchHook, true, 'B-H02: external disk update devinLaunchHook=true must NOT be overwritten')
    assert.equal(afterCas.botTargets?.['folder:bot-ext'], realProjQ, 'B-H02: external disk update legacy botTargets must NOT be overwritten')

    // 3. B-H03 + R3-M01: Generation guards & launch identity checks in Bot workspace (even when legacy botTargets exists!)
    const botASnap = await worker.request('cr.getState')
    const botAPreview = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'code' })
    assert.equal(botAPreview.workspaceKey, realBotADir)
    assert.equal(botAPreview.targetWorkspaceId, 'folder:bot-a')
    assert.equal(botAPreview.botWorkspaceId, 'folder:bot-a')
    const launchBotA = {
      clientRequestId: 'req-stale-generation',
      expectedRevision: botASnap.revision,
      expectedTargetWorkspaceKey: realBotADir,
      expectedScopeToken: botAPreview.scopeToken,
      expectedBotWorkspaceId: 'folder:bot-a'
    }
    // R3-M01: A generation change alone invalidates pinned reads even if the same workspace is visible again.
    const assertGenerationGuard = async (method: string, request: () => Promise<unknown>) => {
      let notification: Promise<void> | undefined
      duringLookup = current => {
        if (current !== method) return
        duringLookup = undefined
        notification = worker.emit('workspace.changed', { context: null })
      }
      await assert.rejects(request(), /WORKSPACE_CHANGED/)
      assert.ok(notification)
      await notification
      assert.equal((await worker.request('cr.getState')).revision, botASnap.revision)
    }
    await assertGenerationGuard('workspace.readContext', () => worker.request('cr.runReview', launchBotA))
    await assertGenerationGuard('workspace.list', () => worker.request('cr.runReview', launchBotA))
    assert.equal(getRunStatus(launchBotA.clientRequestId), null)
    await assertGenerationGuard('workspace.list', () => worker.request('cr.setAgentLayout', {
      agent: 'claude', group: 'primary', before: 'codex', expectedRevision: botASnap.revision
    }))
    await assert.rejects(worker.request('cr.runReview', {
      ...launchBotA, clientRequestId: 'req-direct-project-in-bot', expectedBotWorkspaceId: null
    }), /WORKSPACE_CHANGED/)
    assert.equal(getRunStatus('req-direct-project-in-bot'), null)
    await assert.rejects(
      worker.request('cr.runReview', {
        clientRequestId: 'req-mismatch-target-1',
        expectedRevision: botASnap.revision,
        mode: 'code',
        scope: 'auto',
        expectedScopeToken: botAPreview.scopeToken,
        expectedTargetWorkspaceKey: realProjP,
        expectedBotWorkspaceId: 'folder:bot-a'
      }),
      /WORKSPACE_CHANGED/i
    )
    await assert.rejects(
      worker.request('cr.runReview', {
        clientRequestId: 'req-mismatch-bot-1',
        expectedRevision: botASnap.revision,
        mode: 'code',
        scope: 'auto',
        expectedScopeToken: botAPreview.scopeToken,
        expectedTargetWorkspaceKey: realBotADir,
        expectedBotWorkspaceId: 'folder:bot-b'
      }),
      /WORKSPACE_CHANGED/i
    )

    // 4. R3-M04 + R4-M01: Multi-hop external follow-up ancestor resolution in project P
    activeId = 'wt-proj-p'
    const projPState = await worker.request('cr.getState')
    // Non-Bot workspace rejects non-null expectedBotWorkspaceId!
    const pPreviewInit = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'code' })
    await assert.rejects(
      worker.request('cr.runReview', {
        clientRequestId: 'req-bot-id-in-project',
        expectedRevision: projPState.revision,
        mode: 'code',
        scope: 'auto',
        expectedScopeToken: pPreviewInit.scopeToken,
        expectedBotWorkspaceId: 'folder:bot-a'
      }),
      /WORKSPACE_CHANGED/i
    )

    const twoRevSnap = await worker.request('cr.setReviewers', {
      expectedRevision: projPState.revision,
      reviewers: ['codex', 'claude']
    })
    const pPreviewA = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'code' })
    const runProjA = await worker.request('cr.runReview', {
      clientRequestId: 'req-projp-r1-a',
      expectedRevision: twoRevSnap.revision,
      mode: 'code',
      scope: 'auto',
      expectedScopeToken: pPreviewA.scopeToken,
      expectedTargetWorkspaceKey: realProjP,
      expectedBotWorkspaceId: null
    })
    for (let i = 0; i < 60 && !getRunStatus('req-projp-r1-a')?.dispatchSettled; i++) {
      await new Promise(r => setTimeout(r, 15))
    }
    const settledA = getRunStatus('req-projp-r1-a') ?? runProjA
    assert.equal(settledA.coordinator?.strategy, 'launched-session')
    assert.equal(settledA.coordinator?.reusedExisting, false)

    const runProjB = await worker.request('cr.runReview', {
      clientRequestId: 'req-projp-r1-b',
      expectedRevision: twoRevSnap.revision,
      resetRound: true,
      mode: 'code',
      scope: 'auto',
      expectedScopeToken: pPreviewA.scopeToken,
      expectedTargetWorkspaceKey: realProjP,
      expectedBotWorkspaceId: null
    })
    for (let i = 0; i < 60 && !getRunStatus(runProjB.clientRequestId)?.dispatchSettled; i++) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.notEqual(runProjB.runId, settledA.runId)

    // R3-M04: Both R1s qualify for the time/round heuristic, but B1 now owns P's shared pointer.
    for (const [run, handle, coordId, coordPath] of [
      [settledA, 'term_a1', 'folder:bot-a', realBotADir],
      [runProjB, 'term_b1', 'folder:bot-b', realBotBDir]
    ] as const) {
      mutateRunMeta(run.reportDir, disk => {
        assert.ok(disk.dispatchSettled && disk.round === 1 && disk.dispatchMode === 'orchestrated')
        disk.coordinatorWorkspaceId = coordId
        disk.coordinatorWorkspacePath = coordPath
        disk.coordinator = { strategy: 'focused-terminal', reusedExisting: true, handle, agent: 'codex', specPath: path.join(disk.reportDir, 'coordinator-spec.md') }
        disk.allowDirectFixAndReReview = true
        disk.fixPlan = { executor: 'origin', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true }
        disk.fixHandoff = {
          mode: 'multiAgentCrossReview', owner: 'originalSession', fixer: 'codex', phase: 'fixApplied',
          startedAt: Date.now(), reReviewers: ['codex', 'claude'], reportPath: path.join(disk.reportDir, 'fix-summary-codex.md')
        }
      })
    }
    const viewerB = {
      workspaceId: runProjB.workspaceId, path: realProjP, hostId: runProjB.hostId, kind: runProjB.kind,
      project: runProjB.project, displayName: 'main', branch: 'main',
      coordinatorWorkspaceId: 'folder:bot-b', coordinatorWorkspacePath: realBotBDir
    }
    assert.equal(workspacePointerRun(viewerB)?.runId, runProjB.runId)
    const r2Dir = path.join(path.dirname(settledA.reportDir), '20990101T120000Z-r2')
    fs.mkdirSync(r2Dir)
    const declareParent = (previousRunId: string) => writeCoordinatorState(r2Dir, {
      schemaVersion: 1, runId: path.basename(r2Dir), projectDir: realProjP, round: 2, maxRounds: 5,
      previousRunId, phase: 'collecting', expectedReviewers: ['codex'], updatedAt: Date.now()
    })
    const assertFollowsA = () => {
      const r2 = latestWorkspaceRun(viewerB)
      assert.equal(r2?.previousRunId, settledA.runId)
      assert.equal(r2?.coordinatorWorkspaceId, 'folder:bot-a')
      assert.equal(r2?.coordinatorWorkspacePath, realBotADir)
      assert.equal(r2?.coordinator?.handle, 'term_a1')
      assert.equal(r2?.fixHistory?.some(h => h.runId === runProjB.runId), false)
    }
    const assertNoCoordinator = (parent?: string) => {
      const r2 = latestWorkspaceRun(viewerB)
      assert.equal(r2?.runId, path.basename(r2Dir))
      assert.equal(r2?.previousRunId, parent)
      assert.equal(r2?.coordinatorWorkspaceId, undefined)
      assert.equal(r2?.coordinatorWorkspacePath, undefined)
      assert.equal(r2?.coordinator, undefined)
      assert.ok(!r2?.fixHistory?.some(h => h.runId === runProjB.runId))
    }
    const r2Spec = path.join(r2Dir, 'spec-codex.md')
    fs.writeFileSync(r2Spec, '# Review (Round 2 / 5)\nPrevious run: ../invalid\n')
    assertNoCoordinator()
    fs.writeFileSync(r2Spec,
      `# Review (Round 2 / 5)\nReview mode: code\nPrevious run: ${settledA.runId}\n## Additional Focus Notes\nPrevious run: ${runProjB.runId}\n`)
    assertFollowsA()
    declareParent(settledA.runId)
    assertFollowsA()
    declareParent('missing-r1')
    assertNoCoordinator('missing-r1')
    const wrongDir = path.join(path.dirname(r2Dir), 'missing-r1')
    fs.mkdirSync(wrongDir)
    fs.copyFileSync(path.join(runProjB.reportDir, 'run-meta.json'), path.join(wrongDir, 'run-meta.json'))
    assertNoCoordinator('missing-r1')

    // R4-M01: Multi-hop external follow-up (managed R1 -> external R2 -> external R3) must inherit A's
    // coordinator, dispatchMode, fixPlan, and originReviewers while preserving R3.previousRunId === R2.runId,
    // even when B owns the shared workspace pointer; broken, cyclic, or foreign-workspace chains must not inherit.
    declareParent(settledA.runId)
    const r3Dir = path.join(path.dirname(settledA.reportDir), '20990101T120001Z-r3')
    fs.mkdirSync(r3Dir)
    const r2Id = path.basename(r2Dir)
    const r3Id = path.basename(r3Dir)
    writeCoordinatorState(r3Dir, {
      schemaVersion: 1, runId: r3Id, projectDir: realProjP, round: 3, maxRounds: 5,
      previousRunId: r2Id, phase: 'collecting', expectedReviewers: ['codex'], updatedAt: Date.now()
    })
    const assertR3FollowsA = () => {
      const r3 = latestWorkspaceRun(viewerB)
      assert.equal(r3?.runId, r3Id)
      assert.equal(r3?.round, 3)
      assert.equal(r3?.previousRunId, r2Id)
      assert.equal(r3?.coordinatorWorkspaceId, 'folder:bot-a')
      assert.equal(r3?.coordinatorWorkspacePath, realBotADir)
      assert.equal(r3?.coordinator?.handle, 'term_a1')
      assert.equal(r3?.dispatchMode, 'orchestrated')
      assert.equal(r3?.fixPlan?.executor, 'origin')
      assert.deepEqual(r3?.originReviewers, settledA.expected)
      assert.equal(r3?.fixHistory?.some(h => h.runId === settledA.runId), true)
      assert.equal(r3?.fixHistory?.some(h => h.runId === runProjB.runId), false)
    }
    const assertR3NoInheritance = () => {
      const r3 = latestWorkspaceRun(viewerB)
      assert.equal(r3?.runId, r3Id)
      assert.equal(r3?.previousRunId, r2Id)
      assert.equal(r3?.coordinatorWorkspaceId, undefined)
      assert.equal(r3?.coordinatorWorkspacePath, undefined)
      assert.equal(r3?.coordinator, undefined)
      assert.equal(r3?.dispatchMode, undefined)
      assert.equal(r3?.fixPlan, undefined)
      assert.ok(!r3?.fixHistory?.some(h => h.runId === runProjB.runId))
    }
    assertR3FollowsA()

    // Spec-only external R2 (without coordinator-state.json) must also resolve R1 cleanly.
    fs.unlinkSync(path.join(r2Dir, 'coordinator-state.json'))
    assertR3FollowsA()

    // Broken multi-hop chain (R3 -> R2 -> missing-ancestor) must NOT fall back to B's shared pointer.
    declareParent('no-such-ancestor')
    assertR3NoInheritance()

    // Cyclic multi-hop chain (R3 -> R2 -> R3) must terminate safely and NOT fall back to B's shared pointer.
    declareParent(r3Id)
    assertR3NoInheritance()

    // Foreign-workspace intermediate external hop (R2 declares a different projectDir) must be rejected.
    writeCoordinatorState(r2Dir, {
      schemaVersion: 1, runId: r2Id, projectDir: realBotADir, round: 2, maxRounds: 5,
      previousRunId: settledA.runId, phase: 'collecting', expectedReviewers: ['codex'], updatedAt: Date.now()
    })
    assertR3NoInheritance()

    // 5. Fable L-5: Bot with displayName containing '/' and '\' falls back safely to folder basename without throwing Invalid path segment!
    activeId = 'folder:bot-slash'
    const botSlashState = await worker.request('cr.getState')
    assert.equal(botSlashState.botWorkspace?.name, 'bot-slash', 'Fable L-5: invalid Bot displayName with / or \\ falls back to basename')
    const botSlashPreview = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'code' })
    const botSlashRun = await worker.request('cr.runReview', {
      clientRequestId: 'req-bot-slash-name-1',
      expectedRevision: botSlashState.revision,
      mode: 'code',
      scope: 'auto',
      expectedScopeToken: botSlashPreview.scopeToken,
      expectedBotWorkspaceId: 'folder:bot-slash'
    })
    assert.equal(botSlashRun.project, 'bot-slash', 'Fable L-5: run launch succeeds cleanly with sanitized folder basename')
    assert.equal(botSlashRun.isBotHomeOnly, true)
  } finally {
    main.deactivate()
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prevUserProfile
    if (prevCfg === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
    else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevCfg
    if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
    if (prevReports === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReports
    if (prevOrcaBin === undefined) delete process.env.CR_MODEL_SWITCHER_ORCA_BIN
    else process.env.CR_MODEL_SWITCHER_ORCA_BIN = prevOrcaBin
    if (prevLocale === undefined) delete process.env.REVIEWDOCK_UI_LOCALE
    else process.env.REVIEWDOCK_UI_LOCALE = prevLocale
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('cr.focusRunSession supports Bot chat real focus, Native Chat full session peek with structworker reviewers, terminal failure reason, and noActiveRun error', async () => {
  // 1. sanitizeSessionExcerpt strips raw JSON and simplifies markdown cleanly
  assert.equal(main.sanitizeSessionExcerpt('{"ok":true,"result":{"foo":1}}'), undefined)
  assert.equal(main.sanitizeSessionExcerpt('[1, 2, 3]'), undefined)
  assert.equal(
    main.sanitizeSessionExcerpt('Found bug in [wallet.ts](file:///tmp/wallet.ts) with `importSeed()`.\n```ts\nconst x = 1\n```\nChecking recovery path.'),
    'Found bug in wallet.ts with importSeed(). Checking recovery path.'
  )

  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-session-peek-test-')))
  const fakeHome = path.join(tmpDir, 'home')
  const botDir = path.join(fakeHome, '.orca', 'bots', 'trade')
  const repoDir = path.join(tmpDir, 'demo-wallet')
  const tmpCfg = path.join(tmpDir, 'cr-models.json')
  const tmpReports = path.join(tmpDir, 'reports')
  const reqDir = path.join(tmpReports, '.requests')
  const projDir = path.join(tmpReports, 'demo-wallet')
  fs.mkdirSync(botDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(botDir, 'bot.json'), JSON.stringify({ name: 'trade' }), { mode: 0o600 })
  fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(reqDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(projDir, { recursive: true, mode: 0o700 })

  const persistRun = (run: CrReviewLaunchResult) => {
    const runDir = path.join(projDir, run.runId)
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 })
    const saved: CrReviewLaunchResult = {
      ...run,
      reportDir: runDir,
      launched: run.launched.map(item => ({
        ...item,
        reportPath: path.isAbsolute(item.reportPath) ? item.reportPath : path.join(runDir, item.reportPath)
      }))
    }
    fs.writeFileSync(path.join(runDir, 'run-meta.json'), JSON.stringify(saved, null, 2), { mode: 0o600 })
    const reqHash = createHash('sha256').update(saved.clientRequestId).digest('hex') + '.json'
    fs.writeFileSync(
      path.join(reqDir, reqHash),
      JSON.stringify({ projectKey: 'demo-wallet', runId: saved.runId, clientRequestId: saved.clientRequestId }),
      { mode: 0o600 }
    )
    return saved
  }

  const botFailFlag = path.join(tmpDir, 'bot-open-fail')
  const cliLog = path.join(tmpDir, 'cli.log')
  const fakeCli = path.join(tmpDir, 'fake-orca-peek.sh')
  fs.writeFileSync(
    fakeCli,
    [
      '#!/usr/bin/env python3',
      'import json,os,sys',
      'args=sys.argv[1:]',
      `with open(${JSON.stringify(cliLog)}, "a") as fh: fh.write(json.dumps(args) + "\\n")`,
      'if args[:3]==["bot","chats","open"]:',
      `  if os.path.exists(${JSON.stringify(botFailFlag)}):`,
      '    print(json.dumps({"ok":False,"error":{"code":"not_found"}}))',
      '  else:',
      '    print(json.dumps({"ok":True,"result":{"title":"Trade Strategy Thread"}}))',
      'elif args[:3]==["agent","show","orca_session_id:coord-chat-01"]:',
      '  print(json.dumps({"ok":True,"result":{"orcaSessionId":"coord-chat-01","kind":"chat","places":[{"title":"Main Review Thread","kind":"chat","state":"done","lastAssistantMessage":"Dispatched R1 reviewers."}]}}))',
      'elif args[:3]==["agent","show","orca_session_id:bot-chat-99"]:',
      '  print(json.dumps({"ok":True,"result":{"orcaSessionId":"bot-chat-99","kind":"chat","places":[{"title":"Trade Strategy Thread","kind":"chat","state":"working","lastAssistantMessage":"Checking bot checklist."}]}}))',
      'elif args[:2]==["agent","list"]:',
      '  print(json.dumps({"ok":True,"result":{"agents":['
        + '{"orcaSessionId":"coord-chat-01","kind":"chat","agent":"antigravity","state":"done","title":"Main Review Thread","lastAssistantMessage":"Dispatched R1 reviewers.","updatedAt":1798047324132},'
        + '{"orcaSessionId":"rev-codex-01","kind":"chat","agent":"codex","state":"working","title":"[CR R1] demo-wallet (codex)","lastAssistantMessage":"Inspecting import pairing conflict in [wallet.ts](file:///tmp/wallet.ts).","updatedAt":1798047456358},'
        + '{"orcaSessionId":"rev-agy-01","kind":"chat","agent":"antigravity","state":"working","title":"[CR R1] demo-wallet (antigravity)","lastAssistantMessage":None,"updatedAt":1798047470273}'
        + ']}}))',
      'elif args[:2]==["orchestration","worker-read"] and "ctx_agy_01" in args:',
      '  print(json.dumps({"ok":True,"result":{"status":{"worker":"working"},"transcript":{"messages":[{"role":"assistant","blocks":[{"type":"text","text":"Auditing encryption key derivation path."}]}]}}}))',
      'else:',
      '  print(json.dumps({"ok":False}))'
    ].join('\n') + '\n',
    { mode: 0o755 }
  )

  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  const prevCfg = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevSkip = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const prevReports = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
  const prevOrcaBin = process.env.CR_MODEL_SWITCHER_ORCA_BIN
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = tmpCfg
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = tmpReports
  process.env.CR_MODEL_SWITCHER_ORCA_BIN = fakeCli

  try {
    const repoWsId = `repo-demo-peek::${repoDir}`
    const botWsId = 'folder:bot-trade'

    // Run A: Ordinary Native Chat with Coordinator + 2 structworker_* reviewers (Antigravity is Lead)
    persistRun({
      runId: 'run-peek-native-1',
      revision: 3,
      clientRequestId: 'req_peek_native_01',
      round: 1,
      maxRounds: 2,
      startedAt: 1798047275095,
      project: 'demo-wallet',
      workspacePath: repoDir,
      workspaceId: repoWsId,
      hostId: 'local',
      kind: 'worktree',
      branch: 'main',
      reportDir: '',
      focus: '',
      dispatchSettled: true,
      ownerPid: process.pid,
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      selectionSource: 'configured',
      authorizedSubstitutes: [],
      expected: ['codex', 'antigravity'],
      actual: ['codex', 'antigravity'],
      failed: [],
      leadReviewer: 'antigravity',
      reportsComplete: false,
      coordinator: {
        strategy: 'focused-chat',
        reusedExisting: true,
        agent: 'antigravity',
        handle: 'orca_session_id:coord-chat-01',
        launchSurface: 'chat',
        specPath: 'coordinator-spec.md'
      },
      launched: [
        {
          agent: 'codex',
          status: 'accepted',
          stage: 'promptDelivered',
          liveState: 'working',
          dispatchId: 'ctx_codex_01',
          launchRef: 'structworker_a1ae2382-ff17-4655-bf0e-bb50f58fb5d5',
          workerMode: 'structured',
          launchSurface: 'chat',
          reportPath: 'codex-review.md',
          requested: { model: 'm' },
          effective: { model: 'm' }
        },
        {
          agent: 'antigravity',
          status: 'accepted',
          stage: 'promptDelivered',
          liveState: 'working',
          dispatchId: 'ctx_agy_01',
          launchRef: 'structworker_3885069d-6d03-450a-9cb5-a5e985c212dc',
          workerMode: 'structured',
          launchSurface: 'chat',
          reportPath: 'antigravity-review.md',
          requested: { model: 'm' },
          effective: { model: 'm' }
        }
      ]
    })

    // Run B: Bot Home Native Chat
    persistRun({
      runId: 'run-peek-bot-1',
      revision: 2,
      clientRequestId: 'req_peek_bot_01',
      round: 1,
      maxRounds: 1,
      project: 'trade',
      workspacePath: botDir,
      workspaceId: botWsId,
      isBotHomeOnly: true,
      hostId: 'local',
      kind: 'folder',
      branch: null,
      reportDir: '',
      focus: '',
      dispatchSettled: true,
      ownerPid: process.pid,
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      selectionSource: 'configured',
      authorizedSubstitutes: [],
      expected: ['codex'],
      actual: ['codex'],
      failed: [],
      reportsComplete: false,
      coordinator: {
        strategy: 'focused-chat',
        reusedExisting: true,
        agent: 'opencode',
        handle: 'orca_session_id:bot-chat-99',
        launchSurface: 'chat',
        specPath: 'coordinator-spec.md'
      },
      launched: [
        {
          agent: 'codex',
          status: 'accepted',
          stage: 'promptDelivered',
          liveState: 'working',
          reportPath: 'codex-review.md',
          requested: { model: 'm' },
          effective: { model: 'm' }
        }
      ]
    })

    // Run C: Terminal run whose terminal.focus fails
    persistRun({
      runId: 'run-peek-term-fail',
      revision: 2,
      clientRequestId: 'req_peek_term_fail_01',
      round: 1,
      maxRounds: 2,
      project: 'demo-wallet',
      workspacePath: repoDir,
      workspaceId: repoWsId,
      hostId: 'local',
      kind: 'worktree',
      branch: 'main',
      reportDir: '',
      focus: '',
      dispatchSettled: true,
      ownerPid: process.pid,
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      selectionSource: 'configured',
      authorizedSubstitutes: [],
      expected: ['codex'],
      actual: ['codex'],
      failed: [],
      reportsComplete: false,
      launched: [
        {
          agent: 'codex',
          status: 'accepted',
          stage: 'promptDelivered',
          liveState: 'working',
          launchRef: 'term_dead_01',
          launchSurface: 'terminal',
          reportPath: 'codex-review.md',
          requested: { model: 'm' },
          effective: { model: 'm' }
        }
      ]
    })

    const host = mockHost()
    host.respond('workspace.list', {
      workspaces: [
        { id: repoWsId, kind: 'worktree', name: 'demo-wallet', path: repoDir, branch: 'main', hostId: 'local' },
        { id: botWsId, kind: 'folder', name: 'trade', project: 'Bots', path: botDir, branch: null, hostId: 'local' }
      ],
      truncated: false
    })
    host.respond('workspace.readContext', { workspaceId: repoWsId, branch: 'main', displayName: 'demo-wallet', terminals: [] })
    host.respond('workspace.open', { opened: true })
    host.respond('terminal.focus', { focused: false })

    const worker = await mountWorker(main, { host })

    // 2. Ordinary Project Native Chat (same workspace) -> returns full sessions[] including coordinator + both structworker_* reviewers
    const resNative = await worker.request('cr.focusRunSession', { clientRequestId: 'req_peek_native_01' })
    assert.equal(resNative.ok, true)
    assert.equal(resNative.focused, false)
    assert.equal(resNative.canSwitchTab, false)
    assert.equal(resNative.sameWorkspace, true)
    assert.equal(resNative.workspaceSwitched, false)
    assert.equal(resNative.surface, 'chat')
    assert.equal(resNative.sessionTitle, 'Main Review Thread')
    assert.ok(Array.isArray(resNative.sessions) && resNative.sessions.length === 3, 'must include coordinator + 2 structworker reviewers')
    assert.equal(resNative.sessions[0].role, 'coordinator')
    assert.equal(resNative.sessions[0].title, 'Main Review Thread')
    assert.equal(resNative.sessions[0].state, 'done')
    assert.equal(resNative.sessions[0].excerpt, 'Dispatched R1 reviewers.')
    assert.equal(resNative.sessions[1].role, 'reviewer')
    assert.equal(resNative.sessions[1].agent, 'codex')
    assert.equal(resNative.sessions[1].title, '[CR R1] demo-wallet (codex)')
    assert.equal(resNative.sessions[1].state, 'working')
    assert.equal(resNative.sessions[1].excerpt, 'Inspecting import pairing conflict in wallet.ts.')
    assert.equal(resNative.sessions[2].agent, 'antigravity')
    assert.equal(resNative.sessions[2].isLead, true)
    assert.equal(resNative.sessions[2].title, '[CR R1] demo-wallet (antigravity)')
    assert.equal(resNative.sessions[2].excerpt, 'Auditing encryption key derivation path.')

    // 3. Bot workspace Native Chat -> calls `orca bot chats open ... --bot trade --focus` and returns focused: true!
    host.respond('workspace.readContext', { workspaceId: botWsId, branch: '', displayName: 'trade', terminals: [] })
    const resBotOk = await worker.request('cr.focusRunSession', { clientRequestId: 'req_peek_bot_01' })
    assert.equal(resBotOk.ok, true)
    assert.equal(resBotOk.focused, true)
    assert.equal(resBotOk.canSwitchTab, true)
    assert.equal(resBotOk.surface, 'chat')
    assert.equal(resBotOk.sessionTitle, 'Trade Strategy Thread')
    const logged = fs.readFileSync(cliLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[])
    assert.ok(
      logged.some(a => a[0] === 'bot' && a[1] === 'chats' && a[2] === 'open' && a[3] === 'orca_session_id:bot-chat-99' && a.includes('--bot') && a.includes('trade') && a.includes('--focus')),
      'must invoke orca bot chats open <chat-id> --bot <name> --focus'
    )

    // 4. Bot workspace fail-soft -> falls back cleanly to session-peek when CLI returns ok:false
    fs.writeFileSync(botFailFlag, '1')
    const resBotFallback = await worker.request('cr.focusRunSession', { clientRequestId: 'req_peek_bot_01' })
    assert.equal(resBotFallback.ok, true)
    assert.equal(resBotFallback.focused, false)
    assert.equal(resBotFallback.canSwitchTab, false)
    assert.equal(resBotFallback.surface, 'chat')
    assert.equal(resBotFallback.sessionTitle, 'Trade Strategy Thread')
    assert.ok(Array.isArray(resBotFallback.sessions) && resBotFallback.sessions.length >= 1)

    // 5. Terminal focus failure reports explicit reason
    host.respond('workspace.readContext', { workspaceId: repoWsId, branch: 'main', displayName: 'demo-wallet', terminals: [] })
    const resTermFail = await worker.request('cr.focusRunSession', { clientRequestId: 'req_peek_term_fail_01' })
    assert.equal(resTermFail.ok, true)
    assert.equal(resTermFail.focused, false)
    assert.equal(resTermFail.reason, 'terminalFocusFailed')

    // 6. Missing run returns ok:false with explicit reason & error
    host.respond('workspace.readContext', { workspaceId: 'ws-empty', branch: 'main', displayName: 'empty', terminals: [] })
    const resMissing = await worker.request('cr.focusRunSession', { clientRequestId: 'req_does_not_exist' })
    assert.equal(resMissing.ok, false)
    assert.equal(resMissing.focused, false)
    assert.equal(resMissing.reason, 'noActiveRun')
    assert.ok(typeof resMissing.error === 'string' && resMissing.error.length > 0)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prevUserProfile
    if (prevCfg === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
    else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevCfg
    if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
    if (prevReports === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReports
    if (prevOrcaBin === undefined) delete process.env.CR_MODEL_SWITCHER_ORCA_BIN
    else process.env.CR_MODEL_SWITCHER_ORCA_BIN = prevOrcaBin
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
