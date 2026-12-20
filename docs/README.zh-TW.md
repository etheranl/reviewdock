<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Orca 多代理聯合程式碼評審工作台</strong></p>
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
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock">Orca 外掛頁面</a> ·
    <a href="../CHANGELOG.md">更新日誌</a> ·
    <a href="../LICENSE">MIT 授權條款</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock 封面圖" width="100%" />
</div>

---

**ReviewDock** 是一款專為 [Orca](https://orca.dev) 打造的本機優先側邊欄與狀態列程式碼評審工作台。在 8 大 AI 代理中自由勾選 1–N 位評審員，統一調整模型、思考強度與輪數門禁，一鍵對目前聚焦工作區發起平行唯讀審閱——全程零外連、零反代、零遙測，語言與主題原生跟隨 Orca 用戶端。

## 快速上手

1. **安裝 ReviewDock**：
   - **命令列**：
     ```bash
     orca plugin install etheranl/reviewdock
     ```
   - **Orca 介面**：開啟 **Settings → Plugins → Add plugin → From a Git URL…** 填入 `https://github.com/etheranl/reviewdock`（或由 [Orca 外掛頁面](https://orca.dev/plugins/etheranl/reviewdock) 安裝）。
   *(首次啟用程式碼外掛時，Orca 會顯示確切權限清單並要求 `--approve <fingerprint>` 確認。)*
2. **開啟面板**：點擊 Orca 狀態列的 `ReviewDock`（或在命令面板執行 `ReviewDock: Toggle Panel`）。
3. **設定陣容**：選擇預設檔位（`快速 CR` / `均衡 CR` / `深度 CR`）或自訂模型、思考強度與參與代理。
4. **發起評審**：
   - 點擊 **發起評審**，立即併發啟動全部已選代理（含 **Codex**）對目前聚焦工作區執行唯讀評審，並將獨立報告寫入 `~/.orca/cr-reports/`。
   - *(選用)* 若希望由聊天代理自動驅動多輪 **評審 → 修復 → 複審** 閉環，安裝 [`skills/cr/SKILL.md`](../skills/cr/SKILL.md) 後在專案聊天室輸入 `/cr` 即可。

## 核心特性

- **復用目前活躍對話 + Orca 原生編排調度（0 新增分頁）**：預設優先復用你目前開啟且最活躍的原生 Orca Chat（基於 Orca `1.4.287+` `orca agent send`）或聚焦執行中代理終端，透過 **Orca Orchestration**（`orca orchestration worker-start`）原生並行調度全部 8 大評審代理（含 **Codex** 與 **Devin**）；審完由 Orca 自動釋放子評審並保留原對話（舊版 Orca 或空工作區自動回退為單開 1 個主控會話）。
- **按專案 / worktree 獨立儲存設定（`workspaceProfiles`）**：自動為每個專案 worktree 獨立儲存評審陣容、模型/思考/速度、預設、評審策略及專屬評審焦點，集中儲存於 `~/.orca/cr-models.json` 絕不污染目標 Git 倉庫。採三層解析（**目前工作區覆寫 → 同倉最新 sibling 繼承（編輯或發起前純唯讀）→ 全域預設**），並提供頂部精簡狀態條一鍵 **設為全域預設** 與 **還原全域預設**。
- **雙模式評審切換（`程式碼` / `架構方案`）**：在 **程式碼** 評審與 **架構方案** 技術設計評審間一鍵切換（依工作區三層繼承持久化）。進入 **架構方案** 模式後，乾淨的 Git 工作區絕不阻擋啟動（自動回落至儲存庫架構與目前對話方案），複用對話主控先將對話提案提煉寫入 `<reportDir>/proposal-brief.md`，且**完整支援自動修復與評審者自修雙開關**（目標感知修改：程式碼庫直接修改程式碼/文件並產生可 LIFO 還原的 `fix-*.patch`，純對話方案自動修訂 `proposal-brief.md` / `round-<r>/revised-proposal.md`；僅 `bot-home-readonly` 維持嚴格單輪唯讀）。
- **Orca Bots 區域原生支援**：支援直接從 Orca Bot 對話開啟 ReviewDock，無需額外選擇目標專案，預設直接評審**目前 Bot 對話**（`bot-home-readonly`，嚴格單輪唯讀，自動將目前對話上下文提煉為 `proposal-brief.md`，完整保護 `SOUL.md`、`MEMORY.md`、`bot.json` 與所有 Bot Home 檔案不被修改）。
- **5 檔審閱範圍切換 + 即時範圍與修復者預判**：提供 **自動**（預設）/ **未提交** / **相對主分支** / **最近提交** / **全倉**（`Full repo`）5 檔切換與即時預覽；智慧「自動」檔在特性分支審 `merge-base..HEAD`、主分支有改動審工作區、主分支乾淨時統一鎖定 `HEAD~1..HEAD`；**全倉**（`Full repo`）同時支援 Git 與非 Git 目錄，自動略過 `.gitignore`、相依套件、建置快取與二進位檔案。
- **內建 Orca 風格 Markdown 報告閱讀器**：點擊 **紀要**、**報告** 或已完成代理列，直接在 ReviewDock 面板內切換頁籤閱讀 `review-summary.md`、各代理報告、自修紀錄與 `HISTORY.md`，並可點擊 `file:line` 直跳 Orca 編輯器。
- **逐條發現台帳（`findings-ledger.json`）、穩定跨輪 `RD-NNN` 與面板逐條處置**：自動解析 `reviewdock-findings` 結構化清單（支援可選 `evidence` 證據欄位並相容 Markdown 回退），透過 `<reportDir>/findings-ledger.json` 與同步腳本 `<reportDir>/prepare-triage.mjs` 分配跨輪穩定的 `RD-001`… 編號，對缺少證據的阻斷項標註「無證據」，獨立追蹤真實性 / 處置 / 驗證三維狀態並標註共識（`2x`）；在側邊欄可點擊 `file:line` 直跳 Orca 編輯器，亦可對每條發現直接執行 **選修 / 駁回 / 接受風險**（支援內聯填寫簡短理由並即時持久化）。
- **可選 Lead Reviewer 綜合把關與極簡即時角色流程圖**：在任意已選取的評審卡片上（含 `codex__2` 等同工具副本槽位）可指定唯一 **Lead Reviewer**（`★ Lead`，按工作區 3 層繼承持久化；取消選取/刪除槽位時自動清除；單評審員時自動跳過），面板內即時展示極簡角色流程圖（`初審 → [★ Lead →] 修復 / 唯讀`），隨陣容、Lead、模式與修復策略即時更新。Lead 在第 1 輪獨立評審（嚴格 O8 隔離）及架構跨輪互審中正常參與，隨後執行**嚴格唯讀的 Lead 綜合把關**（優先復用原會話，退出時自動按原模型與 Hook 兜底重啟）——對全部收到的問題執行**重新合併去重**（`merged`/`mergedInto`，吸收來源並執行環路/懸空目標 fail-closed 校驗）、**重排優先順序**（`#1`、`#2`… 貫穿台帳、摘要、面板與修復佇列）、**對照真實源碼核驗**（含第 2 輪起對 `git diff` / `fix-*.patch` 修復改動的合理性審閱）、**重新評級**（同時支援升級進入阻斷修復佇列與降級移出自動修復，並保留原始嚴重度 `originalSeverity`）以及**去除誤報與不合理/過度設計/超出範圍的改動建議**（`rejectionCategory`），缺失或解析失敗嚴格 fail-closed 維持 `INCOMPLETE`；架構模式下在互審收斂後輸出按優先順序整理並附帶「已駁回 / 裁剪方案」說明的 **Lead 最終確認架構優化建議**。
- **同工具多模型並行聯審槽位（`+` 新增副本）**：點擊任意代理卡片右上角 `+` 即可於目前工作區獨立新增同工具副本槽位（`<agent>__2`，單工具最多 4 份 / 全域最多 12 個副本），讓同一工具以不同模型並行互審（例如 **Antigravity** 同時執行 **Claude Opus** 與 **Gemini**），各槽位獨立設定模型/思考/速度、各自輸出 `<slotId>-review.md` 並參與跨模型 `2x` 去重共識；同批有多個不同模型 Devin 槽位時自動序列派發，防止 `DEVIN_MODEL` 串台。
- **8 大 AI 代理，即時本機目錄探索（`z1:` Zstd 解碼 + Devin 回退）**：支援 **Codex**、**Devin**（供應商 → 模型系列 → 思考強度三段式單模型，可選 `DEVIN_MODEL` Hook，優先 Devin Desktop 快取並支援 `orca-cache` 即時回退）、**Antigravity**、**Cursor**、**Claude**、**Pi**、**MiMo Code**、**OpenCode**，跨 macOS / Linux / Windows 原生解碼新版 Orca `agent-model-catalog.db` 的 `z1:` Zstd 壓縮列。
- **英文基準，原生跟隨 Orca 11 種語言**：預設以英文為基準，並自動跟隨 Orca 的 `uiLanguage`（`en`、`zh`、`zh-Hant`、`ko`、`ja`、`es`、`fr`、`pt`、`ru`、`tr`、`de`）同步切換面板、狀態列、指令回饋與生成的評審報告語言；支援 `REVIEWDOCK_UI_LOCALE` 手動覆蓋。
- **確定性品質門禁、逐條驗證、全倉覆蓋度與一鍵人工簽收**：獨立設定 `maxRounds`（面板步進 `1–5`，舊設定中最大 `20` 的值仍然生效）與 **僅剩低優自動通過** 開關（適用於每一輪）。未解決的 **Medium / High** 一律阻斷；無法解析的非阻斷報告及第 2 輪起漏寫必需 `reviewdock-verification` 的報告強制 fail-closed 為 `INCOMPLETE`（`unparsedReport` / `missingVerification`，絕不誤判 `PASS` 或誤觸發收斂熔斷）；全倉（`Full repo`）首輪追蹤 `reviewdock-coverage`，覆蓋不完整或未聲明時降級為 `PASS_WITH_NOTES`；作者/修復者將阻斷項判為誤報（`skipped`）或第 2 輪爭議項落為 `NEEDS_SIGN_OFF`（覆審撤回須附帶已核對反證）並提供 **確認通過** 簽收列；使用者逐條駁回或接受風險後可落為 `PASS_WITH_NOTES` 並保留完整理由；第 2 輪起回歸摘要顯示 `已驗證 n / N 條阻斷級發現` 與各評審者報告/獨有且被確認發現數，單評審直接修復亦標註未經獨立覆審驗證，並以 `review-summary.md` 為最終結論唯一來源。
- **手動續輪——可寫 `+1` 修復複審 & 唯讀補充說明續輪（雙模式通用）**：
  - **自動修復開啟（`autoFix = true`，程式碼 & 架構雙模式）**：ReviewDock 達到 `maxRounds` 時仍自動硬停止；若滿輪或收斂暫停後仍有可執行的高危/中危阻塞問題（遵循使用者處置與主評裁決；`bot-home-readonly` 不顯示），結果區提供 **繼續修復並複審一次**（`cr.continueFixAndReReview`）——僅將本次執行的 `run-meta.json` 上限加 `+1`（不改 `~/.orca/cr-models.json`），原位複用 `runDir`、`findings-ledger.json`（保留 `RD-NNN` 與使用者處置）及歷史 `fix-*.patch`，於 `round-<N+1>/` 執行一輪後再次硬停止。
  - **未勾選直接改（`autoFix = false`，程式碼 & 架構雙模式）**：每輪唯讀結束後自動暫停供檢視，不修改任何儲存庫檔案；結果區提供選填 **補充說明輸入框** 與 **繼續第 N 輪** 按鈕（`cr.continueNextRound`），不改 `~/.orca/cr-models.json`，將選填說明（≤16 KiB）安全寫入 `round-<r+1>/owner-notes.md`（`0o600`，絕不拼接進 Shell 指令），重新快照目前工作區改動並原位保留台帳與使用者處置，繼續唯讀執行下一輪後再次暫停（支援 `R1 → R2 → R3 …`）。
- **重試僅重跑缺失評審與跳過即時結算**：當某輪停在 `INCOMPLETE` 或 `STOPPED` 時，點擊 **重跑缺失 (n)** 會將同輪既有有效報告（含 `proposal-brief.md`、第 2 輪收斂鎖上下文、原始耗時與使用者逐條處置）唯讀複製至新執行目錄，僅重新派發失敗、缺失、無法解析、漏寫驗證塊或調整模型設定的槽位；同步提供次級 **重跑全部** 按鈕、進度與摘要中的 **沿用** 標記、程式碼基線變更自動回退全量重跑，以及取消勾選失敗評審後點擊 **沿用有效報告結算** 零會話直接結算。
- **架構模式統一單輪模型（1 輪 = 獨立評審 + 輪內同儕互審 + Lead 拍板）**：**架構方案** 模式下不依槽位拆分專項視角，**單一輪次 `Round r`** 內依序完成 **子階段 `r.1` 並行獨立評審**（嚴格 O8 隔離）→ **子階段 `r.2` 並行輪內同儕互審**（`<slotId>-cross-review.md`，審閱同儕 `r.1` 報告並維持 `r.2` 內 O8 隔離，優先複用原會話，不再佔用第 2 輪）→ **子階段 `r.3` Lead 綜合把關拍板**（設 Lead 且 ≥2 評審時；單評審自動跳過 `r.2`/`r.3`）。勾選自動修改時依目標修改程式碼/文件或方案文件並自動開啟下一輪完整 `獨立+互審+Lead` 驗證直至收斂或達 `maxRounds`；未勾選時審完本輪自動暫停，並完全相容舊版 v1.6.2 紀錄。
- **拆分雙修復開關、即時預判、反拉鋸收斂閘門與角色化補丁一鍵復原**：
  - **自動修復並複審**（新安裝預設 **開啟**；舊設定若顯式設為 `false` 遷移時保持唯讀）：僅允許**復用的目前原對話**在 Git 工作區做最小外科手術式修復，背景評審全程唯讀。若無可用原對話或非 Git 目錄，執行自動降級為唯讀（絕不默默讓評審代理改碼），並在下方即時顯示修復執行者預判。
  - 從屬開關 **允許評審代理修復**（預設 **關閉**；主開關關閉時停用但保留既有勾選態）：多評審（≥ 2 個）時先並行唯讀評審，再僅由提出中高危阻斷問題的評審者**依序各自修復**（共識問題僅歸首位提出者，每個修復槽位產生獨立 `fix-reviewer-<slotId>.patch`）並進入下一輪回歸覆核；單評審（1 個）時支援直接自修，並在摘要與面板中明確提示**「修復未經獨立覆核（單評審修復模式）」**。
  - 全程嚴禁自動 `git commit` / `push` / 切分支；僅客觀 **高 / 中危** 缺陷觸發修復，第 2 輪起嚴格回歸核對，不收斂或震盪時自動熔斷（`已熔斷 · 需裁決`）；一鍵 **復原 / 重做** 採用角色化修補檔（`fix-origin.patch` / `fix-reviewer-<agent>.patch`，相容舊 `fix-<agent>.patch`）。
- **停止立即收斂、子 Worker 釋放與嚴格原生工作階段清理**：執行中點擊 **停止** 串行執行 `orca orchestration worker-stop` + `worker-release`（聚焦終端主控附加 `--interrupt`）、有界收斂並擷取中途部分補丁支援復原，並保證停止後半成品報告結論恆為 `STOPPED`（絕不誤判 `PASS`）。開啟 **審完自動關閉子評審工作階段**（預設開）時，釋放子 worker 並以專屬多因子指紋（`spec-<agent>.md`、`taskId` 或非主控 worker UUID）執行原生清理——**Devin** 清理暫時評審工作階段（`rm --force`）、**Codex** 僅執行可復原歸檔（`codex archive <uuid>`），主控與使用者工作階段無條件保留；關閉該開關時透傳 `--keep-open` 並跳過全部清理。
- **精煉持久評審紀要**：自動於 `~/.orca/cr-reports/` 下寫入精煉彙總 `review-summary.md`、`LATEST-SUMMARY.md` 與專案滾動 50 次歷史 `HISTORY.md`（不污染專案 Git 工作區），確保脈絡不遺失。
- **原生介面與本機安全架構**：深度適配 Orca 淺/深色 `--orca-*` Token，支援拖曳與鍵盤排序（`↑`/`↓`/`←`/`→`），嚴格隔離本機工作區路徑、冪等登記啟動狀態，並以排他 `.lock` + SHA-256 原子寫入 `~/.orca/cr-models.json`（損毀時 fail-closed 保留原檔）。零 CDN、零遙測、零反代。

## 介面預覽

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock 深色主題" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock 淺色主題" width="49%" />
</p>

## 支援的代理與啟動能力

| 代理 | 直接啟動通道 | 模型 | 思考強度 | 速度檔位 | 說明 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal CLI（`serviceTier`） | 從本機 Orca 目錄自動探索；開啟 Fast 時透過 `agent.launch.before` 為終端啟動注入 `-c service_tier=priority`（原生 Chat 跟隨用戶端設定） |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | 隨模型 ID | ✅ | 透過 `agent.launch.before` Hook 自動設定 `DEVIN_MODEL` |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 自動讀取本機 Orca 模型目錄 |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | 隨變體 ID | 獨立快速模式沿用 Claude 用戶端設定 |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | 支援 `auto` 與顯式模型 ID |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 思考強度自動對應至 Pi `--thinking` |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | 支援 `default` 或顯式模型 ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | 模型與速度檔位沿用 MiMo Code 用戶端設定 |

## 命令面板與可選 `/cr` 多輪技能

開啟 Orca 命令面板搜尋 **ReviewDock**：
- `ReviewDock: Toggle Panel` — 展開 / 收合側邊欄（亦可點擊狀態列）
- `ReviewDock: Start Workspace Review` — 對聚焦工作區發起唯讀評審
- `ReviewDock: Refresh Model Catalog` — 重新讀取本機 Orca / Devin 快取與介面語言

一行安裝可選 `/cr` 多輪聊天技能（無須 clone 倉庫）：
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.6.2/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## 設定檔與路徑

| 路徑 / 環境變數 | 說明 |
| --- | --- |
| `~/.orca/cr-models.json` | ReviewDock 持久化設定（全域預設、按工作區獨立的 `workspaceProfiles`、`leadReviewer`、`extraSlots` 與焦點、模型/思考/速度、預設、配置、輪數門禁與修復策略）。 |
| `~/.orca/cr-reports/<project>/<runId>/` | 每次執行的獨立目錄（`run-meta.json`、逐條台帳 `findings-ledger.json`、同步腳本 `prepare-triage.mjs`、`spec-<slotId>.md`、報告 `<slotId>-review.md`、彙總 `review-summary.md` 與角色化回滾補丁 `fix-origin.patch` / `fix-reviewer-<slotId>.patch`，相容舊 `fix-<agent>.patch`）。 |
| `~/.orca/cr-reports/<project>/HISTORY.md` | 冪等滾動 50 次評審台帳與 `LATEST-SUMMARY.md`（絕不修改專案 Git 倉庫）。 |
| `REVIEWDOCK_UI_LOCALE` | 可選環境變數（如 `zh-Hant`、`zh`、`en`、`ja`），用於固定指定語言。 |

## 權限與隱私

ReviewDock 作為 Orca `trusted-worker` 外掛在 `orca-plugin.json` 中聲明以下 5 項權限：
- `workspace:read` — 讀取目前聚焦的工作區識別與本機工作區清單，使評審準確命中目標專案。
- `workspace:write` — 點擊狀態列入口時切換 Orca 右側邊欄，並執行評審位置跳轉等介面操作。
- `agent:read` — 查詢工作區活躍代理與對話狀態，以複用原對話並追蹤評審進度。
- `agent:launch` — 透過 Orca 原生機制啟動協調工作階段或評審代理。
- `terminal:send` — 向可複用的執行中代理終端或對話投遞評審指令與停止訊號。

### 審完關閉子評審對話（預設開啟）
- 開啟後，ReviewDock 會釋放已完成的子評審 worker，**永久刪除**符合的 ReviewDock Devin CLI 子評審工作階段（`devin rm --force`），並可還原**封存**符合的 Codex 子評審工作階段（`codex archive`，絕不呼叫 `delete`）。
- 為確保僅比對 ReviewDock 自行啟動的子評審（嚴格依據 worker 專屬指紋：`spec-<slotId>.md`、`taskId`、worker 工作階段 UUID，絕不比對一般報告目錄或報告路徑），外掛會於**本機**唯讀存取 Devin 的 `sessions.db`（對話文字）與 `~/.codex/sessions` 下的 Codex rollout 檔案；絕不上傳任何資料，且始終保留主控對話與無關使用者工作階段。關閉此開關會傳遞 `--keep-open` 並略過所有清理。

### 本機唯讀快取與狀態檔
- 模型選擇器與多對話聚焦辨識僅於本機唯讀存取 Orca 的 `agent-model-catalog.db`、Orca 的 `profile-state.db`（透過 SQLite `json_extract` 僅擷取 `uiLanguage` 設定與多對話聚焦所需的 `workspaceSession` 活躍分頁欄位）、Devin Desktop 的 `acp-messages` 中繼資料，以及無 Desktop 快取時的本機 `devin models list` CLI 輸出；外掛沒有任何隱藏對外網路請求、遙測或代理修改。

### 啟動掛鉤（`agent.launch.before`：`DEVIN_MODEL` 與 Codex `-c service_tier`）
- **Codex `Fast`（`serviceTier`）終端掛鉤**：當支援 `serviceTier` 的 Codex 評審槽位開啟 **Fast**（預設關閉）時，ReviewDock **僅在該工作區有活躍 ReviewDock 評審執行期間**，為 Codex 終端啟動命令注入 `-c service_tier=priority`（或模型宣告的檔位值）。絕不修改非 ReviewDock 的一般 Codex 啟動，絕不改寫 `~/.codex/config.toml`，且僅對 **Terminal CLI** 啟動生效（Orca 原生 Chat 模式不會觸發 `agent.launch.before`）。
- **Devin `DEVIN_MODEL` — 新建終端自動套用此模型關閉時（預設，`devinLaunchHook: false`）**：ReviewDock 會為 ReviewDock 發起的 Devin 評審以及**在該工作區有活躍 Devin 評審執行期間的 Devin 啟動**注入所選 `DEVIN_MODEL`（因 Orca 啟動 `devin acp` 時提示詞係透過 ACP 後續送達，無法單靠命令列區分）；已明確傳遞 `--model` 或指向無關 spec 的啟動維持原樣。
- **Devin `DEVIN_MODEL` — 開啟「新建終端自動套用此模型」後（`devinLaunchHook: true`）**：會在該工作區所有未明確傳遞 `--model` 的官方 `devin` 啟動中設定 `DEVIN_MODEL`；絕不修改全域代理設定或注入反代。 **已棄用**：該開關將在未來版本移除；已開啟的設定在此之前繼續生效。

## 常見問題

- **「發起評審」和 `/cr` 有什麼差別？**  
  點擊側邊欄「發起評審」可一鍵平行直啟所有已選代理（含 Codex）產出獨立報告；若需要 AI 協調器執行多輪 **評審 → 修復 → 複審** 閉環，安裝選用技能後在專案聊天輸入 `/cr` 即可。
- **如何切換介面與評審報告語言？**  
  預設以英文為基準，並自動跟隨 **Orca 設定 → 語言**（全部 11 種官方語言）。切換後點面板右上角重新整理（或重開面板）即生效。
- **剛在 Orca 或 Devin 新增的模型未顯示？**  
  點擊右上角重新整理圖示（或執行 `ReviewDock: Refresh Model Catalog`）重新掃描本機快取。

## 開發與測試

```bash
orca plugin validate .          # 驗證清單、權限與資源檔
orca plugin test .              # 執行完整隔離測試套件（含真實 Chromium CSP DOM 測試）
orca plugin dev watch .         # 開發期即時熱重載
orca plugin release-entry . --json
```

## 授權條款

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
