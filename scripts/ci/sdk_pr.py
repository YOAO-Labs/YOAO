import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess


TARGETS = {
    "YOAO": (
        "dev",
        "SDK_SHA",
        r"packages/python-sdk/(pyproject\.toml|uv\.lock)|apps/(api|inference|training-executor)/uv\.lock",
    ),
    "Plugin-SDK": ("main", "PLUGIN_SHA", r"scripts/protocol-requirements\.lock"),
    "YOAO-Plugins": (
        "main",
        "PLUGINS_SHA",
        r"plugins/(inference|trainer)/[a-z0-9-]+/(pyproject\.toml|uv\.lock)|plugins/trainer/ultralytics-yolo/manifest\.json|scripts/(first-party|plugin-sdk)-requirements\.lock|catalog-index\.json",
    ),
}


def check_files(repo: str, files: dict[str, str]) -> None:
    for path in files:
        if not re.fullmatch(TARGETS[repo][2], path):
            raise ValueError(f"Unexpected update in {repo}: {path}")


def collect(workspace: Path, output: Path) -> None:
    output.mkdir(parents=True, exist_ok=False)
    for repo in TARGETS:
        root = workspace / repo
        paths = subprocess.check_output(
            ["git", "diff", "--name-only", "-z", "HEAD"], cwd=root, text=True
        )
        new_paths = subprocess.check_output(
            ["git", "ls-files", "--others", "--exclude-standard", "-z"],
            cwd=root,
            text=True,
        )
        files = dict.fromkeys((paths + new_paths).split("\0")[:-1], "")
        check_files(repo, files)
        for path in files:
            files[path] = (root / path).read_text(encoding="utf-8")
        (output / f"{repo}.json").write_text(json.dumps(files), encoding="utf-8")


def github(path: str, **data):
    command = ["gh", "api", path]
    if data:
        command.extend(["--method", "POST", "--input", "-"])
    response = subprocess.check_output(
        command, text=True, input=json.dumps(data) if data else None
    )
    return json.loads(response)


def trainer_dockerfile(source: str, manifest: str, lock: str) -> str:
    pattern = r"^LABEL io\.yoao\.plugin\.manifest='([^'\n]+)'$"
    (label,) = re.finditer(pattern, source, re.M)
    digest = hashlib.sha256(lock.encode()).hexdigest()
    updated = re.sub(r'(?<="lockfile_sha256":")[0-9a-f]{64}(?=")', digest, label[1])
    if json.loads(updated) != json.loads(manifest):
        raise ValueError("Trainer label still differs after updating uv.lock hashes")
    return source[: label.start(1)] + updated + source[label.end(1) :]


def propose(repo: str, base_sha: str, files: dict[str, str], pair: str) -> str | None:
    if not files:
        return None
    check_files(repo, files)
    base = TARGETS[repo][0]
    branch = f"automation/sdk-{pair}"
    api = f"repos/YOAO-Labs/{repo}"
    current = github(f"{api}/commits/{base}")
    if current["sha"] != base_sha:
        raise ValueError(f"{repo}/{base} advanced. Refresh against the current head.")
    base_tree = current["commit"]["tree"]["sha"]
    trainer = "plugins/trainer/ultralytics-yolo"
    if f"{trainer}/manifest.json" in files:
        path = f"{trainer}/Dockerfile"
        original = github(f"{api}/contents/{path}?ref={base_sha}")
        dockerfile = trainer_dockerfile(
            base64.b64decode(original["content"]).decode(),
            files[f"{trainer}/manifest.json"],
            files[f"{trainer}/uv.lock"],
        )
        files = {**files, path: dockerfile}
    tree = github(
        f"{api}/git/trees",
        base_tree=base_tree,
        tree=[
            {"path": path, "mode": "100644", "type": "blob", "content": content}
            for path, content in files.items()
        ],
    )["sha"]
    if tree == base_tree:
        return None
    title = f"build(deps): update YOAO SDKs to {pair}"
    ref = f"refs/heads/{branch}"
    refs = github(f"{api}/git/matching-refs/heads/{branch}")
    existing = next((r["object"]["sha"] for r in refs if r["ref"] == ref), None)
    if existing:
        commit = github(f"{api}/git/commits/{existing}")
        if commit["tree"]["sha"] != tree or [p["sha"] for p in commit["parents"]] != [
            base_sha
        ]:
            raise ValueError(
                f"{repo}/{branch} differs from the generated update. Refusing to overwrite it."
            )
    else:
        commit = github(
            f"{api}/git/commits", message=title, tree=tree, parents=[base_sha]
        )
        github(f"{api}/git/refs", ref=ref, sha=commit["sha"])
    pulls = github(f"{api}/pulls?state=open&base={base}&head=YOAO-Labs:{branch}")
    if pulls:
        return pulls[0]["html_url"]
    body = (
        "## Why\nUse verified, published SDK wheels instead of integration snapshots.\n\n"
        "## Verification\nThe SDK pair passed the offline install, lock and catalog checks. "
        "Review the generated changes and require the repository CI before merging."
    )
    return github(f"{api}/pulls", title=title, body=body, base=base, head=branch)[
        "html_url"
    ]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--collect", type=Path, metavar="DISPOSABLE_WORKSPACE")
    parser.add_argument("--updates", required=True, type=Path)
    args = parser.parse_args()
    if args.collect:
        collect(args.collect, args.updates)
        return
    versions = [os.environ["SDK_VERSION"], os.environ["PLUGIN_VERSION"]]
    if not all(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", v) for v in versions):
        raise ValueError("Only stable SDK pairs may open pull requests")
    for repo, (_, variable, _) in TARGETS.items():
        files = json.loads((args.updates / f"{repo}.json").read_text(encoding="utf-8"))
        result = propose(repo, os.environ[variable], files, "-".join(versions))
        print(f"{repo}: {result or 'already current'}")


if __name__ == "__main__":
    main()
