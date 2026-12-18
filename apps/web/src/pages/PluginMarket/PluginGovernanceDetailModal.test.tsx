import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { adminTrainerPluginsApi } from "@/api/adminTrainerPlugins";
import { GovernanceInstanceDetailModal } from "./PluginGovernanceDetailModal";
import type { InstalledPluginEntry } from "./pluginMarketTypes";

vi.mock("@/api/adminTrainerPlugins", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminTrainerPlugins")>();
  return {
    ...actual,
    adminTrainerPluginsApi: {
      ...actual.adminTrainerPluginsApi,
      retryPluginTrial: vi.fn(),
      getTrial: vi.fn(),
      cancelTrial: vi.fn(),
    },
  };
});

function makeTrainerEntry(
  status: "registered" | "qualified" | "enabled" | "disabled",
  reportSha: string | null,
): InstalledPluginEntry {
  return {
    uid: "trainer:yoao.trainer.demo",
    extensionPoint: "trainer",
    primaryId: "yoao.trainer.demo",
    pluginId: "yoao.trainer.demo",
    displayName: "Demo Trainer",
    version: "1.0.0",
    protocolVersion: "yoao-trainer/v1",
    publisher: "YOAO Labs",
    license: "Apache-2.0",
    description: "Demo trainer plugin",
    homepage: null,
    sourceTier: "third_party",
    runtimeKind: "container",
    rawStatus: status,
    lifecycleGroup:
      status === "enabled" ? "active" : status === "disabled" ? "disabled" : "pending_gate",
    revision: 1,
    capabilities: ["train"],
    artifact: `ghcr.io/yoao-labs/trainer-demo@sha256:${"a".repeat(64)}`,
    gateSummary: "待试训核验",
    needsAttention: status !== "enabled",
    attentionBadge: null,
    raw: {
      id: "00000000-0000-4000-8000-000000000099",
      plugin_id: "yoao.trainer.demo",
      version: "1.0.0",
      extension_point: "trainer",
      framework_id: "demo",
      display_name: "Demo Trainer",
      description: "Demo trainer plugin",
      homepage: null,
      publisher: "YOAO Labs",
      license: "Apache-2.0",
      source_tier: "third_party",
      execution_mode: "container",
      status,
      revision: 1,
      protocol_version: "yoao-trainer/v1",
      artifact: `ghcr.io/yoao-labs/trainer-demo@sha256:${"a".repeat(64)}`,
      entrypoint: ["python", "-m", "demo"],
      resource: { memory_mb: 1024 },
      capabilities: ["train"],
      supported_tasks: ["detect"],
      architectures_count: 1,
      capabilities_digest: "b".repeat(64),
      qualification_report_sha256: reportSha,
      qualified_at: null,
      enabled_at: null,
      updated_at: "2026-12-18T12:00:00Z",
    },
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
});
