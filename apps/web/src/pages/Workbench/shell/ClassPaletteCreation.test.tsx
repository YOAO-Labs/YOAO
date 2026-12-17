import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { ClassEditModal } from "@/pages/Projects/sections/ClassEditor";
import type { AnnotationResponse } from "@/types";
import type { VideoStageControls } from "../stage/videoStageControls";
import { useWorkbenchHotkeys } from "../state/useWorkbenchHotkeys";
import { useWorkbenchState } from "../state/useWorkbenchState";
import { isWorkbenchInteractionBlocked } from "../state/workbenchInteractionGuards";
import { ClassPalette } from "./ClassPalette";
import { TaskQueuePanel } from "./TaskQueuePanel";

describe("ClassPalette empty state vs search no-match", () => {
  it("renders 当前工具尚未配置类别 with 新增类别 action for owner when classes is empty, and hides action for non-owner", async () => {
    const user = userEvent.setup();
    const onCreateClass = vi.fn();

    const { rerender } = render(
      <ClassPalette classes={[]} isOwner={true} onCreateClass={onCreateClass} />,
    );

    expect(screen.getByText("当前工具尚未配置类别")).toBeInTheDocument();
    expect(screen.queryByText("没有匹配的类别")).not.toBeInTheDocument();
    const createBtn = screen.getByRole("button", { name: "新增类别" });
    await user.click(createBtn);
    expect(onCreateClass).toHaveBeenCalledTimes(1);

    rerender(<ClassPalette classes={[]} isOwner={false} onCreateClass={onCreateClass} />);
    expect(screen.getByText("当前工具尚未配置类别")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新增类别" })).not.toBeInTheDocument();
  });

  it("renders 没有匹配的类别 only when classes exist and search query matches nothing", async () => {
    const user = userEvent.setup();
    render(
      <ClassPalette
        classes={["car", "person", "bicycle"]}
        enableSearch={true}
        isOwner={true}
        onCreateClass={vi.fn()}
      />,
    );

    expect(screen.queryByText("当前工具尚未配置类别")).not.toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("搜索类别..."), "spaceship");
    expect(screen.getByText("没有匹配的类别")).toBeInTheDocument();
    expect(screen.queryByText("当前工具尚未配置类别")).not.toBeInTheDocument();
    expect(screen.queryByTestId("class-palette-empty-create-btn")).not.toBeInTheDocument();
  });
});

describe("TaskQueuePanel class creation entry across combined and detached layouts", () => {
  const baseProps = {
    open: true,
    classes: ["car"],
    toolLabel: "矩形框 / 轨迹",
    toolIcon: <span data-testid="tool-icon" />,
    activeClass: "car",
    tasks: [],
    taskId: undefined,
    taskIdx: 0,
    hasNextPage: false,
    isFetchingNextPage: false,
    onFetchNextPage: vi.fn(),
    onSelectTask: vi.fn(),
    selectedBatchId: null,
    width: 240,
    onResize: vi.fn(),
  };

  it("renders 24px header + button in both combined left column and Dockview class-palette panel for owner", async () => {
    const user = userEvent.setup();
    const onCreateClass = vi.fn();
    const onDetachPalette = vi.fn();

    const { rerender } = render(
      <TaskQueuePanel
        {...baseProps}
        isOwner={true}
        canCreateClass={true}
        onCreateClass={onCreateClass}
        onDetachPalette={onDetachPalette}
      />,
    );

    const combinedCreateBtn = screen.getByRole("button", { name: "新增类别" });
    expect(combinedCreateBtn).toHaveAttribute("title", "新增类别");
    expect(screen.getByRole("button", { name: "分离类别面板" })).toBeInTheDocument();
    await user.click(combinedCreateBtn);
    expect(onCreateClass).toHaveBeenCalledTimes(1);

    rerender(
      <TaskQueuePanel
        {...baseProps}
        floatingSection="palette"
        isOwner={true}
        canCreateClass={true}
        onCreateClass={onCreateClass}
      />,
    );

    const floatingCreateBtn = screen.getByRole("button", { name: "新增类别" });
    await user.click(floatingCreateBtn);
    expect(onCreateClass).toHaveBeenCalledTimes(2);
  });

  it("hides header + button when isOwner is false or when 3D camera-2d has no enabled 2D units", () => {
    const { rerender } = render(
      <TaskQueuePanel
        {...baseProps}
        isOwner={false}
        canCreateClass={false}
        onCreateClass={undefined}
      />,
    );
    expect(screen.queryByRole("button", { name: "新增类别" })).not.toBeInTheDocument();

    rerender(
      <TaskQueuePanel
        {...baseProps}
        classes={[]}
        isOwner={true}
        canCreateClass={false}
        onCreateClass={undefined}
        emptyClassesBanner={<div data-testid="camera-2d-class-palette-empty">前往项目设置启用</div>}
      />,
    );
    expect(screen.queryByRole("button", { name: "新增类别" })).not.toBeInTheDocument();
    expect(screen.getByTestId("camera-2d-class-palette-empty")).toBeInTheDocument();
  });
});

