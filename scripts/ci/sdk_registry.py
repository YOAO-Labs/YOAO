import argparse
import base64
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import tomllib
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, build_opener

from sdk_version import (
    platform_published_tree_fingerprint,
    plugin_js_published_tree_fingerprint,
    plugin_python_published_tree_fingerprint,
)


REQUIRED_NPM_FILES = frozenset({"src", "README.md", "README.zh-CN.md", "LICENSE"})
ALLOWED_NPM_FILES = REQUIRED_NPM_FILES | frozenset({"examples"})


@dataclass(frozen=True)
class Release:
    repo: str
    package: str
    version: str
    sha: str
    tag: str
    artifacts: tuple[tuple[str, str], ...]
    target: str
    release_input: str
    workflow: str = "sdk-publish.yml"

    @property
    def sources(self) -> tuple[str, ...]:
        return tuple(path.rsplit("/", 1)[-1] for _, path in self.artifacts)

    @property
    def wheel(self) -> str:
        return f"{self.package.replace('-', '_')}-{self.version}-py3-none-any.whl"

    @property
    def pypi(self) -> str:
        return f"https://pypi.org/pypi/{self.package}/{self.version}/json"

    @property
    def npm(self) -> str | None:
        if self.target == "pypi-and-npm":
            return f"https://registry.npmjs.org/@yoao%2fplugin-sdk/{self.version}"
        return None


def releases(
    versions: dict, baselines: dict, *, monorepo: bool = False
) -> tuple[Release, Release]:
    sdk, plugin = versions["yoao-sdk"], versions["yoao-plugin-sdk"]
    if versions["@yoao/plugin-sdk"] != plugin or not all(
        re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version)
        for version in (sdk, plugin)
    ):
        raise ValueError("SDK versions must be matching stable X.Y.Z releases")
    required_repos = ("YOAO",) if monorepo else ("YOAO", "Plugin-SDK")
    for repo in required_repos:
        if not re.fullmatch(r"[a-f0-9]{40}", baselines[repo]):
            raise ValueError("Expected a full lowercase commit SHA")
    platform = Release(
        repo="YOAO-Labs/YOAO",
        package="yoao-sdk",
        version=sdk,
        sha=baselines["YOAO"],
        tag=f"sdk-v{sdk}",
        artifacts=(("yoao-sdk", "packages/python-sdk"),),
        target="pypi",
        release_input="create_github_release",
        workflow="sdk-publish.yml",
    )
    if monorepo:
        plugin_release = Release(
            repo="YOAO-Labs/YOAO",
            package="yoao-plugin-sdk",
            version=plugin,
            sha=baselines["YOAO"],
            tag=f"plugin-sdk-v{plugin}",
            artifacts=(
                ("yoao-plugin-sdk", "packages/plugin-sdk-python"),
                ("@yoao/plugin-sdk", "packages/plugin-sdk-js"),
            ),
            target="pypi-and-npm",
            release_input="create_github_release",
            workflow="plugin-publish.yml",
        )
    else:
        plugin_release = Release(
            repo="YOAO-Labs/Plugin-SDK",
            package="yoao-plugin-sdk",
            version=plugin,
            sha=baselines["Plugin-SDK"],
            tag=f"v{plugin}",
            artifacts=(
                ("yoao-plugin-sdk", "packages/python"),
                ("@yoao/plugin-sdk", "packages/js"),
            ),
            target="pypi-and-npm",
            release_input="publish_github_release",
            workflow="sdk-publish.yml",
        )
    return (platform, plugin_release)


class Missing(RuntimeError):
    pass


class NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


registry = build_opener(NoRedirects)


def download(url: str) -> bytes:
    try:
        with registry.open(url, timeout=30) as response:
            return response.read()
    except HTTPError as exc:
        if exc.code == 404:
            raise Missing(f"Not found: {url}") from exc
        raise RuntimeError(f"{url}: {exc}") from exc


