import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { adminPluginDeploymentsApi } from "@/api/adminPluginDeployments";
import { PluginImageBuildModal } from "@/pages/PluginMarket/PluginImageBuildModal";
import { PluginDeployersPage } from "@/pages/PluginMarket/PluginDeployersPage";
import { PluginMarketActorContext } from "@/pages/PluginMarket/pluginMarketTypes";
import { InfraReturnBoundary } from "./InfraReturnBoundary";

function LocationProbe() {
  const location = useLocation();
  return <output aria-label="地址">{location.pathname + location.search}</output>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps the desktop build form, plugin URL and focus across a deployer visit without submitting", async () => {
  vi.stubGlobal("__YOAO_DESKTOP__", { platform: "linux" });
  vi.spyOn(adminPluginDeploymentsApi, "listNodes").mockResolvedValue([]);
  const status = {
    available: false,
    allowed_image_hosts: [],
    allowed_ports: [],
    available_gpus: [],
    owned_installations: [],
    requires_inspection: false,
    nodes: [],
    jobs: [],
  };
  vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue(status);
  const submit = vi.spyOn(adminPluginDeploymentsApi, "submitJob");
  const user = userEvent.setup();
  const url = "/plugins?plugin=rapidocr&pTab=setup";
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <PluginMarketActorContext.Provider
        value={{ role: "super_admin", userId: "admin", userName: "Admin" }}
      >
        <MemoryRouter initialEntries={[url]} future={{ v7_startTransition: true }}>
          <LocationProbe />
          <Routes>
            <Route element={<InfraReturnBoundary />}>
              <Route
                path="/plugins"
                element={
                  <PluginImageBuildModal
                    open
                    prefill={null}
                    deployerStatus={status}
                    statusLoading={false}
                    onRefreshStatus={vi.fn()}
                    onClose={vi.fn()}
                    onJobCompleted={vi.fn()}
                  />
                }
              />
              <Route path="/plugins/deployers" element={<PluginDeployersPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </PluginMarketActorContext.Provider>
    </QueryClientProvider>,
  );
  const tag = await screen.findByLabelText("镜像标签");
  await user.clear(tag);
  await user.type(tag, "cpu-qa");
  await user.click(screen.getByRole("button", { name: "管理部署器" }));
  await screen.findByRole("button", { name: "登记并签发凭据" });
  expect(tag).not.toBeVisible();
  await user.keyboard("{Escape}");
  await user.click(await screen.findByRole("button", { name: "返回构建" }));
  expect(await screen.findByDisplayValue("cpu-qa")).toBeVisible();
  await waitFor(() => expect(screen.getByRole("button", { name: "管理部署器" })).toHaveFocus());
  expect(screen.getByLabelText("地址")).toHaveTextContent(url);
  expect(submit).not.toHaveBeenCalled();
});
