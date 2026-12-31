import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  checkRemoteReviewDockInstalled,
  clearRemoteDiscoveryCaches,
  discoverRemoteCatalog,
  listPairedEnvironments,
  readActiveWorkspaceExecutionHost,
  resolveRemoteWorktreeById,
  type RemoteCliRunner
} from './catalog'
import {
  buildWorkspaceProfileEntry,
  createDefaultConfig,
  pruneWorkspaceProfiles,
  resolveEffectiveConfigForWorkspace,
  resolveWorkspaceProfileIdentifiers
} from './config'
import {
  applyRemoteProgressToRun,
  buildPairedRemoteWorkspaceKey,
  buildRemoteFederatedCoordinatorSpecMarkdown,
  buildRemoteScopeToken,
  computeRemoteCapabilities,
  continueFixAndReReview,
  continueNextRound,
  createLocalTargetRuntime,
  createPairedRemoteTargetRuntime,
  envArgsForTarget,
  extractEnvironmentIdFromHostId,
  finalizeRunLifecycle,
  getRunStatus,
  isPairedRemoteHostId,
  materializeRemoteFederatedBundle,
  normalizeRemoteWorkspacePath,
  parseRemoteFederatedBundle,
  parseRemoteProgressNote,
  probeRunLiveStates,
  runMultiAgentReview,
  sameRemoteWorkspacePath,
  setRunFindingDecision,
  stopActiveReview,
  summarizeLedgerForRemoteContinuation,
  validateRemoteRelativePath,
  verifyWorkspace,
  type FocusedWorkspaceInfo
} from './review-runner'
import type { CrCatalog, CrFindingsLedger, CrReviewLaunchResult } from './protocol'
import { workspaceKey } from './runner/paths'
import * as workerMain from './worker'
import { projectRunForPanelTransport } from './worker'

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> | void {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rd-remote-test-'))
  const cleanup = () => {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  try {
    const res = fn(dir)
    if (res && typeof (res as Promise<void>).then === 'function') {
      return (res as Promise<void>).finally(cleanup)
    }
    cleanup()
  } catch (err) {
    cleanup()
    throw err
  }
}

test('remote-host: hostId parsing, envArgsForTarget, and remoteCapabilities', () => {
  assert.equal(isPairedRemoteHostId('runtime:env-win-01'), true)
  assert.equal(isPairedRemoteHostId('local'), false)
  assert.equal(isPairedRemoteHostId('ssh:box-1'), false)
  assert.equal(isPairedRemoteHostId('runtime:'), false)
  assert.equal(isPairedRemoteHostId(null), false)

  assert.equal(extractEnvironmentIdFromHostId('runtime:env-win-01'), 'env-win-01')
  assert.equal(extractEnvironmentIdFromHostId('runtime:env%2Dwin%2D01'), 'env-win-01')
  assert.equal(extractEnvironmentIdFromHostId('local'), null)

  const localRt = createLocalTargetRuntime('darwin')
  assert.deepEqual(envArgsForTarget(localRt), ['--environment', 'local'])
  assert.deepEqual(computeRemoteCapabilities(localRt), {
    scopePreview: true,
    designDocScan: true,
    patchUndo: true,
    remoteHooksAvailable: true
  })

  const remoteRt = createPairedRemoteTargetRuntime({
    environmentId: 'env-win-01',
    environmentName: 'remote-win-box',
    hostPlatform: 'win32',
    remoteReviewDockInstalled: true
  })
  assert.equal(remoteRt.hostId, 'runtime:env-win-01')
  assert.deepEqual(envArgsForTarget(remoteRt), ['--environment', 'env-win-01'])
  assert.deepEqual(computeRemoteCapabilities(remoteRt), {
    scopePreview: false,
    designDocScan: false,
    patchUndo: false,
    remoteHooksAvailable: true
  })

  const remoteNoHook = createPairedRemoteTargetRuntime({
    environmentId: 'env-linux-01',
    environmentName: 'remote-linux-box',
    hostPlatform: 'linux',
    remoteReviewDockInstalled: false
  })
  assert.equal(computeRemoteCapabilities(remoteNoHook).remoteHooksAvailable, false)
})

test('remote-host: pure lexical cross-OS workspace path normalization (win32 & posix)', () => {
  const win1 = normalizeRemoteWorkspacePath('D:/sample-app/', 'win32')
  assert.equal(win1.ok, true)
  if (win1.ok) {
    assert.equal(win1.normalized, 'D:/sample-app')
    assert.equal(win1.canonicalKey, 'd:\\sample-app')
    assert.equal(win1.hostPlatform, 'win32')
  }

  const win2 = normalizeRemoteWorkspacePath('d:\\SAMPLE-APP\\', 'win32')
  assert.equal(win2.ok, true)
  assert.equal(sameRemoteWorkspacePath('D:/sample-app', 'd:\\SAMPLE-APP\\', 'win32'), true)

  // Reject Windows drive roots, UNC/device paths, traversal, and control chars
  assert.equal(normalizeRemoteWorkspacePath('C:\\', 'win32').ok, false)
  assert.equal(normalizeRemoteWorkspacePath('D:/', 'win32').ok, false)
  assert.equal(normalizeRemoteWorkspacePath('\\\\server\\share\\app', 'win32').ok, false)
  assert.equal(normalizeRemoteWorkspacePath('\\\\?\\C:\\sample-app', 'win32').ok, false)
  assert.equal(normalizeRemoteWorkspacePath('D:/sample-app/../secret', 'win32').ok, false)
  assert.equal(normalizeRemoteWorkspacePath('D:/sample-app\x00bad', 'win32').ok, false)

  // POSIX remote paths
  const posix1 = normalizeRemoteWorkspacePath('/srv/sample-app/', 'linux')
  assert.equal(posix1.ok, true)
  if (posix1.ok) {
    assert.equal(posix1.normalized, '/srv/sample-app')
    assert.equal(posix1.canonicalKey, '/srv/sample-app')
  }
  assert.equal(normalizeRemoteWorkspacePath('/', 'linux').ok, false)
  assert.equal(normalizeRemoteWorkspacePath('/srv/../etc', 'linux').ok, false)
  assert.equal(normalizeRemoteWorkspacePath('relative/path', 'linux').ok, false)
  assert.equal(normalizeRemoteWorkspacePath('/srv\\bad', 'linux').ok, false)
})

test('remote-host: pure lexical relative path validator blocks traversal, absolutes, and secrets', () => {
  assert.deepEqual(validateRemoteRelativePath('docs/rfc-01.md'), { ok: true, relPath: 'docs/rfc-01.md' })
  assert.deepEqual(validateRemoteRelativePath('./design\\plan.md'), { ok: true, relPath: 'design/plan.md' })
  assert.deepEqual(validateRemoteRelativePath('`src/app.ts`'), { ok: true, relPath: 'src/app.ts' })

  assert.equal(validateRemoteRelativePath('').ok, false)
  assert.equal(validateRemoteRelativePath('/etc/passwd').ok, false)
  assert.equal(validateRemoteRelativePath('~/docs/plan.md').ok, false)
  assert.equal(validateRemoteRelativePath('D:/sample-app/plan.md').ok, false)
  assert.equal(validateRemoteRelativePath('../secret.md').ok, false)
  assert.equal(validateRemoteRelativePath('docs/../../secret.md').ok, false)

  const envRes = validateRemoteRelativePath('.env.production')
  assert.equal(envRes.ok, false)
  if (!envRes.ok) assert.equal(envRes.errorCode, 'sensitive-path')

  const keyRes = validateRemoteRelativePath('certs/server.pem')
  assert.equal(keyRes.ok, false)
  if (!keyRes.ok) assert.equal(keyRes.errorCode, 'sensitive-path')

  const sshRes = validateRemoteRelativePath('.ssh/id_ed25519')
  assert.equal(sshRes.ok, false)
  if (!sshRes.ok) assert.equal(sshRes.errorCode, 'sensitive-path')
})

test('remote-host: host-namespaced workspaceKey & CrWorkspaceProfile isolation and prune protection', () => {
  const winWs: FocusedWorkspaceInfo = {
    workspaceId: 'repo-win-1::D:/sample-app',
    hostId: 'runtime:env-win-01',
    kind: 'worktree',
    path: 'D:/sample-app',
    displayName: 'main',
    project: 'sample-app',
    projectId: 'repo-win-1',
    branch: 'main',
    hostPlatform: 'win32'
  }
  // Must compute workspaceKey without calling local fs.realpathSync on D:/sample-app
  const wkWin = workspaceKey(winWs)
  assert.equal(wkWin.length, 64)
  assert.equal(wkWin, workspaceKey({ ...winWs, path: 'd:\\SAMPLE-APP\\' }))

  // Same POSIX path on two different hosts must NEVER collide
  const idsA = resolveWorkspaceProfileIdentifiers({
    workspaceId: 'repo-a::/srv/sample-app',
    path: '/srv/sample-app',
    hostId: 'runtime:env-linux-a',
    hostPlatform: 'linux',
    displayName: 'sample-app'
  })
  const idsB = resolveWorkspaceProfileIdentifiers({
    workspaceId: 'repo-b::/srv/sample-app',
    path: '/srv/sample-app',
    hostId: 'runtime:env-linux-b',
    hostPlatform: 'linux',
    displayName: 'sample-app'
  })
  assert.equal(idsA.workspaceKey, 'runtime:env-linux-a::/srv/sample-app')
  assert.equal(idsB.workspaceKey, 'runtime:env-linux-b::/srv/sample-app')
  assert.notEqual(idsA.workspaceKey, idsB.workspaceKey)
  assert.notEqual(idsA.repoKey, idsB.repoKey)
  assert.equal(buildPairedRemoteWorkspaceKey('runtime:env-win-01', 'D:/sample-app', 'win32'), 'runtime:env-win-01::d:\\sample-app')

  // Same-repo inheritance works cleanly across paired remote sibling worktrees
  const cfg = createDefaultConfig()
  const remoteProfile = buildWorkspaceProfileEntry(
    { ...cfg, reviewers: ['codex', 'antigravity'], defaultAgent: 'codex' },
    {
      workspaceKey: idsA.workspaceKey!,
      repoKey: idsA.repoKey,
      displayName: 'main',
      updatedAt: 2000,
      lastUsedAt: 2000
    }
  )
  const withProfiles = { ...cfg, workspaceProfiles: { [idsA.workspaceKey!]: remoteProfile } }
  const siblingResolved = resolveEffectiveConfigForWorkspace(withProfiles, {
    workspaceId: 'repo-a::/srv/sample-app-dev',
    path: '/srv/sample-app-dev',
    hostId: 'runtime:env-linux-a',
    hostPlatform: 'linux'
  })
  assert.equal(siblingResolved.source, 'repo-inherited')
  assert.deepEqual(siblingResolved.config.reviewers, ['codex', 'antigravity'])

  // pruneWorkspaceProfiles must NOT treat runtime: keys as missingOnDisk
  const localMissingKey = '/nonexistent/local/old-project'
  const profilesMap = {
    [idsA.workspaceKey!]: { ...remoteProfile, lastUsedAt: 100, updatedAt: 100 },
    [localMissingKey]: buildWorkspaceProfileEntry(cfg, {
      workspaceKey: localMissingKey,
      updatedAt: 5000,
      lastUsedAt: 5000
    })
  }
  const pruned = pruneWorkspaceProfiles(profilesMap, {
    maxProfiles: 1,
    pathExists: () => false
  })
  assert.equal(Object.hasOwn(pruned, idsA.workspaceKey!), true, 'paired remote profile must survive missing-on-disk pruning')
  assert.equal(Object.hasOwn(pruned, localMissingKey), false, 'missing local profile should be pruned first')
})

test('remote-host: readActiveWorkspaceExecutionHost reads sharded profile-state.db', async () => {
  await withTempDir((dir) => {
    const profileDir = path.join(dir, 'orca', 'profiles', 'local-default')
    fs.mkdirSync(profileDir, { recursive: true })
    const dbPath = path.join(profileDir, 'profile-state.db')
    execFileSync('sqlite3', [
      dbPath,
      [
        'CREATE TABLE profile_state_document_parts (domain TEXT, part_key TEXT, payload TEXT);',
        'CREATE TABLE profile_state_document_parts_meta (domain TEXT, revision INTEGER);',
        "INSERT INTO profile_state_document_parts_meta VALUES ('workspaceSession', 5);",
        "INSERT INTO profile_state_document_parts VALUES ('workspaceSession', '[\"activeWorkspaceExecutionHostId\"]', '\"runtime:env-win-01\"');",
        "INSERT INTO profile_state_document_parts VALUES ('workspaceSession', '[\"activeWorkspaceKey\"]', '\"repo-win-1::D:/sample-app\"');"
      ].join(' ')
    ])

    const info = readActiveWorkspaceExecutionHost(dir, 1000)
    assert.ok(info, 'expected active execution host info from synthetic profile-state.db')
    assert.equal(info?.executionHostId, 'runtime:env-win-01')
    assert.equal(info?.workspaceKey, 'repo-win-1::D:/sample-app')
  })
})

test('remote-host: listPairedEnvironments, resolveRemoteWorktreeById, discoverRemoteCatalog, checkRemoteReviewDockInstalled, and verifyWorkspace with mocked CLI', async () => {
  clearRemoteDiscoveryCaches()
  const calls: string[][] = []
  const mockExec: RemoteCliRunner = async (_bin, args) => {
    calls.push(args)
    if (args[0] === 'environment' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            environments: [
              { id: 'env-win-01', name: 'remote-win-box', hostPlatform: 'win32', runtimeId: 'rt-win-01' }
            ]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'worktree' && args[1] === 'show') {
      assert.ok(args.includes('--environment') && args.includes('env-win-01'))
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktree: {
              id: 'repo-win-1::D:/sample-app',
              repoId: 'repo-win-1',
              hostId: 'local',
              path: 'D:/sample-app',
              branch: 'refs/heads/main',
              displayName: 'main'
            }
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'installed') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agents: [
              { id: 'codex', name: 'Codex', default: false },
              { id: 'antigravity', name: 'Antigravity', default: true }
            ]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'agent' && args[1] === 'models') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: [
            {
              agent: 'codex',
              models: [
                { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', isDefault: true, efforts: [{ value: 'high' }, { value: 'xhigh' }] }
              ]
            },
            {
              agent: 'antigravity',
              models: [
                { id: 'gemini-4-neon', label: 'Gemini Neon', isDefault: true, efforts: [{ value: 'high' }, { value: 'xhigh' }] }
              ]
            }
          ]
        }),
        stderr: ''
      }
    }
    if (args[0] === 'plugin' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            plugins: [{ pluginKey: 'etheranl.reviewdock', status: 'running' }]
          }
        }),
        stderr: ''
      }
    }
    throw Error(`Unexpected CLI args: ${args.join(' ')}`)
  }

  const envs = await listPairedEnvironments('orca', { execCli: mockExec })
  assert.equal(envs.length, 1)
  assert.equal(envs[0].id, 'env-win-01')
  assert.equal(envs[0].name, 'remote-win-box')
  assert.equal(envs[0].hostPlatform, 'win32')

  const wt = await resolveRemoteWorktreeById('orca', 'env-win-01', 'repo-win-1::D:/sample-app', { execCli: mockExec })
  assert.equal(wt.ok, true)
  if (wt.ok) {
    assert.equal(wt.worktree.path, 'D:/sample-app')
    assert.equal(wt.worktree.branch, 'main')
  }

  const cat = await discoverRemoteCatalog('orca', 'env-win-01', { execCli: mockExec })
  assert.equal(cat.ok, true)
  if (cat.ok) {
    assert.equal(cat.catalog.targetHostId, 'runtime:env-win-01')
    assert.equal(cat.catalog.installedAgents?.codex, true)
    assert.equal(cat.catalog.installedAgents?.antigravity, true)
    assert.equal(cat.catalog.installedAgents?.claude, false)
    assert.equal(cat.catalog.installedAgents?.devin, false)
    assert.equal(cat.catalog.sources.codex, 'orca-cache')
    assert.equal(cat.catalog.agents.codex[0].id, 'gpt-6.3-astra')
  }

  const hasHooks = await checkRemoteReviewDockInstalled('orca', 'env-win-01', { execCli: mockExec })
  assert.equal(hasHooks, true)

  const verified = await verifyWorkspace(
    {
      workspaceId: 'repo-win-1::D:/sample-app',
      hostId: 'runtime:env-win-01',
      environmentId: 'env-win-01',
      environmentName: 'remote-win-box',
      hostPlatform: 'win32',
      kind: 'worktree',
      path: 'd:\\sample-app\\',
      displayName: 'main',
      project: 'sample-app',
      branch: 'main'
    },
    { exec: async (bin, args) => mockExec(bin, args) }
  )
  assert.equal(verified.path, 'D:/sample-app')
  assert.equal(verified.hostId, 'runtime:env-win-01')
  assert.equal(verified.targetRuntime?.kind, 'paired-remote')

  // Offline handling returns crisp code: 'offline'
  const offlineExec: RemoteCliRunner = async () => {
    throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6768'), { code: 'ECONNREFUSED' })
  }
  const offlineWt = await resolveRemoteWorktreeById('orca', 'env-win-01', 'repo-win-1::D:/sample-app', { execCli: offlineExec })
  assert.equal(offlineWt.ok, false)
  if (!offlineWt.ok) assert.equal(offlineWt.code, 'offline')
})

