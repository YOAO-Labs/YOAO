import type { WebPreferences } from "electron";

const ROOT_HANDLE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function parseAuthorizedOrigin(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid authorized app URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:") {
    throw new Error(`Desktop loopback origin must use http:, got ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Authorized app URL must not embed credentials");
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(`Desktop app origin must be loopback, got ${parsed.hostname}`);
  }
  return parsed.origin;
}

export function isAuthorizedSender(
  senderUrl: string | undefined | null,
  authorizedOrigin: string,
): boolean {
  if (!senderUrl || typeof senderUrl !== "string") {
    return false;
  }
  try {
    const parsed = new URL(senderUrl);
    if (parsed.protocol !== "http:") {
      return false;
    }
    return parsed.origin === authorizedOrigin;
  } catch {
    return false;
  }
}

export function isSafeExternalUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > 2048) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function isSafeInAppRoute(rawRoute: unknown): rawRoute is string {
  if (typeof rawRoute !== "string" || rawRoute.length === 0 || rawRoute.length > 512) {
    return false;
  }
  if (!rawRoute.startsWith("/") || rawRoute.startsWith("//") || rawRoute.startsWith("/\\")) {
    return false;
  }
  if (/[\x00-\x1f\x7f]/.test(rawRoute)) {
    return false;
  }
  const segments = rawRoute.split("?", 1)[0].split("/");
  return !segments.some((seg) => seg === ".." || seg === ".");
}

export function validateRootHandle(value: unknown): string {
  if (typeof value !== "string" || !ROOT_HANDLE_PATTERN.test(value)) {
    throw new Error("Invalid root_handle format");
  }
  return value;
}

export function validateOptionalLabel(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error("Label must be a string");
  }
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!cleaned) {
    return undefined;
  }
  return cleaned.slice(0, 120);
}

export function redactSensitiveText(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/yoao_lbt_[A-Za-z0-9._~+/=-]+/g, "[REDACTED_BOOTSTRAP_TOKEN]")
    .replace(
      /(postgresql(?:\+\w+)?|redis|rediss):\/\/([^:\s/@]*):([^@\s/]+)@/gi,
      "$1://$2:[REDACTED]@",
    )
    .replace(
      /\b(SECRET_KEY|YOAO_MASTER_KEY|S3_SECRET_KEY|LOCAL_SESSION_BOOTSTRAP_SECRET|auth_token|password|token)\s*[:=]\s*["']?([^\s"',}]+)["']?/gi,
      "$1=[REDACTED]",
    );
}

export function buildStrictWebPreferences(preloadPath: string): WebPreferences {
  return {
    preload: preloadPath,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    spellcheck: false,
  };
}
