import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import { adminInferencePluginsApi } from "@/api/adminInferencePlugins";
import {
  adminPluginDeploymentsApi,
  type PluginDeployerStatusOut,
} from "@/api/adminPluginDeployments";
import { adminTrainerPluginsApi } from "@/api/adminTrainerPlugins";
import { apiClient } from "@/api/client";
import {
  buildInstallation,
  buildJob,
  buildStatus,
  deferredStatuses,
} from "./inferenceUpdateFixtures";
import { canonicalJsonSha256 } from "./pluginCanonicalHash";
import { GovernanceInstanceDetailModal } from "./PluginGovernanceDetailModal";
import { normalizeInstalledPlugins, type InstalledPluginEntry } from "./pluginMarketTypes";

vi.mock("@/api/adminTrainerPlugins", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminTrainerPlugins")>();
  return {
    ...actual,
    adminTrainerPluginsApi: {
      ...actual.adminTrainerPluginsApi,
      get: vi.fn(),
      retryPluginTrial: vi.fn(),
      getTrial: vi.fn(),
      cancelTrial: vi.fn(),
    },
  };
});

describe("PluginGovernanceDetailModal (inference cutover)", () => {
  const entries = normalizeInstalledPlugins({
    inference: [buildInstallation("A", 1), buildInstallation("B", 2), buildInstallation("C", 3)],
    trainers: [],
    channels: [],
    formats: [],
  });

  function renderDetail() {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onProbe = vi.fn();
    function Detail({ selected, open }: { selected?: string; open: boolean }) {
      const [id, select] = useState("A");
      return (
        <QueryClientProvider client={qc}>
          <GovernanceInstanceDetailModal
            entry={entries.find((entry) => entry.primaryId === (selected ?? id)) ?? null}
            open={open}
            onClose={vi.fn()}
            onSuperseded={select}
            onApproveInferenceAssets={vi.fn()}
            onUpdateChannel={vi.fn()}
            onProbe={onProbe}
            probing={false}
            probeMessage={null}
          />
        </QueryClientProvider>
      );
    }
    const { rerender } = render(<Detail open />);
    return {
      onProbe,
      close: () => rerender(<Detail open={false} />),
      switchToC: () => rerender(<Detail open selected="C" />),
    };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.spyOn(adminMlIntegrationsApi, "inferenceReadiness").mockResolvedValue({
      gpu_arbiter_global_mode: "enforce",
      gpu_arbiter_rollout_enabled: true,
      items: [],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("moves the title, revision, permissions and all update requests from A to B, then C", async () => {
    const user = userEvent.setup();
    const delayed = deferredStatuses();
    const a = buildStatus({ installation_id: "A" });
    const b = buildStatus({
      installation_id: "B",
      supersedes_installation_id: "A",
      installed_version: "2.0.0",
      requires_reconfirmation: true,
      reconfirmation_reasons: ["新增模型访问权限"],
    });
    const c = buildStatus({
      installation_id: "C",
      supersedes_installation_id: "B",
      installed_version: "3.0.0",
      can_platform_update: false,
    });
    const statuses = vi
      .spyOn(adminPluginDeploymentsApi, "getUpdateStatuses")
      .mockResolvedValueOnce({ items: [a] })
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValue({ items: [b] });
    const post = vi
      .spyOn(apiClient, "silentPost")
      .mockResolvedValueOnce(buildJob({ id: "job-A" }))
      .mockResolvedValueOnce({ items: [b] })
      .mockResolvedValueOnce(buildJob({ id: "job-B" }));
    const put = vi.spyOn(apiClient, "put").mockResolvedValueOnce({ ...b, policy: "follow_dev" });

    const { onProbe } = renderDetail();
    await user.click(await screen.findByRole("button", { name: /一键更新/ }));
    expect(post).toHaveBeenCalledWith(
      "/admin/plugin-deployments/updates/A/apply",
      expect.anything(),
    );
    expect(screen.getByRole("button", { name: "检查上游更新" })).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
    });
    expect(await screen.findByRole("dialog", { name: /RapidOCR B/ })).toBeInTheDocument();
    await act(async () => {
      delayed.resolve({ items: [a] });
    });
    expect(screen.getByText("修订版本 r2")).toBeInTheDocument();
    expect(screen.getByText(/v2\.0\.0 · yoao-inference/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /一键更新/ })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "只读探活" }));
    expect(onProbe).toHaveBeenCalledWith("inference:B");

    await user.click(screen.getByRole("button", { name: "检查上游更新" }));
    expect(post).toHaveBeenCalledWith("/admin/plugin-deployments/updates/check", {
      installation_id: "B",
      sync_catalog: true,
    });
    await user.click(screen.getByRole("combobox", { name: "更新策略" }));
    await user.click(screen.getByRole("option", { name: "跟随开发版" }));
    expect(put).toHaveBeenCalledWith("/admin/plugin-deployments/updates/B/policy", {
      policy: "follow_dev",
    });
    await user.click(screen.getByRole("checkbox", { name: /新增模型访问权限/ }));
    await user.click(screen.getByRole("button", { name: /一键更新/ }));
    expect(post).toHaveBeenLastCalledWith(
      "/admin/plugin-deployments/updates/B/apply",
      expect.objectContaining({ confirm_permission_expansion: true }),
    );
    statuses.mockResolvedValue({ items: [c] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(await screen.findByRole("dialog", { name: /RapidOCR C/ })).toBeInTheDocument();
    expect(screen.getByText("修订版本 r3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /一键更新/ })).toBeDisabled();
    expect(screen.queryByText(/新增模型访问权限/)).toBeNull();
  });

  it.each(["close", "switchToC"] as const)(
    "stops A's polling on %s with a request still pending",
    async (action) => {
      const delayed = deferredStatuses();
      const statuses = vi
        .spyOn(adminPluginDeploymentsApi, "getUpdateStatuses")
        .mockResolvedValueOnce({
          items: [
            buildStatus({ installation_id: "A", active_job: { ...buildJob(), trigger: "manual" } }),
          ],
        })
        .mockReturnValueOnce(delayed.promise)
        .mockResolvedValue({ items: [buildStatus({ installation_id: "C" })] });
      const detail = renderDetail();
      expect(await screen.findByText("更新任务排队中")).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2100);
      });
      detail[action]();
      await act(async () => {
        delayed.resolve({
          items: [buildStatus({ installation_id: "B", supersedes_installation_id: "A" })],
        });
        await vi.advanceTimersByTimeAsync(4100);
      });
      expect(statuses).toHaveBeenCalledTimes(action === "close" ? 2 : 3);
      expect(screen.queryByRole("dialog", { name: /RapidOCR B/ })).toBeNull();
      if (action === "switchToC") {
        expect(screen.getByRole("dialog", { name: /RapidOCR C/ })).toBeInTheDocument();
      }
    },
  );
});

