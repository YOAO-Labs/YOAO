"""Paired remote compute nodes: one-time pairing, HKDF-wrapped Ed25519 keys, and unpair revocation."""

from __future__ import annotations

import asyncio
import base64
from collections.abc import Mapping
import hashlib
import io
import json
import re
import shlex
import socket
from typing import Any, Literal
import uuid

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519
import paramiko
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.master_key import node_ssh_key_wrap_fernet_key
from yoao_inference.host_guard import (
    InferenceHostDenied,
    resolve_pinned_inference_ips,
)

_SSH_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,253}$")
_SSH_USERNAME_RE = re.compile(r"^[a-zA-Z0-9._-]{1,64}$")
_FINGERPRINT_RE = re.compile(r"^SHA256:[A-Za-z0-9+/=]{32,64}$")
_RESTRICTED_KEY_OPTIONS = 'restrict,port-forwarding,permitlisten="127.0.0.1:*"'


class RemoteNodeError(Exception):
    def __init__(self, code: str, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def validate_ssh_host_and_user(
    host: str, port: int, username: str
) -> tuple[str, int, str]:
    cleaned_host = host.strip()
    if not _SSH_HOST_RE.fullmatch(cleaned_host):
        raise RemoteNodeError(
            "invalid_ssh_host", f"无效的 SSH 目标主机：{host!r}", status_code=422
        )
    if not isinstance(port, int) or isinstance(port, bool) or not (1 <= port <= 65535):
        raise RemoteNodeError(
            "invalid_ssh_port", "SSH 端口必须为 1..65535 之间的整数", status_code=422
        )
    cleaned_user = username.strip()
    if not _SSH_USERNAME_RE.fullmatch(cleaned_user):
        raise RemoteNodeError(
            "invalid_ssh_username", f"无效的 SSH 用户名：{username!r}", status_code=422
        )
    return cleaned_host, port, cleaned_user


def normalize_host_fingerprint(value: str) -> str:
    cleaned = value.strip()
    if not _FINGERPRINT_RE.fullmatch(cleaned):
        raise RemoteNodeError(
            "invalid_host_fingerprint",
            "主机指纹格式无效，必须为 SHA256:<base64>",
            status_code=422,
        )
    return cleaned


def probe_ssh_host_fingerprint(
    host: str, port: int = 22, *, timeout: float = 8.0
) -> dict[str, Any]:
    cleaned_host = host.strip()
    if not _SSH_HOST_RE.fullmatch(cleaned_host):
        raise ValueError(f"无效的 SSH 目标主机：{host!r}")
    if not isinstance(port, int) or isinstance(port, bool) or not (1 <= port <= 65535):
        raise ValueError("SSH 端口必须为 1..65535 之间的整数")
    sock = socket.create_connection((cleaned_host, port), timeout=timeout)
    transport = paramiko.Transport(sock)
    try:
        transport.start_client(timeout=timeout)
        key = transport.get_remote_server_key()
        if key is None:
            raise ValueError("目标主机未返回有效的 SSH 主机密钥")
        digest = hashlib.sha256(key.asbytes()).digest()
        fingerprint = f"SHA256:{base64.b64encode(digest).decode('ascii').rstrip('=')}"
        return {
            "host": cleaned_host,
            "port": port,
            "key_type": key.get_name(),
            "fingerprint": fingerprint,
        }
    finally:
        transport.close()


def generate_node_ed25519_keypair(
    node_id: uuid.UUID, key_generation: int
) -> tuple[str, str, str, str]:
    private_obj = ed25519.Ed25519PrivateKey.generate()
    private_pem = private_obj.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.OpenSSH,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")
    public_openssh = (
        private_obj.public_key()
        .public_bytes(
            encoding=serialization.Encoding.OpenSSH,
            format=serialization.PublicFormat.OpenSSH,
        )
        .decode("ascii")
    )
    key_parts = public_openssh.split()
    raw_pub = base64.b64decode(key_parts[1])
    key_fp = f"SHA256:{base64.b64encode(hashlib.sha256(raw_pub).digest()).decode('ascii').rstrip('=')}"
    comment = f"yoao-node:{node_id}:g{key_generation}"
    return public_openssh, private_pem, key_fp, comment


def build_restricted_authorized_keys_line(public_openssh: str, key_comment: str) -> str:
    return f"{_RESTRICTED_KEY_OPTIONS} {public_openssh.strip()} {key_comment.strip()}"


def _node_key_prefix(key_comment: str) -> str:
    """Return the node-scoped prefix covering all key generations for a node."""
    cleaned = key_comment.strip()
    match = re.fullmatch(r"(yoao-node:[0-9a-fA-F-]+):g[0-9]+", cleaned)
    if match:
        return f"{match.group(1)}:g"
    return cleaned


def build_pairing_install_command(restricted_line: str, key_comment: str) -> str:
    payload = base64.b64encode(
        json.dumps(
            {
                "line": restricted_line,
                "comment": key_comment,
                "prefix": _node_key_prefix(key_comment),
            }
        ).encode("utf-8")
    ).decode("ascii")
    script = (
        "import base64,json,os,pathlib,re,tempfile;"
        f"d=json.loads(base64.b64decode({payload!r}).decode());"
        "ssh_dir=pathlib.Path.home()/'.ssh';"
        "ssh_dir.mkdir(mode=0o700,exist_ok=True);"
        "os.chmod(ssh_dir,0o700);"
        "ak=ssh_dir/'authorized_keys';"
        "lines=ak.read_text(encoding='utf-8').splitlines() if ak.exists() else [];"
        "pat=re.compile(re.escape(d['prefix'])+r'[0-9]+(?:\\s|$)') if d['prefix'].endswith(':g') else None;"
        "kept=[l for l in lines if l.strip() and d['comment'] not in l and (pat is None or not pat.search(l))];"
        "kept.append(d['line']);"
        "fd,tmp=tempfile.mkstemp(dir=str(ssh_dir),prefix='.ak.');"
        "os.fchmod(fd,0o600);"
        "os.write(fd,('\\n'.join(kept)+'\\n').encode('utf-8'));"
        "os.close(fd);"
        "os.replace(tmp,ak);"
        "print('YOAO_NODE_KEY_INSTALLED')"
    )
    return f"python3 -I -c {shlex.quote(script)}"


def build_pairing_cleanup_command(key_comment: str) -> str:
    payload = base64.b64encode(
        json.dumps(
            {"comment": key_comment, "prefix": _node_key_prefix(key_comment)}
        ).encode("utf-8")
    ).decode("ascii")
    script = "\n".join(
        [
            "import base64, json, os, pathlib, re, tempfile",
            f"d = json.loads(base64.b64decode({payload!r}).decode())",
            "pat = re.compile(re.escape(d['prefix']) + r'[0-9]+(?:\\s|$)') if d['prefix'].endswith(':g') else None",
            "ak = pathlib.Path.home() / '.ssh' / 'authorized_keys'",
            "if ak.exists():",
            "    lines = ak.read_text(encoding='utf-8').splitlines()",
            "    kept = [l for l in lines if d['comment'] not in l and (pat is None or not pat.search(l))]",
            "    fd, tmp = tempfile.mkstemp(dir=str(ak.parent), prefix='.ak.')",
            "    os.fchmod(fd, 0o600)",
            "    os.write(fd, ('\\n'.join(kept) + ('\\n' if kept else '')).encode('utf-8'))",
            "    os.close(fd)",
            "    os.replace(tmp, ak)",
            "print('YOAO_NODE_KEY_REMOVED')",
        ]
    )
    return f"python3 -I -c {shlex.quote(script)}"


def wrap_node_private_key(private_key_pem: str) -> str:
    fernet = Fernet(node_ssh_key_wrap_fernet_key().encode("ascii"))
    return fernet.encrypt(private_key_pem.encode("utf-8")).decode("ascii")


def unwrap_node_private_key(ciphertext: str) -> str:
    if not ciphertext or not ciphertext.strip():
        raise RemoteNodeError(
            "remote_node_key_revoked",
            "该远端节点密钥已撤销或不可用，请重新配对。",
            status_code=409,
        )
    fernet = Fernet(node_ssh_key_wrap_fernet_key().encode("ascii"))
    try:
        return fernet.decrypt(ciphertext.encode("ascii")).decode("utf-8")
    except InvalidToken as exc:
        raise RemoteNodeError(
            "remote_node_key_decrypt_failed",
            "无法使用当前平台根密钥解封远端节点私钥。",
            status_code=500,
        ) from exc


class _PinnedHostKeyMismatch(Exception):
    def __init__(self, expected: str, observed: str) -> None:
        super().__init__(f"SSH 主机指纹已变化：期望 {expected}，实际 {observed}")
        self.expected = expected
        self.observed = observed


class _StrictFingerprintPolicy(paramiko.MissingHostKeyPolicy):
    def __init__(self, expected_fingerprint: str) -> None:
        self._expected = expected_fingerprint

    def missing_host_key(
        self, client: paramiko.SSHClient, hostname: str, key: paramiko.PKey
    ) -> None:
        digest = hashlib.sha256(key.asbytes()).digest()
        observed = f"SHA256:{base64.b64encode(digest).decode('ascii').rstrip('=')}"
        if observed != self._expected:
            raise _PinnedHostKeyMismatch(self._expected, observed)


def _load_paramiko_key(
    private_key_pem: str, passphrase: str | None = None
) -> paramiko.PKey:
    last_exc: Exception | None = None
    for cls in (paramiko.Ed25519Key, paramiko.RSAKey, paramiko.ECDSAKey):
        try:
            return cls.from_private_key(
                io.StringIO(private_key_pem), password=passphrase
            )
        except Exception as exc:
            last_exc = exc
    raise RemoteNodeError(
        "invalid_ssh_private_key",
        f"无法解析 SSH 私钥：{last_exc}",
        status_code=422,
    )


def _connect_pinned_sync(
    *,
    host: str,
    port: int,
    username: str,
    expected_host_key_fingerprint: str,
    password: str | None = None,
    private_key: str | None = None,
    passphrase: str | None = None,
    timeout: float = 10.0,
) -> paramiko.SSHClient:
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(
        _StrictFingerprintPolicy(expected_host_key_fingerprint)
    )
    kwargs: dict[str, Any] = {
        "hostname": host,
        "port": port,
        "username": username,
        "timeout": timeout,
        "auth_timeout": timeout,
        "banner_timeout": timeout,
        "allow_agent": False,
        "look_for_keys": False,
    }
    if private_key:
        kwargs["pkey"] = _load_paramiko_key(private_key, passphrase=passphrase)
    elif password is not None:
        kwargs["password"] = password
    else:
        raise RemoteNodeError("missing_ssh_auth", "缺少 SSH 认证凭据", status_code=422)
    client.connect(**kwargs)
    return client


def _exec_ssh_sync(
    client: paramiko.SSHClient, command: str, *, timeout: float = 15.0
) -> tuple[int, str, str]:
    _stdin, stdout, stderr = client.exec_command(command, timeout=timeout)
    out = stdout.read().decode("utf-8", errors="replace")
    err = stderr.read().decode("utf-8", errors="replace")
    rc = stdout.channel.recv_exit_status()
    return rc, out, err


def bootstrap_install_and_verify_sync(
    *,
    host: str,
    port: int,
    username: str,
    expected_host_key_fingerprint: str,
    bootstrap_auth_method: Literal["password", "private_key"],
    bootstrap_password: str | None,
    bootstrap_private_key: str | None,
    bootstrap_passphrase: str | None,
    restricted_line: str,
    key_comment: str,
    generated_private_key: str,
    timeout: float = 12.0,
) -> None:
    client = _connect_pinned_sync(
        host=host,
        port=port,
        username=username,
        expected_host_key_fingerprint=expected_host_key_fingerprint,
        password=bootstrap_password if bootstrap_auth_method == "password" else None,
        private_key=bootstrap_private_key
        if bootstrap_auth_method == "private_key"
        else None,
        passphrase=bootstrap_passphrase
        if bootstrap_auth_method == "private_key"
        else None,
        timeout=timeout,
    )
    try:
        cmd = build_pairing_install_command(restricted_line, key_comment)
        rc, out, err = _exec_ssh_sync(client, cmd, timeout=timeout)
        if rc != 0 or "YOAO_NODE_KEY_INSTALLED" not in out:
            raise RemoteNodeError(
                "remote_key_install_failed",
                f"写入远端受限公钥失败（退出码 {rc}）：{(err or out).strip()[:240]}",
                status_code=502,
            )
    finally:
        client.close()

    verify_paired_login_sync(
        host=host,
        port=port,
        username=username,
        expected_host_key_fingerprint=expected_host_key_fingerprint,
        private_key_pem=generated_private_key,
        timeout=timeout,
    )


def verify_paired_login_sync(
    *,
    host: str,
    port: int,
    username: str,
    expected_host_key_fingerprint: str,
    private_key_pem: str,
    timeout: float = 10.0,
) -> None:
    client = _connect_pinned_sync(
        host=host,
        port=port,
        username=username,
        expected_host_key_fingerprint=expected_host_key_fingerprint,
        private_key=private_key_pem,
        timeout=timeout,
    )
    try:
        rc, out, err = _exec_ssh_sync(client, "printf YOAO_PAIR_OK", timeout=timeout)
        if rc != 0 or "YOAO_PAIR_OK" not in out:
            raise RemoteNodeError(
                "remote_key_verify_failed",
                f"使用节点专属私钥验证登录失败（退出码 {rc}）：{(err or out).strip()[:240]}",
                status_code=502,
            )
    finally:
        client.close()


def cleanup_remote_node_key_sync(
    *,
    host: str,
    port: int,
    username: str,
    expected_host_key_fingerprint: str,
    private_key_pem: str,
    key_comment: str,
    timeout: float = 10.0,
) -> tuple[bool, str | None]:
    try:
        client = _connect_pinned_sync(
            host=host,
            port=port,
            username=username,
            expected_host_key_fingerprint=expected_host_key_fingerprint,
            private_key=private_key_pem,
            timeout=timeout,
        )
    except _PinnedHostKeyMismatch as exc:
        return False, f"fingerprint_mismatch:{exc.observed}"
    except Exception as exc:
        return False, str(exc)[:240]
    try:
        cmd = build_pairing_cleanup_command(key_comment)
        rc, out, err = _exec_ssh_sync(client, cmd, timeout=timeout)
        if rc != 0 or "YOAO_NODE_KEY_REMOVED" not in out:
            return False, f"cleanup_exit_{rc}:{(err or out).strip()[:180]}"
        return True, None
    except Exception as exc:
        return False, str(exc)[:240]
    finally:
        client.close()


async def list_remote_compute_nodes(
    db: AsyncSession, *, include_unpaired: bool = False
) -> list[dict[str, Any]]:
    raw = await db.scalar(
        text("SELECT yoao_inference_topology_v1.list_remote_compute_nodes(:inc)"),
        {"inc": bool(include_unpaired)},
    )
    if isinstance(raw, list):
        return [dict(item) for item in raw if isinstance(item, Mapping)]
    return []


async def get_remote_compute_node(
    db: AsyncSession, node_id: uuid.UUID
) -> dict[str, Any] | None:
    raw = await db.scalar(
        text("SELECT yoao_inference_topology_v1.get_remote_compute_node(:nid)"),
        {"nid": node_id},
    )
    return dict(raw) if isinstance(raw, Mapping) else None


async def get_remote_compute_node_secret(
    db: AsyncSession, node_id: uuid.UUID
) -> dict[str, Any] | None:
    raw = await db.scalar(
        text("SELECT yoao_inference_topology_v1.get_remote_compute_node_secret(:nid)"),
        {"nid": node_id},
    )
    return dict(raw) if isinstance(raw, Mapping) else None


async def upsert_remote_compute_node_row(
    db: AsyncSession, payload: Mapping[str, Any]
) -> dict[str, Any]:
    raw = await db.scalar(
        text(
            "SELECT yoao_inference_topology_v1.upsert_remote_compute_node(CAST(:payload AS jsonb))"
        ),
        {"payload": json.dumps(dict(payload))},
    )
    await db.commit()
    if not isinstance(raw, Mapping):
        raise RemoteNodeError(
            "remote_node_persist_failed", "保存远端配对节点失败", status_code=500
        )
    return dict(raw)


async def confirm_remote_compute_node_row(
    db: AsyncSession, node_id: uuid.UUID
) -> dict[str, Any] | None:
    raw = await db.scalar(
        text(
            "SELECT yoao_inference_topology_v1.confirm_remote_compute_node_pair(:nid)"
        ),
        {"nid": node_id},
    )
    await db.commit()
    return dict(raw) if isinstance(raw, Mapping) else None


async def mark_remote_compute_node_fingerprint_mismatch(
    db: AsyncSession, node_id: uuid.UUID, observed_fingerprint: str
) -> dict[str, Any] | None:
    raw = await db.scalar(
        text(
            "SELECT yoao_inference_topology_v1.mark_remote_compute_node_fingerprint_mismatch(:nid, :obs)"
        ),
        {"nid": node_id, "obs": observed_fingerprint},
    )
    await db.commit()
    return dict(raw) if isinstance(raw, Mapping) else None


async def revoke_remote_compute_node_row(
    db: AsyncSession,
    node_id: uuid.UUID,
    *,
    status: Literal["revoked_local", "cleanup_pending", "unpaired"],
    cleanup_status: Literal["none", "pending", "verified", "failed"],
    cleanup_error: str | None = None,
) -> dict[str, Any] | None:
    raw = await db.scalar(
        text(
            "SELECT yoao_inference_topology_v1.revoke_remote_compute_node(:nid, :st, :cs, :ce)"
        ),
        {
            "nid": node_id,
            "st": status,
            "cs": cleanup_status,
            "ce": cleanup_error,
        },
    )
    await db.commit()
    return dict(raw) if isinstance(raw, Mapping) else None


def check_remote_node_egress_allowed(host: str) -> None:
    try:
        resolve_pinned_inference_ips(host, security_profile="default")
    except InferenceHostDenied as exc:
        raise RemoteNodeError(
            "ssh_target_host_denied", str(exc), status_code=422
        ) from None


async def probe_remote_host_fingerprint_checked(
    host: str, port: int = 22
) -> dict[str, Any]:
    cleaned_host, valid_port, _ = validate_ssh_host_and_user(host, port, "probe")
    check_remote_node_egress_allowed(cleaned_host)
    return await asyncio.to_thread(probe_ssh_host_fingerprint, cleaned_host, valid_port)


async def pair_remote_compute_node(
    db: AsyncSession,
    *,
    name: str,
    ssh_host: str,
    ssh_port: int,
    ssh_username: str,
    expected_host_key_fingerprint: str,
    host_key_type: str = "",
    bootstrap_auth_method: Literal[
        "password", "private_key", "manual_command"
    ] = "password",
    bootstrap_password: str | None = None,
    bootstrap_private_key: str | None = None,
    bootstrap_passphrase: str | None = None,
    existing_node_id: uuid.UUID | None = None,
    created_by_user_id: uuid.UUID | None = None,
) -> tuple[dict[str, Any], str | None]:
    host, port, user = validate_ssh_host_and_user(ssh_host, ssh_port, ssh_username)
    expected_fp = normalize_host_fingerprint(expected_host_key_fingerprint)
    check_remote_node_egress_allowed(host)

    prior = (
        await get_remote_compute_node(db, existing_node_id)
        if existing_node_id is not None
        else None
    )
    if prior is None and existing_node_id is None:
        existing_rows = await list_remote_compute_nodes(db, include_unpaired=True)
        for row in existing_rows:
            if (
                str(row.get("ssh_host") or "").strip().lower() == host.lower()
                and int(row.get("ssh_port") or 22) == port
                and str(row.get("ssh_username") or "").strip() == user
            ):
                prior = row
                break
    node_id = (
        existing_node_id
        if existing_node_id is not None
        else (uuid.UUID(str(prior["id"])) if prior is not None else uuid.uuid4())
    )
    next_gen = int(prior["key_generation"]) + 1 if prior else 1
    pub_key, priv_pem, key_fp, comment = generate_node_ed25519_keypair(
        node_id, next_gen
    )
    restricted_line = build_restricted_authorized_keys_line(pub_key, comment)
    ciphertext = wrap_node_private_key(priv_pem)

    if bootstrap_auth_method == "manual_command":
        try:
            probed = await asyncio.to_thread(probe_ssh_host_fingerprint, host, port)
        except Exception as exc:
            raise RemoteNodeError(
                "ssh_host_probe_failed",
                f"无法连接目标主机核对 SSH 指纹：{exc}",
                status_code=502,
            ) from None
        observed_fp = str(probed.get("fingerprint") or "").strip()
        if observed_fp != expected_fp:
            if (
                existing_node_id is not None
                and prior is not None
                and observed_fp
                and observed_fp != str(prior.get("host_key_fingerprint") or "").strip()
            ):
                await mark_remote_compute_node_fingerprint_mismatch(
                    db, existing_node_id, observed_fp
                )
            raise RemoteNodeError(
                "ssh_host_key_mismatch",
                f"目标主机指纹变化（期望 {expected_fp}，实际 {observed_fp}），已中止配对，请重新核对主机指纹。",
                status_code=409,
            )
        node_doc = await upsert_remote_compute_node_row(
            db,
            {
                "id": str(node_id),
                "name": name.strip() or f"{user}@{host}",
                "ssh_host": host,
                "ssh_port": port,
                "ssh_username": user,
                "host_key_fingerprint": expected_fp,
                "host_key_type": host_key_type.strip()
                or str(probed.get("key_type") or "").strip(),
                "ssh_public_key": pub_key,
                "ssh_key_fingerprint": key_fp,
                "ssh_key_comment": comment,
                "ssh_private_key_ciphertext": ciphertext,
                "status": "pending_pair",
                "created_by_user_id": str(created_by_user_id)
                if created_by_user_id
                else None,
            },
        )
        return node_doc, build_pairing_install_command(restricted_line, comment)

    try:
        await asyncio.to_thread(
            bootstrap_install_and_verify_sync,
            host=host,
            port=port,
            username=user,
            expected_host_key_fingerprint=expected_fp,
            bootstrap_auth_method=bootstrap_auth_method,
            bootstrap_password=bootstrap_password,
            bootstrap_private_key=bootstrap_private_key,
            bootstrap_passphrase=bootstrap_passphrase,
            restricted_line=restricted_line,
            key_comment=comment,
            generated_private_key=priv_pem,
        )
    except _PinnedHostKeyMismatch as exc:
        if (
            existing_node_id is not None
            and prior is not None
            and exc.observed != str(prior.get("host_key_fingerprint") or "").strip()
        ):
            await mark_remote_compute_node_fingerprint_mismatch(
                db, existing_node_id, exc.observed
            )
        raise RemoteNodeError(
            "ssh_host_key_mismatch",
            f"目标主机指纹变化（期望 {exc.expected}，实际 {exc.observed}），已中止配对，请重新核对主机指纹。",
            status_code=409,
        ) from None
    except RemoteNodeError:
        raise
    except paramiko.AuthenticationException:
        raise RemoteNodeError(
            "ssh_authentication_failed",
            "一次性引导 SSH 认证失败，请检查用户名与密码或私钥。",
            status_code=401,
        ) from None
    except Exception as exc:
        raise RemoteNodeError(
            "ssh_connection_failed",
            f"无法连接远端主机 {host}:{port}：{str(exc)[:200]}",
            status_code=502,
        ) from None

    node_doc = await upsert_remote_compute_node_row(
        db,
        {
            "id": str(node_id),
            "name": name.strip() or f"{user}@{host}",
            "ssh_host": host,
            "ssh_port": port,
            "ssh_username": user,
            "host_key_fingerprint": expected_fp,
            "host_key_type": host_key_type.strip(),
            "ssh_public_key": pub_key,
            "ssh_key_fingerprint": key_fp,
            "ssh_key_comment": comment,
            "ssh_private_key_ciphertext": ciphertext,
            "status": "paired",
            "created_by_user_id": str(created_by_user_id)
            if created_by_user_id
            else None,
        },
    )
    return node_doc, None


async def confirm_manual_pair_remote_node(
    db: AsyncSession, node_id: uuid.UUID
) -> dict[str, Any]:
    secret_row = await get_remote_compute_node_secret(db, node_id)
    if secret_row is None:
        raise RemoteNodeError(
            "remote_node_not_found", "远端节点不存在", status_code=404
        )
    if secret_row["status"] not in {"pending_pair", "paired"}:
        raise RemoteNodeError(
            "remote_node_invalid_state",
            f"节点当前状态为 {secret_row['status']}，无法确认配对，请重新配对。",
            status_code=409,
        )
    priv_pem = unwrap_node_private_key(
        str(secret_row.get("ssh_private_key_ciphertext") or "")
    )
    try:
        await asyncio.to_thread(
            verify_paired_login_sync,
            host=secret_row["ssh_host"],
            port=int(secret_row["ssh_port"]),
            username=secret_row["ssh_username"],
            expected_host_key_fingerprint=secret_row["host_key_fingerprint"],
            private_key_pem=priv_pem,
        )
    except _PinnedHostKeyMismatch as exc:
        await mark_remote_compute_node_fingerprint_mismatch(db, node_id, exc.observed)
        raise RemoteNodeError(
            "ssh_host_key_mismatch",
            f"目标主机指纹已变化（实际 {exc.observed}），已中止操作，请重新确认指纹。",
            status_code=409,
        ) from None
    except RemoteNodeError:
        raise
    except Exception as exc:
        raise RemoteNodeError(
            "remote_pair_confirm_failed",
            f"尚未在目标主机检测到已安装的配对公钥或无法连接：{str(exc)[:200]}",
            status_code=409,
        ) from None

    confirmed = await confirm_remote_compute_node_row(db, node_id)
    if confirmed is None:
        raise RemoteNodeError(
            "remote_node_confirm_failed", "确认节点配对状态失败", status_code=409
        )
    return confirmed


async def unwrap_paired_node_credential_for_runtime(
    db: AsyncSession, node_id: uuid.UUID
) -> dict[str, Any]:
    secret_row = await get_remote_compute_node_secret(db, node_id)
    if secret_row is None:
        raise RemoteNodeError(
            "remote_node_not_found", "远端节点不存在", status_code=404
        )
    if secret_row["status"] == "fingerprint_mismatch":
        raise RemoteNodeError(
            "ssh_host_key_mismatch",
            "该远端节点主机指纹已变化，操作已暂停，请重新确认指纹并重新配对。",
            status_code=409,
        )
    if secret_row["status"] != "paired":
        raise RemoteNodeError(
            "remote_node_not_paired",
            f"远端节点当前状态为 {secret_row['status']}，已不可使用。",
            status_code=409,
        )
    priv_pem = unwrap_node_private_key(
        str(secret_row.get("ssh_private_key_ciphertext") or "")
    )
    return {
        "remote_node_id": str(node_id),
        "name": secret_row["name"],
        "ssh_host": secret_row["ssh_host"],
        "ssh_port": int(secret_row["ssh_port"]),
        "ssh_username": secret_row["ssh_username"],
        "expected_host_key_fingerprint": secret_row["host_key_fingerprint"],
        "auth_method": "private_key",
        "ssh_private_key": priv_pem,
        "key_generation": int(secret_row["key_generation"]),
        "ssh_key_comment": secret_row["ssh_key_comment"],
    }


async def unpair_remote_compute_node(
    db: AsyncSession,
    node_id: uuid.UUID,
    *,
    revoke_local_consumers_callback=None,
) -> tuple[dict[str, Any], str]:
    secret_row = await get_remote_compute_node_secret(db, node_id)
    if secret_row is None:
        raise RemoteNodeError(
            "remote_node_not_found", "远端节点不存在", status_code=404
        )

    cleanup_cmd = build_pairing_cleanup_command(str(secret_row["ssh_key_comment"]))
    priv_pem: str | None = None
    cipher = str(secret_row.get("ssh_private_key_ciphertext") or "")
    if cipher.strip():
        try:
            priv_pem = unwrap_node_private_key(cipher)
        except RemoteNodeError:
            priv_pem = None

    await revoke_remote_compute_node_row(
        db,
        node_id,
        status="revoked_local",
        cleanup_status="pending",
        cleanup_error=None,
    )

    if revoke_local_consumers_callback is not None:
        maybe_coro = revoke_local_consumers_callback(secret_row)
        if asyncio.iscoroutine(maybe_coro):
            await maybe_coro

    if priv_pem is None:
        updated = await revoke_remote_compute_node_row(
            db,
            node_id,
            status="cleanup_pending",
            cleanup_status="pending",
            cleanup_error="local_key_already_revoked",
        )
        assert updated is not None
        return updated, cleanup_cmd

    ok, err = await asyncio.to_thread(
        cleanup_remote_node_key_sync,
        host=secret_row["ssh_host"],
        port=int(secret_row["ssh_port"]),
        username=secret_row["ssh_username"],
        expected_host_key_fingerprint=secret_row["host_key_fingerprint"],
        private_key_pem=priv_pem,
        key_comment=secret_row["ssh_key_comment"],
    )
    if ok:
        updated = await revoke_remote_compute_node_row(
            db,
            node_id,
            status="unpaired",
            cleanup_status="verified",
            cleanup_error=None,
        )
    else:
        updated = await revoke_remote_compute_node_row(
            db,
            node_id,
            status="cleanup_pending",
            cleanup_status="pending",
            cleanup_error=err or "remote_unreachable",
        )
    assert updated is not None
    return updated, cleanup_cmd
