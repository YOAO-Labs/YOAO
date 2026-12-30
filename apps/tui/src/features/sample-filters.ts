import type {
  DatasetItemFilters as Filters,
  DatasetItemListResponse,
  DatasetSavedViewList,
  DatasetSceneOptions,
  DatasetWorkbench,
} from "@yoao/api-types";
import { availability, availabilityLabels } from "./data-chain.ts";
import {
  check,
  collection,
  count,
  facts,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Choice,
  type Route,
  type Row,
} from "./desk.ts";
import { sampleRow } from "./sample-fields.ts";

const media = { image: "图片", video: "视频", point_cloud: "3D 点云", other: "其他文件" };
const dimensions = { known: "尺寸已知", unknown: "尺寸未知" };
const fields = { search: "文件名", width: "宽度", height: "高度", extension: "扩展名" };
type Input = keyof typeof fields;
type Status = NonNullable<Filters["availability"]>;

function keyword(text: string) {
  check(typeof text === "string");
  const value = text.trim();
  check(value.length <= 200 || Array.from(value).length <= 200, "搜索词最多 200 个字符");
  return value;
}

function validated(f: Filters): Filters {
  const {
    source_id,
    scene_id,
    media_type,
    availability: state,
    dimension_state,
    min_width,
    max_width,
    min_height,
    max_height,
  } = f;
  if (source_id != null) uuid(source_id);
  if (scene_id != null) uuid(scene_id);
  check(
    media_type == null || (typeof media_type === "string" && Object.hasOwn(media, media_type)),
    "媒体类型无效",
  );
  check(
    state == null || (typeof state === "string" && Object.hasOwn(availabilityLabels, state)),
    "原件状态无效",
  );
  check(
    dimension_state == null ||
      (typeof dimension_state === "string" && Object.hasOwn(dimensions, dimension_state)),
    "尺寸状态无效",
  );
  for (const n of [min_width, max_width, min_height, max_height]) {
    if (n == null) continue;
    check(Number.isInteger(n) && n >= 1 && n <= 10_000_000, "尺寸须为 1 至 10000000 的整数");
    check(dimension_state !== "unknown", "尺寸未知不能与宽高范围同时使用");
  }
  check(
    !(min_width && max_width && min_width > max_width) &&
      !(min_height && max_height && min_height > max_height),
    "最小尺寸不能大于最大尺寸",
  );
  let extension = f.extension;
  if (extension != null) {
    check(
      typeof extension === "string" &&
        extension.length <= 20 &&
        /^\.?[a-zA-Z0-9]+$/.test(extension),
      "扩展名仅支持字母和数字，例如 jpg，最长 20 个字符",
    );
    extension = extension.replace(/^\./, "").toLowerCase();
    if (extension === "jpeg") extension = "jpg";
  }
  return {
    search: f.search == null ? undefined : keyword(f.search),
    source_id,
    scene_id,
    media_type,
    availability: state,
    dimension_state,
    extension,
    min_width,
    max_width,
    min_height,
    max_height,
  };
}

function range(lo?: number | null, hi?: number | null) {
  if (lo == null && hi == null) return "";
  return lo === hi ? String(lo) : `${lo ?? ""}-${hi ?? ""}`;
}

function conditions(f: Filters) {
  const active: Record<string, string> = {};
  if (f.search) active.文件名 = safe(f.search);
  if (f.media_type) active.媒体 = media[f.media_type];
  if (f.extension) active.扩展名 = f.extension;
  if (f.dimension_state) active.尺寸 = dimensions[f.dimension_state];
  if (f.min_width || f.max_width) active.宽度 = range(f.min_width, f.max_width) + " px";
  if (f.min_height || f.max_height) active.高度 = range(f.min_height, f.max_height) + " px";
  if (f.availability) active.原件 = availability(f.availability);
  if (f.source_id) active.来源ID = f.source_id;
  if (f.scene_id) active.场景ID = f.scene_id;
  const summary = Object.entries(active)
    .map(([key, value]) => `${key}：${value}`)
    .join(" · ");
  return { active, summary: summary || "全部样本" };
}

function filterInput(datasetId: string, f: Filters, input: Input): Route["search"] {
  const axis = input === "width" || input === "height";
  const value = axis ? range(f[`min_${input}`], f[`max_${input}`]) : f[input];
  return {
    label: axis ? `${fields[input]}（像素）如 640、640-、-1920 或 640-1920` : fields[input],
    value: value ? safe(value) : "",
    apply(text) {
      const raw = text.trim();
      if (!axis) return browse(datasetId, { ...f, [input]: raw || undefined });
      check(!raw || /^(?:\d+(?:-\d*)?|-\d+)$/.test(raw), "请输入像素数或范围，例如 640-1920");
      const [lo, hi = lo] = raw.split("-");
      return browse(datasetId, {
        ...f,
        [`min_${input}`]: lo ? Number(lo) : undefined,
        [`max_${input}`]: hi ? Number(hi) : undefined,
      });
    },
  };
}

