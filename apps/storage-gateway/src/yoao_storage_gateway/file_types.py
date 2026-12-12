from typing import Literal

FileType = Literal["image", "video", "point_cloud", "other"]

_IMAGE_EXTENSIONS = frozenset(
    {"jpg", "jpeg", "png", "bmp", "webp", "tiff", "tif", "gif", "svg"}
)
_VIDEO_EXTENSIONS = frozenset({"mp4", "avi", "mov", "mkv", "wmv", "flv", "webm"})
_POINT_CLOUD_EXTENSIONS = frozenset({"pcd", "las", "laz", "ply"})


def _extension(file_name: str) -> str:
    _, dot, suffix = file_name.rpartition("/")[2].rpartition(".")
    return suffix.lower() if dot else ""


def file_type_from_name(file_name: str) -> FileType:
    ext = _extension(file_name)
    if ext in _IMAGE_EXTENSIONS:
        return "image"
    if ext in _VIDEO_EXTENSIONS:
        return "video"
    if ext == "bin" or ext in _POINT_CLOUD_EXTENSIONS:
        return "point_cloud"
    return "other"


def file_type_from_mime(content_type: str) -> Literal["image", "video", "other"]:
    if content_type.startswith("image/"):
        return "image"
    if content_type.startswith("video/"):
        return "video"
    return "other"


def has_point_cloud_extension(file_name: str) -> bool:
    return _extension(file_name) in _POINT_CLOUD_EXTENSIONS
