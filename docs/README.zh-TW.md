<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>在 Orca 中同時調用 Codex、Claude、Gemini、Devin 與 Cursor 聯合審查程式碼與方案——捕捉真缺陷、先確認修復計畫、套用可復原補丁，100% 本地運行。</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>在 Orca 中開啟 →</strong></a> ·
    <a href="../CHANGELOG.md">v2.3.1 更新日誌</a> ·
    <a href="../LICENSE">MIT 授權</a> ·
    <span>11 種語言</span>
  </p>
  <p>
    <a href="../README.md">English</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <strong>繁體中文</strong> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.pt.md">Português</a> ·
    <a href="README.ru.md">Русский</a> ·
    <a href="README.tr.md">Türkçe</a> ·
    <a href="README.de.md">Deutsch</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock v2.1.1 — 在 Orca 中聯合審查程式碼與方案、確認修復計畫並按輪復原補丁" width="100%" />
</div>

---

## 為什麼選擇 ReviewDock？

- **8 大 AI 代理並行捕捉盲點**：同步調度 **Codex**、**Claude**、**Antigravity（Gemini/Claude）**、**Devin**、**Cursor**、**Pi**、**OpenCode** 與 **MiMo Code** 獨立審查，支援自動追蹤最新模型（`Latest`）、同工具多模型副本（`+`）與跨模型 `2x` 共識去重。
- **統一程式碼與架構審查流——零開關自動收斂**：每次審查同時檢視**具體程式實作缺陷與架構/設計品質**，支援 6 級範圍（`自動`、`未提交變更`、`最新提交`、`目前分支`、`全倉庫`、`設計方案（實作前）`；`自動`在乾淨倉庫或非 Git 目錄平滑回退至方案審查）。`設計方案（實作前）`支援**混合輸入**（0–3 份可選設計文件 + 目前對話增量）、強制唯讀程式碼庫核驗與嚴守「不改業務程式碼」的自動修訂邊界。`≥ 2` 位審查代理時，透過頂層 **終審彙總** 下拉指定 **★ Lead Reviewer** 輸出 **1 份權威設計結論**（唯讀模式亦執行，跳過互審），或保留多評審互審透過保守 `issueResolutions` 收斂帳本與 `review-summary.md`。
- **Apple macOS HIG 原生側邊欄、即時漸進缺陷與多輪歷史翻頁**：審查進行中即時預覽新到達缺陷，透過 `◀ R1 / R2 ▶` 翻頁唯讀回溯歷輪結果、修復摘要與補丁，於可續審態直接編輯**自動修復**或審查陣容，一鍵執行**修復並複審**、**僅複審**或 `fix-*.patch` LIFO 復原。
- **100% 本地優先、零遙測**：重用目前活躍 Orca 對話（0 額外分頁），絕不自動 commit 或 push，無外部網路與代理，僅宣告 **5 項最小權限**，自動跟隨 Orca 深淺主題與 11 種介面語言。
- **支援 Orca 配對遠端裝置（跨系統聯合編排）**：自動偵測配對 Orca 伺服器上的工作區（支援 macOS 桌面 ↔ Windows / Linux 主機），即時查詢遠端已安裝 Agent 與模型目錄、依主機隔離設定，透過官方聯合編排（`--on <environment>`）在遠端原生執行審查，並將即時進度、缺陷台帳與報告鏡像回本機側邊欄（零新增權限）。

## 兩步快速開始

