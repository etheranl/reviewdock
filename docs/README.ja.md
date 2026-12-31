<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Orca 内で Codex・Claude・Gemini・Devin・Cursor を並列実行し、コードと計画をレビュー — バグ検出、修正計画の事前承認、可逆パッチ適用まで 100% ローカル。</strong></p>
  <p>
    <a href="https://orca.dev/plugins/etheranl/reviewdock"><strong>Orca で開く →</strong></a> ·
    <a href="../CHANGELOG.md">v2.3.1 変更履歴</a> ·
    <a href="../LICENSE">MIT ライセンス</a> ·
    <span>11 言語対応</span>
  </p>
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
  <img src="../assets/cover.png" alt="ReviewDock v2.1.1 — Orca 向けマルチエージェントコード＆計画レビュー、修正計画確認と可逆パッチ" width="100%" />
</div>

---

## ReviewDock を選ぶ理由

- **8 種の AI エージェントで盲点を並列検出**：**Codex**、**Claude**、**Antigravity（Gemini/Claude）**、**Devin**、**Cursor**、**Pi**、**OpenCode**、**MiMo Code** で独立監査を実行。各チャネルの最新モデル自動追従（`Latest`）、同一ツール複数モデル枠（`+`）、`2x` 重複統合コンセンサスに対応。
- **統一コード＆アーキテクチャレビュー — トグル不要の自動収束**：すべてのレビューで**具体的な実装バグとアーキテクチャ／設計品質の両方**を監査し、6 段階スコープ（`自動`、`未コミット`、`直近コミット`、`ブランチ`、`全リポジトリ`、`設計 / 計画（実装前）`；クリーンなリポジトリや非 Git では `自動` が設計案レビューへ自動フォールバック）に対応。`設計 / 計画（実装前）`は**ハイブリッド入力**（任意の設計書 0〜3 件＋会話差分）、読み取り専用のコードベース照合、コード改変禁止の設計自動改訂ガードレールを備えます。2 名以上のレビュアーでは、トップレベルの **最終集約** から **★ Lead Reviewer** を選ぶと（読み取り専用でも）**1 つの統合設計結論**を生成（相互レビュー省略）、未指定時は**ラウンド内相互レビュー**と保守的な `issueResolutions` 収束を自動実行します。
- **Apple macOS HIG サイドバー・ライブ指摘プレビュー・マルチラウンドページャー**：実行中のライブ指摘プレビュー、`◀ R1 / R2 ▶` 履歴ページャーによる過去ラウンドや修正パッチの読み取り専用参照、続行画面での**自動修正**・構成編集、`fix-*.patch` LIFO 取り消しを一画面で完結。
- **100% ローカルファースト・テレメトリゼロ**：アクティブな Orca チャットを再利用（余分なタブ 0）、自動コミット／プッシュなし、外部通信・プロキシなし、最小 **5 権限**、Orca ダーク／ライトテーマと 11 言語に自動追従。
- **Orca ペアリング済みリモートデバイス対応（クロス OS 連携）**：ペアリング先 Orca サーバー上のワークスペース（macOS デスクトップ ↔ Windows / Linux）を自動検出し、リモート導入済みエージェントとモデル一覧を取得、ホスト別に設定を分離して公式フェデレーション（`--on <environment>`）でリモート実行し、進捗・台帳・レポートをローカルサイドバーへミラー同期します（追加権限不要）。

## 2 ステップ クイックスタート

