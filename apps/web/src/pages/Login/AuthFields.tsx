import { useState, type ComponentProps } from "react";
import { Input } from "@/components/shadcn/ui/input";
import { Icon } from "@/components/ui/Icon";
import {
  getPasswordValidationErrors,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from "@/utils/password";
import styles from "./LoginPage.module.css";

export function AuthField({
  id,
  label,
  type = "text",
  children,
  ...props
}: ComponentProps<typeof Input> & { id: string; label: string }) {
  const [visible, setVisible] = useState(false);
  const password = type === "password";
  return (
    <div>
      <label htmlFor={id} className="mb-2 block text-sm font-medium">
        {label}
      </label>
      <div className="relative">
        <Icon
          name={password ? "lock" : type === "email" ? "mail" : "user"}
          size={16}
          className={styles.fieldIcon}
        />
        <Input
          id={id}
          type={password && visible ? "text" : type}
          required
          placeholder={password ? "••••••••" : undefined}
          {...props}
          className={password ? `${styles.field} pe-11` : styles.field}
        />
        {password && (
          <button
            type="button"
            aria-label={`${visible ? "隐藏" : "显示"}${label}`}
            aria-controls={id}
            onClick={() => setVisible((value) => !value)}
            className={`${styles.pwdToggle} absolute inset-y-0 end-0 flex w-11 items-center justify-center rounded-md text-muted-foreground hover:text-foreground`}
          >
            <Icon name={visible ? "eyeOff" : "eye"} size={16} />
          </button>
        )}
      </div>
      {children}
    </div>
  );
}

export function NewPasswordFields({
  prefix,
  password,
  confirm,
  onPasswordChange,
  onConfirmChange,
}: {
  prefix: "reset" | "register";
  password: string;
  confirm: string;
  onPasswordChange: (value: string) => void;
  onConfirmChange: (value: string) => void;
}) {
  const mismatch = !!confirm && password !== confirm;
  const missing = getPasswordValidationErrors(password);
  const requirementsId = `${prefix}-password-requirements`;
  const mismatchId = `${prefix}-mismatch`;
  return (
    <>
      <AuthField
        id={`${prefix}-password`}
        label={prefix === "reset" ? "新密码" : "密码"}
        aria-describedby={requirementsId}
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={(event) => onPasswordChange(event.target.value)}
        minLength={PASSWORD_MIN_LENGTH}
        maxLength={PASSWORD_MAX_LENGTH}
      >
        <div
          id={requirementsId}
          className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground"
        >
          {!password ? (
            "至少 8 位，需含大小写字母和数字"
          ) : missing.length ? (
            missing.map((label) => <span key={label}>✗ {label}</span>)
          ) : (
            <span className="text-status-positive">✓ 密码符合要求</span>
          )}
        </div>
      </AuthField>
      <AuthField
        id={`${prefix}-confirm`}
        label="确认密码"
        type="password"
        autoComplete="new-password"
        aria-invalid={mismatch}
        aria-describedby={mismatch ? mismatchId : undefined}
        value={confirm}
        onChange={(event) => onConfirmChange(event.target.value)}
        maxLength={PASSWORD_MAX_LENGTH}
      >
        {mismatch && (
          <p id={mismatchId} className="mt-1.5 text-xs text-status-danger">
            两次密码不一致
          </p>
        )}
      </AuthField>
    </>
  );
}
