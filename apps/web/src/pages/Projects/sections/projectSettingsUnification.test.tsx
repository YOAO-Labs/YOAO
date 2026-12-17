import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BatchResponse } from "@/api/batches";
import type { ProjectResponse } from "@/api/projects";
import {
  getProjectSettingsNavigation,
  projectSettingsSectionUrl,
} from "../projectSettingsNavigation";
import { ProjectSettingsRoute } from "../ProjectSettingsRoute";
import { BatchesKanbanView } from "./BatchesKanbanView";
import { ClassEditor } from "./ClassEditor";
import { ClassesSection } from "./ClassesSection";
import { DangerSection } from "./DangerSection";
import { GeneralSection } from "./GeneralSection";
import { ProjectReadinessSection } from "./ProjectReadinessSection";
import { RenderingConfigSection } from "./RenderingConfigSection";
import { VideoSamplingSection } from "./VideoSamplingSection";
import { useProjectToolBindings } from "./useProjectToolBindings";

const mockMutate = vi.fn();
const mockReset = vi.fn();
const mockUpdateReturn = {
  mutate: mockMutate,
  mutateAsync: vi.fn(),
  reset: mockReset,
  isPending: false,
  isError: false,
  error: null as Error | null,
};
const mockReadinessRefetch = vi.fn();
let lastReadinessOptions: { paused?: boolean } | undefined;

vi.mock("@/api/mlCapabilities", () => ({
  useCapabilityInstances: () => ({ data: [] }),
}));

vi.mock("@/hooks/useProjects", () => ({
  useUpdateProject: () => mockUpdateReturn,
  useRenameClass: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteProject: () => ({ mutate: vi.fn(), isPending: false }),
  useTransferProject: () => ({ mutate: vi.fn(), isPending: false }),
  useProjectReadiness: (_id: string | undefined, opts?: { paused?: boolean }) => {
    lastReadinessOptions = opts;
    return {
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockReadinessRefetch,
      data: {
        classes_ready: true,
        guide_ready: false,
        linked_dataset_count: 1,
        dataset_item_count: 10,
        linked_task_count: 10,
        task_count: 10,
        task_creation_active_jobs: 0,
        latest_task_creation_status: "completed",
        batch_count: 1,
        nonempty_batch_count: 1,
        activated_batch_count: 1,
        assigned_batch_count: 1,
        active_annotator_count: 1,
        active_reviewer_count: 1,
      },
    };
  },
}));

function makeProject(overrides: Partial<ProjectResponse> = {}): ProjectResponse {
  return {
    id: "proj-1",
    display_id: "PROJ-1",
    name: "测试项目",
    status: "in_progress",
    type_key: "video-track",
    type_label: "视频追踪",
    data_type: "video",
    scene_mode: false,
    classes: ["tractor"],
    classes_config: {},
    attribute_schema: { fields: [] },
    tool_bindings: {
      bbox: {
        enabled: true,
        classes: [{ name: "tractor", color: "#2563eb", order: 0 }],
        attribute_schema: { fields: [] },
      },
      region: {
        enabled: true,
        classes: [{ name: "tractor", color: "#2563eb", order: 0 }],
        attribute_schema: { fields: [] },
      },
    },
    total_tasks: 10,
    completed_tasks: 4,
    in_progress_tasks: 2,
    review_tasks: 1,
    ai_completed_tasks: 1,
    ai_enabled: false,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  } as ProjectResponse;
}

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={qc}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  mockMutate.mockReset();
  mockReset.mockReset();
  mockReadinessRefetch.mockReset();
  mockUpdateReturn.isPending = false;
  mockUpdateReturn.isError = false;
  mockUpdateReturn.error = null;
  lastReadinessOptions = undefined;
});

