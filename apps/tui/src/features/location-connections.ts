import type { StorageBindingOut, StorageConnectionOut } from "@yoao/api-types";
import { HttpFailure, type Identity } from "../runtime/session.ts";
import { requireStorage, storedPath } from "./data-chain.ts";
import { check, collection, count, facts, safe, uuid, type Route, type Row } from "./desk.ts";
import { labelOf, section, sections } from "./project-fields.ts";

function connectionFacts(c: StorageConnectionOut, actor: Identity) {
  check(c.kind === "s3" || c.kind === "sftp");
  check(c.scope === "global" || c.scope === "owner");
  if (actor.role !== "super_admin" && c.scope === "owner" && c.created_by !== actor.id) {
    throw new HttpFailure(403, "无权查看此个人连接");
  }
  check(typeof c.secret_set === "boolean");
  return facts("存储连接", {
    名称: c.name,
    "连接 ID": uuid(c.id),
    类型: c.kind.toUpperCase(),
    可见范围: c.scope === "global" ? "全局" : "个人",
    已配置凭据: c.secret_set,
    配置修订: count(c.revision),
    "位置 ID": c.location_id == null ? null : uuid(c.location_id),
    "项目 ID": c.project_id == null ? null : uuid(c.project_id),
    "创建人 ID": c.created_by == null ? null : uuid(c.created_by),
    创建时间: c.created_at,
    更新时间: c.updated_at,
  });
}

function configFacts({ kind, config }: StorageConnectionOut) {
  check(config && typeof config === "object" && !Array.isArray(config));
  if (kind === "s3") {
    return [
      ...facts("对象存储", {
        桶: config.bucket,
        区域: config.region,
        启用加密传输: typeof config.use_ssl === "boolean" ? config.use_ssl : null,
      }),
      { group: "对象存储", label: "远程对象键前缀", value: storedPath(config.base_prefix) },
    ];
  }
  return [
    ...facts("SFTP", {
      端口: config.port == null ? null : count(config.port),
      认证方式:
        config.auth_type === "key" ? "私钥" : config.auth_type === "password" ? "密码" : null,
    }),
    { group: "SFTP", label: "远程受控目录", value: storedPath(config.base_path) },
  ];
}

export function connection(id: string, locationId?: string): Route {
  return {
    title: "存储连接详情",
    async load(read, _cursor, actor) {
      requireStorage(actor);
      const c = (await read(`/storage-connections/${uuid(id)}`)) as StorageConnectionOut;
      check(
        c?.id === id && (locationId === undefined || c.location_id === locationId),
        "连接或关联位置与请求不符",
      );
      const info = connectionFacts(c, actor);
      const rows = [
        section("connection", "连接信息", `${safe(c.name)} · ${c.kind.toUpperCase()}`, info),
        section("config", "远程配置", "隐藏接入地址、账号和凭据", configFacts(c)),
      ];
      if (c.location_id != null) {
        rows.push(
          section("location", "关联存储位置", c.location_id, info, {
            kind: "location",
            locationId: c.location_id,
          }),
        );
      }
      return sections(rows, "仅读取已保存的配置，不测试连接");
    },
  };
}

export function connections(): Route {
  return {
    title: "存储连接",
    async load(read, _cursor, actor) {
      requireStorage(actor);
      const list = (await read("/storage-connections")) as StorageConnectionOut[];
      check(Array.isArray(list));
      return collection(
        [
          ["name", "连接"],
          ["kind", "类型"],
          ["scope", "可见范围"],
          ["credentials", "已配置凭据"],
          ["revision", "修订"],
        ],
        list.map((c) => {
          const info = connectionFacts(c, actor);
          return {
            id: c.id,
            values: {
              name: safe(c.name),
              kind: c.kind.toUpperCase(),
              scope: c.scope === "global" ? "全局" : "个人",
              credentials: safe(c.secret_set),
              revision: c.revision,
            },
            facts: info,
            link: connection(c.id, c.location_id ?? undefined),
          };
        }),
        { empty: "暂无可见的存储连接" },
      );
    },
  };
}

const purposes = {
  annotations: "标注文件",
  datasets: "托管数据集",
  "bug-reports": "问题附件",
  "media-cache": "派生媒体缓存",
  "audit-archive": "审计归档",
  import: "导入暂存",
  export: "导出文件",
  avatars: "用户头像",
  training: "冻结训练数据",
};

function bindingRow(b: StorageBindingOut): Row {
  const purpose = labelOf(purposes, b.purpose);
  const state = labelOf(
    { configured: "已配置", missing: "未配置", mismatch: "配置不匹配" },
    b.state,
  );
  const bucket = storedPath(b.bucket);
  const locationId = b.location_id == null ? null : uuid(b.location_id);
  return {
    id: safe(b.purpose),
    values: {
      purpose,
      state,
      bucket,
      generation: safe(b.generation),
      revision: safe(b.location_config_revision),
    },
    facts: [
      ...facts("当前用途绑定", {
        用途: purpose,
        用途标识: b.purpose,
        状态: state,
        "位置 ID": locationId,
        用途代次: b.generation,
        位置修订: b.location_config_revision,
        读取策略: labelOf({ consumer_owned_compatibility: "对象记录与兼容路径" }, b.read_policy),
        写入策略: labelOf(
          { deployment_mapping: "当前部署目标", current_binding: "当前登记目标" },
          b.write_policy,
        ),
        变更策略: b.change_policy,
      }),
      { group: "当前用途绑定", label: "远程桶 / 前缀", value: bucket },
    ],
    link: locationId ? { kind: "location", locationId } : undefined,
  };
}

export function bindings(): Route {
  return {
    title: "平台用途映射",
    async load(read, _cursor, actor) {
      requireStorage(actor, true);
      const rows = (await read("/storage-locations/bindings")) as StorageBindingOut[];
      check(Array.isArray(rows));
      return collection(
        [
          ["purpose", "用途"],
          ["state", "状态"],
          ["bucket", "远程桶 / 前缀"],
          ["generation", "代次"],
          ["revision", "位置修订"],
        ],
        rows.map(bindingRow),
        {
          summary: "当前绑定只决定新分配，不代表位置在线或历史对象已迁移",
          empty: "服务端未返回用途映射",
        },
      );
    },
  };
}
