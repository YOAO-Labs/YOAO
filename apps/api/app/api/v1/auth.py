from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.account_commands import execute_account, get_account_commands
from app.core.edition_guard import (
    is_personal_edition_active,
    require_team_edition,
)
from app.core.local_origin_guard import assert_local_request_origin_and_host
from app.core.password import validate_password_strength
from app.core.ratelimit import limiter
from app.deps import bearer_scheme, get_current_principal, get_db
from app.modules.identity.contract import Principal
from app.schemas.invitation import OpenRegisterRequest, RegisterResponse
from app.schemas.user import LoginRequest, Token, UserOut
from app.services import login_failed_counter
from app.services.captcha_service import verify_turnstile_token
from app.services.system_settings_service import SystemSettingsService
from app.services.recovery_service import (
    consume_email_verification_direct,
    consume_password_reset_direct,
    is_open_registration_enabled,
    register_open_direct,
    request_password_reset_direct,
    resend_email_verification_direct,
)
from app.services.personal_local_session import exchange_launch_bootstrap_token
from app.services.session_service import (
    login_direct,
    logout_all_direct,
    logout_direct,
    refresh_token_direct,
)

router = APIRouter()


class ForgotPasswordRequest(BaseModel):
    email: str = Field(min_length=3, max_length=255)
    captcha_token: str | None = Field(default=None, repr=False)

    @field_validator("email")
    @classmethod
    def _normalize(cls, v: str) -> str:
        return (v or "").strip().lower()


class ResetPasswordRequest(BaseModel):
    token: str = Field(min_length=1, repr=False)
    new_password: str = Field(min_length=8, max_length=128, repr=False)

    @field_validator("new_password")
    @classmethod
    def _strength(cls, v: str) -> str:
        errors = validate_password_strength(v)
        if errors:
            raise ValueError("; ".join(errors))
        return v


class VerifyEmailRequest(BaseModel):
    token: str = Field(min_length=1, repr=False)


class ResendVerificationRequest(BaseModel):
    email: str = Field(min_length=3, max_length=255)

    @field_validator("email")
    @classmethod
    def _normalize(cls, v: str) -> str:
        return (v or "").strip().lower()


class LocalSessionExchangeRequest(BaseModel):
    bootstrap_token: str = Field(min_length=16, max_length=2048, repr=False)


@router.post("/login", response_model=Token)
@limiter.limit("5/minute")
async def login(
    data: LoginRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    client_ip = request.client.host if request.client else ""
    window_seconds = await SystemSettingsService.get(db, "login_failed_window_seconds")
    captcha_threshold = await SystemSettingsService.get(db, "login_captcha_threshold")
    failed_before = await login_failed_counter.get_count(
        client_ip, window_seconds=window_seconds
    )
    if failed_before >= captcha_threshold:
        turnstile_enabled = await SystemSettingsService.get(db, "turnstile_enabled")
        captcha_verified = await verify_turnstile_token(
            data.captcha_token, client_ip, enabled=turnstile_enabled
        )
        if not captcha_verified:
            raise HTTPException(
                status_code=400,
                detail="captcha_required",
                headers={"X-Login-Failed-Count": str(failed_before)},
            )
    access_token = await login_direct(
        db,
        email=data.email,
        password=data.password,
        client_ip=client_ip,
        request=request,
    )
    return Token(access_token=access_token)


@router.post("/local-session/exchange", response_model=Token)
@limiter.limit("10/minute")
async def exchange_local_session(
    data: LocalSessionExchangeRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    """用仅本次启动可用的私有启动凭据换取常规短期认证会话。"""
    if "bootstrap_token" in request.query_params or "token" in request.query_params:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "bootstrap_token_in_url_forbidden",
                "message": "启动凭据不得通过 URL 查询参数传递",
            },
        )
    assert_local_request_origin_and_host(request)
    access_token = await exchange_launch_bootstrap_token(
        db,
        bootstrap_token=data.bootstrap_token,
        request=request,
    )
    return Token(access_token=access_token)


