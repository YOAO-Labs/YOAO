import type {
  BuiltinFormatVariant,
  FormatAdapterPluginRecord,
  PublicPluginCatalogStatusItem,
} from "@yoao/api-types";
import { check, count, details, facts, safe, uuid, type Route, type Row } from "./desk.ts";
import {
  caption,
  code,
  flag,
  inventory,
  named,
  number,
  object,
  optionFacts,
  sha,
  stamp,
  strings,
  tiers,
  type Entry,
} from "./extensions-common.ts";
import { accepts, formatId, media, projectSelector } from "./extensions-projects.ts";
import { trainerRegistry } from "./extensions-trainers.ts";
import { trials } from "./extensions-trials.ts";
import { governancePage, permits, sections, type Section } from "./governance-access.ts";
import { section, sections as recordSections } from "./project-fields.ts";

const formatStates = {
  active: "已启用",
  prepared: "已准备",
  disabled: "已停用",
  retired: "已退役",
};
const directions = { import: "导入", export: "导出" };
const adapters = "/admin/format-adapters";

export function formats(): Route {
  return governancePage("格式能力", "all", async (_, __, actor) => {
    const entries: Section[] = [
      ["平台", "内置格式与变体", "适用模态、导入导出能力和停用限制", formatList(false)],
    ];
    if (permits(actor, "root"))
      entries.push(
        ["治理", "格式适配器治理", "内置与外部格式、安装修订和选项约束", formatList(true)],
        [
          "项目",
          "项目导入与导出",
          "按项目核对可用格式、标注与预测目标和交付方式",
          projectSelector(),
        ],
        ["环境", "格式插件隔离要求", "运行方式和隔离限制，不探测主机", isolationRequirements()],
      );
    return sections("只读查看格式能力 · 不执行导入、导出或预检", entries);
  });
}

export function trainers(): Route {
  return governancePage("训练器插件", "root", async () =>
    sections("查看登记和试训记录 · 不启动试训或启用插件", [
      ["治理", "已登记训练器", "框架、资源、参数配置和资格核验", trainerRegistry()],
      ["执行器", "试训历史", "含未登记插件的试训阶段、产物证据和结果", trials()],
    ]),
  );
}

function isolationRequirements() {
  return governancePage("格式插件隔离要求", "root", async () =>
    details(
      facts("隔离要求", {
        内置格式: "平台进程内加载，无需外部运行环境",
        官方适配器: "要求断网隔离，可使用网络命名空间、系统沙箱或受控容器",
        第三方适配器: "要求受控容器、Bubblewrap、macOS 沙箱或 Windows AppContainer",
        隔离不可用时: "拒绝执行，不降级为普通进程",
        当前环境: "未核验。平台的环境查询会启动主机探测，未提供只读快照。",
      }),
      { summary: "以下为运行要求，不能据此判断服务端已就绪" },
    ),
  );
}

function capabilities(values: unknown) {
  check(Array.isArray(values) && values.length);
  return strings(values, (v) => named(directions, v));
}

type Variant = { id: string; name: string; media: string; directions: string };
function variant(v: BuiltinFormatVariant): Variant {
  const id = formatId(v?.format_id);
  return {
    id,
    name: caption(v.label),
    media: media(v.media_types),
    directions: capabilities(v.capabilities),
  };
}

function formatInfo(record: PublicPluginCatalogStatusItem | FormatAdapterPluginRecord) {
  const admin = "format_id" in record;
  const id = formatId(admin ? record.format_id : record.plugin_id);
  const name = caption(record.display_name);
  const tier = named(tiers, record.source_tier);
  const status = named(formatStates, record.status);
  const targets = media(record.media_types);
  const caps = capabilities(record.capabilities);
  check(typeof record.display_name === "string" && record.display_name.trim());
  check(record.variants == null || Array.isArray(record.variants));
  const variants = (record.variants ?? []).map(variant);
  check(new Set(variants.map((v) => v.id)).size === variants.length);
  const identity = facts("格式", {
    名称: name,
    "格式 ID": id,
    说明: caption(record.description),
    来源: tier,
    状态: status,
    适配器版本: code(admin ? record.adapter_version : record.version),
    适用模态: targets,
    声明能力: caps,
    允许停用: flag(record.can_disable),
    依赖方: strings(record.required_by),
    停用限制:
      record.can_disable === false && !record.disable_blocker_reason
        ? "平台能力依赖此格式，不可停用"
        : caption(record.disable_blocker_reason),
  });
  return { id, name, tier, status, targets, caps, variants, identity };
}

function variantFacts(v: Variant) {
  return facts("格式变体", {
    名称: v.name,
    "格式 ID": v.id,
    适用模态: v.media,
    能力: v.directions,
  });
}

function administration(item: FormatAdapterPluginRecord) {
  const builtin = item.source_tier === "builtin";
  const date = (value?: string | null) =>
    builtin && stamp(value).startsWith("1970-01-01T00:00:00") ? "未记录" : stamp(value);
  check(count(item.revision) > 0);
  return facts("治理", {
    "记录 ID": uuid(item.id),
    "插件 ID": code(item.plugin_id),
    "安装 ID": item.installation_id == null ? null : uuid(item.installation_id),
    修订: item.revision,
    清单版本: code(item.manifest_version),
    协议:
      item.protocol_version === "yoao-format-adapter/builtin" ||
      item.protocol_version === "yoao-format-adapter/stdio-v1"
        ? item.protocol_version
        : code(item.protocol_version),
    运行方式: builtin ? "平台进程内" : "stdio · 需断网隔离，环境未探测",
    分组: caption(item.group_label ?? item.group),
    分组说明: caption(item.group_description),
    "制品 SHA-256": sha(item.artifact_sha256),
    创建时间: date(item.created_at),
    更新时间: date(item.updated_at),
    停用时间: date(item.disabled_at),
    退役时间: date(item.retired_at),
  });
}

