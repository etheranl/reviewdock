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
  cleanupNativeClientSessionForItem,
  COORDINATOR_STATE_FILENAME,
  finalizeRunLifecycle,
  getActiveDevinLaunchSlots,
  getRunStatus,
  readRunReportDocument,
  reapplyFixerPatch,
  recomputeRunDedupedFindings,
  reconcileRunStatus,
  resolveFixPatchFileName,
  resolveFixPlan,
  revertFixerPatch,
  runMultiAgentReview,
  saveRun,
  writeCoordinatorState,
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
  assert.equal(builtinCat.agents.cursor[0]?.id, 'auto', 'Cursor fallback must keep auto first')
  const cursorIds = builtinCat.agents.cursor.map((m) => m.id)
  for (const requiredId of ['composer-2.5', 'claude-opus-5-5', 'claude-fable-5-2', 'gpt-6.2-astra', 'gemini-4-neon']) {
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
    const appliedFast = await worker.request('cr.applyPreset', {
      preset: 'fast',
      expectedRevision: setExtraAg.revision,
      expectedWorkspaceKey: keyA!
    })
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

  // Verify reviewer-fix plan freezes exact fixer slotId when extra slot leads
  const reviewerFixPlan = resolveFixPlan({
    policy: { ...cfg.reviewPolicy, fixWithReviewer: true },
    isGitWorkspace: true,
    dispatchMode: 'orchestrated',
    coordinatorStrategy: 'launched-session',
    coordinatorAgent: 'antigravity',
    reviewers: ['antigravity__2', 'antigravity']
  })
  assert.equal(reviewerFixPlan.executor, 'reviewer')
  assert.equal(reviewerFixPlan.agent, 'antigravity')
  assert.equal(reviewerFixPlan.slotId, 'antigravity__2')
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
