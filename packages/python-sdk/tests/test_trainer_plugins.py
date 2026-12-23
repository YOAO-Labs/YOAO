"""SDK and CLI tests for executor-verified trainer plugin trials and lifecycle."""

from __future__ import annotations

import json
import re
from uuid import UUID, uuid4

import httpx
import pytest
from typer.testing import CliRunner

import yoao
from yoao.cli.main import app
from yoao.discovery import describe_operation
from yoao.trainer_plugins import TrainerPluginRecord, TrainerTrialJob

from .conftest import API, BASE

runner = CliRunner()
ENV = {
    "YOAO_BASE_URL": BASE,
    "YOAO_API_KEY": "ak_test",
    "COLUMNS": "120",
    "NO_COLOR": "1",
    "TERM": "dumb",
}
PLUGIN_UUID = str(uuid4())
TRIAL_UUID = str(uuid4())
NOW = "2026-12-22T12:00:00Z"


def _plugin_record(**extra) -> dict:
    return {
        "id": PLUGIN_UUID,
        "plugin_id": "yoao.trainer.ultralytics",
        "version": "1.0.0",
        "extension_point": "trainer",
        "framework_id": "ultralytics",
        "display_name": "Ultralytics Trainer",
        "source_tier": "official",
        "execution_mode": "container",
        "status": "qualified",
        "revision": 2,
        "protocol_version": "yoao-trainer/v1",
        "artifact": f"ghcr.io/yoao-labs/trainer-ultralytics@sha256:{'a' * 64}",
        "approved_artifact": {"kind": "oci_image", "digest": "a" * 64},
        "entrypoint": ["python", "-m", "yoao_trainer_ultralytics"],
        "resource": {"gpu": True},
        "capabilities": ["detect"],
        "manifest": {"plugin_id": "yoao.trainer.ultralytics", "version": "1.0.0"},
        "capabilities_snapshot": {"framework_id": "ultralytics"},
        "capabilities_digest": "b" * 64,
        "qualification_report_sha256": "c" * 64,
        "qualification_report": {"protocol_version": "yoao-trainer/v1"},
        "qualified_at": NOW,
        "created_at": NOW,
        "updated_at": NOW,
        **extra,
    }


def _trial_job(**extra) -> dict:
    return {
        "id": TRIAL_UUID,
        "plugin_id": "yoao.trainer.ultralytics",
        "execution_mode": "container",
        "artifact": f"ghcr.io/yoao-labs/trainer-ultralytics@sha256:{'a' * 64}",
        "package_path": None,
        "artifact_identity": None,
        "source_tier": "official",
        "security_profile": "default",
        "auto_enable": True,
        "target_resource_id": None,
        "status": "queued",
        "phase": "queued",
        "cancel_requested": False,
        "resource_id": None,
        "executor_id": None,
        "exit_code": None,
        "logs": [],
        "trial_evidence": None,
        "qualification_report_sha256": None,
        "result_plugin": None,
        "error_code": None,
        "error_message": None,
        "trial_published": False,
        "heartbeat_at": None,
        "started_at": None,
        "completed_at": None,
        "created_at": NOW,
        "updated_at": NOW,
        **extra,
    }


def test_manual_register_and_qualify_and_bypass_runner_removed(client):
    assert not hasattr(client.trainer_plugins, "register")
    assert not hasattr(client.trainer_plugins, "qualify")
    assert not hasattr(yoao, "run_trainer_trial_qualification")
    assert "run_trainer_trial_qualification" not in yoao.__all__

    with pytest.raises(ValueError, match="unknown operation"):
        describe_operation("trainer_plugins.register")
    with pytest.raises(ValueError, match="unknown operation"):
        describe_operation("trainer_plugins.qualify")


