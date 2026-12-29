import hashlib
import json
from uuid import uuid4

import pytest
from pydantic import ValidationError

from yoao.contracts.inference.execution import freeze_json
from yoao.contracts.inference.plugin import (
    EXTENSION_MANIFEST_SCHEMA,
    INFERENCE_CAPABILITIES,
    INFERENCE_PROTOCOL_VERSION,
    INFERENCE_WIRE_PROTOCOL_VERSION,
    PLUGIN_MANIFEST_OCI_LABEL,
    PLUGIN_QUALIFICATION_COMMAND_OCI_LABEL,
    InferenceExtensionManifestV1,
    PluginActivateRequest,
    PluginContainerObservation,
    PluginDesiredStateRequest,
    PluginDisableRequest,
    PluginImageManifest,
    PluginInstallation,
    PluginLaunchReceipt,
    PluginLifecycleQualification,
    PluginManifest,
    parse_inference_manifest,
    parse_oci_plugin_manifest,
    parse_oci_qualification_command,
    plugin_is_active,
    validate_oci_digest_reference,
    validate_oci_qualification_command,
)


def manifest():
    return {
        "plugin_id": "libreyolo",
        "version": "1.0",
        "publisher": "example",
        "license": "MIT",
        "artifact": "registry.example/plugin@sha256:" + "a" * 64,
        "sdk_compatibility": ">=1",
        "entrypoint": ["python", "-m", "plugin"],
        "capabilities": ["inference", "detection", "managed_models"],
        "models": [
            {
                "id": "detect",
                "task": "detect",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image", "crop"],
                "supported_geometric_outputs": ["bbox"],
            }
        ],
        "pools": {"models": {"cap": 1}},
        "resource": {"device": "cuda", "memory_mb": 1024, "gpu_memory_mb": 2048},
        "asset_manifest_sha256": "b" * 64,
        "allowed_asset_sources": ["https://example.com/assets"],
        "managed_model_compatibility": [
            {"framework": "libreyolo", "format": "libreyolo", "runtime_device": "cuda"}
        ],
    }


def installation(status="active"):
    return {
        "installation_id": str(uuid4()),
        "manifest": manifest(),
        "status": status,
        "revision": 1,
        "resource": {
            "gpu_resource_id": "node/gpu",
            "physical_gpu_uuid": "GPU-123",
            "logical_device": "cuda:0",
        },
    }


def test_manifest_requires_fixed_digest_and_bounded_capabilities():
    value = manifest()
    value["artifact"] = "registry.example/plugin:latest"
    with pytest.raises(ValidationError):
        PluginManifest.model_validate(value)
    value = manifest()
    value["capabilities"].append("database")
    with pytest.raises(ValidationError):
        PluginManifest.model_validate(value)
    value = manifest()
    value["managed_model_compatibility"] = []
    with pytest.raises(ValidationError):
        PluginManifest.model_validate(value)


def test_manifest_supports_multiple_models_and_named_pools():
    value = manifest()
    value["models"] = [
        {
            "id": "text",
            "task": "ocr",
            "is_interactive": False,
            "supported_prompts": ["none"],
            "supported_inputs": ["crop"],
            "supported_geometric_outputs": ["polygon"],
        },
        {
            "id": "classify",
            "task": "classify",
            "is_interactive": False,
            "supported_prompts": ["none"],
            "supported_inputs": ["crop"],
            "supported_geometric_outputs": [],
        },
    ]
    value["pools"] = {
        "text": {"cap": 2},
        "classify": {"cap": 1},
    }
    parsed = PluginManifest.model_validate(value)
    assert parsed.model_dump(mode="json")["models"] == value["models"]
    assert parsed.model_dump(mode="json")["pools"] == value["pools"]


@pytest.mark.parametrize(
    "change",
    [
        lambda value: value["models"].append(value["models"][0]),
        lambda value: value["models"][0].update(task="invented"),
        lambda value: value["models"][0].update(is_interactive=1),
        lambda value: value["models"][0].update(supported_inputs=["crop", "crop"]),
        lambda value: value["models"][0].update(supported_prompts=[]),
        lambda value: value["pools"]["models"].update(cap=True),
        lambda value: value["pools"]["models"].update(cap=0),
        lambda value: value.update(pools={}),
        lambda value: value.update(models=[]),
    ],
)
def test_manifest_rejects_malformed_model_or_pool_declarations(change):
    value = manifest()
    change(value)
    with pytest.raises(ValidationError):
        PluginManifest.model_validate(value)


