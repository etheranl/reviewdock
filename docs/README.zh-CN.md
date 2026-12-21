<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>让 Codex、Claude、Gemini、Devin 与 Cursor 在 Orca 中联合评审你的代码与架构——100% 本地运行。</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>在 Orca 中打开 →</strong></a> ·
    <a href="../CHANGELOG.md">v1.7.0 更新日志</a> ·
    <a href="../LICENSE">MIT 协议</a> ·
    <span>11 种语言</span>
  </p>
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
  <img src="../assets/cover.png" alt="ReviewDock v1.7.0 — Orca 多代理代码与架构联合评审工作台" width="100%" />
</div>

---

## 为什么选择 ReviewDock？

- **8 大 AI 代理并行找盲点**：同时调度 **Codex**、**Claude**、**Antigravity（Gemini/Claude）**、**Devin**、**Cursor**、**Pi**、**OpenCode** 与 **MiMo Code** 独立评审，支持同工具多模型副本（`+`）与跨模型 `2x` 共识去重。
- **★ Lead Reviewer 策展去噪**：可选指定一名 **★ Lead Reviewer**，在自动修改或定稿前合并重复/衍生问题、按 `#1/#2` 重排执行优先级、核验源码与第 2+ 轮修复 diff、上调/下调严重度，并剔除误报与过度设计。
- **统一代码与架构轮次——自动修复或只读暂停任选**：架构模式 1 轮即完成 **独立评审 → 轮内同行互审 → Lead 决策**。开启**自动修复**可按目标修改代码/文档（带 `fix-*.patch` LIFO 一键撤销，触达上限/暂停后主按钮直接显示**继续修复并复审 (第 N 轮)**、**仅复审 (第 N 轮)** 与**新开审阅**）；关闭**自动修复**则在每轮只读审完暂停，在内置阅读器查报告、按需在顶部输入补充说明并直接点击主按钮**继续第 N 轮审阅**。
- **100% 本地优先，零遥测**：复用当前活跃 Orca 对话（0 额外标签页），绝不自动 commit 或 push，无任何外部网络或代理，自动适配 Orca 深浅主题与 11 种界面语言。

## 两步快速上手

