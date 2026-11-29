---
name: cr
description: >-
  Run a structured single-agent or multi-agent joint code review (CR) workflow governed by
  ReviewDock (~/.orca/cr-models.json): reads selected reviewers, per-agent model/effort/speed,
  max review rounds soft-cap without Medium/High findings, and generates independent persistent
  review reports.
---

# ReviewDock `/cr` Multi-Agent Code Review Workflow / 多代理代码评审流程

> **Overview (EN):** Triggered by `/cr` (or `$cr`, `/skill:cr`). Reads `~/.orca/cr-models.json` (fail-closed if corrupted), launches read-only reviewers for the current workspace (Git diff + working tree, or non-Git source files), saves independent persistent reports under `~/.orca/cr-reports/<project>/<runId>/`, enforces `reviewPolicy.maxRounds` + `allowPassAtMaxRoundsWithoutMediumOrHigh` (any unresolved **Medium / High** finding always blocks), and supports `--panel-run <reportDir>` to resume panel-launched runs (such as Codex sessions). Always track `expected`, `actual`, and `failed` reviewers, keep completed reports when a reviewer fails, and never silently substitute an explicit reviewer without user authorization.

当你收到 `/cr`（或 `$cr`、`/skill:cr`）触发的代码评审指令时，严格按本流程执行。

## 1. 读取配置与确定评审阵容

1. 读取 `~/.orca/cr-models.json`（若不存在则提示用户打开 Orca 右侧 **ReviewDock** 面板或按默认配置单选 `codex`）。
   - **禁止静默覆盖损坏配置**：若配置文件 JSON 损坏或不可读，停止派发并保留原件，提醒用户修复后重试。
2. 读取：
   - `reviewers: AgentId[]`（已选评审代理列表，1 到 N 个）；
   - `agents[id]`（每个代理对应的 `model`、`effort`、`speed` / `serviceTier` / `fast`）；
   - `reviewPolicy.maxRounds`（单个需求最大来回审阅轮数，1–20，默认 `3`）；
   - `reviewPolicy.allowPassAtMaxRoundsWithoutMediumOrHigh`（`true`：达到或超过上限且无未决 Medium/High 时允许放行并列出低优项；`false`：仍须清零或由用户明确确认）。
3. **阵容确定与不可用代理授权规则**：
   - 区分三类来源：**用户显式点名** > **配置默认列表 (`reviewers`)** > **已获用户明确授权的替补**。
   - 在运行摘要和报告中完整记录 `expected`（预期代理）、`actual`（实际执行代理）、`failed`（失败/缺席代理）三个集合。
   - 若某代理不可用（未安装、未登录或启动失败）：**保留其他已完成代理的报告**；缺报告时保持未完成状态；替补或更换代理须先取得用户明确授权，严禁擅自用其他代理静默顶替用户点名代理。
4. **接续面板发起的运行（`--panel-run <reportDir>`）**：
   - 若指令包含 `--panel-run <dir>`（例如 `/cr codex --panel-run "<dir>"`），读取该目录下的 `run-meta.json` 与 `spec-<agent>.md`，复用同一范围与报告目录补跑指定代理，不重复启动已成功的其他代理。

## 2. 目标工作区与评审范围

1. 在当前项目工作区启动独立只读评审代理（禁止修改代码、提交、推送或切分支）。
2. 明确基础评审范围与补充重点（补充重点叠加而非替代基础范围）：
   - **Git 仓库**：记录主干基线（如 `main` / `origin/main`）、共同祖先 `merge-base`、当前 `HEAD`、`merge-base..HEAD` 全部提交与净差异，以及已暂存/未暂存/未跟踪改动。
   - **非 Git 目录**：审阅目标目录内项目源码、配置与测试，跳过依赖缓存、构建产物和指向目录外的软链接。
3. 报告写入独立持久目录 `~/.orca/cr-reports/<project>/<runId>/<agent>-review.md`（不覆盖已有运行）。

## 3. 轮次计数与放行门禁

- **首轮计为第 1 轮**；每完成一轮「修复 → 重审」递增 1 轮。
- 缺报告时保持未完成状态，不得放行。
- **任意轮次只要存在未决 Medium / High 问题，一律硬阻断**，必须修复并复审。
- 达到或超过 `maxRounds` 且无未决 Medium / High 问题时：
  - 若 `allowPassAtMaxRoundsWithoutMediumOrHigh` 为 `true`：不再阻断，明确列出低优项（Low / Info）建议供用户参考后放行；
  - 若 `allowPassAtMaxRoundsWithoutMediumOrHigh` 为 `false`：仍不自动放行，须将剩余问题清零或由用户明确确认后通过。

## 4. 聚合与汇报

- 多代理联合评审时，汇总各位评审代理的结论、去重合并重复发现、标注严重度（High / Medium / Low / Info）与文件行号，并附上每份独立报告的路径。
- 明确给出本轮门禁结论（`PASS` / `PASS_WITH_NOTES` / `NEEDS_FIX` / `INCOMPLETE`）以及当前轮次 `round / maxRounds`。
