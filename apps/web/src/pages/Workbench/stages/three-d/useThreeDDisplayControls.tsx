import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

import type { WorkbenchCommonPreferences, WorkbenchPointcloudPreferences } from "@/api/auth";
import type { SensorCalibration } from "@/types";
import type { CameraDisplayState } from "../../layout/workbenchLayoutExecutor";
import type { CameraPresentation } from "../../layout/workbenchLayoutSnapshot";
import type { ViewportDisplayControlId } from "../../shell/viewportDisplayRegistry";
import {
  LabelOverlayDisplayControl,
  NeighborOverlayDisplayControl,
  ObjectColorModeDisplayControl,
  PointColorDisplayControl,
  PointSizeDisplayControl,
  ThreeDAoiBoxDisplayControl,
  ThreeDCameraPanelsDisplayControl,
  ThreeDCuboidHelpersDisplayControl,
  ThreeDFollowObjectDisplayControl,
  ThreeDGridAxisDisplayControl,
  ThreeDZSliceGroundDisplayControl,
} from "../../shell/workbenchDisplayControls";
import type { WorkbenchConfigPatch } from "../../state/useWorkbenchConfig";
import type { AoiBoxState } from "./geometry/aoiBox";
import type { PointCloudColorMode } from "./geometry/pointcloudFrame";
import { cameraPoseFromCalibration } from "./geometry/projection";
import { clampVicinityMargin, FRAME_MARGIN } from "./geometry/triview";
import type {
  PointCloudElevationFilter,
  PointCloudScene,
  PointCloudStats,
  SceneBox,
} from "./PointCloudScene";
import type { PointCloudRendererStatus } from "./rendering/pointCloudRenderer";
import { DEFAULT_POINT_BUDGET_CONFIG, type PointBudgetConfig } from "./rendering/autoPointBudget";

export interface UseThreeDDisplayControlsParams {
  sceneRef: MutableRefObject<PointCloudScene | null>;
  rendererStatus: PointCloudRendererStatus | null;
  stats: PointCloudStats | null;
  selectedBox: SceneBox | null;
  baseColorMode: Exclude<PointCloudColorMode, "camera_rgb">;
  setBaseColorMode: (mode: Exclude<PointCloudColorMode, "camera_rgb">) => void;
  colorizeOn: boolean;
  cameraCount: number;
  cameraPresentation: CameraPresentation;
  cameraDisplayState?: CameraDisplayState;
  layoutDisabled?: boolean;
  onSetCameraPresentation?: (mode: CameraPresentation) => void;
  onHideCameras?: () => void;
  workbenchCommon: WorkbenchCommonPreferences;
  workbenchPointcloud: WorkbenchPointcloudPreferences;
  onWorkbenchConfigChange: (patch: WorkbenchConfigPatch) => void;
  setPointCloudViewMode: Dispatch<SetStateAction<"orbit" | "bev">>;
  aoiBox: AoiBoxState | null;
  onToggleAoi: () => void;
  onChangeAoi: (patch: Partial<AoiBoxState>) => void;
  onCenterAoiOnSelection: () => void;
  onResetAoi: () => void;
  lockCameraOnObject: boolean;
  followObject: boolean;
  onToggleLockCamera: () => void;
  onToggleFollowObject: () => void;
}