function makeSyntheticRemoteCatalog(installed?: Partial<Record<'codex' | 'antigravity' | 'claude' | 'devin', boolean>>): CrCatalog {
  return {
    discoveredAt: '2026-06-01T00:00:00.000Z',
    targetHostId: 'runtime:env-win-01',
    installedAgents: {
      codex: true,
      antigravity: true,
      claude: false,
      devin: false,
      ...(installed ?? {})
    },
    agents: {
      codex: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', isDefault: true, efforts: ['high', 'xhigh'], speeds: ['standard', 'fast'] }],
      claude: [{ id: 'claude-opus-4-6', label: 'Opus 4.6', isDefault: true, efforts: ['high'] }],
      antigravity: [{ id: 'gemini-4-neon', label: 'Gemini Neon', isDefault: true, efforts: ['high', 'xhigh'] }],
      devin: []
    },
    devinVendors: [],
    sources: {
      codex: 'orca-cache',
      antigravity: 'orca-cache',
      claude: 'fallback',
      devin: 'fallback'
    }
  }
}

function makeSyntheticRemoteWorkspace(hostPlatform: 'win32' | 'linux' = 'win32'): FocusedWorkspaceInfo {
  const isWin = hostPlatform === 'win32'
  const envId = isWin ? 'env-win-01' : 'env-linux-01'
  const envName = isWin ? 'remote-win-box' : 'remote-linux-box'
  const wsPath = isWin ? 'D:/sample-app' : '/srv/sample-app'
  const wsId = isWin ? 'repo-win-1::D:/sample-app' : 'repo-lin-1::/srv/sample-app'
  return {
    workspaceId: wsId,
    hostId: `runtime:${envId}`,
    environmentId: envId,
    environmentName: envName,
    hostPlatform,
    remoteReviewDockInstalled: false,
    targetRuntime: createPairedRemoteTargetRuntime({
      environmentId: envId,
      environmentName: envName,
      hostPlatform,
      remoteReviewDockInstalled: false
    }),
    kind: 'worktree',
    path: wsPath,
    displayName: 'main',
    project: 'sample-app',
    branch: 'main'
  }
}

