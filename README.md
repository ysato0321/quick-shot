# QuickShot

<img width="646" height="446" alt="スクリーンショット" src="https://github.com/user-attachments/assets/c89dfb84-12a2-47f2-b3a7-42df670fec5e" />

SKILL.md を貼り付けてスキルとして登録し、選んだスキルへ入力内容をワンショットで送る OpenAI 互換 API クライアントです。MCP ツール呼び出しは内部で自動処理します。Windows と macOS（Apple Silicon）向けのデスクトップアプリで、Tauri 2 で動きます。

## 主な機能

- スキルごとに使用モデルを指定できます
- 思考の effort を既定とスキルごとに指定できます
- クリップボードの内容を貼り付けてそのまま送信できます
- 複数のリクエストを同時に実行し、カードで表示します
- モデルが思考中に途中の出力を返す場合は、実行中のカードに表示します
- ファイルを添付できます
- MCP を複数登録し、ツールごとに許可・不許可を設定できます。許可したツールだけを内部で呼びます
- 実行中のショットはキャンセルできます
- HTTP 方式の MCP は OAuth でログインできます。Toggl と Trello にサインインできます
- API キーなどの秘密は OS の資格情報ストアに保存します
- 結果はアプリを終了すると残りません

## インストール

Windows と macOS（Apple Silicon）のインストーラーは、リポジトリの [Releases](https://github.com/ysato0321/quick-shot/releases) ページにあります。

インストール済みアプリは起動時に更新を確認します。設定の「API と一般」からも更新を確認できます。更新のインストールは確認後に行います。

## 開発

開発に参加するときは、Node.js 20.19 以降（20.x）または 22.12 以降と Rust が必要です。Linux では Tauri のシステム依存（WebKitGTK など）も必要です。

依存パッケージを入れてから、アプリを起動します。

```bash
npm install
npm run tauri dev
```

ブラウザだけで UI を見るときは、代わりに次のコマンドを使います。

```bash
npm install
npm run dev
```

テストは次のコマンドで実行します。

```bash
./scripts/check.sh
```

フロントエンドの検査に加えて、Rust 側を変更しているときは Rust の検査も行います。すべて実行するには `./scripts/check.sh all` を使います。

開発中に知っておくことは [docs/devnote.md](docs/devnote.md) にあります。
