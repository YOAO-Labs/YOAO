import type {
  GroupPage,
  InvitationOut,
  InvitationPage,
  InvitationStats,
  ProjectPage,
  UserPage,
  UserPageItem,
  UsersStats,
} from "@yoao/api-types";
import type { Identity } from "../runtime/session.ts";
import {
  check,
  collection,
  count,
  facts,
  limit,
  pageInfo,
  query,
  uuid,
  type Choice,
  type Route,
  type Row,
} from "./desk.ts";
import {
  governancePage,
  permits,
  sections,
  type Scope,
  type Section,
} from "./governance-access.ts";
import { handoff, roleImpact } from "./organization-previews.ts";
import {
  directoryText,
  platformRole,
  platformRoles,
  projectDuty,
  roleKeys,
  roles,
  timestamp,
  type PlatformRole,
} from "./organization-roles.ts";
import type { Request } from "./projects.ts";

const accountStatuses = { active: "启用账号", inactive: "已停用", all: "全部账号" };
const presence = { online: "在线", offline: "离线", busy: "忙碌" };
const disabledKinds = {
  suspended: "停用（可恢复）",
  emergency_suspended: "紧急停用",
  deleted: "已删除",
  historical_unknown: "历史未知状态",
};
const invitationStatuses = {
  all: "全部状态",
  pending: "待接受",
  accepted: "已接受",
  expired: "已过期",
  revoked: "已撤销",
};
type Selection = { id: string; name: string };
type CommonFilters = { search?: string; role?: PlatformRole; project?: Selection };
type Members = CommonFilters & {
  kind: "members";
  status: keyof typeof accountStatuses;
  group?: Selection;
};
type Invitations = CommonFilters & {
  kind: "invitations";
  status: keyof typeof invitationStatuses;
  scope: "me" | "all";
};
type Filters = Members | Invitations;
const initialMembers: Members = { kind: "members", status: "active" };
const initialInvitations: Invitations = { kind: "invitations", status: "all", scope: "me" };

export function organization(): Route {
  return governancePage("用户与权限", "teamManager", async (_read, _cursor, actor) => {
    const root = permits(actor, "teamRoot");
    return sections(root ? "团队版 · 超级管理员 · 只读" : "团队版 · 项目管理员 · 只读", [
      [
        "账号",
        "成员",
        root ? "账号状态、活跃统计、项目与交接" : "本人及所管项目的成员，不支持按单个项目筛选",
        members(initialMembers),
      ],
      ["权限", "角色", "平台权限与项目职责的区别", roles()],
      ["账号", "数据组", "组说明、全组人数和可见成员", groups(initialMembers)],
      [
        "账号",
        "邀请记录",
        root ? "我邀请的或全部邀请，默认仅本人" : "仅本人发出的邀请",
        invitations(initialInvitations),
      ],
    ]);
  });
}

function scopeOf(filters: Filters): Scope {
  return (filters.kind === "members" ? filters.project : filters.scope === "all")
    ? "teamRoot"
    : "teamManager";
}

function searchable(
  route: Route,
  label: string,
  value: string | undefined,
  apply: (value: string) => Route,
): Route {
  route.search = { label, value: value ?? "", apply: (text) => apply(text.trim()) };
  return route;
}

function paging(page: UserPage | InvitationPage | ProjectPage | GroupPage, cursor: string | null) {
  const info = pageInfo(page, cursor);
  check(
    !info.nextCursor ||
      (page.items.length &&
        !/[\x00-\x20]|:\/\/|(?:token|secret|password|key)=/i.test(info.nextCursor)),
    "分页游标无效，请返回首页",
  );
  check(page.items.length <= limit && (info.total == null || info.total >= page.items.length));
  const ids = new Set<string>();
  for (const item of page.items) {
    const id = uuid(item?.id);
    check(!ids.has(id), "本页有重复记录，请刷新后重试");
    ids.add(id);
  }
  return info;
}

