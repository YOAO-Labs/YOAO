import { Suspense, useState, type ReactNode } from "react";

export function DialogOpeningStatus() {
  return (
    <span role="status" data-modal="" data-open="" className="sr-only">
      正在打开对话框…
    </span>
  );
}

export function AfterFirstOpen({ open, children }: { open: boolean; children: ReactNode }) {
  const [opened, setOpened] = useState(open);
  if (!opened) {
    if (!open) return null;
    setOpened(true);
  }
  return <Suspense fallback={open && <DialogOpeningStatus />}>{children}</Suspense>;
}