@pytest.mark.parametrize(
    "reference",
    [
        "--mount=type=bind,src=/tmp,dst=/x@sha256:" + "a" * 64,
        "image,other@sha256:" + "a" * 64,
        "image=other@sha256:" + "a" * 64,
        "image name@sha256:" + "a" * 64,
        "-image@sha256:" + "a" * 64,
        "registry.example:5000/@sha256:" + "a" * 64,
    ],
)
def test_artifact_rejects_option_and_invalid_reference_forms(reference):
    value = manifest()
    value["artifact"] = reference
    with pytest.raises(ValidationError):
        PluginManifest.model_validate(value)
    with pytest.raises(ValueError):
        validate_oci_digest_reference(reference)


@pytest.mark.parametrize(
    "reference",
    [
        "registry.example:5000/team/model:stable@sha256:" + "a" * 64,
        "model@sha256:" + "a" * 64,
    ],
)
def test_artifact_accepts_digest_pinned_registry_and_image(reference):
    value = manifest()
    value["artifact"] = reference
    assert PluginManifest.model_validate(value).artifact == reference
    assert validate_oci_digest_reference(reference) == reference


@pytest.mark.parametrize(
    "binding",
    [
        {"physical_gpu_uuid": None},
        {"physical_gpu_uuid": "GPU-"},
        {"physical_gpu_uuid": " GPU-123"},
        {"gpu_resource_id": " node/gpu"},
        {"logical_device": "cuda:"},
        {"logical_device": "cuda:01"},
        {"logical_device": "cuda:other"},
    ],
)
def test_cuda_binding_requires_canonical_device_identity(binding):
    value = installation()
    value["resource"].update(binding)
    with pytest.raises(ValidationError):
        PluginInstallation.model_validate(value)


def test_only_valid_active_plugin_installations_are_usable():
    assert not plugin_is_active(None)
    assert not plugin_is_active({"max_concurrency": 4})
    assert plugin_is_active({"plugin": installation()})
    assert plugin_is_active(freeze_json({"plugin": installation()}))
    assert not plugin_is_active({"plugin": installation("disabled")})
    assert not plugin_is_active({"plugin": {"status": "active"}})
    assert not plugin_is_active({"plugin": None})
    assert not plugin_is_active({"plugin_lifecycle": None})
    assert not plugin_is_active({"plugin_lifecycle": {"proof": "forged"}})


def test_activation_requires_exact_administrator_inspection_identity():
    value = {
        "expected_revision": 1,
        "receipt": {
            "installation_id": str(uuid4()),
            "registry_id": str(uuid4()),
            "artifact": manifest()["artifact"],
            "image_id": "sha256:" + "c" * 64,
            "container_id": "d" * 64,
            "resource": installation()["resource"],
        },
    }
    assert (
        PluginActivateRequest.model_validate(value).receipt.artifact
        == manifest()["artifact"]
    )
    value["receipt"]["container_id"] = "short"
    with pytest.raises(ValidationError):
        PluginActivateRequest.model_validate(value)
    value["receipt"]["container_id"] = "d" * 64
    value["receipt"]["artifact"] = "--mount=evil@sha256:" + "a" * 64
    with pytest.raises(ValidationError):
        PluginActivateRequest.model_validate(value)
    value["receipt"]["artifact"] = manifest()["artifact"]
    value["receipt"]["unverified_claim"] = True
    with pytest.raises(ValidationError):
        PluginActivateRequest.model_validate(value)


def test_lifecycle_qualification_hashes_canonical_ascii_json():
    report = {"name": "检测", "cycle": 1}
    payload = json.dumps(
        report,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
        allow_nan=False,
    ).encode("utf-8")
    digest = hashlib.sha256(payload).hexdigest()
    assert PluginLifecycleQualification(report=report, sha256=digest).sha256 == digest
    with pytest.raises(ValidationError):
        PluginLifecycleQualification(report={**report, "cycle": 2}, sha256=digest)
    with pytest.raises(ValidationError):
        PluginLifecycleQualification(report={"cycle": float("nan")}, sha256=digest)


def image_manifest():
    value = manifest()
    value.pop("artifact")
    return value


