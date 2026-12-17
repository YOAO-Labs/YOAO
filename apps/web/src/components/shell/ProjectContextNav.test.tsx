import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createAgent } from "@ui-sdk/react/agent";
import { http, HttpResponse } from "msw";
import { Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectAccessResponse, ProjectResponse } from "@/api/projects";
import { server } from "@/mocks/server";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import { renderWithProviders } from "@/test/renderWithProviders";

import { ProjectContextNav } from "./ProjectContextNav";

const USER = "admin";
const CURRENT = {
  id: "current",
  name: "当前项目",
  display_id: "P-CURRENT",
  owner_id: USER,
  type_key: "image-det",
  status: "in_progress",
} as ProjectResponse;
const OTHER = { ...CURRENT, id: "other", name: "北区标注", display_id: "P-NORTH" };
const agent = createAgent();

function response(
  projectId: string,
  capabilities: ProjectAccessResponse["capabilities"],
  accessKind: ProjectAccessResponse["access_kind"],
): ProjectAccessResponse {
  return {
    project_id: projectId,
    user_id: USER,
    platform_role: "project_admin",
    access_kind: accessKind,
    capabilities,
  };
}

function installApi(
  currentAccess: ProjectAccessResponse,
  targetAccess: ProjectAccessResponse | null = null,
) {
  const listRequests = vi.fn();
  const targetRequests = vi.fn();
  server.use(
    http.get("*/api/v1/projects/query", ({ request }) => {
      const params = new URL(request.url).searchParams;
      listRequests(params.toString());
      const secondPage = params.get("cursor") === "cur-2";
      const searching = params.get("search") === "北区";
      return HttpResponse.json({
        items: searching || secondPage ? [OTHER] : [CURRENT],
        next_cursor: searching || secondPage ? null : "cur-2",
        has_more: !(searching || secondPage),
        total: searching ? 1 : secondPage ? null : 2,
      });
    }),
    http.get("*/api/v1/projects/current", () => HttpResponse.json(CURRENT)),
    http.get("*/api/v1/projects/other", () => HttpResponse.json(OTHER)),
    http.get("*/api/v1/projects/current/access", () => HttpResponse.json(currentAccess)),
    http.get("*/api/v1/projects/other/access", () => {
      targetRequests();
      return targetAccess
        ? HttpResponse.json(targetAccess)
        : new HttpResponse(null, { status: 403 });
    }),
  );
  return { listRequests, targetRequests };
}

function Host() {
  const { id = "" } = useParams();
  return <ProjectContextNav projectId={id} />;
}

function LocationProbe() {
  const { pathname, search, hash, key, state } = useLocation();
  return (
    <>
      <output data-testid="location">{pathname + search + hash}</output>
      <output data-testid="location-key">{key}</output>
      <output data-testid="location-state">{JSON.stringify(state)}</output>
    </>
  );
}

function renderNav(entry: string, state?: unknown) {
  return renderWithProviders(
    <Routes>
      <Route path="/start" element={<Navigate to={entry} state={state} replace />} />
      <Route path="/projects/:id/*" element={<Host />} />
    </Routes>,
    { initialEntries: [state ? "/start" : entry], children: <LocationProbe /> },
  );
}

beforeEach(() => seedAuthUser(createTestUser({ id: USER, role: "project_admin" })));
afterEach(() => {
  cleanup();
  resetAuthUser();
});

