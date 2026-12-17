import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { projectsApi, type ProjectResponse, type ProjectUpdatePayload } from "@/api/projects";
import { useToastStore } from "@/components/ui/Toast";
import { ClassEditModal, ClassEditor } from "@/pages/Projects/sections/ClassEditor";
import type { ContinuousImageCreation } from "../manualImageCreation";
import {
  appendClassRowToProjectPayload,
  resolveWorkbenchClassCreationTarget,
  useWorkbenchClassCreation,
  type UseWorkbenchClassCreationParams,
} from "./useWorkbenchClassCreation";

function makeProject(overrides: Partial<ProjectResponse> = {}): ProjectResponse {
  return {
    id: "proj-1",
    display_id: "PRJ-001",
    name: "测试项目",
    description: null,
    type_key: "image-det",
    type_label: "图像检测",
    data_type: "image",
    owner_id: "owner-1",
    classes: ["car"],
    classes_config: {
      car: { color: "#0ea5e9", order: 0, alias: "automobile" },
    },
    attribute_schema: { fields: [] },
    tool_bindings: {
      bbox: {
        enabled: true,
        classes: [{ name: "car", color: "#0ea5e9", order: 0, alias: "automobile" }],
        attribute_schema: { fields: [] },
      },
    },
    ...overrides,
  } as ProjectResponse;
}

