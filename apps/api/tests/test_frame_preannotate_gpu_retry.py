"""Unit tests for transient GPU 503 retry policy in frame preannotation."""

from __future__ import annotations

from uuid import uuid4

import pytest

from app.workers import frame_preannotate
from yoao_inference.gpu.contracts import GPUArbiterDispatchError, GPUArbiterErrorCode
from yoao.contracts.inference.execution import ExecutionFailure, ModelExecutionError


def _model_error(
    code: str,
    *,
    status_code: int | None = 503,
    retry_after: str | None = None,
    uncertain: bool = False,
) -> ModelExecutionError:
    return ModelExecutionError(
        ExecutionFailure(
            request_id=uuid4(),
            kind="admission",
            code=code,
            status_code=status_code,
            detail={"error_code": code, "message": f"simulated {code}"},
            retry_after=retry_after,
            uncertain=uncertain,
            provenance=None,
            observation=None,
        )
    )


@pytest.mark.parametrize(
    "code",
    (
        GPUArbiterErrorCode.NOT_READY.value,
        GPUArbiterErrorCode.CAPACITY_UNAVAILABLE.value,
        GPUArbiterErrorCode.BACKEND_CONCURRENCY_SATURATED.value,
        GPUArbiterErrorCode.DRAIN_TIMEOUT.value,
        GPUArbiterErrorCode.UNAVAILABLE.value,
    ),
)
def test_gpu_admission_retry_delay_allows_retryable_503_codes(code: str) -> None:
    err = _model_error(code, status_code=503)
    gpu_error = {
        "error_code": code,
        "status_code": 503,
        "retry_after_s": None,
        "message": "transient",
    }
    d1 = frame_preannotate._gpu_admission_retry_delay(err, gpu_error, attempt=1)
    d2 = frame_preannotate._gpu_admission_retry_delay(err, gpu_error, attempt=2)
    d3 = frame_preannotate._gpu_admission_retry_delay(err, gpu_error, attempt=3)
    d4 = frame_preannotate._gpu_admission_retry_delay(err, gpu_error, attempt=4)
    assert d1 is not None and 0.25 <= d1 <= 0.7
    assert d2 is not None and 0.8 <= d2 <= 1.2
    assert d3 is not None and 1.6 <= d3 <= 2.4
    assert d4 is None


def test_gpu_admission_retry_delay_honors_and_caps_retry_after() -> None:
    err = GPUArbiterDispatchError(
        GPUArbiterErrorCode.CAPACITY_UNAVAILABLE,
        message="busy",
        retry_after_s=30,
    )
    gpu_error = {
        "error_code": err.error_code,
        "status_code": 503,
        "retry_after_s": 30,
        "message": "busy",
    }
    delay = frame_preannotate._gpu_admission_retry_delay(err, gpu_error, attempt=1)
    assert delay is not None
    assert 4.0 <= delay <= 6.0


@pytest.mark.parametrize(
    ("err", "gpu_error"),
    (
        (
            _model_error(GPUArbiterErrorCode.CONFIG_INVALID.value, status_code=503),
            {
                "error_code": GPUArbiterErrorCode.CONFIG_INVALID.value,
                "status_code": 503,
                "retry_after_s": None,
                "message": "bad config",
            },
        ),
        (
            _model_error(
                GPUArbiterErrorCode.BACKEND_RETIREMENT_REQUIRED.value, status_code=409
            ),
            {
                "error_code": GPUArbiterErrorCode.BACKEND_RETIREMENT_REQUIRED.value,
                "status_code": 409,
                "retry_after_s": None,
                "message": "retire",
            },
        ),
        (
            _model_error(
                GPUArbiterErrorCode.NOT_READY.value, status_code=503, uncertain=True
            ),
            {
                "error_code": GPUArbiterErrorCode.NOT_READY.value,
                "status_code": 503,
                "retry_after_s": None,
                "message": "uncertain",
            },
        ),
        (
            _model_error(GPUArbiterErrorCode.NOT_READY.value, status_code=400),
            {
                "error_code": GPUArbiterErrorCode.NOT_READY.value,
                "status_code": 400,
                "retry_after_s": None,
                "message": "bad request",
            },
        ),
        (RuntimeError("plugin crashed"), None),
    ),
)
def test_gpu_admission_retry_delay_rejects_non_retryable_or_uncertain(
    err: Exception, gpu_error: dict | None
) -> None:
    assert (
        frame_preannotate._gpu_admission_retry_delay(err, gpu_error, attempt=1) is None
    )


class _StubDB:
    def __init__(self) -> None:
        self.events: list[str] = []

    async def rollback(self) -> None:
        self.events.append("rollback")


