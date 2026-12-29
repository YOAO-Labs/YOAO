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


def check_source(release: Release, *, reuse: bool) -> None:
    tagged = (
        github(
            f"{release.repo}/commits/refs/tags/{release.tag}",
            accept="application/vnd.github.sha",
        )
        .decode("ascii")
        .strip()
    )
    if tagged == release.sha:
        return
    if reuse and re.fullmatch(r"[0-9a-f]{40}", tagged):
        comparison = github(
            f"{release.repo}/compare/{tagged}...{release.sha}?per_page=1"
        )
        if comparison["merge_base_commit"]["sha"] == tagged and package_trees(
            release, tagged
        ) == package_trees(release, release.sha):
            return
    raise RuntimeError(
        f"{release.tag} resolves to {tagged}, not {release.sha}. "
        "Use the published commit for a refresh or bump the SDK version."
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
    info = metadata["info"]
    wheels = [item for item in metadata["urls"] if item["filename"] == release.wheel]
    if (
        info["name"] != release.package
        or info["version"] != release.version
        or info["yanked"] is not False
        or len(wheels) != 1
        or wheels[0]["packagetype"] != "bdist_wheel"
        or wheels[0]["yanked"] is not False
    ):
        raise RuntimeError(f"Missing, mismatched or yanked PyPI wheel: {release.wheel}")
    url = wheels[0]["url"]
    if not re.fullmatch(
        rf"https://files\.pythonhosted\.org/packages/(?:[a-f0-9]+/)+{re.escape(release.wheel)}",
        url,
    ):
        raise RuntimeError(f"Untrusted PyPI URL for {release.wheel}")
    expected = sums.get(release.wheel)
    if expected != wheels[0]["digests"]["sha256"]:
        raise RuntimeError(f"PyPI digest disagrees with SHA256SUMS for {release.wheel}")
    content = download(url)
    if hashlib.sha256(content).hexdigest() != expected:
        raise RuntimeError(f"Wheel failed SHA256SUMS verification: {release.wheel}")
    return content


def check_npm(release: Release, url: str, sums: dict[str, str]) -> None:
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


def verify(release: Release, metadata: dict, *, reuse: bool) -> bytes:
    if (
        metadata["tag_name"] != release.tag
        or metadata["draft"] is not False
        or metadata["prerelease"] is not False
        or not metadata["published_at"]
    ):
        raise RuntimeError(f"Expected a public stable release for {release.tag}")
    check_source(release, reuse=reuse)
    sums = release_checksums(release, metadata)
    wheel = pypi_wheel(release, sums)
    if npm_url := release.npm:
        check_npm(release, npm_url, sums)
    return wheel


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
    head = github(f"{release.repo}/git/ref/heads/{branch}")["object"]
    if head["type"] != "commit" or head["sha"] != release.sha:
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


def verified_wheel(release: Release, *, publish: bool) -> bytes:
    repository = github(release.repo)
    if repository["visibility"] != "public":
        raise RuntimeError(f"Expected a public repository: {release.repo}")
    endpoint = f"{release.repo}/releases/tags/{release.tag}"
    try:
        metadata = github(endpoint)
    except Missing:
        if not publish:
            raise
    else:
        return verify(release, metadata, reuse=True)

    dispatch(release, repository["default_branch"])
    for delay in (5, 15, 30, 60):
        try:
            return verify(release, github(endpoint), reuse=False)
        except Missing as exc:
            print(f"{exc}; waiting {delay}s for publication to propagate", flush=True)
            time.sleep(delay)
    return verify(release, github(endpoint), reuse=False)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(allow_abbrev=False)
    for sdk in ("sdk", "plugin"):
        parser.add_argument(f"--{sdk}-version", required=True)
        parser.add_argument(f"--{sdk}-sha", required=True)
    parser.add_argument("--wheels", type=Path, required=True)
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args(argv)
    for version in (args.sdk_version, args.plugin_version):
        if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
            parser.error("SDK versions must be stable X.Y.Z releases")
    for sha in (args.sdk_sha, args.plugin_sha):
        if not re.fullmatch(r"[a-f0-9]{40}", sha):
            parser.error("Expected a full lowercase commit SHA")
    releases = (
        Release(
            repo="YOAO-Labs/YOAO",
            package="yoao-sdk",
            version=args.sdk_version,
            sha=args.sdk_sha,
            tag=f"sdk-v{args.sdk_version}",
            sources=("python-sdk",),
            target="pypi",
            release_input="create_github_release",
        ),
        Release(
            repo="YOAO-Labs/Plugin-SDK",
            package="yoao-plugin-sdk",
            version=args.plugin_version,
            sha=args.plugin_sha,
            tag=f"v{args.plugin_version}",
            sources=("python", "js"),
            target="pypi-and-npm",
            release_input="publish_github_release",
        ),
    )
    args.wheels.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.wheels) as staging:
        for release in releases:
            try:
                wheel = verified_wheel(release, publish=args.publish)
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
            print(
                f"Verified {release.repo} {release.tag} for {release.sha}", flush=True
            )
        for release in releases:
            (Path(staging) / release.wheel).replace(args.wheels / release.wheel)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
