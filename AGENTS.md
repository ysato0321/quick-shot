# プロジェクト指示書

## 概要

QuickShot: Tauri 2 + React 19 / TypeScript の Windows / macOS 向けデスクトップアプリ。SKILL.md を貼り付けて登録し、選んだスキルへワンショットで送る OpenAI 互換 API クライアント。MCP ツール呼び出しは内部で自動処理する。

- フロントエンド: `src/`
- Rust 側: `src-tauri/`
- 利用者と開発参加者向け: `README.md`
- 開発メモ: `docs/devnote.md`

配布物のビルドはこのリポジトリの CI では行わない。フロントエンドの型チェックと Vite ビルドまでが `npm run build` の範囲。

## 毎回の指示の流れ

1. `main` にはコミットしない。最新の `main` から作業ブランチを切る
2. 変更を実装する
3. `./scripts/check.sh` で構文チェック・テスト・ビルドを実行する（下記）
4. warning が出たらエラーと同じように直して、もう一度チェックする
5. 全部正常に通ったら作業ブランチにコミットし、そのブランチを push する
6. **プルリクエストを開く前に、`git fetch origin --prune` で最新の `origin/main` を取得する。**
   - 取得した `origin/main` が作業ブランチの分岐元より進んでいたら、作業ブランチへ `origin/main` を取り込み、競合を解消する。
   - 取り込み後は `./scripts/check.sh` をもう一度実行し、検査が通ることを確認してから、既存の PR があれば更新する。
   - 最新の `origin/main` を取り込まずに PR を開かない。複数のエージェントが平行して動く場合でも、PR 作成時とマージ前の両方でこの確認を行う。
7. `main` 向けのプルリクエストを開く。プルリクエストの説明は日本語で書く
8. アプリが変わる PR では、「バージョン管理」に従ってバージョンを上げ、`npm run bump:bundle` を1回実行して、同じ PR に含める
9. PR の最新コミットで CI の全ジョブが成功し、競合と未対応のレビュー指摘が無ければ、エージェントがマージしてよい。実行中や失敗のままマージしない
10. アプリが変わる PR をマージしたら、「リリース」に従ってリリースする

## 不具合が起きたとき

不具合を直したら、原因を調べて記録し、シフトレフトを行う。同じ種類の不具合は、利用者が気づくより前の検査で見つかるようにする。

1. 指摘される前に、どの工程なら検出できたかを書く
2. 型チェック、静的解析、自動テストなどから、できるだけ早い工程の検査を選ぶ。再発しうるもので、検査の内容が具体的なときに足す
3. 修正前の状態ではその検査が失敗し、修正後は成功することを確かめる
4. 自動検査で守れる注意は、この指示書へ禁止を足すだけで済ませない。検査の実行方法は残す
5. 自動検査にできないものは、理由を残す

`scripts/check.sh` は編集できない。検査は `npm test` が実行する `src/lib/*.test.ts`、画面の `scripts/verify-ui.mjs`、または既存の CI が呼ぶ場所に置く。

## 指示に無い判断

指示に書いてなかったデザインや方針の判断が出てきたら随時メモしておく。最後にその一覧と、ほかに検討した選択肢も一緒に出すようにしてください。判断メモと、作業の最後に出す判断と選択肢の一覧は日本語で書く。

## チェック・テスト・ビルド

Node.js 20.19 以降（20.x）または 22.12 以降が必要。CI は Node.js 22 を使う。

```sh
./scripts/check.sh            # フロントエンド + main から変更した範囲の Rust
./scripts/check.sh all        # すべて
```

個別に実行するときは `./scripts/check.sh frontend`（`npm test`、`npm run build`、`npm run check:dist`）か `./scripts/check.sh rust`（`cargo fmt --check`、`cargo clippy -- -D warnings`、`cargo test`、MCP ツール名の検証）を使う。検査を足すときは `scripts/check.sh` に足す。

GitHub Actions の `.github/workflows/ci.yml` は、プルリクエストと `main` への push で同じスクリプトと `cargo audit` を実行する。CI が赤のまま PR を放置しない。

Claude Code では、作業を終えるときに Stop フックが `./scripts/check.sh` を実行する。失敗したら原因を直す。`scripts/check.sh`、`.claude/hooks/`、`.claude/settings.json` の編集は deny ルールで止めてあるので、変更が必要なら人間に頼む。Windows と macOS での動作は、Actions の `Stop hook` ワークフローを手動実行して確認する。通常の PR と `main` の CI は Linux のままにし、Windows / macOS のジョブを追加しない。

画面に関わる変更をしたら、`node scripts/verify-ui.mjs` で実際に操作して確かめる。手順は `.claude/skills/verify/SKILL.md` にある。PR と `main` への push の CI でも同じ画面操作を実行し、スクリーンショットを成果物として保存する。

エディタ側が `CARGO_TARGET_DIR` を一時ディレクトリに設定している場合がある。`cargo` や `npm run tauri build` をエージェント内で実行するときは `env -u CARGO_TARGET_DIR` を付け、成果物が `src-tauri/target` に出るようにする。

`npm run tauri build` はデスクトップ配布物を作る。CI の必須チェックではない。Linux の開発環境では WebKitGTK などが無いことがあり、その場合 `./scripts/check.sh` は `src-tauri` の検査を省略して SKIP と表示する。Rust を変更していたら CI の結果を確認する。

## バージョン管理

セマンティックバージョニング（`MAJOR.MINOR.PATCH`）で管理する。現在の値はリポジトリのマニフェストを正とする。

