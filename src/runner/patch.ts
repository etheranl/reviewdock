import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { baseAgentOf, isExtraSlotId, slotKeyOf } from '../config'
import { normalizeWorkspaceRelativePath } from '../findings'
import type { CrFixStep, FixerRole, ReviewerSlotId, SupportedUiLocale } from '../protocol'
import { isDesignProposalRun, resolveEffectiveFixPlan, resolveFixPatchFileName, summarize } from './gate'
import { captureProposalRevisionSnapshot, detectNonDesignModifiedFiles } from './design-docs'
import {
  assertReportDirInsideRoot,
  atomicWriteFile,
  readExternalRunSidecar,
  readJson,
  writeExternalRunSidecar
} from './paths'
import { collectCycleFixHistory, getRunStatus, mutateRunMeta } from './run-store'
import { latestEvidenceTimestamp, writeRunSummaryArtifacts } from './summary'
import type { ResolvedPatchTarget, Run } from './types'

export function captureGitWorktreeTree(workspacePath: string, tmpIndexPath: string): string | null {
  try {
    const gitDir = execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'rev-parse', '--absolute-git-dir'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    }).trim()
    if (!gitDir) return null
    const env = { ...process.env, LC_ALL: 'C', GIT_INDEX_FILE: tmpIndexPath }
    const realIndex = path.join(gitDir, 'index')
    try {
      const realIndexStat = fs.lstatSync(realIndex, { throwIfNoEntry: false })
      if (realIndexStat?.isFile()) {
        fs.copyFileSync(realIndex, tmpIndexPath)
        try { fs.utimesSync(tmpIndexPath, realIndexStat.atime, realIndexStat.mtime) } catch { /* ignore */ }
      }
      execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'add', '-A'], {
        encoding: 'utf8',
        timeout: 15000,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      })
      const tree = execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'write-tree'], {
        encoding: 'utf8',
        timeout: 5000,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      }).trim()
      return /^[0-9a-f]{40,64}$/i.test(tree) ? tree : null
    } finally {
      try { fs.unlinkSync(tmpIndexPath) } catch { /* ignore */ }
    }
  } catch {
    return null
  }
}

function unquoteGitPath(raw: string): string {
  const s = raw.trim()
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s
  const inner = s.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'))
      continue
    }
    if (i + 1 >= inner.length) {
      bytes.push(0x5c)
      break
    }
    const oct = inner.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)
    if (oct) {
      bytes.push(parseInt(oct[0], 8) & 0xff)
      i += oct[0].length
      continue
    }
    const next = inner[++i]
    const escMap: Record<string, number> = {
      a: 0x07, b: 0x08, t: 0x09, n: 0x0a, v: 0x0b, f: 0x0c, r: 0x0d, '"': 0x22, '\\': 0x5c
    }
    if (escMap[next] !== undefined) bytes.push(escMap[next])
    else bytes.push(...Buffer.from(next, 'utf8'))
  }
  return Buffer.from(bytes).toString('utf8')
}

function scanQuotedGitToken(line: string, start: number): { token: string; end: number } | null {
  if (line[start] !== '"') return null
  let esc = false
  for (let i = start + 1; i < line.length; i++) {
    const ch = line[i]
    if (esc) {
      esc = false
    } else if (ch === '\\') {
      esc = true
    } else if (ch === '"') {
      return { token: line.slice(start, i + 1), end: i + 1 }
    }
  }
  return null
}

export function parsePatchTouchedFiles(patch: string): string[] {
  const out = new Set<string>()
  const stripPrefix = (p: string, prefix: 'a/' | 'b/') => (p.startsWith(prefix) ? p.slice(2) : p)
  for (const rawLine of patch.split(/\r?\n/)) {
    if (!rawLine.startsWith('diff --git ')) continue
    const rest = rawLine.slice('diff --git '.length)
    let aPath = ''
    let bPath = ''
    if (rest.startsWith('"')) {
      const left = scanQuotedGitToken(rest, 0)
      if (!left) continue
      aPath = stripPrefix(unquoteGitPath(left.token), 'a/')
      const rightRaw = rest.slice(left.end).trimStart()
      if (rightRaw.startsWith('"')) {
        const right = scanQuotedGitToken(rightRaw, 0)
        if (right) bPath = stripPrefix(unquoteGitPath(right.token), 'b/')
      } else {
        bPath = stripPrefix(rightRaw, 'b/')
      }
    } else {
      const quotedRightIdx = rest.indexOf(' "b/')
      if (quotedRightIdx > 0) {
        aPath = stripPrefix(rest.slice(0, quotedRightIdx), 'a/')
        const right = scanQuotedGitToken(rest, quotedRightIdx + 1)
        if (right) bPath = stripPrefix(unquoteGitPath(right.token), 'b/')
      } else if (rest.startsWith('a/')) {
        let matchedEqual = false
        let searchFrom = 2
        while (searchFrom < rest.length) {
          const splitAt = rest.indexOf(' b/', searchFrom)
          if (splitAt < 0) break
          const candA = rest.slice(2, splitAt)
          const candB = rest.slice(splitAt + 3)
          if (candA === candB) {
            aPath = candA
            bPath = candB
            matchedEqual = true
            break
          }
          searchFrom = splitAt + 3
        }
        if (!matchedEqual) {
          const firstSplit = rest.indexOf(' b/', 2)
          if (firstSplit > 0) {
            aPath = rest.slice(2, firstSplit)
            bPath = rest.slice(firstSplit + 3)
          }
        }
      }
    }
    if (bPath) out.add(bPath)
    if (aPath && aPath !== bPath) out.add(aPath)
  }
  return [...out].slice(0, 500)
}

