#!/usr/bin/env bash
set -euo pipefail

suite=$1
work=${RUNNER_TEMP:?}
root=$PWD
python -c 'import sys; assert ".".join(map(str, sys.version_info[:2])) == sys.argv[1], sys.version' "$2"
uv venv --seed --python "$(command -v python)" "$work/env"
export PATH="$work/env/bin:$PATH"

phase() {
  if [[ -n ${SDK_PHASE_LOG:-} ]]; then echo "$1" >> "$SDK_PHASE_LOG"; fi
}

public_wheels() {
  python -m pip download --no-deps --require-hashes --only-binary=:all: -r "$1" --dest "$work/public"
}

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

case "$suite" in
  public-python)
    public_wheels YOAO-Plugins/scripts/first-party-requirements.lock
    sdk_wheel=$(resolve_unique_wheel "$work/public" 'yoao_sdk-*.whl' 'yoao-sdk wheel')
    plugin_wheel=$(resolve_unique_wheel "$work/public" 'yoao_plugin_sdk-*.whl' 'yoao-plugin-sdk wheel')
    python -m pip install "${sdk_wheel}[cli]" "${plugin_wheel}[inference,mask,qualification,dev]"
    phase dependencies
    python -m pip check
    phase startup
    cd "$work"
    yoao --version
    yoao-plugin --help
    python -I - "$work/env" <<'PY'
import pathlib
import sys
import numpy as np
import yoao
import yoao_plugin_sdk
from yoao.contracts.inference.plugin import parse_inference_manifest
from yoao_plugin_sdk.inference import Detection, create_detection_app
from yoao_plugin_sdk.inference.mask_utils import mask_to_polygon
from yoao_plugin_sdk.inference.runtime import versions_payload
from yoao_plugin_sdk.inference.runtime.plugin_service import install_plugin_boundary

env_root = pathlib.Path(sys.argv[1]).resolve()
assert pathlib.Path(yoao.__file__).resolve().is_relative_to(env_root)
assert pathlib.Path(yoao_plugin_sdk.__file__).resolve().is_relative_to(env_root)
assert callable(parse_inference_manifest) and callable(create_detection_app) and Detection is not None
assert callable(install_plugin_boundary)
assert versions_payload("m", "b") == {"versions": ["m"], "backend_version": "b"}
assert mask_to_polygon(np.zeros((8, 8), dtype=np.uint8)) == []
PY
    phase contract
    same_version=$(python -I - "$root" <<'PY'
import ast
import pathlib
import sys
import yoao
import yoao_plugin_sdk

root = pathlib.Path(sys.argv[1])

def read_ver(rel: str) -> str:
    tree = ast.parse((root / rel).read_text(encoding="utf-8"))
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id == "__version__" for t in node.targets
        ):
            return node.value.value
    raise SystemExit(f"Missing __version__ in {rel}")

matched = (
    yoao.__version__ == read_ver("YOAO/packages/python-sdk/src/yoao/_version.py")
    and yoao_plugin_sdk.__version__
    == read_ver("YOAO/packages/plugin-sdk-python/src/yoao_plugin_sdk/_version.py")
)
print("true" if matched else "false")
PY
)
    if [[ "$same_version" == "true" ]]; then
      YOAO_PLUGIN_SDK_JS_DIR="$root/YOAO/packages/plugin-sdk-js" \
        python -I -m pytest --import-mode=importlib "$root/YOAO/packages/plugin-sdk-python/tests" -q
    else
      python -I - "$work" <<'PY'
import json
import pathlib
import subprocess
import sys

work = pathlib.Path(sys.argv[1])
manifest = work / "public-smoke-manifest.json"
manifest.write_text(
    json.dumps(
        {
            "manifest_schema": "yoao-extension-manifest/v1",
            "extension_point": "theme",
            "plugin_id": "yoao.theme.public-smoke",
            "version": "1.0.0",
            "display_name": "Public Smoke",
            "publisher": "YOAO",
            "license": "MIT",
            "protocol_version": "yoao-theme/v1",
            "capabilities": ["dark"],
            "extension": {"theme_id": "public-smoke", "tokens_file": "tokens.json"},
        }
    ),
    encoding="utf-8",
)
subprocess.run(["yoao-plugin", "validate", str(manifest)], check=True)
PY
    fi
    ;;
  public-javascript)
    cd "$work"
    npm install --prefix . --ignore-scripts --no-fund --no-audit --save-exact "@yoao/plugin-sdk@$3"
    phase dependencies
    npm ls --all
    phase startup
    node --input-type=module -e '
      import * as sdk from "@yoao/plugin-sdk";
      import * as sandbox from "@yoao/plugin-sdk/sandbox";
      if (typeof sdk.validateManifest !== "function") throw new Error("missing validateManifest");
      if (typeof sandbox.createSandboxPanel !== "function") throw new Error("missing createSandboxPanel");
    '
    phase contract
    source_ver=$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version)' "$root/YOAO/packages/plugin-sdk-js/package.json")
    if [[ "$source_ver" == "$3" ]]; then
      node --input-type=module -e '
        import * as contracts from "@yoao/plugin-sdk/contracts";
        if (typeof contracts.validateManifest !== "function") throw new Error("missing contracts.validateManifest");
      '
      cp "$root/YOAO/packages/plugin-sdk-js/test/sdk.test.mjs" "$work/"
      node --test sdk.test.mjs
    else
      node --input-type=module -e '
        import assert from "node:assert/strict";
        import { validateManifest } from "@yoao/plugin-sdk";
        const ok = validateManifest({
          manifest_schema: "yoao-extension-manifest/v1",
          extension_point: "theme",
          plugin_id: "yoao.theme.public-smoke",
          version: "1.0.0",
          display_name: "Public Smoke",
          publisher: "YOAO",
          license: "MIT",
          protocol_version: "yoao-theme/v1",
          capabilities: ["dark"],
          extension: { theme_id: "public-smoke", tokens_file: "tokens.json" },
        });
        assert.equal(ok.plugin_id, "yoao.theme.public-smoke");
        assert.throws(() => validateManifest({}));
      '
    fi
    ;;
  attribute-qc)
    cd YOAO-Plugins
    public_wheels scripts/first-party-requirements.lock
    sdk_wheel=$(resolve_unique_wheel "$work/public" 'yoao_sdk-*.whl' 'yoao-sdk wheel')
    plugin_wheel=$(resolve_unique_wheel "$work/public" 'yoao_plugin_sdk-*.whl' 'yoao-plugin-sdk wheel')
    python -m pip install "$sdk_wheel" "$plugin_wheel" ./examples/attribute-qc-inspector 'pytest>=8'
    phase dependencies
    python -m pip check
    phase startup
    python -I -c 'import secrets; print(secrets.token_hex(32))' > "$work/plugin.token"
    YOAO_PLUGIN_TOKEN_FILE="$work/plugin.token" python -I -c 'import main; assert main.app'
    phase contract
    python -m pytest -q examples/attribute-qc-inspector/tests
    ;;
  *)
    cd YOAO-Plugins
    bash scripts/test-sdk-candidates.sh "$suite" --released
    ;;
esac
