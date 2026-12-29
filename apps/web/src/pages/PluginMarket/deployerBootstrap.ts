import type { MergedDeployerNode } from "./deployerDomain";

export function defaultApiOriginHint(): string {
  if (typeof window === "undefined") return "http://127.0.0.1:8000";
  const { protocol, hostname, port } = window.location;
  if (!hostname) return "http://127.0.0.1:8000";
  if (port === "3000" || port === "5173") {
    return `${protocol}//${hostname}:8000`;
  }
  return `${protocol}//${hostname}${port ? `:${port}` : ""}`;
}

export interface DeployerBootstrapCommandParams {
  deploymentName: string;
  endpointHost?: string | null;
  apiUrl?: string;
  ports?: string;
  imageHosts?: string;
  dockerNetwork?: string;
  mode: "script" | "runner";
}

function shellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export const invalidBootstrapMessage = "接入参数含控制字符或以连字符开头，请核对参数后再复制。";

export function buildDeployerBootstrapCommand(
  params: DeployerBootstrapCommandParams,
): string | null {
  const name = params.deploymentName.trim();
  const api = params.apiUrl?.trim() || defaultApiOriginHint();
  const endpoint = params.endpointHost?.trim() || "127.0.0.1";
  const network = params.dockerNetwork?.trim() || "yoao-plugins";
  const hosts = params.imageHosts?.trim() || "ghcr.io";
  const ports = params.ports?.trim() || "8005,18100-18120";
  if (
    [name, api, endpoint, network, hosts, ports].some(
      (arg) => arg.startsWith("-") || /\p{Cc}/u.test(arg),
    )
  ) {
    return null;
  }
  const script = params.mode === "script";
  const command = script
    ? "bash scripts/ops/bootstrap-remote-deployer.sh"
    : "python3 scripts/ops/plugin-deployer-runner.py --transport http";
  return (
    command +
    ` --deployment-name ${shellArg(name)}` +
    ` --api-url ${shellArg(api)}` +
    ` --endpoint-host ${shellArg(endpoint)}` +
    " --token-file ~/.yoao/deployer.token" +
    ` --docker-network ${shellArg(network)}` +
    ` --allowed-image-hosts ${shellArg(hosts)}` +
    ` --allowed-ports ${shellArg(ports)}` +
    (script ? "" : ` --gpu-node-name ${shellArg(name)}`)
  );
}

export function buildNodeBootstrapCommand(
  node: MergedDeployerNode,
  mode: DeployerBootstrapCommandParams["mode"],
): string | null {
  return buildDeployerBootstrapCommand({
    deploymentName: node.deployment,
    endpointHost: node.endpointHost,
    dockerNetwork: node.heartbeat?.docker_network,
    imageHosts: node.heartbeat?.allowed_image_hosts.join(","),
    ports: node.heartbeat?.allowed_ports.join(","),
    mode,
  });
}

export function buildTokenFileInstallHint(): string {
  return "mkdir -p ~/.yoao && chmod 700 ~/.yoao && umask 077 && cat > ~/.yoao/deployer.token <<'EOF'\n<粘贴一次性凭据>\nEOF";
}

export function formatRelativeTimestamp(raw: string | null | undefined): string {
  if (!raw) return "从未上报";
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return raw;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} 天前`;
}

export function formatExactTimestamp(raw: string | null | undefined): string {
  if (!raw) return "—";
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return raw;
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(ts);
}
