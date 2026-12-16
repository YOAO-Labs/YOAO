import { lazy, Suspense, useId, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";

import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import {
  PredictionImportWizard,
  type ImportTarget,
} from "@/components/predictions/PredictionImportWizard";
import { MaskFormatImportWizard } from "@/components/mask-formats/MaskFormatImportWizard";
import { PredictionPurgeModal } from "@/components/predictions/PredictionPurgeModal";
import type { ProjectResponse } from "@/api/projects";
import { maskFormatsApi } from "@/api/maskFormats";
import type { ProjectMenuRequest } from "./ProjectActionsPopup";

const ProjectActionsPopup = lazy(() => import("./ProjectActionsPopup"));

const ExportModal = lazy(() =>
  import("./ExportModal").then(({ ExportModal: Component }) => ({ default: Component })),
);

export function ProjectActionsMenu({
  project,
  canManage,
  onSettings,
  compact = false,
}: {
  project: ProjectResponse;
  canManage: boolean;
  onSettings?: () => void;
  compact?: boolean;
}) {
  const navigate = useNavigate();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const triggerId = useId();
  const menuId = `${triggerId}-menu`;
  const [menu, setMenu] = useState<ProjectMenuRequest | null>(null);
  const [importTarget, setImportTarget] = useState<ImportTarget | null>(null);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [formatRegistryState, setFormatRegistryState] = useState<
    "idle" | "loading" | "available" | "unavailable"
  >("idle");

  const settingsAction = canManage ? onSettings : undefined;
  const openDataManager = () => {
    navigate(`/projects/${project.id}/data-manager/overview`);
  };

  const loadImportCapability = async () => {
    if (!canManage || formatRegistryState !== "idle") return;
    setFormatRegistryState("loading");
    try {
      const formats = await maskFormatsApi.list(project.id, {
        direction: "import",
        target: "annotations",
      });
      setFormatRegistryState(
        formats.some(
          (format) =>
            format.import_capability != null &&
            format.import_capability.targets.includes("annotations"),
        )
          ? "available"
          : "unavailable",
      );
    } catch {
      setFormatRegistryState("unavailable");
    }
  };

  const openMenu = (request: ProjectMenuRequest) => {
    setMenu(request);
    void loadImportCapability();
  };

  return (
    <>
      {!settingsAction && !compact && (
        <Button
          size="sm"
          variant="ghost"
          onClick={(event) => {
            event.stopPropagation();
            openDataManager();
          }}
        >
          <Icon name="dataManager" size={12} />
          数据管理
        </Button>
      )}
      <Button
        ref={triggerRef}
        id={triggerId}
        size="sm"
        variant={settingsAction ? "ghost" : undefined}
        className={
          settingsAction
            ? "size-(--sc-ctrl-h-sm) px-0 text-muted-foreground has-[>svg]:px-0 aria-expanded:bg-accent aria-expanded:text-accent-foreground"
            : undefined
        }
        title="更多操作"
        aria-label={`${project.name}的更多操作`}
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        aria-controls={menu ? menuId : undefined}
        onClick={(event) => {
          event.stopPropagation();
          if (menu) setMenu(null);
          else openMenu({ anchor: event.currentTarget, focus: "first" });
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            openMenu({
              anchor: event.currentTarget,
              focus: event.key === "ArrowUp" ? "last" : "first",
            });
          } else if (event.key === "Escape" && menu) {
            setMenu(null);
          }
        }}
        onBlur={() => {
          if (menu && !document.getElementById(menuId)) setMenu(null);
        }}
      >
        <Icon name="more" size={11} />
      </Button>
      {menu && (
        <Suspense fallback={null}>
          <ProjectActionsPopup
            request={menu}
            menuId={menuId}
            projectId={project.id}
            canManage={canManage}
            canImportAnnotations={formatRegistryState === "available"}
            onSettings={settingsAction}
            onDataManager={settingsAction || compact ? openDataManager : undefined}
            onExport={() => setExportOpen(true)}
            onImport={setImportTarget}
            onPurge={() => setPurgeOpen(true)}
            onClose={() => setMenu(null)}
          />
        </Suspense>
      )}
      {exportOpen && (
        <Suspense fallback={null}>
          <ExportModal
            open
            onClose={() => setExportOpen(false)}
            returnFocusRef={triggerRef}
            projectId={project.id}
            projectDataType={project.data_type}
          />
        </Suspense>
      )}
      {(importTarget || purgeOpen) && (
        <ProjectActionModals
          projectId={project.id}
          importTarget={importTarget}
          setImportTarget={setImportTarget}
          purgeOpen={purgeOpen}
          setPurgeOpen={setPurgeOpen}
        />
      )}
    </>
  );
}

function ProjectActionModals({
  projectId,
  importTarget,
  setImportTarget,
  purgeOpen,
  setPurgeOpen,
}: {
  projectId: string;
  importTarget: ImportTarget | null;
  setImportTarget: Dispatch<SetStateAction<ImportTarget | null>>;
  purgeOpen: boolean;
  setPurgeOpen: Dispatch<SetStateAction<boolean>>;
}) {
  const qc = useQueryClient();
  const invalidateProjectData = () => {
    qc.invalidateQueries({ queryKey: ["projects"] });
    qc.invalidateQueries({ queryKey: ["project", projectId] });
    qc.invalidateQueries({ queryKey: ["project-stats"] });
    qc.invalidateQueries({ queryKey: ["dashboard"] });
  };

  return (
    <>
      {importTarget === "predictions" && (
        <PredictionImportWizard
          open
          key={importTarget}
          projectId={projectId}
          initialTarget={importTarget}
          onClose={() => setImportTarget(null)}
          onComplete={invalidateProjectData}
        />
      )}
      {importTarget === "annotations" && (
        <MaskFormatImportWizard
          open
          key={importTarget}
          projectId={projectId}
          onClose={() => setImportTarget(null)}
          onQueued={invalidateProjectData}
        />
      )}
      {purgeOpen && (
        <PredictionPurgeModal
          open
          projectId={projectId}
          onClose={() => setPurgeOpen(false)}
          onComplete={invalidateProjectData}
        />
      )}
    </>
  );
}