export function browse(
  datasetId: string,
  filters: Filters,
  input: Input = "search",
  viewName?: string,
): Route {
  return {
    title: input === "search" ? "数据样本" : `数据样本 · 按 / 输入${fields[input]}`,
    search: filterInput(datasetId, filters, input),
    async load(read, cursor) {
      const f = validated(filters);
      const page = (await read(
        `/datasets/${uuid(datasetId)}/items` +
          query({ ...f, limit, cursor, include_total: cursor === null }),
      )) as DatasetItemListResponse;
      const paging = pageInfo(page, cursor);
      const rows = page.items.map((item) => {
        if (f.source_id) check(item.availability?.source_id === f.source_id, "样本来源与筛选不符");
        return sampleRow(item, datasetId);
      });
      const { active, summary } = conditions(f);
      const choices: Choice[] = [
        { label: "清除全部筛选", hint: summary, link: browse(datasetId, {}) },
        { label: "个人视图", hint: "选择并应用已保存的筛选条件", link: savedViews(datasetId, f) },
        { label: "来源筛选", hint: active.来源ID, link: workbenchOptions(datasetId, f, "source") },
        { label: "场景筛选", hint: active.场景ID, link: scenes(datasetId, f) },
        {
          label: "原件状态与全量统计",
          hint: active.原件,
          link: workbenchOptions(datasetId, f, "availability"),
        },
      ];
      if (f.source_id)
        choices.push({
          label: "全部来源",
          link: browse(datasetId, { ...f, source_id: undefined }),
        });
      if (f.scene_id)
        choices.push({ label: "全部场景", link: browse(datasetId, { ...f, scene_id: undefined }) });
      if (f.availability)
        choices.push({
          label: "全部原件状态",
          link: browse(datasetId, { ...f, availability: undefined }),
        });
      for (const field of Object.keys(fields) as Input[]) {
        const label = fields[field];
        choices.push({
          label: `${label}筛选`,
          hint: `切换后按 / 输入，留空清除 · 当前：${active[label] ?? "不限"}`,
          link: browse(datasetId, f, field, viewName),
        });
      }
      choices.push({
        label: "全部媒体类型",
        link: browse(datasetId, { ...f, media_type: undefined }),
      });
      for (const key of Object.keys(media) as (keyof typeof media)[]) {
        choices.push({ label: media[key], link: browse(datasetId, { ...f, media_type: key }) });
      }
      const noBounds = {
        ...f,
        dimension_state: undefined,
        min_width: undefined,
        max_width: undefined,
        min_height: undefined,
        max_height: undefined,
      };
      choices.push(
        { label: "不限尺寸", hint: "同时清除宽高范围", link: browse(datasetId, noBounds) },
        { label: dimensions.known, link: browse(datasetId, { ...f, dimension_state: "known" }) },
        {
          label: dimensions.unknown,
          hint: "同时清除宽高范围",
          link: browse(datasetId, { ...noBounds, dimension_state: "unknown" }),
        },
      );
      return collection(
        [
          ["file_name", "文件名"],
          ["availability", "原件状态"],
          ["summary", "媒体信息"],
          ["kind", "类型"],
          ["size", "大小"],
          ["source", "来源"],
          ["revision", "修订"],
          ["cache", "完整缓存登记"],
          ["agent", "Agent 状态"],
          ["created_at", "创建时间"],
        ],
        rows,
        {
          ...paging,
          choices,
          summary: viewName ? `个人视图「${viewName}」 · ${summary}` : summary,
          empty: Object.keys(active).length ? "没有匹配的样本，按 f 调整筛选" : "暂无已登记样本",
        },
      );
    },
  };
}

function savedViews(datasetId: string, filters: Filters): Route {
  return {
    title: "样本个人视图",
    async load(read) {
      const response = (await read(
        `/datasets/${uuid(datasetId)}/saved-views`,
      )) as DatasetSavedViewList;
      check(Array.isArray(response?.items));
      const rows = response.items.map((view) => {
        check(view.dataset_id === datasetId, "个人视图不属于当前数据集");
        check(
          view.query_schema_version === undefined || view.query_schema_version === 1,
          "不支持此个人视图的筛选版本",
        );
        const id = uuid(view.id);
        const name = safe(view.name);
        check(
          view.query === undefined ||
            (view.query && typeof view.query === "object" && !Array.isArray(view.query)),
          "个人视图筛选条件无效",
        );
        const f = validated(view.query ?? {});
        const { active, summary } = conditions(f);
        return {
          id,
          values: { name, summary, updated_at: safe(view.updated_at) },
          facts: [
            ...facts("个人视图", {
              名称: name,
              视图ID: id,
              数据集ID: datasetId,
              创建时间: view.created_at,
              更新时间: view.updated_at,
            }),
            ...facts("筛选", Object.keys(active).length ? active : { 范围: summary }),
          ],
          link: browse(datasetId, f, "search", name),
        };
      });
      return collection(
        [
          ["name", "视图"],
          ["summary", "已存条件"],
          ["updated_at", "更新时间"],
        ],
        rows,
        {
          summary: "仅自己可见 · Enter 以已存条件替换当前筛选，实时查询",
          empty: "暂无个人视图，按 f 返回样本",
          choices: [{ label: "保留当前筛选", link: browse(datasetId, filters) }],
        },
      );
    },
  };
}

