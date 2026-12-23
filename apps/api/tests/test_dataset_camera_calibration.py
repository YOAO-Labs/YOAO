"""Camera calibration parsing including KITTI P2 projection translation."""

from __future__ import annotations


def test_kitti_calibration_txt_preserves_p2_projection_translation():
    from app.modules.assets_catalog.spatial_workflow import _parse_kitti_calibration_txt

    txt = (
        "P2: 100 0 50 20 0 100 40 0 0 0 1 0\n"
        "R0_rect: 1 0 0 0 1 0 0 0 1\n"
        "Tr_velo_to_cam: 1 0 0 0 0 1 0 0 0 0 1 0\n"
    )
    parsed = _parse_kitti_calibration_txt(txt)
    assert parsed is not None
    K = parsed["intrinsic"]
    E = parsed["extrinsic"]
    x, y, z = 0.0, 0.0, 10.0
    xc = E[0] * x + E[1] * y + E[2] * z + E[3]
    yc = E[4] * x + E[5] * y + E[6] * z + E[7]
    zc = E[8] * x + E[9] * y + E[10] * z + E[11]
    u = (K[0] * xc + K[2] * zc) / zc
    v = (K[4] * yc + K[5] * zc) / zc
    assert abs(u - 52.0) < 1e-6
    assert abs(v - 40.0) < 1e-6
