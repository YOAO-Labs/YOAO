import { useEffect, useRef, useState } from "react";
import { useSearchParams, Navigate } from "react-router-dom";
import { invitationsApi } from "@/api/invitations";
import { AuthHeading, AuthPrimaryLink } from "./AuthLayout";

type Phase = "verifying" | "done" | "error";

export function VerifyEmailPage() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get("token");

  const [phase, setPhase] = useState<Phase>("verifying");
  const [error, setError] = useState("");
  const started = useRef(false);

  useEffect(() => {
    if (!token || started.current) return;
    started.current = true;
    invitationsApi
      .verifyEmail(token)
      .then(() => setPhase("done"))
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "验证失败");
        setPhase("error");
      });
  }, [token]);

  if (!token) return <Navigate to="/login" replace />;

  if (phase === "verifying") {
    return (
      <div role="status">
        <AuthHeading title="正在验证邮箱…" icon="loader2" />
      </div>
    );
  }

  const failed = phase === "error";
  return (
    <>
      <div role={failed ? "alert" : "status"}>
        <AuthHeading
          title={failed ? "邮箱验证失败" : "验证成功"}
          icon={failed ? "circleAlert" : "checkCircle"}
        >
          {failed ? error || "验证链接无效或已过期" : "邮箱已验证，现在可以登录了。"}
        </AuthHeading>
      </div>
      <AuthPrimaryLink to="/login">{failed ? "返回登录" : "前往登录"}</AuthPrimaryLink>
    </>
  );
}
