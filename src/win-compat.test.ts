import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import { discoverCatalog, SUPPORTED_UI_LOCALES } from './catalog'
import { resolveAgentCliBin } from './cli-probe'
import { createDefaultConfig } from './config'
import { renameSyncWithRetry, tryAtomicLinkLock } from './lock'
import type { CrReviewLaunchResult } from './protocol'
import { reviewDocStrings } from './review-i18n'
import {
  buildCoordinatorSpecMarkdown,
  buildReviewSpecMarkdown,
  cleanupNativeClientSessionForItem,
  runMultiAgentReview,
  sameLocalWorkspacePath,
  type FocusedWorkspaceInfo
} from './review-runner'
import { isSameRealPath, sameFile } from './runner/paths'
import {
  buildSqliteFileUri,
  isNodeSqliteAvailable,
  querySqliteRowsReadOnly,
  querySqliteScalarSync
} from './sqlite-ro'
import * as main from './worker'
import {
  deactivate,
  isPathContainedInDirForPlatform,
  tokenizeOrcaShellCommand
} from './worker'

async function isolated(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.cr-fixture-win-compat-'))
  const prev = {
    cfg: process.env.CR_MODEL_SWITCHER_CONFIG_PATH,
    rep: process.env.CR_MODEL_SWITCHER_REPORTS_DIR,
    skip: process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY,
    path: process.env.PATH,
    devinDb: process.env.REVIEWDOCK_DEVIN_SESSIONS_DB,
    devinBin: process.env.REVIEWDOCK_DEVIN_BIN,
    sqliteBin: process.env.REVIEWDOCK_SQLITE3_BIN,
    disableNodeSqlite: process.env.CR_MODEL_SWITCHER_DISABLE_NODE_SQLITE
  }
  process.env.CR_MODEL_SWITCHER_CONFIG_PATH = path.join(dir, 'cr-models.json')
  process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(dir, 'cr-reports')
  process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = '1'
  delete process.env.REVIEWDOCK_DEVIN_SESSIONS_DB
  delete process.env.REVIEWDOCK_DEVIN_BIN
  delete process.env.REVIEWDOCK_SQLITE3_BIN
  delete process.env.CR_MODEL_SWITCHER_DISABLE_NODE_SQLITE
  try {
    await fn(dir)
  } finally {
    deactivate()
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    restore('CR_MODEL_SWITCHER_CONFIG_PATH', prev.cfg)
    restore('CR_MODEL_SWITCHER_REPORTS_DIR', prev.rep)
    restore('CR_MODEL_SWITCHER_SKIP_DISCOVERY', prev.skip)
    restore('PATH', prev.path)
    restore('REVIEWDOCK_DEVIN_SESSIONS_DB', prev.devinDb)
    restore('REVIEWDOCK_DEVIN_BIN', prev.devinBin)
    restore('REVIEWDOCK_SQLITE3_BIN', prev.sqliteBin)
    restore('CR_MODEL_SWITCHER_DISABLE_NODE_SQLITE', prev.disableNodeSqlite)
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function mkWorkspace(dirPath: string, id = 'ws-win-1'): FocusedWorkspaceInfo {
  return {
    workspaceId: id,
    hostId: 'local',
    kind: 'worktree',
    path: dirPath,
    displayName: path.basename(dirPath),
    project: path.basename(dirPath),
    branch: 'dev'
  }
}

function makeTerminalReceipt(handle = 'term_win_1'): string {
  return JSON.stringify({
    ok: true,
    result: {
      operationId: 'op-win-term-1',
      outcome: { kind: 'terminal', handle },
      prompt: { outcome: 'handed-to-terminal' }
    }
  })
}

function makeChatReceipt(handle = 'structured-agent-session-win-1'): string {
  return JSON.stringify({
    ok: true,
    result: {
      operationId: 'op-win-chat-1',
      outcome: { kind: 'structured', handle },
      prompt: { outcome: 'journaled' }
    }
  })
}

// ── 1. agent.launch.before Windows '"\\"' unescaping + drive-case containment + R2-1 isolation ──
test('Win compat 1: agent.launch.before unescapes Orca Windows shell quotes, honors win32 drive case, and preserves R2-1 isolation', async () => isolated(async (dir) => {
  // 1a. Exact bug-report shell command tokenization
  const exactWinCmd =
    String.raw` devin '--permission-mode' 'bypass' '--respect-workspace-trust' 'false' '--' '[CR] SampleApp (dev) — Read and execute the ReviewDock orchestration coordinator brief at C:'"\\"'Users'"\\"'devuser'"\\"'.orca'"\\"'cr-reports'"\\"'SampleApp-ab8df2835ac7deeb'"\\"'20261212T193142768Z-194e6582-298f-4fa9-83c8-5528c4a28569'"\\"'coordinator-spec.md'`
  const tokens = tokenizeOrcaShellCommand(exactWinCmd)
  assert.equal(tokens[0], 'devin')
  assert.equal(tokens[1], '--permission-mode')
  assert.equal(tokens[2], 'bypass')
  assert.equal(tokens[5], '--')
  assert.equal(
    tokens[6],
    '\\[CR]'.slice(1) +
      ' SampleApp (dev) — Read and execute the ReviewDock orchestration coordinator brief at C:\\Users\\devuser\\.orca\\cr-reports\\SampleApp-ab8df2835ac7deeb\\20261212T193142768Z-194e6582-298f-4fa9-83c8-5528c4a28569\\coordinator-spec.md'
  )

  // Apostrophe + backslash splice inside spaces
  const spacedCmd = String.raw`devin '--' 'Read C:'"\\"'Users'"\\"'O'\''Brien'"\\"'spec-devin__2.md'`
  const spacedTokens = tokenizeOrcaShellCommand(spacedCmd)
  assert.equal(spacedTokens[2], "Read C:\\Users\\O'Brien\\spec-devin__2.md")

  // 1b. win32 drive-case & separator-insensitive path containment (while blocking escapes)
  assert.equal(
    isPathContainedInDirForPlatform(
      'c:/users/devuser/.orca/cr-reports/SampleApp/run1/spec-devin.md',
      'C:\\Users\\devuser\\.orca\\cr-reports\\SampleApp\\run1',
      'win32'
    ),
    true
  )
  assert.equal(
    isPathContainedInDirForPlatform(
      'C:\\Users\\devuser\\.orca\\cr-reports\\SampleApp\\stopped-run\\spec-devin.md',
      'C:\\Users\\devuser\\.orca\\cr-reports\\SampleApp\\run1',
      'win32'
    ),
    false
  )
  assert.equal(
    isPathContainedInDirForPlatform(
      'C:\\Users\\devuser\\.orca\\cr-reports\\SampleApp\\run1\\..\\other\\spec-devin.md',
      'C:\\Users\\devuser\\.orca\\cr-reports\\SampleApp\\run1',
      'win32'
    ),
    false
  )
  assert.equal(
    isPathContainedInDirForPlatform(
      'D:\\Users\\devuser\\.orca\\cr-reports\\SampleApp\\run1\\spec-devin.md',
      'C:\\Users\\devuser\\.orca\\cr-reports\\SampleApp\\run1',
      'win32'
    ),
    false
  )

  // 1c. Live agent.launch.before hook test: active run with Orca-escaped paths vs foreign stopped run
  const proj = path.join(dir, 'SampleApp')
  fs.mkdirSync(proj)
  const ws = mkWorkspace(proj, 'ws-hook-win')
  const cfg = createDefaultConfig()
  cfg.reviewers = ['devin', 'devin__2']
  cfg.agents.devin = { vendor: 'anthropic', family: 'claude-sonnet-4-5', model: 'claude-sonnet-4-5' }
  cfg.extraSlots = {
    devin__2: {
      id: 'devin__2',
      baseAgent: 'devin',
      choice: { vendor: 'openai', family: 'gpt-5-4', model: 'gpt-5-4-high' }
    }
  }
  const activeRun = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog: discoverCatalog(true),
      clientRequestId: `req_win_hook_${randomUUID().slice(0, 8)}`,
      dispatchMode: 'orchestrated',
      execute: async () => ({ stdout: makeChatReceipt(), stderr: '' }),
      onSettled: resolve
    })
  )

  // Construct an Orca-style '"\\"' spliced path using activeRun.reportDir (simulating Orca terminal injection)
  const spliceBackslashes = (p: string) => p.replace(/\//g, `'\"\\\\\"'`)
  const escapedSpec2 = spliceBackslashes(path.join(activeRun.reportDir, 'spec-devin__2.md'))
  const stoppedDir = path.join(path.dirname(activeRun.reportDir), '20260101T000000000Z-stopped')
  fs.mkdirSync(stoppedDir, { recursive: true })
  fs.writeFileSync(path.join(stoppedDir, 'stop-requested.json'), JSON.stringify({ requestedAt: Date.now() }))
  const stoppedSpec = path.join(stoppedDir, 'spec-devin.md')
  fs.writeFileSync(stoppedSpec, '# stopped')
  const escapedStoppedWinLike =
    String.raw` devin '--permission-mode' 'bypass' '--' '[CR] SampleApp — Read C:'"\\"'Users'"\\"'devuser'"\\"'.orca'"\\"'cr-reports'"\\"'stopped-old'"\\"'spec-devin.md'`

  const host = mockHost()
  host.respond('workspace.readContext', () => ({
    workspaceId: ws.workspaceId,
    displayName: ws.displayName,
    branch: ws.branch,
    terminals: []
  }))
  host.respond('workspace.list', () => ({
    workspaces: [{ id: ws.workspaceId, name: ws.displayName, path: proj, kind: 'worktree', hostId: 'local', project: ws.project, branch: ws.branch }],
    truncated: false
  }))
  const worker = await mountWorker(main, { host })

  // Active slot 2 matched via single-quoted command -> injects gpt-5-4-high
  const slot2Decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'devin',
    workspaceId: ws.workspaceId,
    workspaceKind: 'worktree',
    command: ` devin '--permission-mode' 'bypass' '--' '[CR] SampleApp — Read ${path.join(activeRun.reportDir, 'spec-devin__2.md')}'`,
    env: {}
  })
  assert.equal(slot2Decision.kind, 'continue')
  if (slot2Decision.kind === 'continue') {
    assert.equal(slot2Decision.event.env.DEVIN_MODEL, 'gpt-5-4-high')
  }

  // R2-1: Escaped foreign Windows path must NOT bind to activeRun or inject DEVIN_MODEL
  const foreignWinDecision = await worker.hooks.fire('agent.launch.before', {
    agent: 'devin',
    workspaceId: ws.workspaceId,
    workspaceKind: 'worktree',
    command: escapedStoppedWinLike,
    env: {}
  })
  assert.equal(foreignWinDecision.kind, 'continue')
  if (foreignWinDecision.kind === 'continue') {
    assert.equal(foreignWinDecision.event.env.DEVIN_MODEL, undefined, 'foreign Orca-escaped Windows spec path must not inherit active run DEVIN_MODEL')
  }

  // Explicit single-quoted --model must not be overridden
  const explicitQuotedModel = await worker.hooks.fire('agent.launch.before', {
    agent: 'devin',
    workspaceId: ws.workspaceId,
    workspaceKind: 'worktree',
    command: ` devin '--model' 'user-custom-model' '--' '${escapedSpec2}'`,
    env: {}
  })
  assert.equal(explicitQuotedModel.kind, 'continue')
  if (explicitQuotedModel.kind === 'continue') {
    assert.equal(explicitQuotedModel.event.env.DEVIN_MODEL, undefined, 'single-quoted --model flag must prevent DEVIN_MODEL override')
  }
}))

