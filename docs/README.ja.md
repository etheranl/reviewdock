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
- **4 段階レビュー範囲＆リアルタイムプレビュー**：**自動**（デフォルト）・**未コミット**・**ブランチ**・**最新コミット**を切り替えられ、解決済み範囲を即座に表示。スマート「自動」はクリーンな `main` でも `HEAD~1..HEAD` を統一指定し、レビュアー間の対象ズレを防ぎます。
- **パネル内蔵 Markdown レポートリーダー**：**サマリー**・**レポート**・完了済みエージェント行をクリックすると、ReviewDock 内でタブ切替（サマリー／各エージェント／修正／履歴）と `file:line` ジャンプ付きで直接閲覧できます。
- **エージェント横断の重複排除＆行ジャンプ**：構造化 `reviewdock-findings` JSON（Markdown フォールバック対応）を解析し、複数エージェント間の重複指摘を統合して合意バッジ（`2x`）を表示。サイドバーの `file:line` クリックで Orca エディタの該当行へ直接ジャンプできます。
- **8 大 AI エージェント & ローカルカタログ検出**：**Codex**、**Devin**（プロバイダー → モデル系列 → 推論強度の 3 段階単一モデル、任意 `DEVIN_MODEL` フック）、**Antigravity**、**Cursor**、**Claude**、**Pi**、**MiMo Code**、**OpenCode** に対応し、macOS / Linux / Windows でローカルキャッシュを自動読込します。
- **英語ベース＆Orca 11 言語自動追従**：既定は英語ベースで、Orca の `uiLanguage`（`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`）に応じてパネル・ステータスバー・コマンド出力・生成レポート言語を自動同期します（`REVIEWDOCK_UI_LOCALE` で上書き可能）。
- **最大ラウンド数ゲート**：`maxRounds`（`1〜20`）と **上限到達で自動承認** を独立設定。未解決の **Medium / High** は常にブロックし、上限到達時に中高問題がなければ自動承認オン時は低優先度メモのみ表示して通過します。
- **リアルタイム進捗・第 2 回以降の自動同期・停止ボタン**：パネル起動とチャット `/cr` の双方で各エージェントのストリーム活動、ラウンド数、`高 / 中 / 低` 指摘件数を自動同期。実行中の **停止** で即時中断して発見済み指摘を保持でき、**リセット** で選択エージェントと現在のレビュー状態を同時に初期化できます。
- **任意「直接修正・反往復収束ガード＆パッチ元に戻す」（既定オフ）**：既定は厳格な読み取り専用。オン時も `git commit` / `push` / ブランチ切替は禁止され、編成モードでは**全ラウンドを通じて元の会話／コーディネーターのみが最小限の修正を実行**（各レビュアーは常に読み取り専用で A↔B の修正往復を防止）。客観的な **高／中リスク** のみが修正対象（低／情報はループしない）。第 2 ラウンド以降は前回の修正を確認し、回帰の有無を調べます。前回に進行を妨げる問題があり、その件数が同じか増えた場合、自動修正を一時停止します（`停止 · 要判断`）。その際、前回修正したファイルにこうした問題があれば、停止理由は修正済みファイルでの再発と表示されます。**元に戻す** を利用するには、Git ワークスペースと保存済みのパッチ `fix-<agent>.patch` が必要です。
- **簡潔な永続レビュー要約**：`~/.orca/cr-reports/` 配下に簡潔な `review-summary.md`・`LATEST-SUMMARY.md`・履歴 `HISTORY.md` を自動保存（Git 作業ツリーは汚しません）し、コンテキスト損失を防ぎます。
- **ネイティブ UI & ローカル安全設計**：Orca ダーク/ライト `--orca-*` トークン準拠、ドラッグ＆キーボード並替え（`↑`/`↓`/`←`/`→`）、厳格なローカルワークスペース隔離、冪等な起動追跡、`.lock` + SHA-256 による fail-closed 設定保存。外部 CDN・テレメトリ・プロキシ一切なし。

## スクリーンショット

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock ダークテーマ" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock ライトテーマ" width="49%" />
</p>

## 対応エージェントと起動機能

| エージェント | 直接起動チャネル | モデル | 推論強度 | 速度オプション | 備考 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | — | ローカル Orca カタログから自動取得；Fast はクライアント設定に準拠 |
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
- `ReviewDock: Cycle Review Preset` — プリセット切替（高速 / バランス / 詳細）
- `ReviewDock: Refresh Model Catalog` — ローカルキャッシュと言語設定を再読込

任意の `/cr` マルチラウンドスキルをワンライナーで導入（リポジトリの clone 不要）：
```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/main/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

## 設定ファイルと環境変数

| パス / 変数 | 用途 |
| --- | --- |
| `~/.orca/cr-models.json` | ReviewDock 永続設定（レビュアー、モデル/推論/速度、プリセット、並び順、ラウンド方針）。 |
| `~/.orca/cr-reports/<project>/<runId>/` | 実行ごとの独立ディレクトリ（`run-meta.json`、`spec-<agent>.md`、`<agent>-review.md`）。 |
| `REVIEWDOCK_UI_LOCALE` | 任意環境変数（例：`ja`, `en`, `zh`, `ko`, `de`）で固定言語を指定。 |

## 権限とプライバシー

Orca `trusted-worker` プラグインとして最小限の 2 権限のみ要求します：
- `workspace:read` — フォーカス中のローカルワークスペースを正確に特定するため。
- `workspace:write` — ステータスバークリック時に右サイドバーを開閉するため。

Devin の **新規ターミナルに自動適用** は公式 `devin` 起動時に `DEVIN_MODEL` を渡すのみで、グローバル設定変更やプロキシ注入は行いません。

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
