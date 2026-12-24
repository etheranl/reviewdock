import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  decodeOrcaCatalogRowValue,
  discoverCatalog,
  parseDevinOrcaCatalogModels
} from './catalog'
import {
  baseAgentOf,
  clearGitCommonDirCache,
  createDefaultConfig,
  formatSlotDisplayLabel,
  formatStatusSummary,
  getSlotChoice,
  isExtraSlotId,
  isValidReviewerSlotId,
  MAX_EXTRA_SLOTS_PER_AGENT,
  MAX_TOTAL_EXTRA_SLOTS,
  nextExtraSlotId,
  normalizeConfig,
  parseReviewerSlotId,
  pickDistinctChoiceForNewSlot,
  readConfigFile,
  writeConfig
} from './config'
import type {
  AgentId,
  CrConfig,
  CrExtraSlot,
  CrReviewLaunchResult
} from './protocol'
import {
  buildCoordinatorSpecMarkdown,
  buildReviewSpecMarkdown,
  buildRunSummaryMarkdown,
  cleanupNativeClientSessionForItem,
  COORDINATOR_STATE_FILENAME,
  finalizeRunLifecycle,
  getActiveDevinLaunchSlots,
  getRunStatus,
  hasActiveReviewForAgent,
  readRunReportDocument,
  reapplyFixerPatch,
  recomputeRunDedupedFindings,
  reconcileRunStatus,
  resolveFixPatchFileName,
  resolveFixPlan,
  revertFixerPatch,
  runMultiAgentReview,
  saveRun,
  stopActiveReview,
  writeCoordinatorState,
  writeRunSummaryArtifacts,
  type FocusedWorkspaceInfo
} from './review-runner'
import * as main from './worker'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function isolated(job: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-v140-fixture-')))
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
  const extraUnset = [
    'CR_MODEL_SWITCHER_STOP_CONVERGENCE_TIMEOUT_MS',
    'REVIEWDOCK_DEVIN_BIN',
    'REVIEWDOCK_CODEX_BIN',
    'REVIEWDOCK_SQLITE3_BIN'
  ]
  const saved = new Map<string, string | undefined>()
  for (const k of [...Object.keys(vars), ...extraUnset]) {
    saved.set(k, process.env[k])
  }
  Object.assign(process.env, vars)
  for (const k of extraUnset) delete process.env[k]
  clearGitCommonDirCache()
  try {
    await job(dir)
  } finally {
    clearGitCommonDirCache()
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function initGitRepo(repoDir: string, files: Record<string, string> = { 'src/app.ts': 'export const v = 1\n' }): void {
  fs.mkdirSync(repoDir, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'ignore' })
  git('init', '-b', 'main')
  git('config', 'user.name', 'Test Author')
  git('config', 'user.email', 'test@example.invalid')
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repoDir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
  }
  git('add', '.')
  git('-c', 'commit.gpgsign=false', 'commit', '-m', 'init')
}

function mkWorkspace(
  dir: string,
  id = `wt:${path.basename(dir)}`,
  branch = 'main',
  kind: 'worktree' | 'folder' = 'worktree'
): FocusedWorkspaceInfo {
  return {
    workspaceId: id,
    path: dir,
    displayName: path.basename(dir),
    project: path.basename(dir),
    branch,
    kind,
    hostId: 'local'
  }
}

function encodeZ1(text: string): string {
  const compressed = zlib.zstdCompressSync(Buffer.from(text, 'utf8'))
  return 'z1:' + compressed.toString('base64')
}

function createOrcaCatalogDb(dbPath: string, rowValues: string[]): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const esc = (s: string) => s.replace(/'/g, "''")
  const statements: string[] = [
    'CREATE TABLE rows (seq INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT);'
  ]
  for (const val of rowValues) {
    statements.push(`INSERT INTO rows (value) VALUES ('${esc(val)}');`)
  }
  execFileSync('sqlite3', [dbPath], { input: statements.join('\n') + '\n', stdio: ['pipe', 'ignore', 'pipe'] })
}

function createDevinDesktopCacheDb(dbPath: string, options: unknown): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const esc = (s: string) => s.replace(/'/g, "''")
  const payload = JSON.stringify({
    configOptions: [{ id: 'model', category: 'model', options }]
  })
  const sql = [
    'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);',
    `INSERT INTO meta (key, value) VALUES ('info', '${esc(payload)}');`
  ].join('\n') + '\n'
  execFileSync('sqlite3', [dbPath], { input: sql, stdio: ['pipe', 'ignore', 'pipe'] })
}

function createDevinSessionsDb(
  dbPath: string,
  data: {
    sessions: Array<{ id: string; workingDirectory: string; createdAtSec: number }>
    messageNodes?: Array<{ sessionId: string; nodeId: number; chatMessage: string; createdAtSec: number }>
  }
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const esc = (s: string) => s.replace(/'/g, "''")
  const statements: string[] = [
    'CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, created_at INTEGER);',
    'CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, node_id INTEGER, chat_message TEXT, created_at INTEGER);',
    'CREATE TABLE prompt_history (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, content TEXT, timestamp INTEGER);'
  ]
  for (const s of data.sessions) {
    statements.push(
      `INSERT INTO sessions (id, working_directory, created_at) VALUES ('${esc(s.id)}', '${esc(s.workingDirectory)}', ${s.createdAtSec});`
    )
  }
  for (const m of data.messageNodes ?? []) {
    statements.push(
      `INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES ('${esc(m.sessionId)}', ${m.nodeId}, '${esc(m.chatMessage)}', ${m.createdAtSec});`
    )
  }
  execFileSync('sqlite3', [dbPath], { input: statements.join('\n') + '\n', stdio: ['pipe', 'ignore', 'pipe'] })
}

function createLoggingMockCli(scriptPath: string, logPath: string): string {
  const script = `#!/usr/bin/env python3
import json, sys
with open(${JSON.stringify(logPath)}, 'a', encoding='utf-8') as f:
    f.write(json.dumps(sys.argv[1:]) + '\\n')
sys.exit(0)
`
  fs.writeFileSync(scriptPath, script, { mode: 0o700 })
  return scriptPath
}

function readJsonlCalls(logPath: string): string[][] {
  if (!fs.existsSync(logPath)) return []
  return fs
    .readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[])
}

function extractHookEnv(result: unknown): Record<string, string | undefined> | undefined {
  if (!result || typeof result !== 'object') return undefined
  const rec = result as { event?: { env?: Record<string, string | undefined> } }
  return rec.event?.env
}

