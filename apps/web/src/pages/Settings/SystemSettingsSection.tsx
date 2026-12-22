import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertCircle, Check, Copy, RefreshCw, RotateCcw, Search, X } from "lucide-react";

import { adminFormatAdaptersApi } from "@/api/adminFormatAdapters";
import { ApiError } from "@/api/client";
import type {
  SystemSettingKey,
  SystemSettingMetadata,
  SystemSettingsPatch,
  SystemSettingsResponse,
} from "@/api/settings";
import { ConnectorAllowlistSettings } from "@/components/connections/ConnectorAllowlistSettings";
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
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import { Switch } from "@/components/shadcn/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { CopyableError } from "@/components/ui/CopyableError";
import { InfoHint } from "@/components/ui/InfoHint";
import { useToastStore } from "@/components/ui/Toast";
import {
  useResetSystemSettings,
  useSystemSettings,
  useTestSmtp,
  useUpdateSystemSettings,
} from "@/hooks/useSystemSettings";
import {
  BuiltinFormatGovernanceSection,
  isBuiltinFormatRecord,
  matchesBuiltinFormatRecord,
} from "./BuiltinFormatGovernanceSection";
import { MLBackendOperationsSection } from "./MLBackendOperationsSection";
import { PluginSecuritySettingsSection } from "./PluginSecuritySettingsSection";
import { RuntimeBaselinePanel } from "./RuntimeBaselinePanel";
import { SmtpSettingsBlock, type SmtpDraft, type SmtpFieldErrors } from "./SmtpSettingsBlock";
import { ADMIN_FORMAT_ADAPTERS_QUERY_KEY } from "@/pages/PluginMarket/pluginMarketTypes";
import {
  ADVANCED_TABS,
  bytesToGib,
  DEFAULT_METADATA,
  EDITABLE_GROUPS,
  formatDateTimeZh,
  formatDraftValue,
  formatEffectiveValue,
  formatEnvironmentLabel,
  formatRangeHint,
  gibToBytes,
  integerString,
  isEditableTabKey,
  responseValue,
  SETTING_DEFINITIONS,
  settingMetadataForKey,
  SMTP_KEYS,
  type AdvancedSettingsTabKey,
  type Drafts,
  type DraftValue,
  type SettingDefinition,
} from "./advancedSettingsCatalog";

interface SystemSettingsSectionProps {
  onDirtyChange?: (dirty: boolean) => void;
}

type StatusFilter = "all" | "overridden" | "dirty";

interface ResetPromptState {
  key: SystemSettingKey;
  label: string;
  defaultText: string;
}

type FieldErrors = Partial<Record<SystemSettingKey, string>>;

function draftValue(data: SystemSettingsResponse, definition: SettingDefinition): DraftValue {
  const metadata = settingMetadataForKey(data, definition.key);
  const raw = responseValue(data, definition.key);
  const value = raw ?? metadata.deployment_default ?? definition.fallbackDefault;
  if (definition.input === "boolean") return value === true;
  if (definition.input === "bytes") {
    const bytes = integerString(value);
    return bytes == null ? "" : bytesToGib(bytes);
  }
  return value == null ? "" : String(value);
}

function initialDrafts(data: SystemSettingsResponse): Drafts {
  return Object.fromEntries(
    SETTING_DEFINITIONS.map((definition) => [definition.key, draftValue(data, definition)]),
  ) as Drafts;
}

function initialSmtpDraft(data: SystemSettingsResponse): SmtpDraft {
  return {
    host: data.smtp.host ?? "",
    port: data.smtp.port == null ? "" : String(data.smtp.port),
    user: data.smtp.user ?? "",
    from: data.smtp.from_address ?? "",
    passwordMode: "preserve",
    password: "",
  };
}

function sameDraft(a: DraftValue | undefined, b: DraftValue | undefined): boolean {
  return a === b;
}

function sameSmtpDraft(a: SmtpDraft, b: SmtpDraft): boolean {
  return (
    a.host === b.host &&
    a.port === b.port &&
    a.user === b.user &&
    a.from === b.from &&
    a.passwordMode === b.passwordMode &&
    a.password === b.password
  );
}

function apiConflict(error: unknown): boolean {
  return error instanceof ApiError
    ? error.status === 409
    : Boolean(error && typeof error === "object" && (error as { status?: unknown }).status === 409);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "请求未能完成，请检查网络连接或服务状态后重试。";
}

function cloneSmtp(value: SmtpDraft): SmtpDraft {
  return { ...value };
}

function matchesSmtpSearch(search: string): boolean {
  const needle = search.trim().toLocaleLowerCase();
  if (!needle) return true;
  return [
    "smtp",
    "邮件",
    "发件人",
    "主机",
    "端口",
    "账号",
    "密码",
    "smtp_host",
    "smtp_port",
    "smtp_user",
    "smtp_password",
    "smtp_from",
    "测试邮件",
  ].some((term) => term.includes(needle));
}

function matchesAllowlistSearch(search: string): boolean {
  const needle = search.trim().toLocaleLowerCase();
  if (!needle) return false;
  return [
    "白名单",
    "出网",
    "连接器",
    "allowlist",
    "connector",
    "s3",
    "oss",
    "sftp",
    "ssrf",
    "http",
  ].some((term) => term.includes(needle));
}

function matchesPluginRuntimeSearch(search: string): boolean {
  const needle = search.trim().toLocaleLowerCase();
  if (!needle) return false;
  return [
    "plugin",
    "插件",
    "训练执行器",
    "通知巡检",
    "trusted_internal_networks",
    "可信内网",
    "严格安全模式",
  ].some((term) => term.includes(needle));
}

