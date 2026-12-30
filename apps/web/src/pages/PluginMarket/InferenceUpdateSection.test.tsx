import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adminPluginDeploymentsApi } from "@/api/adminPluginDeployments";
import { buildJob, buildStatus, deferredStatuses } from "./inferenceUpdateFixtures";
import { InferenceUpdateSection } from "./InferenceUpdateSection";

vi.mock("@/api/adminPluginDeployments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminPluginDeployments")>();
  return {
    ...actual,
    adminPluginDeploymentsApi: {
      ...actual.adminPluginDeploymentsApi,
      getUpdateStatuses: vi.fn(),
      readJob: vi.fn(),
      checkUpstreamUpdates: vi.fn(),
      setUpdatePolicy: vi.fn(),
      applyUpdate: vi.fn(),
    },
  };
});

describe("InferenceUpdateSection", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders upstream, installed, running versions and last successful check time as four separate facts plus offline error", async () => {
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [
        buildStatus({
          offline: true,
          last_check_error: "registry timeout",
        }),
      ],
      checked_at: "2026-12-18T10:00:00Z",
    });

    const { container } = render(
      <InferenceUpdateSection installationId="inst-1111" isGpuInstance={false} />,
    );

    await waitFor(() => {
      expect(screen.getByText("1.1.0")).toBeTruthy();
    });

    const terms = Array.from(container.querySelectorAll("dl dt")).map((el) => el.textContent);
    expect(terms).toEqual(["上游可用版本", "已安装版本", "实际运行版本", "上次成功检查"]);

    expect(screen.getByText("1.1.0")).toBeTruthy();
    expect(screen.getByText("1.0.0")).toBeTruthy();
    expect(screen.getByText("0.9.5")).toBeTruthy();
    expect(screen.getByText("2026-12-18T09:55:00Z")).toBeTruthy();
    expect(screen.getByText(/当前处于离线或上游不可达状态（registry timeout）/)).toBeTruthy();
  });

  it("binds policy Select to label above and aria-describedby hint below with concise option labels and blocked_reasons", async () => {
    const user = userEvent.setup();
    const initial = buildStatus({
      policy: "notify_only",
      blocked_reasons: ["当前策略为仅通知，不会自动执行升级", "严格安全档要求人工审批"],
    });
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [initial],
      checked_at: "2026-12-18T10:00:00Z",
    });
    vi.mocked(adminPluginDeploymentsApi.setUpdatePolicy).mockResolvedValueOnce(
      buildStatus({
        policy: "follow_dev",
        blocked_reasons: ["开发版跟踪策略不自动执行更新"],
      }),
    );

    render(<InferenceUpdateSection installationId="inst-1111" isGpuInstance={false} />);

    const policyTrigger = await screen.findByRole("combobox", { name: "更新策略" });
    const hintId = policyTrigger.getAttribute("aria-describedby");
    expect(hintId).toBeTruthy();
    const hintEl = document.getElementById(hintId!);
    expect(hintEl?.textContent).toContain("默认仅检查并提示上游新版本");

    expect(screen.getByText("当前策略为仅通知，不会自动执行升级")).toBeTruthy();
    expect(screen.getByText("严格安全档要求人工审批")).toBeTruthy();

    await user.click(policyTrigger);
    const options = screen.getAllByRole("option");
    const optionTexts = options.map((opt) => opt.textContent?.trim() ?? "");
    expect(optionTexts).toEqual(["仅通知", "空闲兼容时自动", "跟随开发版", "固定版本", "外部手动"]);
    for (const label of optionTexts) {
      expect(label).not.toMatch(/[（()）]/);
      expect(label).not.toContain("默认");
    }

    await user.click(screen.getByRole("option", { name: "跟随开发版" }));
    await waitFor(() => {
      expect(adminPluginDeploymentsApi.setUpdatePolicy).toHaveBeenCalledWith("inst-1111", {
        policy: "follow_dev",
      });
    });
    expect(document.getElementById(hintId!)?.textContent).toContain("不自动执行升级");
    expect(screen.getByText("开发版跟踪策略不自动执行更新")).toBeTruthy();
  });

  it("clears an existing tracked image reference without checking the old repository", async () => {
    const user = userEvent.setup();
    const ref = "registry.example.com/rapidocr:latest";
    const status = buildStatus({ policy: "follow_dev", tracked_image_ref: ref });
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [status],
    });
    vi.mocked(adminPluginDeploymentsApi.setUpdatePolicy).mockResolvedValueOnce({
      ...status,
      tracked_image_ref: null,
    });

    render(<InferenceUpdateSection installationId="inst-1111" isGpuInstance={false} />);

    const input = await screen.findByRole("textbox", { name: /跟踪镜像引用/ });
    expect(input).toHaveValue(ref);
    await user.clear(input);
    await user.click(screen.getByRole("button", { name: "保存并检查" }));

    expect(adminPluginDeploymentsApi.setUpdatePolicy).toHaveBeenCalledWith("inst-1111", {
      policy: "follow_dev",
      tracked_image_ref: "",
    });
    expect(adminPluginDeploymentsApi.checkUpstreamUpdates).not.toHaveBeenCalled();
    expect(input).toHaveValue("");
  });

  it("checks the displayed tracked image reference when saved without edits", async () => {
    const user = userEvent.setup();
    const status = buildStatus({ tracked_image_ref: "registry.example.com/rapidocr:latest" });
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [status],
    });
    vi.mocked(adminPluginDeploymentsApi.setUpdatePolicy).mockResolvedValueOnce(status);
    vi.mocked(adminPluginDeploymentsApi.checkUpstreamUpdates).mockResolvedValueOnce({
      items: [status],
    });

    render(<InferenceUpdateSection installationId="inst-1111" isGpuInstance={false} />);
    await user.click(await screen.findByRole("button", { name: "保存并检查" }));

    expect(adminPluginDeploymentsApi.setUpdatePolicy).toHaveBeenCalledWith("inst-1111", {
      policy: "notify_only",
      tracked_image_ref: "registry.example.com/rapidocr:latest",
    });
    expect(adminPluginDeploymentsApi.checkUpstreamUpdates).toHaveBeenCalledWith({
      installation_id: "inst-1111",
      sync_catalog: false,
    });
  });

  it("gates apply behind interruption, permission, incompatibility, and strict approval confirmations", async () => {
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [
        buildStatus({
          recommended_strategy: "drain_and_replace",
          interruption_expected: true,
          requires_reconfirmation: true,
          reconfirmation_reasons: ["新增权限范围：gpu_exec"],
          compatible: false,
          incompatibility_reason: "主版本 v2 接口变更",
          requires_approval: true,
        }),
      ],
      checked_at: "2026-12-18T10:00:00Z",
    });
    vi.mocked(adminPluginDeploymentsApi.applyUpdate).mockResolvedValueOnce(buildJob());

    render(<InferenceUpdateSection installationId="inst-1111" isGpuInstance />);

    const applyBtn = (await screen.findByRole("button", {
      name: /一键更新/,
    })) as HTMLButtonElement;
    expect(screen.getByText(/单卡显存或端口资源无法并行双实例时/)).toBeTruthy();
    expect(applyBtn.disabled).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: /确认已知悉切流期间存在短暂推理中断/ }));
    expect(applyBtn.disabled).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: /确认权限或来源范围变更/ }));
    expect(applyBtn.disabled).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: /主版本 v2 接口变更/ }));
    expect(applyBtn.disabled).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: /确认通过严格安全档人工审批/ }));
    expect(applyBtn.disabled).toBe(false);

    fireEvent.click(applyBtn);
    await waitFor(() => {
      expect(adminPluginDeploymentsApi.applyUpdate).toHaveBeenCalledWith("inst-1111", {
        checked_at: "2026-12-18T10:00:00Z",
        cutover_strategy: "drain_and_replace",
        confirm_interruption: true,
        confirm_permission_expansion: true,
        allow_incompatible: true,
        confirm_strict_approval: true,
        defer_when_busy: true,
      });
    });
  });

  it("requires fresh confirmation after checking a different tracked image", async () => {
    const user = userEvent.setup();
    const status = buildStatus({
      requires_reconfirmation: true,
      reconfirmation_reasons: ["新增面板 inspect"],
    });
    const checked = {
      ...status,
      last_checked_at: "2026-12-18T11:00:00Z",
      candidate_artifact: `ghcr.io/yoao-labs/rapidocr@sha256:${"d".repeat(64)}`,
      reconfirmation_reasons: ["新增面板 proposals"],
    };
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [status],
    });
    vi.mocked(adminPluginDeploymentsApi.setUpdatePolicy).mockResolvedValueOnce(checked);
    vi.mocked(adminPluginDeploymentsApi.checkUpstreamUpdates).mockResolvedValueOnce({
      items: [checked],
    });
    vi.mocked(adminPluginDeploymentsApi.applyUpdate).mockResolvedValueOnce(buildJob());

    render(<InferenceUpdateSection installationId="inst-1111" isGpuInstance={false} />);
    await user.click(await screen.findByRole("checkbox", { name: /新增面板 inspect/ }));
    expect(screen.getByRole("button", { name: "一键更新" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "保存并检查" }));

    const confirm = await screen.findByRole("checkbox", { name: /新增面板 proposals/ });
    expect(confirm).not.toBeChecked();
    expect(screen.getByRole("button", { name: "一键更新" })).toBeDisabled();
    await user.click(confirm);
    await user.click(screen.getByRole("button", { name: "一键更新" }));
    expect(adminPluginDeploymentsApi.applyUpdate).toHaveBeenCalledWith(
      "inst-1111",
      expect.objectContaining({
        checked_at: checked.last_checked_at,
        confirm_permission_expansion: true,
      }),
    );
  });

  it("updates ssh-managed installations directly without requesting SSH credentials", async () => {
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [
        buildStatus({
          is_ssh_managed: true,
          recommended_strategy: "blue_green",
          interruption_expected: false,
        }),
      ],
      checked_at: "2026-12-18T10:00:00Z",
    });
    vi.mocked(adminPluginDeploymentsApi.applyUpdate).mockResolvedValueOnce(
      buildJob({ status: "succeeded", phase: "complete" }),
    );

    render(<InferenceUpdateSection installationId="inst-1111" isGpuInstance={false} />);

    const applyBtn = (await screen.findByRole("button", {
      name: /一键更新/,
    })) as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(false);
    expect(screen.queryByRole("combobox", { name: "SSH 认证方式" })).toBeNull();
    expect(screen.queryByLabelText("SSH 密码")).toBeNull();
    expect(screen.queryByLabelText("SSH 私钥")).toBeNull();

    fireEvent.click(applyBtn);

    await waitFor(() => {
      expect(adminPluginDeploymentsApi.applyUpdate).toHaveBeenCalledWith("inst-1111", {
        checked_at: "2026-12-18T10:00:00Z",
        cutover_strategy: "blue_green",
        confirm_interruption: false,
        confirm_permission_expansion: false,
        allow_incompatible: false,
        confirm_strict_approval: false,
        defer_when_busy: true,
      });
    });
  });

  it("shows same-version source changes and binds official SSH updates to the checked candidate", async () => {
    const git = {
      repo: "YOAO-Labs/YOAO-Plugins",
      ref: "main",
      subdir: "plugins/inference/rapidocr",
      commit_sha: "a".repeat(40),
    };
    const status = buildStatus({
      execution_mode: "uv_venv",
      is_ssh_managed: true,
      upstream_available_version: "1.0.0",
      installed_source_tree_sha256: "b".repeat(64),
      upstream_source_tree_sha256: "c".repeat(64),
      installed_commit_sha: git.commit_sha,
      upstream_commit_sha: "d".repeat(40),
      tracked_source: { source_tier: "official", git_source: git },
      candidate_git_source: { ...git, commit_sha: "d".repeat(40) },
      change_classification: "tag_digest_drift",
    });
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [status],
    });
    vi.mocked(adminPluginDeploymentsApi.applyUpdate).mockResolvedValueOnce(buildJob());
    render(<InferenceUpdateSection installationId="inst-1111" isGpuInstance={false} />);
    expect(await screen.findByText("源码已变化")).toBeInTheDocument();
    expect(screen.getByText(/跟踪仓库：YOAO-Labs\/YOAO-Plugins/)).toBeInTheDocument();
    expect(screen.getByText(`上游提交：${"d".repeat(40)}`)).toBeInTheDocument();
    expect(screen.getByText(`已安装源码 SHA-256：${"b".repeat(64)}`)).toBeInTheDocument();
    expect(screen.getByText(`上游源码 SHA-256：${"c".repeat(64)}`)).toBeInTheDocument();
    expect(screen.queryByText(/候选制品/)).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /授权目标机/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "一键更新" }));
    await waitFor(() => expect(adminPluginDeploymentsApi.applyUpdate).toHaveBeenCalledTimes(1));
    const [, payload] = vi.mocked(adminPluginDeploymentsApi.applyUpdate).mock.calls[0];
    expect(payload).toMatchObject({ checked_at: "2026-12-18T10:00:00Z" });
    expect(payload).not.toHaveProperty("approved_source_snapshot");
    expect(payload).not.toHaveProperty("candidate_git_source");
  });

  it("requires fresh approval when a new directory snapshot replaces the checked candidate", async () => {
    const path = "/srv/plugins/rapidocr";
    const status = buildStatus({
      execution_mode: "uv_venv",
      installed_source_tree_sha256: "a".repeat(64),
      upstream_source_tree_sha256: "b".repeat(64),
      tracked_source: {
        source_tier: "third_party",
        local_source: { path, source_tree_sha256: "a".repeat(64) },
      },
      candidate_local_source: { path, source_tree_sha256: "b".repeat(64) },
    });
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [status],
    });
    vi.mocked(adminPluginDeploymentsApi.checkUpstreamUpdates).mockResolvedValueOnce({
      items: [
        {
          ...status,
          upstream_source_tree_sha256: "c".repeat(64),
          candidate_local_source: { path, source_tree_sha256: "c".repeat(64) },
          last_checked_at: "2026-12-18T10:15:00Z",
        },
      ],
    });
    vi.mocked(adminPluginDeploymentsApi.applyUpdate).mockResolvedValueOnce(buildJob());
    render(<InferenceUpdateSection installationId="inst-1111" isGpuInstance={false} />);
    expect(await screen.findByText(`跟踪路径：${path}`)).toBeInTheDocument();
    expect(screen.queryByText(/上游提交/)).toBeNull();
    const apply = screen.getByRole("button", { name: "一键更新" });
    expect(apply).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /授权目标机/ }));
    expect(apply).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "检查上游更新" }));
    expect(await screen.findByText(`上游源码 SHA-256：${"c".repeat(64)}`)).toBeInTheDocument();
    expect(apply).toBeDisabled();
    const approval = screen.getByRole("checkbox", { name: /授权目标机/ });
    expect(approval).not.toBeChecked();
    fireEvent.click(approval);
    fireEvent.click(apply);
    await waitFor(() => expect(adminPluginDeploymentsApi.applyUpdate).toHaveBeenCalledTimes(1));
    const [, payload] = vi.mocked(adminPluginDeploymentsApi.applyUpdate).mock.calls[0];
    expect(payload).toMatchObject({
      checked_at: "2026-12-18T10:15:00Z",
      approved_source_snapshot: true,
    });
    expect(payload).not.toHaveProperty("candidate_local_source");
  });

  it("revokes source approval when rechecking fails before a response arrives", async () => {
    const local = { path: "/srv/plugins/rapidocr", source_tree_sha256: "b".repeat(64) };
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [
        buildStatus({
          execution_mode: "uv_venv",
          tracked_source: { source_tier: "third_party", local_source: local },
          candidate_local_source: local,
          upstream_source_tree_sha256: local.source_tree_sha256,
        }),
      ],
    });
    vi.mocked(adminPluginDeploymentsApi.checkUpstreamUpdates).mockRejectedValueOnce(
      new Error("节点离线"),
    );
    render(<InferenceUpdateSection installationId="inst-1111" isGpuInstance={false} />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /授权目标机/ }));
    const apply = screen.getByRole("button", { name: "一键更新" });
    expect(apply).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "检查上游更新" }));
    expect(await screen.findByText(/上次检查异常：节点离线/)).toBeInTheDocument();
    expect(apply).toBeDisabled();
    expect(screen.queryByRole("checkbox", { name: /授权目标机/ })).toBeNull();
  });

  it("never offers a cached archive for approval when a source check failed", async () => {
    const local = {
      path: "/srv/plugins/ocr.tar.gz",
      source_tree_sha256: "b".repeat(64),
      offline_bundle_sha256: "c".repeat(64),
    };
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [
        buildStatus({
          execution_mode: "uv_venv",
          last_check_error: "归档不可读",
          tracked_source: { source_tier: "third_party", local_source: local },
          candidate_local_source: local,
          upstream_source_tree_sha256: local.source_tree_sha256,
        }),
      ],
    });
    render(<InferenceUpdateSection installationId="inst-1111" isGpuInstance={false} />);
    expect(await screen.findByText(/归档不可读/)).toBeInTheDocument();
    expect(screen.getByText(`候选离线包 SHA-256：${"c".repeat(64)}`)).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /授权目标机/ })).toBeNull();
    expect(screen.getByRole("button", { name: "一键更新" })).toBeDisabled();
  });

  it("recovers active_job after refresh and polls getUpdateStatuses while queued or running", async () => {
    vi.useFakeTimers();
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses)
      .mockResolvedValueOnce({
        items: [
          buildStatus({
            active_job: {
              id: "job-active-1",
              status: "running",
              phase: "qualifying",
              trigger: "scheduled",
              created_at: "2026-12-18T11:00:00Z",
            },
          }),
        ],
        checked_at: "2026-12-18T11:00:00Z",
      })
      .mockResolvedValueOnce({
        items: [
          buildStatus({
            installed_version: "1.1.0",
            running_version: "1.1.0",
            update_available: false,
            change_classification: "none",
            active_job: null,
            last_result: {
              job_id: "job-active-1",
              status: "succeeded",
              message: "候选实例探活与试跑通过，已完成切流。",
              at: "2026-12-18T11:00:04Z",
              trigger: "scheduled",
              previous_installation_id: "inst-1111",
              candidate_installation_id: "inst-1111",
            },
          }),
        ],
        checked_at: "2026-12-18T11:00:04Z",
      });

    render(<InferenceUpdateSection installationId="inst-1111" isGpuInstance={false} />);

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText("更新任务执行中")).toBeTruthy();
    expect(screen.getByText("qualifying")).toBeTruthy();
    expect(screen.getByText("定时自动触发")).toBeTruthy();
    expect(screen.getByText("job-active-1")).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });

    expect(adminPluginDeploymentsApi.getUpdateStatuses).toHaveBeenCalledTimes(2);
    expect(screen.getByText("上次更新已完成")).toBeTruthy();
    expect(screen.queryByText("更新任务执行中")).toBeNull();
  });

  it("renders rollback_failed_halted as a danger alert and rolled_back / deferred_busy with warning and info tokens", async () => {
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses)
      .mockResolvedValueOnce({
        items: [
          buildStatus({
            traffic_halted: true,
            last_result: {
              job_id: "job-halt-9",
              status: "rollback_failed_halted",
              message: "旧实例恢复失败，已紧急熔断停流。",
              at: "2026-12-18T12:00:00Z",
              trigger: "manual",
              previous_installation_id: "inst-1111",
              candidate_installation_id: "inst-2222",
            },
          }),
        ],
        checked_at: "2026-12-18T12:00:00Z",
      })
      .mockResolvedValueOnce({
        items: [
          buildStatus({
            installation_id: "inst-rolled-back",
            last_result: {
              job_id: "job-rb-1",
              status: "rolled_back",
              message: "试跑校验失败，已回退至旧实例。",
              at: "2026-12-18T12:10:00Z",
              trigger: "manual",
              previous_installation_id: "inst-rolled-back",
              candidate_installation_id: null,
            },
          }),
        ],
        checked_at: "2026-12-18T12:10:00Z",
      })
      .mockResolvedValueOnce({
        items: [
          buildStatus({
            installation_id: "inst-deferred",
            last_result: {
              job_id: "sched-defer-1",
              status: "deferred_busy",
              message: "存在在途推理请求，已延后等待下次空闲窗口。",
              at: "2026-12-18T12:20:00Z",
              trigger: "scheduled",
              previous_installation_id: "inst-deferred",
              candidate_installation_id: null,
            },
          }),
        ],
        checked_at: "2026-12-18T12:20:00Z",
      });

    const { rerender } = render(
      <InferenceUpdateSection installationId="inst-1111" isGpuInstance={false} />,
    );

    const dangerAlert = await screen.findByRole("alert");
    expect(dangerAlert.className).toContain("text-status-danger");
    expect(dangerAlert.className).toContain("bg-status-danger-soft");
    expect(dangerAlert.textContent).toContain("回滚失败，实例流量已熔断暂停");
    expect(dangerAlert.textContent).toContain("旧实例恢复失败，已紧急熔断停流。");
    expect(dangerAlert.textContent).toContain("推理流量已阻断");

    rerender(<InferenceUpdateSection installationId="inst-rolled-back" isGpuInstance={false} />);
    const warningTitle = await screen.findByText("候选版本未通过验证，已自动回滚");
    const warningBanner = warningTitle.closest('[role="status"]');
    expect(warningBanner).not.toBeNull();
    expect(warningBanner!.className).toContain("text-status-caution");
    expect(warningBanner!.className).toContain("bg-status-caution-soft");

    rerender(<InferenceUpdateSection installationId="inst-deferred" isGpuInstance={false} />);
    const infoTitle = await screen.findByText("实例繁忙，自动更新已延后");
    const infoBanner = infoTitle.closest('[role="status"]');
    expect(infoBanner).not.toBeNull();
    expect(infoBanner!.className).toContain("text-status-info");
    expect(infoBanner!.className).toContain("bg-status-info-soft");
    expect(infoBanner).toHaveTextContent("存在在途推理请求，已延后等待下次空闲窗口。");
    expect(infoBanner).toHaveTextContent("2026-12-18T12:20:00Z");
    expect(infoBanner).not.toHaveTextContent("sched-defer-1");
  });

  it("blocks apply and renders caution alert when active_job requires_inspection", async () => {
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [
        buildStatus({
          active_job: {
            id: "job-interrupted-inspect-1",
            status: "interrupted",
            phase: "requires_inspection",
            trigger: "manual",
            created_at: "2026-12-18T12:30:00Z",
          },
        }),
      ],
      checked_at: "2026-12-18T12:30:00Z",
    });

    render(<InferenceUpdateSection installationId="inst-1111" isGpuInstance={false} />);

    const inspectAlert = await screen.findByRole("alert");
    expect(inspectAlert.className).toContain("bg-status-caution-soft");
    expect(inspectAlert.className).toContain("text-status-caution");
    expect(inspectAlert.textContent).toContain("更新任务中断待核查");
    expect(inspectAlert.textContent).toContain("requires_inspection");
    expect(inspectAlert.textContent).toContain("job-interrupted-inspect-1");

    const applyBtn = screen.getByRole("button", { name: /原更新任务待核查/ }) as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true);
  });

  it("never renders '已是最新' when check failed, offline, or target is unsupported", async () => {
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses)
      .mockResolvedValueOnce({
        items: [
          buildStatus({
            installation_id: "inst-offline-1",
            update_available: false,
            change_classification: "none",
            offline: true,
            last_check_error: "目录同步超时",
          }),
        ],
        checked_at: "2026-12-18T12:30:00Z",
      })
      .mockResolvedValueOnce({
        items: [
          buildStatus({
            installation_id: "inst-unsup-2",
            update_available: false,
            change_classification: "none",
            offline: false,
            target_supported: false,
            target_unsupported_reason: "仅支持 linux/amd64",
            last_check_error: "仅支持 linux/amd64",
          }),
        ],
        checked_at: "2026-12-18T12:31:00Z",
      });

    const { rerender } = render(
      <InferenceUpdateSection installationId="inst-offline-1" isGpuInstance={false} />,
    );
    expect(await screen.findByText("上游离线（缓存态）")).toBeTruthy();
    expect(screen.queryByText("已是最新")).toBeNull();

    rerender(<InferenceUpdateSection installationId="inst-unsup-2" isGpuInstance={false} />);
    expect(await screen.findByText("当前机器不支持")).toBeTruthy();
    expect(screen.queryByText("已是最新")).toBeNull();
  });

  it("R7: recovers and switches to successor installation when old installation retires after cutover", async () => {
    const onSuperseded = vi.fn();
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [
        buildStatus({
          installation_id: "inst-new-2222",
          supersedes_installation_id: "inst-old-1111",
          installed_version: "1.1.0",
          running_version: "1.1.0",
          upstream_available_version: "1.1.0",
          update_available: false,
          change_classification: "none",
          active_job: null,
        }),
      ],
      checked_at: "2026-12-19T10:00:00Z",
    });

    render(
      <InferenceUpdateSection
        installationId="inst-old-1111"
        isGpuInstance={false}
        onSuperseded={onSuperseded}
      />,
    );

    expect(await screen.findByText(/正在确认新实例/)).toBeInTheDocument();
    expect(onSuperseded).toHaveBeenCalledWith("inst-new-2222");
    expect(screen.queryByRole("combobox", { name: "更新策略" })).toBeNull();
    expect(screen.queryByRole("button", { name: "检查上游更新" })).toBeNull();
    expect(screen.queryByRole("button", { name: /一键更新/ })).toBeNull();
  });

  it("keeps the original installation writable after rollback, even with a visible candidate", async () => {
    vi.useFakeTimers();
    const onSuperseded = vi.fn();
    const original = buildStatus({
      installation_id: "A",
      last_result: {
        job_id: "job-A",
        status: "rolled_back",
        message: "已恢复原实例",
        at: "2026-12-20T12:00:00Z",
        trigger: "manual",
        previous_installation_id: "A",
        candidate_installation_id: "B",
      },
    });
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses)
      .mockResolvedValueOnce({
        items: [
          buildStatus({
            installation_id: "A",
            active_job: { ...buildJob({ id: "job-A" }), trigger: "manual" },
          }),
        ],
      })
      .mockResolvedValueOnce({ items: [buildStatus({ installation_id: "B" }), original] });
    vi.mocked(adminPluginDeploymentsApi.checkUpstreamUpdates).mockResolvedValue({
      items: [original],
    });

    render(
      <InferenceUpdateSection
        installationId="A"
        isGpuInstance={false}
        onSuperseded={onSuperseded}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "检查上游更新" })).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(screen.getByText("已恢复原实例")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "检查上游更新" }));
    });
    expect(adminPluginDeploymentsApi.checkUpstreamUpdates).toHaveBeenCalledWith({
      installation_id: "A",
      sync_catalog: true,
    });
    expect(onSuperseded).not.toHaveBeenCalled();
  });

  it("does not treat a failed job's candidate as a successor when the original status disappears", async () => {
    vi.useFakeTimers();
    const onSuperseded = vi.fn();
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses)
      .mockResolvedValueOnce({
        items: [
          buildStatus({
            installation_id: "A",
            active_job: { ...buildJob({ id: "job-A" }), trigger: "manual" },
          }),
        ],
      })
      .mockResolvedValueOnce({ items: [buildStatus({ installation_id: "B" })] });
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValueOnce(
      buildJob({
        id: "job-A",
        status: "failed",
        result: {
          outcome: "rolled_back",
          candidate_installation_id: "B",
          active_installation_id: "A",
        },
      }),
    );
    render(
      <InferenceUpdateSection
        installationId="A"
        isGpuInstance={false}
        onSuperseded={onSuperseded}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(screen.getByText(/尚未确认当前实例/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "检查上游更新" })).toBeNull();
    expect(onSuperseded).not.toHaveBeenCalled();
  });

  it("ignores an old check response after switching installations", async () => {
    const pending = deferredStatuses();
    const onSuperseded = vi.fn();
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses)
      .mockResolvedValueOnce({ items: [buildStatus({ installation_id: "A" })] })
      .mockResolvedValueOnce({
        items: [buildStatus({ installation_id: "C", installed_version: "3.0.0" })],
      });
    vi.mocked(adminPluginDeploymentsApi.checkUpstreamUpdates).mockReturnValueOnce(pending.promise);
    const { rerender } = render(
      <InferenceUpdateSection
        installationId="A"
        isGpuInstance={false}
        onSuperseded={onSuperseded}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "检查上游更新" }));
    rerender(
      <InferenceUpdateSection
        installationId="C"
        isGpuInstance={false}
        onSuperseded={onSuperseded}
      />,
    );
    expect(await screen.findByText("3.0.0")).toBeInTheDocument();
    await act(async () => {
      pending.resolve({
        items: [buildStatus({ installation_id: "A", superseded_by_installation_id: "B" })],
      });
    });
    expect(screen.getByText("3.0.0")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "检查上游更新" })).toBeEnabled();
    expect(onSuperseded).not.toHaveBeenCalled();
  });
});