describe("useProjectToolBindings draft integrity", () => {
  it("preserves dirty drafts across background refetches and keeps confirmed rename after discard", () => {
    const initialProject = makeProject();
    const { result, rerender } = renderHook(({ proj }) => useProjectToolBindings(proj), {
      initialProps: { proj: initialProject },
    });

    act(() => {
      result.current.setBindings((prev) => ({
        ...prev,
        bbox: {
          ...prev.bbox!,
          classRows: [...prev.bbox!.classRows, { name: "trailer", color: "#16a34a" }],
        },
      }));
    });
    expect(result.current.dirty).toBe(true);

    rerender({ proj: makeProject() });
    expect(result.current.bindings.bbox?.classRows.map((r) => r.name)).toEqual([
      "tractor",
      "trailer",
    ]);

    act(() => {
      result.current.applyConfirmedRename(new Set(["bbox", "region"]), "tractor", "heavy_tractor");
    });
    act(() => {
      result.current.discardDraft();
    });

    expect(result.current.bindings.bbox?.classRows.map((r) => r.name)).toEqual(["heavy_tractor"]);
    expect(result.current.bindings.region?.classRows.map((r) => r.name)).toEqual(["heavy_tractor"]);
    expect(result.current.dirty).toBe(false);
  });
});

describe("VideoSamplingSection staged collaboration draft", () => {
  it("does not prematurely submit when enabling collaboration and saves staged overlap_frames once", async () => {
    const user = userEvent.setup();
    render(wrap(<VideoSamplingSection project={makeProject()} />));

    await user.click(screen.getByRole("switch", { name: "启用分段重叠协同" }));
    expect(mockMutate).not.toHaveBeenCalled();

    const overlapInput = screen.getByLabelText("相邻重叠帧数");
    await user.clear(overlapInput);
    await user.type(overlapInput, "24");
    expect(mockMutate).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "保存更改" }));
    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0][0]).toEqual({
      video_sampling: { mode: "none" },
      video_collaboration: { enabled: true, overlap_frames: 24 },
    });
  });

  it("switches sampling mode via radio cards and promotes SettingsSaveBar to sticky when dirty", async () => {
    const user = userEvent.setup();
    render(wrap(<VideoSamplingSection project={makeProject()} />));

    const saveBar = screen.getByTestId("settings-save-bar");
    expect(saveBar).toHaveAttribute("data-sticky", "false");

    const stepCard = screen.getByRole("radio", { name: /按固定帧间隔/ });
    await user.click(stepCard);

    expect(saveBar).toHaveAttribute("data-sticky", "true");
    const stepInput = screen.getByLabelText("帧间隔（整数，≥ 1）");
    await user.clear(stepInput);
    await user.type(stepInput, "5");

    await user.click(screen.getByRole("button", { name: "保存更改" }));
    expect(mockMutate).toHaveBeenCalledWith(
      {
        video_sampling: { mode: "step", frame_step: 5 },
        video_collaboration: { enabled: false, overlap_frames: 0 },
      },
      expect.any(Object),
    );
  });
});

describe("RenderingConfigSection staged error recovery", () => {
  it("keeps draft dirty and surfaces recoverable alert when server mutation fails", () => {
    mockUpdateReturn.isError = true;
    mockUpdateReturn.error = new Error("网络异常");
    render(wrap(<RenderingConfigSection project={makeProject()} />));

    expect(screen.getByRole("alert")).toHaveTextContent("网络异常");
    expect(screen.getByRole("button", { name: "重试保存" })).toBeInTheDocument();
  });
});

describe("BatchesKanbanView single-pointer transition menu", () => {
  it("allows transitioning a batch without dragging", async () => {
    const user = userEvent.setup();
    const onTransition = vi.fn();
    const item = {
      id: "b1",
      project_id: "p1",
      dataset_id: null,
      display_id: "B-1",
      name: "批次一",
      description: "",
      status: "active",
      priority: 50,
      deadline: null,
      assigned_user_ids: [],
      annotator_id: null,
      reviewer_id: null,
      annotator: null,
      reviewer: null,
      total_tasks: 10,
      completed_tasks: 2,
      review_tasks: 0,
      approved_tasks: 0,
      rejected_tasks: 0,
      progress_pct: 20,
      created_by: null,
      created_at: "",
      updated_at: null,
      review_feedback: null,
      reviewed_at: null,
      reviewed_by: null,
      admin_locked: false,
      admin_lock_reason: null,
      admin_locked_at: null,
      admin_locked_by: null,
    } as BatchResponse;

    render(wrap(<BatchesKanbanView batches={[item]} isOwner={true} onTransition={onTransition} />));
    await user.click(screen.getByRole("button", { name: "流转批次 B-1" }));
    await user.click(await screen.findByRole("menuitem", { name: "移至「标注中」" }));
    expect(onTransition).toHaveBeenCalledWith(item, "annotating");
  });
});

