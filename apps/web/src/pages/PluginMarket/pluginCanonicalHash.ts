function compareCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const cpA = a.codePointAt(i)!;
    const cpB = b.codePointAt(j)!;
    if (cpA !== cpB) return cpA < cpB ? -1 : 1;
    i += cpA > 0xffff ? 2 : 1;
    j += cpB > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

function serializeCanonical(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("JSON 不能包含 NaN 或 Infinity");
    }
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeCanonical(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareCodePoints);
    const parts: string[] = [];
    for (const key of keys) {
      const child = record[key];
      if (child === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${serializeCanonical(child)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error(`不支持的 JSON 值类型：${typeof value}`);
}

export function canonicalJsonString(payload: Record<string, unknown>): string {
  return serializeCanonical(payload);
}

export async function canonicalJsonSha256(payload: Record<string, unknown>): Promise<string> {
  const encoded = new TextEncoder().encode(canonicalJsonString(payload));
  const digestBuffer = await globalThis.crypto.subtle.digest("SHA-256", encoded);
  const bytes = new Uint8Array(digestBuffer);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function parseStrictJsonObject(
  rawText: string,
  label: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: `请填写或上传 ${label} JSON。` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      error: `${label} 不是合法的 JSON：${err instanceof Error ? err.message : "语法错误"}`,
    };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: `${label} 顶层必须是 JSON 对象（{ ... }）。` };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

export interface TrainerQualificationCheckResult {
  valid: boolean;
  issues: string[];
  passed: boolean;
  pluginId: string | null;
  version: string | null;
  executionMode: string | null;
  capabilitiesDigest: string | null;
  artifactOrEntrypointDigest: string | null;
}

export function inspectTrainerQualificationReport(
  report: Record<string, unknown>,
  expected: {
    pluginId: string;
    version: string;
    executionMode: "container" | "local_process";
    capabilitiesDigest: string;
    artifact: string | null;
  },
): TrainerQualificationCheckResult {
  const issues: string[] = [];
  const passed = report.passed === true;
  if (!passed) {
    issues.push("报告字段 passed 必须为 true。");
  }
  const pluginId = typeof report.plugin_id === "string" ? report.plugin_id : null;
  if (pluginId !== expected.pluginId) {
    issues.push(`plugin_id 不匹配（期望 ${expected.pluginId}，实际 ${pluginId ?? "缺失"}）。`);
  }
  const version = typeof report.version === "string" ? report.version : null;
  if (version !== expected.version) {
    issues.push(`version 不匹配（期望 ${expected.version}，实际 ${version ?? "缺失"}）。`);
  }
  const executionMode = typeof report.execution_mode === "string" ? report.execution_mode : null;
  if (executionMode !== expected.executionMode) {
    issues.push(
      `execution_mode 不匹配（期望 ${expected.executionMode}，实际 ${executionMode ?? "缺失"}）。`,
    );
  }
  const capabilitiesDigest =
    typeof report.capabilities_digest === "string" ? report.capabilities_digest : null;
  if (capabilitiesDigest !== expected.capabilitiesDigest) {
    issues.push("capabilities_digest 与当前已登记能力快照摘要不一致。");
  }

  let artifactOrEntrypointDigest: string | null = null;
  if (expected.executionMode === "container") {
    artifactOrEntrypointDigest = typeof report.artifact === "string" ? report.artifact : null;
    if (artifactOrEntrypointDigest !== expected.artifact) {
      issues.push("artifact 与当前已登记容器镜像摘要不一致。");
    }
  } else {
    artifactOrEntrypointDigest =
      typeof report.entrypoint_digest === "string" ? report.entrypoint_digest : null;
    if (!artifactOrEntrypointDigest) {
      issues.push("本地隔离进程模式要求报告包含 entrypoint_digest。");
    }
  }

  return {
    valid: issues.length === 0,
    issues,
    passed,
    pluginId,
    version,
    executionMode,
    capabilitiesDigest,
    artifactOrEntrypointDigest,
  };
}