def github(endpoint: str, *, payload: dict | None = None, accept: str | None = None):
    command = [
        "gh",
        "api",
        "--hostname",
        "github.com",
        f"repos/{endpoint}",
        "-H",
        "X-GitHub-Api-Version: 2022-11-28",
    ]
    if accept:
        command.extend(["-H", f"Accept: {accept}"])
    if payload is not None:
        command.extend(["--method", "POST", "--input", "-"])
    result = subprocess.run(
        command,
        input=json.dumps(payload).encode() if payload is not None else None,
        capture_output=True,
    )
    if result.returncode:
        if payload is None and result.stdout.startswith(b"{"):
            if json.loads(result.stdout).get("status") == "404":
                raise Missing(f"Not found: {endpoint}")
        raise RuntimeError(f"{endpoint}: {result.stderr.decode().strip()}")
    return result.stdout if accept else json.loads(result.stdout)


def package_trees(release: Release, sha: str) -> dict[str, dict[str, str]]:
    by_parent: dict[str, list[tuple[str, str, str]]] = {}
    for artifact, path in release.artifacts:
        parent, sep, name = path.rpartition("/")
        if not sep or not parent or not name:
            raise ValueError(f"Invalid SDK package path: {path}")
        by_parent.setdefault(parent, []).append((artifact, path, name))
    trees: dict[str, dict[str, str]] = {}
    for parent, items in by_parent.items():
        entries = github(f"{release.repo}/contents/{parent}?ref={sha}")
        by_name = {
            entry["name"]: entry["sha"]
            for entry in entries
            if entry["type"] == "dir" and re.fullmatch(r"[0-9a-f]{40}", entry["sha"])
        }
        for artifact, path, name in items:
            if name not in by_name:
                raise RuntimeError(
                    f"Missing SDK source directory {path} at {release.repo}@{sha}"
                )
            if artifact in trees:
                raise ValueError(f"Duplicate SDK artifact binding: {artifact}")
            trees[artifact] = {
                "repo": release.repo,
                "path": path,
                "sha": by_name[name],
            }
    return trees


def _tree_entries(repo: str, tree: str, label: str) -> dict[str, tuple[str, str]]:
    response = github(f"{repo}/git/trees/{tree}")
    entries = {item["path"]: (item["mode"], item["sha"]) for item in response["tree"]}
    if (
        response["truncated"] is not False
        or response["sha"] != tree
        or len(entries) != len(response["tree"])
    ):
        raise ValueError(f"Invalid {label}")
    return entries


def _same_platform_sources(
    repo: str, orig: dict[str, str], curr: dict[str, str], tagged: str, head: str
) -> bool:
    if orig["path"] != curr["path"]:
        return False
    orig_entries = _tree_entries(
        repo, orig["sha"], f"platform package tree at {tagged}"
    )
    curr_entries = _tree_entries(repo, curr["sha"], f"platform package tree at {head}")
    orig_pub, _ = platform_published_tree_fingerprint(
        orig_entries, "[project]\nname = 'yoao-sdk'\n"
    )
    curr_pub, _ = platform_published_tree_fingerprint(
        curr_entries, "[project]\nname = 'yoao-sdk'\n"
    )
    if orig_pub != curr_pub:
        return False
    if orig_entries["pyproject.toml"] == curr_entries["pyproject.toml"]:
        return True
    orig_toml = github(
        f"{repo}/contents/{orig['path']}/pyproject.toml?ref={tagged}",
        accept="application/vnd.github.raw+json",
    ).decode()
    curr_toml = github(
        f"{repo}/contents/{curr['path']}/pyproject.toml?ref={head}",
        accept="application/vnd.github.raw+json",
    ).decode()
    for sha, text in ((tagged, orig_toml), (head, curr_toml)):
        project = tomllib.loads(text)
        groups = project.get("dependency-groups")
        if isinstance(groups, dict) and "plugin-tests" in groups:
            pins = groups["plugin-tests"]
            if (
                not isinstance(pins, list)
                or len(pins) != 1
                or not re.fullmatch(
                    r"yoao-plugin-sdk\[inference-runtime\]==\d+\.\d+\.\d+", pins[0]
                )
            ):
                raise ValueError(f"Unexpected platform plugin test dependency at {sha}")
    return platform_published_tree_fingerprint(
        orig_entries, orig_toml
    ) == platform_published_tree_fingerprint(curr_entries, curr_toml)


