# 開発メモ

開発中に知っておくことです。利用者向けの説明と、開発に参加する手順は [README.md](../README.md) にあります。エージェント向けの作業手順は [AGENTS.md](../AGENTS.md) にあります。失敗の短い記録は [lessons.md](lessons.md) にあり、ここには経緯と長い説明を書きます。

`#14` のような番号は、その内容のきっかけになったプルリクエストです。

## ブラウザプレビュー

`npm run dev` のブラウザプレビューでは、秘密ではない設定を localStorage に保存します。API キーと MCP の環境変数は sessionStorage に置き、タブを閉じると消えます。以前 localStorage に平文で残っていた秘密は、初回読み込みで sessionStorage へ移し、localStorage からは消します。MCP の自動実行とツール一覧の取得はデスクトップ版のみです。モデル一覧の取得はブラウザから OpenAI 互換 API の `/models` を直接呼びます。CORS を許可していないエンドポイントでは、デスクトップ版で取得してください。

MCP の各サーバー設定に、取得したツール名と許可フラグを保存します。一覧に無いツールと、新しく見つかったツールは不許可です。許可していないツールはモデルへ渡さず、呼ばれても実行しません。

ツール呼び出しのラウンド上限は `src-tauri/src/shot.rs` の `tool_round_limit` が決めます。有効な MCP がすべて stdio なら上限なしです。HTTP の MCP が1つでも有効なショットと、有効な MCP が無いショットは、従来どおり5ラウンドで止めます。無効な HTTP サーバーは数えません。

実行中のショットは、カードのキャンセルで止めます。フロントは送信のたびに `shotId` を付け、`cancel_shot` を呼びます。Rust 側は `begin_shot` で登録し、チャット応答と MCP の待ちをキャンセルと競走させます。キャンセルすると `run_shot` が戻り、stdio の子プロセスは `McpClient` の破棄で落ちます。開始前にキャンセルが届いた場合は、開始時にすぐ止めます。ブラウザプレビューは `AbortController` で fetch を止めます。

stdio の引数は設定画面で空白区切りの文字列として編集し、保存時は文字列の配列にします。入力中の空白は欄に残します。打鍵のたびに配列を空白でつなぎ直すと、区切りの空白が消えて引数が1語に潰れます。

デスクトップ版では、API キーと MCP の環境変数を OS の資格情報ストア（Windows 資格情報マネージャー、macOS キーチェーン）に保存します。`settings.json` にはこれらの値を書きません。既存の平文は初回読み込みで移し、ファイルから消します。

ローカル確認用のモックは `scripts/mock-openai.mjs` です。`/v1/models` と `/v1/chat/completions` を返します。Base URL は `http://127.0.0.1:8787/v1` のように、ループバックの HTTP を使います。

## デスクトップ版とブラウザプレビューで揃える処理

ブラウザプレビューは `src/lib/backend.ts` のブラウザ用の処理を通り、Rust 側を通りません。次の処理は両方にあるので、変えるときは両方を揃えます。

- 添付の上限: `src-tauri/src/shot.rs` と `src/lib/types.ts`、`src/lib/attachmentLimits.ts`（#17、#46）
- 接続先 URL の判定: `src-tauri/src/endpoint_url.rs` と `src/lib/endpoint-url.ts`（#21）
- 使用モデルの決定: `src-tauri/src/shot.rs` の `resolve_model` と `src/lib/backend.ts`（#33）
- 思考 effort の決定: `src-tauri/src/shot.rs` の `resolve_reasoning_effort` と `src/lib/settings.ts` の `resolveReasoningEffort`。リクエスト、スキル、既定の順。Chat Completions には `reasoning_effort` を載せる。モデルがこの項目を拒否したら、同じショットを effort なしで1回だけ送り直す
- 古い設定の読み替え: `src-tauri/src/settings.rs` と `src/lib/settings.ts`。旧設定の `darkMode` は両方でテーマへ移しています（#9）。思考 effort が無い保存は `medium` にし、スキル側が空なら既定を使う

設定に項目を足すときは、Rust 側に `#[serde(default)]` を付け、フロント側の `normalizeSettings` でも既定値を補います。古い `settings.json` をそのまま読めるようにするためです。

## MCP

