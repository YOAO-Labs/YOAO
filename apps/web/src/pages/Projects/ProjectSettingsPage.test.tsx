import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectResponse } from "@/api/projects";
import { server } from "@/mocks/server";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import { renderWithProviders } from "@/test/renderWithProviders";

vi.mock("./sections/GeneralSection", () => ({
  GeneralSection: () => <div>general-section</div>,
}));
vi.mock("./sections/MembersSection", () => ({
  MembersSection: () => <div>members-section</div>,
}));
vi.mock("./sections/OwnerSection", () => ({
  OwnerSection: () => <div>owner-section</div>,
}));
vi.mock("./sections/DangerSection", () => ({
  DangerSection: () => <div>danger-section</div>,
}));
vi.mock("./sections/ClassesSection", () => ({
  ClassesSection: () => <div>classes-section</div>,
}));
vi.mock("./sections/DatasetsSection", () => ({
  DatasetsSection: () => <div>datasets-section</div>,
}));
vi.mock("./sections/MlBackendsSection", () => ({
  MlBackendsSection: () => <div>ml-backends-section</div>,
}));
vi.mock("./sections/RenderingConfigSection", () => ({
  RenderingConfigSection: () => <div>rendering-section</div>,
}));
vi.mock("./sections/AnnotationGuideSection", () => ({
  AnnotationGuideSection: () => <div>annotation-guide-section</div>,
}));
vi.mock("./sections/ProjectReadinessSection", () => ({
  ProjectReadinessSection: () => <div>project-readiness-section</div>,
}));

import { ProjectSettingsPage } from "./ProjectSettingsPage";

const OWNER_ID = "owner-1";

function projectResponse(overrides: Partial<ProjectResponse>): ProjectResponse {
  return {
    id: "p-image",
    name: "Image Project",
    display_id: "P-IMAGE",
    owner_id: OWNER_ID,
    type_label: "图像检测",
    type_key: "image-det",
    data_type: "image",
    status: "in_progress",
    ...overrides,
  } as unknown as ProjectResponse;
}

function installProjectApi(project: ProjectResponse) {
  server.use(http.get("*/api/v1/projects/:projectId", () => HttpResponse.json(project)));
}

function LocationProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="location">{location.pathname + location.search}</output>
      <button onClick={() => navigate(-1)}>浏览器后退</button>
    </>
  );
}

function renderSettingsPage(path: string | string[]) {
  return renderWithProviders(
    <Routes>
      <Route path="/projects/:id/settings" element={<ProjectSettingsPage />} />
      <Route path="/projects/:id/annotate" element={<div>workbench-target</div>} />
      <Route path="/dashboard" element={<div>dashboard</div>} />
      <Route path="/unauthorized" element={<div>unauthorized</div>} />
    </Routes>,
    { initialEntries: typeof path === "string" ? [path] : path, children: <LocationProbe /> },
  );
}