1. **在 Orca 中安装**：点击 [**在 Orca 中打开**](https://orca.dev/plugins/etheranl/reviewdock)，或运行：
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *（也可在 Orca 界面：**设置 → 插件 → 添加插件 → 从 Git URL…** 输入 `https://github.com/etheranl/reviewdock`。启用前 Orca 会展示全部 5 项权限供你确认。）*
2. **勾选评审代理并点击开始评审**：点击状态栏 `ReviewDock`，选择评审代理（可选 **★ Lead** 与 **代码 / 架构** 模式），点击**开始评审**——报告、排序缺陷账本、`file:line` 编辑器跳转与可撤销补丁即刻呈现在侧边栏。

## 功能预览

<table>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-dark.png" alt="Lead 策展排序缺陷账本、2x 共识与一键撤销补丁" width="100%" />
      <p align="center"><strong>策展缺陷账本与补丁撤销</strong><br/><sub>#1/#2 Lead 排序、2x 共识、误报剔除、行内修复/驳回/接受风险、撤销补丁与手动 +1 轮</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="Lead Reviewer 切换、实时角色流程图与 Codex Fast" width="100%" />
      <p align="center"><strong>★ Lead Reviewer、实时流程图与 Codex Fast</strong><br/><sub>代码/架构双模式切换、紧凑实时角色流、Codex Fast 终端 Hook 与 Devin 三段式选择器</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="架构模式轮内互审、内置报告阅读器与补充说明继续下一轮" width="100%" />
      <p align="center"><strong>架构轮内互审与补充说明续轮</strong><br/><sub>轮内独立评审 + 同行互审 + Lead 定稿、内置 Markdown 阅读器与可选补充说明继续第 2 轮</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="自适应 Orca 浅色主题与拖拽排序" width="100%" />
      <p align="center"><strong>浅色主题与本地优先打磨</strong><br/><sub>自适应 Orca 主题变量、11 种语言、卡片拖拽排序与同工具多模型（+）副本</sub></p>
    </td>
  </tr>
</table>

## 支持的代理

| 代理 | 调度通道 | 模型 | 推理强度 | 速度 / Fast | 说明 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | 终端 CLI（`serviceTier`） | 读取本机 Orca 目录；可选 **Fast** 通过活跃轮次终端 Hook 注入 `-c service_tier=priority` |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | 通过模型 ID | ✅ | 厂商 → 系列 → 强度三段式选择；活跃轮次自动绑定 `DEVIN_MODEL` Hook |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 解码本机 Orca 目录（含 `z1:` Zstd）；支持 `+` 同工具多模型槽位 |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | 通过变体 ID | 独立 Fast 遵循 Claude 客户端设置 |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | 支持 `auto` 与显式模型 ID |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 推理强度映射至 Pi `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | 支持 `default` 或显式模型 ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | 模型与速度遵循 MiMo Code 客户端设置 |

## 权限与本地安全保障

ReviewDock 作为 Orca `trusted-worker` 插件仅声明 **5 项最小必要权限**——零云端 API、零遥测、零代理、绝不自动执行 Git 提交或推送：

| 权限 / 机制 | 精确本地范围 |
| --- | --- |
| `workspace:read` / `workspace:write` | 读取聚焦工作区标识以精确锁定目标项目；切换侧边栏并点击缺陷 `file:line` 跳转 Orca 编辑器。 |
| `agent:read` / `agent:launch` / `terminal:send` | 复用当前活跃 Orca 对话或终端（0 额外标签页），并行拉起子评审代理并发送停止信号。 |
| 作用域限定的 `agent.launch.before` Hook | **仅在当前工作区存在活跃 ReviewDock 轮次时**注入 Codex `-c service_tier=priority`（仅终端 CLI）或 Devin `DEVIN_MODEL`，绝不修改 `~/.codex/config.toml` 或影响无关会话。 |
| 可逆补丁与 Bot Home 保护 | 按角色捕获 `fix-origin.patch` / `fix-reviewer-<slot>.patch` 支持 LIFO **撤销 / 重放**；Orca Bots 对话严格执行单轮只读（`bot-home-readonly`），全面保护 `SOUL.md`、`MEMORY.md` 与 `bot.json`。 |
| 可选审完自动关闭子会话 | 默认开启：释放已完成子评审，使用本地只读多因子指纹（`sessions.db`、`~/.codex/sessions`）仅清理 ReviewDock 临时 Devin CLI 会话（`rm --force`）并可恢复归档 Codex 评审会话（`codex archive`），始终保留主控与用户会话；关闭则传入 `--keep-open`。 |

## 可选：安装 `/cr` 对话技能

如果你希望在任意项目对话中直接输入 `/cr` 启动多轮评审，可安装固定至 `v1.7.0` 的纯英文内置技能：

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.7.0/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>完整功能参考、命令、文件路径与开发测试</strong></summary>

- **每工作区独立配置（`workspaceProfiles`）**：三层继承（当前工作区覆盖 → 同仓最近 sibling 只读继承 → 全局默认），集中存储于 `~/.orca/cr-models.json`（独占 `.lock` + SHA-256 CAS，不污染目标 Git 仓库）。
- **5 档范围与实时预览**：支持 `Auto`、`未提交`、`分支改动`、`最近提交`、`Full repo`（含 `reviewdock-coverage` 追踪）；架构模式下干净仓库自动回退 `architecture-baseline` 并提炼 `proposal-brief.md`。
- **停止收敛与本机只读缓存**：点击**停止**保证中断轮次结论为 `STOPPED`（绝不误判为 `PASS`）并保留部分补丁供撤销。模型发现与焦点识别仅做本机只读读取（`agent-model-catalog.db`、`profile-state.db`、`acp-messages` 与 `devin models list`）；活跃评审期间对 `devin acp` 注入 `DEVIN_MODEL`（显式传入 `--model` 时跳过）。
- **逐条缺陷账本与确定性门禁**：跨轮稳定 `RD-NNN`、`prepare-triage.mjs` 同步预分诊、未解析报告 / 缺 R2+ 验证 / 无效 Lead 确认 fail-closed 为 `INCOMPLETE`、一键 `Approve & Pass` 签核、**仅重跑缺失 (n)** 结转与零会话**按有效报告结算**。
- **拆分修复控制与主按钮续轮**：主开关**自动修复并复审** + 子开关**改由 Reviewer 修复**（提出者顺序自修或单评审自修并附未独立复核提示）；可写模式触达上限/中止且仍有高/中阻断项时，主按钮直接显示**继续修复并复审 (第 N 轮)**，次级提供**仅复审 (第 N 轮)**（手动改完后纯只读回归验证，不触发自动修复）与**新开审阅**；只读模式审完暂停后主按钮直接显示**继续第 N 轮审阅**（可选 `owner-notes.md` `0o600`，不污染工作区 `focus`）。
- **内置命令**：`ReviewDock: Toggle Panel`、`ReviewDock: Start Workspace Review`、`ReviewDock: Refresh Model Catalog`。
- **路径**：`~/.orca/cr-models.json`、`~/.orca/cr-reports/<project>/<runId>/`、`~/.orca/cr-reports/<project>/HISTORY.md`、环境变量 `REVIEWDOCK_UI_LOCALE`。

</details>

## 许可证

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
