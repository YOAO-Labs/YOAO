#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
site_root="$(pwd)/../../.vite/lan-web"
mkdir -p "$site_root"
lock_dir="$site_root/build.lock.d"
while ! mkdir "$lock_dir" 2>/dev/null; do
  if [[ -r "$lock_dir/pid" ]] && ! kill -0 "$(<"$lock_dir/pid")" 2>/dev/null; then
    rm -rf -- "$lock_dir"
    continue
  fi
  sleep 0.2
done
printf '%s\n' "$$" > "$lock_dir/pid"
release="$(mktemp -d "$site_root/release.XXXXXXXX")"
release_name="${release##*/}"
cleanup() {
  if [[ "$(readlink "$site_root/current" || true)" != "$release_name" ]]; then
    rm -rf -- "$release"
  fi
  rm -rf -- "$lock_dir"
}
trap cleanup EXIT
pnpm run build --outDir "$release/bundle"
cp -al "$release/bundle" "$release/site"

previous="$(readlink "$site_root/current" || true)"
if [[ -n "$previous" ]]; then
  [[ "$previous" =~ ^release\.[[:alnum:]]+$ ]]
  cp -aln "$site_root/$previous/bundle/assets/." "$release/site/assets/"
fi

ln -s "$release_name" "$release/current"
mv_bin="$(type -P mv || true)"
if [[ -n "$mv_bin" ]] && "$mv_bin" --version >/dev/null 2>&1; then
  "$mv_bin" -Tf "$release/current" "$site_root/current"
else
  "${mv_bin:-mv}" -hf "$release/current" "$site_root/current"
fi
if [[ -n "$previous" ]]; then
  rm -rf -- "$site_root/$previous"
fi
