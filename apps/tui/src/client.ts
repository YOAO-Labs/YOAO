import {
  applyQuery,
  back,
  canDrill,
  changeArea,
  dataOf,
  destinations,
  enter,
  load,
  performanceReport,
  projectPage,
  type Direction,
  type Screen,
} from "./features/browser.ts";
import {
  openOptions,
  searchField,
  tools,
  type EditorResult,
  type InputStep,
  type Options,
} from "./features/controls.ts";
import { assignmentMenu, canAssign } from "./features/assignment.ts";
import { exportMenu, canExport } from "./features/exports.ts";
import { selectedTasks, toggleTask } from "./features/commands.ts";
import {
  deskActions,
  expireDesk,
  filters,
  readDesk,
  searchInput,
  workspace,
} from "./features/collaboration.ts";
import { canManageAI, requireAI } from "./features/ai-access.ts";
import { navigation } from "./features/navigation.ts";
import type { Link } from "./features/desk.ts";
import { asyncRef } from "./features/jobs.ts";
import {
  accepted,
  center,
  inspectJob,
  listJobs,
  receipt,
  review,
  type Confirmation,
  type Display,
  type Extra,
  type Layer,
} from "./features/operations.ts";
import { projectAccess, ProjectAccessLost, type Request } from "./features/projects.ts";
import type { Download } from "./runtime/download.ts";
import { Profiles, type Profile } from "./runtime/profiles.ts";
import {
  HttpFailure,
  Session,
  passwordLogin,
  serverAddress,
  type Identity,
  type Method,
} from "./runtime/session.ts";

type Panel =
  | "servers"
  | "delete"
  | "alias"
  | "address"
  | "email"
  | "secret"
  | "browse"
  | "search"
  | "options"
  | "prompt"
  | "info";
function movement(key: string, pageSize: number) {
  switch (key) {
    case "up":
      return -1;
    case "down":
      return 1;
    case "pageup":
      return -pageSize;
    case "pagedown":
      return pageSize;
    default:
      return 0;
  }
}

function layerProject(layer: Layer) {
  switch (layer.kind) {
    case "desk":
      return layer.access?.projectId;
    case "job":
      return layer.detail.ref.projectId;
    case "jobList":
      return layer.source.projectId;
    case "receipt":
      return undefined;
  }
}

export class Client {
  readonly profiles: Profiles;
  private readonly repaint: () => void;
  private pending?: AbortController;
  private session?: Session;
  private profile?: Profile;
  private editing?: Profile;
  panel: Panel = "servers";
  actor?: Identity;
  screen: Screen | null = null;
  extra?: Extra;
  submitting = false;
  private recentJob?: string;
  private watch?: number;

  get display(): Display | null {
    return this.extra ?? this.screen;
  }
  private menus: { menu: Options; row: number }[] = [];
  prompt?: InputStep;
  infoLine = 0;
  infoLimit = 0;
  help?: "browse" | "servers" | "options";
  get picker() {
    return this.menus.at(-1);
  }
  selection = 0;
  url = "";
  email = "";
  method: Method = "password";
  remember = true;
  persist = false;
  busy = "";
  error = "";

  private readonly download?: Download;

  constructor(profiles: Profiles, repaint: () => void, download?: Download) {
    this.profiles = profiles;
    this.repaint = repaint;
    this.download = download;
  }

  get chosen() {
    return this.profiles.items[this.selection];
  }
  get canToggleRemember() {
    return !this.editing;
  }
  get editingText() {
    return ["alias", "address", "email", "secret", "search", "prompt"].includes(this.panel);
  }
  get connected() {
    return !!this.actor;
  }
  get currentId() {
    return this.profile?.id;
  }

  private stopWatch() {
    clearTimeout(this.watch);
    this.watch = undefined;
  }

