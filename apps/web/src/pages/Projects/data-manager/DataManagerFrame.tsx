import type { ReactNode } from "react";

import { PageHeader } from "@/components/layout/Page";
import type { InfoHintItem } from "@/components/ui/InfoHint";

export function DataManagerFrame({
  title,
  projectName,
  projectDisplayId,
  hints,
  headerAction,
  children,
}: {
  title: string;
  projectName: string;
  projectDisplayId: string;
  hints?: readonly InfoHintItem[];
  headerAction?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <p className="mb-1 text-xs wrap-anywhere text-muted-foreground lg:hidden">{projectName}</p>
      <PageHeader
        title={title}
        hints={hints}
        meta={<span className="font-mono text-xs text-muted-foreground">{projectDisplayId}</span>}
        actions={headerAction}
      />
      <div className="flex min-h-0 flex-1 flex-col border-t border-border pt-3">{children}</div>
    </>
  );
}
