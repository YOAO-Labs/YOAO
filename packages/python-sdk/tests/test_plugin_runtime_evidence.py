from yoao.plugin_deployment import LocalPluginDeployment

from .support_plugin_deployment import Core, LocalDocker, config, report_file


def test_install_accepts_published_plugin_runtime_evidence(tmp_path):
    core = Core()
    deployment = LocalPluginDeployment(
        core, "https://api.example", tmp_path / "state", LocalDocker(core.events)
    )
    deployment.prepare(config())

    assert deployment.install(report_file(tmp_path)).installation.status == "active"