function parameters(f: Filters) {
  check(!f.search || f.search.length <= 255, "搜索内容不能超过 255 个字符");
  return {
    status: f.status,
    role: f.role,
    search: f.search,
    project_id: f.project?.id,
    group_id: f.kind === "members" ? f.group?.id : undefined,
    scope: f.kind === "invitations" ? f.scope : undefined,
  };
}

function summary(f: Filters, root: boolean) {
  const labels =
    f.kind === "members"
      ? [
          accountStatuses[f.status],
          root ? "" : "本人及所管项目成员",
          f.group ? `组：${f.group.name}` : "",
        ]
      : [f.scope === "all" ? "全部邀请" : "我邀请的", invitationStatuses[f.status]];
  if (f.role) labels.push(platformRoles[f.role]);
  if (f.project) labels.push(`项目：${f.project.name}`);
  if (f.search) labels.push(`搜索：${directoryText(f.search)}`);
  return labels.filter(Boolean).join(" · ");
}

function choices(f: Filters, root: boolean): Choice[] {
  const common = (change: CommonFilters) =>
    f.kind === "members" ? members({ ...f, ...change }) : invitations({ ...f, ...change });
  const items: Choice[] = [
    {
      label: "清空筛选",
      link: f.kind === "members" ? members(initialMembers) : invitations(initialInvitations),
    },
  ];
  if (f.kind === "members") {
    for (const status of Object.keys(accountStatuses) as Members["status"][])
      items.push({ label: accountStatuses[status], link: members({ ...f, status }) });
    items.push({ label: "按数据组筛选", hint: f.group?.name, link: groups(f) });
    if (f.group) items.push({ label: "全部数据组", link: members({ ...f, group: undefined }) });
  } else {
    if (root) {
      items.push({ label: "我邀请的", link: invitations({ ...f, scope: "me" }) });
      items.push({ label: "全部邀请", link: invitations({ ...f, scope: "all" }) });
    }
    for (const status of Object.keys(invitationStatuses) as Invitations["status"][])
      items.push({ label: invitationStatuses[status], link: invitations({ ...f, status }) });
  }
  if (root || f.kind === "invitations") {
    items.push({ label: "按项目筛选", hint: f.project?.name, link: projects(f) });
    if (f.project) items.push({ label: "全部项目", link: common({ project: undefined }) });
  }
  items.push({ label: "全部角色", link: common({ role: undefined }) });
  for (const role of roleKeys) items.push({ label: platformRoles[role], link: common({ role }) });
  return items;
}

function projects(source: Filters | { kind: "membership"; memberId: string }, search = ""): Route {
  const membership = source.kind === "membership";
  const scope = membership
    ? "teamManager"
    : source.kind === "members"
      ? "teamRoot"
      : scopeOf(source);
  const route = governancePage(
    membership ? "成员所属项目" : "选择筛选项目",
    scope,
    async (read, cursor) => {
      const params = query({
        limit,
        cursor,
        include_total: !cursor,
        search,
        member_id: membership ? source.memberId : undefined,
      });
      const page = (await read(`/projects/query${params}`)) as ProjectPage;
      const info = paging(page, cursor);
      const rows = page.items.map((p): Row => {
        const id = p.id,
          name = directoryText(p.name),
          display = directoryText(p.display_id),
          owner = directoryText(p.owner_name);
        const project = { id, name };
        return {
          id,
          values: { name, display, owner },
          facts: facts("项目", { 项目: name, 项目编号: display, 项目ID: id, 负责人: owner }),
          link:
            source.kind === "membership"
              ? { kind: "project", projectId: id }
              : source.kind === "members"
                ? members({ ...source, project })
                : invitations({ ...source, project }),
        };
      });
      return collection(
        [
          ["name", "项目"],
          ["display", "编号"],
          ["owner", "负责人"],
        ],
        rows,
        {
          ...info,
          summary: [
            membership ? "仅列出可见的成员关系，负责人身份不等同于成员" : "Enter 选定项目",
            search && directoryText(search),
          ]
            .filter(Boolean)
            .join(" · "),
          empty: "没有符合条件的可见项目",
        },
      );
    },
  );
  return searchable(route, "搜索项目名称", search, (text) => projects(source, text));
}

