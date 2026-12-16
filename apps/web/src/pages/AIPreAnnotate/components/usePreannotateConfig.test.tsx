import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mlBackendsApi } from "@/api/ml-backends";
import { modelCatalogApi } from "@/api/modelCatalog";
import { projectsApi } from "@/api/projects";
import { usePreannotateConfig } from "./usePreannotateConfig";

describe("usePreannotateConfig projectId query guard", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defers backend setup and capabilities queries until projectId is non-empty", async () => {
    const setupSpy = vi.spyOn(mlBackendsApi, "setup").mockResolvedValue({
      name: "test-backend",
      version: "1",
      models: [],
    } as never);
    const capabilitiesSpy = vi.spyOn(mlBackendsApi, "capabilities").mockResolvedValue({
      name: "test-backend",
      version: "1",
      models: [],
    } as never);
    vi.spyOn(projectsApi, "get").mockResolvedValue({
      id: "proj-1",
      name: "Test",
      type_key: "video-track",
      data_type: "video",
      classes_config: {},
    } as never);
    vi.spyOn(modelCatalogApi, "list").mockResolvedValue({
      items: [],
      current_release: null,
    } as never);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { rerender, unmount } = renderHook(
      ({ projectId }: { projectId: string }) =>
        usePreannotateConfig({
          executionScope: "workbench",
          projectId,
          backendId: "backend-1",
          executionUnit: "frame",
        }),
      { initialProps: { projectId: "" }, wrapper },
    );

    await Promise.resolve();
    expect(setupSpy).not.toHaveBeenCalled();
    expect(capabilitiesSpy).not.toHaveBeenCalled();

    rerender({ projectId: "proj-1" });

    await waitFor(() => {
      expect(setupSpy).toHaveBeenCalledWith("proj-1", "backend-1");
      expect(capabilitiesSpy).toHaveBeenCalledWith("proj-1", "backend-1");
    });

    unmount();
  });
});
