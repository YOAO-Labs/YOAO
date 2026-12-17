import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";

import { usePermissions } from "@/hooks/usePermissions";
import { useUrlFilterState } from "@/hooks/useUrlFilterState";
import { listStyles } from "@/components/ui/listStyles";
import { Badge } from "@/components/ui/Badge";
import type { InfoHintItem } from "@/components/ui/InfoHint";
import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";

import {
  MARKET_TAB_DEFAULTS,
  marketTabCodec,
  migrateLegacyCatalogUrl,
  type MarketTab,
} from "./marketUrlState";
import { RegisteredBackendsTab } from "./RegisteredBackendsTab";
import { RuntimeObservePanel } from "./RuntimeObservePanel";
import { ProtocolCatalogPanel } from "./ProtocolCatalogPanel";
import { ModelDirectoryPanel } from "./ModelDirectoryPanel";

const TAB_LABELS: Record<MarketTab, string> = {
  models: "模型目录",
  protocol: "协议能力",
  runtime: "运行时观测",
  registry: "注册管理",
};

const TAB_HINTS: Partial<Record<MarketTab, readonly InfoHintItem[]>> = {
  models: [
    {
      kind: "help",
      label: "查看模型目录说明",
      content: "同一系列型号合并展示；打开详情可选择具体规格、查看类别与可用状态，并进入项目使用。",
    },
  ],
  protocol: [
    {
      kind: "help",
      label: "查看协议能力说明",
      content: "先按任务了解适用输入与标注输出，再到模型目录选择具体型号。",
    },
    {
      kind: "caution",
      label: "查看协议支持边界",
      content: "协议支持范围不代表平台已有可运行的模型，实际可用状态以模型目录为准。",
    },
  ],
};

export function ModelMarketPage() {
  const [params, setParams] = useSearchParams();
  const [migrationNotice] = useState(
    () =>
      params.get("tab") === "catalog" &&
      Array.from(params.keys()).some((key) =>
        [
          "catalog_group",
          "catalog_view",
          "catalog_modality",
          "catalog_family",
          "catalog_infra",
        ].includes(key),
      ),
  );
  const navigate = useNavigate();
  const { role } = usePermissions();
  const isSuperAdmin = role === "super_admin";
  const { state, patch } = useUrlFilterState({
    codec: marketTabCodec,
    defaults: MARKET_TAB_DEFAULTS,
  });
  const activeTab: MarketTab = !isSuperAdmin && state.tab === "runtime" ? "models" : state.tab;
  const listTab = activeTab === "models" || activeTab === "protocol";
  const rawTab = params.get("tab");
  useEffect(() => {
    if (rawTab === "catalog") setParams(migrateLegacyCatalogUrl(params), { replace: true });
  }, [rawTab, params, setParams]);

  useEffect(() => {
    if (rawTab === "failed") {
      navigate("/ai-pre/jobs?status=failed", { replace: true });
    } else if (rawTab === "runtime") {
      navigate("/plugins?tab=governance", { replace: true });
    }
  }, [rawTab, navigate]);

  useEffect(() => {
    if (
      rawTab !== null &&
      rawTab !== "failed" &&
      rawTab !== "runtime" &&
      rawTab !== "catalog" &&
      rawTab !== activeTab
    ) {
      patch({ tab: activeTab });
    }
  }, [rawTab, activeTab, patch]);

  return (
    <Page layout="fill">
      <PageHeader
        title={NAV.modelMarket.label}
        meta={<Badge variant="outline">{TAB_LABELS[activeTab]}</Badge>}
        hints={TAB_HINTS[activeTab]}
      />

      {migrationNotice && (
        <p role="status" className="mb-3 text-xs text-muted-foreground">
          能力目录已拆分为协议能力和模型目录；原分组及卡片/列表显示设置已移除。
        </p>
      )}
      <div className={listTab ? listStyles.pane : "min-w-0 shrink-0"}>
        {activeTab === "models" && <ModelDirectoryPanel />}
        {activeTab === "protocol" && <ProtocolCatalogPanel />}
        {activeTab === "runtime" && <RuntimeObservePanel />}
        {activeTab === "registry" && <RegisteredBackendsTab />}
      </div>
    </Page>
  );
}