function groups(filters: Members, search = ""): Route {
  const route = governancePage("数据组", scopeOf(filters), async (read, cursor) => {
    const page = (await read(
      `/groups/query${query({ limit, cursor, include_total: !cursor, search })}`,
    )) as GroupPage;
    const info = paging(page, cursor);
    const rows = page.items.map((group): Row => {
      const id = group.id,
        name = directoryText(group.name),
        description = directoryText(group.description);
      const size = group.member_count == null ? "—" : count(group.member_count);
      return {
        id,
        values: { name, size, description },
        facts: facts("数据组", {
          名称: name,
          数据组ID: id,
          全组人数: size,
          说明: description,
          创建时间: timestamp(group.created_at),
          范围: "人数包含停用账号，进入后按当前账号权限和成员筛选查看。",
        }),
        link: members({ ...filters, group: { id, name } }),
      };
    });
    return collection(
      [
        ["name", "数据组"],
        ["size", "全组人数"],
        ["description", "说明"],
      ],
      rows,
      {
        ...info,
        summary: `含停用账号 · Enter 查看可见成员${search ? ` · ${directoryText(search)}` : ""}`,
        empty: "暂无符合条件的数据组",
      },
    );
  });
  return searchable(route, "搜索组名或说明", search, (text) => groups(filters, text));
}

async function usersPage(read: Request, f: Members, cursor: string | null) {
  const page = (await read(
    `/users/query${query({ ...parameters(f), limit, cursor, include_total: false })}`,
  )) as UserPage;
  const info = paging(page, cursor);
  for (const user of page.items) {
    check(
      typeof user.is_active === "boolean" &&
        typeof user.status === "string" &&
        typeof user.email === "string" &&
        typeof user.name === "string",
    );
    check(
      (!f.role || user.role === f.role) &&
        (!f.group || user.group_id === f.group.id) &&
        (f.status === "all" || user.is_active === (f.status === "active")),
      "成员与所选范围不符，请刷新列表",
    );
    check(
      (user.is_managed == null || typeof user.is_managed === "boolean") &&
        (user.is_lifecycle_managed == null || typeof user.is_lifecycle_managed === "boolean"),
    );
  }
  return { items: page.items, ...info };
}