def _same_plugin_python_sources(
    repo: str, orig: dict[str, str], curr: dict[str, str], tagged: str, head: str
) -> bool:
    if orig["path"] != curr["path"]:
        return False
    if orig["sha"] == curr["sha"]:
        return True
    orig_entries = _tree_entries(
        repo, orig["sha"], f"plugin Python package tree at {tagged}"
    )
    curr_entries = _tree_entries(
        repo, curr["sha"], f"plugin Python package tree at {head}"
    )
    orig_pub, _ = plugin_python_published_tree_fingerprint(
        orig_entries, "[project]\nname = 'yoao-plugin-sdk'\n"
    )
    curr_pub, _ = plugin_python_published_tree_fingerprint(
        curr_entries, "[project]\nname = 'yoao-plugin-sdk'\n"
    )
    if orig_pub != curr_pub:
        return False
    if orig_entries["pyproject.toml"] == curr_entries["pyproject.toml"]:
        return True
    orig_toml = github(
        f"{repo}/contents/{orig['path']}/pyproject.toml?ref={tagged}",
        accept="application/vnd.github.raw+json",
    ).decode()
    curr_toml = github(
        f"{repo}/contents/{curr['path']}/pyproject.toml?ref={head}",
        accept="application/vnd.github.raw+json",
    ).decode()
    return plugin_python_published_tree_fingerprint(
        orig_entries, orig_toml
    ) == plugin_python_published_tree_fingerprint(curr_entries, curr_toml)


def _same_npm_sources(
    release: Release, orig: dict[str, str], curr: dict[str, str], tagged: str, head: str
) -> bool:
    if orig["path"] != curr["path"]:
        return False
    if orig["sha"] == curr["sha"]:
        return True
    orig_entries = _tree_entries(
        release.repo, orig["sha"], f"npm package tree at {tagged}"
    )
    curr_entries = _tree_entries(
        release.repo, curr["sha"], f"npm package tree at {head}"
    )
    orig_raw = github(
        f"{release.repo}/contents/{orig['path']}/package.json?ref={tagged}",
        accept="application/vnd.github.raw+json",
    ).decode()
    if orig_entries.get("package.json") == curr_entries.get("package.json"):
        curr_raw = orig_raw
    else:
        curr_raw = github(
            f"{release.repo}/contents/{curr['path']}/package.json?ref={head}",
            accept="application/vnd.github.raw+json",
        ).decode()
    orig_pub, orig_meta = plugin_js_published_tree_fingerprint(orig_entries, orig_raw)
    curr_pub, curr_meta = plugin_js_published_tree_fingerprint(curr_entries, curr_raw)
    if (orig_pub, orig_meta) != (curr_pub, curr_meta):
        return False
    orig_manifest = json.loads(orig_raw)
    curr_manifest = json.loads(curr_raw)
    return _valid_npm_manifest(
        orig_manifest, release, orig["path"]
    ) and _valid_npm_manifest(curr_manifest, release, curr["path"])


def _valid_npm_manifest(manifest: dict, release: Release, js_path: str) -> bool:
    files = manifest.get("files")
    if not isinstance(files, list) or not all(isinstance(item, str) for item in files):
        return False
    file_set = set(files)
    bin_map = manifest.get("bin")
    scripts = manifest.get("scripts")
    repository = manifest.get("repository")
    if repository is not None and repository != {
        "type": "git",
        "url": f"git+https://github.com/{release.repo}.git",
        "directory": js_path,
    }:
        return False
    return (
        manifest.get("name") == "@yoao/plugin-sdk"
        and manifest.get("version") == release.version
        and REQUIRED_NPM_FILES <= file_set <= ALLOWED_NPM_FILES
        and "main" not in manifest
        and isinstance(bin_map, dict)
        and all(
            isinstance(path, str) and path.startswith("src/") and ".." not in path
            for path in bin_map.values()
        )
        and isinstance(scripts, dict)
        and not {"prepack", "prepare", "prepublishOnly"}.intersection(scripts)
    )