  private schedule() {
    this.stopWatch();
    if (this.busy) return;
    if (this.extra?.kind === "desk" && this.extra.expiration) {
      if (this.panel !== "browse" && this.panel !== "info") return;
      const now = Date.now();
      const current = expireDesk(this.extra, now);
      this.extra = current;
      if (current.expiration) {
        this.watch = setTimeout(() => {
          if (this.extra !== current) return;
          this.schedule();
          this.repaint();
        }, current.expiration.at - now);
      }
      return;
    }
    const job = this.extra;
    if (
      job?.kind !== "job" ||
      !job.detail.active ||
      !job.remaining ||
      this.panel !== "browse" ||
      this.error
    )
      return;
    this.watch = setTimeout(() => {
      if (this.extra !== job) return;
      void this.run(
        "核对作业进度",
        async (signal) => {
          const next = await inspectJob(
            this.session!.reader(signal),
            job.detail.ref,
            job.parent,
            job,
            job.remaining - 1,
          );
          signal.throwIfAborted();
          this.extra = next;
        },
        "current",
      );
    }, 2500);
  }

  private cancel() {
    this.stopWatch();
    this.pending?.abort();
    this.pending = undefined;
    this.busy = "";
  }

  private clearEditor() {
    this.menus.length = 0;
    this.prompt = undefined;
    this.help = undefined;
    this.infoLine = 0;
  }

  private disconnect() {
    this.stopWatch();
    this.extra = undefined;
    this.recentJob = undefined;
    this.clearEditor();
    this.session?.close();
    this.session = undefined;
    this.actor = undefined;
    this.screen = null;
    this.profile = undefined;
    this.email = "";
    this.persist = false;
  }

  private recoverAccess(
    error: HttpFailure,
    operation: "open" | "current" | "command" | "mutation",
  ) {
    this.clearEditor();
    this.panel = "browse";
    const data = dataOf(this.screen);
    if (error instanceof ProjectAccessLost) {
      if (this.extra?.kind === "confirm") this.extra = this.extra.returnLayer;
      for (let layer = this.layer; layer; layer = layer.parent) {
        if (layerProject(layer) === error.projectId) this.extra = layer.parent;
      }
      if (data?.project.id === error.projectId) this.screen = data.parent;
    } else if (operation === "mutation") {
      if (this.extra?.kind === "confirm") this.extra = this.extra.returnLayer;
    } else if (operation === "command" || this.extra?.kind === "confirm") {
      this.extra = undefined;
      this.screen = data?.parent ?? null;
    } else if (operation === "current") {
      if (this.extra) this.extra = this.extra.parent;
      else this.screen = data?.parent ?? null;
    }
  }

  private async run(
    label: string,
    work: (signal: AbortSignal) => Promise<void>,
    operation: "open" | "current" | "command" | "mutation" = "open",
  ) {
    this.cancel();
    const controller = new AbortController();
    const { signal } = controller;
    this.pending = controller;
    this.error = "";
    this.busy = label;
    this.repaint();
    try {
      await work(signal);
    } catch (error) {
      if (signal.aborted) return;
      let message = error instanceof Error ? error.message : "操作失败，请重试";
      if (error instanceof HttpFailure && error.status === 401 && this.session) {
        const expired = this.profile;
        this.disconnect();
        this.panel = this.method === "key" ? "secret" : "email";
        if (expired?.saved) {
          try {
            await this.profiles.change(expired, "logout");
          } catch {
            message += "；未能清除密钥环会话";
          }
        }
      } else if (error instanceof HttpFailure && [403, 404].includes(error.status) && this.actor) {
        this.recoverAccess(error, operation);
      }
      if (!signal.aborted) {
        if (this.extra?.kind === "job") this.extra.remaining = 0;
        if (!this.actor && this.session) {
          this.session.close();
          this.session = undefined;
          this.profile = undefined;
          this.persist = false;
        }
        this.error = message;
      }
    } finally {
      if (this.pending === controller) {
        this.pending = undefined;
        this.busy = "";
        this.schedule();
        this.repaint();
      }
    }
  }

  async start(env: Record<string, string | undefined>) {
    await this.run("读取连接", async (signal) => {
      await this.profiles.load();
      signal.throwIfAborted();
      this.panel = "address";
      const startup = this.profiles.startup(env);
      if (startup.kind === "manual") {
        this.url = startup.url;
        this.error = startup.note ?? "";
      } else if (startup.kind === "list") this.panel = "servers";
      else if (startup.kind === "profile") await this.select(startup.profile, signal);
      else {
        this.url = startup.url;
        this.method = "key";
        this.panel = "secret";
        this.remember = false;
        await this.connect(startup.key, signal, "environment");
      }
    });
  }

