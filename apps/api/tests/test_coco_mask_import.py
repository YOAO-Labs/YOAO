import numpy as np
from pycocotools import mask as coco_mask
import pytest

from app.services.mask_formats.image_codecs import (
    normalize_coco_segmentation_rle,
    rasterize_coco_polygons,
)
from app.utils.raster_mask_rle import MAX_MASK_DIMENSION, MAX_MASK_RUNS


@pytest.mark.parametrize(
    ("rows", "counts"),
    [
        ([[0, 0, 0]], [3]),
        ([[1], [1]], [0, 2]),
        ([[0], [1], [0]], [1, 1, 1]),
        ([[1, 0, 1], [1, 1, 0]], [0, 2, 1, 2, 1]),
    ],
)
def test_compressed_coco_mask_column_order(rows, counts):
    mask = np.asfortranarray(rows, dtype=np.uint8)
    height, width = mask.shape
    compressed = coco_mask.encode(mask)["counts"]
    for wire_counts in (compressed, compressed.decode("ascii")):
        result = normalize_coco_segmentation_rle(
            {"size": [height, width], "counts": wire_counts},
            expected_width=width,
            expected_height=height,
        )
        assert result == {
            "encoding": "coco_rle",
            "size": [height, width],
            "counts": counts,
        }


def test_coco_polygon_union_counts():
    shapes = [[0, 0, 1, 0, 1, 1, 0, 1], [2, 1, 3, 1, 3, 2, 2, 2]]
    assert rasterize_coco_polygons(shapes, width=3, height=2) == {
        "encoding": "coco_rle",
        "size": [2, 3],
        "counts": [0, 1, 4, 1],
    }


def test_uncompressed_coco_mask_preserves_zero_length_runs():
    segmentation = {"size": [2, 3], "counts": [0, 2, 0, 0, 4, 0]}
    assert normalize_coco_segmentation_rle(
        segmentation, expected_width=3, expected_height=2
    ) == {"encoding": "coco_rle", **segmentation}


def test_compressed_coco_run_budget_includes_initial_background_run():
    width = height = 1000
    assert width * height == MAX_MASK_RUNS
    mask = np.zeros((height, width), dtype=np.uint8, order="F")
    mask[1::2] = 1
    result = normalize_coco_segmentation_rle(
        coco_mask.encode(mask), expected_width=width, expected_height=height
    )
    assert len(result["counts"]) == MAX_MASK_RUNS
    assert set(result["counts"]) == {1}
    mask ^= 1
    with pytest.raises(ValueError, match="mask runs must be <="):
        normalize_coco_segmentation_rle(
            coco_mask.encode(mask), expected_width=width, expected_height=height
        )


def test_compressed_coco_mask_enforces_dimension_limit():
    width = MAX_MASK_DIMENSION + 1
    segmentation = coco_mask.encode(np.zeros((1, width), dtype=np.uint8))
    with pytest.raises(ValueError, match="mask dimensions must be <="):
        normalize_coco_segmentation_rle(
            segmentation, expected_width=width, expected_height=1
        )