1. **Orca にインストール**：[**Orca で開く**](https://orca.dev/plugins/etheranl/reviewdock) をクリック、または CLI で実行：
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *（Orca UI の **設定 → プラグイン → プラグインを追加 → Git URL から…** で `https://github.com/etheranl/reviewdock` も指定可。有効化前に 5 つの権限が明示されます。）*
2. **スコープとレビュアーを選んで「レビュー開始」**：ステータスバーの `ReviewDock` を開き、スコープとエージェント（**★ Lead** 指定で Lead キュレーション、未指定で自動相互レビュー）を選んで **レビュー開始** — レポート、優先順位付き台帳、`file:line` ジャンプ、取り消し可能なパッチがサイドバーに表示されます。

## スクリーンショット

<table>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-dark.png" alt="6 段階統一スコープ・上部自動修正・Apple macOS HIG サイドバー・追加スロット" width="100%" />
      <p align="center"><strong>統一セットアップ・上部自動修正・複数モデル枠</strong><br/><sub>6 段階スコープ、上部配置の自動修正、macOS HIG サイドバー、Codex Fast Hook、Devin 3 段階ピッカー、(+) 枠</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-lead-flow.png" alt="マルチラウンドページャー・Lead キュレーション・ラウンド別パッチ Undo" width="100%" />
      <p align="center"><strong>マルチラウンドページャー・Lead キュレーション・ラウンド別 Undo</strong><br/><sub>◀ R1 / R2 ▶ 履歴切替、#1/#2 Lead 順位、インライン判断、ラウンド別パッチ Undo とコンパクトフッター</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="../assets/screenshot-architecture.png" alt="修正計画の承認・ライブ指摘プレビュー・48px 停止バー・内蔵ビューア" width="100%" />
      <p align="center"><strong>ライブ指摘・修正計画承認・レポートビューア</strong><br/><sub>事前承認された修正計画、実行中の漸進的指摘プレビュー、48px 停止バー、内蔵 Markdown ビューア</sub></p>
    </td>
    <td width="50%">
      <img src="../assets/screenshot-light.png" alt="ネイティブ macOS ライトテーマ・上部自動修正・マルチラウンド台帳" width="100%" />
      <p align="center"><strong>macOS ライトテーマとローカルファースト設計</strong><br/><sub>Orca テーマトークン自動追従、11 言語、上部自動修正、マルチラウンド台帳、テレメトリゼロ</sub></p>
    </td>
  </tr>
</table>

## 対応エージェント

| エージェント | 実行チャネル | モデル | 推論強度 | 速度 / Fast | 備考 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | `orca orchestration` / `agent launch` | ✅ | ✅ | ターミナル CLI（`serviceTier`） | ローカル Orca カタログ自動取得；任意の **Fast** はアクティブ実行中のみ `-c service_tier=priority` を注入 |
| **Devin** | `orca orchestration` / `agent launch` | ✅ | モデル ID 経由 | ✅ | ベンダー → ファミリー → 強度の 3 段階選択；アクティブ実行中 `DEVIN_MODEL` 自動適用 |
| **Antigravity** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | ローカル Orca カタログ（`z1:` Zstd 復号）；`+` 追加スロット対応 |
| **Claude** | `orca orchestration` / `agent launch` | ✅ | ✅ | バリアント ID | 独立 Fast は Claude クライアント設定に追従 |
| **Cursor** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `auto` および明示モデル ID 対応 |
| **Pi** | `orca orchestration` / `agent launch` | ✅ | ✅ | ✅ | 強度を `--thinking` にマッピング |
| **OpenCode** | `orca orchestration` / `agent launch` | ✅ | — | ✅ | `default` または明示モデル ID |
| **MiMo Code** | `orca orchestration` / `agent launch` | — | — | — | クライアント設定に追従 |

## 権限とローカル安全性

ReviewDock は Orca `trusted-worker` プラグインとして **最小 5 権限** のみを宣言します（クラウド通信・テレメトリ・プロキシ・自動コミット一切なし）：

| 権限 / 仕組み | ローカル動作範囲 |
| --- | --- |
| `workspace:read` / `workspace:write` | フォーカス中ワークスペースの特定、サイドバー開閉、エディタの `file:line` ジャンプ。 |
| `agent:read` / `agent:launch` / `terminal:send` | 既存チャット／ターミナルの再利用（追加タブ 0）、並列レビュアー起動、停止指示送信。 |
| 限定スコープ `agent.launch.before` Hook | **当該ワークスペースで ReviewDock が実行中の間のみ** Codex `-c service_tier=priority`（ターミナル CLI 限定）または Devin `DEVIN_MODEL` を適用。`~/.codex/config.toml` や通常セッションには一切干渉しません。 |
| 可逆パッチと Bot Home 保護 | `fix-origin.patch` / `fix-reviewer-<slot>.patch` による LIFO **取り消し／再適用**；現在のチャット（非レビュアー）が修正する場合は、先に修正方針（`fix-plan.md`）を共有してレビュアーの承認を得てから編集します；Orca Bots チャットは 1 ラウンド読み取り専用（`bot-home-readonly`）で `SOUL.md`・`MEMORY.md`・`bot.json` を厳格保護。 |
| サブセッション自動終了（任意） | デフォルト ON：完了済みワーカーを解放し、ローカル読み取り専用指紋（`sessions.db`、`~/.codex/sessions`）一致時のみ ReviewDock 一時 Devin CLI セッション削除（`rm --force`）と Codex 復元可能アーカイブ（`codex archive`）を実行。親チャットは常時保護。OFF で `--keep-open`。 |

## 任意：`/cr` チャットスキル

プロジェクトチャットから `/cr` でマルチラウンドレビューを起動したい場合は、`v2.3.1` 固定の英語版スキルを導入できます：

```bash
mkdir -p ~/.agents/skills/cr
curl -fsSL https://raw.githubusercontent.com/etheranl/reviewdock/v2.3.1/skills/cr/SKILL.md -o ~/.agents/skills/cr/SKILL.md
```

<details>
<summary><strong>詳細機能・コマンド・設定ファイルパス</strong></summary>

- **ワークツリー別独立プロファイル（`workspaceProfiles`）**：3 層解決（現在ワークツリー → 同一リポ最新 sibling 継承 → グローバル既定）を `~/.orca/cr-models.json` に安全保存（`.lock` + SHA-256 CAS）。
- **6 段階統一スコープ・実装前設計レビュー・上部自動修正・macOS 固定フッター**：`自動`（クリーン時は設計案レビューへフォールバック）/`未コミット`/`直近コミット`/`ブランチ`/`Full repo`（全リポジトリ）/`設計 / 計画（実装前）`（ハイブリッド 0〜3 設計書＋会話差分、読み取り専用コード照合、リポ内設計書の直接改訂または `revised-proposal.md`＋差分スナップショットとコード変更警告）、`findings-ledger.json`（`RD-NNN`）、2 名以上＋Lead で直接キュレーション・Lead 未指定で自動ピア相互レビュー；待機・続行どちらでも上部に**自動修正**を配置し、コンパクトな macOS 固定アクションバーから `owner-notes.md`（`0o600`）続行や不足分のみ再実行に対応。
- **停止収束とローカル読み取り専用キャッシュ**：**停止**押下時は中断ラウンドを必ず `STOPPED` として確定します。モデル検出は `agent-model-catalog.db`・`profile-state.db`・`acp-messages`・`devin models list` をローカル読み取り専用で参照し、アクティブ実行中の `devin acp` 起動時のみ `DEVIN_MODEL` を適用します（明示的 `--model` 指定時は除外）。
- **コマンド**：`ReviewDock: Toggle Panel`、`ReviewDock: Start Workspace Review`、`ReviewDock: Refresh Model Catalog`；環境変数 `REVIEWDOCK_UI_LOCALE`。

</details>

## ライセンス

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
