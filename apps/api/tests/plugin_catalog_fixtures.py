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
