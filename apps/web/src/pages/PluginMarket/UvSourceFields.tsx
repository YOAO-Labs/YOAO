import { useId } from "react";

import type { PluginDeployerNodeOut } from "@/api/adminPluginDeployments";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Button } from "@/components/ui/Button";
import type { Resolution } from "./useInferenceDeployTarget";
import { emptyUvChoice, type UvChoice, type UvSourceSelection } from "./useUvSource";

interface UvSourceFieldsProps {
  choice: UvChoice;
  onChange: (choice: UvChoice) => void;
  source: UvSourceSelection;
  node: PluginDeployerNodeOut | null;
  official: boolean;
  remote: boolean;
  disabled: boolean;
  resolution: Resolution | null;
  resolve: () => Promise<void>;
}

export function UvSourceFields({
  choice,
  onChange,
  source,
  node,
  official,
  remote,
  disabled,
  resolution,
  resolve,
}: UvSourceFieldsProps) {
  const id = useId();
  const { ready, payload } = source;
  const resolved = resolution?.status === "resolved" ? resolution.artifact : null;
  const offline = choice.kind === "offline";
  const roots = node?.allowed_build_roots;
  const git = ready?.source.git_source ?? payload?.git_source;
  const local = ready?.source.local_source;
  const digest = ready?.result.source_tree_sha256 ?? resolved?.source_tree_sha256;
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-xs text-foreground">
      <span className="font-medium">源码来源</span>
      <Select<UvChoice["kind"]>
        label="源码来源"
        className="w-full"
        value={choice.kind}
        disabled={disabled}
        aria-describedby={`${id}-hint`}
        items={[
          ...(official ? [{ value: "official" as const, label: "官方源码快照" }] : []),
          { value: "git", label: "自定义 Git 仓库" },
          { value: "directory", label: "目标机受控目录" },
          { value: "offline", label: "目标机离线包（tar.gz）" },
        ]}
        onValueChange={(next) => onChange(emptyUvChoice(next))}
      />
      <span id={`${id}-hint`} className="text-muted-foreground">
        {choice.kind === "official"
          ? "从官方目录解析固定提交的源码快照。目标机按 uv.lock 创建独立环境。"
          : offline
            ? "将 tar.gz 离线包放到目标机受控目录。节点校验源码和锁定依赖后离线安装，不联网补齐缺项。"
            : "插件目录须包含 manifest.json、pyproject.toml 和 uv.lock。构建时会执行源码，uv 仅隔离依赖。"}
      </span>
      {choice.kind === "official" ? (
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          {(remote || source.error) && (
            <Button
              type="button"
              size="sm"
              disabled={disabled || resolution?.status === "pending"}
              onClick={() => void resolve()}
            >
              {remote ? "重新预检远端并解析源码快照" : "重新解析源码快照"}
            </Button>
          )}
          {resolution?.status === "pending" && (
            <span role="status">{remote ? "正在预检远端主机…" : "正在解析官方源码快照…"}</span>
          )}
          {payload && (
            <span role="status" className="text-status-positive">
              已匹配官方源码快照
            </span>
          )}
          {!remote && !resolution && (!node?.host_os || !node.host_arch) && (
            <span>尚未收到目标机系统和架构，请刷新部署节点信息。</span>
          )}
        </div>
      ) : (
        <>
          {choice.kind === "git" ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="flex flex-col gap-1 sm:col-span-2">
                Git 仓库地址
                <Input
                  className="font-mono"
                  type={/[@?#]/.test(choice.repo) ? "password" : "text"}
                  value={choice.repo}
                  placeholder="https://github.com/owner/repo.git"
                  aria-describedby={`${id}-repo`}
                  autoComplete="off"
                  data-agent-secret
                  onChange={(e) => onChange({ ...choice, repo: e.target.value })}
                  required
                />
              </label>
              <span id={`${id}-repo`} className="text-muted-foreground sm:col-span-2">
                只填写公开地址，不要填写账号、密码或令牌。允许的主机：
                {(node?.allowed_git_hosts ?? ["github.com"]).join("、") || "无"}。
              </span>
              <label className="flex flex-col gap-1">
                跟踪引用（分支或标签）
                <Input
                  className="font-mono"
                  value={choice.ref}
                  onChange={(e) => onChange({ ...choice, ref: e.target.value })}
                  required
                />
              </label>
              <label className="flex flex-col gap-1">
                插件子目录
                <Input
                  className="font-mono"
                  value={choice.subdir}
                  placeholder="plugins/inference/rapidocr"
                  onChange={(e) => onChange({ ...choice, subdir: e.target.value })}
                  required
                />
              </label>
              <label className="flex flex-col gap-1 sm:col-span-2">
                固定提交号（可选，留空时解析当前引用）
                <Input
                  className="font-mono"
                  value={choice.commit_sha}
                  onChange={(e) => onChange({ ...choice, commit_sha: e.target.value })}
                />
              </label>
            </div>
          ) : (
            <>
              <label htmlFor={`${id}-path`} className="font-medium">
                {offline ? "离线包路径（目标机 tar.gz 文件）" : "受控源码目录（目标机路径）"}
              </label>
              <Input
                id={`${id}-path`}
                value={choice.path}
                onChange={(e) => onChange({ ...choice, path: e.target.value })}
                aria-describedby={roots?.length ? `${id}-roots` : undefined}
                aria-invalid={Boolean(source.error)}
                className="font-mono"
                required
              />
              {roots?.length ? (
                <span id={`${id}-roots`} className="break-all text-muted-foreground">
                  受控源码根目录：{roots.join("、")}
                </span>
              ) : null}
            </>
          )}
          <Button
            type="button"
            size="sm"
            className="self-start"
            disabled={disabled || !source.canInspect || source.inspecting}
            onClick={() => void source.inspect()}
          >
            {source.inspecting ? "正在检查源码…" : ready ? "重新检查源码快照" : "检查源码快照"}
          </Button>
        </>
      )}
      {(ready || payload) && (
        <div
          role="status"
          className="flex flex-col gap-1 break-all font-mono text-muted-foreground"
        >
          {ready && (
            <span>
              {ready.result.plugin_id} v{ready.result.version}
            </span>
          )}
          {git && (
            <span>
              {git.repo} · {git.ref} · {git.subdir}
            </span>
          )}
          {git && <span>Git 提交：{git.commit_sha}</span>}
          {local && <span>节点路径：{local.path}</span>}
          {local?.offline_bundle_sha256 && (
            <span>离线包 SHA-256：{local.offline_bundle_sha256}</span>
          )}
          {digest && <span>源码 SHA-256：{digest}</span>}
        </div>
      )}
      {ready && (
        <label className="inline-flex cursor-pointer items-center gap-2">
          <Checkbox
            checked={ready.approved}
            disabled={disabled}
            onCheckedChange={(checked) => source.approve(checked === true)}
            data-agent-confirm="授权目标机构建并运行此源码快照"
          />
          我已核对来源和摘要，授权目标机构建并运行此源码快照
        </label>
      )}
    </div>
  );
}