MCP のツール名を OpenAI の関数名へ変えるとき、使えない文字の置き換えと 64 文字での切り詰めによって、別のツールが同じ名前になることがあります。`allocate_openai_tool_name` がショットごとに未使用の名前を割り当て、衝突したら `_2`、`_3` を付けます。`run_shot` はこの名前の完全一致でツールを選ぶので、名前の一意性が崩れると別のツールが実行されます（#14）。

この一意性は `./scripts/verify-mcp-tool-dispatch.sh` で確かめます。検証用クレート `verification/mcp-tool-names` は本物の `src-tauri/src/mcp.rs` を読み込むので、`mcp.rs` に依存を足すときは次も合わせます。

- クレートの依存は `verification/mcp-tool-names/Cargo.toml` にも足し、そちらの `Cargo.lock` も更新します。macOS 向けの依存も同じです（#23）
- `mcp.rs` が新しく参照するモジュールは、`verification/mcp-tool-names/src/main.rs` で読み込むか代わりを用意します（#21、#48）
- `McpServer` の項目を変えたら、`verification/mcp-tool-names/src/settings.rs` の代わりの構造体も変えます
- `run_shot` のツール登録や振り分けの書き方を変えると、検証が `MODELING ERROR` で止まります。`.claude/skills/verify-mcp-tool-dispatch/SKILL.md` に従って検証側を直します

この検証用クレートは WebKitGTK が無くても動きます。Linux の開発環境では、`verification/mcp-tool-names` で `cargo test` を実行すると `mcp.rs` の単体テストを回せます（#19）。

ツール一覧を取り直しても、以前の許可・不許可は `mergeListedTools` で引き継ぎます。設定を閉じるときに一覧を取得できなくても、サーバー設定は保存します。取得できるまで、そのサーバーのツールは実行されません（#16）。

MCP の応答は途中で切らずに扱います。保持できないときは、その呼び出しを失敗にしてモデルへエラーを返します。最後の安全弁は `MCP_LAST_RESORT_BYTES`（256MB）で、空きメモリが分かるときは保持バイト数の `MCP_HOLD_FACTOR`（4）倍と比べます。どちらも実測前の提案値です。stdio の行を読み切れなかったときは、残りの行を読み捨てて次の応答がずれないようにしています（#19）。

HTTP 方式の MCP の OAuth は `src-tauri/src/oauth.rs` にあります。通常は動的クライアント登録とループバックの空きポートを使います。Toggl Focus は動的登録に対応していないため、公開されている CLI 用のクライアントと固定の `localhost:8716` を使います。メタデータから得た認可サーバーやトークンの URL にも、接続先 URL の判定を通します。トークンは資格情報ストアの `mcp-oauth/<サーバー ID>` に保存し、フロントへは渡しません（#48）。

保護リソースの `scopes_supported` と認可サーバーの `scopes_supported` のどちらも一覧を空白区切りにして、認可リクエストと動的クライアント登録へ渡します。Atlassian は保護リソース側に Trello MCP が必要とするスコープを公開し、認可サーバー側のメタデータには一覧を載せていないため、先頭の `offline_access` だけを送るとログインできません。保護リソース側が空のときは認可サーバー側を使います。Toggl は保護リソース側に `focus` だけを公開しているため、既存の指定は変わりません。

OAuth のブラウザ起動には `open` クレートを使います。`tauri-plugin-opener` は Linux 向けの実装が `zbus` を引き込み、`cargo audit` の指摘に当たったため置き換えました（#48）。

## 秘密情報の保存

資格情報ストアの項目は `src-tauri/src/secrets.rs` で名前を決めています。秘密の項目を足すときは、次を守ります（#18、#48）。

- 値が空になったら項目を削除します。残すと次の読み込みで古い値が戻ります
- MCP サーバーごとの項目は、サーバーを削除したときに `persist_secrets` で消します。`keyring` には項目を列挙する機能が無いので、あとから探せません
- 移行では先に資格情報ストアへ書き、成功してから元のファイルを書き換えます。保存に失敗したときに平文へ戻す処理は入れません
- テストは `MemorySecretStore` で行います。実際の資格情報ストアは Windows と macOS で確かめます

`keyring` は OS ごとの機能を有効にしないと、プロセス内のモックになります。Linux 向けの `sync-secret-service` には `libdbus-1-dev` が必要です（#18、#21）。

## 送信するメッセージ

通常は、前付けを除いたスキルの本文を `system`、入力と添付を `user` として送ります。入力が空か空白だけで添付も無いときは、スキルの本文だけを1件の `user` メッセージとして送ります。空の `user` や `system` だけの会話を受け付けない API でも動くようにするためです。スキルの本文も空なら送信しません。