@router.get("/me", response_model=UserOut)
async def get_me(
    request: Request,
    _principal: Principal = Depends(get_current_principal),
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands=Depends(get_account_commands),
):
    from app.services.inference_project_availability import current_edition

    data = await execute_account(
        request, credentials, commands, "read_self_account", {}
    )
    account = dict(data["account"])
    account["edition"] = current_edition()
    return account


@router.post(
    "/forgot-password",
    status_code=202,
    dependencies=[Depends(require_team_edition)],
)
@limiter.limit("3/minute")
async def forgot_password(
    data: ForgotPasswordRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    turnstile_enabled = await SystemSettingsService.get(db, "turnstile_enabled")
    if not await verify_turnstile_token(
        data.captcha_token,
        request.client.host if request.client else None,
        enabled=turnstile_enabled,
    ):
        raise HTTPException(status_code=400, detail="captcha_failed")

    await request_password_reset_direct(db, data.email, request)
    return {
        "message": (
            "如果该邮箱已注册，您将收到一封包含重置链接的邮件。"
            "若未收到，请联系管理员协助重置。"
        )
    }


@router.post(
    "/reset-password",
    dependencies=[Depends(require_team_edition)],
)
async def reset_password(
    data: ResetPasswordRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    completed = await consume_password_reset_direct(
        db, data.token, data.new_password, request
    )
    if not completed:
        raise HTTPException(status_code=400, detail="重置链接无效或已过期")
    return {"message": "密码已重置，请使用新密码登录"}


@router.post(
    "/verify-email",
    dependencies=[Depends(require_team_edition)],
)
async def verify_email(
    data: VerifyEmailRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    completed = await consume_email_verification_direct(db, data.token, request)
    if not completed:
        raise HTTPException(status_code=400, detail="验证链接无效或已过期")
    return {"message": "邮箱已验证，请登录"}


@router.post(
    "/send-verification-email",
    status_code=202,
    dependencies=[Depends(require_team_edition)],
)
@limiter.limit("3/minute")
async def send_verification_email_endpoint(
    data: ResendVerificationRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    await resend_email_verification_direct(db, data.email, request)
    return {"message": "如果该邮箱待验证，您将收到一封包含验证链接的邮件"}


@router.get("/registration-status")
async def registration_status(
    db: AsyncSession = Depends(get_db),
):
    if is_personal_edition_active():
        return {"open_registration_enabled": False}
    enabled = await is_open_registration_enabled(db)
    return {"open_registration_enabled": enabled}


@router.post(
    "/register-open",
    response_model=RegisterResponse,
    status_code=201,
    dependencies=[Depends(require_team_edition)],
)
@limiter.limit("3/minute")
async def register_open(
    payload: OpenRegisterRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    turnstile_enabled = await SystemSettingsService.get(db, "turnstile_enabled")
    captcha_verified = await verify_turnstile_token(
        payload.captcha_token,
        request.client.host if request.client else None,
        enabled=turnstile_enabled,
    )
    return await register_open_direct(db, payload, captcha_verified, request)


@router.post("/logout", status_code=204)
async def logout(
    request: Request,
    _principal: Principal = Depends(get_current_principal),
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    db: AsyncSession = Depends(get_db),
):
    await logout_direct(db, token=credentials.credentials, request=request)


@router.post("/refresh", response_model=Token)
@limiter.limit("5/minute")
async def refresh_token(
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(HTTPBearer()),
    db: AsyncSession = Depends(get_db),
):
    """用有效或七天宽限内的 JWT 换取新 token；401 时应重新登录。"""
    access_token = await refresh_token_direct(
        db, token=credentials.credentials, request=request
    )
    return Token(access_token=access_token)


@router.post("/logout-all", response_model=Token)
async def logout_all(
    request: Request,
    principal: Principal = Depends(get_current_principal),
    db: AsyncSession = Depends(get_db),
):
    access_token = await logout_all_direct(
        db, actor_id=principal.actor_id, request=request
    )
    return Token(access_token=access_token)
