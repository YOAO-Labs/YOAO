#!/usr/bin/env bash
set -euo pipefail

suite=$1
work=${RUNNER_TEMP:?}
python -c 'import sys; assert ".".join(map(str, sys.version_info[:2])) == sys.argv[1], sys.version' "$2"
uv venv --seed --python "$(command -v python)" "$work/env"
export PATH="$work/env/bin:$PATH"

public_wheels() {
  python -m pip download --no-deps --require-hashes --only-binary=:all: -r "$1" --dest "$work/public"
}

case "$suite" in
  distributions)
    python YOAO/scripts/ci/test-sdk-distributions.py "${SDK_REPORTS:?}"
    ;;
  protocol-*|public-python)
    if [[ $suite == public-python ]]; then
      public_wheels YOAO-Plugins/scripts/first-party-requirements.lock
    else
      public_wheels Plugin-SDK/scripts/protocol-requirements.lock
      uv build --no-sources --wheel --out-dir "$work/provider" Plugin-SDK/packages/python
    fi
    cd Plugin-SDK
    if [[ $suite == public-python ]]; then
      plugin=("$work"/public/yoao_plugin_sdk-*.whl)
    else
      plugin=("$work"/provider/yoao_plugin_sdk-*.whl)
    fi
    bash scripts/test-sdk-candidates.sh python "$work"/public/yoao_sdk-*.whl "${plugin[@]}"
    ;;
  public-javascript)
    cp Plugin-SDK/packages/js/test/sdk.test.mjs "$work/"
    cd "$work"
    npm install --prefix . --ignore-scripts --no-fund --no-audit --save-exact "@yoao/plugin-sdk@$3"
    echo dependencies >> "$SDK_PHASE_LOG"
    npm ls --all
    echo startup >> "$SDK_PHASE_LOG"
    node --input-type=module -e 'import "@yoao/plugin-sdk"'
    echo contract >> "$SDK_PHASE_LOG"
    node --test sdk.test.mjs
    ;;
  attribute-qc)
    cd YOAO-Plugins
    public_wheels scripts/first-party-requirements.lock
    python -m pip install "$work"/public/*.whl ./examples/attribute-qc-inspector 'pytest>=8'
    echo dependencies >> "$SDK_PHASE_LOG"
    python -m pip check
    echo startup >> "$SDK_PHASE_LOG"
    python -I -c 'import secrets; print(secrets.token_hex(32))' > "$work/plugin.token"
    YOAO_PLUGIN_TOKEN_FILE="$work/plugin.token" python -I -c 'import main; assert main.app'
    echo contract >> "$SDK_PHASE_LOG"
    python -m pytest -q examples/attribute-qc-inspector/tests
    ;;
  *)
    cd YOAO-Plugins
    bash scripts/test-sdk-candidates.sh "$suite" --released
    ;;
esac