def test_oci_label_constants_and_plugin_image_manifest_binding():
    assert PLUGIN_MANIFEST_OCI_LABEL == "io.yoao.plugin.manifest"
    assert (
        PLUGIN_QUALIFICATION_COMMAND_OCI_LABEL == "io.yoao.plugin.qualification-command"
    )
    raw = image_manifest()
    artifact = manifest()["artifact"]
    parsed_image = PluginImageManifest.model_validate(raw)
    bound = parsed_image.bind_artifact(artifact)
    direct = PluginManifest.model_validate(manifest())
    assert bound == direct
    assert bound.model_dump(mode="json") == direct.model_dump(mode="json")

    with pytest.raises(ValidationError):
        PluginImageManifest.model_validate(manifest())
    with pytest.raises(ValueError):
        parsed_image.bind_artifact("registry.example/plugin:latest")


def test_parse_oci_plugin_manifest_accepts_valid_and_rejects_malformed():
    artifact = manifest()["artifact"]
    with pytest.raises(ValueError, match="yoao-extension-manifest/v1"):
        parse_oci_plugin_manifest(
            json.dumps(image_manifest(), separators=(",", ":")), artifact=artifact
        )

    raw_json = json.dumps(layered_container_manifest(), separators=(",", ":"))
    parsed = parse_oci_plugin_manifest(raw_json, artifact=artifact)
    assert parsed.plugin_id == layered_container_manifest()["plugin_id"]
    assert parsed.artifact == artifact

    with pytest.raises(ValueError, match="must not embed artifact"):
        parse_oci_plugin_manifest(
            json.dumps({**layered_container_manifest(), "artifact": artifact}),
            artifact=artifact,
        )

    missing_field = layered_container_manifest()
    missing_field.pop("plugin_id")
    with pytest.raises(ValidationError):
        parse_oci_plugin_manifest(json.dumps(missing_field), artifact=artifact)

    with pytest.raises(ValueError, match="duplicate JSON key"):
        parse_oci_plugin_manifest(
            raw_json[:-1] + ',"version":"2.0"}', artifact=artifact
        )

    nested_dup = raw_json.replace(
        '"device":"cuda"', '"device":"cuda","device":"cpu"', 1
    )
    assert nested_dup != raw_json
    with pytest.raises(ValueError, match="duplicate JSON key"):
        parse_oci_plugin_manifest(nested_dup, artifact=artifact)

    with pytest.raises(ValueError, match="non-finite"):
        parse_oci_plugin_manifest('{"plugin_id":"x","version":NaN}', artifact=artifact)
    with pytest.raises(ValueError, match="non-finite"):
        parse_oci_plugin_manifest(
            '{"plugin_id":"x","version":Infinity}', artifact=artifact
        )

    for bad_raw in (None, 123, "", "   ", "[]", '"hello"', "null"):
        with pytest.raises(ValueError):
            parse_oci_plugin_manifest(bad_raw, artifact=artifact)

    oversized = json.dumps({**layered_container_manifest(), "publisher": "中" * 22000})
    assert len(oversized.encode("utf-8")) > 65536
    with pytest.raises(ValueError, match="65536"):
        parse_oci_plugin_manifest(oversized, artifact=artifact)

    with pytest.raises(ValueError):
        parse_oci_plugin_manifest(raw_json, artifact="registry.example/plugin:latest")


def test_parse_oci_qualification_command_accepts_fixed_commands_and_rejects_unsafe():
    assert parse_oci_qualification_command(
        json.dumps(["yoao-libreyolo", "qualify"])
    ) == ("yoao-libreyolo", "qualify")
    assert parse_oci_qualification_command(
        json.dumps(
            [
                "python3",
                "-m",
                "plugin.qualify",
                "--context",
                "/var/lib/yoao-qualification/context.json",
            ]
        )
    ) == (
        "python3",
        "-m",
        "plugin.qualify",
        "--context",
        "/var/lib/yoao-qualification/context.json",
    )

    for shell in ("sh", "bash", "dash", "ash", "zsh", "ksh", "fish", "BASH"):
        with pytest.raises(ValueError):
            parse_oci_qualification_command(json.dumps([shell, "-c", "echo hi"]))

    for python_inline in (
        ["python", "-c", "print(1)"],
        ["python3", "-c", "print(1)"],
        ["python3.11", "-Ic", "print(1)"],
        ["python3", "-cprint(1)"],
    ):
        with pytest.raises(ValueError):
            parse_oci_qualification_command(json.dumps(python_inline))

    for bad_cmd in (
        [],
        ["arg"] * 65,
        [""],
        [" yoao-libreyolo"],
        ["yoao-libreyolo "],
        ["yoao-libreyolo", "bad\narg"],
        ["yoao-libreyolo", "bad\rarg"],
        ["yoao-libreyolo", "bad\x00arg"],
        ["/usr/bin/yoao-libreyolo"],
        ["-flag"],
        ["cmd;echo"],
        [123],
    ):
        with pytest.raises(ValueError):
            parse_oci_qualification_command(json.dumps(bad_cmd))

    for bad_raw in (None, 42, "", "   ", "{}", '"yoao-libreyolo"', "[NaN]"):
        with pytest.raises(ValueError):
            parse_oci_qualification_command(bad_raw)

    oversized = json.dumps(["yoao-libreyolo", "a" * 4100])
    with pytest.raises(ValueError, match="4096"):
        parse_oci_qualification_command(oversized)

    compact_args = ["yoao-libreyolo", *("arg" for _ in range(63))]
    compact_raw = json.dumps(compact_args, separators=(",", ":"))
    assert len(compact_raw.encode("utf-8")) <= 4096
    parsed_compact = parse_oci_qualification_command(compact_raw)
    assert validate_oci_qualification_command(parsed_compact) == tuple(compact_args)


