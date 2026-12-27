# 開発メモ

開発中に知っておくことです。利用者向けの説明と、開発に参加する手順は [README.md](../README.md) にあります。エージェント向けの作業手順は [AGENTS.md](../AGENTS.md) にあります。

## ブラウザプレビュー

`npm run dev` のブラウザプレビューでは、秘密ではない設定を localStorage に保存します。API キーと MCP の環境変数は sessionStorage に置き、タブを閉じると消えます。以前 localStorage に平文で残っていた秘密は、初回読み込みで sessionStorage へ移し、localStorage からは消します。MCP の自動実行とツール一覧の取得はデスクトップ版のみです。モデル一覧の取得はブラウザから OpenAI 互換 API の `/models` を直接呼びます。CORS を許可していないエンドポイントでは、デスクトップ版で取得してください。

MCP の各サーバー設定に、取得したツール名と許可フラグを保存します。一覧に無いツールと、新しく見つかったツールは不許可です。許可していないツールはモデルへ渡さず、呼ばれても実行しません。

stdio の引数は設定画面で空白区切りの文字列として編集し、保存時は文字列の配列にします。入力中の空白は欄に残します。打鍵のたびに配列を空白でつなぎ直すと、区切りの空白が消えて引数が1語に潰れます。

デスクトップ版では、API キーと MCP の環境変数を OS の資格情報ストア（Windows 資格情報マネージャー、macOS キーチェーン）に保存します。`settings.json` にはこれらの値を書きません。既存の平文は初回読み込みで移し、ファイルから消します。

ローカル確認用のモックは `scripts/mock-openai.mjs` です。`/v1/models` と `/v1/chat/completions` を返します。Base URL は `http://127.0.0.1:8787/v1` のように、ループバックの HTTP を使います。

## 送信するメッセージ

通常は、前付けを除いたスキルの本文を `system`、入力と添付を `user` として送ります。入力が空か空白だけで添付も無いときは、スキルの本文だけを1件の `user` メッセージとして送ります。空の `user` や `system` だけの会話を受け付けない API でも動くようにするためです。スキルの本文も空なら送信しません。

この組み立ては、デスクトップ版の `src-tauri/src/shot.rs` の `build_messages` と、ブラウザプレビューの `src/lib/shot-messages.ts` の `buildMessages` にあります。変えるときは両方を揃えます。

## 接続先の URL

Base URL と、HTTP 接続の MCP URL は HTTPS だけを送ります。例外は `localhost`、`127.0.0.1`、`::1` への HTTP です。それ以外の HTTP と、`http` / `https` 以外のスキームは、設定画面、ブラウザプレビュー、Rust の送信直前で拒否します。保存済みの古い HTTP URL も、送信時に拒否します。リダイレクト先にも同じ規則を当てます。

## CSP

配布ビルドの webview には、`src-tauri/tauri.conf.json` の `app.security.csp` が付きます。スクリプト、スタイル、フォント、画像はアプリ自身のオリジンだけです。画像だけ `data:` を許します。`connect-src` は `'self'` と Tauri の IPC（`ipc:` と `http://ipc.localhost`）だけです。モデル一覧、チャット、MCP、更新の HTTP は Rust 側が出すので、API や GitHub のホストは `connect-src` に書きません。

`tauri dev` では `devCsp` が使われます。Vite の React Refresh 用インラインスクリプト、開発中のインラインスタイル、`localhost:5173` と HMR の WebSocket（ポート 5173 と、`TAURI_DEV_HOST` があるときの 1421）を許します。`TAURI_DEV_HOST` に LAN のホスト名を使うときは、そのオリジンを手元の `devCsp` に足してください。本番の `csp` は広げません。

`npm test` は CSP の内容を確認します。`npm run build` のあと `npm run check:dist` は、配布用フロントがインライン script や外部 URL を持たないことを確認します。配布した Windows / macOS の webview で、IPC の CSP 違反が出ないことは、この Linux チェックの範囲外です。

## 配色

画面の地色・文字色・アクセントは OS のシステムカラー（`Canvas`、`CanvasText`、`AccentColor` など）を使います。テーマはライト、ダーク、システムです。

CI では `rust-cache` で、Rust の依存のビルド結果、`cargo-audit` の実行ファイル、Linux ライブラリの `.deb` を残します。`Cargo.lock` や Rust の版が変わると、その分だけ作り直します。`cargo-audit` の版を上げるときは、`ci.yml` のキャッシュの `key` も同じ版に変えます。

## 画面の動作確認

`node scripts/verify-ui.mjs` は、Vite とモック API を空きポートで起動し、Playwright でスキルの登録、モデル一覧の取得、送信、添付、再試行、空の入力での送信、設定の保存を操作します。各手順のスクリーンショットをライトとダークで保存します。ブラウザプレビューを使うので、MCP、資格情報ストア、自動更新は確かめられません。

