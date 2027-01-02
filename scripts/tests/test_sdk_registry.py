import base64
from collections import Counter
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import re
import stat
import subprocess
from urllib.error import HTTPError
from urllib.request import HTTPSHandler
from urllib.response import addinfourl
from zipfile import ZipFile

import pytest
import yaml

import sdk_registry


SDK = "repos/YOAO-Labs/YOAO"
SDK_SHA = "a" * 40
SDK_RELEASE = f"{SDK}/releases/tags/sdk-v1.2.3"
PLUGIN_RELEASE = f"{SDK}/releases/tags/plugin-sdk-v4.5.6"
SDK_REF = f"{SDK}/git/ref/tags/sdk-v1.2.3"
PLUGIN_REF = f"{SDK}/git/ref/tags/plugin-sdk-v4.5.6"
SDK_COMMIT = f"{SDK}/commits/refs/tags/sdk-v1.2.3"
PLUGIN_COMMIT = f"{SDK}/commits/refs/tags/plugin-sdk-v4.5.6"
SDK_SUMS = f"{SDK}/releases/assets/10"
PLUGIN_SUMS = f"{SDK}/releases/assets/20"
SDK_PYPI = "https://pypi.org/pypi/yoao-sdk/1.2.3/json"
SDK_SIMPLE = "https://pypi.org/simple/yoao-sdk/"
PLUGIN_PYPI = "https://pypi.org/pypi/yoao-plugin-sdk/4.5.6/json"
NPM = "https://registry.npmjs.org/@yoao%2fplugin-sdk/4.5.6"
TARBALL = "https://registry.npmjs.org/@yoao/plugin-sdk/-/plugin-sdk-4.5.6.tgz"
SDK_WHEEL = "yoao_sdk-1.2.3-py3-none-any.whl"
PLUGIN_WHEEL = "yoao_plugin_sdk-4.5.6-py3-none-any.whl"
FILES = "https://files.pythonhosted.org/packages/ab/cd/1234/"
SDK_DISPATCH = f"{SDK}/actions/workflows/sdk-publish.yml/dispatches"
PLUGIN_DISPATCH = f"{SDK}/actions/workflows/plugin-publish.yml/dispatches"


