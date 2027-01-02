import hashlib
from io import BytesIO
import json
import tarfile
from zipfile import ZipFile

import pytest

import sdk_bundle as bundle


@pytest.fixture
def inputs(monkeypatch):
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv(
        "GITHUB_WORKFLOW_REF",
        "YOAO-Labs/YOAO/.github/workflows/sdk-integration.yml@refs/heads/dev",
    )
    monkeypatch.setenv("GITHUB_RUN_ID", "124")
    monkeypatch.setenv("GITHUB_RUN_ATTEMPT", "1")
    return {
        "root": 10,
        "versions": {
            "yoao-sdk": "1.2.0",
            "yoao-plugin-sdk": "2.0.0rc1",
            "@yoao/plugin-sdk": "2.0.0-rc.1",
        },
        "repositories": {
            repo: {"checkout_sha": str(i) * 40}
            for i, repo in enumerate(bundle.BRANCHES, 1)
        },
    }


def tar(path, name, content):
    with tarfile.open(path, "w:gz") as archive:
        info = tarfile.TarInfo(name)
        info.size = len(content)
        archive.addfile(info, BytesIO(content))


def build(directory, requirement="<2"):
    for name, version in (("yoao-sdk", "1.2.0"), ("yoao-plugin-sdk", "2.0.0rc1")):
        stem = name.replace("-", "_") + "-" + version
        metadata = f"Name: {name}\nVersion: {version}\n"
        if name == "yoao-plugin-sdk":
            for extra in ("inference", "inference-runtime"):
                metadata += f'Requires-Dist: yoao-sdk[protocol]{requirement}; extra == "{extra}"\n'
        with ZipFile(directory / f"{stem}-py3-none-any.whl", "w") as archive:
            archive.writestr(f"{stem}.dist-info/METADATA", metadata)
            archive.writestr(
                f"{stem}.dist-info/WHEEL", "Root-Is-Purelib: true\nTag: py3-none-any\n"
            )
    tar(
        directory / "yoao_sdk-1.2.0.tar.gz",
        "yoao_sdk-1.2.0/PKG-INFO",
        b"Name: yoao-sdk\nVersion: 1.2.0\n",
    )
    tar(
        directory / "yoao-plugin-sdk-2.0.0-rc.1.tgz",
        "package/package.json",
        b'{"name":"@yoao/plugin-sdk","version":"2.0.0-rc.1"}',
    )


def test_complete_bundle_contains_only_validated_distributions(tmp_path, inputs):
    build(tmp_path)
    expected = {
        p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in tmp_path.iterdir()
    }
    checksum = bundle.seal(tmp_path, inputs)
    assert (
        checksum
        == hashlib.sha256((tmp_path / "sdk-manifest.json").read_bytes()).hexdigest()
    )
    files = bundle.verify_bundle(tmp_path, inputs, checksum)
    assert {name: entry["sha256"] for name, entry in files.items()} == expected
    assert files["yoao-plugin-sdk-2.0.0-rc.1.tgz"]["package"] == "@yoao/plugin-sdk"


@pytest.mark.parametrize(
    "change", ["same-version", "missing", "extra", "manifest", "run", "attempt", "docs"]
)
def test_consumers_reject_mixed_or_replaced_inputs(
    tmp_path, inputs, monkeypatch, change
):
    build(tmp_path)
    checksum = bundle.seal(tmp_path, inputs)
    wheel = next(tmp_path.glob("yoao_sdk-*.whl"))
    if change == "same-version":
        with ZipFile(wheel, "a") as archive:
            archive.writestr("yoao/__init__.py", "replacement")
    elif change == "missing":
        next(tmp_path.glob("*.tar.gz")).unlink()
    elif change == "extra":
        (tmp_path / "extra.whl").write_bytes(wheel.read_bytes())
    elif change == "manifest":
        (tmp_path / bundle.MANIFEST).write_text("{}")
    elif change == "run":
        monkeypatch.setenv("GITHUB_RUN_ID", "125")
    elif change == "attempt":
        monkeypatch.setenv("GITHUB_RUN_ATTEMPT", "2")
    else:
        inputs["repositories"]["YOAO-Docs"]["checkout_sha"] = "9" * 40
    with pytest.raises(ValueError, match="mismatch|file set|another snapshot"):
        bundle.verify_bundle(tmp_path, inputs, checksum)