def test_trainer_plugin_trials_sdk_client_methods(client, respx_mock):
    image_ref = f"ghcr.io/yoao-labs/trainer-ultralytics@sha256:{'a' * 64}"
    digest = "d" * 64

    start_route = respx_mock.post(f"{API}/admin/trainer-plugins/trials").mock(
        return_value=httpx.Response(202, json=_trial_job(auto_enable=False))
    )
    started = client.trainer_plugins.start_trial(
        execution_mode="container",
        image=image_ref,
        catalog_id="official-ultralytics",
        auto_enable=False,
    )
    assert isinstance(started, TrainerTrialJob)
    assert started.id == UUID(TRIAL_UUID)
    assert started.auto_enable is False
    assert json.loads(start_route.calls.last.request.content) == {
        "execution_mode": "container",
        "image": image_ref,
        "catalog_id": "official-ultralytics",
        "auto_enable": False,
    }

    local_started = client.trainer_plugins.start_trial(
        execution_mode="local_process",
        plugin_id="acme.local.trainer",
        target_resource_id="gpu-slot-0",
        artifact_digest=digest,
        auto_enable=True,
    )
    assert isinstance(local_started, TrainerTrialJob)
    assert json.loads(start_route.calls.last.request.content) == {
        "execution_mode": "local_process",
        "plugin_id": "acme.local.trainer",
        "target_resource_id": "gpu-slot-0",
        "artifact_digest": digest,
        "auto_enable": True,
    }

    list_route = respx_mock.get(f"{API}/admin/trainer-plugins/trials").mock(
        return_value=httpx.Response(200, json=[_trial_job()])
    )
    trials = client.trainer_plugins.list_trials("yoao.trainer.ultralytics", 15)
    assert len(trials) == 1
    assert trials[0].id == UUID(TRIAL_UUID)
    assert dict(list_route.calls.last.request.url.params) == {
        "plugin_id": "yoao.trainer.ultralytics",
        "limit": "15",
    }

    get_route = respx_mock.get(f"{API}/admin/trainer-plugins/trials/{TRIAL_UUID}").mock(
        return_value=httpx.Response(
            200,
            json=_trial_job(status="succeeded", result_plugin=_plugin_record()),
        )
    )
    fetched = client.trainer_plugins.get_trial(UUID(TRIAL_UUID))
    assert get_route.called
    assert fetched.status == "succeeded"
    assert isinstance(fetched.result_plugin, TrainerPluginRecord)
    assert fetched.result_plugin.approved_artifact == {
        "kind": "oci_image",
        "digest": "a" * 64,
    }

    cancel_route = respx_mock.post(
        f"{API}/admin/trainer-plugins/trials/{TRIAL_UUID}/cancel"
    ).mock(
        return_value=httpx.Response(
            200, json=_trial_job(status="cancelled", cancel_requested=True)
        )
    )
    cancelled = client.trainer_plugins.cancel_trial(TRIAL_UUID)
    assert cancel_route.called
    assert cancelled.status == "cancelled"
    assert cancelled.cancel_requested is True

    retry_route = respx_mock.post(
        f"{API}/admin/trainer-plugins/acme%2Ftrainer/trials"
    ).mock(return_value=httpx.Response(202, json=_trial_job(plugin_id="acme/trainer")))
    retried = client.trainer_plugins.retry_trial("acme/trainer")
    assert retried.plugin_id == "acme/trainer"
    assert json.loads(retry_route.calls.last.request.content) == {}

    client.trainer_plugins.retry_trial(
        "acme/trainer",
        target_resource_id="gpu-slot-1",
        artifact_digest=digest,
        auto_enable=False,
    )
    assert json.loads(retry_route.calls.last.request.content) == {
        "target_resource_id": "gpu-slot-1",
        "artifact_digest": digest,
        "auto_enable": False,
    }


def test_trainer_plugin_lifecycle_sdk_methods_preserved(client, respx_mock):
    respx_mock.get(f"{API}/admin/trainer-plugins").mock(
        return_value=httpx.Response(200, json=[_plugin_record()])
    )
    respx_mock.get(f"{API}/admin/trainer-plugins/yoao.trainer.ultralytics").mock(
        return_value=httpx.Response(200, json=_plugin_record())
    )
    enable_route = respx_mock.post(
        f"{API}/admin/trainer-plugins/yoao.trainer.ultralytics/enable"
    ).mock(
        return_value=httpx.Response(
            200, json=_plugin_record(status="enabled", revision=3)
        )
    )
    disable_route = respx_mock.post(
        f"{API}/admin/trainer-plugins/yoao.trainer.ultralytics/disable"
    ).mock(
        return_value=httpx.Response(
            200, json=_plugin_record(status="disabled", revision=4)
        )
    )
    retire_route = respx_mock.post(
        f"{API}/admin/trainer-plugins/yoao.trainer.ultralytics/retire"
    ).mock(
        return_value=httpx.Response(
            200, json=_plugin_record(status="retired", revision=5)
        )
    )

    assert len(client.trainer_plugins.list()) == 1
    assert client.trainer_plugins.get("yoao.trainer.ultralytics").revision == 2
    assert (
        client.trainer_plugins.enable(
            "yoao.trainer.ultralytics", expected_revision=2
        ).status
        == "enabled"
    )
    assert (
        client.trainer_plugins.disable(
            "yoao.trainer.ultralytics", expected_revision=3
        ).status
        == "disabled"
    )
    assert (
        client.trainer_plugins.retire(
            "yoao.trainer.ultralytics", expected_revision=4
        ).status
        == "retired"
    )
    assert json.loads(enable_route.calls.last.request.content) == {
        "expected_revision": 2
    }
    assert json.loads(disable_route.calls.last.request.content) == {
        "expected_revision": 3
    }
    assert json.loads(retire_route.calls.last.request.content) == {
        "expected_revision": 4
    }


