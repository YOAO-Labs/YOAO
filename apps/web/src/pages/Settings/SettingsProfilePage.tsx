import { useState, useRef, lazy, Suspense, type ReactNode } from "react";
import { clsx } from "clsx";
import { Page, PageHeader } from "@/components/layout/Page";
import { Input } from "@/components/shadcn/ui/input";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { useToastStore } from "@/components/ui/Toast";
import { UserAvatar } from "@/components/ui/UserAvatar";
import { ROLE_LABELS } from "@/constants/roles";
import { useLogoutAll } from "@/hooks/useAuth";
import {
  useCancelDeactivation,
  useChangePassword,
  useClearAvatar,
  useRequestDeactivation,
  useSetAvatarRef,
  useUpdateProfile,
  useUploadAvatar,
} from "@/hooks/useMe";
import { useAuthStore } from "@/stores/authStore";
import type { UserRole } from "@/types";
import { getPasswordValidationErrors, isPasswordStrong } from "@/utils/password";
import { LogoutButton } from "./LogoutButton";

const AvatarPickerDialog = lazy(() =>
  import("@/components/users/AvatarPickerDialog").then((module) => ({
    default: module.AvatarPickerDialog,
  })),
);

const LABEL_CLASS = "mb-1.5 block text-xs font-medium text-muted-foreground";
const ROW_GRID_CLASS =
  "grid grid-cols-1 items-start gap-x-8 gap-y-4 py-5 md:grid-cols-[minmax(0,1fr)_minmax(280px,420px)]";

const AVATAR_ACCEPT = "image/png,image/jpeg,image/webp";
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const AVATAR_DECLARED_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "",
  "application/octet-stream",
]);

export function SettingsProfilePage() {
  return (
    <Page width="form">
      <PageHeader title="个人资料" description="管理个人姓名、头像、密码与登录会话。" />
      <ProfileSection />
    </Page>
  );
}

function SplitSection({
  title,
  description,
  tone = "default",
  children,
}: {
  title: string;
  description: string;
  tone?: "default" | "danger";
  children: ReactNode;
}) {
  return (
    <section className={ROW_GRID_CLASS}>
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <h2
            className={clsx(
              "m-0 text-sm font-semibold",
              tone === "danger" ? "text-status-danger" : "text-foreground",
            )}
          >
            {title}
          </h2>
          {tone === "danger" && <Icon name="warning" size={14} className="text-status-danger" />}
        </div>
        <p className="mt-1 max-w-prose text-xs leading-relaxed text-muted-foreground">
          {description}
        </p>
      </div>
      <div className="flex min-w-0 flex-col gap-4">{children}</div>
    </section>
  );
}

