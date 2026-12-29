import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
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
  buildPairedRemoteWorkspaceKey,
  computeRemoteCapabilities,
  createLocalTargetRuntime,
  createPairedRemoteTargetRuntime,
  envArgsForTarget,
  extractEnvironmentIdFromHostId,
  isPairedRemoteHostId,
  normalizeRemoteWorkspacePath,
  sameRemoteWorkspacePath,
  validateRemoteRelativePath,
  verifyWorkspace,
  type FocusedWorkspaceInfo
} from './review-runner'
import { workspaceKey } from './runner/paths'

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> | void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-remote-test-'))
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
