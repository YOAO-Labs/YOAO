import { Page, PageHeader } from "@/components/layout/Page";
import { NotificationPreferencesPanel } from "@/components/notifications/NotificationPreferencesPanel";

export function SettingsNotificationsPage() {
  return (
    <Page width="form">
      <PageHeader title="通知偏好" description="管理站内、邮件与外部通知渠道的接收规则。" />
      <NotificationPreferencesPanel />
    </Page>
  );
}
