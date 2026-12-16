import { useEffect, useState } from "react";
import { createPath, Link, Navigate, useLocation, type Path } from "react-router-dom";
import { useLogin } from "@/hooks/useAuth";
import { useRegistrationStatus, useResendVerification } from "@/hooks/useInvitation";
import { useAuthStore } from "@/stores/authStore";
import { Icon } from "@/components/ui/Icon";
import { Captcha } from "@/components/Captcha";
import { ApiError } from "@/api/client";
import { NAV } from "@/components/shell/navigation";
import { sanitizeLoginRedirect } from "@/utils/authRedirect";
import { AuthField } from "./AuthFields";
import { AuthButton, AuthError, AuthFooter, AuthHeading } from "./AuthLayout";
import styles from "./LoginPage.module.css";

export function LoginPage() {
  const token = useAuthStore((s) => s.token);
  const user = useAuthStore((s) => s.user);
  const location = useLocation();
  const requestedNext = new URLSearchParams(location.search).get("next");
  const returnLocation: Partial<Path> | undefined = location.state?.from;
  const from =
    sanitizeLoginRedirect(requestedNext) ??
    sanitizeLoginRedirect(returnLocation?.pathname ? createPath(returnLocation) : null) ??
    NAV.overview.path;
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [failedCount, setFailedCount] = useState(0);
  const [captchaRequired, setCaptchaRequired] = useState(false);
  const [captchaGeneration, setCaptchaGeneration] = useState(0);
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const [unverified, setUnverified] = useState(false);
  const [resendDone, setResendDone] = useState(false);
  const login = useLogin();
  const regStatus = useRegistrationStatus();
  const resend = useResendVerification();
  const isCaptchaChallenge =
    login.error instanceof ApiError &&
    login.error.status === 400 &&
    login.error.detailRaw === "captcha_required";

  useEffect(() => {
    useAuthStore.getState().clearLogoutReason();
  }, []);

  useEffect(() => {
    if (login.isError) {
      setCaptchaToken(null);
      setCaptchaGeneration((generation) => generation + 1);
      if (isCaptchaChallenge) setCaptchaRequired(true);
      const err = login.error;
      if (err instanceof ApiError) {
        const h = err.headers?.["x-login-failed-count"];
        const n = h ? parseInt(h, 10) : NaN;
        if (Number.isFinite(n)) setFailedCount(n);
        const code = (err.detailRaw as { code?: string } | undefined)?.code;
        setUnverified(code === "email_not_verified");
      }
    }
  }, [login.isError, login.error, isCaptchaChallenge]);

  if (token) {
    const destination = user?.password_admin_reset_at ? "/settings/profile" : from;
    return <Navigate to={destination} replace />;
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (login.isPending) return;
    if (!email || !password) return;
    if (captchaRequired && !captchaToken) return;
    setUnverified(false);
    setResendDone(false);
    login.mutate(
      { email, password, captcha_token: captchaRequired ? captchaToken : undefined },
      {
        onSuccess: () => {
          setFailedCount(0);
          setCaptchaRequired(false);
          setCaptchaToken(null);
        },
      },
    );
  };

  const handleResend = () => {
    if (!email || resend.isPending || resendDone) return;
    resend.mutate(email, { onSuccess: () => setResendDone(true) });
  };

  const showError = login.isError && !(unverified && resendDone);
  const errorMessage = isCaptchaChallenge
    ? "请完成下方验证后重试"
    : ((login.error as Error)?.message ?? "登录失败，请检查账号密码");

  return (
    <>
      <AuthHeading title="欢迎回来">使用工作账号登录 YOAO</AuthHeading>
      {showError && <AuthError id="login-error">{errorMessage}</AuthError>}

      <p
        role="status"
        className={unverified && resendDone ? "mb-4 text-sm text-status-positive" : "sr-only"}
      >
        {unverified && resendDone ? "验证邮件已重新发送，请查收邮箱" : ""}
      </p>

      {unverified && !resendDone && (
        <button
          type="button"
          onClick={handleResend}
          disabled={resend.isPending}
          className="mb-4 inline-flex min-h-6 items-center text-sm text-foreground underline decoration-strong underline-offset-4 enabled:hover:decoration-foreground disabled:opacity-60"
        >
          {resend.isPending ? "发送中…" : "重新发送验证邮件"}
        </button>
      )}

      <form onSubmit={handleSubmit} className={styles.form}>
        <AuthField
          id="login-account"
          label="账号"
          name="username"
          autoComplete="username"
          placeholder="输入账号或邮箱"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-invalid={showError && !isCaptchaChallenge ? true : undefined}
          aria-describedby={showError && !isCaptchaChallenge ? "login-error" : undefined}
        />
        <AuthField
          id="login-password"
          label="密码"
          name="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-invalid={showError && !isCaptchaChallenge ? true : undefined}
          aria-describedby={showError && !isCaptchaChallenge ? "login-error" : undefined}
        >
          <div className="mt-1.5 flex justify-end">
            <Link
              to="/forgot-password"
              className={`${styles.link} inline-flex min-h-6 items-center text-xs`}
            >
              忘记密码？
            </Link>
          </div>
        </AuthField>

        {captchaRequired && (
          <div className="flex flex-col gap-1.5">
            {failedCount > 0 && (
              <div className="text-xs text-muted-foreground">
                连续失败已达 {failedCount} 次，请完成验证后继续
              </div>
            )}
            <Captcha key={captchaGeneration} theme="dark" onChange={setCaptchaToken} />
          </div>
        )}

        <AuthButton pending={login.isPending} disabled={captchaRequired && !captchaToken}>
          {login.isPending ? "登录中…" : "登录"}
        </AuthButton>
      </form>

      {regStatus.data?.open_registration_enabled && (
        <AuthFooter to="/register" prompt="没有账号？">
          立即注册
        </AuthFooter>
      )}

      {import.meta.env.MODE !== "production" && (
        <details className="group mt-6 text-xs text-muted-foreground">
          <summary className="flex h-(--sc-ctrl-h-md) cursor-pointer list-none items-center gap-3 rounded-sm hover:text-foreground [&::-webkit-details-marker]:hidden">
            <span aria-hidden="true" className="h-px flex-1 bg-border" />
            测试账号
            <Icon
              name="chevDown"
              size={14}
              className="-ms-2 motion-safe:transition-transform motion-safe:duration-(--sc-duration-swap) group-open:rotate-180"
            />
            <span aria-hidden="true" className="h-px flex-1 bg-border" />
          </summary>
          <p className="mt-2 text-center">
            统一密码 <span className="font-mono">123456</span>
          </p>
          <dl className="mx-auto mt-2 grid w-fit grid-cols-2 gap-x-4 gap-y-1">
            <dt>超级管理员</dt>
            <dd className="font-mono">admin</dd>
            <dt>项目管理员</dt>
            <dd className="font-mono">pm</dd>
            <dt>质检员</dt>
            <dd className="font-mono">qa</dd>
            <dt>标注员</dt>
            <dd className="font-mono">anno</dd>
            <dt>观察者</dt>
            <dd className="font-mono">viewer</dd>
          </dl>
        </details>
      )}
    </>
  );
}
