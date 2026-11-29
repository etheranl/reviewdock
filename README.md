<div align="center">
  <img src="assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Multi-Agent Code Review Workbench for Orca</strong><br/>Orca 多代理联合代码评审工作台</p>
  <p>
    <a href="#english">English</a> ·
    <a href="#中文说明">中文说明</a> ·
    <a href="CHANGELOG.md">Changelog</a> ·
    <a href="LICENSE">MIT License</a>
  </p>
  <img src="assets/cover.png" alt="ReviewDock Cover" width="100%" />
</div>

---

<a id="english"></a>

## English

**ReviewDock** is a local-first sidebar and status-bar workbench for [Orca](https://www.onorca.dev) that turns multi-agent code review into a clean, repeatable workflow. Pick 1–N reviewers across 8 AI agents, tune models and reasoning effort in one place, enforce a max-round quality gate, and launch parallel read-only reviews directly against your focused workspace — with zero external network calls, zero proxies, and full alignment with Orca's native UI languages and themes.

### Quick Start

1. **Install ReviewDock** in Orca:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(Before enabling any code plugin, Orca displays its exact capabilities and prints a `--approve <fingerprint>` command for confirmation.)*
2. **Open the panel** by clicking `ReviewDock` in Orca's status bar (or running `ReviewDock: Toggle Panel` from the command palette).
3. **Configure your review lineup**: pick a preset (`Fast` / `Balanced` / `Deep`) or customize per-agent models, reasoning effort, and selected reviewers.
4. **Run a review**:
   - Click **Start Review** for an immediate, single-round read-only audit of your focused workspace.
   - Click **Copy /cr** and paste in your project chat (with [`skills/cr/SKILL.md`](skills/cr/SKILL.md) installed) to drive a full multi-round **review → fix → re-verify** loop, including Codex coordinator sessions.

### Key Features

- **Multi-Select Joint Review**: Run a single primary reviewer or combine 2–3+ agents (such as Codex + Antigravity + Devin) concurrently against the exact same diff, producing isolated persistent Markdown reports under `~/.orca/cr-reports/`.
- **8 AI Agents with Local Catalog Discovery**:
  - Supports **Codex**, **Devin** (Vendor → Model Family → Reasoning Effort three-stage picker, single-model without Fusion, plus optional `DEVIN_MODEL` hook for new terminals), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code**, and **OpenCode**.
  - Reads local Orca (`agent-model-catalog.db`) and Devin Desktop caches automatically across macOS, Linux, and Windows, with graceful built-in fallbacks and one-click catalog refresh.
- **Follows Orca's Native Language (11 Locales)**:
  - Automatically detects Orca's configured `uiLanguage` (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) from Orca's profile state, localizing both the sidebar panel and status-bar tooltip with zero mixed-language leakage.
  - Falls back to your system locale when Orca is set to `system`, and supports `REVIEWDOCK_UI_LOCALE=<locale>` for manual overrides.
- **Presets & Craft-Tuned Native UI**:
  - One-click **Fast**, **Balanced**, and **Deep** presets synchronize all 8 agents while preserving any custom preset names/models you save in `~/.orca/cr-models.json`.
  - Drag-and-drop card headers (or use `ArrowUp` / `ArrowDown` / `ArrowLeft` / `ArrowRight` on the drag grip) to reorder agents and move them between **Primary Agents** and collapsible **Other Agents**.
  - Adapts natively to Orca's dark and light `--orca-*` tokens, `prefers-reduced-motion`, and `prefers-reduced-transparency`.
- **Max-Rounds Quality Gate**:
  - Configure `maxRounds` (`1–20`) and toggle **Auto-pass at limit** independently.
  - Any unresolved **Medium / High** finding always blocks regardless of round count. When the limit is reached with no Medium / High findings remaining, enabling auto-pass lists low-priority notes without blocking; disabling it requires sign-off or cleanup for low notes as well.
- **Local-First Security & Reliability**:
  - **Strict workspace isolation**: validates focused workspace identity and realpath/symlink containment, blocking `/`, `$HOME`, `/tmp`, `/var/folders`, and bot homes while supporting both Git worktrees and non-Git folders.
  - **Idempotent launch registry**: records per-agent launch states (`pending` / `accepted` / `unknown` / `failed` / `cancelled`) so retries never duplicate active reviews, and writes every run into a collision-free exclusive report directory.
  - **Fail-closed config persistence**: writes `~/.orca/cr-models.json` via exclusive `.lock` file + SHA-256 compare-and-swap + atomic rename; never silently overwrites corrupted config files.
  - **100% offline & zero proxy**: no remote CDNs, no telemetry, and no `*_BASE_URL` or OAuth relay injection.

### Supported Agents & Launch Capabilities

| Agent | Direct Launch Channel | Model | Reasoning Effort | Speed Variant | Notes |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | Chat `/cr` session | ✅ | ✅ | — | Runs via coordinator chat session; panel provides one-click `Copy /cr` (or continuation command) |
| **Devin** | Controlled `devin -p` CLI | ✅ | Via model ID | ✅ | Preserves workspace trust; optional `DEVIN_MODEL` launch hook for new terminals |
| **Antigravity** | `orca agent launch` | ✅ | ✅ | ✅ | Discovered from local Orca catalog |
| **Claude** | `orca agent launch` | ✅ | ✅ | Via variant ID | Standalone Fast mode follows Claude client settings |
| **Cursor** | `orca agent launch` | ✅ | — | ✅ | Supports `auto` and explicit model IDs |
| **Pi** | `orca agent launch` | ✅ | ✅ | ✅ | Maps effort to Pi `--thinking` |
| **OpenCode** | `orca agent launch` | ✅ | — | ✅ | Uses `default` or explicit model ID |
| **MiMo Code** | `orca agent launch` | — | — | — | Model & speed follow MiMo Code client settings |

### Commands & Optional `/cr` Multi-Round Skill

Open the Orca Command Palette and search **ReviewDock**:
- `ReviewDock: Toggle Panel` — open or close the sidebar panel (also bound to clicking the status bar item)
- `ReviewDock: Start Workspace Review` — launch a read-only review for the focused workspace
- `ReviewDock: Cycle Review Preset` — switch between Fast / Balanced / Deep
- `ReviewDock: Refresh Model Catalog` — re-read local Orca & Devin model caches and UI locale

To enable multi-round `/cr` chat orchestration (including Codex launches and `--panel-run` continuation):
```bash
mkdir -p ~/.agents/skills/cr
cp skills/cr/SKILL.md ~/.agents/skills/cr/SKILL.md
```

### Configuration & File Locations

| Path / Variable | Purpose |
| --- | --- |
| `~/.orca/cr-models.json` | Persistent ReviewDock configuration (reviewers, per-agent models/efforts/speeds, presets, agent layout, round gate policy). Legacy Chinese `'其他'` vendor entries normalize automatically to `'Other'`. |
| `~/.orca/cr-reports/<project>/<runId>/` | Isolated per-run metadata (`run-meta.json`), review specs (`spec-<agent>.md`), and persistent Markdown review reports (`<agent>-review.md`). |
| `REVIEWDOCK_UI_LOCALE` | Optional environment override (e.g. `en`, `zh`, `zh-Hant`, `ja`, `ko`, `de`) when you want a fixed language instead of following Orca's UI language. |

### Permissions & Privacy

ReviewDock runs as an Orca `trusted-worker` plugin and requests only two minimal capabilities:
- `workspace:read` — reads the focused workspace identity and local workspace list so reviews always target the exact project you focused.
- `workspace:write` — toggles Orca's right sidebar when clicking the status bar item.

Enabling **Apply to new terminals** inside the Devin card only sets `DEVIN_MODEL` on official `devin` launches; it never mutates global agent configs or injects any proxy.

### FAQ

- **Why does Codex ask me to paste `/cr` in project chat?**  
  Codex reviews run inside a coordinator chat session so follow-up fixes, re-checks, and session history stay attached to your workspace. ReviewDock prepares the run directory and puts the exact `/cr` (or continuation) command on your clipboard with one click.
- **How do I change the panel language?**  
  ReviewDock automatically follows **Orca Settings → Language** across all 11 built-in Orca languages. After switching Orca's language, click the top-right refresh button (or reopen the panel) to sync immediately.
- **I just installed a new model in Orca or Devin — why isn't it listed yet?**  
  Click the refresh icon in the top-right corner of ReviewDock (or run `ReviewDock: Refresh Model Catalog`) to re-scan your local Orca and Devin caches.

### Screenshots

<p align="center">
  <img src="assets/screenshot-dark.png" alt="ReviewDock Dark Theme" width="49%" />
  <img src="assets/screenshot-light.png" alt="ReviewDock Light Theme" width="49%" />
</p>

---

<a id="中文说明"></a>

## 中文说明

**ReviewDock** 是一款专为 [Orca](https://www.onorca.dev) 打造的本地优先多代理代码评审工作台插件。你可以在侧边栏和状态栏中统一管理 8 大 AI 代理的模型、思考强度与审阅轮数门禁，并一键发起单代理或多代理联合只读评审。全程零外链、零反代、零遥测，界面语言与主题均原生跟随 Orca 设置。

### 快速上手

1. **安装插件**：
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(首次启用包含代码执行能力的插件时，Orca 会展示所需权限清单并给出 `--approve <fingerprint>` 确认命令，确认后即可生效。)*
2. **打开面板**：点击 Orca 底部状态栏的 `ReviewDock` 入口（或在命令面板执行 `ReviewDock: Toggle Panel`）。
3. **配置评审阵容**：一键选择预设档位（快速 CR / 均衡 CR / 深度 CR），或单独调整每个代理的模型、思考强度与参与评审的代理组合。
4. **发起评审**：
   - 点击 **发起评审**：立即对当前聚焦工作区执行一轮独立只读快审；
   - 点击 **复制 /cr**：粘贴到项目聊天框（配合仓库内置的 [`skills/cr/SKILL.md`](skills/cr/SKILL.md)），即可驱动完整的多轮「评审 → 修复 → 复审」闭环（含 Codex 协调会话）。

### 核心特性

- **多代理联合评审（支持多选）**：既可单选主力代理，也可同时勾选 2–3 个以上代理（如 `Codex + Antigravity + Devin`）并行审阅同一改动，并将各自报告独立持久化保存到 `~/.orca/cr-reports/`。
- **8 大代理官方图标与本机目录自动发现**：
  - 完整支持 **Codex**、**Devin**（供应商 → 模型系列 → 思考强度三段式选择，单模型不使用 Fusion，支持可选的「新建终端自动应用 `DEVIN_MODEL`」开关）、**Antigravity**、**Cursor**、**Claude**、**Pi**、**MiMo Code**、**OpenCode**。
  - 跨平台自动读取 macOS / Linux / Windows 本机 Orca 与 Devin 缓存目录，缓存不可用时平滑退回内置列表，支持一键刷新。
- **默认跟随 Orca 语言设置，1:1 对齐 11 种官方界面语言**：
  - 自动读取 Orca 配置库（`profile-state.db`）中的 `uiLanguage`，侧边栏面板与状态栏提示完整支持 Orca 内置的全部 11 种语言：`en`、`zh`、`zh-Hant`、`ko`、`ja`、`es`、`fr`、`pt`、`ru`、`tr`、`de`。
  - 底层分类键统一规范化（如 `Other` / `Default`），按当前激活语言渲染，彻底消除跨语言混杂；当 Orca 设为「跟随系统」时自动回退系统语言，也支持通过环境变量 `REVIEWDOCK_UI_LOCALE` 手动指定。
- **原生质感界面与无障碍排序**：
  - 支持 1:1 跟手拖拽与键盘排序（在拖拽手柄上按 `↑` / `↓` 调序、`←` / `→` 在「主力代理」与「其他代理」间跨组收纳）。
  - 深度适配 Orca 浅色 / 深色原生主题 Token，遵循减少动态效果与减少透明度偏好设置。
- **单需求最大来回轮数与放行门禁**：
  - 自由设定单需求最大来回审阅轮数（`1–20` 轮），并独立控制「达上限自动通过」开关。
  - 任意轮次存在未决 **Medium / High** 问题一律硬阻断；开启自动通过后，达到轮数上限且无中高危问题时不再阻断并列出剩余低优项；关闭后低优项也须修完或由用户明确确认。
- **高可靠本地安全架构**：
  - **严格目标目录隔离**：仅在唯一确认的本地工作区运行（兼容 Git Worktree 与非 Git 文件夹），自动拦截 `/`、`$HOME`、`/tmp`、`/var/folders`、Bot Home 与软链逃逸。
  - **幂等登记与防碰撞报告**：派发前持久化请求索引，按代理追踪状态并避免超时重试重复启动；每轮报告独占目录，永不互相覆盖。
  - **配置并发与损坏保护**：`~/.orca/cr-models.json` 采用排他 `.lock` 写锁 + SHA-256 校验 + 原子替换；文件损坏时 fail-closed 保留原件，绝不静默覆写。
  - **零外链 / 零反代**：不加载外部 CDN，不收集遥测，不注入任何 `*_BASE_URL` 或 OAuth 转发。

### 命令面板与配套 `/cr` 技能

打开 Orca 命令面板并搜索 `ReviewDock`：
- `ReviewDock: Toggle Panel` — 展开 / 收起右侧面板（也可点击状态栏直接切换）
- `ReviewDock: Start Workspace Review` — 对当前聚焦工作区发起评审
- `ReviewDock: Cycle Review Preset` — 循环切换预设档位（快速 / 均衡 / 深度）
- `ReviewDock: Refresh Model Catalog` — 刷新本机 Orca / Devin 模型目录并同步语言设置

安装配套 `/cr` 多轮评审技能（可选，推荐）：
```bash
mkdir -p ~/.agents/skills/cr
cp skills/cr/SKILL.md ~/.agents/skills/cr/SKILL.md
```
*(若使用 Claude Code 或 Gemini，可同步软链到 `~/.claude/skills/cr` 或 `~/.gemini/config/skills/cr`。)*

### 配置文件与目录说明

| 路径 / 环境变量 | 说明 |
| --- | --- |
| `~/.orca/cr-models.json` | ReviewDock 持久化配置文件（评审阵容、各代理模型/思考/速度、预设档位、分组顺序与轮数门禁）；自动兼容旧配置中的中文 `'其他'` 供应商名。 |
| `~/.orca/cr-reports/<project>/<runId>/` | 每次运行的独占目录，保存 `run-meta.json`、评审规范 `spec-<agent>.md` 以及各代理独立报告 `<agent>-review.md`。 |
| `REVIEWDOCK_UI_LOCALE` | 可选环境变量（如 `zh`、`en`、`ja`），用于在需要时手动覆盖 Orca 默认界面语言。 |

### 权限与隐私说明

ReviewDock 仅申请两项最小必要权限：
- `workspace:read`：读取当前聚焦的工作区身份与本地工作区列表，确保评审始终作用在你选中的项目目录；
- `workspace:write`：用于点击状态栏时展开或收起 Orca 右侧边栏。

Devin 卡片中的「新建终端自动应用此模型」开关可随时关闭；开启时仅向官方 `devin` 启动进程传递 `DEVIN_MODEL`，不修改代理全局配置，也不引入任何反代。

### 常见问题

- **为什么 Codex 提示复制 `/cr` 到项目聊天启动？**  
  Codex 评审依托项目聊天协调会话管理多轮上下文与追问闭环。ReviewDock 会准备好运行目录，点击「复制 /cr」即可一键复制精确指令或续跑指令。
- **如何切换插件界面语言？**  
  插件默认跟随 Orca 的语言设置（支持全部 11 种官方语言）。在 Orca 设置切换语言后，点一下插件右上角刷新按钮（或重新打开面板）即可立即同步。
- **刚在 Orca 或 Devin 中新增了模型，为什么列表里还没看到？**  
  点击插件右上角的刷新图标（或执行命令 `ReviewDock: Refresh Model Catalog`），即可重新读取本机最新模型缓存。

---

## Development & Testing

```bash
# Validate manifest, capabilities, icons, cover, and screenshots
orca plugin validate .

# Run full isolated test suite (worker, catalog, i18n, runner, and real Chromium CSP DOM tests)
orca plugin test .

# Live-reload inside Orca while developing
orca plugin dev watch .

# Generate catalog release entry from committed HEAD
orca plugin release-entry . --json
```

## License

[MIT](LICENSE) © [etheranl](https://github.com/etheranl)
