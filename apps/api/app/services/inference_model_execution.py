"""Business-UOW adapter for the credential-owning Inference execution service."""

from __future__ import annotations

import logging
import uuid
from collections.abc import Mapping
from dataclasses import replace

from yoao.contracts.inference.execution import (
    DispatchBoundary,
    FrozenModelOperation,
    ModelExecutionError,
    ModelExecutionPort,
    ModelExecutionRouteBinding,
    ModelOperationResult,
    freeze_json,
    thaw_json,
)
from yoao.contracts.inference.execution_client import ModelExecutionHttpClient
from yoao.contracts.inference.routing import (
    RoutingPredictionExecutionProof,
    RoutingScopeView,
)
from yoao.contracts.inference.plugin import plugin_is_active, plugin_is_update_candidate
from app.modules.workspace.config import secret_source

from app.config import settings
from app.observability.metrics import observe_ml_backend
from app.services.inference_topology_data import InferenceTopologyData
from app.services.ml_routing.authority import RoutingAuthority
from app.services.ml_routing.contracts import (
    RejectionReason,
    RouteOutcome,
    RouterMode,
    RoutingError,
)
from app.services.ml_routing.router import (
    MLBackendRouter,
    _router_mode,
    make_ledger_from_settings,
)
from app.services.trained_model_reference_contract import FrozenModelReference

logger = logging.getLogger(__name__)


