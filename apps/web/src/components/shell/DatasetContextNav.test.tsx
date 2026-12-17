import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createAgent } from "@ui-sdk/react/agent";
import { http, HttpResponse } from "msw";
import { Route, Routes, useLocation, useParams } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DatasetResponse } from "@/api/datasets";
import { server } from "@/mocks/server";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import { renderWithProviders } from "@/test/renderWithProviders";

import { DatasetContextNav } from "./DatasetContextNav";

const USER = "admin";
const CURRENT = {
  id: "ds-current",
  display_id: "D-CURRENT",
  name: "道路图像集",
  description: "",
  data_type: "image",
  file_count: 12,
  project_count: 1,
  has_scenes: false,
  is_temporal: false,
  created_at: "2026-07-01T00:00:00Z",
  updated_at: "2026-07-02T00:00:00Z",
  archived_at: null,
  created_by: USER,
} as DatasetResponse;

const OTHER = {
  ...CURRENT,
  id: "ds-other",
  display_id: "D-PCD",
  name: "点云测试集",
  data_type: "point_cloud",
  file_count: 279,
} as DatasetResponse;

const agent = createAgent();

function installApi() {
  const listRequests = vi.fn();
  server.use(
    http.get("*/api/v1/datasets", ({ request }) => {
      const params = new URL(request.url).searchParams;
      listRequests(params.toString());
      const searching = params.get("search") === "点云";
      return HttpResponse.json({
        items: searching ? [OTHER] : [CURRENT, OTHER],
        next_cursor: null,
        has_more: false,
        total: searching ? 1 : 2,
      });
    }),
    http.get("*/api/v1/datasets/ds-current", () => HttpResponse.json(CURRENT)),
    http.get("*/api/v1/datasets/ds-other", () => HttpResponse.json(OTHER)),
  );
  return { listRequests };
}

function Host() {
  const { datasetId = "" } = useParams();
  return <DatasetContextNav datasetId={datasetId} />;
}

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <output data-testid="location">{pathname + search}</output>;
}

function renderNav(entry: string) {
  return renderWithProviders(
    <Routes>
      <Route path="/datasets/:datasetId/*" element={<Host />} />
    </Routes>,
    { initialEntries: [entry], children: <LocationProbe /> },
  );
}

beforeEach(() => seedAuthUser(createTestUser({ id: USER, role: "super_admin" })));
afterEach(() => {
  cleanup();
  resetAuthUser();
});

describe("DatasetContextNav", () => {
  it("renders dedicated dataset navigation grouped cleanly with return preservation", async () => {
    installApi();
    renderNav("/datasets/ds-current/analytics?stats_project=p-1&return=%2Fdatasets%3Fq%3Dcar");

    await screen.findByRole("button", { name: "道路图像集，切换数据集" });
    expect(screen.getByRole("link", { name: "返回数据集" })).toHaveAttribute(
      "href",
      "/datasets?q=car",
    );
    expect(screen.getByRole("link", { name: "数据样本" })).toHaveAttribute(
      "href",
      "/datasets/ds-current?return=%2Fdatasets%3Fq%3Dcar",
    );
    expect(screen.getByRole("link", { name: "来源与同步" })).toHaveAttribute(
      "href",
      "/datasets/ds-current/sources?return=%2Fdatasets%3Fq%3Dcar",
    );
    expect(screen.getByRole("link", { name: "质量检测" })).toHaveAttribute(
      "href",
      "/datasets/ds-current/quality?return=%2Fdatasets%3Fq%3Dcar",
    );
    expect(screen.getByRole("link", { name: "项目关联" })).toHaveAttribute(
      "href",
      "/datasets/ds-current/projects?return=%2Fdatasets%3Fq%3Dcar",
    );
    expect(screen.getByRole("link", { name: "标签统计", current: "page" })).toHaveAttribute(
      "href",
      "/datasets/ds-current/analytics?stats_project=p-1&return=%2Fdatasets%3Fq%3Dcar",
    );
    expect(screen.getByRole("link", { name: "关联训练版本" })).toHaveAttribute(
      "href",
      "/datasets/ds-current/versions?return=%2Fdatasets%3Fq%3Dcar",
    );
    expect(screen.queryByRole("link", { name: "存储管理" })).toBeNull();
    expect(screen.queryByRole("link", { name: "项目模板" })).toBeNull();
  });

  it("loads datasets on demand and switches to another dataset while preserving the active section", async () => {
    const { listRequests } = installApi();
    renderNav("/datasets/ds-current/quality?quality_run=r-1");

    await screen.findByRole("button", { name: "道路图像集，切换数据集" });
    expect(listRequests).not.toHaveBeenCalled();

    await act(async () => {
      const result = await agent.act({
        steps: [{ ref: "道路图像集，切换数据集", action: "press" }],
      });
      expect(result.ok, result.error?.message).toBe(true);
    });

    const picker = await screen.findByRole("dialog", { name: "切换数据集" });
    const actor = userEvent.setup();
    await actor.type(within(picker).getByRole("textbox", { name: "搜索数据集" }), "点云");
    await actor.click(await within(picker).findByRole("link", { name: /点云测试集/ }));

    await screen.findByRole("button", { name: "点云测试集，切换数据集" });
    expect(screen.getByTestId("location").textContent).toBe("/datasets/ds-other/quality");
    expect(screen.queryByRole("dialog", { name: "切换数据集" })).toBeNull();
  });

  it("links back to storage location when opened from /storage", async () => {
    installApi();
    renderNav("/datasets/ds-current?return=%2Fstorage%3Flocation%3Dloc-1");

    await screen.findByRole("button", { name: "道路图像集，切换数据集" });
    expect(screen.getByRole("link", { name: "返回存储位置" })).toHaveAttribute(
      "href",
      "/storage?location=loc-1",
    );
  });
});
