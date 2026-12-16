import { useState } from "react";
import { flushSync } from "react-dom";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { Captcha, isCaptchaRequired } from "@/components/Captcha";
import {
  useResolveInvitation,
  useRegister,
  useAcceptExistingInvitation,
  useRegistrationStatus,
  useOpenRegister,
  useResendVerification,
} from "@/hooks/useInvitation";
import { isCurrentAuthOwner, useAuthStore } from "@/stores/authStore";
import { ROLE_LABELS } from "@/constants/roles";
import type { UserRole } from "@/types";
import type { ApiError } from "@/api/client";
import type { InvitationAcceptance, InvitationResolved, RegisterResponse } from "@/api/invitations";
import { isPasswordStrong } from "@/utils/password";
import { AuthField, NewPasswordFields } from "../Login/AuthFields";
import {
  AuthButton,
  AuthError,
  AuthFooter,
  AuthHeading,
  AuthPrimaryLink,
} from "../Login/AuthLayout";
import auth from "../Login/LoginPage.module.css";
import styles from "./RegisterPage.module.css";

export function RegisterPage() {
  const [params] = useSearchParams();
  const token = params.get("token");
  const existingToken = useAuthStore((s) => s.token);
  const currentUserId = useAuthStore((s) => s.user?.id);
  const [hadAuthOnEntry] = useState(() => Boolean(useAuthStore.getState().token));

  if (hadAuthOnEntry && existingToken) {
    return token ? (
      <ExistingAccountInviteForm key={`${token}:${currentUserId}`} token={token} />
    ) : (
      <Navigate to="/dashboard" replace />
    );
  }

  if (token) {
    return <InviteRegisterForm key={token} token={token} />;
  }
  return <OpenRegisterForm />;
}

function OpenRegisterForm() {
  const navigate = useNavigate();
  const setAuth = useAuthStore((s) => s.setAuth);
  const regStatus = useRegistrationStatus();
  const openRegister = useOpenRegister();

  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [pwd, setPwd] = useState("");
  const [pwd2, setPwd2] = useState("");
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const [verificationSentTo, setVerificationSentTo] = useState<string | null>(null);
  const captchaRequired = isCaptchaRequired();

  if (regStatus.isLoading) {
    return (
      <div role="status">
        <AuthHeading icon="loader2" title="加载中…" />
      </div>
    );
  }

  if (!regStatus.data?.open_registration_enabled) {
    return <ErrorPanel title="注册未开放" hint="当前不支持自助注册，请联系管理员获取邀请链接。" />;
  }

  if (verificationSentTo) {
    return <VerificationSentPanel email={verificationSentTo} />;
  }

  const passwordsValid = pwd === pwd2 && isPasswordStrong(pwd);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !name.trim() || !passwordsValid) return;
    if (captchaRequired && !captchaToken) return;
    openRegister.mutate(
      {
        email: email.trim(),
        name: name.trim(),
        password: pwd,
        captcha_token: captchaToken,
      },
      {
        onSuccess: (data) => {
          if (data.email_verification_required || !data.access_token) {
            setVerificationSentTo(email.trim());
            return;
          }
          setAuth(data.access_token, data.user);
          navigate("/dashboard", { replace: true });
        },
      },
    );
  };

  return (
    <>
      <AuthHeading title="注册账号">新账号默认为观察者，管理员可为你分配更多权限。</AuthHeading>
      {openRegister.isError && <AuthError>{openRegister.error.message}</AuthError>}
      <form onSubmit={submit} className={auth.form}>
        <AuthField
          id="register-email"
          label="邮箱地址"
          autoFocus
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          maxLength={255}
          placeholder="your@company.com"
        />
        <AuthField
          id="register-name"
          label="姓名"
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={100}
          placeholder="如何在平台中称呼你"
        />
        <NewPasswordFields
          prefix="register"
          password={pwd}
          confirm={pwd2}
          onPasswordChange={setPwd}
          onConfirmChange={setPwd2}
        />
        <Captcha theme="dark" onChange={setCaptchaToken} />
        <AuthButton
          pending={openRegister.isPending}
          disabled={
            !email.trim() || !name.trim() || !passwordsValid || (captchaRequired && !captchaToken)
          }
        >
          {openRegister.isPending ? "注册中…" : "注册"}
        </AuthButton>
      </form>
      <AuthFooter prompt="已有账号？">立即登录</AuthFooter>
    </>
  );
}

