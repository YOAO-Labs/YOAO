import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { Route, Routes, useLocation } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import { Sidebar } from "@/components/shell/Sidebar";
import { server } from "@/mocks/server";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import { renderWithProviders } from "@/test/renderWithProviders";
import { ModelMarketPage } from "./ModelMarketPage";

afterEach(() => {
  cleanup();
  resetAuthUser();
  localStorage.removeItem("token");
});

it.each([
  ["runtime", "/plugins?tab=governance"],
  ["failed", "/ai-pre/jobs?status=failed"],
])("旧链接 tab=%s 直接跳转，不请求模型市场数据", async (tab, destination) => {
  seedAuthUser(createTestUser({ role: "project_admin" }));
  function Destination() {
    const { pathname, search } = useLocation();
    return <output>{pathname + search}</output>;
  }
  renderWithProviders(
    <Routes>
      <Route path="/model-market" element={<ModelMarketPage />} />
      <Route path="*" element={<Destination />} />
    </Routes>,
    { initialEntries: [`/model-market?tab=${tab}`] },
  );
  expect(await screen.findByText(destination)).toBeVisible();
});

it("项目管理员仅用目录和协议的只读接口就能浏览模型，不读取超管观测", async () => {
  seedAuthUser(createTestUser({ role: "project_admin" }));
  server.use(
    http.get("*/api/v1/admin/failed-predictions", () =>
      HttpResponse.json({ items: [], total: 0, page: 1, page_size: 1 }),
    ),
    http.get("*/api/v1/model-catalog", () =>
      HttpResponse.json({
        items: [],
        total: 0,
        page: 1,
        page_size: 200,
        projects: [{ id: "owned", name: "仅我管理的项目" }],
        task_counts: {},
      }),
    ),
    http.get("*/api/v1/ml-capabilities/protocol", () =>
      HttpResponse.json({
        version: "2",
        infras: [],
        prompts: [],
        inputs: [],
        modalities: [],
        geometries: [],
        tasks: [
          {
            id: "detect",
            label: "公开检测协议",
            summary: "公共协议",
            default_geometry: [],
            default_modalities: [],
            typical_models: [],
            suggested_backends: [],
            protocol_notes: "",
          },
        ],
      }),
    ),
  );
  const user = userEvent.setup();
  renderWithProviders(
    <>
      <Sidebar reviewCount={0} />
      <ModelMarketPage />
    </>,
    { initialEntries: ["/model-market"] },
  );
  expect(await screen.findByText(/没有匹配的模型/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "筛选" }));
  await user.click(await screen.findByRole("combobox", { name: "项目" }));
  expect(await screen.findByRole("option", { name: "仅我管理的项目" })).toBeInTheDocument();
  await user.keyboard("{Escape}");
  await user.keyboard("{Escape}");
  const nav = within(screen.getByRole("navigation", { name: "智能与模型" }));
  expect(nav.queryByRole("link", { name: "运行时观测" })).not.toBeInTheDocument();
  expect(nav.getByRole("link", { name: "注册管理" })).toBeVisible();
  await user.click(nav.getByRole("link", { name: "协议能力" }));
  expect(await screen.findByRole("heading", { name: "公开检测协议 detect" })).toBeVisible();
  expect(screen.getByRole("link", { name: "查看模型（0）" })).toHaveAttribute(
    "href",
    "/model-market?model_task=detect",
  );
});