def layered_container_manifest():
    return {
        "manifest_schema": EXTENSION_MANIFEST_SCHEMA,
        "extension_point": "inference",
        "plugin_id": "yoao.inference.yolo",
        "version": "1.0.0",
        "display_name": "YOLO Inference",
        "description": "Multi-task detection and segmentation plugin.",
        "homepage": "https://example.com/yolo",
        "publisher": "YOAO Official",
        "license": "AGPL-3.0",
        "protocol_version": INFERENCE_PROTOCOL_VERSION,
        "entrypoint": ["yoao-yolo", "serve", "--port", "8000"],
        "capabilities": [
            "inference",
            "detection",
            "segmentation",
            "managed_models",
            "managed_evaluation",
        ],
        "resource": {"memory_mb": 2048},
        "extension": {
            "execution_mode": "container",
            "models": [
                {
                    "id": "seg",
                    "task": "segment",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image", "crop"],
                    "supported_geometric_outputs": ["polygon", "mask_rle"],
                }
            ],
            "pools": {"seg": {"cap": 2}},
            "compute": {"device": "cuda", "gpu_memory_mb": 2048},
            "asset_manifest_sha256": "b" * 64,
            "allowed_asset_sources": ["https://example.com/assets"],
            "managed_model_compatibility": [
                {
                    "framework": "ultralytics",
                    "format": None,
                    "runtime_device": "cuda",
                }
            ],
        },
    }


def layered_direct_manifest(*, device="cuda"):
    return {
        "manifest_schema": EXTENSION_MANIFEST_SCHEMA,
        "extension_point": "inference",
        "plugin_id": "custom.inference.ocr",
        "version": "0.1.0",
        "display_name": "Remote OCR",
        "publisher": "Team",
        "license": "MIT",
        "protocol_version": INFERENCE_PROTOCOL_VERSION,
        "capabilities": ["inference", "ocr", "pose", "doc_layout"],
        "extension": {
            "execution_mode": "direct",
            "models": [
                {
                    "id": "ocr",
                    "task": "ocr",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["polygon"],
                }
            ],
            "pools": {"ocr": {"cap": 1}},
            "compute": {"device": device, "gpu_memory_mb": 0},
        },
    }


def test_layered_v1_inference_manifest_projection_and_oci_parsing():
    assert INFERENCE_WIRE_PROTOCOL_VERSION == "2.0"
    assert "train" not in INFERENCE_CAPABILITIES
    assert {"pose", "doc_layout", "managed_evaluation"}.issubset(INFERENCE_CAPABILITIES)

    artifact = "registry.example/yolo@sha256:" + "a" * 64
    raw = json.dumps(layered_container_manifest(), separators=(",", ":"))
    projected = parse_oci_plugin_manifest(raw, artifact=artifact)
    assert projected.manifest_schema == EXTENSION_MANIFEST_SCHEMA
    assert projected.protocol_version == INFERENCE_PROTOCOL_VERSION
    assert projected.execution_mode == "container"
    assert projected.display_name == "YOLO Inference"
    assert projected.artifact == artifact
    assert projected.sdk_compatibility is None
    assert projected.resource.device == "cuda"
    assert projected.resource.memory_mb == 2048
    assert projected.resource.gpu_memory_mb == 2048
    assert "managed_evaluation" in projected.capabilities

    missing_mode = layered_container_manifest()
    del missing_mode["extension"]["execution_mode"]
    with pytest.raises(ValueError, match="execution_mode"):
        parse_oci_plugin_manifest(json.dumps(missing_mode), artifact=artifact)

    embedded = {**layered_container_manifest(), "artifact": artifact}
    with pytest.raises(ValueError, match="must not embed artifact"):
        parse_oci_plugin_manifest(json.dumps(embedded), artifact=artifact)

    direct_raw = json.dumps(layered_direct_manifest())
    with pytest.raises(ValueError, match="execution_mode='container'"):
        parse_oci_plugin_manifest(direct_raw, artifact=artifact)

    parsed_direct = parse_inference_manifest(direct_raw)
    assert parsed_direct.execution_mode == "direct"
    assert parsed_direct.artifact is None
    assert parsed_direct.entrypoint is None
    assert parsed_direct.resource.memory_mb is None
    assert parsed_direct.resource.device == "cuda"
    assert parsed_direct.resource.gpu_memory_mb == 0
    assert parsed_direct.asset_manifest_sha256 is None


