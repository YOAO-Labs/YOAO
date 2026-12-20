import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { adminTrainerPluginsApi } from "@/api/adminTrainerPlugins";
import { canonicalJsonSha256 } from "./pluginCanonicalHash";
import { GovernanceInstanceDetailModal } from "./PluginGovernanceDetailModal";
import type { InstalledPluginEntry } from "./pluginMarketTypes";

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