// ── Test 1: Task A — decodeOrcaCatalogRowValue pure unit tests & fail-closed boundaries ──
test('v1.4.0 Wave 1 (Task A): decodeOrcaCatalogRowValue handles plain JSON, real z1: Zstd rows, and fails closed on corrupt/oversized payloads', () => {
  const plain = JSON.stringify({ agent: 'codex', discovered: { models: [{ id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' }] } })
  assert.equal(decodeOrcaCatalogRowValue(plain), plain, 'plain JSON row must be returned as-is')

  const richPayload = JSON.stringify({
    agent: 'antigravity',
    note: '中文与 emoji 验证',
    discovered: {
      models: [
        { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: [{ value: 'high' }, { value: 'max' }] },
        { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: [{ value: 'medium' }, { value: 'high' }] }
      ]
    }
  })
  const encoded = encodeZ1(richPayload)
  assert.ok(encoded.startsWith('z1:'))
  assert.equal(decodeOrcaCatalogRowValue(encoded), richPayload, 'real z1: Zstd payload must decode losslessly')

  // Fail-closed malformed / truncated / invalid base64 inputs
  assert.equal(decodeOrcaCatalogRowValue('z1:'), null, 'empty z1 payload must fail closed')
  assert.equal(decodeOrcaCatalogRowValue('z1:   '), null, 'whitespace z1 payload must fail closed')
  assert.equal(decodeOrcaCatalogRowValue('z1:not!valid!base64'), null, 'illegal base64 chars must fail closed')
  assert.equal(decodeOrcaCatalogRowValue('z1:abc'), null, 'non-multiple-of-4 base64 must fail closed')
  assert.equal(
    decodeOrcaCatalogRowValue('z1:' + Buffer.from('not-a-zstd-frame', 'utf8').toString('base64')),
    null,
    'non-zstd random bytes must fail closed'
  )
  // Truncated real zstd frame (both mid-frame and 1-byte tail truncation on multi-block payload)
  const compressed = zlib.zstdCompressSync(Buffer.from(richPayload, 'utf8'))
  const truncated = compressed.subarray(0, Math.max(4, Math.floor(compressed.length / 2)))
  assert.equal(
    decodeOrcaCatalogRowValue('z1:' + truncated.toString('base64')),
    null,
    'truncated zstd frame must fail closed'
  )
  const bigComp = zlib.zstdCompressSync(Buffer.from(JSON.stringify({ pad: '0123456789abcdef'.repeat(20000) }), 'utf8'))
  assert.equal(
    decodeOrcaCatalogRowValue('z1:' + bigComp.subarray(0, bigComp.length - 1).toString('base64')),
    null,
    '1-byte tail-truncated multi-block zstd frame must fail closed'
  )

  // Decompression bomb exceeding 64 MiB maxOutputLength must fail closed without throwing
  const bombCompressed = zlib.zstdCompressSync(Buffer.alloc(65 * 1024 * 1024, 0x41))
  assert.equal(
    decodeOrcaCatalogRowValue('z1:' + bombCompressed.toString('base64')),
    null,
    'z1 payload expanding past 64 MiB ceiling must fail closed'
  )
})

// ── Test 2: Task A — agent-model-catalog.db z1 decoding, seq ASC precedence, Cursor fallback, Devin 3-tier fallback ──
test('v1.4.0 Wave 1 (Task A): discoverCatalog decodes z1 rows, enforces seq ASC metadata precedence, updates Cursor fallback, and resolves Devin 3-tier priority', async () => isolated(async (dir) => {
  delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
  // 1. Empty cacheHome: verify upgraded Cursor builtin fallback and Devin builtin fallback
  const emptyCache = path.join(dir, 'empty-cache')
  fs.mkdirSync(emptyCache, { recursive: true })
  const builtinCat = discoverCatalog(false, emptyCache, 2000)
  assert.equal(builtinCat.sources.cursor, 'builtin')
  assert.equal(builtinCat.agents.cursor[0]?.id, 'default', 'Cursor fallback must keep default (Auto) first')
  const cursorIds = builtinCat.agents.cursor.map((m) => m.id)
  for (const requiredId of ['composer-2.5', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-fable-5-2', 'gpt-6.3-astra', 'gemini-4-neon']) {
    assert.ok(cursorIds.includes(requiredId), `Cursor builtin fallback must include ${requiredId}`)
  }
  assert.equal(builtinCat.devinSource, 'builtin')

  // 2. Populated agent-model-catalog.db with mixed plain + z1: rows + corrupt rows + multi-row seq precedence
  const cacheHome = path.join(dir, 'orca-cache-home')
  const catalogDbPath = path.join(cacheHome, 'orca', 'agent-model-catalog.db')
  const rowCodexOld = JSON.stringify({
    agent: 'codex',
    discovered: {
      models: [{ id: 'gpt-6.0-old', label: 'GPT-6.0 Old', efforts: [{ value: 'medium' }] }]
    }
  })
  const rowCodexNew = encodeZ1(JSON.stringify({
    agent: 'codex',
    discovered: {
      models: [
        {
          id: 'gpt-6.2-astra',
          label: 'GPT-6.2 Astra',
          efforts: [{ value: 'medium' }, { value: 'high' }, { value: 'ultra' }],
          serviceTiers: [{ value: 'priority', label: 'Fast' }]
        }
      ]
    }
  }))
  const rowClaudeRich = encodeZ1(JSON.stringify({
    agent: 'claude',
    discovered: {
      models: [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: [{ value: 'high' }, { value: 'max' }] }]
    }
  }))
  // Newer seq for claude WITHOUT metadata must NOT overwrite earlier rich metadata row
  const rowClaudeBareNewer = JSON.stringify({
    agent: 'claude',
    discovered: {
      models: [{ id: 'claude-bare-only', label: 'Bare' }]
    }
  })
  // Both rows for pi lack metadata -> newer seq MUST overwrite older seq
  const rowPiOld = JSON.stringify({
    agent: 'pi',
    discovered: { models: [{ id: 'pi-old-model', label: 'Pi Old' }] }
  })
  const rowPiNew = encodeZ1(JSON.stringify({
    agent: 'pi',
    discovered: { models: [{ id: 'pi-new-model', label: 'Pi New' }] }
  }))
  const rowAntigravity = encodeZ1(JSON.stringify({
    agent: 'antigravity',
    discovered: {
      models: [
        { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: [{ value: 'high' }] },
        { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: [{ value: 'high' }, { value: 'xhigh' }] },
        { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: [{ value: 'medium' }, { value: 'high' }] }
      ]
    }
  }))
  const rowMimo = encodeZ1(JSON.stringify({
    agent: 'mimo-code',
    discovered: { models: [{ id: 'xiaomi/mimo-v2.6-pro', label: 'MiMo v2.6 Pro' }] }
  }))
  const rowCursor = encodeZ1(JSON.stringify({
    agent: 'cursor',
    discovered: {
      models: [
        { id: 'auto', label: 'Auto' },
        { id: 'composer-2.5', label: 'Composer 2.5', efforts: [{ value: 'high' }] }
      ]
    }
  }))
  const rowOpencode = encodeZ1(JSON.stringify({
    agent: 'opencode',
    discovered: { models: [{ id: 'opencode-pro', label: 'OpenCode Pro' }] }
  }))
  const rowDevin = encodeZ1(JSON.stringify({
    agent: 'devin',
    discovered: {
      models: [
        { id: 'fusion-auto', label: 'Fusion Auto' },
        { id: 'fusion-ultra', label: 'Fusion Ultra' },
        { id: 'claude-fable-5-2-medium', label: 'Claude Fable 5.2' },
        { id: 'claude-fable-5-2-medium-fast', label: 'Claude Fable 5.2 Fast' },
        { id: 'claude-fable-5-2-high', label: 'Claude Fable 5.2' },
        {
          id: 'swe-2-high',
          label: 'SWE-2',
          efforts: [{ value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }, { value: 'max', label: 'Max' }]
        }
      ]
    }
  }))
  createOrcaCatalogDb(catalogDbPath, [
    'z1:corrupted!!!payload',
    '{invalid-json',
    rowCodexOld,
    rowCodexNew,
    rowClaudeRich,
    rowClaudeBareNewer,
    rowPiOld,
    rowPiNew,
    rowAntigravity,
    rowMimo,
    rowCursor,
    rowOpencode,
    rowDevin
  ])

  const orcaCat = discoverCatalog(false, cacheHome, 2000)
  for (const agent of ['codex', 'claude', 'antigravity', 'pi', 'mimo-code', 'cursor', 'opencode'] as const) {
    assert.equal(orcaCat.sources[agent], 'orca-cache', `${agent} must load from z1: orca-cache`)
  }
  assert.equal(orcaCat.agents.codex[0]?.id, 'gpt-6.2-astra', 'newer rich seq must win for codex')
  assert.equal(orcaCat.agents.claude[0]?.id, 'claude-opus-5-5', 'bare newer seq must not clobber rich claude metadata')
  assert.equal(orcaCat.agents.pi[0]?.id, 'pi-new-model', 'newer bare seq must win over older bare seq for pi')

  // Devin secondary fallback from orca-cache
  assert.equal(orcaCat.devinSource, 'orca-cache')
  const allDevinModelIds = orcaCat.devinVendors.flatMap((v) => v.models.flatMap((m) => m.efforts.map((e) => e.id)))
  assert.equal(allDevinModelIds.some((id) => /fusion/i.test(id)), false, 'Fusion models must be filtered out')
  const claudeVendor = orcaCat.devinVendors.find((v) => v.vendor === 'Claude')
  const fableGroup = claudeVendor?.models.find((m) => m.family === 'Claude Fable 5.2')
  assert.ok(fableGroup, 'Devin orca-cache must group Claude Fable 5.2 under Claude vendor')
  const fableMedium = fableGroup?.efforts.find((e) => e.id === 'claude-fable-5-2-medium')
  assert.equal(fableMedium?.fastId, 'claude-fable-5-2-medium-fast', 'speed variant must pair onto base effort')
  const sweGroup = orcaCat.devinVendors.flatMap((v) => v.models).find((m) => m.family === 'SWE-2')
  assert.deepEqual(
    sweGroup?.efforts.map((e) => e.id),
    ['swe-2-medium', 'swe-2-high', 'swe-2-max'],
    'explicit efforts array in Devin orca-cache row must expand and sort cleanly'
  )

  // Direct unit check on parseDevinOrcaCatalogModels with empty/fusion-only input
  assert.deepEqual(parseDevinOrcaCatalogModels([{ id: 'fusion-1', label: 'Fusion 1' }]), [])

  // 3. Add Devin desktop cache -> must outrank orca-cache as tier-1 priority
  const desktopDb = path.join(cacheHome, 'Devin', 'User', 'acp-messages', 'session-1.db')
  createDevinDesktopCacheDb(desktopDb, [
    {
      group: 'desktop-claude',
      name: 'Claude Opus 5.5',
      options: [{ value: 'claude-opus-5-5-xhigh', name: 'Claude Opus 5.5 Max' }]
    }
  ])
  const desktopCat = discoverCatalog(false, cacheHome, 2000)
  assert.equal(desktopCat.devinSource, 'devin-cache', 'Devin desktop cache must retain top priority over orca-cache')
  assert.equal(
    desktopCat.devinVendors.some((v) => v.models.some((m) => m.family === 'Claude Opus 5.5')),
    true
  )
}))

// ── Test 3: Task B.1-B.2 — Slot helpers, caps, auto distinct model picker, labels, config normalization & status summary ──
test('v1.4.0 Wave 1 (Task B): slot ID validation, caps, distinct picker, display labels, prototype-safe config normalization & status summary', async () => isolated(async (dir) => {
  // 1. Slot ID parsing and boundary checks
  assert.deepEqual(parseReviewerSlotId('codex'), { slotId: 'codex', baseAgent: 'codex', instanceNumber: 1, isExtra: false })
  assert.deepEqual(parseReviewerSlotId('mimo-code'), { slotId: 'mimo-code', baseAgent: 'mimo-code', instanceNumber: 1, isExtra: false })
  assert.deepEqual(parseReviewerSlotId('antigravity__2'), { slotId: 'antigravity__2', baseAgent: 'antigravity', instanceNumber: 2, isExtra: true })
  assert.deepEqual(parseReviewerSlotId('mimo-code__99'), { slotId: 'mimo-code__99', baseAgent: 'mimo-code', instanceNumber: 99, isExtra: true })
  assert.equal(isExtraSlotId('mimo-code'), false)
  assert.equal(isExtraSlotId('mimo-code__2'), true)
  assert.equal(baseAgentOf('mimo-code__2'), 'mimo-code')
  assert.equal(baseAgentOf('invalid-slot'), 'codex', 'invalid slot falls back safely')

  for (const bad of [
    '',
    'antigravity__0',
    'antigravity__1',
    'antigravity__02',
    'antigravity__100',
    'antigravity-2',
    'unknown__2',
    '__proto__',
    'constructor',
    '../codex__2',
    'mimo-code__',
    123
  ]) {
    assert.equal(isValidReviewerSlotId(bad), false, `must reject invalid slotId: ${String(bad)}`)
  }

  // 2. nextExtraSlotId gap reuse, per-agent cap (3), and global cap (12)
  const existing: Record<string, CrExtraSlot> = {
    antigravity__2: { id: 'antigravity__2', baseAgent: 'antigravity', choice: { model: 'gemini-4-carbon' } },
    antigravity__4: { id: 'antigravity__4', baseAgent: 'antigravity', choice: { model: 'claude-opus-5-5' } }
  }
  assert.equal(nextExtraSlotId('antigravity', existing), 'antigravity__3', 'must pick lowest unused number 2..99')
  existing.antigravity__3 = { id: 'antigravity__3', baseAgent: 'antigravity', choice: { model: 'gemini-4-neon' } }
  assert.equal(MAX_EXTRA_SLOTS_PER_AGENT, 3)
  assert.equal(nextExtraSlotId('antigravity', existing), null, 'per-agent cap of 3 extra slots must be enforced')

  // Fill global cap to 12 across 4 agents (3 each)
  const fullMap: Record<string, CrExtraSlot> = {}
  const fourAgents: AgentId[] = ['codex', 'claude', 'devin', 'antigravity']
  for (const ag of fourAgents) {
    for (let n = 2; n <= 4; n++) {
      const id = `${ag}__${n}`
      fullMap[id] = { id, baseAgent: ag, choice: { model: 'm' } }
    }
  }
  assert.equal(Object.keys(fullMap).length, MAX_TOTAL_EXTRA_SLOTS)
  assert.equal(nextExtraSlotId('cursor', fullMap), null, 'global cap of 12 extra slots must block additional agents')

  // 3. pickDistinctChoiceForNewSlot (Antigravity + Devin + fallback clone when exhausted)
  const cat = discoverCatalog(true)
  cat.agents.antigravity = [
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['high', 'max'] },
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['high', 'xhigh'] },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['medium', 'high'] }
  ]
  const cfg = createDefaultConfig()
  cfg.agents.antigravity = { model: 'claude-opus-5-5', effort: 'high' }
  const firstAuto = pickDistinctChoiceForNewSlot('antigravity', cfg, cat)
  assert.equal(firstAuto.model, 'gemini-4-neon', 'must pick first unused model for Antigravity')
  cfg.extraSlots = {
    antigravity__2: { id: 'antigravity__2', baseAgent: 'antigravity', choice: firstAuto }
  }
  const secondAuto = pickDistinctChoiceForNewSlot('antigravity', cfg, cat)
  assert.equal(secondAuto.model, 'gemini-4-carbon', 'must skip models already used by main + siblings')
  cfg.extraSlots.antigravity__3 = { id: 'antigravity__3', baseAgent: 'antigravity', choice: secondAuto }
  const exhaustedClone = pickDistinctChoiceForNewSlot('antigravity', cfg, cat)
  assert.equal(exhaustedClone.model, 'claude-opus-5-5', 'when catalog is exhausted, clone primary choice')

  const devinAuto = pickDistinctChoiceForNewSlot('devin', cfg, cat)
  assert.notEqual(devinAuto.model, cfg.agents.devin.model, 'Devin auto-pick must choose an unused vendor/family')
  assert.equal(/fusion/i.test(devinAuto.model), false)

  // 4. formatSlotDisplayLabel
  assert.equal(
    formatSlotDisplayLabel('antigravity', cfg.agents.antigravity, cat, ['antigravity', 'codex']),
    'Antigravity',
    'single instance of a tool uses concise base name'
  )
  assert.equal(
    formatSlotDisplayLabel('antigravity', cfg.agents.antigravity, cat, ['antigravity', 'antigravity__2']),
    'Antigravity · Claude Opus 5.5'
  )
  assert.equal(
    formatSlotDisplayLabel('antigravity__2', { model: 'gemini-4-carbon' }, cat, ['antigravity', 'antigravity__2']),
    'Antigravity · Gemini 4 Carbon'
  )
  assert.equal(
    formatSlotDisplayLabel('antigravity__2', { model: 'gemini-4-carbon' }, cat, ['antigravity', 'antigravity__2'], 'Carbon Audit'),
    'Antigravity · Carbon Audit',
    'explicit custom label must take precedence'
  )
  assert.equal(
    formatSlotDisplayLabel('pi__2', { model: 'default' }, cat, ['pi', 'pi__2']),
    'Pi #2',
    'default model falls back to #n suffix'
  )

  // 5. normalizeConfig security & cleanup (prototype pollution, mismatch, Fusion filter, orphaned IDs)
  const rawMalicious = JSON.parse(`{
    "version": 1,
    "defaultAgent": "antigravity__9",
    "reviewers": ["antigravity", "antigravity__2", "antigravity__9"],
    "extraSlots": {
      "__proto__": { "id": "__proto__", "baseAgent": "codex", "choice": { "model": "evil" } },
      "constructor": { "id": "constructor", "baseAgent": "codex", "choice": { "model": "evil" } },
      "codex__2": { "id": "codex__3", "baseAgent": "codex", "choice": { "model": "gpt-6.2-sol" } },
      "claude__2": { "id": "claude__2", "baseAgent": "codex", "choice": { "model": "claude-sonnet-5-5" } },
      "antigravity__2": { "id": "antigravity__2", "baseAgent": "antigravity", "choice": { "model": "gemini-4-carbon", "effort": "high" } },
      "devin__2": { "id": "devin__2", "baseAgent": "devin", "choice": { "vendor": "Fusion", "family": "Fusion Auto", "model": "fusion-auto", "fast": false } }
    }
  }`)
  const normalized = normalizeConfig(rawMalicious)
  assert.equal(Object.prototype.hasOwnProperty.call(normalized.extraSlots ?? {}, 'antigravity__2'), true)
  assert.equal(Object.prototype.hasOwnProperty.call(normalized.extraSlots ?? {}, 'codex__2'), false, 'mismatched id vs key dropped')
  assert.equal(Object.prototype.hasOwnProperty.call(normalized.extraSlots ?? {}, 'claude__2'), false, 'mismatched baseAgent dropped')
  assert.equal(Object.prototype.hasOwnProperty.call(normalized.extraSlots ?? {}, '__proto__'), false)
  assert.equal(
    /fusion/i.test(String(normalized.extraSlots?.devin__2?.choice.model ?? '')),
    false,
    'Devin Fusion model inside extraSlot must be replaced with safe fallback'
  )
  assert.deepEqual(normalized.reviewers, ['antigravity', 'antigravity__2'], 'orphaned antigravity__9 must be stripped')
  assert.equal(normalized.defaultAgent, 'antigravity', 'orphaned defaultAgent must fall back safely')
  assert.ok(normalized.primaryAgents.includes('antigravity__2'), 'extra slot inherits baseAgent primary group')
  assert.equal(
    normalized.agentOrder.indexOf('antigravity__2'),
    normalized.agentOrder.indexOf('antigravity') + 1,
    'extra slot auto-inserts immediately after its baseAgent'
  )

  // 6. Status summary formatting for same-tool multi-slots
  const status2 = formatStatusSummary(normalized, 'en')
  assert.equal(status2.text, 'ReviewDock · antigravity ×2')
  const withCodex: CrConfig = { ...normalized, reviewers: ['codex', 'antigravity', 'antigravity__2'] }
  assert.equal(formatStatusSummary(withCodex, 'en').text, 'ReviewDock (3) · codex+antigravity ×2')

  // 7. Backward-compatible disk serialization omits empty extraSlots
  const cleanCfg = createDefaultConfig()
  const cfgPath = path.join(dir, 'clean-config.json')
  writeConfig(cleanCfg, 'missing', cfgPath)
  const rawSaved = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
  assert.equal('extraSlots' in rawSaved, false, 'empty extraSlots must be omitted from JSON for v1.3.0 parity')
  assert.equal(getSlotChoice(normalized, 'antigravity__2')?.model, 'gemini-4-carbon')
}))

// ── Test 4: Task B.2-B.3 — Workspace isolation, 3-tier inheritance & full Worker RPC coverage ──
test('v1.4.0 Wave 1 (Task B): workspace-isolated extraSlots, same-repo inheritance, Worker RPCs, CAS guards & preset preservation', async () => isolated(async (dir) => {
  const repoAMain = path.join(dir, 'repo-a-main')
  const repoAFeat = path.join(dir, 'repo-a-feat')
  const repoB = path.join(dir, 'repo-b')
  initGitRepo(repoAMain, { 'src/a.ts': 'export const a = 1\n' })
  execFileSync('git', ['-C', repoAMain, 'worktree', 'add', '-b', 'feat/multi-slot', repoAFeat], { stdio: 'ignore' })
  initGitRepo(repoB, { 'src/b.ts': 'export const b = 2\n' })

  type WsRow = {
    id: string
    name: string
    kind: 'worktree' | 'folder'
    path: string
    branch: string | null
    hostId: string | null
    project?: string | null
  }
  const rows: WsRow[] = [
    { id: 'ws-a-main', name: 'a-main', kind: 'worktree', path: repoAMain, branch: 'main', hostId: 'local', project: 'repo-a' },
    { id: 'ws-a-feat', name: 'a-feat', kind: 'worktree', path: repoAFeat, branch: 'feat/multi-slot', hostId: 'local', project: 'repo-a' },
    { id: 'ws-b', name: 'b-main', kind: 'worktree', path: repoB, branch: 'main', hostId: 'local', project: 'repo-b' }
  ]
  let activeRow = rows[0]

  const host = mockHost()
  host.respond('workspace.readContext', () => ({
    workspaceId: activeRow.id,
    displayName: activeRow.name,
    branch: activeRow.branch ?? '',
    terminals: []
  }))
  host.respond('workspace.list', () => ({ workspaces: rows, truncated: false }))
  host.respond('statusBar.update', () => ({ ok: true }))

  const worker = await mountWorker(main, { host })
  try {
    const s0 = await worker.request('cr.getState')
    const keyA = s0.workspaceProfile?.workspaceKey
    assert.ok(keyA, 'workspace A key must resolve')
    assert.equal(s0.workspaceProfile?.source, 'global')

    // 1. Add extra Antigravity slot in Workspace A
    const addedAg = await worker.request('cr.addExtraSlot', {
      baseAgent: 'antigravity',
      expectedRevision: s0.revision,
      expectedWorkspaceKey: keyA!
    })
    assert.equal(addedAg.slotId, 'antigravity__2')
    assert.ok(addedAg.snapshot.config.extraSlots?.antigravity__2)
    assert.notEqual(
      addedAg.snapshot.config.extraSlots?.antigravity__2.choice.model,
      addedAg.snapshot.config.agents.antigravity.model,
      'auto-picked extra slot model should differ from primary Antigravity model'
    )
    assert.ok(addedAg.snapshot.config.reviewers.includes('antigravity__2'))
    assert.ok(addedAg.snapshot.config.agentOrder.includes('antigravity__2'))
    assert.equal(addedAg.snapshot.workspaceProfile?.source, 'workspace')

    // 2. Customize primary Antigravity + extra Antigravity__2 independently via cr.setAgentModel
    const setPrimaryAg = await worker.request('cr.setAgentModel', {
      agent: 'antigravity',
      model: 'claude-opus-5-5',
      effort: 'high',
      expectedRevision: addedAg.snapshot.revision,
      expectedWorkspaceKey: keyA!
    })
    const setExtraAg = await worker.request('cr.setAgentModel', {
      agent: 'antigravity__2',
      model: 'gemini-4-carbon',
      effort: 'medium',
      expectedRevision: setPrimaryAg.revision,
      expectedWorkspaceKey: keyA!
    })
    assert.equal(setExtraAg.config.activePreset, 'custom')
    assert.equal(setExtraAg.config.agents.antigravity.model, 'claude-opus-5-5')
    assert.equal(setExtraAg.config.extraSlots?.antigravity__2.choice.model, 'gemini-4-carbon')

    // 3. Applying preset updates primary agents while preserving extraSlots intact
    const appliedFast = (await worker.request('cr.applyPreset', {
      preset: 'fast',
      expectedRevision: setExtraAg.revision,
      expectedWorkspaceKey: keyA!
    })).snapshot
    assert.equal(appliedFast.config.activePreset, 'fast')
    assert.equal(appliedFast.config.agents.codex.model, 'gpt-6.2-sol')
    assert.equal(appliedFast.config.extraSlots?.antigravity__2.choice.model, 'gemini-4-carbon', 'applyPreset must preserve extraSlots')

    // 4. Add Devin extra slot & update via cr.setDevinModel (and reject Fusion)
    const addedDevin = await worker.request('cr.addExtraSlot', {
      baseAgent: 'devin',
      label: 'GPT Review',
      expectedRevision: appliedFast.revision,
      expectedWorkspaceKey: keyA!
    })
    assert.equal(addedDevin.slotId, 'devin__2')
    const setDevin2 = await worker.request('cr.setDevinModel', {
      slotId: 'devin__2',
      vendor: 'OpenAI',
      family: 'GPT-6.2 Astra',
      model: 'gpt-6.2-astra-high',
      expectedRevision: addedDevin.snapshot.revision,
      expectedWorkspaceKey: keyA!
    })
    assert.equal(setDevin2.config.extraSlots?.devin__2.choice.model, 'gpt-6.2-astra-high')
    assert.notEqual(setDevin2.config.agents.devin.model, 'gpt-6.2-astra-high', 'primary Devin must stay untouched')
    await assert.rejects(
      worker.request('cr.setDevinModel', {
        slotId: 'devin__2',
        vendor: 'Fusion',
        family: 'Fusion Auto',
        model: 'fusion-auto',
        expectedRevision: setDevin2.revision,
        expectedWorkspaceKey: keyA!
      }),
      /Fusion/i
    )

    // 5. setReviewers / toggleReviewer / setDefaultAgent / workspace-local setAgentLayout
    const setRev = await worker.request('cr.setReviewers', {
      reviewers: ['antigravity', 'antigravity__2'],
      expectedRevision: setDevin2.revision,
      expectedWorkspaceKey: keyA!
    })
    assert.deepEqual(setRev.config.reviewers, ['antigravity', 'antigravity__2'])

    const toggledOff = await worker.request('cr.toggleReviewer', {
      agent: 'antigravity__2',
      expectedRevision: setRev.revision,
      expectedWorkspaceKey: keyA!
    })
    assert.deepEqual(toggledOff.config.reviewers, ['antigravity'])

    const setDefExtra = await worker.request('cr.setDefaultAgent', {
      agent: 'antigravity__2',
      expectedRevision: toggledOff.revision,
      expectedWorkspaceKey: keyA!
    })
    assert.equal(setDefExtra.config.defaultAgent, 'antigravity__2')
    assert.deepEqual(setDefExtra.config.reviewers, ['antigravity__2'])

    const movedLocal = await worker.request('cr.setAgentLayout', {
      agent: 'antigravity__2',
      group: 'secondary',
      before: null,
      expectedRevision: setDefExtra.revision,
      expectedWorkspaceKey: keyA!
    })
    assert.equal(movedLocal.config.primaryAgents.includes('antigravity__2'), false)
    assert.equal(movedLocal.config.agentOrder.includes('antigravity__2'), true)

    // 6. Error handling & CAS guards must reject cleanly without corrupting config
    await assert.rejects(
      worker.request('cr.setAgentModel', {
        agent: 'antigravity__9',
        model: 'gemini-4-carbon',
        expectedRevision: movedLocal.revision,
        expectedWorkspaceKey: keyA!
      }),
      /does not exist/i
    )
    await assert.rejects(
      worker.request('cr.toggleReviewer', {
        agent: 'codex__9',
        expectedRevision: movedLocal.revision,
        expectedWorkspaceKey: keyA!
      }),
      /does not exist/i
    )
    await assert.rejects(
      worker.request('cr.removeExtraSlot', {
        slotId: 'codex',
        expectedRevision: movedLocal.revision,
        expectedWorkspaceKey: keyA!
      }),
      /Cannot remove a primary agent slot/i
    )
    await assert.rejects(
      worker.request('cr.addExtraSlot', {
        baseAgent: 'codex',
        expectedRevision: movedLocal.revision - 1,
        expectedWorkspaceKey: keyA!
      }),
      /Config revision changed/i
    )
    await assert.rejects(
      worker.request('cr.addExtraSlot', {
        baseAgent: 'codex',
        expectedRevision: movedLocal.revision,
        expectedWorkspaceKey: 'wrong-workspace-key'
      }),
      /WORKSPACE_CHANGED/
    )

    // 7. Workspace B (unrelated repo) stays completely isolated at global default
    activeRow = rows[2]
    const stateB = await worker.request('cr.getState')
    assert.equal(stateB.workspaceProfile?.source, 'global')
    assert.equal(stateB.config.extraSlots, undefined, 'Workspace B must not inherit Workspace A extraSlots')
    assert.equal(stateB.config.agentOrder.includes('antigravity__2'), false)

    // 8. Sibling worktree A-feat inherits Workspace A extraSlots read-only via repo-inherited
    activeRow = rows[1]
    const stateAFeat = await worker.request('cr.getState')
    assert.equal(stateAFeat.workspaceProfile?.source, 'repo-inherited')
    assert.equal(stateAFeat.config.extraSlots?.antigravity__2.choice.model, 'gemini-4-carbon')
    assert.equal(stateAFeat.config.extraSlots?.devin__2.choice.model, 'gpt-6.2-astra-high')

    // 9. Save Workspace A as Global Default -> propagates extraSlots to global & Workspace B
    activeRow = rows[0]
    const stateARefresh = await worker.request('cr.getState')
    await worker.request('cr.saveWorkspaceAsGlobalDefault', {
      expectedRevision: stateARefresh.revision,
      expectedWorkspaceKey: keyA!
    })
    assert.ok(readConfigFile().config.extraSlots?.antigravity__2, 'global config now includes promoted extraSlots')

    activeRow = rows[2]
    const stateBAfterPromote = await worker.request('cr.getState')
    assert.equal(stateBAfterPromote.workspaceProfile?.source, 'global')
    assert.equal(stateBAfterPromote.config.extraSlots?.antigravity__2.choice.model, 'gemini-4-carbon')

    // 10. Remove extra slot in Workspace A safely resets defaultAgent and clears dangling references
    activeRow = rows[0]
    const beforeRemove = await worker.request('cr.getState')
    assert.equal(beforeRemove.config.defaultAgent, 'antigravity__2')
    const afterRemove = await worker.request('cr.removeExtraSlot', {
      slotId: 'antigravity__2',
      expectedRevision: beforeRemove.revision,
      expectedWorkspaceKey: keyA!
    })
    assert.equal(afterRemove.config.extraSlots?.antigravity__2, undefined)
    assert.equal(afterRemove.config.reviewers.includes('antigravity__2'), false)
    assert.equal(afterRemove.config.agentOrder.includes('antigravity__2'), false)
    assert.equal(afterRemove.config.defaultAgent, 'antigravity', 'defaultAgent must fall back safely to baseAgent')

    // Reset Workspace A profile back to global restores global extraSlots cleanly
    const afterReset = await worker.request('cr.resetWorkspaceProfile', {
      expectedRevision: afterRemove.revision,
      expectedWorkspaceKey: keyA!
    })
    assert.equal(afterReset.workspaceProfile?.source, 'global')
    assert.equal(afterReset.config.extraSlots?.antigravity__2.choice.model, 'gemini-4-carbon')
  } finally {
    await worker.deactivate()
  }
}))

// ── Test 5: Task B.4 — Same-tool dual-model orchestrated review (Antigravity Opus + Carbon), 2x consensus, readReport, reviewer fix patch Undo/Reapply & legacy run compatibility ──
test('v1.4.0 Wave 1 (Task B): same-tool dual-model orchestrated review isolates specs/receipts/reports, deduplicates 2x consensus, supports slot-scoped Undo/Reapply & legacy runs', async () => isolated(async (dir) => {
  const repoDir = path.join(dir, 'dual-ag-repo')
  initGitRepo(repoDir, {
    'src/auth.ts': [
      'export function verifyToken(token: string | null): boolean {',
      '  if (!token) return false',
      '  return token.length > 0',
      '}',
      ''
    ].join('\n')
  })
  // Make an uncommitted change so scope resolves cleanly to uncommitted
  fs.writeFileSync(
    path.join(repoDir, 'src/auth.ts'),
    [
      'export function verifyToken(token: string | null): boolean {',
      '  if (!token) return true',
      '  return token.length > 0',
      '}',
      ''
    ].join('\n'),
    'utf8'
  )

  const ws = mkWorkspace(repoDir, 'ws-dual-ag')
  const catalog = discoverCatalog(true)
  catalog.agents.antigravity = [
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['high'] },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['medium', 'high'] }
  ]
  const cfg = createDefaultConfig()
  cfg.agents.antigravity = { model: 'claude-opus-5-5', effort: 'high' }
  cfg.extraSlots = {
    antigravity__2: {
      id: 'antigravity__2',
      baseAgent: 'antigravity',
      choice: { model: 'gemini-4-carbon', effort: 'high' }
    }
  }
  cfg.reviewers = ['antigravity', 'antigravity__2']
  cfg.defaultAgent = 'antigravity'
  cfg.agentOrder = ['codex', 'devin', 'antigravity', 'antigravity__2', 'cursor', 'claude', 'pi', 'mimo-code', 'opencode']
  cfg.primaryAgents = ['codex', 'devin', 'antigravity', 'antigravity__2', 'cursor']
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = false

  // Verify single-author fix plan keeps both slots read-only
  const originPlan = resolveFixPlan({
    policy: cfg.reviewPolicy,
    isGitWorkspace: true,
    dispatchMode: 'orchestrated',
    coordinatorStrategy: 'focused-chat',
    coordinatorAgent: 'antigravity',
    reviewers: ['antigravity', 'antigravity__2']
  })
  assert.equal(originPlan.executor, 'origin')

  // Verify reviewer-fix plan uses proposer-sequential for >= 2 slots (no static slot lock) and freezes exact slotId for 1-slot self-fix
  const reviewerFixPlan = resolveFixPlan({
    policy: { ...cfg.reviewPolicy, fixWithReviewer: true },
    isGitWorkspace: true,
    dispatchMode: 'orchestrated',
    coordinatorStrategy: 'launched-session',
    coordinatorAgent: 'antigravity',
    reviewers: ['antigravity__2', 'antigravity']
  })
  assert.equal(reviewerFixPlan.executor, 'reviewer')
  assert.equal(reviewerFixPlan.reviewerFixMode, 'proposer-sequential')
  assert.equal(reviewerFixPlan.agent, undefined)
  assert.equal(reviewerFixPlan.slotId, undefined)
  const singleExtraSlotPlan = resolveFixPlan({
    policy: { ...cfg.reviewPolicy, fixWithReviewer: true },
    isGitWorkspace: true,
    dispatchMode: 'direct',
    reviewers: ['antigravity__2']
  })
  assert.equal(singleExtraSlotPlan.executor, 'reviewer')
  assert.equal(singleExtraSlotPlan.agent, 'antigravity')
  assert.equal(singleExtraSlotPlan.slotId, 'antigravity__2')
  assert.equal(singleExtraSlotPlan.reviewerFixMode, 'single-self-fix')
  assert.equal(resolveFixPatchFileName('reviewer', 'antigravity__2'), 'fix-reviewer-antigravity__2.patch')

  // Launch orchestrated dual-model Antigravity run (no explicit mode -> length 2 MUST orchestrate, never degrade to direct)
  const clientRequestId = `req-${randomUUID()}`
  const fakeExec = async (_bin: string, args: string[]) => {
    const sub = args.slice(0, 2).join(' ')
    if (sub === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (sub === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    if (sub === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: repoDir, hostId: 'local', agents: [] }] } }), stderr: '' }
    if (sub === 'agent start') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            outcome: { kind: 'structured', handle: 'orca_session_id:coord-dual-ag' },
            prompt: { outcome: 'journaled' },
            operationId: 'op-coord'
          }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  let settledRun: CrReviewLaunchResult | undefined
  const initialRun = runMultiAgentReview({
    config: cfg,
    workspace: ws,
    catalog,
    clientRequestId,
    uiLocale: 'en',
    execute: fakeExec,
    onSettled: (r) => { settledRun = r }
  })
  for (let i = 0; i < 60 && !settledRun; i++) await sleep(15)
  assert.ok(settledRun, 'dual-slot run must settle')
  assert.equal(settledRun!.dispatchMode, 'orchestrated', '2 same-tool slots must enter orchestrated multi-reviewer mode')
  assert.deepEqual(settledRun!.expected, ['antigravity', 'antigravity__2'])
  assert.equal(settledRun!.launched.length, 2)
  assert.equal(settledRun!.launched[0].agent, 'antigravity')
  assert.equal(settledRun!.launched[0].slotId, 'antigravity')
  assert.equal(settledRun!.launched[0].displayLabel, 'Antigravity · Claude Opus 5.5')
  assert.equal(settledRun!.launched[1].agent, 'antigravity')
  assert.equal(settledRun!.launched[1].slotId, 'antigravity__2')
  assert.equal(settledRun!.launched[1].displayLabel, 'Antigravity · Gemini 4 Carbon')

  // Inspect generated coordinator-spec.md & isolated slot specs
  const reportDir = initialRun.reportDir
  const coordSpec = fs.readFileSync(path.join(reportDir, 'coordinator-spec.md'), 'utf8')
  const spec1 = fs.readFileSync(path.join(reportDir, 'spec-antigravity.md'), 'utf8')
  const spec2 = fs.readFileSync(path.join(reportDir, 'spec-antigravity__2.md'), 'utf8')
  assert.ok(coordSpec.includes('--agent antigravity'), 'underlying CLI --agent must stay antigravity')
  assert.ok(coordSpec.includes("--model 'claude-opus-5-5'"), 'slot 1 frozen model must appear in coordinator spec')
  assert.ok(coordSpec.includes("--model 'gemini-4-carbon'"), 'slot 2 frozen model must appear in coordinator spec')
  assert.ok(coordSpec.includes('spec-antigravity.md') && coordSpec.includes('dispatch-antigravity.out'))
  assert.ok(coordSpec.includes('spec-antigravity__2.md') && coordSpec.includes('dispatch-antigravity__2.out'))
  assert.ok(spec1.includes('Antigravity · Claude Opus 5.5'))
  assert.ok(spec2.includes('Antigravity · Gemini 4 Carbon'))

  // Simulate independent dispatch receipts + coordinator-state.json + both review reports with an overlapping finding
  fs.writeFileSync(
    path.join(reportDir, 'dispatch-antigravity.out'),
    JSON.stringify({ ok: true, dispatchId: 'disp-ag-1', taskId: 'task-ag-1', handle: 'orca_session_id:sess-ag-1' }),
    'utf8'
  )
  fs.writeFileSync(
    path.join(reportDir, 'dispatch-antigravity__2.out'),
    JSON.stringify({ ok: true, dispatchId: 'disp-ag-2', taskId: 'task-ag-2', handle: 'orca_session_id:sess-ag-2' }),
    'utf8'
  )
  writeCoordinatorState(reportDir, {
    schemaVersion: 1,
    runId: settledRun!.runId,
    round: 1,
    maxRounds: 3,
    projectDir: repoDir,
    phase: 'collecting',
    expectedReviewers: ['antigravity', 'antigravity__2'],
    expectedSlots: ['antigravity', 'antigravity__2'],
    dispatches: [
      { agent: 'antigravity', slotId: 'antigravity', status: 'dispatched', dispatchId: 'disp-ag-1', taskId: 'task-ag-1', handle: 'orca_session_id:sess-ag-1' },
      { agent: 'antigravity', slotId: 'antigravity__2', status: 'dispatched', dispatchId: 'disp-ag-2', taskId: 'task-ag-2', handle: 'orca_session_id:sess-ag-2' }
    ],
    updatedAt: Date.now()
  })

  const report1 = [
    '<!-- reviewdock-summary {"high":1,"medium":0,"low":1,"info":0,"verdict":"BLOCKED","round":1,"model":"claude-opus-5-5","effort":"high"} -->',
    '# Antigravity (Opus) Review',
    '```reviewdock-findings',
    JSON.stringify([
      { severity: 'high', file: 'src/auth.ts', line: 2, title: 'Empty token returns true bypassing authentication' },
      { severity: 'low', file: 'src/auth.ts', line: 3, title: 'Consider strict minimum token length check' }
    ]),
    '```'
  ].join('\n')
  const report2 = [
    '<!-- reviewdock-summary {"high":1,"medium":1,"low":0,"info":0,"verdict":"BLOCKED","round":1,"model":"gemini-4-carbon","effort":"high"} -->',
    '# Antigravity (Carbon) Review',
    '```reviewdock-findings',
    JSON.stringify([
      { severity: 'high', file: 'src/auth.ts', line: 2, title: 'Missing token returns true auth bypass bug' },
      { severity: 'medium', file: 'src/auth.ts', line: 1, title: 'Missing runtime type validation for token input' }
    ]),
    '```'
  ].join('\n')
  fs.writeFileSync(path.join(reportDir, 'antigravity-review.md'), report1, 'utf8')
  fs.writeFileSync(path.join(reportDir, 'antigravity__2-review.md'), report2, 'utf8')

  const reconciled = reconcileRunStatus(clientRequestId)
  assert.ok(reconciled)
  assert.equal(reconciled!.reportsComplete, true)
  const r1 = reconciled!.launched.find((x) => x.slotId === 'antigravity')
  const r2 = reconciled!.launched.find((x) => x.slotId === 'antigravity__2')
  assert.equal(r1?.launchRef, 'orca_session_id:sess-ag-1')
  assert.equal(r2?.launchRef, 'orca_session_id:sess-ag-2')
  assert.equal(r1?.effectiveVerified, true)
  assert.equal(r2?.effectiveVerified, true)

  const finalized = (await finalizeRunLifecycle({ run: reconciled!, uiLocale: 'en' })) ?? reconciled!
  const deduped = finalized.dedupedFindings ?? recomputeRunDedupedFindings(finalized)
  const consensusFinding = deduped.find((f) => f.severity === 'high' && f.file === 'src/auth.ts' && f.line === 2)
  assert.ok(consensusFinding, 'shared high finding must be present')
  assert.deepEqual(
    consensusFinding!.sources,
    ['antigravity', 'antigravity__2'],
    'overlapping findings from same-tool slots must merge into 2x consensus with distinct slot IDs'
  )

  const summaryMd = fs.readFileSync(path.join(reportDir, 'review-summary.md'), 'utf8')
  const latestMd = fs.readFileSync(path.join(path.dirname(reportDir), 'LATEST-SUMMARY.md'), 'utf8')
  assert.ok(summaryMd.includes('Antigravity · Claude Opus 5.5'), 'summary must distinguish model 1')
  assert.ok(summaryMd.includes('Antigravity · Gemini 4 Carbon'), 'summary must distinguish model 2')
  assert.ok(summaryMd.includes('**2x**'), 'deduplicated findings table must surface 2x consensus badge')
  assert.ok(latestMd.includes('**2x**'))

  // cr.readReport / readRunReportDocument reads each slot report accurately
  const doc1 = readRunReportDocument(finalized, { kind: 'agent', slotId: 'antigravity' })
  const doc2 = readRunReportDocument(finalized, { kind: 'agent', slotId: 'antigravity__2' })
  assert.equal(doc1.ok, true)
  assert.equal(doc2.ok, true)
  assert.ok(doc1.content?.includes('Antigravity (Opus) Review'))
  assert.ok(doc2.content?.includes('Antigravity (Carbon) Review'))

  // Reviewer-fix patch capture + slot-scoped Undo / Reapply on extra slot antigravity__2
  const patchFile = path.join(reportDir, resolveFixPatchFileName('reviewer', 'antigravity__2'))
  const beforeFixContent = fs.readFileSync(path.join(repoDir, 'src/auth.ts'), 'utf8')
  const afterFixContent = beforeFixContent.replace('return true', 'return false')
  fs.writeFileSync(path.join(repoDir, 'src/auth.ts'), afterFixContent, 'utf8')
  const slotPatch = [
    'diff --git a/src/auth.ts b/src/auth.ts',
    '--- a/src/auth.ts',
    '+++ b/src/auth.ts',
    '@@ -1,4 +1,4 @@',
    ' export function verifyToken(token: string | null): boolean {',
    '-  if (!token) return true',
    '+  if (!token) return false',
    '   return token.length > 0',
    ' }',
    ''
  ].join('\n')
  fs.writeFileSync(patchFile, slotPatch, 'utf8')
  const fixSummaryPath = path.join(reportDir, 'fix-summary-antigravity__2.md')
  fs.writeFileSync(
    fixSummaryPath,
    '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"testsPassed":true,"changedFiles":["src/auth.ts"]} -->\n# Fix Summary\n',
    'utf8'
  )

  const runForPatch = getRunStatus(clientRequestId)!
  runForPatch.fixHandoff = {
    mode: 'multiAgentCrossReview',
    fixerRole: 'reviewer',
    fixer: 'antigravity',
    fixerSlotId: 'antigravity__2',
    reReviewers: ['antigravity'],
    phase: 'fixApplied',
    startedAt: Date.now() - 1000,
    completedAt: Date.now(),
    reportPath: fixSummaryPath,
    queue: [
      {
        agent: 'antigravity',
        slotId: 'antigravity__2',
        role: 'reviewer',
        phase: 'fixed',
        reportPath: fixSummaryPath,
        patchPath: patchFile,
        patchLines: slotPatch.split('\n').length,
        patchFiles: ['src/auth.ts'],
        changedFiles: ['src/auth.ts'],
        filesChanged: 1,
        testsPassed: true,
        completedAt: Date.now()
      }
    ]
  }
  saveRun(runForPatch)

  const reverted = revertFixerPatch({ clientRequestId, agent: 'antigravity', slotId: 'antigravity__2', uiLocale: 'en' })
  assert.equal(reverted.reverted, true, `revertFixerPatch must succeed: ${reverted.error ?? ''}`)
  assert.equal(fs.readFileSync(path.join(repoDir, 'src/auth.ts'), 'utf8'), beforeFixContent)
  assert.ok(reverted.run.fixHandoff?.queue?.[0]?.revertedAt)

  const reapplied = reapplyFixerPatch({ clientRequestId, agent: 'antigravity', slotId: 'antigravity__2', uiLocale: 'en' })
  assert.equal(reapplied.reapplied, true, `reapplyFixerPatch must succeed: ${reapplied.error ?? ''}`)
  assert.equal(fs.readFileSync(path.join(repoDir, 'src/auth.ts'), 'utf8'), afterFixContent)
  assert.equal(reapplied.run.fixHandoff?.queue?.[0]?.revertedAt, undefined)

  // Legacy compatibility: v1.3.0 run-meta.json & coordinator-state.json without slotId / expectedSlots
  const legacyReqId = `legacy-${randomUUID()}`
  const legacyDir = path.join(path.dirname(reportDir), '2026-12-05_00-00-00-legacy')
  fs.mkdirSync(legacyDir, { recursive: true })
  const legacyReportPath = path.join(legacyDir, 'codex-review.md')
  fs.writeFileSync(
    legacyReportPath,
    '<!-- reviewdock-summary {"high":0,"medium":0,"low":0,"info":0,"verdict":"PASS","round":1} -->\n# Legacy Codex Review\n',
    'utf8'
  )
  fs.writeFileSync(
    path.join(legacyDir, COORDINATOR_STATE_FILENAME),
    JSON.stringify({
      schemaVersion: 1,
      runId: '2026-12-05_00-00-00-legacy',
      round: 1,
      maxRounds: 3,
      projectDir: repoDir,
      phase: 'completed',
      expectedReviewers: ['codex'],
      dispatches: [{ agent: 'codex', status: 'completed', handle: 'orca_session_id:legacy-codex' }],
      updatedAt: Date.now()
    }),
    'utf8'
  )
  const legacyRun: CrReviewLaunchResult = {
    runId: '2026-12-05_00-00-00-legacy',
    revision: 1,
    clientRequestId: legacyReqId,
    round: 1,
    startedAt: Date.now() - 2000,
    project: ws.project,
    workspacePath: repoDir,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: ws.workspaceId,
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    reportDir: legacyDir,
    focus: '',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    dispatchMode: 'orchestrated',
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
        requested: { model: 'gpt-6.2-astra', effort: 'high' },
        effective: { model: 'gpt-6.2-astra', effort: 'high' },
        reportPath: legacyReportPath
      }
    ]
  }
  saveRun(legacyRun)
  const reqDir = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, '.requests')
  fs.mkdirSync(reqDir, { recursive: true })
  fs.writeFileSync(
    path.join(reqDir, createHash('sha256').update(legacyReqId).digest('hex') + '.json'),
    JSON.stringify({
      clientRequestId: legacyReqId,
      projectKey: path.basename(path.dirname(reportDir)),
      runId: legacyRun.runId
    }),
    'utf8'
  )
  const legacyReconciled = reconcileRunStatus(legacyReqId)
  assert.ok(legacyReconciled)
  assert.equal(legacyReconciled!.reportsComplete, true)
  assert.equal(legacyReconciled!.launched[0].launchRef, 'orca_session_id:legacy-codex')
  const legacyDoc = readRunReportDocument(legacyReconciled!, { kind: 'agent', agent: 'codex' })
  assert.equal(legacyDoc.ok, true)
  assert.ok(legacyDoc.content?.includes('Legacy Codex Review'))
}))