function makeTrainerEntry(
  status: "registered" | "qualified" | "enabled" | "disabled",
  reportSha: string | null,
  qualificationReport?: Record<string, unknown> | null,
  overrides?: {
    executionMode?: "container" | "local_process";
    artifact?: string | null;
    version?: string;
    entrypoint?: readonly string[];
  },
): InstalledPluginEntry {
  const executionMode = overrides?.executionMode ?? "container";
  const artifact =
    overrides?.artifact !== undefined
      ? overrides.artifact
      : executionMode === "container"
        ? `ghcr.io/yoao-labs/trainer-demo@sha256:${"a".repeat(64)}`
        : null;
  const version = overrides?.version ?? "1.0.0";
  const entrypoint = overrides?.entrypoint ?? ["python", "-m", "demo"];
  const rawRecord = {
    id: "00000000-0000-4000-8000-000000000099",
    plugin_id: "yoao.trainer.demo",
    version,
    extension_point: "trainer" as const,
    framework_id: "demo",
    display_name: "Demo Trainer",
    description: "Demo trainer plugin",
    homepage: null,
    publisher: "YOAO Labs",
    license: "Apache-2.0",
    source_tier: "third_party" as const,
    execution_mode: executionMode,
    status,
    revision: 1,
    protocol_version: "yoao-trainer/v1",
    artifact,
    entrypoint,
    resource: { memory_mb: 1024 },
    capabilities: ["train"],
    supported_tasks: ["detect"],
    architectures_count: 1,
    capabilities_digest: "b".repeat(64),
    qualification_report_sha256: reportSha,
    qualification_report: qualificationReport ?? null,
    qualified_at: null,
    enabled_at: null,
    updated_at: "2026-12-18T12:00:00Z",
  };
  return {
    uid: "trainer:yoao.trainer.demo",
    extensionPoint: "trainer",
    primaryId: "yoao.trainer.demo",
    pluginId: "yoao.trainer.demo",
    displayName: "Demo Trainer",
    version,
    protocolVersion: "yoao-trainer/v1",
    publisher: "YOAO Labs",
    license: "Apache-2.0",
    description: "Demo trainer plugin",
    homepage: null,
    sourceTier: "third_party",
    runtimeKind: executionMode,
    rawStatus: status,
    lifecycleGroup:
      status === "enabled" ? "active" : status === "disabled" ? "disabled" : "pending_gate",
    revision: 1,
    capabilities: ["train"],
    artifact,
    gateSummary: "待试训核验",
    needsAttention: status !== "enabled",
    attentionBadge: null,
    raw: rawRecord,
  };
}

