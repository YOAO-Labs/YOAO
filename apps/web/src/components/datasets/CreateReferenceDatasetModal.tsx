import { useId, useRef, useState } from "react";
import { datasetsApi, type DatasetResponse } from "@/api/datasets";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";
import { verifiedContentError } from "@/hooks/useVerifiedImage";
import { DirectoryReferencePanel } from "./DirectoryReferencePanel";

type Props = { onClose: () => void; onCreated: (dataset: DatasetResponse) => void };

export function CreateReferenceDatasetModal(props: Props) {
  const revision = useSessionRevision();
  return <CreateReferenceDatasetModalOwner key={revision} {...props} />;
}

function CreateReferenceDatasetModalOwner({ onClose, onCreated }: Props) {
  const formId = useId();
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const capture = useSessionGuard();
  const [name, setName] = useState("");
  const [dataset, setDataset] = useState<DatasetResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [validationError, setValidationError] = useState("");
  const [error, setError] = useState("");

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (trimmed.length < 2) {
      setValidationError("请输入至少 2 个字符的数据集名称");
      inputRef.current?.focus();
      return;
    }
    const current = capture();
    setBusy(true);
    setValidationError("");
    setError("");
    void datasetsApi
      .create({ name: trimmed, data_type: "image" })
      .then((created) => {
        if (current()) {
          setDataset(created);
          onCreated(created);
        }
      })
      .catch((err) => {
        if (current()) setError(verifiedContentError(err));
      })
      .finally(() => {
        if (current()) setBusy(false);
      });
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="接入服务器目录"
      width={dataset ? 720 : 520}
      footer={
        dataset ? (
          <div className="flex justify-end">
            <Button size="sm" variant="primary" onClick={onClose}>
              进入来源与同步
            </Button>
          </div>
        ) : (
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" form={formId} size="sm" variant="primary" disabled={busy}>
              {busy ? "正在创建…" : "创建并配置目录"}
            </Button>
          </div>
        )
      }
    >
      {dataset ? (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            数据集「{dataset.name}」已创建。配置来源并登记图片后，可在项目关联中绑定使用。
          </p>
          <DirectoryReferencePanel datasetId={dataset.id} embedded />
        </div>
      ) : (
        <form id={formId} noValidate className="space-y-4" onSubmit={handleSubmit}>
          <p className="text-sm text-muted-foreground">
            从管理员已挂载并登记的存储位置接入图片并保留原图位置；本地文件夹请使用「新建数据集」上传。
          </p>
          <div className="space-y-1.5">
            <label htmlFor={inputId} className="block text-xs font-medium text-muted-foreground">
              数据集名称
            </label>
            <input
              ref={inputRef}
              id={inputId}
              className="h-(--sc-ctrl-h-md) w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground placeholder:text-muted-foreground aria-invalid:border-status-danger"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (validationError) setValidationError("");
              }}
              placeholder="例如 路口监控图像集"
              minLength={2}
              maxLength={60}
              aria-invalid={Boolean(validationError) || undefined}
              aria-describedby={validationError ? `${errorId} ${hintId}` : hintId}
            />
            {validationError && (
              <p id={errorId} role="alert" className="text-xs text-status-danger">
                {validationError}
              </p>
            )}
            <p id={hintId} className="text-xs leading-relaxed text-muted-foreground">
              使用 2–60 个字符；创建后将进入目录来源配置。
            </p>
          </div>
          {error && (
            <p role="alert" className="text-xs text-status-danger">
              {error}
            </p>
          )}
        </form>
      )}
    </Modal>
  );
}