  private async select(profile: Profile, signal: AbortSignal) {
    this.url = profile.url;
    this.method = profile.method;
    this.remember = true;
    this.panel = "address";
    const credential = await this.profiles.restore(profile);
    signal.throwIfAborted();
    if (credential) {
      this.persist = true;
      await this.connect(credential.token, signal, profile);
    } else if (profile.saved) this.error = "密钥环会话不可用，请重新登录";
  }

  private async connect(token: string, signal: AbortSignal, source?: Profile | "environment") {
    signal.throwIfAborted();
    const session = new Session(this.url, { method: this.method, token });
    this.session = session;
    this.busy = "验证身份";
    this.repaint();
    const restoring = typeof source === "object" ? source : undefined;
    this.profile = restoring;
    const actor = await session.verify(signal);
    signal.throwIfAborted();
    if (restoring && restoring.actorId !== actor.id)
      throw new HttpFailure(401, "保存的账号已变化，请重新登录");
    if (source !== "environment" && this.remember) {
      const previous = this.profiles.items.find(
        (p) => p.url === this.url && p.actorId === actor.id && p.method === this.method,
      );
      const saved = await this.profiles.remember(
        this.url,
        this.editing?.alias ?? previous?.alias ?? "",
        actor,
        this.method,
        this.persist ? session.credential : undefined,
      );
      signal.throwIfAborted();
      if (this.editing && this.editing.id !== saved.id)
        await this.profiles.change(this.editing, "remove");
      signal.throwIfAborted();
      this.profile = saved;
      if (saved.saved) session.onRenew = (credential) => this.profiles.renew(saved, credential);
    }
    this.actor = actor;
    this.recentJob = this.profile?.lastJobId;
    this.editing = undefined;
    this.panel = "browse";
    this.busy = "读取项目";
    this.repaint();
    const screen = await projectPage(session.reader(signal));
    signal.throwIfAborted();
    this.screen = screen;
  }

  private servers() {
    this.stopWatch();
    this.editing = undefined;
    this.panel = "servers";
    this.selection = Math.min(this.selection, Math.max(0, this.profiles.items.length - 1));
    this.error = "";
    this.repaint();
  }

  private async logout() {
    const { session, profile } = this;
    if (!session) return;
    const request = session.logout(new AbortController().signal).then(
      () => true,
      () => false,
    );
    this.disconnect();
    this.servers();
    await this.run("退出登录", async (signal) => {
      if (profile?.saved) await this.profiles.change(profile, "logout");
      if (!(await request) && !signal.aborted) this.error = "本地已退出，未确认服务器是否已注销";
    });
  }

  submit(value: string) {
    if (this.busy) return;
    this.error = "";
    const text = value.trim();
    switch (this.panel) {
      case "alias":
        return this.modify("rename", text);
      case "search":
        return this.navigate((read) => applyQuery(read, this.screen!, text), "current");
      case "prompt":
        return this.choose((read) => this.prompt!.submit(value, read));
      case "address":
        try {
          this.url = serverAddress(text);
          this.panel = this.method === "key" ? "secret" : "email";
        } catch (error) {
          this.error = (error as Error).message;
        }
        break;
      case "email":
        if (!text) this.error = "请输入邮箱";
        else {
          this.email = text;
          this.panel = "secret";
        }
        break;
      case "secret":
        if (!value || (this.method === "key" && !text))
          this.error = this.method === "key" ? "请输入 API Key" : "请输入密码";
        else
          return this.run("正在登录", async (signal) => {
            const token =
              this.method === "key"
                ? text
                : await passwordLogin(this.url, this.email, value, signal);
            await this.connect(token, signal);
          });
        break;
    }
    this.repaint();
  }

  private modify(operation: "rename" | "remove", alias?: string) {
    const profile = this.chosen;
    if (!profile) return;
    return this.run("更新连接", async (signal) => {
      await this.profiles.change(profile, operation, alias);
      if (operation === "remove" && this.currentId === profile.id) this.disconnect();
      if (!signal.aborted) this.servers();
    });
  }

