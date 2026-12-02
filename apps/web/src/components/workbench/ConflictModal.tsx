import { lazy, Suspense } from "react";

const LazyConflictModalContent = lazy(() => import("./ConflictModalContent"));

interface ConflictModalProps {
  open: boolean;
  onReload: () => void;
  onOverwrite: () => void;
  onClose: () => void;
}

export function ConflictModal(props: ConflictModalProps) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyConflictModalContent {...props} />
    </Suspense>
  );
}
