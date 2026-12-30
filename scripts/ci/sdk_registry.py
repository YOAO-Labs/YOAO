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


@dataclass(frozen=True)
class Release:
    repo: str
    package: str
    version: str
    sha: str
    tag: str
    sources: tuple[str, ...]
    target: str
    release_input: str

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


def releases(versions: dict, baselines: dict) -> tuple[Release, Release]:
    sdk, plugin = versions["yoao-sdk"], versions["yoao-plugin-sdk"]
    if versions["@yoao/plugin-sdk"] != plugin or not all(
        re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version)
        for version in (sdk, plugin)
    ):
        raise ValueError("SDK versions must be matching stable X.Y.Z releases")
    for repo in ("YOAO", "Plugin-SDK"):
        if not re.fullmatch(r"[a-f0-9]{40}", baselines[repo]):
            raise ValueError("Expected a full lowercase commit SHA")
    return (
        Release(
            repo="YOAO-Labs/YOAO",
            package="yoao-sdk",
            version=sdk,
            sha=baselines["YOAO"],
            tag=f"sdk-v{sdk}",
            sources=("python-sdk",),
            target="pypi",
            release_input="create_github_release",
        ),
        Release(
            repo="YOAO-Labs/Plugin-SDK",
            package="yoao-plugin-sdk",
            version=plugin,
            sha=baselines["Plugin-SDK"],
            tag=f"v{plugin}",
            sources=("python", "js"),
            target="pypi-and-npm",
            release_input="publish_github_release",
        ),
    )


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


def package_trees(release: Release, sha: str) -> dict[str, str]:
    entries = github(f"{release.repo}/contents/packages?ref={sha}")
    trees = {
        entry["name"]: entry["sha"]
        for entry in entries
        if entry["name"] in release.sources
        and entry["type"] == "dir"
        and re.fullmatch(r"[0-9a-f]{40}", entry["sha"])
    }
    if len(trees) != len(release.sources):
        raise RuntimeError(f"Missing SDK source directory at {release.repo}@{sha}")
    return trees


def _platform_sources(repo: str, tree: str, sha: str) -> tuple[dict, dict]:
    response = github(f"{repo}/git/trees/{tree}")
    entries = {item["path"]: (item["mode"], item["sha"]) for item in response["tree"]}
    if (
        response["truncated"] is not False
        or response["sha"] != tree
        or len(entries) != len(response["tree"])
        or entries["src"][0] != "040000"
        or entries["contracts"][0] != "040000"
        or entries.pop("uv.lock")[0] != "100644"
        or entries.pop("pyproject.toml")[0] != "100644"
    ):
        raise ValueError(f"Invalid platform package tree at {sha}")
    content = github(
        f"{repo}/contents/packages/python-sdk/pyproject.toml?ref={sha}",
        accept="application/vnd.github.raw+json",
    )
    project = tomllib.loads(content.decode())
    pins = project["dependency-groups"]["plugin-tests"]
    if (
        not isinstance(pins, list)
        or len(pins) != 1
        or not re.fullmatch(
            r"yoao-plugin-sdk\[inference-runtime\]==\d+\.\d+\.\d+", pins[0]
        )
    ):
        raise ValueError(f"Unexpected platform plugin test dependency at {sha}")
    del project["dependency-groups"]["plugin-tests"]
    return entries, project


def _npm_sources(repo: str, tree: str):
    response = github(f"{repo}/git/trees/{tree}")
    entries = {item["path"]: (item["mode"], item["sha"]) for item in response["tree"]}
    if (
        response["truncated"] is not False
        or response["sha"] != tree
        or len(entries) != len(response["tree"])
        or entries["src"][0] != "040000"
        or entries["package.json"][0] != "100644"
        or entries.pop("test")[0] != "040000"
    ):
        raise ValueError("Invalid npm package tree")
    return entries


def _same_sources(release: Release, tagged: str, head: str) -> bool:
    original = package_trees(release, tagged)
    current = package_trees(release, head)
    if original == current:
        return True
    if release.package == "yoao-sdk":
        return _platform_sources(
            release.repo, original["python-sdk"], tagged
        ) == _platform_sources(release.repo, current["python-sdk"], head)
    if original["python"] != current["python"] or _npm_sources(
        release.repo, original["js"]
    ) != _npm_sources(release.repo, current["js"]):
        return False
    manifest = json.loads(
        github(
            f"{release.repo}/contents/packages/js/package.json?ref={tagged}",
            accept="application/vnd.github.raw+json",
        )
    )
    return (
        manifest["name"] == "@yoao/plugin-sdk"
        and manifest["version"] == release.version
        and set(manifest["files"]) == {"src", "README.md", "README.zh-CN.md", "LICENSE"}
        and "main" not in manifest
        and all(
            path.startswith("src/") and ".." not in path
            for path in manifest["bin"].values()
        )
        and not {"prepack", "prepare", "prepublishOnly"}.intersection(
            manifest["scripts"]
        )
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
        f"{release.repo}/actions/workflows/sdk-publish.yml/dispatches",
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
    branch = "dev" if release.package == "yoao-sdk" else "main"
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