class _StubExecutionPort:
    def __init__(self, outcomes: list[object]) -> None:
        self.outcomes = list(outcomes)
        self.request_ids: list[object] = []

    async def execute(self, operation):
        self.request_ids.append(operation["request_id"])
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def _classify_stub_error(exc: Exception) -> dict | None:
    if isinstance(exc, ModelExecutionError):
        return {
            "error_code": exc.failure.code,
            "status_code": exc.failure.status_code,
            "retry_after_s": int(exc.failure.retry_after)
            if exc.failure.retry_after is not None
            else None,
            "message": exc.failure.code,
        }
    return None


async def _never_cancelled(_db, _job_id: str) -> bool:
    return False


async def _always_cancelled(_db, _job_id: str) -> bool:
    return True


@pytest.mark.asyncio
async def test_execute_frame_prediction_retries_transient_503_with_fresh_request_id(
    monkeypatch,
) -> None:
    db = _StubDB()
    sleeps: list[float] = []

    async def fake_sleep(delay: float) -> None:
        db.events.append("sleep")
        sleeps.append(delay)

    monkeypatch.setattr(frame_preannotate.asyncio, "sleep", fake_sleep)
    port = _StubExecutionPort(
        [
            _model_error(GPUArbiterErrorCode.NOT_READY.value, status_code=503),
            {"ok": True},
        ]
    )

    (
        result,
        cancelled,
    ) = await frame_preannotate._execute_frame_prediction_with_gpu_retry(
        execution_port=port,
        build_operation=lambda req_id: {"request_id": req_id},
        db=db,
        job_id=str(uuid4()),
        task_id=str(uuid4()),
        frame_index=750,
        classify_gpu_error=_classify_stub_error,
        is_cancelled=_never_cancelled,
    )

    assert cancelled is False
    assert result == {"ok": True}
    assert len(port.request_ids) == 2
    assert port.request_ids[0] != port.request_ids[1]
    assert db.events == ["rollback", "sleep"]
    assert len(sleeps) == 1


@pytest.mark.asyncio
async def test_execute_frame_prediction_stops_on_exhaustion_or_non_retryable(
    monkeypatch,
) -> None:
    async def no_sleep(_delay: float) -> None:
        return None

    monkeypatch.setattr(frame_preannotate.asyncio, "sleep", no_sleep)
    db = _StubDB()
    port = _StubExecutionPort(
        [
            _model_error(GPUArbiterErrorCode.NOT_READY.value, status_code=503)
            for _ in range(4)
        ]
    )
    with pytest.raises(ModelExecutionError):
        await frame_preannotate._execute_frame_prediction_with_gpu_retry(
            execution_port=port,
            build_operation=lambda req_id: {"request_id": req_id},
            db=db,
            job_id=str(uuid4()),
            task_id=str(uuid4()),
            frame_index=0,
            classify_gpu_error=_classify_stub_error,
            is_cancelled=_never_cancelled,
        )
    assert len(port.request_ids) == 4

    port_non_retryable = _StubExecutionPort(
        [_model_error(GPUArbiterErrorCode.CONFIG_INVALID.value, status_code=503)]
    )
    with pytest.raises(ModelExecutionError):
        await frame_preannotate._execute_frame_prediction_with_gpu_retry(
            execution_port=port_non_retryable,
            build_operation=lambda req_id: {"request_id": req_id},
            db=_StubDB(),
            job_id=str(uuid4()),
            task_id=str(uuid4()),
            frame_index=0,
            classify_gpu_error=_classify_stub_error,
            is_cancelled=_never_cancelled,
        )
    assert len(port_non_retryable.request_ids) == 1


@pytest.mark.asyncio
async def test_execute_frame_prediction_stops_retry_when_job_cancelled(
    monkeypatch,
) -> None:
    async def no_sleep(_delay: float) -> None:
        return None

    monkeypatch.setattr(frame_preannotate.asyncio, "sleep", no_sleep)
    port = _StubExecutionPort(
        [
            _model_error(
                GPUArbiterErrorCode.CAPACITY_UNAVAILABLE.value, status_code=503
            ),
            {"ok": True},
        ]
    )
    (
        result,
        cancelled,
    ) = await frame_preannotate._execute_frame_prediction_with_gpu_retry(
        execution_port=port,
        build_operation=lambda req_id: {"request_id": req_id},
        db=_StubDB(),
        job_id=str(uuid4()),
        task_id=str(uuid4()),
        frame_index=25,
        classify_gpu_error=_classify_stub_error,
        is_cancelled=_always_cancelled,
    )
    assert cancelled is True
    assert result is None
    assert len(port.request_ids) == 1