def test_cli_trainer_removed_commands_and_help():
    help_result = runner.invoke(app, ["plugins", "trainer", "--help"], env=ENV)
    assert help_result.exit_code == 0
    for stale_word in ("register", "qualify"):
        assert not re.search(rf"\b{stale_word}\b", help_result.output)
    for stale in ("--manifest", "--capabilities", "--report", "local-plugins.json"):
        assert stale not in help_result.output
    for expected in (
        "trial",
        "retry-trial",
        "trials",
        "cancel-trial",
        "list",
        "get",
        "enable",
        "disable",
        "retire",
    ):
        assert expected in help_result.output

    reg = runner.invoke(app, ["plugins", "trainer", "register"], env=ENV)
    assert reg.exit_code == 2
    qual = runner.invoke(app, ["plugins", "trainer", "qualify", "demo"], env=ENV)
    assert qual.exit_code == 2


def test_cli_trainer_trial_and_retry_commands(respx_mock):
    image_ref = f"ghcr.io/yoao-labs/trainer-ultralytics@sha256:{'a' * 64}"
    digest = "e" * 64
    start_route = respx_mock.post(f"{API}/admin/trainer-plugins/trials").mock(
        return_value=httpx.Response(202, json=_trial_job())
    )

    missing_image = runner.invoke(
        app, ["plugins", "trainer", "trial", "--json"], env=ENV
    )
    assert missing_image.exit_code == 1
    assert not start_route.called

    missing_plugin_id = runner.invoke(
        app,
        ["plugins", "trainer", "trial", "--execution-mode", "local_process", "--json"],
        env=ENV,
    )
    assert missing_plugin_id.exit_code == 1
    assert not start_route.called

    bad_mode = runner.invoke(
        app,
        ["plugins", "trainer", "trial", "--execution-mode", "ssh", "--json"],
        env=ENV,
    )
    assert bad_mode.exit_code == 1
    assert not start_route.called

    container_res = runner.invoke(
        app,
        [
            "plugins",
            "trainer",
            "trial",
            "--execution-mode",
            "container",
            "--image",
            image_ref,
            "--catalog-id",
            "official-ultralytics",
            "--no-auto-enable",
            "--json",
        ],
        env=ENV,
    )
    assert container_res.exit_code == 0
    assert json.loads(container_res.stdout)["id"] == TRIAL_UUID
    assert json.loads(start_route.calls.last.request.content) == {
        "execution_mode": "container",
        "image": image_ref,
        "catalog_id": "official-ultralytics",
        "auto_enable": False,
    }

    local_res = runner.invoke(
        app,
        [
            "plugins",
            "trainer",
            "trial",
            "--execution-mode",
            "local_process",
            "--plugin-id",
            "acme.local.trainer",
            "--target-resource-id",
            "gpu-slot-0",
            "--artifact-digest",
            digest,
            "--auto-enable",
            "--json",
        ],
        env=ENV,
    )
    assert local_res.exit_code == 0
    assert json.loads(start_route.calls.last.request.content) == {
        "execution_mode": "local_process",
        "plugin_id": "acme.local.trainer",
        "target_resource_id": "gpu-slot-0",
        "artifact_digest": digest,
        "auto_enable": True,
    }

    retry_route = respx_mock.post(
        f"{API}/admin/trainer-plugins/acme.local.trainer/trials"
    ).mock(
        return_value=httpx.Response(
            202, json=_trial_job(plugin_id="acme.local.trainer")
        )
    )
    retry_res = runner.invoke(
        app,
        [
            "plugins",
            "trainer",
            "retry-trial",
            "acme.local.trainer",
            "--target-resource-id",
            "gpu-slot-0",
            "--artifact-digest",
            digest,
            "--no-auto-enable",
            "--json",
        ],
        env=ENV,
    )
    assert retry_res.exit_code == 0
    assert json.loads(retry_res.stdout)["plugin_id"] == "acme.local.trainer"
    assert json.loads(retry_route.calls.last.request.content) == {
        "target_resource_id": "gpu-slot-0",
        "artifact_digest": digest,
        "auto_enable": False,
    }