function InvitationDetails({ invitation }: { invitation: InvitationResolved }) {
  return (
    <dl className={styles.invitation}>
      <dt>角色</dt>
      <dd>{ROLE_LABELS[invitation.role as UserRole] ?? invitation.role}</dd>
      {invitation.group_name && (
        <>
          <dt>用户组</dt>
          <dd>{invitation.group_name}</dd>
        </>
      )}
      {invitation.project_name && (
        <>
          <dt>项目</dt>
          <dd>{invitation.project_name}</dd>
        </>
      )}
      <dt>有效期至</dt>
      <dd>{new Date(invitation.expires_at).toLocaleString("zh-CN")}</dd>
    </dl>
  );
}

function InviteRegisterForm({ token }: { token: string }) {
  const navigate = useNavigate();
  const setAuth = useAuthStore((s) => s.setAuth);
  const [accepted, setAccepted] = useState<RegisterResponse | null>(null);
  const resolve = useResolveInvitation(accepted ? null : token);
  const register = useRegister();

  const [name, setName] = useState("");
  const [pwd, setPwd] = useState("");
  const [pwd2, setPwd2] = useState("");

  if (accepted) return <InviteAcceptedPanel acceptance={accepted.acceptance} />;

  if (resolve.isLoading) {
    return (
      <div role="status">
        <AuthHeading icon="loader2" title="正在校验邀请链接…" />
      </div>
    );
  }

  if (resolve.isError) {
    const err = resolve.error as ApiError;
    const status = err?.status;
    const detail =
      status === 404
        ? "邀请链接无效"
        : status === 410
          ? (err.message ?? "该邀请已失效")
          : (err?.message ?? "无法读取邀请信息");
    return <ErrorPanel title={detail} hint="请联系管理员重新发送邀请。" />;
  }

  const inv = resolve.data!;
  const passwordsValid = pwd === pwd2 && isPasswordStrong(pwd);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !passwordsValid) return;
    const ownerToken = useAuthStore.getState().token;
    register.mutate(
      { token, name: name.trim(), password: pwd },
      {
        onSuccess: (data) => {
          if (
            !data.access_token ||
            useAuthStore.getState().token !== ownerToken ||
            localStorage.getItem("token") !== ownerToken
          )
            return;
          if (data.acceptance) flushSync(() => setAccepted(data));
          setAuth(data.access_token, data.user);
          if (!data.acceptance) navigate("/dashboard", { replace: true });
        },
      },
    );
  };

  return (
    <>
      <AuthHeading title="设置你的账号">
        {inv.invited_by_name ?? "管理员"} 邀请你使用{" "}
        <span className="text-foreground">{inv.email}</span> 注册 YOAO。
      </AuthHeading>
      <InvitationDetails invitation={inv} />
      {register.isError && <AuthError>{register.error.message}</AuthError>}
      <form onSubmit={submit} className={auth.form}>
        <AuthField
          id="register-name"
          label="姓名"
          autoFocus
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={100}
          placeholder="如何在平台中称呼你"
        />
        <NewPasswordFields
          prefix="register"
          password={pwd}
          confirm={pwd2}
          onPasswordChange={setPwd}
          onConfirmChange={setPwd2}
        />
        <AuthButton pending={register.isPending} disabled={!name.trim() || !passwordsValid}>
          {register.isPending ? "创建中…" : "完成注册并登录"}
        </AuthButton>
      </form>
      <AuthFooter
        prompt="已有账号？"
        to={`/login?next=${encodeURIComponent(`/register?token=${token}`)}`}
      >
        登录后确认加入
      </AuthFooter>
    </>
  );
}

