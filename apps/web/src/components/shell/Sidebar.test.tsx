import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useMatch } from "react-router-dom";
import { AppMotionProvider } from "@/components/motion/AppMotionProvider";
import { usePermissions } from "@/hooks/usePermissions";
import { getVisibleNavSections, resolveSidebarRoutePanel } from "./navigation";
import { Sidebar } from "./Sidebar";
import { TopBar } from "./TopBar";
import { useSidebarLayout } from "./useSidebarLayout";

import { useAuthStore } from "@/stores/authStore";
import { createTestUser } from "@/test/auth";

vi.mock("@/hooks/useFailedPredictions", () => ({
  useFailedPredictions: () => ({ data: { total: 2 } }),
}));
vi.mock("@/hooks/useDashboard", () => ({
  useAdminStats: () => ({ data: { pre_annotated_batches: 3 } }),
}));
vi.mock("@/hooks/useProjects", () => ({
  useProjectPage: () => ({
    data: { items: [{ id: "project-a", name: "道路标注", owner_id: "someone-else" }] },
  }),
}));
vi.mock("@/hooks/useDatasets", () => ({
  useDataset: (datasetId?: string) => ({
    data: datasetId
      ? { id: datasetId, name: "道路实采图集", file_count: 1280, data_type: "image" }
      : undefined,
  }),
}));
function CurrentLocation() {
  const { pathname, search } = useLocation();
  return (
    <output aria-label="当前位置">
      {pathname}
      {search}
    </output>
  );
}
function SidebarHarness({ drawer }: { drawer: boolean }) {
  const { pathname, search } = useLocation();
  const projectRoute = useMatch("/projects/:id/*");
  const { role, allowedPages } = usePermissions();
  const layout = useSidebarLayout();
  const sections = getVisibleNavSections(role, allowedPages);
  const hasPanel =
    resolveSidebarRoutePanel({
      pathname,
      search,
      role,
      allowedPages,
      sections,
      projectId: projectRoute?.params.id,
    }).kind !== "none";
  return (
    <>
      <TopBar
        showHamburger={drawer}
        sidebarToggle={
          !drawer && hasPanel
            ? {
                collapsed: layout.collapsed,
                controlsId: "test-sidebar-panel",
                onToggle: () =>
                  layout.setLayout((previous) => ({
                    ...previous,
                    collapsed: !previous.collapsed,
                  })),
              }
            : undefined
        }
      />
      <Sidebar
        reviewCount={4}
        layout={layout}
        panelId="test-sidebar-panel"
        onDismiss={drawer ? vi.fn() : undefined}
      />
      <CurrentLocation />
    </>
  );
}
const mount = (drawer = false, path = "/dashboard") =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <SidebarHarness drawer={drawer} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
const sidebar = () => screen.getByRole("complementary", { name: "主导航" });
const handle = () => screen.getByRole("separator", { name: "调整侧边栏宽度" });

