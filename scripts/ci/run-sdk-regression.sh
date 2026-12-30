#!/usr/bin/env bash
set -euo pipefail

suite=$1
work=${RUNNER_TEMP:?}
ci=$(cd "$(dirname "$0")" && pwd)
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

if [[ $suite == distributions ]]; then
  exec python "$ci/test-sdk-distributions.py" "$work/reports" --official "$work/public" YOAO
fi
uv venv --seed --python "$(command -v python)" "$work/env"
export PATH="$work/env/bin:$PATH"
case "$suite" in
  protocol-*)
    cd Plugin-SDK
    bash scripts/test-sdk-candidates.sh python "$work"/public/yoao_sdk-*.whl "$work"/public/yoao_plugin_sdk-*.whl
    ;;
  locks)
    for project in YOAO/packages/python-sdk YOAO/apps/{api,inference,training-executor}; do
      uv lock --project "$project" --check
    done
    python -m pip install "$work"/public/*.whl 'PyYAML>=6,<7' packaging
    python -m pip check
    cd YOAO-Plugins
    python scripts/validate-catalog.py --check
    ;;
  documentation)
    exec bash "$ci/run-sdk-suite.sh" documentation "$work" "$2"
    ;;
esac