この組み立ては、デスクトップ版の `src-tauri/src/shot.rs` の `build_messages` と、ブラウザプレビューの `src/lib/shot-messages.ts` の `buildMessages` にあります。変えるときは両方を揃えます。

## ストリーミング応答

チャット応答は `stream: true` で送ります。Cloudflare 経由の API では応答完了まで100秒で切れて `error code: 524` になるため、データが流れ続けている限り完了まで待つためです。デスクトップ版は `src-tauri/src/shot.rs` の `read_response_message` / `assemble_response_message`、ブラウザプレビューは `src/lib/stream-response.ts` が同じ処理を行います。変えるときは両方を揃えます。

一部の API（muse-glimmer 系など）は `stream: true` を付けても SSE の `data:` を付けず、`choices` も包まないで `{"content":"...","finish_reason":"stop","role":"assistant"}` のような生 JSON を1行で返します。そのため `data:` の有無と `choices` の有無の両方を受け付け、どちらでも `/choices/0/message` の形へ揃えてから既存の処理へ渡します。空の `content` もエラーにせず空の応答として扱います。途中の `{"error": ...}` フレームは無視し、後続の回答があれば採用します。

合計時間の上限は設けません。クライアントは `http_client_no_total_timeout` を使い、代わりに行が来ないまま止まったときのアイドルタイムアウト（`STREAM_IDLE_TIMEOUT`、120秒）で止めます。ストリーミングの応答では `tool_calls` の引数もチャンクごとに分割して届くので、`index` で束ねてからモデルへ戻します。`scripts/mock-openai.mjs` は `stream: true` のとき SSE、`rawStream: true` のとき生 JSON を返します。

思考中の出力（`reasoning_content`、`reasoning`、`thinking`）は、`content` とは別に集めて実行中のカードにだけ表示します。デスクトップ版は `run_shot` から Tauri の `Channel`（`ShotEvent`）で、ブラウザプレビューは `readStreamMessage` のコールバックで届けます。最終応答には含めず、完了後は表示もコピーもせず、エラーのカードにも残しません。エラーフレームは思考中の出力として扱いません。カードの `thinking` は表示用で、コピーは `content` だけを使います。`scripts/mock-openai.mjs` は `reasoning: true` で思考中の出力を流します。

空の入力でも送れるので、送信キーの長押しによるキーリピートは `event.repeat` で無視しています。無視しないと、送信後に空になった入力欄から続けて送られます。「ペーストして送信」は、クリップボードが空で添付も無いときは送りません（#31）。

メイン画面で選んだモデルは、送信リクエストの `model` で渡し、保存済みのスキル設定より優先します。設定の保存は完了を待たずに進み、`run_shot` は保存済みの設定を読み直すので、リクエストで渡さないと選ぶ前のモデルが使われることがあります（#33）。

思考 effort も送信リクエストの `reasoningEffort` で渡します。デスクトップ版は保存済み設定を読み直すので、スキルの指定をリクエストに載せないと、保存前の値が使われることがあります。解決順はリクエスト、スキル、既定です。

## 添付

添付は最大10ファイル、1ファイル10MB、合計100MBまでです。送信時の検査は、フロントが申告した `size` を使わず、実データの長さで判定します。テキストは UTF-8 のバイト数、画像は base64 をデコードしたあとのバイト数です。画像はデコード前に base64 の文字数でも上限を見ますが、文字数だけでは1バイト超過を見逃すことがあるので、デコード後にも確かめます（#17、#46）。

上限を変えるときは、定数に加えて、ファイル選択時の `src/lib/attachments.ts`、エラー文、`src/App.tsx` の案内文、`scripts/verify-ui.mjs` も直します。エラー文と案内文には数値が直接書かれています（#46）。

ドラッグアンドドロップは、デスクトップ版では Tauri の `onDragDropEvent` でパスを受け取り、`tauri-plugin-fs` で読み込みます。macOS の WKWebView では Finder からのファイルのドロップが DOM のイベントに届かないためです。DOM のドロップイベントはブラウザプレビューだけで使い、二重に添付しないようにしています。どちらの経路も `filesToAttachments` を通します。パスから読んだファイルには MIME タイプが付かないので、`src/lib/drag-drop-paths.ts` が拡張子と先頭のバイトから画像の種類を補います（#44）。

