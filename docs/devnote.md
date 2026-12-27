# 開発メモ

開発中に知っておくことです。利用者向けの説明と、開発に参加する手順は [README.md](../README.md) にあります。エージェント向けの作業手順は [AGENTS.md](../AGENTS.md) にあります。

## ブラウザプレビュー

`npm run dev` のブラウザプレビューでは、設定を localStorage に保存します。MCP の自動実行はデスクトップ版のみです。モデル一覧の取得はブラウザから OpenAI 互換 API の `/models` を直接呼びます。CORS を許可していないエンドポイントでは、デスクトップ版で取得してください。

ローカル確認用のモックは `scripts/mock-openai.mjs` です。`/v1/models` と `/v1/chat/completions` を返します。

## 配色

画面の地色・文字色・アクセントは OS のシステムカラー（`Canvas`、`CanvasText`、`AccentColor` など）を使います。テーマはライト、ダーク、システムです。