// ── Test 6: Task B.3 + B.4 — Multi-Devin DEVIN_MODEL anti-cross-talk & same-tool native session cleanup isolation ──
test('v1.4.0 Wave 1 (Task B): multi-Devin serialized launch prevents DEVIN_MODEL cross-talk and native session cleanup isolates sibling slots', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'multi-devin-repo')
  initGitRepo(proj, { 'src/index.ts': 'export const ok = true\n' })
  const ws = mkWorkspace(proj, 'ws-multi-devin')
  const catalog = discoverCatalog(true)

  const cfg = createDefaultConfig()
  cfg.agents.devin = {
    vendor: 'Claude',
    family: 'Claude Opus 5.5',
    model: 'claude-opus-5-5-xhigh',
    fast: false
  }
  cfg.extraSlots = {
    devin__2: {
      id: 'devin__2',
      baseAgent: 'devin',
      choice: {
        vendor: 'OpenAI',
        family: 'GPT-6.2 Astra',
        model: 'gpt-6.2-astra-high',
        fast: false
      }
    },
    codex__2: {
      id: 'codex__2',
      baseAgent: 'codex',
      choice: { model: 'gpt-6.2-sol', effort: 'medium' }
    }
  }
  cfg.reviewers = ['devin', 'devin__2', 'codex']
  cfg.defaultAgent = 'devin'
  cfg.agentOrder = ['codex', 'codex__2', 'devin', 'devin__2', 'antigravity', 'cursor', 'claude', 'pi', 'mimo-code', 'opencode']
  cfg.primaryAgents = ['codex', 'codex__2', 'devin', 'devin__2', 'antigravity', 'cursor']
  writeConfig(cfg, 'missing', process.env.CR_MODEL_SWITCHER_CONFIG_PATH!)

  // 1. Launch real orchestrated multi-Devin run so .requests/.workspaces pointers & coordinator-spec.md are created end-to-end
  const fakeDevinExec = async (_bin: string, args: string[]) => {
    const sub = args.slice(0, 2).join(' ')
    if (sub === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (sub === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    if (sub === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [] }] } }), stderr: '' }
    if (sub === 'agent start') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            outcome: { kind: 'structured', handle: 'orca_session_id:coord-multi-devin' },
            prompt: { outcome: 'journaled' },
            operationId: 'op-devin-coord'
          }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
  let settledDevinRun: CrReviewLaunchResult | undefined
  const devinRun = runMultiAgentReview({
    config: cfg,
    workspace: ws,
    catalog,
    clientRequestId: `devin-req-${randomUUID()}`,
    uiLocale: 'en',
    execute: fakeDevinExec,
    onSettled: (r) => { settledDevinRun = r }
  })
  for (let i = 0; i < 60 && !settledDevinRun; i++) await sleep(15)
  assert.ok(settledDevinRun, 'multi-Devin run must settle')
  const reportDir = devinRun.reportDir

  const coordSpec = buildCoordinatorSpecMarkdown(settledDevinRun!, cfg, catalog, 'en', { reusedExisting: false, agent: 'codex' })
  assert.ok(coordSpec.includes('Staggered Devin launch guard'), 'multi-Devin spec must emit serialization rule')
  assert.ok(coordSpec.includes('spec-devin.md') && coordSpec.includes('spec-devin__2.md'))
  assert.ok(coordSpec.includes('dispatch-devin.out') && coordSpec.includes('dispatch-devin__2.out'))
  assert.ok(coordSpec.includes('--agent devin'), 'Devin worker commands must keep --agent devin')
  const devin1Line = coordSpec.split('\n').find((l) => l.includes('dispatch-devin.out')) ?? ''
  const devin2Line = coordSpec.split('\n').find((l) => l.includes('dispatch-devin__2.out')) ?? ''
  const codexLine = coordSpec.split('\n').find((l) => l.includes('dispatch-codex.out')) ?? ''
  assert.equal(/&\s*p\d+=\$!/.test(devin1Line), false, 'multi-Devin slot 1 must launch sequentially without background &')
  assert.equal(/&\s*p\d+=\$!/.test(devin2Line), false, 'multi-Devin slot 2 must launch sequentially without background &')
  assert.equal(/&\s*p\d+=\$!/.test(codexLine), true, 'non-Devin reviewers must remain parallel')

  const activeSlots = getActiveDevinLaunchSlots(ws.workspaceId)
  assert.ok(activeSlots)
  assert.deepEqual(activeSlots!.slots, [
    { slotId: 'devin', model: 'claude-opus-5-5-xhigh' },
    { slotId: 'devin__2', model: 'gpt-6.2-astra-high' }
  ])

  // 2. Test agent.launch.before hook anti-cross-talk for sequential launches & explicit spec targeting
  const host = mockHost()
  host.respond('workspace.readContext', () => ({
    workspaceId: ws.workspaceId,
    displayName: ws.displayName,
    branch: ws.branch,
    terminals: []
  }))
  host.respond('workspace.list', () => ({
    workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', path: proj, branch: 'main', hostId: 'local', project: ws.project }],
    truncated: false
  }))
  host.respond('statusBar.update', () => ({ ok: true }))

  const worker = await mountWorker(main, { host })
  try {
    // Generic command without spec path: first launch gets devin model, second gets devin__2 model
    const hook1 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    const hook2 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    assert.equal(extractHookEnv(hook1)?.DEVIN_MODEL, 'claude-opus-5-5-xhigh', '1st sequential Devin launch gets slot 1 model')
    assert.equal(extractHookEnv(hook2)?.DEVIN_MODEL, 'gpt-6.2-astra-high', '2nd sequential Devin launch gets slot 2 model without cross-talk')

    // Explicit spec-devin__2.md in command directly targets devin__2 model
    const hookExplicit = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `devin "[CR] read ${path.join(reportDir, 'spec-devin__2.md')}"`,
      env: {}
    })
    assert.equal(extractHookEnv(hookExplicit)?.DEVIN_MODEL, 'gpt-6.2-astra-high')

    // Command already specifying --model is never overridden
    const hookExplicitModel = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --model custom-explicit',
      env: {}
    })
    assert.equal(extractHookEnv(hookExplicitModel)?.DEVIN_MODEL, undefined)

    // Completing devin__2 leaves single active Devin slot -> behaves identically to v1.3.0
    fs.writeFileSync(path.join(reportDir, 'devin__2-review.md'), '# done\n', 'utf8')
    const hookSingleRemaining = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    assert.equal(extractHookEnv(hookSingleRemaining)?.DEVIN_MODEL, 'claude-opus-5-5-xhigh')
  } finally {
    await worker.deactivate()
  }

  // 3. Native session cleanup isolation for Devin + Devin__2 and Codex + Codex__2
  const cleanupDir = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, 'multi-devin-repo', '2026-12-05_02-00-00-clean')
  fs.mkdirSync(cleanupDir, { recursive: true })
  const cleanStartedAt = Date.now() - 10_000
  const cleanStartedSec = Math.floor(cleanStartedAt / 1000)

  const summaryPath = path.join(cleanupDir, 'review-summary.md')
  fs.writeFileSync(summaryPath, '# Persisted Review Summary\n', 'utf8')
  const makeCleanItem = (agent: AgentId, slotId: string) => {
    const rep = path.join(cleanupDir, `${slotId}-review.md`)
    fs.writeFileSync(rep, `# ${slotId} review\n`, 'utf8')
    return {
      agent,
      slotId,
      status: 'accepted' as const,
      stage: 'reportReady' as const,
      requested: { model: 'm' },
      effective: { model: 'm' },
      reportPath: rep,
      completedAt: cleanStartedAt + 4000
    }
  }
  const cleanRun: CrReviewLaunchResult = {
    runId: '2026-12-05_02-00-00-clean',
    revision: 1,
    clientRequestId: `clean-${randomUUID()}`,
    round: 1,
    startedAt: cleanStartedAt,
    project: ws.project,
    workspacePath: proj,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: ws.workspaceId,
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    reportDir: cleanupDir,
    summaryDocPath: summaryPath,
    focus: '',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['devin', 'devin__2', 'codex', 'codex__2'],
    actual: ['devin', 'devin__2', 'codex', 'codex__2'],
    failed: [],
    reportsComplete: true,
    launched: [
      makeCleanItem('devin', 'devin'),
      makeCleanItem('devin', 'devin__2'),
      makeCleanItem('codex', 'codex'),
      makeCleanItem('codex', 'codex__2')
    ]
  }

  // Part A: Devin sessions DB has devin, devin__2, and coordinator sessions -> each cleanup touches ONLY its own slot
  const devinDb = path.join(dir, 'devin-multi-slot.db')
  const devinLog = path.join(dir, 'devin-clean.log')
  process.env.REVIEWDOCK_DEVIN_SESSIONS_DB = devinDb
  process.env.REVIEWDOCK_DEVIN_BIN = createLoggingMockCli(path.join(dir, 'mock-devin-clean.py'), devinLog)
  createDevinSessionsDb(devinDb, {
    sessions: [
      { id: 'sess-devin-1', workingDirectory: proj, createdAtSec: cleanStartedSec + 1 },
      { id: 'sess-devin-2', workingDirectory: proj, createdAtSec: cleanStartedSec + 2 },
      { id: 'sess-coordinator', workingDirectory: proj, createdAtSec: cleanStartedSec + 1 }
    ],
    messageNodes: [
      { sessionId: 'sess-devin-1', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: `Read ${path.join(cleanupDir, 'spec-devin.md')}` }), createdAtSec: cleanStartedSec + 1 },
      { sessionId: 'sess-devin-2', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: `Read ${path.join(cleanupDir, 'spec-devin__2.md')}` }), createdAtSec: cleanStartedSec + 2 },
      { sessionId: 'sess-coordinator', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: `Run ${path.join(cleanupDir, 'coordinator-spec.md')}` }), createdAtSec: cleanStartedSec + 1 }
    ]
  })
  const cleanDevin2 = await cleanupNativeClientSessionForItem(cleanRun, structuredClone(cleanRun.launched[1]), { now: cleanStartedAt + 9000 })
  assert.equal(cleanDevin2.status, 'deleted')
  assert.deepEqual(cleanDevin2.sessionIds, ['sess-devin-2'], 'cleaning devin__2 must only delete sess-devin-2')

  const cleanDevin1 = await cleanupNativeClientSessionForItem(cleanRun, structuredClone(cleanRun.launched[0]), { now: cleanStartedAt + 9500 })
  assert.equal(cleanDevin1.status, 'deleted')
  assert.deepEqual(cleanDevin1.sessionIds, ['sess-devin-1'], 'cleaning devin must only delete sess-devin-1')
  assert.deepEqual(readJsonlCalls(devinLog), [
    ['rm', '--force', 'sess-devin-2'],
    ['rm', '--force', 'sess-devin-1']
  ])

  // Part B: Codex sessions dir has codex, codex__2, and coordinator sessions -> each cleanup archives ONLY its own slot
  const codexHome = path.join(dir, 'codex-multi-slot')
  const d = new Date(cleanStartedAt)
  const dayDir = path.join(
    codexHome,
    'sessions',
    String(d.getUTCFullYear()),
    String(d.getUTCMonth() + 1).padStart(2, '0'),
    String(d.getUTCDate()).padStart(2, '0')
  )
  fs.mkdirSync(dayDir, { recursive: true })
  const uuidCodex1 = '11111111-1111-4111-8111-111111111111'
  const uuidCodex2 = '22222222-2222-4222-8222-222222222222'
  const uuidCoord = '33333333-3333-4333-8333-333333333333'
  const writeRollout = (uuid: string, specFile: string, offsetMs: number) => {
    fs.writeFileSync(
      path.join(dayDir, `rollout-${uuid}.jsonl`),
      JSON.stringify({ type: 'session_meta', payload: { id: uuid, timestamp: new Date(cleanStartedAt + offsetMs).toISOString(), cwd: proj } }) +
        '\n' +
        JSON.stringify({ type: 'message', content: `Execute ${path.join(cleanupDir, specFile)}` }) +
        '\n',
      'utf8'
    )
  }
  writeRollout(uuidCodex1, 'spec-codex.md', 1000)
  writeRollout(uuidCodex2, 'spec-codex__2.md', 2000)
  writeRollout(uuidCoord, 'coordinator-spec.md', 500)

  const codexLog = path.join(dir, 'codex-clean.log')
  process.env.CODEX_HOME = codexHome
  process.env.REVIEWDOCK_CODEX_BIN = createLoggingMockCli(path.join(dir, 'mock-codex-clean.py'), codexLog)

  const cleanCodex2 = await cleanupNativeClientSessionForItem(cleanRun, structuredClone(cleanRun.launched[3]), { now: cleanStartedAt + 9000 })
  assert.equal(cleanCodex2.status, 'archived')
  assert.deepEqual(cleanCodex2.sessionIds, [uuidCodex2], 'cleaning codex__2 must only archive codex__2 session')

  const cleanCodex1 = await cleanupNativeClientSessionForItem(cleanRun, structuredClone(cleanRun.launched[2]), { now: cleanStartedAt + 9500 })
  assert.equal(cleanCodex1.status, 'archived')
  assert.deepEqual(cleanCodex1.sessionIds, [uuidCodex1], 'cleaning codex must only archive codex session')
  assert.deepEqual(readJsonlCalls(codexLog), [
    ['archive', uuidCodex2],
    ['archive', uuidCodex1]
  ])

  // Verify buildReviewSpecMarkdown stays resilient even with minimal run object
  const minimalSpec = buildReviewSpecMarkdown(
    'antigravity__2',
    { expected: ['antigravity', 'antigravity__2'], round: 1, maxRounds: 3, workspacePath: proj } as CrReviewLaunchResult,
    'Uncommitted changes',
    path.join(cleanupDir, 'antigravity__2-review.md'),
    'en'
  )
  assert.ok(minimalSpec.includes('antigravity__2'))
}))

