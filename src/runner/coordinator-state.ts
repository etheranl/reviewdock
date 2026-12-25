import * as fs from 'node:fs'
import * as path from 'node:path'
import { isAgentId, isValidReviewerSlotId, parseReviewerSlotId } from '../config'
import type {
  CrCoordinatorDispatchEntry,
  CrCoordinatorState,
  FixDecisionStatus,
  ReviewerSlotId
} from '../protocol'
import { atomicWriteFile, isSameRealPath, resolveRegularFileInsideDir } from './paths'

export const COORDINATOR_STATE_FILENAME = 'coordinator-state.json'
const MAX_COORDINATOR_STATE_BYTES = 256 * 1024

const VALID_PHASES = new Set<CrCoordinatorState['phase']>([
  'dispatching',
  'collecting',
  'triaging',
  'lead-confirming',
  'plan-confirming',
  'fixing',
  'verifying',
  'cross-reviewing',
  'completed',
  'halted',
  'stopped',
  'skipped'
])

const VALID_CONVERGENCE_OUTCOMES = new Set<NonNullable<CrCoordinatorState['convergenceOutcome']>>([
  'converged',
  'maxRoundsReached',
  'deadlockHalted',
  'continue'
])

const VALID_DECISIONS = new Set<FixDecisionStatus>([
  'fixed',
  'skipped',
  'halted',
  'blocked'
])

const VALID_WORKER_MODES = new Set<NonNullable<CrCoordinatorDispatchEntry['workerMode']>>([
  'structured',
  'terminal'
])

const VALID_DISPATCH_STATUSES = new Set<NonNullable<CrCoordinatorDispatchEntry['status']>>([
  'dispatched',
  'completed',
  'failed'
])

function isSafeRunIdentifier(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 200) return false
  if (trimmed === '.' || trimmed === '..') return false
  if (/[/\\\x00-\x1f]/.test(trimmed)) return false
  return true
}

function validateSafeFixSummaryPath(raw: unknown, safeReportDir: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 1024 || /[\x00-\x1f]/.test(trimmed)) return null
  if (trimmed.split(/[\\/]+/).includes('..')) return null
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(safeReportDir, trimmed)
  const rel = path.relative(safeReportDir, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  // If the file already exists on disk, ensure it is not a symlink escaping reportDir.
  const st = fs.lstatSync(resolved, { throwIfNoEntry: false })
  if (st) {
    if (st.isSymbolicLink() || !st.isFile()) return null
    try {
      const real = fs.realpathSync(resolved)
      const realRel = path.relative(safeReportDir, real)
      if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return null
    } catch {
      return null
    }
  }
  return trimmed
}

function validateSafeNextRoundDir(raw: unknown, safeReportDir: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 1024 || /[\x00-\x1f]/.test(trimmed)) return null
  if (trimmed.split(/[\\/]+/).includes('..')) return null
  const bucketDir = path.dirname(safeReportDir)
  const currentBase = path.basename(safeReportDir)
  if (path.isAbsolute(trimmed)) {
    const resolved = path.resolve(trimmed)
    const base = path.basename(resolved)
    if (!isSameRealPath(path.dirname(resolved), bucketDir) || !base || base.startsWith('.') || base === currentBase) {
      return null
    }
    const st = fs.lstatSync(resolved, { throwIfNoEntry: false })
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) return null
      try {
        if (!isSameRealPath(fs.realpathSync(resolved), resolved)) return null
      } catch {
        return null
      }
    }
    return trimmed
  }
  if (/[/\\]/.test(trimmed) || trimmed === '.' || trimmed === '..' || trimmed.startsWith('.') || trimmed === currentBase) {
    return null
  }
  const resolved = path.join(bucketDir, trimmed)
  const st = fs.lstatSync(resolved, { throwIfNoEntry: false })
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) return null
    try {
      if (!isSameRealPath(fs.realpathSync(resolved), resolved)) return null
    } catch {
      return null
    }
  }
  return trimmed
}

