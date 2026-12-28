---
name: yoao-sdk-contracts
description: Change or verify the YOAO Python SDK, CLI, TUI, portable Python contracts, API coverage, offline operation catalog, or SDK packaging. Use for REST changes that affect SDK classification.
---

# Python SDK contracts

Work in `packages/python-sdk/` using its local test environment. The `yoao-sdk` distribution ships the client and five importable contracts under `src/` (`yoao_task_contract`, `yoao_lifecycle_contract`, `yoao_inference_contract`, `yoao_protocol_v2`, `yoao_training_contract` with the `training_contract` compatibility alias). For wire changes, check the corresponding `tests/contracts/` suite and the API, inference or training process using it. The external `yoao-plugin-sdk` wheel is a separate pinned test dependency.

## REST and discovery

1. Start with the actual route, serializer and `apps/api/openapi.snapshot.json` at repository root. Trace `src/yoao/client.py`, the domain module and typed models. Keep HTTP methods and paths statically recognizable by `tests/test_openapi_contract.py`. Distinguish root paths, the transport's API prefix, and presigned downloads.
2. Classify every added operation in `api-coverage.toml` and remove deleted ones. The test compares all tags and requires `covered` to match real SDK call sites exactly. Use `uncovered` with reason `not-implemented` for a missing public method. Only the specified internal training POSTs qualify for `excluded` with reason `executor-only`. Check the test's allowed releases before using `planned`.
3. When the snapshot, coverage, SDK methods, stream metadata or CLI changes, regenerate the packaged `src/yoao/_operation_catalog.generated.json` with `.venv/bin/python scripts/generate_operation_catalog.py`. Run `.venv/bin/python -m pytest tests/test_openapi_contract.py` for coverage, catalog drift and stream bindings, plus affected behavior tests. Root `pnpm codegen` updates Web artifacts separately.

## Consumer behavior

- Check parent/child authorization, error mapping and job receipts. For cursor lists, forward the opaque `next_cursor` with the same filters and order, honor `has_more` and reset cursor history on scope changes. Preserve unpaginated arrays where specified.
- Keep CLI preview, confirmation and automation behavior distinct. Rejection must send no mutation. Preserve JSON output, exit codes and optional dependency errors.
- For job and training refreshes in `src/yoao/tui/app.py`, preserve `RefreshSlot`'s single running request and one coalesced rerun. An old worker finishing or a stale response must not clear the new request or repaint a different selection. Exercise `tests/test_tui_states.py`.

## Packaging and versions

Keep `__version__` and `__platform_target_version__` as independent static literals in `src/yoao/_version.py`. Setuptools reads the former dynamically. The coverage manifest's `snapshot` tracks the latter. Change them only for a requested SDK release or compatibility update.

For packaging changes, use the repository-root distribution check in [DEV.md](../../../DEV.md).

```sh
reports_root="$(mktemp -d)"
python3.11 scripts/ci/test-sdk-distributions.py "$reports_root/sdk-reports"
```

It expects a new report path, checks a core-only sdist install and exercises the wheel with extras and the pinned plugin runtime. Keep the result summary and clean the temporary directory after review.
