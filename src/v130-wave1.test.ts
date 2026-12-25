import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { discoverCatalog, SUPPORTED_UI_LOCALES } from './catalog'
import {
  clearGitCommonDirCache,
  createDefaultConfig,
  MAX_WORKSPACE_FOCUS_CHARS,
  normalizeConfig,
  normalizeReviewPolicy,
  pruneWorkspaceProfiles,
  readConfigFile,
  resolveEffectiveConfigForWorkspace,
  writeConfig
} from './config'
import type { CrConfig, CrReviewLaunchResult, CrWorkspaceProfile } from './protocol'
import { reviewDocStrings } from './review-i18n'
import {
  buildCoordinatorSpecMarkdown,
  buildReviewSpecMarkdown,
  cleanupNativeClientSessionForItem,
  evaluateGate,
  finalizeRunLifecycle,
  isRunActive,
  latestWorkspaceRun,
  MAX_NATIVE_CLEAN_ATTEMPTS,
  mutateRunMeta,
  needsPostReviewFinalization,
  reapplyFixerPatch,
  reconcileExternalRunState,
  reconcileRunStatus,
  resolveEffectiveFixPlan,
  resolveFixPatchFileName,
  resolveFixPlan,
  resolveReReviewersForFixPlan,
  revertFixerPatch,
  runMultiAgentReview,
  saveRun,
  stopActiveReview,
  type FocusedWorkspaceInfo
} from './review-runner'
import * as main from './worker'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function isolated(job: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.cr-v130-fixture-')))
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

function mkWorkspace(dir: string, id = `wt:${path.basename(dir)}`, branch = 'main', kind: 'worktree' | 'folder' = 'worktree'): FocusedWorkspaceInfo {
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

function createLoggingMockCli(scriptPath: string, logPath: string, exitCode = 0, stderrMsg = ''): string {
  const script = `#!/usr/bin/env python3
import json, sys
with open(${JSON.stringify(logPath)}, 'a', encoding='utf-8') as f:
    f.write(json.dumps(sys.argv[1:]) + '\\n')
${stderrMsg ? `sys.stderr.write(${JSON.stringify(stderrMsg)} + '\\n')` : ''}
sys.exit(${exitCode})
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

function createDevinTestDb(
  dbPath: string,
  data: {
    sessions: Array<{ id: string; workingDirectory: string; createdAtSec: number }>
    messageNodes?: Array<{ sessionId: string; nodeId: number; chatMessage: string; createdAtSec: number }>
    promptHistory?: Array<{ sessionId: string; content: string; timestampSec: number }>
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
  for (const p of data.promptHistory ?? []) {
    statements.push(
      `INSERT INTO prompt_history (session_id, content, timestamp) VALUES ('${esc(p.sessionId)}', '${esc(p.content)}', ${p.timestampSec});`
    )
  }
  execFileSync('sqlite3', [dbPath], { input: statements.join('\n') + '\n', stdio: ['pipe', 'ignore', 'pipe'] })
}

// ── Test 1: Per-workspace profiles, 3-tier inheritance, pruning, new RPCs & Devin hook isolation ──
test('v1.3.0 Wave 1: workspaceProfiles isolation, same-repo read-only inheritance, RPCs, pruning & per-worktree DEVIN_MODEL', async () => isolated(async (dir) => {
  const repoAlphaMain = path.join(dir, 'repo-alpha-main')
  const repoAlphaFeat = path.join(dir, 'repo-alpha-feat')
  const repoBeta = path.join(dir, 'repo-beta')
  initGitRepo(repoAlphaMain, { 'src/auth.ts': 'export const auth = true\n' })
  execFileSync('git', ['-C', repoAlphaMain, 'worktree', 'add', '-b', 'feat/w1', repoAlphaFeat], { stdio: 'ignore' })
  initGitRepo(repoBeta, { 'src/beta.ts': 'export const beta = 1\n' })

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
    { id: 'ws-alpha-main', name: 'alpha-main', kind: 'worktree', path: repoAlphaMain, branch: 'main', hostId: 'local', project: 'alpha' },
    { id: 'ws-alpha-feat', name: 'alpha-feat', kind: 'worktree', path: repoAlphaFeat, branch: 'feat/w1', hostId: 'local', project: 'alpha' },
    { id: 'ws-beta', name: 'beta-main', kind: 'worktree', path: repoBeta, branch: 'main', hostId: 'local', project: 'beta' },
    { id: 'ws-bot', name: 'Bots', kind: 'folder', path: os.tmpdir(), branch: null, hostId: 'local', project: 'Bots' }
  ]
  let activeRow: WsRow | null = rows[0]

  const host = mockHost()
  host.respond('workspace.readContext', () =>
    activeRow
      ? { workspaceId: activeRow.id, displayName: activeRow.name, branch: activeRow.branch ?? '', terminals: [] }
      : null
  )
  host.respond('workspace.list', () => ({ workspaces: rows, truncated: false }))

  const worker = await mountWorker(main, { host })
  try {
    // 1. Initial read on alpha-main falls back to global default without creating disk profile
    const initAlpha = await worker.request('cr.getState')
    assert.equal(initAlpha.workspaceProfile?.source, 'global')
    assert.equal(initAlpha.workspaceProfile?.hasOverride, false)
    assert.equal(initAlpha.workspaceProfile?.focus, '')
    assert.deepEqual(initAlpha.config.reviewers, ['codex'])
    assert.equal(fs.existsSync(process.env.CR_MODEL_SWITCHER_CONFIG_PATH!), false, 'Read-only getState must not write config file')

    // 2. Edit independent fields on alpha-main -> writes ONLY to workspaceProfiles[alphaMain], leaves top-level global untouched
    let snap = await worker.request('cr.setReviewers', {
      expectedRevision: initAlpha.revision,
      reviewers: ['codex', 'devin']
    })
    snap = await worker.request('cr.setDevinModel', {
      expectedRevision: snap.revision,
      vendor: 'Claude',
      family: 'Claude Opus 5.5',
      model: 'claude-opus-5-5-xhigh'
    })
    snap = await worker.request('cr.setReviewPolicy', {
      expectedRevision: snap.revision,
      maxRounds: 6,
      fixWithReviewer: true
    })
    snap = await worker.request('cr.setWorkspaceFocus', {
      expectedRevision: snap.revision,
      focus: '  Audit token validation & CSRF paths  '
    })

    assert.equal(snap.workspaceProfile?.source, 'workspace')
    assert.equal(snap.workspaceProfile?.hasOverride, true)
    assert.equal(snap.workspaceProfile?.focus, '  Audit token validation & CSRF paths  ')
    assert.deepEqual(snap.config.reviewers, ['codex', 'devin'])
    assert.equal(snap.config.reviewPolicy.maxRounds, 6)
    assert.equal(snap.config.reviewPolicy.fixWithReviewer, true)
    assert.equal(snap.config.agents.devin.model, 'claude-opus-5-5-xhigh')

    // Verify top-level global default on disk was NOT mutated and target git repo stays 100% clean
    const diskAfterAlpha = readConfigFile().config
    assert.deepEqual(diskAfterAlpha.reviewers, ['codex'], 'Top-level global default reviewers must stay untouched')
    assert.equal(diskAfterAlpha.reviewPolicy.maxRounds, 3)
    assert.equal(diskAfterAlpha.reviewPolicy.fixWithReviewer, false)
    assert.equal(Object.keys(diskAfterAlpha.workspaceProfiles ?? {}).length, 1)
    assert.equal(execFileSync('git', ['-C', repoAlphaMain, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '')

    // 3. Switch to same-repo sibling worktree alpha-feat -> inherits alpha-main read-only WITHOUT writing to disk!
    activeRow = rows[1]
    const rawBeforeRead = fs.readFileSync(process.env.CR_MODEL_SWITCHER_CONFIG_PATH!, 'utf8')
    const featRead = await worker.request('cr.getState')
    assert.ok(featRead.revision > snap.revision, 'Switching workspace must bump revision so panel applySnapshot accepts it')
    assert.equal(featRead.workspaceProfile?.source, 'repo-inherited')
    assert.equal(featRead.workspaceProfile?.hasOverride, false)
    assert.equal(featRead.workspaceProfile?.focus, '', 'Inherited sibling focus must stay empty on new worktree')
    assert.deepEqual(featRead.config.reviewers, ['codex', 'devin'])
    assert.equal(featRead.config.reviewPolicy.maxRounds, 6)
    assert.equal(featRead.config.agents.devin.model, 'claude-opus-5-5-xhigh')
    assert.equal(
      fs.readFileSync(process.env.CR_MODEL_SWITCHER_CONFIG_PATH!, 'utf8'),
      rawBeforeRead,
      'Pure read of repo-inherited worktree must NOT write disk'
    )

    // 4. First edit on alpha-feat materializes its own profile without disturbing alpha-main
    let featSnap = await worker.request('cr.setReviewers', {
      expectedRevision: featRead.revision,
      reviewers: ['claude']
    })
    featSnap = await worker.request('cr.setWorkspaceFocus', {
      expectedRevision: featSnap.revision,
      focus: 'Feat branch focus'
    })
    assert.equal(featSnap.workspaceProfile?.source, 'workspace')
    assert.equal(featSnap.workspaceProfile?.hasOverride, true)
    assert.deepEqual(featSnap.config.reviewers, ['claude'])
    assert.equal(featSnap.config.reviewPolicy.maxRounds, 6, 'Materialized edit keeps inherited baseline fields')
    assert.equal(Object.keys(readConfigFile().config.workspaceProfiles ?? {}).length, 2)

    // Switch back to alpha-main -> its own reviewers & focus remain completely intact
    activeRow = rows[0]
    const backAlpha = await worker.request('cr.getState')
    assert.equal(backAlpha.workspaceProfile?.source, 'workspace')
    assert.deepEqual(backAlpha.config.reviewers, ['codex', 'devin'])
    assert.equal(backAlpha.workspaceProfile?.focus, '  Audit token validation & CSRF paths  ')

    // 5. Switch to unrelated repo-beta -> falls back to top-level global default
    activeRow = rows[2]
    const betaSnap = await worker.request('cr.getState')
    assert.equal(betaSnap.workspaceProfile?.source, 'global')
    assert.equal(betaSnap.workspaceProfile?.hasOverride, false)
    assert.deepEqual(betaSnap.config.reviewers, ['codex'])
    assert.equal(betaSnap.config.reviewPolicy.maxRounds, 3)

    // Give repo-beta its own Devin model so we can test per-worktree DEVIN_MODEL injection
    const betaDevin = await worker.request('cr.setDevinModel', {
      expectedRevision: betaSnap.revision,
      vendor: 'Claude',
      family: 'Claude Sonnet 5.5',
      model: 'claude-sonnet-5-5-medium'
    })
    // Global shared field: devinLaunchHook (deprecated; enabled via direct config write)
    // written to top-level only, applies to all worktrees
    const hookFile = readConfigFile()
    writeConfig({ ...hookFile.config, devinLaunchHook: true }, hookFile.etag)
    assert.equal(readConfigFile().config.devinLaunchHook, true)

    const alphaHook = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: 'ws-alpha-main',
      workspaceKind: 'worktree',
      command: 'devin',
      env: {}
    })
    const betaHook = await worker.hooks.fire('agent.launch.before', {
      agent: 'devin',
      workspaceId: 'ws-beta',
      workspaceKind: 'worktree',
      command: 'devin',
      env: {}
    })
    assert.equal(alphaHook.event.env.DEVIN_MODEL, 'claude-opus-5-5-xhigh', 'alpha-main hook injects alpha-main Devin model')
    assert.equal(betaHook.event.env.DEVIN_MODEL, 'claude-sonnet-5-5-medium', 'repo-beta hook injects repo-beta Devin model')

    // 6. cr.saveWorkspaceAsGlobalDefault promotes alpha-main settings to top-level without erasing beta override
    activeRow = rows[0]
    const alphaBeforePromote = await worker.request('cr.getState')
    const promoted = await worker.request('cr.saveWorkspaceAsGlobalDefault', { expectedRevision: alphaBeforePromote.revision })
    const diskPromoted = readConfigFile().config
    assert.deepEqual(diskPromoted.reviewers, ['codex', 'devin'])
    assert.equal(diskPromoted.reviewPolicy.maxRounds, 6)
    assert.equal(promoted.workspaceProfile?.source, 'workspace')
    // Switch back to beta -> beta override is still preserved
    activeRow = rows[2]
    const betaStillOwn = await worker.request('cr.getState')
    assert.equal(betaStillOwn.config.agents.devin.model, 'claude-sonnet-5-5-medium')

    // 7. cr.resetWorkspaceProfile on alpha-feat:
    //    First change global default via Bot Home fallback so global differs from alpha-main
    activeRow = rows[3] // Bot Home / tmpdir -> rejected by validateProjectReviewPath -> falls back to top-level global
    const botState = await worker.request('cr.getState')
    const globalUpdated = await worker.request('cr.setReviewers', {
      expectedRevision: botState.revision,
      reviewers: ['antigravity']
    })
    assert.deepEqual(readConfigFile().config.reviewers, ['antigravity'])
    // setWorkspaceFocus on non-project workspace must NOT dirty disk
    const rawBeforeBotFocus = fs.readFileSync(process.env.CR_MODEL_SWITCHER_CONFIG_PATH!, 'utf8')
    await worker.request('cr.setWorkspaceFocus', { expectedRevision: globalUpdated.revision, focus: 'ignored' })
    assert.equal(fs.readFileSync(process.env.CR_MODEL_SWITCHER_CONFIG_PATH!, 'utf8'), rawBeforeBotFocus)

    // Default resetWorkspaceProfile on alpha-feat -> resets directly to global default ('antigravity'), even with alpha-main sibling!
    activeRow = rows[1]
    const featBeforeReset = await worker.request('cr.getState')
    const featResetGlobal = await worker.request('cr.resetWorkspaceProfile', { expectedRevision: featBeforeReset.revision })
    assert.equal(featResetGlobal.workspaceProfile?.source, 'global')
    assert.equal(featResetGlobal.workspaceProfile?.hasOverride, false)
    assert.equal(featResetGlobal.workspaceProfile?.focus, '')
    assert.deepEqual(featResetGlobal.config.reviewers, ['antigravity'])

    // Explicit scope: 'inherit' -> drops global pin and inherits same-repo sibling alpha-main ('codex', 'devin')
    const featResetInherit = await worker.request('cr.resetWorkspaceProfile', {
      expectedRevision: featResetGlobal.revision,
      scope: 'inherit'
    })
    assert.equal(featResetInherit.workspaceProfile?.source, 'repo-inherited')
    assert.equal(featResetInherit.workspaceProfile?.hasOverride, false)
    assert.deepEqual(featResetInherit.config.reviewers, ['codex', 'devin'])

    // 8. Global shared agentOrder/primaryAgents stay top-level
    const layoutRes = await worker.request('cr.setAgentLayout', {
      agent: 'claude',
      group: 'primary',
      before: 'codex',
      expectedRevision: featResetInherit.revision
    })
    assert.equal(layoutRes.config.primaryAgents[0], 'claude')
    assert.equal(readConfigFile().config.primaryAgents[0], 'claude')
  } finally {
    await worker.deactivate()
  }

  // 9. Malformed workspaceProfiles entries are ignored without breaking valid global config or valid profiles;
  //    L10: unknown reviewer IDs are filtered (falling back to global reviewers if none remain) instead of dropping the whole profile.
  const validBase = createDefaultConfig()
  const rawWithBad = {
    ...validBase,
    workspaceProfiles: {
      __proto__: { workspaceKey: 'evil', defaultAgent: 'codex', reviewers: ['codex'] },
      '/bad-entry-not-obj': 'corrupted',
      '/bad-entry-reviewers-type': { workspaceKey: '/bad-entry-reviewers-type', reviewers: 'not-an-array', updatedAt: 1, lastUsedAt: 1 },
      '/unknown-agent-only': { workspaceKey: '/unknown-agent-only', reviewers: ['unknown-agent'], updatedAt: 1, lastUsedAt: 1 },
      '/valid/project': {
        workspaceKey: '/valid/project',
        repoKey: 'git:/valid/.git',
        updatedAt: 100,
        lastUsedAt: 200,
        defaultAgent: 'claude',
        reviewers: ['claude'],
        activePreset: 'deep',
        agents: validBase.agents,
        reviewPolicy: validBase.reviewPolicy,
        focus: 'x'.repeat(MAX_WORKSPACE_FOCUS_CHARS + 500)
      }
    }
  }
  const normalized = normalizeConfig(rawWithBad)
  assert.deepEqual(Object.keys(normalized.workspaceProfiles ?? {}).sort(), ['/unknown-agent-only', '/valid/project'])
  assert.deepEqual(normalized.workspaceProfiles?.['/unknown-agent-only']?.reviewers, validBase.reviewers)
  assert.equal(normalized.workspaceProfiles?.['/valid/project']?.focus?.length, MAX_WORKSPACE_FOCUS_CHARS)

  // 10. Same-repo resolution selects highest lastUsedAt (tie-break updatedAt)
  const multiSiblingCfg: CrConfig = {
    ...validBase,
    workspaceProfiles: {
      '/repo/wt-old': {
        workspaceKey: '/repo/wt-old',
        repoKey: 'git:/repo/.git',
        updatedAt: 100,
        lastUsedAt: 100,
        defaultAgent: 'codex',
        reviewers: ['codex'],
        activePreset: 'fast',
        agents: validBase.agents,
        reviewPolicy: validBase.reviewPolicy
      },
      '/repo/wt-new': {
        workspaceKey: '/repo/wt-new',
        repoKey: 'git:/repo/.git',
        updatedAt: 50,
        lastUsedAt: 500,
        defaultAgent: 'devin',
        reviewers: ['devin'],
        activePreset: 'deep',
        agents: validBase.agents,
        reviewPolicy: validBase.reviewPolicy
      }
    }
  }
  const inheritedNewest = resolveEffectiveConfigForWorkspace(multiSiblingCfg, {
    path: '/repo/wt-brand-new',
    repoKey: 'git:/repo/.git'
  })
  assert.equal(inheritedNewest.source, 'repo-inherited')
  assert.deepEqual(inheritedNewest.config.reviewers, ['devin'])

  // 11. Pruning evicts missing-on-disk paths first, then oldest lastUsedAt, while protecting current workspace
  const existingPath = repoAlphaMain
  const existingPath2 = repoBeta
  const missingPath = path.join(dir, 'deleted-worktree')
  const mkEntry = (key: string, lastUsedAt: number): CrWorkspaceProfile => ({
    workspaceKey: key,
    updatedAt: lastUsedAt,
    lastUsedAt,
    defaultAgent: 'codex',
    reviewers: ['codex'],
    activePreset: 'balanced',
    agents: validBase.agents,
    reviewPolicy: validBase.reviewPolicy
  })
  const pruned = pruneWorkspaceProfiles(
    {
      [missingPath]: mkEntry(missingPath, 999_999), // newest timestamp, but missing on disk -> evicted first!
      [existingPath]: mkEntry(existingPath, 10), // oldest existing, but protected -> kept!
      [existingPath2]: mkEntry(existingPath2, 20), // older existing -> evicted second
      [repoAlphaFeat]: mkEntry(repoAlphaFeat, 300) // newer existing -> kept
    },
    { maxProfiles: 2, protectedKey: existingPath }
  )
  assert.deepEqual(Object.keys(pruned).sort(), [existingPath, repoAlphaFeat].sort())
}))

// ── Test 2: Split autoFixAndReReview & fixWithReviewer, migration, fixPlan matrix, role patches & previews ──
test('v1.3.0 Wave 1: fix policy migration, resolveFixPlan matrix, role-named patches with legacy Undo & cr.getFixPlanPreview', async () => isolated(async (dir) => {
  // 1. New defaults & strict backward-compatible migration
  const fresh = createDefaultConfig().reviewPolicy
  assert.equal(fresh.autoFixAndReReview, true)
  assert.equal(fresh.fixWithReviewer, false)
  assert.equal(fresh.allowDirectFixAndReReview, true)

  const legacyFalse = normalizeReviewPolicy({ maxRounds: 4, allowDirectFixAndReReview: false })
  assert.equal(legacyFalse.autoFixAndReReview, false, 'Legacy false must never silently flip to true')
  assert.equal(legacyFalse.fixWithReviewer, false)
  assert.equal(legacyFalse.allowDirectFixAndReReview, false)

  const legacyTrue = normalizeReviewPolicy({ maxRounds: 4, allowDirectFixAndReReview: true })
  assert.equal(legacyTrue.autoFixAndReReview, true)
  assert.equal(legacyTrue.fixWithReviewer, false)
  assert.equal(legacyTrue.allowDirectFixAndReReview, true)

  const explicitOffKeepsSubFlag = normalizeReviewPolicy({ autoFixAndReReview: false, fixWithReviewer: true, allowDirectFixAndReReview: true })
  assert.equal(explicitOffKeepsSubFlag.autoFixAndReReview, false)
  assert.equal(explicitOffKeepsSubFlag.fixWithReviewer, true)
  assert.equal(explicitOffKeepsSubFlag.allowDirectFixAndReReview, false, 'Dual-write mirror stays synced with autoFixAndReReview')

  // 2. Full resolveFixPlan behavior matrix
  const policyOnOrigin = { autoFixAndReReview: true, fixWithReviewer: false }
  const policyOnReviewer = { autoFixAndReReview: true, fixWithReviewer: true }
  const policyOff = { autoFixAndReReview: false, fixWithReviewer: true }

  assert.deepEqual(
    resolveFixPlan({ policy: policyOff, isGitWorkspace: true, dispatchMode: 'orchestrated', coordinatorStrategy: 'focused-chat', coordinatorAgent: 'antigravity', reviewers: ['codex'] }),
    { executor: 'none', reason: 'policy-off', autoFixRequested: false, fixWithReviewerRequested: true, hasIndependentReReview: false }
  )
  assert.deepEqual(
    resolveFixPlan({ policy: policyOnOrigin, isGitWorkspace: false, dispatchMode: 'orchestrated', coordinatorStrategy: 'focused-chat', coordinatorAgent: 'antigravity', reviewers: ['codex'] }),
    { executor: 'none', reason: 'non-git', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: false }
  )
  assert.deepEqual(
    resolveFixPlan({ policy: policyOnReviewer, isGitWorkspace: false, dispatchMode: 'direct', reviewers: ['codex'] }),
    { executor: 'none', reason: 'non-git', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: false }
  )
  assert.deepEqual(
    resolveFixPlan({ policy: policyOnOrigin, isGitWorkspace: true, dispatchMode: 'orchestrated', coordinatorStrategy: 'focused-chat', coordinatorAgent: 'antigravity', reviewers: ['codex'] }),
    { executor: 'origin', agent: 'antigravity', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true }
  )
  assert.deepEqual(
    resolveFixPlan({ policy: policyOnOrigin, isGitWorkspace: true, dispatchMode: 'orchestrated', coordinatorStrategy: 'focused-terminal', coordinatorAgent: 'codex', reviewers: ['codex', 'devin'] }),
    { executor: 'origin', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true }
  )
  assert.deepEqual(
    resolveFixPlan({ policy: policyOnOrigin, isGitWorkspace: true, dispatchMode: 'orchestrated', coordinatorStrategy: 'launched-session', coordinatorAgent: 'codex', reviewers: ['codex', 'devin'] }),
    { executor: 'none', reason: 'no-origin-session', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: false }
  )
  assert.deepEqual(
    resolveFixPlan({ policy: policyOnOrigin, isGitWorkspace: true, dispatchMode: 'direct', reviewers: ['codex'] }),
    { executor: 'none', reason: 'no-origin-session', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: false }
  )
  assert.deepEqual(
    resolveFixPlan({ policy: policyOnReviewer, isGitWorkspace: true, dispatchMode: 'orchestrated', coordinatorStrategy: 'launched-session', coordinatorAgent: 'codex', reviewers: ['codex', 'devin'] }),
    { executor: 'reviewer', reviewerFixMode: 'proposer-sequential', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: true }
  )
  assert.deepEqual(
    resolveFixPlan({ policy: policyOnReviewer, isGitWorkspace: true, dispatchMode: 'direct', reviewers: ['codex'] }),
    { executor: 'reviewer', agent: 'codex', reviewerFixMode: 'single-self-fix', reason: 'single-reviewer-direct', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: false }
  )
  assert.deepEqual(
    resolveFixPlan({ policy: policyOnReviewer, isGitWorkspace: true, dispatchMode: 'orchestrated', coordinatorStrategy: 'launched-session', coordinatorAgent: 'codex', reviewers: ['codex'] }),
    { executor: 'reviewer', agent: 'codex', reviewerFixMode: 'single-self-fix', reason: 'single-reviewer-direct', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: false }
  )
  assert.deepEqual(
    resolveFixPlan({ policy: policyOnReviewer, isGitWorkspace: true, dispatchMode: 'direct', reviewers: ['codex', 'devin'] }),
    { executor: 'reviewer', reviewerFixMode: 'proposer-sequential', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: true }
  )

  // 3. Role-based patch filenames + legacy fix-<agent>.patch compatibility Undo/Reapply
  assert.equal(resolveFixPatchFileName('origin', 'codex'), 'fix-origin.patch')
  assert.equal(resolveFixPatchFileName('reviewer', 'codex'), 'fix-reviewer-codex.patch')
  assert.equal(resolveFixPatchFileName(undefined, 'codex'), 'fix-codex.patch')

  const proj = path.join(dir, 'patch-role-repo')
  initGitRepo(proj, { 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = 1\n' })
  const ws = mkWorkspace(proj)
  const catalog = discoverCatalog(true)

  // Origin role captures fix-origin.patch and supports Undo/Reapply
  const originCfg = createDefaultConfig()
  originCfg.reviewers = ['codex', 'devin']
  const execOriginChat = async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (cmd === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'codex', state: 'idle', orcaSessionId: 'origin-chat-1', title: 'Main Feature' }] } }), stderr: '' }
    if (cmd === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [{ orcaSessionId: 'origin-chat-1', activity: { listed: true } }] }] } }), stderr: '' }
    if (cmd === 'agent send') return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'r-o1', orcaSessionId: 'origin-chat-1', delivery: 'immediate' } } }), stderr: '' }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
  const originRun = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({
      workspace: ws,
      config: originCfg,
      catalog,
      clientRequestId: randomUUID(),
      onSettled: resolve,
      execute: execOriginChat
    })
  )
  assert.equal(originRun.fixPlan?.executor, 'origin')
  assert.equal(originRun.fixPlan?.agent, 'codex')
  fs.writeFileSync(originRun.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nBug\n')
  fs.writeFileSync(originRun.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  reconcileRunStatus(originRun.clientRequestId)
  fs.writeFileSync(path.join(proj, 'src/a.ts'), 'export const a = 2\n')
  fs.writeFileSync(
    path.join(originRun.reportDir, 'fix-summary-codex.md'),
    '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/a.ts"]} -->\nOrigin fixed.\n'
  )
  const originAfterFix = reconcileRunStatus(originRun.clientRequestId)!
  const originStep = originAfterFix.fixHandoff?.queue?.[0]!
  assert.equal(originStep.role, 'origin')
  assert.equal(path.basename(originStep.patchPath!), 'fix-origin.patch')

  // Simulate legacy fix-codex.patch on disk (without role or patchPath pointing to role filename) -> Undo/Reapply still works!
  const legacyPatch = path.join(originRun.reportDir, 'fix-codex.patch')
  fs.renameSync(originStep.patchPath!, legacyPatch)
  mutateRunMeta(originRun.reportDir, (disk) => {
    delete disk.fixHandoff!.queue![0].patchPath
    delete disk.fixHandoff!.queue![0].role
    return true
  })
  const undoLegacy = revertFixerPatch({ clientRequestId: originRun.clientRequestId, agent: 'codex' })
  assert.equal(undoLegacy.reverted, true, `Legacy fix-<agent>.patch must undo cleanly: ${undoLegacy.error}`)
  assert.equal(fs.readFileSync(path.join(proj, 'src/a.ts'), 'utf8'), 'export const a = 1\n')
  const reapplyLegacy = reapplyFixerPatch({ clientRequestId: originRun.clientRequestId, agent: 'codex' })
  assert.equal(reapplyLegacy.reapplied, true)
  assert.equal(fs.readFileSync(path.join(proj, 'src/a.ts'), 'utf8'), 'export const a = 2\n')

  // Reviewer role captures fix-reviewer-codex.patch
  const reviewerCfg = createDefaultConfig()
  reviewerCfg.reviewers = ['codex', 'devin']
  reviewerCfg.reviewPolicy.fixWithReviewer = true
  const reviewerRun = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({
      workspace: ws,
      config: reviewerCfg,
      catalog,
      clientRequestId: randomUUID(),
      resetRound: true,
      dispatchMode: 'orchestrated',
      onSettled: resolve,
      execute: async (_bin, args) => {
        if (args[0] === 'terminal' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
        if (args[0] === 'agent' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        return { stdout: JSON.stringify({ ok: true, result: { outcome: { kind: 'terminal', handle: 'term_rev_coord' }, prompt: { outcome: 'delivered' } } }), stderr: '' }
      }
    })
  )
  assert.equal(reviewerRun.fixPlan?.executor, 'reviewer')
  assert.equal(reviewerRun.fixPlan?.reviewerFixMode, 'proposer-sequential')
  assert.equal(reviewerRun.fixPlan?.agent, undefined)
  fs.writeFileSync(reviewerRun.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nBug\n')
  fs.writeFileSync(reviewerRun.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  reconcileRunStatus(reviewerRun.clientRequestId)
  fs.writeFileSync(path.join(proj, 'src/b.ts'), 'export const b = 2\n')
  fs.writeFileSync(
    path.join(reviewerRun.reportDir, 'fix-summary-codex.md'),
    '<!-- reviewdock-fix-summary {"status":"fixed","filesChanged":1,"changedFiles":["src/b.ts"]} -->\nReviewer fixed.\n'
  )
  const reviewerAfterFix = reconcileRunStatus(reviewerRun.clientRequestId)!
  const reviewerStep = reviewerAfterFix.fixHandoff?.queue?.[0]!
  assert.equal(reviewerStep.role, 'reviewer')
  assert.equal(path.basename(reviewerStep.patchPath!), 'fix-reviewer-codex.patch')

  // 4. Worker RPC cr.getFixPlanPreview & cr.getScopePreview.fixPlanPreview + legacy allowDirectFixAndReReview RPC sync
  const nonGitDir = path.join(dir, 'plain-non-git')
  fs.mkdirSync(nonGitDir, { recursive: true })
  let focusedDir = proj
  const host = mockHost()
  host.respond('workspace.readContext', () => ({ workspaceId: 'ws-preview', displayName: 'preview', branch: 'main', terminals: [] }))
  host.respond('workspace.list', () => ({
    workspaces: [{ id: 'ws-preview', name: 'preview', kind: 'folder', path: focusedDir, branch: 'main', hostId: 'local' }],
    truncated: false
  }))
  const worker = await mountWorker(main, { host })
  try {
    // No origin session + default (autoFix=true, fixWithReviewer=false) -> no-origin-session
    const p1 = await worker.request('cr.getFixPlanPreview', {})
    assert.equal(p1.executor, 'none')
    assert.equal(p1.reason, 'no-origin-session')
    const sp1 = await worker.request('cr.getScopePreview', {})
    assert.deepEqual(sp1.fixPlanPreview, p1)

    // Enable fixWithReviewer with only 1 reviewer slot -> single-reviewer-direct (self-fix allowed, no independent re-review)
    const st0 = await worker.request('cr.getState')
    const stRev = await worker.request('cr.setReviewPolicy', { expectedRevision: st0.revision, fixWithReviewer: true })
    const p2 = await worker.request('cr.getFixPlanPreview', {})
    assert.equal(p2.executor, 'reviewer')
    assert.equal(p2.agent, 'codex')
    assert.equal(p2.reviewerFixMode, 'single-self-fix')
    assert.equal(p2.reason, 'single-reviewer-direct')
    assert.equal(p2.autoFixRequested, true)
    assert.equal(p2.fixWithReviewerRequested, true)
    assert.equal(p2.hasIndependentReReview, false)

    // Legacy key allowDirectFixAndReReview: false syncs autoFixAndReReview to false -> policy-off
    const stOff = await worker.request('cr.setReviewPolicy', { expectedRevision: stRev.revision, allowDirectFixAndReReview: false })
    assert.equal(stOff.config.reviewPolicy.autoFixAndReReview, false)
    assert.equal(stOff.config.reviewPolicy.allowDirectFixAndReReview, false)
    assert.equal(stOff.config.reviewPolicy.fixWithReviewer, true, 'Turning off autoFix preserves fixWithReviewer preference')
    const p3 = await worker.request('cr.getFixPlanPreview', {})
    assert.equal(p3.executor, 'none')
    assert.equal(p3.reason, 'policy-off')

    // Re-enable autoFix & switch to non-Git folder -> non-git
    await worker.request('cr.setReviewPolicy', { expectedRevision: stOff.revision, autoFixAndReReview: true })
    focusedDir = nonGitDir
    const p4 = await worker.request('cr.getFixPlanPreview', {})
    assert.equal(p4.executor, 'none')
    assert.equal(p4.reason, 'non-git')
  } finally {
    await worker.deactivate()
  }
}))

// ── Test 3: M1 strict native cleanup fingerprint guard (Devin & Codex positive + negative) ──
test('v1.3.0 Wave 1 (M1): native cleanup skips user sessions mentioning reportPath/reportDir without worker-exclusive fingerprint', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'm1-repo')
  fs.mkdirSync(proj, { recursive: true })
  const reportDir = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, 'm1-proj', '20261204T000000Z-r1')
  fs.mkdirSync(reportDir, { recursive: true })
  const summaryPath = path.join(reportDir, 'review-summary.md')
  fs.writeFileSync(summaryPath, '# Summary\n')
  const devinReport = path.join(reportDir, 'devin-review.md')
  const codexReport = path.join(reportDir, 'codex-review.md')
  fs.writeFileSync(devinReport, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')
  fs.writeFileSync(codexReport, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')

  const startedAt = Date.now() - 20_000
  const startedSec = Math.floor(startedAt / 1000)
  const devinWorkerUuid = '11111111-1111-4111-8111-111111111111'
  const codexWorkerUuid = '22222222-2222-4222-8222-222222222222'
  const run: CrReviewLaunchResult = {
    runId: '20261204T000000Z-r1',
    revision: 1,
    clientRequestId: 'req-m1-strict',
    round: 1,
    startedAt,
    completedAt: startedAt + 5000,
    project: 'm1-proj',
    workspacePath: proj,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'ws-m1',
    hostId: 'local',
    kind: 'folder',
    branch: 'main',
    reportDir,
    focus: '',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoCloseCompletedSessions: true,
    dispatchMode: 'orchestrated',
    coordinator: { strategy: 'focused-chat', reusedExisting: true, agent: 'antigravity', handle: 'orca_session_id:33333333-3333-4333-8333-333333333333', specPath: path.join(reportDir, 'coordinator-spec.md') },
    summaryDocPath: summaryPath,
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['devin', 'codex'],
    actual: ['devin', 'codex'],
    failed: [],
    reportsComplete: true,
    launched: [
      { agent: 'devin', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: devinReport, launchRef: `structworker_${devinWorkerUuid}`, dispatchId: 'ctx_m1_d', taskId: 'task_m1_devin_999' },
      { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: codexReport, launchRef: `structworker_${codexWorkerUuid}`, dispatchId: 'ctx_m1_c', taskId: 'task_m1_codex_999' }
    ]
  }

  // Part A: Devin DB contains ONLY a user chat pasting reportPath + reportDir -> MUST be spared (notFound)!
  const dbPath = path.join(dir, 'devin-m1.db')
  const devinLog = path.join(dir, 'devin-m1.log')
  process.env.REVIEWDOCK_DEVIN_SESSIONS_DB = dbPath
  process.env.REVIEWDOCK_DEVIN_BIN = createLoggingMockCli(path.join(dir, 'mock-devin-m1.py'), devinLog)
  createDevinTestDb(dbPath, {
    sessions: [
      { id: 'user-pasted-report-only', workingDirectory: proj, createdAtSec: startedSec + 2 },
      { id: 'real-worker-spec', workingDirectory: proj, createdAtSec: startedSec + 3 }
    ],
    messageNodes: [
      { sessionId: 'user-pasted-report-only', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: `Look at ${devinReport} inside ${reportDir}` }), createdAtSec: startedSec + 2 },
      { sessionId: 'real-worker-spec', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: `Read spec ${path.join(reportDir, 'spec-devin.md')}` }), createdAtSec: startedSec + 3 }
    ]
  })
  const devinRes = await cleanupNativeClientSessionForItem(run, structuredClone(run.launched[0]), { now: startedAt + 8000 })
  assert.equal(devinRes.status, 'deleted')
  assert.deepEqual(devinRes.sessionIds, ['real-worker-spec'])
  assert.deepEqual(readJsonlCalls(devinLog), [['rm', '--force', 'real-worker-spec']])

  // Part B: Codex sessions dir contains a user session referencing reportPath/reportDir AND a real worker session referencing spec-codex.md
  const codexHome = path.join(dir, 'codex-home-m1')
  const d = new Date(startedAt)
  const dayDir = path.join(
    codexHome,
    'sessions',
    String(d.getUTCFullYear()),
    String(d.getUTCMonth() + 1).padStart(2, '0'),
    String(d.getUTCDate()).padStart(2, '0')
  )
  fs.mkdirSync(dayDir, { recursive: true })
  const userCodexUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const workerCodexSessionUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  fs.writeFileSync(
    path.join(dayDir, `rollout-${userCodexUuid}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id: userCodexUuid, timestamp: new Date(startedAt + 2000).toISOString(), cwd: proj } }) +
      '\n' +
      JSON.stringify({ type: 'message', content: `Can you explain the findings in ${codexReport} (${reportDir})?` }) +
      '\n'
  )
  fs.writeFileSync(
    path.join(dayDir, `rollout-${workerCodexSessionUuid}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id: workerCodexSessionUuid, timestamp: new Date(startedAt + 3000).toISOString(), cwd: proj } }) +
      '\n' +
      JSON.stringify({ type: 'message', content: `Execute ${path.join(reportDir, 'spec-codex.md')}` }) +
      '\n'
  )
  const codexLog = path.join(dir, 'codex-m1.log')
  process.env.CODEX_HOME = codexHome
  process.env.REVIEWDOCK_CODEX_BIN = createLoggingMockCli(path.join(dir, 'mock-codex-m1.py'), codexLog)
  const codexRes = await cleanupNativeClientSessionForItem(run, structuredClone(run.launched[1]), { now: startedAt + 8000 })
  assert.equal(codexRes.status, 'archived')
  assert.deepEqual(codexRes.sessionIds, [workerCodexSessionUuid])
  assert.deepEqual(readJsonlCalls(codexLog), [['archive', workerCodexSessionUuid]])
}))

// ── Test 4: M2 bounded stop convergence timeout (checkpointOnly, direct & external runs) ──
test('v1.3.0 Wave 1 (M2): stop convergence timeout settles checkpointOnly, direct & external runs after deadline', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'm2-repo')
  initGitRepo(proj)
  const ws = mkWorkspace(proj)
  const catalog = discoverCatalog(true)

  // Part A: checkpointOnly orchestrated run stays non-cancelled before timeout, then converges to cancelled + STOPPED after timeout
  process.env.CR_MODEL_SWITCHER_STOP_CONVERGENCE_TIMEOUT_MS = '80'
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  const execChat = async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') return { stdout: JSON.stringify({ ok: true, result: { terminals: [], visualLayouts: [] } }), stderr: '' }
    if (cmd === 'agent list') return { stdout: JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'antigravity', state: 'idle', orcaSessionId: 'm2-chat', title: 'Main' }] } }), stderr: '' }
    if (cmd === 'worktree ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ worktreeId: ws.workspaceId, path: proj, hostId: 'local', agents: [{ orcaSessionId: 'm2-chat', activity: { listed: true } }] }] } }), stderr: '' }
    if (cmd === 'agent send') return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'm2-r', orcaSessionId: 'm2-chat', delivery: 'immediate' } } }), stderr: '' }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
  const runA = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), onSettled: resolve, execute: execChat })
  )
  await stopActiveReview({
    run: reconcileRunStatus(runA.clientRequestId)!,
    execute: async () => ({ stdout: JSON.stringify({ ok: false, error: { code: 'incompatible_runtime', message: 'unsupported' } }), stderr: '' })
  })
  const beforeDeadline = reconcileRunStatus(runA.clientRequestId)!
  assert.equal(beforeDeadline.stopCoordinatorDelivery, 'checkpointOnly')
  assert.equal(beforeDeadline.launched.every((x) => x.status !== 'cancelled'), true, 'Must not prematurely cancel before deadline')

  await sleep(110)
  const afterDeadline = reconcileRunStatus(runA.clientRequestId)!
  assert.equal(afterDeadline.launched.every((x) => x.status === 'cancelled'), true, 'All non-terminal items must converge to cancelled after timeout')
  assert.equal(afterDeadline.gate?.verdict, 'STOPPED')
  assert.equal(isRunActive(afterDeadline), false)

  // Part B: Direct run with launchRef whose worker never reports after stop converges cleanly after timeout
  const directCfg = createDefaultConfig()
  directCfg.reviewers = ['codex']
  const runB = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({
      workspace: ws,
      config: directCfg,
      catalog,
      clientRequestId: randomUUID(),
      dispatchMode: 'direct',
      resetRound: true,
      onSettled: resolve,
      execute: async () => ({
        stdout: JSON.stringify({ ok: true, result: { outcome: { kind: 'terminal', handle: 'term_m2_direct' }, prompt: { outcome: 'handed-to-terminal' } } }),
        stderr: ''
      })
    })
  )
  await stopActiveReview({
    run: reconcileRunStatus(runB.clientRequestId)!,
    execute: async () => ({ stdout: JSON.stringify({ ok: true, result: { delivered: true } }), stderr: '' })
  })
  const directBefore = reconcileRunStatus(runB.clientRequestId)!
  assert.equal(directBefore.launched[0].status, 'accepted', 'Direct run waits for report before timeout')
  await sleep(110)
  const directAfter = reconcileRunStatus(runB.clientRequestId)!
  assert.equal(directAfter.launched[0].status, 'cancelled')
  assert.equal(directAfter.gate?.verdict, 'STOPPED')
  assert.equal(isRunActive(directAfter), false)

  // Part C: External run without run-meta.json converges to cancelled + STOPPED after stop timeout
  const extDir = path.join(path.dirname(runB.reportDir), '20990101T000001Z-r2')
  fs.mkdirSync(extDir, { mode: 0o700 })
  fs.writeFileSync(path.join(extDir, 'spec-codex.md'), `# codex Review (Round 2 / 3)\nProject directory: ${proj}\nExpected reviewers: codex\n`)
  fs.writeFileSync(path.join(extDir, 'stop-requested.json'), JSON.stringify({ requestedAt: Date.now() - 500, reason: 'user', notified: ['codex'], aborted: [] }))
  const extRun = reconcileExternalRunState(latestWorkspaceRun(ws, 3)!)
  assert.equal(extRun.launched[0].status, 'cancelled')
  assert.equal(extRun.gate?.verdict, 'STOPPED')
  assert.equal(isRunActive(extRun), false)
}))

