import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { adminPluginDeploymentsApi } from "@/api/adminPluginDeployments";
import { adminTrainerPluginsApi, type TrainerTrialJobOut } from "@/api/adminTrainerPlugins";
import { adminTrainingNodesApi, type TrainingNodeOut } from "@/api/adminTrainingNodes";
import { TrainerContainerOnboardModal } from "./TrainerContainerOnboardModal";

vi.mock("@/api/adminTrainingNodes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminTrainingNodes")>();
  return {
    ...actual,
    adminTrainingNodesApi: {
      ...actual.adminTrainingNodesApi,
      listNodes: vi.fn().mockResolvedValue([]),
      provisionNode: vi.fn(),
      revokeNode: vi.fn(),
    },
  };
});

vi.mock("@/api/adminTrainerPlugins", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminTrainerPlugins")>();
  return {
    ...actual,
    adminTrainerPluginsApi: {
      ...actual.adminTrainerPluginsApi,
      startTrial: vi.fn(),
      getTrial: vi.fn(),
      cancelTrial: vi.fn(),
    },
  };
});

vi.mock("@/api/adminPluginDeployments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminPluginDeployments")>();
  return {
    ...actual,
    adminPluginDeploymentsApi: {
      ...actual.adminPluginDeploymentsApi,
      submitJob: vi.fn(),
      resolveImage: vi.fn(),
    },
  };
});

function makeTrialJob(overrides: Partial<TrainerTrialJobOut> = {}): TrainerTrialJobOut {
  return {
    id: "trial-001",
    plugin_id: "yoao.trainer.libreyolo",
    execution_mode: "container",
    artifact: `ghcr.io/yoao-labs/trainer-libreyolo@sha256:${"a".repeat(64)}`,
    artifact_identity: null,
    source_tier: "third_party",
    security_profile: "default",
    auto_enable: true,
    target_resource_id: null,
    status: "queued",
    phase: "queued",
    cancel_requested: false,
    resource_id: "local/cpu-0",
    executor_id: "executor-1",
    exit_code: null,
    logs: [],
    trial_evidence: null,
    qualification_report_sha256: null,
    result_plugin: null,
    error_code: null,
    error_message: null,
    trial_published: false,
    heartbeat_at: null,
    started_at: null,
    completed_at: null,
    created_at: "2026-12-18T12:00:00Z",
    updated_at: "2026-12-18T12:00:00Z",
    ...overrides,
  };
}

function makeOnlineNode(overrides: Partial<TrainingNodeOut> = {}): TrainingNodeOut {
  return {
    node_id: "local-node",
    host: "127.0.0.1",
    install_mode: "local",
    api_base_url: "http://127.0.0.1:8000",
    preview_slot_id: "preview-cpu",
    lifecycle_state: "claimable",
    revoked: false,
    created_at: "2026-12-18T12:00:00Z",
    updated_at: "2026-12-18T12:00:00Z",
    slots: [
      {
        slot_id: "cpu-0",
        purpose: "training",
        resource_id: "local-node/cpu-0",
        device_kind: "cpu",
        state_dir: "/var/lib/yoao-training-executor/local-node/cpu-0",
        token_id: "tok-local-cpu",
        installed: true,
        online: true,
        claimable: true,
        lifecycle_state: "claimable",
        execution_modes: ["local_process"],
        discovered_local_plugins: [
          {
            plugin_id: "yoao.trainer.libreyolo",
            version: "1.0.0",
            display_name: "LibreYOLO Trainer",
            package_dir: "/opt/trainers/libreyolo",
            package_digest: "abcdef123456" + "0".repeat(52),
            manifest_sha256: "1".repeat(64),
            entrypoint_sha256: "2".repeat(64),
            entrypoint: ["python3", "-m", "libreyolo_trainer"],
            node_id: "local-node",
            resource_id: "local-node/cpu-0",
          },
        ],
        revoked: false,
        created_at: "2026-12-18T12:00:00Z",
      },
    ],
    ...overrides,
  };
}

function renderModal(modal: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{modal}</QueryClientProvider>);
}