def test_direct_and_container_installation_resource_binding_invariants():
    direct_cuda = parse_inference_manifest(layered_direct_manifest(device="cuda"))
    d1_gpu_install = PluginInstallation(
        installation_id=uuid4(),
        manifest=direct_cuda,
        status="active",
        revision=1,
        execution_mode="direct",
        source_tier="third_party",
        resource={
            "gpu_resource_id": None,
            "physical_gpu_uuid": None,
            "logical_device": "cuda",
        },
    )
    assert plugin_is_active({"plugin": d1_gpu_install.model_dump(mode="json")})

    with pytest.raises(ValidationError):
        PluginInstallation(
            installation_id=uuid4(),
            manifest=direct_cuda,
            status="active",
            revision=1,
            execution_mode="container",
            resource={
                "gpu_resource_id": None,
                "physical_gpu_uuid": None,
                "logical_device": "cuda",
            },
        )

    with pytest.raises(ValidationError):
        PluginInstallation(
            installation_id=uuid4(),
            manifest=direct_cuda,
            status="active",
            revision=1,
            execution_mode="direct",
            resource={
                "gpu_resource_id": "node/gpu0",
                "physical_gpu_uuid": "GPU-1234",
                "logical_device": "cuda:0",
            },
        )

    direct_cpu = parse_inference_manifest(layered_direct_manifest(device="cpu"))
    d1_cpu_install = PluginInstallation(
        installation_id=uuid4(),
        manifest=direct_cpu,
        status="active",
        revision=1,
        execution_mode="direct",
        source_tier="official",
        resource={
            "gpu_resource_id": None,
            "physical_gpu_uuid": None,
            "logical_device": "cpu",
        },
    )
    assert d1_cpu_install.source_tier == "official"
    assert plugin_is_active({"plugin": d1_cpu_install.model_dump(mode="json")})

    for bad in (
        {**layered_container_manifest(), "capabilities": ["inference", "train"]},
        {
            **layered_container_manifest(),
            "capabilities": ["inference", "managed_evaluation"],
        },
        {**layered_container_manifest(), "homepage": "http://example.com"},
        {**layered_container_manifest(), "homepage": "https://127.0.0.1/x"},
        {**layered_container_manifest(), "homepage": "https://example.com:99999/x"},
        {**layered_container_manifest(), "homepage": "https://example.com:/x"},
        {**layered_container_manifest(), "homepage": "https://2130706433/x"},
        {**layered_container_manifest(), "entrypoint": ["bash", "-c", "id"]},
        {**layered_container_manifest(), "entrypoint": ["yoao-yolo", "   "]},
        {**layered_container_manifest(), "version": "   "},
        {**layered_container_manifest(), "publisher": "bad\x00pub"},
        {
            **layered_direct_manifest(),
            "artifact": "registry.example/ocr@sha256:" + "a" * 64,
        },
        {
            k: v
            for k, v in layered_container_manifest().items()
            if k != "protocol_version"
        },
        {
            k: v
            for k, v in layered_container_manifest().items()
            if k != "extension_point"
        },
        {
            k: v
            for k, v in layered_container_manifest().items()
            if k != "manifest_schema"
        },
    ):
        with pytest.raises(ValidationError):
            InferenceExtensionManifestV1.model_validate(bad)

    missing_format = layered_container_manifest()
    del missing_format["extension"]["managed_model_compatibility"][0]["format"]
    with pytest.raises(ValidationError):
        InferenceExtensionManifestV1.model_validate(missing_format)