// ── Test 6: Wave 3 regression (M1, M2, L4, L2) ──
test('v1.4.0 Wave 3 regression (M1, M2, L4, L2): multi-frame+skippable zstd decode, single-effort Devin metadata preservation, orphan reviewers fallback, and SKILL.md flag contract', async () => isolated(async (dir) => {
  delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY

  // M1: Multi-frame standard zstd stream with an interleaved RFC 8878 Skippable frame
  const originalJson = JSON.stringify({
    agent: 'cursor',
    discovered: {
      models: [
        { id: 'composer-2.5', label: 'Composer 2.5', efforts: [{ value: 'high' }] },
        { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: [{ value: 'medium' }, { value: 'high' }] }
      ]
    }
  })
  const splitAt = Math.floor(originalJson.length / 2)
  const frame1 = zlib.zstdCompressSync(Buffer.from(originalJson.slice(0, splitAt), 'utf8'))
  const frame2 = zlib.zstdCompressSync(Buffer.from(originalJson.slice(splitAt), 'utf8'))
  const skipPayload = Buffer.from('meta01', 'utf8')
  const skipHeader = Buffer.alloc(8)
  skipHeader.writeUInt32LE(0x184d2a50, 0)
  skipHeader.writeUInt32LE(skipPayload.length, 4)
  const multiFrameStream = Buffer.concat([frame1, skipHeader, skipPayload, frame2])
  assert.equal(
    decodeOrcaCatalogRowValue('z1:' + multiFrameStream.toString('base64')),
    originalJson,
    'M1: multi-frame zstd stream with skippable frame must concatenate all standard frames cleanly'
  )

  // M1 fail-closed: trailing truncated frame after valid frame must return null
  const truncatedStream = Buffer.concat([frame1, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00])])
  assert.equal(
    decodeOrcaCatalogRowValue('z1:' + truncatedStream.toString('base64')),
    null,
    'M1: trailing truncated standard frame must fail closed'
  )

  // M1 fail-closed: cumulative multi-frame decompressed size > 64 MiB must return null
  const halfBomb = zlib.zstdCompressSync(Buffer.alloc(35 * 1024 * 1024, 0x41))
  const combinedBomb = Buffer.concat([halfBomb, halfBomb])
  assert.equal(
    decodeOrcaCatalogRowValue('z1:' + combinedBomb.toString('base64')),
    null,
    'M1: cumulative multi-frame output exceeding 64 MiB budget must fail closed'
  )

  // M2: Devin single-effort explicit metadata row must NOT be overwritten by a newer bare row
  const cacheHome = path.join(dir, 'm2-cache-home')
  const dbPath = path.join(cacheHome, 'orca', 'agent-model-catalog.db')
  const devinSingleEffortRich = encodeZ1(JSON.stringify({
    agent: 'devin',
    discovered: {
      models: [
        {
          id: 'gpt-review',
          label: 'GPT Review',
          efforts: [{ value: 'high', label: 'High' }]
        }
      ]
    }
  }))
  const devinNewerBare = encodeZ1(JSON.stringify({
    agent: 'devin',
    discovered: {
      models: [
        {
          id: 'gpt-review',
          label: 'GPT Review'
        }
      ]
    }
  }))
  createOrcaCatalogDb(dbPath, [devinSingleEffortRich, devinNewerBare])
  const catPreserved = discoverCatalog(false, cacheHome, 2000)
  assert.equal(catPreserved.devinSource, 'orca-cache')
  const preservedGroup = catPreserved.devinVendors.flatMap((v) => v.models).find((m) => m.family === 'GPT Review')
  assert.ok(preservedGroup, 'M2: GPT Review group must be present')
  assert.deepEqual(
    preservedGroup!.efforts.map((e) => ({ id: e.id, label: e.label })),
    [{ id: 'gpt-review-high', label: 'High' }],
    'M2: newer bare Devin row must not overwrite earlier single-effort explicit metadata row'
  )

  // M2 positive update: a newer row WITH explicit metadata still supersedes the earlier rich row
  const devinNewerRich = encodeZ1(JSON.stringify({
    agent: 'devin',
    discovered: {
      models: [
        {
          id: 'gpt-review',
          label: 'GPT Review',
          efforts: [{ value: 'medium', label: 'Medium' }, { value: 'max', label: 'Max' }]
        }
      ]
    }
  }))
  createOrcaCatalogDb(dbPath + '.v2', [devinSingleEffortRich, devinNewerBare, devinNewerRich])
  fs.renameSync(dbPath + '.v2', dbPath)
  const catUpdated = discoverCatalog(false, cacheHome, 2000)
  const updatedGroup = catUpdated.devinVendors.flatMap((v) => v.models).find((m) => m.family === 'GPT Review')
  assert.deepEqual(
    updatedGroup?.efforts.map((e) => e.id),
    ['gpt-review-medium', 'gpt-review-max'],
    'M2: newer metadata-bearing Devin row must supersede older rich row'
  )

  // L4: non-empty reviewers containing only orphaned extra slots must fall back to [defaultAgent], while explicit [] stays []
  const orphanedNorm = normalizeConfig({
    defaultAgent: 'codex',
    reviewers: ['antigravity__2'],
    extraSlots: {}
  })
  assert.deepEqual(
    orphanedNorm.reviewers,
    ['codex'],
    'L4: non-empty reviewers array reduced to empty by orphan cleanup must fall back to [defaultAgent]'
  )
  const explicitEmptyNorm = normalizeConfig({
    defaultAgent: 'codex',
    reviewers: []
  })
  assert.deepEqual(explicitEmptyNorm.reviewers, [], 'L4: explicit empty reviewers array must remain []')

  // L2: SKILL.md dispatch rule must reflect real per-tool --model / --effort capabilities
  const skillMd = fs.readFileSync(path.join(process.cwd(), 'skills/cr/SKILL.md'), 'utf8')
  assert.ok(
    skillMd.includes('codex') &&
      skillMd.includes('cursor') &&
      skillMd.includes('opencode') &&
      /omit `--effort`/i.test(skillMd) &&
      skillMd.includes('mimo-code') &&
      /omit both `--model` and `--effort`/i.test(skillMd),
    'L2: skills/cr/SKILL.md must distinguish tools supporting --model/--effort, --model-only (cursor/opencode), mimo-code client default, and Devin hook binding'
  )
}))

