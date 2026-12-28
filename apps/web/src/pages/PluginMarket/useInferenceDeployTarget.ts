import { useCallback, useEffect, useMemo, useState } from "react";

import {
  adminPluginDeploymentsApi,
  type PluginDeployerNodeOut,
  type ResolvePluginTargetIn,
  type ResolvePluginTargetOut,
  type UvDevice,
} from "@/api/adminPluginDeployments";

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

export type Resolution =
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
  device: UvDevice;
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
  device,
  image,
  remoteNodeId,
  sshTargetPort,
}: TargetInputs) {
  const { deployment, runner_id, host_os, host_arch, python_version } = node ?? {};
  const target = useMemo(() => {
    if (!deployment || !catalogId) return null;
    if (location === "ssh" ? !remoteNodeId : !host_os || !host_arch) return null;
    const request: ResolvePluginTargetIn = {
      deployment,
      plugin_id: catalogId,
      execution_mode: mode,
      device,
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
      identity: { runner_id, deviceId, device, remoteNodeId, sshTargetPort },
    };
  }, [
    deployment,
    runner_id,
    catalogId,
    mode,
    location,
    deviceId,
    device,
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
        message: err instanceof Error ? err.message : "无法解析目标机的插件配置，请重试。",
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