@pytest.mark.parametrize("change", ["protocol", "npm", "python", "sdist", "extra"])
def test_invalid_candidates_cannot_be_sealed(tmp_path, inputs, change):
    build(tmp_path, requirement=">=2" if change == "protocol" else "<2")
    if change == "npm":
        tar(
            next(tmp_path.glob("*.tgz")),
            "package/package.json",
            b'{"name":"@yoao/plugin-sdk","version":"2.0.0"}',
        )
    elif change == "python":
        inputs["versions"]["@yoao/plugin-sdk"] = "2.1.0"
    elif change == "sdist":
        tar(
            next(tmp_path.glob("*.tar.gz")),
            "yoao_sdk-1.2.0/PKG-INFO",
            b"Name: yoao-sdk\nVersion: 1.1.0\n",
        )
    elif change == "extra":
        (tmp_path / "unrelated.tgz").write_bytes(b"another package")
    with pytest.raises(ValueError):
        bundle.seal(tmp_path, inputs)
    assert not (tmp_path / bundle.MANIFEST).exists()


@pytest.mark.parametrize(
    "field",
    [
        "attempt",
        "checkout",
        "missing",
        "conclusion",
        "manifest_sha256",
        "verified_files",
        "repository",
        "track",
    ],
)
def test_collection_requires_each_current_checkout_and_passed_receipt(
    tmp_path, inputs, field
):
    matrix = [
        {
            "id": "documentation",
            "repo": "YOAO-Docs",
            "sources": list(bundle.BRANCHES),
            "python": "3.11",
            "node": "22",
        },
        {
            "id": "distributions",
            "repo": "YOAO",
            "sources": ["YOAO"],
            "python": "3.11",
            "node": "",
        },
    ]
    files = {"platform.whl": {"sha256": "1" * 64}}
    for suite in matrix:
        shas = bundle.checkout_shas(inputs, suite["sources"])
        result = bundle.receipt(inputs, suite, shas, "a" * 64, files, "success")
        bundle.write_new(tmp_path / (suite["id"] + ".json"), result)
    rows = bundle.collect(tmp_path, inputs, matrix, "a" * 64, files)
    assert rows[0]["checkouts"]["YOAO-Plugins"] == "2" * 40
    assert rows[1]["verified_files"]["platform.whl"] == "1" * 64
    path = tmp_path / "documentation.json"
    if field == "missing":
        path.unlink()
    else:
        record = json.loads(path.read_bytes())
        if field == "checkout":
            record["checkouts"]["YOAO-Plugins"] = "0" * 40
        else:
            record[field] = "failure"
        path.write_text(json.dumps(record))
    with pytest.raises(ValueError, match="receipt"):
        bundle.collect(tmp_path, inputs, matrix, "a" * 64, files)


def test_suites_reads_shared_python_matrix_from_yoao_registry(tmp_path):
    registry = tmp_path / "YOAO/scripts/ci/test-suites.json"
    registry.parent.mkdir(parents=True)
    registry.write_text(
        json.dumps({"plugin_sdk_python_versions": ["3.10", "3.11", "3.12"]}),
        encoding="utf-8",
    )
    wf_dir = tmp_path / "YOAO-Plugins/.github/workflows"
    wf_dir.mkdir(parents=True)
    (wf_dir / "plugin-python.yml").write_text(
        """jobs:
  uv-source-contract:
    steps: [{uses: actions/setup-python@v5, with: {python-version: "3.12"}}]
  libreyolo-python311:
    steps: [{uses: actions/setup-python@v5, with: {python-version: "3.11"}}]
  ultralytics-yolo-python312:
    steps: [{uses: actions/setup-python@v5, with: {python-version: "3.12"}}]
  rapidocr-python310:
    steps: [{uses: actions/setup-python@v5, with: {python-version: "3.10"}}]
  onnxtools-python310:
    steps: [{uses: actions/setup-python@v5, with: {python-version: "3.10"}}]
  grounded-sam2-python310:
    steps: [{uses: actions/setup-python@v5, with: {python-version: "3.10"}}]
  sam3-python312:
    steps: [{uses: actions/setup-python@v5, with: {python-version: "3.12"}}]
""",
        encoding="utf-8",
    )
    (wf_dir / "plugin-trainer.yml").write_text(
        """jobs:
  trainer-libreyolo-python312:
    steps: [{uses: actions/setup-python@v5, with: {python-version: "3.12"}}]
  trainer-ultralytics-yolo-python312:
    steps: [{uses: actions/setup-python@v5, with: {python-version: "3.12"}}]
""",
        encoding="utf-8",
    )
    planned = bundle.suites(tmp_path)
    by_id = {entry["id"]: entry for entry in planned}
    assert by_id["protocol-310"]["repo"] == "YOAO"
    assert by_id["protocol-312"]["sources"] == ["YOAO"]
    assert by_id["javascript"]["repo"] == "YOAO"
    assert by_id["locks"]["sources"] == ["YOAO", "YOAO-Plugins"]
    assert by_id["documentation"]["sources"] == ["YOAO", "YOAO-Plugins", "YOAO-Docs"]
    assert all("Plugin-SDK" not in entry["sources"] for entry in planned)
