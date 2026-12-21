import { useId, useState } from "react";

import type { AuthorizeDataChannelIn } from "@/api/adminInferenceDataChannels";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Textarea } from "@/components/shadcn/ui/textarea";
import { Button } from "@/components/ui/Button";

const TTL_ITEMS = [
  { value: "1800", label: "30 分钟" },
  { value: "3600", label: "1 小时" },
  { value: "14400", label: "4 小时" },
];

interface DataChannelFormProps {
  defaultPort: number;
  disabled: boolean;
  onAuthorize: (payload: AuthorizeDataChannelIn) => void;
}

export function DataChannelForm({ defaultPort, disabled, onAuthorize }: DataChannelFormProps) {
  const id = useId();
  const [port, setPort] = useState(String(defaultPort));
  const [ttl, setTtl] = useState("3600");
  const [method, setMethod] = useState<AuthorizeDataChannelIn["auth_method"]>("password");
  const [secret, setSecret] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const portNumber = Number(port);
  const validPort = /^\d+$/.test(port) && portNumber >= 1024 && portNumber <= 65535;
  const ready = !disabled && validPort && (method === "password" ? !!secret : !!secret.trim());

  const clearSecrets = () => {
    setSecret("");
    setPassphrase("");
  };

  const authorize = () => {
    if (!ready) return;
    const options = { remote_bind_port: portNumber, ttl_seconds: Number(ttl) };
    clearSecrets();
    onAuthorize(
      method === "password"
        ? { ...options, auth_method: method, ssh_password: secret }
        : {
            ...options,
            auth_method: method,
            ssh_private_key: secret,
            ...(passphrase && { ssh_passphrase: passphrase }),
          },
    );
  };

  return (
    <fieldset
      disabled={disabled}
      className="grid min-w-0 grid-cols-1 gap-2.5 sm:grid-cols-2"
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          if (!event.nativeEvent.isComposing) authorize();
        }
      }}
    >
      <legend className="mb-2 text-sm font-medium text-foreground">受限 SSH 数据通道</legend>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-port`} className="text-xs font-medium text-foreground">
          受限转发端口
        </label>
        <Input
          id={`${id}-port`}
          inputMode="numeric"
          aria-invalid={!validPort}
          aria-describedby={`${id}-port-hint`}
          value={port}
          onChange={(event) => setPort(event.target.value)}
          className="font-mono"
        />
        <p id={`${id}-port-hint`} className="m-0 text-xs text-muted-foreground">
          选择远端未占用的端口（1024 至 65535）。
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-ttl`} className="text-xs font-medium text-foreground">
          数据通道授权期限
        </label>
        <Select
          id={`${id}-ttl`}
          label="数据通道授权期限"
          aria-describedby={`${id}-ttl-hint`}
          className="w-full"
          disabled={disabled}
          items={TTL_ITEMS}
          value={ttl}
          onValueChange={setTtl}
        />
        <p id={`${id}-ttl-hint`} className="m-0 text-xs text-muted-foreground">
          授权到期后自动失效，也可提前断开。
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-method`} className="text-xs font-medium text-foreground">
          通道 SSH 认证方式
        </label>
        <Select<AuthorizeDataChannelIn["auth_method"]>
          id={`${id}-method`}
          label="通道 SSH 认证方式"
          aria-describedby={`${id}-auth-hint`}
          className="w-full"
          disabled={disabled}
          items={[
            { value: "password", label: "密码" },
            { value: "private_key", label: "私钥" },
          ]}
          value={method}
          onValueChange={(next) => {
            clearSecrets();
            setMethod(next);
          }}
        />
        <p id={`${id}-auth-hint`} className="m-0 text-xs text-muted-foreground">
          仅连接已登记的 SSH 目标。凭据只用一次，重连需重新输入。
        </p>
      </div>
      {method === "password" ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-password`} className="text-xs font-medium text-foreground">
            通道 SSH 密码
          </label>
          <Input
            id={`${id}-password`}
            type="password"
            autoComplete="off"
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
          />
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-key`} className="text-xs font-medium text-foreground">
            通道 SSH 私钥
          </label>
          <Textarea
            id={`${id}-key`}
            data-agent-secret=""
            autoComplete="off"
            spellCheck={false}
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            className="max-h-32 font-mono text-xs"
          />
          <label htmlFor={`${id}-passphrase`} className="text-xs font-medium text-foreground">
            通道私钥口令（选填）
          </label>
          <Input
            id={`${id}-passphrase`}
            type="password"
            autoComplete="off"
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
          />
        </div>
      )}
      <Button
        type="button"
        size="sm"
        className="justify-self-start"
        disabled={!ready}
        onClick={authorize}
      >
        授权受限数据通道
      </Button>
    </fieldset>
  );
}
