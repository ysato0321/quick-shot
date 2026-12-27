#!/usr/bin/env bash
# main の CI が成功したあとに、CI の Tag release ジョブから呼ぶ。手元では実行しない。
# package.json のバージョンのタグがまだ無ければ、このコミットに付けて Release ワークフローを始める。
set -euo pipefail

version="$(node -p 'require("./package.json").version')"
tag="v${version}"

# ls-remote は、見つからないと 2 を返す。通信の失敗と区別する
status=0
git ls-remote --exit-code --tags origin "refs/tags/${tag}" >/dev/null || status=$?
case "$status" in
  0)
    echo "${tag} はリリース済みです。バージョンが上がっていないので、リリースしません"
    exit 0
    ;;
  2) ;;
  *)
    echo "::error::${tag} の有無を確認できません（git ls-remote の終了コード ${status}）"
    exit 1
    ;;
esac

git push origin "${GITHUB_SHA}:refs/tags/${tag}"
# GITHUB_TOKEN で push したタグでは Release が始まらないので、手動実行と同じ方法で始める
if ! gh workflow run release.yml --repo "$GITHUB_REPOSITORY" --ref "$tag" -f tag="$tag"; then
  echo "::error::${tag} は push しましたが、Release を始められません。Actions の Release から ${tag} を指定して手動実行してください"
  exit 1
fi
echo "${tag} のリリースを始めました"