export function readDiffTouchedFilesFromTrees(workspacePath: string, beforeTree: string, afterTree: string): string[] | null {
  try {
    const raw = execFileSync(
      'git',
      ['--no-optional-locks', '-C', workspacePath, 'diff', '--name-only', '-z', beforeTree, afterTree],
      { encoding: 'utf8', timeout: 10000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    )
    const files = raw.split('\0').filter(Boolean)
    return files.length > 0 ? Array.from(new Set(files)).slice(0, 500) : null
  } catch {
    return null
  }
}

function resolveGitRepoPrefix(workspacePath: string): string {
  try {
    const repoRoot = execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    }).trim()
    if (repoRoot) {
      const rel = path.relative(repoRoot, fs.realpathSync(workspacePath)).replace(/\\/g, '/')
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : ''
    }
  } catch { /* non-git */ }
  return ''
}

function recordProposalRevisionIfApplicable(run: Run, dir: string): void {
  if (!isDesignProposalRun(run)) return
  try {
    const snap = captureProposalRevisionSnapshot(run.reportDir, dir, run.round || 1, run.proposalSnapshots)
    if (snap) {
      const list = Array.isArray(run.proposalSnapshots) ? [...run.proposalSnapshots] : []
      const idx = list.findIndex(s => s.round === snap.round && s.phase === snap.phase)
      if (idx >= 0) list[idx] = snap
      else list.push(snap)
      run.proposalSnapshots = list
    }
  } catch { /* non-fatal */ }
}

function flagNonDesignModificationsIfApplicable(run: Run, step: CrFixStep): void {
  if (!isDesignProposalRun(run)) return
  if (!Array.isArray(step.patchFiles) || step.patchFiles.length === 0) return
  const repoPrefix = resolveGitRepoPrefix(run.workspacePath)
  const violations = detectNonDesignModifiedFiles(step.patchFiles, run.designDocs, repoPrefix)
  if (violations.length > 0) {
    step.nonDesignFilesModified = violations
  } else if (step.nonDesignFilesModified) {
    delete step.nonDesignFilesModified
  }
}

