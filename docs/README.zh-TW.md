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
    <a href="../CHANGELOG.md">更新日誌</a> ·
    <a href="../LICENSE">MIT 授權條款</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock 封面圖" width="100%" />
</div>

---

**ReviewDock** 是一款專為 [Orca](https://orca.dev) 打造的本機優先多代理程式碼評審工作台外掛。你可以在側邊欄與狀態列中統一管理 8 大 AI 代理的模型、思考強度與審閱輪數門禁，並一鍵發起單代理或多代理聯合唯讀評審。全程零外連、零反代、零遙測，介面語言與主題均原生跟隨 Orca 設定。

## 快速上手

1. **安裝外掛**：
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(首次啟用包含程式碼執行能力的外掛時，Orca 會顯示所需權限清單並提供 `--approve <fingerprint>` 確認指令，確認後即生效。)*
2. **開啟面板**：點擊 Orca 底部狀態列的 `ReviewDock` 入口（或在命令面板執行 `ReviewDock: Toggle Panel`）。
3. **設定評審陣容**：一鍵套用預設檔位（`快速 CR` / `均衡 CR` / `深度 CR`），或單獨調整各代理的模型、思考強度與參與評審的代理組合。
4. **發起評審**：
   - 點擊 **發起評審**：立即對目前聚焦的工作區執行一輪獨立唯讀快審；
   - 點擊 **複製 /cr**：貼上至專案聊天室（搭配倉庫內建的 [`skills/cr/SKILL.md`](../skills/cr/SKILL.md)），即可驅動完整的多輪「評審 → 修復 → 複審」閉環（含 Codex 協調工作階段）。

## 核心特性

- **多代理聯合評審（支援多選）**：可單選主力代理，也可同時勾選 2–3 個以上代理（如 `Codex + Antigravity + Devin`）平行審閱相同改動，並將各代理報告獨立持久化儲存至 `~/.orca/cr-reports/`。
- **8 大代理官方圖示與本機目錄自動探索**：
  - 完整支援 **Codex**、**Devin**（供應商 → 模型系列 → 思考強度三段式選擇，單模型不使用 Fusion，支援可選的 **新建終端自動套用此模型** 開關）、**Antigravity**、**Cursor**、**Claude**、**Pi**、**MiMo Code**、**OpenCode**。
  - 跨平台自動讀取 macOS / Linux / Windows 本機 Orca 與 Devin 快取目錄，快取不可用時平滑退回內建清單，支援一鍵重新整理。
- **預設跟隨 Orca 語言設定，1:1 對齊 11 種官方介面語言**：
  - 自動讀取 Orca 設定資料庫（`profile-state.db`）中的 `uiLanguage`，側邊欄面板與狀態列提示完整支援全部 11 種內建語言：`en`、`zh`、`zh-Hant`、`ko`、`ja`、`es`、`fr`、`pt`、`ru`、`tr`、`de`。
  - 底層分類鍵統一標準化（如 `Other` / `Default`），依目前啟用語言呈現，杜絕跨語言混雜；當 Orca 設為「跟隨系統」時自動回退系統語言，也支援透過環境變數 `REVIEWDOCK_UI_LOCALE` 手動指定。
- **原生質感介面與無障礙排序**：
  - 一鍵切換 **快速 CR / 均衡 CR / 深度 CR** 預設檔位，同步 8 個代理設定，並保留你在 `~/.orca/cr-models.json` 中自訂的預設名稱與模型。
  - 支援 1:1 跟手拖曳與鍵盤排序（在拖曳手把上按 `↑` / `↓` 調整順序、`←` / `→` 在 **主力代理** 與 **其他代理** 間跨組收納）。
  - 深度適配 Orca 淺色 / 深色原生主題 Token，遵循減少動態效果與減少透明度偏好設定。
- **單需求最大來回輪數與放行門禁**：
  - 自由設定單需求最大來回審閱輪數（`1–20` 輪），並獨立控制 **達上限自動通過** 開關。
  - 任意輪次存在未解決 **Medium / High** 問題一律硬阻斷；開啟自動通過後，達上限且無中高危問題時不再阻斷並列出剩餘低優項；關閉後低優項亦須修完或由使用者明確確認。
- **高可靠本機安全架構**：
  - **嚴格目標目錄隔離**：僅於唯一確認的本機工作區執行（相容 Git Worktree 與非 Git 資料夾），自動攔截 `/`、`$HOME`、`/tmp`、`/var/folders`、Bot Home 與符號連結逃逸。
  - **冪等登記與防碰撞報告**：派發前持久化請求索引，依代理追蹤狀態避免逾時重試重複啟動；每輪報告獨占目錄，永不互相覆蓋。
  - **設定並發與損毀保護**：`~/.orca/cr-models.json` 採排他 `.lock` 寫鎖 + SHA-256 校驗 + 原子替換；檔案損毀時 fail-closed 保留原檔，絕不靜默覆寫。
  - **零外連 / 零反代**：不載入外部 CDN，不收集遙測，不注入任何 `*_BASE_URL` 或 OAuth 轉發。

## 支援的代理與啟動能力

| 代理 | 直接啟動通道 | 模型 | 思考強度 | 速度檔位 | 說明 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | 專案聊天 `/cr` 工作階段 | ✅ | ✅ | — | 透過協調聊天工作階段執行，面板一鍵「複製 /cr」或續跑指令 |
| **Devin** | 受控 `devin -p` CLI | ✅ | 隨模型 ID | ✅ | 保留工作區信任；支援可選的 `DEVIN_MODEL` 新終端 Hook |
| **Antigravity** | `orca agent launch` | ✅ | ✅ | ✅ | 自動讀取本機 Orca 模型目錄 |
| **Claude** | `orca agent launch` | ✅ | ✅ | 隨變體 ID | 獨立快速模式沿用 Claude 用戶端設定 |
| **Cursor** | `orca agent launch` | ✅ | — | ✅ | 支援 `auto` 與顯式模型 ID |
| **Pi** | `orca agent launch` | ✅ | ✅ | ✅ | 思考強度自動對應至 Pi `--thinking` |
| **OpenCode** | `orca agent launch` | ✅ | — | ✅ | 支援 `default` 或顯式模型 ID |
| **MiMo Code** | `orca agent launch` | — | — | — | 模型與速度檔位沿用 MiMo Code 用戶端設定 |

## 命令面板與配套 `/cr` 多輪技能

開啟 Orca 命令面板並搜尋 `ReviewDock`：
- `ReviewDock: Toggle Panel` — 展開 / 收合右側面板（亦可點擊狀態列直接切換）
- `ReviewDock: Start Workspace Review` — 對目前聚焦工作區發起評審
- `ReviewDock: Cycle Review Preset` — 循環切換預設檔位（快速 / 均衡 / 深度）
- `ReviewDock: Refresh Model Catalog` — 重新讀取本機 Orca / Devin 模型目錄並同步語言設定

安裝配套 `/cr` 多輪評審技能（可選，推薦）：
```bash
mkdir -p ~/.agents/skills/cr
cp skills/cr/SKILL.md ~/.agents/skills/cr/SKILL.md
```

## 設定檔與目錄說明

| 路徑 / 環境變數 | 說明 |
| --- | --- |
| `~/.orca/cr-models.json` | ReviewDock 持久化設定檔（評審陣容、各代理模型/思考/速度、預設檔位、分組順序與輪數門禁），自動相容舊版在地化供應商名稱。 |
| `~/.orca/cr-reports/<project>/<runId>/` | 每次執行的獨占目錄，儲存 `run-meta.json`、評審規範 `spec-<agent>.md` 及各代理獨立報告 `<agent>-review.md`。 |
| `REVIEWDOCK_UI_LOCALE` | 可選環境變數（如 `zh-Hant`、`zh`、`en`、`ja`），於需要時手動覆蓋 Orca 預設介面語言。 |

## 權限與隱私說明

ReviewDock 僅申請兩項最小必要權限：
- `workspace:read`：讀取目前聚焦的工作區身分與本機工作區清單，確保評審始終作用於你選中的專案目錄；
- `workspace:write`：點擊狀態列時展開或收合 Orca 右側邊欄。

Devin 卡片中的 **新建終端自動套用此模型** 開關可隨時關閉；開啟時僅向官方 `devin` 啟動程序傳遞 `DEVIN_MODEL`，不修改代理全域設定，亦不引入任何反代。

## 常見問題

- **為什麼 Codex 提示複製 `/cr` 到專案聊天啟動？**  
  Codex 評審依托專案聊天協調工作階段管理多輪上下文與追問閉環。ReviewDock 會準備好執行目錄，點擊 **複製 /cr** 即可一鍵複製精確指令或續跑指令。
- **如何切換外掛介面語言？**  
  外掛預設跟隨 **Orca 設定 → 語言**（支援全部 11 種官方語言）。切換語言後，點擊面板右上角重新整理按鈕（或重新開啟面板）即可立即同步。
- **剛在 Orca 或 Devin 中新增了模型，為何清單裡還沒看到？**  
  點擊外掛右上角的重新整理圖示（或執行 `ReviewDock: Refresh Model Catalog`），即可重新掃描本機最新模型快取。

## 介面預覽

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock 深色主題" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock 淺色主題" width="49%" />
</p>

## 開發與測試

```bash
# 驗證清單、權限、圖示、封面與截圖
orca plugin validate .

# 執行完整隔離測試套件（Worker、目錄探索、多語言、Runner 與真實 Chromium CSP DOM 測試）
orca plugin test .

# 開發期即時熱重載除錯
orca plugin dev watch .

# 從已提交的 HEAD 產生目錄發布條目
orca plugin release-entry . --json
```

## 授權條款

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
