import type { TrainingHubCatalog } from "@yoao/api-types";
import { aiPage, learningPage } from "./ai-access.ts";
import { check, collection, facts, safe, type Choice, type Route, type Row } from "./desk.ts";

const labels: Record<string, string> = { ultralytics: "Ultralytics", libreyolo: "LibreYOLO" };
function frameworkId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value);
}
export function frameworkName(value: string) {
  return value ? (Object.hasOwn(labels, value) ? labels[value] : safe(value)) : "全部框架";
}

export function frameworkChoices(
  projectId: string | undefined,
  history: unknown[],
  select: (framework: string) => Route,
): Choice[] {
  const choices: Choice[] = [{ label: "全部框架", link: select("") }];
  for (const value of new Set(history)) {
    if (frameworkId(value))
      choices.push({ label: frameworkName(value), hint: "本页记录", link: select(value) });
  }
  const load: Route["load"] = async (read) => {
    const path = projectId ? `/projects/${projectId}/training-runs/catalog` : "/training/catalog";
    const data = (await read(path)) as TrainingHubCatalog;
    check(Array.isArray(data?.items));
    const items = data.items.map((trainer): Row => {
      const id = trainer.framework;
      check(frameworkId(id));
      return {
        id,
        values: { name: frameworkName(id), version: safe(trainer.version) },
        facts: facts("训练框架", { 框架: id, 版本: trainer.version }),
        link: select(id),
      };
    });
    return collection(
      [
        ["name", "框架"],
        ["version", "版本"],
      ],
      items,
      {
        summary: "Enter 按框架筛选，保留其他条件",
        empty: "当前仓库没有训练框架，可从历史列表按已有框架筛选",
      },
    );
  };
  const label = "从训练仓库选择框架";
  choices.push({
    label,
    link: projectId ? learningPage(projectId, label, load) : aiPage(label, load),
  });
  return choices;
}
