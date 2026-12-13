import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  ALL_ARCHITECTURE_LENS_IDS,
  ARCHITECTURE_LENS_CATALOG,
  MULTI_REVIEWER_ARCHITECTURE_LENSES,
  SINGLE_REVIEWER_ARCHITECTURE_LENS,
  assessReportFileReadiness,
  assignArchitectureLenses,
  isArchitectureLensId,
  normalizeArchitectureLensId,
  parseReviewArchitectureLensBlock,
  parseReviewReportSummary
} from './review-runner'

test('Batch 4.1: assignArchitectureLenses deterministically assigns balanced-synthesis for 1 reviewer, cycles 4 specialist lenses for 2+, and returns empty for code mode', () => {
  // Code mode never assigns architecture lenses
  assert.deepEqual(assignArchitectureLenses(['codex'], 'code'), {})
  assert.deepEqual(assignArchitectureLenses(['codex', 'antigravity'], 'code'), {})
  assert.deepEqual(assignArchitectureLenses(['codex', 'antigravity'], undefined), {})
  assert.deepEqual(assignArchitectureLenses([], 'architecture'), {})

  // Single reviewer -> balanced-synthesis
  assert.deepEqual(assignArchitectureLenses(['codex'], 'architecture'), {
    codex: SINGLE_REVIEWER_ARCHITECTURE_LENS
  })

  // Two reviewers -> failure-consistency + security-trust
  assert.deepEqual(assignArchitectureLenses(['codex', 'antigravity'], 'architecture'), {
    codex: 'failure-consistency',
    antigravity: 'security-trust'
  })

  // Three reviewers -> adds simplicity-alternatives
  assert.deepEqual(assignArchitectureLenses(['codex', 'antigravity', 'claude'], 'architecture'), {
    codex: 'failure-consistency',
    antigravity: 'security-trust',
    claude: 'simplicity-alternatives'
  })

  // Four+ reviewers (including extra slots) -> adds evolution-operability and cycles deterministically
  assert.deepEqual(
    assignArchitectureLenses(['codex', 'antigravity', 'claude', 'devin', 'antigravity__2', 'codex__2'], 'architecture'),
    {
      codex: 'failure-consistency',
      antigravity: 'security-trust',
      claude: 'simplicity-alternatives',
      devin: 'evolution-operability',
      antigravity__2: 'failure-consistency',
      codex__2: 'security-trust'
    }
  )

  // Catalog completeness and normalization helpers
  assert.equal(MULTI_REVIEWER_ARCHITECTURE_LENSES.length, 4)
  for (const id of ALL_ARCHITECTURE_LENS_IDS) {
    assert.equal(isArchitectureLensId(id), true)
    assert.ok(ARCHITECTURE_LENS_CATALOG[id].title.length > 0)
    assert.ok(ARCHITECTURE_LENS_CATALOG[id].checklist.length >= 3)
  }
  assert.equal(normalizeArchitectureLensId('  Security_Trust  '), 'security-trust')
  assert.equal(normalizeArchitectureLensId('unknown-lens'), undefined)
  assert.equal(isArchitectureLensId('unknown-lens'), false)
})

test('Batch 4.2: parseReviewArchitectureLensBlock parses valid blocks, handles missing/malformed JSON gracefully, and never invalidates findings.parsed', () => {
  // Valid full block
  const validMd = [
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS_WITH_NOTES","high":0,"medium":0,"low":1,"info":0} -->',
    '## Blocking Design Flaws & Risks',
    'None.',
    '```reviewdock-architecture-lens',
    JSON.stringify({
      lens: 'security-trust',
      coreVerdict: 'Sound design once IPC validation is enforced at the host boundary.',
      simplerAlternative: 'Reuse the existing signed RPC channel instead of adding a second local socket.',
      falsificationCondition: 'If third-party untrusted plugins are supported later, move to OS-level sandboxing.'
    }),
    '```'
  ].join('\n')
  const parsed = parseReviewArchitectureLensBlock(validMd)
  assert.deepEqual(parsed, {
    lens: 'security-trust',
    coreVerdict: 'Sound design once IPC validation is enforced at the host boundary.',
    simplerAlternative: 'Reuse the existing signed RPC channel instead of adding a second local socket.',
    falsificationCondition: 'If third-party untrusted plugins are supported later, move to OS-level sandboxing.'
  })
  assert.equal(parseReviewReportSummary(validMd).parsed, true)

  // Partial fields (only falsificationCondition)
  const partialMd = [
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->',
    '```reviewdock-architecture-lens',
    '{"reversalCondition":"If write volume exceeds 200 req/s, replace SQLite with Postgres."}',
    '```'
  ].join('\n')
  assert.deepEqual(parseReviewArchitectureLensBlock(partialMd), {
    falsificationCondition: 'If write volume exceeds 200 req/s, replace SQLite with Postgres.'
  })

  // Malformed JSON inside reviewdock-architecture-lens must return undefined and NEVER break findings.parsed
  const malformedMd = [
    '<!-- reviewdock-summary {"round":1,"verdict":"PASS","high":0,"medium":0,"low":0,"info":0} -->',
    '```reviewdock-architecture-lens',
    '{ broken json',
    '```'
  ].join('\n')
  assert.equal(parseReviewArchitectureLensBlock(malformedMd), undefined)
  const malformedFindings = parseReviewReportSummary(malformedMd)
  assert.equal(malformedFindings.parsed, true)
  assert.equal(malformedFindings.verdict, 'pass')

  // Legacy report without any lens block returns undefined and parses normally
  const legacyMd = '<!-- reviewdock-summary {"round":1,"verdict":"BLOCKED","high":1,"medium":0,"low":0,"info":0} -->\nLegacy architecture report.\n'
  assert.equal(parseReviewArchitectureLensBlock(legacyMd), undefined)
  const legacyFindings = parseReviewReportSummary(legacyMd)
  assert.equal(legacyFindings.parsed, true)
  assert.equal(legacyFindings.high, 1)

  // Placeholder values or empty object return undefined
  const emptyObjMd = '```reviewdock-architecture-lens\n{"lens":"unknown","coreVerdict":"<fill>","simplerAlternative":"   "}\n```'
  assert.equal(parseReviewArchitectureLensBlock(emptyObjMd), undefined)

  // assessReportFileReadiness attaches architectureLensReport without interfering with findings.parsed
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-arch-lens-'))
  const prevStability = process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS
  process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = '0'
  try {
    const validPath = path.join(tmpDir, 'codex-review.md')
    fs.writeFileSync(validPath, validMd)
    const validReadiness = assessReportFileReadiness(validPath, fs.lstatSync(validPath), { liveState: 'done' })
    assert.equal(validReadiness.ready, true)
    assert.equal(validReadiness.findings?.parsed, true)
    assert.equal(validReadiness.architectureLensReport?.lens, 'security-trust')
    assert.ok(validReadiness.architectureLensReport?.falsificationCondition?.includes('sandboxing'))

    const malformedPath = path.join(tmpDir, 'devin-review.md')
    fs.writeFileSync(malformedPath, malformedMd)
    const malformedReadiness = assessReportFileReadiness(malformedPath, fs.lstatSync(malformedPath), { liveState: 'done' })
    assert.equal(malformedReadiness.ready, true)
    assert.equal(malformedReadiness.findings?.parsed, true)
    assert.equal(malformedReadiness.architectureLensReport, undefined)
  } finally {
    if (prevStability === undefined) delete process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS
    else process.env.CR_MODEL_SWITCHER_REPORT_STABILITY_MS = prevStability
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
