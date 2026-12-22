"""PostgreSQL owner adapter for registered trainer plugins and executor trial jobs."""

from __future__ import annotations

import json
from typing import Any
import uuid

from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.trainer_plugin import TrainerPluginRecord


class TrainerPluginStoreError(RuntimeError):
    def __init__(self, reason: str, *, status_code: int = 409) -> None:
        super().__init__(reason)
        self.reason = reason
        self.status_code = status_code


def _translate_db_error(exc: DBAPIError) -> TrainerPluginStoreError:
    orig = getattr(exc, "orig", exc)
    sqlstate = getattr(orig, "sqlstate", None)
    message = str(orig)
    if sqlstate == "P0002" or "trainer_plugin_not_found" in message:
        return TrainerPluginStoreError("trainer_plugin_not_found", status_code=404)
    if "trainer_trial_job_not_found" in message:
        return TrainerPluginStoreError("trainer_trial_job_not_found", status_code=404)
    if "stale_trial_attempt" in message:
        return TrainerPluginStoreError("stale_trial_attempt", status_code=409)
    if sqlstate == "40001" or "trainer_plugin_revision_conflict" in message:
        return TrainerPluginStoreError(
            "trainer_plugin_revision_conflict", status_code=409
        )
    if sqlstate == "23505" or "trainer_plugin_framework_conflict" in message:
        if (
            "uq_trainer_plugins_active_framework" in message
            or "trainer_plugin_framework_conflict" in message
        ):
            return TrainerPluginStoreError(
                "trainer_plugin_framework_conflict", status_code=409
            )
        return TrainerPluginStoreError("trainer_plugin_already_exists", status_code=409)
    if sqlstate in {"22023", "23514", "23502"}:
        for code in (
            "trainer_plugin_already_retired",
            "trainer_plugin_not_qualified",
            "trainer_plugin_invalid_transition",
            "trainer_plugin_cannot_qualify_in_status",
            "invalid_qualification_report",
            "invalid_trainer_plugin_status",
            "invalid_target_status",
            "invalid_trial_status",
            "invalid_recovery_boot_id",
        ):
            if code in message:
                return TrainerPluginStoreError(code, status_code=422)
        return TrainerPluginStoreError(message, status_code=422)
    return TrainerPluginStoreError(message, status_code=500)


