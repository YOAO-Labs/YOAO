import { useEffect, useState } from "react";
import { createPath, Link, Navigate, useLocation, type Path } from "react-router-dom";
import { useLogin } from "@/hooks/useAuth";
import { useRegistrationStatus, useResendVerification } from "@/hooks/useInvitation";
import { useAuthStore } from "@/stores/authStore";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Input } from "@/components/shadcn/ui/input";
import { Captcha } from "@/components/Captcha";
import { ApiError } from "@/api/client";
import { NAV } from "@/components/shell/navigation";
import { sanitizeLoginRedirect } from "@/utils/authRedirect";
import { ParticleStage } from "./ParticleStage";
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
  const [showPwd, setShowPwd] = useState(false);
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
    <main className={styles.page} data-theme="dark">
      <ParticleStage />

      <section className={styles.panel} aria-labelledby="login-title">
        <div className={styles.panelInner}>
          <h1 id="login-title" className={`${styles.heading} text-heading font-semibold`}>
            欢迎回来
          </h1>
          <p className="mb-6 mt-2 text-sm text-muted-foreground sm:mb-8">使用工作账号登录 YOAO</p>

          {showError && (
            <div
              id="login-error"
              role="alert"
              className="mb-4 flex items-center gap-2 border-l-2 border-status-danger pl-3 text-sm text-status-danger"
            >
              <Icon name="warning" size={14} />
              {errorMessage}
            </div>
          )}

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

          <form onSubmit={handleSubmit} className="flex flex-col gap-4 sm:gap-5">
            <div>
              <label htmlFor="login-account" className="mb-2 block text-sm font-medium">
                账号
              </label>
              <div className="relative">
                <Icon name="user" size={16} className={styles.fieldIcon} />
                <Input
                  id="login-account"
                  name="username"
                  type="text"
                  autoComplete="username"
                  placeholder="输入账号或邮箱"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  aria-invalid={showError && !isCaptchaChallenge ? true : undefined}
                  aria-describedby={showError && !isCaptchaChallenge ? "login-error" : undefined}
                  required
                  className={styles.field}
                />
              </div>
            </div>

            <div>
              <label htmlFor="login-password" className="mb-2 block text-sm font-medium">
                密码
              </label>
              <div className="relative">
                <Icon name="lock" size={16} className={styles.fieldIcon} />
                <Input
                  id="login-password"
                  name="password"
                  type={showPwd ? "text" : "password"}
                  autoComplete="current-password"
                  placeholder="••••••••"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  aria-invalid={showError && !isCaptchaChallenge ? true : undefined}
                  aria-describedby={showError && !isCaptchaChallenge ? "login-error" : undefined}
                  required
                  className={`${styles.field} pe-11`}
                />
                <button
                  type="button"
                  aria-label={showPwd ? "隐藏密码" : "显示密码"}
                  onClick={() => setShowPwd((v) => !v)}
                  className={`${styles.pwdToggle} absolute inset-y-0 end-0 flex w-11 items-center justify-center rounded-md text-muted-foreground hover:text-foreground`}
                >
                  <Icon name={showPwd ? "eyeOff" : "eye"} size={16} />
                </button>
              </div>
              <div className="mt-1.5 flex justify-end">
                <Link
                  to="/forgot-password"
                  className={`${styles.link} inline-flex min-h-6 items-center text-xs`}
                >
                  忘记密码？
                </Link>
              </div>
            </div>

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

            <Button
              type="submit"
              variant="primary"
              disabled={login.isPending || (captchaRequired && !captchaToken)}
              className={`${styles.submit} mt-2 w-full gap-2 font-semibold`}
            >
              {login.isPending ? (
                <>
                  登录中…
                  <Icon name="loader2" className="motion-safe:animate-spin" />
                </>
              ) : (
                <>
                  登录
                  <Icon name="arrowRight" />
                </>
              )}
            </Button>
          </form>

          {regStatus.data?.open_registration_enabled && (
            <div className="mt-5 text-center text-sm text-muted-foreground">
              没有账号？
              <Link to="/register" className={`${styles.link} inline-flex min-h-6 items-center`}>
                立即注册
              </Link>
            </div>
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
        </div>
      </section>
    </main>
  );
}