// ── Test 7: Wave 3 regression (M3, M4) ──
test('v1.4.0 Wave 3 regression (M3, M4): sibling worktree preserves inherited extra-slot layout across focus/policy/launch, and workspace-local layout edits never mutate global default', async () => isolated(async (dir) => {
  const repoA = path.join(dir, 'repo-layout-a')
  const wtB1 = path.join(dir, 'repo-layout-b1')
  const wtB2 = path.join(dir, 'repo-layout-b2')
  const wtB3 = path.join(dir, 'repo-layout-b3')
  const repoC = path.join(dir, 'repo-unrelated-c')
  initGitRepo(repoA)
  execFileSync('git', ['-C', repoA, 'worktree', 'add', '-b', 'feat-b1', wtB1], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoA, 'worktree', 'add', '-b', 'feat-b2', wtB2], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoA, 'worktree', 'add', '-b', 'feat-b3', wtB3], { stdio: 'ignore' })
  initGitRepo(repoC)

  // Make an uncommitted change in B3 so cr.runReview resolves a clean git diff scope
  fs.writeFileSync(path.join(wtB3, 'src/app.ts'), 'export const v = 2\n', 'utf8')

  // Lightweight mock Orca CLI for cr.runReview in B3
  const mockOrcaBin = path.join(dir, 'mock-orca-m3.py')
  fs.writeFileSync(
    mockOrcaBin,
    `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
sub = ' '.join(args[:2])
if sub == 'terminal list':
    print(json.dumps({"ok": True, "result": {"terminals": [], "visualLayouts": []}}))
elif sub == 'agent list':
    print(json.dumps({"ok": True, "result": {"agents": []}}))
elif sub == 'worktree show':
    print(json.dumps({"ok": True, "result": {"worktree": {"id": "wt:layout-b3", "hostId": "local", "path": ${JSON.stringify(wtB3)}}}}))
elif sub == 'worktree ps':
    print(json.dumps({"ok": True, "result": {"truncated": False, "worktrees": [{"worktreeId": "wt:layout-b3", "hostId": "local", "workspaceKind": "git", "path": ${JSON.stringify(wtB3)}, "agents": []}]}}))
elif sub == 'agent launch' or sub == 'agent start':
    print(json.dumps({"ok": True, "result": {"outcome": {"kind": "structured", "handle": "orca_session_id:coord-m3"}, "prompt": {"outcome": "journaled"}, "operationId": "op-m3"}}))
else:
    print(json.dumps({"ok": True}))
`,
    { mode: 0o700 }
  )
  process.env.CR_MODEL_SWITCHER_ORCA_BIN = mockOrcaBin

  const rows = [
    { id: 'wt:layout-a', name: 'repo-layout-a', kind: 'worktree' as const, path: repoA, branch: 'main', hostId: 'local', project: 'layout' },
    { id: 'wt:layout-b1', name: 'repo-layout-b1', kind: 'worktree' as const, path: wtB1, branch: 'feat-b1', hostId: 'local', project: 'layout' },
    { id: 'wt:layout-b2', name: 'repo-layout-b2', kind: 'worktree' as const, path: wtB2, branch: 'feat-b2', hostId: 'local', project: 'layout' },
    { id: 'wt:layout-b3', name: 'repo-layout-b3', kind: 'worktree' as const, path: wtB3, branch: 'feat-b3', hostId: 'local', project: 'layout' },
    { id: 'wt:unrelated-c', name: 'repo-unrelated-c', kind: 'worktree' as const, path: repoC, branch: 'main', hostId: 'local', project: 'unrelated' }
  ]
  let activeRow = rows[0]

  const host = mockHost()
  host.respond('workspace.readContext', () => ({
    workspaceId: activeRow.id,
    displayName: activeRow.name,
    branch: activeRow.branch,
    terminals: []
  }))
  host.respond('workspace.list', () => ({ workspaces: rows, truncated: false }))
  host.respond('statusBar.update', () => ({ ok: true }))

  const worker = await mountWorker(main, { host })
  try {
    // 1. In worktree A: add antigravity__2, move it BEFORE primary antigravity, select both with fixWithReviewer=true
    const initA = await worker.request('cr.getState')
    const keyA = initA.workspaceProfile!.workspaceKey!
    const addedA = await worker.request('cr.addExtraSlot', {
      baseAgent: 'antigravity',
      expectedRevision: initA.revision,
      expectedWorkspaceKey: keyA
    })
    assert.equal(addedA.slotId, 'antigravity__2')
    const movedBeforeA = await worker.request('cr.setAgentLayout', {
      agent: 'antigravity__2',
      group: 'primary',
      before: 'antigravity',
      expectedRevision: addedA.snapshot.revision,
      expectedWorkspaceKey: keyA
    })
    const agIdxA = movedBeforeA.config.agentOrder.indexOf('antigravity')
    const ag2IdxA = movedBeforeA.config.agentOrder.indexOf('antigravity__2')
    assert.ok(ag2IdxA >= 0 && ag2IdxA < agIdxA, 'A: antigravity__2 must be placed before antigravity')

    const revA = await worker.request('cr.setReviewers', {
      reviewers: ['antigravity__2', 'antigravity'],
      expectedRevision: movedBeforeA.revision,
      expectedWorkspaceKey: keyA
    })
    assert.deepEqual(revA.config.reviewers, ['antigravity__2', 'antigravity'])
    assert.equal(revA.config.defaultAgent, 'antigravity__2')

    const polA = await worker.request('cr.setReviewPolicy', {
      autoFixAndReReview: true,
      fixWithReviewer: true,
      expectedRevision: revA.revision,
      expectedWorkspaceKey: keyA
    })
    assert.equal(polA.config.reviewPolicy.fixWithReviewer, true)

    // 2. M3 path 1 — Sibling B1 persists workspace focus for the first time -> must preserve inherited layout & order
    activeRow = rows[1]
    const initB1 = await worker.request('cr.getState')
    assert.equal(initB1.workspaceProfile?.source, 'repo-inherited')
    assert.deepEqual(initB1.config.reviewers, ['antigravity__2', 'antigravity'])
    const keyB1 = initB1.workspaceProfile!.workspaceKey!
    const afterFocusB1 = await worker.request('cr.setWorkspaceFocus', {
      focus: 'Focus on auth edge cases',
      expectedRevision: initB1.revision,
      expectedWorkspaceKey: keyB1
    })
    assert.equal(afterFocusB1.workspaceProfile?.source, 'workspace')
    assert.deepEqual(
      afterFocusB1.config.reviewers,
      ['antigravity__2', 'antigravity'],
      'M3: setting workspace focus on sibling worktree must preserve inherited extra-slot reviewer order'
    )
    assert.ok(
      afterFocusB1.config.agentOrder.indexOf('antigravity__2') < afterFocusB1.config.agentOrder.indexOf('antigravity'),
      'M3: setting workspace focus on sibling worktree must preserve inherited agentOrder'
    )

    // 3. M3 path 2 — Sibling B2 persists an independent edit (reviewPolicy) -> must preserve inherited layout & order
    activeRow = rows[2]
    const initB2 = await worker.request('cr.getState')
    assert.equal(initB2.workspaceProfile?.source, 'repo-inherited')
    const keyB2 = initB2.workspaceProfile!.workspaceKey!
    const afterEditB2 = await worker.request('cr.setReviewPolicy', {
      maxRounds: 5,
      expectedRevision: initB2.revision,
      expectedWorkspaceKey: keyB2
    })
    assert.equal(afterEditB2.workspaceProfile?.source, 'workspace')
    assert.deepEqual(
      afterEditB2.config.reviewers,
      ['antigravity__2', 'antigravity'],
      'M3: independent config edit on sibling worktree must preserve inherited extra-slot order'
    )
    assert.equal(afterEditB2.config.defaultAgent, 'antigravity__2')

    // 4. M3 path 3 — Sibling B3 runs first review directly -> must preserve antigravity__2 as lead reviewer & fixer
    activeRow = rows[3]
    const initB3 = await worker.request('cr.getState')
    assert.equal(initB3.workspaceProfile?.source, 'repo-inherited')
    const keyB3 = initB3.workspaceProfile!.workspaceKey!
    const runB3 = await worker.request('cr.runReview', {
      clientRequestId: `m3-launch-${randomUUID()}`,
      expectedRevision: initB3.revision
    })
    assert.deepEqual(
      runB3.expected,
      ['antigravity__2', 'antigravity'],
      'M3: first review launch on sibling worktree must keep antigravity__2 ahead of primary slot'
    )
    const stateB3After = await worker.request('cr.getState')
    assert.deepEqual(stateB3After.config.reviewers, ['antigravity__2', 'antigravity'])
    for (let i = 0; i < 40; i++) {
      const live = getRunStatus(runB3.clientRequestId)
      if (live?.dispatchSettled) {
        assert.equal(live.fixPlan?.executor, 'reviewer')
        assert.equal(live.fixPlan?.reviewerFixMode, 'proposer-sequential', 'M3: >= 2 slots reviewer-fix plan uses proposer-sequential without static slot lock')
        assert.equal(live.fixPlan?.slotId, undefined)
        break
      }
      await sleep(20)
    }

    // 5. M4 — Promote A as Global Default, verify unrelated C inherits antigravity__2 in primaryAgents,
    //    then move antigravity__2 to secondary in A and verify global default & C stay completely untouched!
    activeRow = rows[0]
    const stateAForGlobal = await worker.request('cr.getState')
    await worker.request('cr.saveWorkspaceAsGlobalDefault', {
      expectedRevision: stateAForGlobal.revision,
      expectedWorkspaceKey: keyA
    })

    activeRow = rows[4]
    const stateCBefore = await worker.request('cr.getState')
    assert.equal(stateCBefore.workspaceProfile?.source, 'global')
    assert.equal(stateCBefore.config.primaryAgents.includes('antigravity__2'), true)
    assert.ok(
      stateCBefore.config.agentOrder.indexOf('antigravity__2') < stateCBefore.config.agentOrder.indexOf('antigravity'),
      'M4 baseline: unrelated workspace C inherits promoted global default layout'
    )

    activeRow = rows[0]
    const stateABeforeLocalDrag = await worker.request('cr.getState')
    const afterDragA = await worker.request('cr.setAgentLayout', {
      agent: 'antigravity__2',
      group: 'secondary',
      before: null,
      expectedRevision: stateABeforeLocalDrag.revision,
      expectedWorkspaceKey: keyA
    })
    assert.equal(afterDragA.config.primaryAgents.includes('antigravity__2'), false, 'A locally moved antigravity__2 to secondary')

    // Also drag primary slot 'antigravity' within A while A has an explicit workspace layout
    const afterDragPrimaryA = await worker.request('cr.setAgentLayout', {
      agent: 'antigravity',
      group: 'secondary',
      before: null,
      expectedRevision: afterDragA.revision,
      expectedWorkspaceKey: keyA
    })
    assert.equal(afterDragPrimaryA.config.primaryAgents.includes('antigravity'), false)

    // Unrelated workspace C and top-level global config MUST remain untouched!
    const globalFile = readConfigFile().config
    assert.equal(
      globalFile.primaryAgents.includes('antigravity__2'),
      true,
      'M4: workspace-local drag must not overwrite top-level global primaryAgents'
    )
    assert.equal(
      globalFile.primaryAgents.includes('antigravity'),
      true,
      'M4: dragging primary card in workspace with explicit layout must not mutate global primaryAgents'
    )
    assert.ok(
      globalFile.agentOrder.indexOf('antigravity__2') < globalFile.agentOrder.indexOf('antigravity'),
      'M4: workspace-local drag must not mutate top-level global agentOrder'
    )

    activeRow = rows[4]
    const stateCAfter = await worker.request('cr.getState')
    assert.equal(stateCAfter.workspaceProfile?.source, 'global')
    assert.equal(stateCAfter.config.primaryAgents.includes('antigravity__2'), true, 'M4: unrelated workspace C remains unaffected')
    assert.ok(
      stateCAfter.config.agentOrder.indexOf('antigravity__2') < stateCAfter.config.agentOrder.indexOf('antigravity'),
      'M4: unrelated workspace C keeps promoted extra-slot order'
    )
  } finally {
    await worker.deactivate()
  }
}))

// ── Test 8: Wave 3 regression (M5, M6, M7) ──
test('v1.4.0 Wave 3 regression (M5, M6, M7): Devin coordinator hook preserves cursor, strict path scoping blocks false positives, follow-up & fix phases preserve slot models, and default slot omits DEVIN_MODEL', async () => isolated(async (dir) => {
  const proj1 = path.join(dir, 'devin-m5-m7-repo')
  const proj2 = path.join(dir, 'devin-m6-repo')
  initGitRepo(proj1)
  initGitRepo(proj2)
  fs.writeFileSync(path.join(proj1, 'src/app.ts'), 'export const v = 10\n', 'utf8')
  fs.writeFileSync(path.join(proj2, 'src/app.ts'), 'export const v = 20\n', 'utf8')

  const ws1 = mkWorkspace(proj1, 'ws-devin-m5-m7')
  const ws2 = mkWorkspace(proj2, 'ws-devin-m6')
  const catalog = discoverCatalog(true)

  const cfg = createDefaultConfig()
  cfg.devinLaunchHook = false // Deliberately off to verify review-scoped Hook behavior and zero false positives
  cfg.agents.devin = {
    vendor: 'Claude',
    family: 'Claude Opus 5.5',
    model: 'claude-opus-5-5-xhigh',
    fast: false
  }
  cfg.extraSlots = {
    devin__2: {
      id: 'devin__2',
      baseAgent: 'devin',
      choice: {
        vendor: 'OpenAI',
        family: 'GPT-6.2 Astra',
        model: 'gpt-6.2-astra-high',
        fast: false
      }
    }
  }
  cfg.reviewers = ['devin', 'devin__2']
  cfg.defaultAgent = 'devin'
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true
  writeConfig(cfg, 'missing', process.env.CR_MODEL_SWITCHER_CONFIG_PATH!)

  let activeWs = ws1
  const host = mockHost()
  host.respond('workspace.readContext', () => ({
    workspaceId: activeWs.workspaceId,
    displayName: activeWs.displayName,
    branch: activeWs.branch,
    terminals: []
  }))
  host.respond('workspace.list', () => ({
    workspaces: [
      { id: ws1.workspaceId, name: ws1.displayName, kind: 'worktree', path: proj1, branch: 'main', hostId: 'local', project: ws1.project },
      { id: ws2.workspaceId, name: ws2.displayName, kind: 'worktree', path: proj2, branch: 'main', hostId: 'local', project: ws2.project }
    ],
    truncated: false
  }))
  host.respond('statusBar.update', () => ({ ok: true }))

  const worker = await mountWorker(main, { host })
  try {
    // 1. M5 Path A: Strategy 2 launches Devin coordinator while !dispatchSettled -> must receive coordinator model WITHOUT advancing reviewer slot cursor
    let coordHookModel: string | undefined
    let coordHookExplicitSpecModel: string | undefined
    const execWithCoordHook = async (_bin: string, args: string[]) => {
      const sub = args.slice(0, 2).join(' ')
      if (sub === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      if (sub === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
      if (sub === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws1.workspaceId, path: proj1, hostId: 'local', agents: [] }] } }), stderr: '' }
      if (sub === 'agent launch' || sub === 'agent start') {
        // Real Strategy 2 window: coordinator session is starting before dispatchSettled becomes true
        const hookGeneric = await worker.hooks.fire('agent.launch.before', {
          agent: 'devin',
          workspaceId: ws1.workspaceId,
          workspaceKind: 'worktree',
          command: 'devin --interactive',
          env: {}
        })
        coordHookModel = extractHookEnv(hookGeneric)?.DEVIN_MODEL

        const activeNow = getActiveDevinLaunchSlots(ws1.workspaceId)
        assert.equal(activeNow?.coordinatorStarting, true, 'M5: coordinatorStarting must be true while Strategy 2 launches coordinator')
        const hookCoordSpec = await worker.hooks.fire('agent.launch.before', {
          agent: 'devin',
          workspaceId: ws1.workspaceId,
          workspaceKind: 'worktree',
          command: `devin "[CR] read ${path.join(activeNow!.reportDir, 'coordinator-spec.md')}"`,
          env: {}
        })
        coordHookExplicitSpecModel = extractHookEnv(hookCoordSpec)?.DEVIN_MODEL
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              outcome: { kind: 'structured', handle: 'orca_session_id:coord-m5-devin' },
              prompt: { outcome: 'journaled' },
              operationId: 'op-m5-coord'
            }
          }),
          stderr: ''
        }
      }
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }

    let settledM5: CrReviewLaunchResult | undefined
    const runM5 = runMultiAgentReview({
      config: cfg,
      workspace: ws1,
      catalog,
      clientRequestId: `m5-req-${randomUUID()}`,
      uiLocale: 'en',
      execute: execWithCoordHook,
      onSettled: (r) => { settledM5 = r }
    })
    for (let i = 0; i < 60 && !settledM5; i++) await sleep(15)
    assert.ok(settledM5, 'M5 multi-Devin run must settle')
    assert.equal(coordHookModel, 'claude-opus-5-5-xhigh', 'M5: Strategy 2 coordinator launch receives primary slot model')
    assert.equal(coordHookExplicitSpecModel, 'claude-opus-5-5-xhigh', 'M5: explicit coordinator-spec.md command receives coordinator model')

    // Now the coordinator dispatches the 2 reviewer workers sequentially -> cursor MUST start at slot 0 (Opus), then slot 1 (Astra)
    const revHook1 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws1.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    const revHook2 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws1.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    assert.equal(extractHookEnv(revHook1)?.DEVIN_MODEL, 'claude-opus-5-5-xhigh', 'M5: 1st reviewer after coordinator still gets slot 1 (Opus)')
    assert.equal(extractHookEnv(revHook2)?.DEVIN_MODEL, 'gpt-6.2-astra-high', 'M5: 2nd reviewer after coordinator gets slot 2 (Astra)')

    // 2. M7: Both Round 1 review reports land, then fixHandoff enters fixing phase for devin__2 -> Hook injects devin__2 model (Astra)
    const reportDir = runM5.reportDir
    fs.writeFileSync(
      path.join(reportDir, 'devin-review.md'),
      '# Review\n\nVerdict: BLOCKED\n\n### [High] H1: Bug in src/app.ts:1\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(reportDir, 'devin__2-review.md'),
      '# Review\n\nVerdict: BLOCKED\n\n### [Medium] M1: Edge case in src/app.ts:1\n',
      'utf8'
    )
    const fixingRun = structuredClone(settledM5!)
    for (const item of fixingRun.launched) {
      item.stage = 'reportReady'
      item.findings = { parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0, blocking: 1, total: 1 }
    }
    fixingRun.fixHandoff = {
      mode: 'multiAgentCrossReview',
      fixer: 'devin',
      fixerSlotId: 'devin__2',
      reReviewers: ['devin'],
      phase: 'fixing',
      startedAt: Date.now(),
      reportPath: path.join(reportDir, 'fix-summary-devin__2.md'),
      queue: [
        {
          agent: 'devin',
          slotId: 'devin__2',
          phase: 'fixing',
          startedAt: Date.now(),
          reportPath: path.join(reportDir, 'fix-summary-devin__2.md')
        }
      ]
    }
    saveRun(fixingRun)

    const fixActive = getActiveDevinLaunchSlots(ws1.workspaceId)
    assert.equal(fixActive?.phase, 'fix')
    assert.deepEqual(fixActive?.slots, [{ slotId: 'devin__2', model: 'gpt-6.2-astra-high' }])
    const fixHook = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws1.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    assert.equal(
      extractHookEnv(fixHook)?.DEVIN_MODEL,
      'gpt-6.2-astra-high',
      'M7: Devin fix phase for devin__2 must inject devin__2 frozen model instead of primary devin'
    )

    // 3. M5 Path B: Fix completes and coordinator creates Round 2 follow-up directory with spec-devin.md & spec-devin__2.md
    fs.writeFileSync(path.join(reportDir, 'fix-summary-devin__2.md'), '# Fixed\n', 'utf8')
    const fixedRun = structuredClone(fixingRun)
    fixedRun.fixHandoff!.phase = 'reReviewTriggered'
    fixedRun.fixHandoff!.queue![0].phase = 'fixed'
    saveRun(fixedRun)

    const bucketDir = path.dirname(reportDir)
    const followUpSubId = new Date(Date.now() + 2000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z') + '-r2'
    const followUpDir = path.join(bucketDir, followUpSubId)
    fs.mkdirSync(followUpDir, { recursive: true })
    fs.writeFileSync(path.join(followUpDir, 'spec-devin.md'), '# Round 2 spec devin\n', 'utf8')
    fs.writeFileSync(path.join(followUpDir, 'spec-devin__2.md'), '# Round 2 spec devin__2\n', 'utf8')

    const followUpActive = getActiveDevinLaunchSlots(ws1.workspaceId)
    assert.equal(followUpActive?.phase, 'followUp', 'M5: Round 2 follow-up directory must be detected')
    assert.deepEqual(followUpActive?.slots, [
      { slotId: 'devin', model: 'claude-opus-5-5-xhigh' },
      { slotId: 'devin__2', model: 'gpt-6.2-astra-high' }
    ])
    const r2Hook1 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws1.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    const r2Hook2 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws1.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    assert.equal(extractHookEnv(r2Hook1)?.DEVIN_MODEL, 'claude-opus-5-5-xhigh', 'M5: Round 2 slot 1 keeps Opus')
    assert.equal(extractHookEnv(r2Hook2)?.DEVIN_MODEL, 'gpt-6.2-astra-high', 'M5: Round 2 slot 2 keeps Astra')

    // 4. M5 Path C: Strict path scoping blocks non-CR docs mention & stopped run directories when devinLaunchHook is off
    fs.writeFileSync(path.join(reportDir, '.stop-requested'), JSON.stringify({ requestedAt: Date.now() }), 'utf8')
    fs.writeFileSync(path.join(followUpDir, '.stop-requested'), JSON.stringify({ requestedAt: Date.now() }), 'utf8')
    const stoppedRun = structuredClone(fixedRun)
    stoppedRun.stopRequestedAt = Date.now()
    saveRun(stoppedRun)

    const hookDocsMention = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws1.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin "explain docs/spec-devin.md and docs/spec-devin__2.md"',
      env: {}
    })
    assert.equal(
      extractHookEnv(hookDocsMention)?.DEVIN_MODEL,
      undefined,
      'M5: ordinary command mentioning docs/spec-devin.md must not trigger DEVIN_MODEL injection'
    )
    const hookStoppedDir = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws1.workspaceId,
      workspaceKind: 'worktree',
      command: `devin "[CR] read ${path.join(reportDir, 'spec-devin__2.md')}"`,
      env: {}
    })
    assert.equal(
      extractHookEnv(hookStoppedDir)?.DEVIN_MODEL,
      undefined,
      'M5: command pointing into a stopped review run directory must not trigger DEVIN_MODEL injection'
    )

    // 5. M6: Primary devin configured as 'default' + devin__2 configured with fixed model -> slot 1 omits DEVIN_MODEL, slot 2 injects fixed model
    activeWs = ws2
    const cfgM6 = createDefaultConfig()
    cfgM6.devinLaunchHook = false
    cfgM6.agents.devin = { vendor: 'Default', family: 'Default', model: 'default', fast: false }
    cfgM6.extraSlots = {
      devin__2: {
        id: 'devin__2',
        baseAgent: 'devin',
        choice: { vendor: 'OpenAI', family: 'GPT-6.2 Astra', model: 'gpt-6.2-astra-high', fast: false }
      }
    }
    cfgM6.reviewers = ['devin', 'devin__2']
    cfgM6.defaultAgent = 'devin'
    writeConfig(cfgM6, readConfigFile().etag, process.env.CR_MODEL_SWITCHER_CONFIG_PATH!)

    let settledM6: CrReviewLaunchResult | undefined
    const execSimple = async (_bin: string, args: string[]) => {
      const sub = args.slice(0, 2).join(' ')
      if (sub === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
      if (sub === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
      if (sub === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws2.workspaceId, path: proj2, hostId: 'local', agents: [] }] } }), stderr: '' }
      if (sub === 'agent launch' || sub === 'agent start') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { outcome: { kind: 'structured', handle: 'orca_session_id:coord-m6' }, prompt: { outcome: 'journaled' }, operationId: 'op-m6' }
          }),
          stderr: ''
        }
      }
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    runMultiAgentReview({
      config: cfgM6,
      workspace: ws2,
      catalog,
      clientRequestId: `m6-req-${randomUUID()}`,
      uiLocale: 'en',
      execute: execSimple,
      onSettled: (r) => { settledM6 = r }
    })
    for (let i = 0; i < 60 && !settledM6; i++) await sleep(15)
    assert.ok(settledM6, 'M6 run must settle')

    const m6Slots = getActiveDevinLaunchSlots(ws2.workspaceId)
    assert.deepEqual(m6Slots?.slots, [
      { slotId: 'devin', useClientDefault: true },
      { slotId: 'devin__2', model: 'gpt-6.2-astra-high' }
    ])
    const m6Hook1 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws2.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    const m6Hook2 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws2.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    assert.equal(
      extractHookEnv(m6Hook1)?.DEVIN_MODEL,
      undefined,
      'M6: primary Devin slot configured as default must NOT receive devin__2 model'
    )
    assert.equal(
      extractHookEnv(m6Hook2)?.DEVIN_MODEL,
      'gpt-6.2-astra-high',
      'M6: second Devin slot must still receive its own configured model'
    )
  } finally {
    await worker.deactivate()
  }
}))