describe("ProjectReadinessSection links and pause control", () => {
  it("renders real links and pauses auto-refresh on toggle", async () => {
    const user = userEvent.setup();
    render(wrap(<ProjectReadinessSection project={makeProject()} />));

    const classesLink = screen.getByTestId("readiness-item-classes");
    expect(classesLink.tagName).toBe("A");
    expect(classesLink).toHaveAttribute("href", "/projects/proj-1/settings/classes");

    expect(lastReadinessOptions?.paused).toBe(false);
    await user.click(screen.getByRole("button", { name: "暂停自动刷新" }));
    expect(lastReadinessOptions?.paused).toBe(true);
    expect(screen.getByRole("button", { name: "恢复自动刷新" })).toBeInTheDocument();
  });
});

describe("DangerSection labeled confirmation gate", () => {
  it("binds input label and unlocks permanent delete only on exact project name", async () => {
    const user = userEvent.setup();
    render(wrap(<DangerSection project={makeProject({ name: "核心数据集项目" })} />));

    await user.click(screen.getByRole("button", { name: "删除此项目" }));
    const confirmInput = screen.getByLabelText("项目名称确认");
    const deleteBtn = screen.getByRole("button", { name: "永久删除" });
    expect(deleteBtn).toBeDisabled();

    await user.type(confirmInput, "核心数据集项目");
    expect(deleteBtn).toBeEnabled();
  });
});

describe("GeneralSection folds Owner and Danger into 基本信息", () => {
  it("removes owner/danger from sidebar navigation and maps legacy links to general", () => {
    const proj = makeProject();
    const nav = getProjectSettingsNavigation(proj, true, "?section=owner");
    expect(nav.sections.map((s) => s.key)).not.toContain("owner");
    expect(nav.sections.map((s) => s.key)).not.toContain("danger");
    expect(nav.selected.key).toBe("general");

    const dangerLink = getProjectSettingsNavigation(proj, true, "?section=danger");
    expect(dangerLink.selected.key).toBe("general");

    expect(
      getProjectSettingsNavigation(proj, true, "", "/projects/proj-1/settings/members").selected
        .key,
    ).toBe("members");
    expect(
      getProjectSettingsNavigation(proj, true, "", "/projects/proj-1/settings/attributes").selected
        .key,
    ).toBe("classes");
    expect(projectSettingsSectionUrl("proj-1", "batches")).toBe(
      "/projects/proj-1/settings/batches",
    );
  });

  it("redirects legacy /projects/:id/settings?section= URLs to independent section paths", () => {
    function Echo() {
      const loc = useLocation();
      return <output data-testid="loc">{`${loc.pathname}${loc.search}${loc.hash}`}</output>;
    }
    const { unmount } = render(
      <MemoryRouter initialEntries={["/projects/proj-1/settings?section=members&q=alice#row-1"]}>
        <Routes>
          <Route path="/projects/:id/settings" element={<ProjectSettingsRoute />} />
          <Route path="/projects/:id/settings/:section" element={<Echo />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("loc")).toHaveTextContent(
      "/projects/proj-1/settings/members?q=alice#row-1",
    );
    unmount();

    render(
      <MemoryRouter initialEntries={["/projects/proj-1/settings?section=owner"]}>
        <Routes>
          <Route path="/projects/:id/settings" element={<ProjectSettingsRoute />} />
          <Route path="/projects/:id/settings/:section" element={<Echo />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("loc")).toHaveTextContent("/projects/proj-1/settings/general");
  });

  it("renders owner and danger sections inside GeneralSection and gates transfer by permission", () => {
    const proj = makeProject({ owner_name: "张超管" });
    const { rerender } = render(wrap(<GeneralSection project={proj} canChangeOwner={false} />));
    expect(screen.getByText("张超管")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "转移负责人" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "删除此项目" })).toBeInTheDocument();

    rerender(wrap(<GeneralSection project={proj} canChangeOwner={true} />));
    expect(screen.getByRole("button", { name: "转移负责人" })).toBeInTheDocument();
  });
});