## 接続先の URL

Base URL と、HTTP 接続の MCP URL は HTTPS だけを送ります。例外は `localhost`、`127.0.0.1`、`::1` への HTTP です。それ以外の HTTP と、`http` / `https` 以外のスキームは、設定画面、ブラウザプレビュー、Rust の送信直前で拒否します。保存済みの古い HTTP URL も、送信時に拒否します。リダイレクト先にも同じ規則を当てます。

Rust 側で新しく HTTP 通信をするときは、`check_endpoint_url` で URL を確かめ、`http_client` でクライアントを作ります。`reqwest::Client` を直接作ると、リダイレクト先の検査が外れます（#21）。

## CSP

配布ビルドの webview には、`src-tauri/tauri.conf.json` の `app.security.csp` が付きます。スクリプト、スタイル、フォント、画像はアプリ自身のオリジンだけです。画像だけ `data:` を許します。`connect-src` は `'self'` と Tauri の IPC（`ipc:` と `http://ipc.localhost`）だけです。モデル一覧、チャット、MCP、更新の HTTP は Rust 側が出すので、API や GitHub のホストは `connect-src` に書きません。

`tauri dev` では `devCsp` が使われます。Vite の React Refresh 用インラインスクリプト、開発中のインラインスタイル、`localhost:5173` と HMR の WebSocket（ポート 5173 と、`TAURI_DEV_HOST` があるときの 1421）を許します。`TAURI_DEV_HOST` に LAN のホスト名を使うときは、そのオリジンを手元の `devCsp` に足してください。本番の `csp` は広げません。

`npm test` は CSP の内容を確認します。`npm run build` のあと `npm run check:dist` は、配布用フロントがインライン script や外部 URL を持たないことを確認します。配布した Windows / macOS の webview で、IPC の CSP 違反が出ないことは、この Linux チェックの範囲外です。

ブラウザプレビューには CSP が付かないので、プレビューで動いても配布ビルドで動くとは限りません。応答の Markdown にある外部画像は、配布ビルドでは表示されません。Tauri は配布時に CSP へ nonce やハッシュを足すので、本番の `style-src` に `'unsafe-inline'` を足しても効かないことがあります（#15）。

## 配色

画面の地色・文字色・アクセントは OS のシステムカラー（`Canvas`、`CanvasText`、`AccentColor` など）を使います。テーマはライト、ダーク、システムです。

## 画面の動作確認

`node scripts/verify-ui.mjs` は、Vite とモック API を空きポートで起動し、Playwright でスキルの登録、モデル一覧の取得、送信、添付、再試行、空の入力での送信、設定の保存を操作します。各手順のスクリーンショットをライトとダークで保存します。ブラウザプレビューを使うので、MCP、資格情報ストア、自動更新は確かめられません。

Playwright は開発依存として固定しています。手元に無いときは `npm ci` と `npx playwright install chromium` で入れます。CI の `Browser UI verification` ジョブも同じスクリプトを実行します。スクリーンショットは CI の成果物として保存します。

画面の不具合を直したときは、その不具合を検出する手順を `scripts/verify-ui.mjs` に足し、修正前のコードで失敗することを確かめます。原因を解消したあとも残るエラーや、同じエラーの二重表示は、この方法で検出しています（#29）。

入力のたびに値を整形する欄は、1文字ずつ打って確かめます。`fill` や貼り付けでまとめて入れると、途中の空白が消える不具合を見逃します（#22）。

## バージョンとビルド番号

アプリのバージョンは `MAJOR.MINOR.PATCH` で、6ファイルに同じ値を書いています。macOS の `CFBundleVersion` は、`src-tauri/tauri.conf.json` の `bundle.macOS.bundleVersion` に整数の文字列で置く連番で、バージョンとは独立しています。

`npm run bump:version -- <major|minor|patch>` は、6ファイルのバージョンと `bundleVersion` を進め、`docs/releases/v<バージョン>.md` のひな形を作ります。手元の値ではなく `origin/main` の値から数えるので、ほかの PR が先にマージされたときは、`git fetch origin` と取り込みのあとにもう一度実行すれば正しい値になります。番号が変わったときは、リリースノートも新しい番号のファイルへ移し、古い番号のファイルが `main` のものでなければ消します。

