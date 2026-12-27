# 開発メモ

開発中に知っておくことです。利用者向けの説明と、開発に参加する手順は [README.md](../README.md) にあります。エージェント向けの作業手順は [AGENTS.md](../AGENTS.md) にあります。

## ブラウザプレビュー

`npm run dev` のブラウザプレビューでは、設定を localStorage に保存します。MCP の自動実行とツール一覧の取得はデスクトップ版のみです。モデル一覧の取得はブラウザから OpenAI 互換 API の `/models` を直接呼びます。CORS を許可していないエンドポイントでは、デスクトップ版で取得してください。

MCP の各サーバー設定に、取得したツール名と許可フラグを保存します。一覧に無いツールと、新しく見つかったツールは不許可です。許可していないツールはモデルへ渡さず、呼ばれても実行しません。

ローカル確認用のモックは `scripts/mock-openai.mjs` です。`/v1/models` と `/v1/chat/completions` を返します。

## 配色

画面の地色・文字色・アクセントは OS のシステムカラー（`Canvas`、`CanvasText`、`AccentColor` など）を使います。テーマはライト、ダーク、システムです。

## リリース用の self-hosted ランナー

タグ push と Release ワークフローの手動実行では、インストーラーを次のラベルの self-hosted ランナーでビルドします。GitHub Actions のランナー一覧をこの変更時には取得できなかったので、既定のラベルを使っています。

- Windows x64: `self-hosted`, `Windows`, `X64`
- macOS Apple Silicon: `self-hosted`, `macOS`, `ARM64`

ランナーには、Tauri 2 のデスクトップビルドに必要なものが入っている必要があります。

- 共通: Git、Node.js 22、Rust（stable）
- macOS: Xcode Command Line Tools
- Windows: Visual Studio の C++ ビルドツール、WebView2、Git for Windows（bash）

タグ検証ジョブと、プルリクエストおよび `main` への push の CI は GitHub-hosted の Ubuntu のままです。
