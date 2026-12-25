from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
import unittest

SCRIPTS_DIR = Path(__file__).resolve().parents[1]
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import s3_admin_cli  # noqa: E402


class S3AdminCliTests(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main()