describe("resolveWorkbenchClassCreationTarget", () => {
  it("resolves single enabled tool unit across drawing and non-drawing tools", () => {
    const pureSegProject = makeProject({
      type_key: "image-seg",
      data_type: "image",
      tool_bindings: {
        bbox: { enabled: false, classes: [], attribute_schema: { fields: [] } },
        region: {
          enabled: true,
          classes: [{ name: "road", color: "#22c55e", order: 0 }],
          attribute_schema: { fields: [] },
        },
      },
    });

    for (const tool of ["select", "hand", "canvas", "magic-box", "polygon", "mask"] as const) {
      const resolved = resolveWorkbenchClassCreationTarget({
        project: pureSegProject,
        stageKind: "image",
        tool,
        videoTool: "select",
        threeDTool: "select",
      });
      expect(resolved.canCreateClass).toBe(true);
      expect(resolved.enabledUnits).toEqual(["region"]);
      expect(resolved.defaultTargetUnit).toBe("region");
    }
  });

  it("resolves active drawing tool unit when multiple units are enabled, and falls back to first enabled unit on select/hand/canvas/measure", () => {
    const multiImageProject = makeProject({
      tool_bindings: {
        bbox: {
          enabled: true,
          classes: [{ name: "car", color: "#0ea5e9", order: 0 }],
          attribute_schema: { fields: [] },
        },
        polyline: {
          enabled: true,
          classes: [{ name: "lane", color: "#eab308", order: 0 }],
          attribute_schema: { fields: [] },
        },
        region: {
          enabled: true,
          classes: [{ name: "road", color: "#22c55e", order: 0 }],
          attribute_schema: { fields: [] },
        },
      },
    });

    const onPolygon = resolveWorkbenchClassCreationTarget({
      project: multiImageProject,
      stageKind: "image",
      tool: "polygon",
      videoTool: "select",
      threeDTool: "select",
    });
    expect(onPolygon.enabledUnits).toEqual(["bbox", "polyline", "region"]);
    expect(onPolygon.defaultTargetUnit).toBe("region");

    const onHand = resolveWorkbenchClassCreationTarget({
      project: multiImageProject,
      stageKind: "image",
      tool: "hand",
      videoTool: "select",
      threeDTool: "select",
    });
    expect(onHand.defaultTargetUnit).toBe("bbox");

    const videoNoBboxProject = makeProject({
      data_type: "video",
      type_key: "video-track",
      tool_bindings: {
        polyline: {
          enabled: true,
          classes: [{ name: "curb", color: "#eab308", order: 0 }],
          attribute_schema: { fields: [] },
        },
        region: {
          enabled: true,
          classes: [{ name: "drivable", color: "#22c55e", order: 0 }],
          attribute_schema: { fields: [] },
        },
      },
    });
    const videoSelect = resolveWorkbenchClassCreationTarget({
      project: videoNoBboxProject,
      stageKind: "video",
      tool: "select",
      videoTool: "select",
      threeDTool: "select",
    });
    expect(videoSelect.enabledUnits).toEqual(["polyline", "region"]);
    expect(videoSelect.defaultTargetUnit).toBe("polyline");

    const videoMaskTrack = resolveWorkbenchClassCreationTarget({
      project: videoNoBboxProject,
      stageKind: "video",
      tool: "select",
      videoTool: "mask-track",
      threeDTool: "select",
    });
    expect(videoMaskTrack.defaultTargetUnit).toBe("region");

    const purePointMask3D = makeProject({
      data_type: "lidar",
      type_key: "lidar",
      tool_bindings: {
        lidar_box_3d: { enabled: false, classes: [], attribute_schema: { fields: [] } },
        point_mask_3d: {
          enabled: true,
          classes: [{ name: "ground", color: "#10b981", order: 0 }],
          attribute_schema: { fields: [] },
        },
      },
    });
    for (const threeDTool of ["select", "measure", "point-mask"] as const) {
      const resolved3D = resolveWorkbenchClassCreationTarget({
        project: purePointMask3D,
        stageKind: "3d",
        multimodalSurface: "3d",
        tool: "select",
        videoTool: "select",
        threeDTool,
      });
      expect(resolved3D.canCreateClass).toBe(true);
      expect(resolved3D.enabledUnits).toEqual(["point_mask_3d"]);
      expect(resolved3D.defaultTargetUnit).toBe("point_mask_3d");
    }
  });

  it("disables quick creation on 3D multimodal camera-2d when no 2D tool units are enabled, and resolves enabled 2D units otherwise", () => {
    const lidarWithout2D = makeProject({
      data_type: "lidar",
      type_key: "lidar",
      tool_bindings: {
        lidar_box_3d: {
          enabled: true,
          classes: [{ name: "vehicle", color: "#3b82f6", order: 0 }],
          attribute_schema: { fields: [] },
        },
      },
    });

    const disabledCam = resolveWorkbenchClassCreationTarget({
      project: lidarWithout2D,
      stageKind: "3d",
      multimodalSurface: "camera-2d",
      tool: "select",
      videoTool: "select",
      threeDTool: "box",
    });
    expect(disabledCam.canCreateClass).toBe(false);
    expect(disabledCam.enabledUnits).toEqual([]);
    expect(disabledCam.defaultTargetUnit).toBeNull();

    const lidarWithCamRegion = makeProject({
      data_type: "lidar",
      type_key: "lidar",
      tool_bindings: {
        lidar_box_3d: {
          enabled: true,
          classes: [{ name: "vehicle", color: "#3b82f6", order: 0 }],
          attribute_schema: { fields: [] },
        },
        region: {
          enabled: true,
          classes: [{ name: "lane_area", color: "#22c55e", order: 0 }],
          attribute_schema: { fields: [] },
        },
        polyline: {
          enabled: true,
          classes: [],
          attribute_schema: { fields: [] },
        },
      },
    });

    const camSelect = resolveWorkbenchClassCreationTarget({
      project: lidarWithCamRegion,
      stageKind: "3d",
      multimodalSurface: "camera-2d",
      tool: "select",
      videoTool: "select",
      threeDTool: "box",
    });
    expect(camSelect.canCreateClass).toBe(true);
    expect(camSelect.enabledUnits).toEqual(["region", "polyline"]);
    expect(camSelect.defaultTargetUnit).toBe("region");

    const camPolyline = resolveWorkbenchClassCreationTarget({
      project: lidarWithCamRegion,
      stageKind: "3d",
      multimodalSurface: "camera-2d",
      tool: "polyline",
      videoTool: "select",
      threeDTool: "box",
    });
    expect(camPolyline.defaultTargetUnit).toBe("polyline");
  });
});

