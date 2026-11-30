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
    <a href="../CHANGELOG.md">変更履歴</a> ·
    <a href="../LICENSE">MIT ライセンス</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock カバー" width="100%" />
</div>

---

**ReviewDock** は、[Orca](https://orca.dev) 向けのローカルファーストなサイドバー＆ステータスバー型コードレビュー・ワークベンチです。8 種類の AI エージェントから 1〜N 個のレビュアーを選び、モデル・推論強度・最大ラウンド数ゲートを一元管理して、フォーカス中のワークスペースに対する並列・読み取り専用レビューをワンクリックで開始できます。外部通信・プロキシ・テレメトリは一切不要で、Orca の標準 UI 言語とテーマにネイティブ連動します。

## クイックスタート

1. **ReviewDock をインストール**：
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(コード実行を伴うプラグインを初回有効化する際、Orca は要求権限一覧と確認用の `--approve <fingerprint>` コマンドを表示します。)*
2. **パネルを開く**：Orca のステータスバーにある `ReviewDock` をクリックします（またはコマンドパレットで `ReviewDock: Toggle Panel` を実行）。
3. **レビュー構成を選ぶ**：プリセット（`高速` / `バランス` / `詳細`）を選ぶか、各エージェントのモデル・推論強度・参加レビュアーを個別に調整します。
4. **レビューを開始**：
   - **レビュー開始**：フォーカス中のワークスペースに対して単発の読み取り専用レビューを即時実行します。
   - **/cr をコピー**：プロジェクトチャットに貼り付ける（同梱の [`skills/cr/SKILL.md`](../skills/cr/SKILL.md) を導入）ことで、Codex 協調セッションを含む複数ラウンドの **レビュー → 修正 → 再検証** ループを実行できます。

## 主な機能

- **複数選択による合同レビュー**：単一エージェントでも、2〜3 個以上のエージェント（例：`Codex + Antigravity + Devin`）を同時並列でも実行でき、各レポートを `~/.orca/cr-reports/` に独立保存します。
- **8 大 AI エージェントとローカルカタログ自動検出**：
  - **Codex**、**Devin**（プロバイダー → モデル系列 → 推論強度の 3 段階選択、Fusion 不使用の単一モデル、新規ターミナル向け **新規ターミナルに自動適用** の `DEVIN_MODEL` フック対応）、**Antigravity**、**Cursor**、**Claude**、**Pi**、**MiMo Code**、**OpenCode** に対応。
  - macOS / Linux / Windows でローカルの Orca（`agent-model-catalog.db`）および Devin Desktop キャッシュを自動読込し、取得不可時は内蔵カタログへフォールバックします。
- **Orca 標準言語に自動追従（11 言語完全対応）**：
  - Orca の `profile-state.db` から `uiLanguage`（`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`）を自動検出し、サイドバーとステータスバーのツールチップを言語混在なしでローカライズします。
  - Orca が `system` 設定の場合は OS ロケールにフォールバックし、環境変数 `REVIEWDOCK_UI_LOCALE=<locale>` で手動上書きも可能です。
- **プリセットとネイティブ品質の UI**：
  - ワンクリックの **高速 / バランス / 詳細** プリセットで全 8 エージェントを一括同期しつつ、`~/.orca/cr-models.json` 内のカスタムプリセットも保持します。
  - カードヘッダーのドラッグ＆ドロップ（またはグリップ上での `↑` / `↓` / `←` / `→` キー操作）で並び替えや **主要エージェント** / **その他のエージェント** 間の移動が可能です。
  - Orca のダーク / ライト `--orca-*` トークン、`prefers-reduced-motion`、`prefers-reduced-transparency` にネイティブ対応します。
- **最大ラウンド数クオリティゲート**：
  - `maxRounds`（`1〜20` 回）と **上限到達で自動承認** を独立して設定できます。
  - 未解決の **Medium / High** 指摘がある場合はラウンド数にかかわらず常にブロックします。上限到達時に中高リスク指摘がなければ、自動承認オン時は低優先度メモのみ一覧表示して通過、オフ時は低優先度も修正または確認が必要です。
- **ローカルファーストな安全性と堅牢性**：
  - **厳格なワークスペース隔離**：フォーカス中のローカルワークスペースと realpath/シンボリックリンク境界を検証し、`/`・`$HOME`・`/tmp`・`/var/folders`・Bot Home を遮断します（Git worktree と非 Git フォルダ双方に対応）。
  - **冪等な起動レジストリと衝突回避レポート**：エージェントごとの起動状態を永続化して再試行時の重複起動を防ぎ、各実行を専用ディレクトリに保存します。
  - **フェイルクローズな設定保存**：`~/.orca/cr-models.json` は排他 `.lock` ファイル + SHA-256 照合 + アトミック置換で書き込み、破損ファイルを無断上書きしません。
  - **完全オフライン・プロキシ不使用**：外部 CDN・テレメトリ・`*_BASE_URL` や OAuth 中継の注入は一切ありません。

## 対応エージェントと起動機能

| エージェント | 直接起動チャネル | モデル | 推論強度 | 速度オプション | 備考 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | チャット `/cr` セッション | ✅ | ✅ | — | プロジェクトチャット協調セッション経由；パネルから `/cr をコピー` 可能 |
| **Devin** | 制御付き `devin -p` CLI | ✅ | モデル ID 経由 | ✅ | ワークスペース信頼を維持；新規ターミナル向け `DEVIN_MODEL` フック対応 |
| **Antigravity** | `orca agent launch` | ✅ | ✅ | ✅ | ローカル Orca カタログから自動検出 |
| **Claude** | `orca agent launch` | ✅ | ✅ | バリアント ID 経由 | 単独 Fast モードは Claude クライアント設定に準拠 |
| **Cursor** | `orca agent launch` | ✅ | — | ✅ | `auto` および明示モデル ID に対応 |
| **Pi** | `orca agent launch` | ✅ | ✅ | ✅ | 推論強度を Pi の `--thinking` に自動変換 |
| **OpenCode** | `orca agent launch` | ✅ | — | ✅ | `default` または明示モデル ID を使用 |
| **MiMo Code** | `orca agent launch` | — | — | — | モデル・速度は MiMo Code クライアント設定に準拠 |

## コマンドと `/cr` マルチラウンドスキル

Orca コマンドパレットで `ReviewDock` を検索してください：
- `ReviewDock: Toggle Panel` — サイドバーパネルを開閉（ステータスバークリックと同じ）
- `ReviewDock: Start Workspace Review` — フォーカス中のワークスペースで読み取り専用レビューを開始
- `ReviewDock: Cycle Review Preset` — プリセット（高速 / バランス / 詳細）を切り替え
- `ReviewDock: Refresh Model Catalog` — ローカルの Orca / Devin モデル一覧と言語設定を再読込

複数ラウンドの `/cr` チャット連携（Codex 起動や `--panel-run` 継続を含む）を有効にする場合：
```bash
mkdir -p ~/.agents/skills/cr
cp skills/cr/SKILL.md ~/.agents/skills/cr/SKILL.md
```

## 設定ファイルと環境変数

| パス / 変数 | 用途 |
| --- | --- |
| `~/.orca/cr-models.json` | ReviewDock の永続設定（レビュアー構成、各エージェントのモデル/推論/速度、プリセット、並び順、ラウンドゲート方針）。旧ローカライズ済みプロバイダー名も自動正規化されます。 |
| `~/.orca/cr-reports/<project>/<runId>/` | 各実行ごとの専用ディレクトリ（`run-meta.json`、仕様書 `spec-<agent>.md`、Markdown レポート `<agent>-review.md`）。 |
| `REVIEWDOCK_UI_LOCALE` | Orca の UI 言語に追従せず固定言語にしたい場合の任意環境変数（例：`ja`, `en`, `zh`, `ko`, `de`）。 |

## 権限とプライバシー

ReviewDock は Orca の `trusted-worker` プラグインとして最小限の 2 権限のみを要求します：
- `workspace:read` — フォーカス中のワークスペース識別子とローカル一覧を読み取り、正確な対象プロジェクトでレビューを実行するため。
- `workspace:write` — ステータスバークリック時に Orca 右サイドバーを開閉するため。

Devin カード内の **新規ターミナルに自動適用** を有効にしても、公式 `devin` 起動時に `DEVIN_MODEL` を渡すだけで、グローバル設定の変更やプロキシ注入は行いません。

## FAQ

- **なぜ Codex はプロジェクトチャットへの `/cr` 貼り付けを求めるのですか？**  
  Codex レビューはプロジェクトチャットの協調セッション上で動作し、修正・再確認・履歴をワークスペースに紐づけます。ReviewDock が実行ディレクトリを準備し、ワンクリックで正確な `/cr` コマンドをコピーします。
- **パネルの表示言語を切り替えるには？**  
  **Orca 設定 → 言語** の 11 言語に自動連動します。切替後、パネル右上の更新アイコンをクリック（またはパネルを再オープン）すると即座に反映されます。
- **Orca や Devin に新しく追加したモデルが表示されません。**  
  パネル右上の更新アイコン（または `ReviewDock: Refresh Model Catalog`）を実行してローカルキャッシュを再スキャンしてください。

## スクリーンショット

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock ダークテーマ" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock ライトテーマ" width="49%" />
</p>

## 開発とテスト

```bash
# マニフェスト・権限・アイコン・カバー・スクリーンショットを検証
orca plugin validate .

# 隔離テストスイートを実行（Worker・カタログ・多言語・Runner・実 Chromium CSP DOM テスト）
orca plugin test .

# 開発中のライブリロード
orca plugin dev watch .

# コミット済み HEAD からカタログ公開エントリを生成
orca plugin release-entry . --json
```

## ライセンス

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
