import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";

import { usePermissions } from "@/hooks/usePermissions";
import { useUrlFilterState } from "@/hooks/useUrlFilterState";
import { listStyles } from "@/components/ui/listStyles";
import { Tabs, TabsPanel } from "@ui-sdk/react/tabs";
import { Page, PageHeader } from "@/components/layout/Page";
import { PageTabsList, PageTab } from "@/components/layout/PageTabs";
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

const TABS: { key: MarketTab; label: string; icon: "layers" | "activity" | "bot" }[] = [
  { key: "models", label: "模型目录", icon: "bot" },
  { key: "protocol", label: "协议能力", icon: "layers" },
  { key: "runtime", label: "运行时观测", icon: "activity" },
  { key: "registry", label: "注册管理", icon: "bot" },
];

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
    }
  }, [rawTab, navigate]);

  useEffect(() => {
    if (rawTab !== null && rawTab !== "failed" && rawTab !== "catalog" && rawTab !== activeTab) {
      patch({ tab: activeTab });
    }
  }, [rawTab, activeTab, patch]);

  return (
    <Page layout={listTab ? "fill" : "flow"}>
      <PageHeader
        title={NAV.modelMarket.label}
        description="查找模型、了解协议能力，或管理模型服务与运行状态。"
      />

      {migrationNotice && (
        <p role="status" className="mb-3 text-xs text-muted-foreground">
          能力目录已拆分为协议能力和模型目录；原分组及卡片/列表显示设置已移除。
        </p>
      )}
      <Tabs
        className={listTab ? listStyles.pane : undefined}
        value={activeTab}
        activation="manual"
        onValueChange={(value) => {
          if (value !== null) patch({ tab: value as MarketTab }, { replace: false });
        }}
      >
        <PageTabsList aria-label="模型市场视图">
          {TABS.filter((tab) => isSuperAdmin || tab.key !== "runtime").map((tab) => (
            <PageTab key={tab.key} value={tab.key} icon={tab.icon}>
              {tab.label}
            </PageTab>
          ))}
        </PageTabsList>
        <TabsPanel value="models" className={listStyles.pane}>
          <ModelDirectoryPanel />
        </TabsPanel>
        <TabsPanel value="protocol" className={listStyles.pane}>
          <ProtocolCatalogPanel />
        </TabsPanel>
        <TabsPanel value="runtime">
          <RuntimeObservePanel />
        </TabsPanel>
        <TabsPanel value="registry">
          <RegisteredBackendsTab />
        </TabsPanel>
      </Tabs>
    </Page>
  );
}
