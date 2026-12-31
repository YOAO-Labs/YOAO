#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  bootstrap-remote-deployer.sh \
    --deployment-name <node-id> \
    --api-url <http://controller-ip:8000> \
    --endpoint-host <this-node-ip> \
    --token-file <path-to-0600-api-key> \
    --allowed-image-hosts <host1,host2> \
    [--allowed-ports <18100-18120>] \
    [--docker-network <yoao-plugins>] \
    [--gpu-verify-keyring-file <path-to-keyring.json>] \
    [--runner-script <path-to-plugin-deployer-runner.py>] \
    [--sdk-wheel-or-dir <path-or-package>] \
    [--install-dir <~/.local/share/yoao-deployer>]
EOF
}

DEPLOYMENT_NAME=""
API_URL=""
ENDPOINT_HOST=""
TOKEN_FILE=""
ALLOWED_IMAGE_HOSTS=""
ALLOWED_PORTS="18100-18120"
DOCKER_NETWORK="yoao-plugins"
GPU_KEYRING_FILE=""
RUNNER_SCRIPT=""
SDK_SPEC=""
INSTALL_DIR="${HOME}/.local/share/yoao-deployer"
STATE_ROOT="${YOAO_DATA_DIR:-${XDG_DATA_HOME:-${HOME}/.local/share}/yoao}/plugins/state"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --deployment-name) DEPLOYMENT_NAME="$2"; shift 2 ;;
    --api-url) API_URL="$2"; shift 2 ;;
    --endpoint-host) ENDPOINT_HOST="$2"; shift 2 ;;
    --token-file) TOKEN_FILE="$2"; shift 2 ;;
    --allowed-image-hosts) ALLOWED_IMAGE_HOSTS="$2"; shift 2 ;;
    --allowed-ports) ALLOWED_PORTS="$2"; shift 2 ;;
    --docker-network) DOCKER_NETWORK="$2"; shift 2 ;;
    --gpu-verify-keyring-file) GPU_KEYRING_FILE="$2"; shift 2 ;;
    --runner-script) RUNNER_SCRIPT="$2"; shift 2 ;;
    --sdk-wheel-or-dir) SDK_SPEC="$2"; shift 2 ;;
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

if [[ -z "${DEPLOYMENT_NAME}" || -z "${API_URL}" || -z "${ENDPOINT_HOST}" || -z "${TOKEN_FILE}" || -z "${ALLOWED_IMAGE_HOSTS}" ]]; then
  echo "Missing required arguments." >&2
  usage
  exit 2
fi

if [[ ! "${DEPLOYMENT_NAME}" =~ ^[a-z0-9][a-z0-9_-]{0,63}$ ||
      ! "${ENDPOINT_HOST}" =~ ^[][A-Za-z0-9_.:-]+$ ||
      ! "${DOCKER_NETWORK}" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ||
      "${DOCKER_NETWORK}" == host ]]; then
  echo "Invalid deployment name, endpoint host or Docker network." >&2
  exit 2
fi

if [[ -L "${TOKEN_FILE}" || ! -f "${TOKEN_FILE}" ]]; then
  echo "Token file must be a regular, non-symlink file: ${TOKEN_FILE}" >&2
  exit 1
fi
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -z "${SDK_SPEC}" ]]; then
  SDK_SRC="${SCRIPT_DIR}/../../packages/python-sdk"
  if [[ ! -f "${SDK_SRC}/pyproject.toml" ]]; then
    echo "Standalone bootstrap requires --sdk-wheel-or-dir with a compatible yoao-sdk wheel from the same platform source as the runner." >&2
    exit 1
  fi
  SDK_SPEC="${SDK_SRC}"
fi

TOKEN_FILE="$(realpath -- "${TOKEN_FILE}")"
chmod 0600 "${TOKEN_FILE}"

if [[ -z "${RUNNER_SCRIPT}" ]]; then
  if [[ -f "${SCRIPT_DIR}/plugin-deployer-runner.py" ]]; then
    RUNNER_SCRIPT="${SCRIPT_DIR}/plugin-deployer-runner.py"
  elif [[ -f "${INSTALL_DIR}/plugin-deployer-runner.py" ]]; then
    RUNNER_SCRIPT="${INSTALL_DIR}/plugin-deployer-runner.py"
  else
    echo "Cannot locate plugin-deployer-runner.py; pass --runner-script <path>" >&2
    exit 1
  fi
fi