  private navigate(
    work: (read: Request) => Promise<Screen>,
    operation: "open" | "current" = "open",
  ) {
    const session = this.session!;
    return this.run(
      "查询中",
      async (signal) => {
        const next = await work(session.reader(signal));
        signal.throwIfAborted();
        this.clearEditor();
        this.extra = undefined;
        this.screen = next;
        this.panel = "browse";
      },
      operation,
    );
  }

  private get layer() {
    return this.extra?.kind === "confirm" ? undefined : this.extra;
  }

  private openLayer(next: Layer) {
    let depth = 0;
    for (let layer = next.parent; layer; layer = layer.parent) {
      if (++depth >= 32) throw new Error("已打开 32 层页面，请先按 Esc 返回");
    }
    this.extra = next;
  }

  private choose(
    select: (read: Request) => EditorResult | Promise<EditorResult>,
    fromSidebar = false,
  ) {
    return this.run("读取选项", async (signal) => {
      const read = this.session!.reader(signal);
      const next = await select(read);
      signal.throwIfAborted();
      if ("items" in next) {
        this.prompt = undefined;
        if (next.replace === "root") this.menus.length = 0;
        else if (next.replace === "current") this.menus.pop();
        this.menus.push({ menu: next, row: 0 });
        this.panel = "options";
        return;
      }
      if ("submit" in next && !("kind" in next)) {
        this.prompt = next;
        this.panel = "prompt";
        return;
      }
      if ("destination" in next) {
        const previous = this.layer;
        const result = await this.follow(
          read,
          next.destination,
          fromSidebar ? undefined : next.replace ? previous?.parent : previous,
        );
        signal.throwIfAborted();
        if (result.kind === "desk")
          result.navId =
            next.navId ?? (next.replace && previous?.kind === "desk" ? previous.navId : undefined);
        this.openLayer(result);
      } else if ("source" in next || "ref" in next) {
        const result =
          "source" in next
            ? await listJobs(read, next.source, this.layer)
            : await inspectJob(read, next.ref, this.layer);
        signal.throwIfAborted();
        this.openLayer(result);
      } else if ("kind" in next) {
        if (next.kind === "mutation") {
          const origin = this.layer;
          const target =
            !origin && (this.screen?.kind === "tasks" || this.screen?.kind === "entities")
              ? this.screen
              : undefined;
          this.extra = review(target, next, origin);
        } else {
          if (this.screen?.kind !== "tasks") throw new Error("请返回任务列表重新选择");
          this.extra = review(this.screen, next);
        }
      } else {
        const result = await applyQuery(read, this.screen!, next);
        signal.throwIfAborted();
        this.screen = result;
      }
      this.clearEditor();
      this.panel = "browse";
    });
  }

