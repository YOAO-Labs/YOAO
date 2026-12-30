import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tomllib

import sdk_registry
from sdk_released import PLATFORM, PLUGIN, PUBLIC, requirements


TRAINER = "plugins/trainer/ultralytics-yolo"
DOCKERFILE = f"{TRAINER}/Dockerfile"
MANIFEST = f"{TRAINER}/manifest.json"
LOCK = f"{TRAINER}/uv.lock"
PROJECT = re.compile(
    r"plugins/(inference|trainer)/[a-z0-9-]+/(pyproject\.toml|uv\.lock)"
)
TARGETS = {
    "YOAO": (
        "dev",
        "SDK_SHA",
        {
            "packages/python-sdk/pyproject.toml",
            "packages/python-sdk/uv.lock",
            "apps/api/uv.lock",
            "apps/inference/uv.lock",
            "apps/training-executor/uv.lock",
        },
    ),
    "Plugin-SDK": ("main", "PLUGIN_SHA", {"scripts/protocol-requirements.lock"}),
    "YOAO-Plugins": (
        "main",
        "PLUGINS_SHA",
        {
            "scripts/first-party-requirements.lock",
            "scripts/plugin-sdk-requirements.lock",
            "catalog-index.json",
            MANIFEST,
        },
    ),
}


def version_pair(versions):
    if (
        not isinstance(versions, dict)
        or versions.keys() != {"yoao-sdk", "yoao-plugin-sdk", "@yoao/plugin-sdk"}
        or versions["yoao-plugin-sdk"] != versions["@yoao/plugin-sdk"]
        or not all(
            isinstance(v, str) and re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", v)
            for v in versions.values()
        )
    ):
        raise ValueError("Only stable SDK pairs may open pull requests")
    return f"{versions['yoao-sdk']}-{versions['yoao-plugin-sdk']}"


def managed(repo, path):
    return path in TARGETS[repo][2] or (
        repo == "YOAO-Plugins" and (path == DOCKERFILE or PROJECT.fullmatch(path))
    )


def check_files(repo: str, files: dict[str, str]) -> None:
    if not isinstance(files, dict):
        raise ValueError(f"Expected an update mapping for {repo}")
    for path, content in files.items():
        if (
            not isinstance(path, str)
            or not isinstance(content, str)
            or path == DOCKERFILE
            or not managed(repo, path)
        ):
            raise ValueError(f"Unexpected update in {repo}: {path}")


def inventory(repo, paths):
    selected = {path for path in paths if managed(repo, path)}
    required = TARGETS[repo][2]
    if repo == "YOAO-Plugins":
        projects = {p.rsplit("/", 1)[0] for p in selected if PROJECT.fullmatch(p)}
        if TRAINER not in projects or not any(
            p.startswith("plugins/inference/") for p in projects
        ):
            raise ValueError("Missing plugin projects")
        required = (
            required
            | {DOCKERFILE}
            | {
                f"{root}/{name}"
                for root in projects
                for name in ("pyproject.toml", "uv.lock")
            }
        )
    if selected != required:
        raise ValueError(f"{repo}: incomplete SDK lock inventory")
    return selected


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


def check_base(repo, sha):
    branch = TARGETS[repo][0]
    ref = sdk_registry.github(f"YOAO-Labs/{repo}/git/ref/heads/{branch}")["object"]
    if ref["type"] != "commit" or ref["sha"] != sha:
        raise ValueError(f"{repo}/{branch} advanced. Refresh against the current head.")


def tree(repo, sha):
    result = sdk_registry.github(f"YOAO-Labs/{repo}/git/trees/{sha}?recursive=1")
    if result["truncated"] is not False:
        raise ValueError(f"{repo}: truncated Git tree")
    return result["sha"], {
        item["path"]: (item["mode"], item["sha"])
        for item in result["tree"]
        if item["type"] != "tree"
    }


def changes(repo, before, after):
    paths = {path for path, entry in after.items() if before.get(path) != entry}
    if not before.keys() <= after.keys() or any(
        not managed(repo, path) or after[path][0] != "100644" for path in paths
    ):
        raise ValueError(f"{repo}: unexpected Git tree changes")
    return paths


def contents(repo, sha, path):
    return sdk_registry.github(
        f"YOAO-Labs/{repo}/contents/{path}?ref={sha}",
        accept="application/vnd.github.raw+json",
    )