function memberFields(user: UserPageItem, actor: Identity) {
  const role = platformRole(user.role),
    name = directoryText(user.name),
    email = directoryText(user.email),
    group = directoryText(user.group_name);
  const active = user.is_active;
  const status = !active
    ? "已停用"
    : Object.hasOwn(presence, user.status)
      ? presence[user.status as keyof typeof presence]
      : "状态未知";
  const disabled = user.disabled_kind;
  const reason =
    disabled && Object.hasOwn(disabledKinds, disabled)
      ? disabledKinds[disabled as keyof typeof disabledKinds]
      : directoryText(disabled);
  const self = user.id === actor.id,
    root = permits(actor, "teamRoot");
  const allowed = !self && (root || role === "employee") && user.is_managed === true;
  const canHandoff =
    allowed &&
    user.is_lifecycle_managed === true &&
    (active || disabled === "suspended" || disabled === "emergency_suspended");
  const created = timestamp(user.created_at);
  const fields = facts("成员", {
    姓名: name,
    成员ID: user.id,
    邮箱: email,
    平台角色: platformRoles[role],
    数据组: group,
    数据组ID: user.group_id == null ? null : uuid(user.group_id),
    状态: status,
    加入时间: created,
  });
  if (!active)
    fields.push(
      ...facts("停用", {
        类型: reason,
        停用时间: timestamp(user.disabled_at),
        停用原因: directoryText(user.disabled_reason),
        操作人ID: user.disabled_by == null ? null : uuid(user.disabled_by),
      }),
    );
  fields.push(
    ...facts("账号记录", {
      邮箱验证时间: timestamp(user.email_verified_at),
      最近登录: timestamp(user.last_login_at),
      最近在线: timestamp(user.last_seen_at),
      管理员重置密码时间: timestamp(user.password_admin_reset_at),
      注销申请时间: timestamp(user.deactivation_requested_at),
      计划注销时间: timestamp(user.deactivation_scheduled_at),
    }),
    ...facts("管理范围", {
      账号管理标记: user.is_managed,
      交接管理标记: user.is_lifecycle_managed,
      限制: self
        ? "不能修改自己"
        : !root && role !== "employee"
          ? "项目管理员仅可管理员工账号"
          : !allowed
            ? "没有可用的账号管理授权"
            : "目录标记不代表操作授权，以服务端校验为准",
      交接预览: canHandoff
        ? "可查询；涉及其他负责人项目时须由超级管理员处理"
        : "当前权限或账号状态不支持",
      绩效: "成员目录不提供近期标注量和准确率，请在有权限的项目中查看绩效。",
    }),
  );
  return {
    values: { name, email, group, role: platformRoles[role], status, created },
    facts: fields,
    role,
    canHandoff,
    canPreview: allowed && root,
  };
}

function member(filters: Members, anchor: string | null, id: string): Route {
  return governancePage("成员详情", scopeOf(filters), async (read, _cursor, actor) => {
    const page = await usersPage(read, filters, anchor);
    const user = page.items.find((item) => item.id === id);
    check(user, "成员已不在原页，请返回并刷新列表");
    const data = memberFields(user, actor);
    const entries: Section[] = [
      [
        "项目",
        "所属项目",
        "查看当前可见的成员关系",
        projects({ kind: "membership", memberId: id }),
      ],
    ];
    if (user.group_id)
      entries.push([
        "账号",
        "同组成员",
        data.values.group,
        members({ ...initialMembers, group: { id: user.group_id, name: data.values.group } }),
      ]);
    if (data.canPreview)
      entries.push([
        "权限",
        "角色影响预览",
        "项目身份、任务、批次与变更限制",
        roleImpact(id, data.role),
      ]);
    if (data.canHandoff)
      entries.push([
        "账号",
        "离职交接预览",
        "项目职责、任务和锁、合格接收人与阻塞原因",
        handoff(id, data.role),
      ]);
    if (permits(actor, "teamRoot"))
      entries.push(["审计", "审计追溯", "按操作人查看审计记录", { kind: "actorAudit", id }]);
    const content = sections(
      `${data.values.name} · ${data.values.role} · ${data.values.status}`,
      entries,
    );
    content.items.unshift({
      id,
      values: { kind: "账号", name: "成员资料", summary: data.values.email },
      facts: data.facts,
    });
    content.total = content.items.length;
    return content;
  });
}

function members(f: Members): Route {
  const route = governancePage("成员", scopeOf(f), async (read, cursor, actor) => {
    const params = parameters(f);
    const [page, stats, groupsPage] = await Promise.all([
      usersPage(read, f, cursor),
      read(`/users/stats${query(params)}`) as Promise<UsersStats>,
      read("/groups/query?limit=1&include_total=true") as Promise<GroupPage>,
    ]);
    const groupCount = paging(groupsPage, null).total;
    const total = count(stats?.total),
      root = permits(actor, "teamRoot");
    const rows = page.items.map((user): Row => {
      const { values, facts } = memberFields(user, actor);
      return { id: user.id, values, facts, link: member(f, cursor, user.id) };
    });
    return collection(
      [
        ["name", "成员"],
        ["role", "平台角色"],
        ["group", "数据组"],
        ["status", "状态"],
        ["email", "邮箱"],
        ["created", "加入时间"],
      ],
      rows,
      {
        total,
        nextCursor: page.nextCursor,
        choices: choices(f, root),
        summary: summary(f, root),
        counts: `筛选 ${total} 人 · 近 7 日活跃 ${count(stats.weekly_active)} · 在线 ${count(stats.online)} · 平台角色 ${roleKeys.length} · 数据组 ${groupCount ?? "未知"}`,
        empty: "没有符合条件的可见成员",
      },
    );
  });
  return searchable(route, "搜索成员姓名或邮箱", f.search, (search) => members({ ...f, search }));
}