  private confirm(preview: Confirmation) {
    const { target, command } = preview;
    if (command.kind === "mutation") {
      if (command.blocked) {
        this.error = command.blocked;
        this.repaint();
        return;
      }
      return this.run(
        "复核状态",
        async (signal) => {
          if (target && target !== this.screen) {
            this.extra = preview.returnLayer;
            throw new Error("当前页面或筛选已变更，请重新选择后再确认");
          }
          const read = this.session!.reader(signal);
          if (command.verify) {
            try {
              await command.verify(read, this.actor!);
            } catch (error) {
              this.extra = preview.returnLayer;
              throw error;
            }
          }
          signal.throwIfAborted();
          const send = this.session!.sender(signal);
          this.submitting = true;
          this.busy = command.busyLabel;
          this.repaint();
          let outcome;
          try {
            outcome = await command.execute(send);
          } catch (error) {
            const rejected =
              error instanceof HttpFailure && error.status < 500 && error.status !== 408;
            this.extra = preview.returnLayer;
            if (rejected) throw error;
            throw new Error(command.uncertainMessage);
          } finally {
            this.submitting = false;
          }
          let finalReceipt = outcome.receipt;
          let parentLayer = preview.returnLayer;
          let readBackWarning = "";
          if (outcome.readBack) {
            this.busy = "已提交，回读核验";
            this.repaint();
            try {
              const verified = await outcome.readBack(read);
              signal.throwIfAborted();
              if (verified.receipt) finalReceipt = verified.receipt;
              if (verified.refresh?.kind === "viewName" && target && this.screen === target) {
                const { view, clearIfName } = verified.refresh;
                if (!clearIfName || target.query.view === clearIfName) {
                  this.screen = {
                    ...target,
                    query: { ...target.query, view },
                  };
                }
              } else if (
                verified.refresh?.kind === "desk" &&
                preview.returnLayer?.kind === "desk"
              ) {
                const desk = preview.returnLayer;
                try {
                  parentLayer = await readDesk(read, this.actor!, desk.route, desk.parent, {
                    previous: desk,
                    direction: verified.refresh.direction,
                  });
                } catch (refreshError) {
                  if (
                    refreshError instanceof HttpFailure &&
                    refreshError.status === 422 &&
                    verified.refresh.direction === "refresh"
                  ) {
                    parentLayer = await readDesk(read, this.actor!, desk.route, desk.parent, {
                      previous: desk,
                      direction: "first",
                    });
                  } else {
                    throw refreshError;
                  }
                }
                signal.throwIfAborted();
              } else if (
                verified.refresh?.kind === "deskParent" &&
                preview.returnLayer?.kind === "desk"
              ) {
                const grandParent = preview.returnLayer.parent;
                if (grandParent?.kind === "desk") {
                  parentLayer = await readDesk(
                    read,
                    this.actor!,
                    grandParent.route,
                    grandParent.parent,
                    { previous: grandParent, direction: "refresh" },
                  );
                  signal.throwIfAborted();
                } else {
                  parentLayer = grandParent;
                }
              }
            } catch (error) {
              if (signal.aborted) throw error;
              readBackWarning =
                error instanceof Error
                  ? `操作已提交，但回读刷新失败：${error.message}`
                  : "操作已提交，但回读刷新失败，请返回后按 r 核对";
            }
          }
          this.extra = receipt(finalReceipt, parentLayer);
          if (readBackWarning) this.error = readBackWarning;
        },
        "mutation",
      );
    }
    if (command.kind === "assignment" && command.blocked) {
      this.error = command.blocked;
      this.repaint();
      return;
    }
    return this.run(
      "复核权限",
      async (signal) => {
        if (!target || target.kind !== "tasks" || target !== this.screen)
          throw new Error("任务范围已变更，请重新选择");
        const read = this.session!.reader(signal);
        const access = await projectAccess(read, target.project.id, this.actor!);
        signal.throwIfAborted();
        if (!(command.kind === "assignment" ? canAssign(access) : canExport(access)))
          throw new HttpFailure(403, "权限已变化，操作未提交，请重新打开项目");
        const send = this.session!.sender(signal);
        this.submitting = true;
        this.busy = command.kind === "assignment" ? "正在提交分派" : "正在提交导出";
        this.repaint();
        try {
          if (command.kind === "assignment") {
            const result = await command.apply(send);
            this.extra = receipt(result);
            for (const id of result.succeeded) target.marked.delete(id);
          } else {
            const id = await command.submit(send, preview.key!);
            this.recentJob = id;
            this.extra = accepted(id);
          }
        } catch (error) {
          const rejected =
            error instanceof HttpFailure && error.status < 500 && error.status !== 408;
          if (rejected) {
            this.extra = undefined;
            throw error;
          }
          if (command.kind === "export") {
            this.extra = { ...preview, uncertain: true };
            throw new Error("提交结果待核对。按 y 用原幂等键重试，或 Esc 后到作业中心查询");
          }
          this.extra = undefined;
          throw new Error("分派结果待核对，未自动重发。按 r 刷新任务并核实负责人，勿直接重复分派");
        } finally {
          this.submitting = false;
        }
        if (this.extra.kind === "job") {
          const job = this.extra;
          if (this.profile) {
            try {
              await this.profiles.rememberJob(this.profile.id, job.detail.ref.id);
            } catch {
              this.error = "导出已受理，但未能保存本地回执，请记下作业 ID";
            }
          }
          signal.throwIfAborted();
          this.busy = "导出已受理，核对作业";
          this.repaint();
          const next = await inspectJob(read, job.detail.ref);
          signal.throwIfAborted();
          this.extra = next;
        } else {
          this.busy = "已收到分派回执，刷新任务";
          this.repaint();
          const refreshed = await load(read, target, "refresh", this.actor!);
          signal.throwIfAborted();
          this.screen = refreshed;
        }
      },
      "command",
    );
  }