function scenes(datasetId: string, filters: Filters, search = ""): Route {
  return {
    title: "按场景筛选样本",
    search: {
      label: "场景名称",
      value: search ? safe(search) : "",
      apply: (text) => scenes(datasetId, filters, keyword(text)),
    },
    async load(read, cursor) {
      const selected_id = filters.scene_id ?? undefined;
      const page = (await read(
        `/datasets/${uuid(datasetId)}/scene-options` +
          query({ limit, cursor, include_total: cursor === null, selected_id, search }),
      )) as DatasetSceneOptions;
      const paging = pageInfo(page, cursor);
      check(page.selected?.id === selected_id, "返回的已选场景与请求不符");
      const rows = page.items.map((scene) => ({
        id: uuid(scene.id),
        values: { name: safe(scene.name), display_id: safe(scene.display_id), id: scene.id },
        facts: facts("场景", {
          场景名称: scene.name,
          编号: scene.display_id,
          场景ID: scene.id,
          数据集ID: datasetId,
        }),
        link: browse(datasetId, { ...filters, scene_id: scene.id }),
      }));
      return collection(
        [
          ["name", "场景"],
          ["display_id", "编号"],
          ["id", "场景 ID"],
        ],
        rows,
        {
          ...paging,
          summary: `当前：${page.selected ? safe(page.selected.name) : "全部场景"} · Enter 包括同场景的多模态与标定成员`,
          empty: search ? "没有匹配的场景" : "暂无场景",
          choices: [
            { label: "保留当前筛选", hint: selected_id, link: browse(datasetId, filters) },
            { label: "全部场景", link: browse(datasetId, { ...filters, scene_id: undefined }) },
          ],
        },
      );
    },
  };
}

function workbenchOptions(
  datasetId: string,
  filters: Filters,
  mode: "source" | "availability",
): Route {
  return {
    title: mode === "source" ? "按来源筛选样本" : "按原件状态筛选样本",
    async load(read) {
      const data = (await read(`/datasets/${uuid(datasetId)}/workbench`)) as DatasetWorkbench;
      check(data?.dataset_id === datasetId, "返回的数据集与请求不符");
      const back = { label: "保留当前筛选", link: browse(datasetId, filters) };
      if (mode === "source") {
        check(Array.isArray(data.sources));
        const rows = data.sources.map((source) => ({
          id: uuid(source.id),
          values: {
            name: safe(source.name),
            status: source.unregistered_at ? "已注销" : source.enabled ? "已启用" : "已停用",
            id: source.id,
          },
          facts: facts("来源", {
            名称: source.name,
            来源ID: source.id,
            位置ID: uuid(source.location_id),
            已启用: source.enabled,
            注销时间: source.unregistered_at,
          }),
          link: browse(datasetId, { ...filters, source_id: source.id }),
        }));
        return collection(
          [
            ["name", "来源"],
            ["status", "状态"],
            ["id", "来源 ID"],
          ],
          rows,
          {
            summary: "当前可见的来源 · Enter 保留其他筛选条件",
            empty: "当前没有可见来源",
            choices: [
              back,
              { label: "全部来源", link: browse(datasetId, { ...filters, source_id: undefined }) },
            ],
          },
        );
      }
      const counts = data.availability_counts;
      check(counts && typeof counts === "object" && !Array.isArray(counts));
      const rows: Row[] = (Object.keys(availabilityLabels) as Status[]).map((state) => {
        const n = counts[state] == null ? "—" : count(counts[state]);
        return {
          id: state,
          values: { label: availability(state), total: n },
          facts: facts("全数据集", {
            原件状态: availability(state),
            状态码: state,
            样本数: n,
            数据集ID: datasetId,
          }),
          link: browse(datasetId, { ...filters, availability: state }),
        };
      });
      return collection(
        [
          ["label", "原件状态"],
          ["total", "全数据集样本数"],
        ],
        rows,
        {
          summary: "统计不受当前筛选影响 · Enter 应用所选状态，保留其他条件",
          choices: [
            back,
            {
              label: "全部原件状态",
              link: browse(datasetId, { ...filters, availability: undefined }),
            },
          ],
        },
      );
    },
  };
}