function ProfileSection() {
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const pushToast = useToastStore((s) => s.push);
  const updateProfile = useUpdateProfile();
  const changePwd = useChangePassword();

  const [name, setName] = useState(user?.name ?? "");
  const [oldPwd, setOldPwd] = useState("");
  const [newPwd, setNewPwd] = useState("");
  const [newPwd2, setNewPwd2] = useState("");
  if (!user) return null;

  const submitName = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || name === user.name) return;
    updateProfile.mutate(
      { name: name.trim() },
      { onSuccess: () => pushToast({ msg: "资料已更新", kind: "success" }) },
    );
  };

  const submitPwd = (e: React.FormEvent) => {
    e.preventDefault();
    if (!oldPwd || !isPasswordStrong(newPwd) || !newPwd2 || newPwd !== newPwd2) return;
    changePwd.mutate(
      { old_password: oldPwd, new_password: newPwd },
      {
        onSuccess: () => {
          pushToast({ msg: "密码已修改", kind: "success" });
          const latestUser = useAuthStore.getState().user;
          if (latestUser?.id === user.id) {
            setUser({ ...latestUser, password_admin_reset_at: null });
          }
          setOldPwd("");
          setNewPwd("");
          setNewPwd2("");
        },
      },
    );
  };

  const passwordsMatch = newPwd === newPwd2;
  const passwordValid = isPasswordStrong(newPwd);
  const showPasswordMismatch = newPwd2.length > 0 && !passwordsMatch;
  const requiresPasswordChange = Boolean(user.password_admin_reset_at);

  return (
    <div className="divide-y divide-border border-t border-border">
      <SplitSection
        title="基本资料"
        description="更新头像与显示名称；邮箱、角色与数据组由管理员统一维护。"
      >
        <AvatarField />
        <form onSubmit={submitName} className="flex flex-col gap-3.5 border-t border-border pt-4">
          <ReadOnly label="邮箱" value={user.email} mono />
          <ReadOnly label="角色" value={ROLE_LABELS[user.role as UserRole] ?? user.role} />
          {user.group_name && <ReadOnly label="数据组" value={user.group_name} />}
          <Field label="姓名">
            <Input
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={100}
            />
          </Field>
          {updateProfile.isError && <ErrorBanner msg={(updateProfile.error as Error).message} />}
          <div className="flex justify-end">
            <Button
              type="submit"
              variant="primary"
              disabled={!name.trim() || name === user.name || updateProfile.isPending}
            >
              {updateProfile.isPending ? "保存中..." : "保存"}
            </Button>
          </div>
        </form>
      </SplitSection>

      <SplitSection
        title={requiresPasswordChange ? "请先修改密码" : "修改密码"}
        description="新密码至少 8 位，需同时包含大小写字母与数字。"
      >
        <form onSubmit={submitPwd} className="flex flex-col gap-3.5">
          {requiresPasswordChange && (
            <div
              role="alert"
              className="border-l-2 border-status-caution px-3 py-2 text-sm text-foreground"
            >
              管理员为你生成了临时密码，请先设置个人密码。
            </div>
          )}
          <Field label="原密码">
            <Input
              required
              type="password"
              value={oldPwd}
              onChange={(e) => setOldPwd(e.target.value)}
            />
          </Field>
          <Field label="新密码">
            <Input
              required
              type="password"
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
              minLength={8}
              maxLength={128}
            />
            {newPwd && !passwordValid && (
              <div className="mt-1 text-xs text-status-danger">
                还需：{getPasswordValidationErrors(newPwd).join("、")}
              </div>
            )}
          </Field>
          <Field label="再次输入新密码">
            <Input
              required
              type="password"
              value={newPwd2}
              onChange={(e) => setNewPwd2(e.target.value)}
              aria-invalid={showPasswordMismatch || undefined}
            />
            {showPasswordMismatch && (
              <div className="mt-1 text-xs text-status-danger">两次密码不一致</div>
            )}
          </Field>
          {changePwd.isError && <ErrorBanner msg={(changePwd.error as Error).message} />}
          <div className="flex justify-end">
            <Button
              type="submit"
              variant="primary"
              disabled={
                !oldPwd || !passwordValid || !newPwd2 || !passwordsMatch || changePwd.isPending
              }
            >
              {changePwd.isPending ? "提交中..." : "修改密码"}
            </Button>
          </div>
        </form>
      </SplitSection>

      <SecuritySessionsSection />
      <DangerZoneSection />
    </div>
  );
}

function SecuritySessionsSection() {
  const logoutAllMut = useLogoutAll();
  const pushToast = useToastStore((s) => s.push);

  const logoutOtherDevices = () => {
    logoutAllMut.mutate(undefined, {
      onSuccess: () =>
        pushToast({ msg: "已退出其他设备", sub: "当前设备仍保持登录", kind: "success" }),
      onError: (error) =>
        pushToast({ msg: "退出其他设备失败", sub: (error as Error).message, kind: "warning" }),
    });
  };

  return (
    <SplitSection
      title="登录会话"
      description="退出其他设备上的登录会话，当前设备继续使用。个人 API 密钥是独立入口，不会被此操作撤销。"
    >
      <div className="flex flex-wrap items-center gap-2 md:justify-end">
        <Button
          type="button"
          variant="default"
          disabled={logoutAllMut.isPending}
          onClick={logoutOtherDevices}
        >
          {logoutAllMut.isPending ? "退出中..." : "退出其他设备"}
        </Button>
        <LogoutButton />
      </div>
    </SplitSection>
  );
}

