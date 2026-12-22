import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { pluginsApi } from "@/api/plugins";

import { UrlPluginInstallModal } from "./UrlPluginInstallModal";

describe("UrlPluginInstallModal", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("submits server-validated URL custom catalog request for super_admin and surfaces server errors", async () => {
    vi.spyOn(pluginsApi, "inspectUrl").mockResolvedValue({
      ok: true,
      source_url: "https://github.com/acme/yoao-custom-voc",
      normalized_source: "github:acme/yoao-custom-voc@main",
      pinned_ref: "main",
      content_hash: "a".repeat(64),
      needs_approval: true,
      grants: ["格式适配器需经超级管理员确认"],
      can_install: true,
      required_permissions: ["格式适配器需经超级管理员确认"],
      files: [
        {
          path: "manifest.json",
          role_label: "扩展主清单",
          required: true,
          status: "valid",
          size_bytes: 256,
          detail: "valid",
        },
      ],
      manifest: {
        manifest_schema: "yoao-extension-manifest/v1",
        extension_point: "format_adapter",
        plugin_id: "acme.format.voc",
        version: "1.0.0",
        display_name: "ACME VOC",
        description: "Custom VOC format",
        homepage: "https://github.com/acme/yoao-custom-voc",
        publisher: "acme",
        license: "MIT",
        protocol_version: "yoao-format-adapter/v2",
        capabilities: ["import", "export"],
        extension: { format_id: "acme-voc" },
      },
      readme_markdown: "# ACME VOC",
    });

    const onAdd = vi
      .fn()
      .mockRejectedValueOnce(new Error("标识属于官方目录保留标识"))
      .mockResolvedValueOnce(undefined);

    render(
      <UrlPluginInstallModal
        open
        initialSlugOrUrl="1"
        isSuperAdmin
        onClose={vi.fn()}
        onInstallPersonalTheme={vi.fn()}
        onAddCatalogPlugin={onAdd}
      />,
    );

    fireEvent.change(screen.getByLabelText(/Git 仓库地址/), {
      target: { value: "https://github.com/acme/yoao-custom-voc" },
    });
    fireEvent.click(screen.getByRole("button", { name: /检测仓库清单/ }));

    expect(await screen.findByText("ACME VOC")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /添加到插件目录/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("标识属于官方目录保留标识");

    fireEvent.click(screen.getByRole("button", { name: /添加到插件目录/ }));
    await waitFor(() =>
      expect(onAdd).toHaveBeenLastCalledWith({
        source_type: "url",
        source_url: "https://github.com/acme/yoao-custom-voc",
        catalog_id: "acme.format.voc",
        extension_point: "format_adapter",
      }),
    );
  });

  it("shows read-only preview for non-super-admin on backend plugins while keeping personal themes installable", async () => {
    const inspectSpy = vi.spyOn(pluginsApi, "inspectUrl").mockResolvedValueOnce({
      ok: true,
      source_url: "https://github.com/acme/yoao-custom-voc",
      normalized_source: "github:acme/yoao-custom-voc@main",
      content_hash: "b".repeat(64),
      needs_approval: true,
      grants: [],
      files: [],
      manifest: {
        manifest_schema: "yoao-extension-manifest/v1",
        extension_point: "format_adapter",
        plugin_id: "acme.format.voc",
        version: "1.0.0",
        display_name: "ACME VOC",
        description: "Custom VOC format",
        publisher: "acme",
        license: "MIT",
        protocol_version: "yoao-format-adapter/v2",
        capabilities: ["import"],
        extension: {},
      },
    });

    const onAdd = vi.fn();
    const onTheme = vi.fn();
    render(
      <UrlPluginInstallModal
        open
        initialSlugOrUrl="1"
        isSuperAdmin={false}
        onClose={vi.fn()}
        onInstallPersonalTheme={onTheme}
        onAddCatalogPlugin={onAdd}
      />,
    );

    expect(screen.queryByText("手动录入目录清单")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Git 仓库地址/), {
      target: { value: "https://github.com/acme/yoao-custom-voc" },
    });
    fireEvent.click(screen.getByRole("button", { name: /检测仓库清单/ }));

    expect(await screen.findByText("ACME VOC")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /添加到插件目录/ })).not.toBeInTheDocument();
    expect(screen.getByText(/仅限超级管理员发布/)).toBeInTheDocument();

    inspectSpy.mockResolvedValueOnce({
      ok: true,
      source_url: "https://github.com/acme/nord-theme",
      normalized_source: "github:acme/nord-theme@main",
      content_hash: "c".repeat(64),
      needs_approval: false,
      grants: [],
      files: [],
      manifest: {
        manifest_schema: "yoao-extension-manifest/v1",
        extension_point: "theme",
        plugin_id: "acme.theme.nord",
        version: "1.0.0",
        display_name: "ACME Nord",
        description: "Dark theme",
        publisher: "acme",
        license: "MIT",
        protocol_version: "yoao-theme/v1",
        capabilities: ["dark"],
        extension: {},
      },
      theme_tokens: {
        dark: {
          "--sc-background": "#111827",
          "--sc-card": "#1f2937",
          "--sc-foreground": "#f9fafb",
        },
      },
    });

    fireEvent.change(screen.getByLabelText(/Git 仓库地址/), {
      target: { value: "https://github.com/acme/nord-theme" },
    });
    fireEvent.click(screen.getByRole("button", { name: /检测仓库清单/ }));

    const addThemeBtn = await screen.findByRole("button", { name: /添加到目录并查看详情/ });
    fireEvent.click(addThemeBtn);
    expect(onTheme).toHaveBeenCalledWith(
      expect.objectContaining({
        plugin_id: "acme.theme.nord",
        display_name: "ACME Nord",
      }),
    );
  });

  it("submits manual entry without setting source_url to homepage", async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    render(
      <UrlPluginInstallModal
        open
        initialSlugOrUrl="manual"
        isSuperAdmin
        onClose={vi.fn()}
        onInstallPersonalTheme={vi.fn()}
        onAddCatalogPlugin={onAdd}
      />,
    );

    fireEvent.change(screen.getByLabelText(/插件标识/), {
      target: { value: "corp.infer.manual-demo" },
    });
    fireEvent.change(screen.getByLabelText(/插件显示名称/), {
      target: { value: "Manual Demo" },
    });
    fireEvent.change(screen.getByLabelText(/仓库或文档主页/), {
      target: { value: "https://github.com/corp/manual-docs" },
    });

    fireEvent.click(screen.getByRole("button", { name: /添加到插件目录/ }));

    await waitFor(() =>
      expect(onAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          source_type: "manual",
          catalog_id: "corp.infer.manual-demo",
          display_name: "Manual Demo",
          homepage: "https://github.com/corp/manual-docs",
        }),
      ),
    );
    expect(onAdd.mock.calls[0][0]).not.toHaveProperty("source_url");
  });
});
