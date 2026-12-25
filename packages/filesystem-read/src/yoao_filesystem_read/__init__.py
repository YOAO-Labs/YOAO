"""Cross-platform controlled read-only roots and verified temporary content."""

from .roots import (
    MAX_ENTRIES,
    NATIVE_SAFE_ROOT_AVAILABLE,
    FilesystemStorageError,
    RootSpec,
    browse_directory,
    canonicalize_macos_sip_root,
    capture_anchor,
    content_file,
    file_observation,
    host_identity,
    location_directory,
    probe_directory,
    relative_path,
    scan_directory,
    validate_absolute_root,
)
from .stage import VerifiedStage, stage_content

__all__ = [
    "MAX_ENTRIES",
    "NATIVE_SAFE_ROOT_AVAILABLE",
    "FilesystemStorageError",
    "RootSpec",
    "VerifiedStage",
    "browse_directory",
    "canonicalize_macos_sip_root",
    "capture_anchor",
    "content_file",
    "file_observation",
    "host_identity",
    "location_directory",
    "probe_directory",
    "relative_path",
    "scan_directory",
    "stage_content",
    "validate_absolute_root",
]
