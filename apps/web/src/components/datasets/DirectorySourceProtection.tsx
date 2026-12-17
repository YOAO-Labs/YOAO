import { useId, useRef, useState } from "react";
import type {
  DatasetSourceOut,
  SourceExternalProtectionOut,
  SourceExternalProtectionUpdate,
} from "@/api/generated/types.gen";
import { ApiError } from "@/api/client";
import { datasetSourcesApi as api } from "@/api/datasetSources";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { InfoHint } from "@/components/ui/InfoHint";
import { Modal } from "@/components/ui/Modal";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { useSessionGuard } from "@/hooks/useSessionGuard";
import { verifiedContentError } from "@/hooks/useVerifiedImage";
import { formatDateTimeZh } from "@/pages/Datasets/datasetPresentation";

const methods = {
  external_backup: "外部备份恢复",
  reacquire: "上游重新获取",
  unrecoverable: "无恢复方案",
  unknown: "尚未确认",
};
const field =
  "h-(--sc-ctrl-h-md) w-full min-w-0 rounded-md border border-input bg-card px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground aria-invalid:border-status-danger";
const labelClass = "block text-xs font-medium text-muted-foreground";

export function ExternalProtectionSummary({
  value,
}: {
  value?: SourceExternalProtectionOut | null;
}) {
  if (!value) {
    return <p className="text-xs text-muted-foreground">尚未登记责任方和恢复方式。</p>;
  }
  return (
    <div className="min-w-0 space-y-1 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="break-words font-medium">责任方：{value.responsible_party}</span>
        <Badge
          variant={value.recovery_method === "unrecoverable" ? "warning" : "outline"}
          dot={value.recovery_method === "unrecoverable"}
        >
          {methods[value.recovery_method]}（已声明）
        </Badge>
      </div>
      <p className="break-words text-xs tabular-nums text-muted-foreground">
        内部编号：{value.recovery_reference ?? "未填写"} · 更新于{" "}
        {formatDateTimeZh(value.recorded_at)}
      </p>
    </div>
  );
}

export function DirectorySourceProtection({
  source,
  onSaved,
}: {
  source: DatasetSourceOut;
  onSaved: () => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <section aria-label="来源原件保护责任" className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h3 className="text-sm font-semibold">来源原件保护责任</h3>
          <InfoHint
            kind="help"
            label="查看保护责任说明"
            content="由责任方保护来源原件。引用索引、缓存和责任声明都不能证明外部原件已备份或可恢复。"
          />
        </div>
        <Button ref={trigger} size="sm" onClick={() => setOpen(true)}>
          {source.external_protection ? "编辑保护责任" : "登记保护责任"}
        </Button>
      </div>
      <ExternalProtectionSummary value={source.external_protection} />
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="来源原件保护责任"
        returnFocusRef={trigger}
      >
        {open && (
          <ProtectionEditor source={source} onSaved={onSaved} onClose={() => setOpen(false)} />
        )}
      </Modal>
    </section>
  );
}