test('remote-host Phase 2: target-OS spec generation produces PowerShell for win32 and POSIX for linux with zero local desktop paths', () => {
  const cfg = createDefaultConfig()
  cfg.reviewers = ['codex', 'antigravity']
  cfg.agents.codex = { model: 'gpt-6.3-astra', effort: 'high' }
  cfg.agents.antigravity = { model: 'gemini-4-neon', effort: 'xhigh' }
  const catalog = makeSyntheticRemoteCatalog()

  const winRun: CrReviewLaunchResult = {
    runId: '20260601T000000Z-win1',
    revision: 1,
    clientRequestId: 'req-win-spec',
    round: 1,
    project: 'sample-app',
    workspacePath: 'D:/sample-app',
    dispatchSettled: true,
    ownerPid: process.pid,
    workspaceId: 'repo-win-1::D:/sample-app',
    hostId: 'runtime:env-win-01',
    targetRuntime: createPairedRemoteTargetRuntime({
      environmentId: 'env-win-01',
      environmentName: 'remote-win-box',
      hostPlatform: 'win32'
    }),
    executionMode: 'paired-remote-federated',
    kind: 'worktree',
    branch: 'main',
    reportDir: '/tmp/local-desktop-only-path/report',
    focus: 'Check auth token handling',
    reviewMode: 'code',
    reviewScope: 'auto',
    maxRounds: 3,
    allowPassAtMaxRoundsWithoutMediumOrHigh: true,
    autoFixAndReReview: false,
    expected: ['codex', 'antigravity'],
    actual: [],
    failed: [],
    reportsComplete: false,
    launched: [
      { agent: 'codex', status: 'pending', stage: 'queued', requested: { model: 'gpt-6.3-astra', effort: 'high' }, effective: { model: 'gpt-6.3-astra', effort: 'high' }, reportPath: '/tmp/local-desktop-only-path/report/codex-review.md' },
      { agent: 'antigravity', status: 'pending', stage: 'queued', requested: { model: 'gemini-4-neon', effort: 'xhigh' }, effective: { model: 'gemini-4-neon', effort: 'xhigh' }, reportPath: '/tmp/local-desktop-only-path/report/antigravity-review.md' }
    ]
  }

  const winSpec = buildRemoteFederatedCoordinatorSpecMarkdown(winRun, cfg, catalog, 'en', {
    targetPlatform: 'win32',
    remoteDesignDocPaths: ['docs/spec.md']
  })
  assert.ok(winSpec.includes('$RemoteReportDir = Join-Path $env:USERPROFILE'), 'expected PowerShell report dir init for win32')
  assert.ok(winSpec.includes('& orca @('), 'expected PowerShell worker-start invocation for win32')
  assert.ok(winSpec.includes('--body-file $BundlePath'), 'expected PowerShell worker_done --body-file delivery')
  assert.ok(winSpec.includes('gemini-4-neon-xhigh'), 'expected Antigravity xhigh leveled model ID in remote spec')
  assert.ok(winSpec.includes('docs/spec.md'), 'expected remote design doc relative path in spec')
  assert.ok(!winSpec.includes('/tmp/local-desktop-only-path'), 'remote spec must NEVER reference local desktop reportDir path')

  const linRun: CrReviewLaunchResult = {
    ...winRun,
    workspacePath: '/srv/sample-app',
    hostId: 'runtime:env-linux-01',
    targetRuntime: createPairedRemoteTargetRuntime({
      environmentId: 'env-linux-01',
      environmentName: 'remote-linux-box',
      hostPlatform: 'linux'
    })
  }
  const linSpec = buildRemoteFederatedCoordinatorSpecMarkdown(linRun, cfg, catalog, 'en', {
    targetPlatform: 'linux'
  })
  assert.ok(linSpec.includes('REMOTE_REPORT_DIR="$HOME/.orca/cr-reports/'), 'expected POSIX report dir init for linux')
  assert.ok(linSpec.includes('& p1=$!'), 'expected POSIX background dispatch for linux')
  assert.ok(linSpec.includes('--body-file "$BUNDLE_PATH"'), 'expected POSIX worker_done --body-file delivery')
  assert.ok(!linSpec.includes('/tmp/local-desktop-only-path'), 'linux spec must NEVER reference local desktop reportDir path')
})

