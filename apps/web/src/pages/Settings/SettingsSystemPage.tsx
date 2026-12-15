import { useState } from "react";
import { Navigate } from "react-router-dom";
import { Page, PageHeader } from "@/components/layout/Page";
import { usePermissions } from "@/hooks/usePermissions";
import { useUnsavedSettingsGuard } from "@/hooks/useUnsavedSettingsGuard";
import { useAuthStore } from "@/stores/authStore";
import { SystemSettingsSection } from "./SystemSettingsSection";

export function SettingsSystemPage() {
  const { role } = usePermissions();
  const currentUserId = useAuthStore((state) => state.user?.id);
  const [systemDirty, setSystemDirty] = useState(false);
  useUnsavedSettingsGuard(systemDirty, "系统设置有未保存修改，确定离开吗？");

  if (role !== "super_admin") {
    return <Navigate replace to="/settings/profile" />;
  }

  return (
    <Page>
      <PageHeader
        title="高级设置"
        description="管理平台运行参数、出网白名单、模型运维与部署基线。"
      />
      <SystemSettingsSection key={currentUserId} onDirtyChange={setSystemDirty} />
    </Page>
  );
}
