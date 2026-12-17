export function MediaEnhancementUnavailable() {
  return (
    <div
      role="status"
      className="pointer-events-none absolute top-2 right-2 z-local-5 bg-status-caution-soft px-2 py-1 text-xs text-status-caution"
    >
      画面增强暂不可用，已保留 Gamma 和 CLAHE 设置
    </div>
  );
}