CI の `Automated tests` ジョブは、PR ごとに `scripts/check-version-bump.mjs` を実行します。アプリが変わるのにバージョンが同じ、アプリが変わらないのに上がっている、`main` から1つ進んだ値でない、のどれかなら失敗します。アプリが変わるかどうかの判定は `scripts/app-version.mjs` にあります。

- 対象は `src/`（テスト以外）、`src-tauri/`、`public/`、`index.html`、`vite.config.ts`、`tsconfig.json` と、`package.json`、`package-lock.json` のうち配布物に関わる部分です。
- 検査にだけ使う依存（Playwright、TypeScript、`@types/`）は対象にしません。このような依存を足したときは `isCheckOnlyPackage` に加えます。
- Release ワークフローとリリース用スクリプトだけの変更では、上げても上げなくても通ります。リリースし直して利用者に届ける必要があるときだけ上げます。
- `src-tauri/` は中身を見分けないので、Rust のテストやコメントだけの変更でもバージョンを上げる必要があります。

コミット後に手元で確かめるときは、`origin/main` を取り込んでから `node scripts/check-version-bump.mjs` を実行します。

以前は `npm run build` のたびに `bundleVersion` を増やしていました。この方式では、CI や手元の確認のたびに値が進み、`tauri build` が `beforeBuildCommand` より前に設定を読むため、配布物の番号も安定しませんでした。ビルドの中でリポジトリのファイルを書き換えないようにします（#24、#27）。

## 自動検査

検査は `scripts/check.sh` にまとめています。CI と、Claude Code の Stop フック（`.claude/hooks/stop-check.mjs`）が同じスクリプトを呼びます。Stop フックは、`main` から変更があるときだけ動きます。検査が失敗すると結果を Claude に戻して修正を続けさせ、3回戻しても通らなければ、その旨を表示して終了します。

通常の PR と `main` の CI は GitHub-hosted の Linux で動かし、Windows / macOS のジョブは足しません。Windows と macOS での Stop フックの確認は、Actions の `Stop hook` ワークフローを手動実行します。Windows は GitHub-hosted の `windows-latest`、macOS はローカルの self-hosted ランナーを使います。Windows は Git for Windows の bash、macOS は標準の bash を使います。このワークフローでは、`scripts/check.sh` が失敗したときの差し戻しと、検査が通ったときの Stop フックの実行も確認します。

`.claude/settings.json` の deny ルールは、秘密ファイルの読み取りと、検査の仕組み自体の編集を止めます。CI が通った PR のマージはエージェントが行います。リリース用のタグは、`main` の CI が成功したあとに `Tag release` ジョブが付けます。CI が通らない PR のマージは、GitHub 側の `main` の保護で止めます。

`npm test` が実行するのは `src/lib/*.test.ts` だけです。ほかの場所に置いたテストは実行されません。`scripts/` の `.mjs` のテストも `src/lib/` に置いています。テストファイルも `tsc --noEmit` の対象です（#40）。

過去に起きた不具合のうち、再発しうるものは `src/lib/regression-guards.test.ts` で見ています。バージョンの6か所の一致、`npm test` の対象漏れ、CI の必須ジョブ名と `Tag release` の待ち、Windows ジョブの `shell: bash`、Release のキャッシュ禁止、Action の SHA 固定、stdio 引数欄が入力中の文字列を残すこと、画面確認が保存済み Base URL を直接見ること、アドホック署名へ戻していないことです。stdio の引数は、`scripts/verify-ui.mjs` でも1文字ずつ打って確かめます。

エディタが `CARGO_TARGET_DIR` を一時ディレクトリに設定していることがあります。`scripts/check.sh` は自分で外しますが、`cargo` や `npm run tauri build` を直接実行するときは `env -u CARGO_TARGET_DIR` を付け、成果物を `src-tauri/target` に出します。

検査を足したり直したりしたときは、対象をわざと壊した状態で失敗することを確かめ、その変更を戻します（#7、#27、#28）。

## CI とワークフロー

CI では `rust-cache` で、Rust の依存のビルド結果、`cargo-audit` の実行ファイル、Linux ライブラリの `.deb` を残します。`Cargo.lock` や Rust の版が変わると、その分だけ作り直します。`cargo-audit` の版を上げるときは、`ci.yml` のキャッシュの `key` も同じ版に変えます。

`.deb` のキャッシュ先は、`apt-get` のあとに `chown` でランナーのユーザーへ戻しています。キャッシュの保存は `sudo` なしで動くためです（#35）。