test('remote-host Phase 2: federated launch, progress sync, bundle mirror materialization, user triage preservation, stop, and continuation', async () => {
  await withTempDir(async (tmpHome) => {
    const prevReportsRoot = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    process.env.CR_MODEL_SWITCHER_REPORTS_DIR = path.join(tmpHome, 'cr-reports')
    try {
      const cfg = createDefaultConfig()
      cfg.defaultAgent = 'codex'
      cfg.reviewers = ['codex', 'antigravity']
      cfg.agents.codex = { model: 'gpt-6.3-astra', effort: 'high' }
      cfg.agents.antigravity = { model: 'gemini-4-neon', effort: 'high' }
      cfg.reviewPolicy.autoFixAndReReview = false
      const ws = makeSyntheticRemoteWorkspace('win32')
      const catalog = makeSyntheticRemoteCatalog()

      // 1. Missing remote agent fails closed immediately before spawning anything.
      const missingCfg = structuredClone(cfg)
      missingCfg.reviewers = ['codex', 'claude']
      assert.throws(
        () =>
          runMultiAgentReview({
            config: missingCfg,
            workspace: ws,
            catalog,
            clientRequestId: 'req-missing-agent'
          }),
        /REMOTE_AGENTS_UNAVAILABLE/
      )

      // 2. Launch federated coordinator with mocked CLI — verify --on env-win-01, --spec-file, and local cwd.
      const cliCalls: Array<{ args: string[]; cwd: string }> = []
      let settledPromiseResolve!: (r: CrReviewLaunchResult) => void
      const settledPromise = new Promise<CrReviewLaunchResult>((resolve) => {
        settledPromiseResolve = resolve
      })

      const mockLaunchExec = async (_bin: string, args: string[], cwd: string) => {
        cliCalls.push({ args, cwd })
        if (args[0] === 'orchestration' && args[1] === 'run-create') {
          return { stdout: JSON.stringify({ ok: true, result: { runId: 'run_fed_001' } }), stderr: '' }
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-start') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { dispatchId: 'ctx_fed_coord_001', taskId: 'task_fed_001', runId: 'run_fed_001' }
            }),
            stderr: ''
          }
        }
        throw Error(`Unexpected launch CLI call: ${args.join(' ')}`)
      }

      const initialRun = runMultiAgentReview({
        config: cfg,
        workspace: ws,
        catalog,
        clientRequestId: 'req-remote-launch-1',
        designDocs: ['docs/plan.md'],
        execute: mockLaunchExec,
        onSettled: (r) => settledPromiseResolve(r)
      })
      assert.equal(initialRun.executionMode, 'paired-remote-federated')
      assert.equal(initialRun.targetRuntime?.kind, 'paired-remote')
      assert.equal(initialRun.workspacePath, 'D:/sample-app')

      const dispatched = await settledPromise
      assert.equal(dispatched.dispatchSettled, true)
      assert.equal(dispatched.coordinatorDispatchId, 'ctx_fed_coord_001')
      assert.equal(dispatched.orchestrationRunId, 'run_fed_001')
      assert.equal(dispatched.launched.every(x => x.status === 'accepted' && x.stage === 'promptDelivered'), true)
      assert.equal(cliCalls.length, 2)
      assert.equal(cliCalls[0].cwd, dispatched.reportDir, 'run-create must use local reportDir as cwd')
      assert.equal(cliCalls[1].cwd, dispatched.reportDir, 'worker-start must use local reportDir as cwd, NEVER D:/sample-app')
      assert.ok(cliCalls[1].args.includes('--on') && cliCalls[1].args.includes('env-win-01'))
      assert.ok(cliCalls[1].args.includes('--worktree') && cliCalls[1].args.includes('id:repo-win-1::D:/sample-app'))
      const specIdx = cliCalls[1].args.indexOf('--spec-file')
      assert.ok(specIdx > 0 && fs.existsSync(cliCalls[1].args[specIdx + 1]), 'coordinator-spec.md must exist locally for --spec-file')

      // 3. Live progress probe updates run-meta.json cleanly via REVIEWDOCK_PROGRESS note.
      const progressNote = 'REVIEWDOCK_PROGRESS:' + JSON.stringify({
        stage: 'reviewing',
        round: 1,
        resolvedScopeSummary: 'Uncommitted changes (3 files) on main',
        remoteReportDir: 'C:/Users/tester/.orca/cr-reports/sample-app/run1',
        slots: { codex: { status: 'done', high: 1, medium: 0, low: 0, info: 0 } }
      })
      const progressRun = await probeRunLiveStates(dispatched, async (_bin, args, cwd) => {
        assert.equal(cwd, dispatched.reportDir)
        if (args[1] === 'worker-show') {
          return { stdout: JSON.stringify({ ok: true, result: { state: 'running', liveness: 'live' } }), stderr: '' }
        }
        if (args[1] === 'task-list') {
          return { stdout: JSON.stringify({ ok: true, result: { tasks: [{ note: progressNote }] } }), stderr: '' }
        }
        if (args[1] === 'inbox') {
          return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }), stderr: '' }
        }
        return { stdout: '{}', stderr: '' }
      })
      assert.ok(progressRun)
      assert.equal(progressRun?.resolvedScopeSummary, 'Uncommitted changes (3 files) on main')
      assert.equal(progressRun?.remoteReportDir, 'C:/Users/tester/.orca/cr-reports/sample-app/run1')

      // 4. worker_done with valid federated bundle materializes local mirror reports, ledger, and summary!
      const validBundle = [
        '```reviewdock-remote-bundle',
        JSON.stringify({
          schemaVersion: 1,
          verdict: 'BLOCKED',
          reason: 'blockingFindings',
          round: 1,
          maxRounds: 3,
          resolvedScopeSummary: 'Uncommitted changes (3 files) on main',
          remoteReportDir: 'C:/Users/tester/.orca/cr-reports/sample-app/run1',
          slotResults: [
            { slotId: 'codex', status: 'accepted', parsed: true, verdict: 'blocked', high: 1, medium: 0, low: 0, info: 0 },
            { slotId: 'antigravity', status: 'accepted', parsed: true, verdict: 'pass', high: 0, medium: 0, low: 1, info: 0 }
          ],
          dedupedFindings: [
            {
              id: 'RD-001',
              issueId: 'RD-001',
              severity: 'high',
              file: 'src/auth.ts',
              line: 42,
              title: 'Missing signature check on token refresh',
              detail: 'Verify HMAC signature before refreshing token.',
              sources: ['codex'],
              status: 'open'
            }
          ],
          findingsLedger: {
            schemaVersion: 1,
            runId: dispatched.runId,
            round: 1,
            entries: [
              {
                issueId: 'RD-001',
                fingerprint: 'fp-rd-001',
                severity: 'high',
                file: 'src/auth.ts',
                line: 42,
                title: 'Missing signature check on token refresh',
                sources: ['codex'],
                firstSeenRound: 1,
                lastSeenRound: 1,
                validity: 'confirmed',
                disposition: 'to_fix',
                verification: 'unverified'
              }
            ]
          }
        }, null, 2),
        '```',
        '',
        '<!-- REVIEWDOCK_SECTION:review-summary.md -->',
        '# Remote Review Summary',
        '1 High finding detected in `src/auth.ts:42`.',
        '<!-- REVIEWDOCK_SECTION:codex-review.md -->',
        '<!-- reviewdock-summary {"verdict":"blocked","high":1,"medium":0,"low":0,"info":0,"round":1} -->',
        'Codex detailed report body.',
        '<!-- REVIEWDOCK_SECTION:antigravity-review.md -->',
        '<!-- reviewdock-summary {"verdict":"pass","high":0,"medium":0,"low":1,"info":0,"round":1} -->',
        'Antigravity detailed report body.'
      ].join('\n')

      const settledRemote = await probeRunLiveStates(progressRun!, async (_bin, args, cwd) => {
        assert.equal(cwd, dispatched.reportDir)
        if (args[1] === 'worker-show') {
          return { stdout: JSON.stringify({ ok: true, result: { state: 'succeeded', liveness: 'exited' } }), stderr: '' }
        }
        if (args[1] === 'task-list') {
          return { stdout: JSON.stringify({ ok: true, result: { tasks: [] } }), stderr: '' }
        }
        if (args[1] === 'inbox') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                messages: [
                  {
                    type: 'worker_done',
                    outcome: 'succeeded',
                    dispatch_id: 'ctx_fed_coord_001',
                    body: validBundle
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        return { stdout: '{}', stderr: '' }
      })
      assert.ok(settledRemote)
      assert.equal(
        settledRemote?.reportsComplete,
        true,
        `expected settled remote run, got: ${JSON.stringify({
          reportsComplete: settledRemote?.reportsComplete,
          completedAt: settledRemote?.completedAt,
          gate: settledRemote?.gate,
          warnings: settledRemote?.remoteWarnings,
          launched: settledRemote?.launched.map(x => ({ a: x.agent, s: x.status, st: x.stage, e: x.error }))
        })}`
      )
      assert.equal(settledRemote?.gate?.verdict, 'BLOCKED')
      assert.equal(settledRemote?.gate?.high, 1)
      assert.ok(fs.existsSync(path.join(dispatched.reportDir, 'review-summary.md')))
      assert.ok(fs.existsSync(path.join(dispatched.reportDir, 'findings-ledger.json')))
      assert.ok(fs.existsSync(path.join(dispatched.reportDir, 'codex-review.md')))
      assert.ok(fs.existsSync(path.join(dispatched.reportDir, 'antigravity-review.md')))

      // 4b. Finalize releases coordinator dispatch using local reportDir cwd (never local native cleanup).
      const releaseCalls: Array<{ args: string[]; cwd: string }> = []
      const finalized = await finalizeRunLifecycle({
        run: settledRemote!,
        execute: async (_bin, args, cwd) => {
          releaseCalls.push({ args, cwd })
          return { stdout: JSON.stringify({ ok: true, result: { status: 'released' } }), stderr: '' }
        }
      })
      assert.ok(finalized)
      assert.equal(releaseCalls.length, 1)
      assert.equal(releaseCalls[0].cwd, dispatched.reportDir)
      assert.ok(releaseCalls[0].args.includes('worker-release') && releaseCalls[0].args.includes('ctx_fed_coord_001'))

      // 4c. User triage decision persists across re-materialization!
      setRunFindingDecision({
        clientRequestId: 'req-remote-launch-1',
        runId: dispatched.runId,
        round: 1,
        issueId: 'RD-001',
        action: 'accepted_risk',
        reason: 'Handled by gateway'
      })
      const reMatRun = structuredClone(getRunStatus('req-remote-launch-1')!)
      materializeRemoteFederatedBundle(reMatRun, dispatched.reportDir, validBundle)
      const preservedEntry = reMatRun.findingsLedger?.entries.find(e => e.issueId === 'RD-001')
      assert.equal(preservedEntry?.disposition, 'accepted_risk')
      assert.equal(preservedEntry?.dispositionActor, 'user')

      // 5. Continuation (continueNextRound) launches Round 2 via --on env-win-01 with local cwd & owner note.
      const contCalls: Array<{ args: string[]; cwd: string }> = []
      const r2Run = await continueNextRound({
        run: getRunStatus('req-remote-launch-1')!,
        config: cfg,
        catalog,
        ownerNote: 'Re-check auth signature after gateway clarification',
        execute: async (_bin, args, cwd) => {
          contCalls.push({ args, cwd })
          if (args[1] === 'run-create') return { stdout: JSON.stringify({ ok: true, result: { runId: 'run_fed_002' } }), stderr: '' }
          if (args[1] === 'worker-start') return { stdout: JSON.stringify({ ok: true, result: { dispatchId: 'ctx_fed_coord_002', runId: 'run_fed_002' } }), stderr: '' }
          throw Error(`Unexpected continuation CLI call: ${args.join(' ')}`)
        }
      })
      assert.equal(r2Run.round, 2)
      assert.equal(r2Run.coordinatorDispatchId, 'ctx_fed_coord_002')
      assert.equal(contCalls.length, 2)
      assert.equal(contCalls[1].cwd, dispatched.reportDir)
      assert.ok(contCalls[1].args.includes('--on') && contCalls[1].args.includes('env-win-01'))

      // 6. Stop cascade calls worker-stop + worker-release with local cwd and concludes STOPPED.
      const stopCalls: Array<{ args: string[]; cwd: string }> = []
      const stopRes = await stopActiveReview({
        run: r2Run,
        execute: async (_bin, args, cwd) => {
          stopCalls.push({ args, cwd })
          return { stdout: JSON.stringify({ ok: true }), stderr: '' }
        }
      })
      assert.equal(stopRes.ok, true)
      assert.equal(stopRes.run.gate?.verdict, 'STOPPED')
      assert.equal(stopCalls.length, 2)
      assert.equal(stopCalls[0].cwd, dispatched.reportDir)
      assert.ok(stopCalls[0].args.includes('worker-stop') && stopCalls[0].args.includes('ctx_fed_coord_002'))
      assert.ok(stopCalls[1].args.includes('worker-release') && stopCalls[1].args.includes('ctx_fed_coord_002'))

      // 7. Fail-closed bundle parser & missing worker_done exit tests (NEVER PASS!).
      assert.equal(parseRemoteFederatedBundle('plain text without json block').ok, false)
      assert.equal(parseRemoteProgressNote('REVIEWDOCK_PROGRESS:{bad json}'), null)
      const failClosedRun = runMultiAgentReview({
        config: cfg,
        workspace: ws,
        catalog,
        clientRequestId: 'req-remote-failclosed',
        resetRound: true,
        execute: async (_bin, args) => {
          if (args[1] === 'run-create') return { stdout: JSON.stringify({ ok: true, result: { runId: 'run_fed_fc' } }), stderr: '' }
          return { stdout: JSON.stringify({ ok: true, result: { dispatchId: 'ctx_fed_fc', runId: 'run_fed_fc' } }), stderr: '' }
        },
        onSettled: () => {}
      })
      await new Promise(r => setTimeout(r, 40))
      const settledFc = getRunStatus(failClosedRun.clientRequestId)!
      const exitedNoBundle = await probeRunLiveStates(settledFc, async (_bin, args) => {
        if (args[1] === 'worker-show') return { stdout: JSON.stringify({ ok: true, result: { state: 'succeeded', liveness: 'exited' } }), stderr: '' }
        if (args[1] === 'inbox') return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }), stderr: '' }
        return { stdout: JSON.stringify({ ok: true, result: { tasks: [] } }), stderr: '' }
      })
      assert.ok(exitedNoBundle)
      assert.equal(exitedNoBundle?.gate?.verdict, 'INCOMPLETE', 'exiting without worker_done bundle must fail closed as INCOMPLETE, never PASS')
    } finally {
      if (prevReportsRoot === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
      else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReportsRoot
    }
  })
})

