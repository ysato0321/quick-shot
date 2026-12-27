# プロジェクト指示書

## 概要

quick-shot: Tauri 2 + React 19 / TypeScript の Windows / macOS 向けデスクトップアプリ。SKILL.md を貼り付けて登録し、選んだスキルへワンショットで送る OpenAI 互換 API クライアント。MCP ツール呼び出しは内部で自動処理する。

- フロントエンド: `src/`
- Rust 側: `src-tauri/`
- 利用者と開発参加者向け: `README.md`
- 開発メモ: `docs/devnote.md`

配布物のビルドはこのリポジトリの CI では行わない。ビルド番号の更新と、フロントエンドの型チェックと Vite ビルドまでが `npm run build` の範囲。

## 毎回の指示の流れ

1. `main` にはコミットしない。最新の `main` から作業ブランチを切る
2. 変更を実装する
3. 構文チェック・テスト・ビルドを実行する（下記）
4. warning が出たらエラーと同じように直して、もう一度チェックする
5. 全部正常に通ったら作業ブランチにコミットし、そのブランチを push する
6. `main` 向けのプルリクエストを開く。プルリクエストの説明は日本語で書く
7. マージは人間が行う。エージェントはマージしない

## 指示に無い判断

指示に書いてなかったデザインや方針の判断が出てきたら随時メモしておく。最後にその一覧と、ほかに検討した選択肢も一緒に出すようにしてください。判断メモと、作業の最後に出す判断と選択肢の一覧は日本語で書く。

## チェック・テスト・ビルド

Node.js 20.19 以降（20.x）または 22.12 以降が必要。CI は Node.js 22 を使う。

```sh
npm ci              # 依存を lockfile どおり入れる（手元では npm install でも可）
npm test            # src/lib/*.test.ts の Node テスト
npm run build       # bundleVersion +1 + tsc --noEmit + vite build
```

GitHub Actions の `.github/workflows/ci.yml` が、プルリクエストと `main` への push で `npm ci`、`npm test`、`npm run build`、`npm run check:dist`、`src-tauri` の `cargo fmt --check` / `cargo clippy` / `cargo test`、`./scripts/verify-mcp-tool-dispatch.sh`、`cargo audit` を実行する。エージェントはローカルでも同じ順で回し、CI が赤のまま PR を放置しない。

Rust を触ったときは、環境に Rust と Tauri のシステム依存がある場合に限り、次も実行する。

```sh
cargo fmt --check --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets
cargo test --manifest-path src-tauri/Cargo.toml
```

エディタ側が `CARGO_TARGET_DIR` を一時ディレクトリに設定している場合がある。`cargo` や `npm run tauri build` をエージェント内で実行するときは `env -u CARGO_TARGET_DIR` を付け、成果物が `src-tauri/target` に出るようにする。

`npm run tauri build` はデスクトップ配布物を作る。CI の必須チェックではない。Linux の開発環境では WebKitGTK などが無いことがあり、その場合はフロントエンドの `npm run build` と `npm test` を必須とする。

## バージョン管理

セマンティックバージョニング（`MAJOR.MINOR.PATCH`）で管理する。現在の値はリポジトリのマニフェストを正とする。

- `MAJOR` を上げる: 互換性を破る変更（保存形式の破壊的変更など）
- `MINOR` を上げる: 既存機能を壊さない追加・改善
- `PATCH` を上げる: バグ修正など小さな変更

バージョン番号は次の3か所を必ず揃える（`tauri.conf.json` が配布物の表示バージョン）:

- `package.json` の `version`
- `src-tauri/Cargo.toml` の `version`
- `src-tauri/tauri.conf.json` の `version`

バージョンを上げる指示があったら、3か所を揃えてからビルドし、作業ブランチにコミットして PR を開く。バージョンアップのみの変更でも同様に3か所を揃える。指示がない限りバージョンは上げない。

## CFBundleVersion（ビルド番号）

`CFBundleVersion` は Apple の慣習通り整数の連番で管理する（`CFBundleShortVersionString` に対応する semver の `version` とは独立）。初版は `1`。

- `src-tauri/tauri.conf.json` の `bundle.macOS.bundleVersion` に文字列で置く（例: `"1"`）。
- `npm run build` の先頭で `scripts/bump-bundle-version.mjs` が自動で +1 する。手で数える必要はない。
- `bundleVersion` を書き換えたら、そのままコミットする（次回の `npm run build` で +1 され、常に直前のビルドより 1 増える）。

## リリース

指示がない限りリリースしない。リリースするときは次に従う。

- `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` のバージョンを揃える。揃え方は「バージョン管理」を参照する。バージョン変更は作業ブランチにコミットし、PR を開く。マージは人間が行う。
- マージ後、`v0.1.0` のように `v` とバージョンを付けたタグを push する。タグは3か所のバージョンと一致させる。
- GitHub Actions の Release ワークフローが、self-hosted ランナーで Windows x64 と macOS Apple Silicon のインストーラーをビルドし、同じ名前の GitHub Release に載せる。macOS Intel 向けのビルドはしない。ランナーのラベルは Windows が `self-hosted`, `Windows`, `X64`、macOS が `self-hosted`, `macOS`, `ARM64`。
- タグの検証と updater 署名の事前確認は、GitHub-hosted の Linux（`ubuntu-latest`）で行う。プルリクエストと `main` への push の CI も GitHub-hosted の Linux のままにする。self-hosted ランナーはタグ push と Release の手動実行だけが使う。
- タグを push したあとにやり直す場合は、Actions の Release ワークフローから同じタグを指定して手動実行する。手動実行も同じ self-hosted ランナーでビルドする。
- インストール済みアプリは、同じ GitHub Release の `latest.json` と署名付き成果物を使って自動更新する。
- Release ワークフローは GitHub Actions の secret `TAURI_SIGNING_PRIVATE_KEY` と `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` を使う。どちらかが無いと、不足している secret 名を出して失敗する。秘密鍵とパスワードはリポジトリに入れない。
