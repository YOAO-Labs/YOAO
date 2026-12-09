"""Public API-key management endpoints backed directly by SQLAlchemy."""

from __future__ import annotations

import asyncio
import secrets
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select, update
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.api_key import ApiKey, IdentityApiKeyUsage
from app.db.pg_errors import raise_for_pg_contention
from app.deps import get_current_principal, get_db
from app.modules.identity.contract import Principal
from app.modules.identity.security import hash_api_key
from app.schemas.api_key import ApiKeyCreate, ApiKeyCreated, ApiKeyOut, ApiKeyUpdate

router = APIRouter()


def _generate_plaintext_key() -> str:
    return f"ak_{secrets.token_urlsafe(24)}"


async def _lock_active_key(
    db: AsyncSession, *, key_id: uuid.UUID, user_id: uuid.UUID
) -> ApiKey:
    try:
        key = (
            await db.execute(
                select(ApiKey)
                .where(
                    ApiKey.id == key_id,
                    ApiKey.user_id == user_id,
                    ApiKey.revoked_at.is_(None),
                )
                .with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        raise_for_pg_contention(exc, detail="API key 正在被其他操作修改，请稍后重试")
        raise
    if key is None:
        raise HTTPException(status_code=404, detail="API key 不存在或已吊销")
    return key


def _serialize_key(key: ApiKey, last_used_at: datetime | None) -> ApiKeyOut:
    return ApiKeyOut(
        id=key.id,
        name=key.name,
        key_prefix=key.key_prefix,
        scopes=list(key.scopes),
        expires_at=key.expires_at,
        last_used_at=last_used_at,
        revoked_at=key.revoked_at,
        created_at=key.created_at,
    )


@router.get("", response_model=list[ApiKeyOut])
async def list_my_keys(
    principal: Principal = Depends(get_current_principal),
    db: AsyncSession = Depends(get_db),
):
    rows = (
        await db.execute(
            select(ApiKey, IdentityApiKeyUsage.last_used_at)
            .outerjoin(IdentityApiKeyUsage, IdentityApiKeyUsage.api_key_id == ApiKey.id)
            .where(ApiKey.user_id == principal.actor_id)
            .order_by(ApiKey.created_at.desc(), ApiKey.id.desc())
        )
    ).all()
    return [_serialize_key(key, last_used_at) for key, last_used_at in rows]


@router.post("", response_model=ApiKeyCreated, status_code=201)
async def create_my_key(
    data: ApiKeyCreate,
    principal: Principal = Depends(get_current_principal),
    db: AsyncSession = Depends(get_db),
):
    plaintext = _generate_plaintext_key()
    key_hash = await asyncio.to_thread(hash_api_key, plaintext)
    now = datetime.now(timezone.utc)
    expires_at = (
        now + timedelta(days=data.expires_in_days)
        if data.expires_in_days is not None
        else None
    )
    key = ApiKey(
        user_id=principal.actor_id,
        name=data.name,
        key_prefix=plaintext[:12],
        key_hash=key_hash,
        scopes=list(data.scopes),
        expires_at=expires_at,
    )
    db.add(key)
    await db.commit()
    await db.refresh(key)
    return ApiKeyCreated(**_serialize_key(key, None).model_dump(), plaintext=plaintext)


@router.patch("/{key_id}", response_model=ApiKeyOut)
async def update_my_key(
    key_id: uuid.UUID,
    data: ApiKeyUpdate,
    principal: Principal = Depends(get_current_principal),
    db: AsyncSession = Depends(get_db),
):
    key = await _lock_active_key(db, key_id=key_id, user_id=principal.actor_id)
    fields = data.model_fields_set
    if "name" in fields and data.name is not None:
        key.name = data.name
    if "scopes" in fields and data.scopes is not None:
        key.scopes = list(data.scopes)
    if "expires_in_days" in fields:
        key.expires_at = (
            datetime.now(timezone.utc) + timedelta(days=data.expires_in_days)
            if data.expires_in_days is not None
            else None
        )
    await db.commit()
    await db.refresh(key)
    last_used_at = await db.scalar(
        select(IdentityApiKeyUsage.last_used_at).where(
            IdentityApiKeyUsage.api_key_id == key.id
        )
    )
    return _serialize_key(key, last_used_at)


@router.post("/{key_id}/rotate", response_model=ApiKeyCreated)
async def rotate_my_key(
    key_id: uuid.UUID,
    principal: Principal = Depends(get_current_principal),
    db: AsyncSession = Depends(get_db),
):
    key = await _lock_active_key(db, key_id=key_id, user_id=principal.actor_id)
    plaintext = _generate_plaintext_key()
    key.key_prefix = plaintext[:12]
    key.key_hash = await asyncio.to_thread(hash_api_key, plaintext)
    await db.execute(
        update(IdentityApiKeyUsage)
        .where(IdentityApiKeyUsage.api_key_id == key.id)
        .values(last_used_at=None)
    )
    await db.commit()
    await db.refresh(key)
    return ApiKeyCreated(**_serialize_key(key, None).model_dump(), plaintext=plaintext)


@router.delete("/{key_id}", status_code=204)
async def revoke_my_key(
    key_id: uuid.UUID,
    principal: Principal = Depends(get_current_principal),
    db: AsyncSession = Depends(get_db),
):
    key = await _lock_active_key(db, key_id=key_id, user_id=principal.actor_id)
    key.revoked_at = datetime.now(timezone.utc)
    await db.commit()
