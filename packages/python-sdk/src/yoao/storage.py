"""Storage diagnostics and explicit administrator maintenance."""

from __future__ import annotations

from yoao._http import HttpTransport
from yoao.storage_models import (
    BucketsResponse,
    StorageHealth,
    VideoAssetFailuresResponse,
    VideoAssetRetryRequest,
    VideoAssetRetryResponse,
)


class Storage:
    def __init__(self, http: HttpTransport):
        self._http = http

    def health(self) -> StorageHealth:
        """Probe the annotation bucket; requires authentication."""
        response = self._http.request("GET", "/storage/health")
        return StorageHealth.model_validate(response.json())

    def buckets(self) -> BucketsResponse:
        """Summarize configured buckets; may perform expensive object listings."""
        response = self._http.request("GET", "/storage/buckets")
        return BucketsResponse.model_validate(response.json())

    def video_asset_failures(
        self,
        *,
        limit: int = 50,
        cursor: str | None = None,
        include_total: bool | None = None,
    ) -> VideoAssetFailuresResponse:
        """List failures in the authenticated administrator's permitted scope."""
        if type(limit) is not int or not 1 <= limit <= 200:
            raise ValueError("limit must be an integer between 1 and 200")
        if cursor is not None and (not isinstance(cursor, str) or not cursor):
            raise ValueError("cursor must be a non-empty string")
        params: dict[str, object] = {"limit": limit}
        if cursor is not None:
            params["cursor"] = cursor
        if include_total is not None:
            params["include_total"] = include_total
        response = self._http.request(
            "GET",
            "/storage/video-assets/failures",
            params=params,
        )
        return VideoAssetFailuresResponse.model_validate(response.json())

    def retry_video_asset(
        self, body: VideoAssetRetryRequest
    ) -> VideoAssetRetryResponse:
        """Queue metadata, chunk or frame generation once; does not await success."""
        response = self._http.request(
            "POST",
            "/storage/video-assets/retry",
            json=body.model_dump(mode="json", exclude_unset=True),
        )
        return VideoAssetRetryResponse.model_validate(response.json())
