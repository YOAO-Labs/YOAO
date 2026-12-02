#!/usr/bin/env bash
set -euo pipefail

work=$(mktemp -d)
chmod 755 "$work"
config=$(sudo mktemp /etc/apt/apt.conf.d/zz-yoao-ci-XXXXXX)
trap 'sudo rm -f "$config"; sudo rm -rf "$work"' EXIT

sudo tee "$config" >/dev/null <<EOF
Dir::Etc::sourcelist "$work/ubuntu.sources";
Dir::Etc::sourceparts "-";
APT::Update::Error-Mode "any";
Acquire::Retries "1";
Acquire::https::Timeout "15";
EOF

install_deps() {
  if [[ $1 == --playwright ]]; then
    shift
    if [[ $# == 1 && $1 == chrome && -x /opt/google/chrome/chrome ]]; then
      pnpm --filter web exec playwright install-deps chrome &&
        pnpm --filter web exec playwright install ffmpeg
    else
      pnpm --filter web exec playwright install --with-deps "$@"
    fi
  else
    sudo apt-get update &&
      sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"
  fi
}

backup=https://mirrors.mit.edu/ubuntu/
for mirror in https://archive.ubuntu.com/ubuntu/ "$backup"; do
  sed "s|^URIs:.*|URIs: $mirror|" /etc/apt/sources.list.d/ubuntu.sources > "$work/ubuntu.sources"
  if LC_ALL=C install_deps "$@" 2>&1 | tee "$work/install.log"; then
    exit 0
  else
    status=$?
  fi
  if [[ $mirror == "$backup" ]] ||
    ! grep -q '^E: Failed to fetch ' "$work/install.log"; then
    exit "$status"
  fi
  echo "APT could not fetch from $mirror. Refreshing indexes from the backup mirror." >&2
  mkdir "$work/lists"
  echo "Dir::State::lists \"$work/lists\";" | sudo tee -a "$config" >/dev/null
done
