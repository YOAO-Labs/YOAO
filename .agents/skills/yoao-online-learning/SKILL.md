---
name: yoao-online-learning
description: Change or diagnose YOAO training dataset freezes, trainer plugin qualification, executor slots and leases, augmentation previews, evaluation, model return or active learning.
---

# Online learning contracts

Follow [training architecture](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/training-datasets) and the current capabilities in `apps/api/app/services/training_adapters.py`. Training, augmentation preview, evaluation, active selection and model return each have their own requirements. API paths below are relative to `apps/api/app/`.

## Freeze inputs and outputs

- `TrainingDatasetVersion` owns an immutable selection and materialized bytes. Keep dataset construction on the export worker. Preserve prepare, relock and finalize boundaries. External reads leave the caller's transaction intact. Recheck authority, annotations, originals and selection before publication.
- Workers consume the frozen snapshot. Preserve historical unknowns and manifest digests. Keep content- or scene-connected samples in one train/validation partition, including ancestor mappings. Retain distinct member relations even when content matches.
- Resolve dataset, run, preview, evaluation and active-learning artifacts from the owning version or Run/Attempt and saved storage target. See [yoao-dataset-storage](../yoao-dataset-storage/SKILL.md) for physical I/O and ambiguous publication.

## From registered trainer to assignment

1. Check `packages/python-sdk/src/training_contract/trainer_plugin.py` for the trainer wire contract. `api/v1/admin_trainer_plugins.py` and `services/trainer_plugins.py` separate registration, qualification and enablement. Match the passing report and its digest to plugin ID, version, mode, capabilities and container artifact or local entrypoint digest. Marketplace start enables a qualified trainer at the expected revision. It does not create a run.
2. Trace `services/training_runs.py` from `frozen_inputs` to `claim`. Freeze the enabled plugin, capability digest, base model identity, input contract and parameters. Check executor protocol, execution mode, CPU/GPU slot, physical GPU UUID where applicable, storage and current authority. An incompatible executor skips the run. A disabled, missing or changed plugin cancels a queued attempt at claim.
3. Retry or resume creates a new `TrainingAttempt`. Preserve the Run configuration, prior metrics and immutable checkpoints. Weights-only initialization must leave optimizer, EMA and epoch state fresh.

## Execution and recovery

- `apps/training-executor/training_executor/` supervises training independently of Celery. Follow `worker.py`, `assignment_state.py` and `plugin_runner.py`. For `local_process` check the allowed entrypoint, inherited lock and process group. For containers reconcile journal, labels, name and container ID. The cooperative resource lock cannot exclude unrelated GPU processes.
- A lost heartbeat or terminal UI state cannot establish native exit. Preserve the assignment journal and resource lease when exit is uncertain or publication is blocked. Reconcile the exact attempt before release. For CPU previews, use the separate selection, lease and recovery paths in `services/training_previews.py` and the executor's `preview_worker.py`.
- For plugin success, `verify_trainer_receipt_artifact` checks `result.json` (`TrainReceiptV1`) against uploaded artifact names, roles, sizes and hashes, including weights, checkpoint and metrics. Check actual loader membership against the frozen partition.

## Model return and active learning

Use `services/trained_models.py` to check declared serving compatibility, class order, exact weights and runtime. Keep training, serving and evaluation identities distinct. Candidate registration, installation, fixed-sample trial and project publication are separate transitions. Keep queued work on its frozen deployment and class mapping. See [yoao-prediction-pipeline](../yoao-prediction-pipeline/SKILL.md) for downstream writes.

Preserve training, validation and evaluation exclusions in `services/active_learning_pool.py`. At `services/active_learning.py`'s `decide`, recheck the selected groups, source identities, permissions, locks and budget. Acceptance creates ordinary annotation work. It does not label the samples.

## Verification

Choose the affected cases in `apps/api/tests/` (`test_training_runs.py`, `test_training_execution_lease_fence.py`, `test_trained_models.py`, `test_active_learning_asset_fence.py`), `apps/training-executor/tests/` or `packages/python-sdk/tests/contracts/training_contract/`. Refresh the actual consumer via [yoao-runtime](../yoao-runtime/SKILL.md). For native [segmentation](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/validate-segmentation-online-learning) or [GPU acceptance](https://yoao-labs.github.io/YOAO-Docs/ops/runbooks/gpu-arbitration-acceptance), report only the task, weights, device and runtime actually exercised.
