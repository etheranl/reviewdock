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

- **Zero-Tab Headless Multi-Agent Engine (Default On)**: Runs parallel read-only audits directly via official local agent CLIs in OS-enforced read-only sandboxes (`codex exec -s read-only`, `agy --mode plan`, `claude -p --permission-mode plan`, `cursor-agent --mode plan`, `devin -p --permission-mode auto`, `opencode`, `pi`, `mimo`) with **0 Orca tabs opened**, live streaming activity, instant **Stop** abort with partial defect flushing, and automatic fallback to auto-closing managed Orca tabs whenever a CLI isn't installed or when toggled off.
- **Cross-Agent Deduplicated Findings & Click-to-Jump**: Parses structured `reviewdock-findings` JSON (with Markdown fallback), merges duplicate issues across reviewers with consensus badges (`2x`), and lets you click any `file:line` chip in the sidebar to jump straight to that line in Orca's editor.
- **8 AI Agents, Local Catalog Discovery**: Supports **Codex**, **Devin** (Vendor → Family → Reasoning Effort three-stage picker, single-model without Fusion, optional `DEVIN_MODEL` hook), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code**, and **OpenCode** — automatically reading local Orca and Devin caches across macOS, Linux, and Windows.
- **English Baseline, Follows Orca's 11 Languages**: Defaults to English and automatically follows Orca's `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) for the sidebar, status bar, commands, and generated review reports. Supports `REVIEWDOCK_UI_LOCALE=<locale>` overrides.
- **Max-Rounds Quality Gate**: Set `maxRounds` (`1–20`) and toggle **Auto-pass at limit** independently. Unresolved **Medium / High** findings always block; at the round limit without Medium / High issues, auto-pass lists remaining low notes instead of blocking.
- **Live Progress, Auto-Sync & Stop Control**: Tracks per-agent live streaming activity, round counts (`Round r / maxRounds`), and parsed `High / Medium / Low` issue totals across both sidebar launches and `/cr` chat rounds. Click **Stop** mid-run to halt active agents immediately and preserve every defect found so far; click **Reset** to clear both selected reviewers and active review status.
- **Opt-In Direct Fix, Cross-Review & One-Click Patch Undo (Default Off)**: Keep reviews strictly read-only by default, or enable **Direct fix & re-review** (never auto-commits, pushes, or switches branches). Single-agent mode fixes and verifies directly; multi-agent mode audits read-only in parallel, lets each reviewer who found issues fix its own findings sequentially (`fix-summary-<agent>.md`), captures a clean per-fixer `fix-<agent>.patch` snapshot with a one-click **Undo** button, and hands back to peer reviewers for Round `N + 1` cross-review.
- **Concise Persistent History Docs**: Automatically persists a concise per-run `review-summary.md`, `LATEST-SUMMARY.md`, and rolling 50-run `HISTORY.md` under `~/.orca/cr-reports/` (never dirtying your Git working tree) so review context is never lost.
- **Native UI & Local-First Safety**: Adapts to Orca dark/light `--orca-*` tokens, supports drag-and-drop and keyboard reordering (`↑`/`↓`/`←`/`→`), enforces strict local workspace isolation, tracks launches idempotently, and writes `~/.orca/cr-models.json` with exclusive `.lock` + SHA-256 compare-and-swap (fail-closed on corruption). Zero CDNs, zero telemetry, zero proxies.

## Screenshots

<p align="center">
  <img src="assets/screenshot-dark.png" alt="ReviewDock Dark Theme" width="49%" />
  <img src="assets/screenshot-light.png" alt="ReviewDock Light Theme" width="49%" />
</p>

## Supported Agents & Launch Capabilities

| Agent | Primary Headless CLI (0 Tabs) | Model | Reasoning Effort | Speed Variant | Fallback & Notes |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `codex exec -s read-only --ephemeral --json` | ✅ | ✅ | — | Auto-falls back to `orca agent launch`; Fast tier follows client settings |
| **Devin** | `devin -p --permission-mode auto` | ✅ | Via model ID | ✅ | Preserves workspace trust; optional `DEVIN_MODEL` terminal hook |
| **Antigravity** | `agy --settings <read-only> --output-format stream-json` | ✅ | ✅ | ✅ | Scoped per-session read-only `git` allow-rules + `write_file(*)` deny; auto-falls back to `orca agent launch` |
| **Claude** | `claude -p --permission-mode plan --allowedTools <read-only>` | ✅ | ✅ | Via variant ID | Scoped read-only git/file tools; auto-falls back to `orca agent launch`; Fast mode follows client settings |
| **Cursor** | `cursor-agent --mode plan --output-format stream-json` | ✅ | — | ✅ | Auto-falls back to `orca agent launch`; supports `auto` and explicit IDs |
| **Pi** | `pi -p --no-session --mode json` | ✅ | ✅ | ✅ | Auto-falls back to `orca agent launch`; maps effort to `--thinking` |
| **OpenCode** | `opencode run --format json` | ✅ | — | ✅ | Auto-falls back to `orca agent launch`; uses `default` or explicit ID |
| **MiMo Code** | `mimo run --format json` | — | — | — | Auto-falls back to `orca agent launch`; model & speed follow client settings |

## Commands & Optional `/cr` Multi-Round Skill

Open the Orca Command Palette and search **ReviewDock**:
- `ReviewDock: Toggle Panel` — open or close the sidebar panel (also bound to the status bar item)
- `ReviewDock: Start Workspace Review` — launch a read-only review for the focused workspace
- `ReviewDock: Cycle Review Preset` — switch between Fast / Balanced / Deep
- `ReviewDock: Refresh Model Catalog` — re-read local Orca & Devin caches and UI locale

Install the optional `/cr` multi-round chat skill (works even without cloning the repo):
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/main/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## Configuration & File Locations

| Path / Variable | Purpose |
| --- | --- |
| `~/.orca/cr-models.json` | Persistent ReviewDock configuration (reviewers, models/efforts/speeds, presets, layout, round gate policy). |
| `~/.orca/cr-reports/<project>/<runId>/` | Isolated per-run metadata (`run-meta.json`), review specs (`spec-<agent>.md`), reports (`<agent>-review.md`), concise summary (`review-summary.md`), and per-fixer rollback snapshots (`fix-<agent>.patch`). |
| `~/.orca/cr-reports/<project>/HISTORY.md` | Idempotent rolling 50-run review ledger alongside `LATEST-SUMMARY.md` (never modifies your Git repository). |
| `REVIEWDOCK_UI_LOCALE` | Optional environment override (e.g. `en`, `zh`, `zh-Hant`, `ja`, `ko`, `de`) to pin a specific language. |

## Permissions & Privacy

ReviewDock runs as an Orca `trusted-worker` plugin with two minimal capabilities:
- `workspace:read` — reads the focused workspace identity and local workspace list so reviews target the exact project you focused.
- `workspace:write` — toggles Orca's right sidebar when clicking the status bar item.

Enabling **Apply to new terminals** on the Devin card only sets `DEVIN_MODEL` on official `devin` launches; it never modifies global agent configs or injects proxies.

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
