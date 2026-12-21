import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import { adminPluginDeploymentsApi } from "@/api/adminPluginDeployments";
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
});
