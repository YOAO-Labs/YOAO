import { HttpFailure, type Identity } from "../runtime/session.ts";
import { collection, facts, type Link, type Route, type Row } from "./desk.ts";

export type Scope = "all" | "manager" | "root" | "teamManager" | "teamRoot";

export function permits(actor: Identity, scope: Scope) {
  const root = actor.role === "super_admin";
  const manager = root || actor.role === "project_admin";
  switch (scope) {
    case "all":
      return manager || actor.role === "employee" || actor.role === "viewer";
    case "manager":
      return manager;
    case "root":
      return root;
    case "teamManager":
      return manager && actor.edition === "team";
    case "teamRoot":
      return root && actor.edition === "team";
  }
}

export function governancePage(title: string, scope: Scope, load: Route["load"]): Route {
  return {
    title,
    async load(read, cursor, actor, access) {
      if (!permits(actor, scope)) throw new HttpFailure(403, "当前账号或版本无权查看此项");
      return load(read, cursor, actor, access);
    },
  };
}

export type Section = [group: string, name: string, description: string, link: Link];

export function sections(summary: string, entries: Section[]) {
  const rows = entries.map(
    ([kind, name, description, link]): Row => ({
      id: name,
      values: { kind, name, summary: description },
      facts: facts(kind, { 栏目: name, 内容: description }),
      link,
    }),
  );
  return collection(
    [
      ["kind", "范围"],
      ["name", "栏目"],
      ["summary", "可查看的信息"],
    ],
    rows,
    { summary },
  );
}
