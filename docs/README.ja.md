<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Orca 向けマルチエージェント・コードレビュー・ワークベンチ</strong></p>
  <p>
    <a href="../README.md">English</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <strong>日本語</strong> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.pt.md">Português</a> ·
    <a href="README.ru.md">Русский</a> ·
    <a href="README.tr.md">Türkçe</a> ·
    <a href="README.de.md">Deutsch</a>
  </p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock">Orca プラグインページ</a> ·
    <a href="../CHANGELOG.md">変更履歴</a> ·
    <a href="../LICENSE">MIT ライセンス</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock カバー" width="100%" />
</div>

---

**ReviewDock** は、[Orca](https://orca.dev) 向けのローカルファーストなコードレビュー・ワークベンチです。8 種類の AI エージェントから 1〜N 個を選び、モデル・推論強度・最大ラウンド数ゲートを一元管理して、フォーカス中のワークスペースに対する並列読み取り専用レビューをワンクリックで開始できます。外部通信・プロキシ・テレメトリ不要で、Orca の UI 言語とテーマに自動連動します。

## クイックスタート

1. **ReviewDock をインストール**：
   - **CLI**：
     ```bash
     orca plugin install etheranl/reviewdock
     ```
   - **Orca UI**：**Settings → Plugins → Add plugin → From a Git URL…** で `https://github.com/etheranl/reviewdock` を指定（または [Orca プラグインページ](https://orca.dev/plugins/etheranl/reviewdock) から導入）。
   *(コード実行プラグイン初回有効化時、Orca は権限一覧と `--approve <fingerprint>` 確認コマンドを表示します。)*
2. **パネルを開く**：ステータスバーの `ReviewDock` をクリック（またはコマンドパレットで `ReviewDock: Toggle Panel`）。
3. **構成を選ぶ**：プリセット（`高速` / `バランス` / `詳細`）またはエージェント別のモデル・推論強度・担当を選択。
4. **レビューを開始**：
   - **レビュー開始** をクリックすると、**Codex** を含む選択中の全エージェントがフォーカス中のワークスペースで即時並列起動し、`~/.orca/cr-reports/` に独立したレポートを保存します。
   - *(任意)* チャット内で複数ラウンドの **レビュー → 修正 → 再検証** ループを自動実行したい場合は、[`skills/cr/SKILL.md`](../skills/cr/SKILL.md) を導入してプロジェクトチャットで `/cr` と入力します。

## 主な機能

- **アクティブチャット再利用＆Orca ネイティブ編成（新規タブ 0 件）**：開いている最新のネイティブ Orca Chat（Orca `1.4.287+` `orca agent send`）またはフォーカス中エージェントターミナルをそのまま再利用し、**Orca Orchestration**（`orca orchestration worker-start`）経由で **Codex**・**Devin** を含む全 8 レビュアーをネイティブ並列起動。完了したワーカーは自動解放され、元の会話は保持されます（旧版 Orca や空ワークスペースでは単一コーディネーターへ自動フォールバック）。
- **プロジェクト / worktree 別の独立プロファイル（`workspaceProfiles`）**：各 worktree ごとにレビュアー構成、モデル/推論/速度、プリセット、レビュー方針、ワークスペース固有フォーカスを `~/.orca/cr-models.json` へ独立保存（対象 Git リポジトリを一切汚しません）。3 層解決（**現在 worktree 上書き → 同一リポ最新 sibling 継承（編集・開始前は純読み取り専用）→ グローバル既定**）と、上部バーからのワンクリック **グローバル化** / **既定へ戻す** に対応します。
- **2 モード切替（`コード` / `設計・構成`）**：**コード** レビューと **設計・構成** アーキテクチャレビューを切り替え可能（ワークスペースごとに 3 層継承で保存）。**設計・構成** モードではクリーンな Git 作業ツリーでもブロックされず、再利用チャット主控が提案を `<reportDir>/proposal-brief.md` へ要約し、**`autoFix` と `fixWithReviewer` の両スイッチにも対応**（ターゲット別更新：コードリポジトリではコード/設計書を修正し LIFO 取り消し可能な `fix-*.patch` を保存、会話設計案のみの場合は `proposal-brief.md` / `round-<r>/revised-proposal.md` を更新；`bot-home-readonly` のみ 1 ラウンド読み取り専用を厳守）。
- **Orca Bots エリア対応**：Orca の Bot チャット内から直接 ReviewDock を起動し、追加の対象プロジェクト選択なしで**現在の Bot 会話**をそのままレビューできます（`bot-home-readonly`：厳格な 1 ラウンド読み取り専用で会話コンテキストを `proposal-brief.md` に整理しつつ、`SOUL.md`・`MEMORY.md`・`bot.json` などすべての Bot Home ファイルを確実に保護）。
- **5 段階レビュー範囲＆リアルタイムプレビュー**：**自動**（デフォルト）・**未コミット**・**ブランチ**・**最新コミット**・**リポジトリ全体**（`Full repo`）の 5 段階を切り替え、解決済み範囲と修正担当のプレビューを即座に表示。スマート「自動」はクリーンな `main` でも `HEAD~1..HEAD` を統一指定し、**Full repo** は Git / 非 Git フォルダ双方で `.gitignore`・依存パッケージ・ビルド成果物・バイナリを自動除外して全ソースを監査します。
- **パネル内蔵 Markdown レポートリーダー**：**サマリー**・**レポート**・完了済みエージェント行をクリックすると、ReviewDock 内でタブ切替（サマリー／各エージェント／修正／履歴）と `file:line` ジャンプ付きで直接閲覧できます。
- **項目別指摘台帳（`findings-ledger.json`）・安定 `RD-NNN` ID＆パネル個別トリアージ**：構造化 `reviewdock-findings` JSON（任意 `evidence`・Markdown フォールバック対応）を解析し、`<reportDir>/findings-ledger.json` と同期スクリプト `<reportDir>/prepare-triage.mjs` でラウンド横断の安定 ID（`RD-001`…）を割り当てます。根拠欠落のブロッキング指摘には「根拠なし」を付与し、妥当性・対応・検証の 3 軸状態と合意バッジ（`2x`）を追跡。サイドバーの `file:line` クリックでエディタへジャンプでき、各指摘の **修正 / 却下 / リスク受容**（任意の短い理由付き）を即座に永続化できます。
- **任意の Lead Reviewer 統括キュレーション＆超コンパクト実行パイプライン図**：選択済みレビューカード（`codex__2` などの追加スロット含む）で 1 名の **Lead Reviewer**（`★ Lead`、ワークスペース別 3 層継承・選択解除時に自動クリア・単独レビュー時は自動スキップ）を指定でき、パネル内に超コンパクトな役割フロー図（`初審 → [★ Lead →] 修正 / 読取専用`）をリアルタイム表示します。Lead は第 1 ラウンド独立レビュー（厳格 O8 隔離）および設計クロスレビューに参加した後、**読み取り専用の統括キュレーション＆最終確認**を実行（ライブセッション優先再利用・終了時はモデル／Hook を保持してフォールバック起動）——全指摘の**統合・重複排除**（`merged`/`mergedInto`、循環・無効参照は fail-closed）、**優先順位の再整列**（`#1`、`#2`… を台帳・要約・パネル・修正キューへ反映）、**実ソース照合と第 2 ラウンド以降の修正差分監査**（`git diff` / `fix-*.patch` の不合理な編集を検出）、**重大度の再評価**（格上げ・格下げの両対応と `originalSeverity` 保持）、および**誤検知や不合理・過剰設計・範囲外の変更提案の除外**（`rejectionCategory`）を行い、欠落・解析失敗時は fail-closed で `INCOMPLETE` を維持します。アーキテクチャモードでは優先順位付きの **Lead 確認済み最終アーキテクチャ最適化提案**と「却下・除外された提案」セクションを生成します。
- **同一ツールでの複数モデル並列レビュースロット（`+` で複製追加）**：任意のエージェントカードの `+` からワークスペース独立の追加スロット（`<agent>__2`、ツールあたり最大 4 スロット／合計追加 12 スロット）を作成可能。例えば **Antigravity** で **Claude Opus** と **Gemini** を同時実行し、スロット別にモデル/推論/速度・独立レポート（`<slotId>-review.md`）・モデル横断 `2x` 重複排除合意を利用できます。異なるモデルの複数 Devin スロットは `DEVIN_MODEL` 混線を防ぐため自動で直列起動します。
- **8 大 AI エージェント & リアルタイムローカルカタログ検出（`z1:` Zstd 復号 + Devin フォールバック）**：**Codex**、**Devin**（プロバイダー → モデル系列 → 推論強度の 3 段階単一モデル、任意 `DEVIN_MODEL` フック、Devin Desktop キャッシュ優先 + `orca-cache` フォールバック）、**Antigravity**、**Cursor**、**Claude**、**Pi**、**MiMo Code**、**OpenCode** に対応し、macOS / Linux / Windows で新しい Orca `agent-model-catalog.db` の `z1:` Zstd 圧縮行をそのまま復号します。
- **英語ベース＆Orca 11 言語自動追従**：既定は英語ベースで、Orca の `uiLanguage`（`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`）に応じてパネル・ステータスバー・コマンド出力・生成レポート言語を自動同期します（`REVIEWDOCK_UI_LOCALE` で上書き可能）。
- **確定的品質ゲート・項目別検証・カバレッジ宣言・ワンクリック承認**：`maxRounds`（パネルでは `1〜5`。保存済みの `20` までの値は引き続き有効）と **低優先のみ自動通過**（全ラウンド適用）を独立設定。未解決の **Medium / High** は常にブロックし、解析不能な非ブロックレポートや第 2 ラウンド以降に必須の `reviewdock-verification` を欠くレポートは `INCOMPLETE`（`unparsedReport` / `missingVerification`、収束ブレーカー誤作動なし）として fail-closed 処理します。`Full repo` 初回レビューは `reviewdock-coverage` を検証し、未宣言・部分カバー時は `PASS_WITH_NOTES` に制限。誤検知却下（`skipped`）や第 2 ラウンド係争項目は `NEEDS_SIGN_OFF`（撤回には確認済み根拠が必須）となり **承認して通過** で確定でき、ユーザーによる却下・リスク受容は理由を保持したまま `PASS_WITH_NOTES` になります。回帰サマリーは `n / N` 検証進捗とレビュアー別の報告数・独自確認済み件数を記録し、単一レビュアー修正時は独立再レビュー未実施を通知します（`review-summary.md` が最終判定の単一ソース）。
- **手動続行——書き込み可能 `+1` 修正・再レビュー＆読み取り専用メモ付き次ラウンド（両モード対応）**：
  - **自動修正オン（`autoFix = true`、コード＆設計両対応）**：`maxRounds` 到達時の自動ハードストップは維持しつつ、対応可能な High / Medium ブロッカーが残る場合（`bot-home-readonly` 除く）、**修正して再レビュー (+1)**（`cr.continueFixAndReReview`）で `~/.orca/cr-models.json` を変えずにその実行の `maxRounds` のみ `+1` 延長し、同一 `runDir` / `findings-ledger.json` / 過去パッチを保持して 1 サイクル実行します。
  - **自動修正オフ（`autoFix = false`、コード＆設計両対応）**：各ラウンドを読み取り専用で完了後に自動一時停止し、任意の **補足メモ入力欄** と **第 N ラウンドへ続行**（`cr.continueNextRound`）を表示。`~/.orca/cr-models.json` を変更せずメモ（≤16 KiB）を `round-<r+1>/owner-notes.md`（`0o600`、シェル展開なし）へ保存し、手動変更を再スナップショットして台帳を保持したまま次ラウンドを実行します（繰り返し可能）。
- **不足レビュアーのみ再試行＆スキップ即時確定**：ラウンドが `INCOMPLETE` または `STOPPED` で終了した場合、**不足分を再試行 (n)** で同ラウンドの有効レポート（`proposal-brief.md`・第 2 ラウンド収束コンテキスト・元の所要時間・ユーザー個別トリアージ結果を含む）を新しい実行ディレクトリへ読み取り専用コピーし、失敗・欠落・解析不能・検証欠落・設定変更スロットのみを再実行します。補助の **すべて再試行**、進捗・タブ・要約の **引継** バッジ、コード変更時の自動全体再試行フォールバック、さらに失敗レビュアーのチェックを外して **有効レポートで確定** によるセッション起動 0 件の即時確定にも対応します。
- **設計・構成モードの統合 1 ラウンドモデル（1 ラウンド = 独立レビュー + ラウンド内相互レビュー + Lead 裁定）**：スロット分割を廃し、**1 ラウンド `Round r` の中**で **サブフェーズ `r.1` 並列独立レビュー**（厳格 O8 隔離）→ **サブフェーズ `r.2` 並列ラウンド内相互クロスレビュー**（`<slotId>-cross-review.md`、既存セッション優先再利用、ラウンド 2 を消費しない）→ **サブフェーズ `r.3` Lead キュレーション＆裁定**（単独レビュー時は `r.2`/`r.3` をスキップ）を完結します。`autoFix = true` なら承認済み変更を適用して次ラウンドで完全再検証、`autoFix = false` なら一時停止して確認・手動続行を待機します（旧 v1.6.2 履歴とも完全互換）。
- **分離された 2 段階修正スイッチ、リアルタイム予判、反往復収束ガード＆ロール別パッチ元に戻す**：
  - **自動修正＆再レビュー**（新規導入時既定 **オン**；既存設定で明示的 `false` の場合は移行時も読み取り専用を維持）：Git ワークスペース上で**再利用された元の会話のみ**が最小限の修正を実行し、バックグラウンドの全レビュアーは厳格に読み取り専用を維持。再利用可能な元の会話がない場合や非 Git フォルダでは自動で読み取り専用へ降格し（レビュアーが無断編集することはありません）、トグル直下にリアルタイムの修正担当プレビューを表示します。
  - サブスイッチ **レビュアーによる修正を許可**（既定 **オフ**；親スイッチオフ時は無効化されつつ保存状態を保持）：複数レビュアー（2 名以上）時はまず並列で読み取り専用監査を行い、High/Medium ブロッカーを報告したレビュアーのみが**順次自己修正**（合意指摘は先頭の報告者のみが担当し、各スロットごとに独立した `fix-reviewer-<slotId>.patch` を保存）したうえで次ラウンドの回帰検証へ進みます。単一レビュアー（1 名）時は直接自己修正を許可し、**「独立再検証なし（単一レビュアー修正モード）」**の注意書きを表示します。
  - 自動 `git commit` / `push` / ブランチ切替は禁止。客観的な **High / Medium** のみ修正を起動し、第 2 ラウンド以降は回帰ロックと振動・非収束サーキットブレーカー（`停止 · 要判断`）を適用。ロール別パッチ（`fix-origin.patch` / `fix-reviewer-<agent>.patch`、旧 `fix-<agent>.patch` 互換）で安全に **元に戻す / 再適用** できます。
- **即時停止収束、ワーカー解放＆厳格なネイティブセッション整理**：実行中の **停止** は `orca orchestration worker-stop` + `worker-release`（フォーカス中ターミナル主控には `--interrupt` を併用）を連続実行し、有限時間内の停止収束と途中パッチの退避を行い、停止後の不完全レポートが誤って `PASS` にならないよう必ず `STOPPED` で確定します。**サブレビュー自動終了**（既定オン）時は完了ワーカーを解放し、ワーカー固有の多要素指紋（`spec-<agent>.md`、`taskId`、非コーディネーター UUID）に厳密一致した場合のみ整理を実行——**Devin** は一時レビューセッションを削除（`rm --force`）、**Codex** は復元可能な `codex archive <uuid>` のみ実行し、コーディネーターやユーザー会話は無条件保護されます。オフ時は `--keep-open` を渡して一切整理しません。
- **簡潔な永続レビュー要約**：`~/.orca/cr-reports/` 配下に簡潔な `review-summary.md`・`LATEST-SUMMARY.md`・直近 50 回ローリング履歴 `HISTORY.md` を自動保存（Git 作業ツリーは汚しません）し、コンテキスト損失を防ぎます。
- **ネイティブ UI & ローカル安全設計**：Orca ダーク/ライト `--orca-*` トークン準拠、ドラッグ＆キーボード並替え（`↑`/`↓`/`←`/`→`）、厳格なローカルワークスペース隔離、冪等な起動追跡、`.lock` + SHA-256 による fail-closed 設定保存。外部 CDN・テレメトリ・プロキシ一切なし。

## スクリーンショット

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock ダークテーマ" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock ライトテーマ" width="49%" />
</p>

## 対応エージェントと起動機能

| エージェント | 直接起動チャネル | モデル | 推論強度 | 速度オプション | 備考 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | Terminal CLI（`serviceTier`） | ローカル Orca カタログから自動取得；Fast は `agent.launch.before` で Terminal CLI 起動に `-c service_tier=priority` を注入（ネイティブ Chat はクライアント設定に準拠） |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | モデル ID 経由 | ✅ | `agent.launch.before` フックで `DEVIN_MODEL` を自動設定 |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | ローカル Orca カタログから検出 |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | バリアント ID 経由 | 単独 Fast は Claude クライアント設定準拠 |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `auto` および明示モデル ID 対応 |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 推論強度を `--thinking` に自動変換 |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `default` または明示モデル ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | モデル・速度はクライアント設定準拠 |

## コマンドと任意 `/cr` スキル

コマンドパレットで **ReviewDock** を検索：
- `ReviewDock: Toggle Panel` — パネル開閉（ステータスバークリックと共通）
- `ReviewDock: Start Workspace Review` — フォーカス中のワークスペースで読み取り専用レビュー開始
- `ReviewDock: Refresh Model Catalog` — ローカルキャッシュと言語設定を再読込

任意の `/cr` マルチラウンドスキルをワンライナーで導入（リポジトリの clone 不要）：
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v1.6.2/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## 設定ファイルと環境変数

| パス / 変数 | 用途 |
| --- | --- |
| `~/.orca/cr-models.json` | ReviewDock 永続設定（グローバル既定、worktree 別 `workspaceProfiles`・`leadReviewer`・`extraSlots`・フォーカス、モデル/推論/速度、プリセット、並び順、ラウンド・修正方針）。 |
| `~/.orca/cr-reports/<project>/<runId>/` | 実行ごとの独立ディレクトリ（`run-meta.json`、指摘台帳 `findings-ledger.json`、同期スクリプト `prepare-triage.mjs`、`spec-<slotId>.md`、`<slotId>-review.md`、`review-summary.md`、ロール別ロールバックパッチ `fix-origin.patch` / `fix-reviewer-<slotId>.patch`、旧 `fix-<agent>.patch` 互換）。 |
| `~/.orca/cr-reports/<project>/HISTORY.md` | 冪等な直近 50 回レビュー台帳および `LATEST-SUMMARY.md`（Git リポジトリは変更しません）。 |
| `REVIEWDOCK_UI_LOCALE` | 任意環境変数（例：`ja`, `en`, `zh`, `ko`, `de`）で固定言語を指定。 |

## 権限とプライバシー

ReviewDock は Orca `trusted-worker` プラグインとして、`orca-plugin.json` で以下の 5 権限を宣言します：
- `workspace:read` — フォーカス中のワークスペース識別子とローカルワークスペース一覧を読み取り、対象プロジェクトを正確に特定するため。
- `workspace:write` — ステータスバークリック時に右サイドバーを開閉し、指摘箇所へのエディタジャンプ等の UI 操作を行うため。
- `agent:read` — ワークスペース内のアクティブなエージェント・会話状態を参照し、既存チャットの再利用とレビュー進捗の追跡を行うため。
- `agent:launch` — Orca ネイティブ機構を通じてコーディネーターセッションやレビュー担当エージェントを起動するため。
- `terminal:send` — 再利用可能な実行中エージェント端末や会話へレビュー指示および停止シグナルを送信するため。

### 完了後にサブレビューセッションを自動終了（既定オン）
- 有効時、完了したサブレビューワーカーを解放し、一致する ReviewDock の Devin CLI サブレビューセッションを**完全削除**（`devin rm --force`）し、一致する Codex サブレビューセッションを復元可能に**アーカイブ**（`codex archive`、`delete` は一切呼び出しません）します。
- ReviewDock 自身が起動したサブレビューのみに厳密一致させるため（ワーカー専用指紋：`spec-<slotId>.md`、`taskId`、ワーカーセッション UUID のみで照合し、通常のレポートディレクトリやレポートパスでは一致させません）、**ローカル**で Devin の `sessions.db`（チャット本文）と `~/.codex/sessions` 配下の Codex ロールアウトファイルを読み取り専用で参照します。外部送信は一切行わず、コーディネーター会話や無関係なユーザーセッションは常に保護されます。オフにすると `--keep-open` を付与しすべてのクリーンアップを省略します。

### ローカルの読み取り専用キャッシュと状態ファイル
- モデル選択およびマルチチャットフォーカス判別のため、ローカルで Orca の `agent-model-catalog.db`、Orca の `profile-state.db`（SQLite `json_extract` により `uiLanguage` 設定とマルチチャットフォーカスに必要な `workspaceSession` のアクティブタブ項目のみ抽出）、Devin Desktop の `acp-messages` メタデータ、および Desktop キャッシュが無い場合のローカル `devin models list` CLI 出力を読み取り専用で参照します。隠れた外部通信・テレメトリ・プロキシ変更は一切ありません。

### 起動フック（`agent.launch.before`：`DEVIN_MODEL` および Codex `-c service_tier`）
- **Codex `Fast`（`serviceTier`）ターミナルフック**：`serviceTier` 対応モデルで Codex スロットの **Fast**（既定オフ）を選択した場合、ReviewDock は**そのワークスペースでアクティブな ReviewDock レビュー実行中のみ** Codex ターミナルコマンドへ `-c service_tier=priority`（またはモデル宣言ティア）を注入します。通常の Codex 起動や `~/.codex/config.toml` には一切触れず、**Terminal CLI** 起動のみに適用されます（Orca ネイティブ Chat セッションでは `agent.launch.before` は発火しません）。
- **Devin `DEVIN_MODEL` — 新規ターミナルに自動適用がオフ（既定、`devinLaunchHook: false`）**：ReviewDock 起点の Devin レビューおよび**そのワークスペースでアクティブな Devin レビュー実行中の Devin 起動**に選択中の `DEVIN_MODEL` を注入します（Orca は `devin acp` 起動後に ACP 経由でプロンプトを送信するため、起動コマンドラインだけでは区別できないため）。`--model` を明示指定した起動や無関係な spec を指す起動はそのまま保持します。
- **Devin `DEVIN_MODEL` — 新規ターミナルに自動適用がオン（`devinLaunchHook: true`）**：そのワークスペースで `--model` を明示指定しない公式 `devin` 起動すべてに `DEVIN_MODEL` を設定します。グローバルエージェント設定の変更やプロキシ注入は行いません。 **非推奨**：このトグルは将来のバージョンで削除されます。すでに有効化している設定はそれまで引き続き動作します。

## FAQ

- **「レビュー開始」と `/cr` の使い分けは？**  
  サイドバーの「レビュー開始」は Codex を含む選択中の全エージェントをワンクリックで即時並列起動します。複数ラウンドの **レビュー → 修正 → 再検証** ループをチャットで回したい場合は、任意スキル導入後に `/cr` を送信してください。
- **パネルとレポートの言語を切り替えるには？**  
  英語を既定基準とし、**Orca 設定 → 言語** の 11 言語に自動追従します。切替後に右上の更新アイコンを押すかパネルを開き直してください。
- **新しく追加したモデルが表示されません。**  
  右上の更新アイコン（または `ReviewDock: Refresh Model Catalog`）でローカルキャッシュを再スキャンしてください。

## 開発とテスト

```bash
orca plugin validate .          # マニフェスト・権限・アセット検証
orca plugin test .              # 隔離テスト実行（実 Chromium CSP DOM テスト含む）
orca plugin dev watch .         # 開発中ライブリロード
orca plugin release-entry . --json
```

## ライセンス

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