// ── 2. Layered read-only SQLite (node:sqlite primary + sqlite3 CLI fallback + zero sidecars) ──
test('Win compat 2: node:sqlite reads closed/live WAL DBs without sqlite3 CLI, releases handles, and falls back to sqlite3 CLI when unavailable', async () => isolated(async (dir) => {
  assert.equal(isNodeSqliteAvailable(), true, 'Node 24 runtime must provide built-in node:sqlite')
  assert.equal(
    buildSqliteFileUri('C:\\Users\\devuser\\AppData\\Roaming\\orca\\profile #1?.db', true, 'win32'),
    'file:/C:/Users/devuser/AppData/Roaming/orca/profile %231%3F.db?mode=ro&immutable=1'
  )

  // Create a closed WAL DB via node:sqlite itself (zero external sqlite3 dependency)
  const dbDir = path.join(dir, 'closed-wal')
  fs.mkdirSync(dbDir)
  const dbPath = path.join(dbDir, 'test.db')
  const { DatabaseSync } = await import('node:sqlite')
  const writer = new DatabaseSync(dbPath)
  writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES ('info', '{\"ok\":true}');")
  writer.close()

  // Remove PATH completely so sqlite3 CLI cannot exist; node:sqlite must still succeed with ZERO sidecars
  const emptyPath = path.join(dir, 'empty-bin')
  fs.mkdirSync(emptyPath)
  process.env.PATH = emptyPath

  const scalarRes = querySqliteScalarSync(dbPath, "SELECT value FROM meta WHERE key = 'info';", Date.now() + 2000)
  assert.equal(scalarRes.backend, 'node-sqlite')
  assert.equal(scalarRes.raw, '{"ok":true}')
  assert.equal(scalarRes.usedImmutable, true)
  const sidecars = fs.readdirSync(dbDir).filter(f => f.endsWith('-shm') || f.endsWith('-wal'))
  assert.deepEqual(sidecars, [], 'node:sqlite read on closed WAL DB must leave zero -shm/-wal sidecars')

  const rowsRes = await querySqliteRowsReadOnly(dbPath, 'SELECT key, value FROM meta;', { cwd: dir })
  assert.equal(rowsRes.ok, true)
  if (rowsRes.ok) {
    assert.equal(rowsRes.backend, 'node-sqlite')
    assert.deepEqual(rowsRes.rows, [{ key: 'info', value: '{"ok":true}' }])
  }

  // Verify handle was immediately closed (file can be renamed/deleted cleanly right away)
  const movedPath = path.join(dbDir, 'renamed.db')
  fs.renameSync(dbPath, movedPath)
  assert.equal(fs.existsSync(movedPath), true)

  // When node:sqlite is simulated unavailable AND sqlite3 CLI is absent -> graceful none (no throw), does not poison node:sqlite
  const absentRes = querySqliteScalarSync(movedPath, "SELECT value FROM meta WHERE key = 'info';", Date.now() + 2000, {
    nodeSqliteLoader: () => null
  })
  assert.equal(absentRes.backend, 'none')
  assert.equal(absentRes.raw, null)

  // Subsequent node:sqlite call must still succeed immediately
  const recoveredRes = querySqliteScalarSync(movedPath, "SELECT value FROM meta WHERE key = 'info';", Date.now() + 2000)
  assert.equal(recoveredRes.backend, 'node-sqlite')
  assert.equal(recoveredRes.raw, '{"ok":true}')

  // Fallback to real sqlite3 CLI when node:sqlite loader returns null (if sqlite3 exists on host)
  const hostSqlite = (() => {
    try { return execFileSync('/usr/bin/which', ['sqlite3'], { encoding: 'utf8' }).trim() } catch { return '' }
  })()
  if (hostSqlite) {
    const cliFallback = querySqliteScalarSync(movedPath, "SELECT value FROM meta WHERE key = 'info';", Date.now() + 2000, {
      nodeSqliteLoader: () => null,
      sqliteCliBin: hostSqlite
    })
    assert.equal(cliFallback.backend, 'sqlite3-cli')
    assert.equal(cliFallback.raw?.trim(), '{"ok":true}')
  }

  // Devin native session cleanup works via node:sqlite with ZERO sqlite3 on PATH
  const proj = path.join(dir, 'devin-clean-proj')
  fs.mkdirSync(proj)
  const repDir = path.join(dir, 'cr-reports', 'devin-clean', 'run-1')
  fs.mkdirSync(repDir, { recursive: true })
  const devinSpec = path.join(repDir, 'spec-devin.md')
  const devinRep = path.join(repDir, 'devin-review.md')
  fs.writeFileSync(devinSpec, '# spec')
  fs.writeFileSync(devinRep, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')
  fs.writeFileSync(path.join(repDir, 'review-summary.md'), '# summary\n')

  const sessionsDb = path.join(dir, 'devin-sessions.db')
  const startedAt = Date.now() - 5000
  const startedSec = Math.floor(startedAt / 1000)
  const sdb = new DatabaseSync(sessionsDb)
  sdb.exec(`
    CREATE TABLE sessions (id TEXT, working_directory TEXT, created_at INTEGER);
    CREATE TABLE message_nodes (session_id TEXT, row_id INTEGER, chat_message TEXT);
    CREATE TABLE prompt_history (id INTEGER, session_id TEXT, content TEXT);
  `)
  sdb.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('sess-win-node-sqlite', proj, startedSec + 1)
  sdb.prepare('INSERT INTO message_nodes VALUES (?, ?, ?)').run('sess-win-node-sqlite', 1, JSON.stringify({ role: 'user', content: `Read ${devinSpec}` }))
  sdb.close()

  const fakeDevinBin = path.join(dir, 'fake-devin.sh')
  const removedLog = path.join(dir, 'removed.log')
  fs.writeFileSync(fakeDevinBin, `#!/bin/sh\necho "$@" >> "${removedLog}"\n`, { mode: 0o700 })

  const runRecord: CrReviewLaunchResult = {
    runId: 'run-win-clean',
    revision: 1,
    clientRequestId: 'req_win_clean_1',
    round: 1,
    startedAt,
    project: 'devin-clean-proj',
    workspacePath: proj,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'ws-clean',
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    reportDir: repDir,
    focus: '',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoCloseCompletedSessions: true,
    dispatchMode: 'orchestrated',
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['devin'],
    actual: ['devin'],
    failed: [],
    reportsComplete: true,
    launched: [{
      agent: 'devin',
      status: 'accepted',
      stage: 'reportReady',
      requested: {},
      effective: {},
      reportPath: devinRep,
      launchRef: 'structworker_11111111-1111-4111-8111-111111111111'
    }]
  }
  const cleanRes = await cleanupNativeClientSessionForItem(runRecord, runRecord.launched[0], {
    env: {
      PATH: emptyPath,
      REVIEWDOCK_DEVIN_SESSIONS_DB: sessionsDb,
      REVIEWDOCK_DEVIN_BIN: fakeDevinBin
    }
  })
  assert.equal(cleanRes.status, 'deleted', 'Devin cleanup must succeed via node:sqlite even without sqlite3 in PATH')
  assert.deepEqual(cleanRes.sessionIds, ['sess-win-node-sqlite'])
  assert.match(fs.readFileSync(removedLog, 'utf8'), /rm --force sess-win-node-sqlite/)
}))

// ── 3. CLI probe + handed-to-terminal fail-fast + native Chat safety + Strategy 2 coordinator avoidance ──
test('Win compat 3: resolveAgentCliBin win32 lookup, handed-to-terminal fail-fast, native Chat non-interference, and Strategy 2 coordinator avoidance', async () => isolated(async (dir) => {
  // 3a. win32 binary discovery (.exe/.cmd/.bat, quoted PATH, %APPDATA%\npm, %USERPROFILE%\.local\bin)
  const winFiles = new Set([
    'C:\\Users\\devuser\\.local\\bin\\devin.exe',
    'C:\\Users\\devuser\\AppData\\Roaming\\npm\\codex.cmd',
    'C:\\Program Files\\Claude\\claude.exe'
  ])
  const existsWin = (p: string) => winFiles.has(p)
  const winEnv: NodeJS.ProcessEnv = {
    USERPROFILE: 'C:\\Users\\devuser',
    APPDATA: 'C:\\Users\\devuser\\AppData\\Roaming',
    PATH: '"C:\\Program Files\\Claude";C:\\Windows\\System32'
  }
  assert.equal(resolveAgentCliBin('devin', { platform: 'win32', env: winEnv, existsSync: existsWin }), 'C:\\Users\\devuser\\.local\\bin\\devin.exe')
  assert.equal(resolveAgentCliBin('codex', { platform: 'win32', env: winEnv, existsSync: existsWin }), 'C:\\Users\\devuser\\AppData\\Roaming\\npm\\codex.cmd')
  assert.equal(resolveAgentCliBin('claude', { platform: 'win32', env: winEnv, existsSync: existsWin }), 'C:\\Program Files\\Claude\\claude.exe')
  assert.equal(resolveAgentCliBin('opencode', { platform: 'win32', env: winEnv, existsSync: existsWin }), null)

  const proj = path.join(dir, 'SampleApp')
  fs.mkdirSync(proj)
  const ws = mkWorkspace(proj, 'ws-dispatch-win')
  const catalog = discoverCatalog(true)

  // 3b. Strategy 2 coordinator avoidance: ['devin', 'codex'] with devin CLI missing -> launches codex as coordinator, keeps lineup untouched!
  const launchedAgents: string[] = []
  const cfgMulti = createDefaultConfig()
  cfgMulti.reviewers = ['devin', 'codex']
  const multiRun = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({
      workspace: ws,
      config: cfgMulti,
      catalog,
      clientRequestId: `req_win_avoid_${randomUUID().slice(0, 8)}`,
      dispatchMode: 'orchestrated',
      resolveAgentCliBin: (agent) => (agent === 'codex' ? 'C:\\Users\\devuser\\AppData\\Roaming\\npm\\codex.cmd' : null),
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' || args[0] === 'agent' && args[1] === 'list') {
          return { stdout: JSON.stringify({ ok: true, result: { terminals: [], agents: [] } }), stderr: '' }
        }
        if (args[0] === 'agent' && args[1] === 'launch') {
          const agentIdx = args.indexOf('--agent')
          if (agentIdx >= 0) launchedAgents.push(args[agentIdx + 1])
          return { stdout: makeTerminalReceipt('term_codex_coord'), stderr: '' }
        }
        return { stdout: '{}', stderr: '' }
      },
      onSettled: resolve
    })
  )
  assert.deepEqual(launchedAgents, ['codex'], 'Strategy 2 must pick CLI-available codex as coordinator when first slot devin CLI is absent')
  assert.equal(multiRun.coordinator?.agent, 'codex')
  assert.equal(multiRun.coordinator?.note, 'cli-fallback-coordinator')
  assert.deepEqual(multiRun.expected, ['devin', 'codex'], 'Strategy 2 avoidance must never mutate user reviewer lineup')
  assert.deepEqual(multiRun.launched.map(x => x.agent), ['devin', 'codex'])
  assert.equal(multiRun.launched[0].status, 'accepted')

  // 3c. handed-to-terminal + CLI missing -> immediate failed (cliExited) with localized diagnostic across all 11 locales
  const cfgSingleDevin = createDefaultConfig()
  cfgSingleDevin.reviewers = ['devin']
  const failedTermRun = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({
      workspace: ws,
      config: cfgSingleDevin,
      catalog,
      uiLocale: 'zh',
      clientRequestId: `req_win_term_miss_${randomUUID().slice(0, 8)}`,
      dispatchMode: 'orchestrated',
      resolveAgentCliBin: () => null,
      execute: async (_bin, args) => {
        if (args[0] === 'agent' && args[1] === 'launch') {
          return { stdout: makeTerminalReceipt('term_devin_missing'), stderr: '' }
        }
        return { stdout: JSON.stringify({ ok: true, result: { terminals: [], agents: [] } }), stderr: '' }
      },
      onSettled: resolve
    })
  )
  assert.equal(failedTermRun.coordinator?.note, 'cli-missing')
  assert.equal(failedTermRun.coordinator?.deliveredAt, undefined, 'failed terminal CLI launch must not set deliveredAt')
  assert.equal(failedTermRun.launched[0].status, 'failed')
  assert.equal(failedTermRun.launched[0].stage, 'cliExited')
  assert.match(failedTermRun.launched[0].error || '', /devin.*PATH|PATH.*devin/)

  // Direct mode handed-to-terminal + CLI missing also fails fast
  const failedDirectRun = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({
      workspace: ws,
      config: cfgSingleDevin,
      catalog,
      uiLocale: 'en',
      clientRequestId: `req_win_direct_miss_${randomUUID().slice(0, 8)}`,
      dispatchMode: 'direct',
      resolveAgentCliBin: () => null,
      execute: async () => ({ stdout: makeTerminalReceipt('term_direct_missing'), stderr: '' }),
      onSettled: resolve
    })
  )
  assert.equal(failedDirectRun.launched[0].status, 'failed')
  assert.equal(failedDirectRun.launched[0].stage, 'cliExited')
  assert.match(failedDirectRun.launched[0].error || '', /terminal CLI mode/i)

  // 3d. Native Chat launch MUST NOT false-fail even when local CLI is absent!
  const chatSuccessRun = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({
      workspace: ws,
      config: cfgSingleDevin,
      catalog,
      clientRequestId: `req_win_chat_ok_${randomUUID().slice(0, 8)}`,
      dispatchMode: 'orchestrated',
      resolveAgentCliBin: () => null,
      execute: async (_bin, args) => {
        if (args[0] === 'agent' && args[1] === 'launch') {
          return { stdout: makeChatReceipt('structured-agent-session-devin-chat'), stderr: '' }
        }
        return { stdout: JSON.stringify({ ok: true, result: { terminals: [], agents: [] } }), stderr: '' }
      },
      onSettled: resolve
    })
  )
  assert.equal(chatSuccessRun.coordinator?.launchSurface, 'chat')
  assert.equal(chatSuccessRun.launched[0].status, 'accepted', 'Native Chat launch must never fail when local CLI is absent')
  assert.equal(chatSuccessRun.launched[0].stage, 'promptDelivered')

  // Verify all 11 locales provide non-empty localized missingTerminalCliError
  for (const locale of SUPPORTED_UI_LOCALES) {
    const msg = reviewDocStrings(locale).missingTerminalCliError('devin')
    assert.ok(msg.includes('devin') && msg.length > 20, `locale ${locale} missingTerminalCliError must mention agent`)
  }
}))