  private follow(read: Request, link: Link, parent?: Layer) {
    if ("kind" in link && link.kind === "job") return inspectJob(read, asyncRef(link.id), parent);
    if ("kind" in link && link.kind === "receipt") {
      requireAI(this.actor!);
      return inspectJob(read, link.ref, parent);
    }
    return readDesk(read, this.actor!, link, parent);
  }

  private showExtra(
    fetch: (read: Request) => Promise<Layer>,
    operation: "open" | "current" = "open",
  ) {
    return this.run(
      "查询中",
      async (signal) => {
        const result = await fetch(this.session!.reader(signal));
        signal.throwIfAborted();
        this.openLayer(result);
      },
      operation,
    );
  }

  private jobs() {
    const projectId = this.layer ? layerProject(this.layer) : dataOf(this.screen)?.project.id;
    return center(this.actor!, projectId ?? null, this.recentJob);
  }

  get sidebar() {
    if (!this.actor || this.panel !== "browse" || this.extra?.kind === "confirm") return;
    return navigation(this.actor, this.screen, this.layer);
  }

  openNavigation(id: string) {
    if (this.busy || this.submitting) return;
    const action = this.sidebar?.actions.get(id);
    switch (action?.kind) {
      case "projects": {
        const projects = dataOf(this.screen)?.parent ?? this.screen;
        if (!projects) return this.navigate((read) => load(read, null, "first", this.actor!));
        this.extra = undefined;
        this.screen = projects;
        this.error = "";
        this.schedule();
        this.repaint();
        break;
      }
      case "area":
        return this.navigate((read) => changeArea(read, this.screen!, action.area));
      case "desk":
        return this.choose(action.select, true);
      case "servers":
        return this.servers();
      case "jobs":
        return this.choose(() => this.jobs());
    }
  }