class TrainerPluginsPostgresData:
    def __init__(self, db: AsyncSession) -> None:
        self._db = db

    async def _flush_if_needed(self) -> None:
        if getattr(self._db, "autoflush", False):
            await self._db.flush()

    async def list_plugins(
        self, *, include_retired: bool = False, status: str | None = None
    ) -> list[TrainerPluginRecord]:
        await self._flush_if_needed()
        try:
            async with self._db.begin_nested():
                raw = await self._db.scalar(
                    text(
                        "SELECT yoao_learning_v1.list_trainer_plugins("
                        ":include_retired, :status)"
                    ),
                    {"include_retired": include_retired, "status": status},
                )
        except DBAPIError as exc:
            raise _translate_db_error(exc) from exc
        rows = raw if isinstance(raw, list) else []
        return [TrainerPluginRecord.model_validate(row) for row in rows]

    async def get_plugin(self, plugin_id: str) -> TrainerPluginRecord | None:
        await self._flush_if_needed()
        raw = await self._db.scalar(
            text("SELECT yoao_learning_v1.get_trainer_plugin(:plugin_id)"),
            {"plugin_id": plugin_id},
        )
        if not isinstance(raw, dict):
            return None
        return TrainerPluginRecord.model_validate(raw)

    async def get_plugin_candidate(self, plugin_id: str) -> TrainerPluginRecord | None:
        await self._flush_if_needed()
        raw = await self._db.scalar(
            text("SELECT yoao_learning_v1.get_trainer_plugin_candidate(:plugin_id)"),
            {"plugin_id": plugin_id},
        )
        if not isinstance(raw, dict):
            return None
        return TrainerPluginRecord.model_validate(raw)

    async def clear_plugin_candidate(self, plugin_id: str) -> TrainerPluginRecord:
        await self._flush_if_needed()
        try:
            async with self._db.begin_nested():
                raw = await self._db.scalar(
                    text(
                        "SELECT yoao_learning_v1.clear_trainer_plugin_candidate("
                        ":plugin_id)"
                    ),
                    {"plugin_id": plugin_id},
                )
        except DBAPIError as exc:
            raise _translate_db_error(exc) from exc
        assert isinstance(raw, dict)
        return TrainerPluginRecord.model_validate(raw)

    async def count_blocking_runs(
        self, *, plugin_id: str | None, framework_id: str | None
    ) -> int:
        await self._flush_if_needed()
        raw = await self._db.scalar(
            text(
                "SELECT yoao_learning_v1.count_blocking_runs_for_trainer("
                ":plugin_id, :framework_id)"
            ),
            {"plugin_id": plugin_id, "framework_id": framework_id},
        )
        return int(raw or 0)

    async def get_enabled_by_framework(
        self, framework_id: str
    ) -> TrainerPluginRecord | None:
        await self._flush_if_needed()
        raw = await self._db.scalar(
            text(
                "SELECT yoao_learning_v1.get_enabled_trainer_plugin_by_framework("
                ":framework_id)"
            ),
            {"framework_id": framework_id},
        )
        if not isinstance(raw, dict):
            return None
        return TrainerPluginRecord.model_validate(raw)

    async def register_plugin(self, payload: dict[str, Any]) -> TrainerPluginRecord:
        await self._flush_if_needed()
        try:
            async with self._db.begin_nested():
                raw = await self._db.scalar(
                    text(
                        "SELECT yoao_learning_v1.register_trainer_plugin("
                        "CAST(:payload AS jsonb))"
                    ),
                    {"payload": json.dumps(payload, ensure_ascii=False)},
                )
        except DBAPIError as exc:
            raise _translate_db_error(exc) from exc
        assert isinstance(raw, dict)
        return TrainerPluginRecord.model_validate(raw)

    async def qualify_plugin(self, payload: dict[str, Any]) -> TrainerPluginRecord:
        await self._flush_if_needed()
        try:
            async with self._db.begin_nested():
                raw = await self._db.scalar(
                    text(
                        "SELECT yoao_learning_v1.qualify_trainer_plugin("
                        "CAST(:payload AS jsonb))"
                    ),
                    {"payload": json.dumps(payload, ensure_ascii=False)},
                )
        except DBAPIError as exc:
            raise _translate_db_error(exc) from exc
        assert isinstance(raw, dict)
        return TrainerPluginRecord.model_validate(raw)

    async def transition_plugin(self, payload: dict[str, Any]) -> TrainerPluginRecord:
        await self._flush_if_needed()
        try:
            async with self._db.begin_nested():
                raw = await self._db.scalar(
                    text(
                        "SELECT yoao_learning_v1.transition_trainer_plugin("
                        "CAST(:payload AS jsonb))"
                    ),
                    {"payload": json.dumps(payload, ensure_ascii=False)},
                )
        except DBAPIError as exc:
            raise _translate_db_error(exc) from exc
        assert isinstance(raw, dict)
        return TrainerPluginRecord.model_validate(raw)

    async def enqueue_trial_job(self, payload: dict[str, Any]) -> dict[str, Any]:
        await self._flush_if_needed()
        try:
            async with self._db.begin_nested():
                raw = await self._db.scalar(
                    text(
                        "SELECT yoao_learning_v1.enqueue_trainer_trial_job("
                        "CAST(:payload AS jsonb))"
                    ),
                    {"payload": json.dumps(payload, ensure_ascii=False)},
                )
        except DBAPIError as exc:
            raise _translate_db_error(exc) from exc
        assert isinstance(raw, dict)
        return raw

    async def get_trial_job(self, trial_id: uuid.UUID) -> dict[str, Any] | None:
        await self._flush_if_needed()
        raw = await self._db.scalar(
            text("SELECT yoao_learning_v1.get_trainer_trial_job(:trial_id)"),
            {"trial_id": trial_id},
        )
        return raw if isinstance(raw, dict) else None

    async def list_trial_jobs(
        self, *, plugin_id: str | None = None, limit: int = 20
    ) -> list[dict[str, Any]]:
        await self._flush_if_needed()
        raw = await self._db.scalar(
            text("SELECT yoao_learning_v1.list_trainer_trial_jobs(:plugin_id, :limit)"),
            {"plugin_id": plugin_id, "limit": limit},
        )
        return list(raw) if isinstance(raw, list) else []

    async def cancel_trial_job(self, trial_id: uuid.UUID) -> dict[str, Any]:
        await self._flush_if_needed()
        try:
            async with self._db.begin_nested():
                raw = await self._db.scalar(
                    text("SELECT yoao_learning_v1.cancel_trainer_trial_job(:trial_id)"),
                    {"trial_id": trial_id},
                )
        except DBAPIError as exc:
            raise _translate_db_error(exc) from exc
        assert isinstance(raw, dict)
        return raw

    async def claim_trial_job(self, payload: dict[str, Any]) -> dict[str, Any]:
        await self._flush_if_needed()
        try:
            async with self._db.begin_nested():
                raw = await self._db.scalar(
                    text(
                        "SELECT yoao_learning_v1.claim_trainer_trial_job("
                        "CAST(:payload AS jsonb))"
                    ),
                    {"payload": json.dumps(payload, ensure_ascii=False)},
                )
        except DBAPIError as exc:
            raise _translate_db_error(exc) from exc
        assert isinstance(raw, dict)
        return raw

    async def heartbeat_trial_job(self, payload: dict[str, Any]) -> dict[str, Any]:
        await self._flush_if_needed()
        try:
            async with self._db.begin_nested():
                raw = await self._db.scalar(
                    text(
                        "SELECT yoao_learning_v1.heartbeat_trainer_trial_job("
                        "CAST(:payload AS jsonb))"
                    ),
                    {"payload": json.dumps(payload, ensure_ascii=False)},
                )
        except DBAPIError as exc:
            raise _translate_db_error(exc) from exc
        assert isinstance(raw, dict)
        return raw

    async def finish_trial_job(self, payload: dict[str, Any]) -> dict[str, Any]:
        await self._flush_if_needed()
        try:
            async with self._db.begin_nested():
                raw = await self._db.scalar(
                    text(
                        "SELECT yoao_learning_v1.finish_trainer_trial_job("
                        "CAST(:payload AS jsonb))"
                    ),
                    {"payload": json.dumps(payload, ensure_ascii=False)},
                )
        except DBAPIError as exc:
            raise _translate_db_error(exc) from exc
        assert isinstance(raw, dict)
        return raw

    async def recover_trial_job(self, payload: dict[str, Any]) -> dict[str, Any]:
        await self._flush_if_needed()
        try:
            async with self._db.begin_nested():
                raw = await self._db.scalar(
                    text(
                        "SELECT yoao_learning_v1.recover_trainer_trial_job("
                        "CAST(:payload AS jsonb))"
                    ),
                    {"payload": json.dumps(payload, ensure_ascii=False)},
                )
        except DBAPIError as exc:
            raise _translate_db_error(exc) from exc
        assert isinstance(raw, dict)
        return raw

    async def list_approved_local_artifacts(
        self, *, node_id: str | None = None, resource_id: str | None = None
    ) -> list[dict[str, Any]]:
        await self._flush_if_needed()
        raw = await self._db.scalar(
            text(
                "SELECT yoao_learning_v1.list_approved_local_trainer_artifacts("
                ":node_id, :resource_id)"
            ),
            {"node_id": node_id, "resource_id": resource_id},
        )
        return list(raw) if isinstance(raw, list) else []