def _same_sources(release: Release, tagged: str, head: str) -> bool:
    original = package_trees(release, tagged)
    current = package_trees(release, head)
    if original == current:
        return True
    if release.package == "yoao-sdk":
        return _same_platform_sources(
            release.repo, original["yoao-sdk"], current["yoao-sdk"], tagged, head
        )
    if not _same_plugin_python_sources(
        release.repo,
        original["yoao-plugin-sdk"],
        current["yoao-plugin-sdk"],
        tagged,
        head,
    ):
        return False
    return _same_npm_sources(
        release,
        original["@yoao/plugin-sdk"],
        current["@yoao/plugin-sdk"],
        tagged,
        head,
    )


def _head(release: Release, branch: str) -> str:
    head = github(f"{release.repo}/git/ref/heads/{branch}")["object"]
    if head["type"] != "commit" or not re.fullmatch("[a-f0-9]{40}", head["sha"]):
        raise ValueError(f"Invalid default branch for {release.repo}")
    return head["sha"]


def check_source(release: Release, *, reuse_head: str | None) -> str:
    tagged = (
        github(
            f"{release.repo}/commits/refs/tags/{release.tag}",
            accept="application/vnd.github.sha",
        )
        .decode("ascii")
        .strip()
    )
    head = reuse_head or release.sha
    if release.sha not in (tagged, head):
        raise RuntimeError(
            f"Expected the current default head or original {release.tag} commit"
        )
    if tagged == head:
        return tagged
    if reuse_head and re.fullmatch(r"[0-9a-f]{40}", tagged):
        comparison = github(f"{release.repo}/compare/{tagged}...{head}?per_page=1")
        if comparison["merge_base_commit"]["sha"] == tagged and _same_sources(
            release, tagged, head
        ):
            return tagged
    raise RuntimeError(
        f"{release.tag} at {tagged} does not match {head}; bump the SDK version."
    )


def release_checksums(release: Release, metadata: dict) -> dict[str, str]:
    assets = [a for a in metadata["assets"] if a["name"] == "SHA256SUMS"]
    if len(assets) != 1 or assets[0]["state"] != "uploaded":
        raise RuntimeError(f"{release.tag} needs one uploaded SHA256SUMS asset")
    asset_id = assets[0]["id"]
    if type(asset_id) is not int or asset_id <= 0:
        raise RuntimeError("Invalid SHA256SUMS asset ID")
    manifest = github(
        f"{release.repo}/releases/assets/{asset_id}", accept="application/octet-stream"
    )
    sums = {}
    for line in manifest.decode("ascii").splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  ([A-Za-z0-9_.-]+)", line)
        if not match or match[2] in sums:
            raise RuntimeError(
                f"Invalid or duplicate SHA256SUMS entry in {release.tag}"
            )
        sums[match[2]] = match[1]
    return sums


def pypi_wheel(release: Release, sums: dict[str, str]) -> bytes:
    metadata = json.loads(download(release.pypi))
    expected_files = {
        name: checksum
        for name, checksum in sums.items()
        if name.endswith((".whl", ".tar.gz"))
    }
    published = {
        item["filename"]: item["digests"]["sha256"]
        for item in metadata["urls"]
        if item["yanked"] is False
    }
    if published != expected_files or len(published) != len(metadata["urls"]):
        raise RuntimeError(f"Incomplete or conflicting PyPI release: {release.tag}")
    return pinned_wheel(release, sums[release.wheel], metadata)


