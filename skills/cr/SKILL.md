---
name: cr
description: >-
  Run a structured single-agent, multi-agent, or multi-instance same-tool joint code review (CR)
  or read-only single-round Architecture & Technical Design Review workflow governed by ReviewDock
  (~/.orca/cr-models.json): resolves per-workspace profiles with 3-tier inheritance, reads selected
  reviewer slots (including same-tool extra slots `<agent>__<n>`), per-slot model/effort/speed,
  split auto-fix/reviewer-fix policy with dispatch-frozen fixPlan, max review rounds gate, and
  generates independent persistent review reports in the active Orca client language (defaulting to English).
---

# ReviewDock `/cr` Multi-Agent Code Review Workflow

**Explicit-trigger only**: Run this workflow **only** when explicitly initiated by the user (clicking Start Review in ReviewDock, typing `/cr`, `$cr`, `/skill:cr`, or explicitly requesting a code review in the current turn). **Never** self-initiate an independent CR or spawn review workers automatically after completing coding tasks without user action.

When triggered by `/cr` (or `$cr`, `/skill:cr`), follow this workflow strictly.

## Language Policy

- **Default baseline**: English.
- **Follow the active Orca client language**: If the user's Orca client is configured to another language (any of Orca's 11 built-in UI languages: `en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) or the user writes in another language, write the review report and summary in that language.

## 1. Load Configuration, Resolve Workspace Profile & Reviewer Lineup

1. Read `~/.orca/cr-models.json` (if missing, prompt the user to open Orca's **ReviewDock** sidebar panel or fall back to the default single reviewer `codex`).
   - **Never write config files inside any target project Git directory.** All configuration lives centrally in `~/.orca/cr-models.json`.
   - **Fail closed on corrupted config**: If the JSON file is malformed or unreadable, stop dispatching, preserve the original file untouched, and ask the user to fix it before retrying.
2. **3-Tier Per-Workspace Profile Resolution (`workspaceProfiles`)**:
   - Global-shared fields (`presets`, `devinLaunchHook`) are always read from the top-level object; `agentOrder` and `primaryAgents` fall back to top-level when not overridden by a workspace profile (workspace profiles with extra slots persist their own `agentOrder` and `primaryAgents`).
   - Workspace-independent fields (`defaultAgent`, `reviewers`, `activePreset`, `agents`, `extraSlots`, `reviewMode`, `reviewPolicy`, `focus`) are resolved for the focused workspace in strict priority order:
     1. **Direct workspace match (`workspace`)**: match the canonical normalized workspace path (`realpath`, falling back to `workspaceId`) against `workspaceProfiles[workspaceKey]` (unless the entry carries `inheritGlobal: true`, which explicitly pins this worktree back to the top-level global default).
     2. **Same-repository inheritance (`repo-inherited`)**: if no direct match exists, resolve the repository key `repoKey` (canonical `git rev-parse --git-common-dir`, or workspace `projectId` / `<repoId>::` prefix) and pick the same-repo sibling profile with the newest `lastUsedAt` (tie-breaking on `updatedAt`). Pure reads never rewrite disk; a worktree-specific record is materialized only when the user edits settings or starts a review in that worktree.
     3. **Global default fallback (`global`)**: if neither layer matches, use the top-level global default fields.
3. Read the effective resolved fields:
   - `extraSlots?: Record<string, { id, baseAgent, label?, choice }>` — optional workspace-scoped extra reviewer slots for running multiple models of the same tool in parallel (`<baseAgent>__<n>`, `n` in `2..99`; capped at **3 extra slots per tool** — up to 4 instances including primary — and **12 extra slots total**);
   - `reviewers: ReviewerSlotId[]` — selected reviewer slot lineup (`0` to `N` slots, mixing primary `AgentId`s and extra slot IDs such as `antigravity` + `antigravity__2`; if `reviewers` is empty `[]` and the user did not explicitly name reviewers via `/cr <agent>`, stop and ask the user to select at least 1 reviewer in **ReviewDock** or specify reviewers explicitly instead of silently falling back to `codex`);
   - Per-slot model resolution: for a primary slot (`codex`, `antigravity`, `devin`, etc.), read `agents[baseAgent]`; for an extra slot (`<baseAgent>__<n>`), read `extraSlots[slotId].choice` (`model`, `effort`, and `speed` / `serviceTier` / `fast`, or `vendor` / `family` / `model` for Devin);
   - `reviewMode` (`"code"` | `"architecture"`, default `"code"`):
     - **Mandatory top-level spec header**: every skill-driven reviewer spec (`spec-<slotId>.md`) and coordinator spec MUST write a top-level header line before the first `## ` heading: `Review mode: architecture` for Architecture reviews and `Review mode: code` for Code reviews (never rely on body text or examples to convey mode).
     - `"code"` (default): standard single- or multi-round Code Review workflow governed by `reviewPolicy` and `fixPlan`.
     - `"architecture"`: **Architecture & Technical Design Review** mode — takes precedence over stored `autoFixAndReReview` / `fixWithReviewer` / `maxRounds` and Code scope rules; strictly **read-only** and **single-round (`maxRounds = 1`)** (freeze `fixPlan` to `{ executor: "none", reason: "architecture-mode" }`, never edit project files, never apply patches, never capture Git fix baselines, never trigger Round 2):
       - **Clean-repo friendly**: a clean Git working tree or clean branch never blocks review (`auto`, `uncommitted`, `branch`, and `last-commit` smoothly fall back to `architecture-baseline` when no diff exists; when uncommitted changes or diffs exist, treat changed design docs/RFCs/code as primary proposal artifacts grounded in repository architecture).
       - **Conversation proposal distillation (`proposal-brief.md`)**: when orchestrating from a reused focused conversation (`focused-chat` / `focused-terminal`), BEFORE dispatching sub-reviewers, atomically distill ONLY relevant technical architecture facts, goals, constraints, trade-offs, and workspace-relative RFC/design doc paths from the conversation into `<reportDir>/proposal-brief.md` (never writing inside the project workspace; strictly exclude secrets, tokens, credentials, and unrelated personal info/PII). Instruct every sub-reviewer to read `proposal-brief.md` if present alongside `focus` notes, design docs, and repository code.
       - **Architecture & Technical Design Severity Rubric** (replaces the code-only anti-ping-pong rubric):
         - **High (Blocking Design Flaw)**: broken security/trust boundary, unrecoverable data loss/corruption or split-brain consistency flaw, fatal scaling/concurrency/deadlock bottleneck, incompatible protocol/migration path with no safe rollback, or violation of a core requirement.
         - **Medium (Key Trade-off / Architectural Risk)**: unclear module ownership or tight coupling causing major maintenance/evolution cost, missing failure-mode/retry/idempotency/observability design, under-specified API/state contracts, or material over-engineering where a simpler design exists (must cite concrete failure scenarios or trade-offs).
         - **Low / Info (Advisory / Alternative Option)**: minor documentation polish, optional future-proofing, or alternative approaches worth considering.
       - **Structured report & coordinator synthesis (`architecture-brief.md`)**: each sub-reviewer keeps line-1 `reviewdock-summary` + fenced `reviewdock-findings` JSON (allowing `"line": 0` for system/document-level findings) and organizes Markdown into (1) Blocking Design Flaws & Risks, (2) Hidden Assumptions & Failure Modes, (3) Trade-offs & Alternative Approaches, and (4) Open Questions for Decision. The coordinator atomically writes its 3-section synthesis — (1) **Multi-Reviewer Consensus Risks** (2+ reviewers), (2) **Divergent Trade-offs & Route Disagreements** (with pros/cons), and (3) **Open Decisions Needed From You** — to `<reportDir>/architecture-brief.md` (and presents it in the final reply). Do **NOT** edit `review-summary.md` directly: ReviewDock owns `review-summary.md` (and `LATEST-SUMMARY.md`) and automatically embeds `architecture-brief.md` into it.
   - `focus` — optional per-workspace review focus text layered on top of the baseline scope;
   - `reviewPolicy.maxRounds` — maximum back-and-forth review rounds per task (`1–20`, default `3`);
   - `reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh`:
     - `true`: when reaching or exceeding `maxRounds` with zero unresolved Medium / High findings, allow passing (`PASS_WITH_NOTES`) and list remaining Low / Info notes for reference;
     - `false`: do not auto-pass (`NEEDS_SIGN_OFF`); require remaining low-priority items to be resolved or explicitly confirmed by the user;
   - **Orca Bot Workspaces (`botTargets` resolution & `bot-home-readonly`)**:
     - Detect a Bot workspace when the focused workspace is a local `folder` row with `project === "Bots"` or a concrete direct child directory under `~/.orca/bots/<botName>` (never the container `~/.orca/bots`, nested subdirectories, or symlinks).
     - Look up `botTargets[botWorkspaceId]` in `~/.orca/cr-models.json`:
       - **Target project selected**: if `botTargets[botWorkspaceId]` matches an available local project workspace (not `'__bot_chat__'`), resolve `workspaceProfiles` against that **target project** (never inherit parent Git repo profiles into Bot Home), keep coordinator orchestration in the Bot chat, and dispatch **every** sub-reviewer (and any follow-up verification or reviewer-fixer worker) explicitly into the target project via `--worktree <targetWorktreeSelector>` while **never** modifying `SOUL.md`, `MEMORY.md`, `bot.json`, or any file inside Bot Home.
       - **Bot chat only (`'__bot_chat__'`, unset, or target unavailable)**: fall back to `bot-home-readonly` without overwriting stored `botTargets` or stored Code policy. Freeze `fixPlan` to `{ executor: "none", reason: "bot-home-readonly" }`, single-round `1 / 1`, zero edits/patches/Git writes. Before dispatching sub-reviewers from a reused Bot chat, atomically distill relevant technical context into `<reportDir>/proposal-brief.md` with strict data minimization (zero secrets, tokens, credentials, unrelated personal memory, or PII; write strictly inside `<reportDir>`, never inside Bot Home).
   - **Split Auto-Fix Policy (`reviewPolicy.autoFixAndReReview` & `reviewPolicy.fixWithReviewer`) and Frozen `fixPlan`**:
     - `reviewPolicy.autoFixAndReReview` (new-install default `true`; legacy configs without this key inherit `allowDirectFixAndReReview` verbatim so an explicit `false` is never silently flipped; writes dual-sync `allowDirectFixAndReReview`): master switch for automatic fixing and regression re-review.
     - `reviewPolicy.fixWithReviewer` (default `false`; inactive when `autoFixAndReReview` is `false`, while preserving its stored toggle state): when enabled, delegates code fixes to a single frozen reviewer (`reviewers[0]`) instead of the original conversation.
     - At dispatch time, resolve and freeze a deterministic `fixPlan` (`executor: "origin" | "reviewer" | "none"`) and obey it strictly for the entire round (**never** run `git commit`, `git push`, `git reset --hard`, or switch branches):
       - **`executor: "none"` (`policy-off` | `no-origin-session` | `non-git` | `architecture-mode` | `bot-home-readonly`) — Hard Read-Only Mode (Zero Code Edits)**:
         - Applies whenever `isBotHomeOnly` is active (reviewing an Orca Bot chat/workspace itself via `'__bot_chat__'`, which strictly protects `SOUL.md`, `MEMORY.md`, `bot.json`, and all Bot Home files in single-round read-only mode), `reviewMode` is `"architecture"`, `autoFixAndReReview` is `false`, the target workspace is not a Git repository (no undoable patch safety net), or `fixWithReviewer` is `false` and no reusable original conversation (`focused-chat` / `focused-terminal`) exists.
         - **Never silently fall back to letting a reviewer edit code.** Do not modify project files, do not apply patches, and do not open follow-up review rounds automatically.
       - **`executor: "origin"` (`autoFixAndReReview: true`, `fixWithReviewer: false`, Git workspace, reusable original conversation)**:
         - **Single author across ALL rounds**: every background reviewer worker stays strictly **read-only** in every round. Only the reused original conversation agent triages findings and applies minimal surgical patches in the working tree (writing `fix-summary-<agent>.md` with `changedFiles` so ReviewDock captures `fix-origin.patch`).
         - **All configured reviewers** (even if one shares the same agent type as the original conversation) remain eligible to verify regressions in Round 2+.
       - **`executor: "reviewer"` (`autoFixAndReReview: true`, `fixWithReviewer: true`, Git workspace)**:
         - Freeze `reviewers[0]` (including its exact `slotId` and frozen model/effort) as the **single dedicated fixer** across all rounds so multiple reviewers never fight over edits. If a reused original conversation is orchestrating, it acts **strictly as read-only coordinator** and delegates fixes exclusively to the frozen reviewer slot (writing `fix-summary-<slotId>.md` with `changedFiles` so ReviewDock captures `fix-reviewer-<slotId>.patch`).
         - **Peer regression verification**: when 2+ reviewer slots are configured (even two different models of the same tool), only the **other** independent peer slots verify fixes in Round 2+ (never letting the fixer slot verify its own patch). When only 1 reviewer slot is configured (`single-reviewer-direct` or single-reviewer orchestrated), that reviewer applies minimal fixes, runs tests, self-checks its net diff, and closes without opening another round.
     - **Shared Anti-Ping-Pong Convergence Guardrails (whenever `fixPlan.executor !== "none"`)**:
       1. **High / Medium only**: ONLY confirmed objective **High / Medium** defects (with concrete trigger path & failure consequence) trigger fixes and another review round. **Low / Info** items are strictly advisory — list them in the final summary and pass without starting another round.
       2. **Round 2+ Strict Convergence Lock**: from Round 2 onward, reviewers verify ONLY whether prior High/Medium issues were fixed and whether the incremental patch introduced new objective High/Medium regressions — **never** ask reviewers to re-scan the full baseline diff or dig into pre-existing untouched code, never block on coding style or alternative designs, and prefer reusing the existing Codex review session (`orca orchestration send --to dispatch:<id>`) for follow-up rounds instead of spawning a brand-new Codex session every round.
       3. **Oscillation & Hard-Stop Circuit Breaker**: if reviewers directly contradict each other on the same file/design, if Round `R >= 2` blocking (`High + Medium`) count does not strictly decrease compared to Round `R - 1` (`count[R] >= count[R-1]`) or recurs on previously patched files, OR if `R >= maxRounds` with blockers still open, **halt the auto-fix loop immediately** (`halted`) — never automatically launch Round `maxRounds + 1` — and present the remaining blockers to the user for human decision.
   - `reviewPolicy.autoCloseCompletedSessions` (default `true`):
     - `true`: launch coordinator-managed sub-reviewers via `orca orchestration worker-start` **without `--keep-open`**; after reports and concise summaries (`review-summary.md`, `LATEST-SUMMARY.md`, `HISTORY.md`) are persisted on disk, release finished sub-reviewers (`orca orchestration worker-release --dispatch <id>`) and perform strict multi-factor native session cleanup (Devin deletes temporary review sessions via `devin rm --force`; Codex archives recoverably via `codex archive <uuid>`), while always preserving the coordinator conversation;
     - `false`: pass `--keep-open` to every `orca orchestration worker-start` command, do **not** call `worker-release` on finished sub-reviewers, and **skip all native Devin/Codex session cleanup** while still persisting all summary and history documents.
   - `reviewPolicy.reviewScope` (`auto` | `uncommitted` | `branch` | `last-commit` | `full-repo`, default `auto`; in `"architecture"` mode, clean repos fall back to `architecture-baseline` instead of blocking):
     - `auto`: prefer branch changes vs baseline, else uncommitted changes, else latest commit on a clean main branch;
     - `uncommitted`: working-tree changes only;
     - `branch`: current branch vs default baseline branch plus working tree;
     - `last-commit`: latest commit (`HEAD~1..HEAD`) only;
     - `full-repo`: audit the entire repository source code (auto-skip `.gitignore` entries, dependencies, build/cache artifacts, and binary/media files), works for both Git and non-Git project directories.
