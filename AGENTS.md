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
6. `main` 向けのプルリクエストを開く。プルリクエストの説明は日本語で書く
7. マージは人間が行う。エージェントはマージしない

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

Claude Code では、作業を終えるときに Stop フックが `./scripts/check.sh` を実行する。失敗したら原因を直す。`scripts/check.sh`、`.claude/hooks/`、`.claude/settings.json` の編集は deny ルールで止めてあるので、変更が必要なら人間に頼む。

画面に関わる変更をしたら、`node scripts/verify-ui.mjs` で実際に操作して確かめる。手順は `.claude/skills/verify/SKILL.md` にある。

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

バージョンを上げる指示があったら、3か所を揃えてからビルドし、作業ブランチにコミットして PR を開く。バージョンアップのみの変更でも同様に3か所を揃える。指示がない限りバージョンは上げない。

## CFBundleVersion（ビルド番号）

`CFBundleVersion` は Apple の慣習通り整数の連番で管理する（`CFBundleShortVersionString` に対応する semver の `version` とは独立）。初版は `1`。

- `src-tauri/tauri.conf.json` の `bundle.macOS.bundleVersion` に文字列で置く（例: `"1"`）。
- `+1` はリリースの準備のときだけ行う。`npm run bump:bundle` を1回実行し、バージョン変更と同じ PR でコミットする。
- `npm run build` は `bundleVersion` を変えない。通常の PR では `bundleVersion` を変更しない。

## リリース

指示がない限りリリースしない。リリースするときは次に従う。

- `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` のバージョンを揃える。揃え方は「バージョン管理」を参照する。あわせて `npm run bump:bundle` を1回実行し、`bundleVersion` を上げる。これらの変更は作業ブランチにコミットし、PR を開く。マージは人間が行う。
- マージ後、`v0.1.0` のように `v` とバージョンを付けたタグを push する。タグは3か所のバージョンと一致させる。タグの push は人間が行う。
- GitHub Actions の Release ワークフローが、self-hosted ランナーで Windows x64 と macOS Apple Silicon のインストーラーをビルドし、同じ名前の GitHub Release に載せる。macOS Intel 向けのビルドはしない。ランナーのラベルは Windows が `self-hosted`, `Windows`, `X64`、macOS が `self-hosted`, `macOS`, `ARM64`。
- タグの検証と updater 署名の事前確認は、GitHub-hosted の Linux（`ubuntu-latest`）で行う。プルリクエストと `main` への push の CI も GitHub-hosted の Linux のままにする。self-hosted ランナーはタグ push と Release の手動実行だけが使う。
- タグを push したあとにやり直す場合は、Actions の Release ワークフローから同じタグを指定して手動実行する。手動実行も同じ self-hosted ランナーでビルドする。
- インストール済みアプリは、同じ GitHub Release の `latest.json` と署名付き成果物を使って自動更新する。
- Release ワークフローは GitHub Actions の secret `TAURI_SIGNING_PRIVATE_KEY` と `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` を使う。どちらかが無いと、不足している secret 名を出して失敗する。秘密鍵とパスワードはリポジトリに入れない。
