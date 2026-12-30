import type { SourceRevisionList } from "@yoao/api-types";
import { check, collection, count, facts, pageInfo, safe, uuid, type Route } from "./desk.ts";
import { labelOf } from "./project-fields.ts";
import { digest, pageQuery, sampleLink, sourceRoute, type SourceRef } from "./source-context.ts";

const acceptance = {
  initial: "首次接纳",
  content_revision: "新内容修订",
  observation_revalidation: "观测重新核验",
  relocation: "重定位",
};

export function revisions(ref: SourceRef, pathDigest = ""): Route {
  const route = sourceRoute(ref, "已接纳修订", async (read, cursor, source) => {
    const params = pageQuery(cursor, { path_digest: pathDigest ? digest(pathDigest) : undefined });
    const page = (await read(
      `/dataset-sources/${ref.sourceId}/revisions${params}`,
    )) as SourceRevisionList;
    const info = pageInfo(page, cursor);
    const rows = page.items.map((item) => {
      const path = digest(item.path_digest);
      check(!pathDigest || path === pathDigest, "返回的修订路径与筛选不符");
      check(typeof item.item_available === "boolean");
      const id = uuid(item.revision_id);
      const kind = labelOf(acceptance, item.acceptance_kind);
      const number = count(item.revision_number);
      const itemId = uuid(item.item_id);
      const sha = digest(item.sha256);
      return {
        id,
        values: {
          path,
          number,
          kind,
          sample: item.item_available ? "可查看" : "不可用",
          time: safe(item.accepted_at),
          sha,
        },
        facts: facts("已接纳修订", {
          来源ID: source.id,
          路径摘要: path,
          修订号: number,
          修订ID: id,
          接纳顺序: count(item.acceptance_order),
          接纳方式: kind,
          接纳时间: item.accepted_at,
          接纳人ID: item.accepted_by_id,
          接纳时样本ID: itemId,
          样本可用: item.item_available,
          内容SHA256: sha,
          前一修订ID: item.previous_revision_id,
          前一路径摘要:
            item.previous_path_digest == null ? null : digest(item.previous_path_digest),
          扫描ID: uuid(item.scan_run_id),
          登记ID: item.registration_id,
        }),
        link: item.item_available ? sampleLink(ref.datasetId, itemId) : undefined,
      };
    });
    return collection(
      [
        ["path", "路径摘要"],
        ["number", "修订"],
        ["kind", "接纳方式"],
        ["sample", "样本"],
        ["time", "接纳时间"],
        ["sha", "内容摘要"],
      ],
      rows,
      {
        ...info,
        summary: `${safe(source.name)} · ${pathDigest || "全部路径"} · 历史接纳不证明原件当前可读`,
        empty: "当前范围没有已接纳修订",
      },
    );
  });
  route.search = {
    label: "路径摘要（64 位小写十六进制，留空查看全部）",
    value: pathDigest,
    apply: (text) => revisions(ref, text.trim()),
  };
  return route;
}
