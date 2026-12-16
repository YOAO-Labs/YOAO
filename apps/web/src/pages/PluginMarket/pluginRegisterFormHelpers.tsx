import type { ReactNode } from "react";

import { Icon } from "@/components/ui/Icon";

import type { ExternalPluginSourceTier } from "./pluginMarketTypes";

export const REGISTER_LABEL_CLASS = "mb-1.5 block text-xs font-medium text-foreground";
export const REGISTER_HINT_CLASS = "mt-1 text-xs text-muted-foreground";
export const REGISTER_FIELD_ERROR_CLASS = "mt-1 text-xs text-status-danger";
export const REGISTER_SELECT_CLASS =
  "h-(--sc-ctrl-h-md) w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-md-icon) py-0 text-sm leading-none text-foreground aria-invalid:border-destructive";
export const REGISTER_TEXTAREA_CLASS =
  "w-full resize-y rounded-md border border-input bg-card px-(--sc-ctrl-px-md-icon) py-2 text-sm text-foreground placeholder:text-muted-foreground aria-invalid:border-destructive";

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const OCI_DIGEST_RE = /^[^@\s]+@sha256:[0-9a-f]{64}$/;

export function validateEndpointBaseUrl(value: string): string | null {
  if (!value) {
    return "请填写以 http:// 或 https:// 开头的插件服务基础地址。";
  }
  try {
    const parsed = new URL(value);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.search ||
      parsed.hash ||
      parsed.username
    ) {
      return "服务地址须为不含凭据、查询参数与锚点的 HTTP(S) 基础地址（如 http://127.0.0.1:8090）。";
    }
    return null;
  } catch {
    return "服务地址格式无效，请输入完整的 http:// 或 https:// 地址。";
  }
}

export function validatePublicHomepageUrl(value: string): string | null {
  if (/\s/.test(value)) {
    return "主页地址不能包含空白字符。";
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "主页地址不是有效的 HTTPS URL。";
  }
  const host = parsed.hostname.toLowerCase();
  const isIpLiteral = /^\d+(?:\.\d+){3}$/.test(host) || host.includes(":");
  if (
    parsed.protocol !== "https:" ||
    !host ||
    parsed.username ||
    parsed.password ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    isIpLiteral ||
    !host.includes(".")
  ) {
    return "主页地址必须是公开可访问的 https:// 域名链接。";
  }
  return null;
}

export function scrubSecret(message: string, secret: string): string {
  if (!secret) return message;
  return message.split(secret).join("[已脱敏]");
}

export async function readUploadedTextFile(file: File): Promise<string> {
  return file.text();
}

export function RegisterPrefillSourceBanner({ sourceUrl }: { sourceUrl?: string }): ReactNode {
  if (!sourceUrl) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-secondary/40 px-3 py-2 text-xs text-muted-foreground">
      <Icon name="link" size={13} className="shrink-0 text-foreground" />
      <span>已从目录清单元数据自动带入：</span>
      <span className="break-all font-mono text-foreground">{sourceUrl}</span>
    </div>
  );
}

export function RegisterSubmitErrorAlert({ message }: { message: string | null }): ReactNode {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-md border border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
    >
      <Icon name="warning" size={14} className="mt-0.5 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{message}</span>
    </div>
  );
}

export function SourceTierField({
  id,
  value,
  onChange,
}: {
  id: string;
  value: ExternalPluginSourceTier;
  onChange: (next: ExternalPluginSourceTier) => void;
}): ReactNode {
  return (
    <div>
      <label htmlFor={id} className={REGISTER_LABEL_CLASS}>
        来源治理层级
      </label>
      <select
        id={id}
        value={value}
        aria-describedby={`${id}-hint`}
        onChange={(e) => onChange(e.target.value as ExternalPluginSourceTier)}
        className={REGISTER_SELECT_CLASS}
      >
        <option value="third_party">第三方 / 团队自建</option>
        <option value="official">官方认证制品</option>
      </select>
      <p id={`${id}-hint`} className={REGISTER_HINT_CLASS}>
        仅由超管权威指定，绝不采信端点自报值，且不豁免鉴权与隔离门禁。
      </p>
    </div>
  );
}
