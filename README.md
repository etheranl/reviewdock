<div align="center">
  <img src="assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Multi-Agent Code Review Workbench for Orca</strong></p>
  <p>
    <strong>English</strong> ·
    <a href="docs/README.zh-CN.md">简体中文</a> ·
    <a href="docs/README.zh-TW.md">繁體中文</a> ·
    <a href="docs/README.ja.md">日本語</a> ·
    <a href="docs/README.ko.md">한국어</a> ·
    <a href="docs/README.es.md">Español</a> ·
    <a href="docs/README.fr.md">Français</a> ·
    <a href="docs/README.pt.md">Português</a> ·
    <a href="docs/README.ru.md">Русский</a> ·
    <a href="docs/README.tr.md">Türkçe</a> ·
    <a href="docs/README.de.md">Deutsch</a>
  </p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock">Orca Plugin Page</a> ·
    <a href="CHANGELOG.md">Changelog</a> ·
    <a href="LICENSE">MIT License</a>
  </p>
  <img src="assets/cover.png" alt="ReviewDock Cover" width="100%" />
</div>

---

**ReviewDock** is a local-first sidebar and status-bar workbench for [Orca](https://orca.dev). Pick 1–N reviewers across 8 AI agents, tune models and reasoning effort in one place, enforce a max-round quality gate, and launch parallel read-only audits against your focused workspace — with zero external network calls, zero proxies, and automatic alignment with Orca's UI language and theme.

## Quick Start

1. **Install ReviewDock**:
   - **CLI**:
     ```bash
     orca plugin install etheranl/reviewdock
     ```
   - **Orca UI**: Open **Settings → Plugins → Add plugin → From a Git URL…** and enter `https://github.com/etheranl/reviewdock` (or install from the [Orca Plugin Page](https://orca.dev/plugins/etheranl/reviewdock)).
   *(Before enabling any code plugin, Orca shows its exact capabilities and prompts for confirmation via `--approve <fingerprint>`.)*
2. **Open the panel**: Click `ReviewDock` in Orca's status bar (or run `ReviewDock: Toggle Panel` from the Command Palette).
3. **Choose your lineup**: Pick a preset (`Fast` / `Balanced` / `Deep`) or customize models, reasoning effort, and selected reviewers.
4. **Start a review**:
   - Click **Start Review** to launch all selected reviewers (including **Codex**) immediately in parallel against your focused workspace, writing independent Markdown reports to `~/.orca/cr-reports/`.
   - *(Optional)* Type `/cr` in a project chat (with [`skills/cr/SKILL.md`](skills/cr/SKILL.md) installed) when you want an AI coordinator to run a multi-round **review → fix → re-verify** loop.

## Key Features

- **Active Chat Reuse & Native Orca Orchestration**: Reuses your open, active native Orca Chat (`orca agent send`, Orca `1.4.287+`) or focused running agent terminal (0 extra tabs!) — and falls back smoothly to a single Orca coordinator on older hosts or empty workspaces — to dispatch all 8 reviewers (including **Codex** and **Devin**) natively via **Orca Orchestration** (`orca orchestration worker-start`). Orca respects your Chat/CLI preferences and automatically releases finished reviewer workers, while keeping your own conversation intact.
- **Per-Project / Worktree Independent Profiles**: Automatically saves reviewers, models/efforts/speeds, presets, review policy, and per-worktree review focus independently for each project worktree — stored centrally in `~/.orca/cr-models.json` without ever dirtying any target Git repository. Uses 3-tier resolution (**current worktree override → newest same-repo sibling inheritance (pure read-only until edited/launched) → global default**), with a compact top profile bar for one-click **Set global** and **Reset default**.
- **2-Mode Review Switch (`Code` / `Architecture`)**: Switch cleanly between **Code** review and **Architecture** & technical design review (persisted per workspace with 3-tier inheritance). In **Architecture** mode, clean Git working trees never block review (automatically falling back to repo architecture + chat proposal), reused coordinator chats distill proposals into `<reportDir>/proposal-brief.md` before dispatching parallel reviewers, and **both `autoFix` and `fixWithReviewer` toggles are supported** (target-aware modification: edits code/docs with undoable `fix-*.patch` in code repos, or revises `proposal-brief.md` / `round-<r>/revised-proposal.md` for conversation proposals; only `bot-home-readonly` remains strictly 1-round read-only).
- **Orca Bots Area Support**: Invoke ReviewDock directly from any Orca Bot chat to review the **current conversation** with zero extra setup (`bot-home-readonly` — strictly single-round and read-only, distilling conversation context into `proposal-brief.md` while keeping `SOUL.md`, `MEMORY.md`, `bot.json`, and all Bot Home files strictly protected).
- **5-Tier Review Scope & Live Preview**: Pick **Auto** (default), **Uncommitted**, **Branch** (vs Base), **Last commit**, or **Full repo** right above the launch button with a live resolved-scope and fix-executor preview. Smart **Auto** resolves feature branches to `merge-base..HEAD`, dirty mainlines to working-tree changes, and clean mainlines to `HEAD~1..HEAD`; **Full repo** audits the entire repository source across Git and non-Git folders while auto-skipping `.gitignore` entries, dependencies, build caches, and binary files.
- **Built-In In-Orca Markdown Report Reader**: Click **Summary**, **Reports**, or any finished reviewer row to read `review-summary.md`, individual `<agent>-review.md` reports, fix summaries, and `HISTORY.md` right inside ReviewDock with document tabs and clickable `file:line` editor jumps.
- **Per-Finding Ledger (`findings-ledger.json`), Stable `RD-NNN` IDs & Inline Panel Triage**: Parses structured `reviewdock-findings` JSON (with optional `evidence` and Markdown fallback), assigns deterministic cross-round `issueId`s (`RD-001`, …) via `<reportDir>/findings-ledger.json` and synchronous `<reportDir>/prepare-triage.mjs`, flags blocking findings lacking `evidence` with a **No evidence** badge, tracks three orthogonal state dimensions (`validity`, `disposition`, `verification`), merges duplicates with consensus badges (`2x`), and lets you click any `file:line` chip to jump to Orca's editor or triage each item inline (**Fix** / **Reject** / **Accept risk** with optional reason, persisted immediately across managed and external runs).
- **Optional Lead Reviewer Full Curation Gate & Live Compact Pipeline Diagram**: Designate an optional single **Lead Reviewer** (`★ Lead`, persisted per workspace with 3-tier inheritance; auto-cleared when unselected/removed; skipped automatically for single-reviewer runs) directly on any selected reviewer card (including extra slots like `codex__2`), with an ultra-compact live role pipeline strip (`Reviewers → [★ Lead →] Fix / Read-only`) right in the panel that updates reactively as you change reviewers, Lead, mode, or fix policy. The Lead participates in Round 1 independent review (strict O8 isolation) and peer cross-review, then runs a **strictly read-only Lead Curation & Confirmation pass** (reusing its live session with automatic model/hook-preserving fallback) — **re-merging** duplicate/symptom findings into canonical root causes (`merged`/`mergedInto` with source absorption and fail-closed cycle/target validation), **re-ranking** execution priority (`#1`, `#2`, … via `rank`/`priorityOrder` across ledger, summaries, panel, and fix queues), **auditing & verifying** against real source code (plus auditing Round 2+ `git diff` / `fix-*.patch` edits to catch unreasonable or regression-inducing fixes), **re-rating** severity (both upgrades into and downgrades out of auto-fix, preserving `originalSeverity`), and **pruning** false positives as well as unreasonable, over-engineered, or out-of-scope suggestions (`rejectionCategory`), failing closed as `INCOMPLETE` if confirmation is missing or invalid; in Architecture mode, it produces the consolidated, priority-ranked **Lead-Confirmed Final Architecture Optimization Recommendation** with an explicit **Pruned / Rejected Proposals** section.
- **Same-Tool Multi-Model Parallel Review Slots (`+` Extra Copies)**: Click `+` on any agent card to spin up workspace-scoped extra slots (`<agent>__2`, up to 4 instances per tool / 12 extra slots total) so a single tool (e.g. **Antigravity** running **Claude Opus** alongside **Gemini**) can cross-review in parallel with independent models, reasoning efforts, speeds, reports (`<slotId>-review.md`), and cross-model `2x` deduplicated consensus. Multi-Devin batches serialize `worker-start` launches automatically to prevent `DEVIN_MODEL` cross-contamination.
- **8 AI Agents, Live Local Catalog Discovery (`z1:` Zstd + Devin Fallback)**: Supports **Codex**, **Devin** (Vendor → Family → Reasoning Effort three-stage picker, single-model without Fusion, automatic `DEVIN_MODEL` hook, live Devin Desktop cache with Orca `orca-cache` fallback), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code**, and **OpenCode** — transparently decoding modern Orca `agent-model-catalog.db` `z1:` Zstd-compressed rows across macOS, Linux, and Windows.
- **English Baseline, Follows Orca's 11 Languages**: Defaults to English and automatically follows Orca's `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) for the sidebar, status bar, commands, and generated review reports. Supports `REVIEWDOCK_UI_LOCALE=<locale>` overrides.
- **Deterministic Quality Gate, Verification, Coverage & One-Click Sign-Off**: Set `maxRounds` (`1–5` in the panel stepper; saved config values up to `20` still apply) and toggle **Auto-pass Low-only** independently (applies on every round). Unresolved **Medium / High** findings always block; unparsed non-blocked reports and Round 2+ reports omitting required `reviewdock-verification` entries fail closed as `INCOMPLETE` (`unparsedReport` / `missingVerification`, without falsely tripping the convergence circuit breaker); non-convergence-locked **Full repo** runs track `reviewdock-coverage` and cap clean passes with incomplete/undeclared coverage to `PASS_WITH_NOTES`; author/fixer false-positive dismissals (`skipped`) or Round 2+ disputed items settle at `NEEDS_SIGN_OFF` with an inline **Approve & Pass** bar (and Round 2+ dispute withdrawals require verified `evidence`); user per-finding rejections or accepted risks settle to `PASS_WITH_NOTES` while preserving full audit notes; convergence-locked Round 2+ summaries report verified blocker progress (`n / N`), per-reviewer reported/unique-confirmed counts, and single-reviewer unverified fix notices. ReviewDock's `review-summary.md` is the single authoritative verdict source.
- **Manual Continuation — Writable `+1` Fix & Re-Review AND Read-Only Owner-Note Next Round (Both Modes)**:
  - **Writable auto-fix (`autoFix = true`, Code & Architecture)**: ReviewDock still hard-stops automatically at `maxRounds`. When a settled or halted run with writable auto-fix still has actionable **High / Medium** blocking findings remaining (honoring user triage and Lead curation; never shown in `bot-home-readonly`), an inline **Fix & re-review +1 round** button (`cr.continueFixAndReReview`) extends **only that run's** `maxRounds` in `run-meta.json` by `+1` without touching `~/.orca/cr-models.json`, preserves the same `runDir`, `findings-ledger.json` (`RD-NNN` IDs, user decisions, Lead curation), and prior `fix-*.patch` files for LIFO undo, runs strictly one scoped cycle in `round-<N+1>/`, and hard-stops again.
  - **Read-only pause & manual next round (`autoFix = false`, Code & Architecture)**: After Round `r` settles read-only without modifying repository files, ReviewDock pauses for owner inspection and displays a compact optional **owner note input** + **Continue to Round `r+1`** button (`cr.continueNextRound`). Clicking it leaves `~/.orca/cr-models.json` untouched, persists any optional note (`<= 16 KiB`) safely to `round-<r+1>/owner-notes.md` (`0o600`, never injected into shell commands), re-snapshots the workspace state (capturing manual edits made while paused), preserves `findings-ledger.json` (`RD-NNN` IDs & user decisions), and runs Round `r+1` read-only before pausing again (repeatable `R1 → R2 → R3 → …`).
- **Retry Missing Reviewers Only & Skip-to-Settle**: When a round finishes `INCOMPLETE` or `STOPPED`, clicking **Retry missing (n)** copies valid same-round reviewer reports (plus `proposal-brief.md`, Round 2+ convergence context, original elapsed times, and your per-finding triage decisions) into a fresh immutable run and re-dispatches **only** failed, missing, unparsed, missing-verification, or model-changed reviewers — with a compact **Retry all** fallback, **Carried** badges in progress rows/tabs/summaries, automatic full-rerun fallback if workspace code changes, and zero-session **Settle valid** completion if you uncheck failed reviewers to skip them.
- **Unified Single-Round Architecture Model (`1 Round = Independent + Peer Cross-Review + Lead`)**: Every reviewer independently performs a **complete, balanced architecture & technical design review** under the same unified full rubric (no per-slot lens division). Inside **ONE Round `r`**, multi-reviewer Architecture runs execute **Sub-phase `r.1` parallel independent review** (strict O8 isolation) → **Sub-phase `r.2` parallel intra-round peer cross-review** (`<slotId>-cross-review.md`, reading peers' `r.1` reports while maintaining O8 isolation within `r.2`, reusing live sessions where available — never consuming Round 2!) → **Sub-phase `r.3` Lead curation & decision** (when Lead is set; single-reviewer runs skip `r.2`/`r.3`). With `autoFix = true`, approved changes (code/docs or proposal revisions) are applied and Round `r+1` (full `independent + cross-review + Lead`) verifies them up to `maxRounds`; with `autoFix = false`, the run pauses cleanly after Round `r` for owner inspection and optional continuation (legacy v1.6.2 artifacts remain 100% readable).
- **Split Auto-Fix & Reviewer-Fix Controls, Anti-Ping-Pong Guardrails & Role-Named Patch Undo**:
  - **Auto-fix & re-review** (new-install default **on**; existing configs with explicit `false` stay read-only on migration) lets **only your reused current conversation** apply minimal surgical fixes on a Git workspace while all background reviewers stay strictly read-only. If no reusable original conversation exists or the workspace is non-Git, the run cleanly downgrades to read-only (never silently letting reviewers edit code), with a live **Fixer Preview** badge right below the toggles.
  - Sub-toggle **Fix with reviewer** (default **off**; disabled while keeping its saved state when the master toggle is off) runs parallel read-only audit first, then dispatches only reviewer slots that own confirmed High/Medium blockers strictly **sequentially** (consensus findings owned only by the first proposer; each fixing slot captures its own isolated `fix-reviewer-<slotId>.patch`) before Round 2+ regression verification; with a single selected reviewer, allows direct single-reviewer self-fix while displaying a **"Fix was not independently re-verified"** notice.
  - Never auto-commits, pushes, or switches branches. Enforces High/Medium-only triggers, Round 2+ strict regression convergence lock, oscillation/non-convergence circuit breaker (`Paused · decide`), and guarded one-click **Undo / Reapply** using role-named patch snapshots (`fix-origin.patch` / `fix-reviewer-<agent>.patch`, backward-compatible with legacy `fix-<agent>.patch`).
- **Immediate Stop Convergence, Worker Release & Strict Native Session Cleanup**: Clicking **Stop** chains `orca orchestration worker-stop` + `worker-release` (and `--interrupt` for focused terminal coordinators), enforces bounded stop convergence, captures partial mid-fix patches for Undo, and guarantees post-stop partial reports conclude `STOPPED` (never falsely `PASS`). When **Auto-close sub-review sessions** is enabled (default), finished sub-reviewers are released and matched by strict worker-exclusive multi-factor fingerprints (`spec-<agent>.md`, `taskId`, or non-coordinator worker UUID) for native cleanup — **Devin** removes temporary review sessions (`rm --force`), **Codex** performs recoverable `codex archive <uuid>` only, and coordinator/user sessions are unconditionally spared. Disabling auto-close passes `--keep-open` and skips all cleanup.
- **Concise Persistent History Docs**: Automatically persists a concise per-run `review-summary.md`, `LATEST-SUMMARY.md`, and rolling 50-run `HISTORY.md` under `~/.orca/cr-reports/` (never dirtying your Git working tree) so review context is never lost after tabs auto-close.
- **Native UI & Local-First Safety**: Adapts to Orca dark/light `--orca-*` tokens, supports drag-and-drop and keyboard reordering (`↑`/`↓`/`←`/`→`), enforces strict local workspace isolation, tracks launches idempotently, and writes `~/.orca/cr-models.json` with exclusive `.lock` + SHA-256 compare-and-swap (fail-closed on corruption). Zero CDNs, zero telemetry, zero proxies.

## Screenshots

<p align="center">
  <img src="assets/screenshot-dark.png" alt="ReviewDock Dark Theme" width="49%" />
  <img src="assets/screenshot-light.png" alt="ReviewDock Light Theme" width="49%" />
</p>

## Supported Agents & Launch Capabilities

| Agent | Orca Dispatch Channel | Model | Reasoning Effort | Speed Variant | Notes |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal CLI (`serviceTier`) | Discovered from local Orca catalog; Fast injects `-c service_tier=priority` via `agent.launch.before` for Terminal CLI launches (native Chat follows client settings) |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Via model ID | ✅ | Sets `DEVIN_MODEL` automatically via `agent.launch.before` hook |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Discovered from local Orca catalog |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Via variant ID | Standalone Fast mode follows Claude client settings |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Supports `auto` and explicit model IDs |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Maps effort to Pi `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Uses `default` or explicit model ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | Model & speed follow MiMo Code client settings |

## Commands & Optional `/cr` Multi-Round Skill

Open the Orca Command Palette and search **ReviewDock**:
- `ReviewDock: Toggle Panel` — open or close the sidebar panel (also bound to the status bar item)
- `ReviewDock: Start Workspace Review` — launch a read-only review for the focused workspace
- `ReviewDock: Refresh Model Catalog` — re-read local Orca & Devin caches and UI locale

Install the optional `/cr` multi-round chat skill (works even without cloning the repo):
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.6.2/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## Configuration & File Locations

| Path / Variable | Purpose |
| --- | --- |
| `~/.orca/cr-models.json` | Persistent ReviewDock configuration (global defaults, per-worktree `workspaceProfiles` with independent focus, `leadReviewer`, `extraSlots`, models/efforts/speeds, presets, layout, round gate & fix policy). |
| `~/.orca/cr-reports/<project>/<runId>/` | Isolated per-run metadata (`run-meta.json`), findings ledger (`findings-ledger.json`), synchronous triage script (`prepare-triage.mjs`), review specs (`spec-<slotId>.md`, `spec-lead-<slotId>.md`), reports (`<slotId>-review.md`, `lead-confirmation.md`), concise summary (`review-summary.md`), and role-named rollback snapshots (`fix-origin.patch`, `fix-reviewer-<slotId>.patch`, plus legacy `fix-<agent>.patch`). |
| `~/.orca/cr-reports/<project>/HISTORY.md` | Idempotent rolling 50-run review ledger alongside `LATEST-SUMMARY.md` (never modifies your Git repository). |
| `REVIEWDOCK_UI_LOCALE` | Optional environment override (e.g. `en`, `zh`, `zh-Hant`, `ja`, `ko`, `de`) to pin a specific language. |

## Permissions & Privacy

ReviewDock runs as an Orca `trusted-worker` plugin and declares five capabilities in `orca-plugin.json`:
- `workspace:read` — reads the focused workspace identity and local workspace list so reviews target the exact project.
- `workspace:write` — toggles Orca's right sidebar when clicking the status bar item and performs UI actions such as jumping to review findings in the editor.
- `agent:read` — inspects active workspace agents and conversations to reuse your existing chat and track review progress.
- `agent:launch` — launches coordinator sessions or reviewer agents natively through Orca.
- `terminal:send` — delivers review instructions and stop signals to reusable running agent terminals or conversations.

### Auto-close sub-review sessions (enabled by default)
- When enabled, ReviewDock releases finished sub-reviewers, **permanently deletes** matching ReviewDock Devin CLI sub-review sessions (`devin rm --force`), and recoverably **archives** matching Codex sub-review sessions (`codex archive`, never calling `delete`).
- To match only ReviewDock-launched sub-reviewers (strictly by worker-exclusive fingerprints: `spec-<slotId>.md`, `taskId`, and worker session UUID — never plain report directories or report paths), the plugin performs **local read-only** reads of Devin's `sessions.db` (chat text) and Codex rollout files under `~/.codex/sessions`. No data is ever uploaded, and your coordinator conversation and unrelated user sessions are always preserved. Disable the toggle to pass `--keep-open` and skip all native cleanup.

### Local read-only caches & state files
- For model discovery and multi-chat focus disambiguation, ReviewDock performs local read-only reads of Orca's `agent-model-catalog.db`, Orca's `profile-state.db` (extracting only `uiLanguage` and the `workspaceSession` active-tab fields via SQLite `json_extract`), Devin Desktop's `acp-messages` metadata, and local `devin models list` CLI output when no Desktop cache is present. ReviewDock makes zero hidden outbound network requests, telemetry calls, or proxy changes.

### Launch hooks (`agent.launch.before`: `DEVIN_MODEL` & Codex `-c service_tier`)
- **Codex `Fast` (`serviceTier`) terminal hook**: When a Codex reviewer slot selects **Fast** (off by default) on a model advertising `serviceTier`, ReviewDock injects `-c service_tier=priority` (or the model's advertised tier) into the Codex CLI command **only during an active ReviewDock run in that workspace**. It never modifies ordinary non-ReviewDock Codex launches, never edits `~/.codex/config.toml`, and only applies to **Terminal CLI** launches (Orca native Chat sessions do not invoke `agent.launch.before`).
- **Devin `DEVIN_MODEL` — Apply to new terminals off (default, `devinLaunchHook: false`)**: ReviewDock injects the selected `DEVIN_MODEL` for ReviewDock-initiated Devin reviews and for Devin launches in a workspace **while an active ReviewDock Devin review is running** (because Orca launches `devin acp` and delivers prompts later over ACP, so the launch command line alone cannot distinguish them). Launches that explicitly pass `--model` or reference an unrelated spec path are left untouched.
- **Devin `DEVIN_MODEL` — Apply to new terminals on (`devinLaunchHook: true`)**: Sets `DEVIN_MODEL` on all official `devin` launches in that workspace that do not explicitly pass `--model`. It never modifies global agent configs or injects proxies. **Deprecated**: this toggle will be removed in a future version; configurations that already have it enabled keep working until then.

## FAQ

- **When should I use Start Review vs `/cr`?**  
  Click **Start Review** in the sidebar to launch all selected reviewers (including Codex) directly in parallel with one click. Type `/cr` in a project chat (with the optional skill installed) when you want a coordinator agent to run an automated multi-round **review → fix → re-verify** loop.
- **How do I change the panel and report language?**  
  ReviewDock defaults to English and automatically follows **Orca Settings → Language** across all 11 built-in languages. After switching Orca's language, click the top-right refresh button (or reopen the panel).
- **A newly added model in Orca or Devin isn't listed yet.**  
  Click the refresh icon at the top right (or run `ReviewDock: Refresh Model Catalog`) to rescan local caches.

## Development & Testing

```bash
orca plugin validate .          # Validate manifest, capabilities, and assets
orca plugin test .              # Run full isolated test suite (including Chromium CSP DOM tests)
orca plugin dev watch .         # Live-reload inside Orca while developing
orca plugin release-entry . --json
```

## License

[MIT](LICENSE) © [etheranl](https://github.com/etheranl)