def check_current_pin(path, content, versions):
    if path == "packages/python-sdk/pyproject.toml":
        groups = tomllib.loads(content.decode()).get("dependency-groups", {})
        pins = [
            match[1]
            for spec in groups.get("plugin-tests", [])
            if isinstance(spec, str)
            and (
                match := re.fullmatch(
                    r"yoao-plugin-sdk(?:\[[^]]+\])?\s*==\s*(\S+)", spec.strip()
                )
            )
        ]
        if pins != [versions[PLUGIN]]:
            raise ValueError("YOAO plugin-tests is not at the target SDK version")
    elif path.endswith("-requirements.lock"):
        expected = (
            {PLATFORM} if path == "scripts/protocol-requirements.lock" else {PLUGIN}
        )
        if path == PUBLIC:
            expected.add(PLATFORM)
        pins = requirements(content.decode(), expected)
        if any(pin["version"] != versions[name] for name, pin in pins.items()):
            raise ValueError(f"{path}: public pins do not match the target versions")


def fingerprints(repo, sha, paths, *, base_sha, current_versions=None):
    result = {}
    trainer = {}
    for path in sorted(paths):
        content = contents(repo, sha, path)
        if current_versions is not None:
            check_current_pin(path, content, current_versions)
        result[path] = hashlib.sha256(content).hexdigest()
        if path in (DOCKERFILE, MANIFEST, LOCK):
            trainer[path] = content.decode("utf-8")
    if trainer:
        original = (
            trainer[DOCKERFILE]
            if sha == base_sha
            else contents(repo, base_sha, DOCKERFILE).decode("utf-8")
        )
        if derive_label(repo, base_sha, trainer, original) != trainer.get(
            DOCKERFILE, original
        ):
            raise ValueError("Unexpected trainer Dockerfile changes")
    return result


def trainer_dockerfile(source: str, manifest: str, lock: str) -> str:
    pattern = r"^LABEL io\.yoao\.plugin\.manifest='([^'\n]+)'$"
    (label,) = re.finditer(pattern, source, re.M)
    digest = hashlib.sha256(lock.encode()).hexdigest()
    updated = re.sub(r'(?<="lockfile_sha256":")[0-9a-f]{64}(?=")', digest, label[1])
    if json.loads(updated) != json.loads(manifest):
        raise ValueError("Trainer label still differs after updating uv.lock hashes")
    return source[: label.start(1)] + updated + source[label.end(1) :]


def derive_label(repo, base_sha, files, original):
    def target(path):
        if path in files:
            return files[path]
        return contents(repo, base_sha, path).decode("utf-8")

    return trainer_dockerfile(original, target(MANIFEST), target(LOCK))


def root_link(root):
    return f"Rollout for https://github.com/YOAO-Labs/YOAO/issues/{root}"


def check_pull(repo, pull, number, head, pair, root):
    full = f"YOAO-Labs/{repo}"
    if (
        type(number) is not int
        or number <= 0
        or pull["number"] != number
        or pull["html_url"] != f"https://github.com/{full}/pull/{number}"
        or pull["base"]["ref"] != TARGETS[repo][0]
        or pull["base"]["repo"]["full_name"] != full
        or pull["head"]["ref"] != f"automation/sdk-{pair}"
        or not pull["head"]["repo"]
        or pull["head"]["repo"]["full_name"] != full
        or pull["head"]["sha"] != head
    ):
        raise ValueError(f"{repo}#{number}: wrong SDK update PR identity")
    if root is not None:
        lines = (pull["body"] or "").splitlines()
        markers = [line for line in lines if "sdk-rollout-root:" in line]
        if root_link(root) not in lines or markers != [
            f"<!-- sdk-rollout-root:{root} -->"
        ]:
            raise ValueError(f"{repo}#{number}: wrong rollout root")


def open_update(repo, base_sha, tree_sha, pair, root):
    api = f"YOAO-Labs/{repo}"
    base = TARGETS[repo][0]
    branch = f"automation/sdk-{pair}"
    title = f"build(deps): update YOAO SDKs to {pair}"
    pulls = sdk_registry.github(f"{api}/pulls?state=all&head=YOAO-Labs:{branch}")
    if not isinstance(pulls, list) or len(pulls) > 1:
        raise ValueError(f"{repo}/{branch}: ambiguous update PR history")
    if pulls and pulls[0]["state"] != "open":
        raise ValueError(f"{repo}/{branch}: update PR already closed")
    try:
        head = sdk_registry.github(f"{api}/git/ref/heads/{branch}")["object"]["sha"]
    except sdk_registry.Missing:
        if pulls:
            raise ValueError(f"{repo}/{branch}: missing update branch") from None
        head = sdk_registry.github(
            f"{api}/git/commits",
            payload={"message": title, "tree": tree_sha, "parents": [base_sha]},
        )["sha"]
        check_base(repo, base_sha)
        sdk_registry.github(
            f"{api}/git/refs", payload={"ref": f"refs/heads/{branch}", "sha": head}
        )
    else:
        commit = sdk_registry.github(f"{api}/git/commits/{head}")
        if commit["tree"]["sha"] != tree_sha or [
            p["sha"] for p in commit["parents"]
        ] != [base_sha]:
            raise ValueError(
                f"{repo}/{branch} differs from the generated update. Refusing to overwrite it."
            )
    if pulls:
        number = pulls[0]["number"]
    else:
        body = (
            "## Why\nUse verified, published SDK wheels instead of integration snapshots.\n\n"
            "## Verification\nThe SDK pair passed the offline install, lock and catalog checks. "
            "Review the generated changes and require the repository CI before merging."
        )
        if root is not None:
            body += f"\n\n{root_link(root)}\n<!-- sdk-rollout-root:{root} -->"
        check_base(repo, base_sha)
        number = sdk_registry.github(
            f"{api}/pulls",
            payload={"title": title, "body": body, "base": base, "head": branch},
        )["number"]
    pull = sdk_registry.github(f"{api}/pulls/{number}")
    check_pull(repo, pull, number, head, pair, root)
    if (
        pull["state"] != "open"
        or pull["merged"] is not False
        or pull["base"]["sha"] != base_sha
        or (root is None and "sdk-rollout-root:" in (pull["body"] or ""))
    ):
        raise ValueError(f"{repo}#{number}: not an open update for this rollout")
    return pull