// ── 4. Cross-platform coordinator-spec.md and spec-*.md generation (win32 vs POSIX) ──
test('Win compat 4: win32 specs emit PowerShell-safe commands without POSIX-only syntax while POSIX output stays intact', async () => isolated(async (dir) => {
  const proj = path.join(dir, "Sample's App")
  fs.mkdirSync(proj)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['devin', 'codex']
  const catalog = discoverCatalog(true)
  const reportDir = path.join(dir, 'cr-reports', 'Sample-1234', '20261212T193142768Z-abcd')
  fs.mkdirSync(reportDir, { recursive: true })

  const mockRun: CrReviewLaunchResult = {
    runId: '20261212T193142768Z-abcd',
    revision: 1,
    clientRequestId: 'req_spec_win_1',
    round: 1,
    startedAt: Date.now(),
    project: "Sample's App",
    workspacePath: proj,
    dispatchSettled: false,
    ownerPid: process.pid,
    workspaceId: 'ws-spec-win',
    hostId: 'local',
    kind: 'worktree',
    branch: 'dev',
    reportDir,
    focus: '',
    reviewMode: 'code',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoFixAndReReview: true,
    fixWithReviewer: false,
    allowDirectFixAndReReview: true,
    autoCloseCompletedSessions: true,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['devin', 'codex'],
    actual: [],
    failed: [],
    reportsComplete: false,
    launched: [
      { agent: 'devin', requested: {}, effective: {}, stage: 'queued', status: 'pending', reportPath: path.join(reportDir, 'devin-review.md') },
      { agent: 'codex', requested: { model: 'gpt-5.4', effort: 'high' }, effective: {}, stage: 'queued', status: 'pending', reportPath: path.join(reportDir, 'codex-review.md') }
    ]
  }

  const winCoordSpec = buildCoordinatorSpecMarkdown(mockRun, cfg, catalog, 'en', {
    reusedExisting: true,
    agent: 'codex',
    platform: 'win32'
  })
  assert.match(winCoordSpec, /```powershell/)
  assert.match(winCoordSpec, /\$env:ORCA_CLI_COMMAND/)
  assert.match(winCoordSpec, /Test-Path -LiteralPath/)
  assert.match(winCoordSpec, /ConvertFrom-Json/)
  assert.match(winCoordSpec, /UTF8Encoding/)
  assert.match(winCoordSpec, /Sample''s App/, 'PowerShell single-quote escaping must double apostrophes')
  assert.doesNotMatch(winCoordSpec, /sed -En/)
  assert.doesNotMatch(winCoordSpec, /\$\{ORCA_CLI_COMMAND:-orca\}/)
  assert.doesNotMatch(winCoordSpec, /\$\{RUN_ID:\+--run\}/)
  assert.doesNotMatch(winCoordSpec, /& p1=\$!/)
  assert.doesNotMatch(winCoordSpec, /wait "\$p1"/)
  assert.doesNotMatch(winCoordSpec, /\$\(date -u /)

  const winReviewSpec = buildReviewSpecMarkdown('devin', mockRun, 'Working tree diff', path.join(reportDir, 'devin-review.md'), 'en', undefined, {
    platform: 'win32'
  })
  assert.doesNotMatch(winReviewSpec, /\$\{ORCA_CLI_COMMAND:-orca\}/)
  assert.match(winReviewSpec, /ORCA_CLI_COMMAND/)

  const winArchSpec = buildReviewSpecMarkdown('devin', { ...mockRun, reviewMode: 'architecture' }, 'Architecture baseline', path.join(reportDir, 'devin-review.md'), 'en', undefined, {
    platform: 'win32'
  })
  assert.doesNotMatch(winArchSpec, /\$\{ORCA_CLI_COMMAND:-orca\}/)

  // POSIX output remains intact with zero regression
  const macCoordSpec = buildCoordinatorSpecMarkdown(mockRun, cfg, catalog, 'en', {
    reusedExisting: true,
    agent: 'codex',
    platform: 'darwin'
  })
  assert.match(macCoordSpec, /```sh/)
  assert.match(macCoordSpec, /ORCA="\$\{ORCA_CLI_COMMAND:-orca\}"/)
  assert.match(macCoordSpec, /sed -En/)
  assert.match(macCoordSpec, /wait "\$p1"/)

  const macReviewSpec = buildReviewSpecMarkdown('devin', mockRun, 'Working tree diff', path.join(reportDir, 'devin-review.md'), 'en', undefined, {
    platform: 'darwin'
  })
  assert.match(macReviewSpec, /\$\{ORCA_CLI_COMMAND:-orca\}/)
}))

