import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { PointCloudStats } from "./PointCloudScene";
import type { PointCloudRendererStatus } from "./rendering/pointCloudRenderer";
import { ThreeDToolBar } from "./ThreeDToolBar";
import {
  ThreeDViewportNotice,
  ThreeDViewportStatus,
  rendererBackendLabel,
} from "./ThreeDViewportStatus";

function makeStats(overrides: Partial<PointCloudStats> = {}): PointCloudStats {
  return {
    totalPoints: 34_688,
    renderedPoints: 34_688,
    decimated: false,
    decimateStride: 1,
    hasIntensity: true,
    hasNativeRgb: false,
    zMin: -2,
    zMax: 6,
    ...overrides,
  };
}

function makeRendererStatus(
  actualBackend: PointCloudRendererStatus["actualBackend"],
  fallbackReason: string | null = null,
): PointCloudRendererStatus {
  return {
    requestedMode: actualBackend,
    actualBackend,
    initMs: 12,
    fallbackReason,
  };
}

describe("ThreeDViewportStatus", () => {
  it("formats backend labels and preserves pointcloud-stats and count contracts", () => {
    expect(rendererBackendLabel(null)).toBe("Renderer 初始化…");
    expect(rendererBackendLabel(makeRendererStatus("webgpu"))).toBe("WebGPU");
    expect(rendererBackendLabel(makeRendererStatus("webgl2-fallback"))).toBe("WebGL2 fallback");

    render(
      <ThreeDViewportStatus
        taskId="task-42"
        activePointCloudUrl="/pcd/0.pcd"
        loadedPointCloudUrl="/pcd/0.pcd"
        rendererStatus={makeRendererStatus("webgl2-fallback")}
        rendererError={null}
        stats={makeStats()}
        colorizing={false}
        manifestLoading={false}
        pointCloudLoading={false}
        boxCount={3}
        pointMaskCount={2}
        measurementCount={1}
        neighborCulledCount={120}
        neighborMovedCount={45}
        selectedSummary="选中 car 中心 [1.00, 2.00, 0.50]"
      />,
    );

    const backend = screen.getByTestId("pointcloud-renderer-backend");
    expect(backend).toHaveAttribute("data-backend", "webgl2-fallback");
    expect(backend).toHaveTextContent("WebGL2 fallback");

    const stats = screen.getByTestId("pointcloud-stats");
    expect(stats).toHaveTextContent("34,688 点");
    expect(stats).toHaveAttribute("data-loaded-task-id", "task-42");

    expect(screen.getByText(/·\s*3\s*框/)).toBeInTheDocument();
    expect(screen.getByText(/·\s*2\s*分割/)).toBeInTheDocument();
    expect(screen.getByText(/·\s*1\s*条测量/)).toBeInTheDocument();
    expect(screen.getByText(/邻帧剔除 120 动态点/)).toBeInTheDocument();
    expect(screen.getByText(/邻帧对齐 45 动态点/)).toBeInTheDocument();
    expect(screen.getByTestId("three-d-viewport-status")).toHaveAttribute(
      "title",
      "选中 car 中心 [1.00, 2.00, 0.50]",
    );
  });

  it("shows loading indicators, decimation suffix, and renderer failure state", () => {
    render(
      <ThreeDViewportStatus
        taskId="task-42"
        activePointCloudUrl="/pcd/1.pcd"
        loadedPointCloudUrl="/pcd/0.pcd"
        rendererStatus={null}
        rendererError="WebGL context lost"
        stats={makeStats({ totalPoints: 200_000, renderedPoints: 100_000, decimated: true })}
        colorizing={true}
        manifestLoading={true}
        pointCloudLoading={true}
        boxCount={0}
        pointMaskCount={0}
        measurementCount={0}
        neighborCulledCount={0}
        neighborMovedCount={0}
      />,
    );

    expect(screen.getByText("相机上色…")).toBeInTheDocument();
    expect(screen.getByText("加载 manifest…")).toBeInTheDocument();
    expect(screen.getByTestId("pointcloud-loading")).toHaveTextContent("加载点云…");

    const backend = screen.getByTestId("pointcloud-renderer-backend");
    expect(backend).toHaveAttribute("data-backend", "failed");
    expect(backend).toHaveTextContent("Renderer 不可用");

    const stats = screen.getByTestId("pointcloud-stats");
    expect(stats).toHaveTextContent("100,000 点(已抽稀自 200,000)");
    expect(stats).toHaveAttribute("data-loaded-task-id", "");
  });
});