def build_plugin_wheel_bytes(
    version: str = "4.5.6", protocol_spec: str = ">=1.0.0,<2.0.0"
) -> bytes:
    buf = BytesIO()
    stem = f"yoao_plugin_sdk-{version}"
    metadata = (
        f"Metadata-Version: 2.4\nName: yoao-plugin-sdk\nVersion: {version}\n"
        f'Requires-Dist: yoao-sdk[protocol]{protocol_spec}; extra == "inference"\n'
        f'Requires-Dist: yoao-sdk[protocol]{protocol_spec}; extra == "inference-runtime"\n'
    )
    with ZipFile(buf, "w") as archive:
        archive.writestr(f"{stem}.dist-info/METADATA", metadata)
        archive.writestr(
            f"{stem}.dist-info/WHEEL",
            "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        )
    return buf.getvalue()


DEFAULT_PLUGIN_WHEEL_BYTES = build_plugin_wheel_bytes()


def plugin_pyproject_bytes(protocol_spec: str = ">=1.0.0,<2.0.0") -> bytes:
    return (
        '[project]\nname = "yoao-plugin-sdk"\n'
        "[project.optional-dependencies]\n"
        f'inference = ["yoao-sdk[protocol]{protocol_spec}"]\n'
        f'inference-runtime = ["yoao-sdk[protocol]{protocol_spec}"]\n'
    ).encode()


def release(tag, asset):
    return {
        "tag_name": tag,
        "draft": False,
        "prerelease": False,
        "published_at": "2026-01-01T00:00:00Z",
        "assets": [{"name": "SHA256SUMS", "id": asset, "state": "uploaded"}],
    }


def pypi(package, version, wheel, content):
    return {
        "info": {"name": package, "version": version, "yanked": False},
        "urls": [
            {
                "filename": wheel,
                "packagetype": "bdist_wheel",
                "yanked": False,
                "digests": {"sha256": hashlib.sha256(content).hexdigest()},
                "url": FILES + wheel,
            }
        ],
    }


def checksum(content, name):
    return f"{hashlib.sha256(content).hexdigest()}  {name}\n".encode()


class Services:
    def __init__(self, wheels):
        self.wheels = wheels
        self.reads = []
        self.writes = []
        self.missing = Counter()
        self.delays = []
        self.runs = {SDK_DISPATCH: 91041, PLUGIN_DISPATCH: 72811}
        self.failed_run = None
        self.plugin_bytes = DEFAULT_PLUGIN_WHEEL_BYTES
        sdk_sha256 = hashlib.sha256(b"sdk").hexdigest()
        integrity = base64.b64encode(hashlib.sha512(b"npm").digest()).decode()
        self.data = {
            SDK: {"visibility": "public", "default_branch": "dev"},
            SDK_RELEASE: release("sdk-v1.2.3", 10),
            PLUGIN_RELEASE: release("plugin-sdk-v4.5.6", 20),
            SDK_COMMIT: SDK_SHA.encode(),
            PLUGIN_COMMIT: SDK_SHA.encode(),
            SDK_REF: {"object": {"type": "commit", "sha": SDK_SHA}},
            PLUGIN_REF: {"object": {"type": "commit", "sha": SDK_SHA}},
            f"{SDK}/git/ref/heads/dev": {"object": {"type": "commit", "sha": SDK_SHA}},
            f"{SDK}/contents/packages/plugin-sdk-python/pyproject.toml?ref={SDK_SHA}": plugin_pyproject_bytes(),
            SDK_SUMS: checksum(b"sdk", SDK_WHEEL),
            PLUGIN_SUMS: checksum(self.plugin_bytes, PLUGIN_WHEEL)
            + checksum(b"npm", "yoao-plugin-sdk-4.5.6.tgz"),
            SDK_PYPI: pypi("yoao-sdk", "1.2.3", SDK_WHEEL, b"sdk"),
            SDK_SIMPLE: f'<a href="{FILES}{SDK_WHEEL}#sha256={sdk_sha256}">{SDK_WHEEL}</a>'.encode(),
            PLUGIN_PYPI: pypi(
                "yoao-plugin-sdk", "4.5.6", PLUGIN_WHEEL, self.plugin_bytes
            ),
            FILES + SDK_WHEEL: b"sdk",
            FILES + PLUGIN_WHEEL: self.plugin_bytes,
            NPM: {
                "name": "@yoao/plugin-sdk",
                "version": "4.5.6",
                "dist": {"tarball": TARBALL, "integrity": f"sha512-{integrity}"},
            },
            TARBALL: b"npm",
        }

    def read(self, url):
        self.reads.append(url)
        if self.missing[url]:
            self.missing[url] -= 1
            raise HTTPError(url, 404, "missing", {}, None)
        assert url in self.data, f"Unexpected network request: {url}"
        data = self.data[url]
        if isinstance(data, int):
            raise HTTPError(url, data, "failed", {}, None)
        return data if isinstance(data, bytes) else json.dumps(data).encode()

    def https(self, url):
        if self.data.get(url) == 302:
            response = addinfourl(
                BytesIO(), {"location": "https://other.invalid/"}, url, 302
            )
        else:
            response = addinfourl(BytesIO(self.read(url)), {}, url, 200)
        response.msg = "Fixture"
        return response

    def gh(self, command, **options):
        if command[:3] == ["gh", "run", "watch"]:
            run = int(command[3])
            repo = command[command.index("--repo") + 1].removeprefix("github.com/")
            assert "--exit-status" in command
            self.writes.append(("watch", repo, run))
            if self.failed_run == run and options.get("check"):
                raise subprocess.CalledProcessError(1, command)
            return subprocess.CompletedProcess(
                command, 1 if self.failed_run == run else 0
            )
        assert command[:2] == ["gh", "api"]
        endpoint = next(arg for arg in command if arg.startswith("repos/"))
        if "POST" in command:
            assert "X-GitHub-Api-Version: 2022-11-28" in command
            assert "--input" in command and "-" in command
            self.writes.append(("dispatch", endpoint, json.loads(options["input"])))
            body = json.dumps({"workflow_run_id": self.runs[endpoint]}).encode()
        else:
            try:
                body = self.read(endpoint)
            except HTTPError as exc:
                response = json.dumps({"status": str(exc.code)}).encode()
                return subprocess.CompletedProcess(command, 1, response, b"API error")
        return subprocess.CompletedProcess(command, 0, body, b"")

    def run(self, *args):
        return sdk_registry.main(
            [
                "--sdk-version",
                "1.2.3",
                "--sdk-sha",
                SDK_SHA,
                "--plugin-version",
                "4.5.6",
                "--wheels",
                str(self.wheels),
                *args,
            ]
        )


@pytest.fixture
def services(tmp_path, monkeypatch):
    services = Services(tmp_path / "wheels")
    monkeypatch.setenv("GH_TOKEN", "test-only")
    monkeypatch.setattr(subprocess, "run", services.gh)
    monkeypatch.setattr(
        HTTPSHandler, "https_open", lambda self, req: services.https(req.full_url)
    )
    monkeypatch.setattr(sdk_registry.time, "sleep", services.delays.append)
    return services


@pytest.fixture
def grouped(services, monkeypatch):
    for name, value in {
        "GH_READ_TOKEN": "read-only",
        "MODE": "publish",
        "GITHUB_SHA": SDK_SHA,
        "SDK_VERSION": "1.2.3",
        "PLUGIN_VERSION": "4.5.6",
    }.items():
        monkeypatch.setenv(name, value)

    def verify(command, **options):
        if command[0] == "gh":
            return services.gh(command, **options)
        assert command[1].endswith("sdk_handoff.py")
        assert command[2:] == ["verify", "--input", "handoff.json"]
        assert options["env"]["GH_TOKEN"] == "read-only"
        assert "test-only" not in options["env"].values()
        services.writes.append(("verify",))
        if services.fail_verification == services.writes.count(("verify",)):
            raise subprocess.CalledProcessError(2, command)
        return subprocess.CompletedProcess(command, 0)

    services.fail_verification = None
    monkeypatch.setattr(subprocess, "run", verify)
    return services


@pytest.mark.parametrize("failed", [None, 1, 2])
def test_rechecks_before_each_dispatch_and_discards_partial_receipt(
    grouped, tmp_path, failed
):
    grouped.fail_verification = failed
    grouped.missing.update(
        [SDK_RELEASE, SDK_REF, SDK_PYPI, PLUGIN_RELEASE, PLUGIN_REF, PLUGIN_PYPI, NPM]
    )
    grouped.missing[SDK_RELEASE] += 1
    grouped.missing[PLUGIN_RELEASE] += 1
    receipt = tmp_path / "official.json"
    assert grouped.run(
        "--publish", "--handoff", "handoff.json", "--receipt", str(receipt)
    ) == int(bool(failed))
    expected = ["verify", "dispatch", "watch"] * 2
    assert [item[0] for item in grouped.writes] == (
        expected[: 3 * failed - 2] if failed else expected
    )
    assert os.environ["GH_TOKEN"] == "test-only"
    if failed:
        assert not receipt.exists() and not list(grouped.wheels.iterdir())
    else:
        assert json.loads(receipt.read_text()) == {
            name: hashlib.sha256(data).hexdigest()
            for name, data in [
                ("yoao-sdk", b"sdk"),
                ("yoao-plugin-sdk", grouped.plugin_bytes),
                ("@yoao/plugin-sdk", b"npm"),
            ]
        }


def test_refresh_requires_current_approval_even_for_existing_releases(
    grouped, monkeypatch
):
    monkeypatch.setenv("MODE", "refresh")
    grouped.fail_verification = 1
    assert grouped.run("--handoff", "handoff.json") == 1
    assert grouped.writes == [("verify",)] and not list(grouped.wheels.iterdir())


@pytest.mark.parametrize(
    "override",
    [
        ("--sdk-sha", "d" * 40),
        ("--released-sdk-sha", "d" * 40),
        ("--released-plugin-sha", "e" * 40),
        ("--sdk-version", "2.0.0"),
        ("--plugin-version", "4.5.7"),
    ],
)
def test_grouped_overrides_are_never_used_for_registry_requests(grouped, override):
    with pytest.raises(SystemExit):
        grouped.run("--publish", "--handoff", "handoff.json", *override)
    assert not grouped.reads and not grouped.writes


def test_grouped_default_moving_to_an_unchanged_descendant_still_blocks(grouped):
    advanced = "e" * 40
    grouped.data[f"{SDK}/git/ref/heads/dev"]["object"]["sha"] = advanced
    grouped.data[f"{SDK}/compare/{SDK_SHA}...{advanced}?per_page=1"] = {
        "merge_base_commit": {"sha": SDK_SHA}
    }
    for sha in (SDK_SHA, advanced):
        grouped.data[f"{SDK}/contents/packages?ref={sha}"] = [
            {"name": "python-sdk", "type": "dir", "sha": "f" * 40}
        ]
    assert grouped.run("--publish", "--handoff", "handoff.json") == 1
    assert grouped.writes == [("verify",)]
    assert SDK_PYPI not in grouped.reads


def test_never_substitutes_publisher_for_missing_read_token(grouped, monkeypatch):
    monkeypatch.delenv("GH_READ_TOKEN")
    assert grouped.run("--publish", "--handoff", "handoff.json") == 1
    assert not grouped.writes


def test_verification_proofs_bind_tag_commit_and_registry_bytes(services):
    sdk, plugin = sdk_registry.releases(
        {"yoao-sdk": "1.2.3", "yoao-plugin-sdk": "4.5.6", "@yoao/plugin-sdk": "4.5.6"},
        {"YOAO": SDK_SHA},
    )
    sdk_wheel, sdk_proof = sdk_registry.verified_release(sdk)
    plugin_wheel, plugin_proof = sdk_registry.verified_release(plugin)
    assert sdk_wheel == b"sdk" and plugin_wheel == services.plugin_bytes
    assert sdk_proof["yoao-sdk"]["sha"] == SDK_SHA
    assert (
        plugin_proof["yoao-plugin-sdk"]["sha256"]
        == hashlib.sha256(services.plugin_bytes).hexdigest()
    )
    assert plugin_proof["@yoao/plugin-sdk"] == {
        "version": "4.5.6",
        "tag": "plugin-sdk-v4.5.6",
        "sha": SDK_SHA,
        "filename": "yoao-plugin-sdk-4.5.6.tgz",
        "sha256": hashlib.sha256(b"npm").hexdigest(),
        "integrity": services.data[NPM]["dist"]["integrity"],
    }
    assert not services.writes


@pytest.mark.parametrize("flags", [(), ("--publish",)])
def test_existing_releases_supply_verified_registry_bytes_without_dispatch(
    services, flags
):
    assert services.run(*flags) == 0
    assert {p.name: p.read_bytes() for p in services.wheels.iterdir()} == {
        SDK_WHEEL: b"sdk",
        PLUGIN_WHEEL: services.plugin_bytes,
    }
    assert TARBALL in services.reads
    assert services.writes == []


@pytest.mark.parametrize(
    "arguments",
    [
        ("--sdk-version", "1.2.3rc1"),
        ("--plugin-version", "0.4.0"),
        ("--plugin-version", "04.5.6"),
        ("--plugin-version", "4.5.6-dev"),
        ("--sdk-sha", "dev"),
        ("--released-plugin-sha", "g" * 40),
        ("--pub",),
    ],
)
def test_invalid_pair_fails_before_accessing_either_repository(services, arguments):
    with pytest.raises(SystemExit) as error:
        services.run(*arguments)
    assert error.value.code == 2
    assert not services.reads and not services.writes


def test_default_never_creates_a_missing_release(services):
    services.missing[SDK_RELEASE] = 1
    assert services.run() == 1
    assert not services.writes and PLUGIN_RELEASE not in services.reads


def test_dispatches_in_order_waits_for_simple_index_and_watches_each_exact_run(
    services,
):
    services.missing.update(
        [SDK_RELEASE, SDK_REF, SDK_PYPI, PLUGIN_RELEASE, PLUGIN_REF, PLUGIN_PYPI, NPM]
    )
    services.missing[SDK_RELEASE] += 2
    services.missing[PLUGIN_RELEASE] += 1
    services.missing[SDK_SIMPLE] = 1
    services.missing[NPM] += 1
    assert services.run("--publish") == 0
    assert services.writes == [
        (
            "dispatch",
            SDK_DISPATCH,
            {
                "ref": "dev",
                "return_run_details": True,
                "inputs": {
                    "ref": SDK_SHA,
                    "target": "pypi",
                    "create_github_release": "true",
                },
            },
        ),
        ("watch", "YOAO-Labs/YOAO", 91041),
        (
            "dispatch",
            PLUGIN_DISPATCH,
            {
                "ref": "dev",
                "return_run_details": True,
                "inputs": {
                    "ref": SDK_SHA,
                    "target": "pypi-and-npm",
                    "create_github_release": "true",
                },
            },
        ),
        ("watch", "YOAO-Labs/YOAO", 72811),
    ]
    assert services.delays
    assert SDK_SIMPLE in services.reads
    assert (services.wheels / PLUGIN_WHEEL).read_bytes() == services.plugin_bytes


def test_rolling_only_the_plugin_reuses_the_platform_release(services):
    services.missing.update([PLUGIN_RELEASE, PLUGIN_REF, PLUGIN_PYPI, NPM])
    services.missing[PLUGIN_RELEASE] += 1
    assert services.run("--publish") == 0
    assert [item[1] for item in services.writes] == [
        PLUGIN_DISPATCH,
        "YOAO-Labs/YOAO",
    ]
    assert (services.wheels / SDK_WHEEL).read_bytes() == b"sdk"


def test_single_platform_bump_blocks_before_dispatch_when_published_plugin_rejects_range(
    services,
):
    bad_plugin = build_plugin_wheel_bytes("4.5.6", ">=1.0.0,<1.2.0")
    services.data[PLUGIN_SUMS] = checksum(bad_plugin, PLUGIN_WHEEL) + checksum(
        b"npm", "yoao-plugin-sdk-4.5.6.tgz"
    )
    services.data[PLUGIN_PYPI] = pypi(
        "yoao-plugin-sdk", "4.5.6", PLUGIN_WHEEL, bad_plugin
    )
    services.data[FILES + PLUGIN_WHEEL] = bad_plugin
    services.missing.update([SDK_RELEASE, SDK_REF, SDK_PYPI])
    services.missing[SDK_RELEASE] += 1
    assert services.run("--publish") == 1
    assert not services.writes


def test_single_plugin_bump_blocks_before_dispatch_when_source_pyproject_rejects_range(
    services,
):
    services.data[
        f"{SDK}/contents/packages/plugin-sdk-python/pyproject.toml?ref={SDK_SHA}"
    ] = plugin_pyproject_bytes(">=1.0.0,<1.2.0")
    services.missing.update([PLUGIN_RELEASE, PLUGIN_REF, PLUGIN_PYPI, NPM])
    services.missing[PLUGIN_RELEASE] += 1
    assert services.run("--publish") == 1
    assert not services.writes


def test_registry_propagation_timeout_never_redispatches(services):
    services.missing.update([SDK_RELEASE, SDK_REF, PLUGIN_RELEASE, PLUGIN_REF])
    services.missing[SDK_RELEASE] += 1
    services.missing[PLUGIN_RELEASE] += 1
    services.data[SDK_PYPI] = 404
    assert services.run("--publish") == 1
    assert services.delays and PLUGIN_PYPI not in services.reads
    assert [item[0] for item in services.writes] == ["dispatch", "watch"]


@pytest.mark.parametrize("conflict", [SDK_REF, SDK_PYPI, PLUGIN_REF, PLUGIN_PYPI, NPM])
def test_partial_publication_requires_reconciliation(services, conflict):
    if conflict in (SDK_REF, SDK_PYPI):
        services.missing.update([SDK_RELEASE, SDK_REF, SDK_PYPI])
        services.missing[SDK_RELEASE] += 1
    else:
        services.missing.update([PLUGIN_RELEASE, PLUGIN_REF, PLUGIN_PYPI, NPM])
        services.missing[PLUGIN_RELEASE] += 1
    services.missing[conflict] = 0
    assert services.run("--publish") == 1
    assert not services.writes and not list(services.wheels.iterdir())


@pytest.mark.parametrize(
    "failure",
    ["token", "head", "forbidden", "registry", "run-id", "watch", "tag", "wheel"],
)
def test_platform_failure_stops_before_plugin(services, monkeypatch, failure):
    services.missing.update([SDK_RELEASE, SDK_REF, SDK_PYPI])
    services.missing[SDK_RELEASE] += 1
    services.missing.update([PLUGIN_RELEASE, PLUGIN_REF, PLUGIN_PYPI, NPM])
    services.missing[PLUGIN_RELEASE] += 1
    if failure == "token":
        monkeypatch.delenv("GH_TOKEN")
    elif failure == "head":
        services.data[f"{SDK}/git/ref/heads/dev"]["object"]["sha"] = "d" * 40
    elif failure == "forbidden":
        services.missing[SDK_RELEASE] = 0
        services.data[SDK_RELEASE] = 403
    elif failure == "registry":
        services.missing[SDK_PYPI] = 0
        services.data[SDK_PYPI] = 500
    elif failure == "run-id":
        services.runs[SDK_DISPATCH] = None
    elif failure == "watch":
        services.failed_run = 91041
    elif failure == "tag":
        services.data[SDK_COMMIT] = b"d" * 40
    else:
        services.data[FILES + SDK_WHEEL] = b"wrong"
    assert services.run("--publish") == 1
    assert PLUGIN_PYPI not in services.reads
    assert not services.delays
    assert not list(services.wheels.iterdir())
    if failure in {"token", "head", "forbidden", "registry"}:
        assert not services.writes


@pytest.mark.parametrize(
    "change",
    [
        "none",
        "diverged",
        "plugin-sdk-python",
        "plugin-sdk-js",
        "missing",
        "test",
        "bundled-test",
        "manifest",
        "prepare",
    ],
)
def test_independent_refresh_requires_ancestor_and_both_plugin_trees(services, change):
    tagged = "d" * 40
    services.data[PLUGIN_COMMIT] = tagged.encode()
    services.data[f"{SDK}/compare/{tagged}...{SDK_SHA}?per_page=1"] = {
        "merge_base_commit": {"sha": "e" * 40 if change == "diverged" else tagged}
    }
    for sha in (SDK_SHA, tagged):
        services.data[f"{SDK}/contents/packages?ref={sha}"] = [
            {
                "name": name,
                "type": "dir",
                "sha": "e" * 40
                if sha == tagged
                and (
                    change == name
                    or (
                        name == "plugin-sdk-js"
                        and change in {"test", "bundled-test", "manifest", "prepare"}
                    )
                )
                else "f" * 40,
            }
            for name in ("python-sdk", "plugin-sdk-python", "plugin-sdk-js")
            if change != "missing" or name != "plugin-sdk-js"
        ]
    for tree in ("e" * 40, "f" * 40):
        services.data[f"{SDK}/git/trees/{tree}"] = {
            "sha": tree,
            "truncated": False,
            "tree": [
                {
                    "path": "src",
                    "mode": "040000",
                    "sha": tree if change == "plugin-sdk-js" else "1" * 40,
                },
                {"path": "test", "mode": "040000", "sha": tree},
                {
                    "path": "package.json",
                    "mode": "100644",
                    "sha": tree if change == "manifest" else "2" * 40,
                },
            ],
        }
    tagged_pkg = {
        "name": "@yoao/plugin-sdk",
        "version": "4.5.6",
        "bin": {"cli": "src/cli.mjs"},
        "files": [
            "src",
            "README.md",
            "README.zh-CN.md",
            "LICENSE",
            *(["test"] if change == "bundled-test" else []),
        ],
        "scripts": {"prepare": "node test/bundle.mjs"}
        if change == "prepare"
        else {"test": "node --test"},
    }
    services.data[
        f"{SDK}/contents/packages/plugin-sdk-js/package.json?ref={tagged}"
    ] = json.dumps(tagged_pkg).encode()
    if change == "manifest":
        services.data[
            f"{SDK}/contents/packages/plugin-sdk-js/package.json?ref={SDK_SHA}"
        ] = json.dumps({**tagged_pkg, "description": "changed metadata"}).encode()
    assert services.run("--publish") == (0 if change in {"none", "test"} else 1)
    assert not services.writes


@pytest.mark.parametrize(
    "change",
    [
        "lock",
        "deleted-plugin-tests",
        "src",
        "contracts",
        "project",
        "symlink",
        "partial",
        "arbitrary",
    ],
)
@pytest.mark.parametrize("explicit_tag", [True, False])
def test_platform_reuse_allows_only_lock_and_deleted_plugin_tests_drift_on_tag_descendants(
    services, change, explicit_tag
):
    tagged = "d" * 40
    services.data[SDK_COMMIT] = tagged.encode()
    services.data[f"{SDK}/compare/{tagged}...{SDK_SHA}?per_page=1"] = {
        "merge_base_commit": {"sha": tagged}
    }
    for sha, tree, pin in [(tagged, "5" * 40, "4.5.5"), (SDK_SHA, "6" * 40, "4.5.6")]:
        services.data[f"{SDK}/contents/packages?ref={sha}"] = [
            {"name": "python-sdk", "type": "dir", "sha": tree}
        ]
        entries = [
            {
                "path": name,
                "mode": "040000" if name in {"src", "contracts"} else "100644",
                "sha": sha
                if name in {"uv.lock", "pyproject.toml", change}
                else "c" * 40,
            }
            for name in ["src", "contracts", "pyproject.toml", "uv.lock"]
        ]
        if change == "symlink" and sha == SDK_SHA:
            entries[-1]["mode"] = "120000"
        services.data[f"{SDK}/git/trees/{tree}"] = {
            "sha": tree,
            "truncated": change == "partial",
            "tree": entries,
        }
        requirement = "unsafe" if change == "project" and sha == SDK_SHA else "httpx"
        group_block = (
            ""
            if change == "deleted-plugin-tests" and sha == SDK_SHA
            else (
                "[dependency-groups]\n"
                f'plugin-tests = ["yoao-plugin-sdk[inference-runtime]=={pin}"]\n'
            )
        )
        services.data[
            f"{SDK}/contents/packages/python-sdk/pyproject.toml?ref={sha}"
        ] = f'[project]\ndependencies = ["{requirement}"]\n{group_block}'.encode()
    extra_args = ()
    if change == "arbitrary":
        extra_args = ("--released-sdk-sha", "f" * 40)
    elif explicit_tag:
        extra_args = ("--released-sdk-sha", tagged)
    assert services.run("--publish", *extra_args) == int(
        change not in {"lock", "deleted-plugin-tests"}
    )
    assert not services.writes


def test_public_worker_fetches_only_the_pinned_wheel_of_a_complete_release(services):
    release, _ = sdk_registry.releases(
        {"yoao-sdk": "1.2.3", "yoao-plugin-sdk": "4.5.6", "@yoao/plugin-sdk": "4.5.6"},
        {"YOAO": SDK_SHA},
    )
    name = "yoao_sdk-1.2.3.tar.gz"
    services.data[SDK_PYPI]["urls"].append(
        {
            "filename": name,
            "packagetype": "sdist",
            "yanked": False,
            "digests": {"sha256": hashlib.sha256(b"sdist").hexdigest()},
        }
    )
    expected = hashlib.sha256(b"sdk").hexdigest()
    assert sdk_registry.pinned_wheel(release, expected) == b"sdk"
    with pytest.raises(RuntimeError, match="mismatched"):
        sdk_registry.pinned_wheel(release, "0" * 64)


@pytest.mark.parametrize("change", ["missing", "conflict", "yanked"])
def test_incomplete_sdist_requires_owner_recovery_without_redispatch(services, change):
    name = "yoao_sdk-1.2.3.tar.gz"
    services.data[SDK_SUMS] += checksum(b"sdist", name)
    if change != "missing":
        services.data[SDK_PYPI]["urls"].append(
            {
                "filename": name,
                "packagetype": "sdist",
                "yanked": change == "yanked",
                "digests": {
                    "sha256": hashlib.sha256(
                        b"sdist" if change == "yanked" else b"different"
                    ).hexdigest()
                },
            }
        )
    assert services.run("--publish") == 1
    assert not services.writes and PLUGIN_PYPI not in services.reads


@pytest.mark.parametrize(
    "bad_metadata",
    [
        {"draft": True},
        {"prerelease": True},
        {"published_at": None},
        {"tag_name": "v1.2.3"},
        {"assets": []},
    ],
)
def test_invalid_release_is_not_a_missing_release(services, bad_metadata):
    services.data[SDK_RELEASE].update(bad_metadata)
    assert services.run("--publish") == 1
    assert not services.writes and PLUGIN_PYPI not in services.reads


@pytest.mark.parametrize(
    "failure",
    [
        "yanked",
        "host",
        "redirect",
        "duplicate",
        "wheel-digest",
        "npm-url",
        "npm-digest",
        "npm-body",
        "npm-sums",
    ],
)
def test_registry_and_checksum_disagreement_exposes_neither_wheel(services, failure):
    wheel = services.data[PLUGIN_PYPI]["urls"][0]
    npm = services.data[NPM]["dist"]
    if failure == "yanked":
        wheel["yanked"] = True
    elif failure == "host":
        wheel["url"] = (
            f"https://files.pythonhosted.org@other.invalid/packages/ab/{PLUGIN_WHEEL}"
        )
    elif failure == "redirect":
        services.data[FILES + PLUGIN_WHEEL] = 302
    elif failure == "duplicate":
        services.data[PLUGIN_SUMS] += checksum(services.plugin_bytes, PLUGIN_WHEEL)
    elif failure == "wheel-digest":
        wheel["digests"]["sha256"] = "0" * 64
    elif failure == "npm-url":
        npm["tarball"] = TARBALL.replace("https://", "http://")
    elif failure == "npm-digest":
        npm["integrity"] = "sha512-wrong"
    elif failure == "npm-body":
        services.data[TARBALL] = b"different"
    else:
        services.data[PLUGIN_SUMS] = checksum(services.plugin_bytes, PLUGIN_WHEEL)
    assert services.run("--publish") == 1
    assert not services.writes and not services.delays
    assert not list(services.wheels.iterdir())


REPO_ROOT = Path(__file__).resolve().parents[2]
PLUGIN_PUBLISH_WORKFLOW = REPO_ROOT / ".github/workflows/plugin-publish.yml"
SDK_PUBLISH_WORKFLOW = REPO_ROOT / ".github/workflows/sdk-publish.yml"


def _workflow(path: Path) -> dict:
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def _step(workflow: dict, job_id: str, step_name: str) -> dict:
    for step in workflow["jobs"][job_id]["steps"]:
        if step.get("name") == step_name:
            return step
    raise AssertionError(f"Missing step {step_name!r} in job {job_id!r}")


@pytest.mark.parametrize(
    "case",
    [
        "examples-allowed",
        "examples-changed",
        "repo-match",
        "repo-wrong-url",
        "repo-wrong-dir",
    ],
)
def test_npm_manifest_allows_examples_and_matching_repository(services, case):
    tagged = "d" * 40
    services.data[PLUGIN_COMMIT] = tagged.encode()
    services.data[f"{SDK}/compare/{tagged}...{SDK_SHA}?per_page=1"] = {
        "merge_base_commit": {"sha": tagged}
    }
    for sha in (SDK_SHA, tagged):
        services.data[f"{SDK}/contents/packages?ref={sha}"] = [
            {"name": "python-sdk", "type": "dir", "sha": "9" * 40},
            {"name": "plugin-sdk-python", "type": "dir", "sha": "f" * 40},
            {
                "name": "plugin-sdk-js",
                "type": "dir",
                "sha": "e" * 40 if sha == tagged else "f" * 40,
            },
        ]
    for tree in ("e" * 40, "f" * 40):
        services.data[f"{SDK}/git/trees/{tree}"] = {
            "sha": tree,
            "truncated": False,
            "tree": [
                {"path": "src", "mode": "040000", "sha": "1" * 40},
                {
                    "path": "examples",
                    "mode": "040000",
                    "sha": tree if case == "examples-changed" else "3" * 40,
                },
                {"path": "test", "mode": "040000", "sha": tree},
                {"path": "package.json", "mode": "100644", "sha": "2" * 40},
            ],
        }
    manifest = {
        "name": "@yoao/plugin-sdk",
        "version": "4.5.6",
        "bin": {"yoao-plugin-js": "src/cli.mjs"},
        "files": ["src", "examples", "README.md", "README.zh-CN.md", "LICENSE"],
        "scripts": {"test": "node --test test/*.test.mjs"},
    }
    if case == "repo-match":
        manifest["repository"] = {
            "type": "git",
            "url": "git+https://github.com/YOAO-Labs/YOAO.git",
            "directory": "packages/plugin-sdk-js",
        }
    elif case == "repo-wrong-url":
        manifest["repository"] = {
            "type": "git",
            "url": "git+https://github.com/YOAO-Labs/Plugin-SDK.git",
            "directory": "packages/plugin-sdk-js",
        }
    elif case == "repo-wrong-dir":
        manifest["repository"] = {
            "type": "git",
            "url": "git+https://github.com/YOAO-Labs/YOAO.git",
            "directory": "packages/js",
        }
    services.data[
        f"{SDK}/contents/packages/plugin-sdk-js/package.json?ref={tagged}"
    ] = json.dumps(manifest).encode()
    expected = 0 if case in {"examples-allowed", "repo-match"} else 1
    assert services.run("--publish") == expected
    assert not services.writes


@pytest.mark.parametrize("case", ["valid-test-change", "stale-repo", "dispatch"])
def test_monorepo_releases_use_yoao_paths_tags_and_plugin_publish_workflow(
    services, case
):
    sdk_rel, plugin_rel = sdk_registry.releases(
        {"yoao-sdk": "1.2.3", "yoao-plugin-sdk": "4.5.6", "@yoao/plugin-sdk": "4.5.6"},
        {"YOAO": SDK_SHA},
    )
    assert sdk_rel.repo == "YOAO-Labs/YOAO" and plugin_rel.repo == "YOAO-Labs/YOAO"
    assert sdk_rel.tag == "sdk-v1.2.3" and plugin_rel.tag == "plugin-sdk-v4.5.6"
    assert sdk_rel.workflow == "sdk-publish.yml"
    assert plugin_rel.workflow == "plugin-publish.yml"
    assert plugin_rel.release_input == "create_github_release"
    assert plugin_rel.artifacts == (
        ("yoao-plugin-sdk", "packages/plugin-sdk-python"),
        ("@yoao/plugin-sdk", "packages/plugin-sdk-js"),
    )

    if case == "dispatch":
        services.missing.update([PLUGIN_RELEASE, PLUGIN_REF, PLUGIN_PYPI, NPM])
        wheel, proofs = sdk_registry.verified_release(plugin_rel, publish=True)
        assert wheel == services.plugin_bytes
        assert proofs["@yoao/plugin-sdk"]["tag"] == "plugin-sdk-v4.5.6"
        assert services.writes == [
            (
                "dispatch",
                PLUGIN_DISPATCH,
                {
                    "ref": "dev",
                    "return_run_details": True,
                    "inputs": {
                        "ref": SDK_SHA,
                        "target": "pypi-and-npm",
                        "create_github_release": "true",
                    },
                },
            ),
            ("watch", "YOAO-Labs/YOAO", 72811),
        ]
        return

    tagged = "d" * 40
    services.data[PLUGIN_COMMIT] = tagged.encode()
    services.data[f"{SDK}/compare/{tagged}...{SDK_SHA}?per_page=1"] = {
        "merge_base_commit": {"sha": tagged}
    }
    for sha in (SDK_SHA, tagged):
        services.data[f"{SDK}/contents/packages?ref={sha}"] = [
            {"name": "python-sdk", "type": "dir", "sha": "9" * 40},
            {"name": "plugin-sdk-python", "type": "dir", "sha": "f" * 40},
            {
                "name": "plugin-sdk-js",
                "type": "dir",
                "sha": "e" * 40 if sha == tagged else "f" * 40,
            },
        ]
    for tree in ("e" * 40, "f" * 40):
        services.data[f"{SDK}/git/trees/{tree}"] = {
            "sha": tree,
            "truncated": False,
            "tree": [
                {"path": "src", "mode": "040000", "sha": "1" * 40},
                {"path": "examples", "mode": "040000", "sha": "3" * 40},
                {"path": "test", "mode": "040000", "sha": tree},
                {"path": "package.json", "mode": "100644", "sha": "2" * 40},
            ],
        }
    manifest = {
        "name": "@yoao/plugin-sdk",
        "version": "4.5.6",
        "repository": {
            "type": "git",
            "url": (
                "git+https://github.com/YOAO-Labs/Plugin-SDK.git"
                if case == "stale-repo"
                else "git+https://github.com/YOAO-Labs/YOAO.git"
            ),
            "directory": (
                "packages/js" if case == "stale-repo" else "packages/plugin-sdk-js"
            ),
        },
        "bin": {"yoao-plugin-js": "src/cli.mjs"},
        "files": ["src", "examples", "README.md", "README.zh-CN.md", "LICENSE"],
        "scripts": {"test": "node --test test/*.test.mjs"},
    }
    services.data[
        f"{SDK}/contents/packages/plugin-sdk-js/package.json?ref={tagged}"
    ] = json.dumps(manifest).encode()
    if case == "valid-test-change":
        wheel, proofs = sdk_registry.verified_release(plugin_rel)
        assert wheel == services.plugin_bytes
        assert proofs["yoao-plugin-sdk"]["sha"] == tagged
    else:
        with pytest.raises(RuntimeError, match="does not match"):
            sdk_registry.verified_release(plugin_rel)


def test_plugin_publish_workflow_enables_protected_production_and_preserves_sdk_publish():
    wf = _workflow(PLUGIN_PUBLISH_WORKFLOW)
    sdk_wf = _workflow(SDK_PUBLISH_WORKFLOW)
    assert wf["name"] == "Plugin SDK publish"
    assert sdk_wf["name"] == "SDK publish"
    triggers = wf[True]
    assert set(triggers.keys()) == {"push", "workflow_dispatch"}
    assert triggers["push"]["tags"] == [
        "plugin-sdk-v[0-9]+.[0-9]+.[0-9]+",
        "plugin-sdk-v[0-9]+.[0-9]+.[0-9]+-rc.[0-9]+",
    ]
    assert wf["env"]["PLUGIN_PUBLISH_PRODUCTION_ENABLED"] == "true"

    tag_guard = _step(wf, "build", "Verify protected tag belongs to the default branch")
    assert "GITHUB_REF_PROTECTED" in tag_guard["run"]
    assert "git merge-base --is-ancestor" in tag_guard["run"]

    jobs = wf["jobs"]
    assert jobs["publish-pypi"]["environment"]["name"] == "pypi"
    assert jobs["publish-pypi"]["permissions"] == {"id-token": "write"}
    assert jobs["publish-npm"]["environment"]["name"] == "npm"
    assert jobs["publish-npm"]["permissions"] == {
        "contents": "read",
        "id-token": "write",
    }
    assert jobs["publish-testpypi"]["environment"]["name"] == "testpypi"
    release_run = _step(
        wf,
        "publish-github-release",
        "Reconcile release assets and publish the complete set",
    )["run"]
    assert "--latest=false" in release_run
    assert "--latest=true" not in release_run
    assert '--prerelease="$IS_PRERELEASE"' in release_run


@pytest.mark.parametrize(
    "event_name,target,enabled,expected_code",
    [
        ("workflow_dispatch", "dry-run", "false", 0),
        ("workflow_dispatch", "testpypi", "false", 0),
        ("workflow_dispatch", "pypi-and-npm", "false", 1),
        ("push", "", "false", 1),
        ("workflow_dispatch", "pypi-and-npm", "true", 0),
        ("push", "", "true", 0),
    ],
)
def test_plugin_publish_gate_refuses_production_before_cutover(
    tmp_path, event_name, target, enabled, expected_code
):
    wf = _workflow(PLUGIN_PUBLISH_WORKFLOW)
    gate_step = _step(wf, "build", "Enforce pre-cutover production gate")
    gh_output = tmp_path / "github_output"
    gh_output.write_text("", encoding="utf-8")
    result = subprocess.run(
        ["bash", "-c", gate_step["run"]],
        env={
            **os.environ,
            "EVENT_NAME": event_name,
            "TARGET": target,
            "PRODUCTION_ENABLED": enabled,
            "GITHUB_OUTPUT": str(gh_output),
        },
        capture_output=True,
        text=True,
    )
    assert result.returncode == expected_code
    if expected_code == 0:
        assert f"production-enabled={enabled}" in gh_output.read_text(encoding="utf-8")
    else:
        assert "disabled until PR-5 cutover" in result.stdout


def _extract_version_validator(workflow: dict) -> str:
    meta_run = _step(
        workflow, "build", "Validate versions and build deterministic distributions"
    )["run"]
    match = re.search(
        r"python3 - \"\$EVENT_NAME\" \"\$REF_NAME\" \"\$DISPATCH_REF\" <<'PY'\n(.*?)\nPY",
        meta_run,
        re.DOTALL,
    )
    assert match, "Missing embedded Python validator in plugin-publish.yml"
    return match.group(1)


@pytest.mark.parametrize(
    "py_ver,js_ver,event_name,ref_name,dispatch_ref,repo_url,expected",
    [
        (
            "0.5.0",
            "0.5.0",
            "workflow_dispatch",
            "dev",
            "",
            "git+https://github.com/YOAO-Labs/YOAO.git",
            ("0.5.0", "0.5.0", "plugin-sdk-v0.5.0", "false", "latest"),
        ),
        (
            "0.5.0rc1",
            "0.5.0-rc.1",
            "push",
            "plugin-sdk-v0.5.0-rc.1",
            "",
            "git+https://github.com/YOAO-Labs/YOAO.git",
            ("0.5.0rc1", "0.5.0-rc.1", "plugin-sdk-v0.5.0-rc.1", "true", "next"),
        ),
        (
            "0.5.0rc1",
            "0.5.0-rc.1",
            "push",
            "plugin-sdk-v0.5.0",
            "",
            "git+https://github.com/YOAO-Labs/YOAO.git",
            None,
        ),
        (
            "0.5.0",
            "0.5.0",
            "workflow_dispatch",
            "dev",
            "plugin-sdk-v0.5.1",
            "git+https://github.com/YOAO-Labs/YOAO.git",
            None,
        ),
        (
            "0.5.0",
            "0.5.0-rc.1",
            "workflow_dispatch",
            "dev",
            "",
            "git+https://github.com/YOAO-Labs/YOAO.git",
            None,
        ),
        (
            "0.4.0",
            "0.4.0",
            "workflow_dispatch",
            "dev",
            "",
            "git+https://github.com/YOAO-Labs/YOAO.git",
            None,
        ),
        (
            "0.5.0",
            "0.5.0",
            "workflow_dispatch",
            "dev",
            "",
            "git+https://github.com/YOAO-Labs/Plugin-SDK.git",
            None,
        ),
    ],
)
def test_plugin_publish_rc_and_stable_version_tag_mapping(
    tmp_path, py_ver, js_ver, event_name, ref_name, dispatch_ref, repo_url, expected
):
    validator = _extract_version_validator(_workflow(PLUGIN_PUBLISH_WORKFLOW))
    py_file = tmp_path / "packages/plugin-sdk-python/src/yoao_plugin_sdk/_version.py"
    py_file.parent.mkdir(parents=True)
    py_file.write_text(f'__version__ = "{py_ver}"\n', encoding="utf-8")
    js_file = tmp_path / "packages/plugin-sdk-js/package.json"
    js_file.parent.mkdir(parents=True)
    js_file.write_text(
        json.dumps(
            {
                "name": "@yoao/plugin-sdk",
                "version": js_ver,
                "repository": {
                    "type": "git",
                    "url": repo_url,
                    "directory": "packages/plugin-sdk-js",
                },
            }
        ),
        encoding="utf-8",
    )
    result = subprocess.run(
        ["python3", "-", event_name, ref_name, dispatch_ref],
        input=validator,
        cwd=tmp_path,
        capture_output=True,
        text=True,
    )
    if expected is None:
        assert result.returncode != 0
    else:
        assert result.returncode == 0, result.stderr
        assert tuple(result.stdout.strip().splitlines()) == expected


@pytest.mark.parametrize(
    "is_pre,dist_tag,expected_tag",
    [
        ("false", "latest", "latest"),
        ("true", "next", "next"),
        ("true", "latest", None),
        ("false", "next", None),
    ],
)
def test_plugin_publish_npm_dist_tag_never_overwrites_latest_for_rc(
    tmp_path, is_pre, dist_tag, expected_tag
):
    wf = _workflow(PLUGIN_PUBLISH_WORKFLOW)
    step = _step(
        wf, "publish-npm", "Publish @yoao/plugin-sdk via npm OIDC Trusted Publishing"
    )
    fake_bin = tmp_path / "bin"
    fake_bin.mkdir()
    log = tmp_path / "npm.args"
    fake_npm = fake_bin / "npm"
    fake_npm.write_text(
        f"#!/usr/bin/env bash\nprintf '%s\\n' \"$@\" > {str(log)!r}\n",
        encoding="utf-8",
    )
    fake_npm.chmod(fake_npm.stat().st_mode | stat.S_IXUSR)
    js_ver = "0.5.0-rc.1" if is_pre == "true" else "0.5.0"
    result = subprocess.run(
        ["bash", "-c", step["run"]],
        cwd=tmp_path,
        env={
            **os.environ,
            "PATH": f"{fake_bin}{os.pathsep}{os.environ['PATH']}",
            "IS_PRERELEASE": is_pre,
            "NPM_DIST_TAG": dist_tag,
            "JS_VER": js_ver,
        },
        capture_output=True,
        text=True,
    )
    if expected_tag is None:
        assert result.returncode != 0
        assert not log.exists()
    else:
        assert result.returncode == 0, result.stderr
        args = log.read_text(encoding="utf-8").splitlines()
        assert args == [
            "publish",
            f"./dist/yoao-plugin-sdk-{js_ver}.tgz",
            "--registry",
            "https://registry.npmjs.org",
            "--provenance",
            "--access",
            "public",
            "--tag",
            expected_tag,
        ]


@pytest.mark.parametrize(
    "mode",
    [
        "missing-dispatch",
        "missing-push",
        "lightweight-match",
        "annotated-match",
        "mismatch",
    ],
)
def test_plugin_publish_check_tag_rejects_moved_or_missing_push_tag(tmp_path, mode):
    wf = _workflow(PLUGIN_PUBLISH_WORKFLOW)
    step = _step(wf, "preflight", "Reject a tag pointing at a different commit")
    bare = tmp_path / "YOAO-Labs/YOAO.git"
    work = tmp_path / "work"
    subprocess.run(
        ["git", "init", "--bare", str(bare)], check=True, capture_output=True
    )
    subprocess.run(["git", "init", str(work)], check=True, capture_output=True)
    git_env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    (work / "a.txt").write_text("one\n", encoding="utf-8")
    subprocess.run(["git", "-C", str(work), "add", "a.txt"], check=True)
    subprocess.run(
        ["git", "-C", str(work), "commit", "-m", "first"],
        env=git_env,
        check=True,
        capture_output=True,
    )
    first_sha = subprocess.check_output(
        ["git", "-C", str(work), "rev-parse", "HEAD"], text=True
    ).strip()
    (work / "a.txt").write_text("two\n", encoding="utf-8")
    subprocess.run(["git", "-C", str(work), "add", "a.txt"], check=True)
    subprocess.run(
        ["git", "-C", str(work), "commit", "-m", "second"],
        env=git_env,
        check=True,
        capture_output=True,
    )
    second_sha = subprocess.check_output(
        ["git", "-C", str(work), "rev-parse", "HEAD"], text=True
    ).strip()
    subprocess.run(
        ["git", "-C", str(work), "remote", "add", "origin", str(bare)], check=True
    )
    subprocess.run(
        ["git", "-C", str(work), "push", "origin", "HEAD:refs/heads/dev"],
        check=True,
        capture_output=True,
    )
    tag = "plugin-sdk-v0.5.0"
    if mode == "lightweight-match":
        subprocess.run(["git", "-C", str(work), "tag", tag, second_sha], check=True)
        subprocess.run(
            ["git", "-C", str(work), "push", "origin", f"refs/tags/{tag}"],
            check=True,
            capture_output=True,
        )
    elif mode == "annotated-match":
        subprocess.run(
            ["git", "-C", str(work), "tag", "-a", tag, second_sha, "-m", "release"],
            env=git_env,
            check=True,
        )
        subprocess.run(
            ["git", "-C", str(work), "push", "origin", f"refs/tags/{tag}"],
            check=True,
            capture_output=True,
        )
    elif mode == "mismatch":
        subprocess.run(["git", "-C", str(work), "tag", tag, first_sha], check=True)
        subprocess.run(
            ["git", "-C", str(work), "push", "origin", f"refs/tags/{tag}"],
            check=True,
            capture_output=True,
        )

    gh_output = tmp_path / "tag_output"
    gh_output.write_text("", encoding="utf-8")
    result = subprocess.run(
        ["bash", "-c", step["run"]],
        env={
            **os.environ,
            "GITHUB_SERVER_URL": f"file://{tmp_path}",
            "GITHUB_REPOSITORY": "YOAO-Labs/YOAO",
            "GITHUB_EVENT_NAME": "push"
            if mode == "missing-push"
            else "workflow_dispatch",
            "TAG": tag,
            "SDK_SHA": second_sha,
            "GITHUB_OUTPUT": str(gh_output),
        },
        capture_output=True,
        text=True,
    )
    if mode in {"missing-push", "mismatch"}:
        assert result.returncode != 0
    else:
        assert result.returncode == 0, result.stderr
        expected_commit = "" if mode == "missing-dispatch" else second_sha
        assert f"commit={expected_commit}" in gh_output.read_text(encoding="utf-8")


@pytest.mark.parametrize(
    "scenario",
    [
        "fresh",
        "partial-resume",
        "complete-skip",
        "digest-conflict",
        "yanked-file",
        "yanked-release",
    ],
)
def test_plugin_publish_pypi_preflight_idempotency_and_conflicts(
    tmp_path, monkeypatch, scenario
):
    import urllib.request

    wf = _workflow(PLUGIN_PUBLISH_WORKFLOW)
    step = _step(wf, "preflight", "Stage only missing Python distributions")
    dist = tmp_path / "dist"
    dist.mkdir()
    wheel_name = "yoao_plugin_sdk-0.5.0-py3-none-any.whl"
    sdist_name = "yoao_plugin_sdk-0.5.0.tar.gz"
    wheel_bytes = b"wheel-bytes"
    sdist_bytes = b"sdist-bytes"
    (dist / wheel_name).write_bytes(wheel_bytes)
    (dist / sdist_name).write_bytes(sdist_bytes)
    (dist / "yoao-plugin-sdk-0.5.0.tgz").write_bytes(b"npm-bytes")
    wheel_sha = hashlib.sha256(wheel_bytes).hexdigest()
    sdist_sha = hashlib.sha256(sdist_bytes).hexdigest()
    npm_sha = hashlib.sha256(b"npm-bytes").hexdigest()
    (dist / "SHA256SUMS").write_text(
        f"{npm_sha}  yoao-plugin-sdk-0.5.0.tgz\n"
        f"{sdist_sha}  {sdist_name}\n"
        f"{wheel_sha}  {wheel_name}\n",
        encoding="utf-8",
    )
    gh_output = tmp_path / "pypi_output"
    gh_output.write_text("", encoding="utf-8")

    def fake_urlopen(url, timeout=30):
        assert url == "https://pypi.org/pypi/yoao-plugin-sdk/0.5.0/json"
        if scenario == "fresh":
            raise HTTPError(url, 404, "Not Found", {}, None)
        if scenario == "partial-resume":
            body = {
                "info": {"yanked": False},
                "urls": [
                    {
                        "filename": wheel_name,
                        "yanked": False,
                        "digests": {"sha256": wheel_sha},
                    }
                ],
            }
        elif scenario == "complete-skip":
            body = {
                "info": {"yanked": False},
                "urls": [
                    {
                        "filename": wheel_name,
                        "yanked": False,
                        "digests": {"sha256": wheel_sha},
                    },
                    {
                        "filename": sdist_name,
                        "yanked": False,
                        "digests": {"sha256": sdist_sha},
                    },
                ],
            }
        elif scenario == "digest-conflict":
            body = {
                "info": {"yanked": False},
                "urls": [
                    {
                        "filename": wheel_name,
                        "yanked": False,
                        "digests": {"sha256": "0" * 64},
                    }
                ],
            }
        elif scenario == "yanked-file":
            body = {
                "info": {"yanked": False},
                "urls": [
                    {
                        "filename": wheel_name,
                        "yanked": True,
                        "digests": {"sha256": wheel_sha},
                    }
                ],
            }
        else:
            body = {"info": {"yanked": True}, "urls": []}
        return addinfourl(BytesIO(json.dumps(body).encode()), {}, url, 200)

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("INDEX", "pypi.org")
    monkeypatch.setenv("PY_VER", "0.5.0")
    monkeypatch.setenv("GITHUB_OUTPUT", str(gh_output))

    code = compile(step["run"], "plugin-publish.yml:check-pypi", "exec")
    if scenario in {"digest-conflict", "yanked-file", "yanked-release"}:
        with pytest.raises(SystemExit):
            exec(code, {})
    else:
        exec(code, {})
        pending_dir = tmp_path / "pending"
        out = gh_output.read_text(encoding="utf-8")
        if scenario == "fresh":
            assert "publish=true" in out
            assert sorted(p.name for p in pending_dir.iterdir()) == sorted(
                [wheel_name, sdist_name]
            )
        elif scenario == "partial-resume":
            assert "publish=true" in out
            assert [p.name for p in pending_dir.iterdir()] == [sdist_name]
        else:
            assert out == ""
            assert not pending_dir.exists()


@pytest.mark.parametrize(
    "scenario",
    ["fresh", "identical-skip", "digest-conflict", "deprecated"],
)
def test_plugin_publish_npm_preflight_idempotency_and_conflicts(
    tmp_path, monkeypatch, scenario
):
    import urllib.request

    wf = _workflow(PLUGIN_PUBLISH_WORKFLOW)
    step = _step(wf, "preflight", "Compare npm integrity with the tested tarball")
    dist = tmp_path / "dist"
    dist.mkdir()
    tarball_bytes = b"deterministic-tgz"
    (dist / "yoao-plugin-sdk-0.5.0-rc.1.tgz").write_bytes(tarball_bytes)
    integrity = (
        "sha512-" + base64.b64encode(hashlib.sha512(tarball_bytes).digest()).decode()
    )
    gh_output = tmp_path / "npm_output"
    gh_output.write_text("", encoding="utf-8")

    def fake_urlopen(url, timeout=30):
        assert url == "https://registry.npmjs.org/@yoao%2fplugin-sdk/0.5.0-rc.1"
        if scenario == "fresh":
            raise HTTPError(url, 404, "Not Found", {}, None)
        body = {
            "name": "@yoao/plugin-sdk",
            "version": "0.5.0-rc.1",
            "dist": {
                "integrity": (
                    "sha512-wrong" if scenario == "digest-conflict" else integrity
                )
            },
        }
        if scenario == "deprecated":
            body["deprecated"] = "retracted release"
        return addinfourl(BytesIO(json.dumps(body).encode()), {}, url, 200)

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("JS_VER", "0.5.0-rc.1")
    monkeypatch.setenv("GITHUB_OUTPUT", str(gh_output))

    code = compile(step["run"], "plugin-publish.yml:check-npm", "exec")
    if scenario in {"digest-conflict", "deprecated"}:
        with pytest.raises(SystemExit):
            exec(code, {})
    else:
        exec(code, {})
        out = gh_output.read_text(encoding="utf-8")
        assert ("publish=true" in out) == (scenario == "fresh")


@pytest.mark.parametrize(
    ("change", "expect_reuse"),
    [
        ("py-test", True),
        ("js-test", True),
        ("py-tooling", True),
        ("js-devdep", True),
        ("platform-test", True),
        ("py-src", False),
        ("py-metadata", False),
        ("js-src", False),
        ("js-example", False),
        ("js-metadata", False),
        ("platform-src", False),
        ("platform-readme", False),
    ],
)
def test_push_version_and_registry_reuse_share_published_content_rules(
    tmp_path, monkeypatch, change, expect_reuse
):
    import sdk_version

    repo = tmp_path / "yoao"
    repo.mkdir()

    def git(*args: str) -> str:
        return subprocess.check_output(["git", *args], cwd=repo, text=True).strip()

    git("init", "-q")
    git("config", "user.name", "Test")
    git("config", "user.email", "test@example.com")

    def write(rel: str, text: str) -> None:
        target = repo / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")

    write("packages/python-sdk/src/yoao/_version.py", '__version__ = "1.2.3"\n')
    write("packages/python-sdk/contracts/__init__.py", "CONTRACT = 1\n")
    write("packages/python-sdk/tests/test_smoke.py", "def test_ok(): pass\n")
    write("packages/python-sdk/LICENSE", "MIT\n")
    write("packages/python-sdk/README.md", "# YOAO Python SDK\n")
    write(
        "packages/python-sdk/pyproject.toml",
        '[project]\nname = "yoao-sdk"\nversion = "1.2.3"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
    )
    write(
        "packages/plugin-sdk-python/src/yoao_plugin_sdk/_version.py",
        '__version__ = "4.5.6"\n',
    )
    write("packages/plugin-sdk-python/tests/test_plugin.py", "def test_ok(): pass\n")
    write("packages/plugin-sdk-python/LICENSE", "MIT\n")
    write("packages/plugin-sdk-python/README.md", "# Plugin SDK\n")
    write("packages/plugin-sdk-python/README.zh-CN.md", "# Plugin SDK\n")
    write(
        "packages/plugin-sdk-python/pyproject.toml",
        '[project]\nname = "yoao-plugin-sdk"\nversion = "4.5.6"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
    )
    js_pkg = {
        "name": "@yoao/plugin-sdk",
        "version": "4.5.6",
        "description": "Plugin SDK",
        "repository": {
            "type": "git",
            "url": "git+https://github.com/YOAO-Labs/YOAO.git",
            "directory": "packages/plugin-sdk-js",
        },
        "bin": {"yoao-plugin-js": "src/cli.mjs"},
        "files": ["src", "examples", "README.md", "README.zh-CN.md", "LICENSE"],
        "scripts": {"test": "node --test"},
        "devDependencies": {"esbuild": "^0.25.0"},
    }
    write("packages/plugin-sdk-js/package.json", json.dumps(js_pkg, indent=2) + "\n")
    write("packages/plugin-sdk-js/src/index.mjs", "export const ok = true;\n")
    write("packages/plugin-sdk-js/examples/demo.mjs", "export const demo = 1;\n")
    write("packages/plugin-sdk-js/test/sdk.test.mjs", "export const t = 1;\n")
    write("packages/plugin-sdk-js/README.md", "# JS SDK\n")
    write("packages/plugin-sdk-js/README.zh-CN.md", "# JS SDK\n")
    write("packages/plugin-sdk-js/LICENSE", "MIT\n")

    git("add", "-A")
    git("commit", "-q", "-m", "tagged release")
    tagged_sha = git("rev-parse", "HEAD")
    git("tag", "sdk-v1.2.3")
    git("tag", "plugin-sdk-v4.5.6")

    is_platform_case = change.startswith("platform-")
    if change == "py-test":
        write(
            "packages/plugin-sdk-python/tests/test_plugin.py",
            "def test_ok(): assert True\n",
        )
    elif change == "js-test":
        write("packages/plugin-sdk-js/test/sdk.test.mjs", "export const t = 2;\n")
    elif change == "py-tooling":
        write(
            "packages/plugin-sdk-python/pyproject.toml",
            '[project]\nname = "yoao-plugin-sdk"\nversion = "4.5.6"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\naddopts = "-q"\n',
        )
    elif change == "js-devdep":
        write(
            "packages/plugin-sdk-js/package.json",
            json.dumps({**js_pkg, "devDependencies": {"esbuild": "^0.25.12"}}, indent=2)
            + "\n",
        )
    elif change == "platform-test":
        write(
            "packages/python-sdk/tests/test_smoke.py", "def test_ok(): assert 1 == 1\n"
        )
    elif change == "py-src":
        write(
            "packages/plugin-sdk-python/src/yoao_plugin_sdk/helper.py",
            "VALUE = 1\n",
        )
    elif change == "py-metadata":
        write(
            "packages/plugin-sdk-python/pyproject.toml",
            '[project]\nname = "yoao-plugin-sdk"\nversion = "4.5.6"\ndescription = "updated"\n',
        )
    elif change == "js-src":
        write("packages/plugin-sdk-js/src/index.mjs", "export const ok = 2;\n")
    elif change == "js-example":
        write("packages/plugin-sdk-js/examples/demo.mjs", "export const demo = 2;\n")
    elif change == "js-metadata":
        write(
            "packages/plugin-sdk-js/package.json",
            json.dumps({**js_pkg, "description": "updated"}, indent=2) + "\n",
        )
    elif change == "platform-src":
        write("packages/python-sdk/src/yoao/extra.py", "X = 1\n")
    elif change == "platform-readme":
        write("packages/python-sdk/README.md", "# YOAO Python SDK updated\n")

    git("add", "-A")
    git("commit", "-q", "-m", f"change {change}")
    head_sha = git("rev-parse", "HEAD")

    monkeypatch.chdir(repo)
    push_allowed = True
    try:
        if is_platform_case:
            sdk_version.check_platform_sdk(head_sha)
        else:
            sdk_version.check_plugin_sdk(head_sha)
    except ValueError:
        push_allowed = False
    assert push_allowed is expect_reuse

    def fake_github(endpoint: str, *, accept: str | None = None, payload=None):
        if endpoint.startswith("YOAO-Labs/YOAO/commits/refs/tags/"):
            tag = endpoint.rsplit("/", 1)[-1]
            return (git("rev-parse", f"refs/tags/{tag}") + "\n").encode()
        if endpoint.startswith("YOAO-Labs/YOAO/compare/"):
            return {"merge_base_commit": {"sha": tagged_sha}}
        if endpoint.startswith("YOAO-Labs/YOAO/contents/packages?ref="):
            ref = endpoint.split("?ref=", 1)[1]
            out = []
            for line in git("ls-tree", f"{ref}:packages").splitlines():
                mode, kind, obj_sha, name = line.split(None, 3)
                out.append(
                    {
                        "name": name,
                        "type": "dir" if kind == "tree" else "file",
                        "sha": obj_sha,
                    }
                )
            return out
        if endpoint.startswith("YOAO-Labs/YOAO/git/trees/"):
            tree_sha = endpoint.rsplit("/", 1)[-1]
            tree_rows = []
            for line in git("ls-tree", tree_sha).splitlines():
                mode, _kind, obj_sha, name = line.split(None, 3)
                tree_rows.append({"path": name, "mode": mode, "sha": obj_sha})
            return {"sha": tree_sha, "truncated": False, "tree": tree_rows}
        if endpoint.startswith("YOAO-Labs/YOAO/contents/"):
            path_part, ref = endpoint.removeprefix("YOAO-Labs/YOAO/contents/").split(
                "?ref=", 1
            )
            return git("show", f"{ref}:{path_part}").encode()
        raise AssertionError(f"Unexpected endpoint: {endpoint}")

    monkeypatch.setattr(sdk_registry, "github", fake_github)
    platform_rel, plugin_rel = sdk_registry.releases(
        {"yoao-sdk": "1.2.3", "yoao-plugin-sdk": "4.5.6", "@yoao/plugin-sdk": "4.5.6"},
        {"YOAO": head_sha},
    )
    target_rel = platform_rel if is_platform_case else plugin_rel
    reuse_allowed = True
    try:
        resolved = sdk_registry.check_source(target_rel, reuse_head=head_sha)
        assert resolved == tagged_sha
    except RuntimeError:
        reuse_allowed = False
    assert reuse_allowed is expect_reuse
    assert push_allowed == reuse_allowed


def test_platform_only_bump_and_refresh_only_reuse_when_plugin_tests_change(services):
    tagged = "d" * 40
    head = SDK_SHA
    platform_rel, plugin_rel = sdk_registry.releases(
        {"yoao-sdk": "1.2.4", "yoao-plugin-sdk": "4.5.6", "@yoao/plugin-sdk": "4.5.6"},
        {"YOAO": head},
    )
    services.data[f"{SDK}/commits/refs/tags/plugin-sdk-v4.5.6"] = tagged.encode()
    services.data[f"{SDK}/compare/{tagged}...{head}?per_page=1"] = {
        "merge_base_commit": {"sha": tagged}
    }
    services.data[f"{SDK}/contents/packages?ref={tagged}"] = [
        {"name": "python-sdk", "type": "dir", "sha": "1" * 40},
        {"name": "plugin-sdk-python", "type": "dir", "sha": "2" * 40},
        {"name": "plugin-sdk-js", "type": "dir", "sha": "3" * 40},
    ]
    services.data[f"{SDK}/contents/packages?ref={head}"] = [
        {"name": "python-sdk", "type": "dir", "sha": "9" * 40},
        {"name": "plugin-sdk-python", "type": "dir", "sha": "4" * 40},
        {"name": "plugin-sdk-js", "type": "dir", "sha": "3" * 40},
    ]
    for tree, test_sha in (("2" * 40, "a" * 40), ("4" * 40, "b" * 40)):
        services.data[f"{SDK}/git/trees/{tree}"] = {
            "sha": tree,
            "truncated": False,
            "tree": [
                {"path": "src", "mode": "040000", "sha": "5" * 40},
                {"path": "pyproject.toml", "mode": "100644", "sha": "6" * 40},
                {"path": "tests", "mode": "040000", "sha": test_sha},
            ],
        }
    assert sdk_registry.check_source(plugin_rel, reuse_head=head) == tagged
    assert platform_rel.version == "1.2.4"