describe("ClassEditModal workbench hotkey & video playback interception", () => {
  function HotkeyHarness({
    togglePlayback,
    deleteBox,
    requestVideoTool,
    videoSetClass,
  }: {
    togglePlayback: () => void;
    deleteBox: (id: string) => void;
    requestVideoTool: (tool: "select" | "box") => void;
    videoSetClass: (cls: string) => boolean;
  }) {
    const [modalOpen, setModalOpen] = useState(true);
    const s = useWorkbenchState();

    const videoControlsRef = useRef<VideoStageControls | null>({
      togglePlayback,
    } as unknown as VideoStageControls);

    const annotationsRef = useRef<AnnotationResponse[]>([
      {
        id: "ann-1",
        task_id: "task-1",
        class_name: "car",
        geometry: { type: "video_bbox", frame_index: 400, x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
      } as AnnotationResponse,
    ]);

    useWorkbenchHotkeys({
      s: {
        ...s,
        selectedId: "ann-1",
        selectedIds: ["ann-1"],
      },
      history: {
        undo: vi.fn(),
        redo: vi.fn(),
        push: vi.fn(),
        pushBatch: vi.fn(),
        canUndo: false,
        canRedo: false,
        clear: vi.fn(),
      } as never,
      classes: ["car", "person"],
      currentProject: { attribute_schema: { fields: [] } },
      annotationsRef,
      batchChanging: false,
      setBatchChanging: vi.fn(),
      showHotkeys: false,
      setShowHotkeys: vi.fn(),
      navigateTask: vi.fn(),
      smartNext: vi.fn(),
      setFitTick: vi.fn(),
      recordRecentClass: vi.fn(),
      handleDeleteBox: deleteBox,
      handleBatchDelete: vi.fn(),
      handleStartChangeClass: vi.fn(),
      handleStartBatchChangeClass: vi.fn(),
      handleSubmitTask: vi.fn(),
      handleAcceptPrediction: vi.fn(),
      handleUpdateAttributes: vi.fn(),
      handleVideoSetSelectedClass: videoSetClass,
      aiBoxes: [],
      clipboard: {
        hasClipboard: false,
        copySelection: () => 0,
        paste: async () => [],
        duplicateSelection: async () => [],
      },
      pushToast: vi.fn(),
      stageGeom: { imgW: 1920, imgH: 1080 },
      polygonDraftPoints: [],
      setPolygonDraftPoints: vi.fn(),
      submitPolygon: vi.fn(),
      submitPolyline: vi.fn(),
      updateMutation: { mutate: vi.fn() },
      taskId: "task-1",
      videoMode: true,
      requestVideoTool: requestVideoTool as never,
      videoControlsRef,
    });

    return (
      <div>
        {modalOpen && (
          <ClassEditModal
            mode="create"
            row={{ name: "", color: "#0ea5e9" }}
            existingNames={["car", "person"]}
            persistImmediately={true}
            onClose={() => setModalOpen(false)}
            onSubmit={async () => true}
          />
        )}
      </div>
    );
  }

  it("blocks 1-9, 0, Space, V, B, and Delete hotkeys while ClassEditModal is open, and resumes after close", async () => {
    const user = userEvent.setup();
    const togglePlayback = vi.fn();
    const deleteBox = vi.fn();
    const requestVideoTool = vi.fn();
    const videoSetClass = vi.fn(() => true);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <HotkeyHarness
          togglePlayback={togglePlayback}
          deleteBox={deleteBox}
          requestVideoTool={requestVideoTool}
          videoSetClass={videoSetClass}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("dialog")).toHaveAttribute("data-modal", "");
    expect(isWorkbenchInteractionBlocked(new KeyboardEvent("keydown", { key: "1" }))).toBe(true);

    for (const key of ["1", "2", "0", " ", "v", "V", "b", "B", "Delete"]) {
      fireEvent.keyDown(window, { key });
      fireEvent.keyUp(window, { key });
    }

    expect(togglePlayback).not.toHaveBeenCalled();
    expect(deleteBox).not.toHaveBeenCalled();
    expect(requestVideoTool).not.toHaveBeenCalled();
    expect(videoSetClass).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: " " });
    fireEvent.keyUp(window, { key: " " });
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.keyDown(window, { key: "b" });
    fireEvent.keyDown(window, { key: "2" });

    expect(togglePlayback).toHaveBeenCalled();
    expect(deleteBox).toHaveBeenCalledWith("ann-1");
    expect(requestVideoTool).toHaveBeenCalledWith("box");
    expect(videoSetClass).toHaveBeenCalledWith("person");
  });
});
