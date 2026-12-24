import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adminInferenceDataChannelsApi } from "@/api/adminInferenceDataChannels";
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
    iconUrl: null,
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
      artifact_identity: null,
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

  it("displays verified approved_artifact summary for local_process trainers", async () => {
    const baseEntry = makeTrainerEntry("enabled", "c".repeat(64), null, {
      executionMode: "local_process",
    });
    if (baseEntry.extensionPoint !== "trainer") throw new Error("expected trainer entry");
    const localEntry: InstalledPluginEntry = {
      ...baseEntry,
      raw: {
        ...baseEntry.raw,
        approved_artifact: {
          node_id: "node-local-1",
          resource_id: "node-local-1/cpu-0",
          entrypoint: ["python3", "/opt/trainers/libreyolo/run.py"],
          package_digest: "ab12cd34ef56" + "0".repeat(52),
        },
      },
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <GovernanceInstanceDetailModal
          entry={localEntry}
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

    expect(screen.getByText("已核验本机包制品身份")).toBeInTheDocument();
    expect(screen.getByText("node-local-1/cpu-0")).toBeInTheDocument();
    expect(screen.getByText("python3 /opt/trainers/libreyolo/run.py")).toBeInTheDocument();
    expect(screen.getByText("ab12cd34ef56…")).toBeInTheDocument();
  });
});

describe("PluginGovernanceDetailModal (container recovery)", () => {
  beforeEach(() => {
    vi.spyOn(adminMlIntegrationsApi, "inferenceReadiness").mockResolvedValue({
      gpu_arbiter_global_mode: "enforce",
      gpu_arbiter_rollout_enabled: true,
      items: [],
    });
    vi.spyOn(adminPluginDeploymentsApi, "getUpdateStatuses").mockResolvedValue({ items: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("binds recovery cancellation and audited takeover to the observed installation", async () => {
    const instId = "11111111-1111-4111-8111-111111111111";
    const nodeId = "22222222-2222-4222-8222-222222222222";
    const bootId = "33333333-3333-4333-8333-333333333333";
    const containerId = "a".repeat(64);
    const installation = buildInstallation(instId, 3);
    installation.installation.desired_state = "running";
    installation.installation.intent_revision = 2;
    installation.installation.owner_node_id = nodeId;
    installation.installation.manifest.resource.device = "cuda";
    installation.installation.resource = {
      logical_device: "cuda:0",
      gpu_resource_id: "gpu-0",
      physical_gpu_uuid: "GPU-11111111-1111-1111-1111-111111111111",
    };
    const [entry] = normalizeInstalledPlugins({
      inference: [installation],
      trainers: [],
      channels: [],
      formats: [],
    });
    const setDesiredSpy = vi
      .spyOn(adminInferencePluginsApi, "setDesiredState")
      .mockResolvedValue(installation);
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
      .mockResolvedValue(
        buildJob({ action: "recover_inference_container", deployment: "gpu-host" }),
      );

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
          open
          isSuperAdmin
          deployerStatus={legacyStatus}
          onViewContainerLogs={onViewLogs}
          onClose={vi.fn()}
          onApproveInferenceAssets={vi.fn()}
          onUpdateChannel={vi.fn()}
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
    expect(onViewLogs).toHaveBeenCalledWith(entry);

    fireEvent.click(screen.getByRole("button", { name: "只读预检存量接管" }));
    await waitFor(() => {
      expect(preflightSpy).toHaveBeenCalledWith(instId);
      expect(screen.getByText(/存量接管只读预检清单（全部通过）/)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "授权一次性接管并写入新启动 ID" }));
    expect(takeoverSpy).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/审计原因/), { target: { value: "   " } });
    const confirm = screen.getByRole("button", { name: "确认超管一次性接管" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/审计原因/), { target: { value: "已核实宿主机重启" } });
    fireEvent.click(confirm);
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
          reason: "已核实宿主机重启",
        }),
      );
    });

    await screen.findByText(/已签发一次性存量接管任务/);
    fireEvent.click(screen.getByRole("button", { name: "取消自动恢复" }));
    await waitFor(() => {
      expect(setDesiredSpy).toHaveBeenCalledWith(instId, 3, "stopped", 2);
    });
  });
});

describe("PluginGovernanceDetailModal (remote data channel guards)", () => {
  beforeEach(() => {
    vi.spyOn(adminMlIntegrationsApi, "inferenceReadiness").mockResolvedValue({
      gpu_arbiter_global_mode: "enforce",
      gpu_arbiter_rollout_enabled: true,
      items: [],
    });
    vi.spyOn(adminPluginDeploymentsApi, "getUpdateStatuses").mockResolvedValue({ items: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("mounts single-instance data channel only for super_admin on non-retired registered inference entries", async () => {
    const getChannelSpy = vi.spyOn(adminInferenceDataChannelsApi, "getChannel").mockResolvedValue({
      registry_id: "registry-A",
      name: "remote-a",
      endpoint_url: "http://10.0.0.10:8001",
      is_remote: true,
      has_ssh_target: false,
      installation_id: "A",
      connection_state: "return_unreachable",
      channel_epoch: 1,
      active_input_grants: 0,
      reachability: {
        platform_to_model_ok: true,
        platform_to_model_detail: "HTTP 200",
        model_to_input_ok: false,
        model_to_input_mode: "blocked",
        model_to_input_detail: "未配置",
      },
    });
    const listChannelsSpy = vi.spyOn(adminInferenceDataChannelsApi, "listChannels");

    const active = normalizeInstalledPlugins({
      inference: [buildInstallation("A", 1, "active")],
      trainers: [],
      channels: [],
      formats: [],
    })[0];
    const retired = normalizeInstalledPlugins({
      inference: [buildInstallation("R", 1, "retired")],
      trainers: [],
      channels: [],
      formats: [],
    })[0];
    const unregisteredRaw = buildInstallation("U", 1, "active");
    unregisteredRaw.registry_id = "";
    const unregistered = normalizeInstalledPlugins({
      inference: [unregisteredRaw],
      trainers: [],
      channels: [],
      formats: [],
    })[0];

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderModal = (entry: InstalledPluginEntry, isSuperAdmin: boolean) => (
      <QueryClientProvider client={qc}>
        <GovernanceInstanceDetailModal
          entry={entry}
          open
          isSuperAdmin={isSuperAdmin}
          onClose={vi.fn()}
          onApproveInferenceAssets={vi.fn()}
          onUpdateChannel={vi.fn()}
          onProbe={vi.fn()}
          probing={false}
          probeMessage={null}
        />
      </QueryClientProvider>
    );

    const { rerender } = render(renderModal(active, false));
    expect(screen.queryByRole("region", { name: "样本回程诊断" })).toBeNull();

    rerender(renderModal(retired, true));
    expect(screen.queryByRole("region", { name: "样本回程诊断" })).toBeNull();

    rerender(renderModal(unregistered, true));
    expect(screen.queryByRole("region", { name: "样本回程诊断" })).toBeNull();

    rerender(renderModal(active, true));
    expect(screen.getByRole("region", { name: "样本回程诊断" })).toBeInTheDocument();
    expect(getChannelSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "查看回程诊断" }));
    await waitFor(() => {
      expect(getChannelSpy).toHaveBeenCalledWith("registry-A", expect.any(AbortSignal));
    });
    expect(listChannelsSpy).not.toHaveBeenCalled();
  });
});