function validateDispatchEntry(raw: unknown): CrCoordinatorDispatchEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (!isAgentId(obj.agent)) return null
  const entry: CrCoordinatorDispatchEntry = { agent: obj.agent }
  if (obj.slotId !== undefined) {
    if (typeof obj.slotId !== 'string') return null
    const parsedSlot = parseReviewerSlotId(obj.slotId)
    if (!parsedSlot || parsedSlot.baseAgent !== obj.agent) return null
    entry.slotId = parsedSlot.slotId
  }
  if (obj.dispatchId !== undefined) {
    if (typeof obj.dispatchId !== 'string' || !obj.dispatchId.trim() || /[\s\x00-\x1f]/.test(obj.dispatchId.trim())) {
      return null
    }
    entry.dispatchId = obj.dispatchId.trim().slice(0, 200)
  }
  if (obj.taskId !== undefined) {
    if (typeof obj.taskId !== 'string' || !obj.taskId.trim() || /[\s\x00-\x1f]/.test(obj.taskId.trim())) {
      return null
    }
    entry.taskId = obj.taskId.trim().slice(0, 200)
  }
  if (obj.handle !== undefined) {
    if (typeof obj.handle !== 'string' || !obj.handle.trim() || /[\x00-\x1f]/.test(obj.handle)) {
      return null
    }
    entry.handle = obj.handle.trim().slice(0, 300)
  }
  if (obj.workerMode !== undefined) {
    if (typeof obj.workerMode !== 'string' || !VALID_WORKER_MODES.has(obj.workerMode as NonNullable<CrCoordinatorDispatchEntry['workerMode']>)) {
      return null
    }
    entry.workerMode = obj.workerMode as NonNullable<CrCoordinatorDispatchEntry['workerMode']>
  }
  if (obj.orchestrationRunId !== undefined) {
    if (typeof obj.orchestrationRunId !== 'string' || !obj.orchestrationRunId.trim() || /[\s\x00-\x1f]/.test(obj.orchestrationRunId.trim())) {
      return null
    }
    entry.orchestrationRunId = obj.orchestrationRunId.trim().slice(0, 200)
  }
  if (obj.status !== undefined) {
    if (typeof obj.status !== 'string' || !VALID_DISPATCH_STATUSES.has(obj.status as NonNullable<CrCoordinatorDispatchEntry['status']>)) {
      return null
    }
    entry.status = obj.status as NonNullable<CrCoordinatorDispatchEntry['status']>
  }
  if (obj.error !== undefined) {
    if (typeof obj.error !== 'string') return null
    const trimmed = obj.error.trim()
    if (trimmed) entry.error = trimmed.slice(0, 600)
  }
  return entry
}

