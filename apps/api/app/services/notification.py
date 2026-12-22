"""NotificationService: 写表 + Redis Pub/Sub 推送。

频道命名 `notify:{user_id}`，消息体 = NotificationOut JSON。
WS 端订阅同名频道把消息直送到登录会话；同时表里有持久化记录，
WS 断线 / 多端登录 / 离线场景都能从 GET /notifications 拉到。
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any

from sqlalchemy import (
    String,
    Text,
    and_,
    case,
    cast,
    column,
    delete,
    exists,
    func,
    literal,
    or_,
    select,
    table,
    tuple_,
    union,
    update,
)
from sqlalchemy.dialects.postgresql import (
    ARRAY as PG_ARRAY,
    JSONB,
    UUID as PG_UUID,
    insert as pg_insert,
)
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.core.cursor import (
    CursorSortField,
    decode_cursor_raw,
    encode_cursor,
    parse_cursor_datetime,
    parse_cursor_uuid,
    should_include_total,
    slice_cursor_page,
)
from app.db.models.async_job import AsyncJob
from app.db.models.notification import Notification
from app.db.models.notification_preference import NotificationPreference
from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.user import User
from app.modules.notifications.channel_contract import project_external_envelope_data
from app.modules.notifications.channel_store_postgres import (
    NotificationChannelStorePostgresData,
)
from app.modules.notifications.delivery_read import (
    GLOBAL_ASYNC_JOB_KINDS,
    KNOWN_ASYNC_JOB_KINDS,
    PRIVATE_MIGRATION_JOB_KINDS,
    NotificationDeliveryReadPolicy,
    Pair,
)
from app.modules.notifications.preferences_policy import (
    KNOWN_NOTIFICATION_TYPES,
    default_toast_for,
    is_external_deliverable,
    is_valid_external_channel_id,
)
from app.modules.notifications.publication import NotificationPublicationManager
from app.modules.notifications.redis_pubsub import (
    channel_for,
    publish_json as _publish_json,
)
from app.services.notification_publication import publish_notification_request


log = logging.getLogger(__name__)

_INBOX_CURSOR_ORDER = (CursorSortField("created_at", "desc"),)
_VALID_ACTOR_ROLES = ("super_admin", "project_admin", "employee", "viewer")
_VALID_MEMBER_ROLES = ("annotator", "reviewer", "viewer")
_JOB_TARGET_TYPES = ("export", "async_job")
_UUID_REGEX = (
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
    r"[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)

_NOTIFICATION_DELIVERY_OUTBOX = table(
    "notification_delivery_outbox",
    column("notification_id", PG_UUID(as_uuid=True)),
    column("operation_id", PG_UUID(as_uuid=True)),
    column("recipient_id", PG_UUID(as_uuid=True)),
    column("notification_type", String(60)),
    schema="public",
)


@dataclass(frozen=True, slots=True)
class NotificationInboxPage:
    items: list[Notification]
    next_cursor: str | None
    has_more: bool
    total: int | None
    unread: int


def _extract_payload_uuid(payload: dict | None, key: str) -> uuid.UUID | None:
    if not isinstance(payload, dict):
        return None
    raw = payload.get(key)
    if raw is None:
        return None
    try:
        return uuid.UUID(str(raw))
    except (TypeError, ValueError):
        return None


def _job_scope_project_id_expr():
    return func.coalesce(AsyncJob.project_id, AsyncJob.retained_project_id)


def _payload_project_id_expr():
    raw_project_id = Notification.payload.op("->>")("project_id")
    return case(
        (
            and_(
                raw_project_id.is_not(None),
                raw_project_id.op("~")(_UUID_REGEX),
            ),
            cast(raw_project_id, PG_UUID(as_uuid=True)),
        ),
        else_=None,
    )


def _effective_job_project_id_expr():
    return case(
        (AsyncJob.id.is_not(None), _job_scope_project_id_expr()),
        else_=_payload_project_id_expr(),
    )


def _effective_async_job_kind_expr():
    payload_kind = Notification.payload.op("->>")("kind")
    return case(
        (AsyncJob.id.is_not(None), AsyncJob.kind),
        (payload_kind.in_(KNOWN_ASYNC_JOB_KINDS), payload_kind),
        else_=None,
    )


def _is_migration_inventory_expr():
    effective_kind = _effective_async_job_kind_expr()
    return and_(
        Notification.target_type == "async_job",
        effective_kind.is_not(None),
        effective_kind.in_(PRIVATE_MIGRATION_JOB_KINDS),
    )


def _known_job_scope_expr():
    job_scope_project_id = _job_scope_project_id_expr()
    effective_job_project_id = _effective_job_project_id_expr()
    effective_kind = _effective_async_job_kind_expr()
    return or_(
        Notification.target_type.notin_(_JOB_TARGET_TYPES),
        and_(
            Notification.target_type == "export",
            or_(
                and_(
                    AsyncJob.id.is_not(None),
                    AsyncJob.kind == "export",
                    job_scope_project_id.is_not(None),
                ),
                and_(
                    AsyncJob.id.is_(None),
                    _payload_project_id_expr().is_not(None),
                ),
            ),
        ),
        and_(
            Notification.target_type == "async_job",
            effective_kind.is_not(None),
            or_(
                effective_kind.in_(PRIVATE_MIGRATION_JOB_KINDS),
                effective_job_project_id.is_not(None),
                effective_kind.in_(GLOBAL_ASYNC_JOB_KINDS),
            ),
        ),
    )


class _SqlAlchemyDeliveryReadData:
    """Direct async SQLAlchemy implementation of NotificationDeliveryReadData."""

    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    async def job_scopes(
        self, job_ids: set[uuid.UUID]
    ) -> list[tuple[uuid.UUID, uuid.UUID | None, str]]:
        if not job_ids:
            return []
        result = await self.db.execute(
            select(
                AsyncJob.id,
                _job_scope_project_id_expr().label("scope_project_id"),
                AsyncJob.kind,
            ).where(AsyncJob.id.in_(job_ids))
        )
        return [(row[0], row[1], row[2]) for row in result.all()]

    async def member_pairs(self, pairs: set[Pair]) -> set[Pair]:
        if not pairs:
            return set()
        result = await self.db.execute(
            select(ProjectMember.project_id, ProjectMember.user_id)
            .join(User, User.id == ProjectMember.user_id)
            .where(
                tuple_(ProjectMember.project_id, ProjectMember.user_id).in_(pairs),
                User.is_active.is_(True),
                User.role.in_(_VALID_ACTOR_ROLES),
                ProjectMember.role.in_(_VALID_MEMBER_ROLES),
                or_(User.role != "viewer", ProjectMember.role == "viewer"),
            )
        )
        return {(row[0], row[1]) for row in result.all()}

    async def reviewer_pairs(self, pairs: set[Pair]) -> set[Pair]:
        if not pairs:
            return set()
        result = await self.db.execute(
            select(ProjectMember.project_id, ProjectMember.user_id)
            .join(User, User.id == ProjectMember.user_id)
            .where(
                tuple_(ProjectMember.project_id, ProjectMember.user_id).in_(pairs),
                User.is_active.is_(True),
                User.role.in_(("super_admin", "project_admin", "employee")),
                ProjectMember.role == "reviewer",
            )
        )
        return {(row[0], row[1]) for row in result.all()}

    async def owner_pairs(self, pairs: set[Pair]) -> set[Pair]:
        if not pairs:
            return set()
        result = await self.db.execute(
            select(Project.id, User.id)
            .join(User, User.id == Project.owner_id)
            .where(
                tuple_(Project.id, User.id).in_(pairs),
                User.is_active.is_(True),
                User.role.in_(("super_admin", "project_admin")),
            )
        )
        return {(row[0], row[1]) for row in result.all()}

    async def super_pairs(self, pairs: set[Pair]) -> set[Pair]:
        if not pairs:
            return set()
        project_ids = {project_id for project_id, _ in pairs}
        user_ids = {user_id for _, user_id in pairs}
        live_projects = set(
            (
                await self.db.scalars(
                    select(Project.id).where(Project.id.in_(project_ids))
                )
            ).all()
        )
        if not live_projects:
            return set()
        active_supers = await self.global_super_admins(user_ids)
        if not active_supers:
            return set()
        return {
            (project_id, user_id)
            for project_id, user_id in pairs
            if project_id in live_projects and user_id in active_supers
        }

    async def global_super_admins(self, user_ids: set[uuid.UUID]) -> set[uuid.UUID]:
        if not user_ids:
            return set()
        result = await self.db.scalars(
            select(User.id).where(
                User.id.in_(user_ids),
                User.is_active.is_(True),
                User.role == "super_admin",
            )
        )
        return set(result.all())


class NotificationService:
    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    async def _is_in_app_muted(self, user_id: uuid.UUID, type: str) -> bool:
        """查 notification_preferences；channels.in_app=False 表示用户已静音此 type。
        无记录默认 in_app=True（现网用户向后兼容）。"""
        channels = await self.db.scalar(
            select(NotificationPreference.channels).where(
                NotificationPreference.user_id == user_id,
                NotificationPreference.type == type,
            )
        )
        if not isinstance(channels, dict) or "in_app" not in channels:
            return False
        return not bool(channels["in_app"])

    async def get_preferences(self, user_id: uuid.UUID) -> list[dict[str, Any]]:
        rows = (
            await self.db.execute(
                select(
                    NotificationPreference.type, NotificationPreference.channels
                ).where(NotificationPreference.user_id == user_id)
            )
        ).all()
        by_type = {row[0]: row[1] for row in rows if isinstance(row[1], dict)}

        channels = await NotificationChannelStorePostgresData(self.db).list_channels(
            include_retired=False
        )
        channel_ids = sorted(
            ch["channel_id"]
            for ch in channels
            if isinstance(ch, dict)
            and isinstance(ch.get("channel_id"), str)
            and ch.get("status") in ("active", "disabled")
        )

        items: list[dict[str, Any]] = []
        for notification_type in KNOWN_NOTIFICATION_TYPES:
            stored = by_type.get(notification_type)
            in_app = (
                bool(stored["in_app"])
                if stored is not None and "in_app" in stored
                else True
            )
            email = (
                bool(stored["email"])
                if stored is not None and "email" in stored
                else False
            )
            toast_raw = stored.get("toast") if stored is not None else None
            toast = (
                toast_raw
                if type(toast_raw) is bool
                else default_toast_for(notification_type)
            )
            if is_external_deliverable(notification_type):
                stored_ext = (
                    stored.get("external")
                    if stored is not None and isinstance(stored.get("external"), dict)
                    else {}
                )
                external_channels = {
                    ch_id: (
                        stored_ext[ch_id]
                        if type(stored_ext.get(ch_id)) is bool
                        else False
                    )
                    for ch_id in channel_ids
                }
            else:
                external_channels = {}
            items.append(
                {
                    "type": notification_type,
                    "in_app": in_app,
                    "email": email,
                    "toast": toast,
                    "external_channels": external_channels,
                }
            )
        return items

    async def patch_preference(
        self,
        user_id: uuid.UUID,
        notification_type: str,
        patch: Mapping[str, bool] | None = None,
        *,
        external_channels: Mapping[str, bool] | None = None,
    ) -> None:
        if notification_type not in KNOWN_NOTIFICATION_TYPES:
            raise ValueError(f"unknown notification type: {notification_type}")
        patch_dict = dict(patch) if patch else {}
        ext_dict = dict(external_channels) if external_channels else {}
        if not patch_dict and not ext_dict:
            raise ValueError(
                "at least one of in_app, toast, or external_channels is required"
            )
        for key, value in patch_dict.items():
            if key not in ("in_app", "toast") or type(value) is not bool:
                raise ValueError(f"invalid notification preference patch key: {key}")

        if ext_dict:
            store = NotificationChannelStorePostgresData(self.db)
            deliverable = is_external_deliverable(notification_type)
            for ch_id, enabled in ext_dict.items():
                if not is_valid_external_channel_id(ch_id) or type(enabled) is not bool:
                    raise ValueError(f"invalid external channel preference: {ch_id}")
                if not deliverable and enabled is True:
                    raise ValueError(
                        f"notification type {notification_type} does not support external channel delivery"
                    )
                channel = await store.get_channel(ch_id)
                if channel is None or channel.get("status") not in (
                    "active",
                    "disabled",
                ):
                    raise ValueError(f"unknown notification channel: {ch_id}")

        initial_channels: dict[str, Any] = {
            "in_app": True,
            "email": False,
            "toast": default_toast_for(notification_type),
            **patch_dict,
        }
        if ext_dict:
            initial_channels["external"] = ext_dict

        patch_expr = literal(patch_dict, type_=JSONB)
        if ext_dict:
            ext_expr = literal(ext_dict, type_=JSONB)
            existing_ext = NotificationPreference.channels.op("->")("external")
            merged_ext = case(
                (
                    func.jsonb_typeof(existing_ext) == "object",
                    existing_ext.op("||")(ext_expr),
                ),
                else_=ext_expr,
            )
            merged_channels = func.jsonb_set(
                NotificationPreference.channels.op("||")(patch_expr),
                cast(literal(["external"], type_=PG_ARRAY(Text)), PG_ARRAY(Text)),
                merged_ext,
                True,
            )
        else:
            merged_channels = NotificationPreference.channels.op("||")(patch_expr)

        stmt = (
            pg_insert(NotificationPreference)
            .values(
                user_id=user_id,
                type=notification_type,
                channels=initial_channels,
            )
            .on_conflict_do_update(
                index_elements=[
                    NotificationPreference.user_id,
                    NotificationPreference.type,
                ],
                set_={
                    "channels": merged_channels,
                    "updated_at": func.now(),
                },
            )
        )
        await self.db.execute(stmt)

    async def notification_by_id(
        self, notification_id: uuid.UUID
    ) -> Notification | None:
        return await self.db.get(Notification, notification_id)

    async def terminal_notification_exists(
        self,
        user_id: uuid.UUID,
        type: str,
        target_id: uuid.UUID,
    ) -> bool:
        existing = await self.db.scalar(
            select(Notification.id)
            .where(
                Notification.user_id == user_id,
                Notification.type == type,
                Notification.target_type == "async_job",
                Notification.target_id == target_id,
            )
            .limit(1)
        )
        return existing is not None

    async def _enqueue_external_channels(
        self,
        *,
        operation_id: uuid.UUID,
        notification_id: uuid.UUID | None,
        recipient_id: uuid.UUID,
        notification_type: str,
        target_type: str,
        target_id: uuid.UUID,
        project_id: uuid.UUID | None,
        task_id: uuid.UUID | None,
        payload: dict,
    ) -> None:
        if not is_external_deliverable(notification_type):
            return
        if (
            target_type == "async_job"
            and payload.get("kind") in PRIVATE_MIGRATION_JOB_KINDS
        ):
            return
        eff_project_id = project_id or _extract_payload_uuid(payload, "project_id")
        eff_task_id = task_id or (
            target_id
            if target_type == "task"
            else _extract_payload_uuid(payload, "task_id")
        )
        envelope_data = project_external_envelope_data(
            notification_type=notification_type,
            notification_id=notification_id,
            target_type=target_type,
            target_id=target_id,
            project_id=eff_project_id,
            task_id=eff_task_id,
            payload=payload,
        )
        request: dict[str, object] = {
            "operation_id": str(operation_id),
            "recipient_id": str(recipient_id),
            "notification_type": notification_type,
            "target_type": target_type,
            "target_id": str(target_id),
            "envelope_data": envelope_data,
        }
        if notification_id is not None:
            request["notification_id"] = str(notification_id)
        if eff_project_id is not None:
            request["project_id"] = str(eff_project_id)
        if eff_task_id is not None:
            request["task_id"] = str(eff_task_id)
        await NotificationChannelStorePostgresData(self.db).enqueue_deliveries(request)

    async def notify(
        self,
        *,
        user_id: uuid.UUID,
        type: str,
        target_type: str,
        target_id: uuid.UUID,
        payload: dict | None = None,
        defer_publish: bool = True,
        operation_id: uuid.UUID | None = None,
        project_id: uuid.UUID | None = None,
        task_id: uuid.UUID | None = None,
    ) -> Notification | None:
        """Write one notification; publication defaults to deferred.

        Publishing before the enclosing transaction commits is unsafe: the WS
        delivery gate re-reads the row through a separate session and cannot see
        an uncommitted row, which permanently drops the one real-time delivery.
        By default the row is returned unpublished; call :meth:`publish_committed`
        after ``db.commit()``.  Passing ``defer_publish=False`` restores the
        legacy immediate publish and is only correct when the row is already
        committed or the caller never commits afterwards.
        """
        notification_payload = payload or {}
        muted = await self._is_in_app_muted(user_id, type)

        row: Notification | None = None
        notification_id: uuid.UUID | None = None
        if not muted:
            notification_id = uuid.uuid4()
            row = Notification(
                id=notification_id,
                user_id=user_id,
                type=type,
                target_type=target_type,
                target_id=target_id,
                payload=notification_payload,
            )
            self.db.add(row)
            await self.db.flush()

        await self._enqueue_external_channels(
            operation_id=operation_id or notification_id or uuid.uuid4(),
            notification_id=notification_id,
            recipient_id=user_id,
            notification_type=type,
            target_type=target_type,
            target_id=target_id,
            project_id=project_id,
            task_id=task_id,
            payload=notification_payload,
        )

        if row is not None and not defer_publish:
            await self.publish_committed([row])
        return row

    async def notify_terminal(
        self,
        *,
        user_id: uuid.UUID,
        type: str,
        target_id: uuid.UUID,
        payload: dict,
    ) -> Notification | None:
        """Append a terminal notice and its delivery handoff in the caller transaction."""
        if self.db.autoflush:
            await self.db.flush()
        connection = await self.db.connection()
        row: Notification | None = None
        async with connection.begin_nested():
            with self.db.no_autoflush:
                existing = await self.db.scalar(
                    select(Notification.id)
                    .where(
                        Notification.user_id == user_id,
                        Notification.type == type,
                        Notification.target_type == "async_job",
                        Notification.target_id == target_id,
                    )
                    .limit(1)
                )
                existing_external = await NotificationChannelStorePostgresData(
                    self.db
                ).has_terminal_delivery(user_id, type, target_id)
            if existing is not None or existing_external:
                return None

            muted = await self._is_in_app_muted(user_id, type)
            notification_id: uuid.UUID | None = None
            if not muted:
                lock_key = (
                    f"aap-dataset-import-notification:{user_id}:{type}:{target_id}"
                )
                await self.db.execute(
                    select(
                        func.pg_advisory_xact_lock(func.hashtextextended(lock_key, 0))
                    )
                )
                with self.db.no_autoflush:
                    existing_after_lock = await self.db.scalar(
                        select(Notification.id)
                        .where(
                            Notification.user_id == user_id,
                            Notification.type == type,
                            Notification.target_type == "async_job",
                            Notification.target_id == target_id,
                        )
                        .limit(1)
                    )
                if existing_after_lock is not None:
                    return None
                notification_id = uuid.uuid4()
                row = Notification(
                    id=notification_id,
                    user_id=user_id,
                    type=type,
                    target_type="async_job",
                    target_id=target_id,
                    payload=payload,
                )
                self.db.add(row)
                await self.db.flush()
                await self.db.execute(
                    _NOTIFICATION_DELIVERY_OUTBOX.insert().values(
                        notification_id=notification_id,
                        operation_id=target_id,
                        recipient_id=user_id,
                        notification_type=type,
                    )
                )

            await self._enqueue_external_channels(
                operation_id=target_id,
                notification_id=notification_id,
                recipient_id=user_id,
                notification_type=type,
                target_type="async_job",
                target_id=target_id,
                project_id=_extract_payload_uuid(payload, "project_id"),
                task_id=None,
                payload=payload,
            )

        return row

    async def notify_many(
        self,
        *,
        user_ids: list[uuid.UUID],
        type: str,
        target_type: str,
        target_id: uuid.UUID,
        payload: dict | None = None,
        defer_publish: bool = True,
        operation_id: uuid.UUID | None = None,
        project_id: uuid.UUID | None = None,
        task_id: uuid.UUID | None = None,
    ) -> list[Notification]:
        """Write a de-duplicated fan-out, publishing once for the whole batch.

        Rows are always written with ``defer_publish=True`` internally so the
        delivery re-authorization runs once per fan-out instead of once per row.
        Publication defaults to deferred: collect the returned rows and call
        :meth:`publish_committed` after ``db.commit()`` so the WS gate can see
        the committed rows (see :meth:`notify`).
        """

        batch_operation_id = operation_id or uuid.uuid4()
        out: list[Notification] = []
        seen: set[uuid.UUID] = set()
        for uid in user_ids:
            if uid in seen:
                continue
            seen.add(uid)
            row = await self.notify(
                user_id=uid,
                type=type,
                target_type=target_type,
                target_id=target_id,
                payload=payload,
                defer_publish=True,
                operation_id=batch_operation_id,
                project_id=project_id,
                task_id=task_id,
            )
            if row is not None:
                out.append(row)
        if not defer_publish and out:
            await self.publish_committed(out)
        return out

    def _delivery_policy(self) -> NotificationDeliveryReadPolicy:
        return NotificationDeliveryReadPolicy(_SqlAlchemyDeliveryReadData(self.db))

    async def _resolve_delivery_scopes(
        self, rows: list[Notification]
    ) -> list[tuple[bool, uuid.UUID | None, bool]]:
        return await self._delivery_policy().resolve_scopes(rows)

    async def _allowed_delivery_indices(
        self,
        rows: list[Notification],
        scopes: list[tuple[bool, uuid.UUID | None, bool]],
    ) -> set[int]:
        return await self._delivery_policy().allowed_indices(rows, scopes)

    def _publication_manager(self) -> NotificationPublicationManager:
        policy = self._delivery_policy()
        data = SimpleNamespace(
            notification_by_id=self.notification_by_id,
            resolve_scopes=policy.resolve_scopes,
            authorization_facts=policy.authorization_facts,
        )

        async def transport(request):
            return await publish_notification_request(request, embedded=_publish)

        return NotificationPublicationManager(data, transport, logger=log)

    async def notification_deliverable(
        self,
        notification_id: uuid.UUID,
        user_id: uuid.UUID,
        *,
        include_migration_inventory: bool = True,
    ) -> bool:
        """Whether an already-stored row may still be pushed to ``user_id``.

        Used by the notification socket to drop a restricted message whose
        project access was revoked after the row was published to Redis, without
        disconnecting unrelated deliveries.
        """

        row = await self.notification_by_id(notification_id)
        if row is None or row.user_id != user_id:
            return False
        try:
            if not include_migration_inventory and row.target_type == "async_job":
                kind = await self.db.scalar(
                    select(AsyncJob.kind).where(AsyncJob.id == row.target_id)
                )
                if (
                    kind
                    or (
                        row.payload.get("kind")
                        if isinstance(row.payload, dict)
                        else None
                    )
                ) in PRIVATE_MIGRATION_JOB_KINDS:
                    return False
            policy = self._delivery_policy()
            scopes = await policy.resolve_scopes([row])
            allowed = await policy.allowed_indices([row], scopes)
        except Exception:
            log.exception(
                "notification delivery recheck failed notification=%s", notification_id
            )
            return False
        return 0 in allowed

    async def publish_committed(self, notifications: Iterable[Notification]) -> None:
        """Best-effort publish for rows whose enclosing transaction committed.

        This method deliberately does not commit, enqueue, or retain state.  The
        caller owns the request-local collection and invokes it only after a
        successful business ``commit``.  A Redis failure is logged per row and can
        never turn an already committed write into a failed request.

        Project-scoped rows are re-authorized against current project access, so
        losing a membership stops future restricted deliveries for that project
        while unrelated notifications still publish.  Export deliveries require
        the export capability, not mere membership.
        """
        await self._publication_manager().publish_committed(notifications)

    async def publish_by_id(self, notification_id: uuid.UUID) -> bool:
        """Publish one committed row, propagating transport failures to its relay.

        Missing rows and rows no longer authorized are safe no-ops. Unlike
        :meth:`publish_committed`, a Redis error is raised so a durable delivery
        lease is not acknowledged before publication is accepted.
        """
        return await self._publication_manager().publish_by_id(notification_id)

    async def publish_sync(self, user_id: uuid.UUID, *, reason: str) -> None:
        """Best-effort ``notifications.sync`` publication for a committed change.

        Handlers call this only after their business transaction committed and
        only when the operation changed rows, so another session that receives
        the event always observes committed state. Publication failures are
        logged and never turn the already committed request into a failure.
        """
        await self._publication_manager().publish_sync(user_id, reason=reason)

    async def _load_actor(
        self, user_id: uuid.UUID
    ) -> tuple[uuid.UUID, str, bool] | None:
        row = (
            await self.db.execute(
                select(User.id, User.role, User.is_active).where(User.id == user_id)
            )
        ).one_or_none()
        if row is None:
            return None
        return (row[0], row[1], bool(row[2]))

    def _visible_inbox_conditions(
        self,
        actor_id: uuid.UUID,
        actor_role: str,
        actor_is_active: bool,
        *,
        include_migration_inventory: bool,
    ) -> list[Any]:
        effective_job_project_id = _effective_job_project_id_expr()
        effective_kind = _effective_async_job_kind_expr()
        is_migration_inventory = _is_migration_inventory_expr()
        conditions: list[Any] = [
            Notification.user_id == actor_id,
            _known_job_scope_expr(),
        ]
        allow_migration_inventory = (
            include_migration_inventory
            and actor_is_active
            and actor_role == "super_admin"
        )
        if not allow_migration_inventory:
            conditions.append(func.coalesce(is_migration_inventory, False).is_(False))

        if actor_role == "super_admin":
            conditions.append(
                or_(
                    effective_job_project_id.is_(None),
                    exists(
                        select(literal(1)).where(Project.id == effective_job_project_id)
                    ),
                )
            )
            return conditions

        effective_project_text = case(
            (
                Notification.target_type.in_(_JOB_TARGET_TYPES),
                cast(effective_job_project_id, String),
            ),
            else_=Notification.payload.op("->>")("project_id"),
        )
        is_restricted = or_(
            Notification.target_type == "export",
            and_(
                Notification.target_type == "async_job",
                or_(
                    effective_job_project_id.is_not(None),
                    effective_kind.is_(None),
                    effective_kind.notin_(GLOBAL_ASYNC_JOB_KINDS),
                ),
            ),
            and_(
                Notification.target_type.notin_(_JOB_TARGET_TYPES),
                Notification.payload.op("->>")("project_id").is_not(None),
            ),
        )
        requires_export = or_(
            Notification.target_type == "export",
            and_(
                Notification.target_type == "async_job",
                effective_kind == "export",
            ),
        )

        member_queries = []
        export_queries = []
        if actor_is_active and actor_role in _VALID_ACTOR_ROLES:
            if actor_role == "viewer":
                member_roles = ("viewer",)
            else:
                member_roles = _VALID_MEMBER_ROLES
            member_queries.append(
                select(cast(ProjectMember.project_id, String)).where(
                    ProjectMember.user_id == actor_id,
                    ProjectMember.role.in_(member_roles),
                )
            )
            if actor_role != "viewer":
                export_queries.append(
                    select(cast(ProjectMember.project_id, String)).where(
                        ProjectMember.user_id == actor_id,
                        ProjectMember.role == "reviewer",
                    )
                )
        if actor_role == "project_admin":
            owned_query = select(cast(Project.id, String)).where(
                Project.owner_id == actor_id
            )
            member_queries.append(owned_query)
            export_queries.append(owned_query)

        if member_queries:
            allowed_member_projects = (
                union(*member_queries) if len(member_queries) > 1 else member_queries[0]
            )
            conditions.append(
                or_(
                    func.coalesce(is_restricted, False).is_(False),
                    effective_project_text.in_(allowed_member_projects),
                )
            )
        else:
            conditions.append(func.coalesce(is_restricted, False).is_(False))

        if export_queries:
            allowed_export_projects = (
                union(*export_queries) if len(export_queries) > 1 else export_queries[0]
            )
            conditions.append(
                or_(
                    func.coalesce(requires_export, False).is_(False),
                    effective_project_text.in_(allowed_export_projects),
                )
            )
        else:
            conditions.append(func.coalesce(requires_export, False).is_(False))

        return conditions

    def _visible_inbox_from(self):
        return Notification.__table__.outerjoin(
            AsyncJob.__table__,
            and_(
                AsyncJob.id == Notification.target_id,
                Notification.target_type.in_(_JOB_TARGET_TYPES),
            ),
        )

    async def list_for_user(
        self,
        user_id: uuid.UUID,
        *,
        unread_only: bool = False,
        limit: int = 30,
        cursor: str | None = None,
        include_total: bool | None = None,
        include_migration_inventory: bool = True,
    ) -> NotificationInboxPage:
        cursor_created_at: datetime | None = None
        cursor_id: uuid.UUID | None = None
        if cursor is not None:
            decoded = decode_cursor_raw(cursor, expected_order=_INBOX_CURSOR_ORDER)
            cursor_created_at = parse_cursor_datetime(decoded.values.get("created_at"))
            cursor_id = parse_cursor_uuid(decoded.tie_id)

        need_total = should_include_total(cursor, include_total)
        actor = await self._load_actor(user_id)
        if actor is None:
            return NotificationInboxPage(
                items=[],
                next_cursor=None,
                has_more=False,
                total=0 if need_total else None,
                unread=0,
            )
        actor_id, actor_role, actor_is_active = actor
        base_conditions = self._visible_inbox_conditions(
            actor_id,
            actor_role,
            actor_is_active,
            include_migration_inventory=include_migration_inventory,
        )
        page_conditions = list(base_conditions)
        if unread_only:
            page_conditions.append(Notification.read_at.is_(None))
        if cursor_created_at is not None and cursor_id is not None:
            page_conditions.append(
                tuple_(Notification.created_at, Notification.id)
                < tuple_(cursor_created_at, cursor_id)
            )

        rows = list(
            (
                await self.db.scalars(
                    select(Notification)
                    .select_from(self._visible_inbox_from())
                    .where(*page_conditions)
                    .order_by(Notification.created_at.desc(), Notification.id.desc())
                    .limit(limit + 1)
                )
            ).all()
        )
        sliced = slice_cursor_page(
            rows,
            limit,
            lambda item: encode_cursor(
                order=_INBOX_CURSOR_ORDER,
                values={"created_at": item.created_at},
                tie_id=item.id,
            ),
        )
        total: int | None = None
        if need_total:
            total = int(
                await self.db.scalar(
                    select(func.count(Notification.id))
                    .select_from(self._visible_inbox_from())
                    .where(*base_conditions)
                )
                or 0
            )
        unread = int(
            await self.db.scalar(
                select(func.count(Notification.id))
                .select_from(self._visible_inbox_from())
                .where(*base_conditions, Notification.read_at.is_(None))
            )
            or 0
        )
        return NotificationInboxPage(
            items=sliced.items,
            next_cursor=sliced.next_cursor,
            has_more=sliced.has_more,
            total=total,
            unread=unread,
        )

    async def unread_count(
        self,
        user_id: uuid.UUID,
        *,
        include_migration_inventory: bool = True,
    ) -> int:
        actor = await self._load_actor(user_id)
        if actor is None:
            return 0
        actor_id, actor_role, actor_is_active = actor
        base_conditions = self._visible_inbox_conditions(
            actor_id,
            actor_role,
            actor_is_active,
            include_migration_inventory=include_migration_inventory,
        )
        return int(
            await self.db.scalar(
                select(func.count(Notification.id))
                .select_from(self._visible_inbox_from())
                .where(*base_conditions, Notification.read_at.is_(None))
            )
            or 0
        )

    async def _is_active_super_admin(self, user_id: uuid.UUID) -> bool:
        role = await self.db.scalar(
            select(User.role).where(User.id == user_id, User.is_active.is_(True))
        )
        return role == "super_admin"

    def _eligible_mutation_ids(
        self,
        user_id: uuid.UUID,
        *,
        allow_migration_inventory: bool,
        extra_conditions: Iterable[Any] = (),
    ):
        conditions: list[Any] = [
            Notification.user_id == user_id,
            _known_job_scope_expr(),
        ]
        if not allow_migration_inventory:
            conditions.append(
                func.coalesce(_is_migration_inventory_expr(), False).is_(False)
            )
        conditions.extend(extra_conditions)
        return (
            select(Notification.id)
            .select_from(self._visible_inbox_from())
            .where(*conditions)
        )

    async def mark_read(
        self,
        user_id: uuid.UUID,
        notification_id: uuid.UUID,
        *,
        include_migration_inventory: bool = True,
    ) -> bool:
        """Mark one row read. The handler publishes ``reason=read`` after commit."""
        read_at = datetime.now(timezone.utc)
        allow_migration = include_migration_inventory and (
            await self._is_active_super_admin(user_id)
        )
        eligible = self._eligible_mutation_ids(
            user_id,
            allow_migration_inventory=allow_migration,
            extra_conditions=(
                Notification.id == notification_id,
                Notification.read_at.is_(None),
            ),
        )
        result = await self.db.execute(
            update(Notification)
            .where(Notification.id.in_(eligible))
            .values(read_at=read_at)
            .returning(Notification.id)
            .execution_options(synchronize_session="fetch")
        )
        return len(result.scalars().all()) == 1

    async def mark_all_read(
        self,
        user_id: uuid.UUID,
        *,
        include_migration_inventory: bool = True,
    ) -> int:
        """Mark all rows read. The handler publishes ``reason=read`` after commit."""
        read_at = datetime.now(timezone.utc)
        allow_migration = include_migration_inventory and (
            await self._is_active_super_admin(user_id)
        )
        eligible = self._eligible_mutation_ids(
            user_id,
            allow_migration_inventory=allow_migration,
            extra_conditions=(Notification.read_at.is_(None),),
        )
        result = await self.db.execute(
            update(Notification)
            .where(Notification.id.in_(eligible))
            .values(read_at=read_at)
            .returning(Notification.id)
            .execution_options(synchronize_session="fetch")
        )
        return len(result.scalars().all())

    async def delete_for_user(
        self,
        user_id: uuid.UUID,
        notification_id: uuid.UUID,
        *,
        include_migration_inventory: bool = True,
    ) -> bool:
        """Delete one row. The handler publishes ``reason=deleted`` after commit."""
        allow_migration = include_migration_inventory and (
            await self._is_active_super_admin(user_id)
        )
        eligible = self._eligible_mutation_ids(
            user_id,
            allow_migration_inventory=allow_migration,
            extra_conditions=(Notification.id == notification_id,),
        )
        result = await self.db.execute(
            delete(Notification)
            .where(Notification.id.in_(eligible))
            .returning(Notification.id)
            .execution_options(synchronize_session="fetch")
        )
        return len(result.scalars().all()) == 1

    async def clear_read(
        self,
        user_id: uuid.UUID,
        *,
        include_migration_inventory: bool = True,
    ) -> int:
        """Delete all read rows. The handler publishes ``reason=deleted`` after commit."""
        allow_migration = include_migration_inventory and (
            await self._is_active_super_admin(user_id)
        )
        eligible = self._eligible_mutation_ids(
            user_id,
            allow_migration_inventory=allow_migration,
            extra_conditions=(Notification.read_at.is_not(None),),
        )
        result = await self.db.execute(
            delete(Notification)
            .where(Notification.id.in_(eligible))
            .returning(Notification.id)
            .execution_options(synchronize_session="fetch")
        )
        return len(result.scalars().all())


async def _publish(*, user_id: uuid.UUID, message: dict) -> None:
    await _publish_json(
        settings.redis_url,
        channel=channel_for(user_id),
        message=message,
    )
