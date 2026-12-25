import { useCallback, useEffect, useMemo, useState } from "react";

import {
  adminPluginDeploymentsApi,
  type PluginDeployerNodeOut,
  type ResolvePluginTargetIn,
  type ResolvePluginTargetOut,
  type UvPackageSource,
} from "@/api/adminPluginDeployments";

export type UvChoice = { kind: "official" } | { kind: "directory"; path: string };

export function isTargetUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if ("code" in err && err.code === "plugin_target_unsupported") return true;
  const detail = "detailRaw" in err ? err.detailRaw : null;
  return (
    detail !== null &&
    typeof detail === "object" &&
    "error_code" in detail &&
    detail.error_code === "plugin_target_unsupported"
  );
}

export function extractUnsupportedTargetDetail(err: unknown): {
  availableDevices: string[];
  requiresExplicitFallbackConsent: boolean;
} {
  if (!err || typeof err !== "object") {
    return { availableDevices: [], requiresExplicitFallbackConsent: false };
  }
  const detail = "detailRaw" in err ? err.detailRaw : null;
  if (!detail || typeof detail !== "object") {
    return { availableDevices: [], requiresExplicitFallbackConsent: false };
  }
  const rawDevices =
    "available_devices" in detail && Array.isArray(detail.available_devices)
      ? detail.available_devices.filter(
          (item): item is string => typeof item === "string" && item.trim().length > 0,
        )
      : [];
  const requiresConsent =
    "requires_explicit_fallback_consent" in detail &&
    detail.requires_explicit_fallback_consent === true;
  return {
    availableDevices: rawDevices,
    requiresExplicitFallbackConsent: requiresConsent,
  };
}

type Resolution =
  | { status: "pending" }
  | { status: "resolved"; artifact: ResolvePluginTargetOut }
  | {
      status: "failed";
      unsupported: boolean;
      message: string;
      availableDevices: string[];
      requiresExplicitFallbackConsent: boolean;
    };

interface TargetInputs {
  node: PluginDeployerNodeOut | null;
  catalogId: string;
  mode: "container" | "uv_venv";
  location: "local" | "ssh";
  deviceId: string | null;
  deviceOverride?: "cpu" | "cuda" | "mps" | null;
  image: string;
  remoteNodeId?: string | null;
  sshTargetPort?: string;
}

export function useInferenceDeployTarget({
  node,
  catalogId,
  mode,
  location,
  deviceId,
  deviceOverride,
  image,
  remoteNodeId,
  sshTargetPort,
}: TargetInputs) {
  const { deployment, runner_id, host_os, host_arch, python_version } = node ?? {};
  const target = useMemo(() => {
    if (!deployment || !catalogId) return null;
    if (location === "ssh" ? !remoteNodeId : !host_os || !host_arch) return null;
    const requestedDevice = deviceOverride ?? (deviceId ? "cuda" : "cpu");
    const request: ResolvePluginTargetIn = {
      deployment,
      plugin_id: catalogId,
      execution_mode: mode,
      device: requestedDevice,
      ...(location === "ssh"
        ? { remote_node_id: remoteNodeId }
        : {
            target_os: host_os,
            target_arch: host_arch,
            python_version,
            image_ref: mode === "container" ? image || null : null,
          }),
    };
    return {
      request,
      identity: { runner_id, deviceId, deviceOverride, remoteNodeId, sshTargetPort },
    };
  }, [
    deployment,
    runner_id,
    catalogId,
    mode,
    location,
    deviceId,
    deviceOverride,
    remoteNodeId,
    sshTargetPort,
    host_os,
    host_arch,
    python_version,
    image,
  ]);

  const [result, setResult] = useState<(Resolution & { identity: object }) | null>(null);
  const resolve = useCallback(async () => {
    if (!target) return;
    const { request, identity } = target;
    const pending = { status: "pending", identity } as const;
    setResult(pending);
    let next: Resolution;
    try {
      const artifact = await adminPluginDeploymentsApi.resolveTarget(request);
      next = { status: "resolved", artifact };
    } catch (err) {
      const unsupported = isTargetUnsupportedError(err);
      const { availableDevices, requiresExplicitFallbackConsent } = unsupported
        ? extractUnsupportedTargetDetail(err)
        : { availableDevices: [], requiresExplicitFallbackConsent: false };
      next = {
        status: "failed",
        unsupported,
        message: err instanceof Error ? err.message : "无法解析目标机的插件包，请重试。",
        availableDevices,
        requiresExplicitFallbackConsent,
      };
    }
    setResult((current) => (current === pending ? { ...next, identity } : current));
  }, [target]);

  useEffect(() => {
    if (target) void resolve();
  }, [target, resolve]);

  return {
    resolution: target && result?.identity === target.identity ? result : null,
    resolve,
  };
}

type UvSelection =
  | (UvChoice & { payload: null; error: string | null })
  | { kind: "official"; payload: Extract<UvPackageSource, { package_url: string }>; error: null }
  | {
      kind: "directory";
      path: string;
      payload: Extract<UvPackageSource, { package_path: string }>;
      error: null;
    };

export function selectUvPackage({
  choice,
  catalogId,
  roots,
  device,
  resolution,
}: {
  choice: UvChoice;
  catalogId: string;
  roots: readonly string[] | undefined;
  device: "cpu" | "cuda" | "mps";
  resolution: Resolution | null;
}): UvSelection {
  const disabled = (error: string | null): UvSelection => ({ ...choice, payload: null, error });
  if (!catalogId)
    return disabled("独立 uv 环境仅允许部署受信任的官方插件包，请选择官方目录中的插件。");
  if (choice.kind === "directory") {
    if (!roots?.length)
      return disabled("节点未初始化受控插件包根目录，无法从目录安装。请选择官方自动取包。");
    const path = choice.path.trim();
    if (!path) return disabled(null);
    if (
      !path.startsWith("/") ||
      path.includes("\0") ||
      path.includes("\\") ||
      path.split("/").includes("..") ||
      !roots.some((root) => {
        const base = root.replace(/\/+$/, "");
        return base !== "" && (path === base || path.startsWith(`${base}/`));
      })
    )
      return disabled(`插件包路径必须位于受控包根目录内（允许目录：${roots.join("、")}）。`);
    return { ...choice, payload: { catalog_id: catalogId, package_path: path }, error: null };
  }
  if (resolution?.status === "failed") return disabled(resolution.message);
  if (resolution?.status !== "resolved") return disabled(null);
  const { plugin_id, execution_mode, target, package_url, package_sha256 } = resolution.artifact;
  if (plugin_id !== catalogId || execution_mode !== "uv_venv" || target.device !== device) {
    return disabled(
      `解析的插件包与 ${catalogId} 的 uv 环境或所选设备 ${device} 不匹配，请重新解析。`,
    );
  }
  if (!package_url?.trim() || !package_sha256 || !/^[0-9a-f]{64}$/i.test(package_sha256)) {
    return disabled(
      `官方目录中的 ${target.os}/${target.arch}/${device} 插件包缺少下载地址或有效的 SHA-256 摘要。`,
    );
  }
  return {
    ...choice,
    payload: { catalog_id: catalogId, package_url, package_sha256 },
    error: null,
  };
}