export function validateCoordinatorState(raw: unknown, safeReportDir: string): CrCoordinatorState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.schemaVersion !== 1) return null
  if (!isSafeRunIdentifier(obj.runId)) return null
  if (typeof obj.round !== 'number' || !Number.isSafeInteger(obj.round) || obj.round < 1) return null
  if (typeof obj.maxRounds !== 'number' || !Number.isSafeInteger(obj.maxRounds) || obj.maxRounds < 1 || obj.maxRounds > 100) return null
  if (typeof obj.projectDir !== 'string' || !obj.projectDir.trim() || /[\x00-\x1f]/.test(obj.projectDir)) return null
  if (typeof obj.phase !== 'string' || !VALID_PHASES.has(obj.phase as CrCoordinatorState['phase'])) return null
  if (typeof obj.updatedAt !== 'number' || !Number.isFinite(obj.updatedAt) || obj.updatedAt <= 0) return null

  if (!Array.isArray(obj.expectedReviewers) || obj.expectedReviewers.length === 0) return null
  const expectedReviewers: ReviewerSlotId[] = []
  for (const entry of obj.expectedReviewers) {
    if (!isValidReviewerSlotId(entry)) return null
    if (!expectedReviewers.includes(entry)) expectedReviewers.push(entry)
  }

  let expectedSlots: ReviewerSlotId[] | undefined
  if (obj.expectedSlots !== undefined) {
    if (!Array.isArray(obj.expectedSlots) || obj.expectedSlots.length === 0) return null
    const validatedSlots: ReviewerSlotId[] = []
    for (const entry of obj.expectedSlots) {
      if (!isValidReviewerSlotId(entry)) return null
      if (!validatedSlots.includes(entry)) validatedSlots.push(entry)
    }
    expectedSlots = validatedSlots
  }

  let previousRunId: string | undefined
  if (obj.previousRunId !== undefined) {
    if (!isSafeRunIdentifier(obj.previousRunId)) return null
    previousRunId = obj.previousRunId.trim()
  }

  let reviewMode: CrCoordinatorState['reviewMode'] | undefined
  if (obj.reviewMode !== undefined) {
    if (obj.reviewMode !== 'code' && obj.reviewMode !== 'architecture') return null
    reviewMode = obj.reviewMode
  }

  let convergenceOutcome: CrCoordinatorState['convergenceOutcome'] | undefined
  if (obj.convergenceOutcome !== undefined) {
    if (
      typeof obj.convergenceOutcome !== 'string' ||
      !VALID_CONVERGENCE_OUTCOMES.has(obj.convergenceOutcome as NonNullable<CrCoordinatorState['convergenceOutcome']>)
    ) {
      return null
    }
    convergenceOutcome = obj.convergenceOutcome as NonNullable<CrCoordinatorState['convergenceOutcome']>
  }

  let decision: FixDecisionStatus | undefined
  if (obj.decision !== undefined) {
    if (typeof obj.decision !== 'string' || !VALID_DECISIONS.has(obj.decision as FixDecisionStatus)) return null
    decision = obj.decision as FixDecisionStatus
  }

  let reason: string | undefined
  if (obj.reason !== undefined) {
    if (typeof obj.reason !== 'string') return null
    const trimmed = obj.reason.trim()
    if (trimmed) reason = trimmed.slice(0, 1000)
  }

  let dispatches: CrCoordinatorDispatchEntry[] | undefined
  if (obj.dispatches !== undefined) {
    if (!Array.isArray(obj.dispatches)) return null
    const validated: CrCoordinatorDispatchEntry[] = []
    for (const d of obj.dispatches) {
      const entry = validateDispatchEntry(d)
      if (!entry) return null
      validated.push(entry)
    }
    dispatches = validated
  }

  let crossReviewDispatches: CrCoordinatorDispatchEntry[] | undefined
  if (obj.crossReviewDispatches !== undefined) {
    if (!Array.isArray(obj.crossReviewDispatches)) return null
    const validated: CrCoordinatorDispatchEntry[] = []
    for (const d of obj.crossReviewDispatches) {
      const entry = validateDispatchEntry(d)
      if (!entry) return null
      validated.push(entry)
    }
    crossReviewDispatches = validated
  }

  let fixDispatches: CrCoordinatorDispatchEntry[] | undefined
  if (obj.fixDispatches !== undefined) {
    if (!Array.isArray(obj.fixDispatches)) return null
    const validated: CrCoordinatorDispatchEntry[] = []
    for (const d of obj.fixDispatches) {
      const entry = validateDispatchEntry(d)
      if (!entry) return null
      validated.push(entry)
    }
    fixDispatches = validated
  }

  let activeFixSlot: ReviewerSlotId | undefined
  if (obj.activeFixSlot !== undefined) {
    if (!isValidReviewerSlotId(obj.activeFixSlot)) return null
    activeFixSlot = obj.activeFixSlot
  }

  let fixQueue: ReviewerSlotId[] | undefined
  if (obj.fixQueue !== undefined) {
    if (!Array.isArray(obj.fixQueue)) return null
    const validatedQueue: ReviewerSlotId[] = []
    for (const entry of obj.fixQueue) {
      if (!isValidReviewerSlotId(entry)) return null
      if (!validatedQueue.includes(entry)) validatedQueue.push(entry)
    }
    fixQueue = validatedQueue
  }

  let fixSummaryPath: string | undefined
  if (obj.fixSummaryPath !== undefined) {
    const validated = validateSafeFixSummaryPath(obj.fixSummaryPath, safeReportDir)
    if (!validated) return null
    fixSummaryPath = validated
  }

  let ownerNotesPath: string | undefined
  if (obj.ownerNotesPath !== undefined) {
    const validated = validateSafeFixSummaryPath(obj.ownerNotesPath, safeReportDir)
    if (!validated) return null
    ownerNotesPath = validated
  }

  let leadReviewer: ReviewerSlotId | undefined
  if (obj.leadReviewer !== undefined) {
    if (!isValidReviewerSlotId(obj.leadReviewer)) return null
    leadReviewer = obj.leadReviewer
  }

  let leadConfirmationPath: string | undefined
  if (obj.leadConfirmationPath !== undefined) {
    const validated = validateSafeFixSummaryPath(obj.leadConfirmationPath, safeReportDir)
    if (!validated) return null
    leadConfirmationPath = validated
  }

  let leadDispatch: CrCoordinatorDispatchEntry | undefined
  if (obj.leadDispatch !== undefined) {
    const validated = validateDispatchEntry(obj.leadDispatch)
    if (!validated) return null
    leadDispatch = validated
  }

  let fixPlanPath: string | undefined
  if (obj.fixPlanPath !== undefined) {
    const validated = validateSafeFixSummaryPath(obj.fixPlanPath, safeReportDir)
    if (!validated) return null
    fixPlanPath = validated
  }

  let fixPlanAttempt: number | undefined
  if (obj.fixPlanAttempt !== undefined) {
    if (typeof obj.fixPlanAttempt !== 'number' || !Number.isSafeInteger(obj.fixPlanAttempt) || obj.fixPlanAttempt < 1 || obj.fixPlanAttempt > 10) {
      return null
    }
    fixPlanAttempt = obj.fixPlanAttempt
  }

  let fixPlanDispatches: CrCoordinatorDispatchEntry[] | undefined
  if (obj.fixPlanDispatches !== undefined) {
    if (!Array.isArray(obj.fixPlanDispatches)) return null
    const validated: CrCoordinatorDispatchEntry[] = []
    for (const d of obj.fixPlanDispatches) {
      const entry = validateDispatchEntry(d)
      if (!entry) return null
      validated.push(entry)
    }
    fixPlanDispatches = validated
  }

  let nextRoundDir: string | undefined
  if (obj.nextRoundDir !== undefined) {
    const validated = validateSafeNextRoundDir(obj.nextRoundDir, safeReportDir)
    if (!validated) return null
    nextRoundDir = validated
  }

  return {
    schemaVersion: 1,
    runId: obj.runId.trim(),
    round: obj.round,
    maxRounds: obj.maxRounds,
    projectDir: obj.projectDir.trim(),
    ...(previousRunId ? { previousRunId } : {}),
    ...(reviewMode ? { reviewMode } : {}),
    phase: obj.phase as CrCoordinatorState['phase'],
    ...(convergenceOutcome ? { convergenceOutcome } : {}),
    ...(decision ? { decision } : {}),
    ...(reason ? { reason } : {}),
    expectedReviewers,
    ...(expectedSlots ? { expectedSlots } : {}),
    ...(leadReviewer ? { leadReviewer } : {}),
    ...(leadConfirmationPath ? { leadConfirmationPath } : {}),
    ...(leadDispatch ? { leadDispatch } : {}),
    ...(fixPlanPath ? { fixPlanPath } : {}),
    ...(fixPlanAttempt !== undefined ? { fixPlanAttempt } : {}),
    ...(fixPlanDispatches !== undefined ? { fixPlanDispatches } : {}),
    ...(dispatches !== undefined ? { dispatches } : {}),
    ...(crossReviewDispatches !== undefined ? { crossReviewDispatches } : {}),
    ...(fixDispatches !== undefined ? { fixDispatches } : {}),
    ...(activeFixSlot ? { activeFixSlot } : {}),
    ...(fixQueue !== undefined ? { fixQueue } : {}),
    ...(fixSummaryPath ? { fixSummaryPath } : {}),
    ...(ownerNotesPath ? { ownerNotesPath } : {}),
    ...(nextRoundDir ? { nextRoundDir } : {}),
    updatedAt: obj.updatedAt
  }
}