`main` の保護は、CI のジョブを表示名で必須にしています。ジョブの `name` を変えると、必須チェックが満たされずマージできなくなります。CI に検査ジョブを足すときは、`Tag release` ジョブの `needs` にも加えます。加え忘れると、その検査の結果を待たずにリリースが始まります（#27、#32）。

同じ PR に続けて push すると、前の CI は止まります。`main` の実行は止めません。止めると、そのコミットのリリースが始まらないためです（#30）。

ワークフローの Action はコミット SHA に固定し、後ろのコメントに版を書いています。コメントは実行に使われないので、実体とずれていても気づけません。以前、v4.6.2 の SHA に `# v6` と書かれ、非推奨の Node.js 20 のままでした。更新するときは、SHA が指すタグと、その `action.yml` の `runs.using` を確かめます（#21、#49）。

Windows のランナーの既定のシェルは PowerShell です。bash の書き方をする `run` ステップには `shell: bash` を付けます。付け忘れると `$RUNNER_TEMP` が展開されず、別のパスを読みに行きます（#41）。

`cargo audit` は `./scripts/check.sh` には入っていません。Rust の依存を足したり更新したりしたときは、`src-tauri/Cargo.lock` と `verification/mcp-tool-names/Cargo.lock` の両方を監査するか、CI の結果を確かめます（#21、#48）。CI の監査は `--deny warnings` を付けて、脆弱性だけでなく yanked パッケージなどの警告も失敗にしています。

## Linux の CI で確かめられないこと

PR の CI は Linux だけなので、`#[cfg(target_os = "macos")]` や `#[cfg(target_os = "windows")]` の中はコンパイルされません。macOS 向けの非推奨 API が後から見つかったことがあります（#23）。OS 固有のコードを変えたときは、その OS でビルドして確かめます。

次のものは、Linux の CI とブラウザプレビューでは実際の動作を確かめられません。PR の説明には、確かめたことと確かめられなかったことを分けて書きます。

- 配布ビルドの webview と CSP
- OS の資格情報ストア
- Tauri のドラッグアンドドロップ
- OAuth のブラウザログイン
- 自動更新とインストーラー
- Release ワークフローと、secret を使う処理

## 並行作業時の PR 前確認

複数のエージェントが平行して作業する場合でも、`main` には直接コミットせず、作業ブランチで PR を開きます。PR を開く前に `git fetch origin --prune` を実行し、最新の `origin/main` を作業ブランチへ取り込んでから検査をやり直します。PR 作成後も、マージ前に同じ確認を行います。

競合を解消したあとは、`git diff origin/main...HEAD` で PR 全体の差分を見直します。解消のときに古い内容を残すと、ほかの PR の変更を打ち消したままマージされます（#46、#47）。

アプリを変える PR でバージョンを上げ忘れると、その変更はリリースされません。以前、上げ忘れた変更を次の PR でまとめて公開したことがあるので、今は CI で止めています（#31、#32）。

## アプリ名と識別子

表示名は QuickShot です。既存の設定、秘密情報、自動更新を引き継ぐため、次の識別子は旧名のまま残します。

- `src-tauri/tauri.conf.json` の `identifier` と資格情報ストアのサービス名 `app.quickshot.desktop`
- ブラウザプレビューの保存キー `quick-shot-settings` と `quick-shot-session-secrets`
- 更新の取得先 `ysato0321/quick-shot` リポジトリ
- `package.json` と `src-tauri/Cargo.toml` のパッケージ名 `quick-shot`

Windows の NSIS インストーラーは、`src-tauri/windows/hooks.nsh` で旧名 `quick-shot` のインストールとショートカットを QuickShot へ移します。このフックは実行ファイル名 `quick-shot.exe` を前提にしています。MSI の `upgradeCode` も旧名から作った値に固定しています。

これらの識別子は `src/lib/app-identity.test.ts` で固定しています。macOS で旧名から自動更新した環境では、アプリのフォルダー名が `quick-shot.app` のまま残ります（#25）。

アプリアイコンの元画像は `src-tauri/icons/app-icon-source.png` です。差し替えるときは、`bundle.icon` に載っていない同じフォルダーの PNG も作り直します。ブラウザプレビューの `public/favicon.svg` は別のファイルです（#20）。

## リリース用のランナー

Release ワークフローでは、インストーラーを次のランナーでビルドします。

- Windows x64: GitHub-hosted の `windows-latest`
- macOS Apple Silicon: ローカルの self-hosted ランナー（`[self-hosted, macOS, ARM64]`）

