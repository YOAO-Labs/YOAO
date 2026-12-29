import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopManagedRemoteTask,
  DesktopRemoteScope,
  YoaoDesktopBridge,
} from "@/api/desktopBridge";
import { useAuthStore } from "@/stores/authStore";
import { createTestUser } from "@/test/auth";
import { DesktopRemoteComputeSection } from "./DesktopRemoteComputeSection";

function renderWithQuery(scope: DesktopRemoteScope, compact = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <DesktopRemoteComputeSection scope={scope} compact={compact} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("DesktopRemoteComputeSection (D4b)", () => {
  beforeEach(() => {
    useAuthStore.getState().setAuth("token", createTestUser({ role: "super_admin" }));
  });

  afterEach(() => {
    cleanup();
    useAuthStore.getState().logout();
    vi.unstubAllGlobals();
    delete (globalThis as { __YOAO_DESKTOP__?: YoaoDesktopBridge }).__YOAO_DESKTOP__;
    vi.restoreAllMocks();
  });

  it("renders nothing outside desktop environment", () => {
    const { container } = renderWithQuery("training");
    expect(container.firstChild).toBeNull();
  });

  it("reports uncertain managed work for both triggers and clears completed tasks on resume", async () => {
    const tasks: DesktopManagedRemoteTask[] = [
      {
        kind: "training",
        status: "heartbeat_missing",
        nodeId: "training-1",
        nodeLabel: "lab.local",
        taskId: "attempt-1",
        inputMode: "blocked",
      },
      {
        kind: "inference",
        status: "running",
        nodeId: "registry-1",
        nodeLabel: "实验室推理",
        taskId: "batch-1",
        inputMode: "direct_url",
      },
    ];
    let resume: (() => void) | undefined;
    let active = tasks;
    vi.stubGlobal("__YOAO_DESKTOP__", {
      getRemoteComputeSnapshot: async () => ({
        nodes: [],
        tasks: active,
        localAnnotationBlocked: false,
      }),
      evaluateRemoteContinuity: async (trigger, observed) =>
        (observed ?? []).map(({ taskId, nodeId, kind }) => ({
          taskId,
          nodeId,
          kind,
          trigger,
          canContinueOffline: null,
          preservesRemoteLogsAndCheckpoints: null,
          stopsUserManagedRemoteServices: false,
          blocksLocalAnnotation: false,
          summary: trigger === "suspend" ? "休眠可能影响任务" : "退出可能影响任务",
        })),
      onFocusState: (listener) => {
        resume = () =>
          listener({ reason: "resume", visible: true, focused: false, inNativeDialog: false });
        return () => {
          resume = undefined;
        };
      },
    } satisfies YoaoDesktopBridge);

    renderWithQuery("all");
    expect(await screen.findByText("attempt-1")).toBeVisible();
    expect(screen.getByText("batch-1")).toBeVisible();
    expect(screen.getByText(/心跳.*待核实/)).toBeVisible();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText(/已配对|数据授权：|已保留远端检查点/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "休眠影响说明" }));
    expect(await screen.findAllByText("休眠可能影响任务")).toHaveLength(2);
    expect(screen.getAllByText("无法保证离线继续")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "退出影响说明" }));
    expect(await screen.findAllByText("退出可能影响任务")).toHaveLength(2);
    expect(screen.queryByText("休眠可能影响任务")).toBeNull();

    active = [];
    act(() => resume?.());
    await waitFor(() => expect(screen.queryByText("退出可能影响任务")).toBeNull());
    expect(screen.queryByText("batch-1")).toBeNull();
  });

  it("never links project administrators to remote node administration", async () => {
    useAuthStore.getState().setAuth("manager", createTestUser({ role: "project_admin" }));
    vi.stubGlobal("__YOAO_DESKTOP__", {
      getRemoteComputeSnapshot: async () => ({
        nodes: [],
        tasks: [{ kind: "training", taskId: "native-1", status: "running", nodeId: "lab" }],
      }),
    });
    renderWithQuery("training", true);
    expect(await screen.findByText("远端训练算力")).toBeVisible();
    expect(screen.queryByRole("link", { name: "管理远端节点" })).toBeNull();
    act(() => useAuthStore.getState().setAuth("admin", createTestUser({ role: "super_admin" })));
    expect(await screen.findByRole("link", { name: "管理远端节点" })).toHaveAttribute(
      "href",
      "/remote-nodes",
    );
  });

  it("displays remote GPU nodes, fingerprint change alert, transfer progress, and continuity notices", async () => {
    const evaluateRemoteContinuity = vi.fn().mockResolvedValue([
      {
        taskId: "train-job-1",
        nodeId: "gpu-lab-1",
        kind: "training",
        trigger: "suspend",
        canContinueOffline: true,
        preservesRemoteLogsAndCheckpoints: true,
        stopsUserManagedRemoteServices: false,
        blocksLocalAnnotation: false,
        summary: "独立回程和租约有效，休眠期间远端继续训练。",
      },
    ]);

    (globalThis as { __YOAO_DESKTOP__?: YoaoDesktopBridge }).__YOAO_DESKTOP__ = {
      getRemoteComputeSnapshot: vi.fn().mockResolvedValue({
        localAnnotationBlocked: false,
        nodes: [
          {
            nodeId: "gpu-lab-1",
            label: "实验室 RTX 4060",
            host: "192.168.10.22",
            port: 22,
            pairingState: "paired",
            managementSshConnected: false,
            dataGrantActive: true,
            pendingRemoteCleanup: false,
            localManagementExposed: false,
          },
          {
            nodeId: "gpu-lab-2",
            label: "备用节点",
            host: "192.168.10.23",
            port: 22,
            pairingState: "fingerprint_changed",
            managementSshConnected: false,
            dataGrantActive: false,
            pendingRemoteCleanup: false,
            localManagementExposed: false,
          },
        ],
        tasks: [
          {
            taskId: "train-job-1",
            attemptId: "att-1",
            attemptGeneration: 1,
            nodeId: "gpu-lab-1",
            kind: "training",
            transportMode: "bidirectional_lan",
            status: "running",
            leaseExpiresAtMs: Date.now() + 60_000,
            totalBytes: 1024 * 1024 * 100,
            transferredBytes: 1024 * 1024 * 50,
            datasetCacheHit: true,
            hasRemoteCheckpoint: true,
            hasPendingArtifacts: true,
            lastRecoveryAction: "resume_artifact_upload",
            detail: "epoch 3/10",
          },
          {
            taskId: "infer-job-1",
            attemptId: "att-2",
            attemptGeneration: 1,
            nodeId: "gpu-lab-1",
            kind: "inference",
            transportMode: "outbound_ssh_only",
            status: "running",
            leaseExpiresAtMs: Date.now() + 60_000,
            totalBytes: 1024,
            transferredBytes: 1024,
            datasetCacheHit: false,
            hasRemoteCheckpoint: false,
            hasPendingArtifacts: false,
            lastRecoveryAction: null,
            detail: "batch 1/2",
          },
        ],
      }),
      evaluateRemoteContinuity,
    };

    renderWithQuery("training");

    expect(await screen.findByText("远端训练 GPU 节点")).toBeVisible();
    expect(screen.getByText("实验室 RTX 4060")).toBeVisible();
    expect(screen.getAllByText("管理 SSH：已断开")).toHaveLength(2);
    expect(screen.getByText("数据授权：有效")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(/SSH 指纹已变化/);
    expect(screen.getByText("train-job-1")).toBeVisible();
    expect(screen.queryByText("infer-job-1")).toBeNull();
    expect(screen.getByText("数据集命中缓存")).toBeVisible();
    expect(screen.getByText("唤醒对账：继续断点续传待回传产物")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "休眠影响说明" }));
    expect(await screen.findByText("离线可继续运行")).toBeVisible();
    expect(screen.getByText("独立回程和租约有效，休眠期间远端继续训练。")).toBeVisible();
  });
});