function DangerZoneSection() {
  const user = useAuthStore((s) => s.user);
  const pushToast = useToastStore((s) => s.push);
  const requestMut = useRequestDeactivation();
  const cancelMut = useCancelDeactivation();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);

  if (!user) return null;
  const scheduledAt = user.deactivation_scheduled_at ?? null;
  const requestedAt = user.deactivation_requested_at ?? null;
  const isPending = !!scheduledAt;

  const submit = () => {
    requestMut.mutate(reason.trim(), {
      onSuccess: () => {
        pushToast({ msg: "注销申请已提交，7 天后自动生效", kind: "success" });
        setConfirmOpen(false);
        setReason("");
        setAcknowledged(false);
      },
      onError: (e) => pushToast({ msg: "提交失败", sub: (e as Error).message, kind: "warning" }),
    });
  };
  const cancel = () => {
    cancelMut.mutate(undefined, {
      onSuccess: () => pushToast({ msg: "已撤销注销申请", kind: "success" }),
      onError: (e) => pushToast({ msg: "撤销失败", sub: (e as Error).message, kind: "warning" }),
    });
  };

  return (
    <SplitSection
      title="危险区"
      description="自助申请注销账号，提交后进入 7 天冷静期，期间可随时撤销；历史标注与审计记录会保留。"
      tone="danger"
    >
      <div className="flex flex-col gap-3 border-s-2 border-status-danger ps-4">
        {isPending ? (
          <>
            <div className="text-sm text-foreground">
              <div className="mb-1 font-medium">注销申请已提交</div>
              <div className="text-muted-foreground tabular-nums">
                提交时间：
                {requestedAt
                  ? new Date(requestedAt).toLocaleString("zh-CN", { hour12: false })
                  : "—"}
              </div>
              <div className="text-muted-foreground tabular-nums">
                生效时间：{new Date(scheduledAt!).toLocaleString("zh-CN", { hour12: false })}
                （届时账号自动停用）
              </div>
            </div>
            <div>
              <Button
                type="button"
                variant="primary"
                onClick={cancel}
                disabled={cancelMut.isPending}
              >
                {cancelMut.isPending ? "撤销中..." : "撤销注销申请"}
              </Button>
            </div>
          </>
        ) : confirmOpen ? (
          <>
            <div className="text-sm text-foreground">
              注销账号后，您将无法再登录此系统；标注历史与审计记录会保留以满足合规要求。
              <strong className="font-semibold">提交后将进入 7 天冷静期，期间可随时撤销。</strong>
            </div>
            <Field label="注销原因（可选）">
              <textarea
                rows={3}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={500}
                placeholder="如：不再使用 / 切换账号 / 隐私顾虑..."
                className="box-border w-full resize-y appearance-none rounded-md border border-input bg-card px-(--sc-ctrl-px-md-icon) py-1.5 text-sm text-foreground outline-none [font:inherit] focus-visible:outline-2 focus-visible:outline-ring"
              />
            </Field>
            <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(e) => setAcknowledged(e.target.checked)}
              />
              我已知晓 7 天冷静期 + 历史数据保留
            </label>
            {requestMut.isError && <ErrorBanner msg={(requestMut.error as Error).message} />}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="default"
                onClick={() => {
                  setConfirmOpen(false);
                  setAcknowledged(false);
                  setReason("");
                }}
              >
                取消
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={!acknowledged || requestMut.isPending}
                onClick={submit}
              >
                {requestMut.isPending ? "提交中..." : "确认申请注销"}
              </Button>
            </div>
          </>
        ) : (
          <div className="flex justify-start md:justify-end">
            <Button type="button" variant="danger" onClick={() => setConfirmOpen(true)}>
              申请注销账号
            </Button>
          </div>
        )}
      </div>
    </SplitSection>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <div className={LABEL_CLASS}>{label}</div>
      {children}
    </label>
  );
}

