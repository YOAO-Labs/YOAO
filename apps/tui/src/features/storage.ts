import { requireStorage } from "./data-chain.ts";
import { check, collection, facts, safe, type Route } from "./desk.ts";
import { bindings, connections, locations, sites } from "./locations.ts";
import { migration } from "./migration.ts";
import { section, sections } from "./project-fields.ts";
import { reclamation, usage, videoFailures } from "./usage.ts";

function roots(): Route {
  return {
    title: "服务端受控根",
    async load(read, _cursor, actor) {
      requireStorage(actor, true);
      const handles = await read("/storage-locations/roots");
      check(Array.isArray(handles));
      return collection(
        [["handle", "受控根标识"]],
        handles.map((handle) => {
          check(typeof handle === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(handle));
          const id = safe(handle);
          return {
            id: `root:${id}`,
            values: { handle: id },
            facts: facts("服务端受控根", { 受控根标识: id }),
          };
        }),
        {
          summary: "仅列出可用标识，不区分是否已登记为存储位置，不核验访问能力。",
          empty: "暂无可用的服务端受控根",
        },
      );
    },
  };
}

export function storage(): Route {
  return {
    title: "存储管理",
    async load(_read, _cursor, actor) {
      requireStorage(actor);
      const paths = facts("路径归属", {
        终端主机: "仅显式下载使用本机目录。这里不会打开本机文件。",
        服务端受控路径: "由平台服务或站点读取，不是终端所在主机的目录。",
        远程对象: "桶与对象键按原值解释，不合并斜杠、不解码、不作为下载链接。",
      });
      function entry(id: string, name: string, summary: string, link: Route) {
        return section(id, name, summary, [{ label: "查看内容", value: summary }, ...paths], link);
      }
      const items = [
        entry("locations", "存储位置", "位置状态、来源、维护与使用范围", locations()),
        entry("connections", "存储连接", "已保存连接及最近的检查结果", connections()),
        entry("videos", "视频处理失败", "处理阶段、失败原因与关联项", videoFailures()),
      ];
      if (actor.role === "super_admin")
        items.push(
          entry("roots", "服务端受控根", "可用的受控根标识，含尚未登记为存储位置的根", roots()),
          entry("bindings", "用途绑定", "各类写入目前使用的存储位置", bindings()),
          entry("sites", "站点与 Agent", "站点、节点与心跳状态", sites()),
          entry("usage", "容量与盘点", "用途用量、物理占用与盘点计划", usage()),
          entry("reclamation", "原件回收", "候选、核验与回收记录", reclamation()),
          entry("migration", "存储迁移", "清单、复制校验与迁移窗口", migration()),
        );
      items.push(section("paths", "路径归属", "终端主机、服务端受控路径、远程对象", paths));
      return sections(items, "只读 · 不测试连接、不启动扫描、不修改绑定");
    },
  };
}
