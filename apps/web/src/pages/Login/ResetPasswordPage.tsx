import { useState } from "react";
import { useSearchParams, Navigate } from "react-router-dom";
import { apiClient } from "@/api/client";
import { isPasswordStrong } from "@/utils/password";
import { NewPasswordFields } from "./AuthFields";
import { AuthButton, AuthError, AuthFooter, AuthHeading, AuthPrimaryLink } from "./AuthLayout";
import styles from "./LoginPage.module.css";

export function ResetPasswordPage() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get("token");

  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");

  if (!token) return <Navigate to="/login" replace />;

  const passwordValid = password === confirm && isPasswordStrong(password);
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordValid) return;
    setLoading(true);
    setError("");
    try {
      await apiClient.publicPost("/auth/reset-password", { token, new_password: password });
      setDone(true);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "重置失败";
      setError(msg);
    } finally {
      setLoading(false);
    }
  };

  if (done) {
    return (
      <>
        <div role="status">
          <AuthHeading title="重置成功" icon="checkCircle">
            密码已重置，请使用新密码登录。
          </AuthHeading>
        </div>
        <AuthPrimaryLink to="/login">前往登录</AuthPrimaryLink>
      </>
    );
  }

  return (
    <>
      <AuthHeading title="重置密码">为你的 YOAO 账号设置新密码。</AuthHeading>
      {error && <AuthError>{error}</AuthError>}
      <form onSubmit={handleSubmit} className={styles.form}>
        <NewPasswordFields
          prefix="reset"
          password={password}
          confirm={confirm}
          onPasswordChange={setPassword}
          onConfirmChange={setConfirm}
        />
        <AuthButton pending={loading} disabled={!passwordValid}>
          {loading ? "重置中…" : "重置密码"}
        </AuthButton>
      </form>
      <AuthFooter />
    </>
  );
}