RUNNER_DIR="$(dirname "${RUNNER_SCRIPT}")"
MANIFEST="app/assembly/runtime_manifest.py"
if [[ -f "${RUNNER_DIR}/${MANIFEST}" ]]; then
  MANIFEST_SRC="${RUNNER_DIR}/${MANIFEST}"
else
  MANIFEST_SRC="${SCRIPT_DIR}/../../apps/api/${MANIFEST}"
fi

mkdir -p "${INSTALL_DIR}"
INSTALL_DIR="$(realpath "${INSTALL_DIR}")"

UV_BIN="$(command -v uv || true)"
if [[ -z "${UV_BIN}" && -x "${HOME}/.local/bin/uv" ]]; then
  UV_BIN="${HOME}/.local/bin/uv"
fi
if [[ -z "${UV_BIN}" ]]; then
  echo "[bootstrap] Installing standalone uv to ${HOME}/.local/bin..."
  curl -LsSf https://astral.sh/uv/install.sh | sh
  UV_BIN="${HOME}/.local/bin/uv"
fi

VENV_DIR="${INSTALL_DIR}/venv"
if [[ ! -x "${VENV_DIR}/bin/python" ]]; then
  PY_BIN="$(command -v python3.12 || command -v python3.11 || true)"
  if [[ -n "${PY_BIN}" ]]; then
    "${UV_BIN}" venv --python "${PY_BIN}" "${VENV_DIR}"
  else
    "${UV_BIN}" venv --python 3.11 "${VENV_DIR}"
  fi
fi

"${VENV_DIR}/bin/python" -I "${RUNNER_DIR}/plugin_image_recipes.py" \
  "${UV_BIN}" pip install --python "${VENV_DIR}/bin/python" --reinstall-package yoao-sdk \
  "${SDK_SPEC}" 'yoao-sdk[protocol]' 'paramiko>=3.5.1' packaging
if ! "${VENV_DIR}/bin/python" -I -c 'from yoao.contracts.inference import os_primitives; from yoao.contracts.inference.plugin import parse_inference_manifest; from yoao.contracts.inference.paths import YoaoPaths'; then
  echo "Installed yoao-sdk does not provide the runner's inference contracts. Pass a matching SDK wheel with --sdk-wheel-or-dir." >&2
  exit 1
fi

mkdir -p "${STATE_ROOT}" "${HOME}/.config/systemd/user"
chmod 0700 "${STATE_ROOT}"
STATE_ROOT="$(realpath "${STATE_ROOT}")"
if [[ ! "${MANIFEST_SRC}" -ef "${INSTALL_DIR}/${MANIFEST}" ]]; then
  install -Dm 0644 "${MANIFEST_SRC}" "${INSTALL_DIR}/${MANIFEST}"
fi
if [[ "$(realpath "${RUNNER_SCRIPT}")" != "$(realpath "${INSTALL_DIR}/plugin-deployer-runner.py" 2>/dev/null || true)" ]]; then
  cp "${RUNNER_SCRIPT}" "${INSTALL_DIR}/plugin-deployer-runner.py"
fi
chmod 0755 "${INSTALL_DIR}/plugin-deployer-runner.py"
for helper in yoao_runtime_config.py yoao_credentials.py yoao_host.py plugin_image_recipes.py plugin_ssh_deployer.py plugin_source_inspection.py plugin_data_channel.py training_data_channel.py plugin_bundle_exporter.py; do
  src="${RUNNER_DIR}/${helper}"
  if [[ ! "${src}" -ef "${INSTALL_DIR}/${helper}" ]]; then
    install -m 0644 "${src}" "${INSTALL_DIR}/${helper}"
  fi
done

if ! docker network inspect "${DOCKER_NETWORK}" >/dev/null 2>&1; then
  echo "[bootstrap] Creating Docker network ${DOCKER_NETWORK}..."
  docker network create "${DOCKER_NETWORK}" >/dev/null
fi

GPU_SLOTS_FILE="${INSTALL_DIR}/gpu-slots.json"
if command -v nvidia-smi >/dev/null 2>&1; then
  "${VENV_DIR}/bin/python" - "${DEPLOYMENT_NAME}" "${GPU_SLOTS_FILE}" <<'PYEOF'