// ── 5. Windows path comparisons, renameSyncWithRetry, linkSync fallback, and windowsHide audit ──
test('Win compat 5: case-insensitive win32 paths, safe sameFile, renameSyncWithRetry, linkSync fallback, and windowsHide coverage', async () => isolated(async (dir) => {
  // 5a. sameLocalWorkspacePath & isSameRealPath
  assert.equal(sameLocalWorkspacePath('c:\\Users\\DevUser\\Repo\\', 'C:\\users\\devuser\\repo', 'win32'), true)
  assert.equal(sameLocalWorkspacePath('C:\\Users\\DevUser\\RepoA', 'C:\\Users\\DevUser\\RepoB', 'win32'), false)
  assert.equal(isSameRealPath('C:\\Users\\DevUser\\.orca\\cr-reports', 'c:\\users\\devuser\\.orca\\cr-reports\\', 'win32'), true)
  assert.equal(isSameRealPath('C:\\Windows\\System32', 'C:\\Users\\DevUser\\.orca\\cr-reports\\evil', 'win32'), false)
  assert.equal(isSameRealPath('/Users/DevUser/Repo', '/Users/devuser/Repo', 'darwin'), false)

  // 5b. sameFile guards against ino === 0 (FAT32/network mounts) and supports BigIntStats
  const fatA = { dev: 1, ino: 0 } as unknown as fs.Stats
  const fatB = { dev: 1, ino: 0 } as unknown as fs.Stats
  assert.equal(sameFile(fatA, fatB), false, 'ino === 0 must never falsely match two distinct files')
  const ntfsA = { dev: 7n, ino: 9007199254740993n } as unknown as fs.BigIntStats
  const ntfsB = { dev: 7n, ino: 9007199254740993n } as unknown as fs.BigIntStats
  const ntfsC = { dev: 7n, ino: 9007199254740994n } as unknown as fs.BigIntStats
  assert.equal(sameFile(ntfsA, ntfsB), true)
  assert.equal(sameFile(ntfsA, ntfsC), false)

  // 5c. renameSyncWithRetry on win32 handles transient EPERM / EBUSY and succeeds
  let attempts = 0
  renameSyncWithRetry('a', 'b', {
    platform: 'win32',
    maxAttempts: 4,
    baseDelayMs: 2,
    renameSync: () => {
      attempts++
      if (attempts === 1) throw Object.assign(new Error('locked'), { code: 'EPERM' })
      if (attempts === 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    }
  })
  assert.equal(attempts, 3, 'win32 renameSyncWithRetry must retry EPERM/EBUSY until success')

  // Non-retryable ENOENT throws immediately without retrying
  let enoentAttempts = 0
  assert.throws(() =>
    renameSyncWithRetry('a', 'b', {
      platform: 'win32',
      maxAttempts: 4,
      baseDelayMs: 2,
      renameSync: () => {
        enoentAttempts++
        throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      }
    })
  )
  assert.equal(enoentAttempts, 1)

  // POSIX does not retry EPERM
  let posixAttempts = 0
  assert.throws(() =>
    renameSyncWithRetry('a', 'b', {
      platform: 'darwin',
      maxAttempts: 4,
      baseDelayMs: 2,
      renameSync: () => {
        posixAttempts++
        throw Object.assign(new Error('eperm'), { code: 'EPERM' })
      }
    })
  )
  assert.equal(posixAttempts, 1)

  // 5d. tryAtomicLinkLock falls back to wx exclusive write when linkSync returns ENOTSUP/EPERM/EXDEV
  const lockPath = path.join(dir, 'fallback.lock')
  const firstFallback = tryAtomicLinkLock(lockPath, '{"pid":1}\n', {
    linkSync: () => {
      throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' })
    }
  })
  assert.equal(firstFallback.ok, true)
  assert.equal(fs.readFileSync(lockPath, 'utf8'), '{"pid":1}\n')

  // Second concurrent acquire over existing lock returns EEXIST cleanly
  const secondFallback = tryAtomicLinkLock(lockPath, '{"pid":2}\n', {
    linkSync: () => {
      throw Object.assign(new Error('not supported'), { code: 'EPERM' })
    }
  })
  assert.equal(secondFallback.ok, false)
  if (!secondFallback.ok) {
    assert.equal(secondFallback.code, 'EEXIST')
  }

  // 5e. Static audit: every production child_process exec/spawn sets windowsHide: true
  const prodFiles = [
    'src/cli-probe.ts',
    'src/sqlite-ro.ts',
    'src/config.ts',
    'src/runner/paths.ts',
    'src/runner/scope.ts',
    'src/runner/patch.ts'
  ]
  for (const rel of prodFiles) {
    const src = fs.readFileSync(path.resolve(rel), 'utf8')
    const callMatches = src.match(/\b(?:execFileSync|spawnSync|exec)\s*\(/g) ?? []
    const hideMatches = src.match(/windowsHide\s*:\s*true/g) ?? []
    assert.ok(
      hideMatches.length >= callMatches.length,
      `${rel}: expected every child_process call (${callMatches.length}) to include windowsHide: true (found ${hideMatches.length})`
    )
  }
}))
