from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

SCRIPTS_DIR = Path(__file__).resolve().parents[1]
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import fixture_native_business  # noqa: E402
import s3_admin_cli  # noqa: E402
from storage_policy_helpers import _media_storage_policy  # noqa: E402


class S3AdminCliTests(unittest.TestCase):
    def test_generate_secret_is_hex_without_leading_dash(self) -> None:
        samples = [s3_admin_cli.generate_secret() for _ in range(128)]
        self.assertEqual(len(set(samples)), len(samples))
        for secret in samples:
            self.assertEqual(len(secret), 48)
            self.assertFalse(secret.startswith("-"))
            self.assertTrue(all(ch in "0123456789abcdef" for ch in secret))

    def test_unwrap_policy_document_handles_rustfs_and_minio_shapes(self) -> None:
        doc = {
            "Version": "2012-10-17",
            "Statement": [{"Effect": "Allow", "Action": ["s3:GetObject"]}],
        }
        self.assertEqual(
            s3_admin_cli.unwrap_policy_document({"policyInfo": {"Policy": doc}}),
            doc,
        )
        self.assertEqual(
            s3_admin_cli.unwrap_policy_document(
                {"policyInfo": {"Policy": {"policy_name": "p", "policy": doc}}}
            ),
            doc,
        )
        self.assertEqual(
            s3_admin_cli.unwrap_policy_document(
                {"name": "p", "policy": {"policy_name": "p", "policy": doc}}
            ),
            doc,
        )

    def test_normalize_user_info_handles_rc_and_mc_shapes(self) -> None:
        rc_payload = {
            "accessKey": "u1",
            "status": "enabled",
            "policies": ["pol-a"],
            "memberOf": [],
        }
        mc_payload = {
            "status": "success",
            "accessKey": "u1",
            "userStatus": "enabled",
            "policyName": "pol-a",
        }
        expected = {
            "status": "success",
            "accessKey": "u1",
            "userStatus": "enabled",
            "policyName": "pol-a",
            "memberOf": [],
        }
        self.assertEqual(s3_admin_cli.normalize_user_info(rc_payload), expected)
        self.assertEqual(s3_admin_cli.normalize_user_info(mc_payload), expected)

    def test_is_not_found_result_handles_rc_and_mc_errors(self) -> None:
        rc_env = {"S3_ADMIN_CLI_KIND": "rc"}
        rc_err = json.dumps({"error": "not found", "details": {"type": "not_found"}})
        self.assertTrue(s3_admin_cli.is_not_found_result(rc_env, "user", 5, "", rc_err))
        self.assertFalse(
            s3_admin_cli.is_not_found_result(rc_env, "user", 1, "", rc_err)
        )

        mc_env = {"S3_ADMIN_CLI_KIND": "mc"}
        for code in ("XMinioAdminNoSuchUser", "NoSuchResource"):
            mc_out = json.dumps(
                {
                    "status": "error",
                    "error": {"cause": {"error": {"Code": code}}},
                }
            )
            self.assertTrue(
                s3_admin_cli.is_not_found_result(mc_env, "user", 1, mc_out, "")
            )

    def test_find_cli_prefers_rc_over_mc(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("mc", "rc"):
                bin_path = root / name
                bin_path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                bin_path.chmod(0o755)
            found = s3_admin_cli.find_cli(str(root))
            self.assertIsNotNone(found)
            assert found is not None
            self.assertEqual(found[0], "rc")
            (root / "rc").unlink()
            fallback = s3_admin_cli.find_cli(str(root))
            self.assertIsNotNone(fallback)
            assert fallback is not None
            self.assertEqual(fallback[0], "mc")

    def test_fixture_native_business_verify_account_handles_rc_and_mc_shapes(
        self,
    ) -> None:
        scope = {
            "access_key": "fixture-user-1",
            "secret_key": "fixture-secret-1",
            "policy": "aap-fixture-native-business-test",
            "endpoint": "http://127.0.0.1:9000",
            "inputs_bucket": "wt-inputs",
            "bucket": "wt-media-cache",
            "datasets_bucket": "wt-datasets",
            "legacy_bucket": "wt-annotations",
        }
        expected_doc = _media_storage_policy(scope, worker=False)
        rc_user = {
            "accessKey": scope["access_key"],
            "status": "enabled",
            "policies": [scope["policy"]],
            "memberOf": [],
        }
        rc_policy = {
            "name": scope["policy"],
            "policy": {
                "policy_name": scope["policy"],
                "policy": expected_doc,
            },
        }
        mc_user = {
            "status": "success",
            "accessKey": scope["access_key"],
            "userStatus": "enabled",
            "policyName": scope["policy"],
            "memberOf": [],
        }
        mc_policy = {
            "status": "success",
            "policyInfo": {"Policy": expected_doc},
        }

        class _FakeS3Client:
            def get_bucket_versioning(self, *, Bucket: str) -> dict[str, str]:
                assert Bucket == scope["inputs_bucket"]
                return {"Status": "Enabled"}

            def close(self) -> None:
                pass

        for label, user_payload, policy_payload in (
            ("rc", rc_user, rc_policy),
            ("mc", mc_user, mc_policy),
        ):
            with self.subTest(cli=label):
                with (
                    mock.patch.object(
                        fixture_native_business,
                        "_mc_info",
                        side_effect=[user_payload, policy_payload],
                    ),
                    mock.patch("fixture_store._client", return_value=_FakeS3Client()),
                ):
                    evidence = fixture_native_business._verify_account(scope)
                self.assertEqual(evidence["policy"], scope["policy"])
                self.assertEqual(len(evidence["policy_sha256"]), 64)

    def test_cleanup_storage_scope_recognizes_rustfs_s3_and_minio_compose_labels(
        self,
    ) -> None:
        from types import SimpleNamespace
        from storage_policy_helpers import _cleanup_storage_scope

        for service in ("rustfs", "s3", "minio"):
            with self.subTest(service=service):
                container_id = f"cid-{service}"
                inspected = {
                    "Id": container_id,
                    "NetworkSettings": {"Ports": {"9000/tcp": [{"HostPort": "9000"}]}},
                }

                def fake_docker(*args: str) -> str:
                    if args[0] == "ps":
                        if f"label=com.docker.compose.service={service}" in args:
                            return f"{container_id}\n"
                        return ""
                    if args[0] == "inspect" and args[1] == container_id:
                        return json.dumps([inspected])
                    raise AssertionError(f"unexpected docker call: {args}")

                class _FakeS3:
                    def get_bucket_tagging(self, *, Bucket: str) -> dict:
                        return {
                            "TagSet": [
                                {"Key": "yoao-worktree-owner", "Value": "owner-1"}
                            ]
                        }

                    def get_bucket_versioning(self, *, Bucket: str) -> dict:
                        return {"Status": "Enabled"}

                backend = SimpleNamespace(
                    settings=SimpleNamespace(
                        s3_use_ssl=False,
                        s3_endpoint="localhost:9000",
                        s3_access_key="ak",
                        s3_secret_key="sk",
                    ),
                    resources={
                        "owner": "owner-1",
                        "buckets": {
                            "S3_MEDIA_CACHE_BUCKET": "wt-cache",
                            "S3_INPUTS_BUCKET": "wt-inputs",
                        },
                    },
                    s3=_FakeS3(),
                )
                with (
                    mock.patch("worktree_resources.docker", side_effect=fake_docker),
                    mock.patch(
                        "worktree_resources.verified_shared_bootstrap_minio",
                        return_value=None,
                    ),
                ):
                    scope = _cleanup_storage_scope(backend)
                self.assertEqual(scope["container"], container_id)


if __name__ == "__main__":
    unittest.main()