test('remote-host Item #134 P0: real worker cr.getScopePreview returns matching scopeToken & effectiveMode, launches cr.runReview, and locks remote botOwned folders read-only', async () => {
  await withTempDir(async (tmpDir) => {
    clearRemoteDiscoveryCaches()
    const tmpCfg = path.join(tmpDir, 'cr-models.json')
    const tmpReports = path.join(tmpDir, 'reports')
    fs.mkdirSync(tmpReports, { recursive: true })
    const fakeCli = path.join(tmpDir, 'fake-orca-remote.py')
    const cliLog = path.join(tmpDir, 'cli-log.jsonl')
    fs.writeFileSync(
      fakeCli,
      `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
with open(${JSON.stringify(cliLog)}, 'a') as f:
    f.write(json.dumps(args) + '\\n')
if args[:2] == ['environment', 'list']:
    print(json.dumps({'ok': True, 'result': {'environments': [{'id': 'env-win-01', 'name': 'remote-win-box', 'hostPlatform': 'win32'}]}}))
elif args[:2] == ['plugin', 'list']:
    print(json.dumps({'ok': True, 'result': {'plugins': [{'pluginKey': 'etheranl.reviewdock', 'status': 'running'}]}}))
elif args[:2] == ['agent', 'installed']:
    print(json.dumps({'ok': True, 'result': {'agents': [{'id': 'codex'}, {'id': 'antigravity'}]}}))
elif args[:2] == ['agent', 'models']:
    print(json.dumps({'ok': True, 'result': [
        {'agent': 'codex', 'models': [{'id': 'gpt-6.3-astra', 'label': 'GPT-6.3-Astra', 'isDefault': True, 'efforts': [{'value': 'high', 'label': 'High'}]}]},
        {'agent': 'antigravity', 'models': [{'id': 'gemini-4-neon', 'label': 'Gemini Neon', 'isDefault': True, 'efforts': [{'value': 'high', 'label': 'High'}]}]}
    ]}))
elif args[:2] == ['worktree', 'show']:
    wt = args[args.index('--worktree') + 1] if '--worktree' in args else ''
    if wt == 'folder:bot-remote-1':
        print(json.dumps({'ok': True, 'result': {'botOwned': True, 'worktree': {'id': 'folder:bot-remote-1', 'repoId': 'folder-workspace:bot-remote-1', 'path': 'C:\\\\Users\\\\tester\\\\.orca\\\\bots\\\\sample-bot', 'displayName': 'sample-bot', 'branch': ''}}}))
    else:
        print(json.dumps({'ok': True, 'result': {'worktree': {'id': 'repo-win-1::D:/sample-app', 'repoId': 'repo-win-1', 'path': 'D:/sample-app', 'displayName': 'sample-app', 'branch': 'refs/heads/main'}}}))
elif args[:2] == ['orchestration', 'run-create']:
    print(json.dumps({'ok': True, 'result': {'runId': 'run_worker_p0'}}))
elif args[:2] == ['orchestration', 'worker-start']:
    print(json.dumps({'ok': True, 'result': {'dispatchId': 'ctx_worker_p0', 'taskId': 'task_worker_p0', 'runId': 'run_worker_p0'}}))
else:
    print(json.dumps({'ok': True, 'result': {}}))
`,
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

    const host = mockHost()
    host.respond('workspace.readContext', { workspaceId: 'repo-win-1::D:/sample-app', displayName: 'sample-app', branch: 'main', terminals: [] })
    host.respond('workspace.list', {
      workspaces: [
        { id: 'repo-win-1::D:/sample-app', kind: 'worktree', name: 'sample-app', path: 'D:/sample-app', hostId: 'runtime:env-win-01', branch: 'main' },
        { id: 'folder:bot-remote-1', kind: 'folder', name: 'sample-bot', path: 'C:/Users/tester/.orca/bots/sample-bot', hostId: 'runtime:env-win-01', branch: '' }
      ],
      truncated: false
    })
    host.respond('statusBar.update', { ok: true })

    const worker = await mountWorker(workerMain, { host })
    try {
      const state = await worker.request('cr.getState')
      assert.equal(state.targetRuntime?.kind, 'paired-remote')
      assert.equal(state.targetRuntime?.hostId, 'runtime:env-win-01')
      assert.equal(state.catalog.installedAgents?.codex, true)
      assert.equal(state.catalog.installedAgents?.antigravity, true)
      assert.equal(state.catalog.installedAgents?.claude, false)

      // 1. Verify cr.getScopePreview returns exact scopeToken & effectiveMode across all scopes.
      for (const scope of ['auto', 'uncommitted', 'branch', 'last-commit', 'full-repo', 'conversation'] as const) {
        const preview = await worker.request('cr.getScopePreview', { scope, mode: 'code' })
        assert.equal(
          preview.scopeToken,
          buildRemoteScopeToken('runtime:env-win-01', scope, 'code'),
          `cr.getScopePreview(${scope}) must return exact remote scopeToken`
        )
        assert.equal(
          preview.effectiveMode,
          scope === 'conversation' ? 'conversation' : 'remote',
          `cr.getScopePreview(${scope}) must return accurate effectiveMode`
        )
        assert.equal(preview.requestedMode, scope)
        assert.equal(preview.isGit, true)
      }

      // 2. Ensure reviewers are installed on remote, then launch cr.runReview with preview.scopeToken (NO REVIEW_SCOPE_CHANGED!).
      const updatedSnap = await worker.request('cr.setReviewers', {
        reviewers: ['codex', 'antigravity'],
        expectedRevision: state.revision,
        expectedWorkspaceKey: state.workspaceProfile?.workspaceKey ?? undefined
      })
      const autoPreview = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'code' })
      const launched = await worker.request('cr.runReview', {
        clientRequestId: 'req-worker-p0-launch',
        expectedRevision: updatedSnap.revision,
        scope: 'auto',
        mode: 'code',
        expectedScopeToken: autoPreview.scopeToken,
        expectedTargetWorkspaceKey: updatedSnap.workspaceProfile?.workspaceKey ?? undefined
      })
      assert.equal(launched.executionMode, 'paired-remote-federated')
      assert.equal(launched.scopeToken, autoPreview.scopeToken)
      let settled = getRunStatus('req-worker-p0-launch')
      for (let i = 0; i < 40 && (!settled || !settled.dispatchSettled); i++) {
        await new Promise(r => setTimeout(r, 50))
        settled = getRunStatus('req-worker-p0-launch')
      }
      assert.equal(settled?.dispatchSettled, true)
      assert.equal(settled?.coordinatorDispatchId, 'ctx_worker_p0')

      // 3. Switch to remote Bot Home (botOwned: true) -> recognized strictly as read-only!
      host.respond('workspace.readContext', { workspaceId: 'folder:bot-remote-1', displayName: 'sample-bot', branch: '', terminals: [] })
      const botState = await worker.request('cr.getState')
      assert.equal(botState.isBotWorkspace, true)
      assert.equal(botState.focusedWorkspace?.isBotWorkspace, true)
      assert.equal(botState.botWorkspace?.workspaceId, 'folder:bot-remote-1')
      const botPreview = await worker.request('cr.getScopePreview', { scope: 'auto', mode: 'code' })
      assert.equal(botPreview.scopeToken, buildRemoteScopeToken('runtime:env-win-01', 'auto', 'code'))
      assert.equal(botPreview.isGit, false)
      assert.equal(botPreview.effectiveMode, 'non-git')
      assert.equal(botPreview.botWorkspaceId, 'folder:bot-remote-1')
      assert.equal(botPreview.fixPlanPreview?.executor, 'none')
      assert.equal(botPreview.fixPlanPreview?.reason, 'bot-home-readonly')
      const botFixPlan = await worker.request('cr.getFixPlanPreview', { scope: 'auto', mode: 'code' })
      assert.equal(botFixPlan.reason, 'bot-home-readonly')
    } finally {
      await worker.deactivate()
      clearRemoteDiscoveryCaches()
      if (prevCfg === undefined) delete process.env.CR_MODEL_SWITCHER_CONFIG_PATH
      else process.env.CR_MODEL_SWITCHER_CONFIG_PATH = prevCfg
      if (prevSkip === undefined) delete process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY
      else process.env.CR_MODEL_SWITCHER_SKIP_DISCOVERY = prevSkip
      if (prevReports === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
      else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReports
      if (prevOrcaBin === undefined) delete process.env.CR_MODEL_SWITCHER_ORCA_BIN
      else process.env.CR_MODEL_SWITCHER_ORCA_BIN = prevOrcaBin
    }
  })
})

