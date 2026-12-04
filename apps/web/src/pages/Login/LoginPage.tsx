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
import { defaultHomePath, sanitizeLoginRedirect } from "@/utils/authRedirect";
import type { UserRole } from "@/types";

export function LoginPage() {
  const token = useAuthStore((s) => s.token);
  const user = useAuthStore((s) => s.user);
  const location = useLocation();
  const requestedNext = new URLSearchParams(location.search).get("next");
  const returnLocation: Partial<Path> | undefined = location.state?.from;
  const from =
    sanitizeLoginRedirect(requestedNext) ??
    sanitizeLoginRedirect(returnLocation?.pathname ? createPath(returnLocation) : null) ??
    defaultHomePath((user?.role ?? undefined) as UserRole | undefined);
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
    const destination = user?.password_admin_reset_at ? "/settings" : from;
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

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
      <div className="w-[min(380px,100%)]">
        <div className="mb-8 flex items-center justify-center gap-2.5">
          <img
            src="/ai-annotation-platform-icon.svg"
            alt=""
            aria-hidden="true"
            className="size-8 shrink-0 rounded-md"
          />
          <div>
            <div className="text-sm font-semibold">YOAO</div>
            <div className="text-xs text-muted-foreground">You Only Annotate Once</div>
          </div>
        </div>

        <div className="px-8 pb-8 pt-7">
          <h1 className="mb-1 text-center text-heading font-semibold">登录</h1>
          <p className="mb-6 text-center text-sm text-body">使用工作账号登录标注平台</p>

          {login.isError && !(unverified && resendDone) && (
            <div
              role="alert"
              className="mb-4 flex items-center gap-2 border-l-2 border-status-danger pl-3 text-sm text-status-danger"
            >
              <Icon name="warning" size={14} />
              {isCaptchaChallenge
                ? "请完成验证后重试"
                : ((login.error as Error)?.message ?? "登录失败，请检查账号密码")}
            </div>
          )}

          {unverified &&
            (resendDone ? (
              <p role="status" className="mb-4 text-sm text-status-success">
                验证邮件已重新发送，请查收邮箱
              </p>
            ) : (
              <button
                type="button"
                onClick={handleResend}
                disabled={resend.isPending}
                className="mb-4 text-sm text-foreground underline decoration-border-strong underline-offset-2 enabled:hover:decoration-foreground disabled:opacity-60"
              >
                {resend.isPending ? "发送中…" : "重新发送验证邮件"}
              </button>
            ))}

          <form onSubmit={handleSubmit} className="flex flex-col gap-3.5">
            <div>
              <label
                htmlFor="login-account"
                className="mb-1.5 block text-sm font-medium text-muted-foreground"
              >
                账号
              </label>
              <Input
                id="login-account"
                type="text"
                autoComplete="username"
                placeholder="输入账号或邮箱"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>

            <div>
              <label
                htmlFor="login-password"
                className="mb-1.5 block text-sm font-medium text-muted-foreground"
              >
                密码
              </label>
              <div className="relative">
                <Input
                  id="login-password"
                  type={showPwd ? "text" : "password"}
                  autoComplete="current-password"
                  placeholder="••••••••"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  className="pr-9"
                />
                <button
                  type="button"
                  aria-label={showPwd ? "隐藏密码" : "显示密码"}
                  onClick={() => setShowPwd((v) => !v)}
                  className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <Icon name={showPwd ? "eyeOff" : "eye"} size={14} />
                </button>
              </div>
            </div>

            {captchaRequired && (
              <div className="flex flex-col gap-1.5">
                <div className="text-xs text-muted-foreground">
                  连续失败已达 {failedCount} 次，请完成验证后重试
                </div>
                <Captcha key={captchaGeneration} onChange={setCaptchaToken} />
              </div>
            )}

            <Button
              type="submit"
              variant="primary"
              disabled={login.isPending || (captchaRequired && !captchaToken)}
              className="mt-1.5 w-full"
            >
              {login.isPending ? "登录中..." : "登录"}
            </Button>

            <div className="mt-2.5 flex items-center justify-between">
              {regStatus.data?.open_registration_enabled ? (
                <Link
                  to="/register"
                  className="text-xs text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                >
                  没有账号？立即注册
                </Link>
              ) : (
                <span />
              )}
              <Link
                to="/forgot-password"
                className="text-xs text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
              >
                忘记密码？
              </Link>
            </div>
          </form>

          {import.meta.env.MODE !== "production" && (
            <div className="mt-5 text-xs text-muted-foreground">
              <div className="mb-1.5 font-medium text-muted-foreground">
                测试账号 (密码统一: 123456)
              </div>
              <div>
                超级管理员：<span className="mono">admin</span>
              </div>
              <div className="mt-0.5">
                项目管理员：<span className="mono">pm</span>
              </div>
              <div className="mt-0.5">
                质检员：<span className="mono">qa</span>
              </div>
              <div className="mt-0.5">
                标注员：<span className="mono">anno</span>
              </div>
              <div className="mt-0.5">
                观察者：<span className="mono">viewer</span>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
