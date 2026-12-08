"""Direct SQLAlchemy reads for project templates."""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import HTTPException
from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.organization import OrganizationMember
from app.db.models.project_template import ProjectTemplate
from app.modules.workspace.configuration_policy import (
    ConfigurationPolicyError,
    assert_template_visible,
)
from app.services.identity_read_relations import account_profiles


def _serialize_template(
    template: ProjectTemplate, created_by_name: str | None
) -> dict[str, Any]:
    return {
        "id": template.id,
        "display_id": template.display_id,
        "name": template.name,
        "description": template.description,
        "type_label": template.type_label,
        "type_key": template.type_key,
        "data_type": template.data_type,
        "tool_bindings": template.tool_bindings,
        "label_config": template.label_config,
        "ai_enabled": template.ai_enabled,
        "sampling": template.sampling,
        "maximum_annotations": template.maximum_annotations,
        "show_overlap_first": template.show_overlap_first,
        "iou_dedup_threshold": template.iou_dedup_threshold,
        "box_threshold": template.box_threshold,
        "text_threshold": template.text_threshold,
        "rendering_config": template.rendering_config,
        "annotation_guide": template.annotation_guide,
        "scope": template.scope,
        "organization_id": template.organization_id,
        "created_by": template.created_by,
        "created_by_name": created_by_name,
        "source_project_id": template.source_project_id,
        "usage_count": template.usage_count,
        "created_at": template.created_at,
        "updated_at": template.updated_at,
    }


async def _actor_organization_ids(
    db: AsyncSession, actor_id: uuid.UUID
) -> list[uuid.UUID]:
    result = await db.execute(
        select(OrganizationMember.organization_id).where(
            OrganizationMember.user_id == actor_id
        )
    )
    return list(result.scalars().all())


async def execute_template_query(
    db: AsyncSession,
    *,
    operation: str,
    actor: Any,
    target_id: uuid.UUID | None = None,
    filters: dict[str, Any] | None = None,
    configuration_receipt: dict[str, Any] | None = None,
) -> Any:
    del configuration_receipt
    actor_role = getattr(actor.role, "value", actor.role)

    if operation == "list_templates":
        stmt = select(ProjectTemplate, account_profiles.c.name).outerjoin(
            account_profiles, account_profiles.c.id == ProjectTemplate.created_by
        )
        if actor_role != "super_admin":
            org_ids = await _actor_organization_ids(db, actor.id)
            visibility = [
                ProjectTemplate.scope == "public",
                and_(
                    ProjectTemplate.scope == "private",
                    ProjectTemplate.created_by == actor.id,
                ),
            ]
            if org_ids:
                visibility.append(
                    and_(
                        ProjectTemplate.scope == "organization",
                        ProjectTemplate.organization_id.in_(org_ids),
                    )
                )
            stmt = stmt.where(or_(*visibility))

        if filters:
            scope = filters.get("scope")
            type_keys = filters.get("type_key")
            search = filters.get("search")
            if scope:
                stmt = stmt.where(ProjectTemplate.scope == scope)
            if type_keys:
                stmt = stmt.where(ProjectTemplate.type_key.in_(type_keys))
            if search:
                stmt = stmt.where(ProjectTemplate.name.ilike(f"%{search}%"))

        rows = (
            await db.execute(stmt.order_by(ProjectTemplate.created_at.desc()))
        ).all()
        return [_serialize_template(tmpl, name) for tmpl, name in rows]

    if operation in ("get_template", "get_template_projection"):
        if target_id is None:
            raise HTTPException(status_code=404, detail="模板不存在")
        row = (
            await db.execute(
                select(ProjectTemplate, account_profiles.c.name)
                .outerjoin(
                    account_profiles,
                    account_profiles.c.id == ProjectTemplate.created_by,
                )
                .where(ProjectTemplate.id == target_id)
            )
        ).first()
        if row is None:
            if operation == "get_template_projection":
                return None
            raise HTTPException(status_code=404, detail="模板不存在")
        tmpl, creator_name = row
        if operation == "get_template":
            org_ids: list[uuid.UUID] = []
            if (
                actor_role != "super_admin"
                and tmpl.scope == "organization"
                and tmpl.organization_id is not None
            ):
                org_ids = await _actor_organization_ids(db, actor.id)
            try:
                assert_template_visible(
                    {
                        "scope": tmpl.scope,
                        "organization_id": tmpl.organization_id,
                        "created_by": tmpl.created_by,
                    },
                    {"id": actor.id, "role": actor_role},
                    org_ids,
                )
            except ConfigurationPolicyError as exc:
                raise HTTPException(
                    status_code=exc.status_code, detail=exc.detail
                ) from exc
        return _serialize_template(tmpl, creator_name)

    raise HTTPException(status_code=400, detail=f"未知模板查询操作: {operation}")
