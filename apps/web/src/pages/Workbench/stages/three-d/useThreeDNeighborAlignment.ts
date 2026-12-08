import { useEffect, useMemo, type Dispatch, type RefObject, type SetStateAction } from "react";
import { useFrameNeighbors } from "@/hooks/useFrameNeighbors";
import { useNeighborAnnotations } from "@/hooks/useNeighborAnnotations";
import { useNeighborPointClouds } from "@/hooks/useNeighborPointClouds";
import { useSceneTrajectory } from "@/hooks/useSceneTrajectory";
import type { useAnnotations } from "@/hooks/useTasks";
import { classColorForCanvas } from "@/pages/Workbench/stage/colors";
import type { PointCloudScene, ReferenceBox, SceneBox } from "./PointCloudScene";
import { IDENTITY_MATRIX } from "./ThreeDWorkbench.helpers";
import type { LidarAxisConvention } from "./geometry/axisConvention";
import { cullPointsInBoxes } from "./geometry/cullDynamicPoints";
import { alignPsrToFrame, frameRelMatrix } from "./geometry/egoAlign";
import {
  alignNeighborPointsPerObject,
  type AlignNeighborBox,
  type AlignPsr,
} from "./geometry/perObjectAlign";

type TaskAnnotation = NonNullable<ReturnType<typeof useAnnotations>["data"]>[number];

export interface UseThreeDNeighborAlignmentParams {
  sceneRef: RefObject<PointCloudScene | null>;
  taskId: string | null;
  annotations?: TaskAnnotation[];
  boxes: SceneBox[];
  overlayK: number;
  overlayScope: "all" | "selected";
  selectedTrackId: string | null;
  pointOverlayK: number;
  neighborPointCull: "keep" | "cull" | "align";
  axisConvention: LidarAxisConvention;
  pcdDecimate: number;
  setNeighborCulledCount: Dispatch<SetStateAction<number>>;
  setNeighborMovedCount: Dispatch<SetStateAction<number>>;
}

