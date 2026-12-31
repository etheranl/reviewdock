<div align="center">
  <img src="assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Run Codex, Claude, Gemini, Devin &amp; Cursor together to review your code and plans in Orca — catch real bugs, confirm fix plans, apply reversible patches, 100% local.</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>Open in Orca →</strong></a> ·
    <a href="CHANGELOG.md">v2.3.1 Changelog</a> ·
    <a href="LICENSE">MIT License</a> ·
    <span>11 Languages</span>
  </p>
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
  <img src="assets/cover.png" alt="ReviewDock v2.1.1: Run Codex, Claude, Gemini, Devin &amp; Cursor together in Orca — catch real bugs, confirm fix plans, and apply reversible patches locally" width="100%" />
</div>

---

## Why ReviewDock?

- **Catch Blind Spots Across 8 AI Agents**: Run parallel independent audits across **Codex**, **Claude**, **Antigravity (Gemini/Claude)**, **Devin**, **Cursor**, **Pi**, **OpenCode**, and **MiMo Code** — with automatic channel-latest model tracking, same-tool multi-model extra slots (`+`), and `2x` deduplicated consensus.
- **Unified Code & Architecture Review — Zero-Toggle Automatic Convergence**: Every review inspects **both concrete implementation bugs and architectural/design quality** across 6 scopes (`Auto`, `Uncommitted`, `Last commit`, `Branch`, `Full repo`, and `Design / Plan (pre-impl)`; `Auto` falls back smoothly to proposal review on clean repos). `Design / Plan (pre-impl)` supports **hybrid input** (`0–3` optional design docs + active chat delta), mandatory read-only codebase grounding, and strict design-only auto-revision (`No code edits` guardrail). With `>= 2` reviewers, use the top-level **Final verdict** selector to pick a **★ Lead Reviewer** (runs direct Lead curation and synthesizes **1 authoritative design verdict** even in read-only mode, skipping cross-review) or leave Lead unset for automatic **intra-round peer cross-review** with conservative `issueResolutions` convergence (retracting disproven false positives with evidence, confirming consensus, or surfacing disputes in `review-summary.md`).
- **Apple macOS HIG Sidebar, Live Findings & Multi-Round Pager**: Watch live progressive findings arrive while reviewers run, flip through historical rounds (`◀ R1 / R2 ▶`) with read-only fix summaries and patches, edit **Auto-fix** or your reviewer lineup right on the continuation view, and drive next rounds with **Fix & re-review**, **Re-review**, or reversible `fix-*.patch` LIFO undo.
- **100% Local-First, Zero Telemetry**: Reuses your active Orca chat (0 extra tabs), never auto-commits or pushes, never sends code or telemetry to third-party servers, declares only **5 minimal capabilities**, and adapts automatically to Orca's Dark/Light themes and 11 UI languages.
- **Orca Paired Remote Devices (Cross-OS Federation)**: Seamlessly detects workspaces hosted on paired Orca servers (including macOS desktop ↔ Windows / Linux hosts), discovers remote-installed agents and model catalogs, isolates host-namespaced profiles, runs reviews natively on the paired server via official Orca federation (`--on <environment>`), and mirrors live progress, findings ledger, and Markdown reports back into your local sidebar with zero extra permissions.

## 2-Step Quick Start