// ── Test 5: M3 post-stop partial report gate guard (never falsely PASS) ──
test('v1.3.0 Wave 1 (M3): partial 0-finding report written after user stop must evaluate to STOPPED, never PASS', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'm3-repo')
  initGitRepo(proj)
  const ws = mkWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex']

  const run = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({
      workspace: ws,
      config: cfg,
      catalog,
      clientRequestId: randomUUID(),
      dispatchMode: 'direct',
      onSettled: resolve,
      execute: async () => ({
        stdout: JSON.stringify({ ok: true, result: { outcome: { kind: 'terminal', handle: 'term_m3' }, prompt: { outcome: 'handed-to-terminal' } } }),
        stderr: ''
      })
    })
  )

  // User clicks stop FIRST
  const stopRes = await stopActiveReview({
    run: reconcileRunStatus(run.clientRequestId)!,
    execute: async () => ({ stdout: JSON.stringify({ ok: true }), stderr: '' })
  })
  assert.ok(stopRes.run.stopRequestedAt)

  // Agent then writes a partial report with 0 issues & verdict: PASS after stopRequestedAt
  fs.writeFileSync(
    run.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nStopped early; partial scan clean.\n'
  )
  const afterPartial = reconcileRunStatus(run.clientRequestId)!
  assert.equal(afterPartial.launched[0].stage, 'reportReady')
  assert.equal(afterPartial.gate?.verdict, 'STOPPED', 'Partial report written after stopRequestedAt must NEVER be judged PASS')
  assert.equal(afterPartial.gate?.reason, 'stopped')

  // Partial report with 1 High finding still preserves defect stats while verdict remains STOPPED
  fs.writeFileSync(
    run.launched[0].reportPath,
    '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n- **[High]** `src/app.ts:1` Real bug found before stop\n'
  )
  const afterPartialWithBug = reconcileRunStatus(run.clientRequestId)!
  assert.equal(afterPartialWithBug.gate?.verdict, 'STOPPED')
  assert.equal(afterPartialWithBug.gate?.high, 1)

  // Positive case: report completed strictly BEFORE stopRequestedAt retains true PASS verdict
  const completedBeforeStop: CrReviewLaunchResult = {
    ...structuredClone(afterPartial),
    stopRequestedAt: 2_000_000_000_000,
    stopReason: 'user',
    reportsComplete: true,
    launched: [
      {
        ...afterPartial.launched[0],
        completedAt: 1_999_999_000_000,
        reportMtimeMs: 1_999_999_000_000,
        findings: { parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0, blocking: 0, total: 0, round: 1 }
      }
    ]
  }
  assert.equal(evaluateGate(completedBeforeStop).verdict, 'PASS')
}))

