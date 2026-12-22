import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import test from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import { discoverCatalog } from './catalog'
import {
  createDefaultConfig,
  getConfigPath,
  normalizeConfig,
  pickDistinctChoiceForNewSlot,
  rankDevinFamiliesForVendor,
  readConfigFile,
  resolveEffectiveSlotChoice,
  resolveLatestChoiceForAgent,
  validateConfigObject,
  writeConfig
} from './config'
import type { CrCatalog, DevinModelGroup } from './protocol'
import { planRetryCarryForward } from './runner/retry-plan'
import { launchSettings } from './runner/spec'
import type { Run } from './runner/types'
import * as workerMod from './worker'

async function isolated(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-latest-'))
  const prevCfg = process.env.CR_MODEL_SWITCHER_CONFIG_PATH
  const prevCache = process.env.CR_MODEL_SWITCHER_CACHE_HOME
  const prevSkip = process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const prevSkipDevin = process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(dir, 'cr-models.json')
  process.env.CR_MODEL_SWITCHER_CACHE_HOME = path.join(dir, 'cache')
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI = '1'
  try {
    await fn(dir)
  } finally {
    if (prevCfg === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
    else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevCfg
    if (prevCache === undefined) delete process.env.CR_MODEL_SWITCHER_CACHE_HOME
    else process.env.CR_MODEL_SWITCHER_CACHE_HOME = prevCache
    if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
    else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
    if (prevSkipDevin === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI
    else process.env.CR_MODEL_SWITCHER_SKIP_DEVIN_CLI = prevSkipDevin
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function makeRichCatalog(): CrCatalog {
  return {
    updatedAt: Date.now(),
    devinSource: 'devin-cli',
    sources: {
      codex: 'orca-cache',
      claude: 'orca-cache',
      antigravity: 'orca-cache',
      pi: 'orca-cache',
      'mimo-code': 'orca-cache',
      cursor: 'orca-cache',
      opencode: 'orca-cache'
    },
    configuredModels: {
      claude: 'claude-opus-5-5',
      antigravity: 'gemini-4-neon',
      pi: 'xiaomi-token-plan-cn/mimo-v2.6-pro',
      cursor: 'claude-fable-5-2'
    },
    agents: {
      codex: [
        {
          id: 'gpt-6.3-astra',
          label: 'GPT-6.3-Astra',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
          speeds: [{ value: 'fast', label: 'Fast', kind: 'serviceTier', serviceTier: 'priority' }],
          isDefault: true,
          defaultEffort: 'ultra'
        },
        {
          id: 'gpt-6.2-astra',
          label: 'GPT-6.2-Astra',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          speeds: [{ value: 'fast', label: 'Fast', kind: 'serviceTier', serviceTier: 'priority' }]
        }
      ],
      claude: [
        { id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], speeds: [{ value: 'fast', label: 'Fast', kind: 'fastMode' }], isDefault: true },
        { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { id: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }
      ],
      antigravity: [
        { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: ['low', 'medium', 'high'] },
        { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [] }
      ],
      pi: [
        { id: 'xiaomi-token-plan-cn/mimo-v2.6-flash', label: 'MiMo-V2.6-Flash', efforts: ['off', 'high'] },
        { id: 'xiaomi-token-plan-cn/mimo-v2.6-pro', label: 'MiMo-V2.6-Pro', efforts: ['off', 'high'] }
      ],
      'mimo-code': [
        { id: 'xiaomi/mimo-v2.6-flash', label: 'xiaomi/MiMo-V2.6-Flash', efforts: [] },
        {
          id: 'xiaomi/mimo-v2.6-pro',
          label: 'xiaomi/MiMo-V2.6-Pro',
          efforts: [],
          speeds: [{ value: 'ultraspeed', label: 'UltraSpeed', kind: 'variant', modelId: 'xiaomi/mimo-v2.6-pro-ultraspeed' }]
        }
      ],
      cursor: [
        { id: 'default', label: 'Auto', efforts: [] },
        { id: 'grok-4.7', label: 'Grok 4.7', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }
      ],
      opencode: [
        { id: 'nearai/deepseek-ai/DeepSeek-V4.1-Flash-1017-abliterated', label: 'nearai/DeepSeek V4.1 Flash 1017 Abliterated', efforts: ['low', 'high', 'max', 'default'] },
        { id: 'openuncensored/deepseek-v4.1-flash-1214-uncensored', label: 'openuncensored/DeepSeek V4.1 Flash 1214 Uncensored', efforts: [] }
      ]
    },
    devinVendors: [
      {
        vendor: 'Claude',
        models: [
          { family: 'Claude Opus 5.5', efforts: [{ id: 'claude-opus-5-5-high', label: 'High' }] },
          { family: 'Claude Opus 5.6', efforts: [{ id: 'claude-opus-5-6-high', label: 'High' }, { id: 'claude-opus-5-6-xhigh', label: 'XHigh' }] },
          {
            family: 'Claude Fable 5.2',
            efforts: [
              { id: 'claude-fable-5-2-low', label: 'Low', fastId: 'claude-fable-5-2-low-fast', speeds: [{ value: 'fast', label: 'Fast', kind: 'variant', modelId: 'claude-fable-5-2-low-fast' }] },
              { id: 'claude-fable-5-2-high', label: 'High', fastId: 'claude-fable-5-2-high-fast', speeds: [{ value: 'fast', label: 'Fast', kind: 'variant', modelId: 'claude-fable-5-2-high-fast' }] },
              { id: 'claude-fable-5-2-xhigh', label: 'XHigh', fastId: 'claude-fable-5-2-xhigh-fast', speeds: [{ value: 'fast', label: 'Fast', kind: 'variant', modelId: 'claude-fable-5-2-xhigh-fast' }] }
            ]
          },
          { family: 'Claude Opus 4.8', efforts: [{ id: 'claude-opus-4-8-high', label: 'High' }] }
        ]
      },
      {
        vendor: 'OpenAI',
        models: [
          { family: 'GPT-6.2 Astra', efforts: [{ id: 'gpt-6-2-astra-high', label: 'High' }] },
          {
            family: 'GPT-6.3 Astra',
            efforts: [
              { id: 'gpt-6-3-astra-high', label: 'High', fastId: 'gpt-6-3-astra-high-priority', speeds: [{ value: 'fast', label: 'Fast', kind: 'variant', modelId: 'gpt-6-3-astra-high-priority' }] },
              { id: 'gpt-6-3-astra-max', label: 'Max', fastId: 'gpt-6-3-astra-max-priority', speeds: [{ value: 'fast', label: 'Fast', kind: 'variant', modelId: 'gpt-6-3-astra-max-priority' }] }
            ]
          }
        ]
      },
      {
        vendor: 'Google',
        models: [
          { family: 'Gemini 4 Carbon', efforts: [{ id: 'gemini-4-carbon-high', label: 'High' }] },
          { family: 'Gemini 3.8 Flash', efforts: [{ id: 'gemini-3-8-flash-high', label: 'High' }] },
          { family: 'Gemini 4 Argon', efforts: [{ id: 'gemini-4-argon-high', label: 'High' }] },
          { family: 'Gemini 4 Neon', efforts: [{ id: 'gemini-4-neon-high', label: 'High' }, { id: 'gemini-4-neon-xhigh', label: 'XHigh' }] }
        ]
      },
      {
        vendor: 'Grok',
        models: [
          { family: 'Grok 4.6', efforts: [{ id: 'grok-4-6-high', label: 'High' }] },
          { family: 'Grok 4.7', efforts: [{ id: 'grok-4-7-high', label: 'High' }] }
        ]
      },
      {
        vendor: 'DeepSeek',
        models: [
          { family: 'DeepSeek V4 Flash', efforts: [{ id: 'deepseek-v4-flash-high', label: 'High' }] },
          { family: 'DeepSeek V4.1 Flash 1017', efforts: [{ id: 'deepseek-v4-1-flash-1017-high', label: 'High' }] },
          { family: 'DeepSeek V4.1 Flash 1214', efforts: [{ id: 'deepseek-v4-1-flash-1214-high', label: 'High' }] },
          { family: 'DeepSeek V4 Pro', efforts: [{ id: 'deepseek-v4-pro-high', label: 'High' }] }
        ]
      },
      {
        vendor: 'Kimi',
        models: [
          { family: 'Kimi K3', efforts: [{ id: 'kimi-k3-high', label: 'High' }] },
          { family: 'Kimi K3.1 Pro', efforts: [{ id: 'kimi-k3-1-pro-high', label: 'High' }] }
        ]
      },
      {
        vendor: 'GLM',
        models: [
          { family: 'GLM-5.2', efforts: [{ id: 'glm-5-2', label: 'High' }] },
          { family: 'GLM-5.3 Flash', efforts: [{ id: 'glm-5-3-flash-high', label: 'High' }] },
          { family: 'GLM-5.3', efforts: [{ id: 'glm-5-3-high', label: 'High' }] }
        ]
      },
      {
        vendor: 'Cognition',
        models: [
          { family: 'Adaptive', efforts: [{ id: 'adaptive', label: 'Default' }] },
          { family: 'SWE-2', efforts: [{ id: 'swe-2-high', label: 'High' }] },
          { family: 'SWE-2.1', efforts: [{ id: 'swe-2-1-high', label: 'High' }] }
        ]
      }
    ]
  }
}

test('deterministic latest model ranking across all 8 channels and out-of-order Devin vendors', () => {
  const catalog = makeRichCatalog()

  // Curated single-provider channels
  assert.deepEqual(resolveLatestChoiceForAgent('codex', catalog, { model: 'gpt-6.2-astra', effort: 'high', followLatest: true }), {
    model: 'gpt-6.3-astra',
    effort: 'high',
    followLatest: true
  })
  assert.deepEqual(resolveLatestChoiceForAgent('claude', catalog), {
    model: 'claude-opus-5-5',
    effort: 'high',
    followLatest: true
  })
  assert.deepEqual(resolveLatestChoiceForAgent('antigravity', catalog), {
    model: 'gemini-4-neon',
    effort: 'high',
    followLatest: true
  })

  // Alphabetical mimo-code selects flagship Pro over Flash
  assert.deepEqual(resolveLatestChoiceForAgent('mimo-code', catalog), {
    model: 'xiaomi/mimo-v2.6-pro',
    followLatest: true
  })

  // Client-routed channels default cleanly to 'default' (never alphabetical flash)
  assert.deepEqual(resolveLatestChoiceForAgent('cursor', catalog), { model: 'default' })
  assert.deepEqual(resolveLatestChoiceForAgent('pi', catalog), { model: 'default' })
  assert.deepEqual(resolveLatestChoiceForAgent('opencode', catalog), { model: 'default' })

  // Devin per-vendor deterministic latest ranking
  const expectedByVendor: Record<string, string> = {
    Claude: 'Claude Fable 5.2',
    OpenAI: 'GPT-6.3 Astra',
    Google: 'Gemini 4 Neon',
    Grok: 'Grok 4.7',
    DeepSeek: 'DeepSeek V4.1 Flash 1214',
    Kimi: 'Kimi K3.1 Pro',
    GLM: 'GLM-5.3',
    Cognition: 'SWE-2.1'
  }
  for (const [vendor, expectedFamily] of Object.entries(expectedByVendor)) {
    const resolved = resolveLatestChoiceForAgent('devin', catalog, {
      vendor,
      family: 'placeholder',
      model: 'placeholder-high',
      fast: false,
      followLatest: true
    })
    assert.ok('family' in resolved)
    assert.equal(resolved.vendor, vendor)
    assert.equal(resolved.family, expectedFamily, `Devin ${vendor} should resolve to ${expectedFamily}`)
    assert.equal(resolved.followLatest, true)
  }

  // Verify Claude mid-list ordering puts Opus 5.6 > Opus 5.5 > Opus 4.8 while keeping Claude Fable 5.2 #1
  const claudeRanked = rankDevinFamiliesForVendor(
    'Claude',
    catalog.devinVendors.find((v) => v.vendor === 'Claude')!.models as DevinModelGroup[]
  )
  assert.deepEqual(
    claudeRanked.map((g) => g.family),
    ['Claude Fable 5.2', 'Claude Opus 5.6', 'Claude Opus 5.5', 'Claude Opus 4.8']
  )

  // Verify DeepSeek V4 Pro ranks above V4 Flash
  const dsRanked = rankDevinFamiliesForVendor(
    'DeepSeek',
    catalog.devinVendors.find((v) => v.vendor === 'DeepSeek')!.models
  )
  assert.deepEqual(
    dsRanked.map((g) => g.family),
    ['DeepSeek V4.1 Flash 1214', 'DeepSeek V4.1 Flash 1017', 'DeepSeek V4 Pro', 'DeepSeek V4 Flash']
  )
})

test('followLatest tracks future model releases, preserves effort & Codex Fast serviceTier, and triggers retry-plan rerun', async () => isolated(async (dir) => {
  const catalogV1 = makeRichCatalog()
  const cfg = createDefaultConfig()
  cfg.agents.codex = {
    model: 'gpt-6.3-astra',
    effort: 'persistent',
    speed: 'fast',
    fast: true,
    serviceTier: 'priority',
    followLatest: true
  }
  cfg.agents.devin = {
    vendor: 'OpenAI',
    family: 'GPT-6.2 Astra',
    model: 'gpt-6-2-astra-high-priority',
    speed: 'fast',
    fast: true,
    followLatest: true
  }

  // Upgrade catalog: GPT-6.4-Astra ships without 'persistent' (max is 'ultra') and supports Fast priority tier
  const catalogV2: CrCatalog = {
    ...catalogV1,
    agents: {
      ...catalogV1.agents,
      codex: [
        {
          id: 'gpt-6.4-astra',
          label: 'GPT-6.4-Astra',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          speeds: [{ value: 'fast', label: 'Fast', kind: 'serviceTier', serviceTier: 'priority' }],
          isDefault: true
        },
        ...catalogV1.agents.codex
      ]
    }
  }

  const resolvedCodex = resolveEffectiveSlotChoice('codex', cfg, catalogV2)
  assert.equal(resolvedCodex.model, 'gpt-6.4-astra')
  assert.equal('effort' in resolvedCodex && resolvedCodex.effort, 'ultra', 'clamps unsupported persistent to nearest supported ultra')
  assert.equal(resolvedCodex.speed, 'fast')
  assert.equal(resolvedCodex.fast, true)
  assert.equal('serviceTier' in resolvedCodex && resolvedCodex.serviceTier, 'priority')
  assert.equal(resolvedCodex.followLatest, true)

  const launch = launchSettings('codex', cfg, catalogV2)
  assert.deepEqual(launch, {
    model: 'gpt-6.4-astra',
    effort: 'ultra',
    serviceTier: 'priority',
    speed: 'fast'
  })

  // Devin followLatest preserves vendor + fast variant when upgrading GPT-6.2 Astra -> GPT-6.3 Astra
  const resolvedDevin = resolveEffectiveSlotChoice('devin', cfg, catalogV2)
  assert.ok('family' in resolvedDevin)
  assert.equal(resolvedDevin.family, 'GPT-6.3 Astra')
  assert.equal(resolvedDevin.model, 'gpt-6-3-astra-high-priority')
  assert.equal(resolvedDevin.speed, 'fast')
  assert.equal(resolvedDevin.fast, true)
  assert.equal(resolvedDevin.followLatest, true)

  // retry-plan detects model upgrade from gpt-6.3-astra -> gpt-6.4-astra and reruns instead of carrying forward stale report
  const reportDir = path.join(dir, 'run-r1')
  fs.mkdirSync(reportDir, { recursive: true })
  const codexReport = path.join(reportDir, 'codex-review.md')
  fs.writeFileSync(codexReport, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  const sourceRun: Run = {
    runId: 'run-r1',
    revision: 1,
    clientRequestId: 'req-1',
    round: 1,
    project: 'demo',
    workspacePath: dir,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'ws-1',
    hostId: 'local',
    kind: 'folder',
    branch: '',
    reportDir,
    focus: '',
    reviewMode: 'code',
    reviewScope: 'auto',
    scopeToken: 'tok-1',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex', 'claude'],
    actual: ['codex'],
    failed: ['claude'],
    reportsComplete: false,
    gate: {
      verdict: 'INCOMPLETE',
      reason: 'incomplete',
      high: 0,
      medium: 0,
      low: 0,
      info: 0,
      blocking: 0,
      advisory: 0,
      total: 0,
      parsedCount: 1,
      reportsComplete: false,
      anyBlockedVerdict: false,
      needsNextRound: false,
      nextRound: 1,
      canAutoPass: false
    },
    launched: [
      {
        agent: 'codex',
        status: 'accepted',
        stage: 'reportReady',
        requested: { model: 'gpt-6.3-astra', effort: 'persistent', speed: 'fast', fast: true, serviceTier: 'priority' },
        effective: { model: 'gpt-6.3-astra', effort: 'persistent', speed: 'fast', serviceTier: 'priority' },
        reportPath: codexReport,
        findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 1 }
      },
      {
        agent: 'claude',
        status: 'failed',
        stage: 'queued',
        requested: { model: 'claude-opus-5-5', effort: 'high' },
        effective: { model: 'claude-opus-5-5', effort: 'high' },
        reportPath: path.join(reportDir, 'claude-review.md')
      }
    ]
  }
  const plan = planRetryCarryForward({
    sourceRun,
    selectedSlots: ['codex', 'claude'],
    config: cfg,
    catalog: catalogV2,
    workspace: { workspaceId: 'ws-1', hostId: 'local', kind: 'folder', path: dir, displayName: 'demo', project: 'demo', branch: '' },
    reviewMode: 'code',
    reviewScope: 'auto',
    targetRound: 1,
    scopeToken: 'tok-1'
  })
  assert.equal(plan.eligible, false, 'upgraded followLatest model invalidates previous codex report so nothing eligible remains to carry forward')
  assert.deepEqual(plan.rerunSlots, ['codex', 'claude'])
}))

test('catalog SQLite preserves isDefault/defaultEffort/configuredModels and ignores sparse trailing Devin row overwrite', async () => isolated(async (dir) => {
  delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const cacheHome = path.join(dir, 'cache')
  fs.mkdirSync(path.join(cacheHome, 'orca'), { recursive: true })
  const dbPath = path.join(cacheHome, 'orca', 'agent-model-catalog.db')

  const codexWithDefault = JSON.stringify({
    agent: 'codex',
    discovered: {
      models: [
        { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', isDefault: true, defaultEffort: 'ultra', efforts: [{ value: 'high' }, { value: 'ultra' }], serviceTiers: [{ value: 'priority', label: 'Fast' }] },
        { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', isDefault: false, efforts: [{ value: 'high' }] }
      ]
    }
  })
  const codexTrailingWithoutDefault = JSON.stringify({
    agent: 'codex',
    discovered: {
      models: [
        { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', isDefault: false, efforts: [{ value: 'high' }, { value: 'ultra' }], serviceTiers: [{ value: 'priority', label: 'Fast' }] },
        { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', isDefault: false, efforts: [{ value: 'high' }] }
      ]
    }
  })
  const piRow = JSON.stringify({
    agent: 'pi',
    configured: { modelId: 'xiaomi-token-plan-cn/mimo-v2.6-pro' },
    discovered: {
      models: [
        { id: 'xiaomi-token-plan-cn/mimo-v2.6-flash', label: 'MiMo-V2.6-Flash', efforts: [{ value: 'high' }] },
        { id: 'xiaomi-token-plan-cn/mimo-v2.6-pro', label: 'MiMo-V2.6-Pro', efforts: [{ value: 'high' }] }
      ]
    }
  })
  const devinFullRow = JSON.stringify({
    agent: 'devin',
    discovered: {
      models: [
        { id: 'claude-fable-5-2-high', label: 'Claude Fable 5.2 High' },
        { id: 'claude-fable-5-2-max', label: 'Claude Fable 5.2 Max' },
        { id: 'gpt-6-3-astra-high', label: 'GPT-6.3 Astra High' },
        { id: 'gpt-6-3-astra-max', label: 'GPT-6.3 Astra Max' },
        { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon High' },
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon High' },
        { id: 'grok-4-6-high', label: 'Grok 4.6 High' },
        { id: 'grok-4-7-high', label: 'Grok 4.7 High' }
      ]
    }
  })
  const devinSparseTrailingRow = JSON.stringify({
    agent: 'devin',
    discovered: {
      models: [
        { id: 'swe-2-flash-medium', label: 'SWE-2 Flash Medium' },
        { id: 'swe-1-6-slow', label: 'SWE-1.6 Slow' }
      ]
    }
  })

  const sqlEsc = (s: string) => s.replace(/'/g, "''")
  execFileSync('sqlite3', [
    dbPath,
    `CREATE TABLE rows(seq INTEGER, value TEXT);
     INSERT INTO rows VALUES (1, '${sqlEsc(codexWithDefault)}');
     INSERT INTO rows VALUES (2, '${sqlEsc(codexTrailingWithoutDefault)}');
     INSERT INTO rows VALUES (3, '${sqlEsc(piRow)}');
     INSERT INTO rows VALUES (4, '${sqlEsc(devinFullRow)}');
     INSERT INTO rows VALUES (5, '${sqlEsc(devinSparseTrailingRow)}');`
  ])

  const cat = discoverCatalog(false, cacheHome, 2000)
  assert.equal(cat.agents.codex[0]?.id, 'gpt-6.3-astra')
  assert.equal(cat.agents.codex[0]?.isDefault, true, 'isDefault preserved across trailing metadata-less row')
  assert.equal(cat.agents.codex[0]?.defaultEffort, 'ultra', 'defaultEffort preserved across trailing row')
  assert.equal(cat.configuredModels?.pi, 'xiaomi-token-plan-cn/mimo-v2.6-pro')

  // Sparse trailing Devin row must NOT overwrite full earlier row
  assert.equal(cat.devinSource, 'orca-cache')
  const google = cat.devinVendors.find((v) => v.vendor === 'Google')
  const grok = cat.devinVendors.find((v) => v.vendor === 'Grok')
  assert.equal(google?.models[0]?.family, 'Gemini 4 Neon', 'Google vendor sorted newest flagship first')
  assert.equal(grok?.models[0]?.family, 'Grok 4.7', 'Grok vendor sorted newest first')
}))

test('worker mirror sync, legacy config preservation, extra-slot ranking, and Devin launch hook resolution', async () => isolated(async (dir) => {
  delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  const cacheHome = path.join(dir, 'cache')
  fs.mkdirSync(path.join(cacheHome, 'orca'), { recursive: true })
  const dbPath = path.join(cacheHome, 'orca', 'agent-model-catalog.db')
  const sqlEsc = (s: string) => s.replace(/'/g, "''")

  const writeCodexRow = (modelId: string, label: string) => {
    const row = JSON.stringify({
      agent: 'codex',
      discovered: {
        models: [
          { id: modelId, label, isDefault: true, efforts: [{ value: 'high' }, { value: 'ultra' }], serviceTiers: [{ value: 'priority', label: 'Fast' }] },
          { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: [{ value: 'high' }, { value: 'ultra' }], serviceTiers: [{ value: 'priority', label: 'Fast' }] }
        ]
      }
    })
    execFileSync('sqlite3', [
      dbPath,
      `CREATE TABLE IF NOT EXISTS rows(seq INTEGER, value TEXT); DELETE FROM rows; INSERT INTO rows VALUES (1, '${sqlEsc(row)}');`
    ])
  }

  writeCodexRow('gpt-6.3-astra', 'GPT-6.3-Astra')

  // 1. Legacy config (followLatest omitted) MUST stay pinned untouched!
  const legacyCfg = createDefaultConfig()
  legacyCfg.agents.codex = { model: 'gpt-6.2-astra', effort: 'high' }
  legacyCfg.agents.devin = { vendor: 'Claude', family: 'Claude Opus 5.5', model: 'claude-opus-5-5-high', fast: false }
  writeConfig(legacyCfg, 'missing')

  const host = mockHost()
  const worker = await mountWorker(workerMod, { host })
  const state1 = await worker.request('cr.getState')
  assert.equal(state1.config.agents.codex.model, 'gpt-6.2-astra', 'legacy pinned codex stays pinned')
  assert.equal(state1.config.agents.codex.followLatest, undefined)
  assert.equal(state1.config.agents.devin.model, 'claude-opus-5-5-high', 'legacy pinned devin stays pinned')

  // 2. Reject literal '__latest__' when followLatest is not enabled
  await assert.rejects(
    worker.request('cr.setAgentModel', { expectedRevision: state1.revision, agent: 'codex', model: '__latest__', effort: 'high' }),
    /concrete model ID required/i
  )

  // 3. Switch codex to followLatest: true -> stores concrete model mirror + followLatest: true
  const state2 = await worker.request('cr.setAgentModel', {
    expectedRevision: state1.revision,
    agent: 'codex',
    model: 'gpt-6.2-astra',
    effort: 'ultra',
    speed: 'fast',
    fast: true,
    serviceTier: 'priority',
    followLatest: true
  })
  assert.equal(state2.config.agents.codex.model, 'gpt-6.3-astra')
  assert.equal(state2.config.agents.codex.followLatest, true)
  assert.equal(state2.config.agents.codex.serviceTier, 'priority')
  const rawOnDisk1 = JSON.parse(fs.readFileSync(getConfigPath(), 'utf8'))
  validateConfigObject(rawOnDisk1)
  assert.equal(rawOnDisk1.agents.codex.model, 'gpt-6.3-astra')
  assert.equal(rawOnDisk1.agents.codex.followLatest, true)

  // 4. Catalog upgrades to gpt-6.4-astra -> cr.refreshCatalog updates BOTH memory and disk concrete mirror!
  writeCodexRow('gpt-6.4-astra', 'GPT-6.4-Astra')
  const state3 = await worker.request('cr.refreshCatalog')
  assert.equal(state3.config.agents.codex.model, 'gpt-6.4-astra')
  assert.equal(state3.config.agents.codex.effort, 'ultra')
  assert.equal(state3.config.agents.codex.serviceTier, 'priority')
  assert.equal(state3.config.agents.codex.followLatest, true)
  const rawOnDisk2 = JSON.parse(fs.readFileSync(getConfigPath(), 'utf8'))
  assert.equal(rawOnDisk2.agents.codex.model, 'gpt-6.4-astra', 'disk concrete mirror updated for external /cr readers')
  assert.equal(rawOnDisk2.agents.devin.model, 'claude-opus-5-5-high', 'legacy pinned devin still untouched on disk')

  // 5. Extra slot (+) picks next-newest distinct model with followLatest omitted (false)
  const extra = pickDistinctChoiceForNewSlot('codex', state3.config, state3.catalog)
  assert.equal(extra.model, 'gpt-6.2-astra')
  assert.equal(extra.followLatest, undefined)

  // 6. Preset balanced/deep track followLatest dynamically against live catalog
  const appliedDeep = await worker.request('cr.applyPreset', { expectedRevision: state3.revision, preset: 'deep' })
  assert.equal(appliedDeep.snapshot.config.agents.codex.model, 'gpt-6.4-astra')
  assert.equal(appliedDeep.snapshot.config.agents.codex.followLatest, true)
  assert.equal(appliedDeep.snapshot.config.agents.devin.followLatest, true)
  assert.equal(appliedDeep.snapshot.config.agents.devin.family, 'Claude Fable 5.2')

  // 7. normalizeConfig preserves followLatest: true and strips false
  const norm = normalizeConfig({
    agents: {
      codex: { model: 'gpt-6.3-astra', effort: 'high', followLatest: true },
      claude: { model: 'claude-opus-5-5', effort: 'high', followLatest: false }
    }
  })
  assert.equal(norm.agents.codex.followLatest, true)
  assert.equal('followLatest' in norm.agents.claude, false)
  assert.equal(readConfigFile().config.agents.codex.model, 'gpt-6.4-astra')

  await worker.deactivate()
}))
