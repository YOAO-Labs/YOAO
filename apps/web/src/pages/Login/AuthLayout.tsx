import type { ComponentProps, ReactNode } from "react";
import { Link, Outlet } from "react-router-dom";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { ParticleStage } from "./ParticleStage";
import styles from "./LoginPage.module.css";

export function AuthLayout() {
  return (
    <main className={styles.page} data-theme="dark">
      <ParticleStage />
      <section className={styles.panel} aria-labelledby="auth-title">
        <div className={styles.panelInner}>
          <Outlet />
        </div>
      </section>
    </main>
  );
}

export function AuthHeading({
  title,
  icon,
  children,
}: {
  title: string;
  icon?: "mail" | "checkCircle" | "circleAlert" | "loader2";
  children?: ReactNode;
}) {
  return (
    <header className={children ? "mb-6 sm:mb-8" : undefined}>
      {icon && (
        <Icon
          name={icon}
          size={28}
          className={icon === "loader2" ? "mb-4 motion-safe:animate-spin" : "mb-4"}
        />
      )}
      <h1 id="auth-title" className={`${styles.heading} text-heading font-semibold`}>
        {title}
      </h1>
      {children && <p className="mt-2 text-sm text-muted-foreground">{children}</p>}
    </header>
  );
}

export function AuthError({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <div
      id={id}
      role="alert"
      className="mb-4 flex items-center gap-2 border-l-2 border-status-danger pl-3 text-sm text-status-danger"
    >
      <Icon name="warning" size={14} className="shrink-0" />
      {children}
    </div>
  );
}

export function AuthButton({
  pending,
  disabled,
  children,
  ...props
}: ComponentProps<typeof Button> & { pending?: boolean }) {
  return (
    <Button
      type="submit"
      {...props}
      variant="primary"
      disabled={pending || disabled}
      className={`${styles.submit} w-full gap-2 font-semibold`}
    >
      {children}
      {pending ? (
        <Icon name="loader2" className="motion-safe:animate-spin" />
      ) : (
        <Icon name="arrowRight" />
      )}
    </Button>
  );
}

export function AuthPrimaryLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link
      to={to}
      className={buttonVariants({ className: `${styles.submit} w-full gap-2 font-semibold` })}
    >
      {children}
      <Icon name="arrowRight" />
    </Link>
  );
}

export function AuthFooter({
  to = "/login",
  prompt,
  children = "返回登录",
}: {
  to?: string;
  prompt?: string;
  children?: ReactNode;
}) {
  return (
    <div className="mt-5 text-center text-sm text-muted-foreground">
      {prompt}
      <Link to={to} className={`${styles.link} inline-flex min-h-6 items-center gap-1.5`}>
        {!prompt && <Icon name="arrowLeft" size={14} />}
        {children}
      </Link>
    </div>
  );
}