describe("appendClassRowToProjectPayload", () => {
  it("appends a new class row while losslessly preserving attribute_schema, keypoint_schema, video_modes, alias_to, and disabled units", () => {
    const project = makeProject({
      data_type: "video",
      type_key: "video-track",
      tool_bindings: {
        bbox: {
          enabled: true,
          classes: [{ name: "car", color: "#0ea5e9", order: 0, alias: "automobile" }],
          attribute_schema: {
            fields: [{ key: "occluded", label: "遮挡", type: "boolean", required: true }],
          },
          video_modes: { box: false, track: true },
        },
        keypoint: {
          enabled: true,
          classes: [
            {
              name: "driver",
              order: 0,
              alias_to: { tool_unit_id: "bbox", class_name: "car" },
            },
          ],
          attribute_schema: { fields: [] },
          keypoint_schema: {
            nodes: [{ name: "head", sublabel: "头", color: "#ef4444" }],
            edges: [],
          },
          video_modes: { box: true, track: false },
        },
        region: {
          enabled: false,
          classes: [{ name: "legacy_zone", color: "#64748b", order: 0 }],
          attribute_schema: {
            fields: [{ key: "surface", label: "路面", type: "text" }],
          },
        },
      },
    });

    const payload = appendClassRowToProjectPayload(project, "bbox", {
      name: "cyclist",
      color: "#f97316",
      alias: "bike rider",
    });

    expect(payload.bbox).toEqual({
      enabled: true,
      classes: [
        { name: "car", color: "#0ea5e9", order: 0, alias: "automobile" },
        { name: "cyclist", color: "#f97316", order: 1, alias: "bike rider" },
      ],
      attribute_schema: {
        fields: [{ key: "occluded", label: "遮挡", type: "boolean", required: true }],
      },
      video_modes: { box: false, track: true },
    });
    expect(payload.keypoint).toEqual({
      enabled: true,
      classes: [
        {
          name: "driver",
          order: 0,
          alias_to: { tool_unit_id: "bbox", class_name: "car" },
        },
      ],
      attribute_schema: { fields: [] },
      keypoint_schema: {
        nodes: [{ name: "head", sublabel: "头", color: "#ef4444" }],
        edges: [],
      },
      video_modes: { box: true, track: false },
    });
    expect(payload.region).toEqual({
      enabled: false,
      classes: [{ name: "legacy_zone", color: "#64748b", order: 0 }],
      attribute_schema: {
        fields: [{ key: "surface", label: "路面", type: "text" }],
      },
    });
  });
});

