import type { ComponentProps } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import { Step4Ai } from "@/components/projects/steps/Step4Ai";
import type { FormState } from "@/components/projects/CreateProjectWizard";
import { useAuthStore } from "@/stores/authStore";
import { createTestUser, resetAuthUser } from "@/test/auth";

import { AIPredictionPopover } from "./AIInspectorPanel";

function makeMinimalCfg(): ComponentProps<typeof AIPredictionPopover>["cfg"] {
  return {
    backendId: null,
    prompt: "",
    setPrompt: vi.fn(),
    isDocMode: false,
    isGeometricBackend: false,
    configReady: false,
    sourceBatchableWarning: null,
  } as unknown as ComponentProps<typeof AIPredictionPopover>["cfg"];
}

function makeFormState(overrides: Partial<FormState> = {}): FormState {
  return {
    name: "Demo",
    description: "",
    dataType: "image",
    typeKey: "image-det",
    aiEnabled: true,
    mlBackendSourceId: "",
    classes: [],
    ...overrides,
  } as unknown as FormState;
}

describe("W3a entry points: Workbench AIPredictionPopover & Step4Ai", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    resetAuthUser();
  });

  it("shows direct Plugin Market CTA carrying project_id and return_to for super_admin and project_admin when no backends exist", () => {
    for (const role of ["super_admin", "project_admin"] as const) {
      useAuthStore.getState().setAuth("jwt", createTestUser({ role }));
      const { unmount } = render(
        <MemoryRouter initialEntries={["/projects/proj-42/tasks/t-1?frame=0"]}>
          <Routes>
            <Route
              path="/projects/:projectId/tasks/:taskId"
              element={
                <AIPredictionPopover
                  aiModel="未配置"
                  aiRunning={false}
                  aiBoxCount={0}
                  confThreshold={0.25}
                  aiTakeoverRate={0}
                  onClose={vi.fn()}
                  onRunAi={vi.fn()}
                  onAcceptAll={vi.fn()}
                  onSetConfThreshold={vi.fn()}
                  cfg={makeMinimalCfg()}
                  backends={[]}
                  projectId="proj-42"
                />
              }
            />
          </Routes>
        </MemoryRouter>,
      );

      const cta = screen.getByTestId("ai-popover-market-cta");
      expect(cta).toHaveAttribute(
        "href",
        "/plugins?cat=inference&project_id=proj-42&return_to=%2Fprojects%2Fproj-42%2Ftasks%2Ft-1%3Fframe%3D0",
      );
      expect(screen.queryByTestId("ai-popover-contact-admin")).toBeNull();
      unmount();
    }
  });

  it("shows contact-admin hint and hides admin CTA for employee and viewer when no backends exist", () => {
    for (const role of ["employee", "viewer"] as const) {
      useAuthStore.getState().setAuth("jwt", createTestUser({ role }));
      const { unmount } = render(
        <MemoryRouter initialEntries={["/projects/proj-42/tasks/t-1"]}>
          <AIPredictionPopover
            aiModel="未配置"
            aiRunning={false}
            aiBoxCount={0}
            confThreshold={0.25}
            aiTakeoverRate={0}
            onClose={vi.fn()}
            onRunAi={vi.fn()}
            onAcceptAll={vi.fn()}
            onSetConfThreshold={vi.fn()}
            cfg={makeMinimalCfg()}
            backends={[]}
            projectId="proj-42"
          />
        </MemoryRouter>,
      );

      expect(screen.getByTestId("ai-popover-contact-admin")).toHaveTextContent(
        "请联系管理员配置模型服务",
      );
      expect(screen.queryByTestId("ai-popover-market-cta")).toBeNull();
      unmount();
    }
  });

  it("shows automatic on-demand note in Step4Ai personal edition without calling admin listAll", () => {
    const listAllSpy = vi.spyOn(adminMlIntegrationsApi, "listAll");
    useAuthStore
      .getState()
      .setAuth("jwt", createTestUser({ role: "super_admin", edition: "personal" }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Step4Ai form={makeFormState()} setForm={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(
      screen.getByText(/个人版模式：当前已启用的兼容推理服务会自动对本项目按需可用/),
    ).toBeInTheDocument();
    expect(listAllSpy).not.toHaveBeenCalled();
  });

  it("avoids super-admin-only listAll call for project_admin in Step4Ai team edition", () => {
    const listAllSpy = vi.spyOn(adminMlIntegrationsApi, "listAll");
    useAuthStore
      .getState()
      .setAuth("jwt", createTestUser({ role: "project_admin", edition: "team" }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Step4Ai form={makeFormState()} setForm={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(screen.getByText(/团队版模式/)).toBeInTheDocument();
    expect(listAllSpy).not.toHaveBeenCalled();
  });
});