import json, subprocess, sys
node, out_path = sys.argv[1], sys.argv[2]
proc = subprocess.run(
    ["nvidia-smi", "--query-gpu=uuid,name,memory.total", "--format=csv,noheader,nounits"],
    capture_output=True, text=True, check=False, timeout=10,
)
slots = []
if proc.returncode == 0:
    for idx, line in enumerate(proc.stdout.splitlines()):
        parts = [p.strip() for p in line.split(",")]
        if len(parts) >= 3 and parts[0].startswith("GPU-"):
            slots.append({
                "gpu_resource_id": f"{node}/{parts[0]}",
                "physical_gpu_uuid": parts[0],
                "name": parts[1],
                "memory_mb": int(float(parts[2])),
            })
with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(slots, fh, indent=2, ensure_ascii=False)
print(f"[bootstrap] Discovered {len(slots)} NVIDIA GPU slot(s) -> {out_path}")
PYEOF
else
  echo "[]" > "${GPU_SLOTS_FILE}"
fi

"${VENV_DIR}/bin/python" - "${ALLOWED_IMAGE_HOSTS}" <<'PYEOF'
import ipaddress, json, subprocess, sys
hosts = [h.strip().lower() for h in sys.argv[1].split(",") if h.strip()]
private_hosts = []
for h in hosts:
    bare = h.split(":", 1)[0] if h.count(":") == 1 else h
    try:
        ip = ipaddress.ip_address(bare)
        if ip.is_private or ip.is_loopback:
            private_hosts.append(h)
    except ValueError:
        if bare in {"localhost"} or bare.endswith(".local"):
            private_hosts.append(h)
if private_hosts:
    proc = subprocess.run(
        ["docker", "info", "--format", "{{json .RegistryConfig}}"],
        capture_output=True, text=True, check=False, timeout=8,
    )
    cfg = json.loads(proc.stdout) if proc.returncode == 0 and proc.stdout.strip() else {}
    configured = set(str(x).lower() for x in (cfg.get("InsecureRegistryCIDRs") or []))
    for k, v in (cfg.get("IndexConfigs") or {}).items():
        if isinstance(v, dict) and v.get("Secure") is False:
            configured.add(str(k).lower())
    missing = [h for h in private_hosts if h not in configured]
    if missing:
        print(
            f"[bootstrap][WARN] Docker insecure-registries does not include {missing}. "
            f"Add them to /etc/docker/daemon.json and run: sudo systemctl restart docker"
        )
PYEOF

runner=(
  "${VENV_DIR}/bin/python" "${INSTALL_DIR}/plugin-deployer-runner.py"
  --transport=http
  "--deployment-name=${DEPLOYMENT_NAME}"
  "--api-url=${API_URL}"
  "--token-file=${TOKEN_FILE}"
  "--endpoint-host=${ENDPOINT_HOST}"
  "--allowed-image-hosts=${ALLOWED_IMAGE_HOSTS}"
  "--docker-network=${DOCKER_NETWORK}"
  "--allowed-ports=${ALLOWED_PORTS}"
  "--state-root=${STATE_ROOT}"
  "--gpu-slots-file=${GPU_SLOTS_FILE}"
)
if [[ -n "${GPU_KEYRING_FILE}" && -f "${GPU_KEYRING_FILE}" ]]; then
  runner+=("--gpu-verify-keyring-file=$(realpath "${GPU_KEYRING_FILE}")")
fi

exec_start=""
for arg in "${runner[@]}"; do
  if [[ "${arg}" =~ [[:cntrl:]] ]]; then
    echo "Runner arguments cannot contain control characters." >&2
    exit 2
  fi
  arg="${arg//\\/\\\\}"
  arg="${arg//\"/\\\"}"
  arg="${arg//%/%%}"
  arg="${arg//\$/\$\$}"
  exec_start+=" \"${arg}\""
done

SERVICE_FILE="${HOME}/.config/systemd/user/yoao-plugin-deployer.service"
cat > "${SERVICE_FILE}" <<EOF
[Unit]
Description=YOAO Remote Plugin Container Deployer (${DEPLOYMENT_NAME})
After=network-online.target docker.service

[Service]
Type=simple
Environment=NO_PROXY=127.0.0.1,localhost,${ENDPOINT_HOST}
ExecStart=${exec_start}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now yoao-plugin-deployer.service
loginctl enable-linger "${USER}" >/dev/null 2>&1 || true
systemctl --user --no-pager status yoao-plugin-deployer.service | head -n 20
echo "[bootstrap] 请打开 YOAO「插件市场 → 部署器」，等待 ${DEPLOYMENT_NAME} 上报 HTTP 心跳，再点击「运行自检」。"
