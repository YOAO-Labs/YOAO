"""Shared local MinIO/Postgres policy helpers extracted for E2E and fixture scripts."""

from __future__ import annotations

import json
import secrets
from urllib.parse import quote, urlsplit

POSTGRES_IMAGE = "postgres:16-alpine"


def _cleanup_storage_scope(backend) -> dict:
    from worktree_resources import docker, verified_shared_bootstrap_minio

    scheme = "https" if backend.settings.s3_use_ssl else "http"
    endpoint_url = f"{scheme}://{backend.settings.s3_endpoint}"
    endpoint = urlsplit(endpoint_url)
    shared = verified_shared_bootstrap_minio(endpoint_url)
    matches = []
    if shared is not None:
        matches.append(shared)
    else:
        if endpoint.hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise RuntimeError("The local MinIO endpoint must be loopback-only")
        seen: set[str] = set()
        for service in ("rustfs", "s3", "minio"):
            for candidate in docker(
                "ps",
                "--filter",
                f"label=com.docker.compose.service={service}",
                "--format",
                "{{.ID}}",
            ).splitlines():
                if not candidate or candidate in seen:
                    continue
                seen.add(candidate)
                observed = json.loads(docker("inspect", candidate))[0]
                bindings = (observed.get("NetworkSettings", {}).get("Ports") or {}).get(
                    "9000/tcp"
                ) or []
                if any(
                    int(binding.get("HostPort", 0)) == (endpoint.port or 9000)
                    for binding in bindings
                ):
                    matches.append(observed)
    if len(matches) != 1:
        raise RuntimeError("The local MinIO admin container is not uniquely identified")
    bucket = backend.resources["buckets"]["S3_MEDIA_CACHE_BUCKET"]
    tags = backend.s3.get_bucket_tagging(Bucket=bucket)["TagSet"]
    if not any(
        tag["Key"] == "yoao-worktree-owner"
        and tag["Value"] == backend.resources["owner"]
        for tag in tags
    ):
        raise RuntimeError("The cleanup bucket is not owned by this acceptance")
    inputs_bucket = backend.resources["buckets"]["S3_INPUTS_BUCKET"]
    input_tags = backend.s3.get_bucket_tagging(Bucket=inputs_bucket)["TagSet"]
    if not any(
        tag["Key"] == "yoao-worktree-owner"
        and tag["Value"] == backend.resources["owner"]
        for tag in input_tags
    ):
        raise RuntimeError("The accepted-input bucket is not owned by this acceptance")
    versioning = backend.s3.get_bucket_versioning(Bucket=inputs_bucket)
    if versioning.get("Status") != "Enabled":
        raise RuntimeError("The accepted-input bucket is not versioned")
    token = secrets.token_hex(8)
    scheme = "https" if backend.settings.s3_use_ssl else "http"
    return {
        "container": matches[0]["Id"],
        "bucket": bucket,
        "inputs_bucket": inputs_bucket,
        "access_key": f"aapcln{token[:14]}",
        "secret_key": secrets.token_hex(24),
        "policy": f"aap-cleanup-{token}",
        "config": f"/tmp/aap-cleanup-{token}",
        "host": f"{scheme}://{quote(backend.settings.s3_access_key, safe='')}:{quote(backend.settings.s3_secret_key, safe='')}@127.0.0.1:9000",
        "user_created": False,
        "policy_created": False,
    }


def _require_input_version_id(statement: dict) -> dict:
    """Restrict version reads to a nonempty VersionId in the S3 policy context."""
    return {
        **statement,
        "Condition": {
            "StringLike": {"s3:versionid": "*?*"},
            "StringNotEquals": {"s3:versionid": "null"},
        },
    }


