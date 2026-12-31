import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { pluginsApi, type CustomPluginCatalogEntryOut } from "@/api/plugins";
import {
  workbenchPluginsApi,
  type WorkbenchPluginInstallationOut,
  type WorkbenchPluginSource,
} from "@/api/workbenchPlugins";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/shadcn/ui/alert-dialog";
import { Select } from "@/components/shadcn/ui/select";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { useToastStore } from "@/components/ui/Toast";

import { WORKBENCH_INSTALLATIONS_QUERY_KEY, type PluginMarketActor } from "./pluginMarketTypes";

type Installation = WorkbenchPluginInstallationOut;
type Source = Extract<CustomPluginCatalogEntryOut, { extension_point: "workbench" }>;
type Operation =
  | { kind: "enable" | "disable" | "rollback" | "uninstall"; installation: Installation }
  | { kind: "bind"; installation: Installation; projectId: string; enabled: boolean };

interface WorkbenchPluginCatalogProps {
  actor: PluginMarketActor;
  installations: Installation[];
  sources: Source[];
  projectId: string | null;
  onInstall?: (source: WorkbenchPluginSource) => void;
  onUpgrade?: (installation: Installation) => void;
  onRemoveSource?: (source: Source) => void;
}

const fields: Record<string, string> = {
  label: "标注类别",
  type: "标注类型",
  frame_index: "帧号",
  track_id: "轨迹标识",
  is_locked: "锁定状态",
};
const actions: Record<string, string> = {
  seek_frame: "跳转视频帧",
  focus_annotation: "定位标注",
};
const operations = {
  enable: "启用插件",
  disable: "停用插件",
  rollback: "回滚",
  uninstall: "卸载",
};

function InstallationDetails({ item }: { item: Installation }) {
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer">来源与授权</summary>
      <p>来源：{item.install_source === "offline_bundle" ? "本地插件包" : item.install_source}</p>
      <p>安装 ID：{item.installation_id}</p>
      {item.permissions_json.panels?.map((panel) => {
        const readable = [
          ...panel.summary_fields.fields.map((field) => fields[field] ?? field),
          ...panel.summary_fields.attributes.map((name) => `属性 ${name}`),
        ];
        return (
          <p key={panel.panel_id}>
            {panel.panel_id} · 可读取：{readable.join("、") || "基础上下文"}； 可请求：
            {panel.allowed_actions.map((action) => actions[action] ?? action).join("、") || "无"}
          </p>
        );
      })}
    </details>
  );
}