def test_legacy_serialization_roundtrip_and_prepare_container_gate():
    from yoao.contracts.inference.plugin import PreparePluginInstallation

    legacy_raw = manifest()
    parsed_legacy = PluginManifest.model_validate(legacy_raw)
    assert set(legacy_raw).issubset(set(parsed_legacy.model_dump(mode="json")))
    with pytest.raises(ValueError, match="yoao-extension-manifest/v1"):
        parse_inference_manifest(parsed_legacy.model_dump_json())

    artifact = "registry.example/yolo@sha256:" + "a" * 64
    parsed_v1 = parse_oci_plugin_manifest(
        json.dumps(layered_container_manifest()), artifact=artifact
    )
    assert PluginManifest.model_validate_json(parsed_v1.model_dump_json()) == parsed_v1
    with pytest.raises(ValueError, match="layered"):
        parse_inference_manifest(parsed_v1.model_dump_json())

    with pytest.raises(ValueError, match="must not embed artifact"):
        parse_oci_plugin_manifest(
            json.dumps({**layered_container_manifest(), "artifact": None}),
            artifact=artifact,
        )

    parsed_direct = parse_inference_manifest(layered_direct_manifest(device="cpu"))
    assert (
        PluginManifest.model_validate_json(parsed_direct.model_dump_json())
        == parsed_direct
    )
    with pytest.raises(ValidationError):
        PreparePluginInstallation(
            installation_id=uuid4(),
            name="direct-via-prepare",
            url="http://127.0.0.1:8001",
            auth_token="t" * 32,
            manifest=parsed_direct,
            resource={
                "gpu_resource_id": None,
                "physical_gpu_uuid": None,
                "logical_device": "cpu",
            },
        )

    embedded_v1 = InferenceExtensionManifestV1.model_validate(
        {**layered_container_manifest(), "artifact": artifact}
    )
    with pytest.raises(ValueError, match="already embeds a different artifact"):
        embedded_v1.to_plugin_manifest(
            artifact="registry.example/yolo@sha256:" + "f" * 64
        )


def test_installation_desired_state_and_launch_receipt_host_boot_id_compat():
    legacy_active = PluginInstallation.model_validate(installation("active"))
    assert legacy_active.desired_state == "running"
    assert legacy_active.intent_revision == 1
    assert legacy_active.owner_node_id is None

    legacy_disabled = PluginInstallation.model_validate(installation("disabled"))
    assert legacy_disabled.desired_state == "stopped"
    assert legacy_disabled.intent_revision == 1

    explicit_running_disabled = PluginInstallation.model_validate(
        {
            **installation("disabled"),
            "desired_state": "running",
            "intent_revision": 3,
            "owner_node_id": str(uuid4()),
        }
    )
    assert explicit_running_disabled.status == "disabled"
    assert explicit_running_disabled.desired_state == "running"
    assert explicit_running_disabled.intent_revision == 3
    assert explicit_running_disabled.owner_node_id is not None

    legacy_receipt = PluginLaunchReceipt.model_validate(
        {
            "installation_id": str(uuid4()),
            "registry_id": str(uuid4()),
            "artifact": manifest()["artifact"],
            "image_id": "sha256:" + "c" * 64,
            "container_id": "d" * 64,
            "resource": installation()["resource"],
        }
    )
    assert legacy_receipt.host_boot_id is None
    assert "host_boot_id" not in legacy_receipt.model_dump(mode="json")

    boot_id = uuid4()
    new_receipt = PluginLaunchReceipt.model_validate(
        {
            **legacy_receipt.model_dump(mode="json"),
            "host_boot_id": str(boot_id),
        }
    )
    assert new_receipt.host_boot_id == boot_id
    assert new_receipt.model_dump(mode="json")["host_boot_id"] == str(boot_id)

    obs = PluginContainerObservation(
        installation_id=uuid4(),
        container_id="e" * 64,
        image_id="sha256:" + "f" * 64,
        running=False,
        status="exited",
        exit_code=255,
        recorded_host_boot_id=boot_id,
        current_host_boot_id=uuid4(),
        host_boot_changed=True,
    )
    assert obs.host_boot_changed is True
    assert PluginDisableRequest(expected_revision=2).desired_state is None
    assert (
        PluginDesiredStateRequest(
            expected_revision=2, desired_state="stopped", expected_intent_revision=1
        ).desired_state
        == "stopped"
    )