describe("ProjectContextNav", () => {
  it("shows review but not annotation or management for a review-capable project member", async () => {
    installApi(response("current", ["project.read", "review.write"], "member"));
    const entry = "/projects/current/data-manager?lens=tasks&view=saved:v1#row";
    renderNav(entry);

    const review = await screen.findByRole("link", { name: "打开审核工作台" });
    expect(review).toHaveAttribute(
      "href",
      `/projects/current/review?${new URLSearchParams({ returnTo: entry })}`,
    );
    expect(screen.getByRole("link", { name: "返回项目总览" })).toHaveAttribute("href", "/projects");
    expect(screen.queryByRole("link", { name: "打开标注工作台" })).toBeNull();
    expect(screen.queryByRole("link", { name: "AI 预标注" })).toBeNull();
    expect(screen.queryByRole("link", { name: "训练与血缘" })).toBeNull();
    expect(screen.queryByRole("link", { name: "基本信息" })).toBeNull();

    const actor = userEvent.setup();
    const key = screen.getByTestId("location-key").textContent;
    const data = screen.getByRole("link", { name: "数据浏览", current: "page" });
    expect(data).toHaveAttribute("href", entry);
    await actor.click(data);
    expect(screen.getByTestId("location-key").textContent).toBe(key);
  });

  it("finds projects on demand and switches a settings deep link to the target's allowed workflow", async () => {
    const { listRequests, targetRequests } = installApi(
      response("current", ["project.read", "project.manage", "annotation.write"], "owner"),
      response("other", ["project.read"], "member"),
    );
    renderNav("/projects/current/settings?section=members&members_selected=old-user#old-member", {
      draft: "current project only",
    });

    const trigger = await screen.findByRole("button", { name: "当前项目，切换项目" });
    expect(listRequests).not.toHaveBeenCalled();
    expect(targetRequests).not.toHaveBeenCalled();

    await act(async () => {
      const result = await agent.act({ steps: [{ ref: "当前项目，切换项目", action: "press" }] });
      expect(result.ok, result.error?.message).toBe(true);
    });
    const picker = await screen.findByRole("dialog", { name: "切换项目" });
    const actor = userEvent.setup();
    await actor.type(within(picker).getByRole("textbox", { name: "搜索项目" }), "北区");
    await actor.click(await within(picker).findByRole("button", { name: /北区标注/ }));

    await screen.findByRole("button", { name: "北区标注，切换项目" });
    expect(screen.getByTestId("location").textContent).toBe("/projects/other/data-manager/data");
    expect(screen.getByTestId("location-state")).toHaveTextContent("null");
    expect(screen.queryByRole("dialog", { name: "切换项目" })).toBeNull();
    expect(trigger).not.toBeInTheDocument();
    expect(listRequests).toHaveBeenCalledWith(`limit=20&search=${encodeURIComponent("北区")}`);
    expect(targetRequests).toHaveBeenCalledTimes(1);
  });

  it("preserves a nested learning link without reloading it and keeps the current route when a switch is denied", async () => {
    installApi(response("current", ["project.read", "project.manage"], "owner"));
    const entry = "/projects/current/learning/lineage/model/model1?relation=runs#graph";
    renderNav(entry);

    const actor = userEvent.setup();
    const models = await screen.findByRole("link", { name: "模型与发布", current: "page" });
    const key = screen.getByTestId("location-key").textContent;
    expect(models).toHaveAttribute("href", entry);
    await actor.click(models);
    expect(screen.getByTestId("location-key").textContent).toBe(key);
    expect(screen.getByRole("link", { name: "训练实验" })).toHaveAttribute(
      "href",
      "/projects/current/learning/experiments",
    );
    expect(screen.getByRole("link", { name: "训练数据" })).toHaveAttribute(
      "href",
      "/projects/current/learning/data",
    );
    expect(screen.getByRole("link", { name: "自动训练" })).toHaveAttribute(
      "href",
      "/projects/current/learning/automation",
    );
    expect(screen.getByRole("link", { name: "实验对比" })).toHaveAttribute(
      "href",
      "/projects/current/learning/compare",
    );
    expect(screen.getByRole("link", { name: "主动学习" })).toHaveAttribute(
      "href",
      "/projects/current/learning/active-learning",
    );

    const trigger = screen.getByRole("button", { name: "当前项目，切换项目" });
    trigger.focus();
    await actor.keyboard("{Enter}");
    const picker = await screen.findByRole("dialog", { name: "切换项目" });
    await actor.click(await within(picker).findByRole("button", { name: "加载更多项目" }));
    await actor.click(await within(picker).findByRole("button", { name: /北区标注/ }));
    expect(await within(picker).findByText("无法进入所选项目，请选择其他项目。")).toBeVisible();
    expect(screen.getByTestId("location").textContent).toBe(entry);
    await actor.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "切换项目" })).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("highlights independent project settings routes and links siblings by path", async () => {
    installApi(response("current", ["project.read", "project.manage"], "owner"));
    const entry = "/projects/current/settings/members?q=alice";
    renderNav(entry);

    const members = await screen.findByRole("link", { name: "成员管理", current: "page" });
    expect(members).toHaveAttribute("href", entry);
    expect(screen.getByRole("link", { name: "基本信息" })).toHaveAttribute(
      "href",
      "/projects/current/settings/general",
    );
    expect(screen.getByRole("link", { name: "批次管理" })).toHaveAttribute(
      "href",
      "/projects/current/settings/batches",
    );
    expect(screen.getByRole("link", { name: "模型服务" })).toHaveAttribute(
      "href",
      "/projects/current/settings/ml-backends",
    );
  });

  it("highlights AI preannotation sub-routes in sidebar dropdown and preserves preannotate area on project switch", async () => {
    installApi(
      response("current", ["project.read", "project.manage"], "owner"),
      response("other", ["project.read", "project.manage"], "owner"),
    );
    const entry = "/projects/current/preannotate/pipeline";
    renderNav(entry);

    const pipelineLink = await screen.findByRole("link", {
      name: "流水线编排",
      current: "page",
    });
    expect(pipelineLink).toHaveAttribute("href", entry);
    expect(screen.getByRole("link", { name: "执行预标" })).toHaveAttribute(
      "href",
      "/projects/current/preannotate/run",
    );
    expect(screen.getByRole("link", { name: "队列与历史" })).toHaveAttribute(
      "href",
      "/projects/current/preannotate/jobs",
    );
    expect(screen.getByRole("link", { name: "失败与导入" })).toHaveAttribute(
      "href",
      "/projects/current/preannotate/failures",
    );

    const actor = userEvent.setup();
    const trigger = screen.getByRole("button", { name: "当前项目，切换项目" });
    await actor.click(trigger);
    const picker = await screen.findByRole("dialog", { name: "切换项目" });
    await actor.type(within(picker).getByRole("textbox", { name: "搜索项目" }), "北区");
    await actor.click(await within(picker).findByRole("button", { name: /北区标注/ }));

    await screen.findByRole("button", { name: "北区标注，切换项目" });
    expect(screen.getByTestId("location").textContent).toBe("/projects/other/preannotate/run");
  });

  it("keeps pipeline nav item highlighted on nested /pipeline/new and /pipeline/:id/edit routes", async () => {
    installApi(response("current", ["project.read", "project.manage"], "owner"));
    const entry = "/projects/current/preannotate/pipeline/new";
    renderNav(entry);

    const pipelineLink = await screen.findByRole("link", {
      name: "流水线编排",
      current: "page",
    });
    expect(pipelineLink).toHaveAttribute("href", entry);
  });
});
