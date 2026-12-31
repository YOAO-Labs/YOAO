import { isVerifiedDesktopAssetUrl } from "./assetTransport";
import type {
  OriginalIdentity,
  PointCloudCameraOut,
  TaskPointCloudManifestResponse,
} from "@yoao/api-types";
import {
  captureOriginalOwner,
  describeOriginal,
  isOriginalOwnerCurrent,
  originalOwnerKey,
  validateOriginalIdentity,
  type OriginalOwner,
  type OriginalResource,
} from "./originals";

export type HydratedPointCloudManifest = TaskPointCloudManifestResponse & {
  original_error: string | null;
  cameras: (PointCloudCameraOut & { original_error: string | null })[];
};

export function pointCloudManifestQueryKey(taskId: string | null) {
  return ["task-point-cloud-manifest", originalOwnerKey(), taskId] as const;
}

function check(owner: OriginalOwner | null, signal?: AbortSignal) {
  if (signal?.aborted || !owner || !isOriginalOwnerCurrent(owner))
    throw new DOMException("Original owner changed", "AbortError");
}

export async function hydratePointCloudOriginals(
  manifest: TaskPointCloudManifestResponse,
  taskId: string,
  owner: OriginalOwner | null = captureOriginalOwner(),
  signal?: AbortSignal,
): Promise<HydratedPointCloudManifest> {
  check(owner, signal);
  if (manifest.task_id !== taskId) throw new Error("point_cloud_manifest_identity_mismatch");
  const resource = async (
    path: unknown,
    expected: string,
    typed: OriginalResource,
    embedded?: OriginalIdentity | null,
  ) => {
    if (path !== expected) return null;
    if (embedded && typeof validateOriginalIdentity === "function") {
      try {
        const verified = validateOriginalIdentity(typed, embedded);
        check(owner, signal);
        return verified.download_path;
      } catch {
        void 0;
      }
    }
    try {
      const identity = await describeOriginal(typed, { owner: owner!, signal });
      check(owner, signal);
      return identity.download_path;
    } catch (error) {
      check(owner, signal);
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      return null;
    }
  };
  const wire = manifest as TaskPointCloudManifestResponse & {
    original_identity_path?: string | null;
    original_identity?: OriginalIdentity | null;
  };
  const [pointCloudUrl, cameras] = await Promise.all([
    resource(
      wire.original_identity_path,
      `/api/v1/files/tasks/${taskId}/original-identity`,
      {
        kind: "task",
        taskId,
      },
      wire.original_identity,
    ),
    Promise.all(
      manifest.cameras.map(async (camera) => {
        const typed = camera as typeof camera & {
          link_id?: string | null;
          original_identity_path?: string | null;
          original_identity?: OriginalIdentity | null;
        };
        const imageUrl = typed.link_id
          ? await resource(
              typed.original_identity_path,
              `/api/v1/files/tasks/${taskId}/links/${typed.link_id}/original-identity`,
              { kind: "camera", taskId, linkId: typed.link_id },
              typed.original_identity,
            )
          : null;
        return {
          ...camera,
          image_url: imageUrl,
          original_error: imageUrl ? null : "original_identity_unavailable",
        };
      }),
    ),
  ]);
  check(owner, signal);
  const lod = manifest.point_cloud_lod_url;
  const webLodPath = `/api/v1/tasks/${taskId}/point-cloud/lod`;
  const desktopLodPath = `/tasks/${taskId}/point-cloud/lod`;
  let acceptedLodUrl: string | null = null;
  if (pointCloudUrl && typeof lod === "string") {
    if (lod.split("?", 1)[0] === webLodPath) {
      acceptedLodUrl = lod;
    } else if (/^yoao-asset:/i.test(lod) && isVerifiedDesktopAssetUrl(lod)) {
      try {
        const parsed = new URL(lod);
        if (
          parsed.pathname === desktopLodPath &&
          Boolean(parsed.searchParams.get("source_content_id")) &&
          Boolean(parsed.searchParams.get("source_sha256")) &&
          Boolean(parsed.searchParams.get("permit"))
        ) {
          acceptedLodUrl = lod;
        }
      } catch {
        acceptedLodUrl = null;
      }
    }
  }
  return {
    ...manifest,
    point_cloud_url: pointCloudUrl,
    point_cloud_lod_url: acceptedLodUrl,
    cameras,
    expires_in: 0,
    original_error: pointCloudUrl ? null : "original_identity_unavailable",
  };
}
