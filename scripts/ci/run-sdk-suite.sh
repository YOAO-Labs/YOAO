#!/usr/bin/env bash
set -euo pipefail

suite=$1
bundle=$2
python -c 'import sys; assert ".".join(map(str, sys.version_info[:2])) == sys.argv[1], sys.version' "$3"
: "${RUNNER_TEMP:?Provide a disposable directory for this suite}"
case "$suite" in
  distributions)
    python YOAO/scripts/ci/test-sdk-distributions.py "$RUNNER_TEMP/sdk-reports" --candidates "$bundle"
    ;;
  locks)
    python -m pip install packaging
    python "$(dirname "$0")/sdk_stage.py" --workspace . --wheels "$bundle" --preview
    ;;
  protocol-*)
    cd Plugin-SDK
    bash scripts/test-sdk-candidates.sh python "$bundle"/yoao_sdk-*.whl "$bundle"/yoao_plugin_sdk-*.whl
    ;;
  javascript)
    cd Plugin-SDK
    bash scripts/test-sdk-candidates.sh javascript "$bundle"/*.tgz
    ;;
  documentation)
    export YOAO_REPO_PATH="$PWD/YOAO" YOAO_PLUGINS_REPO_PATH="$PWD/YOAO-Plugins"
    export YOAO_PLUGIN_SDK_REPO_PATH="$PWD/Plugin-SDK" DOCS_BASE=/YOAO-Docs/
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
