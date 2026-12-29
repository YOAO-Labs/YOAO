def active_plugin_extra_params():
    return {
        "plugin": {
            "installation_id": "af2e7073-0cad-4812-9015-a3323a1be88f",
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