export function useThreeDNeighborAlignment({
  sceneRef,
  taskId,
  annotations,
  boxes,
  overlayK,
  overlayScope,
  selectedTrackId,
  pointOverlayK,
  neighborPointCull,
  axisConvention,
  pcdDecimate,
  setNeighborCulledCount,
  setNeighborMovedCount,
}: UseThreeDNeighborAlignmentParams) {
  const neighborsFetchK = Math.max(overlayK, pointOverlayK);
  const neighborsActive = neighborsFetchK > 0;
  const { data: neighborsData } = useFrameNeighbors(
    neighborsActive ? taskId : null,
    neighborsFetchK,
  );
  const neighborTaskIds = useMemo(() => {
    if (overlayK <= 0 || !neighborsData) return [];
    return [
      ...(neighborsData.prev ?? []).slice(0, overlayK),
      ...(neighborsData.next ?? []).slice(0, overlayK),
    ].map((n) => n.task_id);
  }, [overlayK, neighborsData]);
  const boxAnnotationOverlayEnabled =
    overlayK > 0 && (overlayScope === "all" || selectedTrackId != null);
  const overlayTrackId = overlayScope === "all" ? null : selectedTrackId;
  const { byTask: neighborAnnsByTask } = useNeighborAnnotations(
    overlayK > 0 ? taskId : null,
    overlayK,
    overlayTrackId,
    boxAnnotationOverlayEnabled,
  );
  const { poseByFrame } = useSceneTrajectory(
    neighborsActive ? (neighborsData?.scene_id ?? null) : null,
  );
  const neighborFrameByTask = useMemo<Map<string, number>>(() => {
    if (!neighborsData) return new Map();
    return new Map(
      [...(neighborsData.prev ?? []), ...(neighborsData.next ?? [])].map((n) => [
        n.task_id,
        n.frame_index,
      ]),
    );
  }, [neighborsData]);

  const referenceBoxes = useMemo<ReferenceBox[]>(() => {
    if (overlayK <= 0) return [];
    if (overlayScope === "selected" && selectedTrackId == null) return [];
    const curFrame = neighborsData?.frame_index ?? null;
    const out: ReferenceBox[] = [];
    for (const tid of neighborTaskIds) {
      for (const a of neighborAnnsByTask[tid] ?? []) {
        if (a.is_hidden) continue;
        const g = a.geometry as {
          type?: string;
          center?: number[];
          size?: number[];
          rotation?: number[];
        };
        if (g?.type !== "box_3d" || !g.center || !g.size || !g.rotation) continue;
        let center = g.center as [number, number, number];
        let rotation = g.rotation as [number, number, number];
        if (poseByFrame && curFrame != null) {
          const nbrFrame = neighborFrameByTask.get(tid);
          const aligned = alignPsrToFrame(
            { center, rotation },
            nbrFrame != null ? poseByFrame.get(nbrFrame) : undefined,
            poseByFrame.get(curFrame),
          );
          if (aligned) {
            center = aligned.center;
            rotation = aligned.rotation;
          }
        }
        const dim =
          overlayScope === "all" && selectedTrackId != null && a.track_id !== selectedTrackId;
        out.push({
          id: `${tid}:${a.id}`,
          center,
          size: g.size.map((v) => Math.abs(v)) as [number, number, number],
          rotation,
          color: classColorForCanvas(a.class_name),
          dim,
        });
      }
    }
    return out;
  }, [
    overlayK,
    overlayScope,
    selectedTrackId,
    neighborTaskIds,
    neighborAnnsByTask,
    neighborsData,
    poseByFrame,
    neighborFrameByTask,
  ]);

  useEffect(() => {
    sceneRef.current?.setReferenceBoxes(referenceBoxes);
  }, [referenceBoxes, sceneRef]);

  const pointOverlayActive = pointOverlayK > 0 && !!neighborsData?.scene_id && !!poseByFrame;
  const pointNeighbors = useMemo(() => {
    if (!pointOverlayActive || !neighborsData) return [];
    return [
      ...(neighborsData.prev ?? []).slice(0, pointOverlayK),
      ...(neighborsData.next ?? []).slice(0, pointOverlayK),
    ].map((n) => ({ taskId: n.task_id, frameIndex: n.frame_index }));
  }, [pointOverlayActive, neighborsData, pointOverlayK]);

  const alignActive = pointOverlayActive && neighborPointCull === "align";
  const { byTask: alignAnnsByTask } = useNeighborAnnotations(
    alignActive ? taskId : null,
    pointOverlayK,
    null,
    alignActive,
  );
  const currentBoxesByTrack = useMemo<Map<string, AlignPsr>>(() => {
    const m = new Map<string, AlignPsr>();
    if (!alignActive) return m;
    for (const a of annotations ?? []) {
      if (a.is_hidden || a.track_id == null) continue;
      const g = a.geometry as {
        type?: string;
        center?: number[];
        size?: number[];
        rotation?: number[];
      };
      if (g?.type !== "box_3d" || !g.center || !g.size || !g.rotation) continue;
      m.set(a.track_id, {
        center: g.center as [number, number, number],
        size: g.size.map((v) => Math.abs(v)) as [number, number, number],
        rotation: g.rotation as [number, number, number],
      });
    }
    return m;
  }, [alignActive, annotations]);

  const neighborBoxesByTask = useMemo<Map<string, AlignNeighborBox[]>>(() => {
    const m = new Map<string, AlignNeighborBox[]>();
    if (!alignActive) return m;
    for (const [tid, anns] of Object.entries(alignAnnsByTask)) {
      const list: AlignNeighborBox[] = [];
      for (const a of anns) {
        if (a.is_hidden || a.track_id == null) continue;
        const g = a.geometry as {
          type?: string;
          center?: number[];
          size?: number[];
          rotation?: number[];
        };
        if (g?.type !== "box_3d" || !g.center || !g.size || !g.rotation) continue;
        list.push({
          trackId: a.track_id,
          center: g.center as [number, number, number],
          size: g.size.map((v) => Math.abs(v)) as [number, number, number],
          rotation: g.rotation as [number, number, number],
        });
      }
      m.set(tid, list);
    }
    return m;
  }, [alignActive, alignAnnsByTask]);

  const neighborPointTarget = Math.min(80_000, Math.round(pcdDecimate / 8));
  const { items: neighborPcds } = useNeighborPointClouds(
    pointNeighbors,
    axisConvention,
    neighborPointTarget,
    pointOverlayActive,
  );

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    const curFrame = neighborsData?.frame_index ?? null;
    if (!pointOverlayActive || !poseByFrame || curFrame == null) {
      scene.setNeighborPoints([]);
      setNeighborCulledCount(0);
      setNeighborMovedCount(0);
      return;
    }
    const toPose = poseByFrame.get(curFrame);
    type NeighborFrame = {
      positions: Float32Array;
      matrix: NonNullable<ReturnType<typeof frameRelMatrix>>;
      dir: "past" | "future";
      distance: number;
    };
    const cullOn = neighborPointCull === "cull" && boxes.length > 0;
    const alignOn = neighborPointCull === "align" && currentBoxesByTrack.size > 0;
    let culledTotal = 0;
    let movedTotal = 0;
    const frames = neighborPcds
      .map((pcd): NeighborFrame | null => {
        const matrix = frameRelMatrix(poseByFrame.get(pcd.frameIndex), toPose);
        if (!matrix) return null;
        let positions = pcd.positions;
        let renderMatrix = matrix;
        if (alignOn) {
          const res = alignNeighborPointsPerObject(
            positions,
            matrix,
            neighborBoxesByTask.get(pcd.taskId) ?? [],
            currentBoxesByTrack,
          );
          positions = res.aligned;
          movedTotal += res.movedCount;
          renderMatrix = IDENTITY_MATRIX;
        } else if (cullOn) {
          const res = cullPointsInBoxes(positions, matrix, boxes);
          positions = res.kept;
          culledTotal += res.culledCount;
        }
        return {
          positions,
          matrix: renderMatrix,
          dir: pcd.frameIndex >= curFrame ? "future" : "past",
          distance: Math.abs(pcd.frameIndex - curFrame),
        };
      })
      .filter((f): f is NeighborFrame => f != null);
    scene.setNeighborPoints(frames);
    setNeighborCulledCount(cullOn ? culledTotal : 0);
    setNeighborMovedCount(alignOn ? movedTotal : 0);
  }, [
    pointOverlayActive,
    neighborPcds,
    poseByFrame,
    neighborsData,
    neighborPointCull,
    boxes,
    currentBoxesByTrack,
    neighborBoxesByTask,
    sceneRef,
    setNeighborCulledCount,
    setNeighborMovedCount,
  ]);

  return { neighborsData, poseByFrame };
}
