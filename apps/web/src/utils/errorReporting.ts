let captureException: typeof import("@sentry/react").captureException | undefined;

export async function initializeErrorReporting(): Promise<void> {
  const dsn = import.meta.env.VITE_SENTRY_DSN;
  if (!dsn) return;
  try {
    const sdk = await import("@sentry/react");
    sdk.init({
      dsn,
      environment: import.meta.env.MODE ?? "development",
      tracesSampleRate: 0.1,
      integrations: [sdk.browserTracingIntegration()],
    });
    captureException = sdk.captureException;
  } catch (error) {
    console.error("[Sentry] Failed to initialize error reporting", error);
  }
}

export function reportComponentError(
  error: Error,
  componentStack: string | null | undefined,
): void {
  captureException?.(error, { extra: { componentStack } });
}
