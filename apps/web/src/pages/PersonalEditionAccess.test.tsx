import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { RequirePagePermission } from "@/components/routing/RequirePagePermission";
import {
  buildSectionTreeItems,
  getVisibleNavSections,
  getVisibleSystemDestinations,
} from "@/components/shell/navigation";
import { getAllowedPagesForEdition } from "@/constants/permissions";
import { server } from "@/mocks/server";
import { ProjectDirectorySummary } from "@/pages/Dashboard/ProjectDirectorySummary";
import { ProjectFilterPanel } from "@/pages/Dashboard/ProjectFilterPanel";
import { EMPTY_FILTERS } from "@/pages/Dashboard/dashboardUrlState";
import {
  getProjectSettingsNavigation,
  projectWorkbenchEntries,
} from "@/pages/Projects/projectSettingsNavigation";
import { ReviewPage } from "@/pages/Review/ReviewPage";
import { useAuthStore } from "@/stores/authStore";
import type { ProjectCapability, ProjectResponse, ProjectStatsResponse } from "@/api/projects";

const personalUser = {
  id: "u-personal",
  email: "local@yoao.local",
  name: "本地用户",
  role: "super_admin" as const,
  edition: "personal" as const,
  group_name: null,
  status: "active",
  created_at: "2026-01-01T00:00:00Z",
};

const teamUser = {
  ...personalUser,
  id: "u-team",
  edition: "team" as const,
};

afterEach(() => {
  useAuthStore.setState({ user: null, token: null });
});

describe("D2b personal edition frontend access rules", () => {
  it("hides team-only pages from allowedPages, nav sections, and system destinations", () => {
    const personalPages = getAllowedPagesForEdition("super_admin", "personal");
    for (const disabled of [
      "users",
      "review",
      "audit",
      "admin-people",
      "admin-analytics",
      "my-performance",
    ] as const) {
      expect(personalPages).not.toContain(disabled);
    }
    expect(personalPages).toEqual(
      expect.arrayContaining([
        "dashboard",
        "annotate",
        "datasets",
        "ai-pre",
        "model-market",
        "training",
        "plugins",
        "settings",
      ]),
    );

    const sections = getVisibleNavSections("super_admin", personalPages);
    const navPageKeys = sections.flatMap((section) => section.items.map((item) => item.page));
    expect(navPageKeys).not.toContain("review");
    expect(navPageKeys).not.toContain("admin-people");
    expect(navPageKeys).not.toContain("admin-analytics");
    expect(navPageKeys).not.toContain("my-performance");

    const systemDests = getVisibleSystemDestinations("super_admin", personalPages).map(
      (item) => item.page,
    );
    expect(systemDests).not.toContain("users");
    expect(systemDests).not.toContain("audit");
    expect(systemDests).toContain("settings");

    const workspaceSection = sections.find((s) => s.id === "workspace")!;
    const workspaceTree = buildSectionTreeItems({
      section: workspaceSection,
      pathname: "/annotate",
      search: "",
      role: "super_admin",
      reviewCount: 5,
      preAnnotatedTotal: 0,
      failedTotal: 0,
      isPersonal: true,
    });
    const annotateItem = workspaceTree.find((item) => item.id === "nav-annotate");
    expect(annotateItem?.children).toBeUndefined();
  });

  it("blocks direct navigation to team-only pages and ReviewPage in personal edition", () => {
    useAuthStore.setState({ user: personalUser, token: "tok" });
    render(
      <MemoryRouter initialEntries={["/review"]}>
        <Routes>
          <Route
            path="/review"
            element={
              <RequirePagePermission pageKey="review">
                <ReviewPage />
              </RequirePagePermission>
            }
          />
          <Route path="/unauthorized" element={<div>unauthorized-target</div>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText("unauthorized-target")).toBeVisible();
  });

  it("redirects ReviewPage even when rendered directly without RequirePagePermission", () => {
    useAuthStore.setState({ user: personalUser, token: "tok" });
    render(
      <MemoryRouter initialEntries={["/review"]}>
        <Routes>
          <Route path="/review" element={<ReviewPage />} />
          <Route path="/unauthorized" element={<div>blocked-direct-review</div>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText("blocked-direct-review")).toBeVisible();
  });

  it("omits members settings and reviewer workbench entry in personal edition while keeping them in team edition", () => {
    const project = {
      id: "p-1",
      type_key: "image-det",
      data_type: "image",
    } as ProjectResponse;
    const caps = new Set<ProjectCapability>(["annotation.write", "review.write"]);
    const loc = { pathname: "/projects/p-1/data-manager/data", search: "", hash: "" };

    const personalNav = getProjectSettingsNavigation(
      project,
      true,
      "",
      "/projects/p-1/settings/members",
      {
        isPersonal: true,
      },
    );
    expect(personalNav.sections.map((s) => s.key)).not.toContain("members");
    expect(personalNav.selected.key).toBe("general");

    const personalWb = projectWorkbenchEntries(project, caps, loc, { isPersonal: true });
    expect(personalWb.map((entry) => entry.role)).toEqual(["annotator"]);

    useAuthStore.setState({ user: teamUser, token: "tok" });
    const teamNav = getProjectSettingsNavigation(
      project,
      true,
      "",
      "/projects/p-1/settings/members",
      {
        isPersonal: false,
      },
    );
    expect(teamNav.sections.map((s) => s.key)).toContain("members");
    expect(teamNav.selected.key).toBe("members");

    const teamWb = projectWorkbenchEntries(project, caps, loc, { isPersonal: false });
    expect(teamWb.map((entry) => entry.role)).toEqual(["annotator", "reviewer"]);
  });

  it("omits pending-review cards and member filters in personal edition while keeping them in team edition", () => {
    const stats = {
      total_data: 40,
      completed: 12,
      pending_review: 3,
      ai_rate: 25,
    } as ProjectStatsResponse;
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let usersFetchCount = 0;
    server.use(
      http.get("*/api/v1/users", () => {
        usersFetchCount += 1;
        return HttpResponse.json([]);
      }),
    );

    useAuthStore.setState({ user: personalUser, token: "tok" });
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <ProjectDirectorySummary stats={stats} />
        <ProjectFilterPanel
          open
          onOpenChange={() => {}}
          initial={EMPTY_FILTERS}
          onApply={() => {}}
          count={0}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText("任务总量")).toBeVisible();
    expect(screen.queryByText("待审核任务")).not.toBeInTheDocument();
    expect(screen.queryByText("待审核")).not.toBeInTheDocument();
    expect(screen.queryByText("成员")).not.toBeInTheDocument();
    expect(usersFetchCount).toBe(0);
    unmount();

    useAuthStore.setState({ user: teamUser, token: "tok" });
    render(
      <QueryClientProvider client={qc}>
        <ProjectDirectorySummary stats={stats} />
        <ProjectFilterPanel
          open
          onOpenChange={() => {}}
          initial={EMPTY_FILTERS}
          onApply={() => {}}
          count={0}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText("待审核任务")).toBeVisible();
    expect(screen.getByText("待审核")).toBeVisible();
    expect(screen.getByText("成员")).toBeVisible();
  });
});