export function WorkbenchPluginCatalog({
  actor,
  installations,
  sources,
  projectId,
  onInstall,
  onUpgrade,
  onRemoveSource,
}: WorkbenchPluginCatalogProps) {
  const selectId = useId();
  const client = useQueryClient();
  const push = useToastStore((store) => store.push);
  const [selection, setSelection] = useState(projectId);
  const [confirm, setConfirm] = useState<{
    kind: "rollback" | "uninstall";
    installation: Installation;
  } | null>(null);
  const projects = useQuery({
    queryKey: ["plugins", "manageable-projects", "workbench", actor.userId, actor.role],
    queryFn: () => pluginsApi.listManageableProjects(),
    enabled: installations.length > 0,
    retry: false,
  });
  const managedProjects = projects.data?.items ?? [];
  const project = projects.isSuccess ? managedProjects.find((p) => p.id === selection) : null;
  const change = useMutation({
    mutationFn: async (operation: Operation) => {
      const id = operation.installation.installation_id;
      if (operation.kind === "bind") {
        await workbenchPluginsApi.setProjectBinding(id, operation.projectId, operation.enabled);
      } else {
        await workbenchPluginsApi[operation.kind](id);
      }
    },
    onSuccess: (_, operation) => {
      const { kind, installation } = operation;
      const label =
        kind === "bind" ? (operation.enabled ? "项目启用" : "项目撤权") : operations[kind];
      push({
        kind: "success",
        msg: `${installation.display_name || installation.plugin_id}：${label}成功`,
      });
    },
    onSettled: () => client.invalidateQueries({ queryKey: WORKBENCH_INSTALLATIONS_QUERY_KEY }),
  });

  const showProjectSelect = installations.length > 0;
  return (
    <section aria-labelledby="plugins-workbench" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="plugins-workbench" className="text-sm font-semibold">
            工作台插件
          </h2>
          <p className="text-xs text-muted-foreground">
            {showProjectSelect
              ? "仅在已授权的项目中显示面板。停用插件会暂停所有项目的访问。"
              : "目录收录不代表已安装或授权。"}
          </p>
        </div>
        {showProjectSelect &&
          (projects.isError ? (
            <div className="flex items-center gap-2 text-xs text-status-danger" role="alert">
              无法读取可管理的项目
              <Button size="xs" onClick={() => void projects.refetch()}>
                重试
              </Button>
            </div>
          ) : projects.data && !managedProjects.length ? (
            <span className="text-xs text-muted-foreground">暂无可管理的项目</span>
          ) : (
            <div className="flex w-full flex-col gap-1 sm:w-56">
              <label htmlFor={selectId} className="text-xs font-medium">
                授权项目
              </label>
              <Select
                id={selectId}
                label="授权项目"
                className="w-full"
                items={managedProjects.map(({ id, name }) => ({ value: id, label: name }))}
                value={project?.id ?? null}
                disabled={projects.isPending || change.isPending}
                placeholder={projects.isPending ? "正在读取项目…" : "选择项目"}
                onValueChange={setSelection}
              />
            </div>
          ))}
      </div>
      {change.isError && (
        <p role="alert" className="text-xs text-status-danger">
          {change.error.message}
        </p>
      )}
      <ul className="divide-y divide-border text-sm [overflow-wrap:anywhere]">
        {installations.map((item) => {
          const id = item.installation_id;
          const active = item.status === "active";
          const bound =
            project &&
            item.project_bindings.some(
              (binding) =>
                binding.installation_id === id &&
                binding.project_id === project.id &&
                binding.enabled,
            );
          const statusAction = active ? "disable" : "enable";
          const name = item.display_name || item.plugin_id;
          return (
            <li key={id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-medium">{name}</h3>
                  <span className="text-xs text-muted-foreground">
                    v{item.version} · {id.slice(0, 8)}
                  </span>
                  <Badge variant={active ? "success" : "default"}>
                    {active ? "已启用" : "已停用"}
                  </Badge>
                  {project && (
                    <Badge variant="outline">{bound ? "项目已授权" : "项目未授权"}</Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {item.plugin_id} · {item.publisher}（
                  {item.publisher_verified ? "已核实" : "未经核实"}）
                </p>
                <InstallationDetails item={item} />
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="xs"
                  disabled={!project || (!bound && !active) || change.isPending}
                  data-agent-confirm={`${bound ? "撤销" : "授予"}「${name}」的项目权限`}
                  onClick={() =>
                    project &&
                    change.mutate({
                      kind: "bind",
                      installation: item,
                      projectId: project.id,
                      enabled: !bound,
                    })
                  }
                >
                  {bound ? "撤销项目授权" : "在项目中启用"}
                </Button>
                {onUpgrade && (
                  <>
                    <Button
                      size="xs"
                      disabled={change.isPending}
                      data-agent-confirm={`${operations[statusAction]}「${name}」`}
                      onClick={() => change.mutate({ kind: statusAction, installation: item })}
                    >
                      {operations[statusAction]}
                    </Button>
                    <Button size="xs" disabled={change.isPending} onClick={() => onUpgrade(item)}>
                      更新版本
                    </Button>
                    {item.rollback_available && (
                      <Button
                        size="xs"
                        disabled={change.isPending}
                        onClick={() => setConfirm({ kind: "rollback", installation: item })}
                      >
                        回滚
                      </Button>
                    )}
                    <Button
                      variant="danger"
                      size="xs"
                      disabled={change.isPending}
                      onClick={() => setConfirm({ kind: "uninstall", installation: item })}
                    >
                      卸载
                    </Button>
                  </>
                )}
              </div>
            </li>
          );
        })}
        {sources.map((entry) => {
          const url = entry.source_url;
          const digest = entry.projected_manifest?.manifest_sha256;
          return (
            <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div className="min-w-0">
                <h3 className="font-medium">
                  {entry.display_name} · v{entry.version}
                </h3>
                <p className="text-xs text-muted-foreground">
                  目录来源 · {entry.publisher} · {url}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {onInstall && url && entry.install_eligible && (
                  <Button
                    size="xs"
                    disabled={change.isPending}
                    onClick={() =>
                      onInstall({
                        url,
                        manifestSha256: typeof digest === "string" ? digest : null,
                      })
                    }
                  >
                    安装工作台插件
                  </Button>
                )}
                {onRemoveSource && (
                  <Button size="xs" variant="ghost" onClick={() => onRemoveSource(entry)}>
                    移出目录
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {confirm && (
        <AlertDialog
          open
          onOpenChange={(next) => {
            if (!next) setConfirm(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {operations[confirm.kind]}「
                {confirm.installation.display_name || confirm.installation.plugin_id}」？
              </AlertDialogTitle>
              <AlertDialogDescription>
                安装 {confirm.installation.installation_id.slice(0, 8)} · v
                {confirm.installation.version}。
                {confirm.kind === "uninstall"
                  ? "此安装及其项目授权将被移除，其他安装不受影响。"
                  : "平台将重新核验上一版本及其授权，所有已授权项目将使用恢复后的版本。"}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction
                variant={confirm.kind === "uninstall" ? "destructive" : "default"}
                data-agent-confirm={`${operations[confirm.kind]}此工作台插件`}
                onClick={() => change.mutate(confirm)}
              >
                确认{operations[confirm.kind]}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </section>
  );
}
