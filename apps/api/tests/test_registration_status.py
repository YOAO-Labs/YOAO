import pytest
from sqlalchemy import delete

from app.config import settings
from app.db.models.system_setting import SystemSetting


@pytest.mark.asyncio
@pytest.mark.parametrize("deployment", [False, True])
async def test_registration_status_tracks_admin_override_and_reset(
    httpx_client, db_session, monkeypatch, deployment
):
    monkeypatch.setattr(settings, "allow_open_registration", deployment)
    key = "allow_open_registration"
    await db_session.execute(delete(SystemSetting).where(SystemSetting.key == key))

    async def status():
        response = await httpx_client.get("/api/v1/auth/registration-status")
        assert response.status_code == 200
        return response.json()["open_registration_enabled"]

    assert await status() is deployment
    override = SystemSetting(key=key, value_type="bool", value_json=not deployment)
    db_session.add(override)
    await db_session.flush()
    assert await status() is (not deployment)
    await db_session.delete(override)
    await db_session.flush()
    assert await status() is deployment
