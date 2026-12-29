"""Unit tests for PR-U6b plugin proposal RPC, provenance tokens, and Labeling commit guards."""

from __future__ import annotations

import time
from types import SimpleNamespace
import uuid

from fastapi import HTTPException
import pytest

from app.services.plugin_proposal_service import (
    _candidate_to_annotation_geometry,
    _validate_editable_attributes_for_label,
    _validate_proposal_bundle_against_task,
    sign_proposal_token,
    verify_proposal_token,
)
from yoao.contracts.plugin.ui import (
    PLUGIN_UI_PROPOSAL_PROTOCOL,
    ProposalBundlePatchSelectedAttributesV1,
    ProposalBundleProposeCandidatesV1,
    ProposalCandidateBboxV1,
    ProposalCandidatePolygonV1,
    validate_plugin_proposal_bundle,
)


def _sample_label_config() -> dict:
    return {
        "labels": [
            {
                "name": "person",
                "attributes": [
                    {
                        "name": "occluded",
                        "type": "select",
                        "required": True,
                        "options": ["none", "partial", "heavy"],
                    },
                    {
                        "name": "score_tag",
                        "type": "text",
                        "read_only": True,
                    },
                ],
            }
        ]
    }


def test_proposal_token_sign_verify_tamper_and_expiry() -> None:
    now = int(time.time())
    claims = {
        "actor_id": str(uuid.uuid4()),
        "project_id": str(uuid.uuid4()),
        "task_id": str(uuid.uuid4()),
        "installation_id": str(uuid.uuid4()),
        "installation_revision": 2,
        "bundle_sha256": "a" * 64,
        "iat": now,
        "exp": now + 600,
    }
    token = sign_proposal_token(claims)
    verified = verify_proposal_token(token)
    assert verified["bundle_sha256"] == "a" * 64

    parts = token.split(".")
    tampered = f"{parts[0]}.{parts[1]}.{'A' * len(parts[2])}"
    with pytest.raises(HTTPException) as exc_tamper:
        verify_proposal_token(tampered)
    assert exc_tamper.value.status_code == 403

    expired_token = sign_proposal_token({**claims, "exp": now - 10})
    with pytest.raises(HTTPException) as exc_exp:
        verify_proposal_token(expired_token)
    assert exc_exp.value.status_code == 409


def test_editable_attribute_validation_enforces_project_schema_and_readonly() -> None:
    cfg = _sample_label_config()
    ok = _validate_editable_attributes_for_label(
        cfg, class_name="person", attributes={"occluded": "partial"}
    )
    assert ok == {"occluded": "partial"}

    for bad_class, bad_attrs in (
        ("unknown_class", {"occluded": "none"}),
        ("person", {"occluded": "invalid_opt"}),
        ("person", {"score_tag": "hacked"}),
        ("person", {"undeclared": "x"}),
        ("person", {"geometry": {"x": 0}}),
        ("person", {"is_locked": False}),
    ):
        with pytest.raises(HTTPException) as exc:
            _validate_editable_attributes_for_label(
                cfg, class_name=bad_class, attributes=bad_attrs
            )
        assert exc.value.status_code == 422


