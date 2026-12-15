import { Copy, Check } from "lucide-react";
import { useState } from "react";
import type { RuntimeBaselineGroup, RuntimeBaselineItem } from "@/api/settings";
import { Badge } from "@/components/ui/Badge";
import { InfoHint } from "@/components/ui/InfoHint";
import { Button } from "@/components/shadcn/ui/button";
import { useToastStore } from "@/components/ui/Toast";
import { formatRuntimeBaselineValue, RUNTIME_BASELINE_GROUP_META } from "./advancedSettingsCatalog";

const GROUP_ORDER: readonly RuntimeBaselineGroup[] = [
  "core",
  "security",
  "gpu_routing",
  "inference_training",
  "video",
  "imaging_masks",
  "audit_workers",
];

interface RuntimeBaselinePanelProps {
  items: RuntimeBaselineItem[];
  search?: string;
}

export function RuntimeBaselinePanel({ items, search = "" }: RuntimeBaselinePanelProps) {
  const pushToast = useToastStore((state) => state.push);
  const [copiedEnv, setCopiedEnv] = useState<string | null>(null);

  const needle = search.trim().toLocaleLowerCase();
  const filtered = needle
    ? items.filter((item) =>
        [
          item.label,
          item.key,
          item.env_var,
          item.description,
          RUNTIME_BASELINE_GROUP_META[item.group]?.label,
          formatRuntimeBaselineValue(item),
        ]
          .filter(Boolean)
          .join(" ")
          .toLocaleLowerCase()
          .includes(needle),
      )
    : items;

  const copyEnvVar = async (envVar: string) => {
    try {
      await navigator.clipboard.writeText(envVar);
      setCopiedEnv(envVar);
      pushToast({ msg: `已复制 ${envVar}`, kind: "success" });
      window.setTimeout(() => {
        setCopiedEnv((current) => (current === envVar ? null : current));
      }, 1600);
    } catch {
      pushToast({ msg: "无法访问剪贴板，请手动复制环境变量名", kind: "warning" });
    }
  };

  if (filtered.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-6">
      {!needle && (
        <div className="border-b border-border pb-4">
          <div className="flex items-center gap-1.5">
            <h2 className="m-0 text-sm font-semibold text-foreground">部署基线参数（只读）</h2>
            <InfoHint
              kind="caution"
              label="查看部署基线只读说明"
              content="进程拓扑、对象切块布局、安全密钥与队列绑定仅支持通过环境变量与部署编排调整；此处仅展示非敏感有效值，不包含密钥明文。"
            />
          </div>
          <p className="m-0 mt-1 max-w-prose text-xs text-muted-foreground">
            只读参数，仅支持通过环境变量与部署编排调整。
          </p>
        </div>
      )}

      {GROUP_ORDER.map((groupKey) => {
        const groupItems = filtered.filter((item) => item.group === groupKey);
        if (groupItems.length === 0) return null;
        const meta = RUNTIME_BASELINE_GROUP_META[groupKey];
        return (
          <section
            key={groupKey}
            aria-labelledby={`baseline-group-${groupKey}`}
            className="flex flex-col gap-2"
          >
            <div className="flex items-center gap-1.5">
              <h3
                id={`baseline-group-${groupKey}`}
                className="m-0 text-sm font-semibold text-foreground"
              >
                {meta.label}
              </h3>
              <InfoHint kind="help" label={`查看${meta.label}说明`} content={meta.description} />
            </div>
            <div className="overflow-x-auto border-y border-border">
              <table className="w-full min-w-[540px] border-collapse text-start text-sm">
                <thead>
                  <tr className="border-b border-border text-xs font-medium text-muted-foreground">
                    <th scope="col" className="py-2 pe-4 text-start font-medium">
                      参数与说明
                    </th>
                    <th scope="col" className="py-2 pe-4 text-start font-medium">
                      环境变量
                    </th>
                    <th scope="col" className="py-2 text-end font-medium">
                      当前值
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {groupItems.map((item) => {
                    const isBool = typeof item.value === "boolean";
                    const formatted = formatRuntimeBaselineValue(item);
                    const isCopied = copiedEnv === item.env_var;
                    return (
                      <tr key={item.key} className="align-top">
                        <td className="py-2.5 pe-4">
                          <div className="font-medium text-foreground">{item.label}</div>
                          <div className="mt-0.5 max-w-prose text-xs text-muted-foreground">
                            {item.description}
                          </div>
                        </td>
                        <td className="py-2.5 pe-4 whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <code className="font-mono text-xs text-foreground/85">
                              {item.env_var}
                            </code>
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              aria-label={`复制环境变量 ${item.env_var}`}
                              onClick={() => void copyEnvVar(item.env_var)}
                            >
                              {isCopied ? (
                                <Check aria-hidden="true" className="text-status-positive" />
                              ) : (
                                <Copy aria-hidden="true" />
                              )}
                            </Button>
                          </div>
                        </td>
                        <td className="py-2.5 text-end whitespace-nowrap">
                          {isBool ? (
                            <Badge
                              variant={
                                item.value
                                  ? "success"
                                  : item.key.endsWith("_configured")
                                    ? "warning"
                                    : "outline"
                              }
                              dot
                            >
                              {formatted}
                            </Badge>
                          ) : (
                            <span
                              className={
                                typeof item.value === "number"
                                  ? "font-sans text-sm font-medium tabular-nums text-foreground"
                                  : "font-mono text-xs text-foreground"
                              }
                            >
                              {formatted}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
    </div>
  );
}