describe("PluginGovernanceDetailModal (trainer executor qualification)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("removes manual JSON qualification report textarea and dispatches trial to training executor", async () => {
    vi.mocked(adminTrainerPluginsApi.retryPluginTrial).mockResolvedValueOnce({
      id: "trial-99",
      plugin_id: "yoao.trainer.demo",
      execution_mode: "container",
      artifact: `ghcr.io/yoao-labs/trainer-demo@sha256:${"a".repeat(64)}`,
      package_path: null,
      source_tier: "third_party",
      security_profile: "strict",
      auto_enable: false,
      target_resource_id: null,
      status: "succeeded",
      phase: "completed",
      cancel_requested: false,
      resource_id: "local/cpu-0",
      executor_id: "executor-1",
      exit_code: 0,
      logs: [],
      trial_evidence: null,
      qualification_report_sha256: "c".repeat(64),
      result_plugin: null,
      error_code: null,
      error_message: null,
      trial_published: false,
      heartbeat_at: null,
      started_at: null,
      completed_at: "2026-12-18T12:00:05Z",
      created_at: "2026-12-18T12:00:00Z",
      updated_at: "2026-12-18T12:00:05Z",
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <GovernanceInstanceDetailModal
          entry={makeTrainerEntry("registered", null)}
          open={true}
          onClose={vi.fn()}
          onApproveInferenceAssets={vi.fn()}
          onUpdateChannel={vi.fn()}
          onEnableEntry={vi.fn()}
          onProbe={vi.fn()}
          probing={false}
          probeMessage={null}
        />
      </QueryClientProvider>,
    );

    expect(screen.queryByText(/上传报告文件/)).toBeNull();
    expect(screen.queryByPlaceholderText(/capabilities_digest/)).toBeNull();
    expect(screen.queryByRole("button", { name: /立即启用/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "发起执行器试训核验" }));

    await waitFor(() => {
      expect(adminTrainerPluginsApi.retryPluginTrial).toHaveBeenCalledWith("yoao.trainer.demo", {
        auto_enable: false,
      });
    });

    expect(await screen.findByText("试训核验已通过")).toBeTruthy();
    expect(screen.getByRole("button", { name: /立即启用/ })).toBeTruthy();
  });

  it("blocks direct re-enable button when a disabled trainer lacks valid qualification evidence", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <GovernanceInstanceDetailModal
          entry={makeTrainerEntry("disabled", null)}
          open={true}
          onClose={vi.fn()}
          onApproveInferenceAssets={vi.fn()}
          onUpdateChannel={vi.fn()}
          onEnableEntry={vi.fn()}
          onProbe={vi.fn()}
          probing={false}
          probeMessage={null}
        />
      </QueryClientProvider>,
    );

    expect(screen.queryByRole("button", { name: /立即启用/ })).toBeNull();
    expect(screen.getByRole("button", { name: "发起执行器试训核验" })).toBeTruthy();
  });

  it("blocks re-enable when a disabled trainer has a stale or mismatched qualification_report and offers re-trial", async () => {
    const staleReport: Record<string, unknown> = {
      passed: true,
      plugin_id: "yoao.trainer.demo",
      version: "0.9.0",
      execution_mode: "container",
      artifact: `ghcr.io/yoao-labs/trainer-demo@sha256:${"f".repeat(64)}`,
      capabilities: ["train"],
      capabilities_digest: "b".repeat(64),
      trial_run: {
        validate_config_ok: true,
        real_train_ok: true,
        exit_code: 0,
        trial_published: false,
      },
    };
    const staleSha = await canonicalJsonSha256(staleReport);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <GovernanceInstanceDetailModal
          entry={makeTrainerEntry("disabled", staleSha, staleReport, { version: "1.0.0" })}
          open={true}
          onClose={vi.fn()}
          onApproveInferenceAssets={vi.fn()}
          onUpdateChannel={vi.fn()}
          onEnableEntry={vi.fn()}
          onProbe={vi.fn()}
          probing={false}
          probeMessage={null}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("version 不匹配");
    expect(screen.getByRole("alert").textContent).toContain("artifact");
    expect(screen.queryByRole("button", { name: /立即启用/ })).toBeNull();
    expect(screen.getByRole("button", { name: "重新发起试训核验" })).toBeTruthy();
  });

  it("verifies local_process entrypoint_digest and enables re-enable only when stored report matches active record", async () => {
    const epDigest = await canonicalJsonSha256({ entrypoint: ["python", "-m", "demo"] });
    const matchingReport: Record<string, unknown> = {
      passed: true,
      plugin_id: "yoao.trainer.demo",
      version: "1.0.0",
      execution_mode: "local_process",
      entrypoint_digest: epDigest,
      capabilities: ["train"],
      capabilities_digest: "b".repeat(64),
      trial_run: {
        validate_config_ok: true,
        real_train_ok: true,
        exit_code: 0,
        trial_published: false,
      },
    };
    const matchingSha = await canonicalJsonSha256(matchingReport);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <GovernanceInstanceDetailModal
          entry={makeTrainerEntry("disabled", matchingSha, matchingReport, {
            executionMode: "local_process",
            entrypoint: ["python", "-m", "tampered_entrypoint"],
          })}
          open={true}
          onClose={vi.fn()}
          onApproveInferenceAssets={vi.fn()}
          onUpdateChannel={vi.fn()}
          onEnableEntry={vi.fn()}
          onProbe={vi.fn()}
          probing={false}
          probeMessage={null}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("entrypoint_digest");
    expect(screen.queryByRole("button", { name: /立即启用/ })).toBeNull();

    rerender(
      <QueryClientProvider client={qc}>
        <GovernanceInstanceDetailModal
          entry={makeTrainerEntry("disabled", matchingSha, matchingReport, {
            executionMode: "local_process",
            entrypoint: ["python", "-m", "demo"],
          })}
          open={true}
          onClose={vi.fn()}
          onApproveInferenceAssets={vi.fn()}
          onUpdateChannel={vi.fn()}
          onEnableEntry={vi.fn()}
          onProbe={vi.fn()}
          probing={false}
          probeMessage={null}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /立即启用/ })).toBeTruthy();
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders three-state recovery governance, read-only log button, backoff, cancel, and legacy takeover preflight", async () => {
    const instId = "11111111-1111-4111-8111-111111111111";
    const nodeId = "22222222-2222-4222-8222-222222222222";
    const bootId = "33333333-3333-4333-8333-333333333333";
    const containerId = "a".repeat(64);
    vi.spyOn(adminPluginDeploymentsApi, "getUpdateStatuses").mockResolvedValue({
      items: [],
      checked_at: null,
    });
    vi.spyOn(adminMlIntegrationsApi, "inferenceReadiness").mockResolvedValue({
      items: [],
    } as never);
    const setDesiredSpy = vi
      .spyOn(adminInferencePluginsApi, "setDesiredState")
      .mockResolvedValue({} as never);
    const preflightSpy = vi
      .spyOn(adminPluginDeploymentsApi, "getLegacyTakeoverPreflight")
      .mockResolvedValue({
        installation_id: instId,
        expected_revision: 3,
        expected_intent_revision: 2,
        status: "active",
        desired_state: "running",
        execution_mode: "container",
        owner_node_id: nodeId,
        deployment: "gpu-host",
        runner_id: "runner-1",
        current_host_boot_id: bootId,
        kernel_boot_time: "2026-12-22T06:00:00Z",
        container_id: containerId,
        container_running: false,
        has_live_pids: false,
        host_port: 18100,
        host_port_free: true,
        eligible: true,
        checks: [
          {
            key: "missing_host_boot_id",
            label: "缺少历史 host_boot_id",
            passed: true,
            message: "确认缺少历史 host_boot_id",
          },
          {
            key: "cgroup_zero_live_pids",
            label: "原容器 cgroup 零存活进程",
            passed: true,
            message: "0 PIDs",
          },
        ],
        blocking_reasons: [],
      });
    const takeoverSpy = vi
      .spyOn(adminPluginDeploymentsApi, "triggerLegacyHostRebootTakeover")
      .mockResolvedValue({
        id: "44444444-4444-4444-8444-444444444444",
        action: "recover_inference_container",
        status: "queued",
        phase: "queued",
        created_at: "2026-12-22T06:10:00Z",
        updated_at: "2026-12-22T06:10:00Z",
        deployment: "gpu-host",
        events: [],
        requires_inspection: false,
      });

    const entry: InstalledPluginEntry = {
      uid: `inference:${instId}`,
      extensionPoint: "inference",
      primaryId: instId,
      pluginId: "libreyolo",
      displayName: "YOLO GPU-0",
      version: "1.0.0",
      publisher: "yoao",
      license: "Apache-2.0",
      sourceTier: "official",
      runtimeKind: "container",
      rawStatus: "active",
      lifecycleGroup: "active",
      revision: 3,
      protocolVersion: "2.0",
      artifact: "ghcr.io/yoao/yolo@sha256:" + "b".repeat(64),
      capabilities: ["inference", "detection"],
      gateSummary: "运行中",
      description: null,
      homepage: null,
      needsAttention: false,
      attentionBadge: null,
      assetApproved: true,
      quiescedAtCurrentRevision: false,
      raw: {
        registry_id: instId,
        installation: {
          installation_id: instId,
          status: "active",
          revision: 3,
          execution_mode: "container",
          source_tier: "official",
          endpoint_url: "http://127.0.0.1:18100",
          desired_state: "running",
          intent_revision: 2,
          owner_node_id: nodeId,
          resource: {
            logical_device: "cuda:0",
            gpu_resource_id: "gpu-0",
            physical_gpu_uuid: "GPU-11111111-1111-1111-1111-111111111111",
          },
          manifest: {
            plugin_id: "libreyolo",
            version: "1.0.0",
            publisher: "yoao",
            license: "Apache-2.0",
            artifact: "ghcr.io/yoao/yolo@sha256:" + "b".repeat(64),
            sdk_compatibility: ">=1",
            entrypoint: ["python", "-m", "plugin"],
            capabilities: ["inference"],
            models: [],
            pools: {},
            resource: { device: "cuda", memory_mb: 1024, gpu_memory_mb: 2048 },
            allowed_asset_sources: [],
            managed_model_compatibility: [],
          },
        },
      } as never,
    };

    const legacyStatus: PluginDeployerStatusOut = {
      available: true,
      allowed_image_hosts: ["ghcr.io"],
      allowed_ports: [18100],
      available_gpus: [],
      owned_installations: [instId],
      requires_inspection: false,
      nodes: [
        {
          deployment: "gpu-host",
          node_id: nodeId,
          runner_id: "runner-1",
          host_boot_id: bootId,
          transport: "local",
          online: true,
          available: true,
          allowed_image_hosts: ["ghcr.io"],
          docker_network: "yoao-plugins",
          allowed_ports: [18100],
          available_gpus: [],
          owned_installations: [instId],
          observed_containers: [
            {
              installation_id: instId,
              container_id: containerId,
              running: false,
              status: "exited",
              exit_code: 255,
              recorded_host_boot_id: null,
              current_host_boot_id: bootId,
              has_live_pids: false,
            },
          ],
          requires_inspection: false,
          last_seen_at: "2026-12-22T06:05:00Z",
        },
      ],
      jobs: [],
    };

    const onViewLogs = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <GovernanceInstanceDetailModal
          entry={entry}
          open={true}
          deployerStatus={legacyStatus}
          onViewContainerLogs={onViewLogs}
          onClose={vi.fn()}
          onApproveInferenceAssets={vi.fn()}
          onUpdateChannel={vi.fn()}
          onEnableEntry={vi.fn()}
          onProbe={vi.fn()}
          probing={false}
          probeMessage={null}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText("三态治理与异常恢复")).toBeTruthy();
    expect(screen.getByText("期望运行")).toBeTruthy();
    expect(screen.getByText("容器已退出 (255)")).toBeTruthy();
    expect(screen.getByText("阻塞：缺少启动 ID")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "查看容器日志（只读）" }));
    expect(onViewLogs).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "只读预检存量接管" }));
    await waitFor(() => {
      expect(preflightSpy).toHaveBeenCalledWith(instId);
      expect(screen.getByText(/存量接管只读预检清单（全部通过）/)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "授权一次性接管并写入新启动 ID" }));
    fireEvent.click(screen.getByRole("button", { name: "确认超管一次性接管" }));
    await waitFor(() => {
      expect(takeoverSpy).toHaveBeenCalledWith(
        instId,
        expect.objectContaining({
          expected_revision: 3,
          expected_intent_revision: 2,
          container_id: containerId,
          owner_node_id: nodeId,
          current_host_boot_id: bootId,
          deployment: "gpu-host",
        }),
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "取消自动恢复" }));
    await waitFor(() => {
      expect(setDesiredSpy).toHaveBeenCalledWith(instId, 3, "stopped", 2);
    });
  });
});