test('remote-host Item #134 P1: real Orca inbox payload/descending order, worker-show --full progressNote, preamble guidance, ledger summary, and zh-CN localization', async () => {
  await withTempDir(async (tmpDir) => {
    const prevReportsRoot = process.env.CR_MODEL_SWITCHER_REPORTS_DIR
    process.env.CR_MODEL_SWITCHER_REPORTS_DIR = tmpDir
    try {
      const cfg = createDefaultConfig()
      cfg.reviewers = ['codex', 'antigravity']
      cfg.defaultAgent = 'codex'
      const catalog: CrCatalog = {
        devinVendors: [],
        agents: {
          codex: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['high'] }],
          claude: [],
          antigravity: [{ id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['high'] }],
          pi: [],
          'mimo-code': [],
          cursor: [],
          opencode: []
        },
        sources: { codex: 'orca-cache', claude: 'builtin', antigravity: 'orca-cache', pi: 'builtin', 'mimo-code': 'builtin', cursor: 'builtin', opencode: 'builtin' },
        devinSource: 'builtin',
        installedAgents: { codex: true, antigravity: true },
        targetHostId: 'runtime:env-win-01',
        updatedAt: Date.now()
      }
      const targetRuntime = createPairedRemoteTargetRuntime({
        environmentId: 'env-win-01',
        environmentName: 'remote-win-box',
        hostPlatform: 'win32',
        remoteReviewDockInstalled: true
      })
      const ws: FocusedWorkspaceInfo = {
        workspaceId: 'repo-win-1::D:/sample-app',
        hostId: targetRuntime.hostId,
        kind: 'worktree',
        path: 'D:/sample-app',
        displayName: 'sample-app',
        project: 'sample-app',
        branch: 'main',
        targetRuntime,
        environmentId: 'env-win-01',
        environmentName: 'remote-win-box',
        hostPlatform: 'win32',
        remoteReviewDockInstalled: true
      }

      // 1. Remote coordinator spec explicitly instructs preserving preamble --from, --task-id, --dispatch-id on both win32 & linux.
      const dummyRun = runMultiAgentReview({
        config: cfg,
        workspace: ws,
        catalog,
        clientRequestId: 'req-p1-envelope-1',
        execute: async (_bin, args) => {
          if (args[1] === 'run-create') return { stdout: JSON.stringify({ ok: true, result: { runId: 'run_p1_001' } }), stderr: '' }
          return { stdout: JSON.stringify({ ok: true, result: { dispatchId: 'ctx_p1_001', taskId: 'task_p1_001', runId: 'run_p1_001' } }), stderr: '' }
        },
        onSettled: () => {}
      })
      await new Promise(r => setTimeout(r, 40))
      const liveRun = getRunStatus(dummyRun.clientRequestId)!

      const winSpec = buildRemoteFederatedCoordinatorSpecMarkdown(liveRun, cfg, catalog, 'zh', { targetPlatform: 'win32' })
      assert.ok(winSpec.includes('--from') && winSpec.includes('--task-id') && winSpec.includes('--dispatch-id'), 'win32 spec must include preamble --from/--task-id/--dispatch-id guidance')
      const linuxSpec = buildRemoteFederatedCoordinatorSpecMarkdown(liveRun, cfg, catalog, 'zh', { targetPlatform: 'linux' })
      assert.ok(linuxSpec.includes('--from') && linuxSpec.includes('--task-id') && linuxSpec.includes('--dispatch-id'), 'linux spec must include preamble --from/--task-id/--dispatch-id guidance')

      // 2. summarizeLedgerForRemoteContinuation uses real LedgerFindingEntry fields (zero undefined!).
      const sampleLedger: CrFindingsLedger = {
        schemaVersion: 1,
        runId: liveRun.runId,
        round: 1,
        updatedAt: new Date().toISOString(),
        entries: [
          {
            issueId: 'RD-001',
            severity: 'high',
            file: 'src/auth.ts',
            line: 42,
            title: 'Missing signature verification',
            firstSeenRound: 1,
            lastSeenRound: 1,
            sources: ['codex'],
            observations: [],
            validity: 'confirmed',
            validityActor: 'lead',
            disposition: 'accepted_risk',
            dispositionActor: 'user',
            verification: 'unverified',
            leadDecision: 'confirm',
            history: []
          }
        ]
      }
      const ledgerSummary = summarizeLedgerForRemoteContinuation(sampleLedger)
      assert.ok(ledgerSummary, 'ledger summary must be produced')
      assert.equal(ledgerSummary!.includes('undefined'), false, 'ledger summary must never contain undefined: ' + ledgerSummary)
      assert.ok(ledgerSummary!.includes('validity=confirmed'))
      assert.ok(ledgerSummary!.includes('disposition=accepted_risk'))
      assert.ok(ledgerSummary!.includes('verification=unverified'))
      assert.ok(ledgerSummary!.includes('user:disposition:accepted_risk'))
      assert.ok(ledgerSummary!.includes('lead:confirm'))

      // 3. worker-show --full --json delivers result.dispatch.progressNote even when task-list has NO note field!
      const liveNote = 'REVIEWDOCK_PROGRESS:' + JSON.stringify({
        stage: 'reviewing',
        round: 1,
        resolvedScopeSummary: 'Branch main..feat (2 commits)',
        remoteReportDir: 'C:/Users/tester/.orca/cr-reports/sample-app/p1',
        slots: [{ slotId: 'codex', stage: 'promptDelivered', liveState: 'working', high: 2, medium: 1 }]
      })
      let sawWorkerShowFull = false
      const afterProgress = await probeRunLiveStates(liveRun, async (_bin, args) => {
        if (args[1] === 'worker-show') {
          sawWorkerShowFull = args.includes('--full')
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                dispatch: { id: 'ctx_p1_001', status: 'dispatched', progressNote: liveNote },
                worker: { state: 'ready', stage: 'input_accepted' },
                projection: { stage: { worker: 'ready', dispatch: 'dispatched', activity: 'working' }, outcome: 'in_progress', liveness: { verdict: 'live' } },
                observation: { status: 'live' }
              }
            }),
            stderr: ''
          }
        }
        if (args[1] === 'task-list') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { tasks: [{ id: 'task_p1_001', run_id: 'run_p1_001', status: 'dispatched', task_title: 'CR Remote' }] }
            }),
            stderr: ''
          }
        }
        if (args[1] === 'inbox') {
          return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }), stderr: '' }
        }
        return { stdout: '{}', stderr: '' }
      })
      assert.equal(sawWorkerShowFull, true, 'probeRemoteFederatedRun must pass --full to worker-show')
      assert.equal(afterProgress?.resolvedScopeSummary, 'Branch main..feat (2 commits)')
      assert.equal(afterProgress?.remoteReportDir, 'C:/Users/tester/.orca/cr-reports/sample-app/p1')
      const codexSlot = afterProgress?.launched.find(x => x.agent === 'codex')
      assert.equal(codexSlot?.findings?.high, 2)
      assert.equal(codexSlot?.liveState, 'working')

      // 4. Real Orca inbox --full --json: descending sequence order + JSON-stringified payload with outcome='failed' wins over older succeeded!
      const failedRun = await probeRunLiveStates(afterProgress!, async (_bin, args) => {
        if (args[1] === 'worker-show') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                dispatch: { id: 'ctx_p1_001', status: 'failed', progressNote: null },
                worker: { state: 'failed' },
                projection: { outcome: 'failed', liveness: { verdict: 'exited' } }
              }
            }),
            stderr: ''
          }
        }
        if (args[1] === 'inbox') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                messages: [
                  {
                    id: 'msg_newer_fail',
                    type: 'worker_done',
                    subject: 'Remote coordinator failed',
                    body: 'Remote git executable not found',
                    payload: JSON.stringify({ taskId: 'task_p1_001', dispatchId: 'ctx_p1_001', outcome: 'failed' }),
                    sequence: 200,
                    created_at: '2026-12-31T06:00:00Z'
                  },
                  {
                    id: 'msg_older_stale',
                    type: 'worker_done',
                    subject: 'Older attempt',
                    body: 'stale bundle',
                    payload: JSON.stringify({ taskId: 'task_p1_001', dispatchId: 'ctx_p1_001', outcome: 'succeeded' }),
                    sequence: 199,
                    created_at: '2026-12-31T05:55:00Z'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        return { stdout: JSON.stringify({ ok: true, result: { tasks: [] } }), stderr: '' }
      })
      assert.equal(failedRun?.gate?.verdict, 'INCOMPLETE')
      assert.equal(failedRun?.launched.every(x => x.status === 'failed' && x.error?.includes('Remote git executable not found')), true)

      // 5. Localized zh-CN summary materialization from real inbox JSON-stringified payload!
      const zhRun = runMultiAgentReview({
        config: cfg,
        workspace: ws,
        catalog,
        uiLocale: 'zh',
        clientRequestId: 'req-p1-zh-locale',
        resetRound: true,
        execute: async (_bin, args) => {
          if (args[1] === 'run-create') return { stdout: JSON.stringify({ ok: true, result: { runId: 'run_p1_zh' } }), stderr: '' }
          return { stdout: JSON.stringify({ ok: true, result: { dispatchId: 'ctx_p1_zh', taskId: 'task_p1_zh', runId: 'run_p1_zh' } }), stderr: '' }
        },
        onSettled: () => {}
      })
      await new Promise(r => setTimeout(r, 40))
      const liveZh = getRunStatus(zhRun.clientRequestId)!
      const zhBundle = [
        '```reviewdock-remote-bundle',
        JSON.stringify({
          schemaVersion: 1,
          verdict: 'PASS',
          reason: 'clean',
          round: 1,
          maxRounds: 3,
          slotResults: [
            { slotId: 'codex', status: 'accepted', parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0 },
            { slotId: 'antigravity', status: 'accepted', parsed: true, verdict: 'pass', high: 0, medium: 0, low: 0, info: 0 }
          ]
        }),
        '```'
      ].join('\n')
      const settledZh = await probeRunLiveStates(
        liveZh,
        async (_bin, args) => {
          if (args[1] === 'worker-show') {
            return { stdout: JSON.stringify({ ok: true, result: { dispatch: { status: 'completed' }, worker: { state: 'succeeded' }, projection: { outcome: 'succeeded', liveness: { verdict: 'exited' } } } }), stderr: '' }
          }
          if (args[1] === 'inbox') {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: {
                  messages: [
                    {
                      id: 'msg_zh_ok',
                      type: 'worker_done',
                      body: zhBundle,
                      payload: JSON.stringify({ taskId: 'task_p1_zh', dispatchId: 'ctx_p1_zh', outcome: 'succeeded' }),
                      sequence: 301,
                      created_at: '2026-12-31T06:05:00Z'
                    }
                  ]
                }
              }),
              stderr: ''
            }
          }
          return { stdout: JSON.stringify({ ok: true, result: { tasks: [] } }), stderr: '' }
        },
        { uiLocale: 'zh-CN' }
      )
      assert.equal(settledZh?.gate?.verdict, 'PASS')
      const zhSummaryText = fs.readFileSync(settledZh!.summaryDocPath!, 'utf8')
      assert.ok(/评审|审阅|轮次|结论/.test(zhSummaryText), 'zh-CN locale must localize materialized review-summary.md, got: ' + zhSummaryText.slice(0, 200))
    } finally {
      if (prevReportsRoot === undefined) delete process.env.CR_MODEL_SWITCHER_REPORTS_DIR
      else process.env.CR_MODEL_SWITCHER_REPORTS_DIR = prevReportsRoot
    }
  })
})