// ── Test 6: M4 hard read-only coordinator spec, 11-locale i18n parity & reviewer-fix origin prohibition ──
test('v1.3.0 Wave 1 (M4): read-only coordinator spec forbids edits/Step 3 across all reasons & 11 locales; reviewer-fix forbids origin edits', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'm4-repo')
  initGitRepo(proj)
  const reportDir = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, 'm4-proj', 'run-m4')
  fs.mkdirSync(reportDir, { recursive: true })
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  const catalog = discoverCatalog(true)

  const baseRun: CrReviewLaunchResult = {
    runId: 'run-m4',
    revision: 1,
    clientRequestId: 'req-m4',
    round: 1,
    project: 'm4-proj',
    workspacePath: proj,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'ws-m4',
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    reportDir,
    focus: '',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoCloseCompletedSessions: true,
    dispatchMode: 'orchestrated',
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['codex', 'devin'],
    actual: ['codex', 'devin'],
    failed: [],
    reportsComplete: false,
    launched: [
      { agent: 'codex', status: 'accepted', stage: 'promptDelivered', requested: {}, effective: {}, reportPath: path.join(reportDir, 'codex-review.md') },
      { agent: 'devin', status: 'accepted', stage: 'promptDelivered', requested: {}, effective: {}, reportPath: path.join(reportDir, 'devin-review.md') }
    ]
  }

  for (const reason of ['policy-off', 'no-origin-session', 'non-git'] as const) {
    const readOnlyPlan = {
      executor: 'none' as const,
      reason,
      autoFixRequested: reason !== 'policy-off',
      fixWithReviewerRequested: false,
      hasIndependentReReview: false
    }
    const spec = buildCoordinatorSpecMarkdown({ ...baseRun, fixPlan: readOnlyPlan }, cfg, catalog, 'en', {
      reusedExisting: reason !== 'no-origin-session',
      agent: 'antigravity',
      fixPlan: readOnlyPlan
    })
    assert.ok(spec.includes('Hard Read-Only Mode (Zero Code Edits)'), `Read-only (${reason}) spec must declare hard read-only mode`)
    assert.equal(spec.includes('applying fixes or opening a follow-up round'), false, `Read-only (${reason}) spec must not mention applying fixes or follow-up rounds`)
    assert.equal(spec.includes('### Step 3'), false, `Read-only (${reason}) spec must omit Step 3`)
    assert.equal(spec.includes('nextRoundDir'), false, `Read-only (${reason}) coordinator-state template must omit nextRoundDir`)
  }

  // All 11 locales coordFinalBody(false) must enforce read-only & omit fix/verify instructions
  for (const locale of SUPPORTED_UI_LOCALES) {
    const body = reviewDocStrings(locale).coordFinalBody(false, 'review-summary.md')
    assert.ok(body.length > 0 && body.includes('review-summary.md'), `Locale ${locale} coordFinalBody(false) must reference summary`)
    assert.equal(/\bfix\s+summaries?\b|\bapplied\s+fixes\b|已应用的修复|修復摘要/i.test(body), false, `Locale ${locale} read-only coordFinalBody must not mention applied fixes`)
  }

  // Reviewer-fix with reused origin chat -> coordinator must NOT edit code directly, must delegate to frozen fixPlan.agent
  const revPlan = {
    executor: 'reviewer' as const,
    agent: 'codex' as const,
    reason: 'ok' as const,
    autoFixRequested: true,
    fixWithReviewerRequested: true,
    hasIndependentReReview: true
  }
  const revSpec = buildCoordinatorSpecMarkdown({ ...baseRun, fixPlan: revPlan }, cfg, catalog, 'en', {
    reusedExisting: true,
    agent: 'antigravity',
    fixPlan: revPlan
  })
  assert.ok(revSpec.includes('Coordinator Guardrail (Original Conversation Read-Only)'))
  assert.ok(revSpec.includes('do **NOT** edit project workspace files directly yourself!'))
  assert.ok(revSpec.includes('`codex`'))

  // Also verify buildReviewSpecMarkdown matches frozen fixPlan for read-only vs reviewer-fix
  const readOnlyReviewSpec = buildReviewSpecMarkdown('codex', { ...baseRun, fixPlan: { executor: 'none', reason: 'no-origin-session', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: false } }, 'diff', path.join(reportDir, 'codex-review.md'), 'en')
  assert.ok(readOnlyReviewSpec.includes('Do not modify project files'))
  assert.equal(readOnlyReviewSpec.includes('Direct Fix & Verification Mode'), false)

  // Single-reviewer reviewer-fix (no independent peer re-reviewer) -> self-verify only, no follow-up round
  const singleRevPlan = {
    executor: 'reviewer' as const,
    agent: 'codex' as const,
    reason: 'ok' as const,
    autoFixRequested: true,
    fixWithReviewerRequested: true,
    hasIndependentReReview: false
  }
  const singleRevSpec = buildCoordinatorSpecMarkdown(
    { ...baseRun, expected: ['codex'], actual: ['codex'], launched: [baseRun.launched[0]], fixPlan: singleRevPlan },
    cfg,
    catalog,
    'en',
    { reusedExisting: false, agent: 'codex', fixPlan: singleRevPlan }
  )
  assert.ok(singleRevSpec.includes('without spawning another review round'))
}))