beforeEach(() => {
  seedAuthUser(createTestUser({ id: OWNER_ID, role: "project_admin" }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetAuthUser();
});

describe("ProjectSettingsPage", () => {
  it("shows the workbench entry for video projects", async () => {
    installProjectApi(
      projectResponse({
        id: "p-video",
        name: "Video Project",
        display_id: "P-VIDEO",
        type_label: "视频项目",
        type_key: "video-track",
        data_type: "video",
      }),
    );

    renderSettingsPage("/projects/p-video/settings");

    fireEvent.click(await screen.findByRole("button", { name: /打开工作台/ }));

    expect(screen.getByText("workbench-target")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/projects/p-video/annotate?returnTo=%2Fprojects%2Fp-video%2Fsettings",
    );
  });

  it("opens the owner's batch management panel for the current project", async () => {
    installProjectApi(projectResponse({}));
    server.use(
      http.get("*/api/v1/projects/p-image/batches", () => HttpResponse.json([])),
      http.get("*/api/v1/projects/p-image/batches/unclassified-count", () =>
        HttpResponse.json({ count: 7 }),
      ),
    );
    renderSettingsPage("/projects/p-image/settings");

    fireEvent.click(await screen.findByRole("tab", { name: "批次管理" }));
    expect(await screen.findByRole("heading", { name: "批次管理" })).toBeVisible();
    expect((await screen.findByText("未归类任务")).parentElement).toHaveTextContent(
      "7 个 未归类任务",
    );
    expect(screen.getByRole("button", { name: "创建批次" })).toBeEnabled();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/projects/p-image/settings?section=batches",
    );
  });

  it("shows the workbench entry for point cloud projects", async () => {
    installProjectApi(
      projectResponse({
        id: "p-lidar",
        name: "Point Cloud Project",
        display_id: "P-LIDAR",
        type_label: "3D 点云",
        type_key: "lidar",
        data_type: "lidar",
      }),
    );

    renderSettingsPage("/projects/p-lidar/settings");

    fireEvent.click(await screen.findByRole("button", { name: /打开工作台/ }));

    expect(screen.getByText("workbench-target")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/projects/p-lidar/annotate?returnTo=%2Fprojects%2Fp-lidar%2Fsettings",
    );
  });

  it("keeps an unsaved video form when moving focus and replaces the section on activation", async () => {
    const actor = userEvent.setup();
    installProjectApi(
      projectResponse({
        id: "p-video",
        data_type: "video",
        video_sampling: { mode: "fps", target_fps: 10 },
      }),
    );
    const entry = "/projects/p-video/settings?section=video-sampling&from=queue";
    renderSettingsPage(["/dashboard?view=list", entry]);

    const sampling = await screen.findByRole("tab", { name: "视频采样", selected: true });
    const fps = screen.getByRole("spinbutton", { name: /目标 fps/ });
    await actor.clear(fps);
    await actor.type(fps, "0");
    act(() => sampling.focus());
    await actor.keyboard("{ArrowLeft}");
    expect(sampling).toHaveFocus();
    await actor.keyboard("{ArrowUp}");
    const rendering = screen.getByRole("tab", { name: "工作台规范", selected: false });
    expect(rendering).toHaveFocus();
    expect(screen.getByRole("tabpanel", { name: "视频采样" })).toBeVisible();
    expect(screen.getByRole("spinbutton", { name: /目标 fps/ })).toHaveValue(0);
    expect(screen.getByTestId("location")).toHaveTextContent(entry);

    await actor.keyboard("{Enter}");
    const panel = screen.getByRole("tabpanel", { name: "工作台规范" });
    expect(panel).toHaveTextContent("rendering-section");
    expect(rendering).toHaveAttribute("aria-controls", panel.id);
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/projects/p-video/settings?section=rendering&from=queue",
    );
    await actor.click(screen.getByRole("button", { name: "浏览器后退" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/dashboard?view=list");
  });

  it("opens old attributes links without rewriting them and uses horizontal arrows on narrow screens", async () => {
    const media = window.matchMedia("(width < 48rem)");
    vi.spyOn(window, "matchMedia").mockReturnValue({ ...media, matches: true });
    const actor = userEvent.setup();
    installProjectApi(projectResponse({}));
    const entry = "/projects/p-image/settings?section=attributes";
    renderSettingsPage(entry);

    const classes = await screen.findByRole("tab", { name: "类别与属性", selected: true });
    expect(screen.getByRole("tabpanel", { name: "类别与属性" })).toHaveTextContent(
      "classes-section",
    );
    act(() => classes.focus());
    await actor.keyboard("{ArrowDown}");
    expect(classes).toHaveFocus();
    await actor.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "成员管理", selected: false })).toHaveFocus();
    expect(screen.getByTestId("location")).toHaveTextContent(entry);
    await actor.keyboard(" ");
    expect(screen.getByRole("tabpanel", { name: "成员管理" })).toHaveTextContent("members-section");
  });

  it.each(["owner", "video-sampling"])(
    "opens basic settings for an unavailable %s link",
    async (section) => {
      installProjectApi(projectResponse({}));
      const entry = `/projects/p-image/settings?section=${section}`;
      renderSettingsPage(entry);

      expect(await screen.findByRole("tabpanel", { name: "基本信息" })).toHaveTextContent(
        "general-section",
      );
      expect(screen.queryByRole("tab", { name: "负责人" })).not.toBeInTheDocument();
      expect(screen.queryByRole("tab", { name: "视频采样" })).not.toBeInTheDocument();
      expect(screen.getByTestId("location")).toHaveTextContent(entry);
    },
  );

  it("opens the owner section for a super admin who does not own the project", async () => {
    installProjectApi(projectResponse({}));
    seedAuthUser(createTestUser({ id: "super-2", role: "super_admin" }));
    renderSettingsPage("/projects/p-image/settings?section=owner");

    expect(await screen.findByRole("tab", { name: "负责人", selected: true })).toBeVisible();
    expect(screen.getByRole("tabpanel", { name: "负责人" })).toHaveTextContent("owner-section");
  });

  it("keeps a non-owner employee out of project settings", async () => {
    installProjectApi(projectResponse({ id: "p-image", display_id: "P-IMAGE" }));
    seedAuthUser(createTestUser({ id: "employee-2", role: "employee" }));

    renderSettingsPage("/projects/p-image/settings");

    expect(await screen.findByText("unauthorized")).toBeInTheDocument();
  });
});
