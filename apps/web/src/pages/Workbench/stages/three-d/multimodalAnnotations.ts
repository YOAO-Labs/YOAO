import type { ToolBindings } from "@/api/projects";
import { CAMERA_2D_VECTOR_TOOL_UNIT_IDS } from "@/constants/toolUnits";
import type { AnnotationResponse, PointCloudCameraOut, SensorVisibility } from "@/types";

export interface PartitionedMultimodalAnnotations {
  primaryAnnotations: AnnotationResponse[];
  cameraAnnotations: AnnotationResponse[];
  cameraAnnotationsByRole: Record<string, AnnotationResponse[]>;
}

export function partitionMultimodalAnnotations(
  annotations: readonly AnnotationResponse[],
): PartitionedMultimodalAnnotations {
  const primaryAnnotations: AnnotationResponse[] = [];
  const cameraAnnotations: AnnotationResponse[] = [];
  const cameraAnnotationsByRole: Record<string, AnnotationResponse[]> = {};

  for (const annotation of annotations) {
    const role = annotation.sensor_role;
    if (role == null || role === "") {
      primaryAnnotations.push(annotation);
    } else {
      cameraAnnotations.push(annotation);
      const bucket = cameraAnnotationsByRole[role];
      if (bucket) {
        bucket.push(annotation);
      } else {
        cameraAnnotationsByRole[role] = [annotation];
      }
    }
  }

  return { primaryAnnotations, cameraAnnotations, cameraAnnotationsByRole };
}

const ORIENTATION_RANK: Record<string, number> = {
  top: 0,
  "top-left": 1,
  "top-right": 2,
  left: 3,
  right: 4,
  "bottom-left": 5,
  bottom: 6,
  "bottom-right": 7,
  overflow: 8,
};

function cameraRoleRank(camera: PointCloudCameraOut): number {
  const role = (camera.role ?? "").toLowerCase();
  if (role === "camera_front" || role === "cam_front" || role.endsWith("_front")) return 0;
  if (role.includes("front_left")) return 1;
  if (role.includes("front_right")) return 2;
  if (role.includes("front")) return 3;
  if (role.includes("left") && !role.includes("back") && !role.includes("rear")) return 4;
  if (role.includes("right") && !role.includes("back") && !role.includes("rear")) return 5;
  if (role.includes("back_left") || role.includes("rear_left")) return 6;
  if (role.includes("back_right") || role.includes("rear_right")) return 7;
  if (role.includes("back") || role.includes("rear")) return 8;
  return 9;
}

export function cameraOrientationKey(camera: PointCloudCameraOut): number {
  const role = (camera.role ?? "").toLowerCase();
  if (role.includes("front_left")) return ORIENTATION_RANK["top-left"];
  if (role.includes("front_right")) return ORIENTATION_RANK["top-right"];
  if (role.includes("front")) return ORIENTATION_RANK.top;
  if (role.includes("back_left") || role.includes("rear_left"))
    return ORIENTATION_RANK["bottom-left"];
  if (role.includes("back_right") || role.includes("rear_right")) {
    return ORIENTATION_RANK["bottom-right"];
  }
  if (role.includes("back") || role.includes("rear")) return ORIENTATION_RANK.bottom;
  if (role.includes("left")) return ORIENTATION_RANK.left;
  if (role.includes("right")) return ORIENTATION_RANK.right;
  return ORIENTATION_RANK.overflow;
}

export function orderCamerasByOrientation(
  cameras: readonly PointCloudCameraOut[],
): PointCloudCameraOut[] {
  return [...cameras].sort((a, b) => {
    const orientDiff = cameraOrientationKey(a) - cameraOrientationKey(b);
    if (orientDiff !== 0) return orientDiff;
    const roleDiff = cameraRoleRank(a) - cameraRoleRank(b);
    if (roleDiff !== 0) return roleDiff;
    const aKey = a.role || a.name || "";
    const bKey = b.role || b.name || "";
    return aKey.localeCompare(bKey);
  });
}

export function cycleCameraRole(
  orderedCameras: readonly PointCloudCameraOut[],
  currentRole: string | null,
  dir: 1 | -1,
): string | null {
  if (orderedCameras.length === 0) return null;
  if (!currentRole) {
    return dir === 1 ? orderedCameras[0].role : orderedCameras[orderedCameras.length - 1].role;
  }
  const idx = orderedCameras.findIndex((cam) => cam.role === currentRole);
  if (idx < 0) return orderedCameras[0].role;
  const nextIdx = (idx + dir + orderedCameras.length) % orderedCameras.length;
  return orderedCameras[nextIdx].role;
}

export function hasEnabledCamera2DToolUnits(
  toolBindings: ToolBindings | null | undefined,
): boolean {
  if (!toolBindings) return false;
  return CAMERA_2D_VECTOR_TOOL_UNIT_IDS.some((unitId) => Boolean(toolBindings[unitId]?.enabled));
}

export const CAMERA_2D_GEOMETRY_LABELS: Readonly<Record<string, string>> = {
  bbox: "矩形框",
  rotated_bbox: "旋转框",
  polygon: "多边形",
  multi_polygon: "多面",
  polyline: "折线",
  keypoint: "关键点",
};

export function camera2DGeometryLabel(geometryType: string): string {
  return CAMERA_2D_GEOMETRY_LABELS[geometryType] ?? geometryType;
}

export const SENSOR_VISIBILITY_OPTIONS: ReadonlyArray<{
  value: SensorVisibility;
  label: string;
}> = [
  { value: "visible", label: "可见" },
  { value: "occluded", label: "遮挡" },
  { value: "truncated", label: "截断" },
  { value: "unknown", label: "未知" },
];

export type Camera2DOwnershipKind = "linked-3d" | "standalone-track" | "standalone-frame";

export function resolveCamera2DOwnershipKind(
  annotation: Pick<AnnotationResponse, "scene_track_id" | "track_id" | "sensor_role">,
  primarySceneTrackIds: ReadonlySet<string>,
  primaryTrackIds?: ReadonlySet<string>,
  ownerSensorRoleByTrackId?: ReadonlyMap<string, string | null>,
): Camera2DOwnershipKind {
  if (annotation.scene_track_id && primarySceneTrackIds.has(annotation.scene_track_id)) {
    return "linked-3d";
  }
  if (annotation.track_id) {
    if (primaryTrackIds?.has(annotation.track_id)) {
      return "linked-3d";
    }
    if (ownerSensorRoleByTrackId?.has(annotation.track_id)) {
      return ownerSensorRoleByTrackId.get(annotation.track_id) == null
        ? "linked-3d"
        : "standalone-track";
    }
  }
  if (annotation.scene_track_id || annotation.track_id) {
    return "standalone-track";
  }
  return "standalone-frame";
}