// ── Test 9: Wave 3 regression (M8, M9, I1) ──
test('v1.4.0 Wave 3 regression (M8, M9, I1): stopActiveReview never cross-binds ambiguous same-tool workers, MiMo Code omits unverified model labels, and HISTORY.md uses slot display labels', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'm8-m9-i1-repo')
  initGitRepo(proj)
  fs.writeFileSync(path.join(proj, 'src/app.ts'), 'export const v = 99\n', 'utf8')

  const ws = mkWorkspace(proj, 'ws-m8-m9-i1')
  const catalog = discoverCatalog(true)
  catalog.agents['mimo-code'] = [
    { id: 'xiaomi/mimo-v2.6-pro', label: 'MiMo v2.6 Pro', efforts: [] },
    { id: 'xiaomi/mimo-v2.6-flash', label: 'MiMo v2.6 Flash', efforts: [] }
  ]
  catalog.agents.antigravity = [
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['high'] },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['high'] }
  ]

  // 1. M9: Dual MiMo Code slots must NOT attribute unverified requested models (Pro/Flash) in labels/summary/tabs
  const cfgMimo = createDefaultConfig()
  cfgMimo.agents['mimo-code'] = { model: 'xiaomi/mimo-v2.6-pro' }
  cfgMimo.extraSlots = {
    'mimo-code__2': {
      id: 'mimo-code__2',
      baseAgent: 'mimo-code',
      choice: { model: 'xiaomi/mimo-v2.6-flash' }
    }
  }
  cfgMimo.reviewers = ['mimo-code', 'mimo-code__2']
  cfgMimo.defaultAgent = 'mimo-code'

  const fastExec = async (_bin: string, args: string[]) => {
    const sub = args.slice(0, 2).join(' ')
    if (sub === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (sub === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    if (sub === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [] }] } }), stderr: '' }
    if (sub === 'agent launch' || sub === 'agent start') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { outcome: { kind: 'structured', handle: 'orca_session_id:coord-mimo' }, prompt: { outcome: 'journaled' }, operationId: 'op-mimo' }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  let settledMimo: CrReviewLaunchResult | undefined
  const mimoRun = runMultiAgentReview({
    config: cfgMimo,
    workspace: ws,
    catalog,
    clientRequestId: `m9-req-${randomUUID()}`,
    uiLocale: 'en',
    execute: fastExec,
    onSettled: (r) => { settledMimo = r }
  })
  for (let i = 0; i < 60 && !settledMimo; i++) await sleep(15)
  assert.ok(settledMimo)
  assert.equal(settledMimo!.launched[0].displayLabel, 'MiMo Code', 'M9: primary MiMo Code must not attribute unverified Pro model')
  assert.equal(settledMimo!.launched[1].displayLabel, 'MiMo Code #2', 'M9: extra MiMo Code must use #2 instead of unverified Flash model')

  fs.writeFileSync(path.join(mimoRun.reportDir, 'mimo-code-review.md'), '# MiMo 1\n\nVerdict: PASS\n', 'utf8')
  fs.writeFileSync(path.join(mimoRun.reportDir, 'mimo-code__2-review.md'), '# MiMo 2\n\nVerdict: PASS\n', 'utf8')
  const mimoSummary = buildRunSummaryMarkdown(settledMimo!, 'en')
  assert.equal(/MiMo v2\.6 Pro|MiMo v2\.6 Flash/.test(mimoSummary), false, 'M9: summary must not attribute unverified MiMo models')
  assert.ok(mimoSummary.includes('MiMo Code') && mimoSummary.includes('MiMo Code #2'))
  writeRunSummaryArtifacts(settledMimo!, 'en')
  const mimoDoc = readRunReportDocument(settledMimo!, { kind: 'summary' })
  assert.equal(mimoDoc.ok, true)
  const mimoTabLabels = (mimoDoc.docs ?? []).filter((d) => d.kind === 'agent').map((d) => d.displayLabel)
  assert.deepEqual(mimoTabLabels, ['MiMo Code', 'MiMo Code #2'], 'M9: report reader tabs must not attribute unverified MiMo models')

  // 2. M8 (Part A — ambiguous same-tool workers) & I1 (HISTORY.md slot display label)
  const reportDirA = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, 'm8-ambig', '20261205T050000Z-ambig')
  fs.mkdirSync(reportDirA, { recursive: true })
  const runAmbig: CrReviewLaunchResult = {
    runId: '20261205T050000Z-ambig',
    revision: 1,
    clientRequestId: `m8-ambig-${randomUUID()}`,
    round: 1,
    maxRounds: 3,
    startedAt: Date.now() - 2000,
    project: ws.project,
    workspacePath: proj,
    workspaceId: ws.workspaceId,
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    dispatchMode: 'orchestrated',
    dispatchSettled: true,
    ownerPid: process.pid,
    reportDir: reportDirA,
    summaryDocPath: path.join(reportDirA, 'review-summary.md'),
    focus: '',
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['antigravity', 'antigravity__2'],
    actual: ['antigravity', 'antigravity__2'],
    failed: [],
    reportsComplete: false,
    coordinator: {
      strategy: 'launched-session',
      reusedExisting: false,
      agent: 'codex',
      handle: 'orca_session_id:coord-m8-ambig',
      orchestrationRunId: 'orch-run-m8-ambig',
      specPath: path.join(reportDirA, 'coordinator-spec.md'),
      deliveredAt: Date.now() - 1800
    },
    launched: [
      {
        agent: 'antigravity',
        slotId: 'antigravity',
        displayLabel: 'Antigravity · Claude Opus 5.5',
        status: 'accepted',
        stage: 'promptDelivered',
        requested: { model: 'claude-opus-5-5', effort: 'high' },
        effective: { model: 'claude-opus-5-5', effort: 'high' },
        reportPath: path.join(reportDirA, 'antigravity-review.md')
      },
      {
        agent: 'antigravity',
        slotId: 'antigravity__2',
        displayLabel: 'Antigravity · Gemini 4 Carbon',
        status: 'accepted',
        stage: 'promptDelivered',
        requested: { model: 'gemini-4-carbon', effort: 'high' },
        effective: { model: 'gemini-4-carbon', effort: 'high' },
        reportPath: path.join(reportDirA, 'antigravity__2-review.md')
      }
    ]
  }
  saveRun(runAmbig)

  const stopCallsA: string[][] = []
  const execStopAmbig = async (_bin: string, args: string[]) => {
    stopCallsA.push(args)
    if (args[0] === 'orchestration' && args[1] === 'worker-list') {
      // Deliberately reversed order with NO slotId/specFile/taskTitle distinguishing fields
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            workers: [
              { dispatchId: 'disp-extra-first', taskId: 'task-extra-first', agent: 'antigravity', workerSessionId: 'orca_session_id:w-extra', state: 'running' },
              { dispatchId: 'disp-primary-second', taskId: 'task-primary-second', agent: 'antigravity', workerSessionId: 'orca_session_id:w-primary', state: 'running' }
            ]
          }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  await stopActiveReview({ run: runAmbig, uiLocale: 'en', execute: execStopAmbig })
  const stoppedDispatchesA = stopCallsA
    .filter((a) => a[0] === 'orchestration' && a[1] === 'worker-stop')
    .map((a) => a[a.indexOf('--dispatch') + 1])
  assert.ok(stoppedDispatchesA.includes('disp-extra-first') && stoppedDispatchesA.includes('disp-primary-second'), 'M8: both ambiguous workers must still be stopped')
  const releasedDispatchesA = stopCallsA
    .filter((a) => a[0] === 'orchestration' && a[1] === 'worker-release')
    .map((a) => a[a.indexOf('--dispatch') + 1])
  assert.ok(releasedDispatchesA.includes('disp-extra-first') && releasedDispatchesA.includes('disp-primary-second'), 'M8: both ambiguous workers must still be released')
  const persistedAmbig = JSON.parse(fs.readFileSync(path.join(reportDirA, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
  assert.equal(persistedAmbig.launched[0].dispatchId, undefined, 'M8: ambiguous worker-list must NOT guess-bind dispatchId onto slot 1')
  assert.equal(persistedAmbig.launched[1].dispatchId, undefined, 'M8: ambiguous worker-list must NOT guess-bind dispatchId onto slot 2')

  // M8 (Part B — distinguishable specFile/taskTitle binds accurately even in reversed order)
  const reportDirB = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, 'm8-exact', '20261205T050001Z-exact')
  fs.mkdirSync(reportDirB, { recursive: true })
  const runExact = structuredClone(runAmbig)
  runExact.runId = '20261205T050001Z-exact'
  runExact.clientRequestId = `m8-exact-${randomUUID()}`
  runExact.reportDir = reportDirB
  runExact.summaryDocPath = path.join(reportDirB, 'review-summary.md')
  runExact.coordinator!.orchestrationRunId = 'orch-run-m8-exact'
  runExact.launched[0].reportPath = path.join(reportDirB, 'antigravity-review.md')
  runExact.launched[1].reportPath = path.join(reportDirB, 'antigravity__2-review.md')
  saveRun(runExact)

  const execStopExact = async (_bin: string, args: string[]) => {
    if (args[0] === 'orchestration' && args[1] === 'worker-list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            workers: [
              { dispatchId: 'disp-slot-2', taskId: 'task-slot-2', agent: 'antigravity', specFile: 'spec-antigravity__2.md', state: 'running' },
              { dispatchId: 'disp-slot-1', taskId: 'task-slot-1', agent: 'antigravity', specFile: 'spec-antigravity.md', state: 'running' }
            ]
          }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
  await stopActiveReview({ run: runExact, uiLocale: 'en', execute: execStopExact })
  const persistedExact = JSON.parse(fs.readFileSync(path.join(reportDirB, 'run-meta.json'), 'utf8')) as CrReviewLaunchResult
  assert.equal(persistedExact.launched[0].dispatchId, 'disp-slot-1', 'M8: specFile match binds exact primary slot')
  assert.equal(persistedExact.launched[1].dispatchId, 'disp-slot-2', 'M8: specFile match binds exact extra slot')

  // 3. I1: HISTORY.md fix queue log must render human-readable slot display label (not raw baseAgent)
  const reportDirI1 = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, 'i1-hist', '20261205T050002Z-hist')
  fs.mkdirSync(reportDirI1, { recursive: true })
  const runI1 = structuredClone(runAmbig)
  runI1.runId = '20261205T050002Z-hist'
  runI1.clientRequestId = `i1-hist-${randomUUID()}`
  runI1.reportDir = reportDirI1
  runI1.summaryDocPath = path.join(reportDirI1, 'review-summary.md')
  runI1.reportsComplete = true
  runI1.launched[0].stage = 'reportReady'
  runI1.launched[0].reportPath = path.join(reportDirI1, 'antigravity-review.md')
  runI1.launched[1].stage = 'reportReady'
  runI1.launched[1].reportPath = path.join(reportDirI1, 'antigravity__2-review.md')
  runI1.fixHandoff = {
    mode: 'multiAgentCrossReview',
    fixer: 'antigravity',
    fixerSlotId: 'antigravity__2',
    reReviewers: ['antigravity'],
    phase: 'completed',
    startedAt: Date.now() - 1000,
    reportPath: path.join(reportDirI1, 'fix-summary-antigravity__2.md'),
    queue: [
      {
        agent: 'antigravity',
        slotId: 'antigravity__2',
        phase: 'fixed',
        startedAt: Date.now() - 1000,
        completedAt: Date.now(),
        reportPath: path.join(reportDirI1, 'fix-summary-antigravity__2.md'),
        changedFiles: ['src/app.ts']
      }
    ]
  }
  const { historyDocPath } = writeRunSummaryArtifacts(runI1, 'en')
  const historyMd = fs.readFileSync(historyDocPath, 'utf8')
  assert.ok(
    historyMd.includes('Antigravity · Gemini 4 Carbon:fixed') &&
      !historyMd.includes('antigravity:fixed') &&
      !historyMd.includes('antigravity__2:fixed'),
    `I1: HISTORY.md must display extra slot displayLabel in fix queue log, got:\n${historyMd}`
  )
}))

// ── Test 10: Wave 4 regression (R2-1, R2-2, R2-5) ──
test('v1.4.0 Wave 4 regression (R2-1, R2-2, R2-5): foreign/stopped spec commands never steal active cursor, spaced report paths resolve cleanly, and default serviceTiers do not clobber Devin efforts', async () => isolated(async (dir) => {
  delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY

  // 1. R2-5: Default-only serviceTiers row must NOT overwrite earlier explicit Devin efforts metadata
  const cacheHome = path.join(dir, 'r2-5-cache')
  const dbPath = path.join(cacheHome, 'orca', 'agent-model-catalog.db')
  const rowDevinRich = encodeZ1(JSON.stringify({
    agent: 'devin',
    discovered: {
      models: [
        {
          id: 'gpt-review',
          label: 'GPT Review',
          efforts: [{ value: 'high', label: 'High' }, { value: 'max', label: 'Max' }]
        }
      ]
    }
  }))
  const rowDevinDefaultTierOnly = encodeZ1(JSON.stringify({
    agent: 'devin',
    discovered: {
      models: [
        {
          id: 'gpt-review',
          label: 'GPT Review',
          serviceTiers: [{ value: 'default', label: 'Default' }]
        }
      ]
    }
  }))
  createOrcaCatalogDb(dbPath, [rowDevinRich, rowDevinDefaultTierOnly])
  const catPreserved = discoverCatalog(false, cacheHome, 2000)
  assert.equal(catPreserved.devinSource, 'orca-cache')
  const groupPreserved = catPreserved.devinVendors.flatMap((v) => v.models).find((m) => m.family === 'GPT Review')
  assert.deepEqual(
    groupPreserved?.efforts.map((e) => e.id),
    ['gpt-review-high', 'gpt-review-max'],
    'R2-5: newer Devin row with only default serviceTiers must not clobber earlier high/max efforts'
  )

  // Non-default serviceTier in a newer row IS genuine metadata and supersedes earlier row
  const rowDevinPriorityTier = encodeZ1(JSON.stringify({
    agent: 'devin',
    discovered: {
      models: [
        {
          id: 'gpt-review',
          label: 'GPT Review',
          serviceTiers: [{ value: 'priority', label: 'Fast' }]
        }
      ]
    }
  }))
  createOrcaCatalogDb(dbPath + '.v2', [rowDevinRich, rowDevinDefaultTierOnly, rowDevinPriorityTier])
  fs.renameSync(dbPath + '.v2', dbPath)
  const catUpdated = discoverCatalog(false, cacheHome, 2000)
  const groupUpdated = catUpdated.devinVendors.flatMap((v) => v.models).find((m) => m.family === 'GPT Review')
  assert.equal(
    groupUpdated?.efforts[0]?.speeds?.[0]?.value,
    'fast',
    'R2-5: newer Devin row with genuine non-default serviceTier should still update catalog'
  )

  // 2. R2-1 & R2-2: Use a report root directory WITH SPACES ("review reports")
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  const spacedReportsRoot = path.join(dir, 'review reports')
  fs.mkdirSync(spacedReportsRoot, { recursive: true })
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = spacedReportsRoot

  const proj = path.join(dir, 'devin-r2-hook-repo')
  initGitRepo(proj)
  fs.writeFileSync(path.join(proj, 'src/app.ts'), 'export const v = 42\n', 'utf8')
  const ws = mkWorkspace(proj, 'ws-r2-hook')
  const catalog = discoverCatalog(true)

  const cfg = createDefaultConfig()
  cfg.devinLaunchHook = false
  cfg.agents.devin = {
    vendor: 'Claude',
    family: 'Claude Opus 5.5',
    model: 'claude-opus-5-5-xhigh',
    fast: false
  }
  cfg.extraSlots = {
    devin__2: {
      id: 'devin__2',
      baseAgent: 'devin',
      choice: {
        vendor: 'OpenAI',
        family: 'GPT-6.2 Astra',
        model: 'gpt-6.2-astra-high',
        fast: false
      }
    }
  }
  cfg.reviewers = ['devin', 'devin__2']
  cfg.defaultAgent = 'devin'
  writeConfig(cfg, 'missing', process.env.CR_MODEL_SWITCHER_CONFIG_PATH!)

  const fastExec = async (_bin: string, args: string[]) => {
    const sub = args.slice(0, 2).join(' ')
    if (sub === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (sub === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    if (sub === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [] }] } }), stderr: '' }
    if (sub === 'agent launch' || sub === 'agent start') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { outcome: { kind: 'structured', handle: 'orca_session_id:coord-r2' }, prompt: { outcome: 'journaled' }, operationId: 'op-r2' }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  // Launch run A and immediately mark it stopped (stop-requested.json + stopRequestedAt)
  let settledA: CrReviewLaunchResult | undefined
  const runA = runMultiAgentReview({
    config: cfg,
    workspace: ws,
    catalog,
    clientRequestId: `r2-stopped-a-${randomUUID()}`,
    uiLocale: 'en',
    execute: fastExec,
    onSettled: (r) => { settledA = r }
  })
  for (let i = 0; i < 60 && !settledA; i++) await sleep(15)
  assert.ok(settledA)
  fs.writeFileSync(path.join(runA.reportDir, 'stop-requested.json'), JSON.stringify({ requestedAt: Date.now() }), 'utf8')
  const stoppedA = structuredClone(settledA!)
  stoppedA.stopRequestedAt = Date.now()
  saveRun(stoppedA)

  // Launch active run B in the same workspace under spaced report root
  await sleep(10)
  let settledB: CrReviewLaunchResult | undefined
  const runB = runMultiAgentReview({
    config: cfg,
    workspace: ws,
    catalog,
    clientRequestId: `r2-active-b-${randomUUID()}`,
    uiLocale: 'en',
    execute: fastExec,
    onSettled: (r) => { settledB = r }
  })
  for (let i = 0; i < 60 && !settledB; i++) await sleep(15)
  assert.ok(settledB)
  assert.ok(runB.reportDir.includes('review reports'), 'R2-2: reportDir must contain a space')

  const host = mockHost()
  host.respond('workspace.readContext', () => ({
    workspaceId: ws.workspaceId,
    displayName: ws.displayName,
    branch: ws.branch,
    terminals: []
  }))
  host.respond('workspace.list', () => ({
    workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', path: proj, branch: 'main', hostId: 'local', project: ws.project }],
    truncated: false
  }))
  host.respond('statusBar.update', () => ({ ok: true }))

  const worker = await mountWorker(main, { host })
  try {
    // R2-1: Explicit references to stopped run A's spec or ordinary docs/spec-devin.md while run B is active
    // MUST skip injection AND MUST NOT advance run B's sequential cursor.
    const hookStoppedSpec = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `devin "[CR] read ${path.join(runA.reportDir, 'spec-devin__2.md')}"`,
      env: {}
    })
    assert.equal(
      extractHookEnv(hookStoppedSpec)?.DEVIN_MODEL,
      undefined,
      'R2-1: referencing stopped run A spec-devin__2.md while run B is active must not inject DEVIN_MODEL'
    )

    const hookDocsSpec = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin "explain docs/spec-devin.md"',
      env: {}
    })
    assert.equal(
      extractHookEnv(hookDocsSpec)?.DEVIN_MODEL,
      undefined,
      'R2-1: ordinary command mentioning docs/spec-devin.md while run B is active must not inject DEVIN_MODEL'
    )

    const hookStoppedCoord = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `devin "[CR] run ${path.join(runA.reportDir, 'coordinator-spec.md')}"`,
      env: {}
    })
    assert.equal(
      extractHookEnv(hookStoppedCoord)?.DEVIN_MODEL,
      undefined,
      'R2-1: referencing stopped run A coordinator-spec.md while run B is active must not inject DEVIN_MODEL'
    )

    // Subsequent normal reviewer launches for active run B must still start at slot 0 (Opus), then slot 1 (Astra)
    const hookB1 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    const hookB2 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    assert.equal(extractHookEnv(hookB1)?.DEVIN_MODEL, 'claude-opus-5-5-xhigh', 'R2-1: B 1st normal launch still receives Opus')
    assert.equal(extractHookEnv(hookB2)?.DEVIN_MODEL, 'gpt-6.2-astra-high', 'R2-1: B 2nd normal launch still receives Astra')

    // R2-2: Launch fresh active run C under spaced path — explicitly start devin__2 first via spaced path, then generic slot -> Astra then Opus!
    let settledC: CrReviewLaunchResult | undefined
    const runC = runMultiAgentReview({
      config: cfg,
      workspace: ws,
      catalog,
      clientRequestId: `r2-spaced-c-${randomUUID()}`,
      uiLocale: 'en',
      execute: fastExec,
      onSettled: (r) => { settledC = r }
    })
    for (let i = 0; i < 60 && !settledC; i++) await sleep(15)
    assert.ok(settledC)
    // Mark run B stopped so C is unambiguously the active run
    fs.writeFileSync(path.join(runB.reportDir, 'stop-requested.json'), JSON.stringify({ requestedAt: Date.now() }), 'utf8')
    const stoppedB = structuredClone(settledB!)
    stoppedB.stopRequestedAt = Date.now()
    saveRun(stoppedB)

    const spacedSpec2 = path.join(runC.reportDir, 'spec-devin__2.md')
    const spacedCoord = path.join(runC.reportDir, 'coordinator-spec.md')

    // Coordinator command with spaced path must receive primary Opus WITHOUT consuming reviewer cursor
    const hookSpacedCoord = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `devin "[CR] follow '${spacedCoord}'"`,
      env: {}
    })
    assert.equal(extractHookEnv(hookSpacedCoord)?.DEVIN_MODEL, 'claude-opus-5-5-xhigh', 'R2-2: spaced coordinator-spec.md resolves coordinator model')

    // Explicitly launch extra slot devin__2 FIRST with spaced path -> must get Astra and mark devin__2 assigned
    const hookSpacedExtraFirst = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `devin "[CR] read ${spacedSpec2}"`,
      env: {}
    })
    assert.equal(
      extractHookEnv(hookSpacedExtraFirst)?.DEVIN_MODEL,
      'gpt-6.2-astra-high',
      'R2-2: spaced path to spec-devin__2.md must resolve Astra instead of truncating at space'
    )

    // Generic launch right after must pick remaining primary slot (Opus), NOT duplicate Astra
    const hookGenericRemaining = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    assert.equal(
      extractHookEnv(hookGenericRemaining)?.DEVIN_MODEL,
      'claude-opus-5-5-xhigh',
      'R2-2: generic launch after spaced explicit devin__2 launch must pick primary Opus'
    )

    // Single-quoted & double-quoted spaced paths and commands with an earlier unrelated spaced path all resolve devin__2 cleanly
    const hookSpacedQuoted = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `devin --prompt "compare /tmp/other dir/foo.ts with '${spacedSpec2}'"`,
      env: {}
    })
    assert.equal(
      extractHookEnv(hookSpacedQuoted)?.DEVIN_MODEL,
      'gpt-6.2-astra-high',
      'R2-2: quoted spaced spec-devin__2.md path after an earlier spaced path must resolve Astra'
    )
  } finally {
    await worker.deactivate()
  }
}))

