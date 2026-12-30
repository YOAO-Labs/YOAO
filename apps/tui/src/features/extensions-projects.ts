import type { FormatDescriptorOut } from "@yoao/api-types";
import { check, collection, facts, query, uuid, type Route, type Row } from "./desk.ts";
import {
  caption,
  code,
  flag,
  named,
  object,
  optionFacts,
  strings,
  tiers,
} from "./extensions-common.ts";
import { governancePage } from "./governance-access.ts";
import { projectAccess, projects } from "./projects.ts";

const modalities = { image: "图像", video: "视频", lidar: "3D 点云" };
const targets = { annotations: "标注", predictions: "预测" };
const panels = {
  prediction_default_image_size: "预测默认图像尺寸",
  video_frame_mode: "视频帧模式",
  lidar_camera_role: "点云相机角色",
  lidar_preflight: "点云预检",
};
const scopes = {
  all: "全部格式",
  annotations: "导入标注",
  predictions: "导入预测",
  export: "导出",
};

export function formatId(value: unknown) {
  check(
    typeof value === "string" &&
      /^[a-z][a-z0-9_-]{1,63}$/.test(value) &&
      code(value) === value &&
      value !== "environment",
    "格式标识无效",
  );
  return value;
}

export function media(values: unknown) {
  check(Array.isArray(values) && values.length);
  return strings(values, (v) => named(modalities, v));
}

export function accepts(value: unknown) {
  return strings(value, (v) =>
    /^(?:\.[a-z0-9][a-z0-9._-]{0,31}|(?:application|image|video|text|audio|model)\/[a-z0-9.+_*-]+)$/i.test(
      v,
    )
      ? v
      : "[已隐藏]",
  );
}

export function projectSelector(search = ""): Route {
  const page = governancePage("项目导入与导出", "root", async (read, cursor) => {
    const result = await projects(read, cursor, search);
    const items = result.items.map((item): Row => {
      const id = uuid(item.id),
        name = caption(item.title);
      const type = Object.hasOwn(modalities, item.dataType)
        ? named(modalities, item.dataType)
        : code(item.dataType);
      return {
        id,
        values: { name, type, id },
        facts: facts("项目", { 名称: name, 模态: type, "项目 ID": id }),
        link: projectFormats(id),
      };
    });
    return collection(
      [
        ["name", "项目"],
        ["type", "模态"],
        ["id", "项目 ID"],
      ],
      items,
      {
        total: result.total,
        nextCursor: result.nextCursor,
        summary: search ? `项目搜索 · ${search}` : "选择项目，查看当前服务端返回的格式约束",
        empty: search ? "没有匹配的项目，可清空搜索" : "没有可查看的项目",
      },
    );
  });
  page.search = {
    label: "项目名称或编号",
    value: search,
    apply: (text) => projectSelector(text.trim() ? caption(text.trim()) : ""),
  };
  return page;
}

function projectFormats(projectId: string, scope: keyof typeof scopes = "all"): Route {
  return governancePage("项目格式能力", "root", async (read, _, actor) => {
    await projectAccess(read, projectId, actor);
    const target = scope === "predictions" || scope === "annotations" ? scope : undefined;
    const direction = target ? "import" : scope === "export" ? "export" : undefined;
    const data = (await read(
      `/projects/${projectId}/formats${query({ direction, target })}`,
    )) as FormatDescriptorOut[];
    check(Array.isArray(data));
    const items = data.map((item): Row => {
      const id = formatId(item?.format_id);
      const name = caption(item.label),
        tier = named(tiers, item.source_tier);
      const imp = item.import_capability,
        exp = item.export_capability;
      check(imp || exp);
      if (imp) {
        object(imp);
        check(Array.isArray(imp.targets) && imp.targets.length);
      }
      if (exp) object(exp);
      check(
        (!target || imp?.targets.includes(target)) && (scope !== "export" || exp),
        "返回格式不符合所选方向",
      );
      const incoming = imp ? strings(imp.targets, (v) => named(targets, v)) : "不支持";
      const outgoing = exp
        ? exp.delivery == null
          ? "支持"
          : named({ async_zip: "异步压缩包", sync_download: "同步下载" }, exp.delivery)
        : "不支持";
      const fields = facts("项目格式", {
        "项目 ID": projectId,
        名称: name,
        "格式 ID": id,
        说明: caption(item.description),
        适用模态: media(item.media_types),
        来源: tier,
        运行方式: named({ in_process: "进程内", stdio: "标准输入输出" }, item.runtime),
        适配器版本: code(item.adapter_version),
        清单版本: code(item.manifest_version),
        分组: caption(item.group_label ?? item.group),
        分组说明: caption(item.group_description),
        依赖方: strings(item.required_by),
        导入目标: incoming,
        导出交付: outgoing,
      });
      if (imp)
        fields.push(
          ...facts("导入", {
            接受文件: accepts(imp.accept),
            平台选项: strings(imp.host_panels, (v) => named(panels, v)),
          }),
          ...optionFacts("导入", imp.options),
        );
      if (exp)
        fields.push(
          ...facts("导出", {
            包含媒体: flag(exp.includes_media),
            支持选择任务: flag(exp.supports_task_selection),
            选择器可见: flag(exp.ui_visible),
            平台选项: strings(exp.host_panels, (v) => named(panels, v)),
          }),
          ...optionFacts("导出", exp.options),
        );
      return { id, values: { name, incoming, outgoing, tier, id }, facts: fields };
    });
    check(new Set(items.map((row) => row.id)).size === items.length);
    return collection(
      [
        ["name", "格式"],
        ["incoming", "导入目标"],
        ["outgoing", "导出交付"],
        ["tier", "来源"],
        ["id", "格式 ID"],
      ],
      items,
      {
        summary: `${scopes[scope]} · 项目 ${projectId} · 不代表有执行权限`,
        empty: "项目未返回符合所选方向的格式",
        choices: (Object.keys(scopes) as (keyof typeof scopes)[]).map((key) => ({
          label: scopes[key],
          link: projectFormats(projectId, key),
        })),
      },
    );
  });
}
