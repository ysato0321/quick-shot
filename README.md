# quick-shot

SKILL.md を貼り付けて登録し、選んだスキルへワンショットで送る OpenAI 互換 API クライアントです。MCP ツール呼び出しは内部で自動処理します。Windows と macOS 向けのデスクトップアプリで、Tauri 2 で動きます。

## できること

- SKILL.md の貼り付け登録。先頭のスキルが起動時に選ばれます
- スキルごとのモデル指定。空ならデフォルトモデルを使います
- 送信キーの切り替え（Enter / Ctrl または ⌘+Enter）
- クリップボードを貼り付けてそのまま送信
- 添付は最大5ファイル、各10MB。テキストはプロンプトへ挿入し、画像は base64 で送ります
- 複数リクエストの同時実行とカード表示
- MCP を複数登録し、有効なものだけ最大5ラウンドまで内部で呼びます
- エラー内容の表示と再試行
- Markdown 表示と結果のコピー
- 設定（スキル、MCP、API キー、Base URL、デフォルトモデル、ダークモード、フォントサイズ）のローカル保存
- 実行結果はアプリ終了時に破棄します

エージェント向けの作業手順は [AGENTS.md](AGENTS.md) を参照する。

## 開発

Node.js 20.19 以降（20.x）または 22.12 以降と Rust が必要です。Linux では Tauri のシステム依存（WebKitGTK など）も必要です。

```bash
npm install
npm run tauri dev
```

ブラウザだけで UI を見る場合:

```bash
npm install
npm run dev
```

ブラウザプレビューでは設定を localStorage に保存します。MCP の自動実行はデスクトップ版のみです。

## テスト

```bash
npm test
```

## リリース

`package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` のバージョンを揃えたうえで、`v0.1.0` のように `v` とバージョンを付けたタグを push します。GitHub Actions が Windows と macOS のインストーラーをビルドし、同じ名前の GitHub Release に載せます。成果物はリポジトリの Releases ページに出ます。タグを push したあとは、Actions の Release ワークフローから同じタグを指定して手動実行することもできます。

インストール済みアプリは、同じ GitHub Release の `latest.json` と署名付き成果物を使って自動更新します。起動時に更新を確認し、設定の「表示」からも確認できます。更新のインストールは確認後に行います。

## 自動更新の準備

更新の署名には Tauri updater の鍵が必要です。秘密鍵とパスワードはリポジトリに入れません。

1. 鍵ペアを作ります。パスワードは空にしないでください。

```bash
npx tauri signer generate -w ~/.tauri/quick-shot.key
```

2. `~/.tauri/quick-shot.key.pub` の内容（Tauri が書き出す1行の文字列）で、`src-tauri/tauri.conf.json` の `plugins.updater.pubkey` を置き換えます。リポジトリに入っている公開鍵は初期値なので、自分で作った鍵に差し替えてから最初の更新対応リリースを出してください。
3. GitHub の Settings → Secrets and variables → Actions に、次の secret を追加します。
   - `TAURI_SIGNING_PRIVATE_KEY`: `~/.tauri/quick-shot.key` の中身
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: 鍵を作ったときのパスワード
4. 秘密鍵が無いまま `v*` タグを push すると、Release ワークフローは不足している secret 名を出して失敗します。

インストール済みアプリは GitHub Release を認証なしで取りに行きます。リポジトリが private のままだと `latest.json` とインストーラーを取得できないので、自動更新を使う前に Release を未認証でダウンロードできる状態にしてください。