// ── Test 7: M5 workspace policy inheritance for external runs & L10 fallback round 1 ──
test('v1.3.0 Wave 1 (M5 + L10): external runs inherit effective workspace policy and default missing round header to 1', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'm5-l10-repo')
  initGitRepo(proj)
  const ws = mkWorkspace(proj)

  // Persist a workspace-specific policy: maxRounds=5, allowPassAtMaxRoundsWithoutMediumOrHigh=false, autoCloseCompletedSessions=false
  const baseFile = readConfigFile()
  const canon = fs.realpathSync(proj)
  const nextCfg: CrConfig = {
    ...baseFile.config,
    workspaceProfiles: {
      [canon]: {
        workspaceKey: canon,
        updatedAt: Date.now(),
        lastUsedAt: Date.now(),
        defaultAgent: 'codex',
        reviewers: ['codex'],
        activePreset: 'balanced',
        agents: baseFile.config.agents,
        reviewPolicy: {
          maxRounds: 5,
          allowPassAtMaxRoundsWithoutMediumOrHigh: false,
          autoFixAndReReview: true,
          fixWithReviewer: false,
          allowDirectFixAndReReview: true,
          autoCloseCompletedSessions: false,
          reviewScope: 'auto'
        }
      }
    }
  }
  const saved = writeConfig(nextCfg, baseFile.etag)

  // Create 3 historical directories in the same bucket; newest is an external run WITHOUT run-meta.json and WITHOUT round header!
  const seedRun = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({
      workspace: ws,
      config: createDefaultConfig(),
      catalog: discoverCatalog(true),
      clientRequestId: randomUUID(),
      dispatchMode: 'direct',
      now: new Date(Date.now() - 180_000),
      onSettled: resolve,
      execute: async () => ({ stdout: JSON.stringify({ ok: true }), stderr: '' })
    })
  )
  const bucketDir = path.dirname(seedRun.reportDir)
  fs.mkdirSync(path.join(bucketDir, '20261201T000001Z-old-1'), { mode: 0o700 })
  fs.mkdirSync(path.join(bucketDir, '20261201T000002Z-old-2'), { mode: 0o700 })
  const extDir = path.join(bucketDir, '20990101T000003Z-ext')
  fs.mkdirSync(extDir, { mode: 0o700 })
  fs.writeFileSync(path.join(extDir, 'spec-codex.md'), `# codex Review\nProject directory: ${proj}\nExpected reviewers: codex\n`)
  fs.writeFileSync(path.join(extDir, 'codex-review.md'), '<!-- reviewdock-summary {"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":1,"info":0} -->\nNit only.\n')

  const discovered = latestWorkspaceRun(ws)!
  assert.equal(discovered.runId, '20990101T000003Z-ext')
  assert.equal(discovered.round, 1, 'L10: Missing round header must fall back to 1, NOT bucket directory count (3/4)')
  assert.equal(discovered.maxRounds, 5, 'M5: Must inherit workspace maxRounds')
  assert.equal(discovered.allowPassAtMaxRoundsWithoutMediumOrHigh, false, 'M5: Must inherit workspace allowPassAtMaxRoundsWithoutMediumOrHigh=false')
  assert.equal(discovered.autoCloseCompletedSessions, false, 'M5: Must inherit workspace autoCloseCompletedSessions=false')

  // Flip workspace policy to true/true and verify latestWorkspaceRun dynamically inherits the updated policy
  nextCfg.workspaceProfiles![canon].reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh = true
  nextCfg.workspaceProfiles![canon].reviewPolicy.autoCloseCompletedSessions = true
  writeConfig(nextCfg, saved.etag)
  const discoveredUpdated = latestWorkspaceRun(ws)!
  assert.equal(discoveredUpdated.allowPassAtMaxRoundsWithoutMediumOrHigh, true)
  assert.equal(discoveredUpdated.autoCloseCompletedSessions, true)
}))

