<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>在 Orca 中同时调用 Codex、Claude、Gemini、Devin 与 Cursor 联合评审代码与方案——发现真缺陷、先确认修复方案、支持可撤销补丁，100% 本地运行。</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>在 Orca 中打开 →</strong></a> ·
    <a href="../CHANGELOG.md">v2.3.1 更新日志</a> ·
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
  <img src="../assets/cover.png" alt="ReviewDock v2.1.1 — 在 Orca 中联合评审代码与方案、确认修复思路并支持按轮撤销补丁" width="100%" />
</div>

---

## 为什么选择 ReviewDock？

- **8 大 AI 代理并行找盲点**：同时调度 **Codex**、**Claude**、**Antigravity（Gemini/Claude）**、**Devin**、**Cursor**、**Pi**、**OpenCode** 与 **MiMo Code** 独立评审，支持各通道自动追踪最新模型（`Latest`）、同工具多模型副本（`+`）与跨模型 `2x` 共识去重。
- **统一代码与架构审阅流——零开关自动收敛**：每次评审同时检查**具体代码实现缺陷与架构/设计质量**，支持 6 档范围（`自动`、`未提交改动`、`最近一次提交`、`当前分支`、`全仓库`、`设计方案（实施前）`；`自动`在干净仓库或非 Git 目录平滑回退至方案审阅）。`设计方案（实施前）`支持**混合输入**（0–3 份可选设计文档 + 当前对话增量）、强制只读代码库核验与严守「绝不写业务代码」的自动修订边界。`≥ 2` 位评审代理时，可通过顶层 **终审汇总** 下拉直接指定 **★ Lead Reviewer**（独立评审后由 Lead 终审并汇总出 **1 份权威设计结论**，只读模式也执行，跳过互审），或保持「多评审互审（无 Lead）」自动执行轮内同行互审，并通过保守 `issueResolutions` 机制收敛账本（凭证据撤回误报、共识确认/降级或保留分歧待拍板）。
- **Apple macOS HIG 原生侧边栏、实时流式缺陷与多轮历史翻页**：评审进行中实时预览新到达缺陷，通过 `◀ R1 / R2 ▶` 翻页只读回溯历轮结果、修复摘要与补丁，在可续审态直接调整**自动修复**或评审阵容，一键触发**修复并复审**、**仅复审**或 `fix-*.patch` LIFO 撤销。
- **100% 本地优先，零遥测**：复用当前活跃 Orca 对话（0 额外标签页），绝不自动 commit 或 push，无任何外部网络或代理，仅声明 **5 项最小权限**，自动适配 Orca 深浅主题与 11 种界面语言。
- **支持 Orca 配对远端设备（跨系统联合编排）**：自动识别配对 Orca 服务器上的工作区（支持 macOS 桌面 ↔ Windows / Linux 主机），实时拉取远端已安装 Agent 与模型目录、按主机隔离工作区配置，通过官方联合编排（`--on <environment>`）在远端原生执行评审，并将进度、缺陷台账与报告镜像同步回本机侧边栏（零新增权限）。

## 两步快速上手

