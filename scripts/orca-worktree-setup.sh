#!/usr/bin/env bash
set -euo pipefail

root=$(cd "${ORCA_ROOT_PATH:?Run this script through Orca}" && pwd -P)
cd "${ORCA_WORKTREE_PATH:?Run this script through Orca}"
if [ "$root" = "$(pwd -P)" ]; then
  echo "Setup requires a separate worktree." >&2
  exit 1
fi

yoao_third_party_base_url="${YOAO_THIRD_PARTY_GIT_BASE_URL:-https://github.com/YOAO-Labs}"
yoao_third_party_base_url="${yoao_third_party_base_url%/}"
yoao_third_party_repos=(YOAO-Docs YOAO-Plugins Plugin-SDK)
yoao_third_party_staging=""

cleanup_yoao_third_party_staging() {
  if [ -n "$yoao_third_party_staging" ] && [ -d "$yoao_third_party_staging" ]; then
    rm -rf -- "$yoao_third_party_staging"
  fi
  yoao_third_party_staging=""
}
trap cleanup_yoao_third_party_staging EXIT
trap 'cleanup_yoao_third_party_staging; exit 130' INT
trap 'cleanup_yoao_third_party_staging; exit 143' TERM

is_valid_git_checkout() {
  local top
  [ -d "$1" ] &&
    [ -e "$1/.git" ] &&
    [ ! -L "$1/.git" ] &&
    top=$(
      env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE \
        git -C "$1" rev-parse --show-toplevel 2>/dev/null
    ) &&
    [ "$(cd "$top" && pwd -P)" = "$(cd "$1" && pwd -P)" ] &&
    env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE \
      git -C "$1" rev-parse --verify HEAD >/dev/null 2>&1
}

sync_yoao_third_party_repo() {
  local repo="$1"
  local dest="third-party/$repo"
  local url="$yoao_third_party_base_url/$repo.git"
  if [ -e "$dest" ]; then
    return 0
  fi
  mkdir -p third-party
  yoao_third_party_staging=$(mktemp -d "third-party/.${repo}.tmp.XXXXXX")
  if ! env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE GIT_TERMINAL_PROMPT=0 \
    git clone --depth 1 --single-branch "$url" "$yoao_third_party_staging/checkout"; then
    cleanup_yoao_third_party_staging
    echo "Failed to clone $url into $dest." >&2
    exit 1
  fi
  mv "$yoao_third_party_staging/checkout" "$dest"
  rmdir "$yoao_third_party_staging"
  yoao_third_party_staging=""
  echo "Cloned $dest"
}

link_from_root() {
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then
    ln -s "$root/$1" "$1"
    echo "Linked $1"
  fi
}

if [ ! -e "$root/.env" ] && [ ! -L "$root/.env" ]; then
  (umask 077; printf '# Shared local configuration for Orca worktrees.\n' > "$root/.env")
fi
link_from_root .env
if [ -f "$root/.env.local" ]; then
  link_from_root .env.local
fi

share_dependencies=true
for path in pnpm-lock.yaml pnpm-workspace.yaml package.json apps/web/package.json; do
  if ! cmp -s "$root/$path" "$path"; then
    share_dependencies=false
  fi
done
if ! cmp -s "$root/pnpm-lock.yaml" "$root/node_modules/.pnpm/lock.yaml"; then
  share_dependencies=false
fi
for path in node_modules apps/web/node_modules; do
  if [ ! -d "$root/$path" ]; then
    share_dependencies=false
  fi
done
if [ "$share_dependencies" = true ]; then
  for path in node_modules apps/web/node_modules; do
    link_from_root "$path"
  done
else
  for path in node_modules apps/web/node_modules; do
    if [ -L "$path" ]; then
      echo "Dependencies differ: detach $path before installing worktree dependencies." >&2
      exit 1
    fi
  done
fi

local_only_paths=(
  apps/api/.venv
  packages/python-sdk/.venv
  apps/web/src/api/generated
  third-party
)
for repo in "${yoao_third_party_repos[@]}"; do
  local_only_paths+=("third-party/$repo")
done
for path in "${local_only_paths[@]}"; do
  if [ -L "$path" ]; then
    echo "$path must be local to this worktree; detach its symlink before setup." >&2
    exit 1
  fi
done
if [ -e third-party ] && [ ! -d third-party ]; then
  echo "third-party must be a directory." >&2
  exit 1
fi
for repo in "${yoao_third_party_repos[@]}"; do
  dest="third-party/$repo"
  if [ -e "$dest" ] && ! is_valid_git_checkout "$dest"; then
    echo "$dest exists and is not a valid git checkout." >&2
    exit 1
  fi
done

if [ "$share_dependencies" != true ]; then
  pnpm install --frozen-lockfile
fi

bash scripts/ensure-api-vendor.sh
uv run --no-project --python '>=3.11' -- python scripts/ci/fetch-python-artifacts.py \
  --cache-from "$root/.artifacts/python/plugin-sdk"
UV_PROJECT_ENVIRONMENT="$PWD/apps/api/.venv" uv sync --project apps/api --locked --extra test
UV_PROJECT_ENVIRONMENT="$PWD/packages/python-sdk/.venv" uv sync --project packages/python-sdk --locked --extra test --extra plugins --extra protocol --group plugin-tests
pnpm codegen

for repo in "${yoao_third_party_repos[@]}"; do
  sync_yoao_third_party_repo "$repo"
done