// ── Test 8: L3 re-reviewer parity, L4 origin same-agent stop safety, L5 --interrupt & partial-fix Undo patch ──
test('v1.3.0 Wave 1 (L3 + L4 + L5): re-reviewer parity, origin stop spares same-agent worker, terminal --interrupt & mid-fix patch capture', async () => isolated(async (dir) => {
  // L3: resolveReReviewersForFixPlan single source of truth
  const baseFixRun = {
    dispatchMode: 'orchestrated' as const,
    expected: ['codex', 'devin'] as ('codex' | 'devin')[],
    originReviewers: ['codex', 'devin'] as ('codex' | 'devin')[]
  }
  assert.deepEqual(
    resolveReReviewersForFixPlan({
      ...baseFixRun,
      fixPlan: { executor: 'origin', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true }
    }),
    ['codex', 'devin'],
    'L3: origin mode keeps ALL reviewers (including same-type codex)'
  )
  assert.deepEqual(
    resolveReReviewersForFixPlan({
      ...baseFixRun,
      expected: ['codex'],
      originReviewers: ['codex'],
      fixPlan: { executor: 'origin', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: false, hasIndependentReReview: true }
    }),
    ['codex']
  )
  assert.deepEqual(
    resolveReReviewersForFixPlan({
      ...baseFixRun,
      fixPlan: { executor: 'reviewer', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: true }
    }),
    ['devin'],
    'L3: multi-reviewer reviewer-fix excludes the fixing reviewer'
  )
  assert.deepEqual(
    resolveReReviewersForFixPlan({
      ...baseFixRun,
      expected: ['codex'],
      originReviewers: ['codex'],
      fixPlan: { executor: 'reviewer', agent: 'codex', reason: 'ok', autoFixRequested: true, fixWithReviewerRequested: true, hasIndependentReReview: false }
    }),
    [],
    'L3: single-reviewer reviewer-fix returns empty reReviewers (self-verify only)'
  )

  // L4 + L5: focused-terminal (codex) in origin fix phase with a same-agent reviewer worker (codex, dispatchId: ctx_rev_codex)
  const proj = path.join(dir, 'l4-l5-repo')
  initGitRepo(proj, { 'src/calc.ts': 'export const calc = 1\n' })
  const ws = mkWorkspace(proj)
  const catalog = discoverCatalog(true)
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']

  const execFocusedTerm = async (_bin: string, args: string[]) => {
    const cmd = args.slice(0, 2).join(' ')
    if (cmd === 'terminal list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            terminals: [{ handle: 'term_origin_codex', connected: true, writable: true, ptyId: 'pty_1' }],
            visualLayouts: [{ worktreeId: ws.workspaceId, root: { type: 'terminal', handle: 'term_origin_codex', active: true } }]
          }
        }),
        stderr: ''
      }
    }
    if (cmd === 'agent list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { agents: [{ kind: 'terminal', agent: 'codex', state: 'done', terminalHandle: 'term_origin_codex', title: 'codex' }] }
        }),
        stderr: ''
      }
    }
    if (cmd === 'terminal send') {
      return { stdout: JSON.stringify({ ok: true, result: { accepted: true, delivery: 'sent', requestId: 'req-term-1' } }), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  const run = await new Promise<CrReviewLaunchResult>((resolve) =>
    runMultiAgentReview({ workspace: ws, config: cfg, catalog, clientRequestId: randomUUID(), onSettled: resolve, execute: execFocusedTerm })
  )
  assert.equal(run.coordinator?.strategy, 'focused-terminal')
  assert.equal(run.fixPlan?.executor, 'origin')
  assert.equal(run.fixPlan?.agent, 'codex')

  // Audit finishes -> enters origin fix phase; attach dispatchId to launched codex reviewer worker
  fs.writeFileSync(path.join(run.reportDir, 'dispatch-codex.out'), JSON.stringify({ ok: true, result: { dispatchId: 'ctx_rev_codex', terminal: 'structworker_c', mode: 'structured' } }))
  fs.writeFileSync(run.launched[0].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nBug\n')
  fs.writeFileSync(run.launched[1].reportPath, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  fs.writeFileSync(path.join(run.reportDir, 'codex-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(run.reportDir, 'devin-cross-review.md'), '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n```reviewdock-cross-review\n{"round":1,"converged":true,"agreements":[],"disagreements":[],"additions":[]}\n```\n')
  fs.writeFileSync(path.join(run.reportDir, 'fix-plan.md'), '<!-- reviewdock-fix-plan {"round":1,"attempt":1,"fixer":"codex","confirmers":["codex"]} -->\nPlan.\n')
  fs.writeFileSync(path.join(run.reportDir, 'fix-plan-approval-codex.md'), '```reviewdock-fix-plan-approval\n{"round":1,"attempt":1,"reviewerSlotId":"codex","decision":"approved","summary":"OK"}\n```\n')
  const fixing = reconcileRunStatus(run.clientRequestId)!
  assert.equal(fixing.fixHandoff?.phase, 'fixing')
  assert.equal(fixing.fixHandoff?.fixerRole, 'origin')
  assert.equal(fixing.fixHandoff?.queue?.[0]?.role, 'origin')

  // Origin edits src/calc.ts mid-fix (no fix-summary yet), then user clicks Stop!
  fs.writeFileSync(path.join(proj, 'src/calc.ts'), 'export const calc = 999\n')
  const stopCalls: string[][] = []
  const stopRes = await stopActiveReview({
    run: fixing,
    uiLocale: 'en',
    execute: async (_bin, args) => {
      stopCalls.push(args)
      return { stdout: JSON.stringify({ ok: true, result: { accepted: true } }), stderr: '' }
    }
  })

  // L4: Must NOT call worker-stop on the same-agent reviewer worker ctx_rev_codex!
  assert.equal(
    stopCalls.some((a) => a[0] === 'orchestration' && a[1] === 'worker-stop' && a.includes('ctx_rev_codex')),
    false,
    'L4: Stopping origin-role fix step must NEVER worker-stop same-agent reviewer worker'
  )
  // L5: Terminal coordinator stop command MUST include --interrupt!
  const termStopCall = stopCalls.find((a) => a[0] === 'terminal' && a[1] === 'send' && a.includes('term_origin_codex'))
  assert.ok(termStopCall, 'L5: Must send stop signal to focused-terminal coordinator')
  assert.ok(termStopCall!.includes('--interrupt'), 'L5: focused-terminal coordinator stop must pass --interrupt')

  // L5: Mid-fix partial edit must be captured into fix-origin.patch and undoable via revertFixerPatch!
  const stoppedStep = stopRes.run.fixHandoff?.queue?.[0]
  assert.equal(stoppedStep?.phase, 'stopped')
  assert.ok(stoppedStep?.patchPath && fs.existsSync(stoppedStep.patchPath), 'L5: Partial fix patch must be captured on stop')
  assert.equal(path.basename(stoppedStep!.patchPath!), 'fix-origin.patch')
  assert.deepEqual(stoppedStep?.changedFiles, ['src/calc.ts'])

  const undoPartial = revertFixerPatch({ clientRequestId: run.clientRequestId, agent: 'codex' })
  assert.equal(undoPartial.reverted, true, `L5: Partial stopped fix must be cleanly undoable: ${undoPartial.error}`)
  assert.equal(fs.readFileSync(path.join(proj, 'src/calc.ts'), 'utf8'), 'export const calc = 1\n')
}))

// ── Test 9: L6 release cooldown defers native cleanup, L7 bounded retries (max 2), L8 convergence/streaming guards & L9 --keep-open ──
test('v1.3.0 Wave 1 (L6 + L7 + L8 + L9): cooldown gating, bounded native retry, convergence/streaming guards & --keep-open', async () => isolated(async (dir) => {
  const proj = path.join(dir, 'l6-l9-repo')
  initGitRepo(proj)
  const reportDir = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, 'l6-proj', 'run-l6-l7')
  fs.mkdirSync(reportDir, { recursive: true })
  const devinReport = path.join(reportDir, 'devin-review.md')
  fs.writeFileSync(devinReport, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nClean\n')
  const devinSpec = path.join(reportDir, 'spec-devin.md')

  // L6 + L7: Setup SQLite DB + logging mock devin & sqlite3 wrapper to inject lock failure on attempt 1
  const startedAt = Date.now() - 10_000
  const startedSec = Math.floor(startedAt / 1000)
  const dbPath = path.join(dir, 'l67-sessions.db')
  createDevinTestDb(dbPath, {
    sessions: [{ id: 'devin-l67-worker', workingDirectory: proj, createdAtSec: startedSec + 2 }],
    messageNodes: [
      { sessionId: 'devin-l67-worker', nodeId: 1, chatMessage: JSON.stringify({ role: 'user', content: `Read ${devinSpec}` }), createdAtSec: startedSec + 2 }
    ]
  })
  const devinLog = path.join(dir, 'l67-devin.log')
  const sqliteLog = path.join(dir, 'l67-sqlite.log')
  const sqliteLockFlag = path.join(dir, 'l67-lock-active.flag')
  const realSqlite = execFileSync('which', ['sqlite3'], { encoding: 'utf8' }).trim()
  const mockSqlite = path.join(dir, 'mock-sqlite3.py')
  fs.writeFileSync(
    mockSqlite,
    `#!/usr/bin/env python3
import json, os, subprocess, sys
with open(${JSON.stringify(sqliteLog)}, 'a', encoding='utf-8') as f:
    f.write(json.dumps(sys.argv[1:]) + '\\n')
if os.path.exists(${JSON.stringify(sqliteLockFlag)}):
    sys.stderr.write('Error: database is locked\\n')
    sys.exit(5)
res = subprocess.run([${JSON.stringify(realSqlite)}] + sys.argv[1:])
sys.exit(res.returncode)
`,
    { mode: 0o700 }
  )
  process.env.REVIEWDOCK_DEVIN_SESSIONS_DB = dbPath
  process.env.REVIEWDOCK_DEVIN_BIN = createLoggingMockCli(path.join(dir, 'mock-devin-l67.py'), devinLog)
  process.env.REVIEWDOCK_SQLITE3_BIN = mockSqlite

  const clientId = 'req_l6_l7_test_01'
  const run: CrReviewLaunchResult = {
    runId: 'run-l6-l7',
    revision: 1,
    clientRequestId: clientId,
    round: 1,
    startedAt,
    project: 'l6-proj',
    workspacePath: proj,
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'ws-l67',
    hostId: 'local',
    kind: 'worktree',
    branch: 'main',
    reportDir,
    focus: '',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoCloseCompletedSessions: true,
    dispatchMode: 'orchestrated',
    coordinator: { strategy: 'focused-chat', reusedExisting: true, agent: 'antigravity', handle: 'orca_session_id:coord-l67', specPath: path.join(reportDir, 'coordinator-spec.md') },
    selectionSource: 'configured',
    authorizedSubstitutes: [],
    expected: ['devin'],
    actual: ['devin'],
    failed: [],
    reportsComplete: true,
    launched: [
      {
        agent: 'devin',
        status: 'accepted',
        stage: 'reportReady',
        requested: {},
        effective: {},
        reportPath: devinReport,
        launchRef: 'structworker_44444444-4444-4444-8444-444444444444',
        dispatchId: 'ctx_l67_devin',
        taskId: 'task_l67_devin'
      }
    ]
  }
  saveRun(run)
  const reqDir = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, '.requests')
  fs.mkdirSync(reqDir, { recursive: true })
  const locator = path.join(reportDir, 'request.json')
  fs.writeFileSync(locator, JSON.stringify({ projectKey: 'l6-proj', runId: run.runId, clientRequestId: clientId }))
  const reqHash = execFileSync(process.execPath, ['-e', `const c=require('crypto');console.log(c.createHash('sha256').update(${JSON.stringify(clientId)}).digest('hex'))`], { encoding: 'utf8' }).trim()
  fs.linkSync(locator, path.join(reqDir, reqHash + '.json'))

  let releaseReady = false
  const mockOrchExec = async (_bin: string, args: string[]) => {
    if (args[0] === 'orchestration' && args[1] === 'worker-release') {
      if (!releaseReady) {
        return { stdout: JSON.stringify({ ok: false, error: { code: 'dispatch_inactive', message: 'is ready; only a settled worker can release' } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true, result: { released: true } }), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }

  const t0 = startedAt + 12_000
  // L6 Tick 1: worker-release returns pending -> enters cooldown -> MUST NOT call sqlite/devin native cleanup!
  const afterL6T1 = (await finalizeRunLifecycle({ run, uiLocale: 'en', execute: mockOrchExec, now: t0, retryBackoffMs: 2500 }))!
  assert.equal(afterL6T1.launched[0].sessionCloseStatus, undefined)
  assert.equal(afterL6T1.launched[0].sessionCloseDeferredAt, t0)
  assert.equal(readJsonlCalls(sqliteLog).length, 0, 'L6: Native cleanup must NOT run while worker-release is pending')

  // L6 Tick 2 (still in cooldown, t0 + 500ms): MUST STILL skip native cleanup!
  await finalizeRunLifecycle({ run: afterL6T1, uiLocale: 'en', execute: mockOrchExec, now: t0 + 500, retryBackoffMs: 2500 })
  assert.equal(readJsonlCalls(sqliteLog).length, 0, 'L6: Native cleanup must stay deferred during release cooldown')

  // L7 Attempt 1: Release now succeeds, but SQLite returns "database is locked" -> status=failed, attempts=1, NOT sealed!
  releaseReady = true
  fs.writeFileSync(sqliteLockFlag, '1')
  const afterL7Fail1 = (await finalizeRunLifecycle({ run: afterL6T1, uiLocale: 'en', execute: mockOrchExec, now: t0 + 4000, retryBackoffMs: 2500 }))!
  assert.equal(afterL7Fail1.launched[0].sessionCloseStatus, 'closed')
  assert.equal(afterL7Fail1.launched[0].nativeSessionCleanStatus, 'failed')
  assert.equal(afterL7Fail1.launched[0].nativeSessionCleanAttempts, 1)
  assert.equal(afterL7Fail1.launched[0].nativeSessionCleanedAt, undefined, 'L7: First transient failure must NOT seal nativeSessionCleanedAt')
  assert.equal(needsPostReviewFinalization(afterL7Fail1), true, 'L7: Pending retry keeps finalization active')

  // L7 Attempt 2: Lock clears -> retry succeeds, deletes session and seals!
  fs.unlinkSync(sqliteLockFlag)
  const afterL7RetryOk = (await finalizeRunLifecycle({ run: afterL7Fail1, uiLocale: 'en', execute: mockOrchExec, now: t0 + 8000, retryBackoffMs: 2500 }))!
  assert.equal(afterL7RetryOk.launched[0].nativeSessionCleanStatus, 'deleted')
  assert.equal(afterL7RetryOk.launched[0].nativeSessionCleanAttempts, 2)
  assert.ok(afterL7RetryOk.launched[0].nativeSessionCleanedAt, 'L7: Successful retry must seal nativeSessionCleanedAt')
  assert.deepEqual(readJsonlCalls(devinLog), [['rm', '--force', 'devin-l67-worker']])
  assert.equal(needsPostReviewFinalization(afterL7RetryOk), false)

  // L7 Cap Check: Persistent failure across MAX_NATIVE_CLEAN_ATTEMPTS (2) seals so polling terminates cleanly
  assert.equal(MAX_NATIVE_CLEAN_ATTEMPTS, 2)
  const capDir = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, 'l6-proj', 'run-l7-cap')
  fs.mkdirSync(capDir, { recursive: true })
  const capReport = path.join(capDir, 'devin-review.md')
  fs.writeFileSync(capReport, '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\nOK\n')
  const capClientId = 'req_l7_cap_02'
  const capRun: CrReviewLaunchResult = {
    ...structuredClone(run),
    runId: 'run-l7-cap',
    clientRequestId: capClientId,
    reportDir: capDir,
    launched: [{ ...structuredClone(run.launched[0]), reportPath: capReport, sessionCloseStatus: 'closed', sessionClosedAt: t0 }]
  }
  saveRun(capRun)
  const capLoc = path.join(capDir, 'request.json')
  fs.writeFileSync(capLoc, JSON.stringify({ projectKey: 'l6-proj', runId: capRun.runId, clientRequestId: capClientId }))
  const capHash = execFileSync(process.execPath, ['-e', `const c=require('crypto');console.log(c.createHash('sha256').update(${JSON.stringify(capClientId)}).digest('hex'))`], { encoding: 'utf8' }).trim()
  fs.linkSync(capLoc, path.join(reqDir, capHash + '.json'))
  fs.writeFileSync(sqliteLockFlag, '1')
  const cap1 = (await finalizeRunLifecycle({ run: capRun, uiLocale: 'en', execute: mockOrchExec, now: t0 }))!
  assert.equal(cap1.launched[0].nativeSessionCleanAttempts, 1)
  assert.equal(cap1.launched[0].nativeSessionCleanedAt, undefined)
  const cap2 = (await finalizeRunLifecycle({ run: cap1, uiLocale: 'en', execute: mockOrchExec, now: t0 + 3000 }))!
  assert.equal(cap2.launched[0].nativeSessionCleanAttempts, 2)
  assert.ok(cap2.launched[0].nativeSessionCleanedAt, 'L7: Reaching MAX_NATIVE_CLEAN_ATTEMPTS must seal to prevent infinite polling')
  assert.equal(needsPostReviewFinalization(cap2), false)
  fs.unlinkSync(sqliteLockFlag)

  // L8 Part A: convergence_halted does NOT set forceImmediateStop (respects 45s grace period!)
  const l8Dir = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, 'l6-proj', 'run-l8-conv')
  fs.mkdirSync(l8Dir, { recursive: true })
  const l8Report = path.join(l8Dir, 'antigravity-review.md')
  fs.writeFileSync(l8Report, '<!-- reviewdock-summary {"round":2,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nBug\n')
  const l8ClientId = 'req_l8_conv_03'
  const l8Run: CrReviewLaunchResult = {
    ...structuredClone(run),
    runId: 'run-l8-conv',
    clientRequestId: l8ClientId,
    reportDir: l8Dir,
    stopRequestedAt: t0,
    stopReason: 'convergence_halted',
    expected: ['antigravity'],
    actual: ['antigravity'],
    launched: [
      { agent: 'antigravity', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: l8Report, dispatchId: 'ctx_l8_agy' }
    ]
  }
  saveRun(l8Run)
  const l8Loc = path.join(l8Dir, 'request.json')
  fs.writeFileSync(l8Loc, JSON.stringify({ projectKey: 'l6-proj', runId: l8Run.runId, clientRequestId: l8ClientId }))
  const l8Hash = execFileSync(process.execPath, ['-e', `const c=require('crypto');console.log(c.createHash('sha256').update(${JSON.stringify(l8ClientId)}).digest('hex'))`], { encoding: 'utf8' }).trim()
  fs.linkSync(l8Loc, path.join(reqDir, l8Hash + '.json'))
  const l8Calls: string[][] = []
  await finalizeRunLifecycle({
    run: l8Run,
    uiLocale: 'en',
    now: t0 + 1000,
    settleGraceMs: 45_000,
    execute: async (_bin, args) => {
      l8Calls.push(args)
      if (args[0] === 'orchestration' && args[1] === 'worker-release') {
        return { stdout: JSON.stringify({ ok: false, error: { code: 'dispatch_inactive', message: 'is ready; only a settled worker can release' } }), stderr: '' }
      }
      return { stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
  })
  assert.equal(
    l8Calls.some((a) => a[0] === 'orchestration' && a[1] === 'worker-stop'),
    false,
    'L8: convergence_halted must NOT bypass 45s grace period with immediate worker-stop'
  )

  // L8 Part B: External round half-written streaming report is held back by CR_MODEL_SWITCHER_REPORT_STABILITY_MS
  process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '5000'
  const extStreamDir = path.join(process.env.CR_MODEL_SWITCHER_REPORTS_DIR!, 'l8-stream-proj', '20990101T000010Z-r2')
  fs.mkdirSync(extStreamDir, { recursive: true })
  const extStreamSpec = path.join(extStreamDir, 'spec-codex.md')
  const extStreamReport = path.join(extStreamDir, 'codex-review.md')
  fs.writeFileSync(extStreamSpec, `# codex Review (Round 2 / 3)\nProject directory: ${proj}\nExpected reviewers: codex\n`)
  // Partial streaming report: only line 1 summary header, freshly modified (< 5s quiet window)
  fs.writeFileSync(extStreamReport, '<!-- reviewdock-summary {"round":2,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->\n')
  // Test reconcileExternalRunState directly against the freshly streamed partial report
  const extStreamInput: CrReviewLaunchResult = {
    ...structuredClone(run),
    runId: '20990101T000010Z-r2',
    clientRequestId: 'external-l8-stream',
    round: 2,
    reportDir: extStreamDir,
    expected: ['codex'],
    actual: ['codex'],
    reportsComplete: false,
    launched: [{ agent: 'codex', status: 'accepted', stage: 'promptDelivered', requested: {}, effective: {}, reportPath: extStreamReport }]
  }
  const heldBack = reconcileExternalRunState(extStreamInput)
  assert.notEqual(heldBack.launched[0].stage, 'reportReady', 'L8: External streaming report within stability quiet window must NOT be marked reportReady prematurely')

  // L9: autoCloseCompletedSessions === false adds --keep-open to worker-start commands and omits worker-release cleanup
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'devin']
  const catalog = discoverCatalog(true)
  const specKeepOpen = buildCoordinatorSpecMarkdown(
    { ...run, autoCloseCompletedSessions: false, expected: ['codex', 'devin'], launched: [run.launched[0], { ...run.launched[0], agent: 'codex', reportPath: path.join(reportDir, 'codex-review.md') }] },
    cfg,
    catalog,
    'en',
    { reusedExisting: true, agent: 'antigravity', fixPlan: resolveEffectiveFixPlan(run) }
  )
  assert.ok(/worker-start[^\n]*--keep-open/.test(specKeepOpen), 'L9: autoCloseCompletedSessions=false must pass --keep-open to worker-start')
  assert.ok(specKeepOpen.includes('remain open for inspection'), 'L9: autoCloseCompletedSessions=false must instruct coordinator to keep sub-reviewer conversations open')
  assert.equal(specKeepOpen.includes('orchestration worker-release'), false, 'L9: autoCloseCompletedSessions=false must not instruct coordinator to release completed sub-reviewers')

  const specAutoClose = buildCoordinatorSpecMarkdown(
    { ...run, autoCloseCompletedSessions: true, expected: ['codex', 'devin'], launched: [run.launched[0], { ...run.launched[0], agent: 'codex', reportPath: path.join(reportDir, 'codex-review.md') }] },
    cfg,
    catalog,
    'en',
    { reusedExisting: true, agent: 'antigravity', fixPlan: resolveEffectiveFixPlan(run) }
  )
  assert.equal(/worker-start[^\n]*--keep-open/.test(specAutoClose), false, 'L9: autoCloseCompletedSessions=true must NOT pass --keep-open to worker-start')
  assert.ok(specAutoClose.includes('orchestration worker-release'))
}))
