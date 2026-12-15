import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useLayoutEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  createMenuController,
  Menu,
  MenuContent,
  MenuItem,
  MenuItemIcon,
  MenuSeparator,
} from "@ui-sdk/react/menu";

import type { ImportTarget } from "@/components/predictions/PredictionImportWizard";
import { Icon, type IconName } from "@/components/ui/Icon";

export interface ProjectMenuRequest {
  anchor: HTMLButtonElement;
  focus: "first" | "last";
}

function Action({
  icon,
  children,
  onSelect,
}: {
  icon: IconName;
  children: string;
  onSelect: () => void;
}) {
  return (
    <MenuItem
      label={children}
      onSelect={onSelect}
      className="flex min-h-(--sc-ctrl-h-sm) cursor-pointer items-center gap-2 rounded-sm px-(--sc-ctrl-px-sm) py-1 text-left text-sm font-normal text-popover-foreground data-highlighted:bg-accent data-highlighted:text-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
    >
      <MenuItemIcon>
        <Icon name={icon} size={13} />
      </MenuItemIcon>
      {children}
    </MenuItem>
  );
}

export default function ProjectActionsPopup({
  request,
  menuId,
  projectId,
  canManage,
  canImportAnnotations,
  onSettings,
  onDataManager,
  onExport,
  onImport,
  onPurge,
  onClose,
}: {
  request: ProjectMenuRequest;
  menuId: string;
  projectId: string;
  canManage: boolean;
  canImportAnnotations: boolean;
  onSettings?: () => void;
  onDataManager?: () => void;
  onExport: () => void;
  onImport: (target: ImportTarget) => void;
  onPurge: () => void;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const [menu] = useState(() => createMenuController());
  useLayoutEffect(() => {
    void menu.open(request);
  }, [menu, request]);

  return (
    <Menu
      controller={menu}
      modal={false}
      onOpenChange={(open, details) => {
        if (open) return;
        const target = details.event?.target;
        if (
          (details.reason === "outside-press" || details.reason === "focus-out") &&
          target instanceof Node &&
          request.anchor.contains(target)
        ) {
          details.cancel();
        } else {
          onClose();
        }
      }}
    >
      <MenuContent
        render={<ScrollArea />}
        id={menuId}
        aria-labelledby={request.anchor.id}
        align="end"
        sideOffset={4}
        collisionPadding={8}
        finalFocus={request.anchor}
        className="z-popover max-h-[var(--available-height)] min-w-[180px] overflow-y-auto overscroll-contain rounded-md border border-border bg-popover p-1 shadow-md outline-none"
      >
        {onSettings && (
          <Action icon="settings" onSelect={onSettings}>
            项目设置
          </Action>
        )}
        {onDataManager && (
          <Action icon="dataManager" onSelect={onDataManager}>
            数据管理
          </Action>
        )}
        {(onSettings || onDataManager) && <MenuSeparator className="my-1 h-px bg-border" />}
        <Action icon="download" onSelect={onExport}>
          导出标注数据
        </Action>
        {canManage && (
          <>
            <Action
              icon="users"
              onSelect={() => navigate(`/projects/${projectId}/data-manager/members`)}
            >
              成员绩效
            </Action>
            <Action
              icon="db"
              onSelect={() => navigate(`/projects/${projectId}/learning/experiments`)}
            >
              在线学习
            </Action>
            <MenuSeparator className="my-1 h-px bg-border" />
            <Action icon="copy" onSelect={() => navigate(`/dashboard?new=1&from=${projectId}`)}>
              复制项目配置
            </Action>
            <MenuSeparator className="my-1 h-px bg-border" />
            <Action icon="upload" onSelect={() => onImport("predictions")}>
              导入预测
            </Action>
            <Action icon="trash" onSelect={onPurge}>
              清理预测
            </Action>
            {canImportAnnotations && (
              <Action icon="upload" onSelect={() => onImport("annotations")}>
                导入标注
              </Action>
            )}
          </>
        )}
      </MenuContent>
    </Menu>
  );
}
