from __future__ import annotations

import uuid

import pytest
from plugin_fixtures import active_plugin_extra_params
from pydantic import ValidationError

from yoao.contracts.inference.preannotate import PipelineStage, PreannotateRequest


def test_preannotate_flat_request_defaults_and_required_backend():
    with pytest.raises(ValidationError):
        PreannotateRequest()

    request = PreannotateRequest(ml_backend_id=uuid.uuid4())
    assert request.output_mode == "mask"
    assert request.execution_scope == "bulk"
    assert request.predict_mode == "skip_predicted"
    assert request.pipeline_stages is None


def test_pipeline_stage_normalizes_task_fields_and_rejects_extra_keys():
    stage = PipelineStage.model_validate(
        {"stage": 0, "ml_backend_id": str(uuid.uuid4()), "task_type": "detection"}
    )
    assert stage.task == "detect"
    with pytest.raises(ValidationError):
        PipelineStage.model_validate(
            {
                "stage": 0,
                "ml_backend_id": str(uuid.uuid4()),
                "unrecognized": True,
            }
        )


def test_multistage_request_derives_legacy_top_level_fields_from_root():
    root_backend = uuid.uuid4()
    child_backend = uuid.uuid4()
    request = PreannotateRequest(
        ml_backend_id=uuid.uuid4(),
        model_id="ignored-top-level",
        pipeline_stages=[
            {
                "stage": 0,
                "ml_backend_id": root_backend,
                "model_id": "detector",
                "task_type": "detection",
                "write": {"target": "geometry"},
            },
            {
                "stage": 1,
                "ml_backend_id": child_backend,
                "parent_stage": 0,
                "task_type": "classification",
                "write": {"target": "attributes", "keys": ["color"]},
            },
        ],
    )

    assert request.ml_backend_id == root_backend
    assert request.model_id == "detector"
    assert request.task == "detect"
    assert [stage.task for stage in request.pipeline_stages] == [
        "detect",
        "classify",
    ]


@pytest.mark.parametrize(
    ("stages", "message"),
    [
        (
            [
                {"stage": 0, "ml_backend_id": str(uuid.uuid4())},
                {"stage": 0, "ml_backend_id": str(uuid.uuid4())},
            ],
            "pipeline_stages 的 stage 序号不可重复",
        ),
        (
            [{"stage": 0, "ml_backend_id": str(uuid.uuid4()), "parent_stage": 0}],
            "pipeline_stages 须恰有一个源阶段 (parent_stage=None)",
        ),
    ],
)
def test_preannotate_request_keeps_pipeline_error_messages(stages, message):
    with pytest.raises(ValidationError) as error:
        PreannotateRequest(ml_backend_id=uuid.uuid4(), pipeline_stages=stages)
    assert message in str(error.value)


@pytest.mark.parametrize(
    "bad_locator",
    [
        "http://127.0.0.1:9000/datasets/img.jpg?AWSAccessKeyId=ak&Signature=sig",
        "http://localhost:9000/datasets/img.jpg",
        "http://[::1]:9000/datasets/img.jpg",
        "http://minio:9000/datasets/img.jpg",
        "http://host.docker.internal:9000/datasets/img.jpg",
        "http://169.254.1.2:9000/datasets/img.jpg",
        "/var/lib/yoao/datasets/img.jpg",
        "file:///tmp/local.jpg",
    ],
)
def test_remote_locator_guard_fails_closed_on_loopback_container_and_local_paths(
    bad_locator: str,
):
    from yoao_inference.input_locators import LocatorRejected, guard_remote_inputs

    with pytest.raises(LocatorRejected):
        guard_remote_inputs(
            [{"id": "task-1", "file_path": bad_locator}],
            "http://192.168.10.25:18101",
        )


def test_remote_locator_guard_allows_addressable_url_and_restricted_channel_grant():
    from yoao_inference.input_locators import LocatorRejected, guard_remote_inputs

    guard_remote_inputs(
        [
            {
                "id": "task-1",
                "file_path": "http://192.168.10.1:9000/accepted-inputs/k?versionId=v1&Signature=s",
            },
            {
                "id": "task-2",
                "file_path": "http://127.0.0.1:18940/inference-inputs/AbCdEfGhIjKlMnOpQrStUv1234",
            },
            {
                "id": "trial-inline",
                "file_path": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            },
        ],
        "http://192.168.10.25:18101",
    )

    with pytest.raises(LocatorRejected):
        guard_remote_inputs(
            [{"id": "task-3", "file_path": "http://127.0.0.1:18940/api/v1/projects"}],
            "http://192.168.10.25:18101",
        )
    with pytest.raises(LocatorRejected):
        guard_remote_inputs(
            [
                {
                    "id": "task-4",
                    "file_path": "http://127.0.0.1:18940/inference-inputs/AbCdEfGhIjKlMnOpQrStUv1234?extra=1",
                }
            ],
            "http://192.168.10.25:18101",
        )


