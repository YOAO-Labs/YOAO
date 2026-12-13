import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_WORKBENCH_PREFERENCES } from "@/api/auth";
import {
  FocusSelectionDisplayControl,
  LabelOverlayDisplayControl,
  MediaEnhanceDisplayControl,
  ObjectColorModeDisplayControl,
  PixelSamplingDisplayControl,
  PointColorDisplayControl,
  ThreeDCuboidHelpersDisplayControl,
  ThreeDZSliceGroundDisplayControl,
  ThreeDViewTrailingControls,
  VideoTrajectoryDisplayControl,
} from "./workbenchDisplayControls";
import {
  fitZoomPresetViewport,
  parseCssImageFilter,
  serializeCssImageFilter,
  stepFillOpacity,
  zoomViewportAroundCenter,
} from "./workbenchDisplayControls.helpers";
import {
  getFocusSelectionBehavior,
  getObjectColorModeState,
  resetObjectColorModeCacheForTests,
} from "../state/objectColorModeStore";

describe("workbenchDisplayControls.helpers", () => {
  it("parses and serializes cssImageFilter cleanly", () => {
    expect(parseCssImageFilter("")).toEqual({
      brightness: 1,
      contrast: 1,
      invert: false,
      custom: false,
    });
    expect(parseCssImageFilter("brightness(1.3) contrast(1.15) invert(1)")).toEqual({
      brightness: 1.3,
      contrast: 1.15,
      invert: true,
      custom: false,
    });
    expect(parseCssImageFilter("brightness(120%) invert(100%)")).toEqual({
      brightness: 1.2,
      contrast: 1,
      invert: true,
      custom: false,
    });
    expect(parseCssImageFilter("saturate(1.5)")).toMatchObject({ custom: true });

    expect(serializeCssImageFilter({ brightness: 1, contrast: 1, invert: false })).toBe("");
    expect(serializeCssImageFilter({ brightness: 1.3, contrast: 1.15, invert: true })).toBe(
      "brightness(1.3) contrast(1.15) invert(1)",
    );
  });

  it("zooms around viewport center and fits preset scales", () => {
    const next = zoomViewportAroundCenter({ scale: 1, tx: 100, ty: 50 }, 2, { w: 800, h: 600 });
    expect(next).toEqual({ scale: 2, tx: -200, ty: -200 });

    const preset = fitZoomPresetViewport(1, { w: 800, h: 600 }, { w: 400, h: 200 });
    expect(preset).toEqual({ scale: 1, tx: 200, ty: 200 });
  });

  it("steps and clamps fill opacity on Shift+Wheel", () => {
    expect(stepFillOpacity(0.1, -120)).toBe(0.15);
    expect(stepFillOpacity(0.1, 120)).toBe(0.05);
    expect(stepFillOpacity(0.8, -120)).toBe(0.8);
    expect(stepFillOpacity(0, 120)).toBe(0);
  });
});