export function resolveCoordinatorFixSummaryPath(reportDir: string, fixSummaryPath: string | undefined): string | null {
  if (!fixSummaryPath) return null
  try {
    const safeDir = fs.realpathSync(reportDir)
    const validated = validateSafeFixSummaryPath(fixSummaryPath, safeDir)
    if (!validated) return null
    return path.isAbsolute(validated) ? path.resolve(validated) : path.resolve(safeDir, validated)
  } catch {
    return null
  }
}

export function resolveCoordinatorLeadConfirmationPath(reportDir: string, leadConfirmationPath: string | undefined): string | null {
  if (!leadConfirmationPath) return null
  try {
    const safeDir = fs.realpathSync(reportDir)
    const validated = validateSafeFixSummaryPath(leadConfirmationPath, safeDir)
    if (!validated) return null
    return path.isAbsolute(validated) ? path.resolve(validated) : path.resolve(safeDir, validated)
  } catch {
    return null
  }
}

export function resolveCoordinatorFixPlanPath(reportDir: string, fixPlanPath: string | undefined): string | null {
  if (!fixPlanPath) return null
  try {
    const safeDir = fs.realpathSync(reportDir)
    const validated = validateSafeFixSummaryPath(fixPlanPath, safeDir)
    if (!validated) return null
    return path.isAbsolute(validated) ? path.resolve(validated) : path.resolve(safeDir, validated)
  } catch {
    return null
  }
}

