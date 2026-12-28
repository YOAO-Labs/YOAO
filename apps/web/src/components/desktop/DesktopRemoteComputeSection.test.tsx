import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { YoaoDesktopBridge } from "@/api/desktopBridge";
import { DesktopRemoteComputeSection } from "./DesktopRemoteComputeSection";

function renderWithQuery(scope: "inference" | "training") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <DesktopRemoteComputeSection scope={scope} />
    </QueryClientProvider>,
  );
}

describe("DesktopRemoteComputeSection (D4b)", () => {
  afterEach(() => {
    cleanup();
    delete (globalThis as { __YOAO_DESKTOP__?: YoaoDesktopBridge }).__YOAO_DESKTOP__;
    vi.restoreAllMocks();
  });

  it("renders nothing outside desktop environment", () => {
    const { container } = renderWithQuery("training");
    expect(container.firstChild).toBeNull();
  });

  it("displays remote GPU nodes, fingerprint change alert, transfer progress, and continuity notices", async () => {
    const evaluateRemoteContinuity = vi.fn().mockResolvedValue([
      {
        taskId: "train-job-1",
        nodeId: "gpu-lab-1",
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
    await waitFor(() => {
      expect(evaluateRemoteContinuity).toHaveBeenCalledWith("suspend");
    });
    expect(await screen.findByText("离线可继续运行")).toBeVisible();
    expect(screen.getByText("独立回程和租约有效，休眠期间远端继续训练。")).toBeVisible();
  });
});
