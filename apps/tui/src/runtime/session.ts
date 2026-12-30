import type { LoginRequest, Token, UserOut } from "@yoao/api-types";

export type Method = "password" | "key";
export type WriteMethod = "POST" | "PATCH" | "PUT" | "DELETE";
export type Identity = Pick<UserOut, "id" | "name" | "role" | "edition">;
export type Credential = { method: Method; token: string };

export function plain(value: string) {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
}

export function serverAddress(input: string): string {
  const address = input.trim();
  if (!/^https?:\/\//i.test(address) || /[\s\\?#]/.test(address) || !URL.canParse(address)) {
    throw new Error("请输入完整的服务器地址，例如 https://yoao.example.com");
  }
  const url = new URL(address);
  if (url.username || url.password || /\/api\/v1\/*$/.test(url.pathname)) {
    throw new Error("填写平台根地址，不要包含账号、密码或 /api/v1");
  }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("远程连接需要 HTTPS；SSH 隧道请使用本机回环地址");
  }
  return url.href.replace(/\/+$/, "");
}

export class HttpFailure extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const messages: Record<number, string> = {
  401: "凭据无效或会话已过期，请重新登录",
  403: "没有访问权限，请核对项目权限和密钥范围",
  404: "无法访问该资源，请核对平台地址或返回上级",
  422: "请求参数不符合服务端要求，请检查输入或平台版本",
  429: "请求过于频繁，请稍后重试",
};

async function call(
  url: string,
  path: string,
  signal: AbortSignal,
  token?: string,
  body?: unknown,
  command?: { expectedStatus: number; key?: string; method?: WriteMethod },
) {
  const timeout = AbortSignal.timeout(15000);
  const method = command?.method ?? (body === undefined ? "GET" : "POST");
  let response: Response;
  try {
    response = await fetch(`${url}/api/v1${path}`, {
      signal: AbortSignal.any([signal, timeout]),
      redirect: "error",
      method,
      headers: {
        Accept: "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(command?.key ? { "Idempotency-Key": command.key } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted) throw new Error("连接超时，请检查网络后重试");
    const reason = String(error);
    if (/certificate|tls|ssl/i.test(reason)) throw new Error("TLS 验证失败，请检查证书和主机名");
    if (/redirect/i.test(reason)) throw new Error("已拒绝重定向，请填写最终平台地址");
    if (/ERR_ACCESS_DENIED|permission denied/i.test(reason))
      throw new Error("终端拒绝了连接，请检查平台地址和运行权限");
    throw new Error("无法连接服务器，请检查网络和平台地址");
  }
  if (command && response.ok && command.expectedStatus !== response.status)
    throw new Error("未收到预期的操作回执");
  if (response.status === 204) return;
  let data;
  try {
    data = await response.json();
  } catch {
    if (response.ok) throw new Error("响应不是 JSON，请核对平台地址与 API 版本");
  }
  if (!response.ok) {
    const status = response.status;
    if (
      status === 422 &&
      ["Invalid Data Manager cursor", "Invalid pagination cursor"].includes(data?.detail)
    ) {
      throw new HttpFailure(status, "分页游标已失效，按 0 从首页重新查询");
    }
    if (command && status === 409) {
      const detail = typeof data?.detail === "string" ? data.detail : "";
      const detailObj =
        data?.detail && typeof data.detail === "object" && !Array.isArray(data.detail)
          ? (data.detail as Record<string, unknown>)
          : undefined;
      const conflict =
        detail === "Task view name already exists"
          ? "同名视图已存在，请更换名称后重试"
          : detail === "Task view project access is busy"
            ? "项目视图访问冲突，请稍后重试"
            : detail === "API key 正在被其他操作修改，请稍后重试"
              ? "API 密钥正在被其他操作修改，请稍后重试"
              : detailObj?.error_code === "plugin_deploy_job_active_or_locked"
                ? "进行中或待核查的中断部署任务不可删除，请先等待完成或确认解锁"
                : detail === "任务已处理或须由部署节点核实，请刷新任务状态。"
                  ? "部署任务已处理或须由部署节点核实，请刷新任务状态"
                  : detailObj?.code === "source_in_use" || detail.includes("source_in_use")
                    ? "数据集仍被项目或其他资源引用，已保留原数据；请先解除关联"
                    : command.key && path.includes("/export")
                      ? "导出意图与服务端记录冲突，请先到作业中心核对"
                      : command.key
                        ? "幂等键冲突或资源正在更新，请刷新后重试"
                        : path.includes("/assignment-apply")
                          ? "分派预览已失效，请刷新任务并重新预览"
                          : "服务端状态已变更或存在冲突，请刷新后重试";
      throw new HttpFailure(status, conflict);
    }
    const detail = typeof data?.detail === "string" ? data.detail : "";
    const commandMessage = !command
      ? undefined
      : status === 404 && detail === "Notification not found or already read"
        ? "通知不存在或已标为已读，请刷新通知列表"
        : status === 404 && detail === "Notification not found"
          ? "通知不存在或已被删除，请刷新通知列表"
          : status === 404 && detail === "Task view not found"
            ? "视图不存在或已被删除，请刷新视图列表"
            : status === 404 && detail === "Batch not found"
              ? "批次不存在或已被删除，请刷新批次列表"
              : status === 404 && detail === "Dataset not found"
                ? "数据集不存在或已被删除，请刷新数据集列表"
                : status === 404 && detail === "Failed prediction not found"
                  ? "失败预测记录不存在，请刷新列表"
                  : status === 404 && detail === "API key 不存在或已吊销"
                    ? "API 密钥不存在或已被吊销，请刷新密钥列表"
                    : status === 404 && detail === "插件部署任务不存在"
                      ? "插件部署任务不存在或已被删除，请刷新列表"
                      : status === 403 && detail === "Only the view owner can edit it"
                        ? "只有视图创建者可以修改或删除此私有视图"
                        : status === 403 &&
                            [
                              "Only project admins can create shared views",
                              "Only project admins can edit shared views",
                              "Only project admins can share views",
                            ].includes(detail)
                          ? "只有项目管理员可以操作项目共享视图"
                          : status === 400 && detail.startsWith("unknown notification type:")
                            ? "服务端不支持此通知类型，请刷新后重试"
                            : undefined;
    const message =
      commandMessage ??
      (data?.detail === "captcha_required"
        ? "需要人机验证，请在 Web 处理或改用已有 API Key"
        : path === "/auth/login" && status === 401
          ? "邮箱或密码错误，请重输密码或按 Esc 修改邮箱"
          : (messages[status] ?? `服务器请求失败（HTTP ${status}），请检查服务状态`));
    throw new HttpFailure(status, message);
  }
  return data;
}

function jwt(data: Token) {
  if (typeof data?.access_token !== "string" || !data.access_token)
    throw new Error("登录响应缺少访问令牌");
  return data.access_token;
}

export async function passwordLogin(
  url: string,
  email: string,
  password: string,
  signal: AbortSignal,
) {
  const body: LoginRequest = { email: email.trim(), password };
  return jwt(await call(url, "/auth/login", signal, undefined, body));
}

export class Session {
  readonly url: string;
  readonly method: Method;
  private token: string;
  private readonly lifetime = new AbortController();
  private renewal?: Promise<Identity>;
  private actor?: Identity;
  onRenew?: (credential: Credential) => Promise<void>;

  constructor(url: string, credential: Credential) {
    this.url = serverAddress(url);
    this.method = credential.method;
    this.token = credential.token;
  }

  get credential(): Credential {
    return { method: this.method, token: this.token };
  }

  close() {
    this.lifetime.abort();
    this.token = "";
    this.onRenew = undefined;
  }

  async logout(signal: AbortSignal) {
    if (this.method === "password") await call(this.url, "/auth/logout", signal, this.token, {});
  }

  private async identify(token: string, signal: AbortSignal): Promise<Identity> {
    const data: UserOut = await call(this.url, "/auth/me", signal, token);
    if (
      !data?.id ||
      typeof data.id !== "string" ||
      typeof data.name !== "string" ||
      typeof data.role !== "string"
    ) {
      throw new Error("服务器未返回有效身份，请核对 API 版本");
    }
    if (
      this.actor &&
      (data.id !== this.actor.id ||
        data.role !== this.actor.role ||
        data.edition !== this.actor.edition)
    )
      throw new HttpFailure(401, "登录身份、角色或版本已变化，请重新登录");
    return { id: data.id, name: plain(data.name), role: plain(data.role), edition: data.edition };
  }

  private async renew() {
    const signal = this.lifetime.signal;
    const next = jwt(await call(this.url, "/auth/refresh", signal, this.token, {}));
    const actor = await this.identify(next, signal);
    signal.throwIfAborted();
    this.actor = actor;
    this.token = next;
    await this.onRenew?.(this.credential);
    return actor;
  }

  private async authorized<T>(
    signal: AbortSignal,
    read: (token: string, signal: AbortSignal) => Promise<T>,
  ) {
    const active = AbortSignal.any([signal, this.lifetime.signal]);
    active.throwIfAborted();
    const token = this.token;
    try {
      return await read(token, active);
    } catch (error) {
      active.throwIfAborted();
      if (!(error instanceof HttpFailure) || error.status !== 401 || this.method !== "password")
        throw error;
      if (token === this.token) {
        this.renewal ??= this.renew().finally(() => {
          this.renewal = undefined;
        });
        await this.renewal;
      }
      active.throwIfAborted();
      return read(this.token, active);
    }
  }

  async verify(signal: AbortSignal) {
    const initial = this.token;
    this.actor = await this.authorized(signal, (token, active) =>
      token !== initial && this.actor ? Promise.resolve(this.actor) : this.identify(token, active),
    );
    return this.actor;
  }

  sender(signal: AbortSignal) {
    const active = AbortSignal.any([signal, this.lifetime.signal]);
    return (
      path: string,
      body: unknown,
      expectedStatus: number,
      key?: string,
      method: WriteMethod = "POST",
    ) => {
      active.throwIfAborted();
      return call(this.url, path, active, this.token, body, { expectedStatus, key, method });
    };
  }

  reader(signal: AbortSignal) {
    return (path: string, body?: unknown) =>
      this.authorized(signal, (token, active) => call(this.url, path, active, token, body));
  }
}
