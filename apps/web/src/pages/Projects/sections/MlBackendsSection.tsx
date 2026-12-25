import { useEffect, useId, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useQueries } from "@tanstack/react-query";
import { ChevronDown, Plus, RefreshCw, Sparkles, Video } from "lucide-react";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@ui-sdk/react/slider";
import {
  mlBackendsApi,
  mlBackendSetupQueryKey,
  type MLBackendCapability,
  type ProjectMLBackendItem,
} from "@/api/ml-backends";
import type { ProjectResponse } from "@/api/projects";
import { PageSection } from "@/components/layout/PageSection";
import { Button } from "@/components/shadcn/ui/button";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { Switch } from "@/components/ui/Switch";
import { useToastStore } from "@/components/ui/Toast";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import {
  useAvailableMLBackends,
  useMLBackendHealth,
  useSetMLBackendEnablement,
} from "@/hooks/useMLBackends";
import { usePermissions } from "@/hooks/usePermissions";
import { useUpdateProject } from "@/hooks/useProjects";
import { useAuthStore } from "@/stores/authStore";
import { cn } from "@/lib/utils";
import type { MLBackendResponse } from "@/types";
import {
  FORM_HINT_CLASS,
  FORM_LABEL_CLASS,
  PanelQueryState,
  SELECT_CONTROL_CLASS,
} from "./settingsPrimitives";

const STATE_VARIANT: Record<string, "success" | "warning" | "outline" | "danger"> = {
  connected: "success",
  disconnected: "outline",
  error: "danger",
};

const STATE_LABEL: Record<string, string> = {
  connected: "在线",
  disconnected: "未连接",
  error: "异常",
};

