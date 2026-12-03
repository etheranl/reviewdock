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
    <a href="https://orca.dev/plugins/etheranl/reviewdock">Orca 插件页</a> ·
    <a href="../CHANGELOG.md">更新日志</a> ·
    <a href="../LICENSE">MIT 协议</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock 封面图" width="100%" />
</div>

---

**ReviewDock** 是一款专为 [Orca](https://orca.dev) 打造的本地优先侧边栏与状态栏代码评审工作台。在 8 大 AI 代理中自由勾选 1–N 位评审员，统一调节模型、思考强度与轮数门禁，并一键对当前聚焦工作区发起并行只读审阅——全程零外链、零反代、零遥测，语言与主题原生跟随 Orca 客户端。

## 快速上手

1. **安装 ReviewDock**：
   - **命令行**：
     ```bash
     orca plugin install etheranl/reviewdock
     ```
   - **Orca 界面**：打开 **Settings → Plugins → Add plugin → From a Git URL…** 并填入 `https://github.com/etheranl/reviewdock`（或通过 [Orca 插件页](https://orca.dev/plugins/etheranl/reviewdock) 安装）。
   *(首次启用代码插件时，Orca 会展示确切权限清单并要求 `--approve <fingerprint>` 确认。)*
2. **打开面板**：点击 Orca 底部状态栏的 `ReviewDock`（或在命令面板执行 `ReviewDock: Toggle Panel`）。
3. **配置阵容**：选择预设（`快速 CR` / `均衡 CR` / `深度 CR`）或自定义各代理的模型、思考强度与参与评审阵容。
4. **发起评审**：
   - 点击 **发起评审**，立即并发启动全部已选代理（含 **Codex**）对当前聚焦工作区进行只读评审，并将独立报告写入 `~/.orca/cr-reports/`。
   - *(可选)* 若希望由聊天代理自动驱动多轮 **评审 → 修复 → 复审** 闭环，安装 [`skills/cr/SKILL.md`](../skills/cr/SKILL.md) 后直接在项目聊天框输入 `/cr`。

## 核心特性

- **复用当前活跃对话 + Orca 原生编排调度（0 新增标签）**：默认优先复用你当前打开且最活跃的原生 Orca Chat（基于 Orca `1.4.287+` `orca agent send`）或聚焦运行中代理终端，并通过 **Orca Orchestration**（`orca orchestration worker-start`）原生并行调度全部 8 大评审代理（含 **Codex** 与 **Devin**）；审完由 Orca 自动释放子评审会话并保留你的原对话（旧版 Orca 或空工作区自动回退为单开 1 个主控会话）。
- **4 档审阅范围切换 + 实时范围预览**：在面板发起区提供 **自动**（默认）/ **未提交** / **相对主分支** / **最近提交** 4 档切换与实时解析预览；智能「自动」档在特性分支审 `merge-base..HEAD`、主分支有改动审工作区、主分支干净时统一锁定 `HEAD~1..HEAD`，避免多代理审阅口径不一致。
- **内置 Orca 风格 Markdown 报告阅读器**：点击 **纪要**、**报告**、报告路径或已完成代理行，直接在 ReviewDock 面板内切换标签阅读 `review-summary.md`、各代理详细报告、自修记录与 `HISTORY.md`，并支持点击 `file:line` 直跳 Orca 编辑器。
- **跨代理结构化缺陷去重与点击直跳代码行**：自动解析 `reviewdock-findings` 结构化清单（并兼容 Markdown 回退），按文件、邻近行号与标题相似度跨代理去重并标注多代理共识（`2x`），侧边栏直接点击 `file:line` 标签即可跳转至 Orca 编辑器对应代码行。
- **8 大 AI 代理，本地目录自动发现**：支持 **Codex**、**Devin**（供应商 → 模型系列 → 思考强度三段式单模型，可选 `DEVIN_MODEL` 新终端 Hook）、**Antigravity**、**Cursor**、**Claude**、**Pi**、**MiMo Code**、**OpenCode**，跨 macOS / Linux / Windows 自动读取本机缓存。
- **英文基准，原生跟随 Orca 11 种语言**：默认以英文为基准，并自动跟随 Orca 的 `uiLanguage`（`en`、`zh`、`zh-Hant`、`ko`、`ja`、`es`、`fr`、`pt`、`ru`、`tr`、`de`）同步切换面板、状态栏、命令返回和生成的评审报告语言；支持 `REVIEWDOCK_UI_LOCALE` 手动覆盖。
- **最大轮数质量门禁**：自由配置 `maxRounds`（`1–20`）与 **达上限自动通过** 开关。任意未决 **Medium / High** 一律阻断；达轮数上限且无中高危时，开启自动通过仅列出低优项不再阻断。
- **实时进度、跨轮自动同步与一键停止**：面板实时展示各代理流式活动、当前轮次（`第 r / max 轮`）与 `高 / 中 / 低` 缺陷计数，并自动同步面板与聊天 `/cr` 发起的第 2+ 轮评审；运行中可随时点 **停止** 立即中止并汇总当前已发现的全部缺陷，点 **重置** 可同步清空已选代理与当前审阅状态。
- **可选「直接修复、反拉锯收敛闸门与 Patch 一键撤销」（默认关闭）**：默认保持严格只读；开启后全程严禁自动 `git commit` / `push` / 切分支——编排模式下**全轮次仅由当前原会话 / 主控代理做最小外科手术式修复**（后台评审全程只读，彻底杜绝 A↔B 互改拉锯），仅客观 **高 / 中危** 缺陷触发修复（低危/提示永不循环）。从第 2 轮起，评审者核对上轮修复并检查是否引入回归。若上轮有阻断项，且本轮数量持平或增加，系统会暂停自动修复（`已熔断 · 需裁决`）。此时若上轮修过的文件仍有阻断项，暂停原因会标为震荡。一键 **撤销** 需要项目使用 Git，且 ReviewDock 已成功保存该次修复的补丁 `fix-<agent>.patch`。
- **精炼持久评审纪要**：自动在 `~/.orca/cr-reports/` 下写入精炼汇总 `review-summary.md`、`LATEST-SUMMARY.md` 与项目滚动 50 次历史 `HISTORY.md`（不污染项目 Git 工作区），确保评审脉络不丢失。
- **原生界面与本地安全架构**：深度适配 Orca 浅/深色 `--orca-*` Token，支持拖拽与键盘排序（`↑`/`↓`/`←`/`→`），严格隔离本地工作区路径、幂等登记启动状态，并以排他 `.lock` + SHA-256 原子写入 `~/.orca/cr-models.json`（损坏时 fail-closed 保留原件）。零 CDN、零遥测、零反代。

## 界面预览

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock 深色主题" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock 浅色主题" width="49%" />
</p>

## 支持的代理与启动能力

| 代理 | 直接启动通道 | 模型 | 思考强度 | 速度档位 | 说明 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | — | 从本机 Orca 目录自动发现；Fast 档位跟随客户端设置 |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | 随模型 ID | ✅ | 通过 `agent.launch.before` Hook 自动设置 `DEVIN_MODEL` |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 自动读取本机 Orca 模型目录 |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | 随变体 ID | 独立快速模式沿用 Claude 客户端设置 |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | 支持 `auto` 及显式模型 ID |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 思考强度自动映射为 Pi `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | 支持 `default` 或显式模型 ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | 模型与速度档位沿用 MiMo Code 客户端设置 |

## 命令面板与可选 `/cr` 多轮技能

打开 Orca 命令面板搜索 **ReviewDock**：
- `ReviewDock: Toggle Panel` — 展开 / 收起侧边栏（也可点击状态栏）
- `ReviewDock: Start Workspace Review` — 对当前聚焦工作区发起只读评审
- `ReviewDock: Cycle Review Preset` — 循环切换快速 / 均衡 / 深度预设
- `ReviewDock: Refresh Model Catalog` — 刷新本机 Orca / Devin 缓存与界面语言

一行安装可选 `/cr` 多轮聊天技能（无需 clone 仓库）：
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/main/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## 配置文件与路径

| 路径 / 环境变量 | 说明 |
| --- | --- |
| `~/.orca/cr-models.json` | ReviewDock 持久化配置（评审阵容、模型/思考/速度、预设、布局与轮数门禁）。 |
| `~/.orca/cr-reports/<project>/<runId>/` | 每次运行的独立目录（`run-meta.json`、`spec-<agent>.md`、报告 `<agent>-review.md`）。 |
| `REVIEWDOCK_UI_LOCALE` | 可选环境变量（如 `zh`、`en`、`ja`），用于固定指定语言。 |

## 权限与隐私

ReviewDock 作为 Orca `trusted-worker` 插件仅申请两项最小权限：
- `workspace:read`：读取聚焦工作区身份与本地项目列表，确保评审目标精确无误。
- `workspace:write`：点击状态栏时展开或收起 Orca 右侧边栏。

Devin 卡片中的 **新建终端自动应用此模型** 仅向官方 `devin` 启动传递 `DEVIN_MODEL`，不改动全局配置或注入代理。

## 常见问题

- **「发起评审」和 `/cr` 有什么区别？**  
  点击侧边栏「发起评审」即可一键并行直启全部已选代理（含 Codex）生成独立评审报告；若希望 AI 协调器在对话中自动执行多轮 **评审 → 修复 → 复审** 闭环，安装可选技能后在项目聊天输入 `/cr` 即可。
- **如何切换界面与评审报告语言？**  
  默认以英文为基准，并自动跟随 **Orca 设置 → 语言**（全部 11 种官方语言）。切换后点面板右上角刷新（或重开面板）即生效。
- **刚在 Orca 或 Devin 里新增的模型没显示？**  
  点击右上角刷新图标（或执行 `ReviewDock: Refresh Model Catalog`）重新扫描本机缓存即可。

## 开发与测试

```bash
orca plugin validate .          # 校验清单、权限与资源文件
orca plugin test .              # 运行全套隔离测试（含真实 Chromium CSP DOM 测试）
orca plugin dev watch .         # 开发期热重载调试
orca plugin release-entry . --json
```

## 开源协议

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