Playwright は開発依存として固定しています。手元に無いときは `npm ci` と `npx playwright install chromium` で入れます。CI の `Browser UI verification` ジョブも同じスクリプトを実行します。スクリーンショットは CI の成果物として保存します。

## ビルド番号

macOS の `CFBundleVersion` は `src-tauri/tauri.conf.json` の `bundle.macOS.bundleVersion` に整数の文字列で置きます。アプリが変わる PR ごとに `npm run bump:bundle` を1回実行し、この値を 1 増やします。増えた値はバージョン変更と同じ PR でコミットします。`npm run build` と `npm run tauri build` は値を変えないので、配布物の番号はタグの時点の値と一致します。

## 自動検査

検査は `scripts/check.sh` にまとめています。CI と、Claude Code の Stop フック（`.claude/hooks/stop-check.mjs`）が同じスクリプトを呼びます。Stop フックは、`main` から変更があるときだけ動きます。検査が失敗すると結果を Claude に戻して修正を続けさせ、3回戻しても通らなければ、その旨を表示して終了します。

通常の PR と `main` の CI は GitHub-hosted の Linux で動きます。Windows と macOS での Stop フックの確認は、Actions の `Stop hook` ワークフローを手動実行します。Windows は Git for Windows の bash、macOS は標準の bash を使います。このワークフローでは、`scripts/check.sh` が失敗したときの差し戻しと、検査が通ったときの Stop フックの実行も確認します。

`.claude/settings.json` の deny ルールは、秘密ファイルの読み取りと、検査の仕組み自体の編集を止めます。CI が通った PR のマージはエージェントが行います。リリース用のタグは、`main` の CI が成功したあとに `Tag release` ジョブが付けます。CI が通らない PR のマージは、GitHub 側の `main` の保護で止めます。

## 並行作業時の PR 前確認

複数のエージェントが平行して作業する場合でも、`main` には直接コミットせず、作業ブランチで PR を開きます。PR を開く前に `git fetch origin --prune` を実行し、最新の `origin/main` を作業ブランチへ取り込んでから検査をやり直します。PR 作成後も、マージ前に同じ確認を行います。

## アプリ名と識別子

表示名は QuickShot です。既存の設定、秘密情報、自動更新を引き継ぐため、次の識別子は旧名のまま残します。

- `src-tauri/tauri.conf.json` の `identifier` と資格情報ストアのサービス名 `app.quickshot.desktop`
- ブラウザプレビューの保存キー `quick-shot-settings` と `quick-shot-session-secrets`
- 更新の取得先 `ysato0321/quick-shot` リポジトリ
- `package.json` と `src-tauri/Cargo.toml` のパッケージ名 `quick-shot`

Windows の NSIS インストーラーは、`src-tauri/windows/hooks.nsh` で旧名 `quick-shot` のインストールとショートカットを QuickShot へ移します。このフックは実行ファイル名 `quick-shot.exe` を前提にしています。MSI の `upgradeCode` も旧名から作った値に固定しています。

## リリース用のランナー

Release ワークフローでは、インストーラーを次の GitHub-hosted ランナーでビルドします。

- Windows x64: `windows-latest`
- macOS Apple Silicon: `macos-latest`

Node.js 22 と Rust（stable）はワークフローの中で用意します。macOS は `aarch64-apple-darwin` 向けにビルドします。

Release ワークフローでは npm と Rust のキャッシュを使いません。リリースはタグを ref にして動くので、保存したキャッシュは次のタグの実行から読めません。

タグ検証ジョブと、プルリクエストおよび `main` への push の CI は GitHub-hosted の Ubuntu です。PR の CI は `src-tauri` の形式確認、Clippy、テストと、MCP ツール名の検証スクリプトも回します。

## macOS の署名と公証

Release ワークフローの macOS ビルドは、`tauri-action` から `scripts/build-macos-release.mjs` を呼びます。このスクリプトは公証サービスの認証を確かめ、Developer ID G2 の中間証明書（`scripts/DeveloperIDG2CA.pem`、公開されている証明書）をキーチェーンに入れてから `tauri build` を実行します。ビルド後に `codesign` と `xcrun stapler validate` で署名と公証チケットを確かめ、通らなければ公開しません。

必要な GitHub Actions の secret は次のとおりです。

- `APPLE_CERTIFICATE`: Developer ID Application 証明書を秘密鍵ごと書き出した `.p12` の base64
- `APPLE_CERTIFICATE_PASSWORD`: `.p12` のパスワード
- `APPLE_API_ISSUER`: App Store Connect API の Issuer ID
- `APPLE_API_KEY`: チーム API キーの Key ID
- `APPLE_API_PRIVATE_KEY`: チーム API キーの `.p8` ファイルの中身

証明書は Tauri が一時キーチェーンへ読み込みます。`APPLE_SIGNING_IDENTITY` と `bundle.macOS.signingIdentity` は指定しません。G2 で発行された Developer ID 証明書の有効期間は1年なので、期限前に作り直して `APPLE_CERTIFICATE` と `APPLE_CERTIFICATE_PASSWORD` を更新します。
