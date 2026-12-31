# Changelog

All notable changes to **ReviewDock** are documented in this file.

## [2.3.1] - 2026-12-31

### Fixed
- **Paired Remote Launch & Scope Preview**:
  - Returned matching `scopeToken` via the shared `buildRemoteScopeToken` helper and set non-conversation `effectiveMode` to `'remote'` in paired-remote `cr.getScopePreview`, unblocking the **Start Review** button and eliminating false clean-tree warnings.
  - Respected `botOwned: true` on remote Bot Home workspaces to keep them strictly read-only.
- **Paired Remote Federation CLI Reconciliation**:
  - Parsed JSON-stringified `payload` fields (`outcome`, `dispatchId`, `taskId`) and selected the newest message by highest `sequence` from `orca orchestration inbox --full --json`.
  - Passed `--full` to `orca orchestration worker-show` to read live `dispatch.progressNote` (`REVIEWDOCK_PROGRESS:...`) progress updates, guided remote coordinator specs to preserve preamble `--from` / `--task-id` / `--dispatch-id` delivery flags, fixed `summarizeLedgerForRemoteContinuation` field mapping, propagated `uiLocale` into remote bundle summaries, and aligned **Retry** / **Continue** remote-offline and unavailable-reviewer guards.
- **Large-Run Panel Push Transport Guard**:
  - Added non-mutating `projectRunForPanelTransport` IPC projection (stripping unused `findingsLedger.entries[].history` and capping oversized payload strings/entries strictly in-flight without modifying disk files) to prevent `orca.panels.post("cr.runChanged")` drops over the 256 KiB host limit.

### Changed
- **Release Metadata & 11-Locale Documentation Parity**:
  - Bumped `orca-plugin.json` to `v2.3.1` (retaining the exact **5 minimal capabilities**, **3 commands**, `"whenHidden": "keep"`, and `"engines": { "orca": ">=1.4.291" }` — zero re-consent required) and updated version-pinned `/cr` skill URLs and changelog links across `README.md` and all 10 localized `docs/README.*.md` guides to `v2.3.1`.

## [2.3.0] - 2026-12-29

### Added
- **Design / Plan Lead Reviewer & Dual-Branch Convergence**:
  - Added a top-level **Final verdict** (`Lead` vs `Peer cross-review`) selector in Idle and Continuable states whenever 2+ reviewers are selected, synchronized with the per-card Lead toggle with zero new permissions.
  - **With Lead**: Skips peer cross-review and always runs Lead curation and a single consolidated Design / Plan synthesis (including read-only, 0-blocking, and Round 2+ continuations), rendering `architectureRecommendation` cleanly in `review-summary.md` and exposing a dedicated `★ Lead synthesis` Report Reader tab with clickable markdown links.
  - **Without Lead (2+ reviewers)**: Added backward-compatible conservative `issueResolutions` convergence into `findings-ledger.json` (withdrawing only when all proposers provide concrete evidence, persisting unanimous confirmations and downgrades, keeping disagreements `disputed` fail-closed, and never overwriting user decisions), full cross-review highlights in `review-summary.md`, Round 2+ auto and manual cross-review parity, fixed legacy `reviewMode === 'architecture'` UI gates, and distinct `Cross · <slot>` Report Reader tabs.
- **Orca Paired Remote Device Support (Remote-First Federation)**:
  - Accurately detects paired remote workspaces (`runtime:<envId>`) and target OS (`win32`/`darwin`/`linux`), isolates cross-host workspace profile namespaces (`runtime:` keys preserved from local pruning), and discovers real remote installed agents and model catalogs (`orca agent installed/models --environment`).
  - Dispatches remote federated reviews via `orca orchestration worker-start --on <server> --spec-file` with target-OS PowerShell/POSIX specs, streams `REVIEWDOCK_PROGRESS` live updates, mirrors `worker_done --body-file` `reviewdock-remote-bundle` reports locally for the sidebar and Report Reader, supports federated Stop cascade, remote continuations, and `editor.open` relative path jump, plus clear 11-locale remote host badges, unavailable-agent gating, and offline host messaging.

### Fixed
- **Test Harness Hardening**:
  - Added `--use-mock-keychain` and `--password-store=basic` for headless Chromium tests under Orca's isolated test `HOME`.

### Changed
- **Release Metadata & 11-Locale Documentation Parity**:
  - Bumped `orca-plugin.json` to `v2.3.0` (retaining the exact **5 minimal capabilities**, **3 commands**, `"whenHidden": "keep"`, and `"engines": { "orca": ">=1.4.291" }` — zero re-consent required) and updated version-pinned `/cr` skill URLs and changelog links across `README.md` and all 10 localized `docs/README.*.md` guides to `v2.3.0`.

## [2.2.0] - 2026-12-28

### Added
- **Pre-Implementation Design / Plan Review (Hybrid Input, Codebase Grounding & Design-Only Guardrails)**:
  - Upgraded the `conversation` scope to **Design / Plan (pre-impl)** with an on-demand 1-row design doc picker inside the Scope group (`0–3` optional in-repo or validated external design docs, 1-click `.md` suggestions, fail-closed sensitive-path/binary/size denylist, atomic snapshots into `design-inputs/`, and ephemeral per-task state cleared on `+ New review`).
  - Added hybrid Step 0 input synthesis that distills only the active chat delta when design docs are attached (with latest chat decisions taking precedence) and launches cleanly without a focused chat when design docs are provided.
  - Added a dedicated 6-dimension pre-implementation design rubric with mandatory read-only codebase grounding — verifying design assumptions against real repository files, interfaces, and invariants while forbidding "not yet implemented" findings.
  - Enforced **Design-Only Revision Guardrails (`Auto-revise plan · No code edits`)**: in-repo selected design docs can be revised in place with undoable patches and mechanical git-diff whitelist warnings (`nonDesignFilesModified`); chat-only, external-doc, and non-git runs write exclusively to `revised-proposal.md` with versioned `proposal-v0`/`v1` snapshots and unified diffs viewable in the Report Reader; skips `plan-confirming` meta-plan overhead; continuations carry `designDocs` and prefer `revised-proposal.md`; Bot Home remains strictly read-only.

### Fixed
- **Antigravity Extended Effort (`xhigh`+) Launch Compatibility**:
  - Added `resolveOrchestrationModelEffortArgs` across all 14 `spec.ts` `worker-start` emitters (POSIX & Windows PowerShell) and 4 `dispatch.ts` agent-launch paths (including extra slots such as `antigravity__2`), passing native leveled Antigravity model IDs (e.g., `--model gemini-4-neon-xhigh`) without `--effort` when effort is `xhigh`/`max`/`minimal`/`none` so Orca orchestration launch checks succeed cleanly while preserving `~/.orca/cr-models.json` and UI display.

### Changed
- **Release Metadata & 11-Locale Documentation Parity**:
  - Bumped `orca-plugin.json` to `v2.2.0` (retaining the exact **5 minimal capabilities**, **3 commands**, `"whenHidden": "keep"`, and `"engines": { "orca": ">=1.4.291" }` — zero re-consent required) and updated version-pinned `/cr` skill URLs across `README.md` and all 10 localized `docs/README.*.md` guides to `v2.2.0`.

## [2.1.2] - 2026-12-26

### Fixed
- **Live Findings for Round 2+ Unclosed Verifications**:
  - Surfaced `not_fixed`, `regressed`, and `upheld` items from `reviewdock-verification` into mid-run Live Findings via pure read-only prior-ledger enrichment by `issueId` and multi-slot `issueId` clustering without writing `findings-ledger.json` prematurely.
  - Aligned in-place round filtering, live finding counter, `issueId` chip rendering, and watcher/panel push signatures so mid-run items hand off seamlessly to the settled ledger on completion with zero duplication and no replayed animation.
- **Round 2+ Convergence-Lock Coverage Fix**:
  - Honored explicit `convergenceLocked` across all review modes in backend gate evaluation, spec generation, external run synchronization, and panel rendering so Round 2+ regression verification runs no longer trigger false `Missing coverage` badges or incomplete whole-repo coverage banners while keeping Round 1 full-repo coverage checks intact.

## [2.1.1] - 2026-12-26

### Changed
- **Storefront Copy & Captions Refresh**:
  - Updated `orca-plugin.json` description and cover/screenshot captions to crisp, plain-English user-benefit copy highlighting parallel multi-agent code & plan review, pre-fix plan confirmation, reversible per-round patches, and 100% local execution (keeping the exact **5 minimal capabilities**, **3 commands**, `"whenHidden": "keep"`, and `"engines": { "orca": ">=1.4.291" }` — zero re-consent required).
- **Refreshed `v2.1.1` `1600×1000` Storefront Showcase Assets**:
  - Re-rendered `assets/cover.png`, `assets/screenshot-dark.png`, `assets/screenshot-lead-flow.png`, `assets/screenshot-architecture.png`, and `assets/screenshot-light.png` directly from the real `v2.1.1` sidebar panel in headless Chromium across Dark and Light macOS themes — showcasing clean Round 2 continuations (no stale prior-round fix rows), per-round historical Round 1 patch `Undo`, approved pre-fix plan confirmation alongside live progressive findings and the 48px Stop bar, and the built-in Markdown report reader.
- **11-Locale Documentation & Pinned `/cr` Skill Parity**:
  - Updated `README.md` and all 10 localized `docs/README.*.md` guides with aligned showcase captions and `v2.1.1`-pinned `/cr` skill installation URLs.

## [2.1.0] - 2026-12-25

### Added
- **Pre-Fix Plan Negotiation & Fail-Closed Confirmation (`plan-confirming`)**:
  - Whenever the effective fixer is a non-reviewer session (**Auto-fix: This session** / `origin`) and actionable **High / Medium** blocking findings remain, the fixer must now first author `<reportDir>/fix-plan.md` (`reviewdock-fix-plan`) and obtain structured, read-only approval (`reviewdock-fix-plan-approval`) from the **★ Lead Reviewer** (when designated) or the blocking-finding proposers before editing any code.
  - Enforces bounded negotiation (maximum 2 attempts with replay protection and item-level override validation via `prepare-triage.mjs --check-fix-plan`), reuses live confirmer sessions in-round (holding required confirmers open while releasing non-confirmers promptly), routes continuation confirmers through Step 1.75 Devin/Codex launch hooks with isolated cursor namespaces, and fails closed with zero code edits (`fixPlanRejected` / `fixPlanUnparsed`) if rejected or unparseable.
  - Surfaces a compact 11-locale **Confirming fix plan** running status, clickable **View plan** Markdown reader, and clear fail-closed notices across the sidebar panel and historical round snapshots.

