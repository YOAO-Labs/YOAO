import { check, collection, facts, safe, type Route, type Row } from "./desk.ts";
import { governancePage } from "./governance-access.ts";

export const platformRoles = {
  super_admin: "超级管理员",
  project_admin: "项目管理员",
  employee: "员工",
  viewer: "观察者",
};
export type PlatformRole = keyof typeof platformRoles;
export const roleKeys = Object.keys(platformRoles) as PlatformRole[];
const duties = { annotator: "标注员", reviewer: "质检员", viewer: "观察者" };

export function platformRole(value: string): PlatformRole {
  check(
    typeof value === "string" && Object.hasOwn(platformRoles, value),
    "无法识别平台角色，请核对服务器版本",
  );
  return value as PlatformRole;
}

export function projectDuty(value?: string | null) {
  if (value == null) return "—";
  check(
    typeof value === "string" && Object.hasOwn(duties, value),
    "无法识别项目职责，请核对服务器版本",
  );
  return duties[value as keyof typeof duties];
}

export function directoryText(value: string | null | undefined) {
  if (value == null || value === "") return "—";
  check(typeof value === "string");
  const text = safe(value);
  return /(?:邀请(?:码|链接)|invite[_ -]?(?:code|link|url)|pass(?:word|wd)|密钥|密码|口令|[\w-]+-key|code)\s*[：:=]|(?:^|\s)(?:~?\/\S|\.\.?\/|[a-z]:\\|(?:curl|wget|sudo|bash|sh|powershell|docker|ssh)\s)|[\r\n]/i.test(
    text,
  )
    ? "[已隐藏]"
    : text;
}

export function timestamp(value?: string | null) {
  if (value == null) return "—";
  check(
    typeof value === "string" &&
      /^\d{4}-\d{2}-\d{2}T[\d:.+Z-]+$/.test(value) &&
      Number.isFinite(Date.parse(value)),
    "时间格式不正确，请刷新后重试",
  );
  return value;
}

const descriptions: Record<PlatformRole, string> = {
  super_admin: "管理全平台，可查看审计和系统设置",
  project_admin: "创建和管理项目，邀请成员，查看报表，配置 AI 模型",
  employee: "在所属项目中按职责标注或质检",
  viewer: "只读浏览项目数据与标注结果",
};
const restrictions: Record<PlatformRole, string> = {
  super_admin: "管理所有项目，可查看全部邀请；不能修改自己的角色或降级最后一名超级管理员。",
  project_admin:
    "负责的项目才有管理权；成员目录限本人和所管项目成员，仅能邀请员工或观察者加入自己负责的项目。跨管理范围的交接须由超级管理员处理。",
  employee: "可在不同项目担任标注员、质检员或观察者；平台角色不直接授予某一项目的操作权限。",
  viewer: "只能以观察者身份加入项目，不能标注或质检。",
};

const grants: [string, string[], string[], string[]][] = [
  ["项目", ["删除项目", "转让项目"], ["创建项目", "编辑项目", "导出项目"], []],
  ["任务", [], ["分配任务"], ["执行标注", "审核任务", "通过任务", "驳回任务"]],
  [
    "用户 / 数据组",
    ["修改角色"],
    ["查看用户", "邀请用户", "导出用户", "管理数据组", "管理邀请"],
    [],
  ],
  ["数据集 / 存储", ["管理存储"], ["创建数据集", "删除数据集", "关联项目"], []],
  ["AI / 审计 / 设置", ["查看审计", "系统设置"], ["触发 AI", "管理模型服务"], []],
];

export function roles(): Route {
  return governancePage("角色与权限", "teamManager", async (_read, _cursor, actor) => {
    const rows = roleKeys.map((role, index): Row => {
      const name = platformRoles[role],
        description = descriptions[role];
      const fields = facts("平台角色", {
        角色: name,
        当前身份: role === actor.role,
        说明: description,
        权限范围: restrictions[role],
        项目职责:
          role === "super_admin" || role === "project_admin"
            ? "管理员不通过新增成员职责获得管理权"
            : "以具体项目的成员身份为准",
      });
      for (const [group, ...levels] of grants) {
        fields.push(
          ...facts(group, {
            已授予: levels.slice(index).flat().join("、") || "无",
            未授予: levels.slice(0, index).flat().join("、") || "无",
          }),
        );
      }
      return { id: role, values: { name, kind: "平台角色", description }, facts: fields };
    });
    for (const [key, name] of Object.entries(duties)) {
      const description =
        key === "annotator" ? "可写入标注" : key === "reviewer" ? "可审核、导出标注" : "只读";
      rows.push({
        id: `project:${key}`,
        values: { name, kind: "项目职责", description },
        facts: facts("项目职责", {
          职责: name,
          适用账号: key === "viewer" ? "员工、平台观察者" : "员工",
          可查看: "所属项目、项目成员和任务",
          额外权限: description,
          管理权限: "不授予项目管理权或成员绩效权限",
          邀请: "指定项目时须指定兼容的职责；账号级邀请不带项目职责。",
        }),
      });
    }
    return collection(
      [
        ["name", "角色"],
        ["kind", "层级"],
        ["description", "说明"],
      ],
      rows,
      {
        summary: "团队版 · 内置权限对照，不代表具体项目授权 · i 查看授予与限制",
      },
    );
  });
}