function matchesMlOpsSearch(search: string): boolean {
  const needle = search.trim().toLocaleLowerCase();
  if (!needle) return false;
  return [
    "ml",
    "模型运维",
    "compose",
    "容器",
    "镜像",
    "yolo",
    "sam3",
    "gsam2",
    "rapidocr",
    "onnxtools",
  ].some((term) => term.includes(needle));
}

function shortVersion(version: string): string {
  return version.length > 14 ? `${version.slice(0, 11)}…` : version;
}

function ErrorNotice({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-status-danger/40 bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-sm text-foreground"
    >
      <div className="flex min-w-0 items-start gap-2">
        <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-status-danger" />
        <div className="min-w-0">
          {typeof children === "string" ? <CopyableError message={children} /> : children}
        </div>
      </div>
      {onRetry && (
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          <RefreshCw aria-hidden="true" />
          重新加载
        </Button>
      )}
    </div>
  );
}

export function SystemSettingsSection({ onDirtyChange }: SystemSettingsSectionProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const query = useSystemSettings();
  const { data, isLoading, error, refetch } = query;
  const updateMut = useUpdateSystemSettings();
  const resetMut = useResetSystemSettings();
  const testSmtpMut = useTestSmtp();
  const pushToast = useToastStore((state) => state.push);

  const tabFromUrl = searchParams.get("tab");
  const activeTab: AdvancedSettingsTabKey = isEditableTabKey(tabFromUrl) ? tabFromUrl : "auth";
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [drafts, setDraftsState] = useState<Drafts>({});
  const [baseline, setBaseline] = useState<Drafts>({});
  const [smtpDraft, setSmtpDraftState] = useState<SmtpDraft>({
    host: "",
    port: "",
    user: "",
    from: "",
    passwordMode: "preserve",
    password: "",
  });
  const [smtpBaseline, setSmtpBaseline] = useState<SmtpDraft>(smtpDraft);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [smtpErrors, setSmtpErrors] = useState<SmtpFieldErrors>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [resettingKey, setResettingKey] = useState<SystemSettingKey | null>(null);
  const [resetPrompt, setResetPrompt] = useState<ResetPromptState | null>(null);
  const [copiedVersion, setCopiedVersion] = useState(false);

  const initializedRef = useRef(false);
  const baselineVersionRef = useRef<string | undefined>(undefined);
  const draftsRef = useRef<Drafts>({});
  const baselineRef = useRef<Drafts>({});
  const smtpDraftRef = useRef(smtpDraft);
  const smtpBaselineRef = useRef(smtpBaseline);

  const setActiveTab = useCallback(
    (next: AdvancedSettingsTabKey) => {
      const nextParams = new URLSearchParams(searchParams);
      if (next === "auth") nextParams.delete("tab");
      else nextParams.set("tab", next);
      const nextSearch = nextParams.toString();
      navigate(
        {
          pathname: location.pathname,
          search: nextSearch ? `?${nextSearch}` : "",
          hash: "",
        },
        { replace: true },
      );
    },
    [location.pathname, navigate, searchParams],
  );

  const setDrafts = useCallback((next: Drafts) => {
    draftsRef.current = next;
    setDraftsState(next);
  }, []);

  const setSmtpDraft = useCallback((next: SmtpDraft) => {
    smtpDraftRef.current = next;
    setSmtpDraftState(next);
  }, []);

  const applyServerData = useCallback(
    (
      nextData: SystemSettingsResponse,
      preserveDirty = false,
      clearKeys?: Set<SystemSettingKey>,
      clearSmtp = false,
    ) => {
      const nextBaseline = initialDrafts(nextData);
      const nextSmtpBaseline = initialSmtpDraft(nextData);
      const preservedDrafts: Drafts = {};
      if (preserveDirty) {
        for (const definition of SETTING_DEFINITIONS) {
          if (
            !clearKeys?.has(definition.key) &&
            !sameDraft(draftsRef.current[definition.key], baselineRef.current[definition.key])
          ) {
            preservedDrafts[definition.key] = draftsRef.current[definition.key];
          }
        }
      }
      let preservedSmtp = nextSmtpBaseline;
      if (
        preserveDirty &&
        !clearSmtp &&
        !sameSmtpDraft(smtpDraftRef.current, smtpBaselineRef.current)
      ) {
        preservedSmtp = cloneSmtp(smtpDraftRef.current);
        if (clearKeys?.has("smtp_host")) preservedSmtp.host = nextSmtpBaseline.host;
        if (clearKeys?.has("smtp_port")) preservedSmtp.port = nextSmtpBaseline.port;
        if (clearKeys?.has("smtp_user")) preservedSmtp.user = nextSmtpBaseline.user;
        if (clearKeys?.has("smtp_from")) preservedSmtp.from = nextSmtpBaseline.from;
        if (clearKeys?.has("smtp_password")) {
          preservedSmtp.passwordMode = "preserve";
          preservedSmtp.password = "";
        }
      }
      const nextDrafts = preserveDirty ? { ...nextBaseline, ...preservedDrafts } : nextBaseline;
      baselineRef.current = nextBaseline;
      baselineVersionRef.current = nextData.version;
      smtpBaselineRef.current = nextSmtpBaseline;
      setBaseline(nextBaseline);
      setSmtpBaseline(nextSmtpBaseline);
      setDrafts(nextDrafts);
      setSmtpDraft(preservedSmtp);
      initializedRef.current = true;
      setConflict(false);
      setSaveError(null);
      setFieldErrors({});
      setSmtpErrors({});
    },
    [setDrafts, setSmtpDraft],
  );

  useEffect(() => {
    if (!data) return;
    const nextBaseline = initialDrafts(data);
    const nextSmtpBaseline = initialSmtpDraft(data);
    const isDirty =
      initializedRef.current &&
      (SETTING_DEFINITIONS.some(
        (definition) =>
          !sameDraft(draftsRef.current[definition.key], baselineRef.current[definition.key]),
      ) ||
        !sameSmtpDraft(smtpDraftRef.current, smtpBaselineRef.current));

    if (isDirty) {
      if (data.version !== baselineVersionRef.current) setConflict(true);
      return;
    }
    baselineRef.current = nextBaseline;
    baselineVersionRef.current = data.version;
    smtpBaselineRef.current = nextSmtpBaseline;
    setBaseline(nextBaseline);
    setSmtpBaseline(nextSmtpBaseline);
    setDrafts(nextBaseline);
    setSmtpDraft(nextSmtpBaseline);
    initializedRef.current = true;
  }, [data, setDrafts, setSmtpDraft]);

  const dirtyKeys = useMemo(
    () =>
      SETTING_DEFINITIONS.filter(
        (definition) => !sameDraft(drafts[definition.key], baseline[definition.key]),
      ).map((definition) => definition.key),
    [baseline, drafts],
  );

  const smtpDirtyFields = useMemo(() => {
    const items: string[] = [];
    if (smtpDraft.host !== smtpBaseline.host) items.push("SMTP 服务器主机");
    if (smtpDraft.port !== smtpBaseline.port) items.push("SMTP 端口");
    if (smtpDraft.user !== smtpBaseline.user) items.push("SMTP 登录账号");
    if (smtpDraft.from !== smtpBaseline.from) items.push("SMTP 发件人地址");
    if (
      smtpDraft.passwordMode !== smtpBaseline.passwordMode ||
      smtpDraft.password !== smtpBaseline.password
    ) {
      items.push(
        smtpDraft.passwordMode === "clear"
          ? "SMTP 密码（清除）"
          : smtpDraft.passwordMode === "change"
            ? "SMTP 密码（更换）"
            : "SMTP 密码（保留）",
      );
    }
    return items;
  }, [smtpBaseline, smtpDraft]);

  const smtpDirty = smtpDirtyFields.length > 0;
  const totalDirtyCount = dirtyKeys.length + smtpDirtyFields.length;
  const allDirty = totalDirtyCount > 0;

  useEffect(() => {
    onDirtyChange?.(allDirty);
    return () => onDirtyChange?.(false);
  }, [allDirty, onDirtyChange]);

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!allDirty) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [allDirty]);

  const overrideKeys = useMemo(() => {
    if (!data) return new Set<SystemSettingKey>();
    const set = new Set<SystemSettingKey>();
    for (const def of SETTING_DEFINITIONS) {
      if (settingMetadataForKey(data, def.key).source === "override") set.add(def.key);
    }
    for (const smtpKey of SMTP_KEYS) {
      if (settingMetadataForKey(data, smtpKey).source === "override") set.add(smtpKey);
    }
    return set;
  }, [data]);

  const smtpOverridden = useMemo(
    () => SMTP_KEYS.some((key) => overrideKeys.has(key)),
    [overrideKeys],
  );

  const dirtyGroups = useMemo(() => {
    const set = new Set<AdvancedSettingsTabKey>();
    for (const def of SETTING_DEFINITIONS) {
      if (dirtyKeys.includes(def.key)) set.add(def.group);
    }
    if (smtpDirty) set.add("mail");
    return set;
  }, [dirtyKeys, smtpDirty]);

  const isFilteredView = search.trim() !== "" || statusFilter !== "all";

  const filteredDefinitions = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    return SETTING_DEFINITIONS.filter((definition) => {
      if (statusFilter === "overridden" && !overrideKeys.has(definition.key)) return false;
      if (statusFilter === "dirty" && !dirtyKeys.includes(definition.key)) return false;
      if (!needle) return true;
      const metadata = data ? settingMetadataForKey(data, definition.key) : null;
      const groupLabel = EDITABLE_GROUPS.find((g) => g.key === definition.group)?.label;
      return [
        definition.label,
        definition.key,
        definition.envVar,
        groupLabel,
        definition.description,
        definition.onStateLabel,
        metadata?.effect,
        metadata?.unit,
      ]
        .filter(Boolean)
        .join(" ")
        .toLocaleLowerCase()
        .includes(needle);
    });
  }, [data, dirtyKeys, overrideKeys, search, statusFilter]);

  const showSmtpInFiltered = useMemo(() => {
    if (statusFilter === "overridden" && !smtpOverridden) return false;
    if (statusFilter === "dirty" && !smtpDirty) return false;
    return matchesSmtpSearch(search);
  }, [search, smtpDirty, smtpOverridden, statusFilter]);

  const filteredBaselineItems = useMemo(() => {
    if (!data?.runtime_baseline || statusFilter !== "all" || !search.trim()) return [];
    const needle = search.trim().toLocaleLowerCase();
    return data.runtime_baseline.filter((item) =>
      [item.label, item.key, item.env_var, item.description]
        .join(" ")
        .toLocaleLowerCase()
        .includes(needle),
    );
  }, [data?.runtime_baseline, search, statusFilter]);

  const showAllowlistsInFiltered = statusFilter === "all" && matchesAllowlistSearch(search);
  const showPluginRuntimeInFiltered = statusFilter === "all" && matchesPluginRuntimeSearch(search);
  const showMlOpsInFiltered = statusFilter === "all" && matchesMlOpsSearch(search);

  const builtinFormatsQ = useQuery({
    queryKey: ADMIN_FORMAT_ADAPTERS_QUERY_KEY,
    queryFn: () => adminFormatAdaptersApi.list(true),
    staleTime: 60_000,
    retry: false,
  });

  const builtinFormats = useMemo(
    () => (builtinFormatsQ.data ?? []).filter(isBuiltinFormatRecord),
    [builtinFormatsQ.data],
  );

  const filteredBuiltinFormats = useMemo(() => {
    if (statusFilter !== "all" || !search.trim()) return [];
    return builtinFormats.filter((record) => matchesBuiltinFormatRecord(record, search));
  }, [builtinFormats, search, statusFilter]);

  const showBuiltinFormatsInFiltered = filteredBuiltinFormats.length > 0;

  const validateSingleDefinition = useCallback(
    (definition: SettingDefinition, value: DraftValue): SystemSettingsPatch | string => {
      if (definition.input === "boolean") return { [definition.key]: value === true };
      if (typeof value !== "string" || value.trim() === "") return `请输入${definition.label}`;
      if (definition.input === "string") return { [definition.key]: value.trim() };
      const metadata = data
        ? settingMetadataForKey(data, definition.key)
        : DEFAULT_METADATA[definition.key];
      if (definition.input === "bytes") {
        try {
          const bytes = gibToBytes(value);
          if (
            (metadata.min_value != null && bytes < metadata.min_value) ||
            (metadata.max_value != null && bytes > metadata.max_value)
          ) {
            const hint = formatRangeHint(definition, metadata);
            return hint
              ? `${definition.label}超出范围（${hint}）`
              : `${definition.label}超出允许范围`;
          }
          return { [definition.key]: bytes };
        } catch (validationError) {
          return errorMessage(validationError);
        }
      }
      if (!/^\d+$/.test(value.trim())) {
        return `请填写非负整数`;
      }
      const numeric = Number(value.trim());
      if (!Number.isSafeInteger(numeric)) return "数值超过浏览器可精确提交范围";
      if (
        (metadata.min_value != null && numeric < metadata.min_value) ||
        (metadata.max_value != null && numeric > metadata.max_value)
      ) {
        const hint = formatRangeHint(definition, metadata);
        return hint ? `数值超出${hint}` : "数值超出允许范围";
      }
      return { [definition.key]: numeric };
    },
    [data],
  );

  const saveAllChanges = useCallback(
    (event?: FormEvent) => {
      event?.preventDefault();
      if (!data || updateMut.isPending || !allDirty) return;

      const patch: SystemSettingsPatch = {
        ...(baselineVersionRef.current ? { expected_version: baselineVersionRef.current } : {}),
      };
      const nextFieldErrors: FieldErrors = {};
      const nextSmtpErrors: SmtpFieldErrors = {};
      let firstInvalidId: string | null = null;

      for (const definition of SETTING_DEFINITIONS) {
        if (sameDraft(drafts[definition.key], baseline[definition.key])) continue;
        const result = validateSingleDefinition(definition, drafts[definition.key] as DraftValue);
        if (typeof result === "string") {
          nextFieldErrors[definition.key] = result;
          firstInvalidId ??= `system-setting-${definition.key}`;
        } else {
          Object.assign(patch, result);
        }
      }

      if (smtpDirty) {
        const original = smtpBaselineRef.current;
        if (smtpDraft.host !== original.host) patch.smtp_host = smtpDraft.host.trim();
        if (smtpDraft.port !== original.port) {
          if (!/^\d+$/.test(smtpDraft.port.trim())) {
            nextSmtpErrors.smtp_port = "请输入 1–65535 之间的整数端口号";
            firstInvalidId ??= "smtp-port";
          } else {
            const port = Number(smtpDraft.port.trim());
            if (!Number.isInteger(port) || port < 1 || port > 65535) {
              nextSmtpErrors.smtp_port = "端口需在 1–65535 之间";
              firstInvalidId ??= "smtp-port";
            } else {
              patch.smtp_port = port;
            }
          }
        }
        if (smtpDraft.user !== original.user) patch.smtp_user = smtpDraft.user.trim();
        if (smtpDraft.from !== original.from) patch.smtp_from = smtpDraft.from.trim();
        if (smtpDraft.passwordMode === "change") {
          if (!smtpDraft.password) {
            nextSmtpErrors.smtp_password = "选择更换密码时请输入新密码";
            firstInvalidId ??= "smtp-new-password";
          } else {
            patch.smtp_password = smtpDraft.password;
          }
        } else if (smtpDraft.passwordMode === "clear") {
          patch.smtp_password = "";
        }
      }

      setFieldErrors(nextFieldErrors);
      setSmtpErrors(nextSmtpErrors);
      if (firstInvalidId) {
        setSaveError("部分配置项格式或数值超出范围，请根据行内提示修正后再保存。");
        const firstEl = document.getElementById(firstInvalidId);
        firstEl?.focus();
        return;
      }

      const { expected_version: _expectedVersion, ...changes } = patch;
      if (Object.keys(changes).length === 0) return;

      setSaveError(null);
      setJustSaved(false);
      updateMut.mutate(patch, {
        onSuccess: (saved) => {
          applyServerData(saved, false);
          setJustSaved(true);
          pushToast({ msg: "系统设置已保存", kind: "success" });
        },
        onError: async (saveErrorValue) => {
          if (apiConflict(saveErrorValue)) {
            setConflict(true);
            setSaveError("配置已在其他窗口更新；你的本地草稿已保留，请核对最新值后继续。");
            await refetch?.();
          } else {
            setSaveError(errorMessage(saveErrorValue));
          }
        },
      });
    },
    [
      allDirty,
      applyServerData,
      baseline,
      data,
      drafts,
      pushToast,
      refetch,
      smtpDirty,
      smtpDraft,
      updateMut,
      validateSingleDefinition,
    ],
  );

  const discardAllChanges = useCallback(() => {
    setDrafts({ ...baselineRef.current });
    setSmtpDraft(cloneSmtp(smtpBaselineRef.current));
    setFieldErrors({});
    setSmtpErrors({});
    setSaveError(null);
    setJustSaved(false);
  }, [setDrafts, setSmtpDraft]);

  const executeResetKey = useCallback(
    (key: SystemSettingKey) => {
      if (!data || resettingKey) return;
      setResettingKey(key);
      resetMut.mutate(
        {
          keys: [key],
          ...(baselineVersionRef.current ? { expected_version: baselineVersionRef.current } : {}),
        },
        {
          onSuccess: (saved) => {
            applyServerData(saved, true, new Set([key]), false);
            pushToast({ msg: "已恢复部署默认", kind: "success" });
            setResettingKey(null);
          },
          onError: async (resetError) => {
            if (apiConflict(resetError)) {
              setConflict(true);
              await refetch?.();
            }
            pushToast({ msg: "恢复默认失败", sub: errorMessage(resetError), kind: "warning" });
            setResettingKey(null);
          },
        },
      );
    },
    [applyServerData, data, pushToast, refetch, resetMut, resettingKey],
  );

  const handleSmtpTest = useCallback(() => {
    if (smtpDirty || dirtyKeys.includes("frontend_base_url") || !data?.smtp.configured) return;
    testSmtpMut.mutate(undefined, {
      onSuccess: (result) =>
        pushToast({
          msg: "测试邮件已发送",
          sub: result.to ? `已发送至 ${result.to}` : undefined,
          kind: "success",
        }),
      onError: (testError) =>
        pushToast({ msg: "发送测试邮件失败", sub: errorMessage(testError), kind: "warning" }),
    });
  }, [data?.smtp.configured, dirtyKeys, pushToast, smtpDirty, testSmtpMut]);

  const copyVersion = async () => {
    if (!data?.version) return;
    try {
      await navigator.clipboard.writeText(data.version);
      setCopiedVersion(true);
      pushToast({ msg: "已复制完整配置版本号", kind: "success" });
      window.setTimeout(() => setCopiedVersion(false), 1600);
    } catch {
      pushToast({ msg: "无法访问剪贴板，请手动复制", kind: "warning" });
    }
  };

  if (isLoading || (!data && !error)) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground"
      >
        正在加载高级设置…
      </div>
    );
  }

  if (error) {
    return (
      <div className="py-4">
        <ErrorNotice onRetry={() => void refetch()}>
          无法读取系统设置：{errorMessage(error)}
        </ErrorNotice>
      </div>
    );
  }

  if (!data) return null;

  const mailDirty = smtpDirty || dirtyKeys.includes("frontend_base_url");
  const baselineCount = data.runtime_baseline?.length ?? 0;
  const activeTabMeta = ADVANCED_TABS.find((t) => t.key === activeTab) ?? ADVANCED_TABS[0];

  const renderSettingRow = (definition: SettingDefinition) => {
    const metadata = settingMetadataForKey(data, definition.key);
    return (
      <SettingRow
        key={definition.key}
        data={data}
        definition={definition}
        metadata={metadata}
        draft={drafts[definition.key]}
        baseline={baseline[definition.key]}
        error={fieldErrors[definition.key]}
        onChange={(value) => {
          setDrafts({ ...draftsRef.current, [definition.key]: value });
          setJustSaved(false);
          if (fieldErrors[definition.key]) {
            setFieldErrors((prev) => {
              const next = { ...prev };
              delete next[definition.key];
              return next;
            });
          }
        }}
        onRequestReset={() =>
          setResetPrompt({
            key: definition.key,
            label: definition.label,
            defaultText: formatEffectiveValue(definition, metadata.deployment_default, metadata),
          })
        }
        resetting={resettingKey === definition.key}
      />
    );
  };

  const renderEditableSaveBar = () => (
    <div
      className={
        allDirty
          ? "sticky bottom-0 z-base -mx-(--sc-pad-page-x) mt-6 border-t border-border bg-background/95 px-(--sc-pad-page-x) py-3 backdrop-blur-xs max-[900px]:-mx-4 max-[900px]:px-4"
          : "mt-6 border-t border-border pt-4"
      }
    >
      {allDirty && (
        <div className="mb-3 rounded-md border border-status-info/30 bg-status-info-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-foreground">
          <div className="font-medium">待保存变更（共 {totalDirtyCount} 项）</div>
          <ul className="m-0 mt-1 flex flex-wrap gap-x-5 gap-y-1 list-disc ps-4 tabular-nums">
            {SETTING_DEFINITIONS.filter((def) => dirtyKeys.includes(def.key)).map((def) => (
              <li key={def.key}>
                {def.label}：{formatDraftValue(def, baseline[def.key])} →{" "}
                <span className="font-medium">{formatDraftValue(def, drafts[def.key])}</span>
              </li>
            ))}
            {smtpDirtyFields.map((label) => (
              <li key={label}>{label}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="status" aria-live="polite" className="min-h-5 text-xs text-muted-foreground">
          {updateMut.isPending ? (
            <span>正在保存并读回服务器生效值…</span>
          ) : allDirty ? (
            <span className="inline-flex items-center gap-1.5 font-medium text-status-caution">
              <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />有{" "}
              {totalDirtyCount} 项未保存更改，离开页面前将提醒保存
            </span>
          ) : justSaved ? (
            <span className="inline-flex items-center gap-1 text-status-positive">
              <Check aria-hidden="true" className="size-3.5" />
              更改已保存并同步为最新生效值
            </span>
          ) : (
            <span>当前可调配置与已生效版本一致；部署默认来自当前环境，不会改写 .env。</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!allDirty || updateMut.isPending}
            onClick={discardAllChanges}
          >
            放弃修改
          </Button>
          <Button type="submit" size="sm" disabled={!allDirty || updateMut.isPending}>
            {updateMut.isPending
              ? "保存中…"
              : allDirty
                ? `保存更改（${totalDirtyCount}）`
                : "保存更改"}
          </Button>
        </div>
      </div>
    </div>
  );

  const hasFilteredMatches =
    filteredDefinitions.length > 0 ||
    showSmtpInFiltered ||
    filteredBaselineItems.length > 0 ||
    showAllowlistsInFiltered ||
    showPluginRuntimeInFiltered ||
    showMlOpsInFiltered ||
    showBuiltinFormatsInFiltered;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3 border-b border-border pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground font-sans tabular-nums">
            <Badge variant={data.environment === "production" ? "warning" : "outline"}>
              {formatEnvironmentLabel(data.environment)}
            </Badge>
            <span>
              {SETTING_DEFINITIONS.length + SMTP_KEYS.length} 项可调参数 · 1 组连接器出网白名单
              {baselineCount > 0 ? ` · ${baselineCount} 项部署基线` : ""}
            </span>
            {overrideKeys.size > 0 && <Badge variant="accent">已覆盖 {overrideKeys.size} 项</Badge>}
          </div>

          {data.version && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => void copyVersion()}
              aria-label={`复制完整配置版本 ${data.version}`}
              className="max-w-full font-mono text-xs text-muted-foreground"
            >
              {copiedVersion ? (
                <Check aria-hidden="true" className="text-status-positive" />
              ) : (
                <Copy aria-hidden="true" />
              )}
              <span className="truncate">{shortVersion(data.version)}</span>
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1 basis-56">
            <label htmlFor="system-settings-search" className="sr-only">
              搜索高级设置
            </label>
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              id="system-settings-search"
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索设置名称、环境变量或作用（覆盖全部参数与基线）"
              className="h-(--sc-ctrl-h-sm) ps-8 pe-8 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-search-cancel-button]:appearance-none"
            />
            {search && (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="清除搜索"
                onClick={() => setSearch("")}
                className="absolute end-1 top-1/2 -translate-y-1/2"
              >
                <X aria-hidden="true" />
              </Button>
            )}
          </div>

          <SegmentedControl
            aria-label="按配置覆盖状态筛选"
            value={statusFilter}
            onValueChange={(next) => {
              if (next) setStatusFilter(next as StatusFilter);
            }}
          >
            <SegmentedControlItem value="all">全部</SegmentedControlItem>
            <SegmentedControlItem value="overridden">
              已覆盖{overrideKeys.size > 0 ? ` (${overrideKeys.size})` : ""}
            </SegmentedControlItem>
            <SegmentedControlItem value="dirty">
              未保存{totalDirtyCount > 0 ? ` (${totalDirtyCount})` : ""}
            </SegmentedControlItem>
          </SegmentedControl>
        </div>
      </div>

      {(saveError || conflict) && (
        <div className="flex flex-col gap-2">
          {saveError && <ErrorNotice>{saveError}</ErrorNotice>}
          {conflict && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-status-caution/40 bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-sm text-foreground"
            >
              <span className="min-w-0 flex-1">
                其他管理员刚刚更新了系统设置；最新生效值已同步，你的本地草稿已保留，请核对后继续。
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => applyServerData(data, true)}
              >
                已核对，保留草稿继续编辑
              </Button>
            </div>
          )}
        </div>
      )}

      {isFilteredView ? (
        <div className="flex flex-col gap-6">
          {!hasFilteredMatches ? (
            <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
              <p className="m-0 text-sm font-medium text-foreground">
                {search.trim()
                  ? `未找到与“${search.trim()}”匹配的高级设置`
                  : statusFilter === "overridden"
                    ? "当前没有被数据库覆盖的系统参数"
                    : "当前没有未保存的本地修改"}
              </p>
              <p className="m-0 mt-1 text-xs text-muted-foreground">
                尝试更换关键词，或清除筛选以浏览全部分类。
              </p>
              <div className="mt-4">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setSearch("");
                    setStatusFilter("all");
                  }}
                >
                  清除筛选
                </Button>
              </div>
            </div>
          ) : (
            <>
              {(filteredDefinitions.length > 0 || showSmtpInFiltered) && (
                <form onSubmit={saveAllChanges} noValidate>
                  <fieldset
                    disabled={updateMut.isPending || resetMut.isPending}
                    className="m-0 border-0 p-0"
                  >
                    <div className="flex flex-col gap-6">
                      {EDITABLE_GROUPS.map((group) => {
                        const groupDefs = filteredDefinitions.filter((d) => d.group === group.key);
                        const includeSmtp = group.key === "mail" && showSmtpInFiltered;
                        if (groupDefs.length === 0 && !includeSmtp) return null;
                        return (
                          <section key={group.key} aria-labelledby={`filtered-group-${group.key}`}>
                            <div className="border-b border-border pb-2">
                              <h2
                                id={`filtered-group-${group.key}`}
                                className="m-0 text-sm font-semibold text-foreground"
                              >
                                {group.label}
                              </h2>
                            </div>
                            <div className="divide-y divide-border">
                              {groupDefs.map(renderSettingRow)}
                            </div>
                            {includeSmtp && (
                              <SmtpSettingsBlock
                                data={data}
                                draft={smtpDraft}
                                mailDirty={mailDirty}
                                fieldErrors={smtpErrors}
                                onChange={(next) => {
                                  setSmtpDraft(next);
                                  setJustSaved(false);
                                }}
                                onTest={handleSmtpTest}
                                testPending={testSmtpMut.isPending}
                                onRequestReset={(key, label, defaultText) =>
                                  setResetPrompt({ key, label, defaultText })
                                }
                                resettingKey={resettingKey}
                              />
                            )}
                          </section>
                        );
                      })}
                    </div>
                    {renderEditableSaveBar()}
                  </fieldset>
                </form>
              )}

              {showBuiltinFormatsInFiltered && (
                <div className="border-t border-border pt-6">
                  <BuiltinFormatGovernanceSection
                    records={filteredBuiltinFormats}
                    isLoading={builtinFormatsQ.isPending}
                    isError={builtinFormatsQ.isError}
                    errorMessage={
                      builtinFormatsQ.error instanceof Error ? builtinFormatsQ.error.message : null
                    }
                    onRefetch={() => void builtinFormatsQ.refetch()}
                    headingId="filtered-builtin-format-governance-heading"
                  />
                </div>
              )}

              {showAllowlistsInFiltered && (
                <div className="border-t border-border pt-6">
                  <ConnectorAllowlistSettings surface="flat" />
                </div>
              )}

              {showPluginRuntimeInFiltered && (
                <div className="border-t border-border pt-6">
                  <PluginSecuritySettingsSection />
                </div>
              )}

              {showMlOpsInFiltered && (
                <div className="border-t border-border pt-6">
                  <MLBackendOperationsSection />
                </div>
              )}

              {filteredBaselineItems.length > 0 && (
                <div className="border-t border-border pt-6">
                  <h2 className="m-0 mb-3 text-sm font-semibold text-foreground">
                    匹配的部署基线参数（只读）
                  </h2>
                  <RuntimeBaselinePanel items={filteredBaselineItems} search={search} />
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <Tabs value={activeTab} onValueChange={setActiveTab} className="gap-5">
          <TabsList aria-label="高级设置分类" className="border-b border-border">
            {ADVANCED_TABS.map((tab) => {
              const tabDirty = dirtyGroups.has(tab.key);
              const tabOverrideCount = tab.editable
                ? SETTING_DEFINITIONS.filter(
                    (def) => def.group === tab.key && overrideKeys.has(def.key),
                  ).length + (tab.key === "mail" && smtpOverridden ? 1 : 0)
                : 0;
              return (
                <TabsTrigger key={tab.key} value={tab.key} className="gap-1.5">
                  <span>{tab.label}</span>
                  {tabDirty ? (
                    <span
                      aria-label="有未保存更改"
                      className="size-1.5 shrink-0 rounded-full bg-status-caution"
                    />
                  ) : tabOverrideCount > 0 ? (
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {tabOverrideCount}
                    </span>
                  ) : null}
                </TabsTrigger>
              );
            })}
          </TabsList>

          {EDITABLE_GROUPS.map((group) => {
            const definitions = SETTING_DEFINITIONS.filter((def) => def.group === group.key);
            return (
              <TabsContent key={group.key} value={group.key}>
                <form onSubmit={saveAllChanges} noValidate>
                  <fieldset
                    disabled={updateMut.isPending || resetMut.isPending}
                    className="m-0 border-0 p-0"
                  >
                    <div className="flex items-center gap-1.5 border-b border-border pb-3">
                      <h2 className="m-0 text-sm font-semibold text-foreground">
                        {activeTabMeta.label}
                      </h2>
                      <InfoHint
                        kind="help"
                        label={`查看${activeTabMeta.label}说明`}
                        content={activeTabMeta.description}
                      />
                    </div>

                    <div className="divide-y divide-border">
                      {definitions.map(renderSettingRow)}
                    </div>

                    {group.key === "mail" && (
                      <SmtpSettingsBlock
                        data={data}
                        draft={smtpDraft}
                        mailDirty={mailDirty}
                        fieldErrors={smtpErrors}
                        onChange={(next) => {
                          setSmtpDraft(next);
                          setJustSaved(false);
                        }}
                        onTest={handleSmtpTest}
                        testPending={testSmtpMut.isPending}
                        onRequestReset={(key, label, defaultText) =>
                          setResetPrompt({ key, label, defaultText })
                        }
                        resettingKey={resettingKey}
                      />
                    )}

                    {renderEditableSaveBar()}
                  </fieldset>
                </form>

                {group.key === "imports" && (
                  <div className="mt-8 border-t border-border pt-6">
                    <BuiltinFormatGovernanceSection
                      records={builtinFormats}
                      isLoading={builtinFormatsQ.isPending}
                      isError={builtinFormatsQ.isError}
                      errorMessage={
                        builtinFormatsQ.error instanceof Error
                          ? builtinFormatsQ.error.message
                          : null
                      }
                      onRefetch={() => void builtinFormatsQ.refetch()}
                    />
                  </div>
                )}
              </TabsContent>
            );
          })}

          <TabsContent value="allowlists">
            <div className="flex flex-col gap-6">
              <div className="flex items-center gap-1.5 border-b border-border pb-3">
                <h2 className="m-0 text-sm font-semibold text-foreground">连接器出网白名单</h2>
                <InfoHint
                  kind="help"
                  label="查看连接器出网白名单说明"
                  content="管理存储连接器的私网主机与明文 HTTP 放行规则。"
                />
              </div>
              <ConnectorAllowlistSettings surface="flat" />
            </div>
          </TabsContent>

          <TabsContent value="ml_ops">
            <MLBackendOperationsSection />
          </TabsContent>

          <TabsContent value="runtime">
            <div className="flex flex-col gap-6">
              <RuntimeBaselinePanel items={data.runtime_baseline ?? []} />
              <div className="border-t border-border pt-6">
                <PluginSecuritySettingsSection />
              </div>
            </div>
          </TabsContent>
        </Tabs>
      )}

      <AlertDialog
        open={resetPrompt !== null}
        onOpenChange={(open) => {
          if (!open) setResetPrompt(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>恢复「{resetPrompt?.label}」为部署默认？</AlertDialogTitle>
            <AlertDialogDescription>
              此操作会移除数据库中的覆盖值，使该项立即回退到当前部署环境的默认值（
              {resetPrompt?.defaultText ?? "—"}）。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const target = resetPrompt;
                setResetPrompt(null);
                if (target) executeResetKey(target.key);
              }}
            >
              确认恢复默认
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function SettingRow({
  data,
  definition,
  metadata,
  draft,
  baseline,
  error,
  onChange,
  onRequestReset,
  resetting,
}: {
  data: SystemSettingsResponse;
  definition: SettingDefinition;
  metadata: SystemSettingMetadata;
  draft: DraftValue | undefined;
  baseline: DraftValue | undefined;
  error?: string;
  onChange: (value: DraftValue) => void;
  onRequestReset: () => void;
  resetting: boolean;
}) {
  const id = `system-setting-${definition.key}`;
  const descId = `${id}-desc`;
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const changed = !sameDraft(draft, baseline);
  const isOverridden = metadata.source === "override";
  const canReset = isOverridden || !metadata.in_range;
  const rangeText = formatRangeHint(definition, metadata);
  const defaultDisplay = formatEffectiveValue(definition, metadata.deployment_default, metadata);
  const effectiveDisplay = formatEffectiveValue(
    definition,
    responseValue(data, definition.key),
    metadata,
  );
  const unitBadge =
    definition.input === "bytes" ? "GiB" : (definition.fallbackUnit ?? metadata.unit);

  const describedBy = [error ? errorId : null, rangeText ? hintId : null, descId]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="grid grid-cols-1 items-start gap-x-8 gap-y-3 py-4 md:grid-cols-[minmax(0,1fr)_minmax(240px,320px)]">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={id} className="text-sm font-medium text-foreground">
            {definition.label}
          </label>
          {isOverridden && <Badge variant="accent">已覆盖</Badge>}
          {changed && <Badge variant="warning">未保存</Badge>}
          {!metadata.in_range && <Badge variant="danger">超出范围</Badge>}
        </div>

        <p id={descId} className="m-0 mt-1 max-w-prose text-xs text-muted-foreground">
          {definition.description}
        </p>

        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <code className="break-all font-mono text-xs text-foreground/80">
            {definition.envVar}
          </code>
          {isOverridden ? (
            <span className="tabular-nums">
              部署默认：{defaultDisplay}
              {metadata.updated_at ? ` · 更新于 ${formatDateTimeZh(metadata.updated_at)}` : ""}
            </span>
          ) : (
            <span className="tabular-nums">
              生效范围：{metadata.effect || definition.fallbackEffect}
            </span>
          )}
        </div>

        {isOverridden && (
          <p className="m-0 mt-1 text-xs text-muted-foreground">
            生效说明：{metadata.effect || definition.fallbackEffect}
            {changed ? `（当前生效：${effectiveDisplay}）` : ""}
          </p>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-1.5">
        {definition.input === "boolean" ? (
          <div className="flex items-center justify-between gap-3 pt-0.5 md:justify-end">
            <span className="text-xs text-muted-foreground">
              {draft === true ? "已启用" : "已关闭"}
            </span>
            <Switch
              id={id}
              checked={draft === true}
              onCheckedChange={(checked) => onChange(checked)}
              aria-describedby={describedBy}
            />
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <Input
              id={id}
              type={definition.input === "integer" ? "number" : "text"}
              inputMode={
                definition.input === "bytes"
                  ? "decimal"
                  : definition.input === "string"
                    ? "url"
                    : "numeric"
              }
              value={typeof draft === "boolean" || draft == null ? "" : draft}
              onChange={(event) => onChange(event.target.value)}
              placeholder={definition.placeholder}
              aria-invalid={Boolean(error)}
              aria-describedby={describedBy}
              className={
                definition.input === "string"
                  ? "font-mono text-xs focus-visible:outline-2 focus-visible:outline-ring"
                  : "min-w-0 flex-1 font-sans tabular-nums focus-visible:outline-2 focus-visible:outline-ring md:w-44 md:flex-none"
              }
            />
            {unitBadge && (
              <span className="shrink-0 text-xs text-muted-foreground">{unitBadge}</span>
            )}
          </div>
        )}

        {error && (
          <p id={errorId} role="alert" className="m-0 text-xs text-status-danger">
            {error}
          </p>
        )}

        {!error && rangeText && (
          <p id={hintId} className="m-0 text-xs tabular-nums text-muted-foreground">
            {rangeText}
          </p>
        )}

        {canReset && (
          <div className="flex md:justify-end">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={`恢复「${definition.label}」为部署默认`}
              disabled={resetting}
              onClick={onRequestReset}
            >
              <RotateCcw aria-hidden="true" />
              {resetting ? "恢复中…" : "恢复部署默认"}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
