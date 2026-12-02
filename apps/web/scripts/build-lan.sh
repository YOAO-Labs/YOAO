#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
site_root="$(pwd)/../../.vite/lan-web"
mkdir -p "$site_root"
exec 9>"$site_root/build.lock"
flock 9
release="$(mktemp -d "$site_root/release.XXXXXXXX")"
release_name="${release##*/}"
discard_unpublished() {
  if [[ "$(readlink "$site_root/current" || true)" != "$release_name" ]]; then
    rm -rf -- "$release"
  fi
}
trap discard_unpublished EXIT
pnpm run build --outDir "$release/bundle"
cp -al "$release/bundle" "$release/site"

previous="$(readlink "$site_root/current" || true)"
if [[ -n "$previous" ]]; then
  [[ "$previous" =~ ^release\.[[:alnum:]]+$ ]]
  cp -aln "$site_root/$previous/bundle/assets/." "$release/site/assets/"
fi

ln -s "$release_name" "$release/current"
mv -Tf "$release/current" "$site_root/current"
trap - EXIT
if [[ -n "$previous" ]]; then
  rm -rf -- "$site_root/$previous"
fi