function ProtectionEditor({
  source,
  onSaved,
  onClose,
}: {
  source: DatasetSourceOut;
  onSaved: () => Promise<unknown>;
  onClose: () => void;
}) {
  const hint = useId();
  const partyRef = useRef<HTMLInputElement>(null);
  const methodRef = useRef<HTMLSelectElement>(null);
  const capture = useSessionGuard();
  const [revision, setRevision] = useState(source.external_protection?.revision ?? 0);
  const [party, setParty] = useState(source.external_protection?.responsible_party ?? "");
  const [method, setMethod] = useState<SourceExternalProtectionUpdate["recovery_method"] | "">(
    source.external_protection?.recovery_method ?? "",
  );
  const [reference, setReference] = useState(source.external_protection?.recovery_reference ?? "");
  const [partyError, setPartyError] = useState("");
  const [methodError, setMethodError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);

  const reload = async () => {
    const current = capture();
    setBusy(true);
    try {
      const fresh = await api.source(source.id);
      if (!current()) return;
      setRevision(fresh.external_protection?.revision ?? 0);
      setParty(fresh.external_protection?.responsible_party ?? "");
      setMethod(fresh.external_protection?.recovery_method ?? "");
      setReference(fresh.external_protection?.recovery_reference ?? "");
      setConflict(false);
      setError("");
    } catch (failure) {
      if (current()) setError(verifiedContentError(failure));
    } finally {
      if (current()) setBusy(false);
    }
  };

  return (
    <form
      noValidate
      className="space-y-4 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || conflict) return;
        if (!party.trim()) {
          setPartyError("请填写责任方名称");
          partyRef.current?.focus();
          return;
        }
        if (!method) {
          setMethodError("请选择恢复方式");
          methodRef.current?.focus();
          return;
        }
        const current = capture();
        setPartyError("");
        setMethodError("");
        setBusy(true);
        setError("");
        void api
          .updateProtection(source.id, {
            expected_revision: revision,
            responsible_party: party.trim(),
            recovery_method: method,
            recovery_reference: reference.trim() || null,
          })
          .then(async () => {
            await onSaved();
            if (current()) onClose();
          })
          .catch((failure: unknown) => {
            if (!current()) return;
            if (failure instanceof ApiError && failure.status === 409) {
              setConflict(true);
              setError("保护责任已更新，请载入最新记录后重新核对。");
            } else setError(verifiedContentError(failure));
          })
          .finally(() => {
            if (current()) setBusy(false);
          });
      }}
    >
      <p className="text-xs leading-relaxed text-muted-foreground">
        为「{source.name}」登记责任。记录不会修改源文件、扫描规则或已有任务。
      </p>
      <div className="space-y-1.5">
        <label htmlFor={`${hint}-party`} className={labelClass}>
          责任方
        </label>
        <input
          ref={partyRef}
          id={`${hint}-party`}
          className={field}
          maxLength={100}
          value={party}
          disabled={busy}
          aria-invalid={Boolean(partyError) || undefined}
          aria-describedby={partyError ? `${hint}-party-err` : undefined}
          onChange={(event) => {
            setParty(event.target.value);
            if (partyError) setPartyError("");
          }}
        />
        {partyError && (
          <p id={`${hint}-party-err`} role="alert" className="text-xs text-status-danger">
            {partyError}
          </p>
        )}
      </div>
      <div className="space-y-1.5">
        <label htmlFor={`${hint}-method-select`} className={labelClass}>
          恢复方式
        </label>
        <NativeSelect
          ref={methodRef}
          id={`${hint}-method-select`}
          wrapperClassName="w-full"
          aria-describedby={methodError ? `${hint}-method-err ${hint}-method` : `${hint}-method`}
          aria-invalid={Boolean(methodError) || undefined}
          value={method}
          disabled={busy}
          onChange={(event) => {
            setMethod(event.target.value as typeof method);
            if (methodError) setMethodError("");
          }}
        >
          <option value="" disabled hidden>
            选择恢复方式…
          </option>
          {Object.entries(methods).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </NativeSelect>
        {methodError && (
          <p id={`${hint}-method-err`} role="alert" className="text-xs text-status-danger">
            {methodError}
          </p>
        )}
        <p id={`${hint}-method`} className="text-xs leading-relaxed text-muted-foreground">
          选择责任方当前声明的恢复方式；这不是平台的备份验证结果。
        </p>
      </div>
      <div className="space-y-1.5">
        <label htmlFor={`${hint}-ref`} className={labelClass}>
          内部参考编号（可选）
        </label>
        <input
          id={`${hint}-ref`}
          className={field}
          maxLength={100}
          pattern="[A-Za-z0-9_.:\-]+"
          value={reference}
          disabled={busy}
          aria-describedby={`${hint}-reference`}
          onChange={(event) => setReference(event.target.value)}
        />
        <p id={`${hint}-reference`} className="text-xs leading-relaxed text-muted-foreground">
          填写内部恢复说明或工单编号，仅用字母、数字及 . _ : -，不要填写路径、链接或凭据。
        </p>
      </div>
      {error && (
        <p role="alert" className="text-xs text-status-danger">
          {error}
        </p>
      )}
      {conflict && (
        <Button type="button" size="sm" disabled={busy} onClick={() => void reload()}>
          载入最新记录
        </Button>
      )}
      <div className="flex flex-wrap justify-end gap-2 pt-2">
        <Button type="button" size="sm" onClick={onClose}>
          取消
        </Button>
        <Button type="submit" size="sm" variant="primary" disabled={busy || conflict}>
          {busy ? "正在保存…" : "保存责任声明"}
        </Button>
      </div>
    </form>
  );
}