4. **Lineup Precedence & Substitution Policy**:
   - Precedence: **explicitly named reviewers** > **configured `reviewers`** > **explicitly user-authorized substitutes**.
   - Track and report all three sets in the run summary and reports: `expected`, `actual`, and `failed`.
   - If a reviewer is unavailable (not installed, not signed in, or fails to launch): **preserve completed reports from all other reviewers**, keep the run marked incomplete while any expected report is missing, and **never silently substitute** another agent without explicit user authorization.

## 2. Target Workspace, Review Scope & Artifacts

1. Launch independent review workers in the focused workspace strictly according to the frozen `fixPlan`:
   - In every orchestrated audit phase (and whenever `fixPlan.executor === "none"`), every reviewer worker is strictly **read-only**.
   - Code edits are permitted **only** by the single frozen executor (`fixPlan.executor === "origin"` in the original conversation, or `fixPlan.executor === "reviewer"` by `fixPlan.slotId` / `fixPlan.agent`) on a Git workspace — and **always** forbid `git commit`, `git push`, `git reset --hard`, or branch switching.
   - **Per-Slot Dispatch, Tool-Specific Flags & Multi-Devin Serialization**: dispatch each slot with `--agent <baseAgent>` and isolated `spec-<slotId>.md` + `dispatch-<slotId>.out`, passing only the CLI flags each tool actually supports:
     - `codex`, `claude`, `antigravity`, `pi`: pass frozen `--model` (when not `default`) and `--effort` (when set);
     - `cursor`, `opencode`: pass frozen `--model` (when not `default` / `auto`), and **omit `--effort`** (unsupported by these tools);
     - `mimo-code`: **omit both `--model` and `--effort`** (follows MiMo Code client configuration);
     - `devin`: **omit both `--model` and `--effort`** and rely on ReviewDock's slot-bound `agent.launch.before` Hook (`DEVIN_MODEL`); when 2+ Devin slots with different models are in the same batch, launch those Devin slots **serially** (wait for each `worker-start` receipt before starting the next Devin slot, while keeping non-Devin slots parallel) so `DEVIN_MODEL` never cross-contaminates across slots.