function ExistingAccountInviteForm({ token }: { token: string }) {
  const currentUser = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const resolve = useResolveInvitation(token);
  const accept = useAcceptExistingInvitation();
  const [accepted, setAccepted] = useState<InvitationAcceptance | null>(null);

  if (accepted) return <InviteAcceptedPanel acceptance={accepted} />;
  if (resolve.isLoading) {
    return (
      <div role="status">
        <AuthHeading icon="loader2" title="正在校验邀请链接…" />
      </div>
    );
  }
  if (resolve.isError) {
    return (
      <ErrorPanel
        title={invitationError(resolve.error as ApiError)}
        hint="请联系管理员重新发送邀请。"
      />
    );
  }

  const inv = resolve.data!;
  if (!inv.project_id) {
    return (
      <ErrorPanel
        title="该邀请用于创建新账号"
        hint="当前账号已经存在。请联系管理员创建带目标项目的邀请，再确认加入项目。"
      />
    );
  }
  const emailMatches = currentUser?.email.trim().toLowerCase() === inv.email.trim().toLowerCase();
  const submit = () => {
    const ownerId = currentUser?.id;
    if (!emailMatches || !ownerId || !isCurrentAuthOwner(ownerId)) return;
    accept.mutate(token, {
      onSuccess: (data) => {
        if (!isCurrentAuthOwner(ownerId)) return;
        setUser(data.user);
        setAccepted(data.acceptance);
      },
    });
  };

  return (
    <>
      <AuthHeading title="确认加入项目">
        当前登录账号 <span className="text-foreground">{currentUser?.email}</span>{" "}
        {emailMatches
          ? "与邀请邮箱一致。加入项目后，你的全局角色保持不变。"
          : `与邀请邮箱 ${inv.email} 不一致。请返回首页退出当前账号，再使用被邀请邮箱登录。`}
      </AuthHeading>
      <InvitationDetails invitation={inv} />
      {accept.isError && <AuthError>{accept.error.message}</AuthError>}
      <AuthButton
        type="button"
        onClick={submit}
        pending={accept.isPending}
        disabled={!emailMatches}
      >
        {accept.isPending ? "确认中…" : "确认并加入"}
      </AuthButton>
      <AuthFooter to="/dashboard">返回首页</AuthFooter>
    </>
  );
}

function InviteAcceptedPanel({ acceptance }: { acceptance?: InvitationAcceptance | null }) {
  const projectId = acceptance?.project_id;
  const memberRole = acceptance?.project_member_role;
  const workPath = projectId
    ? memberRole === "reviewer"
      ? `/projects/${projectId}/review`
      : memberRole === "annotator"
        ? `/projects/${projectId}/annotate`
        : `/projects/${projectId}/data-manager/data`
    : "/dashboard";
  const hasWork = acceptance?.next_action === "start_work";

  return (
    <>
      <div role="status">
        <AuthHeading title="邀请已完成" icon="checkCircle">
          {acceptance?.project_name
            ? `你已加入项目「${acceptance.project_name}」。`
            : "账号已创建，管理员可以继续为你分配项目。"}
        </AuthHeading>
        {acceptance?.project_name && (
          <div className="mb-6 text-sm">
            <p className="font-medium">
              {hasWork ? "已有可开始的工作" : acceptance.next_action_label}
            </p>
            <p className="mt-1 text-muted-foreground">
              {hasWork
                ? `当前有 ${acceptance.active_batch_count} 个活动批次。`
                : `项目负责人：${acceptance.responsible_person_name ?? "待指定"}。加入项目本身不会自动产生激活批次。`}
            </p>
          </div>
        )}
      </div>
      <AuthPrimaryLink to={workPath}>
        {hasWork ? "开始工作" : acceptance?.project_id ? "打开项目" : "进入首页"}
      </AuthPrimaryLink>
    </>
  );
}

function invitationError(error: ApiError): string {
  if (error.status === 404) return "邀请链接无效";
  if (error.status === 410) return error.message || "该邀请已失效";
  return error.message || "无法读取邀请信息";
}

function ErrorPanel({ title, hint }: { title: string; hint: string }) {
  return (
    <>
      <div role="alert">
        <AuthHeading title={title} icon="circleAlert">
          {hint}
        </AuthHeading>
      </div>
      <AuthPrimaryLink to="/login">前往登录</AuthPrimaryLink>
    </>
  );
}

function VerificationSentPanel({ email }: { email: string }) {
  const resend = useResendVerification();
  const [cooldown, setCooldown] = useState(0);

  const handleResend = () => {
    if (cooldown > 0 || resend.isPending) return;
    resend.mutate(email, {
      onSuccess: () => {
        setCooldown(60);
        const timer = setInterval(() => {
          setCooldown((c) => {
            if (c <= 1) {
              clearInterval(timer);
              return 0;
            }
            return c - 1;
          });
        }, 1000);
      },
    });
  };

  return (
    <>
      <div role="status">
        <AuthHeading title="验证邮件已发送" icon="mail">
          请打开 <span className="text-foreground">{email}</span>{" "}
          收到的邮件，点击链接完成验证后再登录。
        </AuthHeading>
      </div>
      {resend.isError && <AuthError>{resend.error.message}</AuthError>}
      <AuthButton
        type="button"
        onClick={handleResend}
        disabled={cooldown > 0}
        pending={resend.isPending}
      >
        {resend.isPending
          ? "发送中…"
          : cooldown > 0
            ? `重新发送（${cooldown}s）`
            : "重新发送验证邮件"}
      </AuthButton>
      <AuthFooter />
    </>
  );
}