  private browse(key: string, delta: number) {
    const page = this.display;
    if (page && page.kind === "confirm" && key === "y") return this.confirm(page);
    if (page?.kind !== "confirm") {
      const parent = this.layer;
      const actor = this.actor!;
      if (key === "c") return this.servers();
      if (key === "l") return this.logout();
      if (key === "j") return this.choose(() => this.jobs());
      if (["w", "k", "n", "h", "b", "m", "o"].includes(key)) {
        const workspaceMenu = workspace(
          actor,
          key === "w" && !parent ? this.screen : null,
          key === "w" && parent?.kind === "desk" ? parent : undefined,
        );
        if (key === "w") {
          const menu: Options = workspaceMenu;
          menu.items.push({ label: "作业中心", hint: "j 直接打开", select: () => this.jobs() });
          return this.choose(() => menu);
        }
        const shortcut = workspaceMenu.items.find((item) => item.shortcut === key);
        if (shortcut) return this.choose(shortcut.select);
      }
    }
    if (page?.kind === "desk") {
      if (key === "a") {
        const related = page.items[page.row]?.actions;
        const all = related ? [...related, ...(page.actions ?? [])] : page.actions;
        if (all?.length) return this.choose(() => deskActions(`${page.title} · 操作`, all));
      }
      if (key === "f") {
        const related = page.items[page.row]?.choices;
        const choices = related ? [...related, ...(page.choices ?? [])] : page.choices;
        if (choices?.length) return this.choose(() => filters(choices));
      }
      if (key === "/" && page.route.search)
        return this.choose(() => searchInput(this.actor!, page));
      const link = page.items[page.row]?.link;
      if (key === "enter" && link) return this.showExtra((read) => this.follow(read, link, page));
    }
    if (page?.kind === "tasks" && ["space", "u", "a", "e"].includes(key)) {
      if (!canAssign(page.access) && !canExport(page.access)) {
        this.error = "当前账号无任务管理权限";
        this.repaint();
        return;
      }
      if (key === "a" || key === "e")
        return this.choose((read) => {
          const selection = selectedTasks(page);
          return key === "a" ? assignmentMenu(read, selection) : exportMenu(read, selection);
        });
      try {
        this.error = "";
        if (key === "u") page.marked.clear();
        else if (page.items.length) toggleTask(page.marked, page.items[page.row].id);
        this.screen = { ...page };
      } catch (error) {
        this.error = (error as Error).message;
      }
      this.repaint();
      return;
    }
    if (page?.kind === "job") {
      const { detail, parent } = page;
      if (key === "r")
        return this.showExtra((read) => inspectJob(read, detail.ref, parent, page), "current");
      const target = detail.target;
      if (key === "enter" && target && canManageAI(this.actor!))
        return this.showExtra((read) => readDesk(read, this.actor!, target, page));
      const source = detail.logs;
      if (key === "g" && source) return this.showExtra((read) => listJobs(read, source, page));
      const file = detail.download;
      if (key === "d" && file && this.download)
        return this.run("正在下载到终端主机", async (signal) => {
          const saved = await this.download!(this.url, file, signal);
          signal.throwIfAborted();
          this.extra = { ...page, file: saved };
        });
    }
    if (page?.kind === "jobList" && key === "enter") {
      const ref = page.items[page.row]?.ref;
      if (ref) return this.showExtra((read) => inspectJob(read, ref, page));
    }
    if (
      this.extra &&
      !["up", "down", "pageup", "pagedown", "i", "enter", "[", "]"].includes(key) &&
      !(
        (page?.kind === "jobList" || page?.kind === "desk") &&
        ["left", "right", "r", "0"].includes(key)
      )
    )
      return;
    if (key === "r" || key === "0" || key === "left" || key === "right") {
      if ((key === "right" && !page?.hasMore) || (key === "left" && !page?.history.length)) return;
      const direction: Direction =
        key === "r" ? "refresh" : key === "0" ? "first" : key === "left" ? "previous" : "next";
      if (page?.kind === "desk")
        return this.showExtra(
          (read) =>
            readDesk(read, this.actor!, page.route, page.parent, { previous: page, direction }),
          "current",
        );
      if (page?.kind === "jobList")
        return this.showExtra(
          (read) => listJobs(read, page.source, page.parent, page, direction),
          "current",
        );
      return this.navigate((read) => load(read, this.screen, direction, this.actor!), "current");
    }
    if (!page) return;
    const area = destinations[Number(key) - 1];
    if (area && this.screen && this.screen.kind !== "projects")
      return this.navigate((read) => changeArea(read, this.screen!, area));
    if (key === "p" && (page.kind === "members" || page.kind === "member"))
      return this.navigate((read) => performanceReport(read, page));
    if (
      key in tools &&
      (page.kind === "members" || page.kind === "tasks" || page.kind === "entities")
    ) {
      return this.choose((read) => openOptions(read, page, key as keyof typeof tools, this.actor));
    }
    if (key === "/") {
      if (searchField(this.screen)) this.panel = "search";
      else this.error = "此范围不支持关键词搜索，请使用筛选或返回列表";
    } else if (key === "[" || key === "]") {
      page.offset = Math.max(
        0,
        Math.min(page.columns.length - 2, page.offset + (key === "]" ? 1 : -1)),
      );
    } else if (delta) {
      page.row = Math.max(0, Math.min(page.items.length - 1, page.row + delta));
    } else if (key === "enter" && (page.items.length || page.kind === "member")) {
      if (
        ["projects", "tasks", "entities", "members", "member"].includes(page.kind) ||
        (page.kind === "statistics" && canDrill(page)) ||
        (page.kind === "entity" && page.parent.schema.entity_scope === "tracks")
      )
        return this.navigate((read) => enter(read, this.screen!, this.actor!));
      key = "i";
    }
    if (key === "i") {
      this.infoLine = 0;
      this.panel = "info";
      this.schedule();
    }
    this.repaint();
  }

  pressRow(row: number, clicks: number, mark: boolean) {
    const page = this.display;
    if (this.panel !== "browse" || !page || this.busy || this.submitting) return;
    page.row = row;
    if (mark && page.kind === "tasks") {
      if (clicks < 2) return this.key("space");
    } else if (clicks === 2) return this.key("enter");
    this.repaint();
  }

  pressOption(row: number) {
    if (this.panel !== "options" || this.busy) return;
    this.picker!.row = row;
    return this.key("enter");
  }