export function resolveCoordinatorNextRoundDir(reportDir: string, nextRoundDir: string | undefined): { dir: string; runId: string } | null {
  if (!nextRoundDir) return null
  try {
    const safeDir = fs.realpathSync(reportDir)
    const validated = validateSafeNextRoundDir(nextRoundDir, safeDir)
    if (!validated) return null
    const bucketDir = path.dirname(safeDir)
    const full = path.isAbsolute(validated) ? path.resolve(validated) : path.join(bucketDir, validated)
    const st = fs.lstatSync(full, { throwIfNoEntry: false })
    if (!st?.isDirectory() || !isSameRealPath(fs.realpathSync(full), full)) return null
    return { dir: full, runId: path.basename(full) }
  } catch {
    return null
  }
}

export function readCoordinatorState(reportDir: string): CrCoordinatorState | null {
  if (!reportDir || typeof reportDir !== 'string') return null
  try {
    const dirStat = fs.lstatSync(reportDir, { throwIfNoEntry: false })
    if (!dirStat?.isDirectory()) return null
    const safeDir = fs.realpathSync(reportDir)
    if (!isSameRealPath(safeDir, path.resolve(reportDir))) return null
    const fileInfo = resolveRegularFileInsideDir(safeDir, path.join(safeDir, COORDINATOR_STATE_FILENAME))
    if (!fileInfo || fileInfo.size === 0 || fileInfo.size > MAX_COORDINATOR_STATE_BYTES) return null
    const parsed = JSON.parse(fs.readFileSync(fileInfo.path, 'utf8')) as unknown
    return validateCoordinatorState(parsed, safeDir)
  } catch {
    return null
  }
}

export function writeCoordinatorState(reportDir: string, state: CrCoordinatorState): CrCoordinatorState {
  if (!reportDir || typeof reportDir !== 'string') {
    throw Error('Invalid report directory for coordinator-state.json')
  }
  const dirStat = fs.lstatSync(reportDir, { throwIfNoEntry: false })
  if (!dirStat?.isDirectory()) {
    throw Error('Report directory does not exist or is not a regular directory')
  }
  const safeDir = fs.realpathSync(reportDir)
  if (!isSameRealPath(safeDir, path.resolve(reportDir))) {
    throw Error('Report directory contains a symlink')
  }
  const validated = validateCoordinatorState(state, safeDir)
  if (!validated) {
    throw Error('Invalid coordinator-state.json payload')
  }
  atomicWriteFile(path.join(safeDir, COORDINATOR_STATE_FILENAME), JSON.stringify(validated, null, 2) + '\n')
  return validated
}
