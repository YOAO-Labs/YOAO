#!/usr/bin/env bash
set -euo pipefail

suite=$1
bundle=$2
python -c 'import sys; assert ".".join(map(str, sys.version_info[:2])) == sys.argv[1], sys.version' "$3"
: "${RUNNER_TEMP:?Provide a disposable directory for this suite}"
root=$PWD
resolve_unique_file() {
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

case "$suite" in
  distributions)
    python YOAO/scripts/ci/test-sdk-distributions.py "$RUNNER_TEMP/sdk-reports" --candidates "$bundle"
    ;;
  locks)
    python -m pip install packaging
    python "$(dirname "$0")/sdk_stage.py" --workspace . --wheels "$bundle" --preview
    ;;
  protocol-*)
    work=$(mktemp -d "$RUNNER_TEMP/sdk-protocol.XXXXXXXX")
    trap 'rm -rf "$work"' EXIT
    mkdir -p "$work/js-pkg"
    js_tarball=$(resolve_unique_file "$bundle" 'yoao-plugin-sdk-*.tgz' 'npm tarball')
    sdk_wheel=$(resolve_unique_file "$bundle" 'yoao_sdk-*.whl' 'yoao-sdk wheel')
    plugin_wheel=$(resolve_unique_file "$bundle" 'yoao_plugin_sdk-*.whl' 'yoao-plugin-sdk wheel')
    tar -xzf "$js_tarball" -C "$work/js-pkg"
    python -m pip install "$sdk_wheel" "${plugin_wheel}[inference,mask,qualification,dev]"
    python -m pip check
    cd "$work"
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
    YOAO_PLUGIN_SDK_JS_DIR="$work/js-pkg/package" python -I -m pytest --import-mode=importlib "$root/YOAO/packages/plugin-sdk-python/tests" -q
    ;;
  javascript)
    work=$(mktemp -d "$RUNNER_TEMP/sdk-js.XXXXXXXX")
    trap 'rm -rf "$work"' EXIT
    js_tarball=$(resolve_unique_file "$bundle" 'yoao-plugin-sdk-*.tgz' 'npm tarball')
    printf '%s\n' '{"name":"yoao-sdk-candidate-js","private":true}' > "$work/package.json"
    npm install --ignore-scripts --no-audit --no-fund --offline --prefix "$work" "$js_tarball"
    cp "$root/YOAO/packages/plugin-sdk-js/test/sdk.test.mjs" "$work/"
    cd "$work"
    node --input-type=module -e '
      import { fileURLToPath } from "node:url";
      import * as sdk from "@yoao/plugin-sdk";
      import * as contracts from "@yoao/plugin-sdk/contracts";
      import * as sandbox from "@yoao/plugin-sdk/sandbox";
      for (const id of ["@yoao/plugin-sdk", "@yoao/plugin-sdk/contracts", "@yoao/plugin-sdk/sandbox"]) {
        const resolved = fileURLToPath(import.meta.resolve(id));
        if (!resolved.includes("node_modules/@yoao/plugin-sdk")) throw new Error(resolved);
      }
      if (typeof sdk.validateManifest !== "function") throw new Error("missing validateManifest");
      if (typeof contracts.validateManifest !== "function") throw new Error("missing contracts.validateManifest");
      if (typeof sandbox.createSandboxPanel !== "function") throw new Error("missing createSandboxPanel");
    '
    node --test sdk.test.mjs
    ;;
  documentation)
    export YOAO_REPO_PATH="$PWD/YOAO" YOAO_PLUGINS_REPO_PATH="$PWD/YOAO-Plugins" DOCS_BASE=/YOAO-Docs/
    cd YOAO-Docs
    pnpm --ignore-workspace install --frozen-lockfile
    python -m pip install 'pydantic>=2.5'
    bash scripts/validate-sources.sh
    ;;
  *)
    cd YOAO-Plugins
    bash scripts/test-sdk-candidates.sh "$suite" "$bundle"
    ;;
esac
