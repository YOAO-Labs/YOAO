import {
  lazy,
  Suspense,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type Ref,
} from "react";
import { ConflictModal } from "@/components/workbench/ConflictModal";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import type { VideoStageControls } from "../stage/videoStageControls";
import type { VideoChapterSidebar as VideoChapterSidebarComponent } from "../stage/VideoChapterSidebar";
import type { VideoTrackerPropagateDialog as VideoTrackerPropagateDialogComponent } from "../stage/VideoTrackerPropagateDialog";
import { AIInspectorPanel, AIPredictionPopover } from "./AIInspectorPanel";
import { DeleteConfirmModal } from "./DeleteConfirmModal";
import type { DiscussionPanel as DiscussionPanelComponent } from "./DiscussionPanel";
import type { HistoryPanel as HistoryPanelComponent } from "./HistoryPanel";
import type { FloatingPanelRect } from "./FloatingPanelShell";
import { clampFloatingPosition, type FloatingPanelPoint } from "./useDragMove";
import { SelectedAnnotationCard, type SelectedAnnotationCardProps } from "./SelectedAnnotationCard";
import { AfterFirstOpen } from "@/components/ui/AfterFirstOpen";
import { OfflineQueueDrawer } from "./OfflineQueueDrawer";
import { StatusBar } from "./StatusBar";
import { TaskQueuePanel } from "./TaskQueuePanel";
import { ToolDock } from "./ToolDock";
import { Topbar } from "./Topbar";
import { WorkbenchBanners } from "./WorkbenchBanners";
import { WorkbenchStageHost } from "./WorkbenchStageHost";
import type { ThreeDHistoryBridge } from "../stages/three-d/ThreeDWorkbench";
import {
  WorkbenchPet,
  WORKBENCH_PET_SIZE,
  readWorkbenchPetPosition,
  writeWorkbenchPetPosition,
  type WorkbenchPetDock,
  type WorkbenchPetProps,
} from "./pet/WorkbenchPet";
import { GuidePanel, guidePanelScopeKey } from "../sidebar/GuidePanel";
import {
  WorkbenchDockWorkspace,
  type WorkbenchDockWorkspaceProps,
} from "../layout/WorkbenchDockWorkspace";

const WorkbenchSettingsDialog = lazy(() =>
  import("./WorkbenchSettingsDialog").then((module) => ({
    default: module.WorkbenchSettingsDialog,
  })),
);
const HotkeyCheatSheet = lazy(() =>
  import("./HotkeyCheatSheet").then((module) => ({ default: module.HotkeyCheatSheet })),
);
const DiscussionPanel = lazy(() =>
  import("./DiscussionPanel").then((module) => ({ default: module.DiscussionPanel })),
);
const HistoryPanel = lazy(() =>
  import("./HistoryPanel").then((module) => ({ default: module.HistoryPanel })),
);
const VideoTrackerPropagateDialog = lazy(() =>
  import("../stage/VideoTrackerPropagateDialog").then((module) => ({
    default: module.VideoTrackerPropagateDialog,
  })),
);
const VideoChapterSidebar = lazy(() =>
  import("../stage/VideoChapterSidebar").then((module) => ({
    default: module.VideoChapterSidebar,
  })),
);

const PET_CARRY_VISIBLE_HEIGHT = WORKBENCH_PET_SIZE.h / 2;

interface WorkbenchLayoutProps {
  workspace: Omit<WorkbenchDockWorkspaceProps, "slots" | "renderTopbar">;
  taskQueue: ComponentProps<typeof TaskQueuePanel>;
  toolDock: ComponentProps<typeof ToolDock>;
  banners: ComponentProps<typeof WorkbenchBanners>;
  topbar: ComponentProps<typeof Topbar>;
  stageHost: ComponentPropsWithoutRef<typeof WorkbenchStageHost>;
  stageOverlay?: ReactNode;
  videoControlsRef: Ref<VideoStageControls>;
  statusBar: ComponentProps<typeof StatusBar>;
  inspector: ComponentProps<typeof AIInspectorPanel>;
  aiPopover: ComponentProps<typeof AIPredictionPopover>;
  videoTracker: ComponentProps<typeof VideoTrackerPropagateDialogComponent>;
  videoChapters?: ComponentProps<typeof VideoChapterSidebarComponent> | null;
  hotkeys: ComponentProps<typeof HotkeyCheatSheet>;
  offlineQueue: ComponentProps<typeof OfflineQueueDrawer>;
  workbenchSettings: ComponentProps<typeof WorkbenchSettingsDialog>;
  conflict: ComponentProps<typeof ConflictModal>;
  deleteConfirm?: ComponentProps<typeof DeleteConfirmModal>;
  guidePanel?: ComponentProps<typeof GuidePanel>;
  discussionPanel: ComponentProps<typeof DiscussionPanelComponent>;
  historyPanel: ComponentProps<typeof HistoryPanelComponent>;
  floatingSelection?: SelectedAnnotationCardProps | null;
  pet?: ({ enabled: boolean } & WorkbenchPetProps) | null;
}

