import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminPluginDeploymentsApi,
  type PluginDeployerNodeOut,
} from "@/api/adminPluginDeployments";
import { PluginImageBuildModal } from "./PluginImageBuildModal";

const builder: PluginDeployerNodeOut = {
  deployment: "builder",
  runner_id: "runner-1",
  transport: "local",
  online: true,
  available: true,
  allowed_ports: [],
  allowed_image_hosts: ["registry.example"],
  build_push_registries: ["registry.example"],
  allowed_build_roots: ["/srv/plugins"],
  docker_network: "plugins",
  execution_modes: ["container"],
  build_enabled: true,
  available_gpus: [],
  owned_installations: [],
  requires_inspection: false,
  last_seen_at: "2026-12-20T12:00:00Z",
};

function renderBuild(nodes: PluginDeployerNodeOut[], deployment?: string) {
  const client = new QueryClient();
  const prefill = { catalogId: "rapidocr", deployment };
  const view = (items: PluginDeployerNodeOut[]) => (
    <QueryClientProvider client={client}>
      <PluginImageBuildModal
        open
        prefill={prefill}
        deployerStatus={{ ...builder, nodes: items, jobs: [] }}
        statusLoading={false}
        onRefreshStatus={vi.fn()}
        onClose={vi.fn()}
        onJobCompleted={vi.fn()}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(view(nodes));
  return (items: PluginDeployerNodeOut[]) => rerender(view(items));
}

function select(label: string, option: RegExp) {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  fireEvent.click(screen.getByRole("option", { name: option }));
}

const label = "执行镜像构建的主机（部署器）";

describe("PluginImageBuildModal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps a missing retry target and requires an explicit choice after a runner replacement", async () => {
    vi.spyOn(adminPluginDeploymentsApi, "listNodes").mockResolvedValue([]);
    const submit = vi
      .spyOn(adminPluginDeploymentsApi, "submitJob")
      .mockRejectedValue(new Error("queue busy"));
    const update = renderBuild([builder], "former");
    await screen.findByText(/原选部署器 former/);
    const button = screen.getByRole("button", { name: /开始构建/ });
    expect(button).toBeDisabled();
    select(label, /builder/);
    expect(button).toBeEnabled();
    update([{ ...builder, runner_id: "replacement" }]);
    expect(button).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("身份已变化");
    expect(submit).not.toHaveBeenCalled();
    select(label, /builder/);
    fireEvent.click(button);
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        expected_deployment: "builder",
        expected_runner_id: "replacement",
      }),
    );
    await screen.findByText("queue busy");
  });

  it("uses the same source and ledger restrictions for selection and submission", async () => {
    vi.spyOn(adminPluginDeploymentsApi, "listNodes").mockResolvedValue([
      { deployment: "revoked", node_id: "revoked-id", status: "revoked" },
    ]);
    const submit = vi
      .spyOn(adminPluginDeploymentsApi, "submitJob")
      .mockRejectedValue(new Error("unexpected submission"));
    renderBuild([
      builder,
      { ...builder, deployment: "revoked", node_id: "revoked-id" },
      {
        ...builder,
        deployment: "git-only",
        allowed_build_roots: [],
        allowed_git_hosts: ["git.example"],
      },
    ]);
    await screen.findByText("2 台部署节点在线");
    const button = screen.getByRole("button", { name: /开始构建/ });
    expect(button).toBeDisabled();
    select("构建源码来源", /本地目录/);
    fireEvent.click(screen.getByRole("combobox", { name: label }));
    expect(screen.queryByRole("option", { name: /git-only|revoked/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /builder/ }));
    const path = screen.getByLabelText("宿主机源码目录绝对路径");
    fireEvent.change(path, { target: { value: "/srv/plugins-other" } });
    expect(button).toBeDisabled();
    fireEvent.submit(button.closest("form")!);
    expect(submit).not.toHaveBeenCalled();
    fireEvent.change(path, { target: { value: "/srv/plugins/ocr" } });
    await waitFor(() => expect(button).toBeEnabled());
    select("构建源码来源", /Git 仓库/);
    expect(button).toBeDisabled();
    select(label, /git-only/);
    const git = screen.getByLabelText("Git 仓库地址");
    fireEvent.change(git, { target: { value: "https://git.example.other/plugins.git" } });
    expect(button).toBeDisabled();
    fireEvent.change(git, { target: { value: "https://git.example/plugins.git" } });
    expect(button).toBeEnabled();
  });
});
