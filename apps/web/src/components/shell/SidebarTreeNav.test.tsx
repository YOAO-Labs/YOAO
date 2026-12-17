import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SidebarExpandedGroupsProvider,
  SidebarTreeNav,
  useSidebarExpandedGroups,
  type SidebarTreeItem,
} from "./SidebarTreeNav";

function PanelHarness({
  panelKey,
  items,
}: {
  panelKey: string;
  items: readonly SidebarTreeItem[];
}) {
  const { expandedIds, setGroupOpen, toggleGroup, openGroup } = useSidebarExpandedGroups(items);
  return (
    <div data-testid={`panel-${panelKey}`}>
      <SidebarTreeNav
        items={items}
        expandedIds={expandedIds}
        onToggleGroup={toggleGroup}
        onSetGroupOpen={setGroupOpen}
        onOpenGroup={openGroup}
      />
    </div>
  );
}

function RoutedSidebarHarness() {
  const { pathname } = useLocation();
  const inProject = pathname.startsWith("/projects/");

  const globalItems: SidebarTreeItem[] = [
    {
      id: "nav-overview",
      label: "平台概览",
      to: "/overview",
      active: pathname === "/overview",
    },
    {
      id: "nav-ai-pre",
      label: "AI 预标注",
      to: "/ai-pre",
      active: pathname.startsWith("/ai-pre"),
      children: [
        { id: "ai-pre-run", label: "执行预标", to: "/ai-pre", active: pathname === "/ai-pre" },
        {
          id: "ai-pre-jobs",
          label: "队列与历史",
          to: "/ai-pre/jobs",
          active: pathname === "/ai-pre/jobs",
        },
      ],
    },
    {
      id: "nav-model-market",
      label: "模型市场",
      to: "/model-market",
      active: pathname === "/model-market",
      children: [
        {
          id: "mm-models",
          label: "模型目录",
          to: "/model-market",
          active: pathname === "/model-market",
        },
      ],
    },
  ];

  const projectItems: SidebarTreeItem[] = [
    {
      id: "proj-dm",
      label: "Data Manager",
      to: "/projects/p1/data-manager/data",
      active: pathname.startsWith("/projects/p1/data-manager"),
      children: [
        {
          id: "dm-data",
          label: "数据浏览",
          to: "/projects/p1/data-manager/data",
          active: pathname === "/projects/p1/data-manager/data",
        },
      ],
    },
    {
      id: "proj-preannotate",
      label: "项目预标注",
      to: "/projects/p1/preannotate/run",
      active: pathname.startsWith("/projects/p1/preannotate"),
      children: [
        {
          id: "pre-run",
          label: "项目执行预标",
          to: "/projects/p1/preannotate/run",
          active: pathname === "/projects/p1/preannotate/run",
        },
      ],
    },
  ];

  return inProject ? (
    <PanelHarness key="project" panelKey="project" items={projectItems} />
  ) : (
    <PanelHarness key="global" panelKey="global" items={globalItems} />
  );
}

beforeEach(() => {
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

describe("SidebarTreeNav persistent expanded dropdowns", () => {
  it("keeps expanded dropdowns open when clicking other headings or switching panels and only collapses via chevron", async () => {
    const actor = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/ai-pre"]}>
        <SidebarExpandedGroupsProvider storageKey="test.sidebar-expanded">
          <RoutedSidebarHarness />
        </SidebarExpandedGroupsProvider>
      </MemoryRouter>,
    );

    expect(screen.getByRole("link", { name: "执行预标" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "模型目录" })).toBeNull();

    await actor.click(screen.getByRole("link", { name: "模型市场" }));
    expect(screen.getByRole("link", { name: "执行预标" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "模型目录" })).toBeInTheDocument();

    await actor.click(screen.getByRole("link", { name: "平台概览" }));
    expect(screen.getByRole("link", { name: "执行预标" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "模型目录" })).toBeInTheDocument();

    await actor.click(screen.getByRole("button", { name: "收起 模型市场 子菜单" }));
    expect(screen.getByRole("link", { name: "执行预标" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "模型目录" })).toBeNull();
  });

  it("preserves expanded dropdowns across panel unmounts and project section navigation", async () => {
    const actor = userEvent.setup();
    const { unmount } = render(
      <MemoryRouter initialEntries={["/projects/p1/data-manager/data"]}>
        <SidebarExpandedGroupsProvider storageKey="test.sidebar-expanded">
          <RoutedSidebarHarness />
        </SidebarExpandedGroupsProvider>
      </MemoryRouter>,
    );

    expect(screen.getByRole("link", { name: "数据浏览" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "项目执行预标" })).toBeNull();

    await actor.click(screen.getByRole("link", { name: "项目预标注" }));
    expect(screen.getByRole("link", { name: "数据浏览" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "项目执行预标" })).toBeInTheDocument();

    unmount();

    render(
      <MemoryRouter initialEntries={["/projects/p1/data-manager/data"]}>
        <SidebarExpandedGroupsProvider storageKey="test.sidebar-expanded">
          <RoutedSidebarHarness />
        </SidebarExpandedGroupsProvider>
      </MemoryRouter>,
    );

    expect(screen.getByRole("link", { name: "数据浏览" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "项目执行预标" })).toBeInTheDocument();
  });
});