def test_cli_trainer_trials_list_get_and_cancel(respx_mock):
    list_route = respx_mock.get(f"{API}/admin/trainer-plugins/trials").mock(
        return_value=httpx.Response(200, json=[_trial_job()])
    )
    list_res = runner.invoke(
        app,
        [
            "plugins",
            "trainer",
            "trials",
            "--plugin-id",
            "yoao.trainer.ultralytics",
            "--limit",
            "10",
            "--json",
        ],
        env=ENV,
    )
    assert list_res.exit_code == 0
    assert json.loads(list_res.stdout)[0]["id"] == TRIAL_UUID
    assert dict(list_route.calls.last.request.url.params) == {
        "plugin_id": "yoao.trainer.ultralytics",
        "limit": "10",
    }

    get_route = respx_mock.get(f"{API}/admin/trainer-plugins/trials/{TRIAL_UUID}").mock(
        return_value=httpx.Response(200, json=_trial_job(status="running"))
    )
    get_res = runner.invoke(
        app,
        ["plugins", "trainer", "trials", "--trial-id", TRIAL_UUID, "--json"],
        env=ENV,
    )
    assert get_res.exit_code == 0
    assert get_route.called
    assert json.loads(get_res.stdout)["status"] == "running"

    conflict_res = runner.invoke(
        app,
        [
            "plugins",
            "trainer",
            "trials",
            "--trial-id",
            TRIAL_UUID,
            "--plugin-id",
            "yoao.trainer.ultralytics",
            "--json",
        ],
        env=ENV,
    )
    assert conflict_res.exit_code == 1

    bad_uuid_res = runner.invoke(
        app,
        ["plugins", "trainer", "trials", "--trial-id", "not-a-uuid", "--json"],
        env=ENV,
    )
    assert bad_uuid_res.exit_code == 1

    cancel_route = respx_mock.post(
        f"{API}/admin/trainer-plugins/trials/{TRIAL_UUID}/cancel"
    ).mock(
        return_value=httpx.Response(
            200, json=_trial_job(status="cancelled", cancel_requested=True)
        )
    )
    no_yes = runner.invoke(
        app,
        ["plugins", "trainer", "cancel-trial", TRIAL_UUID, "--json"],
        env=ENV,
    )
    assert no_yes.exit_code == 2
    assert "--yes" in no_yes.output
    assert not cancel_route.called

    confirmed = runner.invoke(
        app,
        ["plugins", "trainer", "cancel-trial", TRIAL_UUID, "--yes", "--json"],
        env=ENV,
    )
    assert confirmed.exit_code == 0
    assert cancel_route.called
    assert json.loads(confirmed.stdout)["status"] == "cancelled"


def test_trainer_trial_discovery_catalog_bindings():
    assert describe_operation("trainer_plugins.start_trial")["name"] == (
        "POST /api/v1/admin/trainer-plugins/trials"
    )
    assert describe_operation("plugins.trainer.trial")["name"] == (
        "POST /api/v1/admin/trainer-plugins/trials"
    )
    assert describe_operation("plugins.trainer.retry-trial")["name"] == (
        "POST /api/v1/admin/trainer-plugins/{plugin_id}/trials"
    )
    cancel = describe_operation("plugins.trainer.cancel-trial")
    assert (
        cancel["name"] == "POST /api/v1/admin/trainer-plugins/trials/{trial_id}/cancel"
    )
    assert cancel["cli"][0]["confirmation"] is True
    list_trials = describe_operation("trainer_plugins.list_trials")
    assert list_trials["name"] == "GET /api/v1/admin/trainer-plugins/trials"
    assert "plugins.trainer.trials" in list_trials["cli_aliases"]
    get_trial = describe_operation("trainer_plugins.get_trial")
    assert get_trial["name"] == "GET /api/v1/admin/trainer-plugins/trials/{trial_id}"
    assert "plugins.trainer.trials" in get_trial["cli_aliases"]
    with pytest.raises(ValueError, match="ambiguous CLI alias"):
        describe_operation("plugins.trainer.trials")
