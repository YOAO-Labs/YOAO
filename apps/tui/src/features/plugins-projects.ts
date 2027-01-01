import type { ManageablePluginProjectsResponse, PluginUiPanelsResponse } from "@yoao/api-types";
import { HttpFailure } from "../runtime/session.ts";
import { check, collection, count, facts, query, uuid, type Route, type Row } from "./desk.ts";
import { governancePage } from "./governance-access.ts";
import {
  array,
  extensions,
  flag,
  identifier,
  label,
  matching,
  names,
  options,
  text,
} from "./plugins-fields.ts";
import { section, sections } from "./project-fields.ts";
import type { Column } from "./model.ts";

type Target = { plugin_id: string } | { registry_id: string };
const states = { available: "已启用", incompatible: "不兼容", disabled: "显式停用" };

export function manageableProjects(target?: Target, q = "", state?: string): Route {
  const registry = target && "registry_id" in target;
  const scope = registry ? "root" : "manager";
  return {
    ...governancePage(
      target ? "项目兼容性与启用情况" : "可管理项目",
      scope,
      async (read, _cursor, actor) => {
        const context = !target
          ? "未指定推理服务，不判断兼容性"
          : registry
            ? `注册实例 ${uuid(target.registry_id)}`
            : `插件 ${identifier(target.plugin_id)} · 取首个活跃实例，未匹配时仅作兼容性参考`;
        const response = (await read(
          `/plugins/manageable-projects${query(target ?? {})}`,
        )) as ManageablePluginProjectsResponse;
        const projects = array(response?.items);
        check(response.edition === "personal" || response.edition === "team");
        check(!actor.edition || actor.edition === response.edition, "项目列表与当前版本不符");
        const columns: Column[] = [
          ["name", "项目"],
          ["data", "数据类型"],
        ];
        if (target)
          columns.push(["compatible", "兼容"], ["enabled", "已启用"], ["disabled", "显式停用"]);
        const rows: Row[] = [];
        let enabled = 0;
        let incompatible = 0;
        for (const p of projects) {
          const id = uuid(p?.id);
          const name = text(p.name);
          const data = text(p.data_type);
          if (target) {
            check(
              typeof p.compatible === "boolean" &&
                typeof p.already_enabled === "boolean" &&
                typeof p.explicitly_disabled === "boolean",
            );
            if (p.already_enabled) enabled++;
            if (!p.compatible) incompatible++;
            if (
              (state === "available" && !p.already_enabled) ||
              (state === "disabled" && !p.explicitly_disabled) ||
              (state === "incompatible" && p.compatible)
            )
              continue;
          }
          if (!matching(q, [name, id, data])) continue;
          const info = facts("可管理项目", { 名称: name, "项目 ID": id, 数据类型: data });
          if (target)
            info.push(
              ...facts("项目与推理服务", {
                查询依据: context,
                兼容: p.compatible,
                不兼容原因: text(p.incompatible_reason),
                已启用: p.already_enabled,
                显式停用: p.explicitly_disabled,
              }),
            );
          const values: Row["values"] = { name, data };
          if (target) {
            values.compatible = flag(p.compatible);
            values.enabled = flag(p.already_enabled);
            values.disabled = flag(p.explicitly_disabled);
          }
          rows.push({ id, values, facts: info, link: panels(id, scope) });
        }
        return collection(columns, rows, {
          summary: `${response.edition === "personal" ? "个人版" : "团队版"} · ${context}${state ? ` · ${label(states, state)}` : ""}`,
          counts: `可管理 ${projects.length} 项${target ? ` · 已启用 ${enabled} · 不兼容 ${incompatible}` : ""} · 匹配 ${rows.length}`,
          empty: projects.length
            ? "没有匹配的项目，请清除筛选或搜索词"
            : "当前账号没有可管理的项目",
          choices: target
            ? options("全部项目", states, (key) => manageableProjects(target, q, key))
            : undefined,
        });
      },
    ),
    search: {
      label: "搜索项目名称、ID 或数据类型",
      value: q,
      apply: (value) => manageableProjects(target, value.trim(), state),
    },
  };
}

function panels(projectId: string, scope: "root" | "manager"): Route {
  return {
    projectId,
    ...governancePage("项目插件面板", scope, async (read, _cursor, _actor, access) => {
      if (
        access?.projectId !== projectId ||
        !access.isManager ||
        !access.capabilities.includes("project.manage")
      )
        throw new HttpFailure(403, "没有此项目的管理权限，请重新选择项目");
      const response = (await read(
        `/projects/${projectId}/plugin-ui/panels`,
      )) as PluginUiPanelsResponse;
      const items = array(response?.panels);
      const rows = [
        section("project", "项目资料", projectId, facts("项目", { "项目 ID": projectId }), {
          kind: "project",
          projectId,
        }),
      ];
      for (const panel of items) {
        const installation = uuid(panel?.installation_id);
        const name = text(panel.title);
        const plugin = identifier(panel.plugin_id);
        const id = identifier(panel.panel_id);
        rows.push(
          section(`${installation}:${id}`, name, text(panel.plugin_display_name), [
            ...facts("面板声明", {
              标题: name,
              扩展点: label(extensions, panel.extension_point ?? "inference"),
              "面板 ID": id,
              说明: text(panel.description),
              "插件 ID": plugin,
              版本: text(panel.plugin_version),
              "安装 ID": installation,
              安装修订: count(panel.installation_revision),
              位置: text(panel.slot),
              渲染器: text(panel.renderer),
              适用场景: names(panel.contexts),
              初始方法: text(panel.initial_method),
              视图协议: text(panel.view_protocol),
              方法: names(panel.methods),
              提案方法: names(panel.proposal_methods),
            }),
            ...array(panel.rpc_methods ?? []).flatMap((method) =>
              facts("方法声明", {
                方法: text(method.name),
                说明: text(method.description),
                只读: flag(method.read_only),
                输出类型: text(method.output_kind),
                "超时（毫秒）": count(method.timeout_ms),
                视图协议: text(method.view_protocol),
                提案协议: text(method.proposal_protocol),
              }),
            ),
          ]),
        );
      }
      return sections(
        rows,
        `项目内可见 ${items.length} 个面板 · 仅查看声明，不执行插件或打开工作台`,
      );
    }),
  };
}
