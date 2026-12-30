# /// script
# requires-python = ">=3.11"
# dependencies = ["PyYAML==6.0.3"]
# ///

import argparse
import ast
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import re
import subprocess

import yaml

from sdk_registry import github


BRANCHES = {
    "YOAO": "dev",
    "Plugin-SDK": "main",
    "YOAO-Plugins": "main",
    "YOAO-Docs": "main",
}
DOWNSTREAM = BRANCHES.keys() - {"YOAO"}
POLICY_VERSION = 1


@dataclass(frozen=True)
class Declaration:
    id: str
    repositories: dict[str, int]


class DeclarationLoader(yaml.BaseLoader):
    def construct_mapping(self, node, deep=False):
        mapping = super().construct_mapping(node, deep)
        if len(mapping) != len(node.value):
            raise ValueError("Duplicate key in sdk-integration declaration")
        return mapping


def parse_declaration(source: str) -> Declaration:
    document = yaml.load(source, Loader=DeclarationLoader)
    if not isinstance(document, dict) or document.keys() != {"sdk-integration"}:
        raise ValueError("Expected a single sdk-integration mapping")
    group = document["sdk-integration"]
    if not isinstance(group, dict) or group.keys() - {"id", "repositories"}:
        raise ValueError("Expected sdk-integration.id and optional repositories")
    name = group.get("id")
    if not isinstance(name, str) or not re.fullmatch("[a-z0-9]+(?:-[a-z0-9]+)*", name):
        raise ValueError("Expected a lowercase kebab-case sdk-integration.id")
    repos = group.get("repositories", {})
    if not isinstance(repos, dict) or repos.keys() - DOWNSTREAM:
        raise ValueError("Only Plugin-SDK, YOAO-Plugins and YOAO-Docs may be paired")
    numbers = {}
    for repo, number in repos.items():
        if not isinstance(number, str) or not re.fullmatch("[1-9][0-9]*", number):
            raise ValueError(f"{repo}: expected a positive decimal PR number")
        numbers[repo] = int(number)
    return Declaration(name, numbers)


def declaration(body: str | None) -> Declaration | None:
    text = re.sub(r"<!--.*?-->", "", body or "", flags=re.S).replace("\r\n", "\n")
    blocks = re.findall(r"^```ya?ml[ \t]*\n(.*?)^```[ \t]*$", text, re.M | re.S)
    matches = [b for b in blocks if re.search(r"^sdk-integration\s*:", b, re.M)]
    if len(matches) > 1:
        raise ValueError("Multiple sdk-integration declarations")
    return parse_declaration(matches[0]) if matches else None


def open_records(repo: str):
    resource = "issues" if repo == "YOAO" else "pulls"
    seen = set()
    page = 1
    while True:
        records = github(
            f"YOAO-Labs/{repo}/{resource}?state=open&sort=created&direction=asc"
            f"&per_page=100&page={page}"
        )
        if not isinstance(records, list):
            raise ValueError(f"{repo}: incomplete {resource} listing")
        for record in records:
            number = record["number"]
            if number in seen:
                raise ValueError(f"{repo}: inconsistent pagination at #{number}")
            seen.add(number)
            yield number, record["body"]
        if len(records) < 100:
            return
        page += 1


def listed_declarations(repo, group):
    for number, body in open_records(repo):
        try:
            marker = declaration(body)
        except (ValueError, yaml.YAMLError) as exc:
            if group.id in body:
                raise ValueError(
                    f"{repo}#{number}: invalid sdk-integration block"
                ) from exc
            continue
        if marker:
            yield number, marker


