---
name: yoao-backend-boundaries
description: Change or verify backend module ownership, built-in manifests, transaction boundaries, independent services, plugin catalog and deployment, inference installation or GPU lifecycle.
---

# Backend owner boundaries

## Locate the owner

- Follow [ADR-0211](../../../docs/adr/archive/0211-core-cross-language-modules-and-monolith-simplification.md) for the architectural decision and current source for paths. Identity, Workspace, Labeling, Notifications, Jobs, Audit and Assets Catalog live in `apps/api/app/`. Trace the route through `application/`, `services/` and `modules/`. Use the caller's SQLAlchemy session for ordinary business logic. Preserve any restricted capabilities still in use.
- Retained process boundaries live in `apps/media-probe`, `apps/media`, `apps/mask-store`, `apps/storage-gateway`, `apps/inference`, `apps/training-executor` and `apps/storage-agent`. Check the package contract and actual launch command. A worker can have separate grants and a dedicated process even when its source lives inside the API.
- For wiring changes start in `apps/api/app/assembly/modules/`. `assembly/registry.py` validates built-in manifests on import. `assembly/builders.py` derives router mounts, Celery includes, Beat schedules, migration inventories and Compose overlays. Check the mount surface (`root` or `api_v1`), prefix, conditions and queue routing before adding an entry. Verify the resulting route or consumer as well as the manifest.

For the plugin marketplace, container runners, direct inference or GPU arbitration, read [installation and lifecycle](references/inference-lifecycle.md). For trainers and model return see [yoao-online-learning](../yoao-online-learning/SKILL.md). For execution payloads and final labeling writes see [yoao-prediction-pipeline](../yoao-prediction-pipeline/SKILL.md).

## Preserve the transaction

- Identify who authorizes, executes and commits. Keep related IDs, current project access and original API Key proof together. A frozen request records context. Recheck current permission at the write boundary.
- A Native capability borrowing the caller's connection must preserve commit/rollback, savepoints, locks, flush order, dirty rows and ORM cache behavior. Moving it to HTTP changes atomicity. Keep finite typed operations and the owner's public relations or DTOs.
- Recover an ambiguous remote command through its status protocol. Unknown status gives no permission to replay a mutation. For model execution, follow [the inference owner's single-shot contract](../../../apps/inference/README.md).
- For function-only PostgreSQL capabilities, preserve migration and grant order, frozen SQL, search paths and object ownership. Test with the restricted LOGIN, including denial of private tables and unrelated functions. Keep private DSNs, backend credentials and signing keys out of ordinary processes, including inherited URL/file selectors.

## Verify the affected boundary

Select the actual consumer from [backend layers](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/backend-layers) and [module deployment](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/module-deployment). For installed artifacts, verify the locked non-editable build, packaged resources and entrypoints in the target image. Record the source inputs, image digest, grants and configuration. Distinguish local source tests, cold-image execution, live consumers, restore and production qualification.

Exercise the relevant rollback, late result, cancellation or process-loss case. Preserve failed receipts separately from later passes. Refresh the owning services through [yoao-runtime](../yoao-runtime/SKILL.md). Limit topology, credential and grant changes to the requested cutover.