// ── Test 11: Wave 4 regression (R2-3, R2-4) ──
test('v1.4.0 Wave 4 regression (R2-3, R2-4): reconcileRunStatus fixing/fixApplied scans Round 2 Devin slots without nextRunId, and sibling independent Round 1 never hijacks A2', async () => isolated(async (dir) => {
  const projA = path.join(dir, 'shared-project')
  const projSibling = path.join(dir, 'shared-project-wt2')
  initGitRepo(projA)
  execFileSync('git', ['-C', projA, 'worktree', 'add', '-b', 'feat-sibling', projSibling], { stdio: 'ignore' })
  fs.writeFileSync(path.join(projA, 'src/app.ts'), 'export const v = 100\n', 'utf8')

  const wsA = mkWorkspace(projA, 'ws-r2-lineage-a', 'main')
  const catalog = discoverCatalog(true)

  const cfg = createDefaultConfig()
  cfg.devinLaunchHook = false
  cfg.agents.devin = {
    vendor: 'Claude',
    family: 'Claude Opus 5.5',
    model: 'claude-opus-5-5-xhigh',
    fast: false
  }
  cfg.extraSlots = {
    devin__2: {
      id: 'devin__2',
      baseAgent: 'devin',
      choice: {
        vendor: 'OpenAI',
        family: 'GPT-6.2 Astra',
        model: 'gpt-6.2-astra-high',
        fast: false
      }
    }
  }
  cfg.reviewers = ['codex', 'devin', 'devin__2']
  cfg.defaultAgent = 'codex'
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true // codex fixes -> real reconcileRunStatus drives fixing -> fixApplied cleanly while devin + devin__2 enter Round 2
  cfg.reviewPolicy.maxRounds = 3
  writeConfig(cfg, 'missing', process.env.CR_MODEL_SWITCHER_CONFIG_PATH!)

  const fastExec = async (_bin: string, args: string[]) => {
    const sub = args.slice(0, 2).join(' ')
    if (sub === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (sub === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    if (sub === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: wsA.workspaceId, path: projA, hostId: 'local', agents: [] }] } }), stderr: '' }
    if (sub === 'agent launch' || sub === 'agent start') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { outcome: { kind: 'structured', handle: 'orca_session_id:coord-r2-lineage' }, prompt: { outcome: 'journaled' }, operationId: 'op-r2-lin' }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  let settledA: CrReviewLaunchResult | undefined
  const reqIdA = `r2-lineage-a-${randomUUID()}`
  const runA = runMultiAgentReview({
    config: cfg,
    workspace: wsA,
    catalog,
    clientRequestId: reqIdA,
    uiLocale: 'en',
    execute: fastExec,
    onSettled: (r) => { settledA = r }
  })
  for (let i = 0; i < 60 && !settledA; i++) await sleep(15)
  assert.ok(settledA)

  // Land all Round 1 reports with blocking findings
  fs.writeFileSync(
    path.join(runA.reportDir, 'codex-review.md'),
    '# Review\n\n## Summary\n\n- Verdict: BLOCKED\n\n### [High] Null guard missing\n- File: `src/app.ts:1`\n- Problem: missing null check\n',
    'utf8'
  )
  fs.writeFileSync(
    path.join(runA.reportDir, 'devin-review.md'),
    '# Review\n\n## Summary\n\n- Verdict: BLOCKED\n\n### [High] Null guard missing\n- File: `src/app.ts:1`\n- Problem: missing null check\n',
    'utf8'
  )
  fs.writeFileSync(
    path.join(runA.reportDir, 'devin__2-review.md'),
    '# Review\n\n## Summary\n\n- Verdict: BLOCKED\n\n### [Medium] Missing validation\n- File: `src/app.ts:1`\n- Problem: missing validation\n',
    'utf8'
  )

  // R2-3 Part 1: Real reconcileRunStatus enters fixHandoff.phase === 'fixing' (nextRunId not yet populated)
  writeCoordinatorState(runA.reportDir, {
    schemaVersion: 1,
    runId: runA.runId,
    round: 1,
    maxRounds: 3,
    projectDir: projA,
    phase: 'fixing',
    expectedReviewers: ['codex', 'devin'],
    expectedSlots: ['codex', 'devin', 'devin__2'],
    updatedAt: Date.now()
  })
  const reconciledFixing = reconcileRunStatus(reqIdA)
  assert.equal(reconciledFixing?.fixHandoff?.phase, 'fixing', 'R2-3 setup: reconcileRunStatus must enter fixing phase')
  assert.equal(reconciledFixing?.fixHandoff?.nextRunId, undefined, 'R2-3 setup: nextRunId is not yet set')

  // Coordinator creates Round 2 directory A2 with spec-devin.md & spec-devin__2.md
  const bucketDir = path.dirname(runA.reportDir)
  const runIdA2 = new Date(Date.now() + 2000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z') + '-r2'
  const dirA2 = path.join(bucketDir, runIdA2)
  fs.mkdirSync(dirA2, { recursive: true })
  fs.writeFileSync(path.join(dirA2, 'spec-devin.md'), '# Round 2 spec devin\n', 'utf8')
  fs.writeFileSync(path.join(dirA2, 'spec-devin__2.md'), '# Round 2 spec devin__2\n', 'utf8')

  const slotsDuringFixing = getActiveDevinLaunchSlots(wsA.workspaceId)
  assert.equal(slotsDuringFixing?.phase, 'followUp', 'R2-3: fixing phase without nextRunId must still discover Round 2 dir')
  assert.equal(slotsDuringFixing?.reportDir, dirA2)
  assert.deepEqual(slotsDuringFixing?.slots, [
    { slotId: 'devin', model: 'claude-opus-5-5-xhigh' },
    { slotId: 'devin__2', model: 'gpt-6.2-astra-high' }
  ])
  assert.equal(hasActiveReviewForAgent(wsA.workspaceId, 'devin'), true)

  // R2-3 Part 2: Remove A2 briefly so real reconcileRunStatus transitions cleanly to fixApplied with nextRunId=undefined,
  // then recreate A2 (simulating coordinator creating -r2 right after fixApplied before next reconcile)
  fs.rmSync(dirA2, { recursive: true, force: true })
  const fixSummaryPath = path.join(runA.reportDir, 'fix-summary-codex.md')
  fs.writeFileSync(fixSummaryPath, '# Codex Fix Summary\n\n- Fixed H1 and M1 in `src/app.ts`\n', 'utf8')
  writeCoordinatorState(runA.reportDir, {
    schemaVersion: 1,
    runId: runA.runId,
    round: 1,
    maxRounds: 3,
    projectDir: projA,
    phase: 'verifying',
    decision: 'fixed',
    fixSummaryPath: 'fix-summary-codex.md',
    expectedReviewers: ['codex', 'devin'],
    expectedSlots: ['codex', 'devin', 'devin__2'],
    updatedAt: Date.now()
  })
  const reconciledFixApplied = reconcileRunStatus(reqIdA)
  assert.equal(reconciledFixApplied?.fixHandoff?.phase, 'fixApplied', 'R2-3 setup: reconcileRunStatus must enter fixApplied phase')
  assert.equal(reconciledFixApplied?.fixHandoff?.nextRunId, undefined)

  fs.mkdirSync(dirA2, { recursive: true })
  fs.writeFileSync(path.join(dirA2, 'spec-devin.md'), '# Round 2 spec devin\n', 'utf8')
  fs.writeFileSync(path.join(dirA2, 'spec-devin__2.md'), '# Round 2 spec devin__2\n', 'utf8')

  const slotsDuringFixApplied = getActiveDevinLaunchSlots(wsA.workspaceId)
  assert.equal(slotsDuringFixApplied?.phase, 'followUp', 'R2-3: fixApplied phase without nextRunId must discover Round 2 dir')
  assert.deepEqual(slotsDuringFixApplied?.slots, [
    { slotId: 'devin', model: 'claude-opus-5-5-xhigh' },
    { slotId: 'devin__2', model: 'gpt-6.2-astra-high' }
  ])

  // R2-4: Now create a NEWER independent Round 1 run B in the SAME project report bucket!
  const runIdIndepB = new Date(Date.now() + 5000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z') + '-indep-b'
  const dirIndepB = path.join(bucketDir, runIdIndepB)
  fs.mkdirSync(dirIndepB, { recursive: true })
  fs.writeFileSync(path.join(dirIndepB, 'spec-devin.md'), '# Independent Round 1 B spec\n', 'utf8')
  fs.writeFileSync(
    path.join(dirIndepB, 'run-meta.json'),
    JSON.stringify({
      runId: runIdIndepB,
      revision: 1,
      clientRequestId: `indep-b-${randomUUID()}`,
      round: 1,
      maxRounds: 3,
      startedAt: Date.now() + 5000,
      project: wsA.project,
      workspacePath: projSibling,
      workspaceId: 'ws-sibling-b',
      reportDir: dirIndepB,
      launched: [
        {
          agent: 'devin',
          slotId: 'devin',
          status: 'accepted',
          stage: 'promptDelivered',
          requested: { model: 'nemotron-3-5' },
          effective: { model: 'nemotron-3-5' },
          reportPath: path.join(dirIndepB, 'devin-review.md')
        }
      ]
    }),
    'utf8'
  )
  writeCoordinatorState(dirIndepB, {
    schemaVersion: 1,
    runId: runIdIndepB,
    round: 1,
    maxRounds: 3,
    projectDir: projSibling,
    phase: 'dispatching',
    expectedReviewers: ['devin'],
    expectedSlots: ['devin'],
    updatedAt: Date.now() + 5000
  })

  // Link A2 -> A via previousRunId and parent A -> A2 via nextRoundDir
  writeCoordinatorState(dirA2, {
    schemaVersion: 1,
    runId: runIdA2,
    round: 2,
    maxRounds: 3,
    projectDir: projA,
    previousRunId: runA.runId,
    phase: 'dispatching',
    expectedReviewers: ['devin'],
    expectedSlots: ['devin', 'devin__2'],
    updatedAt: Date.now() + 2000
  })
  writeCoordinatorState(runA.reportDir, {
    schemaVersion: 1,
    runId: runA.runId,
    round: 1,
    maxRounds: 3,
    projectDir: projA,
    phase: 'verifying',
    decision: 'fixed',
    fixSummaryPath: 'fix-summary-codex.md',
    nextRoundDir: runIdA2,
    expectedReviewers: ['codex', 'devin'],
    expectedSlots: ['codex', 'devin', 'devin__2'],
    updatedAt: Date.now() + 2500
  })

  // Part A (explicit nextRoundDir): A must resolve A2, NEVER hijacked by newer independent Round 1 B
  const slotsExplicitLineage = getActiveDevinLaunchSlots(wsA.workspaceId)
  assert.equal(slotsExplicitLineage?.reportDir, dirA2, 'R2-4: explicit nextRoundDir must lock onto A2 over newer independent Round 1 B')
  assert.deepEqual(slotsExplicitLineage?.slots, [
    { slotId: 'devin', model: 'claude-opus-5-5-xhigh' },
    { slotId: 'devin__2', model: 'gpt-6.2-astra-high' }
  ])

  // Verify hook injects A2's Opus -> Astra (NOT B's nemotron-3-5)
  const host = mockHost()
  host.respond('workspace.readContext', () => ({
    workspaceId: wsA.workspaceId,
    displayName: wsA.displayName,
    branch: wsA.branch,
    terminals: []
  }))
  host.respond('workspace.list', () => ({
    workspaces: [{ id: wsA.workspaceId, name: wsA.displayName, kind: 'worktree', path: projA, branch: 'main', hostId: 'local', project: wsA.project }],
    truncated: false
  }))
  host.respond('statusBar.update', () => ({ ok: true }))
  const worker = await mountWorker(main, { host })
  try {
    const h1 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    const h2 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    assert.equal(extractHookEnv(h1)?.DEVIN_MODEL, 'claude-opus-5-5-xhigh', 'R2-4: A2 slot 1 gets Opus, not B nemotron')
    assert.equal(extractHookEnv(h2)?.DEVIN_MODEL, 'gpt-6.2-astra-high', 'R2-4: A2 slot 2 gets Astra, not B nemotron')
  } finally {
    await worker.deactivate()
  }

  // Part B (fallback scan without nextRoundDir / nextRunId): previousRunId + Round 1 exclusion still picks A2 over B
  writeCoordinatorState(runA.reportDir, {
    schemaVersion: 1,
    runId: runA.runId,
    round: 1,
    maxRounds: 3,
    projectDir: projA,
    phase: 'verifying',
    decision: 'fixed',
    fixSummaryPath: 'fix-summary-codex.md',
    expectedReviewers: ['codex', 'devin'],
    expectedSlots: ['codex', 'devin', 'devin__2'],
    updatedAt: Date.now() + 3000
  })
  const slotsFallbackLineage = getActiveDevinLaunchSlots(wsA.workspaceId)
  assert.equal(slotsFallbackLineage?.reportDir, dirA2, 'R2-4: fallback scan must match previousRunId=A and skip independent Round 1 B')

  // Part C: Once A2 completes, independent Round 1 B must NEVER be picked up by either getActiveDevinLaunchSlots or hasActiveReviewForAgent
  fs.writeFileSync(path.join(dirA2, 'devin-review.md'), '# A2 devin done\n', 'utf8')
  fs.writeFileSync(path.join(dirA2, 'devin__2-review.md'), '# A2 devin__2 done\n', 'utf8')
  assert.equal(getActiveDevinLaunchSlots(wsA.workspaceId), null, 'R2-4: after A2 finishes, independent Round 1 B must NOT hijack A')
  assert.equal(hasActiveReviewForAgent(wsA.workspaceId, 'devin'), false, 'R2-4: hasActiveReviewForAgent must stay consistent and ignore independent Round 1 B')
}))