describe("workbenchDisplayControls components", () => {
  it("updates label visibility and annotation comments from LabelOverlayDisplayControl", () => {
    const onConfigChange = vi.fn();
    render(
      <LabelOverlayDisplayControl
        common={DEFAULT_WORKBENCH_PREFERENCES.common}
        onConfigChange={onConfigChange}
        inPopover={false}
      />,
    );

    fireEvent.click(screen.getByTestId("viewport-ctl-label-overlay"));
    fireEvent.click(screen.getByRole("button", { name: "仅选中" }));
    expect(onConfigChange).toHaveBeenCalledWith({ common: { labelVisibility: "selected" } });

    const commentsSwitch = screen.getByRole("switch", { name: "显示评论徽标" });
    expect(commentsSwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(commentsSwitch);
    expect(onConfigChange).toHaveBeenCalledWith({ common: { showAnnotationComments: false } });
  });

  it("applies presets and respects lockedFields in MediaEnhanceDisplayControl", () => {
    const onConfigChange = vi.fn();
    const { rerender } = render(
      <MediaEnhanceDisplayControl
        image={DEFAULT_WORKBENCH_PREFERENCES.image}
        lockedFields={[]}
        onConfigChange={onConfigChange}
        inPopover={false}
      />,
    );

    fireEvent.click(screen.getByTestId("viewport-ctl-media-enhance"));
    fireEvent.click(screen.getByRole("button", { name: "反色" }));
    expect(onConfigChange).toHaveBeenCalledWith({ image: { cssImageFilter: "invert(1)" } });

    rerender(
      <MediaEnhanceDisplayControl
        image={DEFAULT_WORKBENCH_PREFERENCES.image}
        lockedFields={["cssImageFilter"]}
        onConfigChange={onConfigChange}
        inPopover={false}
      />,
    );
    expect(screen.getByTestId("viewport-ctl-media-enhance")).toBeDisabled();
  });

  it("disables locked PixelSamplingDisplayControl and toggles unlocked state", () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <PixelSamplingDisplayControl smoothImage={true} lockedFields={[]} onToggle={onToggle} />,
    );
    fireEvent.click(screen.getByTestId("viewport-ctl-pixel-sampling"));
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <PixelSamplingDisplayControl
        smoothImage={true}
        lockedFields={["smoothImage"]}
        onToggle={onToggle}
      />,
    );
    expect(screen.getByTestId("viewport-ctl-pixel-sampling")).toBeDisabled();
  });

  it("toggles camera RGB colorization in PointColorDisplayControl and invokes 3D view actions", () => {
    const onConfigChange = vi.fn();
    const onBevView = vi.fn();
    const onResetView = vi.fn();
    render(
      <>
        <PointColorDisplayControl
          pointcloud={DEFAULT_WORKBENCH_PREFERENCES.pointcloud}
          hasCameras={true}
          onConfigChange={onConfigChange}
          inPopover={false}
        />
        <ThreeDViewTrailingControls
          viewMode="orbit"
          onBevView={onBevView}
          onResetView={onResetView}
        />
      </>,
    );

    fireEvent.click(screen.getByTestId("viewport-ctl-point-color"));
    const colorizeSwitch = screen.getByRole("switch", { name: "相机 RGB 上色" });
    expect(colorizeSwitch).toHaveAttribute("aria-checked", "false");
    fireEvent.click(colorizeSwitch);
    expect(onConfigChange).toHaveBeenCalledWith({ pointcloud: { colorizeWithCamera: true } });

    fireEvent.click(screen.getByRole("button", { name: "俯视" }));
    fireEvent.click(screen.getByRole("button", { name: "重置视角" }));
    expect(onBevView).toHaveBeenCalledTimes(1);
    expect(onResetView).toHaveBeenCalledTimes(1);
  });

  it("controls heading, dimensions, vicinity margin, and main-view clipping in ThreeDCuboidHelpersDisplayControl", () => {
    const onToggleHeading = vi.fn();
    const onToggleEdgeDimensions = vi.fn();
    const onVicinityMarginChange = vi.fn();
    const onToggleApplyVicinityInMainView = vi.fn();
    render(
      <ThreeDCuboidHelpersDisplayControl
        showHeadingIndicator={true}
        showEdgeDimensions={true}
        vicinityMargin={1.2}
        applyVicinityInMainView={false}
        onToggleHeading={onToggleHeading}
        onToggleEdgeDimensions={onToggleEdgeDimensions}
        onVicinityMarginChange={onVicinityMarginChange}
        onToggleApplyVicinityInMainView={onToggleApplyVicinityInMainView}
        inPopover={false}
      />,
    );

    fireEvent.click(screen.getByTestId("viewport-ctl-cuboid-helpers"));
    fireEvent.change(screen.getByLabelText("框体周边范围"), { target: { value: "2.5" } });
    expect(onVicinityMarginChange).toHaveBeenCalledWith(2.5);

    const clipSwitch = screen.getByRole("switch", { name: "同步裁切 3D 主视口" });
    expect(clipSwitch).toHaveAttribute("aria-checked", "false");
    fireEvent.click(clipSwitch);
    expect(onToggleApplyVicinityInMainView).toHaveBeenCalledTimes(1);
  });

  it("toggles hide-ground and z-slice via Switch in ThreeDZSliceGroundDisplayControl", () => {
    const onChange = vi.fn();
    const onReset = vi.fn();
    render(
      <ThreeDZSliceGroundDisplayControl
        filter={{ hideGround: false, groundOffset: 0.18, zSliceEnabled: false, zMin: -2, zMax: 6 }}
        bounds={{ min: -2, max: 6 }}
        onChange={onChange}
        onReset={onReset}
        inPopover={false}
      />,
    );

    fireEvent.click(screen.getByTestId("viewport-ctl-z-slice-ground"));
    fireEvent.click(screen.getByRole("switch", { name: "滤除地面点" }));
    expect(onChange).toHaveBeenCalledWith({ hideGround: true });
    fireEvent.click(screen.getByRole("switch", { name: "Z 轴高程切片" }));
    expect(onChange).toHaveBeenCalledWith({ zSliceEnabled: true });
  });

  it("switches object color mode and reshuffles random seed", () => {
    window.localStorage.clear();
    resetObjectColorModeCacheForTests();
    render(<ObjectColorModeDisplayControl inPopover={false} />);

    fireEvent.click(screen.getByTestId("viewport-ctl-object-color-mode"));
    fireEvent.click(screen.getByRole("button", { name: "按对象随机" }));
    expect(getObjectColorModeState()).toEqual({ mode: "random", seed: 1 });

    fireEvent.click(screen.getByRole("button", { name: "重排随机色" }));
    expect(getObjectColorModeState()).toEqual({ mode: "random", seed: 2 });

    fireEvent.click(screen.getByRole("button", { name: "按类别配色" }));
    expect(getObjectColorModeState()).toEqual({ mode: "class", seed: 2 });
  });

  it("selects 3-way focus behavior and toggles video trajectory display via Switch", () => {
    window.localStorage.clear();
    resetObjectColorModeCacheForTests();
    const onSetEnabled = vi.fn();
    const onToggleTrajectory = vi.fn();
    render(
      <>
        <FocusSelectionDisplayControl
          enabled={false}
          onSetEnabled={onSetEnabled}
          inPopover={false}
        />
        <VideoTrajectoryDisplayControl
          showTrajectory={true}
          onToggleTrajectory={onToggleTrajectory}
          inPopover={false}
        />
      </>,
    );

    fireEvent.click(screen.getByTestId("viewport-ctl-focus-selection"));
    fireEvent.click(screen.getByRole("button", { name: "居中定位" }));
    expect(getFocusSelectionBehavior()).toBe("center");
    expect(onSetEnabled).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByTestId("viewport-ctl-video-trajectory"));
    const trajectorySwitch = screen.getByRole("switch", { name: "显示轨迹运动路径" });
    expect(trajectorySwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(trajectorySwitch);
    expect(onToggleTrajectory).toHaveBeenCalledTimes(1);
  });
});