  selectServer(row: number) {
    if (this.panel !== "servers" || this.busy) return;
    this.selection = row;
    this.repaint();
  }

  key(key: string, pageSize = 10) {
    if (this.submitting) return;
    const toggleHelp = key === "?" || key === "f1";
    if (this.help && (key === "escape" || toggleHelp)) {
      this.panel = this.help;
      this.help = undefined;
      this.infoLine = 0;
      this.schedule();
      this.repaint();
      return;
    }
    if (
      toggleHelp &&
      !this.busy &&
      (this.panel === "browse" || this.panel === "options" || this.panel === "servers")
    ) {
      this.help = this.panel;
      this.panel = "info";
      this.infoLine = 0;
      this.schedule();
      this.repaint();
      return;
    }
    const delta = movement(key, pageSize);
    if (key === "escape") {
      this.error = "";
      if (this.busy) {
        this.cancel();
        if (this.extra?.kind === "job") this.extra.remaining = 0;
        if (!this.actor) this.disconnect();
      } else if (this.panel === "prompt") {
        this.prompt = undefined;
        this.panel = this.menus.length ? "options" : "browse";
      } else if (this.panel === "options") {
        this.menus.pop();
        if (!this.menus.length) this.panel = "browse";
      } else if (
        this.panel === "info" ||
        this.panel === "search" ||
        (this.panel === "servers" && this.connected)
      ) {
        this.clearEditor();
        this.panel = "browse";
      } else if (this.panel === "browse" && this.extra) {
        this.extra = this.extra.kind === "confirm" ? this.extra.returnLayer : this.layer?.parent;
      } else if (this.panel === "browse" && this.screen && this.screen.kind !== "projects")
        this.screen = back(this.screen);
      else if (this.panel === "secret" && this.method === "password") this.panel = "email";
      else if (this.panel === "secret" || this.panel === "email") this.panel = "address";
      else this.servers();
      this.schedule();
    } else if (this.busy) return;
    else if (this.panel === "options") {
      const picker = this.picker!;
      const item = picker.menu.items[picker.row];
      if (key === "enter" && item) return this.choose(item.select);
      if (delta)
        picker.row = Math.max(0, Math.min(picker.menu.items.length - 1, picker.row + delta));
    } else if (this.panel === "info") {
      if (delta) {
        const first = Math.min(this.infoLine, this.infoLimit);
        this.infoLine = Math.max(0, Math.min(this.infoLimit, first + delta));
      }
    } else if (this.editingText) {
      if (this.panel === "search" || this.panel === "alias" || this.panel === "prompt") return;
      if (key === "f2") {
        this.method = this.method === "password" ? "key" : "password";
        this.error = "";
        if (this.panel !== "address") this.panel = this.method === "key" ? "secret" : "email";
      } else if (key === "f3" && this.canToggleRemember) {
        this.remember = !this.remember;
        if (!this.remember) this.persist = false;
      } else if (key === "f4" && this.remember && this.profiles.secure)
        this.persist = !this.persist;
    } else if (this.panel === "delete") {
      if (key === "y") return this.modify("remove");
    } else if (this.panel === "servers") {
      const chosen = this.chosen;
      if (key === "a" || (key === "enter" && !chosen)) {
        this.disconnect();
        this.url = "http://localhost:8000";
        this.remember = true;
        this.method = "password";
        this.panel = "address";
      } else if (chosen) {
        if (key === "enter") {
          if (chosen.id === this.currentId) {
            this.panel = "browse";
            this.schedule();
          } else {
            this.disconnect();
            return this.run("连接服务器", (signal) => this.select(chosen, signal));
          }
        }
        if (key === "e") this.panel = "alias";
        if (key === "d") this.panel = "delete";
        if (key === "u") {
          this.disconnect();
          this.editing = chosen;
          this.remember = true;
          this.url = chosen.url;
          this.method = chosen.method;
          this.panel = "address";
        }
        if (delta)
          this.selection = Math.max(
            0,
            Math.min(this.profiles.items.length - 1, this.selection + delta),
          );
      }
    } else if (this.panel === "browse") return this.browse(key, delta);
    this.repaint();
  }
}