### Fixed
- **Accurate Active Blocker Counting & Convergence**:
  - Excluded verified-fixed (`passed`), dismissed, accepted-risk, Lead-rejected, withdrawn, and merged-away historical ledger entries from active `high` / `medium` / `blocking` gate counts, convergence oscillation checks, and per-round history snapshots so settled or pruned findings never block convergence or inflate badge counts.
- **Live Mid-Run Findings Push & Entrance Animations**:
  - Tracked per-workspace watcher broadcast signatures in `src/worker.ts` so `ensureRunWatcher` pushes `cr.runChanged` immediately when Reviewer 1 finishes mid-run without spamming unchanged ticks.
  - Prevented `restoreWorkspace()` from wiping `.is-new` / `.is-updated` classes before first paint, short-circuited no-op revision and heartbeat polls in `receiveRun()` so in-flight 1.4s live-finding animations and Stop button focus are never aborted mid-flight, and calibrated subtle entrance slide and primary-tinted highlight motion on Apple macOS transparent rows across Dark and Light themes (respecting `prefers-reduced-motion`).
- **Running-Card Clarity, Historical-Round Patch Undo & Legacy Unified-Mode Bugs**:
  - Moved prior-round `fixHistory` Undo / Reapply cleanly out of active Round cards into the `◀ Round k ▶` historical pager with `targetRound` resolution, cross-round LIFO guard, snapshot cache invalidation, and an active-fix concurrency lock.
  - Kept queued continuation re-reviewers quietly rendered as **Waiting for re-review** (`stage: "queued"`, zero fake timers or pulsing dots) beneath the active fix row during `plan-confirming` / `fixing`, consolidated run header badges (dedicated **Origin fixing** status label, removed stale `Architecture` and false `Cross-review` pills, full `origin` re-reviewers subtitle), and resolved 6 legacy `reviewMode` / `findingsLedger.entries` edge bugs across `spec.ts`, `finalize.ts`, `gate.ts`, `config.ts`, and `panel/index.html`.

### Changed
- **Panel Dead-Code Cleanup**:
  - Pruned ~2,830 net lines of dead CSS (152 blocks across 93 zero-reference classes), 119 unused 11-locale i18n keys (backed by an automated `T(...)` literal completeness invariant), and unreachable legacy click handlers in `panel/index.html` while preserving 100% backward compatibility for existing user configurations and historical report archives.
- **Release Metadata & 11-Locale Documentation Parity**:
  - Bumped `orca-plugin.json` to `v2.1.0` (retaining the exact **5 minimal capabilities**, **3 commands**, `"whenHidden": "keep"`, and `"engines": { "orca": ">=1.4.291" }` — zero re-consent required) and updated pinned `/cr` skill install URLs across `README.md` and all 10 localized `docs/README.*.md` guides to `v2.1.0`.

## [2.0.0] - 2026-12-25

### Added
- **Unified Code & Architecture Review Stream with 6-Tier Scope & Zero-Toggle Automatic Convergence**:
  - Merged the separate Code and Architecture mode toggle into a single unified review rubric that inspects both concrete implementation correctness and architectural/design quality on every run, preserving full backward compatibility for existing `~/.orca/cr-models.json` profiles and legacy `reviewMode: "architecture"` reports.
  - Added the 6th scope option **`Conversation / Proposal`** (`conversation`) alongside `Auto`, `Uncommitted`, `Last commit`, `Branch`, and `Full repo`; on clean Git repositories or non-Git folders, `Auto` now smoothly falls back to `Conversation / Proposal` (`proposal-brief.md` extraction) instead of dead-ending on an empty diff.
  - Enabled deterministic zero-toggle convergence for `>= 2` reviewers across all scopes and rounds: designating a **★ Lead Reviewer** runs Lead curation directly (skipping peer cross-review); leaving Lead unset automatically runs **intra-round peer cross-review** (`r.2`, `<slotId>-cross-review.md`) to surface consensus and filter false positives.
- **Multi-Round Left / Right History Pager (`cr.getRoundSnapshot`) & Unified Round Lineage**:
  - Added unified round lineage tracking, frozen per-round snapshots, and an inline `◀ R1 / R2 ▶` pager in the sidebar header so you can inspect historical rounds read-only (including per-round verdicts, Lead curation, post-review/pre-rereview fix process excerpts, `Fix summary` & `Patch` viewers, and outgoing owner notes) even while a newer round is actively running, then jump back with **Back to latest**.
- **Live Progressive Findings Preview While Running**:
  - Streams newly arrived findings into the active running panel as soon as the first reviewer finishes (defaulting to the top 3 with an expandable `+N` toggle, clickable `file:line` jumps, consensus source badges, and restrained one-shot entrance motion) while keeping triage write buttons locked until the round settles.
- **Editable Continuation & Primary-CTA Multi-Round Controls**:
  - Unlocked live editing of **Auto-fix** (`Off` / `This session` / `Reviewers`), reviewer roster, models, and `★ Lead` directly inside the top of the Continuable view before clicking **Fix & re-review** or **Re-review** — applying changes cleanly to the next round without losing prior `findings-ledger.json` history or patch undo chains.
  - Unlocked strictly read-only **Re-review** (`cr.continueNextRound`) on settled/halted writable runs alongside **Fix & re-review** (`cr.continueFixAndReReview`), with optional transient round notes persisted safely to `round-<r+1>/owner-notes.md` (`0o600`).
- **Automatic Channel-Latest Model Defaults (`followLatest`)**:
  - Added a `Latest` channel option and `followLatest` tracking with concrete model mirrors and Devin vendor-latest ranking so fresh setups automatically stay aligned with the newest locally discovered models across Orca and Devin catalogs.

### Changed
- **Apple macOS Sequoia HIG Sidebar Redesign**:
  - Rebuilt the sidebar chrome around native Orca tokens (`--orca-background`, `--orca-card`, `--orca-border`, `--orca-primary`, `--orca-radius`, `--orca-font-sans/mono`), removing duplicate mini-app headers and developer footers, elevating **Scope** and **Auto-fix** to the top of both Idle and Continuable views, adopting compact inset grouped expandable reviewer cards, and replacing greyed-out running walls with a clean read-only context strip.
  - Redesigned `#cr-sticky-footer` into a crisp native macOS desktop inspector action bar adapting cleanly to Idle (`Start Review`), Running (48px single-row status + compact `Stop` button), Historical (`Viewing Round N` + `Back to latest`), and Continuable (`+ New review` / `Re-review` / `Fix & re-review`) across all 11 Orca UI languages at 100% and 125% zoom.
  - Simplified the running view by removing the redundant Session Peek drawer and Open session button while keeping live progressive findings and one-click report opening front and center.
- **Storefront Assets, Metadata & 11-Locale Documentation Refresh**:
  - Upgraded `orca-plugin.json` to `v2.0.0` (retaining the exact **5 minimal capabilities**, **3 commands**, `"whenHidden": "keep"`, and `"engines": { "orca": ">=1.4.291" }` — zero re-consent required), re-rendered `assets/cover.png` and all 4 real-Chromium `1600×1000` storefront screenshots directly from the `v2.0.0` sidebar, refreshed `README.md` and all 10 localized `docs/README.*.md` guides with `v2.0.0`-pinned `/cr` skill URLs, and aligned pure-English `skills/cr/SKILL.md`.

### Fixed
- **Continuation Watchdog, Revision Stability & Lead Count Parity**:
  - Anchored continuation watchdog lifetime, hooks, and elapsed timers to `activeRoundStartedAt` instead of initial Round 1 `startedAt`.
  - Eliminated false run revision conflicts and redundant `findings-ledger.json` rewrite churn during reconciliation.
  - Aligned Lead confirmation merged and pruned summary counts with the canonical ledger, fixed upward footer pick hints and duplicate outer continuation accordions across all 11 locales, and restored persistent Reset / clean Round 1 **New review** semantics.

## [1.7.0] - 2026-12-21

### Added
- **Lead Reviewer Full 5-Duty Curation Gate & Live Compact Role Pipeline**:
  - Added an optional single **★ Lead Reviewer** toggle on every selected reviewer card (including same-tool extra slots like `codex__2`, persisted per worktree with 3-tier inheritance, auto-cleared on deselect/remove, and skipped automatically for single-reviewer runs), paired with an ultra-compact `<= 88px` live role-pipeline diagram (`Reviewers → [★ Lead →] Fix / Pause`) in the sidebar panel.
  - Lead participates in Round 1 independent review (strict O8 isolation) and peer cross-review, then runs a strictly read-only curation & confirmation pass (reusing its live session with automatic model/hook-preserving fallback) executing 5 duties: (1) **re-merge** duplicates/symptoms into canonical root causes (`merged`/`mergedInto` with source absorption and fail-closed cycle/target validation), (2) **re-rank** execution priority (`#1`, `#2`, … via `rank`/`priorityOrder` across ledger, summaries, panel, and fix queues), (3) **audit & verify** against real source code plus Round 2+ `git diff` / `fix-*.patch` edits to catch unreasonable or regression-inducing fixes, (4) **re-rate** severity (upgrades into and downgrades out of auto-fix, preserving `originalSeverity`), and (5) **prune** false positives and unreasonable, over-engineered, or out-of-scope suggestions (`rejectionCategory`), failing closed as `INCOMPLETE` (`leadConfirmationUnparsed`) if missing or invalid.
  - In Architecture mode, Lead produces a consolidated, priority-ranked **Lead-Confirmed Final Architecture Optimization Recommendation** with an explicit **Pruned / Rejected Proposals** section.
- **Unified Single-Round Architecture Loop, Writable Architecture Auto-Fix & Dual-Mode Read-Only Owner-Note Continuation**:
  - Redesigned Architecture mode (`reviewMode === 'architecture'`) so **1 Round (`Round r`) = Parallel Independent Review (`r.1`) → Parallel Intra-Round Peer Cross-Review (`r.2`, `<slotId>-cross-review.md` with strict O8 isolation and live session reuse, never consuming Round 2) → Lead Curation & Decision (`r.3`)**, skipping `r.2`/`r.3` cleanly for single-reviewer runs while preserving 100% read compatibility for legacy v1.6.2 multi-round architecture artifacts.
  - Unlocked `autoFixAndReReview` and `fixWithReviewer` toggles in Architecture mode with target-aware modification: edits code/docs with undoable `fix-*.patch` snapshots in code repositories, or revises `proposal-brief.md` / `round-<r>/revised-proposal.md` for conversation design proposals, advancing to Round `r+1` (full `independent + cross-review + Lead`) up to `maxRounds`. `bot-home-readonly` strictly remains 1-round read-only protecting `SOUL.md`, `MEMORY.md`, and `bot.json`.
  - Added dual-mode read-only pause & manual continuation (`cr.continueNextRound`) across **both Code and Architecture modes** when `autoFix = false`: after Round `r` settles read-only, ReviewDock pauses and renders a compact optional owner supplementary note textarea + **Continue to Round `r+1`** button. Continuing leaves `~/.orca/cr-models.json` untouched, persists optional notes (`<= 16 KiB`) atomically to `round-<r+1>/owner-notes.md` (`0o600`, strictly referenced by path and never interpolated into shell commands), re-snapshots workspace state (capturing manual edits made while paused), preserves `findings-ledger.json` (`RD-NNN` IDs & `actor === 'user'` decisions), records non-leaking continuation audit metadata in `review-summary.md` & `HISTORY.md`, and supports repeated manual rounds (`R1 → R2 → R3 → …`) with full POSIX and Windows PowerShell parity.
