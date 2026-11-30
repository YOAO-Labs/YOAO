import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectResponse } from "@/api/projects";
import { ProjectActionsMenu } from "./ProjectActionsMenu";

vi.mock("@/api/maskFormats", () => ({
  maskFormatsApi: { list: vi.fn() },
}));
vi.mock("@/components/mask-formats/MaskFormatImportWizard", () => ({
  MaskFormatImportWizard: () => <div data-testid="mask-import-wizard" />,
}));

import { maskFormatsApi } from "@/api/maskFormats";

const project = {
  id: "project-1",
  display_id: "P-1",
  name: "Mask Project",
  type_key: "image-seg",
  type_label: "图像分割",
  data_type: "image",
} as ProjectResponse;

HTMLElement.prototype.scrollIntoView ??= vi.fn();

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function renderMenu(canManage = true, selectedProject = project, secondProject?: ProjectResponse) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <LocationProbe />
        <ProjectActionsMenu project={selectedProject} canManage={canManage} />
        {secondProject && <ProjectActionsMenu project={secondProject} canManage={canManage} />}
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("ProjectActionsMenu", () => {
  beforeEach(() => {
    vi.mocked(maskFormatsApi.list).mockReset();
  });

  it("opens project data directly and limits the team entry to managers", async () => {
    renderMenu(false);
    fireEvent.click(screen.getByRole("button", { name: "数据管理" }));
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/projects/project-1/data-manager?section=overview",
    );
    fireEvent.click(screen.getByTitle("更多操作"));
    expect(await screen.findByRole("menuitem", { name: "导出标注数据" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "成员绩效" })).not.toBeInTheDocument();
  });

  it("opens member performance in the selected project", async () => {
    vi.mocked(maskFormatsApi.list).mockResolvedValue([]);
    renderMenu();
    fireEvent.click(screen.getByTitle("更多操作"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "成员绩效" }));
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/projects/project-1/data-manager?section=members",
    );
  });

  it("菜单打开后按 registry 已验证能力暴露标注导入", async () => {
    vi.mocked(maskFormatsApi.list).mockResolvedValue([
      {
        format_id: "coco",
        label: "COCO Instance",
        adapter_version: "2.0.0",
        manifest_version: "1",
        media_types: ["image"],
        import_capability: {
          supported: true,
          verified: true,
          enabled_for_ui: true,
        },
        export_capability: {
          supported: true,
          verified: true,
          enabled_for_ui: true,
        },
        option_schema: {},
      },
    ]);
    renderMenu();
    fireEvent.click(screen.getByTitle("更多操作"));

    const importItem = await screen.findByRole("menuitem", { name: "导入标注" });
    expect(maskFormatsApi.list).toHaveBeenCalledWith("project-1");
    fireEvent.click(importItem);
    expect(screen.getByTestId("mask-import-wizard")).toBeInTheDocument();
  });

  it.each([true, false])(
    "第二个项目的导出弹窗将焦点还给原按钮（管理权限：%s）",
    async (canManage) => {
      vi.mocked(maskFormatsApi.list).mockResolvedValue([]);
      const user = userEvent.setup();
      renderMenu(canManage, project, {
        ...project,
        id: "project-2",
        name: "第二个项目",
        data_type: "video",
      });
      const [first, second] = screen.getAllByRole("button", { name: /更多操作/ });
      second.focus();
      expect(maskFormatsApi.list).not.toHaveBeenCalled();
      await user.keyboard("{ArrowUp}");

      const menu = await screen.findByRole("menu", { name: "第二个项目的更多操作" });
      expect(second).toHaveAttribute("aria-controls", menu.id);
      expect(second).toHaveAttribute("aria-expanded", "true");
      expect(first).toHaveAttribute("aria-expanded", "false");
      const exportItem = within(menu).getByRole("menuitem", { name: "导出标注数据" });
      if (canManage) {
        await waitFor(() =>
          expect(within(menu).getByRole("menuitem", { name: "清理预测" })).toHaveFocus(),
        );
        await user.keyboard("成");
        expect(within(menu).getByRole("menuitem", { name: "成员绩效" })).toHaveFocus();
        await user.keyboard("{ArrowDown}");
        expect(within(menu).getByRole("menuitem", { name: "在线学习" })).toHaveFocus();
        await user.keyboard("{Home}");
        expect(maskFormatsApi.list).toHaveBeenCalledOnce();
        expect(maskFormatsApi.list).toHaveBeenCalledWith("project-2");
      } else {
        expect(within(menu).getAllByRole("menuitem")).toEqual([exportItem]);
        await user.keyboard("清");
        expect(maskFormatsApi.list).not.toHaveBeenCalled();
      }
      expect(exportItem).toHaveFocus();
      expect(screen.getByTestId("location")).toHaveTextContent(/^\/$/);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      await user.keyboard("{Enter}");
      const dialog = await screen.findByRole("dialog", { name: "导出标注数据" });
      expect(within(dialog).getByRole("button", { name: /Video JSON/i })).toBeInTheDocument();
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(second).toHaveFocus());
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(second).toHaveAttribute("aria-expanded", "false");
    },
  );

  it("指针切换项目时只展开对应的菜单", async () => {
    vi.mocked(maskFormatsApi.list).mockResolvedValue([]);
    const user = userEvent.setup();
    renderMenu(true, project, { ...project, id: "project-2", name: "第二个项目" });
    const [first, second] = screen.getAllByRole("button", { name: /更多操作/ });
    await user.click(first);
    await screen.findByRole("menu", { name: "Mask Project的更多操作" });
    await user.click(second);
    await screen.findByRole("menu", { name: "第二个项目的更多操作" });
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(first).toHaveAttribute("aria-expanded", "false");
    await user.click(second);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    await user.click(second);
    await screen.findByRole("menu", { name: "第二个项目的更多操作" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(second).toHaveFocus());
    await user.click(second);
    await user.click(await screen.findByRole("menuitem", { name: "导出标注数据" }));
    await screen.findByRole("dialog", { name: "导出标注数据" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(second).toHaveFocus());
    expect(maskFormatsApi.list).toHaveBeenCalledTimes(2);
  });

  it("opens LiDAR targets for a LiDAR project regardless of its template key", async () => {
    const lidar = { ...project, type_key: "lidar-detection", data_type: "lidar" };
    renderMenu(false, lidar);
    fireEvent.click(screen.getByTitle("更多操作"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "导出标注数据" }));

    expect(await screen.findByRole("button", { name: /^原生 JSON/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: /^Point Mask/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^COCO 通用/ })).not.toBeInTheDocument();
  });

  it("未验证 adapter 不暴露标注导入", async () => {
    vi.mocked(maskFormatsApi.list).mockResolvedValue([
      {
        format_id: "candidate",
        label: "Candidate",
        adapter_version: "1.0.0",
        manifest_version: "1",
        media_types: ["image"],
        import_capability: {
          supported: true,
          verified: false,
          enabled_for_ui: false,
        },
        export_capability: {
          supported: false,
          verified: false,
          enabled_for_ui: false,
        },
        option_schema: {},
      },
    ]);
    renderMenu();
    fireEvent.click(screen.getByTitle("更多操作"));

    await waitFor(() => expect(maskFormatsApi.list).toHaveBeenCalledOnce());
    expect(screen.queryByRole("menuitem", { name: "导入标注" })).not.toBeInTheDocument();
  });
});