Node.js 22 と Rust（stable）はワークフローの中で用意します。macOS は `aarch64-apple-darwin` 向けにビルドし、Intel 向けは作りません。

Release ワークフローでは npm と Rust のキャッシュを使いません。リリースはタグを ref にして動くので、保存したキャッシュは次のタグの実行から読めません。`actions/setup-node` は `package.json` の指定によって npm キャッシュを自動で有効にすることがあるので、`package-manager-cache: false` を明示しています（#32、#38）。

タグ検証ジョブと、プルリクエストおよび `main` への push の CI は GitHub-hosted の Ubuntu です。PR の CI は `src-tauri` の形式確認、Clippy、テストと、MCP ツール名の検証スクリプトも回します。

## リリースを公開する条件

Release ワークフローは、先に下書きの Release を1つ作り、両 OS のジョブがそこへファイルを載せます。最後の `Publish release` ジョブが、全ファイルがあること、`latest.json` が両 OS の今のファイルを指していること、署名をアプリの公開鍵で検証できることを確かめてから公開します。どこかで失敗すると下書きのまま残り、利用者には見えません。直したあと、同じタグで Release ワークフローを手動実行してください。公開済みのタグは作り直せないので、公開後の修正は新しいバージョンで出します。

配布するファイルの種類や名前を変えるときは、`scripts/release-draft.mjs` の一覧も変えます。

`GITHUB_TOKEN` でタグを push しても、ほかのワークフローは始まりません。そのため `scripts/tag-release.sh` は、タグを付けたあとに `gh workflow run` で Release ワークフローを起動します。この起動に失敗するとタグだけが残るので、Actions から同じタグを指定して手動実行します（#32）。

Release ワークフローはタグの時点のファイルを使います。ワークフローやリリース用スクリプトを直しても、反映されるのはその後に作るタグからです。PR の段階では実行できないので、判定の処理は `scripts/` に切り出し、偽のコマンドや偽の GitHub API を使って `npm test` で確かめています（#36、#39、#43）。

下書きは先に1つ作り、その ID を両 OS のジョブへ渡します。各ジョブに作らせると、同時に動いたときに下書きが2つできるおそれがあります。下書きはタグ名では取得できないので、一覧から探します。公開時の `make_latest: "legacy"` は、古いバージョンの実行があとから終わっても最新版の表示を奪わないための指定です（#43）。

## 自動更新の鍵

インストール済みのアプリは、自分に埋め込まれた `plugins.updater.pubkey` で更新の署名を検証します。鍵を替えると、それまでのアプリは新しいリリースへ自動更新できず、利用者がインストーラーを入れ直す必要があります。v2.2.0 以前は、公開鍵と署名用の secret が対になっておらず、この状態になりました（#36）。

Tauri CLI は、鍵が対になっていなくても警告を出すだけで署名を続けます。secret や `.sig` ファイルがあるかどうかの確認では見つけられないので、`scripts/check-updater-key.mjs` がビルド前に実際に署名して検証しています。リリースの確認処理を足すときも、値の有無だけでなく、その組み合わせで動くかを確かめるようにします（#36）。

## macOS の署名と公証

Release ワークフローの macOS ビルドは、`tauri-action` から `scripts/build-macos-release.mjs` を呼びます。このスクリプトは公証サービスの認証を確かめ、Developer ID G2 の中間証明書（`scripts/DeveloperIDG2CA.pem`、公開されている証明書）をキーチェーンに入れてから `tauri build` を実行します。ビルド後に `codesign` と `xcrun stapler validate` で署名と公証チケットを確かめ、通らなければ公開しません。

必要な GitHub Actions の secret は次のとおりです。

- `APPLE_CERTIFICATE`: Developer ID Application 証明書を秘密鍵ごと書き出した `.p12` の base64
- `APPLE_CERTIFICATE_PASSWORD`: `.p12` のパスワード
- `APPLE_API_ISSUER`: App Store Connect API の Issuer ID
- `APPLE_API_KEY`: チーム API キーの Key ID
- `APPLE_API_PRIVATE_KEY`: チーム API キーの `.p8` ファイルの中身

証明書は Tauri が一時キーチェーンへ読み込みます。`APPLE_SIGNING_IDENTITY` と `bundle.macOS.signingIdentity` は指定しません。G2 で発行された Developer ID 証明書の有効期間は1年なので、期限前に作り直して `APPLE_CERTIFICATE` と `APPLE_CERTIFICATE_PASSWORD` を更新します。

