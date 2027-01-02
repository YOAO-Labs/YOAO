import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import tomllib
from zipfile import ZipFile

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "ci/sdk_pins.py"
spec = importlib.util.spec_from_file_location("sdk_pins", SCRIPT)
assert spec and spec.loader
pins = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pins)


def wheel(directory: Path, name: str, version: str) -> Path:
    stem = f"{name.replace('-', '_')}-{version}"
    path = directory / f"{stem}-py3-none-any.whl"
    with ZipFile(path, "w") as archive:
        archive.writestr(
            f"{stem}.dist-info/METADATA",
            f"Metadata-Version: 2.4\nName: {name}\nVersion: {version}\n"
            "Provides-Extra: inference-runtime\nProvides-Extra: protocol\n",
        )
        archive.writestr(
            f"{stem}.dist-info/WHEEL",
            "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        )
        archive.writestr(f"{stem}.dist-info/RECORD", "")
    return path


@pytest.fixture
def wheels(tmp_path: Path) -> Path:
    directory = tmp_path / "release artifacts"
    directory.mkdir()
    wheel(directory, "yoao-sdk", "0.21.10")
    wheel(directory, "yoao-plugin-sdk", "0.2.1")
    (directory / "SHA256SUMS").touch()
    return directory


def test_wheel_set_must_be_complete_unambiguous_and_match_metadata(tmp_path: Path):
    sdk = wheel(tmp_path, "yoao-sdk", "0.21.0")
    with pytest.raises(ValueError):
        pins.read_pins(tmp_path, preview=False)
    wheel(tmp_path, "yoao-plugin-sdk", "0.2.0")
    extra = wheel(tmp_path, "yoao-sdk", "0.21.1")
    with pytest.raises(ValueError):
        pins.read_pins(tmp_path, preview=False)
    sdk.replace(extra)
    with pytest.raises(ValueError):
        pins.read_pins(tmp_path, preview=False)


def test_prerelease_is_preview_only(tmp_path: Path):
    wheel(tmp_path, "yoao-sdk", "0.22.0rc1")
    wheel(tmp_path, "yoao-plugin-sdk", "0.2.0")
    with pytest.raises(ValueError):
        pins.read_pins(tmp_path, preview=False)
    preview = pins.read_pins(tmp_path, preview=True)
    assert str(preview["yoao-sdk"].version) == "0.22.0rc1"


def test_plugin_pyproject_uses_pypi_without_downgrading(tmp_path: Path, wheels: Path):
    plugin = pins.read_pins(wheels, preview=False)["yoao-plugin-sdk"]
    path = tmp_path / "pyproject.toml"
    original = """[project]
name = "example-trainer"
dependencies = ["yoao-plugin-sdk[trainer]==0.2.0", "pydantic>=2.5"]
[tool.uv.sources]
yoao-plugin-sdk = { url = "https://example.org/snapshot.tar.gz", subdirectory = "packages/plugin-sdk-python" }
"""
    path.write_text(original)
    result = pins.pyproject(path, (plugin,))
    assert tomllib.loads(result) == {
        "project": {
            "name": "example-trainer",
            "dependencies": ["yoao-plugin-sdk[trainer]==0.2.1", "pydantic>=2.5"],
        },
    }
    path.write_text(result)
    assert pins.pyproject(path, (plugin,)) == result
    path.write_text(original.replace("0.2.0", "0.2.2"))
    with pytest.raises(ValueError):
        pins.pyproject(path, (plugin,))


def test_preview_resolves_local_wheels_then_production_keeps_only_other_sources(
    tmp_path: Path, wheels: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("UV_OFFLINE", "1")
    path = tmp_path / "pyproject.toml"
    path.write_text("""[project]
name = "example-plugin"
version = "1.0.0"
requires-python = ">=3.11"
dependencies = []
""")
    subprocess.run(["uv", "lock"], cwd=tmp_path, check=True)
    path.write_text("""[project]
name = "example-plugin"
version = "1.0.0"
requires-python = ">=3.11"
dependencies = [
    "yoao-plugin-sdk[inference-runtime]==0.2.0",
    "yoao-sdk[protocol]==0.21.9",
]
[tool.uv.sources]
yoao-plugin-sdk = { url = "https://example.org/old-plugin.tar.gz" }
yoao-sdk = { url = "https://example.org/old-sdk.tar.gz" }
native = { path = "native", editable = false }
""")
    preview = tuple(pins.read_pins(wheels, preview=True).values())
    rendered = pins.pyproject(path, preview)
    path.write_text(rendered)
    monkeypatch.setenv("UV_PYTHON", "3.9")
    pins.lock_project(tmp_path, preview)
    assert pins.pyproject(path, preview) == rendered
    locked = tomllib.loads((tmp_path / "uv.lock").read_text())["package"]
    assert {
        (tmp_path / p["source"]["path"]).resolve()
        for p in locked
        if p["name"].startswith("yoao-")
    } == {p.resolve() for p in wheels.glob("*.whl")}
    release = tuple(pins.read_pins(wheels, preview=False).values())
    project = tomllib.loads(pins.pyproject(path, release))
    assert project["project"]["dependencies"] == [
        "yoao-plugin-sdk[inference-runtime]==0.2.1",
        "yoao-sdk[protocol]==0.21.10",
    ]
    assert project["tool"]["uv"]["sources"] == {
        "native": {"path": "native", "editable": False}
    }


def test_requirements_use_verified_bytes_and_reject_pin_rollback(
    tmp_path: Path, wheels: Path
):
    path = tmp_path / "first-party-requirements.lock"
    artifact = wheels / "yoao_sdk-0.21.10-py3-none-any.whl"
    digest = hashlib.sha256(artifact.read_bytes()).hexdigest()
    release = pins.read_pins(wheels, preview=False)["yoao-sdk"]
    preview = pins.read_pins(wheels, preview=True)["yoao-sdk"]
    assert (
        pins.requirements(path, (release,))
        == f"yoao-sdk==0.21.10 --hash=sha256:{digest}\n"
    )
    assert (
        pins.requirements(path, (preview,))
        == f"yoao-sdk @ {artifact.as_uri()} --hash=sha256:{digest}\n"
    )
    path.write_text(f"yoao-sdk==0.22.0 --hash=sha256:{digest}\n")
    with pytest.raises(ValueError):
        pins.requirements(path, (release,))


def test_public_wheels_must_reach_the_index(
    tmp_path: Path, wheels: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("UV_OFFLINE", "1")
    monkeypatch.setenv("UV_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("UV_DEFAULT_INDEX", tmp_path.as_uri())
    release = pins.read_pins(wheels, preview=False)
    path = tmp_path / "first-party-requirements.lock"
    path.write_text(pins.requirements(path, tuple(release.values())))

    def publish(name: str):
        artifact = release[name].wheel
        index = tmp_path / name
        index.mkdir()
        (index / artifact.name).hardlink_to(artifact)
        (index / "index.html").write_text(
            f'<a href="{artifact.name}">{artifact.name}</a>'
        )

    publish("yoao-sdk")
    monkeypatch.setattr(pins, "sleep", lambda _: None)
    with pytest.raises(subprocess.CalledProcessError) as error:
        pins.wait_for_public_wheels(path)
    assert error.value.returncode == 1

    monkeypatch.setattr(pins, "sleep", lambda _: publish("yoao-plugin-sdk"))
    pins.wait_for_public_wheels(path)
    assert (tmp_path / "yoao-plugin-sdk/index.html").exists()


def test_invalid_requirements_do_not_wait(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("UV_OFFLINE", "1")
    monkeypatch.setattr(pins, "sleep", lambda _: pytest.fail("unexpected retry"))
    with pytest.raises(subprocess.CalledProcessError) as error:
        pins.wait_for_public_wheels(tmp_path / "missing.lock")
    assert error.value.returncode == 2


def test_release_rejects_wrong_registry_or_wheel_bytes(wheels: Path):
    pin = pins.read_pins(wheels, preview=False)["yoao-plugin-sdk"]
    artifact = wheels / "yoao_plugin_sdk-0.2.1-py3-none-any.whl"
    package = {
        "version": "0.2.1",
        "source": {"registry": "https://pypi.org/simple"},
        "wheels": [
            {
                "url": f"https://files.pythonhosted.org/packages/{artifact.name}",
                "hash": "sha256:" + hashlib.sha256(artifact.read_bytes()).hexdigest(),
            }
        ],
    }
    path = wheels / "uv.lock"
    pins.verify_wheel(path, package, pin)
    with pytest.raises(ValueError):
        pins.verify_wheel(
            path, {**package, "source": {"registry": "https://example.org/simple"}}, pin
        )
    package["wheels"][0]["hash"] = "sha256:" + "0" * 64
    with pytest.raises(ValueError):
        pins.verify_wheel(path, package, pin)


def test_only_manifest_entries_using_uv_lock_receive_its_hash(tmp_path: Path):
    path = tmp_path / "manifest.json"
    path.write_text(
        json.dumps(
            {
                "extension": {
                    "lockfile": "uv.lock",
                    "lockfile_sha256": "old",
                    "target_artifacts": [
                        {"lockfile": "uv.lock", "lockfile_sha256": "old"},
                        {"lockfile": "requirements.lock", "lockfile_sha256": "other"},
                    ],
                }
            }
        )
    )
    (tmp_path / "uv.lock").write_bytes(b"new lock\n")
    pins.update_manifest(tmp_path)
    extension = json.loads(path.read_text())["extension"]
    expected = hashlib.sha256(b"new lock\n").hexdigest()
    assert extension["lockfile_sha256"] == expected
    assert [entry["lockfile_sha256"] for entry in extension["target_artifacts"]] == [
        expected,
        "other",
    ]