- **Manual `+1` Round Fix & Re-Review Continuation (`cr.continueFixAndReReview`)**:
  - Preserved strict automatic hard-stop at `maxRounds` while adding an inline **Fix & re-review +1 round** action for settled or convergence-halted writable runs (both Code and Architecture modes; never in `bot-home-readonly` or read-only runs) when actionable **High / Medium** blockers remain (honoring user triage and Lead curation).
  - Extends only that run's `maxRounds` in `run-meta.json` by `+1` without modifying `~/.orca/cr-models.json`, continues in-place inside `round-<N+1>/` preserving `findings-ledger.json` (`RD-NNN` IDs, user decisions, Lead curation) and prior `fix-*.patch` LIFO undo chains, and hard-stops again after 1 scoped cycle.
- **Opt-In Codex `Fast` (`serviceTier`) Support**:
  - Added a standalone opt-in **Fast** speed pill on Codex cards for catalog models advertising `serviceTier` (off by default), injecting `-c service_tier=priority` strictly during active ReviewDock runs via the scoped `agent.launch.before` Terminal CLI hook (never editing `~/.codex/config.toml` or interfering with non-ReviewDock Codex launches; native Chat follows client settings).

### Changed
- **Storefront Conversion & Documentation Refresh**:
  - Refreshed `orca-plugin.json` metadata (`version: 1.7.0`, outcome-driven description, concise `"ReviewDock"` status bar label, 0 new capabilities) and re-rendered `assets/cover.png` plus 4 real-Chromium `v1.7.0` screenshots (`screenshot-dark.png`, `screenshot-lead-flow.png`, `screenshot-architecture.png`, `screenshot-light.png`) showcasing curated findings, Lead pipeline, Architecture cross-review + report reader + owner-note continuation, and Light theme.
  - Streamlined `README.md` and all 10 translated `docs/README.*.md` into scannable landing pages with `Open in Orca` CTA, visual showcase gallery, and `v1.7.0`-pinned `/cr` skill install commands, and synced pure-English `skills/cr/SKILL.md`.

## [1.6.2] - 2026-12-18

### Changed
- **Independent Full-Rubric Architecture & Technical Design Reviews**:
  - Removed active per-slot architecture lens division and panel lens badges so every selected reviewer independently conducts a full architecture review under the same rubric, while preserving full read compatibility for historical Batch 4 `run-meta.json` records and reports.
- **Multi-Round Read-Only Peer Cross-Review Until Convergence**:
  - Enabled `maxRounds` in Architecture & Technical Design Review mode for multi-reviewer runs (single-reviewer and `bot-home-readonly` runs remain single-round read-only).
  - Round 1 executes isolated parallel independent reviews; Rounds `2..maxRounds` execute strictly read-only parallel peer cross-review with reviewer session reuse, isolated `reviewdock-cross-review` convergence block parsing (strictly decoupled so missing or malformed convergence blocks never trigger `unparsedReport`), early stop on convergence, Round 3+ anti-deadlock halt, and unified **Final Architecture Optimization Recommendation** synthesis covering consensus optimizations, resolved disagreements, open trade-offs, simpler alternatives, and overturn conditions.

### Aligned & Verified
- **Coordinator Parity, Lifecycle & 11-Locale Sync**:
  - Delivered full POSIX and Windows PowerShell coordinator parity alongside reconcile, status, progress, and stop lifecycle adaptation for multi-round architecture cross-review runs.
  - Updated sidebar panel controls, `review-summary.md`, `HISTORY.md`, and all 11 localized READMEs (with pinned `/cr` install URLs updated to `v1.6.2` and zero new capabilities declared), synced pure-English `skills/cr/SKILL.md`, and added unit, integration, and 11-locale real Chromium E2E tests.

## [1.6.1] - 2026-12-16

### Changed
- **Multi-Reviewer Proposer-Owned Sequential Self-Fix (`fixWithReviewer`)**:
  - Replaced the single-fixer handoff model when `autoFixAndReReview` + `fixWithReviewer` is enabled with a parallel read-only audit followed by sequential proposer-owned self-fix: each reviewer fixes only the blocking findings it proposed, with the first proposer in lineup order owning consensus findings and slots with zero owned blocking findings skipping fixing automatically.
  - Captures isolated per-slot patches (`fix-<slot>.patch`) with multi-patch LIFO / reverse-check undo safety (`git apply --reverse --check`), full POSIX and Windows PowerShell parity in generated coordinator and fixer specs, active-slot Devin model routing via `agent.launch.before`, and cross-slot modified-file aggregation for convergence tracking.
- **Single-Reviewer Self-Fix Restored**:
  - Removed the 2-reviewer minimum gate (`reviewer-fix-needs-peer`) so a single selected reviewer with `fixWithReviewer` enabled can directly self-fix its blocking findings while continuing to surface the localized *"Fix was not independently re-verified"* warning across `review-summary.md`, `HISTORY.md`, and the sidebar panel.
  - Preserved full backward compatibility for historical `run-meta.json` records carrying legacy `reviewer-fix-needs-peer` or `single-reviewer-direct` fix-plan reasons.

### Fixed & Aligned
- **Racy-Git Patch Capture Stability**:
  - Fixed a racy-git mtime preservation edge case in patch capture (`src/runner/patch.ts`) so rapid sequential per-slot edits never produce missed or stale diffs.
- **11-Locale UI, README & Pure-English `/cr` Skill Sync**:
  - Updated panel fixer previews, review summary copy, and all 11 localized READMEs (with pinned `/cr` install URLs updated to `v1.6.1` and zero new capabilities declared), synced pure-English `skills/cr/SKILL.md`, and added unit + 11-locale 330px real Chromium E2E tests covering proposer-sequential execution, single-reviewer self-fix, and LIFO patch undo.

## [1.6.0] - 2026-12-13

### Added
- **Fail-Closed Unparsed Report Gate (`unparsedReport`, O1)**:
  - Ready reports that fail structured parsing without an explicit `blocked` verdict now settle as `INCOMPLETE` (`reason: 'unparsedReport'`, listing `unparsedSlots`) instead of being misclassified as zero-finding `PASS`, and block auto-fix pre-initialization (`shouldPreInitFix`) across both Code and Architecture modes. Unparsed reports with an explicit `blocked` verdict continue to produce `BLOCKED`.
  - Updated `review-summary.md` and the sidebar panel across all 11 locales so unparsed reviewer rows and 0-parsed runs never display green pass styling and prompt re-running the affected reviewer(s).
- **Full-Repo Coverage Declaration & `incompleteCoverage` Cap (`reviewdock-coverage`, O2)**:
  - Added isolated `parseReviewCoverageBlock` parsing for fenced `reviewdock-coverage` JSON blocks (`complete`, `skipped`), strictly decoupled from `findings.parsed` so missing or malformed coverage JSON marks coverage as `undeclared` without triggering `unparsedReport`.
  - Non-convergence-locked `full-repo` Code reviews cap clean `PASS` verdicts with `partial` or `undeclared` coverage to `PASS_WITH_NOTES` (`reason: 'incompleteCoverage'`); whole-repo Architecture reviews display per-reviewer coverage status without altering the verdict.
  - Added a subtle, restrained 1-line guidance tip across all 11 locales in `review-summary.md` and the sidebar panel whenever coverage is `partial` or `undeclared` (suggesting diff/module-scoped reviews or splitting oversized core files by responsibility; omitted on `complete` or `notApplicable` coverage without altering gate verdicts).
- **Single Source of Truth For Final Verdict & Settlement Metadata (O3)**:
  - Extended line 1 of `review-summary.md` (`<!-- reviewdock-run-summary {...} -->`) with `final`, `reason`, `handoffPhase`, `reconciledCoordinatorUpdatedAt`, `runRevision`, and `summaryUpdatedAt`, backed by deterministic `computeSummaryFingerprint` re-finalization and `updateLatest` protection so superseded rounds update their own summary and `HISTORY.md` without clobbering `LATEST-SUMMARY.md`.
  - Removed all self-declared pass instructions from coordinator specs across all 11 locales; coordinators now verify settled summary headers before quoting the canonical verdict.
- **Persisted One-Click User Sign-Off (`cr.signOffRun`, `userSignedOff`, O5)**:
  - Added `cr.signOffRun` RPC and a compact 330px-verified `.run-signoff-bar` (**Approve & Pass**) across all 11 locales whenever `gate.verdict === 'NEEDS_SIGN_OFF'`, persisting `userSignOff` in both `run-meta.json` (managed runs) and `.external-state.json` (external Round 2+ runs), scoped strictly to `(runId, round)` with count guards so late-arriving findings cannot bypass an earlier sign-off.
- **Regression Verification Scope, Sibling Isolation & Single-Reviewer Warning (O7, O8, O12 Req 9)**:
  - Convergence-locked Round 2+ passes persist and cache `previousBlockingCount` and explicitly state what was verified (e.g., *"Regression check passed: verified N blocking finding(s) from the previous round; full scope was not re-reviewed"*) in `review-summary.md`, `HISTORY.md`, and the sidebar panel.
  - Added explicit sibling-report isolation instructions in Code and Architecture reviewer specs forbidding reading current-round sibling `*-review.md` / `spec-*.md` files while preserving access to spec-referenced artifacts (`proposal-brief.md`, previous-round reports, fix summaries/patches).
  - Single-reviewer `reviewer-fix` runs with applied fixes (`hasIndependentReReview: false`) now display a localized *"Fix was not independently re-verified"* notice in `review-summary.md`, `HISTORY.md`, and the sidebar panel.
- **Per-Agent Preset Apply Results & Local-Catalog Skip (`cr.applyPreset`)**:
  - Applying a preset now returns a per-agent result (`changed` with from/to, `unchanged`, `skipped`) rendered in the panel preset bar as a compact localized summary (e.g., *"Applied Fast: 3 changed, 4 unchanged, 1 skipped"*) with an expandable per-agent breakdown across all 11 locales.
  - When an agent's model catalog source is not `builtin` (e.g., live `orca-cache`) and the preset's model ID is absent from that local catalog, the agent is skipped and keeps its current selection instead of silently writing a stale preset model; special `default`/`auto` values and `builtin`-sourced agents always apply, and `extraSlots` remain untouched.
