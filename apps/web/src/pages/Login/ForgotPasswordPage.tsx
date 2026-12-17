import { useState } from "react";
import { apiClient } from "@/api/client";
import { Captcha, isCaptchaRequired } from "@/components/Captcha";
import { AuthField } from "./AuthFields";
import { AuthButton, AuthError, AuthFooter, AuthHeading, AuthPrimaryLink } from "./AuthLayout";
import styles from "./LoginPage.module.css";

export function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const captchaRequired = isCaptchaRequired();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email) return;
    if (captchaRequired && !captchaToken) {
      setError("请先完成人机验证");
      return;
    }
    setLoading(true);
    setError("");
    try {
      await apiClient.publicPost("/auth/forgot-password", {
        email,
        captcha_token: captchaToken,
      });
      setSent(true);
    } catch {
      setError("请求失败，请稍后重试");
    } finally {
      setLoading(false);
    }
  };

  if (sent) {
    return (
      <>
        <div role="status">
          <AuthHeading title="请查收邮件" icon="mail">
            如果该邮箱已注册，您将收到一封包含重置链接的邮件。若未收到，请联系管理员协助重置。
          </AuthHeading>
        </div>
        <AuthPrimaryLink to="/login">返回登录</AuthPrimaryLink>
      </>
    );
  }

  return (
    <>
      <AuthHeading title="忘记密码">输入注册邮箱，我们会向你发送密码重置链接。</AuthHeading>
      {error && <AuthError>{error}</AuthError>}
      <form onSubmit={handleSubmit} className={styles.form}>
        <AuthField
          id="recovery-email"
          label="邮箱地址"
          type="email"
          autoComplete="email"
          placeholder="your@company.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Captcha theme="dark" onChange={setCaptchaToken} />
        <AuthButton pending={loading} disabled={captchaRequired && !captchaToken}>
          {loading ? "发送中…" : "发送重置链接"}
        </AuthButton>
      </form>
      <AuthFooter />
    </>
  );
}