1. **Install in Orca**: Click [**Open in Orca**](https://orca.dev/plugins/etheranl/reviewdock), or run:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Or in Orca UI: **Settings → Plugins → Add plugin → From a Git URL…** → `https://github.com/etheranl/reviewdock`. Orca displays the exact 5 capabilities before enabling.)*
2. **Pick Scope & Reviewers, Then Click Start Review**: Click `ReviewDock` in Orca's status bar, choose your scope (`Auto`, `Uncommitted`, `Last commit`, `Branch`, `Full repo`, or `Design / Plan (pre-impl)`) and reviewers (pick **★ Lead** for direct Lead curation, or leave Lead unset for automatic peer cross-review), and click **Start Review** — reports, ranked findings ledger, editor `file:line` jumps, and undoable patches appear right inside the sidebar.

## Visual Showcase

<table>
  <tr>
    <td width="50%">
      <img src="assets/screenshot-dark.png" alt="Pick models, scope, and Auto-fix in one compact macOS sidebar" width="100%" />
      <p align="center"><strong>Pick Models, Scope &amp; Auto-Fix in One Sidebar</strong><br/><sub>6-tier scope, top Auto-fix, Codex Fast hook, Devin 3-stage picker, and (+) extra model slots</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshot-lead-flow.png" alt="Triage blockers, confirm fix plans, and undo patches per round" width="100%" />
      <p align="center"><strong>Triage Blockers, Confirm Plans &amp; Undo Patches Per Round</strong><br/><sub>◀ R1 / R2 ▶ history pager, #1/#2 Lead rank, inline Fix/Reject/Accept risk, and per-round patch Undo</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/screenshot-architecture.png" alt="Watch live findings arrive with one-click Stop and built-in report reader" width="100%" />
      <p align="center"><strong>Live Findings, Pre-Fix Plan Approval &amp; Report Reader</strong><br/><sub>Confirmed fix plans, real-time findings stream, 48px Stop bar, and built-in Markdown reader</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshot-light.png" alt="Native macOS Light and Dark themes in 11 built-in languages" width="100%" />
      <p align="center"><strong>Native macOS Light &amp; Dark Themes in 11 Languages</strong><br/><sub>Adaptive Orca theme tokens, top Auto-fix, multi-round findings ledger, and 100% local privacy</sub></p>
    </td>
  </tr>
</table>

## Supported Agents

| Agent | Dispatch Channel | Model | Reasoning Effort | Speed / Fast | Notes |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal CLI (`serviceTier`) | Live local Orca catalog; opt-in **Fast** injects `-c service_tier=priority` via active-run Terminal hook |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | Via model ID | ✅ | 3-stage Vendor → Family → Effort picker; active-run `DEVIN_MODEL` hook |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Live local Orca catalog (`z1:` Zstd decoded); supports `+` extra multi-model slots |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | Via variant ID | Standalone Fast mode follows Claude client settings |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Supports `auto` and explicit model IDs |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | Maps effort to Pi `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | Uses `default` or explicit model ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | Model & speed follow MiMo Code client settings |

## Permissions & Local-First Safety

ReviewDock runs as an Orca `trusted-worker` plugin with **5 minimal capabilities** — zero cloud APIs, zero telemetry, zero proxies, and zero automatic Git commits/pushes:

| Capability / Mechanism | Exact Local Scope |
| --- | --- |
| `workspace:read` / `workspace:write` | Read focused workspace identity to target the exact project; toggle the sidebar and jump to `file:line` findings in Orca's editor. |
| `agent:read` / `agent:launch` / `terminal:send` | Reuse your active Orca chat or terminal (0 extra tabs), launch parallel reviewers natively, and deliver stop signals. |
| Scoped `agent.launch.before` hooks | Injects Codex `-c service_tier=priority` (Terminal CLI only) or Devin `DEVIN_MODEL` **strictly during an active ReviewDock run** in that workspace — never touches `~/.codex/config.toml` or unrelated sessions. |
| Reversible patches & Bot Home guard | Captures isolated `fix-origin.patch` / `fix-reviewer-<slot>.patch` snapshots for LIFO **Undo / Reapply**; when the current chat fixes (`origin`), it first communicates its fix plan (`fix-plan.md`) and waits for reviewer confirmation before editing code; Orca Bots chats run strictly 1-round read-only (`bot-home-readonly`), protecting `SOUL.md`, `MEMORY.md`, and `bot.json`. |
| Optional sub-session auto-close | Enabled by default: releases finished sub-reviewers, removes ReviewDock Devin CLI temp sessions (`rm --force`), and recoverably archives Codex review sessions (`codex archive`) using local read-only fingerprint checks (`sessions.db`, `~/.codex/sessions`). Always spares your coordinator/user chats; toggle off to pass `--keep-open`. |

## Optional: `/cr` Chat Skill

Prefer triggering multi-round reviews by typing `/cr` directly inside any project chat? Install the bundled pure-English skill pinned to `v2.3.1`:

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v2.3.1/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>Full Feature Reference, Commands, File Locations &amp; Development</strong></summary>

### Highlights
- **Per-Worktree Independent Profiles (`workspaceProfiles`)**: 3-tier resolution (`current worktree override → newest same-repo sibling inheritance → global default`) stored centrally in `~/.orca/cr-models.json` with exclusive `.lock` + SHA-256 CAS (never dirties Git repos).
- **6-Tier Unified Scope, Pre-Impl Design / Plan & Live Preview**: `Auto` (reviews changes when present, or falls back smoothly to proposal review on clean repos/non-Git folders), `Uncommitted`, `Last commit`, `Branch`, `Full repo` (with `reviewdock-coverage` tracking), and `Design / Plan (pre-impl)` (hybrid `0–3` optional design docs + focused chat delta `proposal-brief.md`, read-only codebase grounding, in-repo doc in-place revision or `<reportDir>/revised-proposal.md` + `proposal-r<n>.diff`, and mechanical non-design diff guard). Top-level **Final verdict** convergence (`>= 2` reviewers): picking **★ Lead** synthesizes 1 authoritative final verdict (embedded directly in `review-summary.md` & `lead-confirmation.md`, skipping cross-review); leaving Lead unset runs automatic intra-round peer cross-review with conservative `issueResolutions` ledger convergence and distinct `Cross · <slot>` Report Reader tabs.
- **Stop Convergence & Local Read-Only Caches**: Clicking **Stop** settles interrupted runs cleanly as `STOPPED` (never falsely `PASS`) and captures partial patches for Undo. For model discovery and active-chat detection, ReviewDock performs local read-only reads of `agent-model-catalog.db`, `profile-state.db`, Devin Desktop's `acp-messages`, and local `devin models list` output; `DEVIN_MODEL` applies to `devin acp` launches during an active ReviewDock run unless explicit `--model` is passed.
- **Per-Finding Ledger (`findings-ledger.json`) & Deterministic Gate**: Stable `RD-NNN` IDs across rounds, `prepare-triage.mjs` synchronous pre-triage, fail-closed `INCOMPLETE` on unparsed reports / missing R2+ `reviewdock-verification` / invalid Lead confirmation, one-click `Approve & Pass` sign-off, and **Retry missing (n)** carry-forward + zero-session **Settle valid**.
- **Top-Placed Auto-Fix &amp; Compact macOS Sticky Footer**: Auto-fix (`Off` / `Current chat` / `Reviewers`) sits right at the top in both Idle and Continuable views with reversible `fix-*.patch` LIFO undo; the compact macOS desktop sticky action bar adapts seamlessly to Idle (`Start Review`), Running (`Stop`), and Continuable (`Fix & re-review` / `Re-review only` / `New review`, plus optional `owner-notes.md` `0o600`).
- **11 Built-In Languages**: Defaults to English and follows Orca `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`), or override via `REVIEWDOCK_UI_LOCALE`.

### Commands
- `ReviewDock: Toggle Panel` — open or close the sidebar panel (bound to the status bar item)
- `ReviewDock: Start Workspace Review` — launch a review for the focused workspace
- `ReviewDock: Refresh Model Catalog` — rescan local Orca & Devin caches and UI locale

### File Locations
- `~/.orca/cr-models.json` — global defaults and per-worktree `workspaceProfiles`
- `~/.orca/cr-reports/<project>/<runId>/` — `run-meta.json`, `findings-ledger.json`, `prepare-triage.mjs`, specs, `<slotId>-review.md`, `<slotId>-cross-review.md`, `lead-confirmation.md`, `review-summary.md`, `round-<r>/owner-notes.md`, and rollback `fix-*.patch` snapshots
- `~/.orca/cr-reports/<project>/HISTORY.md` & `LATEST-SUMMARY.md` — rolling 50-run history outside Git

### Development & Testing
```bash
orca plugin validate .          # Validate manifest, capabilities, and assets
orca plugin check .             # Check plugin bundle and diagnostics
orca plugin types .             # Generate Orca plugin typings
CR_TEST_REQUIRE_CHROME=1 orca plugin test .  # Full isolated + 11-locale Chromium E2E suite
```

</details>

## License

[MIT](LICENSE) © [etheranl](https://github.com/etheranl)
