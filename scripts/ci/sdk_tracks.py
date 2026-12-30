"""Run the committed SDK dependency track without any candidate artifacts."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from sdk_released import (
    PHASES,
    PLATFORM,
    PLUGIN,
    PLUGINS,
    isolated_env,
    locked_inputs,
    phase_results,
)


def matrix(suites):
    jobs = [
        s for s in suites if s["id"] not in {"documentation", "locks", "javascript"}
    ]
    for name in ("public-python", "public-javascript", "attribute-qc"):
        sources = [PLUGINS] if name == "attribute-qc" else ["Plugin-SDK", PLUGINS]
        jobs.append(
            {
                "id": name,
                "repo": sources[0],
                "sources": sources,
                "python": "3.12",
                "node": "20" if name == "public-javascript" else "",
                "submodules": False,
            }
        )
    return jobs


def summary(text):
    print(text)
    if path := os.getenv("GITHUB_STEP_SUMMARY"):
        with open(path, "a") as stream:
            print(text, file=stream)


def run(workspace, snapshot, suite, output):
    from sdk_bundle import binding, read_snapshot, verify_sources, write_new

    inputs = read_snapshot(snapshot)
    shas = verify_sources(workspace, inputs, suite["sources"])
    name = suite["id"]
    record = {
        **binding(inputs, track="released"),
        "suite": name,
        "repository": suite["repo"],
        "checkouts": shas,
        "python": suite["python"],
        "node": suite["node"],
        "conclusion": "failure",
        "phases": dict.fromkeys(PHASES, "not_run"),
    }
    output.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as tmp:
        work = Path(tmp)
        log = work / "phases"
        log.touch()
        try:
            locks, pins = locked_inputs(workspace, name)
            record["locks"] = locks
            if name != "public-javascript":
                record["pins"] = pins
            script = Path(__file__).with_name("run-sdk-released.sh").resolve()
            args = ["bash", script, name, suite["python"]]
            if name == "public-javascript":
                args.append(pins[PLUGIN]["version"])
            env = isolated_env(work)
            reports = Path(os.environ["RUNNER_TEMP"]) / "sdk-reports"
            env["SDK_REPORTS"] = str(reports)
            result = subprocess.run(args, cwd=workspace, env=env)
            record["phases"] = phase_results(log, result.returncode)
            verify_sources(workspace, inputs, suite["sources"])
            if (locks, pins) != locked_inputs(workspace, name):
                raise ValueError("SDK dependencies changed during validation")
            if name == "distributions" or name.startswith("protocol-"):
                platform = name == "distributions"
                directory = reports if platform else work / "provider"
                sums = directory / "distributions.sha256"
                if platform and sums.exists():
                    files = {
                        line.split()[1]: line.split()[0]
                        for line in sums.read_text().splitlines()
                    }
                else:
                    files = {
                        file.name: hashlib.sha256(file.read_bytes()).hexdigest()
                        for file in directory.glob("*.whl")
                    }
                if not result.returncode and not files:
                    raise ValueError("Missing provider package evidence")
                package = PLATFORM if platform else PLUGIN
                record["provider"] = {
                    "package": package,
                    "version": inputs["versions"][package],
                    "source": shas[suite["repo"]],
                    "sha256": files,
                }
            if name == "public-javascript" and (work / "package-lock.json").exists():
                package = json.loads((work / "package-lock.json").read_bytes())[
                    "packages"
                ]["node_modules/@yoao/plugin-sdk"]
                version = pins[PLUGIN]["version"]
                url = f"https://registry.npmjs.org/@yoao/plugin-sdk/-/plugin-sdk-{version}.tgz"
                if (
                    package["version"] != version
                    or package["resolved"] != url
                    or not package["integrity"].startswith("sha512-")
                ):
                    raise ValueError("Unexpected installed npm release")
                record["npm"] = {
                    "version": version,
                    "source": url,
                    "integrity": package["integrity"],
                }
            if not result.returncode:
                if name == "public-javascript" and "npm" not in record:
                    raise ValueError("Missing npm installation evidence")
                record["conclusion"] = "success"
            return result.returncode
        finally:
            write_new(output / f"{name}.json", record)
            summary(
                f"### Released {name}\n\n"
                + " · ".join(
                    f"{key}: **{status}**" for key, status in record["phases"].items()
                )
            )


def verdict(candidate, released, attempt, current):
    if not attempt or attempt != current:
        print(
            "Rerun the whole integration; partial attempts are not comparable.",
            file=sys.stderr,
        )
        return 1
    return int(candidate != "success" or released != "success")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("plan")
    commands.add_parser("verdict")
    test = commands.add_parser("test")
    test.add_argument("--snapshot", type=Path, required=True)
    test.add_argument("--workspace", type=Path, default=Path("frozen"))
    test.add_argument("--receipts", type=Path, default=Path("sdk-released"))
    args = parser.parse_args()
    if args.action == "plan":
        print(json.dumps(matrix(json.load(sys.stdin)), separators=(",", ":")))
    elif args.action == "verdict":
        summary(
            f"Candidate: **{os.environ['CANDIDATE']}** · Released: **{os.environ['RELEASED']}**"
        )
        sys.exit(
            verdict(
                os.environ["CANDIDATE"],
                os.environ["RELEASED"],
                os.environ["SNAPSHOT_ATTEMPT"],
                os.environ["GITHUB_RUN_ATTEMPT"],
            )
        )
    else:
        sys.exit(
            run(
                args.workspace.resolve(),
                args.snapshot,
                json.loads(os.environ["SDK_SUITE"]),
                args.receipts,
            )
        )
