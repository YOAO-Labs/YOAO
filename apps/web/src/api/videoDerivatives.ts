import { useAuthStore } from "@/stores/authStore";
import type { VideoChunkOut } from "@/types";
import { executeAssetRead, type AssetAuthorizationPrincipal } from "./assetTransport";
import { ApiError } from "./client";

export interface VideoDerivativeIdentity {
  output_id?: string | null;
  sha256?: string | null;
  metadata_generation_id?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
let credentials: { token: string | null; owner: string; revision: number } | undefined;

export function videoDerivativeOwnerKey(): string | null {
  const auth = useAuthStore.getState();
  const owner = JSON.stringify([auth.user?.id ?? null, auth.sessionId]);
  if (!credentials || credentials.token !== auth.token || credentials.owner !== owner) {
    credentials = { token: auth.token, owner, revision: (credentials?.revision ?? 0) + 1 };
  }
  return auth.user?.id &&
    auth.sessionId &&
    auth.token === localStorage.getItem("token") &&
    auth.token
    ? JSON.stringify([owner, credentials.revision])
    : null;
}

export function useVideoDerivativeOwnerKey(): string | null {
  useAuthStore((state) => state.user?.id);
  useAuthStore((state) => state.sessionId);
  useAuthStore((state) => state.token);
  return videoDerivativeOwnerKey();
}

export function isVideoGeneration(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function videoDerivativeKey(value: VideoDerivativeIdentity): string | null {
  return isVideoGeneration(value.output_id) &&
    isVideoGeneration(value.metadata_generation_id) &&
    typeof value.sha256 === "string" &&
    SHA256.test(value.sha256)
    ? JSON.stringify([value.metadata_generation_id, value.output_id, value.sha256])
    : null;
}

export function assertVideoDerivativeOwner(ownerKey: string | null, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (!ownerKey || ownerKey !== videoDerivativeOwnerKey()) {
    throw new DOMException("视频登录会话已变更", "AbortError");
  }
}

export function assertVideoSamplesIdentity(
  chunk: VideoDerivativeIdentity,
  samples: VideoDerivativeIdentity,
): void {
  const key = videoDerivativeKey(chunk);
  if (!key || videoDerivativeKey(samples) !== key) {
    throw new Error("视频分块与索引版本不一致，请重新获取");
  }
}

export async function readVideoChunk(
  url: string,
  identity: VideoDerivativeIdentity & Pick<VideoChunkOut, "byte_size">,
  principal: AssetAuthorizationPrincipal,
  signal?: AbortSignal,
): Promise<Blob> {
  const { output_id: contentId, sha256, byte_size: sizeBytes, metadata_generation_id } = identity;
  if (!isVideoGeneration(metadata_generation_id) || !contentId || !sha256 || sizeBytes == null) {
    throw new Error("视频分块内容长度或身份无效");
  }
  const result = await executeAssetRead({
    kind: "full-original",
    url,
    principal,
    expected: { contentId, sha256, sizeBytes, verificationState: "verified" },
    signal,
  });
  return result.blob;
}

const VIDEO_METADATA_BUSY_CODES = new Set([
  "content_busy",
  "storage_original_busy",
  "storage_maintenance_busy",
]);

function videoMetadataRetryKind(error: unknown): "preparing" | "busy" | null {
  if (!(error instanceof ApiError)) return null;
  const detail = error.detailRaw;
  if (!detail || typeof detail !== "object" || !("code" in detail)) return null;
  if (error.status === 503 && detail.code === "video_metadata_preparing") return "preparing";
  if (
    error.status === 409 &&
    typeof detail.code === "string" &&
    VIDEO_METADATA_BUSY_CODES.has(detail.code)
  )
    return "busy";
  return null;
}

export function retryTransientVideoDerivative(failureCount: number, error: unknown): boolean {
  return videoMetadataRetryKind(error) === "busy" && failureCount < 3;
}

export function transientVideoDerivativeRetryDelay(attempt: number): number {
  return 200 * (Math.min(2, Math.max(0, attempt)) + 1);
}

export function retryPreparingVideoMetadata(failureCount: number, error: unknown): boolean {
  const kind = videoMetadataRetryKind(error);
  return kind === "preparing"
    ? failureCount < 10
    : retryTransientVideoDerivative(failureCount, error);
}

export function videoMetadataRetryDelay(attempt: number, error: unknown): number {
  if (videoMetadataRetryKind(error) === "busy") return transientVideoDerivativeRetryDelay(attempt);
  const seconds = error instanceof ApiError ? Number(error.headers?.["retry-after"]) : NaN;
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(10_000, Math.max(1_000, seconds * 1_000))
    : 2_000;
}