function ReadOnly({
  label,
  value,
  mono,
  hint,
}: {
  label: string;
  value: string;
  mono?: boolean;
  hint?: ReactNode;
}) {
  return (
    <div>
      <div className={LABEL_CLASS}>{label}</div>
      <div className="flex items-center gap-2">
        <div
          className={clsx(
            "min-w-0 flex-1 break-words text-sm text-foreground",
            mono && "font-mono",
          )}
        >
          {value}
        </div>
        {hint}
      </div>
    </div>
  );
}

function AvatarField() {
  const user = useAuthStore((s) => s.user);
  const pushToast = useToastStore((s) => s.push);
  const setAvatarRef = useSetAvatarRef();
  const clearAvatar = useClearAvatar();
  const uploadAvatar = useUploadAvatar();
  const inputRef = useRef<HTMLInputElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);

  if (!user) return null;

  const pending = uploadAvatar.isPending || setAvatarRef.isPending || clearAvatar.isPending;
  const failed = uploadAvatar.isError || setAvatarRef.isError || clearAvatar.isError;
  const failureMessage = (
    (uploadAvatar.error ?? setAvatarRef.error ?? clearAvatar.error) as Error | null
  )?.message;

  const handleFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!AVATAR_DECLARED_TYPES.has(file.type)) {
      pushToast({ msg: "仅支持 PNG / JPEG / WebP 图片", kind: "warning" });
      return;
    }
    if (file.size > AVATAR_MAX_BYTES) {
      pushToast({ msg: "图片不能超过 2 MB", kind: "warning" });
      return;
    }
    setAvatarRef.reset();
    clearAvatar.reset();
    setProgress(0);
    uploadAvatar.mutate(
      { file, onProgress: setProgress },
      {
        onSuccess: () => pushToast({ msg: "头像已更新", kind: "success" }),
        onSettled: () => setProgress(null),
      },
    );
  };

  const selectPreset = (ref: string) => {
    uploadAvatar.reset();
    clearAvatar.reset();
    setAvatarRef.mutate(ref, {
      onSuccess: () => {
        pushToast({ msg: "头像已更新", kind: "success" });
        setPickerOpen(false);
      },
    });
  };

  const restoreDefault = () => {
    uploadAvatar.reset();
    setAvatarRef.reset();
    clearAvatar.mutate(undefined, {
      onSuccess: () => {
        pushToast({ msg: "已恢复默认头像", kind: "success" });
        setPickerOpen(false);
      },
    });
  };

  return (
    <>
      <div className="flex items-center gap-4">
        <UserAvatar user={user} size="lg" className="size-14 text-sm" />
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={pending}
              onClick={() => inputRef.current?.click()}
            >
              {progress === null ? "上传图片" : `上传中 ${Math.round(progress)}%`}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={pending}
              onClick={() => setPickerOpen(true)}
            >
              选择内置头像
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={pending || !user.avatar_ref}
              onClick={restoreDefault}
            >
              恢复默认
            </Button>
          </div>
          <p className="m-0 text-xs text-muted-foreground">
            PNG / JPEG / WebP，不超过 2 MB；上传后自动居中裁成方形。未设置头像时显示姓名首字母。
          </p>
        </div>
        <input
          ref={inputRef}
          type="file"
          accept={AVATAR_ACCEPT}
          className="hidden"
          onChange={handleFile}
        />
      </div>
      {failed && failureMessage && <ErrorBanner msg={failureMessage} />}
      {pickerOpen && (
        <Suspense fallback={null}>
          <AvatarPickerDialog
            open
            onOpenChange={setPickerOpen}
            currentRef={user.avatar_ref}
            pending={pending}
            onSelect={selectPreset}
            onClear={restoreDefault}
          />
        </Suspense>
      )}
    </>
  );
}

function ErrorBanner({ msg }: { msg: string }) {
  return (
    <div className="flex items-center gap-2 border-l-2 border-status-danger px-3 py-2 text-sm text-status-danger">
      <Icon name="warning" size={13} />
      {msg}
    </div>
  );
}
