import { useMemo, useState } from "react";

import {
  adminPluginDeploymentsApi,
  type GitPluginSourceIn,
  type InspectPluginSourceIn,
  type InspectPluginSourceOut,
  type PluginDeployerNodeOut,
  type PluginSource,
  type UvDevice,
  type UvSourcePayload,
} from "@/api/adminPluginDeployments";
import type { Resolution } from "./useInferenceDeployTarget";

export type UvChoice =
  | { kind: "official" }
  | ({ kind: "git" } & GitPluginSourceIn)
  | { kind: "directory" | "offline"; path: string };

export function emptyUvChoice(kind: UvChoice["kind"]): UvChoice {
  if (kind === "official") return { kind };
  if (kind === "git") return { kind, repo: "", ref: "main", subdir: "", commit_sha: "" };
  return { kind, path: "" };
}

function gitHost(repo: string): string | null {
  if (/^[\w.-]+\/[\w.-]+$/.test(repo)) return "github.com";
  if (!/^https:\/\//i.test(repo) || /[\s\\@?#]/.test(repo)) return null;
  try {
    const url = new URL(repo);
    return url.pathname === "/" ? null : url.hostname.replace(/\.$/, "");
  } catch {
    return null;
  }
}

export function pinnedGitSource(value: unknown): GitPluginSourceIn | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("repo" in value) ||
    typeof value.repo !== "string" ||
    !gitHost(value.repo) ||
    !("ref" in value) ||
    typeof value.ref !== "string" ||
    !value.ref.trim() ||
    !("subdir" in value) ||
    typeof value.subdir !== "string" ||
    !value.subdir.trim() ||
    !("commit_sha" in value) ||
    typeof value.commit_sha !== "string" ||
    !/^[0-9a-f]{40}$/.test(value.commit_sha)
  )
    return null;
  return { repo: value.repo, ref: value.ref, subdir: value.subdir, commit_sha: value.commit_sha };
}

export function initialUvChoice(official: boolean, summary?: Record<string, unknown>): UvChoice {
  const local = summary?.local_source;
  if (local && typeof local === "object" && "path" in local && typeof local.path === "string") {
    return {
      kind:
        "offline_bundle_sha256" in local && local.offline_bundle_sha256 ? "offline" : "directory",
      path: local.path,
    };
  }
  if (official) return { kind: "official" };
  const git = pinnedGitSource(summary?.git_source);
  return git ? { kind: "git", ...git } : emptyUvChoice("git");
}

export function isControlledSourcePath(path: string, roots: readonly string[]): boolean {
  return (
    path.startsWith("/") &&
    !path.includes("\0") &&
    !path.includes("\\") &&
    !path.split("/").includes("..") &&
    roots.some((root) => {
      const base = root.replace(/\/+$/, "");
      return base !== "" && (path === base || path.startsWith(`${base}/`));
    })
  );
}

function inputError(choice: UvChoice, node: PluginDeployerNodeOut): string | null {
  if (choice.kind === "official") return null;
  if (choice.kind === "git") {
    const host = gitHost(choice.repo.trim());
    if (choice.repo && !host)
      return "请输入不含凭据、查询参数或片段的 HTTPS 地址或 GitHub 的 owner/repo。";
    const hosts = node.allowed_git_hosts ?? ["github.com"];
    if (host && !hosts.some((item) => item.toLowerCase().replace(/\.$/, "") === host)) {
      return "该 Git 主机不在目标节点的允许列表中。请更换仓库或联系节点管理员。";
    }
    const subdir = choice.subdir.trim();
    if (
      subdir &&
      (subdir.includes("\\") || subdir.split("/").some((s) => !s || s === "." || s === ".."))
    ) {
      return "插件子目录必须是仓库内的相对路径，不能包含 .. 或空路径片段。";
    }
    if (choice.commit_sha.trim() && !/^[0-9a-f]{40}$/i.test(choice.commit_sha.trim())) {
      return "请填写完整的 40 位 Git 提交号，或留空以检查当前引用。";
    }
    return null;
  }
  const roots = node.allowed_build_roots;
  if (!roots?.length) return "节点未配置受控源码根目录，请先配置允许的目录或改用 Git。";
  const path = choice.path.trim();
  if (!path) return null;
  if (!isControlledSourcePath(path, roots)) return "请输入受控源码根目录内的绝对路径。";
  if (choice.kind === "offline" && !path.endsWith(".tar.gz"))
    return "请填写 .tar.gz 离线包的路径。";
  return null;
}

function inspectedSource(
  input: InspectPluginSourceIn,
  result: InspectPluginSourceOut,
): PluginSource | null {
  if (!result.plugin_id || !result.version || !/^[0-9a-f]{64}$/.test(result.source_tree_sha256))
    return null;
  if (input.git_source && !result.local_source) {
    const git = pinnedGitSource(result.git_source);
    if (!git || (input.git_source.commit_sha && git.commit_sha !== input.git_source.commit_sha))
      return null;
    return { git_source: git };
  }
  const local = result.local_source;
  if (
    !input.local_source ||
    result.git_source ||
    !local?.path ||
    local.source_tree_sha256 !== result.source_tree_sha256
  )
    return null;
  if (
    input.offline_bundle
      ? !/^[0-9a-f]{64}$/.test(local.offline_bundle_sha256 ?? "")
      : local.offline_bundle_sha256
  )
    return null;
  return {
    local_source: {
      path: local.path,
      source_tree_sha256: local.source_tree_sha256,
      ...(local.offline_bundle_sha256
        ? { offline_bundle_sha256: local.offline_bundle_sha256 }
        : {}),
    },
  };
}

