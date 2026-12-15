# Plugin catalog, deployment and inference lifecycle

## Choose the operation

- For the marketplace, trace `apps/web/src/pages/PluginMarket/` to `apps/api/app/api/v1/plugins.py`. Authenticated catalog reads use the cached snapshot. Manager-initiated sync uses `services/plugin_catalog_sync.py` to resolve the configured source, validate artifacts and replace the cache atomically. Keep URL preflight, content hashes and theme tokens separate from installed status, model availability and permission to execute.
- Use `services/plugin_egress_settings.py` for effective domain allowlists. Preserve the distinct controls for catalog sources, inference endpoints, format adapters and notification channels. Keep authenticated status responses redacted. A manager start requires the current revision and the extension's own eligibility checks. A queued container start still needs a runner result.
- For instance, pool, GPU or project binding changes, inspect `apps/web/src/pages/ModelMarket/registry/` and `apps/api/app/services/inference_topology_data.py`. Keep per-instance load distinct from shared physical-device telemetry. Check [model routing and authentication](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/ml-backend-routing-and-auth) before changing routing.

## Host deployment jobs

Trace `api/v1/admin_plugin_deployments.py` and `services/plugin_deploy_operations.py` under `apps/api/app/` to `scripts/ops/plugin-deployer-runner.py`. The host runner owns Docker. It uses the private local queue or HTTP transport for remote nodes. Keep Docker access out of the API and Celery workers.

- Match the target deployment and runner ID to a fresh heartbeat. Use that node's allowed build roots, Git hosts, registries, ports and GPU slots. Resolve a tag to an immutable digest before deployment. Image build, deployment, qualification and activation have separate outcomes.
- Correlate job ID, phase and ordered logs. Project admins can read only sanitized progress for their own inference container starts. Preserve running and unresolved jobs during pruning.
- Check `GET /api/v1/admin/plugin-deployments/status` as a super admin before restarting anything. Runner startup, including `--once`, interrupts the node's queued and running jobs during recovery. Running jobs require inspection. Any job marked `requires_inspection` blocks further claims on that node. Verify host and platform state before acknowledgement or retry.

## Inference installation

Use `packages/python-sdk/src/yoao_inference_contract/plugin.py`, `apps/api/app/api/v1/admin_plugin_installations.py` and `apps/api/app/services/plugin_installation_observation.py`.

- **Container** — Bind the approved OCI digest, manifest, assets, installation, instance and resource. Verify the launch receipt and independently check the authenticated endpoint's fresh challenge, setup, health, capabilities and runtime. Preserve CUDA qualification where required. A changed artifact needs a new installation identity.
- **Direct** — Registration derives the manifest from a live endpoint. Re-probe on reactivation. Direct activation rejects container receipts. Preserve the GPU identity and local-arbiter collision checks and the direct terminal drain requirements. A remote service has no runner-owned container to stop.
- Disable fences ingress. Quiescence must drain actual execution. Before stopping a managed container, recheck the exact launch, revision, boot/control identity and durable `safe_to_stop` evidence. Retire only after checking active releases and frozen dependencies. Keep history and retries tied to the original instance.

## GPU and verification

Authentication, project enablement, route leases, GPU admission, residency and activation are independent. A route drain alone cannot unload weights. Bind evidence to the physical GPU, logical device mapping, backend, boot identity, image, model digest and pool topology. Acquire admission before cold construction or loading. Account for every pool, borrower, tracker and native operation. Timeouts, revocation and expired leases leave physical completion uncertain.

Use the affected cases in `apps/api/tests/test_plugins_marketplace.py`, `test_plugin_deployments.py`, `apps/inference/tests/test_plugin_*.py` and `packages/python-sdk/tests/contracts/inference_contract/`. For [GPU acceptance](https://yoao-labs.github.io/YOAO-Docs/ops/runbooks/gpu-arbitration-acceptance), isolate the target resource before loading weights or injecting failures. Report CPU protocol checks, CUDA lifecycle, single-card arbitration, multi-card overlap and cross-host identity separately.