2. Always preserve the full baseline review scope (optional focus notes narrow attention on top of — never replace — the baseline scope):
   - **Full repository (`full-repo`)**: audit the entire repository source code, configuration, and tests (not limited to any Git diff), while automatically skipping `.gitignore`-ignored entries, dependency directories (`node_modules/`, `vendor/`, `.venv/`), build/cache artifacts (`dist/`, `build/`, `out/`, `target/`, `.next/`, `.cache/`), binary/media files, and symlinks pointing outside the repository. On Round 2+ in auto-fix mode, keep the strict regression-only convergence lock instead of re-scanning the entire repo.
   - **Git repositories (`auto` / `branch` / `uncommitted` / `last-commit`)**: record the mainline baseline (`origin/main`, `main`, etc.), `merge-base`, current `HEAD`, all commits and net diff in `merge-base..HEAD`, plus staged, unstaged, and untracked changes according to `reviewScope`.
   - **Non-Git directories**: review project source code, configuration, and tests inside the target directory while skipping dependency caches, build artifacts, and symlinks pointing outside the directory (auto-fix always downgrades to read-only `non-git`).
3. Save each reviewer slot's independent persistent Markdown report under `~/.orca/cr-reports/<project>/<runId>/<slotId>-review.md` (e.g. `codex-review.md`, `antigravity-review.md`, `antigravity__2-review.md`) without overwriting existing runs, and instruct each reviewer to include:
   - Line 1 machine-readable header so **ReviewDock** updates live round progress and issue counts accurately:
     `<!-- reviewdock-summary {"round":1,"verdict":"PASS|PASS_WITH_NOTES|BLOCKED","high":0,"medium":0,"low":0,"info":0} -->`
   - A fenced ` ```reviewdock-findings ` JSON array (`[{"severity":"high|medium|low|info","file":"relative/path.ts","line":42,"title":"..."}]`) so ReviewDock can deduplicate overlapping findings across reviewers (including cross-model `2x` consensus across slots of the same tool) and enable one-click `file:line` editor jumps.
   - **Role-Based Patch Snapshots & Legacy Compatibility**: whenever the frozen fixer modifies a Git workspace (and declares `changedFiles` in `fix-summary-<slotId>.md` or on stop), ReviewDock captures an isolated rollback patch via a throwaway `GIT_INDEX_FILE` (never touching `.git/index` or commits):
     - `fix-origin.patch` for `origin` fixes;
     - `fix-reviewer-<slotId>.patch` for `reviewer` fixes;
     - Legacy `fix-<agent>.patch` snapshots from earlier versions remain fully readable for one-click Undo and Reapply.
4. **Structured Coordinator State (`coordinator-state.json`, schema v1)**:
   - Whenever acting as a coordinator (including Round 2+ follow-up directories), atomically write `<reportDir>/coordinator-state.json` (write to a temp file in the same directory and rename) at each key lifecycle checkpoint so ReviewDock reconciles deterministic state without guessing from logs:
     - **After dispatching workers**: set `schemaVersion: 1`, `runId`, `round`, `maxRounds`, `projectDir`, optional `previousRunId`, `phase: "collecting"`, `expectedReviewers`, optional `expectedSlots` (listing every slot ID when extra slots are active), `dispatches: [{ agent, slotId?, dispatchId, handle, workerMode, orchestrationRunId, status }]`, and `updatedAt`.
     - **In hard read-only mode (`fixPlan.executor === "none"`)**: once all expected reports arrive, update `phase: "completed"` and stop without writing fix or next-round fields.
     - **In auto-fix mode (`fixPlan.executor !== "none"`)**: after triage / fix decision, update `phase` (`"fixing" | "skipped" | "halted" | "completed"`), `decision` (`"fixed" | "skipped" | "halted" | "blocked"`), optional `reason`, and `fixSummaryPath` (relative to `<reportDir>`). When opening a Round 2+ directory, update the current round's `coordinator-state.json` with `phase: "verifying"` and `nextRoundDir: "<next-round-dir-name>"`, and write a fresh `coordinator-state.json` inside the new round directory referencing `previousRunId: "<prev-runId>"`.

## 3. Round Counting & Quality Gate

- **The first pass counts as round 1**; each completed **fix → re-review** cycle increments the round counter by 1.
- **Missing reports keep the run incomplete** (`INCOMPLETE`) and must not pass.
- **User-stopped runs conclude `STOPPED`**: any partial report written after `stopRequestedAt` preserves its parsed defect counts for visibility but must never flip a stopped run to `PASS`.
- **Any unresolved Medium / High finding always blocks** (`BLOCKED`) regardless of the round count — it must never auto-pass. However, once the run reaches `maxRounds` or trips the oscillation/non-convergence circuit breaker (`R >= 2` with blocking count not strictly decreasing or recurring on previously patched files), **stop automatic fix/re-review immediately** (`halted`) without launching Round `maxRounds + 1`, summarize the remaining blockers, and hand the decision to the user.
- When reaching or exceeding `maxRounds` with zero unresolved Medium / High findings:
  - If `allowPassAtMaxRoundsWithoutMediumOrHigh` is `true`: pass without blocking and clearly list remaining Low / Info notes for the user's reference (`PASS_WITH_NOTES`).
  - If `allowPassAtMaxRoundsWithoutMediumOrHigh` is `false`: do not auto-pass (`NEEDS_SIGN_OFF`); require all remaining items to be resolved or explicitly confirmed by the user.

## 4. Aggregation, Persistent Summary & Session Cleanup

- For every completed round (and after any fix steps finish), persist a **concise, high-signal** summary document (`~/.orca/cr-reports/<project>/<runId>/review-summary.md`) and update the project's rolling ledger (`~/.orca/cr-reports/<project>/HISTORY.md` + `LATEST-SUMMARY.md`) — without dirtying the project's Git working tree — recording the round, canonical gate verdict, per-slot verdicts distinguished by model name when multiple slots share a tool, deduplicated High/Medium/Low findings (including cross-model `2x` consensus across same-tool slots) with file paths, fix outcomes, and links to every individual report (`<slotId>-review.md`, `fix-summary-<slotId>.md`).
- **Session Lifecycle (`autoCloseCompletedSessions`)**:
  - When `autoCloseCompletedSessions` is `true` (default): launch sub-reviewers via `orca orchestration worker-start` **without `--keep-open`** (never bare `orca agent launch` from a chat coordinator). After reports and `review-summary.md` are verified on disk, release settled workers (`orca orchestration worker-release --environment local --dispatch <dispatch_id> --json`); ReviewDock then performs strict worker-exclusive native cleanup (Devin `rm --force`, Codex recoverable `archive`, unconditionally sparing the coordinator and unrelated user chats).
  - When `autoCloseCompletedSessions` is `false`: launch every sub-reviewer with `--keep-open`, skip `worker-release`, and skip all native Devin/Codex session cleanup.
  - Never close the user's own reused coordinator conversation (or the sole result conversation).
- Always report the canonical gate verdict (`PASS` / `PASS_WITH_NOTES` / `NEEDS_SIGN_OFF` / `BLOCKED` / `INCOMPLETE` / `STOPPED`), `round / maxRounds`, and the paths to `review-summary.md` and individual reports.
