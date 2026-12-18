import { useId } from "react";
import { classSourceLabel } from "@/api/modelCatalog";
import { NativeSelect } from "@/components/ui/NativeSelect";
import type { PreannotateConfig } from "./usePreannotateConfig";
import styles from "./ProjectDetailPanel.module.css";

const CATALOG_TASK_LABELS: Record<string, string> = {
  detect: "检测",
  segment: "分割",
  pose: "关键点",
  obb: "旋转框",
};

export function CatalogModelSelect({ cfg }: { cfg: PreannotateConfig }) {
  const id = useId();
  const hintId = useId();
  if (cfg.isVideoProject) return null;
  const release = cfg.catalogQ?.data?.current_release;
  const current = cfg.catalogModels?.find((entry) => entry.id === release?.entry_id);
  return (
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>
        项目模型目录
      </label>
      <NativeSelect
        id={id}
        size="sm"
        wrapperClassName="w-full"
        aria-describedby={cfg.selectedCatalogEntry ? hintId : undefined}
        value={cfg.selectedCatalogId ?? ""}
        onChange={(event) => cfg.setCatalogModel(event.target.value)}
      >
        <option value="">模型服务直连</option>
        {current && <option value="project-release">项目当前发布 · {current.name}</option>}
        {cfg.catalogModels?.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.name}（{CATALOG_TASK_LABELS[entry.task] ?? entry.task}）
          </option>
        ))}
      </NativeSelect>
      {cfg.catalogQ?.isError && (
        <p role="alert" className="text-xs text-status-danger">
          读取项目模型失败，请重试。
        </p>
      )}
      {cfg.catalogReason && (
        <p role="status" className="text-xs text-status-caution">
          {cfg.catalogReason}
        </p>
      )}
      {cfg.selectedCatalogEntry && (
        <p id={hintId} className="text-xs text-muted-foreground">
          {classSourceLabel(cfg.selectedCatalogEntry)} ·
          原生类别过滤使用此模型的索引；父框类别过滤使用项目类别。
        </p>
      )}
    </div>
  );
}