- `MAJOR` を上げる: 互換性を破る変更（保存形式の破壊的変更など）
- `MINOR` を上げる: 既存機能を壊さない追加・改善
- `PATCH` を上げる: バグ修正など小さな変更

バージョン番号は次の3か所を必ず揃える（`tauri.conf.json` が配布物の表示バージョン）:

- `package.json` の `version`
- `src-tauri/Cargo.toml` の `version`
- `src-tauri/tauri.conf.json` の `version`

バージョンは、アプリが変わる PR ごとに1回上げる。アプリが変わるとは、配布物の中身が変わることを指す（`src/` のテスト以外、`src-tauri/`、`public/`、`index.html`、配布物に入る依存、ビルド設定など）。文書、テスト、CI、開発用スクリプトだけの PR では、バージョンも `bundleVersion` も上げず、リリースもしない。

`MAJOR` / `MINOR` / `PATCH` のどれを上げるかは、上の規則に従ってエージェントが決める。3か所に加えて、`package-lock.json`、`src-tauri/Cargo.lock`、`src-tauri/src/mcp.rs` の `clientInfo` のバージョンも揃える。

バージョンを上げる PR より先にほかの PR がマージされたら、最新の `main` を取り込み、バージョンと `bundleVersion` が `main` より1つ進んだ値になるように直してから、CI をもう一度通す。

破壊的変更や、前のバージョンと互換性が無い変更は、PR の説明とリリースノートに必ず書く。

## CFBundleVersion（ビルド番号）

`CFBundleVersion` は Apple の慣習通り整数の連番で管理する（`CFBundleShortVersionString` に対応する semver の `version` とは独立）。初版は `1`。

- `src-tauri/tauri.conf.json` の `bundle.macOS.bundleVersion` に文字列で置く（例: `"1"`）。
- `+1` は、アプリが変わる PR ごとに1回だけ行う。`npm run bump:bundle` を実行し、バージョン変更と同じ PR でコミットする。
- `npm run build` は `bundleVersion` を変えない。

## リリース

アプリが変わる PR を `main` にマージするごとに、エージェントがリリースする。アプリが変わらないマージではリリースしない。次に従う。

- マージする PR で、バージョンと `bundleVersion` が上がっていることを確かめる。
- マージ後、`main` の CI の全ジョブが成功すると、CI の `Tag release` ジョブが、まだ無いバージョンのタグ（`v0.1.0` の形）をそのコミットに付け、Release ワークフローを始める。人間もエージェントもタグを push しない。付いたタグは動かさない。
- バージョンを上げた PR は、マージすると公開まで進む。公開してよい状態になるまでマージしない。
- Release ワークフローが成功し、GitHub Release に `latest.json` と両 OS のインストーラーが載ったことを確かめて報告する。失敗したら原因を調べて報告する。
- リリースノートは `docs/releases/v<バージョン>.md` に日本語で書き、バージョンを上げる PR に含める。Release ワークフローがこのファイルを GitHub Release の本文と `latest.json` に載せる。ファイルが無いと `npm test` とタグの検証が失敗する。
- 破壊的変更や、前のバージョンと互換性が無い変更があるときは、リリースノートの先頭に「破壊的変更」の見出しを置き、何が使えなくなるかと、利用者が行う対処を必ず書く。
- GitHub Actions の Release ワークフローが、Windows x64 と macOS Apple Silicon のインストーラーをビルドし、同じ名前の GitHub Release に載せる。macOS Intel 向けのビルドはしない。ランナーのラベルは Windows が `windows-latest`、macOS が `[self-hosted, macOS, ARM64]` のローカルの self-hosted ランナーを使う。
- タグの検証と updater 署名の事前確認は、GitHub-hosted の Linux（`ubuntu-latest`）で行う。プルリクエストと `main` への push の CI も GitHub-hosted の Linux のままにする。self-hosted ランナーは Release と Stop hook 確認の macOS ジョブだけに使う。
- GitHub Release は下書きで作り、両 OS のビルドが成功し、全ファイル、`latest.json`、updater 署名の検証（`scripts/release-draft.mjs`）が通ったあとに公開する。どれかが失敗したら公開しない。下書きを手で公開しない。
- 公開前に失敗したリリースをやり直す場合は、Actions の Release ワークフローから同じタグを指定して手動実行する。残っている下書きを使い回す。手動実行も同じランナーでビルドする。公開済みのタグは作り直せないので、修正は新しいバージョンで出す。
- インストール済みアプリは、同じ GitHub Release の `latest.json` と署名付き成果物を使って自動更新する。
- Release ワークフローは GitHub Actions の secret `TAURI_SIGNING_PRIVATE_KEY` と `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` を使う。どちらかが無いと、不足している secret 名を出して失敗する。`TAURI_SIGNING_PRIVATE_KEY` が `src-tauri/tauri.conf.json` の `plugins.updater.pubkey` と対になっていないときも、ビルドの前に失敗する。秘密鍵とパスワードはリポジトリに入れない。
- macOS 版は Developer ID Application 証明書で署名し、Apple の公証を受ける。GitHub Actions の secret `APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_API_ISSUER`、`APPLE_API_KEY`、`APPLE_API_PRIVATE_KEY` を使い、どれかが無いとビルドの前に失敗する。`scripts/build-macos-release.mjs` が署名と公証チケットを公開前に確かめる。アドホック署名へは戻さない。証明書と API キーはリポジトリに入れない。
