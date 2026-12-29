import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  registerDesktopUnsavedGuard,
  sanitizeDesktopNavigateRoute,
  shouldResetOnDesktopFocusEvent,
  type DesktopCommandId,
  type DesktopFocusStateEvent,
  type YoaoDesktopBridge,
} from "@/api/desktopBridge";
import { apiClient } from "@/api/client";
import type { MeResponse } from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";
import { createTestUser } from "@/test/auth";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { DesktopBridgeHost } from "./DesktopBridgeHost";
import { FilesystemLocationsPanel } from "@/components/connections/FilesystemLocationsPanel";

vi.mock("@/components/ui/decisionDialog", () => ({
  confirmDialog: vi.fn(),
}));

const toastPush = vi.fn();
vi.mock("@/components/ui/Toast", () => ({
  useToastStore: (selector: (s: { push: typeof toastPush }) => unknown) =>
    selector({ push: toastPush }),
}));

function LocationEcho() {
  const loc = useLocation();
  return <div data-testid="loc">{`${loc.pathname}${loc.search}`}</div>;
}

describe("DesktopBridgeHost & desktop bridge contracts", () => {
  let commandListeners: Array<(cmd: DesktopCommandId) => void>;
  let navigateListeners: Array<(route: string) => void>;
  let focusListeners: Array<(event: DesktopFocusStateEvent) => void>;
  let mockBridge: YoaoDesktopBridge;
  let queryClient: QueryClient;

  beforeEach(() => {
    commandListeners = [];
    navigateListeners = [];
    focusListeners = [];
    toastPush.mockReset();
    vi.mocked(confirmDialog).mockReset();

    mockBridge = {
      platform: "linux",
      onCommand: (listener) => {
        commandListeners.push(listener);
        return () => {
          commandListeners = commandListeners.filter((item) => item !== listener);
        };
      },
      onNavigate: (listener) => {
        navigateListeners.push(listener);
        return () => {
          navigateListeners = navigateListeners.filter((item) => item !== listener);
        };
      },
      onFocusState: (listener) => {
        focusListeners.push(listener);
        return () => {
          focusListeners = focusListeners.filter((item) => item !== listener);
        };
      },
      pickAndGrantFolder: vi.fn().mockResolvedValue({
        ok: true,
        cancelled: false,
        grant: {
          rootHandle: "local-grant-01",
          grantRevision: 1,
          status: "active",
          label: "街景标注集",
        },
      }),
      relocateFolder: vi.fn().mockResolvedValue({
        ok: true,
        cancelled: false,
        grant: {
          rootHandle: "local-grant-01",
          grantRevision: 2,
          status: "active",
          label: "街景标注集",
        },
      }),
      revokeFolder: vi.fn().mockResolvedValue({
        ok: true,
        cancelled: false,
        grant: {
          rootHandle: "local-grant-01",
          grantRevision: 2,
          status: "revoked",
          label: "街景标注集",
        },
      }),
      listFolderGrants: vi.fn().mockResolvedValue([
        {
          rootHandle: "local-grant-01",
          grantRevision: 1,
          status: "active",
          label: "街景标注集",
        },
      ]),
      openRedactedDiagnostics: vi.fn().mockResolvedValue({
        generatedAt: "2026-12-28T07:00:00Z",
        startupState: {
          phase: "ready",
          detail: "All services healthy",
          failedComponent: null,
          errorMessage: null,
          canRetry: false,
          appOrigin: "http://127.0.0.1:41234",
        },
        hostStatus: "postgres=running api=running",
        recentLogs: "[redacted] supervisor ready",
      }),
      getReleaseInfo: vi.fn().mockResolvedValue({
        name: "YOAO Personal",
        version: "0.26.2",
        platform: "linux",
        arch: "x64",
        signing: "gpg",
        notarization: "n/a",
        releaseEligible: true,
        bundledComponents: ["yoao-host"],
        runtimeIncluded: true,
        complianceBlockers: [],
        licenses: {},
        supportedMaxSchema: 4,
        persistedDataSchemaVersion: 4,
      }),
      getGraphicsProfile: vi.fn().mockResolvedValue({
        mode: "hardware",
        consecutiveCrashes: 0,
        lastCrashAt: null,
        lastCrashReason: null,
        platform: "linux",
        hardwareBackend: "vulkan-vaapi",
        switches: [],
        updatedAt: "2026-12-28T07:00:00Z",
      }),
      getAssetTelemetry: vi.fn().mockResolvedValue({
        directBytesDelivered: 2048,
        apiMediaProxyBytes: 0,
        requestsServed: 4,
        requestsRejected: 0,
        streamsAbortedOnRevocation: 0,
      }),
      getRemoteComputeSnapshot: vi.fn().mockResolvedValue({
        nodes: [],
        tasks: [],
        localAnnotationBlocked: false,
      }),
      prepareUninstall: vi.fn().mockResolvedValue({
        appDir: "/opt/yoao",
        userDataDir: "/home/user/.local/share/yoao",
        preservesUserDataByDefault: true,
        authorizedOriginalsPreserved: true,
        authorizedRootCount: 1,
      }),
      registerUnsavedGuard: vi.fn(() => () => {}),
    };

    (globalThis as { __YOAO_DESKTOP__?: YoaoDesktopBridge }).__YOAO_DESKTOP__ = mockBridge;
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    useAuthStore.getState().setAuth("local-token", {
      id: "local-user-1",
      role: "super_admin",
      edition: "personal",
      name: "本机用户",
      email: "local@yoao.local",
    } as MeResponse);
  });

  afterEach(() => {
    cleanup();
    useAuthStore.getState().logout();
    delete (globalThis as { __YOAO_DESKTOP__?: YoaoDesktopBridge }).__YOAO_DESKTOP__;
    vi.restoreAllMocks();
  });

  it("sanitizes desktop routes and classifies focus reset events accurately", () => {
    expect(sanitizeDesktopNavigateRoute("/projects/p1/annotate")).toBe("/projects/p1/annotate");
    expect(sanitizeDesktopNavigateRoute("//evil.example/x")).toBeNull();
    expect(sanitizeDesktopNavigateRoute("https://evil.example")).toBeNull();
    expect(sanitizeDesktopNavigateRoute("/ok\nheader")).toBeNull();

    expect(
      shouldResetOnDesktopFocusEvent({
        focused: false,
        visible: true,
        inNativeDialog: false,
        reason: "blur",
      }),
    ).toBe(true);
    expect(
      shouldResetOnDesktopFocusEvent({
        focused: true,
        visible: true,
        inNativeDialog: true,
        reason: "dialog_open",
      }),
    ).toBe(true);
    expect(
      shouldResetOnDesktopFocusEvent({
        focused: true,
        visible: true,
        inNativeDialog: false,
        reason: "suspend",
      }),
    ).toBe(true);
    expect(
      shouldResetOnDesktopFocusEvent({
        focused: true,
        visible: true,
        inNativeDialog: false,
        reason: "focus",
      }),
    ).toBe(false);
  });

  it("routes safe onNavigate paths and ignores invalid or unauthenticated routes", () => {
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/dashboard"]}>
          <DesktopBridgeHost />
          <LocationEcho />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    act(() => {
      navigateListeners[0]("//attacker.example");
    });
    expect(screen.getByTestId("loc")).toHaveTextContent("/dashboard");

    act(() => {
      navigateListeners[0]("/datasets?import=1");
    });
    expect(screen.getByTestId("loc")).toHaveTextContent("/datasets?import=1");
  });

  it("handles open_folder cancellation without navigation and navigates on grant from management pages", async () => {
    vi.mocked(mockBridge.pickAndGrantFolder!).mockResolvedValueOnce({
      ok: false,
      cancelled: true,
      grant: null,
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/dashboard"]}>
          <DesktopBridgeHost />
          <LocationEcho />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await act(async () => {
      commandListeners[0]("open_folder");
    });
    expect(screen.getByTestId("loc")).toHaveTextContent("/dashboard");
    expect(toastPush).not.toHaveBeenCalled();

    await act(async () => {
      commandListeners[0]("open_folder");
    });
    await waitFor(() => {
      expect(screen.getByTestId("loc")).toHaveTextContent(
        "/storage?tab=locations&desktopGrant=local-grant-01",
      );
    });
    expect(toastPush).toHaveBeenCalledWith(
      expect.objectContaining({ msg: "已授权本机文件夹「街景标注集」", kind: "success" }),
    );
  });

  it("guards open_folder when workbench has unsaved changes and stays on workbench after grant", async () => {
    const unregister = registerDesktopUnsavedGuard(() => true);
    try {
      vi.mocked(confirmDialog).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

      render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/projects/p1/annotate?task=t1"]}>
            <DesktopBridgeHost />
            <LocationEcho />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      await act(async () => {
        commandListeners[0]("open_folder");
      });
      expect(confirmDialog).toHaveBeenCalledTimes(1);
      expect(mockBridge.pickAndGrantFolder).not.toHaveBeenCalled();

      await act(async () => {
        commandListeners[0]("open_folder");
      });
      await waitFor(() => {
        expect(mockBridge.pickAndGrantFolder).toHaveBeenCalledTimes(1);
      });
      expect(screen.getByTestId("loc")).toHaveTextContent("/projects/p1/annotate?task=t1");
    } finally {
      unregister();
    }
  });

  it("opens redacted diagnostics modal on open_diagnostics command", async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/dashboard"]}>
          <DesktopBridgeHost />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    act(() => {
      commandListeners[0]("open_diagnostics");
    });

    expect(await screen.findByText("桌面诊断与运行信息")).toBeVisible();
    expect(await screen.findByText("[redacted] supervisor ready")).toBeVisible();
    expect(screen.getByText(/0\.26\.2/)).toBeVisible();
  });

  it("closes managed diagnostics when the same account loses administrator access", async () => {
    vi.mocked(mockBridge.getRemoteComputeSnapshot!).mockResolvedValue({
      nodes: [],
      tasks: [
        {
          taskId: "private-attempt",
          nodeId: "lab",
          nodeLabel: "训练机",
          kind: "training",
          status: "slot_occupied",
          inputMode: "blocked",
        },
      ],
      localAnnotationBlocked: false,
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <DesktopBridgeHost />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    act(() => commandListeners[0]("open_diagnostics"));
    expect(await screen.findByText("private-attempt")).toBeInTheDocument();
    act(() => {
      useAuthStore
        .getState()
        .setUser(createTestUser({ id: "local-user-1", role: "project_admin" }));
    });
    expect(screen.queryByText("private-attempt")).not.toBeInTheDocument();
  });

  it("renders desktop folder grant controls in FilesystemLocationsPanel with opaque handles", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url: string) => {
      if (url === "/storage-locations/roots") return ["local-grant-01"];
      return { items: [], total: 0, has_more: false };
    });
    vi.mocked(confirmDialog).mockResolvedValue(true);

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/storage?tab=locations"]}>
          <FilesystemLocationsPanel />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("button", { name: "授权本机文件夹…" })).toBeVisible();
    expect(await screen.findByText("街景标注集")).toBeVisible();
    expect(screen.getByText("local-grant-01 · r1")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "撤销授权" }));
    await waitFor(() => {
      expect(mockBridge.revokeFolder).toHaveBeenCalledWith("local-grant-01");
    });
  });
});
