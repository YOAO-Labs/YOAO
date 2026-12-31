import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { workbenchPluginsApi } from "@/api/workbenchPlugins";
import { WorkbenchPluginInstallModal } from "./WorkbenchPluginInstallModal";

describe("WorkbenchPluginInstallModal (A1 single-confirmation install)", () => {
  it("shows platform-generated unverified prompt, hides backend/GPU options, and installs on single confirm", async () => {
    const preflightSpy = vi.spyOn(workbenchPluginsApi, "preflight").mockResolvedValue({
      bundle_sha256: "b".repeat(64),
      preflight_digest: "p".repeat(64),
      can_install: true,
      verification: {
        status: "unverified_confirmable",
        publisher_verified: false,
        signature_valid: true,
        key_fingerprint: "f".repeat(64),
        key_id: "k1",
        manifest_sha256: "m".repeat(64),
        payload_sha256: "d".repeat(64),
        message: "ok",
      },
      compatibility: {
        compatible: true,
        missing_capabilities: [],
        unsupported_features: [],
        errors: [],
      },
      confirmation: {
        headline: "安装第三方纯前端插件 Text Lens？",
        summary:
          "这个插件的面板将在本地浏览器隔离沙箱中运行。发布者身份未经核实，请仅在信任来源时安装。",
        runtime_notice: "纯前端运行",
        trust_notice: "发布者身份未经核实",
        source_label: "offline_bundle",
        publisher: "community-dev",
        publisher_verified: false,
        can_install: true,
        risk_level: "medium",
        requires_backend_node: false,
        data_access_items: ["标注类别", "属性 text"],
        action_items: ["请求工作台定位到标注"],
        targets: ["web", "desktop"],
        technical_details: {
          plugin_id: "demo.text-lens",
          version: "1.0.0",
          key_fingerprint: "f".repeat(64),
          manifest_sha256: "m".repeat(64),
          bundle_sha256: "b".repeat(64),
        },
      },
    });
    const installSpy = vi.spyOn(workbenchPluginsApi, "install").mockResolvedValue({
      installation_id: "11111111-1111-1111-1111-111111111111",
      plugin_id: "demo.text-lens",
      version: "1.0.0",
      display_name: "Text Lens",
      publisher: "community-dev",
      source_tier: "third_party",
      status: "active",
      revision: 1,
      manifest_json: {},
      manifest_sha256: "m".repeat(64),
      key_fingerprint: "f".repeat(64),
      publisher_verified: false,
      install_target: "desktop,web",
      install_source: "offline_bundle",
      permissions_json: {},
      bundle_sha256: "b".repeat(64),
      rollback_available: false,
      project_bindings: [],
    });

    const onInstalled = vi.fn();
    render(<WorkbenchPluginInstallModal open onClose={vi.fn()} onInstalled={onInstalled} />);

    const file = new File(["zipdata"], "text-lens.zip", { type: "application/zip" });
    fireEvent.change(screen.getByTestId("workbench-bundle-file-input"), {
      target: { files: [file] },
    });

    await waitFor(() => expect(screen.getByTestId("workbench-install-prompt")).toBeTruthy());
    expect(screen.getByText(/安装第三方纯前端插件 Text Lens/)).toBeTruthy();
    expect(screen.getByTestId("workbench-technical-details")).toBeTruthy();
    expect(screen.queryByText(/部署节点/)).toBeNull();
    expect(screen.queryByText(/GPU 分配/)).toBeNull();

    const confirmBtn = screen.getByTestId("workbench-install-confirm") as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(installSpy).toHaveBeenCalledWith(file, "p".repeat(64), "offline_bundle"),
    );
    expect(onInstalled).toHaveBeenCalledTimes(1);
    preflightSpy.mockRestore();
    installSpy.mockRestore();
  });

  it("blocks install button when verification fails with hard error", async () => {
    const preflightSpy = vi.spyOn(workbenchPluginsApi, "preflight").mockResolvedValue({
      bundle_sha256: "b".repeat(64),
      preflight_digest: "x".repeat(64),
      can_install: false,
      block_reason: "missing_signature",
      block_message: "自定义面板安装包缺少 Ed25519 分离签名，已阻止安装。",
      remediation: "请使用发布工具重新签名。",
      verification: {
        status: "blocked",
        publisher_verified: false,
        signature_valid: false,
        manifest_sha256: "m".repeat(64),
        block_reason: "missing_signature",
        message: "缺少签名",
      },
      compatibility: {
        compatible: true,
        missing_capabilities: [],
        unsupported_features: [],
        errors: [],
      },
      confirmation: {
        headline: "安装第三方纯前端插件 Text Lens？",
        summary: "已阻止",
        runtime_notice: "",
        trust_notice: "",
        source_label: "offline_bundle",
        publisher: "community-dev",
        publisher_verified: false,
        can_install: false,
        risk_level: "blocked",
        requires_backend_node: false,
        data_access_items: [],
        action_items: [],
        targets: ["web"],
        block_reason: "missing_signature",
        block_message: "自定义面板安装包缺少 Ed25519 分离签名，已阻止安装。",
        remediation: "请使用发布工具重新签名。",
        technical_details: {},
      },
    });

    render(<WorkbenchPluginInstallModal open onClose={vi.fn()} onInstalled={vi.fn()} />);
    const file = new File(["zipdata"], "unsigned.zip", { type: "application/zip" });
    fireEvent.change(screen.getByTestId("workbench-bundle-file-input"), {
      target: { files: [file] },
    });

    await waitFor(() => expect(screen.getByTestId("workbench-install-blocked")).toBeTruthy());
    const confirmBtn = screen.getByTestId("workbench-install-confirm") as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    preflightSpy.mockRestore();
  });
});
