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
- **4 檔審閱範圍切換 + 即時範圍預覽**：提供 **自動**（預設）/ **未提交** / **相對主分支** / **最近提交** 切換與即時解析預覽；智慧「自動」檔在特性分支審 `merge-base..HEAD`、主分支有改動審工作區、主分支乾淨時統一鎖定 `HEAD~1..HEAD`，杜絕各代理口徑分歧。
- **內建 Orca 風格 Markdown 報告閱讀器**：點擊 **紀要**、**報告** 或已完成代理列，直接在 ReviewDock 面板內切換頁籤閱讀 `review-summary.md`、各代理報告、自修紀錄與 `HISTORY.md`，並可點擊 `file:line` 直跳 Orca 編輯器。
- **跨代理結構化缺陷去重與點擊直跳程式碼行**：自動解析 `reviewdock-findings` 結構化清單（相容 Markdown 回退），跨代理合併重複缺陷並標註共識（`2x`），在側邊欄點擊 `file:line` 即可直跳 Orca 編輯器對應行號。
- **8 大 AI 代理，本機目錄自動探索**：支援 **Codex**、**Devin**（供應商 → 模型系列 → 思考強度三段式單模型，可選 `DEVIN_MODEL` Hook）、**Antigravity**、**Cursor**、**Claude**、**Pi**、**MiMo Code**、**OpenCode**，跨 macOS / Linux / Windows 自動讀取本機快取。
- **英文基準，原生跟隨 Orca 11 種語言**：預設以英文為基準，並自動跟隨 Orca 的 `uiLanguage`（`en`、`zh`、`zh-Hant`、`ko`、`ja`、`es`、`fr`、`pt`、`ru`、`tr`、`de`）同步切換面板、狀態列、指令回饋與生成的評審報告語言；支援 `REVIEWDOCK_UI_LOCALE` 手動覆蓋。
- **最大輪數品質門禁**：設定 `maxRounds`（`1–20`）與 **達上限自動通過** 開關。未解決 **Medium / High** 一律阻斷；達上限且無中高危時，開啟自動通過僅列出低優項不再阻斷。
- **即時進度、跨輪自動同步與一鍵停止**：面板即時呈現各代理串流活動、目前輪次（`第 r / max 輪`）與 `高 / 中 / 低` 缺陷統計，並自動同步面板與聊天 `/cr` 發起的第 2+ 輪評審；執行中可點 **停止** 立即中止並彙整目前已發現的全部缺陷，點 **重設** 同步清空已選代理與目前評審狀態。
- **可選「直接修復、反拉鋸收斂閘門與 Patch 一鍵復原」（預設關閉）**：預設維持嚴格唯讀；開啟後全程嚴禁自動 `git commit` / `push` / 切分支——編排模式下**全輪次僅由目前原對話 / 主控代理執行最小化修復**（背景評審全程唯讀，徹底杜絕 A↔B 互改拉鋸），僅客觀 **高 / 中危** 缺陷觸發修復（低危/提示永不循環）。從第 2 輪起，評審者核對上輪修復並檢查是否引入回歸。若上輪有阻斷項目，且本輪數量持平或增加，系統會暫停自動修復（`已熔斷 · 需裁決`）。此時若上輪修過的檔案仍有阻斷項目，暫停原因會標為震盪。一鍵 **復原** 需要專案使用 Git，且 ReviewDock 已成功儲存此次修復的修補檔 `fix-<agent>.patch`。
- **精煉持久評審紀要**：自動於 `~/.orca/cr-reports/` 下寫入精煉彙總 `review-summary.md`、`LATEST-SUMMARY.md` 與專案滾動歷史 `HISTORY.md`（不污染專案 Git 工作區），確保脈絡不遺失。
- **原生介面與本機安全架構**：深度適配 Orca 淺/深色 `--orca-*` Token，支援拖曳與鍵盤排序（`↑`/`↓`/`←`/`→`），嚴格隔離本機工作區路徑、冪等登記啟動狀態，並以排他 `.lock` + SHA-256 原子寫入 `~/.orca/cr-models.json`（損毀時 fail-closed 保留原檔）。零 CDN、零遙測、零反代。

## 介面預覽

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock 深色主題" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock 淺色主題" width="49%" />
</p>

## 支援的代理與啟動能力

| 代理 | 直接啟動通道 | 模型 | 思考強度 | 速度檔位 | 說明 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | — | 從本機 Orca 目錄自動探索；Fast 檔位跟隨用戶端設定 |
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
- `ReviewDock: Cycle Review Preset` — 循環切換快速 / 均衡 / 深度預設
- `ReviewDock: Refresh Model Catalog` — 重新讀取本機 Orca / Devin 快取與介面語言

一行安裝可選 `/cr` 多輪聊天技能（無須 clone 倉庫）：
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/main/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## 設定檔與路徑

| 路徑 / 環境變數 | 說明 |
| --- | --- |
| `~/.orca/cr-models.json` | ReviewDock 持久化設定（評審陣容、模型/思考/速度、預設、配置與輪數門禁）。 |
| `~/.orca/cr-reports/<project>/<runId>/` | 每次執行的獨立目錄（`run-meta.json`、`spec-<agent>.md`、報告 `<agent>-review.md`）。 |
| `REVIEWDOCK_UI_LOCALE` | 可選環境變數（如 `zh-Hant`、`zh`、`en`、`ja`），用於固定指定語言。 |

## 權限與隱私

ReviewDock 作為 Orca `trusted-worker` 外掛僅申請兩項最小權限：
- `workspace:read`：讀取聚焦工作區身分與本機專案清單，確保評審目標精確。
- `workspace:write`：點擊狀態列時展開或收合 Orca 右側邊欄。

Devin 卡片中的 **新建終端自動套用此模型** 僅向官方 `devin` 啟動傳遞 `DEVIN_MODEL`，不修改全域設定或注入代理。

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