Apple の secret は macOS のビルドステップにだけ渡しています。`scripts/build-macos-release.mjs` は、Apple ID 方式の環境変数と `TAURI_CLI_VERBOSITY` を外してから Tauri を呼びます。詳細ログには `security` コマンドの引数がパスワードごと出るためです。公証の失敗を繰り返さないよう macOS の `retryAttempts` は `0` にし、macOS ランナーで誤って拒否することがある `spctl` は確認に使っていません（#39）。

### Developer ID 証明書の更新

有効期間中に署名したアプリは、証明書の期限が切れても起動できます。ただし期限が切れた証明書では新しいリリースに署名できません。期限が来る前に、同じ Apple Developer チームで次の手順を行います。証明書の期限は [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources/certificates/list) の一覧で確認できます。

1. Mac の「キーチェーンアクセス」で、「キーチェーンアクセス」→「証明書アシスタント」→「認証局に証明書を要求」から証明書署名要求（CSR）を作り、ディスクに保存します。
2. Account Holder が Certificates, Identifiers & Profiles で **Developer ID Application** を新しく作り、CSR をアップロードします。中間認証局を聞かれたら **G2 Sub-CA** を選びます。
3. ダウンロードした `.cer` を、CSR を作ったのと同じ Mac で開いてキーチェーンに入れます。
4. 「キーチェーンアクセス」の「自分の証明書」で、新しい証明書の項目（下に秘密鍵が付いているもの）を選び、`.p12` 形式で書き出します。古い証明書とは有効期限で見分けます。書き出すのは新しい証明書1つだけにし、書き出し用のパスワードを付けます。`.p12` はリポジトリの作業フォルダの外に保存します。
5. リポジトリの Settings → Secrets and variables → Actions で、次の2つを更新します。
   - `APPLE_CERTIFICATE`: `.p12` を base64 にした文字列。`openssl base64 -A -in <証明書>.p12 | pbcopy` でクリップボードに入れて貼り付けます。
   - `APPLE_CERTIFICATE_PASSWORD`: 手順4で付けたパスワード。

   `gh` を使う場合は、次のように標準入力から渡せます。

   ```sh
   openssl base64 -A -in <証明書>.p12 | gh secret set APPLE_CERTIFICATE --repo ysato0321/quick-shot
   gh secret set APPLE_CERTIFICATE_PASSWORD --repo ysato0321/quick-shot
   ```

   2つ目のコマンドは、表示される入力欄にパスワードを入れます。`APPLE_API_ISSUER`、`APPLE_API_KEY`、`APPLE_API_PRIVATE_KEY` は証明書とは別なので、この更新では変えません。
6. `.p12` とパスワードをパスワードマネージャーなどに保管し、書き出したファイルとクリップボードを消します。

secret を更新してもリリースは始まりません。次にバージョンを上げる PR がマージされたときのリリースで、新しい証明書が使われます。期限までにリリースの予定が無い場合は、期限前にリリースを1回行って確かめます。

次のリリースでは、次を確認します。

- Release ワークフローの `Build macOS Apple Silicon` ジョブが成功していること。
- `Build and upload installers` のログに `Signing with identity "Developer ID Application: ..."`、`Notarizing Finished with status Accepted`、`is signed with Developer ID and notarized.` が出ていること。
- GitHub Release に `latest.json` と `QuickShot_<バージョン>_aarch64.dmg` があること。
- 新しい証明書で署名されていること。新旧の証明書は名前が同じなので、ログの名前だけでは区別できません。DMG から取り出した `QuickShot.app` について、Mac の一時フォルダで次を実行し、表示された期限が新しい証明書と一致することを確かめます。

  ```sh
  codesign -d --extract-certificates=cert /path/to/QuickShot.app
  openssl x509 -inform der -in cert0 -noout -subject -enddate
  ```

失敗したときは、`APPLE_CERTIFICATE` と `APPLE_CERTIFICATE_PASSWORD` の組み合わせと、`.p12` に秘密鍵が入っていることを確かめます。secret を直したら、Actions の Release ワークフローから同じタグを指定して再実行します。

古い証明書は失効させず、期限切れまで残します。失効させると、その証明書で署名した過去のリリースが起動できなくなります。失効させるのは秘密鍵が漏れたときだけです。
