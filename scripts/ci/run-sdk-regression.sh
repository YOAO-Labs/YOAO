#!/usr/bin/env bash
set -euo pipefail

suite=$1
work=${RUNNER_TEMP:?}
root=$PWD
ci=$(cd "$(dirname "$0")" && pwd)
phase() {
  if [[ -n ${SDK_PHASE_LOG:-} ]]; then echo "$1" >> "$SDK_PHASE_LOG"; fi
}
case "$suite" in
  javascript)
    exec bash "$ci/run-sdk-released.sh" public-javascript "$2" "$3"
    ;;
  distributions|protocol-*|locks|documentation)
    python -c 'import sys; assert ".".join(map(str, sys.version_info[:2])) == sys.argv[1], sys.version' "$2"
    ;;
  *)
    exec bash "$ci/run-sdk-released.sh" "$suite" "$2"
    ;;
esac

resolve_unique_wheel() {
  local dir=$1
  local pattern=$2
  local label=$3
  local matches=()
  while IFS= read -r -d '' entry; do
    matches+=("$entry")
  done < <(find "$dir" -maxdepth 1 -type f -name "$pattern" -print0)
  if (( ${#matches[@]} == 0 )); then
    echo "Missing ${label} matching ${pattern} in ${dir}" >&2
    return 1
  fi
  if (( ${#matches[@]} > 1 )); then
    echo "Ambiguous ${label} (${#matches[@]} files matching ${pattern} in ${dir})" >&2
    return 1
  fi
  printf '%s\n' "${matches[0]}"
}

if [[ $suite == distributions ]]; then
  exec python "$ci/test-sdk-distributions.py" "$work/reports" --official "$work/public" YOAO
fi
uv venv --seed --python "$(command -v python)" "$work/env"
export PATH="$work/env/bin:$PATH"
case "$suite" in
  protocol-*)
    sdk_wheel=$(resolve_unique_wheel "$work/public" 'yoao_sdk-*.whl' 'yoao-sdk wheel')
    plugin_wheel=$(resolve_unique_wheel "$work/public" 'yoao_plugin_sdk-*.whl' 'yoao-plugin-sdk wheel')
    python -m pip install "${sdk_wheel}[cli]" "${plugin_wheel}[inference,mask,qualification,dev]"
    phase dependencies
    python -m pip check
    phase startup
    cd "$work"
    yoao --version
    yoao-plugin --help
    python -I - <<'PY'
import numpy as np
from yoao.contracts.inference.plugin import parse_inference_manifest
from yoao_plugin_sdk.inference import Detection, create_detection_app
from yoao_plugin_sdk.inference.mask_utils import mask_to_polygon
from yoao_plugin_sdk.inference.runtime import versions_payload
from yoao_plugin_sdk.inference.runtime.plugin_service import install_plugin_boundary

assert callable(parse_inference_manifest) and callable(create_detection_app) and Detection is not None
assert callable(install_plugin_boundary)
assert versions_payload("m", "b") == {"versions": ["m"], "backend_version": "b"}
assert mask_to_polygon(np.zeros((8, 8), dtype=np.uint8)) == []
PY
    phase contract
    YOAO_PLUGIN_SDK_JS_DIR="$root/YOAO/packages/plugin-sdk-js" \
      python -I -m pytest --import-mode=importlib "$root/YOAO/packages/plugin-sdk-python/tests" -q
    ;;
  locks)
    for project in YOAO/packages/python-sdk YOAO/apps/{api,inference,training-executor}; do
      uv lock --project "$project" --check
    done
    sdk_wheel=$(resolve_unique_wheel "$work/public" 'yoao_sdk-*.whl' 'yoao-sdk wheel')
    plugin_wheel=$(resolve_unique_wheel "$work/public" 'yoao_plugin_sdk-*.whl' 'yoao-plugin-sdk wheel')
    python -m pip install "$sdk_wheel" "$plugin_wheel" 'PyYAML>=6,<7' packaging
    python -m pip check
    cd YOAO-Plugins
    python scripts/validate-catalog.py --check
    ;;
  documentation)
    exec bash "$ci/run-sdk-suite.sh" documentation "$work" "$2"
    ;;
esac
