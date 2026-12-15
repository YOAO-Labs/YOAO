import { Page, PageHeader } from "@/components/layout/Page";
import { listStyles } from "@/components/ui/listStyles";
import { ApiKeysPanel } from "@/components/users/ApiKeysPanel";

export function SettingsApiKeysPage() {
  return (
    <Page layout="fill">
      <PageHeader title="API 密钥" description="创建和管理用于 SDK 与自动化的个人访问密钥。" />
      <section className={listStyles.pane}>
        <ApiKeysPanel active />
      </section>
    </Page>
  );
}
