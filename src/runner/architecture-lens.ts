import type { ArchitectureLensId, ReviewerSlotId, ReviewMode } from '../protocol'

export type ArchitectureLensSpec = {
  id: ArchitectureLensId
  title: string
  summary: string
  checklist: readonly string[]
}

export const SINGLE_REVIEWER_ARCHITECTURE_LENS: ArchitectureLensId = 'balanced-synthesis'

export const MULTI_REVIEWER_ARCHITECTURE_LENSES: readonly ArchitectureLensId[] = [
  'failure-consistency',
  'security-trust',
  'simplicity-alternatives',
  'evolution-operability'
] as const

export const ALL_ARCHITECTURE_LENS_IDS: readonly ArchitectureLensId[] = [
  ...MULTI_REVIEWER_ARCHITECTURE_LENSES,
  SINGLE_REVIEWER_ARCHITECTURE_LENS
] as const

const LENS_ID_SET = new Set<string>(ALL_ARCHITECTURE_LENS_IDS)

export function isArchitectureLensId(raw: unknown): raw is ArchitectureLensId {
  return typeof raw === 'string' && LENS_ID_SET.has(raw)
}

export function normalizeArchitectureLensId(raw: unknown): ArchitectureLensId | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.trim().toLowerCase().replace(/[\s_]+/g, '-')
  if (isArchitectureLensId(normalized)) return normalized
  return undefined
}

export const ARCHITECTURE_LENS_CATALOG: Record<ArchitectureLensId, ArchitectureLensSpec> = {
  'failure-consistency': {
    id: 'failure-consistency',
    title: 'Failure Modes, State & Consistency',
    summary: 'Deep-dive into partial failures, state invariants, concurrency races, recovery paths, blast radius, and rollback/migration safety.',
    checklist: [
      'Trace partial-failure and crash boundaries (mid-write failures, network partitions, downstream timeouts, torn state) and check whether state remains recoverable.',
      'Verify retries, idempotency keys, ordering guarantees, concurrency races, lock contention, and deadlock/livelock risks.',
      'Audit blast radius containment, backpressure/degradation behavior, and whether schema/data/protocol migrations have a concrete, tested rollback path.'
    ]
  },
  'security-trust': {
    id: 'security-trust',
    title: 'Security, Trust Boundaries & Data Integrity',
    summary: 'Deep-dive into authentication/authorization, untrusted inputs, privilege boundaries, secrets/PII exposure, and abuse/isolation controls.',
    checklist: [
      'Map every trust boundary and untrusted input (user data, external APIs, repo/filesystem metadata, IPC/RPC boundaries) and check validation and injection risks.',
      'Verify authentication, authorization, least-privilege defaults, tenant/workspace isolation, and fail-closed error handling.',
      'Audit secrets, credentials, tokens, PII/sensitive data flows across logs, persistence, caches, and cross-process/cross-agent artifacts.'
    ]
  },
  'simplicity-alternatives': {
    id: 'simplicity-alternatives',
    title: 'Simplicity, Cost & Simpler Alternatives',
    summary: 'Red-team / contrarian lens challenging over-engineering, hidden coupling, maintenance/operational cost, and whether a cheaper phased path exists.',
    checklist: [
      'Challenge speculative abstractions, premature generalization, unnecessary moving parts, and hidden cross-module coupling.',
      'Compare total implementation, cognitive, testing, and ongoing operational cost against concrete, smaller or phased alternatives.',
      'Identify which parts of the proposal can be deferred, simplified, or built on existing primitives without sacrificing core invariants.'
    ]
  },
  'evolution-operability': {
    id: 'evolution-operability',
    title: 'Evolvability, Contracts & Operability',
    summary: 'Deep-dive into API/schema compatibility, observability, test/verification boundaries, lock-in, and long-term migration cost.',
    checklist: [
      'Check public API, wire/storage schema, config, and CLI backward/forward compatibility and versioning discipline.',
      'Audit observability (actionable diagnostics, structured errors, metrics/audit trails) and clear test/verification boundaries.',
      'Evaluate vendor/storage/architecture lock-in, module ownership clarity, and how future teams can safely evolve or replace components.'
    ]
  },
  'balanced-synthesis': {
    id: 'balanced-synthesis',
    title: 'Balanced Architecture Synthesis',
    summary: 'Full-spectrum single-reviewer architecture audit covering the core decision baseline plus the highest-impact failure/consistency, security/trust, simplicity/alternatives, and evolvability/operability risks.',
    checklist: [
      'Audit failure modes, state consistency, concurrency races, blast radius, and rollback/migration safety.',
      'Check trust boundaries, auth/authz, untrusted inputs, data integrity, and secrets/PII handling.',
      'Challenge unnecessary complexity and propose concrete simpler or phased alternatives where warranted.',
      'Evaluate API/schema compatibility, observability, testability, and long-term maintenance/evolution cost.'
    ]
  }
}

/**
 * Deterministically assigns architecture review lenses for a full selected reviewer lineup.
 * - Code mode (or empty lineup): returns `{}` (no lenses assigned).
 * - Single reviewer in architecture mode: assigns `balanced-synthesis`.
 * - Multi-reviewer (2+) in architecture mode: assigns the 4 specialist lenses cyclically in slot order.
 *
 * Always invoke over the FULL selected target lineup (never a partial `rerunSlots` subset).
 */
export function assignArchitectureLenses(
  slots: readonly ReviewerSlotId[],
  reviewMode: ReviewMode | undefined
): Record<ReviewerSlotId, ArchitectureLensId> {
  if (reviewMode !== 'architecture' || !Array.isArray(slots) || slots.length === 0) {
    return {}
  }
  const result: Record<ReviewerSlotId, ArchitectureLensId> = {}
  if (slots.length === 1) {
    result[slots[0]] = SINGLE_REVIEWER_ARCHITECTURE_LENS
    return result
  }
  for (let i = 0; i < slots.length; i++) {
    result[slots[i]] = MULTI_REVIEWER_ARCHITECTURE_LENSES[i % MULTI_REVIEWER_ARCHITECTURE_LENSES.length]
  }
  return result
}