def select_members(root, group, open_groups, candidates, previous):
    members = dict(group.repositories)
    for repo in sorted(DOWNSTREAM - members.keys()):
        matches = sorted(n for n, name in candidates[repo].items() if name == group.id)
        if len(matches) > 1:
            raise ValueError(f"{repo}: ambiguous PRs for {group.id}: {matches}")
        if matches:
            members[repo] = matches[0]
        elif previous and (pr := previous["repositories"][repo]["pr"]):
            members[repo] = pr
    if previous:
        if previous["root"] != root or previous["declaration"] != vars(group):
            raise ValueError("Root or declaration differs from registered snapshot")
        for repo in DOWNSTREAM:
            if members.get(repo) != previous["repositories"][repo]["pr"]:
                raise ValueError(f"{repo}: membership differs from registered snapshot")
    for number, other in open_groups.items():
        if number == root:
            continue
        if other.id == group.id:
            raise ValueError(f"{group.id} also declared by YOAO#{number}")
        for repo, pr in members.items():
            claimed = other.repositories.get(repo)
            if claimed == pr or (
                claimed is None and candidates[repo].get(pr) == other.id
            ):
                raise ValueError(f"{repo}#{pr} also belongs to YOAO#{number}")
    return members


def commit_sha(value):
    if not isinstance(value, str) or not re.fullmatch("[a-f0-9]{40}", value):
        raise ValueError("Expected a full commit SHA")
    return value


def revision(repo, number, group):
    full_name = f"YOAO-Labs/{repo}"
    branch = BRANCHES[repo]
    ref = github(f"{full_name}/git/ref/heads/{branch}")["object"]
    if ref["type"] != "commit":
        raise ValueError(f"{repo}/{branch} is not a commit")
    base = commit_sha(ref["sha"])
    head = checkout = base
    merged = None
    if number is not None:
        pr = github(f"{full_name}/pulls/{number}")
        if pr["base"]["ref"] != branch or pr["base"]["repo"]["full_name"] != full_name:
            raise ValueError(f"{repo}#{number} must target {full_name}/{branch}")
        head = commit_sha(pr["head"]["sha"])
        if repo in DOWNSTREAM and repo not in group.repositories:
            marker = declaration(pr["body"])
            if marker is None or marker.id != group.id:
                raise ValueError(f"{repo}#{number} no longer declares {group.id}")
        if pr["merged"]:
            merged = commit_sha(pr["merge_commit_sha"])
            if merged != base:
                comparison = github(f"{full_name}/compare/{merged}...{base}?per_page=1")
                if comparison["merge_base_commit"]["sha"] != merged:
                    raise ValueError(f"{repo}#{number} is not included in {branch}")
        elif pr["state"] == "open":
            if not pr["head"]["repo"] or pr["head"]["repo"]["full_name"] != full_name:
                raise ValueError(f"{repo}#{number}: unexpected source repository")
            checkout = head
        else:
            raise ValueError(f"{repo}#{number} closed without merging")
    return {
        "pr": number,
        "base_ref": branch,
        "base_sha": base,
        "head_sha": head,
        "merge_sha": merged,
        "checkout_sha": checkout,
    }


def versions(revisions):
    def source(repo, path):
        sha = revisions[repo]["checkout_sha"]
        return github(
            f"YOAO-Labs/{repo}/contents/{path}?ref={sha}",
            accept="application/vnd.github.raw+json",
        )

    def python_version(repo, path):
        tree = ast.parse(source(repo, path), filename=path)
        assignments = [
            node.value
            for node in tree.body
            if isinstance(node, ast.Assign)
            and any(
                isinstance(t, ast.Name) and t.id == "__version__" for t in node.targets
            )
        ]
        if len(assignments) != 1 or not isinstance(assignments[0], ast.Constant):
            raise ValueError(f"{repo}: expected one literal __version__")
        return assignments[0].value

    js = json.loads(source("Plugin-SDK", "packages/js/package.json"))
    if js["name"] != "@yoao/plugin-sdk":
        raise ValueError("Unexpected Plugin-SDK npm package")
    packages = {
        "yoao-sdk": python_version("YOAO", "packages/python-sdk/src/yoao/_version.py"),
        "yoao-plugin-sdk": python_version(
            "Plugin-SDK", "packages/python/src/yoao_plugin_sdk/_version.py"
        ),
        "@yoao/plugin-sdk": js["version"],
    }
    if not all(isinstance(v, str) and v for v in packages.values()):
        raise ValueError("Expected nonempty SDK version strings")
    return packages


def digest(inputs):
    encoded = json.dumps(inputs, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).hexdigest()