- **Per-Reviewer Elapsed Time In Summary & HISTORY**:
  - `review-summary.md` and `HISTORY.md` entries now include a per-reviewer elapsed line (e.g., `耗时：antigravity 26m · devin 40m`) across all 11 locales, computed only from fixed `startedAt`/`completedAt` timestamps in `run-meta.json`; reviewers missing either timestamp and external runs are omitted, and the line is skipped entirely when no timestamps exist so `summaryFingerprint` regeneration stays deterministic.
- **Per-Finding Ledger, Cross-Round `issueId` Tracking & Inline Panel Triage (`findings-ledger.json`, `cr.setFindingDecision`, O11)**:
  - Atomically persists `<reportDir>/findings-ledger.json` (schema v1) with deterministic cross-round `issueId`s (`RD-001`, `RD-002`, …), preserving full per-reviewer `observations` and three orthogonal state dimensions (`validity`, `disposition`, `verification`) plus transition history (actor, optional reason/`counterEvidence`, ISO timestamp). First-round fuzzy clustering (`0.72` same-file threshold) is never reused as cross-round identity; Round 2+ inherits prior `issueId`s and appends newly discovered regressions with non-colliding IDs.
  - Added optional `evidence` support to `reviewdock-findings` (backward-compatible with legacy reports) and flags blocking findings lacking `evidence` with a localized **No evidence** badge across all 11 locales without altering severity.
  - Generates a zero-dependency cross-platform `<reportDir>/prepare-triage.mjs` script (POSIX & Windows PowerShell) so coordinators can synchronously materialize `findings-ledger.json` before writing per-item `fix-summary` dispositions (`reviewdock-dispositions`) or Round 2+ specs without waiting on plugin poll intervals; plugin reconciliation stays isomorphic and preserves `actor === 'user'` decisions.
  - Added isolated `reviewdock-verification` parsing (`fixed` / `not_fixed` / `regressed` plus O12 dispute verdicts `upheld` / `withdrawn`, where withdrawal requires verified `evidence` or conservatively resolves to `disputed`), multi-reviewer verification aggregation (any `not_fixed`/`regressed` → `failed`, unanimous `fixed` → `passed`, partial → `unverified`), and fail-closed `INCOMPLETE (missingVerification)` when a Round 2+ reviewer omits required verification entries (without falsely tripping `convergenceHalted`).
  - Added `cr.setFindingDecision` RPC (managed and external runs, protecting newer `LATEST-SUMMARY.md`) and compact 330px zero-overflow per-finding **Fix / Reject / Accept risk** controls (with optional inline reason and toggle-to-reset) across all 11 locales; resolving all blockers via user rejection or accepted risk settles to `PASS_WITH_NOTES (userTriaged)` while preserving all triaged items and reasons in `review-summary.md` and `HISTORY.md`. Legacy runs without `findings-ledger.json` continue using the pre-existing gate, summary, and panel paths unchanged.
- **Upgraded Regression Verification Progress & Per-Reviewer Unique Confirmed Counts (O7, A3)**:
  - Convergence-locked rounds with a findings ledger now report per-item verification progress (*"Verified n / N blocking findings; full scope was not re-reviewed"*) across all 11 locales in the sidebar panel, `review-summary.md`, and `HISTORY.md` (historical runs without a ledger retain the prior `N` phrasing).
  - Added neutral per-reviewer contribution counts (**reported findings / unique confirmed findings**) in `review-summary.md` and `HISTORY.md` across all 11 locales (lineup order, no rankings or scores; `deferred` and `accepted_risk` findings count as confirmed valid).
- **Retry-Missing Carry-Forward & Skip-to-Settle (`retryScope: 'missing' | 'all'`, `retryPreview`)**:
  - Retrying an `INCOMPLETE` or `STOPPED` round now automatically carries forward valid same-round reviewer reports (copying `<slot>-review.md`, `proposal-brief.md`, R2+ convergence-lock context, and user triage decisions `actor === 'user'` into a fresh retry run directory without mutating the source run) and dispatches **only** failed, missing, unparsed (`unparsedReport`), missing-verification (`missingVerification`), or config-changed reviewer slots across both direct and orchestrated modes (POSIX and Windows PowerShell `coordinator-spec.md` dispatch scripts, with O8 sibling-report isolation preserved and `agent.launch.before` Devin hooks scoped strictly to `rerunSlots`).
  - Added a Git baseline drift guard (`headSha`, `baselineDigest`, branch, and `scopeToken` checks with R2 convergence-lock baseline parity) that safely falls back to a full rerun whenever workspace code has changed, while `resolveFixPlan` continues evaluating the full lineup (`carriedForwardSlots + rerunSlots`).
  - Supports zero-rerun immediate settlement when the user unchecks failed/missing reviewers to skip them and clicks retry (launches 0 sessions while strictly enforcing `reviewer-fix-needs-peer` and all read-only guardrails).
  - Preserves each carried-forward reviewer's original elapsed time (`carriedForwardElapsedMs`) and annotates carried-forward slots in `review-summary.md`, `HISTORY.md`, and the 330px sidebar panel across all 11 locales (`Retry missing (n)` / `Settle valid (n)` primary action, restrained secondary `Retry all` button, and `Carried` badges in progress rows and report tabs; `retryPreview` exposed live on `cr.getState` and `cr.getScopePreview`).
- **Architecture Mode Specialist Lenses, Shared Core Baseline & Falsification Conditions (`src/runner/architecture-lens.ts`, A1)**:
  - With zero new configuration knobs, Architecture mode (`reviewMode === 'architecture'`) now deterministically assigns a shared **Part A · Core Decision Baseline** (goal/invariant fit, top risks/trade-offs, simpler/lower-cost alternatives, and explicit **falsification / reversal conditions**) plus a per-slot **Part B · Specialist Lens** (`balanced-synthesis` for a single reviewer; cyclic `failure-consistency`, `security-trust`, `simplicity-alternatives`, and `evolution-operability` for 2+ reviewers) while keeping strict O8 sibling-report isolation and leaving Code mode 100% unchanged.
  - Added strictly isolated `parseReviewArchitectureLensBlock` parsing for optional fenced `reviewdock-architecture-lens` JSON blocks (`lens`, `coreVerdict`, `simplerAlternative`, `falsificationCondition`) so missing or malformed blocks never invalidate `findings.parsed` or trigger `unparsedReport`.
  - Preserves full-lineup architecture lens assignments across Batch 3 partial carry-forward retries (never collapsing a rerun slot into `balanced-synthesis` or index-0 lens; rerunning slots whose target lens changed on lineup reorder; keeping legacy architecture runs without lens fields backward compatible).
  - Upgraded coordinator architecture synthesis guidance (explicitly separating shared-baseline consensus from specialist-only findings), added 11-locale lens annotations and a restrained **Simpler Alternatives & Falsification Conditions** section in `review-summary.md` and `HISTORY.md`, and added compact 330px zero-overflow lens badges plus an automatic multi-reviewer lens preview in the sidebar panel across all 11 locales (verified with real Chromium E2E tests).

### Changed (Behavior Changes)
- **Author/Fixer False-Positive Dismissal Now Settles At `NEEDS_SIGN_OFF` (`authorRejectedFindings`, O4)**:
  - When blocking (`High / Medium`) findings are reported and the author or fixer rejects all of them as false positives (`fixHandoff.phase === 'skipped'`), the round gate now settles at `NEEDS_SIGN_OFF` (`reason: 'authorRejectedFindings'`, `needsNextRound: false`) awaiting explicit user sign-off via ReviewDock instead of remaining silently unresolved or allowing a self-declared pass.
- **Round-Independent Low-Only Sign-Off Policy (`allowPassAtMaxRoundsWithoutMediumOrHigh`, O6)**:
  - The existing `reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh` toggle (default `true`, backward-compatible key) now applies consistently on **every round** rather than only when `round >= maxRounds`: when set to `false` and only `Low` findings remain (zero `Medium / High`), the gate returns `NEEDS_SIGN_OFF` (`manualSignOffRequired`) on Round 1 as well as later rounds (`Info`-only remains `PASS_WITH_NOTES`). Legacy external spec metadata remains backward-compatible.
- **Simplified Orca Bot Workspace Review Target (`bot-home-readonly`)**:
  - Removed the Bot Target Bar (`cr.setBotTarget` / cross-workspace project picker) and hid the inapplicable Git repository scope selector (`.scope-seg`) inside Orca Bot workspaces (`~/.orca/bots/<bot>`). Reviews launched from a Bot workspace now always target the **current Bot conversation** in strictly read-only single-round mode (`bot-home-readonly`, distilling conversation context into `proposal-brief.md` while strictly protecting `SOUL.md`, `MEMORY.md`, `bot.json`, and all Bot Home files), ignoring any legacy `botTargets` entries at runtime while preserving full backward-compatible load/save of `~/.orca/cr-models.json`.
- **Reviewer Fix Requires At Least 2 Reviewers (`reviewer-fix-needs-peer`)**:
  - `resolveFixPlan` now resolves `executor: 'none'` with the new `reviewer-fix-needs-peer` reason when `autoFixAndReReview` + `fixWithReviewer` are enabled on a Git workspace with fewer than 2 selected reviewer slots (extra slots count) — the run stays strictly read-only instead of falling back to a single-reviewer self-checked direct fix, and the panel Fixer Preview shows a localized warning across all 11 locales.
  - New runs no longer emit the *Direct Fix & Verification Mode (Single Reviewer)* spec section or `single-reviewer-direct` fix plans; the reason value is retained in `FixPlanReason` strictly for reading legacy `run-meta.json` so old runs still load, display the "not independently re-verified" notice, and support patch Undo/Reapply.
- **Panel Max-Rounds Stepper Capped At 1–5**:
  - The panel stepper now caps `maxRounds` at `5` (config validation still accepts up to `20`); saved values above 5 display unchanged and can be decreased but never increased, documented across all 11 localized READMEs.

### Deprecated
- **`devinLaunchHook` Global Terminal Switch (`cr.setDevinLaunchHook`)**:
  - The **Apply to new terminals** Devin-card switch is deprecated and will be removed in a future version: the panel only renders it when `devinLaunchHook: true` is already configured (with a localized deprecation hint across all 11 locales), `cr.setDevinLaunchHook` now rejects `enabled: true` with a deprecation error while still accepting `enabled: false`, and existing enabled configurations keep working unchanged.

### Removed
- **`reviewdock.cyclePreset` Command**:
  - Removed the `ReviewDock: Cycle Review Preset` command (manifest contribution, worker handler, and localized command strings across all 11 locales) which blindly rotated all 8 agent models at once with no diff preview; panel preset buttons (`cr.applyPreset`) are unchanged.

