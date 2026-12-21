import pytest

from yoao.errors import SDKError
from yoao.plugin_deployment import LocalPluginDeployment

from .support_plugin_deployment import Core, LocalDocker, config, report_file


def test_install_accepts_published_plugin_runtime_evidence(tmp_path):
    core = Core()
    deployment = LocalPluginDeployment(
        core, "https://api.example", tmp_path / "state", LocalDocker(core.events)
    )
    deployment.prepare(config())

    assert deployment.install(report_file(tmp_path)).installation.status == "active"


@pytest.fixture
def unconfirmed_restart(tmp_path, monkeypatch):
    core = Core()
    docker = LocalDocker(core.events)
    deployment = LocalPluginDeployment(
        core, "https://api.example", tmp_path / "state", docker
    )
    deployment.prepare(config())
    original = deployment.install(report_file(tmp_path))
    previous_launch = core.launch
    activate = core.activate

    def lose_response(installation_id, request):
        activate(installation_id, request)
        raise TimeoutError("activation response lost")

    with monkeypatch.context() as patch:
        patch.setattr(core, "activate", lose_response)
        with pytest.raises(TimeoutError):
            deployment.restart(
                expected_revision=original.installation.revision,
                expected_launch_identity=previous_launch,
            )

    assert core.result.installation.status == "active"
    assert core.launch["container_id"] != previous_launch["container_id"]
    return deployment, core, docker, original.installation.revision, previous_launch


@pytest.mark.parametrize("fresh_snapshot", [False, True])
def test_restart_recovers_committed_candidate_without_replacing_it(
    unconfirmed_restart, fresh_snapshot
):
    deployment, core, docker, old_revision, old_launch = unconfirmed_restart
    committed = core.result
    events = core.events.copy()

    recovered = deployment.restart(
        expected_revision=committed.installation.revision
        if fresh_snapshot
        else old_revision,
        expected_launch_identity=core.launch if fresh_snapshot else old_launch,
    )

    assert recovered == committed
    receipt = deployment.store.load()
    assert receipt["launch"] == core.launch
    assert receipt["started_at"] == docker.started_at
    assert receipt["launch_history"][-1]["launch"] == old_launch
    assert not receipt.get("requires_inspection")
    assert "restart_candidate" not in receipt
    with pytest.raises(SDKError):
        deployment.restart(expected_revision=old_revision)
    with pytest.raises(SDKError):
        deployment.restart(expected_launch_identity=old_launch)
    assert core.events == events


@pytest.mark.parametrize("mismatch", ["platform", "runtime", "command"])
def test_restart_keeps_unconfirmed_candidate_on_identity_mismatch(
    unconfirmed_restart, mismatch
):
    deployment, core, docker, old_revision, old_launch = unconfirmed_restart
    pending = deployment.store.load()["restart_candidate"]
    events = core.events.copy()
    identity = old_launch
    if mismatch == "platform":
        core.launch = {**core.launch, "container_id": "1" * 64}
    elif mismatch == "runtime":
        docker.started_at = "another-start"
    else:
        identity = {**old_launch, "container_id": "2" * 64}

    with pytest.raises(SDKError):
        deployment.restart(
            expected_revision=old_revision, expected_launch_identity=identity
        )

    receipt = deployment.store.load()
    assert receipt["requires_inspection"]
    assert receipt["restart_candidate"] == pending
    assert receipt["launch"] == old_launch
    assert core.events == events
