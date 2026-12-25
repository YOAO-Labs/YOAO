export interface LocalSessionBootstrapProvider {
  consumeBootstrapToken: () => Promise<string | null> | string | null;
}

declare global {
  interface Window {
    __YOAO_LOCAL_SESSION_BOOTSTRAP__?: LocalSessionBootstrapProvider;
  }
}

let registeredProvider: LocalSessionBootstrapProvider | null = null;

function activeProvider(): LocalSessionBootstrapProvider | null {
  if (registeredProvider) return registeredProvider;
  if (
    typeof window !== "undefined" &&
    window.__YOAO_LOCAL_SESSION_BOOTSTRAP__ &&
    typeof window.__YOAO_LOCAL_SESSION_BOOTSTRAP__.consumeBootstrapToken === "function"
  ) {
    return window.__YOAO_LOCAL_SESSION_BOOTSTRAP__;
  }
  return null;
}

export function registerLocalSessionBootstrapProvider(
  provider: LocalSessionBootstrapProvider | null,
): void {
  registeredProvider = provider;
}

export function hasLocalSessionBootstrapProvider(): boolean {
  return activeProvider() !== null;
}

export async function consumeLocalSessionBootstrapToken(): Promise<string | null> {
  const provider = activeProvider();
  if (!provider) return null;
  const raw = await provider.consumeBootstrapToken();
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}