### Fixed & Aligned
- **Skill, Docs & Chromium Parity (O9)**:
  - Corrected convergence circuit-breaker wording in `skills/cr/SKILL.md` to match `src/runner/convergence.ts` (strictly non-decreasing blocking count triggers halt; file overlap distinguishes `oscillation` vs `non-converging`), synced all Phase 1 gate rules into `skills/cr/SKILL.md` and all 11 localized READMEs (pinned `/cr` install URLs updated to `v1.6.0`, zero new capabilities declared), and added comprehensive unit + 11-locale 330px real Chromium UI tests.
- **Full Windows Compatibility (`src/cli-probe.ts`, `src/sqlite-ro.ts`, `src/worker.ts`, `src/runner/*`)**:
  - Added unified cross-platform agent CLI discovery (`.exe`/`.cmd`/`.bat`, quoted `PATH`, `%USERPROFILE%\.local\bin`, `%APPDATA%\npm`, `scoop\shims`), Strategy 2 coordinator avoidance when the first selected reviewer CLI is absent (without mutating the frozen reviewer lineup), and immediate `handed-to-terminal` fail-fast with 11-locale guidance when Orca launches an agent in terminal CLI mode without a local binary (never interfering with native Chat launches).
  - Eliminated the hard dependency on an external `sqlite3` CLI by preferring Node's built-in `node:sqlite` (`DatabaseSync` read-only with immediate handle close and zero-sidecar `immutable=1` reads on closed WAL databases, falling back to `sqlite3` CLI only when unavailable), restoring Windows focused-chat detection, catalog loading, locale detection, and Devin session cleanup, while routing `devin models list` through `.cmd`/`.bat`-safe `execCliSync`.
  - Hardened `agent.launch.before` (`tokenizeOrcaShellCommand` + `isPathContainedInDirForPlatform`) to reconstruct Orca's POSIX `'"\\"'` backslash-spliced Windows paths and normalize drive-letter casing while preserving R2-1 cross-directory isolation; generated PowerShell-safe UTF-8 (no BOM) `coordinator-spec.md` and `spec-*.md` commands on `win32` without POSIX-only syntax; and standardized case-insensitive `win32` path/realpath verification, transient `EPERM`/`EBUSY` `renameSync` retries, `linkSync` `wx` fallback, and `windowsHide: true` across all child-process spawns.

## [1.5.0] - 2026-12-13

### Added
- **2-Mode Review Switch — Code & Architecture / Technical Design (`reviewMode: 'code' | 'architecture'`)**:
  - Added a restrained, keyboard-accessible **Code / Architecture** toggle in the sidebar panel (330px overflow-free across all 11 Orca UI languages), persisted per workspace in `~/.orca/cr-models.json` with 3-tier inheritance (`workspace` → `repo-inherited` → `global`), Save/Reset Global Default parity, and full backward compatibility (defaults to `code`).
  - **Strictly Read-Only Single-Round Execution**: Switching to Architecture mode freezes `fixPlan` to `executor: 'none'` (`reason: 'architecture-mode'`), forces single-round read-only auditing (including server-side patch endpoint guards and external run recovery isolation with zero Git object writes), and preserves stored Code mode `autoFixAndReReview`, `fixWithReviewer`, and `maxRounds` values untouched.
  - **Clean-Workspace & Focused-Chat Proposal Support**: Clean Git repositories no longer block review in Architecture mode; dirty design docs/RFCs are grounded against repository architecture; when reusing a focused conversation as coordinator, Step 0 distills relevant technical proposal context (excluding secrets/tokens/PII) into `<reportDir>/proposal-brief.md` for parallel read-only sub-reviewers.
  - **Dedicated Architecture Rubric, `architecture-brief.md` Synthesis & Module Findings**: Replaces the code-bug rubric with architectural severity criteria (security/trust boundaries, data consistency, concurrency/scale, rollback/migration, coupling/over-engineering), merges coordinator-authored `architecture-brief.md` (Consensus Risks, Divergent Trade-offs, Open Decisions) into persistent `review-summary.md` with dedicated reader tabs for `proposal-brief.md` and `architecture-brief.md`, preserves `line: 0` document-level findings (opening at line 1), and distinguishes top-level module directories (`src/`, `backend/`) from clickable extensionless files (`CODEOWNERS`, `scripts/deploy`).
- **Orca Bots Area Support (Invoke ReviewDock Directly Inside Bot Chats)**:
  - Enabled opening and launching ReviewDock directly from local Orca Bot workspaces (`kind: 'folder'`, `~/.orca/bots/<bot>`) via a compact **Bot Target Bar** rendered only inside the Bots area (zero change to regular project workspaces).
  - **Current Bot Chat Only (`__bot_chat__`, default)**: Strictly read-only single-round review (`reason: 'bot-home-readonly'`) with Step 0 conversation context distillation and strict protection of `SOUL.md`, `MEMORY.md`, and `bot.json` (zero Git writes, zero code edits, isolated from parent Git repo inheritance via `skipRepoInheritance`).
  - **Target Local Project Workspace (`botTargets`)**: Select any local project/worktree once per Bot (persisted with CAS + 100-entry cap); reuses the active Bot chat as coordinator while dispatching sub-reviewers into the target project (`--worktree <target>`), focuses the reused Bot chat on "View Progress" (or the target project when Strategy 2 opens a fresh coordinator), opens findings in the target project, and preserves `DEVIN_MODEL` hook support.

### Hardened
- **Atomic Config CAS, Cross-Workspace Identity & Multi-Hop External Lineage**:
  - Bound `cr.setBotTarget` to mandatory `expectedBotWorkspaceId`, bound workspace resolution to both `workspaceGeneration` and immutable `(config, etag, revision)` snapshots, restored mandatory `expectedRevision` checks on `cr.setAgentLayout` and `cr.runReview`, isolated active-run reuse by `coordinatorWorkspaceId` and `isBotHomeOnly`, preserved pre-v1.5.0 Code `scopeToken` hashes for seamless upgrade continuation, hardened panel mode/target switching against rapid clicks, stale poll revivals (`runPollEpoch`), and unsaved Focus drafts, and added bounded cycle-safe same-bucket multi-hop ancestor resolution (`R1 → external R2 → external R3`).
  - Updated bundled `skills/cr/SKILL.md` and pinned `/cr` skill installation URLs across `README.md` and all 10 localized `docs/README.*.md` files to tag `v1.5.0` (zero new capabilities declared).

## [1.4.3] - 2026-12-10

### Fixed
- **Orca 1.4.301+ Focused Active Window Resolution (`src/catalog.ts`, `src/runner/dispatch.ts`)**:
  - Added `detectActiveWorkspaceTabForWorkspace` in `src/catalog.ts` supporting Orca `1.4.301+` sharded `profile_state_document_parts` (comparing `profile_state_document_parts_meta.revision` against frozen `profile_state_documents`), with minimal read-only SQLite queries, `worktreeIdentityAliases` expansion, closed WAL `immutable=1` fallback, and full backward compatibility with legacy monolithic `profile_state_documents`.
  - Prioritized `tabGroups` + `activeGroupIdByWorktree` over `activeTabIdByWorktree` (which can be `null` on new workspaces or hold stale terminal IDs in mixed workspaces), and added terminal `activeLeafId` → `ptyIdsByLeafId` and `tabsByWorktree` resolution for split terminal panes.
  - Updated `detectFocusedConversation` in `src/runner/dispatch.ts` to consult unified active-tab state before terminal-only `visualLayouts` (preventing background `active: true` terminals from overriding a focused native Chat), match Orca `1.4.301+` `<tabId>:<leafId>` terminal agent `paneKey` and `visualLayouts.worktreePath`, and fail closed when explicitly focused on non-agent or excluded tabs instead of hijacking unrelated background conversations.
  - Updated pinned `/cr` skill installation URLs across `README.md` and all 10 localized `docs/README.*.md` files to tag `v1.4.3` and aligned manifest/README tag parity assertions in `src/review-regression.test.ts`.

## [1.4.2] - 2026-12-07

### Fixed & Hardened
- **Strict ReviewDock-Only Devin & Codex Session Cleanup (`src/runner/native-session-cleanup.ts`)**:
  - Removed the unused `StrongFingerprints.all` / `reportDir` / `reportPath` collection so Devin session cleanup is structurally limited to `workerExclusive` identifiers (`spec-<slot>.md`, `taskId`, worker UUID) and cannot match user sessions that merely mention a report path.
  - Required both `meta.cwd` and `meta.timestampMs` before matching Codex rollout files, preventing ambiguous rollouts missing metadata from being archived.
- **Minimal Field Reads from Orca `profile-state.db` (`src/catalog.ts`)**:
  - Updated `detectOrcaUiLocale` and `detectActiveChatSessionIdForWorkspace` to query only `uiLanguage` and active-tab routing fields via SQLite `json_extract` / `json_object` instead of transferring and parsing entire `profile-state.db` state rows.

### Changed & Documented
- **Complete Manifest Capability Declarations (`orca-plugin.json`)**:
  - Declared `agent:read`, `agent:launch`, and `terminal:send` alongside `workspace:read` and `workspace:write` so the plugin manifest accurately reflects all runtime host APIs used.
- **Explicit Session Cleanup, Local File Access & `DEVIN_MODEL` Disclosures (`panel/index.html`, `README.md`, `docs/README.*.md`)**:
  - Updated the `autoCloseOn` setting description across all 11 Orca UI languages to clearly state that ReviewDock permanently deletes matching Devin CLI sessions, archives matching Codex sessions, and locally reads Devin's `sessions.db` (chat text) and `~/.codex/sessions`.
  - Expanded **Permissions & Privacy** across `README.md` and all 10 localized READMEs to disclose read-only access to Orca's `agent-model-catalog.db` and `profile-state.db`, Devin's `acp-messages` / CLI model catalog, and `DEVIN_MODEL` scoping during active Devin reviews (`devin acp` launches before ACP prompts are sent).
  - Pinned the `/cr` skill `curl` installation snippet across all 11 READMEs to release tag `v1.4.2` instead of floating `main`, and verified `skills/cr/SKILL.md` contains zero references to external helper scripts.

## [1.4.1] - 2026-12-07