export function useThreeDDisplayControls({
  sceneRef,
  rendererStatus,
  stats,
  selectedBox,
  baseColorMode,
  setBaseColorMode,
  colorizeOn,
  cameraCount,
  cameraPresentation,
  cameraDisplayState,
  layoutDisabled,
  onSetCameraPresentation,
  onHideCameras,
  workbenchCommon,
  workbenchPointcloud,
  onWorkbenchConfigChange,
  setPointCloudViewMode,
  aoiBox,
  onToggleAoi,
  onChangeAoi,
  onCenterAoiOnSelection,
  onResetAoi,
  lockCameraOnObject,
  followObject,
  onToggleLockCamera,
  onToggleFollowObject,
}: UseThreeDDisplayControlsParams) {
  const [showHeadingIndicator, setShowHeadingIndicator] = useState(true);
  const [showEdgeDimensions, setShowEdgeDimensions] = useState(true);
  const [vicinityMargin, setVicinityMargin] = useState(FRAME_MARGIN);
  const [applyVicinityInMainView, setApplyVicinityInMainView] = useState(false);
  const [elevationFilter, setElevationFilter] = useState<PointCloudElevationFilter>({
    hideGround: false,
    groundOffset: 0.18,
    zSliceEnabled: false,
    zMin: -5,
    zMax: 10,
  });
  const [cameraPointDensity, setCameraPointDensity] = useState<0 | 25 | 50 | 100>(0);
  const [cameraEnhanceContrast, setCameraEnhanceContrast] = useState(false);
  const [pointBudget, setPointBudget] = useState<PointBudgetConfig>(DEFAULT_POINT_BUDGET_CONFIG);

  useEffect(() => {
    sceneRef.current?.setPointBudgetConfig(pointBudget);
  }, [pointBudget, rendererStatus, sceneRef, stats]);

  const handleChangePointBudget = useCallback((patch: Partial<PointBudgetConfig>) => {
    setPointBudget((prev) => ({ ...prev, ...patch }));
  }, []);

  useEffect(() => {
    sceneRef.current?.setShowHeadingIndicator(showHeadingIndicator);
  }, [rendererStatus, sceneRef, showHeadingIndicator]);

  useEffect(() => {
    sceneRef.current?.setShowEdgeDimensions(showEdgeDimensions);
  }, [rendererStatus, sceneRef, showEdgeDimensions]);

  useEffect(() => {
    sceneRef.current?.setTriViewVicinityMargin(vicinityMargin);
  }, [rendererStatus, sceneRef, vicinityMargin]);

  useEffect(() => {
    const clipTarget =
      applyVicinityInMainView && selectedBox
        ? {
            center: selectedBox.center,
            size: selectedBox.size,
            rotation: selectedBox.rotation,
          }
        : null;
    sceneRef.current?.setMainVicinityClip(clipTarget, vicinityMargin);
  }, [applyVicinityInMainView, rendererStatus, sceneRef, selectedBox, vicinityMargin]);

  useEffect(() => {
    sceneRef.current?.setBaseColorMode(baseColorMode);
  }, [baseColorMode, rendererStatus, sceneRef, stats]);

  useEffect(() => {
    sceneRef.current?.setElevationFilter(elevationFilter);
  }, [elevationFilter, rendererStatus, sceneRef, stats]);

  const handleSelectPointColorMode = useCallback(
    (mode: PointCloudColorMode) => {
      if (mode === "camera_rgb") {
        onWorkbenchConfigChange({ pointcloud: { colorizeWithCamera: true } });
        return;
      }
      setBaseColorMode(mode);
      if (colorizeOn) {
        onWorkbenchConfigChange({ pointcloud: { colorizeWithCamera: false } });
      }
    },
    [colorizeOn, onWorkbenchConfigChange, setBaseColorMode],
  );

  const elevationBounds = useMemo(
    () => ({
      min: stats?.zMin ?? -5,
      max: stats?.zMax ?? 10,
    }),
    [stats?.zMax, stats?.zMin],
  );

  const handleElevationFilterChange = useCallback(
    (patch: Partial<PointCloudElevationFilter>) => {
      setElevationFilter((prev) => {
        const activatingSlice = patch.zSliceEnabled === true && !prev.zSliceEnabled;
        if (activatingSlice && stats?.zMin != null && stats?.zMax != null) {
          return {
            ...prev,
            ...patch,
            zMin: Number(stats.zMin.toFixed(1)),
            zMax: Number(stats.zMax.toFixed(1)),
          };
        }
        return { ...prev, ...patch };
      });
    },
    [stats?.zMax, stats?.zMin],
  );

  const handleResetElevationFilter = useCallback(() => {
    setElevationFilter({
      hideGround: false,
      groundOffset: 0.18,
      zSliceEnabled: false,
      zMin: stats?.zMin != null ? Number(stats.zMin.toFixed(1)) : -5,
      zMax: stats?.zMax != null ? Number(stats.zMax.toFixed(1)) : 10,
    });
  }, [stats?.zMax, stats?.zMin]);

  const handleCycleCameraPointDensity = useCallback(() => {
    setCameraPointDensity((prev) => (prev === 0 ? 25 : prev === 25 ? 50 : prev === 50 ? 100 : 0));
  }, []);

  const handleToggleCameraEnhanceContrast = useCallback(() => {
    setCameraEnhanceContrast((prev) => !prev);
  }, []);

  const handleMoveToCameraPose = useCallback(
    (calibration: SensorCalibration) => {
      const pose = cameraPoseFromCalibration(calibration);
      if (!pose) return;
      const applied = sceneRef.current?.applyViewState({ ...pose, mode: "orbit" });
      if (applied) setPointCloudViewMode("orbit");
    },
    [sceneRef, setPointCloudViewMode],
  );

  const effectivePointColorMode: PointCloudColorMode =
    colorizeOn && cameraCount > 0 ? "camera_rgb" : baseColorMode;

  const renderDisplayControl = useCallback(
    (
      controlId: ViewportDisplayControlId,
      { inPopover, controlId: domId }: { inPopover: boolean; controlId?: string },
    ) => {
      switch (controlId) {
        case "objectColorMode":
          return <ObjectColorModeDisplayControl inPopover={inPopover} />;
        case "pointSize":
          return (
            <PointSizeDisplayControl
              value={workbenchPointcloud.pointSize}
              onChange={(nextSize) =>
                onWorkbenchConfigChange({ pointcloud: { pointSize: nextSize } })
              }
              pointBudget={pointBudget}
              onChangePointBudget={handleChangePointBudget}
              inPopover={inPopover}
              controlId={domId}
            />
          );
        case "pointColor":
          return (
            <PointColorDisplayControl
              pointcloud={workbenchPointcloud}
              hasCameras={cameraCount > 0}
              hasIntensity={Boolean(stats?.hasIntensity)}
              hasNativeRgb={Boolean(stats?.hasNativeRgb)}
              colorMode={effectivePointColorMode}
              onSelectColorMode={handleSelectPointColorMode}
              onConfigChange={onWorkbenchConfigChange}
              inPopover={inPopover}
            />
          );
        case "zSliceGround":
          return (
            <ThreeDZSliceGroundDisplayControl
              filter={elevationFilter}
              bounds={elevationBounds}
              onChange={handleElevationFilterChange}
              onReset={handleResetElevationFilter}
              inPopover={inPopover}
            />
          );
        case "aoiBox":
          return (
            <ThreeDAoiBoxDisplayControl
              aoi={aoiBox}
              hasSelection={Boolean(selectedBox)}
              onToggleAoi={onToggleAoi}
              onChangeAoi={onChangeAoi}
              onCenterOnSelection={onCenterAoiOnSelection}
              onResetAoi={onResetAoi}
              inPopover={inPopover}
            />
          );
        case "labelOverlay":
          return (
            <LabelOverlayDisplayControl
              common={workbenchCommon}
              onConfigChange={onWorkbenchConfigChange}
              inPopover={inPopover}
            />
          );
        case "cuboidHelpers":
          return (
            <ThreeDCuboidHelpersDisplayControl
              showHeadingIndicator={showHeadingIndicator}
              showEdgeDimensions={showEdgeDimensions}
              vicinityMargin={vicinityMargin}
              applyVicinityInMainView={applyVicinityInMainView}
              onToggleHeading={() => setShowHeadingIndicator((prev) => !prev)}
              onToggleEdgeDimensions={() => setShowEdgeDimensions((prev) => !prev)}
              onVicinityMarginChange={(margin) => setVicinityMargin(clampVicinityMargin(margin))}
              onToggleApplyVicinityInMainView={() => setApplyVicinityInMainView((prev) => !prev)}
              inPopover={inPopover}
            />
          );
        case "neighborOverlay":
          return (
            <NeighborOverlayDisplayControl
              common={workbenchCommon}
              pointcloud={workbenchPointcloud}
              onConfigChange={onWorkbenchConfigChange}
              inPopover={inPopover}
            />
          );
        case "threeDGridAxis":
          return (
            <ThreeDGridAxisDisplayControl
              pointcloud={workbenchPointcloud}
              onConfigChange={onWorkbenchConfigChange}
              inPopover={inPopover}
            />
          );
        case "followObject":
          return (
            <ThreeDFollowObjectDisplayControl
              lockCameraOnObject={lockCameraOnObject}
              followObject={followObject}
              hasSelection={Boolean(selectedBox)}
              onToggleLockCamera={onToggleLockCamera}
              onToggleFollowObject={onToggleFollowObject}
              inPopover={inPopover}
            />
          );
        case "cameraPanels":
          return (
            <ThreeDCameraPanelsDisplayControl
              cameraCount={cameraCount}
              cameraPresentation={cameraPresentation}
              cameraDisplayState={cameraDisplayState}
              showDepthHint={workbenchPointcloud.showDepthHint}
              layoutDisabled={layoutDisabled}
              onSetCameraPresentation={onSetCameraPresentation}
              onHideCameras={onHideCameras}
              onToggleDepthHint={() =>
                onWorkbenchConfigChange({
                  pointcloud: { showDepthHint: !workbenchPointcloud.showDepthHint },
                })
              }
              inPopover={inPopover}
            />
          );
        default:
          return null;
      }
    },
    [
      aoiBox,
      applyVicinityInMainView,
      cameraCount,
      cameraDisplayState,
      cameraPresentation,
      effectivePointColorMode,
      elevationBounds,
      elevationFilter,
      followObject,
      handleChangePointBudget,
      handleElevationFilterChange,
      handleResetElevationFilter,
      handleSelectPointColorMode,
      layoutDisabled,
      lockCameraOnObject,
      onCenterAoiOnSelection,
      onChangeAoi,
      onHideCameras,
      onResetAoi,
      onSetCameraPresentation,
      onToggleAoi,
      onToggleFollowObject,
      onToggleLockCamera,
      onWorkbenchConfigChange,
      pointBudget,
      selectedBox,
      showEdgeDimensions,
      showHeadingIndicator,
      stats?.hasIntensity,
      stats?.hasNativeRgb,
      vicinityMargin,
      workbenchCommon,
      workbenchPointcloud,
    ],
  );

  return {
    showHeadingIndicator,
    showEdgeDimensions,
    vicinityMargin,
    cameraPointDensity,
    cameraEnhanceContrast,
    handleCycleCameraPointDensity,
    handleToggleCameraEnhanceContrast,
    handleMoveToCameraPose,
    renderDisplayControl,
  };
}
