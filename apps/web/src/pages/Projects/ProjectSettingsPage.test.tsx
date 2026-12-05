import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectAccessResponse, ProjectResponse } from "@/api/projects";
import { ProjectContextNav } from "@/components/shell/ProjectContextNav";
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

function installProjectApi(project: ProjectResponse, access?: Partial<ProjectAccessResponse>) {
  server.use(
    http.get("*/api/v1/projects/:projectId", () => HttpResponse.json(project)),
    http.get("*/api/v1/projects/:projectId/access", () =>
      HttpResponse.json({
        project_id: project.id,
        user_id: OWNER_ID,
        platform_role: "project_admin",
        access_kind: "owner",
        capabilities: ["project.read", "project.manage", "annotation.write", "review.write"],
        ...access,
      } satisfies ProjectAccessResponse),
    ),
  );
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

function SettingsWithNav() {
  const { id = "" } = useParams();
  return (
    <>
      <ProjectContextNav projectId={id} />
      <main>
        <ProjectSettingsPage />
      </main>
    </>
  );
}

function renderSettingsPage(path: string | string[]) {
  return renderWithProviders(
    <Routes>
      <Route path="/projects/:id/settings" element={<SettingsWithNav />} />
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
  it("retries a temporary project read failure without leaving settings", async () => {
    installProjectApi(projectResponse({}));
    server.use(
      http.get("*/api/v1/projects/p-image", () => new HttpResponse(null, { status: 503 }), {
        once: true,
      }),
    );
    renderSettingsPage("/projects/p-image/settings");
    fireEvent.click(await screen.findByRole("button", { name: "重新加载" }));
    expect(await screen.findByRole("heading", { name: "基本信息" })).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent("/projects/p-image/settings");
  });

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

    fireEvent.click(
      await within(screen.getByRole("main")).findByRole("link", { name: "打开标注工作台" }),
    );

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

    fireEvent.click(await screen.findByRole("link", { name: "批次管理" }));
    expect(await screen.findByRole("heading", { level: 1, name: "批次管理" })).toBeVisible();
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

    fireEvent.click(
      await within(screen.getByRole("main")).findByRole("link", { name: "打开标注工作台" }),
    );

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

    const sampling = await screen.findByRole("link", { name: "视频采样", current: "page" });
    const fps = screen.getByRole("spinbutton", { name: /目标 fps/ });
    await actor.clear(fps);
    await actor.type(fps, "0");
    act(() => sampling.focus());
    await actor.tab({ shift: true });
    const rendering = screen.getByRole("link", { name: "工作台规范" });
    expect(rendering).toHaveFocus();
    expect(screen.getByRole("region", { name: "视频采样" })).toBeVisible();
    expect(screen.getByRole("spinbutton", { name: /目标 fps/ })).toHaveValue(0);
    expect(screen.getByTestId("location")).toHaveTextContent(entry);

    await actor.keyboard("{Enter}");
    expect(screen.getByRole("region", { name: "工作台规范" })).toHaveTextContent(
      "rendering-section",
    );
    expect(screen.getByRole("heading", { level: 1, name: "工作台规范" })).toHaveFocus();
    expect(rendering).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/projects/p-video/settings?section=rendering&from=queue",
    );
    await actor.click(screen.getByRole("button", { name: "浏览器后退" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/dashboard?view=list");
  });

  it("opens legacy attributes links without rewriting them or rendering an in-page nav", async () => {
    const actor = userEvent.setup();
    installProjectApi(projectResponse({}));
    const entry = "/projects/p-image/settings?section=attributes";
    renderSettingsPage(entry);

    const classes = await screen.findByRole("link", { name: "类别与属性", current: "page" });
    expect(classes).toHaveAttribute("href", entry);
    expect(screen.getByRole("region", { name: "类别与属性" })).toHaveTextContent("classes-section");
    expect(screen.getByRole("heading", { level: 1, name: "类别与属性" })).toHaveFocus();
    expect(within(screen.getByRole("main")).queryByRole("link", { name: "类别与属性" })).toBeNull();
    expect(screen.getByTestId("location")).toHaveTextContent(entry);
    await actor.click(screen.getByRole("link", { name: "成员管理" }));
    expect(screen.getByRole("region", { name: "成员管理" })).toHaveTextContent("members-section");
  });

  it.each(["owner", "video-sampling"])(
    "opens basic settings for an unavailable %s link",
    async (section) => {
      installProjectApi(projectResponse({}));
      const entry = `/projects/p-image/settings?section=${section}`;
      renderSettingsPage(entry);

      expect(await screen.findByRole("region", { name: "基本信息" })).toHaveTextContent(
        "general-section",
      );
      expect(screen.queryByRole("link", { name: "负责人" })).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "视频采样" })).not.toBeInTheDocument();
      expect(screen.getByTestId("location")).toHaveTextContent(entry);
    },
  );

  it("opens the owner section for a super admin who does not own the project", async () => {
    installProjectApi(projectResponse({}), {
      user_id: "super-2",
      platform_role: "super_admin",
      access_kind: "super_admin",
    });
    seedAuthUser(createTestUser({ id: "super-2", role: "super_admin" }));
    renderSettingsPage("/projects/p-image/settings?section=owner");

    expect(await screen.findByRole("link", { name: "负责人", current: "page" })).toBeVisible();
    expect(screen.getByRole("region", { name: "负责人" })).toHaveTextContent("owner-section");
  });

  it("keeps a non-owner employee out of project settings", async () => {
    installProjectApi(projectResponse({ id: "p-image", display_id: "P-IMAGE" }));
    seedAuthUser(createTestUser({ id: "employee-2", role: "employee" }));

    renderSettingsPage("/projects/p-image/settings");

    expect(await screen.findByText("unauthorized")).toBeInTheDocument();
  });
});