function carriedSelectionFromPet(
  selectionPosition: FloatingPanelRect,
  petPosition: FloatingPanelPoint,
): FloatingPanelRect {
  const x = petPosition.x + WORKBENCH_PET_SIZE.w / 2 - selectionPosition.w / 2;
  const y = petPosition.y + PET_CARRY_VISIBLE_HEIGHT - selectionPosition.h;
  const clamped = clampFloatingPosition(
    { x, y },
    { w: selectionPosition.w, h: selectionPosition.h },
  );
  return { ...selectionPosition, x: clamped.x, y: clamped.y };
}

function petPositionFromCarriedSelection(panelPosition: FloatingPanelRect): FloatingPanelPoint {
  return clampFloatingPosition(
    {
      x: panelPosition.x + panelPosition.w / 2 - WORKBENCH_PET_SIZE.w / 2,
      y: panelPosition.y + panelPosition.h - PET_CARRY_VISIBLE_HEIGHT,
    },
    WORKBENCH_PET_SIZE,
  );
}

export function WorkbenchLayout({
  workspace,
  taskQueue,
  toolDock,
  banners,
  topbar,
  stageHost,
  stageOverlay,
  videoControlsRef,
  statusBar,
  inspector,
  aiPopover,
  videoTracker,
  videoChapters,
  hotkeys,
  offlineQueue,
  workbenchSettings,
  conflict,
  deleteConfirm,
  guidePanel,
  discussionPanel,
  historyPanel,
  floatingSelection,
  pet,
}: WorkbenchLayoutProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [petPosition, setPetPositionState] = useState(readWorkbenchPetPosition);
  const [threeDDetailsVisible, setThreeDDetailsVisible] = useState(false);
  const [threeDHistoryBridge, setThreeDHistoryBridge] = useState<ThreeDHistoryBridge | null>(null);
  const resolvedTopbar = useMemo(() => {
    if (stageHost.common.stageKind !== "3d" || !threeDHistoryBridge) return topbar;
    return {
      ...topbar,
      canUndo: threeDHistoryBridge.canUndo,
      canRedo: threeDHistoryBridge.canRedo,
      onUndo: threeDHistoryBridge.undo,
      onRedo: threeDHistoryBridge.redo,
    };
  }, [stageHost.common.stageKind, threeDHistoryBridge, topbar]);
  const linkedFloatingSelection =
    pet?.enabled && floatingSelection && !floatingSelection.collapsed
      ? carriedSelectionFromPet(floatingSelection.position, petPosition)
      : null;

  const setPetPosition = useCallback((next: FloatingPanelPoint) => {
    const clamped = clampFloatingPosition(next, WORKBENCH_PET_SIZE);
    setPetPositionState(clamped);
    writeWorkbenchPetPosition(clamped);
  }, []);

  const petDock = useMemo<WorkbenchPetDock>(
    () => ({
      enabled: Boolean(pet?.enabled),
      position: petPosition,
      onPositionChange: setPetPosition,
      onDetailsVisibleChange: setThreeDDetailsVisible,
    }),
    [pet?.enabled, petPosition, setPetPosition],
  );

  const linkedSelectionPositionChange = useCallback(
    (patch: Partial<FloatingPanelRect>) => {
      if (!floatingSelection || !linkedFloatingSelection) return;
      floatingSelection.onPositionChange(patch);
      if (typeof patch.x === "number" || typeof patch.y === "number") {
        const nextPanelPosition = {
          ...linkedFloatingSelection,
          ...patch,
        };
        setPetPosition(petPositionFromCarriedSelection(nextPanelPosition));
      }
    },
    [floatingSelection, linkedFloatingSelection, setPetPosition],
  );

  const dialogBackdropBlur = stageHost.common.stageKind !== "3d";

  return (
    <div ref={rootRef} className="relative flex h-full flex-col overflow-hidden bg-muted">
      <WorkbenchDockWorkspace
        {...workspace}
        onOpenLayoutSettings={topbar.onOpenWorkbenchSettings}
        renderTopbar={(menu, state, layoutSettings) => (
          <>
            <Topbar
              {...resolvedTopbar}
              guideSlot={
                guidePanel ? (
                  <GuidePanel
                    key={guidePanelScopeKey(guidePanel)}
                    {...guidePanel}
                    projectName={topbar.projectName}
                    backdropBlur={dialogBackdropBlur}
                  />
                ) : undefined
              }
              layoutMenuSlot={menu}
              layoutDisabled={state.disabled}
              sides={state.sides}
            />
            <AfterFirstOpen open={workbenchSettings.open}>
              <WorkbenchSettingsDialog
                {...workbenchSettings}
                layoutSettings={layoutSettings}
                backdropBlur={dialogBackdropBlur}
              />
            </AfterFirstOpen>
          </>
        )}
        slots={{
          canvas: (
            <div className="flex h-full min-h-0 min-w-0 overflow-hidden" data-workbench-canvas>
              <ToolDock {...toolDock} />
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                <WorkbenchBanners {...banners} />
                <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
                  <WorkbenchStageHost
                    ref={videoControlsRef}
                    {...stageHost}
                    petDock={petDock}
                    onThreeDHistoryBridgeChange={setThreeDHistoryBridge}
                    common={
                      stageHost.common.stageKind === "video"
                        ? {
                            ...stageHost.common,
                            overlays: (
                              <>
                                {stageHost.common.overlays}
                                {stageOverlay}
                              </>
                            ),
                          }
                        : stageHost.common
                    }
                  />
                  {stageHost.common.stageKind !== "video" && stageOverlay}
                </div>
                <StatusBar
                  {...statusBar}
                  toolHint={
                    statusBar.toolHint ?? {
                      tool: toolDock.tool,
                      videoTool: toolDock.videoTool,
                      threeDTool: toolDock.threeDTool,
                      stageKind: stageHost.common.stageKind,
                      reviewMode: toolDock.reviewMode,
                    }
                  }
                />
              </div>
            </div>
          ),
          "task-queue": (
            <TaskQueuePanel {...taskQueue} open floatingSection="queue" onDetachQueue={undefined} />
          ),
          "class-palette": (
            <TaskQueuePanel
              {...taskQueue}
              open
              floatingSection="palette"
              onDetachPalette={undefined}
            />
          ),
          inspector: <AIInspectorPanel {...inspector} open floating onDetach={undefined} />,
          discussion: (
            <Suspense fallback={null}>
              <DiscussionPanel {...discussionPanel} floating onDetach={undefined} />
            </Suspense>
          ),
          history: (
            <Suspense fallback={null}>
              <HistoryPanel {...historyPanel} />
            </Suspense>
          ),
          "ai-task": <AIPredictionPopover {...aiPopover} />,
          "video-tracker": (
            <Suspense fallback={null}>
              <VideoTrackerPropagateDialog {...videoTracker} />
            </Suspense>
          ),
          "video-chapters": videoChapters ? (
            <ScrollArea className="h-full overflow-y-auto bg-card">
              <Suspense fallback={null}>
                <VideoChapterSidebar {...videoChapters} />
              </Suspense>
            </ScrollArea>
          ) : null,
          "tri-view": null,
          "camera-view": null,
        }}
      />

      {floatingSelection && (!pet?.enabled || !floatingSelection.collapsed) && (
        <SelectedAnnotationCard
          {...floatingSelection}
          position={linkedFloatingSelection ?? floatingSelection.position}
          onPositionChange={
            linkedFloatingSelection
              ? linkedSelectionPositionChange
              : floatingSelection.onPositionChange
          }
          linkedToPet={Boolean(linkedFloatingSelection)}
        />
      )}
      {pet?.enabled && (
        <WorkbenchPet
          context={pet.context}
          position={petPosition}
          onPositionChange={setPetPosition}
          detailsVisible={
            Boolean(linkedFloatingSelection) ||
            (stageHost.common.stageKind === "3d" && threeDDetailsVisible)
          }
          onExpand={pet.onExpand}
        />
      )}

      <AfterFirstOpen open={hotkeys.open}>
        <HotkeyCheatSheet {...hotkeys} />
      </AfterFirstOpen>
      <OfflineQueueDrawer {...offlineQueue} />
      <ConflictModal {...conflict} />
      {deleteConfirm && <DeleteConfirmModal {...deleteConfirm} />}
    </div>
  );
}