function ManageBackendsPanel({
  open,
  onClose,
  items,
  canManage,
  isPersonal,
  pending,
  marketHref,
  onToggle,
}: {
  open: boolean;
  onClose: () => void;
  items: ProjectMLBackendItem[];
  canManage: boolean;
  isPersonal: boolean;
  pending: boolean;
  marketHref: string;
  onToggle: (item: ProjectMLBackendItem, next: boolean) => void;
}) {
  return (
    <Modal
      open={open}
      onClose={pending ? () => {} : onClose}
      title="管理项目模型服务"
      width={680}
      footer={
        <div className="flex items-center justify-between gap-2">
          {canManage ? (
            <Link
              to={marketHref}
              className="text-xs font-medium text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
            >
              前往插件市场安装或连接服务
            </Link>
          ) : (
            <span />
          )}
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={onClose}>
            完成
          </Button>
        </div>
      }
    >
      <p className="mb-3 text-xs text-muted-foreground">
        {isPersonal
          ? "个人版默认启用与本项目兼容的推理服务；取消勾选可仅对本项目禁用，刷新后保持生效。"
          : "勾选本项目要启用的模型服务；新推理服务可直接在「插件市场」安装或连接。"}
      </p>
      {items.length === 0 ? (
        <PanelQueryState
          state="empty"
          emptyTitle="暂无可用的全局模型服务"
          emptyDescription="请前往「插件市场」安装或连接推理服务，完成后可直接回到本项目启用。"
          emptyAction={
            canManage ? (
              <Link
                to={marketHref}
                className="inline-flex h-(--sc-ctrl-h-sm) items-center justify-center gap-(--sc-ctrl-gap-sm) rounded-md bg-primary px-(--sc-ctrl-px-sm) text-sm leading-none font-medium text-primary-foreground no-underline hover:opacity-90"
              >
                前往插件市场
              </Link>
            ) : undefined
          }
        />
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-md border border-border bg-card">
          {items.map((item) => {
            const b = item.backend;
            return (
              <li
                key={b.id}
                className="flex items-start gap-3 px-(--sc-pad-box-x) py-(--sc-pad-box-y) transition-colors hover:bg-muted/40"
              >
                <input
                  id={`manage-backend-${b.id}`}
                  type="checkbox"
                  aria-label={`启用 ${b.name}`}
                  checked={item.enabled}
                  disabled={!canManage || pending}
                  onChange={(e) => onToggle(item, e.target.checked)}
                  className="mt-1 size-4 accent-primary"
                />
                <label htmlFor={`manage-backend-${b.id}`} className="min-w-0 flex-1 cursor-pointer">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-foreground wrap-anywhere">
                      {b.name}
                    </span>
                    <Badge variant={b.is_interactive ? "ai" : "outline"}>
                      {b.is_interactive ? "交互式" : "批量"}
                    </Badge>
                    <Badge variant={STATE_VARIANT[b.state] ?? "outline"} dot>
                      {STATE_LABEL[b.state] ?? b.state}
                    </Badge>
                  </div>
                  <div className="mt-0.5 font-mono text-xs text-muted-foreground wrap-anywhere">
                    {b.url}
                  </div>
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </Modal>
  );
}

export function MlBackendsSection({ project }: { project: ProjectResponse }) {
  const idPrefix = useId();
  const location = useLocation();
  const pushToast = useToastStore((s) => s.push);
  const { role } = usePermissions();
  const edition = useAuthStore((s) => s.user?.edition ?? "team");
  const isPersonal = edition === "personal";
  const canManage = role === "super_admin" || role === "project_admin";
  const marketHref = `/plugins?${new URLSearchParams({
    cat: "inference",
    project_id: project.id,
    return_to: `${location.pathname}${location.search}`,
  }).toString()}`;

  const [manageOpen, setManageOpen] = useState(false);

  const { data, isLoading, isError, error, refetch } = useAvailableMLBackends(project.id);
  const items = data?.items ?? [];
  const enabledItems = items.filter((it) => it.enabled);
  const enabledBackends = enabledItems.map((it) => it.backend);

  const setEnablement = useSetMLBackendEnablement(project.id);
  const health = useMLBackendHealth(project.id);
  const updateProject = useUpdateProject(project.id);
  const [mlBackendId, setMlBackendId] = useState<string | null>(project.ml_backend_id ?? null);
  const [iouThreshold, setIouThreshold] = useState(project.iou_dedup_threshold ?? 0.7);

  useEffect(() => {
    setMlBackendId(project.ml_backend_id ?? null);
    setIouThreshold(project.iou_dedup_threshold ?? 0.7);
  }, [project.id, project.ml_backend_id, project.iou_dedup_threshold]);

  const commitBackend = (id: string | null, name?: string) => {
    setMlBackendId(id);
    updateProject.mutate(
      { ai_enabled: id != null, ml_backend_id: id },
      {
        onSuccess: () =>
          pushToast({
            msg: id
              ? `已设为项目主模型服务「${name ?? ""}」`
              : "已清除项目主模型服务（AI 预标注停用）",
            kind: "success",
          }),
        onError: (e) => {
          setMlBackendId(project.ml_backend_id ?? null);
          pushToast({ msg: "设置失败", sub: (e as Error).message, kind: "error" });
        },
      },
    );
  };

  const commitAiInteractive = (next: boolean) => {
    updateProject.mutate(
      { ai_interactive_enabled: next },
      {
        onSuccess: () =>
          pushToast({
            msg: next ? "已启用交互式 AI 工具" : "已停用交互式 AI 工具",
            kind: "success",
          }),
        onError: (e) => pushToast({ msg: "保存失败", sub: (e as Error).message, kind: "error" }),
      },
    );
  };

  const commitIou = (value: number) => {
    if (Math.abs(value - (project.iou_dedup_threshold ?? 0.7)) < 0.001) return;
    updateProject.mutate(
      { iou_dedup_threshold: value },
      {
        onSuccess: () => pushToast({ msg: `去重阈值已保存 ${value.toFixed(2)}`, kind: "success" }),
        onError: (e) => {
          setIouThreshold(project.iou_dedup_threshold ?? 0.7);
          pushToast({ msg: "保存失败", sub: (e as Error).message, kind: "error" });
        },
      },
    );
  };

  const onBind = (b: MLBackendResponse) => commitBackend(b.id, b.name);

  const onToggleEnabled = (item: ProjectMLBackendItem, next: boolean) => {
    setEnablement.mutate(
      { registryId: item.backend.id, payload: { enabled: next } },
      {
        onSuccess: () =>
          pushToast({
            msg: next ? `已启用「${item.backend.name}」` : `已停用「${item.backend.name}」`,
            kind: "success",
          }),
        onError: (e) => pushToast({ msg: "操作失败", sub: (e as Error).message, kind: "error" }),
      },
    );
  };

  const capabilities = useQueries({
    queries: enabledBackends.map((b) => ({
      queryKey: mlBackendSetupQueryKey(project.id, b.id),
      queryFn: () => mlBackendsApi.setup(project.id, b.id),
      staleTime: 60_000,
      retry: false,
    })),
  });
  const capById = new Map(enabledBackends.map((b, i) => [b.id, capabilities[i]]));

  const onHealth = (b: MLBackendResponse) => {
    health.mutate(b.id, {
      onSuccess: (res) =>
        pushToast({
          msg: `${b.name}：${STATE_LABEL[res.status] ?? res.status}`,
          kind: res.status === "connected" ? "success" : "warning",
        }),
      onError: (e) => pushToast({ msg: "健康检查失败", sub: (e as Error).message, kind: "error" }),
    });
  };

  return (
    <div className={cn(listStyles.pane, "gap-6")}>
      <PageSection
        title="AI 预标注设置"
        badge={
          <Badge variant="ai">
            <Sparkles aria-hidden="true" className="size-3" />
            即时生效
          </Badge>
        }
        className="shrink-0"
      >
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div className="min-w-0">
            <label htmlFor={`${idPrefix}-primary`} className={FORM_LABEL_CLASS}>
              项目主模型服务
            </label>
            <div className="relative">
              <select
                id={`${idPrefix}-primary`}
                aria-describedby={`${idPrefix}-primary-hint`}
                value={mlBackendId ?? ""}
                disabled={!canManage || updateProject.isPending}
                onChange={(e) => {
                  const id = e.target.value || null;
                  commitBackend(id, enabledBackends.find((b) => b.id === id)?.name);
                }}
                className={cn(SELECT_CONTROL_CLASS, "cursor-pointer appearance-none pe-8")}
              >
                <option value="">不设置</option>
                {enabledBackends.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                    {b.state === "connected" ? " · 在线" : ` · ${STATE_LABEL[b.state] ?? b.state}`}
                    {b.is_interactive ? " · 交互式" : ""}
                  </option>
                ))}
              </select>
              <ChevronDown
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              />
            </div>
            <p id={`${idPrefix}-primary-hint`} className={FORM_HINT_CLASS}>
              设置主服务即启用 AI 预标注，用于工作台默认选择与回退。
              {enabledBackends.length === 0 && (
                <span className="ms-1 text-status-caution">请先点击「管理模型服务」勾选启用。</span>
              )}
            </p>
          </div>

          <div className="min-w-0">
            <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-muted-foreground">AI 框去重阈值</span>
              <span className="font-mono text-foreground tabular-nums">
                {iouThreshold.toFixed(2)}
              </span>
            </div>
            <div className="flex h-(--sc-ctrl-h-md) items-center">
              <Slider
                min={0.3}
                max={0.95}
                step={0.05}
                value={iouThreshold}
                disabled={!canManage}
                onValueChange={(next) => setIouThreshold(next)}
                onValueCommit={(next) => commitIou(next)}
                className="w-full"
              >
                <SliderControl className="flex h-6 w-full cursor-pointer items-center touch-none data-disabled:cursor-not-allowed data-disabled:opacity-50">
                  <SliderTrack className="relative h-1.5 w-full rounded-full bg-border">
                    <SliderIndicator className="h-full rounded-full bg-primary" />
                    <SliderThumb
                      aria-label="AI 框去重阈值"
                      className="size-4 rounded-full border-2 border-primary bg-card shadow-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring"
                    />
                  </SliderTrack>
                </SliderControl>
              </Slider>
            </div>
            <p className={FORM_HINT_CLASS}>同类 AI 框与人工框 IoU 高于此值时在画布淡化显示。</p>
          </div>

          <div className="min-w-0">
            <span className={FORM_LABEL_CLASS}>交互式 AI 工具</span>
            <div className="flex h-(--sc-ctrl-h-md) items-center">
              <Switch
                checked={project.ai_interactive_enabled ?? true}
                onChange={commitAiInteractive}
                disabled={!canManage || updateProject.isPending}
                label="在工作台启用交互式 AI 工具"
                data-testid="ai-interactive-toggle"
              />
            </div>
            <p className={FORM_HINT_CLASS}>
              包含 SAM 点/框/示例框与 Magic Box；需后端支持且对应几何工具已在「类别与属性」启用。
            </p>
          </div>
        </div>
      </PageSection>

      <PageSection
        title="已启用模型服务"
        hints={[
          {
            kind: "help",
            label: "查看推理参数调整位置",
            content: "推理参数可在工作台或 AI 预标注配置中按需调整。",
          },
        ]}
        badge={
          <Badge variant="outline" data-testid="ml-backend-quota" className="tabular-nums">
            {enabledBackends.length} / {items.length}
          </Badge>
        }
        actions={
          canManage ? (
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to={marketHref}
                className="inline-flex h-(--sc-ctrl-h-sm) items-center justify-center gap-(--sc-ctrl-gap-sm) rounded-md border border-border bg-card px-(--sc-ctrl-px-sm) text-sm leading-none font-medium text-foreground no-underline hover:bg-accent"
              >
                前往插件市场
              </Link>
              <Button
                type="button"
                size="sm"
                onClick={() => setManageOpen(true)}
                disabled={isLoading || isError}
              >
                <Plus aria-hidden="true" />
                管理模型服务
              </Button>
            </div>
          ) : undefined
        }
        className="flex min-h-0 flex-1 flex-col border-t border-border pt-6"
      >
        {isLoading && <PanelQueryState state="loading" loadingText="正在加载模型服务…" />}

        {!isLoading && isError && (
          <PanelQueryState
            state="error"
            errorTitle="模型服务加载失败"
            errorDetail={(error as Error)?.message ?? "无法获取项目模型服务列表，请重试。"}
            onRetry={() => void refetch()}
          />
        )}

        {!isLoading && !isError && enabledItems.length === 0 && (
          <PanelQueryState
            state="empty"
            emptyTitle="本项目暂未启用模型服务"
            emptyDescription={
              items.length > 0
                ? isPersonal
                  ? "当前无兼容或已启用的模型服务；可点击「管理模型服务」调整本项目禁用状态，或前往插件市场安装新推理服务。"
                  : "点击「管理模型服务」勾选启用，或前往插件市场安装新推理服务。"
                : "请前往「插件市场」安装或连接推理服务，完成后可直接回到本项目启用。"
            }
            emptyAction={
              canManage ? (
                items.length > 0 ? (
                  <Button type="button" size="sm" onClick={() => setManageOpen(true)}>
                    <Plus aria-hidden="true" />
                    管理模型服务
                  </Button>
                ) : (
                  <Link
                    to={marketHref}
                    className="inline-flex h-(--sc-ctrl-h-sm) items-center justify-center gap-(--sc-ctrl-gap-sm) rounded-md bg-primary px-(--sc-ctrl-px-sm) text-sm leading-none font-medium text-primary-foreground no-underline hover:opacity-90"
                  >
                    前往插件市场
                  </Link>
                )
              ) : undefined
            }
          />
        )}

        {!isLoading && !isError && enabledItems.length > 0 && (
          <div className={cn(listStyles.surface, "flex min-h-0 flex-1 flex-col")}>
            <VirtualTableViewport
              items={enabledItems}
              getItemKey={(item) => item.backend.id}
              columnCount={6}
              estimateSize={56}
              tableAriaLabel="已启用模型服务"
              className={listStyles.viewport}
              tableClassName={cn(listStyles.table, "min-w-[860px]")}
              header={
                <tr>
                  <th className="ps-4">名称</th>
                  <th>服务地址</th>
                  <th>类型</th>
                  <th>能力</th>
                  <th>状态</th>
                  <th className="pe-4 text-end">操作</th>
                </tr>
              }
              renderRow={(item) => {
                const b = item.backend;
                const capQ = capById.get(b.id);
                const cap = capQ?.data as MLBackendCapability | undefined;
                return (
                  <tr key={b.id}>
                    <td className="ps-4">
                      <div className="max-w-[200px] font-medium text-foreground wrap-anywhere">
                        {b.name}
                      </div>
                    </td>
                    <td className="max-w-[260px] font-mono text-xs text-muted-foreground wrap-anywhere">
                      {b.url}
                    </td>
                    <td className="whitespace-nowrap">
                      <Badge variant={b.is_interactive ? "ai" : "outline"}>
                        {b.is_interactive ? "交互式" : "批量"}
                      </Badge>
                    </td>
                    <td>
                      {capQ?.isLoading && <span className="text-xs text-muted-foreground">…</span>}
                      {capQ?.isError && <span className="text-xs text-muted-foreground">—</span>}
                      {cap?.supported_prompts && (
                        <div className="inline-flex flex-wrap gap-1">
                          {cap.supported_prompts.map((p) => (
                            <Badge key={p} variant="outline">
                              {p}
                            </Badge>
                          ))}
                          {cap.supported_trackers?.map((t) => (
                            <Badge key={t} variant="ai">
                              <Video aria-hidden="true" className="size-3" />
                              {t}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="whitespace-nowrap">
                      <Badge variant={STATE_VARIANT[b.state] ?? "outline"} dot>
                        {STATE_LABEL[b.state] ?? b.state}
                      </Badge>
                    </td>
                    <td className="pe-4 text-end whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        {project.ml_backend_id !== b.id ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => onBind(b)}
                            disabled={!canManage || updateProject.isPending}
                          >
                            设为主服务
                          </Button>
                        ) : (
                          <Badge variant="ai">主服务</Badge>
                        )}
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          onClick={() => onHealth(b)}
                          disabled={health.isPending}
                          aria-label={`检查 ${b.name} 健康状态`}
                          title="健康检查"
                        >
                          <RefreshCw aria-hidden="true" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              }}
            />
          </div>
        )}
      </PageSection>

      <ManageBackendsPanel
        open={manageOpen}
        onClose={() => setManageOpen(false)}
        items={items}
        canManage={canManage}
        isPersonal={isPersonal}
        pending={setEnablement.isPending}
        marketHref={marketHref}
        onToggle={onToggleEnabled}
      />
    </div>
  );
}