export function captureIncrementalFixPatch(run: Run, step: CrFixStep, dir: string): void {
  recordProposalRevisionIfApplicable(run, dir)
  if (step.patchPath) {
    flagNonDesignModificationsIfApplicable(run, step)
    return
  }
  try {
    const stepKey = slotKeyOf(step)
    const effectiveRole: FixerRole | undefined =
      step.role ??
      run.fixHandoff?.fixerRole ??
      (run.fixPlan?.executor === 'origin' || run.fixPlan?.executor === 'reviewer' ? run.fixPlan.executor : undefined)
    if (effectiveRole && !step.role) {
      step.role = effectiveRole
    }
    const patchPath = path.join(dir, resolveFixPatchFileName(effectiveRole, stepKey))

    // If prepare-triage.mjs --capture-patch already captured this slot's isolated patch synchronously
    // right after the fixer completed (before any subsequent fixer edited the worktree), hydrate it directly.
    const existingPatchStat = fs.lstatSync(patchPath, { throwIfNoEntry: false })
    if (existingPatchStat?.isFile() && existingPatchStat.size > 0) {
      const existingDiff = fs.readFileSync(patchPath, 'utf8')
      if (existingDiff.trim()) {
        const changedLines = existingDiff
          .split(/\r?\n/)
          .filter(l => (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---')))
          .length
        step.patchPath = patchPath
        step.patchLines = changedLines
        step.patchFiles = parsePatchTouchedFiles(existingDiff)
        flagNonDesignModificationsIfApplicable(run, step)
        return
      }
    }

    const cursorFile = path.join(dir, '.fix-tree-cursor.txt')
    const startFile = path.join(dir, '.fix-tree-start.txt')
    const readValidTree = (f: string): string | null => {
      const st = fs.lstatSync(f, { throwIfNoEntry: false })
      if (!st?.isFile()) return null
      const t = fs.readFileSync(f, 'utf8').trim()
      return /^[0-9a-f]{40,64}$/i.test(t) ? t : null
    }
    let beforeTree = readValidTree(cursorFile)
    const startTree = readValidTree(startFile)
    if (!beforeTree && startTree) beforeTree = startTree
    if (!beforeTree) return

    const tmpIdx = path.join(dir, `.git-idx-inc-${stepKey}-${randomUUID()}`)
    const afterTree = captureGitWorktreeTree(run.workspacePath, tmpIdx)
    if (!afterTree) return
    // If the FIRST fixer already finished editing before the pre-fix re-snapshot ran, fall back to
    // the run-start tree snapshot so pre-poll edits are still captured accurately.
    // NEVER fall back to startTree when an earlier fixer in this round has already captured a patch
    // (otherwise a zero-edit subsequent fixer would re-capture the previous fixer's diff!).
    const hasEarlierCapturedPatch = Boolean(
      Array.isArray(run.fixHandoff?.queue) &&
      run.fixHandoff.queue.some(s => s !== step && Boolean(s.patchPath))
    )
    if (!hasEarlierCapturedPatch && afterTree === beforeTree && startTree && startTree !== afterTree) {
      beforeTree = startTree
    }
    if (afterTree === beforeTree) return

    const diff = execFileSync(
      'git',
      ['--no-optional-locks', '-C', run.workspacePath, 'diff', '--binary', beforeTree, afterTree],
      { encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    )
    // Only advance the baseline cursor once the diff is known to have succeeded — a
    // failed diff keeps the old baseline so a later reconcile can retry, instead of
    // losing this fixer's patch and rolling its changes into the next fixer's patch.
    if (!diff.trim()) {
      atomicWriteFile(cursorFile, afterTree + '\n')
      return
    }
    atomicWriteFile(patchPath, diff)
    atomicWriteFile(cursorFile, afterTree + '\n')
    const changedLines = diff.split(/\r?\n/).filter(l => (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---'))).length
    step.patchPath = patchPath
    step.patchLines = changedLines
    step.patchFiles = readDiffTouchedFilesFromTrees(run.workspacePath, beforeTree, afterTree) ?? parsePatchTouchedFiles(diff)
    flagNonDesignModificationsIfApplicable(run, step)
  } catch {
    // Non-Git or diff error — keep flow resilient
  }
}

export function validatePatchAgainstDeclaredFiles(
  workspacePath: string,
  resolvedPatch: string,
  declaredRaw: unknown,
  cachedPatchFiles: unknown,
  verb: 'revert' | 'reapply'
): { ok: true; declaredFiles: string[]; patchFiles: string[] } | { ok: false; error: string } {
  const normalizeDeclaredFixPath = (raw: unknown): string | undefined => {
    const norm = normalizeWorkspaceRelativePath(raw, workspacePath)
    if (norm) return norm
    if (typeof raw !== 'string') return undefined
    let clean = raw.trim().replace(/^`+|`+$/g, '').replace(/^["']+|["']+$/g, '')
    if (workspacePath) {
      const ws = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '')
      const normalized = clean.replace(/\\/g, '/')
      if (normalized.startsWith(ws + '/')) clean = normalized.slice(ws.length + 1)
    }
    clean = clean.replace(/\\/g, '/').replace(/^\.\//, '')
    // Allow declared top-level extensionless filenames (Makefile, Dockerfile, LICENSE) even when deleted on disk.
    if (/^[A-Za-z0-9_@-]{1,120}$/.test(clean)) return clean
    return undefined
  }

  // M7 fail-closed: missing or empty changedFiles declaration MUST refuse revert/reapply.
  const declaredFiles = Array.isArray(declaredRaw)
    ? Array.from(new Set(
        declaredRaw
          .map(f => normalizeDeclaredFixPath(f))
          .filter((x): x is string => Boolean(x))
      ))
    : []
  if (declaredFiles.length === 0) {
    return {
      ok: false,
      error: `Refusing to ${verb}: the fix summary did not declare changedFiles (missing or empty), which could affect unrelated concurrent edits`
    }
  }

  let repoPrefix = ''
  try {
    const repoRoot = execFileSync('git', ['--no-optional-locks', '-C', workspacePath, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
    }).trim()
    if (repoRoot) repoPrefix = path.relative(repoRoot, fs.realpathSync(workspacePath)).replace(/\\/g, '/')
  } catch {
    // Not a git workspace — compare raw paths only.
  }

  const patchFiles = Array.isArray(cachedPatchFiles) && cachedPatchFiles.length > 0
    ? (cachedPatchFiles as string[])
    : parsePatchTouchedFiles(fs.readFileSync(resolvedPatch, 'utf8'))
  if (patchFiles.length === 0) {
    return {
      ok: false,
      error: `Refusing to ${verb}: patch file does not contain any recognizable modified file paths`
    }
  }

  const unrelated = patchFiles.filter(p => {
    const wsRel = repoPrefix && p.startsWith(repoPrefix + '/') ? p.slice(repoPrefix.length + 1) : p
    return !declaredFiles.includes(wsRel) && !declaredFiles.includes(p)
  })
  if (unrelated.length > 0) {
    const shown = unrelated.slice(0, 6).join(', ')
    return {
      ok: false,
      error: `Refusing to ${verb}: the patch also touches ${unrelated.length} file(s) the fixer did not declare (${shown}${unrelated.length > 6 ? ', …' : ''}), which may be unrelated concurrent edits`
    }
  }

  return { ok: true, declaredFiles, patchFiles }
}

export function findExistingFixPatchPath(
  targetDir: string,
  agentOrSlot: ReviewerSlotId,
  role?: FixerRole
): string | undefined {
  const candidates: string[] = []
  if (role === 'origin') {
    candidates.push('fix-origin.patch', `fix-${agentOrSlot}.patch`)
  } else if (role === 'reviewer') {
    candidates.push(`fix-reviewer-${agentOrSlot}.patch`, 'fix-reviewer.patch', `fix-${agentOrSlot}.patch`)
  } else {
    candidates.push(`fix-${agentOrSlot}.patch`, 'fix-origin.patch', `fix-reviewer-${agentOrSlot}.patch`, 'fix-reviewer.patch')
  }
  for (const name of Array.from(new Set(candidates))) {
    const candidate = path.join(targetDir, name)
    const st = fs.lstatSync(candidate, { throwIfNoEntry: false })
    if (st?.isFile() && st.size > 0) return candidate
  }
  return undefined
}

function resolvePatchTarget(options: {
  clientRequestId: string
  agent: ReviewerSlotId
  slotId?: ReviewerSlotId
  targetRunId?: string
  targetReportDir?: string
  targetRound?: number
  fallbackRun?: Run | null
}): ResolvedPatchTarget {
  const targetSlot = options.slotId ?? options.agent
  const targetBaseAgent = baseAgentOf(targetSlot)
  const activeRun =
    (!options.clientRequestId.startsWith('external-') ? getRunStatus(options.clientRequestId) : null) ??
    options.fallbackRun ??
    null
  if (!activeRun) throw Error('Review run not found')

  const activeDir = assertReportDirInsideRoot(activeRun.reportDir)
  const bucketDir = assertReportDirInsideRoot(path.dirname(activeDir))
  const validTargetRound =
    typeof options.targetRound === 'number' && Number.isSafeInteger(options.targetRound) && options.targetRound >= 1
      ? options.targetRound
      : undefined
  let effectiveTargetRunId = options.targetRunId
  let effectiveTargetReportDir = options.targetReportDir
  if (!effectiveTargetReportDir && validTargetRound !== undefined) {
    const matchedByRound = Array.isArray(activeRun.fixHistory)
      ? activeRun.fixHistory.find(
          h =>
            h.round === validTargetRound &&
            slotKeyOf(h) === targetSlot &&
            (!effectiveTargetRunId || h.runId === effectiveTargetRunId)
        )
      : undefined
    if (matchedByRound) {
      effectiveTargetReportDir = matchedByRound.reportDir
      if (!effectiveTargetRunId) effectiveTargetRunId = matchedByRound.runId
    } else if (!effectiveTargetRunId || effectiveTargetRunId === activeRun.runId) {
      const roundSubdir = path.join(activeDir, `round-${validTargetRound}`)
      if (fs.lstatSync(roundSubdir, { throwIfNoEntry: false })?.isDirectory()) {
        effectiveTargetReportDir = roundSubdir
      } else if (validTargetRound === 1) {
        effectiveTargetReportDir = activeDir
      }
    }
  }
  const resolvedOptTargetDir = effectiveTargetReportDir ? assertReportDirInsideRoot(effectiveTargetReportDir) : undefined
  const isSameRunRoundSubdir = Boolean(
    resolvedOptTargetDir &&
    (!effectiveTargetRunId || effectiveTargetRunId === activeRun.runId) &&
    (resolvedOptTargetDir === activeDir ||
      (path.dirname(resolvedOptTargetDir) === activeDir && /^round-\d+$/i.test(path.basename(resolvedOptTargetDir))))
  )
  const isCrossRound = Boolean(
    (effectiveTargetRunId && effectiveTargetRunId !== activeRun.runId) ||
    (resolvedOptTargetDir && resolvedOptTargetDir !== activeDir && !isSameRunRoundSubdir)
  )

  const hydratePatchFallback = (
    targetDir: string,
    step: ResolvedPatchTarget['step'],
    fallbackRole?: FixerRole
  ): ResolvedPatchTarget['step'] => {
    if (step.patchPath) return step
    const detected = findExistingFixPatchPath(targetDir, slotKeyOf(step), step.role ?? fallbackRole)
    return detected ? { ...step, patchPath: detected } : step
  }

  const fallbackStep: ResolvedPatchTarget['step'] = {
    agent: targetBaseAgent,
    ...(isExtraSlotId(targetSlot) ? { slotId: targetSlot } : {})
  }

  if (!isCrossRound) {
    const activeStep = activeRun.fixHandoff?.queue?.find(s => {
      if (slotKeyOf(s) !== targetSlot) return false
      if (!resolvedOptTargetDir) return true
      const stepDir = s.patchPath ? path.dirname(s.patchPath) : (s.reportPath ? path.dirname(s.reportPath) : activeDir)
      return path.resolve(stepDir) === resolvedOptTargetDir
    })
    const matchedSameRunHistory =
      !activeStep && Array.isArray(activeRun.fixHistory)
        ? activeRun.fixHistory.find(
            h =>
              h.runId === activeRun.runId &&
              slotKeyOf(h) === targetSlot &&
              (!resolvedOptTargetDir || path.resolve(h.reportDir) === resolvedOptTargetDir)
          )
        : undefined
    const targetDir =
      resolvedOptTargetDir ??
      (activeStep?.patchPath
        ? assertReportDirInsideRoot(path.dirname(activeStep.patchPath))
        : activeStep?.reportPath
          ? assertReportDirInsideRoot(path.dirname(activeStep.reportPath))
          : matchedSameRunHistory?.reportDir
            ? assertReportDirInsideRoot(matchedSameRunHistory.reportDir)
            : activeDir)
    const fallbackRole: FixerRole | undefined =
      matchedSameRunHistory?.role ??
      activeRun.fixHandoff?.fixerRole ??
      (activeRun.fixPlan?.executor === 'origin' || activeRun.fixPlan?.executor === 'reviewer' ? activeRun.fixPlan.executor : undefined)
    const isExt = activeRun.clientRequestId.startsWith('external-')
    const chosenStep: ResolvedPatchTarget['step'] =
      activeStep ??
      (matchedSameRunHistory
        ? {
            ...fallbackStep,
            ...(matchedSameRunHistory.role ? { role: matchedSameRunHistory.role } : {}),
            patchPath: matchedSameRunHistory.patchPath,
            patchFiles: matchedSameRunHistory.patchFiles,
            changedFiles: matchedSameRunHistory.declaredFiles,
            revertedAt: matchedSameRunHistory.revertedAt
          }
        : fallbackStep)
    return {
      activeRun,
      targetDir,
      targetRunId: activeRun.runId,
      isExternalTarget: isExt,
      step: hydratePatchFallback(targetDir, chosenStep, fallbackRole)
    }
  }

  const matchedHistory = Array.isArray(activeRun.fixHistory)
    ? activeRun.fixHistory.find(
        h =>
          slotKeyOf(h) === targetSlot &&
          ((effectiveTargetRunId && h.runId === effectiveTargetRunId) ||
            (effectiveTargetReportDir && h.reportDir === effectiveTargetReportDir) ||
            (validTargetRound !== undefined && h.round === validTargetRound))
      )
    : undefined

  const rawTargetDir = matchedHistory?.reportDir || effectiveTargetReportDir || (effectiveTargetRunId ? path.join(bucketDir, path.basename(effectiveTargetRunId)) : '')
  if (!rawTargetDir) throw Error('Target historical round directory not found')
  const targetDir = assertReportDirInsideRoot(rawTargetDir)
  if (path.dirname(targetDir) !== bucketDir) {
    throw Error('Target report directory does not belong to this project bucket')
  }

  const metaPath = path.join(targetDir, 'run-meta.json')
  const metaStat = fs.lstatSync(metaPath, { throwIfNoEntry: false })
  if (metaStat?.isFile()) {
    const targetRun = readJson(metaPath) as Run
    const step = targetRun.fixHandoff?.queue?.find(s => slotKeyOf(s) === targetSlot)
    const fallbackRole: FixerRole | undefined =
      targetRun.fixHandoff?.fixerRole ??
      (targetRun.fixPlan?.executor === 'origin' || targetRun.fixPlan?.executor === 'reviewer' ? targetRun.fixPlan.executor : undefined)
    return {
      activeRun,
      targetDir,
      targetRunId: targetRun.runId,
      isExternalTarget: false,
      step: hydratePatchFallback(targetDir, step ?? fallbackStep, fallbackRole)
    }
  }

  const sidecar = readExternalRunSidecar(targetDir)
  const step = sidecar?.fixHandoff?.queue?.find(s => slotKeyOf(s) === targetSlot)
  const fallbackRole: FixerRole | undefined = sidecar?.fixHandoff?.fixerRole ?? matchedHistory?.role
  return {
    activeRun,
    targetDir,
    targetRunId: path.basename(targetDir),
    isExternalTarget: true,
    step: hydratePatchFallback(
      targetDir,
      step ?? {
        ...fallbackStep,
        ...(matchedHistory?.role ? { role: matchedHistory.role } : {}),
        patchPath: matchedHistory?.patchPath,
        patchFiles: matchedHistory?.patchFiles,
        changedFiles: matchedHistory?.declaredFiles,
        revertedAt: matchedHistory?.revertedAt
      },
      fallbackRole
    )
  }
}

function persistPatchRevertedTimestamp(
  resolved: ResolvedPatchTarget,
  targetSlot: ReviewerSlotId,
  revertedAt: number | undefined,
  uiLocale: SupportedUiLocale
): Run {
  const { activeRun, targetDir, isExternalTarget } = resolved
  const activeRootDir = assertReportDirInsideRoot(activeRun.reportDir)
  const isSameRunSubdirTarget = path.dirname(targetDir) === activeRootDir && /^round-\d+$/i.test(path.basename(targetDir))
  const metaDirToMutate = isSameRunSubdirTarget ? activeRootDir : targetDir
  const applyOnRun = (runObj: Run) => {
    const st = runObj.fixHandoff?.queue?.find(s => {
      if (slotKeyOf(s) !== targetSlot) return false
      const sDir = s.patchPath ? path.dirname(s.patchPath) : (s.reportPath ? path.dirname(s.reportPath) : activeRootDir)
      return path.resolve(sDir) === targetDir
    })
    if (st) {
      if (revertedAt !== undefined) st.revertedAt = revertedAt
      else delete st.revertedAt
    }
    if (Array.isArray(runObj.fixHistory)) {
      for (const h of runObj.fixHistory) {
        if (slotKeyOf(h) === targetSlot && path.resolve(h.reportDir) === targetDir) {
          if (revertedAt !== undefined) h.revertedAt = revertedAt
          else delete h.revertedAt
        }
      }
    }
  }

  if (isExternalTarget) {
    const sidecar = readExternalRunSidecar(metaDirToMutate) ?? {}
    if (sidecar.fixHandoff?.queue) {
      const st = sidecar.fixHandoff.queue.find(s => slotKeyOf(s) === targetSlot)
      if (st) {
        if (revertedAt !== undefined) st.revertedAt = revertedAt
        else delete st.revertedAt
      }
      atomicWriteFile(path.join(metaDirToMutate, '.external-state.json'), JSON.stringify(sidecar, null, 2) + '\n')
    }
  } else {
    mutateRunMeta(metaDirToMutate, (disk) => {
      applyOnRun(disk)
      const history = collectCycleFixHistory(disk)
      if (history.length > 0) disk.fixHistory = history
      const docs = writeRunSummaryArtifacts(disk, uiLocale, { updateLatest: metaDirToMutate === activeRootDir })
      disk.summaryDocPath = docs.summaryDocPath
      disk.historyDocPath = docs.historyDocPath
      disk.summaryUpdatedAt = Math.max(docs.updatedAt, latestEvidenceTimestamp(disk))
      disk.summaryFingerprint = docs.summaryFingerprint
      return true
    })
  }

  // Refresh the active run so its fixHistory and fixHandoff reflect the updated revertedAt immediately.
  if (activeRun.clientRequestId.startsWith('external-')) {
    const activeDir = activeRootDir
    const refreshed = structuredClone(activeRun)
    const sidecar = readExternalRunSidecar(activeDir)
    if (sidecar?.fixHandoff) {
      refreshed.fixHandoff = structuredClone(sidecar.fixHandoff)
    }
    if (metaDirToMutate === activeDir) {
      applyOnRun(refreshed)
    }
    const history = collectCycleFixHistory(refreshed)
    if (history.length > 0) refreshed.fixHistory = history
    if (metaDirToMutate === activeDir) {
      const docs = writeRunSummaryArtifacts(refreshed, uiLocale)
      refreshed.summaryDocPath = docs.summaryDocPath
      refreshed.historyDocPath = docs.historyDocPath
      refreshed.summaryUpdatedAt = Math.max(docs.updatedAt, latestEvidenceTimestamp(refreshed))
      refreshed.summaryFingerprint = docs.summaryFingerprint
      writeExternalRunSidecar(refreshed)
    }
    summarize(refreshed)
    return refreshed
  }

  if (metaDirToMutate !== activeRootDir) {
    return mutateRunMeta(activeRun.reportDir, (disk) => {
      const history = collectCycleFixHistory(disk)
      if (history.length > 0) disk.fixHistory = history
      return true
    })
  }
  return getRunStatus(activeRun.clientRequestId) ?? activeRun
}

function findOverlappingPatchOrderGuidance(
  resolved: ResolvedPatchTarget,
  targetSlot: ReviewerSlotId,
  patchFiles: readonly string[],
  action: 'revert' | 'reapply'
): string | null {
  const { activeRun, targetRunId } = resolved
  const fileSet = new Set(patchFiles)
  const overlaps = (candidateFiles?: readonly string[]): boolean => {
    if (!Array.isArray(candidateFiles) || candidateFiles.length === 0) return false
    return candidateFiles.some(f => fileSet.has(f))
  }

  // Build ordered list of patched steps in the target round (and across cycle fixHistory if cross-round)
  type OrderedPatchItem = { runId: string; round: number; reportDir: string; slot: ReviewerSlotId; reverted: boolean; files: string[] }
  const ordered: OrderedPatchItem[] = []
  const seen = new Set<string>()
  const pushOrdered = (item: OrderedPatchItem) => {
    const key = `${item.runId}::r${item.round}::${item.slot}`
    if (seen.has(key)) return
    seen.add(key)
    ordered.push(item)
  }
  if (Array.isArray(activeRun.fixHistory) && activeRun.fixHistory.length > 0) {
    for (const h of activeRun.fixHistory) {
      if (!h.patchPath) continue
      pushOrdered({
        runId: h.runId,
        round: h.round,
        reportDir: path.resolve(h.reportDir),
        slot: slotKeyOf(h),
        reverted: Boolean(h.revertedAt),
        files: [...(h.patchFiles || []), ...(h.declaredFiles || [])]
      })
    }
  }
  if (Array.isArray(activeRun.fixHandoff?.queue)) {
    for (const s of activeRun.fixHandoff.queue) {
      if (!s.patchPath) continue
      pushOrdered({
        runId: activeRun.runId,
        round: activeRun.round,
        reportDir: path.resolve(path.dirname(s.patchPath)),
        slot: slotKeyOf(s),
        reverted: Boolean(s.revertedAt),
        files: [...(s.patchFiles || []), ...(s.changedFiles || [])]
      })
    }
  }

  const targetIdx = ordered.findIndex(
    item => item.runId === targetRunId && item.slot === targetSlot && item.reportDir === path.resolve(resolved.targetDir)
  )
  if (targetIdx < 0) return null

  if (action === 'revert') {
    const laterOverlapping = ordered
      .slice(targetIdx + 1)
      .filter(item => !item.reverted && (overlaps(item.files) || item.files.length === 0))
    if (laterOverlapping.length === 0) return null
    const lifoOrder = [...laterOverlapping].reverse().map(i => i.slot)
    return `Patch for ${targetSlot} overlaps with later applied patch(es). Revert in LIFO order: undo ${lifoOrder.join(' -> ')} first.`
  }

  const earlierOverlapping = ordered
    .slice(0, targetIdx)
    .filter(item => item.reverted && (overlaps(item.files) || item.files.length === 0))
  if (earlierOverlapping.length === 0) return null
  const fifoOrder = earlierOverlapping.map(i => i.slot)
  return `Patch for ${targetSlot} depends on earlier reverted patch(es). Reapply in original order: reapply ${fifoOrder.join(' -> ')} first.`
}

function readOnlyPatchRejectionReason(run: Run, action: 'revert' | 'reapply', hasTargetPatch = false): string | null {
  const isBotReadOnly = Boolean(run.isBotHomeOnly || run.fixPlan?.reason === 'bot-home-readonly')
  if (isBotReadOnly) {
    return `Patch ${action} is rejected for strictly read-only Bot chat reviews`
  }
  const isLegacyReadOnlyArch = run.fixPlan?.reason === 'architecture-mode'
  const isReadOnlyArch =
    !hasTargetPatch &&
    run.reviewMode === 'architecture' &&
    resolveEffectiveFixPlan(run).executor === 'none'
  if (isLegacyReadOnlyArch || isReadOnlyArch) {
    return `Patch ${action} is rejected for strictly read-only architecture reviews`
  }
  return null
}

export function revertFixerPatch(options: {
  clientRequestId: string
  agent: ReviewerSlotId
  slotId?: ReviewerSlotId
  targetRunId?: string
  targetReportDir?: string
  targetRound?: number
  fallbackRun?: Run | null
  uiLocale?: SupportedUiLocale
}): { reverted: boolean; run: Run; error?: string } {
  const resolved = resolvePatchTarget(options)
  const { activeRun, targetDir, step } = resolved
  const readOnlyErr = readOnlyPatchRejectionReason(activeRun, 'revert', Boolean(step?.patchPath))
  if (readOnlyErr) {
    return { reverted: false, run: activeRun, error: readOnlyErr }
  }
  if (!step || !step.patchPath) {
    return { reverted: false, run: activeRun, error: 'No saved patch snapshot found for this fixer' }
  }
  if (step.revertedAt) {
    return { reverted: true, run: activeRun }
  }
  const resolvedPatch = fs.realpathSync(step.patchPath)
  const rel = path.relative(targetDir, resolvedPatch)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.lstatSync(resolvedPatch).isFile()) {
    throw Error('Patch file path is invalid or outside the report directory')
  }

  const guard = validatePatchAgainstDeclaredFiles(
    activeRun.workspacePath,
    resolvedPatch,
    step.changedFiles,
    step.patchFiles,
    'revert'
  )
  if (!guard.ok) {
    return { reverted: false, run: activeRun, error: guard.error }
  }

  try {
    execFileSync('git', ['--no-optional-locks', '-C', activeRun.workspacePath, 'apply', '--reverse', '--check', resolvedPatch], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    execFileSync('git', ['--no-optional-locks', '-C', activeRun.workspacePath, 'apply', '--reverse', resolvedPatch], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
  } catch (err) {
    const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).trim().slice(0, 400)
    const lifoHint = findOverlappingPatchOrderGuidance(resolved, options.slotId ?? options.agent, guard.patchFiles, 'revert')
    const baseErr = msg || 'Patch could not be cleanly reversed (working tree may have newer overlapping edits)'
    return { reverted: false, run: activeRun, error: lifoHint ? `${lifoHint} (${baseErr})` : baseErr }
  }

  try {
    const updatedRun = persistPatchRevertedTimestamp(resolved, options.slotId ?? options.agent, Date.now(), options.uiLocale ?? 'en')
    return { reverted: true, run: updatedRun }
  } catch (persistErr) {
    const persistMsg = String((persistErr as Error)?.message || persistErr).trim().slice(0, 300)
    // L-6: Roll back the working-tree git apply if metadata persistence failed so disk & UI never drift apart.
    try {
      execFileSync('git', ['--no-optional-locks', '-C', activeRun.workspacePath, 'apply', resolvedPatch], {
        encoding: 'utf8',
        timeout: 10000,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      })
      return {
        reverted: false,
        run: activeRun,
        error: `Failed to persist revert metadata (${persistMsg}); working tree patch was automatically restored.`
      }
    } catch (rollbackErr) {
      const rollbackMsg = String((rollbackErr as { stderr?: string; message?: string })?.stderr || (rollbackErr as Error)?.message || rollbackErr).trim().slice(0, 300)
      return {
        reverted: false,
        run: activeRun,
        error: `Failed to persist revert metadata (${persistMsg}) and automatic rollback failed (${rollbackMsg}). The patch is already reversed in your working tree; re-apply manually with: git apply "${resolvedPatch}"`
      }
    }
  }
}

export function reapplyFixerPatch(options: {
  clientRequestId: string
  agent: ReviewerSlotId
  slotId?: ReviewerSlotId
  targetRunId?: string
  targetReportDir?: string
  targetRound?: number
  fallbackRun?: Run | null
  uiLocale?: SupportedUiLocale
}): { reapplied: boolean; run: Run; error?: string } {
  const resolved = resolvePatchTarget(options)
  const { activeRun, targetDir, step } = resolved
  const readOnlyErr = readOnlyPatchRejectionReason(activeRun, 'reapply', Boolean(step?.patchPath))
  if (readOnlyErr) {
    return { reapplied: false, run: activeRun, error: readOnlyErr }
  }
  if (!step || !step.patchPath) {
    return { reapplied: false, run: activeRun, error: 'No saved patch snapshot found for this fixer' }
  }
  if (!step.revertedAt) {
    return { reapplied: true, run: activeRun }
  }
  const resolvedPatch = fs.realpathSync(step.patchPath)
  const rel = path.relative(targetDir, resolvedPatch)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.lstatSync(resolvedPatch).isFile()) {
    throw Error('Patch file path is invalid or outside the report directory')
  }

  const guard = validatePatchAgainstDeclaredFiles(
    activeRun.workspacePath,
    resolvedPatch,
    step.changedFiles,
    step.patchFiles,
    'reapply'
  )
  if (!guard.ok) {
    return { reapplied: false, run: activeRun, error: guard.error }
  }

  try {
    execFileSync('git', ['--no-optional-locks', '-C', activeRun.workspacePath, 'apply', '--check', resolvedPatch], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    execFileSync('git', ['--no-optional-locks', '-C', activeRun.workspacePath, 'apply', resolvedPatch], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
  } catch (err) {
    const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err).trim().slice(0, 400)
    const fifoHint = findOverlappingPatchOrderGuidance(resolved, options.slotId ?? options.agent, guard.patchFiles, 'reapply')
    const baseErr = msg || 'Patch could not be cleanly reapplied (working tree may have conflicting edits)'
    return { reapplied: false, run: activeRun, error: fifoHint ? `${fifoHint} (${baseErr})` : baseErr }
  }

  try {
    const updatedRun = persistPatchRevertedTimestamp(resolved, options.slotId ?? options.agent, undefined, options.uiLocale ?? 'en')
    return { reapplied: true, run: updatedRun }
  } catch (persistErr) {
    const persistMsg = String((persistErr as Error)?.message || persistErr).trim().slice(0, 300)
    // L-6: Roll back the working-tree git apply if metadata persistence failed so disk & UI never drift apart.
    try {
      execFileSync('git', ['--no-optional-locks', '-C', activeRun.workspacePath, 'apply', '--reverse', resolvedPatch], {
        encoding: 'utf8',
        timeout: 10000,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      })
      return {
        reapplied: false,
        run: activeRun,
        error: `Failed to persist reapply metadata (${persistMsg}); working tree patch was automatically rolled back.`
      }
    } catch (rollbackErr) {
      const rollbackMsg = String((rollbackErr as { stderr?: string; message?: string })?.stderr || (rollbackErr as Error)?.message || rollbackErr).trim().slice(0, 300)
      return {
        reapplied: false,
        run: activeRun,
        error: `Failed to persist reapply metadata (${persistMsg}) and automatic rollback failed (${rollbackMsg}). The patch is already applied in your working tree; revert manually with: git apply --reverse "${resolvedPatch}"`
      }
    }
  }
}
