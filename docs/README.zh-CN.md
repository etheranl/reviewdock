<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Orca 多代理联合代码评审工作台</strong></p>
  <p>
    <a href="../README.md">English</a> ·
    <strong>简体中文</strong> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.pt.md">Português</a> ·
    <a href="README.ru.md">Русский</a> ·
    <a href="README.tr.md">Türkçe</a> ·
    <a href="README.de.md">Deutsch</a>
  </p>
  <p>
    <a href="../CHANGELOG.md">更新日志</a> ·
    <a href="../LICENSE">MIT 协议</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock 封面图" width="100%" />
</div>

---

**ReviewDock** 是一款专为 [Orca](https://orca.dev) 打造的本地优先多代理代码评审工作台插件。你可以在侧边栏和状态栏中统一管理 8 大 AI 代理的模型、思考强度与审阅轮数门禁，并一键发起单代理或多代理联合只读评审。全程零外链、零反代、零遥测，界面语言与主题均原生跟随 Orca 设置。

## 快速上手

1. **安装插件**：
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(首次启用包含代码执行能力的插件时，Orca 会展示所需权限清单并给出 `--approve <fingerprint>` 确认命令，确认后即可生效。)*
2. **打开面板**：点击 Orca 底部状态栏的 `ReviewDock` 入口（或在命令面板执行 `ReviewDock: Toggle Panel`）。
3. **配置评审阵容**：一键选择预设档位（`快速 CR` / `均衡 CR` / `深度 CR`），或单独调整每个代理的模型、思考强度与参与评审的代理组合。
4. **发起评审**：
   - 点击 **发起评审**：立即对当前聚焦工作区执行一轮独立只读快审；
   - 点击 **复制 /cr**：粘贴到项目聊天框（配合仓库内置的 [`skills/cr/SKILL.md`](../skills/cr/SKILL.md)），即可驱动完整的多轮「评审 → 修复 → 复审」闭环（含 Codex 协调会话）。

## 核心特性

- **多代理联合评审（支持多选）**：既可单选主力代理，也可同时勾选 2–3 个以上代理（如 `Codex + Antigravity + Devin`）并行审阅同一改动，并将各自报告独立持久化保存到 `~/.orca/cr-reports/`。
- **8 大代理官方图标与本机目录自动发现**：
  - 完整支持 **Codex**、**Devin**（供应商 → 模型系列 → 思考强度三段式选择，单模型不使用 Fusion，支持可选的「新建终端自动应用 `DEVIN_MODEL`」开关）、**Antigravity**、**Cursor**、**Claude**、**Pi**、**MiMo Code**、**OpenCode**。
  - 跨平台自动读取 macOS / Linux / Windows 本机 Orca 与 Devin 缓存目录，缓存不可用时平滑退回内置列表，支持一键刷新。
- **默认跟随 Orca 语言设置，1:1 对齐 11 种官方界面语言**：
  - 自动读取 Orca 配置库（`profile-state.db`）中的 `uiLanguage`，侧边栏面板与状态栏提示完整支持 Orca 内置的全部 11 种语言：`en`、`zh`、`zh-Hant`、`ko`、`ja`、`es`、`fr`、`pt`、`ru`、`tr`、`de`。
  - 底层分类键统一规范化（如 `Other` / `Default`），按当前激活语言渲染，彻底消除跨语言混杂；当 Orca 设为「跟随系统」时自动回退系统语言，也支持通过环境变量 `REVIEWDOCK_UI_LOCALE` 手动指定。
- **原生质感界面与无障碍排序**：
  - 一键切换 **快速 CR / 均衡 CR / 深度 CR** 预设，同步 8 个代理配置，并保留你在 `~/.orca/cr-models.json` 中自定义的预设名称与模型。
  - 支持 1:1 跟手拖拽与键盘排序（在拖拽手柄上按 `↑` / `↓` 调序、`←` / `→` 在 **主力代理** 与 **其他代理** 间跨组收纳）。
  - 深度适配 Orca 浅色 / 深色原生主题 Token，遵循减少动态效果与减少透明度偏好设置。
- **单需求最大来回轮数与放行门禁**：
  - 自由设定单需求最大来回审阅轮数（`1–20` 轮），并独立控制 **达上限自动通过** 开关。
  - 任意轮次存在未决 **Medium / High** 问题一律硬阻断；开启自动通过后，达到轮数上限且无中高危问题时不再阻断并列出剩余低优项；关闭后低优项也须修完或由用户明确确认。
- **高可靠本地安全架构**：
  - **严格目标目录隔离**：仅在唯一确认的本地工作区运行（兼容 Git Worktree 与非 Git 文件夹），自动拦截 `/`、`$HOME`、`/tmp`、`/var/folders`、Bot Home 与软链逃逸。
  - **幂等登记与防碰撞报告**：派发前持久化请求索引，按代理追踪状态并避免超时重试重复启动；每轮报告独占目录，永不互相覆盖。
  - **配置并发与损坏保护**：`~/.orca/cr-models.json` 采用排他 `.lock` 写锁 + SHA-256 校验 + 原子替换；文件损坏时 fail-closed 保留原件，绝不静默覆写。
  - **零外链 / 零反代**：不加载外部 CDN，不收集遥测，不注入任何 `*_BASE_URL` 或 OAuth 转发。

## 支持的代理与启动能力

| 代理 | 直接启动通道 | 模型 | 思考强度 | 速度档位 | 说明 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | 项目聊天 `/cr` 会话 | ✅ | ✅ | — | 通过协调聊天会话运行，面板一键「复制 /cr」或续跑指令 |
| **Devin** | 受控 `devin -p` CLI | ✅ | 随模型 ID | ✅ | 保留工作区信任；支持可选的 `DEVIN_MODEL` 新建终端 Hook |
| **Antigravity** | `orca agent launch` | ✅ | ✅ | ✅ | 自动读取本机 Orca 模型目录 |
| **Claude** | `orca agent launch` | ✅ | ✅ | 随变体 ID | 独立快速模式沿用 Claude 客户端设置 |
| **Cursor** | `orca agent launch` | ✅ | — | ✅ | 支持 `auto` 及显式模型 ID |
| **Pi** | `orca agent launch` | ✅ | ✅ | ✅ | 思考强度自动映射为 Pi `--thinking` |
| **OpenCode** | `orca agent launch` | ✅ | — | ✅ | 支持 `default` 或显式模型 ID |
| **MiMo Code** | `orca agent launch` | — | — | — | 模型与速度档位沿用 MiMo Code 客户端设置 |

## 命令面板与配套 `/cr` 多轮技能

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

## 配置文件与目录说明

| 路径 / 环境变量 | 说明 |
| --- | --- |
| `~/.orca/cr-models.json` | ReviewDock 持久化配置文件（评审阵容、各代理模型/思考/速度、预设档位、分组顺序与轮数门禁）；自动兼容旧配置中的本地化供应商名。 |
| `~/.orca/cr-reports/<project>/<runId>/` | 每次运行的独占目录，保存 `run-meta.json`、评审规范 `spec-<agent>.md` 以及各代理独立报告 `<agent>-review.md`。 |
| `REVIEWDOCK_UI_LOCALE` | 可选环境变量（如 `zh`、`en`、`ja`），用于在需要时手动覆盖 Orca 默认界面语言。 |

## 权限与隐私说明

ReviewDock 仅申请两项最小必要权限：
- `workspace:read`：读取当前聚焦的工作区身份与本地工作区列表，确保评审始终作用在你选中的项目目录；
- `workspace:write`：用于点击状态栏时展开或收起 Orca 右侧边栏。

Devin 卡片中的 **新建终端自动应用此模型** 开关可随时关闭；开启时仅向官方 `devin` 启动进程传递 `DEVIN_MODEL`，不修改代理全局配置，也不引入任何反代。

## 常见问题

- **为什么 Codex 提示复制 `/cr` 到项目聊天启动？**  
  Codex 评审依托项目聊天协调会话管理多轮上下文与追问闭环。ReviewDock 会准备好运行目录，点击 **复制 /cr** 即可一键复制精确指令或续跑指令。
- **如何切换插件界面语言？**  
  插件默认跟随 **Orca 设置 → 语言**（支持全部 11 种官方语言）。切换语言后，点一下插件右上角刷新按钮（或重新打开面板）即可立即同步。
- **刚在 Orca 或 Devin 中新增了模型，为什么列表里还没看到？**  
  点击插件右上角的刷新图标（或执行命令 `ReviewDock: Refresh Model Catalog`），即可重新读取本机最新模型缓存。

## 界面预览

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock 深色主题" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock 浅色主题" width="49%" />
</p>

## 开发与测试

```bash
# 校验清单、权限、图标、封面与截图
orca plugin validate .

# 运行完整隔离测试套件（Worker、目录发现、多语言、Runner 与真实 Chromium CSP DOM 测试）
orca plugin test .

# 开发期实时热重载调试
orca plugin dev watch .

# 从已提交的 HEAD 生成目录发布条目
orca plugin release-entry . --json
```

## 开源协议

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