describe("useWorkbenchClassCreation + ClassEditModal integration", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  function createTestQueryClient() {
    return new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
  }

  function Harness(
    props: Omit<
      UseWorkbenchClassCreationParams,
      "activeClass" | "setActiveClass" | "continuousCreation" | "setContinuousCreation"
    > & {
      initialActiveClass?: string;
      initialContinuousCreation?: ContinuousImageCreation | null;
      onStateSnapshot?: (snap: {
        activeClass: string;
        continuousCreation: ContinuousImageCreation | null;
      }) => void;
    },
  ) {
    const {
      initialActiveClass = "",
      initialContinuousCreation = null,
      onStateSnapshot,
      ...rest
    } = props;
    const [activeClass, setActiveClassState] = useState(initialActiveClass);
    const [continuousCreation, setContinuousCreationState] =
      useState<ContinuousImageCreation | null>(initialContinuousCreation);
    const setActiveClass = (cls: string) => {
      setActiveClassState(cls);
      onStateSnapshot?.({ activeClass: cls, continuousCreation });
    };
    const setContinuousCreation = (next: ContinuousImageCreation | null) => {
      setContinuousCreationState(next);
      onStateSnapshot?.({ activeClass, continuousCreation: next });
    };
    const creation = useWorkbenchClassCreation({
      ...rest,
      activeClass,
      continuousCreation,
      setActiveClass,
      setContinuousCreation,
    });
    return (
      <div>
        <span data-testid="active-class">{activeClass}</span>
        <span data-testid="continuous-class">{continuousCreation?.className ?? ""}</span>
        {creation.canCreateClass && creation.openCreateClassModal && (
          <button
            type="button"
            data-testid="class-palette-create-btn"
            onClick={(e) => creation.openCreateClassModal?.(e.currentTarget)}
          >
            打开新增类别
          </button>
        )}
        {creation.modalProps && <ClassEditModal {...creation.modalProps} />}
      </div>
    );
  }

  function wrap(qc: QueryClient, ui: ReactNode) {
    return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>;
  }

  it("keeps draft hint in Project Settings ClassEditor while showing immediate-save hint and readonly single unit in Workbench", async () => {
    const user = userEvent.setup();
    const qc = createTestQueryClient();

    const { unmount } = render(
      wrap(qc, <ClassEditor value={[{ name: "car", color: "#0ea5e9" }]} onChange={vi.fn()} />),
    );
    await user.click(screen.getByRole("button", { name: "新增类别" }));
    expect(
      screen.getByText("同一工具下的类别名称不可重复，添加后点击页面底部「保存更改」生效。"),
    ).toBeInTheDocument();
    expect(screen.queryByText("目标工具")).not.toBeInTheDocument();
    unmount();

    const videoProject = makeProject({
      data_type: "video",
      type_key: "video-track",
      tool_bindings: {
        bbox: {
          enabled: true,
          classes: [{ name: "car", color: "#0ea5e9", order: 0 }],
          attribute_schema: { fields: [] },
        },
      },
    });
    render(
      wrap(
        qc,
        <Harness
          routeId="PRJ-001"
          projectId="proj-1"
          currentProject={videoProject}
          isOwner={true}
          stageKind="video"
          tool="select"
          videoTool="track"
          threeDTool="select"
          classPickable={false}
          initialActiveClass="car"
        />,
      ),
    );

    await user.click(screen.getByTestId("class-palette-create-btn"));
    expect(
      screen.getByText("同一工具下的类别名称不可重复，添加后立即保存到当前项目。"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("class-edit-target-unit-readonly")).toHaveTextContent(
      "矩形框 / 轨迹",
    );
    expect(screen.queryByRole("combobox", { name: "目标工具" })).not.toBeInTheDocument();
    expect(screen.getByText("已有类别（1）：car")).toBeInTheDocument();
  });

  it("switches target tool in Select, updates duplicate validation & existing list, syncs setQueryData, emits Toast, and auto-selects when appropriate", async () => {
    const user = userEvent.setup();
    const qc = createTestQueryClient();
    const toastSpy = vi.fn();
    useToastStore.setState({ push: toastSpy });

    const multiProject = makeProject({
      tool_bindings: {
        bbox: {
          enabled: true,
          classes: [{ name: "car", color: "#0ea5e9", order: 0 }],
          attribute_schema: {
            fields: [{ key: "color", label: "颜色", type: "text" }],
          },
        },
        region: {
          enabled: true,
          classes: [{ name: "road", color: "#22c55e", order: 0 }],
          attribute_schema: { fields: [] },
        },
      },
    });
    qc.setQueryData(["project", "proj-1"], multiProject);
    qc.setQueryData(["project", "PRJ-001"], multiProject);

    const updateSpy = vi
      .spyOn(projectsApi, "update")
      .mockImplementation(async (_id: string, payload: ProjectUpdatePayload) => ({
        ...multiProject,
        classes: ["car", "road"],
        classes_config: {
          car: { color: "#0ea5e9", order: 0 },
          road: { color: "#22c55e", order: 1 },
        },
        tool_bindings: payload.tool_bindings ?? multiProject.tool_bindings,
      }));

    render(
      wrap(
        qc,
        <Harness
          routeId="PRJ-001"
          projectId="proj-1"
          currentProject={multiProject}
          isOwner={true}
          stageKind="image"
          tool="box"
          videoTool="select"
          threeDTool="select"
          classPickable={false}
          initialActiveClass=""
        />,
      ),
    );

    await user.click(screen.getByTestId("class-palette-create-btn"));
    const unitSelect = screen.getByRole("combobox", { name: "目标工具" });
    expect(unitSelect).toHaveTextContent("矩形框 (bbox)");
    expect(screen.getByText("已有类别（1）：car")).toBeInTheDocument();

    const nameInput = screen.getByLabelText("类别名称");
    await user.type(nameInput, "car");
    await user.click(screen.getByRole("button", { name: "添加类别" }));
    expect(screen.getByRole("alert")).toHaveTextContent("当前工具中已存在「car」");
    expect(updateSpy).not.toHaveBeenCalled();

    await user.click(unitSelect);
    await user.click(screen.getByRole("option", { name: "区域 (polygon + mask)" }));
    expect(unitSelect).toHaveTextContent("区域 (polygon + mask)");
    expect(screen.getByText("已有类别（1）：road")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await user.clear(nameInput);
    await user.type(nameInput, "road");
    await user.click(screen.getByRole("button", { name: "添加类别" }));
    expect(screen.getByRole("alert")).toHaveTextContent("当前工具中已存在「road」");

    await user.clear(nameInput);
    await user.type(nameInput, "car");
    await user.click(screen.getByRole("button", { name: "添加类别" }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledTimes(1);
    });
    const sentBindings = updateSpy.mock.calls[0][1].tool_bindings;
    expect(sentBindings?.region?.classes?.map((c) => c.name)).toEqual(["road", "car"]);
    expect(sentBindings?.bbox?.attribute_schema?.fields).toEqual([
      { key: "color", label: "颜色", type: "text" },
    ]);

    const cachedById = qc.getQueryData<ProjectResponse>(["project", "proj-1"]);
    const cachedByRoute = qc.getQueryData<ProjectResponse>(["project", "PRJ-001"]);
    expect(cachedById?.tool_bindings?.region?.classes?.map((c) => c.name)).toEqual(["road", "car"]);
    expect(cachedByRoute?.tool_bindings?.region?.classes?.map((c) => c.name)).toEqual([
      "road",
      "car",
    ]);
    expect(toastSpy).toHaveBeenCalledWith({
      msg: "已添加类别「car」",
      kind: "success",
    });
    expect(screen.getByTestId("active-class")).toHaveTextContent("car");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("auto-selects new class when classPickable is true (including continuousCreation) and preserves non-empty activeClass when classPickable is false", async () => {
    const user = userEvent.setup();
    const qc = createTestQueryClient();
    const project = makeProject();

    vi.spyOn(projectsApi, "update").mockImplementation(async (_id, payload) => ({
      ...project,
      tool_bindings: payload.tool_bindings ?? project.tool_bindings,
    }));

    const { unmount } = render(
      wrap(
        qc,
        <Harness
          routeId="proj-1"
          projectId="proj-1"
          currentProject={project}
          isOwner={true}
          stageKind="image"
          tool="box"
          videoTool="select"
          threeDTool="select"
          classPickable={true}
          initialActiveClass="car"
          initialContinuousCreation={{
            projectId: "proj-1",
            tool: "box",
            toolUnitId: "bbox",
            className: "car",
          }}
        />,
      ),
    );

    await user.click(screen.getByTestId("class-palette-create-btn"));
    await user.type(screen.getByLabelText("类别名称"), "bus");
    await user.click(screen.getByRole("button", { name: "添加类别" }));

    await waitFor(() => {
      expect(screen.getByTestId("active-class")).toHaveTextContent("bus");
      expect(screen.getByTestId("continuous-class")).toHaveTextContent("bus");
    });
    unmount();

    render(
      wrap(
        qc,
        <Harness
          routeId="proj-1"
          projectId="proj-1"
          currentProject={project}
          isOwner={true}
          stageKind="video"
          tool="select"
          videoTool="track"
          threeDTool="select"
          classPickable={false}
          initialActiveClass="car"
        />,
      ),
    );

    await user.click(screen.getByTestId("class-palette-create-btn"));
    await user.type(screen.getByLabelText("类别名称"), "truck");
    await user.click(screen.getByRole("button", { name: "添加类别" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("active-class")).toHaveTextContent("car");
  });

  it("prevents duplicate submissions while pending and retains modal input with error alert when PATCH fails", async () => {
    const user = userEvent.setup();
    const qc = createTestQueryClient();
    const project = makeProject();

    let rejectFirst!: (reason?: unknown) => void;
    const updateSpy = vi.spyOn(projectsApi, "update").mockImplementation(
      () =>
        new Promise<ProjectResponse>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );

    render(
      wrap(
        qc,
        <Harness
          routeId="proj-1"
          projectId="proj-1"
          currentProject={project}
          isOwner={true}
          stageKind="image"
          tool="box"
          videoTool="select"
          threeDTool="select"
          classPickable={false}
          initialActiveClass="car"
        />,
      ),
    );

    await user.click(screen.getByTestId("class-palette-create-btn"));
    const nameInput = screen.getByLabelText("类别名称");
    const aliasInput = screen.getByLabelText("英文别名");
    await user.type(nameInput, "excavator");
    await user.type(aliasInput, "digger");
    await user.click(screen.getByRole("button", { name: "添加类别" }));

    expect(screen.getByRole("button", { name: "保存中…" })).toBeDisabled();
    expect(updateSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectFirst(new Error("网络超时：保存项目配置失败"));
    });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("网络超时：保存项目配置失败");
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByLabelText("类别名称")).toHaveValue("excavator");
    expect(screen.getByLabelText("英文别名")).toHaveValue("digger");
  });

  it("hides creation capability when isOwner is false", () => {
    const qc = createTestQueryClient();
    const project = makeProject();
    const { result } = renderHook(
      () =>
        useWorkbenchClassCreation({
          routeId: "proj-1",
          projectId: "proj-1",
          currentProject: project,
          isOwner: false,
          stageKind: "image",
          tool: "box",
          videoTool: "select",
          threeDTool: "select",
          activeClass: "",
          classPickable: false,
          continuousCreation: null,
          setActiveClass: vi.fn(),
          setContinuousCreation: vi.fn(),
        }),
      {
        wrapper: ({ children }) => wrap(qc, children),
      },
    );

    expect(result.current.canCreateClass).toBe(false);
    expect(result.current.openCreateClassModal).toBeUndefined();
    expect(result.current.modalProps).toBeUndefined();
  });
});