// ── Test 12: Wave 5 regression (R3-1, R3-4) ──
test('v1.4.0 Wave 5 regression (R3-1, R3-4): multi-hop lineage A1->A2->A3 resolves A3 devin__2 over sibling Round 1 B, and spec-only Round 1 B never supersedes spec-only A2', async () => isolated(async (dir) => {
  const projA = path.join(dir, 'wave5-lineage-repo')
  const projSibling = path.join(dir, 'wave5-lineage-wt2')
  initGitRepo(projA)
  execFileSync('git', ['-C', projA, 'worktree', 'add', '-b', 'feat-w5', projSibling], { stdio: 'ignore' })
  fs.writeFileSync(path.join(projA, 'src/app.ts'), 'export const v = 500\n', 'utf8')

  const wsA = mkWorkspace(projA, 'ws-w5-lineage-a', 'main')
  const catalog = discoverCatalog(true)

  const cfg = createDefaultConfig()
  cfg.devinLaunchHook = false
  cfg.agents.devin = {
    vendor: 'Claude',
    family: 'Claude Opus 5.5',
    model: 'claude-opus-5-5-xhigh',
    fast: false
  }
  cfg.extraSlots = {
    devin__2: {
      id: 'devin__2',
      baseAgent: 'devin',
      choice: {
        vendor: 'OpenAI',
        family: 'GPT-6.2 Astra',
        model: 'gpt-6.2-astra-high',
        fast: false
      }
    }
  }
  cfg.reviewers = ['codex', 'devin', 'devin__2']
  cfg.defaultAgent = 'codex'
  cfg.reviewPolicy.autoFixAndReReview = true
  cfg.reviewPolicy.fixWithReviewer = true
  cfg.reviewPolicy.maxRounds = 3
  writeConfig(cfg, 'missing', process.env.CR_MODEL_SWITCHER_CONFIG_PATH!)

  const fastExec = async (_bin: string, args: string[]) => {
    const sub = args.slice(0, 2).join(' ')
    if (sub === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (sub === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    if (sub === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: wsA.workspaceId, path: projA, hostId: 'local', agents: [] }] } }), stderr: '' }
    if (sub === 'agent launch' || sub === 'agent start') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { outcome: { kind: 'structured', handle: 'orca_session_id:coord-w5-lin' }, prompt: { outcome: 'journaled' }, operationId: 'op-w5-lin' }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  let settledA1: CrReviewLaunchResult | undefined
  const reqIdA1 = `w5-a1-${randomUUID()}`
  const runA1 = runMultiAgentReview({
    config: cfg,
    workspace: wsA,
    catalog,
    clientRequestId: reqIdA1,
    uiLocale: 'en',
    execute: fastExec,
    onSettled: (r) => { settledA1 = r }
  })
  for (let i = 0; i < 60 && !settledA1; i++) await sleep(15)
  assert.ok(settledA1)

  // Finish Round 1 reports with blocking findings & drive real reconcileRunStatus into fixing (no nextRunId)
  fs.writeFileSync(
    path.join(runA1.reportDir, 'codex-review.md'),
    '# Review\n\n## Summary\n\n- Verdict: BLOCKED\n\n### [High] Issue 1\n- File: `src/app.ts:1`\n- Problem: bug\n',
    'utf8'
  )
  fs.writeFileSync(
    path.join(runA1.reportDir, 'devin-review.md'),
    '# Review\n\n## Summary\n\n- Verdict: BLOCKED\n\n### [High] Issue 1\n- File: `src/app.ts:1`\n- Problem: bug\n',
    'utf8'
  )
  fs.writeFileSync(
    path.join(runA1.reportDir, 'devin__2-review.md'),
    '# Review\n\n## Summary\n\n- Verdict: BLOCKED\n\n### [Medium] Issue 2\n- File: `src/app.ts:1`\n- Problem: edge\n',
    'utf8'
  )
  for (const s of ['codex', 'devin', 'devin__2']) {
    fs.writeFileSync(path.join(runA1.reportDir, `${s}-cross-review.md`), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n', 'utf8')
  }
  const reconciledFixing = reconcileRunStatus(reqIdA1)
  assert.equal(reconciledFixing?.fixHandoff?.phase, 'fixing')
  assert.equal(reconciledFixing?.fixHandoff?.nextRunId, undefined)

  const bucketDir = path.dirname(runA1.reportDir)
  const fmtRunId = (offsetMs: number, suffix: string) =>
    new Date(Date.now() + offsetMs).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z') + `-${suffix}`

  // ── Part 1 (R3-4): Spec-only A2 (Round 2 + Previous run A1, NO JSON) vs newer spec-only independent Round 1 B (NO JSON) ──
  const idSpecA2 = fmtRunId(2000, 'spec-a2')
  const dirSpecA2 = path.join(bucketDir, idSpecA2)
  fs.mkdirSync(dirSpecA2, { recursive: true })
  fs.writeFileSync(
    path.join(dirSpecA2, 'spec-devin.md'),
    `# Code Review Spec\n- Round: 2 / 3\n- Previous run: ${runA1.runId}\n`,
    'utf8'
  )
  fs.writeFileSync(
    path.join(dirSpecA2, 'spec-devin__2.md'),
    `# Code Review Spec\n- Round: 2 / 3\n- Previous run: ${runA1.runId}\n`,
    'utf8'
  )

  const idSpecB = fmtRunId(5000, 'spec-indep-b')
  const dirSpecB = path.join(bucketDir, idSpecB)
  fs.mkdirSync(dirSpecB, { recursive: true })
  fs.writeFileSync(
    path.join(dirSpecB, 'spec-devin.md'),
    '# Code Review Spec\n- Round: 1 / 3\n- Workspace path: ' + projSibling + '\n',
    'utf8'
  )

  const specOnlySlots = getActiveDevinLaunchSlots(wsA.workspaceId)
  assert.equal(specOnlySlots?.reportDir, dirSpecA2, 'R3-4: spec-only Round 2 A2 must win over newer spec-only Round 1 B')
  assert.deepEqual(specOnlySlots?.slots, [
    { slotId: 'devin', model: 'claude-opus-5-5-xhigh' },
    { slotId: 'devin__2', model: 'gpt-6.2-astra-high' }
  ])

  // Once spec-only A2 completes, spec-only Round 1 B must NOT be selected by either helper
  fs.writeFileSync(path.join(dirSpecA2, 'devin-review.md'), '# A2 devin done\n', 'utf8')
  fs.writeFileSync(path.join(dirSpecA2, 'devin__2-review.md'), '# A2 devin__2 done\n', 'utf8')
  assert.equal(getActiveDevinLaunchSlots(wsA.workspaceId), null, 'R3-4: completed A2 must not fall back to spec-only Round 1 B')
  assert.equal(hasActiveReviewForAgent(wsA.workspaceId, 'devin'), false, 'R3-4: hasActiveReviewForAgent ignores spec-only Round 1 B')
  fs.rmSync(dirSpecA2, { recursive: true, force: true })
  fs.rmSync(dirSpecB, { recursive: true, force: true })

  // ── Part 2 (R3-1): Multi-hop lineage A1 -> A2 (done) -> A3 (only devin__2 Astra pending) alongside newer independent Round 1 B ──
  const idA2 = fmtRunId(3000, 'hop-a2')
  const dirA2 = path.join(bucketDir, idA2)
  fs.mkdirSync(dirA2, { recursive: true })
  fs.writeFileSync(path.join(dirA2, 'spec-devin.md'), '# A2 spec devin\n', 'utf8')
  fs.writeFileSync(path.join(dirA2, 'spec-devin__2.md'), '# A2 spec devin__2\n', 'utf8')
  fs.writeFileSync(path.join(dirA2, 'devin-review.md'), '# A2 devin complete\n', 'utf8')
  fs.writeFileSync(path.join(dirA2, 'devin__2-review.md'), '# A2 devin__2 complete\n', 'utf8')

  const idA3 = fmtRunId(6000, 'hop-a3')
  const dirA3 = path.join(bucketDir, idA3)
  fs.mkdirSync(dirA3, { recursive: true })
  fs.writeFileSync(path.join(dirA3, 'spec-devin.md'), '# A3 spec devin\n', 'utf8')
  fs.writeFileSync(path.join(dirA3, 'spec-devin__2.md'), '# A3 spec devin__2\n', 'utf8')
  fs.writeFileSync(path.join(dirA3, 'devin-review.md'), '# A3 devin already complete\n', 'utf8')
  // devin__2-review.md intentionally missing -> only devin__2 (Astra) pending in A3!

  const idIndepB = fmtRunId(9000, 'hop-indep-b')
  const dirIndepB = path.join(bucketDir, idIndepB)
  fs.mkdirSync(dirIndepB, { recursive: true })
  fs.writeFileSync(path.join(dirIndepB, 'spec-devin.md'), '# Independent B Round 1\n', 'utf8')
  writeCoordinatorState(dirIndepB, {
    schemaVersion: 1,
    runId: idIndepB,
    round: 1,
    maxRounds: 3,
    projectDir: projSibling,
    phase: 'dispatching',
    expectedReviewers: ['devin'],
    expectedSlots: ['devin'],
    updatedAt: Date.now() + 9000
  })

  // Form A: Explicit nextRoundDir chain A1 -> A2 -> A3
  writeCoordinatorState(runA1.reportDir, {
    schemaVersion: 1,
    runId: runA1.runId,
    round: 1,
    maxRounds: 3,
    projectDir: projA,
    phase: 'verifying',
    decision: 'fixed',
    nextRoundDir: idA2,
    expectedReviewers: ['codex', 'devin'],
    expectedSlots: ['codex', 'devin', 'devin__2'],
    updatedAt: Date.now() + 3000
  })
  writeCoordinatorState(dirA2, {
    schemaVersion: 1,
    runId: idA2,
    round: 2,
    maxRounds: 3,
    projectDir: projA,
    previousRunId: runA1.runId,
    phase: 'verifying',
    decision: 'fixed',
    nextRoundDir: idA3,
    expectedReviewers: ['codex', 'devin'],
    expectedSlots: ['codex', 'devin', 'devin__2'],
    updatedAt: Date.now() + 6000
  })
  writeCoordinatorState(dirA3, {
    schemaVersion: 1,
    runId: idA3,
    round: 3,
    maxRounds: 3,
    projectDir: projA,
    previousRunId: idA2,
    phase: 'dispatching',
    expectedReviewers: ['codex', 'devin'],
    expectedSlots: ['codex', 'devin', 'devin__2'],
    updatedAt: Date.now() + 6500
  })

  const slotsExplicitChain = getActiveDevinLaunchSlots(wsA.workspaceId)
  assert.equal(slotsExplicitChain?.reportDir, dirA3, 'R3-1 (explicit chain): must traverse A1->A2->A3 and select A3')
  assert.deepEqual(slotsExplicitChain?.slots, [{ slotId: 'devin__2', model: 'gpt-6.2-astra-high' }])
  assert.equal(hasActiveReviewForAgent(wsA.workspaceId, 'devin'), true, 'R3-1 (explicit chain): hasActiveReviewForAgent must be true for A3')

  const host = mockHost()
  host.respond('workspace.readContext', () => ({
    workspaceId: wsA.workspaceId,
    displayName: wsA.displayName,
    branch: wsA.branch,
    terminals: []
  }))
  host.respond('workspace.list', () => ({
    workspaces: [{ id: wsA.workspaceId, name: wsA.displayName, kind: 'worktree', path: projA, branch: 'main', hostId: 'local', project: wsA.project }],
    truncated: false
  }))
  host.respond('statusBar.update', () => ({ ok: true }))
  const worker = await mountWorker(main, { host })
  try {
    const hookExplicitA3 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    assert.equal(extractHookEnv(hookExplicitA3)?.DEVIN_MODEL, 'gpt-6.2-astra-high', 'R3-1 (explicit chain): injects A3 devin__2 Astra model')

    // Form B: Remove nextRoundDir from A1 and A2 -> previousRunId closure A1 <- A2 <- A3 still finds A3 over independent Round 1 B
    writeCoordinatorState(runA1.reportDir, {
      schemaVersion: 1,
      runId: runA1.runId,
      round: 1,
      maxRounds: 3,
      projectDir: projA,
      phase: 'verifying',
      decision: 'fixed',
      expectedReviewers: ['codex', 'devin'],
      expectedSlots: ['codex', 'devin', 'devin__2'],
      updatedAt: Date.now() + 7000
    })
    writeCoordinatorState(dirA2, {
      schemaVersion: 1,
      runId: idA2,
      round: 2,
      maxRounds: 3,
      projectDir: projA,
      previousRunId: runA1.runId,
      phase: 'verifying',
      decision: 'fixed',
      expectedReviewers: ['codex', 'devin'],
      expectedSlots: ['codex', 'devin', 'devin__2'],
      updatedAt: Date.now() + 7500
    })

    const slotsClosure = getActiveDevinLaunchSlots(wsA.workspaceId)
    assert.equal(slotsClosure?.reportDir, dirA3, 'R3-1 (previousRunId closure): must discover A3 via A1<-A2<-A3 closure without nextRoundDir')
    assert.deepEqual(slotsClosure?.slots, [{ slotId: 'devin__2', model: 'gpt-6.2-astra-high' }])
    assert.equal(hasActiveReviewForAgent(wsA.workspaceId, 'devin'), true)

    const hookClosureA3 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: wsA.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    assert.equal(extractHookEnv(hookClosureA3)?.DEVIN_MODEL, 'gpt-6.2-astra-high', 'R3-1 (closure): injects A3 devin__2 Astra model')

    // Stopping A3 must terminate without falling back to independent Round 1 B
    fs.writeFileSync(path.join(dirA3, 'stop-requested.json'), JSON.stringify({ requestedAt: Date.now() }), 'utf8')
    assert.equal(getActiveDevinLaunchSlots(wsA.workspaceId), null, 'R3-1: stopped A3 must not fall back to independent B')
    assert.equal(hasActiveReviewForAgent(wsA.workspaceId, 'devin'), false)
  } finally {
    await worker.deactivate()
  }
}))

// ── Test 13: Wave 5 regression (R3-2, R3-3) ──
test('v1.4.0 Wave 5 regression (R3-2, R3-3): absolute executable paths honor stopped-run checks equally to short commands, and punctuation after .md detects foreign specs without consuming active cursor', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'wave5-hook-repo')
  initGitRepo(proj)
  fs.writeFileSync(path.join(proj, 'src/app.ts'), 'export const v = 501\n', 'utf8')
  const ws = mkWorkspace(proj, 'ws-w5-hook', 'main')
  const catalog = discoverCatalog(true)

  const cfg = createDefaultConfig()
  cfg.devinLaunchHook = false
  cfg.agents.devin = {
    vendor: 'Claude',
    family: 'Claude Opus 5.5',
    model: 'claude-opus-5-5-xhigh',
    fast: false
  }
  cfg.extraSlots = {
    devin__2: {
      id: 'devin__2',
      baseAgent: 'devin',
      choice: {
        vendor: 'OpenAI',
        family: 'GPT-6.2 Astra',
        model: 'gpt-6.2-astra-high',
        fast: false
      }
    }
  }
  cfg.reviewers = ['devin', 'devin__2']
  cfg.defaultAgent = 'devin'
  writeConfig(cfg, 'missing', process.env.CR_MODEL_SWITCHER_CONFIG_PATH!)

  const fastExec = async (_bin: string, args: string[]) => {
    const sub = args.slice(0, 2).join(' ')
    if (sub === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (sub === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
    if (sub === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [] }] } }), stderr: '' }
    if (sub === 'agent launch' || sub === 'agent start') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { outcome: { kind: 'structured', handle: 'orca_session_id:coord-w5-hook' }, prompt: { outcome: 'journaled' }, operationId: 'op-w5-hook' }
        }),
        stderr: ''
      }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  // Launch two runs and stop both so NO active review exists (tests R3-2 legacy path with absolute executable)
  let settled1: CrReviewLaunchResult | undefined
  const run1 = runMultiAgentReview({
    config: cfg,
    workspace: ws,
    catalog,
    clientRequestId: `w5-stop1-${randomUUID()}`,
    uiLocale: 'en',
    execute: fastExec,
    onSettled: (r) => { settled1 = r }
  })
  for (let i = 0; i < 60 && !settled1; i++) await sleep(15)
  assert.ok(settled1)
  fs.writeFileSync(path.join(run1.reportDir, 'stop-requested.json'), JSON.stringify({ requestedAt: Date.now() }), 'utf8')
  const s1 = structuredClone(settled1!)
  s1.stopRequestedAt = Date.now()
  saveRun(s1)

  let settled2: CrReviewLaunchResult | undefined
  const run2 = runMultiAgentReview({
    config: cfg,
    workspace: ws,
    catalog,
    clientRequestId: `w5-stop2-${randomUUID()}`,
    uiLocale: 'en',
    execute: fastExec,
    onSettled: (r) => { settled2 = r }
  })
  for (let i = 0; i < 60 && !settled2; i++) await sleep(15)
  assert.ok(settled2)
  fs.writeFileSync(path.join(run2.reportDir, 'stop-requested.json'), JSON.stringify({ requestedAt: Date.now() }), 'utf8')
  const s2 = structuredClone(settled2!)
  s2.stopRequestedAt = Date.now()
  saveRun(s2)

  const host = mockHost()
  host.respond('workspace.readContext', () => ({
    workspaceId: ws.workspaceId,
    displayName: ws.displayName,
    branch: ws.branch,
    terminals: []
  }))
  host.respond('workspace.list', () => ({
    workspaces: [{ id: ws.workspaceId, name: ws.displayName, kind: 'worktree', path: proj, branch: 'main', hostId: 'local', project: ws.project }],
    truncated: false
  }))
  host.respond('statusBar.update', () => ({ ok: true }))

  const worker = await mountWorker(main, { host })
  try {
    const stoppedSpec2 = path.join(run2.reportDir, 'spec-devin__2.md')

    // R3-2: Short command and absolute-path executable referencing stopped spec-devin__2.md must both skip injection
    const hookShortStopped = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `devin "[CR] read ${stoppedSpec2}"`,
      env: {}
    })
    const hookAbsExeStopped = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: `/usr/local/bin/devin "[CR] read ${stoppedSpec2}"`,
      env: {}
    })
    const hookAbsExeRelDocs = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: '/usr/local/bin/devin read docs/spec-devin.md',
      env: {}
    })
    assert.equal(extractHookEnv(hookShortStopped)?.DEVIN_MODEL, undefined, 'R3-2: short command targeting stopped run must skip injection')
    assert.equal(extractHookEnv(hookAbsExeStopped)?.DEVIN_MODEL, undefined, 'R3-2: /usr/local/bin/devin targeting stopped run must skip injection identically')
    assert.equal(extractHookEnv(hookAbsExeRelDocs)?.DEVIN_MODEL, undefined, 'R3-2: /usr/local/bin/devin with relative docs/spec-devin.md must skip injection')

    // R3-3: Start an active dual-Devin run (Opus + Astra) and verify sentence punctuation after `.md` blocks cursor theft
    let settledActive: CrReviewLaunchResult | undefined
    runMultiAgentReview({
      config: cfg,
      workspace: ws,
      catalog,
      clientRequestId: `w5-active-${randomUUID()}`,
      uiLocale: 'en',
      execute: fastExec,
      onSettled: (r) => { settledActive = r }
    })
    for (let i = 0; i < 60 && !settledActive; i++) await sleep(15)
    assert.ok(settledActive)

    const hookPunctPeriod = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin "Summarize docs/spec-devin.md. Then run the tests."',
      env: {}
    })
    const hookPunctQuestion = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin "What changed in docs/spec-devin.md? Also check docs/coordinator-spec.md!"',
      env: {}
    })
    assert.equal(extractHookEnv(hookPunctPeriod)?.DEVIN_MODEL, undefined, 'R3-3: docs/spec-devin.md. must be detected as foreign spec and skip injection')
    assert.equal(extractHookEnv(hookPunctQuestion)?.DEVIN_MODEL, undefined, 'R3-3: docs/spec-devin.md? / coordinator-spec.md! must skip injection')

    // Subsequent two normal launches must still receive Opus then Astra in exact order
    const hookNorm1 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    const hookNorm2 = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin --interactive',
      env: {}
    })
    assert.equal(extractHookEnv(hookNorm1)?.DEVIN_MODEL, 'claude-opus-5-5-xhigh', 'R3-3: 1st normal launch still receives Opus')
    assert.equal(extractHookEnv(hookNorm2)?.DEVIN_MODEL, 'gpt-6.2-astra-high', 'R3-3: 2nd normal launch still receives Astra')

    // Verify `.mdx` / `.md5` suffixes are NOT misclassified as `.md` specs
    const hookMdx = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: ws.workspaceId,
      workspaceKind: 'worktree',
      command: 'devin "Check docs/spec-devin.mdx and docs/spec-devin.md5"',
      env: {}
    })
    assert.equal(
      extractHookEnv(hookMdx)?.DEVIN_MODEL,
      'claude-opus-5-5-xhigh',
      'R3-3: non-.md extensions (.mdx/.md5) must not falsely match spec-devin.md'
    )
  } finally {
    await worker.deactivate()
  }
}))