### Fixed
- **Active Native Chat Reuse & Origin Auto-Fix Preservation**:
  - Removed the erroneous `structuredHostOwned === true` exclusion in `detectFocusedConversation` (`src/runner/dispatch.ts`), which filtered out live Orca-hosted top-level user chats, caused false `no-origin-session` read-only downgrades under **Auto-fix & re-review**, and spawned an extra coordinator window using the first selected reviewer.
  - Restricted `ps.prompt` ReviewDock-marker exclusion to untitled sessions only so titled user chats remain reusable across repeat review runs instead of being dropped after their first coordinated review.
  - Added read-only WAL-safe `detectActiveChatSessionIdForWorkspace` (`src/catalog.ts`) reading Orca's `profile-state.db` (`workspaceSession` `tabGroups` / `activeTabIdByWorktree`) to disambiguate the focused tab fail-closed when multiple top-level user chats exist in the same workspace, and hardened `isPrimaryResultSession` (`src/runner/summary.ts`) to protect reused origin sessions across handle-prefix variants.
- **Devin Model Catalog Discovery (WAL Closed DBs, CLI Fallback & Auto-Recheck)**:
  - Fixed `querySqliteJson` (`src/catalog.ts`) to try `?mode=ro` first (reading active uncheckpointed `-wal` state) and automatically fall back to `?mode=ro&immutable=1` when opening closed WAL-mode databases without `-shm` sidecars (`SQLITE_CANTOPEN` error 14) without creating sidecar files.
  - Added `parseDevinCliModelsList` and isolated `devin-cli` secondary fallback (`devin models list`) ahead of incomplete `orca-cache` entries, with localized `Devin CLI` source labels across all 11 Orca UI languages (`src/protocol.ts`, `panel/index.html`).
  - Added throttled 30-second degraded catalog auto-recheck (`src/worker.ts`) so startup fallbacks (`orca-cache` / `builtin`) automatically upgrade when local caches become available while manual refresh bypasses cooldown immediately.
- **Bundled `/cr` Skill Convergence & Explicit-Trigger Guardrails**:
  - Updated `skills/cr/SKILL.md` to enforce explicit user-triggered reviews only, hard stop at `maxRounds`, oscillation/non-convergence circuit breaker, Round 2+ regression-only convergence lock, and Codex session reuse across follow-up rounds.

## [1.4.0] - 2026-12-05

### Added
- **Same-Tool Multi-Slot Parallel Reviewers (`extraSlots`, e.g. Antigravity Opus + Antigravity Carbon)**:
  - Added per-tool duplicate reviewer slots (`<agent>__2`..`__99`, capped at up to 4 total instances per tool and 12 extra slots overall) so multi-model harnesses like Antigravity, Cursor, Devin, Codex, Claude, OpenCode, and Pi can audit the same change in parallel with distinct models and reasoning efforts.
  - Added a restrained `+` duplicate button on each primary agent card (auto-picking an unused model from the catalog and enrolling the copy in the active review) and compact `#2`/`#3` badges + `×` removal controls on copy cards with keyboard focus restoration and zero horizontal overflow at 330px across all 11 Orca UI languages.
  - Persists `extraSlots` independently inside `workspaceProfiles` with 3-tier inheritance (`workspace` → `repo-inherited` → `global`), Save/Reset Global Default parity, preset-switch preservation, and strict prototype-pollution/orphan-slot guards.
  - Isolates per-slot dispatch receipts (`dispatch-<slotId>.out`), specs (`spec-<slotId>.md`), reports (`<slotId>-review.md`), and reviewer patches (`fix-reviewer-<slotId>.patch`), disambiguates duplicate same-tool labels across progress rows, `2x` deduplicated consensus badges, `HISTORY.md`, and in-Orca Markdown report reader tabs, and keeps backward compatibility with legacy single-slot artifacts.
- **Orca `z1:` Zstd Model Catalog Decoding & Devin `orca-cache` Fallback**:
  - Added bounded RFC 8878 multi-frame Zstd decoding (`z1:` + Base64, supporting skippable frames, truncated-frame rejection, and a shared 64 MiB decompression cap) to `loadOrcaAgentCatalog`, restoring live `orca-cache` model discovery for Codex, Claude, Antigravity, Pi, OpenCode, and Cursor.
  - Added `orca-cache` secondary fallback for Devin when Devin Desktop cache is unavailable, refined `seq ASC` metadata precedence (ignoring `default`-only service tiers), and updated built-in Cursor fallback models.

### Fixed & Hardened
- **Multi-Round Devin Multi-Slot Hook Isolation**: Hardened `agent.launch.before` and `collectLineageFollowUpCandidates` with coordinator exemption, bounded multi-hop `A1 → A2 → A3` lineage closure, spec-metadata fallback for JSON-less runs, whitespace/quoted/punctuation-safe spec path extraction, stopped-run & foreign-spec guards, client-default slot preservation, and fix-phase slot model lookup.
- **Workspace Layout Preservation & Stop Attribution**: Preserved inherited `agentOrder` / `primaryAgents` when materializing workspace profiles, kept local drag reorder isolated from unrelated projects, prevented ambiguous slot attribution when stopping unreceipted dual-slot runs, suppressed unverified MiMo model attribution, aligned all 11 locales (including `removeSlotTitle`/`removeSlotAria` cleanup), and updated `skills/cr/SKILL.md` plus all 11 localized READMEs.

## [1.3.0] - 2026-12-05

### Added
- **Per-Workspace Independent Settings (`workspaceProfiles`, 3-Tier Inheritance)**:
  - Stores per-project / per-worktree review settings centrally in `~/.orca/cr-models.json` without creating or modifying files inside target Git repositories.
  - Resolves effective settings in three layers: direct worktree profile (`workspace`) → most recent profile from the same Git repository (`repo-inherited`) → global defaults (`global`), with independent `reviewers`, `defaultAgent`, `activePreset`, `agents`, `reviewPolicy`, and per-worktree `focus`, while keeping `presets`, `agentOrder`, `primaryAgents`, and `devinLaunchHook` shared globally.
  - Added a compact **Workspace Profile Bar** in the sidebar panel showing the active workspace name, inheritance source badge, **Save as Global Default**, and **Reset to Global Default** actions, plus debounced IME-safe per-worktree review focus sync and automatic LRU pruning (`MAX_WORKSPACE_PROFILES = 200`).
- **Split Auto-Fix & Reviewer-Fix Policy (`autoFixAndReReview` + `fixWithReviewer`)**:
  - Split direct-fix control into two clear switches: **Auto-fix & re-review** (`autoFixAndReReview`, default `true` on fresh installs, using the originating session only) and a dependent indented **Allow Reviewer to fix when no origin session** (`fixWithReviewer`, default `false`, disabled while preserving its stored value when the primary switch is off).
  - Preserves existing `allowDirectFixAndReReview: false` user configs conservatively on migration and dual-writes the legacy field for backward compatibility.
  - Freezes a deterministic `fixPlan` (`origin` / `reviewer` / `none`) at dispatch time with automatic downgrade to read-only when no origin session is available or the workspace is non-Git, renders a live 6-state `fixPlanPreview` in the panel, and writes role-scoped patch snapshots (`fix-origin.patch` / `fix-reviewer-<agent>.patch`, backward compatible with `fix-<agent>.patch`).
- **11-Locale UI, Skill & README Updates**:
  - Aligned all 253 localized panel strings across 11 Orca UI languages, updated the bundled `skills/cr/SKILL.md`, and refreshed `README.md` plus all 10 localized `docs/README.*.md` files for workspace profiles and the split fix policy.

### Fixed & Hardened
- **External Run Round & `maxRounds` Parsing**: Extended `parseSpecMetadata` with Markdown list/code-block prose filtering (`specProseLines`), heading/inline `Round N / M` & localized Chinese round formats, explicit `maxRounds` parsing, and bounded `1..20` runId `-rN` suffix fallback so historical code blocks or external round specs never misreport round counters or gate flags.
- **Multi-Round Reliability, Concurrency & Panel Sync Hardening**:
  - Resolved launch-race and cross-workspace cancellation/profile sync edge cases (`workspaceGeneration` guard across `workspace.readContext`/`workspace.list`, visible-profile revision tracking, unified `findDirectWorkspaceProfile` lookup, and preserved draft/focus recovery on launch failure).
  - Hardened deterministic external stop-timeout timestamps, reviewer-deleted-file patch capture/undo, CAS config writes, coordinator/reviewer session cleanup, and final-round manual confirmation gates.

## [1.2.1] - 2026-12-04

### Added
- **Orca-Managed Project Worktree Support & Categorized Scope Preview Errors**:
  - Updated `validateProjectReviewPath` to allow reviewing Orca-managed project worktrees under `~/orca/workspaces/<repo>/<worktree>`, while preserving exact container guards (`/`, `~`, `~/orca/workspaces`) and descendant blocks for Bot Homes (`~/.orca/bots`), internal directories (`.orca-preparing`, `~/.codex`), and system temp directories.
  - Replaced generic swallowed scope-preview failures in the sidebar with categorized, localized messages across all 11 Orca UI languages (unfocused workspace, non-local host, blocked non-project path) and sanitized error details + tooltip for unexpected Git/runtime errors.
- **Native Devin & Codex Sub-Reviewer Session Cleanup**:
  - Added `src/runner/native-session-cleanup.ts` to clean up temporary CR sub-reviewer sessions on **Stop** or after `review-summary.md` is persisted (honoring `autoCloseCompletedSessions`): read-only SQLite matching + `devin rm --force` for Devin, and two-stage rollout scanning (64 KiB `session_meta` with `payload.cwd` workspace isolation + 1 MiB body scan across UTC & local date folders) + strictly recoverable `codex archive <uuid>` (never `codex delete`) for Codex.
  - Enforced unconditional coordinator protection (`coordinator-spec.md` path and coordinator session UUID exclusion) while accurately handling Orca's dispatched-worker coordinator header.

### Fixed
- **Immediate Stop Convergence & Sub-Worker Release Sweep**:
  - Converged user-requested stop state across `focused-chat`, `focused-terminal`, `launched-session`, and `coordinator-state.json` (`halted` / `stopped`) so clicking **Stop** settles immediately to `STOPPED` and halts background polling.
  - Refreshed latest disk dispatch receipts at `stopActiveReview` entry, chained `worker-stop` immediately with `worker-release`, added a run-level `worker-list --run` sweep for straggler or `reclaimable` sub-workers (always skipping the coordinator), and bypassed the 45s settle grace on stopped runs.
- **Bot-Created Project Worktree Verification**: Fixed `verifyWorkspace` so project Git worktrees carrying a `bot` metadata field are no longer misclassified as Bot Homes.
- **macOS `zsh` `--run` Flag Compatibility**: Split `${RUN_ID:+--run "$RUN_ID"}` into `${RUN_ID:+--run} ${RUN_ID:+"$RUN_ID"}` in coordinator dispatch templates so `zsh` (without `SH_WORD_SPLIT`) passes `--run` and its value as separate arguments.
- **Large-Repository `git status` Fallback**: Automatically retries `git status --porcelain=v1 --untracked-files=normal` if `--untracked-files=all` hits buffer or timeout limits.