@pytest.mark.asyncio
async def test_model_execution_provider_blocks_local_locator_before_remote_http_call(
    monkeypatch,
):
    from types import SimpleNamespace
    from yoao_inference.backend_endpoint import BackendEndpointSnapshot
    from yoao_inference.backend_transport import BackendTransport
    from yoao_inference.model_execution import BackendTransportModelExecutionProvider
    from yoao_inference.request_tracking import RequestContext
    from yoao.contracts.inference.backend_endpoint import BackendEndpointSubject
    from yoao.contracts.inference.execution import (
        FrozenModelOperation,
        ModelExecutionError,
        ModelExecutionRouteBinding,
    )

    reg_id = uuid.uuid4()
    req_id = uuid.uuid4()
    scope_id = uuid.uuid4()

    class _FakeEndpointSource:
        async def readiness(self) -> bool:
            return True

        async def open(self, subject, *, request_id, purpose, authority):
            _ = subject
            return BackendEndpointSnapshot(
                registry_id=reg_id,
                request_id=request_id,
                purpose=purpose,
                authority=authority,
                endpoint_sha256="a" * 64,
                url="http://192.168.50.20:18100",
                auth_method="none",
                auth_token=None,
                gpu_resource_id=None,
                vram_budget_mb=None,
                eviction_priority=0,
                extra_params=active_plugin_extra_params(),
                auth_revision=0,
                plugin_asset_approval=None,
            )

    called_http = False

    async def _forbidden_predict(*_args, **_kwargs):
        nonlocal called_http
        called_http = True
        return []

    monkeypatch.setattr(BackendTransport, "predict", _forbidden_predict)

    provider = BackendTransportModelExecutionProvider(
        _FakeEndpointSource(),
        options=SimpleNamespace(),  # type: ignore[arg-type]
        request_context_factory=lambda *_a: RequestContext(
            request_id=str(req_id), source="test"
        ),
        dispatch_context_factory=lambda *_a: object(),  # type: ignore[return-value]
    )
    binding = ModelExecutionRouteBinding(scope_id, req_id, "b" * 64)
    subject = BackendEndpointSubject(
        schema="aap-inference-backend-endpoint/v1",
        request_id=req_id,
        registry_id=reg_id,
        purpose="execution",
        authority=binding.endpoint_authority(),
        subject="v1.dGVzdC1zdWJqZWN0",
    )
    operation = FrozenModelOperation(
        request_id=req_id,
        operation="batch_predict",
        task_inputs=(
            {"id": str(uuid.uuid4()), "file_path": "http://127.0.0.1:9000/b/k"},
        ),
        context=None,
        project_id=uuid.uuid4(),
        requested_registry_id=reg_id,
        requested_pool_id=None,
        endpoint_registry_id=reg_id,
        required_instance_id=None,
        route_owner="batch:test",
        route_operation="batch_predict",
        route_binding=binding,
        endpoint_subject=subject,
    )

    with pytest.raises(ModelExecutionError) as exc_info:
        await provider.execute(operation)
    assert called_http is False
    assert exc_info.value.failure.code == "remote_input_locator_rejected"
    assert exc_info.value.failure.status_code == 422


@pytest.mark.asyncio
async def test_execute_task_pipeline_never_dispatches_root_twice_on_uncertain_failure():
    from yoao_inference.execution_pipeline import execute_task_pipeline
    from yoao.contracts.inference.execution import (
        ExecutionFailure,
        FrozenModelOperation,
        ModelExecutionError,
    )

    calls = 0

    class _UncertainPort:
        async def execute(self, request: FrozenModelOperation, *, before_dispatch=None):
            nonlocal calls
            calls += 1
            if before_dispatch is not None:
                from yoao.contracts.inference.execution import ModelExecutionDispatch

                await before_dispatch(
                    ModelExecutionDispatch(
                        request_id=request.request_id,
                        operation=request.operation,
                        route_scope_id=uuid.uuid4(),
                        attempt_id=request.request_id,
                        requested_registry_id=request.requested_registry_id,
                        requested_pool_id=request.requested_pool_id,
                        registry_id=request.requested_registry_id or uuid.uuid4(),
                        instance_id=request.requested_registry_id or uuid.uuid4(),
                        pool_id=request.requested_pool_id,
                        member_id=None,
                        topology_generation=None,
                        endpoint_digest="0" * 64,
                        capabilities=None,
                    )
                )
            raise ModelExecutionError(
                ExecutionFailure(
                    request_id=request.request_id,
                    kind="uncertain",
                    code="backend_timeout",
                    status_code=504,
                    detail="disconnected mid-flight",
                    uncertain=True,
                )
            )

    with pytest.raises(ModelExecutionError) as exc_info:
        await execute_task_pipeline(
            "task-once",
            [{"stage": 0, "ml_backend_id": str(uuid.uuid4())}],
            [_UncertainPort()],
            [None],
            source_url="http://192.168.10.1:9000/datasets/sample.jpg",
            project_id=uuid.uuid4(),
            owner_prefix="batch:job1",
            route_operation="batch_predict",
        )
    assert calls == 1
    assert exc_info.value.failure.uncertain is True
