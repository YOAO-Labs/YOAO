import type {
  DatasetRegistrationOut,
  DatasetScanEntryList,
  DatasetScanList,
  DatasetSourceOut,
} from "@yoao/api-types";
import { bytes } from "./data-chain.ts";
import {
  check,
  collection,
  facts,
  pageInfo,
  query,
  safe,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import type { Fact } from "./model.ts";
import { labelOf, section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";
import {
  checkRun,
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
  type ScanRef,
  type SourceRef,
} from "./source-context.ts";
import { registrationSections } from "./source-registration.ts";

const filters = {
  all: { label: "全部扫描", query: {} },
  complete: { label: "完整扫描", query: { complete: true } },
  incomplete: { label: "未完整扫描", query: { complete: false } },
  active: { label: "执行中的扫描", query: { active_only: true } },
};
type Filter = keyof typeof filters;

async function scanPage(
  read: Request,
  ref: SourceRef,
  filter: Filter,
  params: string,
  cursor: string | null,
) {
  const page = (await read(`/dataset-sources/${ref.sourceId}/scans${params}`)) as DatasetScanList;
  const info = pageInfo(page, cursor);
  for (const run of page.items) {
    checkRun(run, ref);
    check(typeof run.complete === "boolean" && run.complete === (run.status === "completed"));
    if (filter === "active")
      check(["pending", "running"].includes(run.status), "返回的扫描不在执行中");
    if (filter === "complete" || filter === "incomplete")
      check(run.complete === (filter === "complete"), "扫描结果与筛选条件不符");
  }
  return { items: page.items, info };
}

function history(ref: SourceRef, filter: Filter = "all"): Route {
  const title = filters[filter].label;
  return sourceRoute(ref, "扫描历史", async (read, cursor, source) => {
    const { items, info } = await scanPage(
      read,
      ref,
      filter,
      pageQuery(cursor, filters[filter].query),
      cursor,
    );
    return collection(
      [
        ["time", "开始时间"],
        ["status", "状态"],
        ["files", "观测文件"],
        ["phase", "阶段"],
        ["error", "原因"],
        ["id", "扫描 ID"],
      ],
      items.map((run) => ({
        id: run.id,
        values: {
          time: safe(run.created_at),
          status: labelOf(runStates, run.status),
          files: safe(run.counts.file_count),
          phase: labelOf(phases, run.phase),
          error: reason(run.error_code),
          id: run.id,
        },
        facts: runFacts(run, source),
        link: scan({ ...ref, scanId: run.id }),
      })),
      {
        ...info,
        summary: `${safe(source.name)} · ${title}`,
        empty: "此范围内没有扫描记录",
        choices: (Object.keys(filters) as Filter[]).map((key) => ({
          label: filters[key].label,
          link: history(ref, key),
        })),
      },
    );
  });
}

export async function scanSections(read: Request, ref: SourceRef, source: DatasetSourceOut) {
  const first = async (filter: "active" | "complete") => {
    const page = await scanPage(
      read,
      ref,
      filter,
      query({ ...filters[filter].query, limit: 1, include_total: false }),
      null,
    );
    return page.items[0];
  };
  const [active, complete, registration] = await Promise.all([
    first("active"),
    first("complete"),
    read(
      `/dataset-sources/${ref.sourceId}/active-registration`,
    ) as Promise<DatasetRegistrationOut | null>,
  ]);
  const rows: Row[] = [];
  if (active)
    rows.push(
      section(
        "active",
        "当前扫描",
        labelOf(runStates, active.status),
        runFacts(active, source),
        scan({ ...ref, scanId: active.id }),
      ),
    );
  if (registration !== null) {
    checkRun(registration, ref);
    check(["pending", "running"].includes(registration.status), "返回的登记不在执行中");
    rows.push(
      section(
        "registration",
        "当前预检与登记",
        `${labelOf(phases, registration.phase)} · ${labelOf(runStates, registration.status)}`,
        runFacts(registration, source),
        scan({ ...ref, scanId: uuid(registration.scan_run_id) }, registration.id),
      ),
    );
  }
  if (!rows.length)
    rows.push(
      section(
        "idle",
        "当前执行",
        "空闲",
        facts("当前执行", { 活动扫描: "无", 活动预检或登记: "无" }),
      ),
    );
  rows.push(
    section(
      "history",
      "扫描历史",
      "按轮次查看观测、预检与登记",
      facts("扫描历史", { 来源ID: ref.sourceId, 范围: "全部轮次，按创建时间倒序" }),
      history(ref),
    ),
  );
  if (complete)
    rows.push(
      section(
        "complete",
        "最近完整扫描",
        safe(complete.completed_at ?? complete.created_at),
        runFacts(complete, source),
        scan({ ...ref, scanId: complete.id }),
      ),
    );
  return rows;
}

export function scan(ref: ScanRef, registrationId?: string): Route {
  return sourceRoute(ref, "扫描轮次", async (read, _cursor, source) => {
    const run = await readScan(read, ref);
    const rows = [
      section(
        "scan",
        "扫描状态与统计",
        `${labelOf(runStates, run.status)} · ${labelOf(phases, run.phase)}`,
        runFacts(run, source),
      ),
      ...jobRow(run),
    ];
    if (run.complete) {
      rows.push(
        section(
          "entries",
          "扫描条目",
          "仅观测不等于登记或核验",
          facts("扫描条目", { 扫描ID: run.id, 说明: "登记、内容核验及预览缓存分别记录" }),
          entries(ref),
        ),
      );
      const registration = await readRegistration(read, ref, registrationId);
      if (registration)
        rows.push(
          ...registrationSections(
            { ...ref, registrationId: registration.id },
            registration,
            source,
          ),
        );
      else
        rows.push(
          section(
            "registration",
            "预检与登记",
            "本轮尚无预检记录",
            facts("预检与登记", { 扫描ID: run.id, 登记轮次: "无" }),
          ),
        );
    } else {
      check(registrationId === undefined, "登记对应的扫描尚未完整");
      rows.push(
        section(
          "incomplete",
          "扫描未完成",
          "暂无完整条目与登记结果",
          facts("扫描", { 扫描ID: run.id, 错误原因: reason(run.error_code) }),
        ),
      );
    }
    const stale =
      run.source_revision !== source.config_revision ? " · 来源配置已变化，保留历史" : "";
    return sections(rows, `${safe(source.name)} · ${safe(run.created_at)}${stale}`);
  });
}

function verifiedFacts(receipt: Record<string, unknown>): Fact[] {
  const result = facts("核验回执", {
    SHA256: digest(receipt.sha256),
    内容大小: bytes(receipt.size_bytes),
    文件类型: receipt.file_type,
    媒体类型: receipt.media_type,
    核验时间: receipt.verified_at,
  });
  for (const [key, label] of Object.entries({
    width: "宽度",
    height: "高度",
    duration_seconds: "时长（秒）",
    fps: "帧率",
    codec: "编码",
    container: "容器",
    point_cloud_format: "点云格式",
    point_count: "点数",
    calib_format: "标定格式",
  })) {
    if (receipt[key] != null) result.push({ group: "核验回执", label, value: safe(receipt[key]) });
  }
  if (Array.isArray(receipt.point_fields))
    result.push({
      group: "核验回执",
      label: "点字段",
      value: receipt.point_fields.map(safe).join("、"),
    });
  return result;
}

function entries(ref: ScanRef): Route {
  return sourceRoute(ref, "扫描条目", async (read, cursor) => {
    const run = await readScan(read, ref);
    check(run.complete, "仅能查看完整扫描的条目");
    const page = (await read(
      `/dataset-scans/${ref.scanId}/entries${pageQuery(cursor)}`,
    )) as DatasetScanEntryList;
    const info = pageInfo(page, cursor);
    const rows = page.items.map((entry) => {
      const path = pathFact(ref, entry.relative_path, "扫描观测");
      const state = labelOf(
        { observed: "已观测", captured: "已枚举", skipped: "已跳过", pending: "待扫描" },
        entry.state,
      );
      const size = bytes(entry.size_bytes);
      const verified = entry.content_verified === true;
      const link = sampleLink(ref.datasetId, entry.registered_item_id);
      const id = digest(entry.path_digest);
      const preview =
        entry.preview_state == null
          ? "—"
          : labelOf({ ready: "已缓存", failed: "生成失败" }, entry.preview_state);
      return {
        id,
        values: {
          path: path.value,
          state,
          registered: link ? "已登记" : "无登记关联",
          verified: verified ? "已核验" : "未核验",
          size,
          preview,
        },
        facts: [
          path,
          ...facts("扫描观测", {
            扫描ID: run.id,
            路径摘要: id,
            类型: labelOf({ file: "文件", directory: "目录" }, entry.kind),
            状态: state,
            观测大小: size,
            已登记样本ID: entry.registered_item_id,
            内容已核验: verified,
            预览缓存: preview,
            预览体量: bytes(entry.preview_bytes),
          }),
          ...(verified && entry.verified_content ? verifiedFacts(entry.verified_content) : []),
        ],
        link,
      };
    });
    return collection(
      [
        ["path", ref.pathLabel],
        ["state", "观测"],
        ["registered", "登记"],
        ["verified", "内容核验"],
        ["size", "观测大小"],
        ["preview", "预览缓存"],
      ],
      rows,
      {
        ...info,
        summary: `${safe(run.created_at)} · 历史核验和缓存不代表原件当前可读`,
        empty: "本轮扫描没有条目",
      },
    );
  });
}