1. **在 Orca 中安装**：点击 [**在 Orca 中打开**](https://orca.dev/plugins/etheranl/reviewdock)，或运行：
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *（也可在 Orca 界面：**设置 → 插件 → 添加插件 → 从 Git URL…** 输入 `https://github.com/etheranl/reviewdock`。启用前 Orca 会展示全部 5 项权限供你确认。）*
2. **选择范围与评审代理并点击开始审阅**：点击状态栏 `ReviewDock`，选择范围（`自动` / `未提交改动` / `最近一次提交` / `当前分支` / `全仓库` / `设计方案（实施前）`）与评审代理（指定 **★ Lead** 走 Lead 终审，不选 Lead 则自动同行互审），点击**开始审阅**——报告、排序缺陷账本、`file:line` 编辑器跳转与可撤销补丁即刻呈现在侧边栏。

## 功能预览

<table>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-dark.png" alt="6 档统一范围、顶部自动修复、Apple macOS HIG 侧边栏与同工具多模型副本" width="100%" />
      <p align="center"><strong>统一配置、顶部自动修复与多模型副本</strong><br/><sub>6 档范围、顶部自动修复、Apple macOS HIG 侧边栏、Codex Fast Hook、Devin 三段式选择与 (+) 副本</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="多轮历史翻页、Lead 策展排序、行内分诊与按轮补丁撤销" width="100%" />
      <p align="center"><strong>多轮翻页、Lead 策展与按轮补丁撤销</strong><br/><sub>◀ R1 / R2 ▶ 历轮翻页、#1/#2 Lead 排序、行内修复/驳回/接受风险、按轮 Undo 补丁与紧凑底部栏</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="修复前方案确认、运行中实时缺陷、48px 停止栏与内置报告阅读器" width="100%" />
      <p align="center"><strong>实时缺陷、修复方案确认与报告阅读器</strong><br/><sub>已确认修复方案、运行中渐进缺陷预览、48px 单行停止栏与内置 Markdown 阅读器</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="原生 macOS 浅色主题、顶部自动修复与多轮缺陷账本" width="100%" />
      <p align="center"><strong>原生 macOS 浅色主题与本地优先打磨</strong><br/><sub>自适应 Orca 主题变量、11 种语言、顶部自动修复、多轮缺陷账本与零遥测</sub></p>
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
| 可逆补丁与 Bot Home 保护 | 按角色捕获 `fix-origin.patch` / `fix-reviewer-<slot>.patch` 支持 LIFO **撤销 / 重放**；当由当前会话（非评审者）修复时，会先提交修复思路（`fix-plan.md`）并等待评审确认后再改代码；Orca Bots 对话严格执行单轮只读（`bot-home-readonly`），全面保护 `SOUL.md`、`MEMORY.md` 与 `bot.json`。 |
| 可选审完自动关闭子会话 | 默认开启：释放已完成子评审，使用本地只读多因子指纹（`sessions.db`、`~/.codex/sessions`）仅清理 ReviewDock 临时 Devin CLI 会话（`rm --force`）并可恢复归档 Codex 评审会话（`codex archive`），始终保留主控与用户会话；关闭则传入 `--keep-open`。 |

## 可选：安装 `/cr` 对话技能

如果你希望在任意项目对话中直接输入 `/cr` 启动多轮评审，可安装固定至 `v2.3.1` 的纯英文内置技能：

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v2.3.1/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>完整功能参考、命令、文件路径与开发测试</strong></summary>

- **每工作区独立配置（`workspaceProfiles`）**：三层继承（当前工作区覆盖 → 同仓最近 sibling 只读继承 → 全局默认），集中存储于 `~/.orca/cr-models.json`（独占 `.lock` + SHA-256 CAS，不污染目标 Git 仓库）。
- **6 档统一范围、实施前设计评审与零开关自动收敛**：支持 `自动`（有代码改动审代码，干净仓库或非 Git 目录自动回退方案审阅）、`未提交改动`、`最近一次提交`、`当前分支`、`全仓库`（`Full repo`，含 `reviewdock-coverage` 追踪）与`设计方案（实施前）`（混合输入 0–3 份设计文档 + 对话增量 `proposal-brief.md`、强制只读代码库核验、仓内文档原地可撤销修订或纯对话/外部文档仅写 `revised-proposal.md` + 差异快照及非设计文件改动告警）；`≥ 2` 代理时顶层 **终审汇总** 支持选 **★ Lead** 汇总 1 份权威终稿（嵌入 `review-summary.md` 与 `lead-confirmation.md`）或自动轮内互审收敛账本与独立 `互审 · <代理>` 报告标签。
- **停止收敛与本机只读缓存**：点击**停止**保证中断轮次结论为 `STOPPED`（绝不误判为 `PASS`）并保留部分补丁供撤销。模型发现与焦点识别仅做本机只读读取（`agent-model-catalog.db`、`profile-state.db`、`acp-messages` 与 `devin models list`）；活跃评审期间对 `devin acp` 注入 `DEVIN_MODEL`（显式传入 `--model` 时跳过）。
- **逐条缺陷账本与确定性门禁**：跨轮稳定 `RD-NNN`、`prepare-triage.mjs` 同步预分诊、未解析报告 / 缺 R2+ 验证 / 无效 Lead 确认 fail-closed 为 `INCOMPLETE`、一键 `Approve & Pass` 签核、**仅重跑缺失 (n)** 结转与零会话**按有效报告结算**。
- **顶部自动修复与紧凑 macOS 底部操作栏**：空闲态与可续审态均将**自动修复**（`关闭` / `当前会话` / `评审代理`，附 `fix-*.patch` LIFO 撤销）置于顶部；底部紧凑 macOS 桌面固定操作栏随状态清晰呈现主次动作（`开始审阅`、`停止`、`修复并复审` / `仅复审` / `新建审阅` 及可选 `owner-notes.md` `0o600`）。
- **内置命令**：`ReviewDock: Toggle Panel`、`ReviewDock: Start Workspace Review`、`ReviewDock: Refresh Model Catalog`。
- **路径**：`~/.orca/cr-models.json`、`~/.orca/cr-reports/<project>/<runId>/`、`~/.orca/cr-reports/<project>/HISTORY.md`、环境变量 `REVIEWDOCK_UI_LOCALE`。

</details>

## 许可证

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
