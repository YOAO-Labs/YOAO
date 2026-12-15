import { useMemo, useState } from "react";
import type { ProjectRenderingConfig, ProjectResponse } from "@/api/projects";
import { PageSection } from "@/components/layout/PageSection";
import { useUpdateProject } from "@/hooks/useProjects";
import { useUnsavedSettingsGuard } from "@/hooks/useUnsavedSettingsGuard";
import { useUnsavedWarning } from "@/hooks/useUnsavedWarning";
import { RenderingConfigEditor } from "./RenderingConfigEditor";
import { SettingsSaveBar, type SaveBarStatus } from "./settingsPrimitives";

export function RenderingConfigSection({ project }: { project: ProjectResponse }) {
  const update = useUpdateProject(project.id);
  const confirmed = useMemo<ProjectRenderingConfig>(
    () => project.rendering_config ?? {},
    [project.rendering_config],
  );
  const [draft, setDraft] = useState<ProjectRenderingConfig>(confirmed);
  const [didSave, setDidSave] = useState(false);

  const dirty = JSON.stringify(draft) !== JSON.stringify(confirmed);
  useUnsavedWarning(dirty);
  useUnsavedSettingsGuard(dirty, "工作台规范有未保存修改，确定离开吗？");

  const handleChange = (next: ProjectRenderingConfig) => {
    setDraft(next);
    setDidSave(false);
    if (update.isError) update.reset();
  };

  const handleSave = () => {
    update.mutate(
      { rendering_config: draft },
      {
        onSuccess: () => setDidSave(true),
      },
    );
  };

  const handleDiscard = () => {
    setDraft(confirmed);
    setDidSave(false);
    update.reset();
  };

  const saveStatus: SaveBarStatus = update.isPending
    ? "saving"
    : update.isError
      ? "error"
      : dirty
        ? "dirty"
        : didSave
          ? "saved"
          : "idle";

  return (
    <div className="w-full min-w-0">
      <PageSection
        title="工作台规范（项目级覆盖）"
        description="统一覆盖本项目的默认工作台偏好。"
        hints={[
          {
            kind: "caution",
            label: "查看项目级覆盖优先级",
            content:
              "项目级覆盖优先于成员个人「标注偏好」，也可锁定 3D 新框尺寸、关键帧复制策略和 AI 追踪默认模型。",
          },
        ]}
      >
        <RenderingConfigEditor value={draft} onChange={handleChange} disabled={update.isPending} />
      </PageSection>

      <SettingsSaveBar
        status={saveStatus}
        errorMessage={update.isError ? update.error.message : undefined}
        onSave={handleSave}
        onRetry={handleSave}
        onDiscard={handleDiscard}
      />
    </div>
  );
}