class _ModelExecutionGateway(ModelExecutionPort):
    def __init__(
        self,
        db,
        *,
        bound_route=None,
        installation_trial=None,
        candidate_trial_id: uuid.UUID | None = None,
        prediction_execution=None,
    ) -> None:
        self.db = db
        if bound_route is not None and not isinstance(bound_route, RoutingScopeView):
            raise TypeError("Pinned execution requires the existing RoutingScopeView")
        self.bound_route = bound_route
        self.candidate_trial_id = candidate_trial_id
        self.prediction_execution = (
            None
            if prediction_execution is None
            else RoutingPredictionExecutionProof.model_validate(prediction_execution)
        )
        self.installation_trial = (
            None if installation_trial is None else freeze_json(installation_trial)
        )

    async def _controlled_context(self, request):
        from app.services import trained_models
        from app.services.trained_model_reference_contract import (
            FreezeModelReferenceError,
            ValidateFrozenModelReferenceRequest,
        )

        context = request.context or {}
        model_id = context.get("model_id") or ""
        reference = context.get("frozen_model_ref")
        controlled = (
            model_id.startswith("trained:")
            or model_id == "project-release"
            or reference is not None
            or self.installation_trial is not None
        )
        if not controlled:
            return request, None
        if request.operation != "batch_predict":
            raise ValueError("Controlled models do not support interactive prediction")
        if not isinstance(reference, Mapping) or model_id != (
            f"trained:{reference.get('model_version_id')}"
        ):
            raise ValueError("Controlled prediction requires a frozen model identity")
        reference = thaw_json(reference)
        if self.installation_trial is not None:
            from app.services.training_dataset_bridge import content_digest

            if (
                reference != thaw_json(self.installation_trial)
                or reference.get("project_id") != str(request.project_id)
                or reference.get("registry_id") != str(request.requested_registry_id)
                or content_digest(
                    {
                        key: value
                        for key, value in reference.items()
                        if key != "reference_digest"
                    }
                )
                != reference.get("reference_digest")
            ):
                raise ValueError("Installation trial reference identity mismatch")
            required_instance_id = uuid.UUID(reference["registry_id"])
        else:
            try:
                required_instance_id = await trained_models.bind_frozen_model_reference(
                    self.db
                ).validate(
                    ValidateFrozenModelReferenceRequest(
                        project_id=request.project_id, reference=reference
                    )
                )
            except FreezeModelReferenceError as error:
                trained_models.raise_frozen_model_reference_error(error)
        if request.requested_registry_id != required_instance_id or (
            request.required_instance_id is not None
            and request.required_instance_id != required_instance_id
        ):
            raise ValueError("Requested registry differs from the frozen deployment")
        wire = trained_models.wire_context(reference, thaw_json(context.get("params")))
        if context.get("classes"):
            wire["classes"] = thaw_json(context["classes"])
        if context.get("sample_evaluation") is not None:
            wire["sample_evaluation"] = thaw_json(context["sample_evaluation"])
        return replace(
            request, context=wire, required_instance_id=required_instance_id
        ), reference

    async def execute(
        self,
        request: FrozenModelOperation,
        *,
        before_dispatch: DispatchBoundary | None = None,
    ) -> ModelOperationResult:
        if not isinstance(request, FrozenModelOperation):
            raise TypeError("Model execution requires a frozen logical operation")
        if request.route_binding is not None or request.endpoint_subject is not None:
            raise ValueError(
                "The API gateway, not its caller, binds execution authority"
            )
        if request.operation == "pinned_tracker" and self.bound_route is None:
            raise ValueError(
                "Pinned tracker execution requires its existing route scope"
            )
        candidate_trial = self.candidate_trial_id is not None
        if candidate_trial and (
            request.operation != "batch_predict"
            or request.project_id is not None
            or request.requested_pool_id is not None
            or request.requested_registry_id != self.candidate_trial_id
            or request.required_instance_id != self.candidate_trial_id
        ):
            raise ValueError(
                "Candidate trial requires an exact, projectless batch sample"
            )
        request, reference = await self._controlled_context(request)
        from app.services.inference_project_availability import (
            active_removal_installation_ids,
            is_registry_available_for_project,
        )
        from app.services.project_access import get_workspace_project

        data = InferenceTopologyData(self.db)
        authority = RoutingAuthority()
        ledger = None
        lease = None
        router = None
        scope = self.bound_route
        succeeded = False
        project_data_type = None
        removing_ids: set[uuid.UUID] | None = None
        if request.project_id is not None:
            project = await get_workspace_project(
                self.db, project_id=request.project_id
            )
            project_data_type = (
                getattr(project, "data_type", None) if project is not None else None
            )
            removing_ids = await active_removal_installation_ids(data)
        try:
            if scope is None:
                pool = (
                    await data.pool_reference(request.requested_pool_id)
                    if request.requested_pool_id is not None
                    else await data.pool_for_registry(request.requested_registry_id)
                    if request.requested_registry_id is not None and not candidate_trial
                    else None
                )
                approved_registry_ids = None
                if reference is None:
                    from yoao.contracts.inference.plugin_assets import (
                        plugin_asset_reason,
                        plugin_requires_asset_approval,
                        resolve_plugin_selection,
                    )
                    from app.services.model_catalog import (
                        pool_asset_candidates,
                        pool_has_plugin,
                    )

                    source_id = request.requested_registry_id or (
                        pool.legacy_instance_id if pool is not None else None
                    )
                    if source_id is None and pool is not None:
                        members = await data.pool_members(pool.id)
                        source_id = members[0].registry_id if members else None
                    source = await data.registry_facts(source_id) if source_id else None
                    if candidate_trial:
                        if source is None or not plugin_is_update_candidate(
                            source.extra_params
                        ):
                            raise RoutingError(
                                RejectionReason.POOL_UNAVAILABLE,
                                "Fixed sample target is not an isolated candidate",
                            )
                        if plugin_requires_asset_approval(source.extra_params):
                            model_id, variants = resolve_plugin_selection(
                                source.health_meta, request.context
                            )
                            reason = plugin_asset_reason(
                                source.extra_params,
                                await data.get_plugin_asset_approval(source.id),
                                model_id,
                                variants,
                            )
                            if reason is not None:
                                raise RoutingError(
                                    RejectionReason.POOL_UNAVAILABLE, reason
                                )
                    elif source is not None and await pool_has_plugin(self.db, source):
                        model_id, variants = resolve_plugin_selection(
                            source.health_meta, request.context
                        )
                        approved_registry_ids, reason = await pool_asset_candidates(
                            self.db, source, model_id, variants
                        )
                        if reason is not None:
                            raise RoutingError(
                                RejectionReason.POOL_UNAVAILABLE,
                                f"No eligible model instance: {reason}",
                            )
                mode = _router_mode()
                if request.project_id is not None:
                    active_removals = removing_ids or set()
                    if pool is not None and self.installation_trial is None:
                        pool_members = await data.pool_members(pool.id)
                        assoc_probe_id = request.requested_registry_id or (
                            pool_members[0].registry_id if pool_members else None
                        )
                        assoc = (
                            await data.project_assoc_for_registry(
                                request.project_id, assoc_probe_id
                            )
                            if assoc_probe_id is not None
                            else None
                        )
                        assoc_enabled = assoc.enabled if assoc is not None else None
                        eligible_for_project = [
                            m.registry_id
                            for m in pool_members
                            if is_registry_available_for_project(
                                association_enabled=assoc_enabled,
                                pool_enabled=pool.enabled,
                                traffic_state=m.traffic_state,
                                project_data_type=project_data_type,
                                health_meta=m.registry.health_meta,
                                extra_params=m.registry.extra_params,
                                error_message=m.registry.error_message,
                                has_active_removal=m.registry_id in active_removals,
                            )
                        ]
                        if not eligible_for_project or (
                            request.required_instance_id is not None
                            and request.required_instance_id not in eligible_for_project
                        ):
                            raise RoutingError(
                                RejectionReason.POOL_NOT_ENABLED,
                                "Backend is not available for this project",
                            )
                        if approved_registry_ids is not None:
                            allowed_set = set(eligible_for_project)
                            approved_registry_ids = [
                                rid
                                for rid in approved_registry_ids
                                if rid in allowed_set
                            ]
                            if not approved_registry_ids:
                                raise RoutingError(
                                    RejectionReason.POOL_NOT_ENABLED,
                                    "Backend is not available for this project",
                                )
                        elif len(eligible_for_project) < len(pool_members):
                            approved_registry_ids = eligible_for_project
                    else:
                        target_id = (
                            request.required_instance_id
                            or request.requested_registry_id
                        )
                        if target_id is not None:
                            target_backend = await data.registry_facts(target_id)
                            target_pool = pool or await data.pool_for_registry(
                                target_id
                            )
                            target_members = (
                                await data.pool_members(target_pool.id)
                                if target_pool is not None
                                else []
                            )
                            target_member = next(
                                (
                                    m
                                    for m in target_members
                                    if m.registry_id == target_id
                                ),
                                None,
                            )
                            assoc = await data.project_assoc_for_registry(
                                request.project_id, target_id
                            )
                            if (
                                target_backend is None
                                or not is_registry_available_for_project(
                                    association_enabled=(
                                        assoc.enabled if assoc is not None else None
                                    ),
                                    pool_enabled=(
                                        target_pool.enabled
                                        if target_pool is not None
                                        else True
                                    ),
                                    traffic_state=(
                                        target_member.traffic_state
                                        if target_member is not None
                                        else None
                                    ),
                                    project_data_type=project_data_type,
                                    health_meta=target_backend.health_meta,
                                    extra_params=target_backend.extra_params,
                                    error_message=target_backend.error_message,
                                    has_active_removal=target_id in active_removals,
                                )
                            ):
                                raise RoutingError(
                                    RejectionReason.POOL_NOT_ENABLED,
                                    "Backend is not available for this project",
                                )
                if self.installation_trial is not None or candidate_trial:
                    pool = None
                elif pool is None and (
                    mode == RouterMode.ENFORCE
                    or request.required_instance_id is not None
                ):
                    raise RoutingError(
                        RejectionReason.POOL_UNAVAILABLE,
                        "Prediction requires a verified service pool",
                    )
                if mode != RouterMode.OFF:
                    try:
                        ledger = make_ledger_from_settings()
                    except Exception:
                        ledger = None
                router = MLBackendRouter(
                    self.db, ledger=ledger, mode=mode, authority=authority
                )
                selection = await router.acquire(
                    pool.id if pool is not None else None,
                    registry_id=request.requested_registry_id if pool is None else None,
                    project_id=request.project_id,
                    owner=request.route_owner,
                    operation=request.route_operation,
                    prediction_test=(
                        {
                            "project_id": request.project_id,
                            "task_id": uuid.UUID(request.task_inputs[0]["id"]),
                        }
                        if request.route_operation == "predict_test"
                        else None
                    ),
                    prediction_execution=self.prediction_execution,
                    required_instance_id=request.required_instance_id,
                    **(
                        {"approved_registry_ids": approved_registry_ids}
                        if approved_registry_ids is not None
                        else {}
                    ),
                )
                if selection.rejection is not None:
                    raise RoutingError(
                        selection.rejection, "Backend execution admission rejected"
                    )
                lease = selection.lease
                if lease is None or lease.scope is None:
                    raise RoutingError(
                        RejectionReason.ROUTER_UNAVAILABLE,
                        "Durable routing owner returned no execution scope",
                    )
                scope = lease.scope
                requested_pool_id = (
                    pool.id if pool is not None else request.requested_pool_id
                )
            else:
                requested_pool_id = request.requested_pool_id or scope.pool_id
                if (
                    scope.closed
                    or scope.registry_id != request.requested_registry_id
                    or (
                        scope.project_id is not None
                        and scope.project_id != request.project_id
                    )
                    or (
                        request.required_instance_id is not None
                        and scope.registry_id != request.required_instance_id
                    )
                ):
                    raise RoutingError(
                        RejectionReason.POOL_UNAVAILABLE,
                        "Pinned route identity mismatch",
                    )
            backend = await data.registry_facts(scope.registry_id)
            if backend is None:
                raise RoutingError(
                    RejectionReason.POOL_UNAVAILABLE, "Selected backend is unavailable"
                )
            if not plugin_is_active(backend.extra_params):
                raise RoutingError(
                    RejectionReason.POOL_UNAVAILABLE,
                    "Plugin installation is not active",
                )
            member_id = None
            selected_member = None
            selected_pool = (
                await data.pool_reference(scope.pool_id)
                if scope.pool_id is not None
                else await data.pool_for_registry(scope.registry_id)
            )
            if scope.pool_id is not None:
                members = await data.pool_members(scope.pool_id)
                selected_member = next(
                    (
                        member
                        for member in members
                        if member.registry_id == scope.registry_id
                    ),
                    None,
                )
                member_id = selected_member.id if selected_member is not None else None
                if member_id is None:
                    raise RoutingError(
                        RejectionReason.GENERATION_MISMATCH,
                        "Selected membership is unavailable",
                    )
            elif selected_pool is not None:
                members = await data.pool_members(selected_pool.id)
                selected_member = next(
                    (
                        member
                        for member in members
                        if member.registry_id == scope.registry_id
                    ),
                    None,
                )
            if request.project_id is not None:
                selected_assoc = await data.project_assoc_for_registry(
                    request.project_id, scope.registry_id
                )
                if not is_registry_available_for_project(
                    association_enabled=(
                        selected_assoc.enabled if selected_assoc is not None else None
                    ),
                    pool_enabled=(
                        selected_pool.enabled if selected_pool is not None else True
                    ),
                    traffic_state=(
                        selected_member.traffic_state
                        if selected_member is not None
                        else None
                    ),
                    project_data_type=project_data_type,
                    health_meta=backend.health_meta,
                    extra_params=backend.extra_params,
                    error_message=backend.error_message,
                    has_active_removal=scope.registry_id in (removing_ids or set()),
                ):
                    raise RoutingError(
                        RejectionReason.POOL_NOT_ENABLED,
                        "Selected backend is not available for this project",
                    )
            binding = ModelExecutionRouteBinding(
                scope.id, request.request_id, scope.capability
            )
            from app.services.inference_backend_control import (
                capture_backend_endpoint_subject,
            )

            subject = await capture_backend_endpoint_subject(
                self.db,
                scope.registry_id,
                request_id=request.request_id,
                purpose="execution",
                binding=binding.endpoint_binding(),
            )
            bound = request.with_authority(
                route_binding=binding,
                endpoint_subject=subject,
                endpoint_registry_id=scope.registry_id,
                requested_pool_id=requested_pool_id,
                selected_pool_id=scope.pool_id,
                selected_member_id=member_id,
                topology_generation=scope.generation,
                health_meta=backend.health_meta,
            )
            from app.services.inference_data_channel import (
                prepare_bound_operation_for_backend,
            )

            bound = prepare_bound_operation_for_backend(bound, backend=backend)
            client = ModelExecutionHttpClient(
                settings.inference_model_execution_url,
                secret_source(
                    settings.inference_model_execution_token,
                    settings.inference_model_execution_token_file,
                ),
            )
            try:
                result = await client.execute(bound, before_dispatch=before_dispatch)
            except ModelExecutionError as error:
                self._observe(error.failure.observation)
                raise
            finally:
                await client.aclose()
            self._observe(result.observation)
            if reference is not None:
                from app.services import trained_models

                result = replace(
                    result,
                    results=trained_models.validate_and_map_results(
                        result.results, reference
                    ),
                )
            succeeded = True
            return result
        finally:
            if lease is not None:
                try:
                    if succeeded:
                        await router.finish(lease, RouteOutcome.SUCCESS, duration_ms=0)
                    else:
                        await router.cancel(lease)
                except Exception:
                    logger.warning(
                        "model_execution_scope_close_unacknowledged", exc_info=True
                    )
            if ledger is not None:
                await ledger.aclose()

    @staticmethod
    def _observe(observation) -> None:
        if observation is not None:
            observe_ml_backend(
                observation.backend_id, observation.outcome, observation.elapsed_seconds
            )


def model_execution_port(
    db, *, bound_route=None, prediction_execution=None
) -> ModelExecutionPort:
    """Select and capture in the caller UOW; only Inference opens stored credentials."""
    return _ModelExecutionGateway(
        db, bound_route=bound_route, prediction_execution=prediction_execution
    )


def installation_trial_model_execution_port(
    db, reference: FrozenModelReference
) -> ModelExecutionPort:
    """Run the already-receipt-checked fixed validation image before deployment readiness."""
    return _ModelExecutionGateway(db, installation_trial=reference)


def candidate_trial_model_execution_port(
    db, registry_id: uuid.UUID
) -> ModelExecutionPort:
    """Route a fixed trial to one quarantined registry without enabling its pool."""
    return _ModelExecutionGateway(db, candidate_trial_id=registry_id)