describe("Sidebar layout", () => {
  beforeEach(() => {
    localStorage.removeItem("anno.sidebar-layout");
    useAuthStore.getState().setAuth("sidebar-token", createTestUser({ role: "super_admin" }));
  });
  it("promotes Settings to the primary rail and shows unified System & Settings tree for super_admin", () => {
    mount(false, "/admin/health?via=test");
    const rail = within(screen.getByRole("navigation", { name: "功能分区" }));
    expect(rail.queryByRole("link", { name: "系统管理" })).not.toBeInTheDocument();
    expect(rail.getByRole("link", { name: "工作区" })).not.toHaveAttribute("aria-current");
    const bottomRail = within(screen.getByRole("group", { name: "通知、设置与账户" }));
    expect(bottomRail.getByRole("link", { name: "系统与设置", current: true })).toHaveAttribute(
      "href",
      "/settings",
    );
    const subnav = within(screen.getByRole("navigation", { name: "系统与设置" }));
    expect(subnav.getByRole("link", { name: "服务健康", current: "page" })).toHaveAttribute(
      "href",
      "/admin/health?via=test",
    );
    expect(subnav.getByRole("link", { name: "性能监控" })).toHaveAttribute(
      "href",
      "/admin/health?via=test&tab=performance",
    );
  });

  it("keeps the unified System & Settings panel open on /admin/health for project_admin", () => {
    localStorage.setItem("anno.sidebar-layout", JSON.stringify({ width: 260, collapsed: false }));
    useAuthStore.getState().setUser(createTestUser({ role: "project_admin" }));
    mount(false, "/admin/health?tab=performance");
    expect(sidebar()).toHaveStyle({ width: "316px" });
    const subnav = within(screen.getByRole("navigation", { name: "系统与设置" }));
    expect(subnav.getByRole("link", { name: "系统健康", current: "page" })).toBeVisible();
    expect(subnav.getByRole("link", { name: "用户与权限" })).toBeVisible();
    expect(subnav.getByRole("link", { name: "设置" })).toBeVisible();
  });

  it.each(["/audit", "/bugs"] as const)(
    "keeps unified System & Settings panel open on %s without collapsing",
    (path) => {
      localStorage.setItem("anno.sidebar-layout", JSON.stringify({ width: 260, collapsed: false }));
      mount(false, path);
      expect(sidebar()).toHaveStyle({ width: "316px" });
      const subnav = within(screen.getByRole("navigation", { name: "系统与设置" }));
      expect(
        subnav.getByRole("link", {
          name: path === "/audit" ? "审计日志" : "Bug 反馈",
          current: "page",
        }),
      ).toBeVisible();
    },
  );

  it.each(["/overview", "/unauthorized"] as const)(
    "auto-collapses %s without overwriting saved expanded layout and restores on domain navigation",
    (path) => {
      localStorage.setItem("anno.sidebar-layout", JSON.stringify({ width: 280, collapsed: false }));
      mount(false, path);
      expect(sidebar()).toHaveStyle({ width: "56px" });
      expect(screen.queryByRole("button", { name: /侧边栏/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("separator")).not.toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem("anno.sidebar-layout") ?? "{}")).toEqual({
        width: 280,
        collapsed: false,
      });

      fireEvent.click(screen.getByRole("link", { name: "工作区" }));
      expect(sidebar()).toHaveStyle({ width: "336px" });
      expect(handle()).toHaveAttribute("aria-valuenow", "280");
      expect(screen.getByRole("link", { name: "项目管理", current: "page" })).toBeVisible();
    },
  );

  it("shows Settings sub-nav filtered by role, renames 高级设置, and preserves query parameters", () => {
    const view = mount(false, "/settings?section=workbench&from=test");
    const subnav = within(screen.getByRole("navigation", { name: "系统与设置" }));
    expect(subnav.getByRole("link", { name: "标注偏好", current: "page" })).toHaveAttribute(
      "href",
      "/settings?section=workbench&from=test",
    );
    expect(subnav.getByRole("link", { name: "个人资料" })).toHaveAttribute(
      "href",
      "/settings?from=test",
    );
    expect(subnav.getByRole("link", { name: "高级设置" })).toBeVisible();
    expect(subnav.queryByRole("link", { name: "系统设置" })).not.toBeInTheDocument();
    view.unmount();

    useAuthStore.getState().setUser(createTestUser({ role: "employee" }));
    mount(false, "/settings");
    const employeeSubnav = within(screen.getByRole("navigation", { name: "设置" }));
    expect(employeeSubnav.getByRole("link", { name: "个人资料", current: "page" })).toBeVisible();
    expect(employeeSubnav.queryByRole("link", { name: "高级设置" })).not.toBeInTheDocument();
  });

  it("shows Users sub-nav inside System & Settings and preserves active filters across tabs", () => {
    mount(false, "/users?q=Alice&tab=roles");
    const subnav = within(screen.getByRole("navigation", { name: "系统与设置" }));
    expect(subnav.getByRole("link", { name: "成员" })).toHaveAttribute("href", "/users?q=Alice");
    expect(subnav.getByRole("link", { name: "角色", current: "page" })).toHaveAttribute(
      "href",
      "/users?q=Alice&tab=roles",
    );
    expect(subnav.getByRole("link", { name: "数据组" })).toHaveAttribute(
      "href",
      "/users?q=Alice&tab=groups",
    );
    expect(subnav.getByRole("link", { name: "邀请记录" })).toHaveAttribute(
      "href",
      "/users?q=Alice&tab=invitations",
    );
  });

  it("shows System & Settings sub-nav in mobile drawer and resets browsed preview after navigation", () => {
    mount(true, "/settings?section=apikeys");
    expect(
      within(screen.getByRole("navigation", { name: "系统与设置" })).getByRole("link", {
        name: "API 密钥",
        current: "page",
      }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "数据与资产" }));
    expect(screen.getByRole("link", { name: "存储管理" })).toBeVisible();
    fireEvent.click(screen.getByRole("link", { name: "存储管理" }));
    expect(screen.getByLabelText("当前位置")).toHaveTextContent("/storage");
    expect(screen.getByRole("link", { name: "存储位置", current: "page" })).toBeVisible();
  });

  it.each(["super_admin", "project_admin", "employee", "viewer"] as const)(
    "places the current overview link first in the primary rail for %s",
    (role) => {
      useAuthStore.getState().setUser(createTestUser({ role }));
      mount(false, "/overview");
      const rail = within(screen.getByRole("navigation", { name: "功能分区" }));
      expect(rail.getAllByRole("link")[0]).toBe(
        screen.getByRole("link", { name: "平台概览", current: "page" }),
      );
      expect(rail.getByRole("link", { name: "工作区" })).not.toHaveAttribute("aria-current");
    },
  );

  it("marks just the matching navigation destination as current", () => {
    render(
      <MemoryRouter initialEntries={["/dashboard"]}>
        <Sidebar reviewCount={4} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "项目管理", current: "page" })).toBeInTheDocument();
    expect(screen.getAllByRole("link", { current: "page" })).toHaveLength(1);
  });
  it("keeps the rail usable while collapsed from the top bar and restores the saved context width", () => {
    const view = mount();
    expect(within(sidebar()).queryByRole("button", { name: /侧边栏/ })).not.toBeInTheDocument();
    const banner = within(screen.getByRole("banner"));
    fireEvent.keyDown(handle(), { key: "End" });
    fireEvent.click(banner.getByRole("button", { name: "收起侧边栏" }));
    expect(sidebar()).toHaveStyle({ width: "56px" });
    expect(screen.getByRole("link", { name: "智能与模型" })).toHaveAttribute("href", "/ai-pre");
    expect(screen.queryByRole("link", { name: /质检审核/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    view.unmount();
    mount();
    expect(sidebar()).toHaveStyle({ width: "56px" });
    fireEvent.click(within(screen.getByRole("banner")).getByRole("button", { name: "展开侧边栏" }));
    expect(handle()).toHaveAttribute("aria-valuenow", "320");
    expect(screen.getByRole("link", { name: /质检审核.*4 待审核/ })).toBeVisible();
  });
  it.each([false, true])(
    "exposes review and AI counts in expanded and collapsed navigation (drawer=%s)",
    (drawer) => {
      mount(drawer);
      expect(screen.getByRole("link", { name: /质检审核.*4 待审核/ })).toBeVisible();
      fireEvent.click(screen.getByRole(drawer ? "button" : "link", { name: "智能与模型" }));
      if (drawer) {
        expect(screen.getByRole("link", { name: /AI 预标注.*3 待接管.*2 失败/ })).toBeVisible();
      } else {
        expect(screen.getByRole("link", { name: /执行预标注.*3 待接管/ })).toBeVisible();
        expect(screen.getByRole("link", { name: /图像任务历史.*2 失败/ })).toBeVisible();
        fireEvent.click(screen.getByRole("button", { name: "收起 AI 预标注 子菜单" }));
        expect(screen.getByRole("link", { name: /AI 预标注.*3 待接管.*2 失败/ })).toBeVisible();
      }
    },
  );
  it("clamps keyboard changes and resets width on double click", () => {
    mount();
    fireEvent.keyDown(handle(), { key: "Home" });
    fireEvent.keyDown(handle(), { key: "ArrowLeft" });
    expect(handle()).toHaveAttribute("aria-valuenow", "200");
    fireEvent.keyDown(handle(), { key: "End" });
    fireEvent.keyDown(handle(), { key: "ArrowRight" });
    expect(handle()).toHaveAttribute("aria-valuenow", "320");
    fireEvent.doubleClick(handle());
    expect(handle()).toHaveAttribute("aria-valuenow", "240");
  });
  it("clamps pointer dragging and stops on cancellation", () => {
    mount();
    const separator = handle();
    separator.setPointerCapture = vi.fn();
    separator.releasePointerCapture = vi.fn();
    const pointer = (type: string, clientX: number) =>
      fireEvent(separator, new MouseEvent(type, { bubbles: true, button: 0, clientX }));
    pointer("pointerdown", 220);
    pointer("pointermove", 900);
    expect(handle()).toHaveAttribute("aria-valuenow", "320");
    pointer("pointermove", -200);
    expect(handle()).toHaveAttribute("aria-valuenow", "200");
    pointer("pointercancel", -200);
    pointer("pointermove", 260);
    expect(handle()).toHaveAttribute("aria-valuenow", "200");
  });
  it("ignores desktop collapse in the mobile drawer", () => {
    localStorage.setItem("anno.sidebar-layout", JSON.stringify({ width: 300, collapsed: true }));
    mount(true);
    expect(sidebar()).toHaveStyle({ width: "100%" });
    expect(screen.queryByRole("button", { name: "展开侧边栏" })).not.toBeInTheDocument();
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    const rail = within(screen.getByRole("navigation", { name: "功能分区" }));
    expect(rail.getByRole("link", { name: "平台概览" })).toHaveAttribute("href", "/overview");
    fireEvent.click(screen.getByRole("button", { name: "数据与资产" }));
    expect(screen.getByRole("link", { name: "存储管理" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "工作区" }));
    expect(screen.getByRole("link", { name: "项目管理", current: "page" })).toBeVisible();
  });
  it.each(["broken", '{"width":"invalid"}', '{"width":null}'])(
    "recovers invalid saved preferences: %s",
    (saved) => {
      localStorage.setItem("anno.sidebar-layout", saved);
      mount();
      expect(handle()).toHaveAttribute("aria-valuenow", "240");
    },
  );
  it("expands the current domain at its existing deep link without going to the domain landing page", () => {
    localStorage.setItem("anno.sidebar-layout", JSON.stringify({ collapsed: true, width: 235 }));
    mount(false, "/datasets/library-entry?tab=data");
    fireEvent.click(screen.getByRole("link", { name: "数据与资产", current: true }));
    expect(screen.getByRole("link", { name: "数据样本", current: "page" })).toBeVisible();
    expect(screen.getByLabelText("当前位置")).toHaveTextContent("/datasets/library-entry?tab=data");
    expect(handle()).toHaveAttribute("aria-valuenow", "235");
  });
  it.each([
    ["super_admin", "settings"],
    ["project_admin", "data-manager"],
    ["viewer", "data-manager"],
  ] as const)("opens project shortcuts at an accessible destination for %s", (role, view) => {
    useAuthStore.getState().setUser(createTestUser({ role }));
    mount();
    expect(screen.getByRole("link", { name: "道路标注" })).toHaveAttribute(
      "href",
      `/projects/project-a/${view}`,
    );
  });

  it("toggles data-dragging during pointer resize and marks collapsed panel inert under AppMotionProvider", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/dashboard"]}>
          <AppMotionProvider>
            <SidebarHarness drawer={false} />
          </AppMotionProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const shell = sidebar();
    const separator = handle();
    separator.setPointerCapture = vi.fn();
    separator.releasePointerCapture = vi.fn();
    const pointer = (type: string, clientX: number) =>
      fireEvent(separator, new MouseEvent(type, { bubbles: true, button: 0, clientX }));

    expect(shell).not.toHaveAttribute("data-dragging");
    pointer("pointerdown", 220);
    expect(shell).toHaveAttribute("data-dragging", "true");
    pointer("pointermove", 260);
    expect(shell).toHaveAttribute("data-dragging", "true");
    pointer("pointerup", 260);
    expect(shell).not.toHaveAttribute("data-dragging");

    const panel = document.getElementById("test-sidebar-panel");
    expect(panel).not.toBeNull();
    expect(panel).not.toHaveAttribute("inert");

    fireEvent.click(within(screen.getByRole("banner")).getByRole("button", { name: "收起侧边栏" }));
    expect(shell).toHaveStyle({ width: "56px" });
    expect(panel).toHaveAttribute("inert");

    fireEvent.click(within(screen.getByRole("banner")).getByRole("button", { name: "展开侧边栏" }));
    expect(panel).not.toHaveAttribute("inert");
    expect(screen.getByRole("link", { name: /质检审核.*4 待审核/ })).toBeVisible();
  });
});
