import uuid
import json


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