1. **在 Orca 中安裝**：點擊 [**在 Orca 中開啟**](https://orca.dev/plugins/etheranl/reviewdock)，或執行：
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *（亦可於 Orca 介面：**設定 → 外掛程式 → 新增外掛程式 → 從 Git URL…** 輸入 `https://github.com/etheranl/reviewdock`。啟用前 Orca 會列出全部 5 項權限供確認。）*
2. **選擇範圍與審查代理並點擊開始審查**：點擊狀態列 `ReviewDock`，挑選範圍與審查代理（指定 **★ Lead** 走終審，不選 Lead 則自動同儕互審）並點擊**開始審查**——報告、排序缺陷帳本、`file:line` 編輯器跳轉與可復原補丁隨即顯示於側邊欄。

## 畫面預覽

<table>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-dark.png" alt="6 級統一範圍、頂部自動修復、Apple macOS HIG 側邊欄與同工具多模型副本" width="100%" />
      <p align="center"><strong>統一設定、頂部自動修復與多模型副本</strong><br/><sub>6 級範圍、頂部自動修復、Apple macOS HIG 側邊欄、Codex Fast Hook、Devin 三段式選擇與 (+) 副本</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="多輪歷史翻頁、Lead 策展排序、行內分診與按輪補丁復原" width="100%" />
      <p align="center"><strong>多輪翻頁、Lead 策展與按輪補丁復原</strong><br/><sub>◀ R1 / R2 ▶ 歷輪翻頁、#1/#2 Lead 排序、行內修復/駁回/接受風險、按輪 Undo 補丁與精簡底欄</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="修復前計畫確認、執行中即時缺陷、48px 停止列與內建報告閱讀器" width="100%" />
      <p align="center"><strong>即時缺陷、修復計畫確認與報告閱讀器</strong><br/><sub>已核准修復計畫、執行中漸進缺陷預覽、48px 單行停止列與內建 Markdown 閱讀器</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="原生 macOS 淺色主題、頂部自動修復與多輪缺陷帳本" width="100%" />
      <p align="center"><strong>原生 macOS 淺色主題與本地優先工藝</strong><br/><sub>自適應 Orca 主題變數、11 種語言、頂部自動修復、多輪缺陷帳本與零遙測</sub></p>
    </td>
  </tr>
</table>

## 支援的代理

| 代理 | 調度通道 | 模型 | 推理強度 | 速度 / Fast | 說明 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | 終端 CLI（`serviceTier`） | 讀取本機 Orca 目錄；可選 **Fast** 透過活躍輪次終端 Hook 注入 `-c service_tier=priority` |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | 透過模型 ID | ✅ | 廠商 → 系列 → 強度三段式選擇；活躍輪次自動綁定 `DEVIN_MODEL` Hook |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 解碼本機 Orca 目錄（含 `z1:` Zstd）；支援 `+` 同工具多模型槽位 |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | 透過變體 ID | 獨立 Fast 遵循 Claude 用戶端設定 |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | 支援 `auto` 與明確模型 ID |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 推理強度對應至 Pi `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | 支援 `default` 或明確模型 ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | 模型與速度遵循 MiMo Code 用戶端設定 |

## 權限與本地安全

ReviewDock 以 Orca `trusted-worker` 外掛程式運行，僅宣告 **5 項最小必要權限**——零雲端、零遙測、零代理、絕不自動提交或推送：

| 權限 / 機制 | 精確本地範圍 |
| --- | --- |
| `workspace:read` / `workspace:write` | 讀取聚焦工作區以鎖定正確專案；切換側邊欄並透過 `file:line` 跳轉 Orca 編輯器。 |
| `agent:read` / `agent:launch` / `terminal:send` | 重用現有 Orca 對話或終端（0 額外分頁），並行啟動子審查代理並傳送停止訊號。 |
| 作用域限定的 `agent.launch.before` Hook | **僅於該工作區有活躍 ReviewDock 輪次時**注入 Codex `-c service_tier=priority`（限終端 CLI）或 Devin `DEVIN_MODEL`，絕不改動 `~/.codex/config.toml` 或無關工作階段。 |
| 可逆補丁與 Bot Home 保護 | 依角色擷取 `fix-origin.patch` / `fix-reviewer-<slot>.patch` 支援 LIFO **復原 / 重套**；當由目前對話（非審查者）修復時，會先提交修復思路（`fix-plan.md`）並待審查者確認後再修改程式碼；Orca Bots 對話嚴格單輪唯讀（`bot-home-readonly`），全面保護 `SOUL.md`、`MEMORY.md` 與 `bot.json`。 |
| 可選審完自動關閉子工作階段 | 預設開啟：釋放已完成子審查員，透過本地唯讀指紋（`sessions.db`、`~/.codex/sessions`）僅移除 ReviewDock 暫時 Devin CLI 工作階段（`rm --force`）與可還原歸檔 Codex 審查（`codex archive`），始終保留主控與使用者對話；關閉則傳入 `--keep-open`。 |

## 選用：安裝 `/cr` 對話技能

若希望在專案對話直接輸入 `/cr` 驅動多輪審查，可安裝鎖定至 `v2.3.1` 的純英文內建技能：

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v2.3.1/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>完整功能參考、命令與設定路徑</strong></summary>

- **每工作區獨立設定（`workspaceProfiles`）**：三層解析（目前工作區覆寫 → 同倉最近 sibling 唯讀繼承 → 全域預設），儲存於 `~/.orca/cr-models.json`（獨佔 `.lock` + SHA-256 CAS）。
- **6 級統一範圍、實作前設計審查與零開關自動收斂**：`自動`（有變更審程式碼，乾淨倉庫或非 Git 目錄自動回退方案審查）、`未提交變更`、`最新提交`、`目前分支`、`全倉庫`（`Full repo`，含 `reviewdock-coverage`）與`設計方案（實作前）`（混合輸入 0–3 份設計文件 + 對話增量 `proposal-brief.md`、唯讀程式碼庫核驗、倉內文件原地可復原修訂或純對話/外部文件僅寫 `revised-proposal.md` + 差異快照與非設計檔案修改警示）；`≥ 2` 代理選 Lead 走終審，未選 Lead 自動輪內同儕互審。
- **停止收斂與本機唯讀快取**：點擊**停止**保證中斷輪次結算為 `STOPPED`（絕不誤判為 `PASS`）。模型探索與焦點識別僅本機唯讀讀取 `agent-model-catalog.db`、`profile-state.db`、`acp-messages` 與 `devin models list`；活躍審查期間對 `devin acp` 注入 `DEVIN_MODEL`（顯式傳入 `--model` 時略過）。
- **缺陷帳本、頂部自動修復與精簡 macOS 底部操作列**：跨輪穩定 `RD-NNN`、`prepare-triage.mjs`；空閒與可續審檢視皆將**自動修復**（`關閉` / `目前對話` / `評審代理`）置頂，搭配精簡 macOS 固定底欄（`修復並複審` / `僅複審` / `新建審閱`、可選 `owner-notes.md` `0o600`、**僅重試缺失 (n)** 與零工作階段**按有效報告結算**）。
- **命令**：`ReviewDock: Toggle Panel`、`ReviewDock: Start Workspace Review`、`ReviewDock: Refresh Model Catalog`；環境變數 `REVIEWDOCK_UI_LOCALE`。

</details>

## 授權條款

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
