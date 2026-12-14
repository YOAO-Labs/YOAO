import { ClassEditor } from "@/pages/Projects/sections/ClassEditor";
import type { FormState, UnitBindingForm } from "../CreateProjectWizard";
import { ToolAnnotationModes } from "../ToolAnnotationModes";
import { UnitTabs } from "./UnitTabs";
import styles from "../CreateProjectWizard.module.css";

export function Step2ClassesPerUnit({
  form,
  setForm,
}: {
  form: FormState;
  setForm: React.Dispatch<React.SetStateAction<FormState>>;
}) {
  const activeBinding = form.unitBindings[form.activeUnit];
  const rows = activeBinding?.classRows ?? [];
  const patchBinding = (changes: Partial<UnitBindingForm>) => {
    setForm((s) => ({
      ...s,
      unitBindings: {
        ...s.unitBindings,
        [s.activeUnit]: { ...s.unitBindings[s.activeUnit]!, ...changes },
      },
    }));
  };
  return (
    <div className={styles.classesStep}>
      <div className={styles.sectionHint}>
        类别按工具单位独立配置。切换下方 Tab 给每个启用的工具单位单独维护类别。 强隔离:
        不同工具的同名类是独立记录, 可以同名不同色。
      </div>
      <UnitTabs form={form} setForm={setForm} />
      {form.dataType === "lidar" && activeBinding?.enabled && (
        <ToolAnnotationModes
          dataType={form.dataType}
          sceneMode={form.sceneMode}
          unit={form.activeUnit}
          modes={activeBinding.videoModes}
          disabled={false}
          onChange={(videoModes) => patchBinding({ videoModes })}
        />
      )}
      {!activeBinding?.enabled ? (
        <div className={styles.sectionHint}>
          当前工具单位未启用。回到第 1 步「工具集」勾选后再来配置。
        </div>
      ) : (
        <ClassEditor
          key={form.activeUnit}
          className="min-h-0"
          value={rows}
          onChange={(classRows) => patchBinding({ classRows })}
          max={50}
          emptyHint="暂无类别（后续可在项目设置中添加）"
        />
      )}
    </div>
  );
}