def propose(repo, base_sha, files, versions, root=None):
    check_files(repo, files)
    pair = version_pair(versions)
    check_base(repo, base_sha)
    base_tree, before = tree(repo, base_sha)
    if repo == "YOAO-Plugins" and (MANIFEST in files or LOCK in files):
        original = contents(repo, base_sha, DOCKERFILE).decode("utf-8")
        files = {**files, DOCKERFILE: derive_label(repo, base_sha, files, original)}
    updated = base_tree
    if files:
        items = [
            {"path": path, "mode": "100644", "type": "blob", "content": content}
            for path, content in files.items()
        ]
        updated = sdk_registry.github(
            f"YOAO-Labs/{repo}/git/trees",
            payload={"base_tree": base_tree, "tree": items},
        )["sha"]
    receipt = {"base_sha": base_sha, "versions": versions}
    if updated == base_tree:
        paths = inventory(repo, before)
        if any(before[path][0] != "100644" for path in paths):
            raise ValueError(f"{repo}: expected regular lock files")
        return {
            **receipt,
            "files": fingerprints(
                repo, base_sha, paths, base_sha=base_sha, current_versions=versions
            ),
            "status": "already_current",
            "pr": None,
            "head_sha": None,
            "url": None,
        }
    _, after = tree(repo, updated)
    paths = changes(repo, before, after)
    if not paths or not paths <= files.keys():
        raise ValueError(f"{repo}: unexpected generated diff")
    pull = open_update(repo, base_sha, updated, pair, root)
    return {
        **receipt,
        "files": {
            path: hashlib.sha256(files[path].encode()).hexdigest() for path in paths
        },
        "status": "proposed",
        "pr": pull["number"],
        "head_sha": pull["head"]["sha"],
        "url": pull["html_url"],
    }


def main(argv=None) -> None:
    parser = argparse.ArgumentParser(allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--collect", type=Path, metavar="DISPOSABLE_WORKSPACE")
    mode.add_argument("--receipt", type=Path)
    parser.add_argument("--root", type=int)
    parser.add_argument("--updates", required=True, type=Path)
    args = parser.parse_args(argv)
    if args.root is not None and (args.collect or args.root <= 0):
        parser.error("--root requires a positive issue number in proposal mode")
    if args.collect:
        collect(args.collect, args.updates)
        return
    if args.receipt.exists():
        raise FileExistsError(args.receipt)
    versions = {
        "yoao-sdk": os.environ["SDK_VERSION"],
        "yoao-plugin-sdk": os.environ["PLUGIN_VERSION"],
        "@yoao/plugin-sdk": os.environ["PLUGIN_VERSION"],
    }
    version_pair(versions)
    updates = {}
    for repo, (_, variable, _) in TARGETS.items():
        sha = os.environ[variable]
        if not re.fullmatch("[0-9a-f]{40}", sha):
            raise ValueError(f"{repo}: expected full base SHA")
        files = json.loads((args.updates / f"{repo}.json").read_text(encoding="utf-8"))
        check_files(repo, files)
        updates[repo] = (sha, files)
    for repo, (sha, _) in updates.items():
        check_base(repo, sha)
    results = {}
    for repo, (sha, files) in updates.items():
        result = results[repo] = propose(repo, sha, files, versions, args.root)
        print(f"{repo}: {result['url'] or 'already current'}")
    for repo, (sha, _) in updates.items():
        check_base(repo, sha)
    with args.receipt.open("x", encoding="utf-8") as output:
        json.dump(results, output, sort_keys=True)


if __name__ == "__main__":
    main()