def pinned_wheel(
    release: Release, expected: str, metadata: dict | None = None
) -> bytes:
    if metadata is None:
        metadata = json.loads(download(release.pypi))
    info = metadata["info"]
    wheels = [item for item in metadata["urls"] if item["filename"] == release.wheel]
    if (
        info["name"] != release.package
        or info["version"] != release.version
        or info["yanked"] is not False
        or len(wheels) != 1
        or wheels[0]["packagetype"] != "bdist_wheel"
        or wheels[0]["yanked"] is not False
        or wheels[0]["digests"]["sha256"] != expected
    ):
        raise RuntimeError(f"Missing, mismatched or yanked PyPI wheel: {release.wheel}")
    url = wheels[0]["url"]
    if not re.fullmatch(
        rf"https://files\.pythonhosted\.org/packages/(?:[a-f0-9]+/)+{re.escape(release.wheel)}",
        url,
    ):
        raise RuntimeError(f"Untrusted PyPI URL for {release.wheel}")
    content = download(url)
    if hashlib.sha256(content).hexdigest() != expected:
        raise RuntimeError(f"Wheel failed SHA256SUMS verification: {release.wheel}")
    return content


def check_npm(release: Release, url: str, sums: dict[str, str]) -> str:
    metadata = json.loads(download(url))
    tarball = f"https://registry.npmjs.org/@yoao/plugin-sdk/-/plugin-sdk-{release.version}.tgz"
    if (
        metadata["name"] != "@yoao/plugin-sdk"
        or metadata["version"] != release.version
        or metadata.get("deprecated")
        or metadata["dist"]["tarball"] != tarball
    ):
        raise RuntimeError(f"Unexpected or deprecated npm package for {release.tag}")
    content = download(tarball)
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(content).digest()).decode()
    if (
        metadata["dist"]["integrity"] != integrity
        or sums.get(f"yoao-plugin-sdk-{release.version}.tgz")
        != hashlib.sha256(content).hexdigest()
    ):
        raise RuntimeError(f"npm integrity or SHA256SUMS mismatch for {release.tag}")
    return integrity


def verify(
    release: Release, metadata: dict, *, reuse_head: str | None = None
) -> tuple[bytes, dict]:
    if (
        metadata["tag_name"] != release.tag
        or metadata["draft"] is not False
        or metadata["prerelease"] is not False
        or not metadata["published_at"]
    ):
        raise RuntimeError(f"Expected a public stable release for {release.tag}")
    tagged = check_source(release, reuse_head=reuse_head)
    sums = release_checksums(release, metadata)
    wheel = pypi_wheel(release, sums)
    source = {"version": release.version, "tag": release.tag, "sha": tagged}
    proofs = {
        release.package: {
            **source,
            "filename": release.wheel,
            "sha256": sums[release.wheel],
        }
    }
    if npm_url := release.npm:
        integrity = check_npm(release, npm_url, sums)
        name = f"yoao-plugin-sdk-{release.version}.tgz"
        proofs["@yoao/plugin-sdk"] = {
            **source,
            "filename": name,
            "sha256": sums[name],
            "integrity": integrity,
        }
    return wheel, proofs


def _verify_handoff(path: Path) -> None:
    token = os.environ.get("GH_READ_TOKEN")
    if not token:
        raise RuntimeError("Set GH_READ_TOKEN for read-only SDK gate verification")
    subprocess.run(
        [
            sys.executable,
            str(Path(__file__).with_name("sdk_handoff.py")),
            "verify",
            "--input",
            str(path),
        ],
        env={**os.environ, "GH_TOKEN": token},
        check=True,
    )


def dispatch(release: Release, branch: str) -> None:
    if not os.environ.get("GH_TOKEN"):
        raise RuntimeError("Set GH_TOKEN to dispatch sdk-publish.yml")
    probes = [
        (github, f"{release.repo}/git/ref/tags/{release.tag}"),
        (download, release.pypi),
    ]
    if npm_url := release.npm:
        probes.append((download, npm_url))
    for read, location in probes:
        try:
            read(location)
        except Missing:
            continue
        raise RuntimeError(
            f"{location} already exists without a GitHub release. "
            "Reconcile the partial publication before retrying."
        )
    if _head(release, branch) != release.sha:
        raise RuntimeError(
            f"{release.sha} is not the current head of {release.repo}:{branch}"
        )
    response = github(
        f"{release.repo}/actions/workflows/{release.workflow}/dispatches",
        payload={
            "ref": branch,
            "return_run_details": True,
            "inputs": {
                "ref": release.sha,
                "target": release.target,
                release.release_input: "true",
            },
        },
    )
    run_id = response.get("workflow_run_id")
    if type(run_id) is not int or run_id <= 0:
        raise RuntimeError(
            f"No valid dispatch run ID for {release.repo}; inspect Actions before retrying"
        )
    subprocess.run(
        [
            "gh",
            "run",
            "watch",
            str(run_id),
            "--repo",
            f"github.com/{release.repo}",
            "--exit-status",
            "--interval",
            "10",
        ],
        check=True,
    )


