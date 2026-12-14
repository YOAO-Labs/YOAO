# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = [
#     "matplotlib>=3.9,<4",
#     "nuscenes-devkit==1.2.0",
# ]
# ///
"""Check the materialized qualification export through the public NuScenes API."""

from pathlib import Path
import subprocess
import sys

import numpy as np
from nuscenes.nuscenes import NuScenes
from nuscenes.utils.data_classes import LidarPointCloud


def verify(root: Path) -> None:
    data = NuScenes(version="v1.0-aap", dataroot=str(root), verbose=False)
    assert {scene["name"] for scene in data.scene} == {"scene-0", "scene-1"}
    assert len(data.sample) == 6
    for scene in data.scene:
        scene_number = int(scene["name"].split("-")[1])
        token = scene["first_sample_token"]
        for index in range(3):
            sample = data.get("sample", token)
            path = data.get_sample_data_path(sample["data"]["LIDAR_TOP"])
            points = LidarPointCloud.from_file(path).points
            np.testing.assert_array_equal(
                points[:, 0], [scene_number, index, 0.5, 64.0]
            )
            assert points.shape == (4, 1)
            if index == 2:
                assert token == scene["last_sample_token"]
            token = sample["next"]
        assert token == ""
    print(
        "Official nuScenes devkit read two scenes, six linked samples and six LiDAR files."
    )


if __name__ == "__main__":
    subprocess.run(["uv", "pip", "check", "--python", sys.executable], check=True)
    verify(Path(sys.argv[1]))
