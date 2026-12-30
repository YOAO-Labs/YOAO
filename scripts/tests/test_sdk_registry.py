import base64
from collections import Counter
import hashlib
from io import BytesIO
import json
import os
import subprocess
from urllib.error import HTTPError
from urllib.request import HTTPSHandler
from urllib.response import addinfourl

import pytest

import sdk_registry


SDK = "repos/YOAO-Labs/YOAO"
PLUGIN = "repos/YOAO-Labs/Plugin-SDK"
SDK_SHA = "a" * 40
PLUGIN_SHA = "b" * 40
SDK_RELEASE = f"{SDK}/releases/tags/sdk-v1.2.3"
PLUGIN_RELEASE = f"{PLUGIN}/releases/tags/v4.5.6"
SDK_REF = f"{SDK}/git/ref/tags/sdk-v1.2.3"
PLUGIN_REF = f"{PLUGIN}/git/ref/tags/v4.5.6"
SDK_COMMIT = f"{SDK}/commits/refs/tags/sdk-v1.2.3"
PLUGIN_COMMIT = f"{PLUGIN}/commits/refs/tags/v4.5.6"
SDK_SUMS = f"{SDK}/releases/assets/10"
PLUGIN_SUMS = f"{PLUGIN}/releases/assets/20"
SDK_PYPI = "https://pypi.org/pypi/yoao-sdk/1.2.3/json"
PLUGIN_PYPI = "https://pypi.org/pypi/yoao-plugin-sdk/4.5.6/json"
NPM = "https://registry.npmjs.org/@yoao%2fplugin-sdk/4.5.6"
TARBALL = "https://registry.npmjs.org/@yoao/plugin-sdk/-/plugin-sdk-4.5.6.tgz"
SDK_WHEEL = "yoao_sdk-1.2.3-py3-none-any.whl"
PLUGIN_WHEEL = "yoao_plugin_sdk-4.5.6-py3-none-any.whl"
FILES = "https://files.pythonhosted.org/packages/ab/cd/1234/"
DISPATCH = "/actions/workflows/sdk-publish.yml/dispatches"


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
        self.runs = {SDK + DISPATCH: 91041, PLUGIN + DISPATCH: 72811}
        self.failed_run = None
        integrity = base64.b64encode(hashlib.sha512(b"npm").digest()).decode()
        self.data = {
            SDK: {"visibility": "public", "default_branch": "dev"},
            PLUGIN: {"visibility": "public", "default_branch": "main"},
            SDK_RELEASE: release("sdk-v1.2.3", 10),
            PLUGIN_RELEASE: release("v4.5.6", 20),
            SDK_COMMIT: SDK_SHA.encode(),
            PLUGIN_COMMIT: PLUGIN_SHA.encode(),
            SDK_REF: {"object": {"type": "commit", "sha": SDK_SHA}},
            PLUGIN_REF: {"object": {"type": "commit", "sha": PLUGIN_SHA}},
            f"{SDK}/git/ref/heads/dev": {"object": {"type": "commit", "sha": SDK_SHA}},
            f"{PLUGIN}/git/ref/heads/main": {
                "object": {"type": "commit", "sha": PLUGIN_SHA}
            },
            SDK_SUMS: checksum(b"sdk", SDK_WHEEL),
            PLUGIN_SUMS: checksum(b"plugin", PLUGIN_WHEEL)
            + checksum(b"npm", "yoao-plugin-sdk-4.5.6.tgz"),
            SDK_PYPI: pypi("yoao-sdk", "1.2.3", SDK_WHEEL, b"sdk"),
            PLUGIN_PYPI: pypi("yoao-plugin-sdk", "4.5.6", PLUGIN_WHEEL, b"plugin"),
            FILES + SDK_WHEEL: b"sdk",
            FILES + PLUGIN_WHEEL: b"plugin",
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
                "--plugin-sha",
                PLUGIN_SHA,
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
        "PLUGIN_SHA": PLUGIN_SHA,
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
                ("yoao-plugin-sdk", b"plugin"),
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
        ("--plugin-sha", "e" * 40),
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
        {"YOAO": SDK_SHA, "Plugin-SDK": PLUGIN_SHA},
    )
    sdk_wheel, sdk_proof = sdk_registry.verified_release(sdk)
    plugin_wheel, plugin_proof = sdk_registry.verified_release(plugin)
    assert sdk_wheel == b"sdk" and plugin_wheel == b"plugin"
    assert sdk_proof["yoao-sdk"]["sha"] == SDK_SHA
    assert (
        plugin_proof["yoao-plugin-sdk"]["sha256"]
        == hashlib.sha256(b"plugin").hexdigest()
    )
    assert plugin_proof["@yoao/plugin-sdk"] == {
        "version": "4.5.6",
        "tag": "v4.5.6",
        "sha": PLUGIN_SHA,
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
        PLUGIN_WHEEL: b"plugin",
    }
    assert TARBALL in services.reads
    assert services.writes == []


