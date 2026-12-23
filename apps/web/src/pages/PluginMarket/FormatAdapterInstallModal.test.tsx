import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  adminFormatAdaptersApi,
  type FormatAdapterPluginRecord,
  type StagedFormatAdapterBundleOut,
} from "@/api/adminFormatAdapters";

import { FormatAdapterInstallModal } from "./FormatAdapterInstallModal";

function makeStagedBundle(
  overrides: Partial<StagedFormatAdapterBundleOut> = {},
): StagedFormatAdapterBundleOut {
  return {
    bundle_id: "bundle-001",
    filename: "acme-voc-1.2.0.tar.gz",
    archive_sha256: "a".repeat(64),
    source_digest: "b".repeat(64),
    confirmation_digest: "c".repeat(64),
    source_kind: "uploaded_bundle",
    source_url: null,
    plugin_id: "acme.format.voc-xml",
    format_id: "acme-voc",
    display_name: "ACME VOC XML",
    version: "1.2.0",
    publisher: "ACME Labs",
    license: "MIT",
    description: "Stream Pascal VOC XML archives over stdio.",
    homepage: "https://github.com/acme/voc-xml",
    protocol_version: "yoao-format-adapter/stdio-v1",
    entrypoint: ["python3", "adapter.py"],
    media_types: ["image"],
    capabilities: ["import", "export"],
    data_scope: "staged_archive_only",
    permissions: ["仅通过 stdin/stdout 交换 NDJSON 协议帧", "禁止访问宿主网络与数据库凭据"],
    isolation_available: true,
    isolation_backend: "third_party_bwrap",
    isolation_unavailable_reason: null,
    has_uv_lock: false,
    raw_manifest_json: '{"plugin_id":"acme.format.voc-xml"}',
    files: [],
    created_at: "2026-12-22T00:00:00Z",
    expires_at: "2026-12-22T01:00:00Z",
    ...overrides,
  };
}

function makeInstalledRecord(
  overrides: Partial<FormatAdapterPluginRecord> = {},
): FormatAdapterPluginRecord {
  return {
    id: "rec-001",
    installation_id: "inst-new-001",
    plugin_id: "acme.format.voc-xml",
    format_id: "acme-voc",
    display_name: "ACME VOC XML",
    description: "Stream Pascal VOC XML archives over stdio.",
    homepage: "https://github.com/acme/voc-xml",
    source_tier: "third_party",
    status: "active",
    revision: 1,
    protocol_version: "yoao-format-adapter/stdio-v1",
    adapter_version: "1.2.0",
    manifest_version: "1",
    entrypoint: ["python3", "adapter.py"],
    artifact_sha256: "d".repeat(64),
    media_types: ["image"],
    capabilities: ["import", "export"],
    option_schema: {},
    manifest: null,
    required_by: [],
    can_disable: true,
    disable_blocker_reason: null,
    created_at: "2026-12-22T00:00:00Z",
    updated_at: "2026-12-22T00:00:00Z",
    disabled_at: null,
    retired_at: null,
    ...overrides,
  };
}

