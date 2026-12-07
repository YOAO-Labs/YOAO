"""Application commands for associating recognized training versions with task datasets."""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import aliased

from app.db.models.project import Project
from app.services.workspace_read_relations import project_facts


async def list_project_ids(db, *, project_id=None, after=None):
    project = aliased(Project, project_facts(), adapt_on_names=True)
    statement = select(project.id).order_by(project.id).limit(100)
    if project_id is not None:
        statement = statement.where(project.id == project_id)
    elif after is not None:
        statement = statement.where(project.id > after)
    return list(await db.scalars(statement))