@pytest.mark.parametrize(
    "arguments",
    [
        ("--sdk-version", "1.2.3rc1"),
        ("--plugin-version", "04.5.6"),
        ("--plugin-version", "4.5.6-dev"),
        ("--sdk-sha", "dev"),
        ("--plugin-sha", "g" * 40),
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
    assert not services.writes and PLUGIN not in services.reads


def test_dispatches_in_order_and_waits_for_each_exact_run(services):
    services.missing.update(
        [SDK_RELEASE, SDK_REF, SDK_PYPI, PLUGIN_RELEASE, PLUGIN_REF, PLUGIN_PYPI, NPM]
    )
    services.missing.update([SDK_RELEASE, NPM])
    assert services.run("--publish") == 0
    assert services.writes == [
        (
            "dispatch",
            SDK + DISPATCH,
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
            PLUGIN + DISPATCH,
            {
                "ref": "main",
                "return_run_details": True,
                "inputs": {
                    "ref": PLUGIN_SHA,
                    "target": "pypi-and-npm",
                    "publish_github_release": "true",
                },
            },
        ),
        ("watch", "YOAO-Labs/Plugin-SDK", 72811),
    ]
    assert services.delays
    assert (services.wheels / PLUGIN_WHEEL).read_bytes() == b"plugin"


def test_rolling_only_the_plugin_reuses_the_platform_release(services):
    services.missing.update([PLUGIN_RELEASE, PLUGIN_REF, PLUGIN_PYPI, NPM])
    assert services.run("--publish") == 0
    assert [item[1] for item in services.writes] == [
        PLUGIN + DISPATCH,
        "YOAO-Labs/Plugin-SDK",
    ]
    assert (services.wheels / SDK_WHEEL).read_bytes() == b"sdk"


def test_registry_propagation_timeout_never_redispatches(services):
    services.missing.update([SDK_RELEASE, SDK_REF])
    services.data[SDK_PYPI] = 404
    assert services.run("--publish") == 1
    assert services.delays and PLUGIN not in services.reads
    assert [item[0] for item in services.writes] == ["dispatch", "watch"]


@pytest.mark.parametrize("conflict", [SDK_REF, SDK_PYPI, PLUGIN_REF, PLUGIN_PYPI, NPM])
def test_partial_publication_requires_reconciliation(services, conflict):
    if conflict in (SDK_REF, SDK_PYPI):
        services.missing.update([SDK_RELEASE, SDK_REF, SDK_PYPI])
    else:
        services.missing.update([PLUGIN_RELEASE, PLUGIN_REF, PLUGIN_PYPI, NPM])
    services.missing[conflict] = 0
    assert services.run("--publish") == 1
    assert not services.writes and not list(services.wheels.iterdir())


@pytest.mark.parametrize(
    "failure",
    ["token", "head", "forbidden", "registry", "run-id", "watch", "tag", "wheel"],
)
def test_platform_failure_stops_before_plugin(services, monkeypatch, failure):
    services.missing.update([SDK_RELEASE, SDK_REF, SDK_PYPI])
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
        services.runs[SDK + DISPATCH] = None
    elif failure == "watch":
        services.failed_run = 91041
    elif failure == "tag":
        services.data[SDK_COMMIT] = b"d" * 40
    else:
        services.data[FILES + SDK_WHEEL] = b"wrong"
    assert services.run("--publish") == 1
    assert PLUGIN not in services.reads
    assert not services.delays
    assert not list(services.wheels.iterdir())
    if failure in {"token", "head", "forbidden", "registry"}:
        assert not services.writes


@pytest.mark.parametrize(
    "change",
    [
        "none",
        "diverged",
        "python",
        "js",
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
    services.data[f"{PLUGIN}/compare/{tagged}...{PLUGIN_SHA}?per_page=1"] = {
        "merge_base_commit": {"sha": "e" * 40 if change == "diverged" else tagged}
    }
    for sha in (PLUGIN_SHA, tagged):
        services.data[f"{PLUGIN}/contents/packages?ref={sha}"] = [
            {
                "name": name,
                "type": "dir",
                "sha": "e" * 40
                if sha == tagged
                and (
                    change == name
                    or (
                        name == "js"
                        and change in {"test", "bundled-test", "manifest", "prepare"}
                    )
                )
                else "f" * 40,
            }
            for name in ("python", "js")
            if change != "missing" or name != "js"
        ]
    for tree in ("e" * 40, "f" * 40):
        services.data[f"{PLUGIN}/git/trees/{tree}"] = {
            "sha": tree,
            "truncated": False,
            "tree": [
                {
                    "path": "src",
                    "mode": "040000",
                    "sha": tree if change == "js" else "1" * 40,
                },
                {"path": "test", "mode": "040000", "sha": tree},
                {
                    "path": "package.json",
                    "mode": "100644",
                    "sha": tree if change == "manifest" else "2" * 40,
                },
            ],
        }
    services.data[f"{PLUGIN}/contents/packages/js/package.json?ref={tagged}"] = (
        json.dumps(
            {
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
        ).encode()
    )
    assert services.run("--publish") == (0 if change in {"none", "test"} else 1)
    assert not services.writes


@pytest.mark.parametrize(
    "change", ["lock", "src", "contracts", "project", "symlink", "partial", "arbitrary"]
)
@pytest.mark.parametrize("explicit_tag", [True, False])
def test_platform_reuse_allows_only_lock_pin_drift_on_tag_descendants(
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
        services.data[
            f"{SDK}/contents/packages/python-sdk/pyproject.toml?ref={sha}"
        ] = (
            f'[project]\ndependencies = ["{requirement}"]\n[dependency-groups]\n'
            f'plugin-tests = ["yoao-plugin-sdk[inference-runtime]=={pin}"]\n'
        ).encode()
    requested = tagged if explicit_tag else SDK_SHA
    if change == "arbitrary":
        requested = "f" * 40
    assert services.run("--publish", "--sdk-sha", requested) == int(change != "lock")
    assert not services.writes


def test_public_worker_fetches_only_the_pinned_wheel_of_a_complete_release(services):
    release, _ = sdk_registry.releases(
        {"yoao-sdk": "1.2.3", "yoao-plugin-sdk": "4.5.6", "@yoao/plugin-sdk": "4.5.6"},
        {"YOAO": SDK_SHA, "Plugin-SDK": PLUGIN_SHA},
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
    assert not services.writes and PLUGIN not in services.reads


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
    assert not services.writes and PLUGIN not in services.reads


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
        services.data[PLUGIN_SUMS] += checksum(b"plugin", PLUGIN_WHEEL)
    elif failure == "wheel-digest":
        wheel["digests"]["sha256"] = "0" * 64
    elif failure == "npm-url":
        npm["tarball"] = TARBALL.replace("https://", "http://")
    elif failure == "npm-digest":
        npm["integrity"] = "sha512-wrong"
    elif failure == "npm-body":
        services.data[TARBALL] = b"different"
    else:
        services.data[PLUGIN_SUMS] = checksum(b"plugin", PLUGIN_WHEEL)
    assert services.run("--publish") == 1
    assert not services.writes and not services.delays
    assert not list(services.wheels.iterdir())