describe("ClassEditor modal creation aligned with AttributeSchemaEditor", () => {
  it("opens a modal from 新增类别, appends a new class row, and blocks duplicate names", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      wrap(<ClassEditor value={[{ name: "tractor", color: "#2563eb" }]} onChange={onChange} />),
    );

    await user.click(screen.getByRole("button", { name: "新增类别" }));
    const nameInput = screen.getByLabelText("类别名称");

    await user.type(nameInput, "tractor");
    await user.click(screen.getByRole("button", { name: "添加类别" }));
    expect(screen.getByRole("alert")).toHaveTextContent("tractor");
    expect(onChange).not.toHaveBeenCalled();

    await user.clear(nameInput);
    await user.type(nameInput, "harvester");
    await user.type(screen.getByLabelText("英文别名"), "Combine Harvester");
    await user.click(screen.getByRole("button", { name: "添加类别" }));

    expect(onChange).toHaveBeenCalledTimes(1);
    const nextRows = onChange.mock.calls[0][0];
    expect(nextRows).toHaveLength(2);
    expect(nextRows[1]).toMatchObject({
      name: "harvester",
      alias: "combine harvester",
    });
    expect(nextRows[1].color).toMatch(/^#[0-9a-f]{6}$/i);
  });
});

describe("LiDAR tool configuration", () => {
  const lidar = {
    data_type: "lidar",
    type_key: "lidar",
    tool_bindings: {
      lidar_box_3d: { enabled: true, classes: [{ name: "car" }] },
      bbox: { enabled: true, classes: [{ name: "pedestrian" }] },
    },
  };

  it("saves independent 3D and camera modes for a scene project", async () => {
    const user = userEvent.setup();
    const project = makeProject({ ...lidar, scene_mode: true });
    render(wrap(<ClassesSection project={project} />));

    await user.click(screen.getByRole("radio", { name: "仅单帧" }));
    await user.click(screen.getByRole("tab", { name: /矩形框/ }));
    await user.click(screen.getByRole("radio", { name: "仅轨迹" }));
    await user.click(screen.getByRole("button", { name: "保存更改" }));

    expect(mockMutate.mock.calls[0][0].tool_bindings).toMatchObject({
      lidar_box_3d: { video_modes: { box: true, track: false } },
      bbox: { video_modes: { box: false, track: true } },
    });
  });

  it("explains why tracking is unavailable outside scene mode", () => {
    render(wrap(<ClassesSection project={makeProject({ ...lidar, scene_mode: false })} />));
    expect(screen.queryByRole("radio", { name: "仅轨迹" })).not.toBeInTheDocument();
    expect(screen.getByText(/需要 Scene 模式/)).toBeVisible();
  });
});

describe("ClassesSection collapsible headers", () => {
  it("starts expanded and toggles 类别 and 对象属性 sections independently", async () => {
    const user = userEvent.setup();
    render(wrap(<ClassesSection project={makeProject()} />));

    const classesTrigger = within(
      screen.getByRole("heading", { level: 2, name: /^类别/ }),
    ).getByRole("button");
    const attributesTrigger = within(
      screen.getByRole("heading", { level: 2, name: /^对象属性/ }),
    ).getByRole("button");

    expect(classesTrigger).toHaveAttribute("aria-expanded", "true");
    expect(attributesTrigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "新增类别" })).toBeVisible();
    expect(screen.getByRole("button", { name: "新增属性" })).toBeVisible();

    await user.click(classesTrigger);
    expect(classesTrigger).toHaveAttribute("aria-expanded", "false");
    expect(attributesTrigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "新增属性" })).toBeVisible();

    await user.click(attributesTrigger);
    expect(attributesTrigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: "导入 JSON" })).toBeVisible();
    expect(screen.getByRole("button", { name: "导出 JSON" })).toBeVisible();

    await user.click(classesTrigger);
    expect(classesTrigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "新增类别" })).toBeVisible();
  });
});