## [1.2.0] - 2026-12-03

### Added
- **5-Tier Full-Repository Review Scope (`full-repo`)**: Added a dedicated **Full repo** option alongside **Auto**, **Uncommitted**, **vs Base**, and **Last commit**, with polished 11-locale panel copy and real-time scope previews.
- **Explicit `coordinator-state.json` (v1) Protocol**: Added strict schema validation and path-containment checks for structured coordinator dispatch, triage decision, and multi-round lineage handoffs with seamless fallback to legacy artifacts.

### Changed & Hardened
- **Modular Acyclic Runner Architecture**: Split the monolithic `src/review-runner.ts` into 14 acyclic modules under `src/runner/*` with a thin public barrel, and isolated `getRunStatus` and `latestWorkspaceRun` as strictly pure read-only snapshot readers while moving all state advancement into explicit `reconcileRunStatus` / `reconcileExternalRunState`.
- **Comprehensive Architecture & Reliability Hardening**: Hardened CAS `run-meta.json` persistence with bounded lock retries and rollback on revert failure, stale-recoverable cross-process locks, live-probe TTL deduplication, streaming-report quiet-window protection, fix-phase watchdog recovery, external-round `changedFiles` patch Undo/Reapply hydration, opt-in run history pruning, Windows `.cmd` metacharacter escaping, and opt-in `devinLaunchHook` (default `false`).

## [1.1.3] - 2026-12-03

### Added
- **Dynamic Panel Version Badge & Check Status Jump**: Displayed the live manifest version in the ReviewDock panel header, enabled **Check Status** to focus active terminals or switch workspaces and highlight native Chat status feedback, and hardened post-review session cleanup to keep a single coordinator/result conversation open.

### Fixed
- **Structured Handle Normalization**: Normalized `structured-agent-session-*` handles and resolved host `workspaceId` identities cleanly in `cr.focusRunSession`.

## [1.1.2] - 2026-12-03

### Added
- **Anti-Ping-Pong Convergence Guardrails (Single-Author Fixes + 3 Hard Gates)**:
  - **Single-Author Fixes Across All Rounds**: In orchestrated **Direct fix & re-review** mode, **only the coordinator / original conversation agent** applies minimal surgical fixes across every round (`R1..RN`), keeping all background reviewer workers strictly read-only and releasing them immediately after their audit reports land — eliminating A↔B multi-agent edit ping-pong. One-click **Undo** requires a Git workspace and a saved `fix-<agent>.patch` snapshot.
  - **Objective Severity Rubric & High/Medium-Only Gate**: Only objective `High / Medium` defects backed by a concrete trigger path and failure consequence trigger fixes and follow-up rounds; `Low / Info` items stay advisory and never trigger auto-fix or extra rounds.
  - **Round 2+ Strict Convergence Lock**: Round 2+ and cross-review specs lock verification to whether prior `High / Medium` fixes succeeded and whether the patch introduced new objective `High / Medium` regressions — prohibiting scope expansion onto untouched code or blocking on style/design preferences.
  - **Oscillation & Non-Convergence Circuit Breaker**: From round 2, `evaluateConvergenceHalt` pauses automatic fixes if the previous round had blockers (`High + Medium`) and their count stays the same or increases. If a blocker then affects a file patched in the previous round, the pause reason is oscillation. The localized `Paused · decide` badge shows the pause in all 11 Orca UI languages. Hover over it for the rounds, counts, and affected files. ReviewDock also includes the pause reason from `convergenceHalted` in `review-summary.md`.

### Hardened
- **Delivery Receipt Safety & Scope Token Integrity**:
  - Preserves active runs when `agent send` / `terminal send` delivery outcomes are uncertain (timeout, truncated output, or mismatched handle), replays idempotently with `requestId`, recovers late receipts, respects `AbortSignal`, and only falls back on explicit refusals.
  - Added async workspace scope preview (`previewWorkspaceScopeAsync`), local project path validation on `cr.getScopePreview`, launch-time `expectedScopeToken` staleness checks (`REVIEW_SCOPE_CHANGED`), cross-round scope inheritance, radiogroup arrow-key navigation with roving `tabindex`, `--status-warn` scope indicators, post-settle scope preview auto-refresh, and hardened `id:` worktree matching / CR session exclusion.
- **Single-Author Worker Release & Single-Reviewer Convergence**:
  - Releases background read-only audit workers immediately even when the coordinator uses the same agent type, and converges forced single-reviewer non-reused orchestrated runs cleanly without stalling in `fixApplied`.

## [1.1.1] - 2026-12-02

### Added
- **Active Native Orca Chat Reuse (`orca agent send`, 0 Extra Tabs)**:
  - Upgraded conversation detection (`detectFocusedConversation`) to detect and reuse the currently open, most recently active top-level non-CR native Orca Chat (filtering out background orchestration sub-workers via `orca worktree ps` `parentPaneKey` / `activity.childOf`) via Orca `1.4.287+` `orca agent send --id orca_session_id:<id>` — for both single- and multi-reviewer runs, with zero extra tabs opened and the user's original chat never closed on completion.
  - Stopping an active run with a reused or launched chat coordinator now prefers `orca agent send --now` to steer and halt immediately, with clean fallback to `orca orchestration send` and `launched-session` on older Orca hosts.
- **4-Tier Review Scope Selector & Live Preview**:
  - Added a segmented **Review Scope** control (`Auto` / `Uncommitted` / `vs Base` / `Last commit`, persisted in `reviewPolicy.reviewScope` and localized across all 11 Orca UI languages) plus a live resolved-scope preview (`cr.getScopePreview`) directly inside the panel.
  - Smart **Auto** mode now resolves deterministically across all reviewers: feature branches / unpushed commits → `merge-base..HEAD` + uncommitted; dirty mainline → uncommitted working tree; clean mainline (`HEAD == baseline`) → exact latest commit range (`HEAD~1..HEAD`), eliminating conflicting reviewer verdicts on clean `main` branches.
- **Built-In In-Orca Markdown Report Reader**:
  - Clicking **Summary**, **Reports**, the report path, or any completed reviewer row now opens an Orca-styled Markdown report viewer right inside the ReviewDock panel (`cr.readReport`) with switchable document tabs (`Summary` / per-agent reports / self-fix summaries / `History`), clickable `file:line` editor jump chips, bounded 180 KB reads, strict symlink/path-containment checks, and `Esc` close.

### Fixed
- **Narrow Sidebar Footer Layout**: Changed `.run-report-dir` to `flex: 1 1 0; min-width: 0` so coordinator status tags (`Active chat` / `Orca orchestrated`) and **Summary** / **Reports** buttons never clip on narrow sidebars.

## [1.1.0] - 2026-12-02

### Added
- **Focused Conversation Reuse & Native Orca Orchestration Dispatch**:
  - Clicking **Start Review** now prioritizes reusing your currently focused running agent conversation in the workspace (0 extra tabs!) and dispatches all frozen reviewers in parallel natively through **Orca Orchestration** (`orca orchestration run-create` + `orca orchestration worker-start`) — honoring each user's Orca Chat/CLI preference and letting Orca auto-release every finished reviewer worker cleanly.
  - When no injectable focused agent terminal is active (such as an empty workspace or a native Chat tab), multi-agent reviews fall back smoothly to launching a **single** Orca coordinator session (respecting Chat/CLI preferences) that fans out all reviewers via Orca Orchestration, while single-agent reviews launch directly.
  - Automatically tracks `orchestration-run.json` and per-reviewer `dispatch-<agent>.out` receipts in the sidebar, surfaces `waitingOnHuman` prompts via `worker-show`, stops supervised workers cleanly via `orca orchestration worker-stop`, preserves reused user conversations untouched on cleanup, and automatically injects `DEVIN_MODEL` via `agent.launch.before` whenever Devin participates in an active ReviewDock run.