def resolve(root, coordinator_sha, *, previous=None, migration=None):
    issue = github(f"YOAO-Labs/YOAO/issues/{root}")
    is_pr = "pull_request" in issue
    if not is_pr and issue["state"] != "open":
        raise ValueError(f"YOAO#{root}: tracking issue is closed")
    group = declaration(issue["body"])
    if migration is not None:
        if group or not is_pr or issue["state"] != "closed":
            raise ValueError("Migration requires a merged PR without a declaration")
        group = parse_declaration(migration)
        if group.repositories.keys() != DOWNSTREAM:
            raise ValueError("Migration requires all three downstream PRs")
    if group is None:
        raise ValueError(f"YOAO#{root}: missing sdk-integration declaration")

    groups = dict(listed_declarations("YOAO", group))
    candidates = {
        repo: {n: g.id for n, g in listed_declarations(repo, group)}
        for repo in sorted(DOWNSTREAM)
    }
    members = select_members(root, group, groups, candidates, previous)
    if is_pr:
        members["YOAO"] = root
    revisions = {
        repo: revision(repo, members.get(repo), group) for repo in sorted(BRANCHES)
    }
    if migration is not None and not all(r["merge_sha"] for r in revisions.values()):
        raise ValueError("Migration requires four merged PRs")
    inputs = {
        "schema_version": 1,
        "policy_version": POLICY_VERSION,
        "coordinator_sha": commit_sha(coordinator_sha),
        "root": root,
        "origin": "migration" if migration is not None else "pr" if is_pr else "issue",
        "phase": "preview",
        "declaration": vars(group),
        "repositories": revisions,
        "versions": versions(revisions),
    }
    return {"inputs": inputs, "integration_digest": digest(inputs)}


def read_snapshot(path):
    snapshot = json.loads(path.read_text(encoding="utf-8"))
    inputs = snapshot["inputs"]
    if digest(inputs) != snapshot["integration_digest"]:
        raise ValueError(f"{path}: snapshot digest mismatch")
    if (
        inputs["schema_version"] != 1
        or inputs["repositories"].keys() != BRANCHES.keys()
    ):
        raise ValueError(f"{path}: unsupported snapshot schema or repository set")
    for revision in inputs["repositories"].values():
        pr = revision["pr"]
        if pr is not None and (type(pr) is not int or pr <= 0):
            raise ValueError(f"{path}: invalid registered PR number")
    return inputs


def head(directory):
    return subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=directory, text=True
    ).strip()


def verify(snapshot, workspace):
    for repo in BRANCHES:
        expected = snapshot["repositories"][repo]["checkout_sha"]
        if head(workspace / repo) != expected:
            raise ValueError(f"{repo}: checkout does not match frozen SHA {expected}")


def main():
    parser = argparse.ArgumentParser(
        description="Freeze SDK integration inputs using read-only GitHub requests.",
        allow_abbrev=False,
    )
    parser.add_argument(
        "--root", required=True, type=int, help="YOAO PR or issue number"
    )
    parser.add_argument(
        "--previous", type=Path, help="Existing registration to preserve"
    )
    parser.add_argument(
        "--migration", type=Path, help="Declaration for merged legacy PRs"
    )
    parser.add_argument(
        "--output", type=Path, help="New snapshot file (default: stdout)"
    )
    parser.add_argument(
        "--verify-workspace", type=Path, help="Check frozen checkouts and freshness"
    )
    args = parser.parse_args()
    if args.root < 1 or (args.verify_workspace and not args.previous):
        parser.error(
            "Use a positive root number and supply --previous for verification"
        )
    try:
        previous = read_snapshot(args.previous) if args.previous else None
        if args.verify_workspace:
            verify(previous, args.verify_workspace)
        snapshot = resolve(
            args.root,
            head(Path(__file__).resolve().parent),
            previous=previous,
            migration=args.migration.read_text() if args.migration else None,
        )
        if args.verify_workspace and snapshot["inputs"] != previous:
            raise ValueError("Integration inputs changed after checkout; resolve again")
        text = json.dumps(snapshot, indent=2, sort_keys=True)
        if args.output:
            with args.output.open("x", encoding="utf-8") as stream:
                print(text, file=stream)
        else:
            print(text)
    except (OSError, RuntimeError, ValueError, yaml.YAMLError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