describe("FormatAdapterInstallModal", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("uploads a bundle archive, renders truthful staged preview, and installs with activate=true", async () => {
    const staged = makeStagedBundle();
    const installed = makeInstalledRecord();
    const uploadSpy = vi.spyOn(adminFormatAdaptersApi, "uploadBundle").mockResolvedValue(staged);
    const installSpy = vi
      .spyOn(adminFormatAdaptersApi, "installBundle")
      .mockResolvedValue(installed);
    const onInstalled = vi.fn();

    render(<FormatAdapterInstallModal open onClose={() => {}} onInstalled={onInstalled} />);

    const dialog = screen.getByRole("dialog", { name: "安装格式插件包" });
    const file = new File(["archive-bytes"], "acme-voc-1.2.0.tar.gz", {
      type: "application/gzip",
    });
    fireEvent.change(within(dialog).getByLabelText(/插件归档文件/), {
      target: { files: [file] },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "上传并预检" }));

    await waitFor(() => expect(uploadSpy).toHaveBeenCalledWith(file));

    const preview = await within(dialog).findByRole("region", {
      name: "已预检的格式插件包详情",
    });
    expect(within(preview).getByText("ACME VOC XML")).toBeInTheDocument();
    expect(within(preview).getByText("acme.format.voc-xml")).toBeInTheDocument();
    expect(within(preview).getByText("acme-voc")).toBeInTheDocument();
    expect(within(preview).getByText("v1.2.0")).toBeInTheDocument();
    expect(within(preview).getByText("yoao-format-adapter/stdio-v1")).toBeInTheDocument();
    expect(within(preview).getByText("python3 adapter.py")).toBeInTheDocument();
    expect(within(preview).getByText("staged_archive_only")).toBeInTheDocument();
    expect(within(preview).getByText("b".repeat(64))).toBeInTheDocument();
    expect(within(preview).getByText("仅通过 stdin/stdout 交换 NDJSON 协议帧")).toBeInTheDocument();
    expect(within(preview).getByText("禁止访问宿主网络与数据库凭据")).toBeInTheDocument();
    expect(within(preview).getByText("第三方 Bubblewrap 沙箱 (bwrap)")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "确认安装并启用" }));

    await waitFor(() =>
      expect(installSpy).toHaveBeenCalledWith({
        bundle_id: "bundle-001",
        confirmation_digest: "c".repeat(64),
        activate: true,
      }),
    );
    expect(onInstalled).toHaveBeenCalledWith(installed);
  });

  it("stages from URL, surfaces isolation unavailable reason, and passes replace_existing for active format_id", async () => {
    const staged = makeStagedBundle({
      source_kind: "url_bundle",
      source_url: "https://github.com/acme/voc-xml/tree/main/adapter",
      isolation_available: false,
      isolation_backend: "unavailable",
      isolation_unavailable_reason: "未检测到 bwrap 或隔离执行器，第三方插件执行已被阻断。",
    });
    const installed = makeInstalledRecord({ revision: 4 });
    const stageUrlSpy = vi
      .spyOn(adminFormatAdaptersApi, "stageBundleUrl")
      .mockResolvedValue(staged);
    const installSpy = vi
      .spyOn(adminFormatAdaptersApi, "installBundle")
      .mockResolvedValue(installed);
    const onInstalled = vi.fn();

    const existingRecords: FormatAdapterPluginRecord[] = [
      makeInstalledRecord({
        installation_id: "inst-old-999",
        format_id: "acme-voc",
        display_name: "ACME VOC Legacy",
        status: "active",
        revision: 3,
      }),
    ];

    render(
      <FormatAdapterInstallModal
        open
        existingRecords={existingRecords}
        onClose={() => {}}
        onInstalled={onInstalled}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "安装格式插件包" });
    fireEvent.click(within(dialog).getByRole("radio", { name: "从链接安装" }));
    fireEvent.change(within(dialog).getByLabelText(/插件包归档链接/), {
      target: { value: "https://github.com/acme/voc-xml/tree/main/adapter" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "拉取并预检" }));

    await waitFor(() =>
      expect(stageUrlSpy).toHaveBeenCalledWith("https://github.com/acme/voc-xml/tree/main/adapter"),
    );

    expect(
      await within(dialog).findByText("未检测到 bwrap 或隔离执行器，第三方插件执行已被阻断。"),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(/ACME VOC Legacy/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "确认替换并启用" }));

    await waitFor(() =>
      expect(installSpy).toHaveBeenCalledWith({
        bundle_id: "bundle-001",
        confirmation_digest: "c".repeat(64),
        activate: true,
        replace_existing: true,
        expected_installation_id: "inst-old-999",
        expected_revision: 3,
      }),
    );
    expect(onInstalled).toHaveBeenCalledWith(installed);
  });

  it("rejects unsupported archive extensions before calling uploadBundle", async () => {
    const uploadSpy = vi.spyOn(adminFormatAdaptersApi, "uploadBundle");

    render(<FormatAdapterInstallModal open onClose={() => {}} onInstalled={() => {}} />);

    const dialog = screen.getByRole("dialog", { name: "安装格式插件包" });
    const badFile = new File(["plain"], "adapter.txt", { type: "text/plain" });
    fireEvent.change(within(dialog).getByLabelText(/插件归档文件/), {
      target: { files: [badFile] },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "上传并预检" }));

    expect(
      await within(dialog).findByText("仅支持 .zip、.tar.gz 或 .tgz 格式的插件包。"),
    ).toBeInTheDocument();
    expect(uploadSpy).not.toHaveBeenCalled();
  });
});