describe("TrainerContainerOnboardModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(adminTrainingNodesApi.listNodes).mockResolvedValue([]);
  });

  it("auto-selects a unique matching discovered local package on a local-only online slot without Docker or manual package path", async () => {
    const digest = "abcdef123456" + "0".repeat(52);
    const onJobCompleted = vi.fn();
    vi.mocked(adminTrainingNodesApi.listNodes).mockResolvedValueOnce([makeOnlineNode()]);
    vi.mocked(adminTrainerPluginsApi.startTrial).mockResolvedValueOnce(
      makeTrialJob({
        id: "trial-local-1",
        execution_mode: "local_process",
        artifact: null,
        artifact_identity: {
          plugin_id: "yoao.trainer.libreyolo",
          node_id: "local-node",
          resource_id: "local-node/cpu-0",
          package_digest: digest,
        },
        target_resource_id: "local-node/cpu-0",
        resource_id: "local-node/cpu-0",
        status: "succeeded",
        phase: "completed",
      }),
    );

    renderModal(
      <TrainerContainerOnboardModal
        open={true}
        prefill={{ catalogId: "yoao.trainer.libreyolo", displayName: "LibreYOLO" }}
        deployerStatus={null}
        statusLoading={false}
        onRefreshStatus={vi.fn()}
        onClose={vi.fn()}
        onJobCompleted={onJobCompleted}
      />,
    );

    expect(await screen.findByText("abcdef123456…")).toBeInTheDocument();
    expect(screen.queryByLabelText("可信训练器包目录")).toBeNull();
    expect(screen.queryByLabelText("训练器镜像引用")).toBeNull();
    const bodyText = document.body.textContent ?? "";
    expect(bodyText).not.toContain("local-plugins.json");
    expect(bodyText).not.toContain("TRAINING_LOCAL_PLUGINS");
    expect(bodyText).toContain("不会自动启动正式训练");

    fireEvent.click(screen.getByRole("button", { name: "发起执行器自动核验" }));

    await waitFor(() => {
      expect(adminTrainerPluginsApi.startTrial).toHaveBeenCalledTimes(1);
      expect(adminTrainerPluginsApi.startTrial).toHaveBeenCalledWith({
        execution_mode: "local_process",
        plugin_id: "yoao.trainer.libreyolo",
        target_resource_id: "local-node/cpu-0",
        artifact_digest: digest,
        catalog_id: "yoao.trainer.libreyolo",
        auto_enable: true,
      });
    });

    const sentPayload = vi.mocked(adminTrainerPluginsApi.startTrial).mock.calls[0][0];
    expect(sentPayload).not.toHaveProperty("package_path");
    expect(adminPluginDeploymentsApi.submitJob).not.toHaveBeenCalled();
    expect(await screen.findByText("试训核验通过")).toBeInTheDocument();
    expect(onJobCompleted).toHaveBeenCalledTimes(1);
  });

  it("clears stale selection state cleanly when switching between local_process and container modes", async () => {
    const dualNode = makeOnlineNode({
      slots: [
        {
          ...makeOnlineNode().slots[0],
          resource_id: "dual-node/gpu-0",
          execution_modes: ["container", "local_process"],
        },
      ],
    });
    const digestImage = `ghcr.io/yoao-labs/trainer-libreyolo@sha256:${"b".repeat(64)}`;
    vi.mocked(adminTrainingNodesApi.listNodes).mockResolvedValueOnce([dualNode]);
    vi.mocked(adminTrainerPluginsApi.startTrial).mockResolvedValueOnce(
      makeTrialJob({
        artifact: digestImage,
        target_resource_id: "dual-node/gpu-0",
        status: "succeeded",
        phase: "completed",
      }),
    );

    renderModal(
      <TrainerContainerOnboardModal
        open={true}
        prefill={{ catalogId: "yoao.trainer.libreyolo", displayName: "LibreYOLO" }}
        deployerStatus={null}
        statusLoading={false}
        onRefreshStatus={vi.fn()}
        onClose={vi.fn()}
        onJobCompleted={vi.fn()}
      />,
    );

    await screen.findByText("dual-node/gpu-0");

    fireEvent.change(screen.getByLabelText("训练器镜像引用"), {
      target: { value: digestImage },
    });

    fireEvent.click(screen.getByRole("combobox", { name: "训练器交付方式" }));
    fireEvent.click(await screen.findByText("本机已发现训练器包（无需 Docker）"));
    expect(screen.queryByLabelText("训练器镜像引用")).toBeNull();
    expect(await screen.findByText("abcdef123456…")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("combobox", { name: "训练器交付方式" }));
    fireEvent.click(await screen.findByText("容器镜像"));
    expect(screen.queryByText("abcdef123456…")).toBeNull();
    expect((screen.getByLabelText("训练器镜像引用") as HTMLInputElement).value).toBe("");

    fireEvent.change(screen.getByLabelText("训练器镜像引用"), {
      target: { value: digestImage },
    });
    fireEvent.click(screen.getByRole("combobox", { name: "目标训练槽（选填）" }));
    const slotOptions = await screen.findAllByText("dual-node/gpu-0");
    fireEvent.click(slotOptions[slotOptions.length - 1]);

    fireEvent.click(screen.getByRole("button", { name: "发起执行器自动核验" }));

    await waitFor(() => {
      expect(adminTrainerPluginsApi.startTrial).toHaveBeenCalledWith({
        execution_mode: "container",
        image: digestImage,
        plugin_id: null,
        catalog_id: "yoao.trainer.libreyolo",
        target_resource_id: "dual-node/gpu-0",
        artifact_digest: null,
        auto_enable: true,
      });
    });
  });

  it("dispatches container onboarding directly to the training executor without self-asserted official source tier or manual JSON report", async () => {
    const digestImage = `ghcr.io/yoao-labs/trainer-libreyolo@sha256:${"b".repeat(64)}`;
    const onJobCompleted = vi.fn();

    vi.mocked(adminTrainerPluginsApi.startTrial).mockResolvedValueOnce(
      makeTrialJob({
        artifact: digestImage,
        status: "succeeded",
        phase: "completed",
        exit_code: 0,
        trial_evidence: {
          protocol_version: "yoao-trainer/v1",
          validate_config_ok: true,
          real_train_ok: true,
          exit_code: 0,
          events_count: 3,
          events_sha256: "c".repeat(64),
          result_sha256: "d".repeat(64),
          weights: [{ path: "best.pt", sha256: "e".repeat(64), size_bytes: 1024 }],
          checkpoints: [{ path: "checkpoint-0001.pt", sha256: "f".repeat(64), size_bytes: 2048 }],
          loaded_members: ["train:00000000-0000-4000-8000-000000005b11"],
          trial_published: false,
        },
        result_plugin: {
          id: "00000000-0000-4000-8000-000000000001",
          plugin_id: "yoao.trainer.libreyolo",
          version: "1.0.0",
          extension_point: "trainer",
          framework_id: "libreyolo",
          display_name: "LibreYOLO Trainer",
          source_tier: "third_party",
          execution_mode: "container",
          status: "enabled",
          revision: 3,
          protocol_version: "yoao-trainer/v1",
          artifact: digestImage,
          entrypoint: ["python", "-m", "trainer"],
          resource: { memory_mb: 1024 },
          capabilities: ["train"],
          manifest: {},
          capabilities_snapshot: {},
          capabilities_digest: "1".repeat(64),
          created_at: "2026-12-18T12:00:00Z",
          updated_at: "2026-12-18T12:00:05Z",
        },
      }),
    );

    renderModal(
      <TrainerContainerOnboardModal
        open={true}
        prefill={{ catalogId: "yoao.trainer.libreyolo", displayName: "LibreYOLO" }}
        deployerStatus={null}
        statusLoading={false}
        onRefreshStatus={vi.fn()}
        onClose={vi.fn()}
        onJobCompleted={onJobCompleted}
      />,
    );

    expect(screen.queryByLabelText("来源层级")).toBeNull();
    expect(screen.queryByRole("textbox", { name: /qualification-report/i })).toBeNull();
    expect(screen.getByText("训练器交付方式").tagName).toBe("LABEL");

    fireEvent.change(screen.getByLabelText("训练器镜像引用"), {
      target: { value: digestImage },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起执行器自动核验" }));

    await waitFor(() => {
      expect(adminTrainerPluginsApi.startTrial).toHaveBeenCalledTimes(1);
      expect(adminTrainerPluginsApi.startTrial).toHaveBeenCalledWith({
        execution_mode: "container",
        image: digestImage,
        plugin_id: null,
        catalog_id: "yoao.trainer.libreyolo",
        target_resource_id: null,
        artifact_digest: null,
        auto_enable: true,
      });
    });

    expect(adminPluginDeploymentsApi.submitJob).not.toHaveBeenCalled();
    expect(await screen.findByText("试训产物未发布至模型列表")).toBeTruthy();
    expect(onJobCompleted).toHaveBeenCalledTimes(1);
  });

  it("supports in-place retry after a failed trial and cancellation while running", async () => {
    const digestImage = `ghcr.io/yoao-labs/trainer-demo@sha256:${"9".repeat(64)}`;
    vi.mocked(adminTrainerPluginsApi.startTrial).mockResolvedValueOnce(
      makeTrialJob({
        id: "trial-fail",
        artifact: digestImage,
        status: "failed",
        phase: "failed",
        exit_code: 137,
        error_code: "trial_oom",
        error_message: "试训进程因内存不足（OOM / 退出码 137）终止",
      }),
    );

    renderModal(
      <TrainerContainerOnboardModal
        open={true}
        prefill={{ image: digestImage }}
        deployerStatus={null}
        statusLoading={false}
        onRefreshStatus={vi.fn()}
        onClose={vi.fn()}
        onJobCompleted={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "发起执行器自动核验" }));

    expect(await screen.findByText("试训进程因内存不足（OOM / 退出码 137）终止")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "原地重试试训" }));
    expect((screen.getByLabelText("训练器镜像引用") as HTMLInputElement).value).toBe(digestImage);
  });
});