function formatList(admin: boolean) {
  return inventory(
    admin ? "格式适配器治理" : "内置格式与变体",
    admin ? "root" : "all",
    [
      ["name", "格式"],
      ["status", "状态"],
      ["targets", "适用模态"],
      ["caps", "能力"],
      ["tier", "来源"],
      ["id", "格式 ID"],
    ],
    async (read, actor) => {
      const data = (await read(
        admin ? `${adapters}?include_retired=true` : "/plugins/catalog-status",
      )) as (PublicPluginCatalogStatusItem | FormatAdapterPluginRecord)[];
      check(Array.isArray(data));
      const entries: Entry[] = [];
      for (const item of data) {
        object(item);
        if (!admin) {
          check("extension_point" in item && typeof item.extension_point === "string");
          if (item.extension_point !== "format_adapter" || item.source_tier !== "builtin") continue;
        }
        check(admin === "format_id" in item);
        const { id, name, tier, status, targets, caps, variants, identity } = formatInfo(item);
        const managed = "format_id" in item ? item : undefined;
        const row: Row = {
          id,
          values: { name, status, targets, caps, tier, id },
          facts: [
            ...identity,
            ...(managed ? administration(managed) : []),
            ...variants.flatMap(variantFacts),
          ],
          link: permits(actor, "root")
            ? formatDetail(id, tier, managed?.id, managed?.installation_id)
            : undefined,
        };
        const keywords = [
          strings(item.media_types),
          strings(item.capabilities),
          ...(item.variants ?? []).map((v) => strings(v.media_types)),
        ].join(" ");
        entries.push({ row, tier: admin ? tier : undefined, status, keywords });
      }
      return entries;
    },
  );
}

function formatDetail(
  id: string,
  tier: string,
  recordId?: string,
  installation?: string | null,
  isVariant = false,
): Route {
  return governancePage(isVariant ? "格式变体详情" : "格式适配器详情", "root", async (read) => {
    const item = (await read(`${adapters}/${encodeURIComponent(id)}`)) as FormatAdapterPluginRecord;
    check(
      item?.format_id === id &&
        named(tiers, item.source_tier) === tier &&
        (!recordId || item.id === recordId) &&
        (installation == null || item.installation_id === installation),
      "格式或安装身份已变化，请返回刷新",
    );
    const { name, status, targets, caps, variants, identity } = formatInfo(item);
    const selected = variants.find((v) => v.id === id);
    check(!isVariant || selected, "格式变体与所选记录不符");
    const items = [
      section("identity", "格式与治理", `${status} · ${targets} · ${caps}`, [
        ...identity,
        ...administration(item),
      ]),
    ];
    if (item.source_tier !== "builtin") {
      const manifest = item.manifest == null ? undefined : object(item.manifest);
      const resource = manifest?.resource == null ? undefined : object(manifest.resource);
      items.push(
        section(
          "runtime",
          "安装与隔离",
          "受控标准输入输出 · 环境未探测",
          facts("安装声明", {
            插件版本: code(manifest?.version),
            发布者: caption(manifest?.publisher),
            许可证: caption(manifest?.license),
            "内存上限（MB）": number(resource?.memory_mb),
            隔离要求: item.source_tier === "official" ? "需断网隔离" : "需断网沙箱或受控容器",
          }),
          isolationRequirements(),
        ),
      );
      if (item.capabilities.includes("import")) {
        const spec = item.import_spec == null ? undefined : object(item.import_spec);
        const files = accepts(spec?.accept);
        items.push(
          section("import", "导入约束", `标注 · ${files}`, [
            ...facts("导入", { 目标: "仅标注，不支持预测", 接受文件: files }),
            ...optionFacts("导入", spec?.options),
          ]),
        );
      }
      if (item.capabilities.includes("export")) {
        const spec = item.export_spec == null ? undefined : object(item.export_spec);
        const applicability = item.media_types.includes("image")
          ? "仅图像项目"
          : "声明的模态不支持 stdio 导出";
        items.push(
          section("export", "导出约束", applicability, [
            ...facts("导出", { 适用范围: applicability, 包含媒体: flag(spec?.includes_media) }),
            ...optionFacts("导出", spec?.options),
          ]),
        );
      }
    }
    if (!item.import_spec && !item.export_spec) {
      const options = optionFacts("选项", item.option_schema);
      if (options.length)
        items.push(
          section("options", "格式选项", "合并声明，按项目查看导入与导出分别适用的选项", options),
        );
    }
    if (!isVariant) {
      for (const v of variants)
        items.push(
          section(
            `variant:${v.id}`,
            v.name,
            `${v.media} · ${v.directions}`,
            variantFacts(v),
            v.id === id ? undefined : formatDetail(v.id, tier, undefined, undefined, true),
          ),
        );
    } else if (selected)
      items.unshift(
        section(
          "variant",
          selected.name,
          `${selected.media} · ${selected.directions}`,
          variantFacts(selected),
        ),
      );
    return recordSections(items, `${safe(name)} · ${id} · 格式组能力不代表每个变体均可用`);
  });
}