def verified_release(
    release: Release, *, publish: bool = False, handoff: Path | None = None
) -> tuple[bytes, dict]:
    if handoff:
        _verify_handoff(handoff)
    repository = github(release.repo)
    branch = "dev" if release.repo == "YOAO-Labs/YOAO" else "main"
    if repository["visibility"] != "public" or repository["default_branch"] != branch:
        raise RuntimeError(
            f"Unexpected repository visibility or default: {release.repo}"
        )
    endpoint = f"{release.repo}/releases/tags/{release.tag}"
    try:
        metadata = github(endpoint)
    except Missing:
        if not publish:
            raise
    else:
        head = _head(release, branch)
        if handoff and head != release.sha:
            raise RuntimeError(f"{release.repo}: default head moved after approval")
        return verify(release, metadata, reuse_head=head)

    dispatch(release, branch)
    for delay in (5, 15, 30, 60):
        try:
            return verify(release, github(endpoint))
        except Missing as exc:
            print(f"{exc}; waiting {delay}s for publication to propagate", flush=True)
            time.sleep(delay)
    return verify(release, github(endpoint))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(allow_abbrev=False)
    for sdk in ("sdk", "plugin"):
        parser.add_argument(f"--{sdk}-version", required=True)
        parser.add_argument(f"--{sdk}-sha", required=True)
    parser.add_argument("--wheels", type=Path, required=True)
    parser.add_argument("--publish", action="store_true")
    parser.add_argument("--handoff", type=Path)
    parser.add_argument("--receipt", type=Path)
    args = parser.parse_args(argv)
    if args.handoff and (
        os.environ.get("MODE") != ("publish" if args.publish else "refresh")
        or args.sdk_sha != os.environ.get("GITHUB_SHA")
        or args.plugin_sha != os.environ.get("PLUGIN_SHA")
        or args.sdk_version != os.environ.get("SDK_VERSION")
        or args.plugin_version != os.environ.get("PLUGIN_VERSION")
    ):
        parser.error(
            "Grouped releases must use the approved versions and default heads"
        )
    try:
        pair = releases(
            {
                "yoao-sdk": args.sdk_version,
                "yoao-plugin-sdk": args.plugin_version,
                "@yoao/plugin-sdk": args.plugin_version,
            },
            {"YOAO": args.sdk_sha, "Plugin-SDK": args.plugin_sha},
        )
    except ValueError as exc:
        parser.error(str(exc))
    args.wheels.mkdir(parents=True, exist_ok=True)
    checksums = {}
    with tempfile.TemporaryDirectory(dir=args.wheels) as staging:
        for release in pair:
            try:
                wheel, evidence = verified_release(
                    release, publish=args.publish, handoff=args.handoff
                )
            except (
                RuntimeError,
                OSError,
                ValueError,
                KeyError,
                subprocess.CalledProcessError,
            ) as exc:
                print(f"{release.repo} {release.tag}: {exc}", file=sys.stderr)
                return 1
            (Path(staging) / release.wheel).write_bytes(wheel)
            checksums.update({pkg: row["sha256"] for pkg, row in evidence.items()})
            print(
                f"Verified {release.repo} {release.tag} for {release.sha}", flush=True
            )
        if args.receipt:
            with args.receipt.open("x", encoding="utf-8") as receipt:
                print(json.dumps(checksums, sort_keys=True), file=receipt)
        for release in pair:
            (Path(staging) / release.wheel).replace(args.wheels / release.wheel)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
