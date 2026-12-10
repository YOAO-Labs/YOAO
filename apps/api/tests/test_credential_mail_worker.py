from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, Mock
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from cryptography.fernet import Fernet
import pytest

from app.modules.identity.mail_contract import MailDeliveryPolicy
from app.modules.identity.mail_v2_contract import InvitationMailV2Lease
from app.modules.identity.recovery_crypto import mail_encryption_id, token_hash
from app.modules.identity_runtime.mail_worker import MailExecutor
from app.modules.mail_transport import (
    MailDeliveryResult,
    MailOutcome,
    MailReason,
    send_message,
)


@pytest.mark.asyncio
async def test_invitation_retries_ambiguous_delivery_with_the_same_link_and_message_id():
    key = Fernet.generate_key().decode("ascii")
    proof = "邀请-proof"
    digest = token_hash(proof)
    ciphertext = (
        Fernet(key.encode("ascii")).encrypt(proof.encode("utf-8")).decode("ascii")
    )
    key_id = mail_encryption_id(key)
    now = datetime.now(UTC)
    lease = InvitationMailV2Lease(
        id=uuid4(),
        issuer_id=uuid4(),
        invitation_id=uuid4(),
        purpose="invitation",
        email="recipient@example.test",
        frontend_base_url="https://app.example.test",
        token_hash=digest,
        token_ciphertext=ciphertext,
        encryption_id=key_id,
        expires_at=now + timedelta(days=1),
        attempt=1,
        worker_id=uuid4(),
        lease_token="first",
        lease_expires_at=now + timedelta(minutes=1),
        project_name=None,
        project_member_role=None,
    )
    retry_lease = lease.model_copy(update={"attempt": 2, "lease_token": "second"})
    data = AsyncMock()
    data.claim_mail.side_effect = (lease, retry_lease)
    data.renew_mail.return_value = data.finish_mail.return_value = True
    transport = Mock(
        spec=send_message,
        side_effect=(
            ConnectionError("acknowledgment lost"),
            MailDeliveryResult(MailOutcome.DELIVERED, MailReason.SENT),
        ),
    )
    policy = MailDeliveryPolicy(
        smtp_host="mail.example.test",
        smtp_port=25,
        smtp_user="",
        smtp_password="",
        smtp_from="noreply@example.test",
    )
    executor = MailExecutor(
        data, policy, key, worker_id=lease.worker_id, transport=transport
    )

    first = await executor.run_once(lease.id)
    assert first["outcome"] == "unknown"
    data.finish_mail.assert_awaited_once_with(
        lease, outcome="unknown", reason="transport_failed", retry_delay_seconds=30
    )
    second = await executor.run_once(lease.id)
    assert second["outcome"] == "delivered"
    data.finish_mail.assert_awaited_with(
        retry_lease, outcome="delivered", reason="sent", retry_delay_seconds=None
    )
    for call in transport.call_args_list:
        message = call.args[1]
        assert message["Message-ID"] == f"<aap.{lease.id}.invitation@aap.invalid>"
        assert message["To"] == lease.email
        link = next(
            line for line in message.get_content().splitlines() if "/register?" in line
        )
        assert parse_qs(urlsplit(link).query) == {"token": [proof]}
