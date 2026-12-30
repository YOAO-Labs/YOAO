import hashlib
import subprocess

import pytest

import sdk_released as released


@pytest.mark.parametrize("failed", released.PHASES)
def test_failed_phase_does_not_report_later_stages_as_passed(tmp_path, failed):
    log = tmp_path / "phases"
    index = released.PHASES.index(failed)
    log.write_text("\n".join(released.PHASES[1 : index + 1]))
    stages = released.phase_results(log, 1)
    assert stages[failed] == "failure"
    assert all(stages[key] == "not_run" for key in released.PHASES[index + 1 :])


@pytest.mark.parametrize(
    "content",
    [
        "",
        "contract",
        "dependencies\nstartup",
        "dependencies\ndependencies\nstartup\ncontract",
    ],
)
def test_success_requires_every_phase_in_order(tmp_path, content):
    log = tmp_path / "phases"
    log.write_text(content)
    with pytest.raises(ValueError, match="stages"):
        released.phase_results(log, 0)


@pytest.mark.parametrize(
    "line",
    [
        "yoao-sdk @ file:///tmp/sdk.whl",
        "yoao-sdk @ git+https://example.org/sdk",
        "yoao-sdk>=1.0.0",
        "yoao-sdk==1.2.3rc0",
        "yoao-plugin-sdk==1.0.0",
    ],
)
def test_public_locks_reject_replacement_sources_and_wrong_packages(line):
    with pytest.raises(ValueError):
        released.requirements(line + " --hash=sha256:" + "a" * 64, {"yoao-sdk"})


def test_project_pin_requires_the_locked_wheel_and_pypi_source(tmp_path):
    path = tmp_path / "uv.lock"
    text = (
        '[[package]]\nname="yoao-sdk"\nversion="1.2.3"\n'
        'source={registry="https://pypi.org/simple"}\n'
        'wheels=[{url="https://files.pythonhosted.org/packages/yoao_sdk-1.2.3-py3-none-any.whl",hash="sha256:'
        + "a" * 64
        + '"}]\n'
    )
    path.write_text(text)
    assert released.uv_pins(path, {"yoao-sdk"}) == {
        "yoao-sdk": {
            "version": "1.2.3",
            "source": "https://pypi.org/simple",
            "sha256": "a" * 64,
        }
    }
    for invalid in (
        text.replace("registry=", "path="),
        text.replace("files.pythonhosted.org", "example.org"),
        text.replace("sha256:", "sha1:"),
        text + text,
    ):
        path.write_text(invalid)
        with pytest.raises(ValueError):
            released.uv_pins(path, {"yoao-sdk"})


@pytest.mark.parametrize(
    ("slug", "filename"),
    [
        ("libreyolo", "third-party-requirements.lock"),
        ("rapidocr", "requirements-cpu.txt"),
        ("onnxtools", "requirements-build.txt"),
        ("onnxtools", "requirements-runtime.txt"),
        ("onnxtools", "requirements-supervision.txt"),
        ("onnxtools", "requirements-vcs.txt"),
    ],
)
def test_released_rejects_modified_third_party_locks(tmp_path, slug, filename):
    repo = tmp_path / "YOAO-Plugins"
    plugin = repo / "plugins/inference" / slug
    plugin.mkdir(parents=True)
    public = repo / "scripts/first-party-requirements.lock"
    public.parent.mkdir()
    sdks = ["yoao-sdk", "yoao-plugin-sdk"]
    public.write_text("".join(f"{s}==1.0.0 --hash=sha256:{'a' * 64}\n" for s in sdks))
    (plugin / "uv.lock").write_text(
        "".join(
            f'[[package]]\nname="{s}"\nversion="1.0.0"\n'
            'source={registry="https://pypi.org/simple"}\n'
            f'wheels=[{{url="https://files.pythonhosted.org/packages/{s.replace("-", "_")}'
            f'-1.0.0-py3-none-any.whl",hash="sha256:{"a" * 64}"}}]\n'
            for s in sdks
        )
    )
    for lock in (
        [
            "requirements-build.txt",
            "requirements-runtime.txt",
            "requirements-supervision.txt",
            "requirements-vcs.txt",
        ]
        if slug == "onnxtools"
        else [filename]
    ):
        (plugin / lock).write_text("committed\n")
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.org",
            "-c",
            "core.hooksPath=/dev/null",
            "commit",
            "-qm",
            "locked inputs",
        ],
        cwd=repo,
        check=True,
    )
    suite = next(name for name in released.SUITES if name.startswith(f"{slug}-python"))
    locks, _ = released.locked_inputs(tmp_path, suite)
    key = f"YOAO-Plugins/plugins/inference/{slug}/{filename}"
    assert locks[key] == hashlib.sha256(b"committed\n").hexdigest()
    (plugin / filename).write_text("modified\n")
    with pytest.raises(ValueError, match="Modified SDK lock"):
        released.locked_inputs(tmp_path, suite)


def test_released_environment_cannot_resolve_candidates(tmp_path, monkeypatch):
    for key in (
        "PIP_FIND_LINKS",
        "UV_FIND_LINKS",
        "UV_PROJECT_ENVIRONMENT",
        "PYTHONPATH",
        "NODE_PATH",
        "SDK_MANIFEST_SHA256",
        "GITHUB_TOKEN",
        "PIP_CACHE_DIR",
        "UV_CACHE_DIR",
        "npm_config_cache",
    ):
        monkeypatch.setenv(key, "/candidates")
    env = released.isolated_env(tmp_path)
    assert "/candidates" not in env.values()
    assert env["PIP_INDEX_URL"] == "https://pypi.org/simple"
    for key in ("PIP_CACHE_DIR", "UV_CACHE_DIR", "npm_config_cache"):
        assert env[key].startswith(str(tmp_path) + "/")