test('remote-host Item #134 P2: projectRunForPanelTransport caps bloated runs under 240 KiB, preserves open blockers, and leaves disk files untouched', () => {
  withTempDir((tmpDir) => {
    const hugeDetail = 'x'.repeat(600)
    const entries: CrFindingsLedger['entries'] = []
    for (let i = 1; i <= 2500; i++) {
      const isOpenHigh = i <= 3
      const isOpenMed = i >= 4 && i <= 6
      entries.push({
        issueId: `RD-${String(i).padStart(4, '0')}`,
        severity: isOpenHigh ? 'high' : isOpenMed ? 'medium' : 'low',
        file: `src/mod-${i % 20}.ts`,
        line: i,
        title: `Synthetic finding #${i} ${'detail '.repeat(12)}`,
        detail: hugeDetail,
        evidence: hugeDetail,
        firstSeenRound: 1,
        lastSeenRound: 2,
        sources: ['codex'],
        observations: [
          { round: 1, slotId: 'codex', severity: 'low', title: `Obs ${i}`, detail: hugeDetail, evidence: hugeDetail }
        ],
        validity: 'confirmed',
        disposition: isOpenHigh || isOpenMed ? 'open' : 'accepted_risk',
        verification: 'unverified',
        history: [
          { round: 1, at: '2026-12-31T00:00:00Z', actor: 'reviewer', field: 'validity', to: 'confirmed', reason: hugeDetail }
        ]
      })
    }

    const bloatedRun = {
      runId: '20261231T060000Z-bloat',
      revision: 1,
      clientRequestId: 'req-bloat-p2',
      round: 2,
      maxRounds: 3,
      startedAt: Date.now(),
      reportDir: tmpDir,
      project: 'sample-app',
      workspacePath: 'D:/sample-app',
      workspaceId: 'repo-win-1::D:/sample-app',
      hostId: 'runtime:env-win-01',
      kind: 'worktree',
      branch: 'main',
      focus: '',
      dispatchSettled: true,
      ownerPid: 1,
      allowPassAtMaxRoundsWithoutMediumOrHigh: true,
      allowDirectFixAndReReview: false,
      selectionSource: 'configured',
      authorizedSubstitutes: [],
      expected: ['codex'],
      actual: ['codex'],
      failed: [],
      reportsComplete: true,
      launched: [
        { agent: 'codex', status: 'accepted', stage: 'reportReady', requested: {}, effective: {}, reportPath: path.join(tmpDir, 'codex-review.md') }
      ],
      findingsLedger: {
        schemaVersion: 1,
        runId: '20261231T060000Z-bloat',
        round: 2,
        updatedAt: new Date().toISOString(),
        entries
      }
    } as unknown as CrReviewLaunchResult

    const diskPath = path.join(tmpDir, 'run-meta.json')
    const rawOriginal = JSON.stringify(bloatedRun)
    fs.writeFileSync(diskPath, rawOriginal, 'utf8')
    const originalBytes = Buffer.byteLength(rawOriginal, 'utf8')
    assert.ok(originalBytes > 500 * 1024, `expected bloated run > 500 KiB, got ${originalBytes}`)

    const projected = projectRunForPanelTransport(bloatedRun)
    const projectedBytes = Buffer.byteLength(JSON.stringify(projected), 'utf8')
    assert.ok(projectedBytes < 240 * 1024, `projected payload must stay under 240 KiB, got ${projectedBytes}`)
    assert.equal(projected.findingsLedger?.truncatedForTransport, true)
    assert.equal(projected.findingsLedger?.totalEntryCount, 2500)
    assert.equal(projected.findingsLedger?.entries.every(e => Array.isArray(e.history) && e.history.length === 0), true)

    // All 6 open High/Medium blockers must be preserved at the top!
    const keptIds = new Set(projected.findingsLedger?.entries.map(e => e.issueId))
    for (const mustKeep of ['RD-0001', 'RD-0002', 'RD-0003', 'RD-0004', 'RD-0005', 'RD-0006']) {
      assert.ok(keptIds.has(mustKeep), `open blocker ${mustKeep} must be preserved in projected payload`)
    }

    // In-memory original & disk file remain 100% untouched!
    assert.equal(bloatedRun.findingsLedger?.entries.length, 2500)
    assert.equal(bloatedRun.findingsLedger?.entries[0].history.length, 1)
    assert.equal(fs.readFileSync(diskPath, 'utf8'), rawOriginal)
  })
})
