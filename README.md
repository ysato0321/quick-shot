# QuickShot

SKILL.md を貼り付けて登録し、選んだスキルへワンショットで送る OpenAI 互換 API クライアントです。MCP ツール呼び出しは内部で自動処理します。Windows と macOS（Apple Silicon）向けのデスクトップアプリで、Tauri 2 で動きます。

## できること

- SKILL.md の貼り付け登録。先頭のスキルが起動時に選ばれます
- メイン画面から使用モデルを選べます。送信すると選択中のスキルの設定へ保存します
- スキルごとのモデル指定。空ならデフォルトモデルを使います
- Base URL と API キーを入れたあと、OpenAI 互換の `/models` からモデル一覧を取得して選択できます
- 送信キーの切り替え（Enter / Ctrl または ⌘+Enter）
- 入力欄が空のまま送信すると、スキルの本文だけを送って実行します
- クリップボードを貼り付けてそのまま送信
- 添付は最大5ファイル、各10MB。テキストはプロンプトへ挿入し、画像は base64 で送ります
- 複数リクエストの同時実行とカード表示
- MCP を複数登録し、登録時にツール一覧を取得してツールごとに許可・不許可を設定できます。許可したツールだけを最大5ラウンドまで内部で呼びます
- エラー内容の表示と再試行
- Markdown 表示と結果のコピー
- 設定（スキル、MCP、Base URL、デフォルトモデル、テーマ、フォントサイズ）のローカル保存。API キーと MCP の環境変数は Windows の資格情報マネージャーまたは macOS のキーチェーンに保存します。配色は OS のシステムカラーとアクセントカラーに合わせます
- 実行結果はアプリ終了時に破棄します

## インストール

Windows と macOS（Apple Silicon）のインストーラーは、リポジトリの [Releases](https://github.com/ysato0321/quick-shot/releases) ページにあります。

インストール済みアプリは起動時に更新を確認します。設定の「API と一般」からも確認できます。更新のインストールは確認後に行います。

## 開発

開発に参加するときは、Node.js 20.19 以降（20.x）または 22.12 以降と Rust が必要です。Linux では Tauri のシステム依存（WebKitGTK など）も必要です。

```bash
npm install
npm run tauri dev
```

ブラウザだけで UI を見る場合:

```bash
npm install
npm run dev
```

テスト:

```bash
./scripts/check.sh
```

フロントエンドの検査に加えて、Rust 側を変更しているときは Rust の検査も行います。すべて実行するには `./scripts/check.sh all` を使います。

開発中に知っておくことは [docs/devnote.md](docs/devnote.md) にあります。