def _media_storage_policy(scope: dict, *, worker: bool) -> dict:
    cache_bucket_arn = f"arn:aws:s3:::{scope['bucket']}"
    cache_objects = f"{cache_bucket_arn}/media-assets/*"
    source_objects = [f"arn:aws:s3:::{scope['datasets_bucket']}/*"]
    if scope.get("legacy_bucket"):
        source_objects.append(f"arn:aws:s3:::{scope['legacy_bucket']}/*")
    statements = [
        {
            "Effect": "Allow",
            "Action": ["s3:GetObject", "s3:GetObjectVersion"],
            "Resource": source_objects,
        }
    ]
    inputs_bucket = scope.get("inputs_bucket")
    if inputs_bucket:
        inputs_arn = f"arn:aws:s3:::{inputs_bucket}"
        statements.extend(
            [
                {
                    "Effect": "Allow",
                    "Action": ["s3:GetBucketVersioning"],
                    "Resource": [inputs_arn],
                },
                _require_input_version_id(
                    {
                        "Effect": "Allow",
                        "Action": ["s3:GetObjectVersion"],
                        "Resource": [f"{inputs_arn}/accepted-video-inputs/*"]
                        if worker
                        else [
                            f"{inputs_arn}/accepted-inputs/*",
                            f"{inputs_arn}/accepted-video-inputs/*",
                        ],
                    }
                ),
            ]
        )
        if worker:
            statements.append(
                {
                    "Effect": "Allow",
                    "Action": ["s3:PutObject", "s3:AbortMultipartUpload"],
                    "Resource": [f"{inputs_arn}/accepted-video-inputs/*"],
                }
            )
    if worker:
        statements.extend(
            [
                {
                    "Effect": "Allow",
                    "Action": ["s3:ListBucket"],
                    "Resource": [cache_bucket_arn],
                    "Condition": {"StringLike": {"s3:prefix": ["media-assets/*"]}},
                },
                {
                    "Effect": "Allow",
                    "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
                    "Resource": [cache_objects],
                },
                {
                    "Effect": "Allow",
                    "Action": ["s3:DeleteObject"],
                    "Resource": [
                        f"{cache_bucket_arn}/videos/*/frames/*",
                        f"{cache_bucket_arn}/videos/*/chunks/*",
                    ],
                },
            ]
        )
    else:
        statements.append(
            {
                "Effect": "Allow",
                "Action": ["s3:GetObject"],
                "Resource": [
                    cache_objects,
                    f"{cache_bucket_arn}/videos/*/frames/*",
                    f"{cache_bucket_arn}/videos/*/chunks/*",
                    f"{cache_bucket_arn}/playback/*.mp4",
                    f"{cache_bucket_arn}/image-assets/*",
                    f"{cache_bucket_arn}/image-pyramids/*",
                ],
            }
        )
    return {"Version": "2012-10-17", "Statement": statements}


def _image_worker_storage_policy(scope: dict) -> dict:
    cache_bucket_arn = f"arn:aws:s3:::{scope['bucket']}"
    source_objects = [
        f"arn:aws:s3:::{scope['datasets_bucket']}/*",
        f"arn:aws:s3:::{scope['legacy_bucket']}/*",
    ]
    derived_objects = [
        f"{cache_bucket_arn}/image-assets/*",
        f"{cache_bucket_arn}/image-pyramids/*",
    ]
    inputs_arn = f"arn:aws:s3:::{scope['inputs_bucket']}"
    return {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Effect": "Allow",
                "Action": ["s3:GetObject", "s3:GetObjectVersion"],
                "Resource": source_objects,
            },
            {
                "Effect": "Allow",
                "Action": ["s3:ListBucket"],
                "Resource": [cache_bucket_arn],
                "Condition": {"StringLike": {"s3:prefix": ["image-pyramids/*"]}},
            },
            {
                "Effect": "Allow",
                "Action": ["s3:GetObject", "s3:PutObject"],
                "Resource": derived_objects,
            },
            {
                "Effect": "Allow",
                "Action": ["s3:GetBucketVersioning"],
                "Resource": [inputs_arn],
            },
            {
                "Effect": "Allow",
                "Action": ["s3:PutObject"],
                "Resource": [f"{inputs_arn}/accepted-inputs/*"],
            },
            _require_input_version_id(
                {
                    "Effect": "Allow",
                    "Action": ["s3:GetObjectVersion"],
                    "Resource": [f"{inputs_arn}/accepted-inputs/*"],
                }
            ),
        ],
    }
