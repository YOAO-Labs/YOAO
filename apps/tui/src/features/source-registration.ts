import type {
  DatasetRegistrationEntryList,
  DatasetRegistrationOut,
  DatasetSourceChangeList,
  DatasetSourceChangeOut,
  DatasetSourceOut,
  SourceMoveCandidateList,
} from "@yoao/api-types";
import { bytes } from "./data-chain.ts";
import {
  check,
  collection,
  count,
  facts,
  pageInfo,
  safe,
  uuid,
  type Content,
  type Route,
  type Row,
} from "./desk.ts";
import { labelOf, section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";
import {
  digest,
  jobRow,
  pageQuery,
  pathFact,
  phases,
  readRegistration,
  readScan,
  reason,
  runFacts,
  runStates,
  sampleLink,
  sourceRoute,
  type RegistrationRef,
} from "./source-context.ts";
import { revisions } from "./source-revisions.ts";

const states = {
  pending: "待核验",
  ready: "已核验待登记",
  registered: "本轮已登记",
  unchanged: "已有样本保留",
  error: "异常",
};
const kinds = {
  added: "新增路径",
  unchanged: "内容与观测相同",
  changed: "已变化",
  not_seen: "本轮未见",
  excluded: "本轮排除",
  unreadable: "核验失败",
};
type State = keyof typeof states | "";
type Kind = DatasetSourceChangeOut["kind"] | "";

function registrationRoute(
  ref: RegistrationRef,
  title: string,
  load: (read: Request, cursor: string | null, run: DatasetRegistrationOut) => Promise<Content>,
): Route {
  return sourceRoute(ref, title, async (read, cursor) => {
    const scan = await readScan(read, ref);
    check(scan.complete, "登记对应的扫描尚未完整");
    const run = await readRegistration(read, ref, ref.registrationId);
    check(run, "本轮尚无登记记录");
    return load(read, cursor, run);
  });
}

function comparisonReady(run: DatasetRegistrationOut) {
  return run.comparison_available && run.comparison_complete;
}

export function registrationSections(
  ref: RegistrationRef,
  run: DatasetRegistrationOut,
  source: DatasetSourceOut,
): Row[] {
  const ready = comparisonReady(run);
  const summary = ready
    ? "按类型查看变化和移动候选"
    : !run.comparison_available
      ? "本轮不支持差异比较"
      : "预检未完成，尚未发布差异";
  return [
    section(
      "registration",
      "预检与登记",
      `${labelOf(phases, run.phase)} · ${labelOf(runStates, run.status)}`,
      runFacts(run, source),
    ),
    ...jobRow(run),
    section(
      "results",
      "登记明细",
      `待登记 ${safe(run.counts.ready_count)} · 登记 ${safe(run.counts.registered_count)} · 保留 ${safe(run.counts.unchanged_count)} · 异常 ${safe(run.counts.error_count)}`,
      facts("登记明细", {
        登记ID: run.id,
        说明: "预检核验内容，确认登记后才新增样本；体量与新增数均为本轮估算",
      }),
      results(ref),
    ),
    section(
      "changes",
      "增量差异",
      summary,
      facts("增量差异", {
        登记ID: run.id,
        比较状态: summary,
        比较基准: "预检开始时已接纳的样本，本轮未见不代表删除",
      }),
      ready ? changes(ref) : undefined,
    ),
  ];
}

function results(ref: RegistrationRef, state: State = ""): Route {
  return registrationRoute(ref, "预检与登记明细", async (read, cursor, run) => {
    const page = (await read(
      `/dataset-registrations/${run.id}/entries${pageQuery(cursor, { state })}`,
    )) as DatasetRegistrationEntryList;
    const info = pageInfo(page, cursor);
    const rows = page.items.map((entry) => {
      check(!state || entry.state === state, "登记结果与筛选条件不符");
      const path = pathFact(ref, entry.relative_path, "登记条目");
      const id = digest(entry.path_digest);
      const status = labelOf(states, entry.state);
      const error = reason(entry.error_code);
      const attempts = count(entry.attempts);
      return {
        id,
        values: { path: path.value, status, error, attempts },
        facts: [
          path,
          ...facts("登记条目", {
            登记ID: run.id,
            扫描ID: ref.scanId,
            路径摘要: id,
            结果: status,
            异常原因: error,
            尝试次数: attempts,
            关联样本ID: entry.item_id,
            观测大小: bytes(entry.size_bytes),
            核验SHA256: entry.sha256 == null ? null : digest(entry.sha256),
            预计预览体量: bytes(entry.preview_estimated_bytes),
            预览错误: reason(entry.preview_error),
          }),
        ],
        link: sampleLink(ref.datasetId, entry.item_id),
      };
    });
    return collection(
      [
        ["path", ref.pathLabel],
        ["status", "结果"],
        ["error", "原因"],
        ["attempts", "尝试"],
      ],
      rows,
      {
        ...info,
        summary: `${state ? states[state] : "全部结果"} · 关联旧样本不代表本轮已登记`,
        empty: "当前范围没有登记条目",
        choices: [
          { label: "全部结果", link: results(ref) },
          ...(Object.keys(states) as (keyof typeof states)[]).map((key) => ({
            label: states[key],
            hint: safe(run.counts[`${key}_count`]),
            link: results(ref, key),
          })),
        ],
      },
    );
  });
}

async function comparisonPage(
  read: Request,
  run: DatasetRegistrationOut,
  cursor: string | null,
  kind: Kind,
) {
  check(comparisonReady(run), "本轮尚未发布完整差异");
  const page = (await read(
    `/dataset-registrations/${run.id}/changes${pageQuery(cursor, { kind })}`,
  )) as DatasetSourceChangeList;
  const info = pageInfo(page, cursor);
  check(page.complete, "比较未完成，不能将未见路径视为已删除");
  check(
    page.items.every((entry) => !kind || entry.kind === kind),
    "比较结果与筛选条件不符",
  );
  return { page, info };
}

function outcome(entry: DatasetSourceChangeOut) {
  if (entry.relocated_to_path != null) return "已重定位，保留样本";
  if (entry.accepted_revision_id) {
    if (entry.kind === "added") return "已接纳新增路径";
    return entry.accepted_item_id === entry.before_item_id
      ? "已重新核验，保留样本"
      : "已接纳为新修订";
  }
  if (entry.reason) return reason(entry.reason);
  if (entry.registration_state) return labelOf(states, entry.registration_state);
  return entry.kind === "added" ? "待登记" : "—";
}

function changeFacts(ref: RegistrationRef, entry: DatasetSourceChangeOut) {
  return [
    pathFact(ref, entry.relative_path, "比较"),
    ...facts("比较", {
      登记ID: ref.registrationId,
      路径摘要: digest(entry.path_digest),
      差异: labelOf(kinds, entry.kind),
      处理结果: outcome(entry),
      依据: reason(entry.reason),
      登记状态: entry.registration_state == null ? null : labelOf(states, entry.registration_state),
      登记错误: reason(entry.error_code),
      原样本ID: entry.before_item_id == null ? null : uuid(entry.before_item_id),
      原修订ID: entry.before_revision_id,
      原SHA256: entry.before_sha256 == null ? null : digest(entry.before_sha256),
      候选SHA256: entry.candidate_sha256 == null ? null : digest(entry.candidate_sha256),
      已接纳样本ID: entry.accepted_item_id == null ? null : uuid(entry.accepted_item_id),
      已接纳修订ID: entry.accepted_revision_id,
      可接纳新修订: entry.can_accept_revision,
      可重新核验: entry.can_revalidate,
      可查看移动候选: entry.can_relocate,
    }),
    ...(entry.relocated_to_path != null
      ? [pathFact(ref, entry.relocated_to_path, "已重定位至")]
      : []),
  ];
}

function changes(ref: RegistrationRef, kind: Kind = ""): Route {
  return registrationRoute(ref, "增量差异", async (read, cursor, run) => {
    const { page, info } = await comparisonPage(read, run, cursor, kind);
    const keys = Object.keys(kinds) as (keyof typeof kinds)[];
    const totals = keys.map((key) => ({
      label: kinds[key],
      hint: page.counts[key] == null ? "—" : String(count(page.counts[key])),
      link: changes(ref, key),
    }));
    const remaining = count(page.remaining_added_count);
    const pure =
      run.phase === "preflight" &&
      run.status === "completed" &&
      run.counts.error_count === 0 &&
      remaining > 0 &&
      keys.every((key) => key === "added" || key === "unchanged" || page.counts[key] === 0);
    const stats = facts("全轮统计", {
      观测时间: page.observed_at,
      待登记新增: remaining,
      ...Object.fromEntries(totals.map(({ label, hint }) => [label, hint])),
    });
    const rows = page.items.map((entry) => {
      const fields = changeFacts(ref, entry);
      return {
        id: entry.path_digest,
        values: {
          path: fields[0].value,
          kind: labelOf(kinds, entry.kind),
          outcome: outcome(entry),
        },
        facts: [...fields, ...stats],
        link: changeDetail(ref, cursor, kind, entry.path_digest),
      };
    });
    return collection(
      [
        ["path", ref.pathLabel],
        ["kind", "差异"],
        ["outcome", "依据与处理"],
      ],
      rows,
      {
        ...info,
        summary: `${kind ? kinds[kind] : "全部差异"} · ${pure ? "纯新增轮次 · " : ""}待登记新增 ${remaining} · ${safe(page.observed_at)} · 未见不代表删除`,
        counts: totals.map(({ label, hint }) => `${label} ${hint}`).join(" · "),
        choices: [{ label: "全部差异", link: changes(ref) }, ...totals],
        empty: "当前范围没有差异记录",
      },
    );
  });
}

function changeDetail(
  ref: RegistrationRef,
  pageCursor: string | null,
  kind: Kind,
  pathDigest: string,
): Route {
  return registrationRoute(ref, "差异与关联样本", async (read, _cursor, run) => {
    const { page } = await comparisonPage(read, run, pageCursor, kind);
    const entry = page.items.find((item) => item.path_digest === pathDigest);
    check(entry, "此差异已变化，请刷新差异列表");
    const rows = [
      section("detail", labelOf(kinds, entry.kind), outcome(entry), changeFacts(ref, entry)),
    ];
    if (entry.can_relocate) {
      check(
        entry.kind === "not_seen" && entry.before_item_id && entry.before_revision_id,
        "移动候选缺少原样本信息",
      );
      const oldSha = digest(entry.before_sha256);
      const oldPath = pathFact(ref, entry.relative_path, "原路径");
      rows.push(
        section(
          "moves",
          "移动候选",
          "本轮同摘要的新增路径",
          [oldPath, ...facts("原路径", { 原SHA256: oldSha })],
          moves(ref, pathDigest, oldPath.value, oldSha, run.generation),
        ),
      );
    }
    if (entry.before_item_id)
      rows.push(
        section(
          "before",
          "原样本",
          entry.before_item_id,
          facts("原样本", { 样本ID: entry.before_item_id, 修订ID: entry.before_revision_id }),
          sampleLink(ref.datasetId, entry.before_item_id),
        ),
      );
    if (entry.accepted_item_id && entry.accepted_item_id !== entry.before_item_id)
      rows.push(
        section(
          "accepted",
          "已接纳样本",
          entry.accepted_item_id,
          facts("已接纳样本", {
            样本ID: entry.accepted_item_id,
            修订ID: entry.accepted_revision_id,
          }),
          sampleLink(ref.datasetId, entry.accepted_item_id),
        ),
      );
    rows.push(
      section(
        "revisions",
        "此路径的修订历史",
        pathDigest,
        facts("修订历史", { 路径摘要: pathDigest }),
        revisions(ref, pathDigest),
      ),
    );
    return sections(rows, pathFact(ref, entry.relative_path, "比较").value);
  });
}

function moves(
  ref: RegistrationRef,
  oldDigest: string,
  oldPath: string,
  oldSha: string,
  generation: number,
): Route {
  return registrationRoute(ref, "移动候选", async (read, cursor, run) => {
    check(
      comparisonReady(run) &&
        run.generation === generation &&
        run.phase === "preflight" &&
        run.status === "completed",
      "登记状态已变化，请重新查看差异",
    );
    const page = (await read(
      `/dataset-registrations/${run.id}/changes/${digest(oldDigest)}/move-candidates${pageQuery(cursor)}`,
    )) as SourceMoveCandidateList;
    const info = pageInfo(page, cursor);
    const rows = page.items.map((item) => {
      const id = digest(item.path_digest);
      check(id !== oldDigest && item.candidate_sha256 === oldSha, "移动候选与原内容摘要或路径不符");
      const path = pathFact(ref, item.relative_path, "候选");
      return {
        id,
        values: { path: path.value, sha: oldSha },
        facts: [
          { group: "原路径", label: ref.pathLabel, value: oldPath },
          path,
          ...facts("移动候选", {
            登记ID: run.id,
            原路径摘要: oldDigest,
            候选路径摘要: id,
            SHA256: oldSha,
            说明: "同摘要仅为候选，不能证明文件已移动或已重定位",
          }),
        ],
      };
    });
    return collection(
      [
        ["path", ref.pathLabel],
        ["sha", "候选 SHA-256"],
      ],
      rows,
      {
        ...info,
        summary: `仅同内容候选，尚未重定位 · 原路径 ${oldPath}`,
        empty: "没有同内容的新增候选",
      },
    );
  });
}