function invitation(invite: InvitationOut, f: Invitations, actor: Identity): Row {
  const inviter = uuid(invite.invited_by),
    projectId = invite.project_id == null ? undefined : uuid(invite.project_id);
  check(
    (f.scope === "all" || inviter === actor.id) &&
      (!f.project || projectId === f.project.id) &&
      (!f.role || invite.role === f.role),
    "邀请记录与所选范围不符",
  );
  check(
    typeof invite.email === "string" &&
      typeof invite.status === "string" &&
      invite.status !== "all" &&
      Object.hasOwn(invitationStatuses, invite.status),
  );
  const status = invitationStatuses[invite.status as Invitations["status"]];
  const role =
    invite.role === "annotator" || invite.role === "reviewer"
      ? `历史角色：${projectDuty(invite.role)}`
      : platformRoles[platformRole(invite.role)];
  const email = directoryText(invite.email),
    group = directoryText(invite.group_name),
    invitedBy = directoryText(invite.invited_by_name);
  const project = projectId ? directoryText(invite.project_name) : "未指定";
  const duty = projectDuty(invite.project_member_role),
    expires = timestamp(invite.expires_at);
  return {
    id: invite.id,
    values: { email, role, status, project, duty, group, invitedBy, expires },
    facts: [
      ...facts("邀请", {
        邮箱: email,
        邀请ID: invite.id,
        状态: status,
        平台角色: role,
        数据组: group,
        项目: project,
        项目ID: projectId,
        项目职责: duty,
        邀请人: invitedBy,
        邀请人ID: inviter,
      }),
      ...facts("时间", {
        发出时间: timestamp(invite.created_at),
        过期时间: expires,
        接受时间: timestamp(invite.accepted_at),
        撤销时间: timestamp(invite.revoked_at),
      }),
    ],
    link: projectId ? { kind: "project", projectId } : undefined,
  };
}

function invitations(f: Invitations): Route {
  const route = governancePage("邀请记录", scopeOf(f), async (read, cursor, actor) => {
    const params = parameters(f);
    const [page, stats] = await Promise.all([
      read(
        `/invitations/query${query({ ...params, limit, cursor, include_total: false })}`,
      ) as Promise<InvitationPage>,
      read(`/invitations/stats${query(params)}`) as Promise<InvitationStats>,
    ]);
    const info = paging(page, cursor),
      root = permits(actor, "teamRoot"),
      total = count(stats?.total);
    return collection(
      [
        ["email", "邮箱"],
        ["status", "状态"],
        ["role", "平台角色"],
        ["project", "项目"],
        ["duty", "项目职责"],
        ["group", "数据组"],
        ["invitedBy", "邀请人"],
        ["expires", "过期时间"],
      ],
      page.items.map((item) => invitation(item, f, actor)),
      {
        total,
        nextCursor: info.nextCursor,
        choices: choices(f, root),
        summary: summary(f, root),
        counts: `筛选 ${total} 条 · 待接受 ${count(stats.pending)} · 已接受 ${count(stats.accepted)} · 已过期 ${count(stats.expired)} · 已撤销 ${count(stats.revoked)}`,
        empty: "没有符合条件的邀请",
      },
    );
  });
  return searchable(route, "搜索邀请邮箱或数据组", f.search, (search) =>
    invitations({ ...f, search }),
  );
}
