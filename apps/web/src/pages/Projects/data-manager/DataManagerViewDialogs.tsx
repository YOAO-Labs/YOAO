import { useEffect, useId, useRef, useState } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/shadcn/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/shadcn/ui/dialog";
import { Input } from "@/components/shadcn/ui/input";
import { Button } from "@/components/ui/Button";
import { DM_SELECT_CLASS } from "./dataManagerLabels";

export function DataManagerSaveViewDialog({
  open,
  onOpenChange,
  title,
  description = "保存当前搜索、筛选、排序和显示列。",
  name,
  onNameChange,
  visibility,
  onVisibilityChange,
  canManageProject,
  filterReady,
  isPending,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  name: string;
  onNameChange: (value: string) => void;
  visibility: "private" | "project";
  onVisibilityChange: (value: "private" | "project") => void;
  canManageProject: boolean;
  filterReady: boolean;
  isPending: boolean;
  onSave: () => void | Promise<void>;
}) {
  const [nameError, setNameError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const errorId = useId();

  useEffect(() => {
    if (!open) setNameError(null);
  }, [open]);

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) {
      setNameError("请输入视图名称");
      nameInputRef.current?.focus();
      return;
    }
    if (!filterReady) {
      setNameError("当前存在未完成或无效的筛选条件，请先修正后再保存");
      return;
    }
    setNameError(null);
    void onSave();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={handleSubmit} noValidate>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="my-4 flex flex-col gap-3">
            <label className="flex flex-col gap-1.5 text-sm">
              视图名称
              <Input
                ref={nameInputRef}
                value={name}
                aria-invalid={Boolean(nameError)}
                aria-describedby={nameError ? errorId : undefined}
                onChange={(event) => {
                  onNameChange(event.target.value);
                  if (nameError && event.target.value.trim()) setNameError(null);
                }}
                autoFocus
              />
              {nameError && (
                <span id={errorId} role="alert" className="text-xs text-status-danger">
                  {nameError}
                </span>
              )}
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              可见性
              <select
                className={DM_SELECT_CLASS}
                value={visibility}
                onChange={(event) =>
                  onVisibilityChange(event.target.value as "private" | "project")
                }
              >
                <option value="private">仅自己</option>
                {canManageProject && <option value="project">项目共享</option>}
              </select>
            </label>
          </div>
          <DialogFooter>
            <Button type="button" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={isPending}>
              保存
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function DataManagerDiscardViewDialog({
  open,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>放弃未保存的视图修改？</AlertDialogTitle>
          <AlertDialogDescription>
            当前搜索、筛选、排序或显示列尚未保存。切换视图会丢弃这些修改。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>继续编辑</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>放弃并切换</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function DataManagerDeleteViewDialog({
  open,
  viewName,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  viewName: string | undefined;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void | Promise<void>;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>删除视图「{viewName ?? ""}」？</AlertDialogTitle>
          <AlertDialogDescription>
            仅删除该视图的筛选、排序与列配置，不会删除项目中的任何任务、对象或轨迹。此操作无法撤销。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => {
              void onConfirm();
            }}
          >
            删除视图
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
