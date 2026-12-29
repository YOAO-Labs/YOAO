import json
import uuid
from typing import Any


def inference_manifest_bytes(plugin_id: str, version: str, **fields) -> bytes:
    return json.dumps(
        {
            "manifest_schema": "yoao-extension-manifest/v1",
            "extension_point": "inference",
            "protocol_version": "yoao-inference/v2",
            "plugin_id": plugin_id,
            "version": version,
            "publisher": "YOAO Official",
            "license": "Apache-2.0",
            "capabilities": ["inference", "detection"],
            "entrypoint": ["python", "-m", "plugin"],
            "resource": {"memory_mb": 1024},
            "extension": {
                "execution_mode": "container",
                "asset_manifest_sha256": "a" * 64,
                "compute": {"device": "cpu", "gpu_memory_mb": 0},
                "models": [
                    {
                        "id": "detect",
                        "task": "detect",
                        "is_interactive": False,
                        "supported_prompts": ["none"],
                        "supported_inputs": ["full_image"],
                        "supported_geometric_outputs": ["bbox"],
                    }
                ],
                "pools": {"default": {"cap": 1}},
            },
            **fields,
        }
    ).encode()


def active_plugin_extra_params():
    return {
        "plugin": {
            "installation_id": str(uuid.uuid4()),
            "manifest": {
                "plugin_id": "test",
                "version": "1",
                "publisher": "test",
                "license": "MIT",
                "execution_mode": "direct",
                "capabilities": ["inference", "detection"],
                "models": [
                    {
                        "id": "detector",
                        "task": "detect",
                        "is_interactive": False,
                        "supported_prompts": ["none"],
                        "supported_inputs": ["full_image"],
                        "supported_geometric_outputs": ["bbox"],
                    }
                ],
                "pools": {"detector": {"cap": 1}},
                "resource": {"device": "cpu"},
            },
            "status": "active",
            "revision": 1,
            "resource": {"logical_device": "cpu"},
            "execution_mode": "direct",
        }
    }


def inference_source_files(
    plugin_id: str,
    version: str,
    targets: list[dict[str, Any]],
    *,
    weights: list[dict[str, Any]] | None = None,
) -> dict[str, bytes]:
    manifest = json.loads(inference_manifest_bytes(plugin_id, version))
    extension = manifest["extension"]
    extension["runtime_targets"] = targets
    if weights:
        extension["weight_plan"] = {
            "weights": weights,
            "selections": [
                {
                    "model_id": "detect",
                    "variants": {},
                    "asset_free": False,
                    "assets": [
                        {k: w[k] for k in ("path", "size_bytes", "sha256")}
                        for w in weights
                    ],
                }
            ],
        }
    extras = sorted({extra for target in targets for extra in target.get("extras", [])})
    name = plugin_id.replace(".", "-").replace("_", "-")
    project = (
        f'[project]\nname = "{name}"\nversion = "{version}"\n'
        'requires-python = ">=3.11,<3.13"\ndependencies = []\n'
    )
    lock = (
        'version = 1\nrevision = 3\nrequires-python = ">=3.11, <3.13"\n\n'
        f'[[package]]\nname = "{name}"\nversion = "{version}"\n'
        'source = { virtual = "." }\n'
    )
    if extras:
        project += "\n[project.optional-dependencies]\n" + "".join(
            f"{extra} = []\n" for extra in extras
        )
        lock += f"\n[package.metadata]\nprovides-extras = {json.dumps(extras)}\n"
    return {
        "manifest.json": json.dumps(manifest).encode(),
        "pyproject.toml": project.encode(),
        "uv.lock": lock.encode(),
        "serve.py": b"print('ready')\n",
    }