describe("ThreeDViewportNotice", () => {
  const baseProps = {
    manifestError: false,
    originalError: null,
    loadError: null,
    rendererError: null,
    pointMaskUnsupported: false,
  };

  it("renders nothing when there are no viewport errors", () => {
    const { container } = render(<ThreeDViewportNotice {...baseProps} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders error notices cleanly when manifest, renderer, or point-mask capability fails", () => {
    render(
      <ThreeDViewportNotice
        {...baseProps}
        manifestError={true}
        rendererError="adapter unavailable"
        pointMaskUnsupported={true}
      />,
    );

    expect(screen.getByText("manifest 加载失败")).toBeInTheDocument();
    expect(screen.getByTestId("pointcloud-renderer-error")).toHaveTextContent(
      "Renderer 初始化失败",
    );
    expect(screen.getByText("当前项目未启用 point_mask_3d 类别")).toBeInTheDocument();
  });
});

describe("ThreeDToolBar concise creation & measure status", () => {
  const baseToolBarProps = {
    readOnly: false,
    transformMode: "translate" as const,
    onSetTransformMode: vi.fn(),
    hasSelectedBox: false,
    selectedBoxEditable: false,
    onFitSizeAndBottom: vi.fn(),
    onFitSize: vi.fn(),
    onFitBottom: vi.fn(),
    onFitYaw: vi.fn(),
    onFlipHeading: vi.fn(),
    activeClass: "car",
    boxPlaceClass: "car",
    onExitTool: vi.fn(),
    pointMaskSelectMode: "rect" as const,
    canPlacePointMask: true,
    onSetPointMaskSelectMode: vi.fn(),
    measurementDraftCount: 0,
    measurementDraftSummary: null,
    completedMeasurements: [],
    onCompleteMeasurement: vi.fn(),
    onClearMeasurementDraft: vi.fn(),
    onClearAllMeasurements: vi.fn(),
    onToggleMeasurementVisible: vi.fn(),
    onDeleteMeasurement: vi.fn(),
  };

  it("renders concise creation phase inside ThreeDToolBar without redundant hint text", () => {
    const { rerender } = render(<ThreeDToolBar {...baseToolBarProps} tool="box" />);
    const status = screen.getByTestId("three-d-creation-status");
    expect(status).toHaveAttribute("data-phase", "armed");
    expect(status).toHaveTextContent("连续建框");
    expect(status).toHaveTextContent("car");
    expect(status).not.toHaveTextContent("点击放置");

    rerender(<ThreeDToolBar {...baseToolBarProps} tool="box" boxCreationSaving={true} />);
    expect(screen.getByTestId("three-d-creation-status")).toHaveAttribute("data-phase", "saving");

    rerender(
      <ThreeDToolBar {...baseToolBarProps} tool="box" boxCreationIssue="保存失败，请重试" />,
    );
    const errorStatus = screen.getByTestId("three-d-creation-status");
    expect(errorStatus).toHaveAttribute("data-phase", "error");
    expect(errorStatus).toHaveTextContent("保存失败，请重试");
  });

  it("exposes measurement-status directly on the measure capsule", () => {
    const { rerender } = render(<ThreeDToolBar {...baseToolBarProps} tool="measure" />);
    expect(screen.getByTestId("measurement-status")).toHaveTextContent("测量");
    expect(screen.getByTestId("measurement-status")).toHaveTextContent("0 条");

    rerender(
      <ThreeDToolBar
        {...baseToolBarProps}
        tool="measure"
        measurementDraftCount={2}
        measurementDraftSummary={{
          segmentCount: 1,
          distance3d: 13,
          horizontalDistance: 5,
          elevationChange: 12,
        }}
      />,
    );
    expect(screen.getByTestId("measurement-status")).toHaveTextContent("13.00 m · 2 点");
  });
});