- **Cross-Agent Structured Findings Deduplication & Clickable File:Line Navigation**:
  - Instructs reviewers to emit a fenced `reviewdock-findings` JSON block (with resilient Markdown defect fallback), deduplicates overlapping findings across multiple reviewers by file path, line proximity, and title similarity, escalates merged severities, and annotates multi-agent consensus (`2x`, `3x`).
  - Renders a compact, collapsible **Deduplicated findings** list inside the progress card with clickable `file:line` chips (`cr.openFindingFile`, strictly containment-checked inside the focused workspace and opening directly at the target line in Orca's editor) and embeds the deduplicated findings table into `review-summary.md`.
- **Per-Fixer Git Patch Snapshots & One-Click Undo**:
  - During **Direct fix & re-review** mode, the coordinator continues each reviewer who found blocking issues sequentially (preferring `orca orchestration send --to dispatch:<id>` to keep full review context), and ReviewDock captures each fixer's exact working-tree delta using a throwaway `GIT_INDEX_FILE` (`git write-tree` + `git diff --binary`) into `<reportDir>/fix-<agent>.patch` without touching `.git/index`, refs, or commits.
  - Adds a per-fixer **Undo** button (`cr.revertFixPatch` → `git apply --reverse --check` + `git apply --reverse`, fail-closed on overlapping edits) right on each settled self-fix row and records patch links in `review-summary.md`.

### Hardened
- **Orchestrated Multi-Round Lifecycle & Stop Settlement**: Hardened Round 2+ external run discovery, managed ancestor stop propagation, stale claim recovery, coordinator session close convergence, and focused-shell rejection (never injecting into plain shells).
- **Findings Deduplication & Patch Undo Guards**: Added CJK bigram tokenization, adjacent-line title-overlap gating, extensionless workspace file checks (e.g. `Makefile` / `Dockerfile`), non-ASCII & declared-file patch undo guards, safe patch-cursor ordering, and synced Devin launch channel docs across all 11 READMEs.

## [1.0.8] - 2026-12-01

### Added
- **Auto-Close Completed Review Sessions (`autoCloseCompletedSessions`, default on)**:
  - Launches panel-initiated review and self-fix agents on Orca's closable managed terminal surface (`--surface terminal`, without stealing focus) while keeping full `--model` and `--effort` support, and automatically closes every opened tab (`orca terminal close --terminal <handle> --tab` / `orca orchestration worker-release --dispatch <id>`) once its report and summary document are safely saved on disk.
  - Added an **Auto-close tabs & save summary** policy switch across all 11 Orca UI languages (on by default; toggling off keeps tabs open while still writing persistent summaries).
  - Updated the background run watcher to monitor every ReviewDock-initiated run (read-only, direct-fix, or stopped) until final reports land, summaries are written, and owned tabs are closed.
- **Right-Sized Persistent Review Documentation**:
  - Automatically generates a concise per-run summary (`review-summary.md`) with verdict, round, lineup accounting, bounded key defect highlights per reviewer, self-fix outcomes, session cleanup counts, and relative links to full reports.
  - Maintains per-project `LATEST-SUMMARY.md` and an idempotent rolling `HISTORY.md` ledger (newest first, capped to 50 runs) under `~/.orca/cr-reports/<projectKey>/` without polluting the target Git working tree, plus a one-click **Summary** path copy action and closed-tab indicator in the progress footer.
  - Updated the bundled `/cr` skill and localized READMEs to require concise summary persistence and immediate worker release after each review round settles.

## [1.0.7] - 2026-12-01

### Changed
- **Per-Reviewer Self-Fix Queue & Mutual Cross-Review**:
  - Updated multi-agent **Direct fix & re-review** mode so that after parallel read-only audit reports finish, **each reviewer who discovered issues fixes its own findings sequentially** (one at a time, reading its own `<agent>-review.md` plus any prior `fix-summary-<peer>.md` for context to prevent concurrent edit conflicts), instead of assigning all fixes only to `reviewers[0]`.
  - Automatically hands back to **every other reviewer who has peer fixes to verify** (`originReviewers.filter(a => completedFixers.some(f => f !== a))`): if only one reviewer found & fixed issues, only the peer(s) cross-review; if multiple reviewers fixed their own findings, they mutually cross-review each other's fixes in Round `N + 1`.
  - Updated the progress card to display per-reviewer self-fix queue status (`Self-fix · <agent>` with active/queued/done states) and synced copy across all 11 Orca UI languages, `/cr` skill, and all 11 READMEs.

## [1.0.6] - 2026-12-01

### Added
- **Direct Fix & Cross-Review Handoff (`allowDirectFixAndReReview`, default off)**:
  - Added an opt-in **Direct fix & re-review** policy switch (strict read-only by default, localized across all 11 Orca UI languages).
  - **Single-agent mode**: when enabled with 1 selected reviewer, the reviewer audits, fixes confirmed issues directly in the working tree (hard guardrail: never `git commit`, `git push`, `git reset --hard`, or branch switch), runs verification, re-checks its diff, and reports only remaining unresolved items.
  - **Multi-agent mode**: parallel audit rounds stay strictly read-only to prevent concurrent file write conflicts; once all peer reports arrive with blocking/pending findings below `maxRounds`, ReviewDock automatically claims and dispatches the lead agent (`reviewers[0]`) as a sequential fixer (`fix-summary.md`), then hands the updated working tree back to peer reviewers for Round `N + 1` independent cross-review.
  - Stopping an active run during the fix phase instructs the fixer to halt edits immediately, leave uncommitted work intact, and cancels automatic re-review hand-back.
- **Stop Active Review & Summarize Current Defects**:
  - Added a **Stop** control beside **Check Status** whenever a review round is active (localized across all 11 Orca UI languages).
  - Clicking **Stop** sends a targeted read-only handoff directive (`orca orchestration send`, with `orca terminal send --interrupt` fallback for raw terminals and `AbortController` for in-flight Devin CLI runs) telling every active review agent to stop inspecting additional files immediately and list all defects found so far (grouped by severity with file/line references and a machine-readable `<!-- reviewdock-summary ... -->` line) to its report file.
  - Marks the run with `stopRequestedAt` / `stop-requested.json` and transitions the progress badge to **Stopping…** while agents write their final defect summary.

### Fixed
- **Live Round 2+ Auto-Sync Across Panel & `/cr` Chat Runs**:
  - `latestWorkspaceRun()` now scans the workspace's report bucket in addition to the `.workspaces` pointer, automatically discovering newer Round 2+ runs created via `/cr` chat workflows (even without `run-meta.json`) without letting `.status.lock` touches skew directory timestamps.
  - Updated `clearWorkspaceRun()` to store a `clearedAt` watermark instead of deleting the pointer, so clearing hides finished rounds cleanly while still discovering brand-new rounds created afterwards.
  - Clicking **Reset** now also resets the current review status (`cr.clearLatestRun`) and invalidates stale in-flight polls alongside clearing selected reviewers.
  - Upgraded panel polling to refresh via `cr.getLatestRun` gently while visible (3s active / 6s idle + immediate sync on visibility change and refresh), allowing Round 2+ progress and findings to appear automatically in the sidebar without manual intervention.

## [1.0.5] - 2026-12-01

### Added
- **Per-Agent Review Progress, Round Tracking & Issue Counters**:
  - Replaced raw launch receipt text with a native progress card showing the active round (`Round r / maxRounds`), overall verdict (`Reviewing`, `Blocked`, `Pass`, `Pass w/ notes`, `Needs check`, `Incomplete`), total remaining findings, and a hairline progress bar for every reviewer.
  - Parses exact `High` / `Medium` / `Low` / `Info` issue counts from both machine-readable `<!-- reviewdock-summary ... -->` headers and existing freeform Markdown review reports, auto-advances the round counter on follow-up reviews after unresolved issues (with a one-click reset to Round 1), and hydrates live Orca session state (`working` / `waiting` / `done`) with automatic 3-second polling while visible.
  - Localized all new progress labels, verdicts, and severity badges across all 11 Orca UI languages.

## [1.0.4] - 2026-12-01

### Changed
- **One-Click Direct Launch for All 8 Agents (Including Codex)**:
  - **Codex** now launches directly via Orca's native `orca agent launch` right alongside Claude, Antigravity, Cursor, Pi, OpenCode, MiMo Code, and Devin — no manual `/cr` copy-paste continuation required.
  - Added a readable `[CR] <project> (<branch>)` prefix to launched review prompts so every spawned review tab is immediately identifiable.
  - Simplified the ReviewDock panel by removing the `Copy /cr` button and the `Codex runs via /cr` notice, leaving a clean full-width **Start Review (N)** primary action across all 11 Orca UI locales.

## [1.0.3] - 2026-12-01

### Added
- **Reset Selected Reviewers to Empty**:
  - Added a one-click **Reset** button next to the `Selected (N)` header in the ReviewDock panel to clear all selected agents (`reviewers: []`) at once, and allowed deselecting down to 0 reviewers.
  - Persists explicit `reviewers: []` across restarts and layout edits (while keeping legacy configs without a `reviewers` field backward-compatible), disables **Start Review** cleanly with guidance when 0 reviewers are selected, and updates the header summary, status bar, `/cr` skill instructions, and all 11 Orca UI locales.

## [1.0.2] - 2026-12-01

### Changed
- **Eliminated Inline Base64 Payloads in Panel HTML**: Extracted the four embedded agent logo PNGs (`devin`, `antigravity`, `cursor`, `mimo-code`) into static local assets under `panel/logos/` loaded via relative `./logos/*.png` paths, and wrapped inline SVG path strings across readable short lines for cleaner source auditability.

## [1.0.1] - 2026-12-01

### Changed
- **English-First Baseline with Active Client-Locale Alignment**:
  - Converted the bundled `/cr` skill (`skills/cr/SKILL.md`), review specs (`spec-<agent>.md`), default config presets (`Fast` / `Balanced` / `Deep`), and worker error messages to clean English by default.
  - Review specs and command palette responses now dynamically follow Orca's active `uiLanguage` across all 11 supported languages (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`), instructing review agents to write reports in the user's Orca client language.
- **Documentation & Marketplace Polish**:
  - Made root `README.md` English-only and added dedicated localized READMEs for all 11 supported Orca UI languages under `docs/`.
  - Replaced the local-only `cp skills/cr/SKILL.md` snippet with a working `curl` one-liner, lifted dark/light screenshots higher up, tightened marketplace copy, and added the Orca Plugin Directory link.

## [1.0.0] - 2026-11-30

### Added
- **Marketplace Release (`reviewdock`)**: Complete manifest v2 metadata (`author`, `license`, `repository`, `homepage`, `icon`, `cover`, and adaptive dark/light `screenshots`) validated for the Orca Plugin Marketplace.
- **11-Locale Alignment with Orca**: Full sidebar panel and status-bar tooltip localization across all 11 built-in Orca UI languages (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`), automatically following Orca's `profile-state.db` `uiLanguage` setting with system-locale fallback and `REVIEWDOCK_UI_LOCALE` override.
- **Bundled `/cr` Multi-Round Skill**: Ships a self-contained, open-source [`skills/cr/SKILL.md`](skills/cr/SKILL.md) for orchestrating multi-round joint code reviews and `--panel-run` continuations in chat.
- **Dynamic Plugin Key Resolution**: Status-bar panel toggle dynamically detects the active installed plugin key (`<owner>.reviewdock` or `local.reviewdock`) instead of assuming a local-only install.
- **Cross-Platform Cache Discovery**: Automatically locates Orca and Devin local model caches on macOS, Linux, and Windows, with graceful fallback to built-in catalogs.
- **Bilingual Documentation**: Full English & Chinese [`README.md`](README.md), MIT [`LICENSE`](LICENSE), and real Chromium CSP/i18n regression tests.

### Changed
- **Craft-Tuned Native UI & Brand Identity**: Redesigned the minimalist round-table council vector icon (`assets/icon.png`), refined dark/light Orca theme contrast and Apple-style toggle controls, and re-rendered clean English marketplace cover & screenshots.
- **Language-Neutral Catalog Internals**: Normalized internal vendor, effort, and catalog source keys (`Other`, `Default`, `orca-cache`, `devin-cache`, `builtin`) while remaining backward-compatible with legacy `'其他'` / `'默认'` config entries.
- Rebranded UI, panel, status bar, and command palette entries to **ReviewDock** with concise copy throughout, and removed all personal presets or host-specific test dependencies so the plugin runs cleanly out of the box on any machine.

## [0.5.0] - 2026-11-30

### Fixed & Hardened
- Enforced strict unique workspace focus resolution (`--environment local`), symlink/realpath/botHome path guards, collision-free exclusive report directories, and idempotent launch tracking.
- Added fail-closed config reading with exclusive write locks (`.lock`), SHA-256 compare-and-swap, monotonic state revisions, and custom preset preservation.
- Added honest per-agent launch capability reporting, real Orca 1.4.282 receipt parsing, controlled Devin CLI execution, independent `allowPassAtMaxRoundsWithoutMediumOrHigh` toggle, and real Chromium CSP/330px DOM regression tests.

## [0.4.0] - 2026-11-29

### Added
- Multi-select joint review (`reviewers: AgentId[]`), one-click sidebar launch, and `/cr` workflow integration.

## [0.3.0] - 2026-11-29

### Added
- 1:1 pointer drag-and-drop reordering across Primary and Other Agents groups, plus configurable `reviewPolicy.maxRounds`.

## [0.2.0] - 2026-11-29

### Added
- Self-contained HTML panel bound to `--orca-*` theme tokens with official locally embedded logos for all 8 AI agents.
