import { useRef, useState } from "react";

import {
  adminPluginDeploymentsApi,
  type ManagedPanelBundle,
  type ManagedPanelPreflight,
} from "@/api/adminPluginDeployments";
import { Input } from "@/components/shadcn/ui/input";

export type PanelAttachment =
  | { state: "pending" }
  | { state: "error"; message: string }
  | { state: "ready"; bundle: ManagedPanelBundle; prompt: ManagedPanelPreflight["confirmation"] };

export function panelForTarget(
  attachment: PanelAttachment | null,
  mode: string,
  pluginId?: string | null,
  aliases?: readonly string[],
): PanelAttachment | null {
  if (attachment?.state !== "ready") return attachment;
  const { artifact, technical_details } = attachment.prompt;
  if (artifact.execution_mode !== mode) {
    return { state: "error", message: "面板包与当前部署方式不符，请选择匹配的面板包。" };
  }
  const id = technical_details.plugin_id;
  if (pluginId && id !== pluginId && !aliases?.includes(id)) {
    return { state: "error", message: `面板包属于 ${id}，请选择 ${pluginId} 的面板包。` };
  }
  return attachment;
}

async function encodeBundle(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export function ManagedPanelAttachment({
  value,
  onChange,
  disabled,
}: {
  value: PanelAttachment | null;
  onChange: (value: PanelAttachment | null) => void;
  disabled: boolean;
}) {
  const current = useRef<HTMLInputElement>(null);
  const [selection, setSelection] = useState(0);
  async function select(file?: File) {
    if (!file) {
      onChange(null);
      return;
    }
    onChange({ state: "pending" });
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error("签名面板包不能超过 2 MiB。");
      const { confirmation, preflight_digest } =
        await adminPluginDeploymentsApi.preflightPanel(file);
      const bundle_b64 = await encodeBundle(file);
      if (current.current?.files?.[0] !== file) return;
      onChange({ state: "ready", bundle: { bundle_b64, preflight_digest }, prompt: confirmation });
    } catch (error) {
      if (current.current?.files?.[0] === file) {
        onChange({
          state: "error",
          message: error instanceof Error ? error.message : "面板包预检失败。",
        });
      }
    }
  }
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs">
      <label className="flex flex-col gap-1">
        工作台签名面板包（仅自定义交互面板需要）
        <Input
          key={selection}
          ref={current}
          type="file"
          accept=".zip,.tar.gz,.tgz"
          disabled={disabled}
          onChange={(event) => void select(event.target.files?.[0])}
        />
      </label>
      {value && (
        <button
          type="button"
          className="self-start text-muted-foreground underline"
          disabled={disabled}
          onClick={() => {
            setSelection((v) => v + 1);
            onChange(null);
          }}
        >
          移除面板包
        </button>
      )}
      {value?.state === "pending" && <span role="status">正在核验面板签名与权限…</span>}
      {value?.state === "error" && (
        <span role="alert" className="text-status-danger">
          {value.message}
        </span>
      )}
      {value?.state === "ready" && (
        <div role="status" className="flex flex-col gap-1 [overflow-wrap:anywhere]">
          <strong className="font-medium">
            {value.prompt.headline} · {value.prompt.technical_details.version}
          </strong>
          <span>{value.prompt.summary}</span>
          <span className="text-muted-foreground">
            来源：{value.prompt.publisher} · {value.prompt.targets.join(" / ")}
            。提交即同意本次部署使用以上权限。
          </span>
          <details>
            <summary className="cursor-pointer text-muted-foreground">签名与制品详情</summary>
            <p>密钥指纹：{value.prompt.technical_details.key_fingerprint}</p>
            <p>后端制品：{Object.values(value.prompt.artifact).join(" / ")}</p>
            {value.prompt.technical_details.scripts.map((script) => (
              <p key={script.panel_id}>
                {script.panel_id}：{script.sha256}
              </p>
            ))}
          </details>
        </div>
      )}
    </div>
  );
}