function officialSource(
  catalogId: string,
  device: UvDevice,
  resolution: Resolution | null,
): { payload: UvSourcePayload | null; error: string | null } {
  if (resolution?.status !== "resolved" || !resolution.artifact) {
    return { payload: null, error: resolution?.status === "failed" ? resolution.message : null };
  }
  const { plugin_id, execution_mode, target, git_source } = resolution.artifact;
  if (plugin_id !== catalogId || execution_mode !== "uv_venv" || target.device !== device) {
    return {
      payload: null,
      error: `解析结果与 ${catalogId} 的 uv 环境或所选设备 ${device} 不匹配，请重新解析。`,
    };
  }
  const git = pinnedGitSource(git_source);
  if (!git)
    return {
      payload: null,
      error: "官方目录缺少有效的固定源码快照（commit_sha），请先同步官方目录。",
    };
  return {
    payload: { catalog_id: catalogId, device, source_tier: "official", git_source: git },
    error: null,
  };
}

type Inspection = { identity: object } & (
  | { status: "pending" }
  | { status: "failed"; error: string }
  | { status: "ready"; result: InspectPluginSourceOut; source: PluginSource; approved: boolean }
);

export interface UvSourceSelection {
  payload: UvSourcePayload | null;
  error: string | null;
  canInspect: boolean;
  inspect: () => Promise<void>;
  inspecting: boolean;
  ready: Extract<Inspection, { status: "ready" }> | null;
  approve: (approved: boolean) => void;
}

export function useUvSource({
  choice,
  node,
  catalogId,
  device,
  deviceId,
  remoteNodeId,
  resolution,
}: {
  choice: UvChoice;
  node: PluginDeployerNodeOut | null;
  catalogId: string;
  device: UvDevice;
  deviceId: string;
  remoteNodeId: string | null;
  resolution: Resolution | null;
}): UvSourceSelection {
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const validation = node && inputError(choice, node);
  const { deployment, runner_id, runner_session_id } = node ?? {};
  const identity = useMemo(
    () => ({
      choice,
      deployment,
      runner_id,
      runner_session_id,
      remoteNodeId,
      device,
      deviceId,
      validation,
    }),
    [choice, deployment, runner_id, runner_session_id, remoteNodeId, device, deviceId, validation],
  );
  const current = inspection?.identity === identity ? inspection : null;
  const ready = current?.status === "ready" ? current : null;
  const canInspect = Boolean(
    node &&
    !validation &&
    choice.kind !== "official" &&
    (choice.kind === "git"
      ? choice.repo.trim() && choice.ref.trim() && choice.subdir.trim()
      : choice.path.trim()),
  );

  async function inspect() {
    if (!node || !canInspect || choice.kind === "official") return;
    const request: InspectPluginSourceIn = {
      expected_deployment: node.deployment,
      expected_runner_id: node.runner_id,
      ...(remoteNodeId ? { remote_node_id: remoteNodeId } : {}),
      device,
      ...(choice.kind === "git"
        ? {
            git_source: {
              repo: choice.repo.trim(),
              ref: choice.ref.trim(),
              subdir: choice.subdir.trim(),
              ...(choice.commit_sha.trim()
                ? { commit_sha: choice.commit_sha.trim().toLowerCase() }
                : {}),
            },
          }
        : {
            local_source: { path: choice.path.trim() },
            ...(choice.kind === "offline" ? { offline_bundle: true } : {}),
          }),
    };
    const pending: Inspection = { identity, status: "pending" };
    setInspection(pending);
    let next: Inspection;
    try {
      const result = await adminPluginDeploymentsApi.inspectSource(request);
      const source = inspectedSource(request, result);
      next = source
        ? { identity, status: "ready", source, result, approved: false }
        : { identity, status: "failed", error: "节点未返回匹配的源码快照和完整摘要，请重新检查。" };
    } catch (err) {
      next = {
        identity,
        status: "failed",
        error: err instanceof Error ? err.message : "检查源码快照失败，请检查节点和来源后重试。",
      };
    }
    setInspection((previous) => (previous === pending ? next : previous));
  }

  const official =
    choice.kind === "official" ? officialSource(catalogId, device, resolution) : null;
  const payload: UvSourcePayload | null = ready?.approved
    ? {
        ...ready.source,
        catalog_id: ready.result.plugin_id,
        device,
        source_tier: "third_party",
        approved_source_snapshot: ready.approved,
      }
    : (official?.payload ?? null);
  return {
    payload,
    error: official?.error ?? validation ?? (current?.status === "failed" ? current.error : null),
    canInspect,
    inspect,
    inspecting: current?.status === "pending",
    ready,
    approve(approved: boolean) {
      if (ready)
        setInspection((previous) => (previous === ready ? { ...ready, approved } : previous));
    },
  };
}