def test_bundle_validation_rejects_target_mismatch_version_spoof_locked_and_forged_mask() -> (
    None
):
    project = SimpleNamespace(label_config=_sample_label_config())
    image_task = SimpleNamespace(file_type="image")
    ann_id = uuid.uuid4()
    selected = SimpleNamespace(
        id=ann_id, class_name="person", version=4, is_locked=False
    )

    valid_patch = ProposalBundlePatchSelectedAttributesV1.model_validate(
        {
            "protocol": PLUGIN_UI_PROPOSAL_PROTOCOL,
            "kind": "patch_selected_attributes",
            "request_id": "req-1",
            "source_revision": "rev-1",
            "patch": {
                "annotation_id": str(ann_id),
                "expected_version": 4,
                "attributes": {"occluded": "none"},
            },
        }
    )
    _validate_proposal_bundle_against_task(
        valid_patch, project=project, task=image_task, selected_annotation=selected
    )

    wrong_target = ProposalBundlePatchSelectedAttributesV1.model_validate(
        {
            **valid_patch.model_dump(mode="json"),
            "patch": {
                "annotation_id": str(uuid.uuid4()),
                "expected_version": 4,
                "attributes": {"occluded": "none"},
            },
        }
    )
    with pytest.raises(HTTPException) as exc_target:
        _validate_proposal_bundle_against_task(
            wrong_target, project=project, task=image_task, selected_annotation=selected
        )
    assert exc_target.value.status_code == 502

    spoofed_ver = ProposalBundlePatchSelectedAttributesV1.model_validate(
        {
            **valid_patch.model_dump(mode="json"),
            "patch": {
                "annotation_id": str(ann_id),
                "expected_version": 5,
                "attributes": {"occluded": "none"},
            },
        }
    )
    with pytest.raises(HTTPException) as exc_ver:
        _validate_proposal_bundle_against_task(
            spoofed_ver, project=project, task=image_task, selected_annotation=selected
        )
    assert exc_ver.value.status_code == 502

    locked_ann = SimpleNamespace(
        id=ann_id, class_name="person", version=4, is_locked=True
    )
    with pytest.raises(HTTPException) as exc_lock:
        _validate_proposal_bundle_against_task(
            valid_patch,
            project=project,
            task=image_task,
            selected_annotation=locked_ann,
        )
    assert exc_lock.value.status_code == 409

    forged_mask = ProposalBundleProposeCandidatesV1.model_validate(
        {
            "protocol": PLUGIN_UI_PROPOSAL_PROTOCOL,
            "kind": "propose_candidates",
            "request_id": "req-1",
            "source_revision": "rev-1",
            "candidates": [
                {
                    "id": "m-1",
                    "label": "person",
                    "geometry": {
                        "type": "native_mask_ref",
                        "candidate_id": "fake-cand",
                        "acceptance_receipt": "self-signed-receipt-0000000000",
                    },
                }
            ],
        }
    )
    with pytest.raises(HTTPException) as exc_mask:
        _validate_proposal_bundle_against_task(
            forged_mask, project=project, task=image_task, selected_annotation=None
        )
    assert exc_mask.value.status_code == 422


def test_candidate_geometry_conversion_for_image_and_video() -> None:
    image_task = SimpleNamespace(file_type="image")
    video_task = SimpleNamespace(file_type="video")
    bbox = ProposalCandidateBboxV1(type="bbox", x=0.1, y=0.2, w=0.3, h=0.4)
    poly = ProposalCandidatePolygonV1(
        type="polygon", points=[[0.1, 0.1], [0.5, 0.1], [0.5, 0.6]]
    )

    assert _candidate_to_annotation_geometry(
        bbox, task=image_task, frame_index=None
    ) == (
        "bbox",
        "bbox",
        {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.4},
    )
    assert _candidate_to_annotation_geometry(bbox, task=video_task, frame_index=12) == (
        "video_bbox",
        "bbox",
        {
            "type": "video_bbox",
            "frame_index": 12,
            "x": 0.1,
            "y": 0.2,
            "w": 0.3,
            "h": 0.4,
        },
    )
    assert _candidate_to_annotation_geometry(poly, task=video_task, frame_index=7) == (
        "video_polygon",
        "region",
        {
            "type": "video_polygon",
            "frame_index": 7,
            "points": [[0.1, 0.1], [0.5, 0.1], [0.5, 0.6]],
            "holes": [],
        },
    )
    with pytest.raises(HTTPException) as exc_vid:
        _candidate_to_annotation_geometry(bbox, task=video_task, frame_index=None)
    assert exc_vid.value.status_code == 422


def test_500_candidates_bundle_stays_within_limits() -> None:
    cands = [
        {
            "id": f"c-{i}",
            "label": "person",
            "geometry": {
                "type": "bbox",
                "x": round((i % 25) * 0.035, 4),
                "y": round((i // 25) * 0.04, 4),
                "w": 0.02,
                "h": 0.02,
            },
        }
        for i in range(500)
    ]
    bundle = validate_plugin_proposal_bundle(
        {
            "protocol": PLUGIN_UI_PROPOSAL_PROTOCOL,
            "kind": "propose_candidates",
            "request_id": "req-500",
            "source_revision": "rev-500",
            "candidates": cands,
        },
        expected_request_id="req-500",
        expected_source_revision="rev-500",
    )
    assert isinstance(bundle, ProposalBundleProposeCandidatesV1)
    assert len(bundle.candidates) == 500
