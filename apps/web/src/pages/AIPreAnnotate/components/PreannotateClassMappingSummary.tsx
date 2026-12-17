import { Link } from "react-router-dom";

import { Badge } from "@/components/ui/Badge";
import { Icon } from "@/components/ui/Icon";

export type ProjectClassesConfigMap = Readonly<Record<string, { alias?: string | null }>>;

export type ClassMatchKind = "exact" | "alias" | "unmatched";

export interface ClassMatchEntry {
  index: number;
  modelClassName: string;
  kind: ClassMatchKind;
  projectClassName: string | null;
}

export interface ClassMappingSummary {
  total: number;
  projectTotal: number;
  exactCount: number;
  aliasCount: number;
  unmatchedCount: number;
  matchedEntries: ClassMatchEntry[];
  unmatchedEntries: ClassMatchEntry[];
  byModelIndex: Map<number, ClassMatchEntry>;
}

function splitAliases(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,，;\n]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function buildProjectClassMatchers(
  projectClassesConfig: ProjectClassesConfigMap | undefined,
): {
  exactMap: Map<string, string>;
  aliasMap: Map<string, string>;
  projectTotal: number;
} {
  const exactMap = new Map<string, string>();
  const aliasMap = new Map<string, string>();
  const entries = Object.entries(projectClassesConfig ?? {});
  for (const [name, cfg] of entries) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    exactMap.set(trimmed.toLowerCase(), trimmed);
    for (const alias of splitAliases(cfg?.alias)) {
      const key = alias.toLowerCase();
      if (!exactMap.has(key) && !aliasMap.has(key)) {
        aliasMap.set(key, trimmed);
      }
    }
  }
  return { exactMap, aliasMap, projectTotal: entries.length };
}

export function resolvePreviewClassMatch(
  rawClassName: string | null | undefined,
  projectClassesConfig: ProjectClassesConfigMap | undefined,
): { kind: ClassMatchKind; projectClassName: string | null; displayLabel: string } {
  const raw = (rawClassName ?? "").trim();
  if (!raw) {
    return { kind: "unmatched", projectClassName: null, displayLabel: "未命名" };
  }
  const { exactMap, aliasMap } = buildProjectClassMatchers(projectClassesConfig);
  const key = raw.toLowerCase();
  const exact = exactMap.get(key);
  if (exact) {
    return { kind: "exact", projectClassName: exact, displayLabel: exact };
  }
  const aliasTarget = aliasMap.get(key);
  if (aliasTarget) {
    return {
      kind: "alias",
      projectClassName: aliasTarget,
      displayLabel: `${aliasTarget} ← ${raw}`,
    };
  }
  return { kind: "unmatched", projectClassName: null, displayLabel: raw };
}

export function computeClassMappingSummary(args: {
  modelClasses: readonly { index: number; name: string }[] | undefined;
  selectedClassIdx: ReadonlySet<number>;
  catalogOutputClasses?: Readonly<Record<number, string>> | null;
  projectClassesConfig: ProjectClassesConfigMap | undefined;
}): ClassMappingSummary | null {
  const { modelClasses, selectedClassIdx, catalogOutputClasses, projectClassesConfig } = args;
  const { exactMap, aliasMap, projectTotal } = buildProjectClassMatchers(projectClassesConfig);
  if (!modelClasses || modelClasses.length === 0 || projectTotal === 0) {
    return null;
  }

  const byModelIndex = new Map<number, ClassMatchEntry>();
  for (const item of modelClasses) {
    const effectiveName = (catalogOutputClasses?.[item.index] ?? item.name).trim();
    const key = effectiveName.toLowerCase();
    const exact = exactMap.get(key);
    if (exact) {
      byModelIndex.set(item.index, {
        index: item.index,
        modelClassName: effectiveName,
        kind: "exact",
        projectClassName: exact,
      });
      continue;
    }
    const aliased = aliasMap.get(key);
    if (aliased) {
      byModelIndex.set(item.index, {
        index: item.index,
        modelClassName: effectiveName,
        kind: "alias",
        projectClassName: aliased,
      });
      continue;
    }
    byModelIndex.set(item.index, {
      index: item.index,
      modelClassName: effectiveName,
      kind: "unmatched",
      projectClassName: null,
    });
  }

  const active =
    selectedClassIdx.size > 0
      ? modelClasses.filter((item) => selectedClassIdx.has(item.index))
      : modelClasses;

  let exactCount = 0;
  let aliasCount = 0;
  let unmatchedCount = 0;
  const matchedEntries: ClassMatchEntry[] = [];
  const unmatchedEntries: ClassMatchEntry[] = [];

  for (const item of active) {
    const entry = byModelIndex.get(item.index);
    if (!entry) continue;
    if (entry.kind === "exact") {
      exactCount += 1;
      matchedEntries.push(entry);
    } else if (entry.kind === "alias") {
      aliasCount += 1;
      matchedEntries.push(entry);
    } else {
      unmatchedCount += 1;
      unmatchedEntries.push(entry);
    }
  }

  return {
    total: active.length,
    projectTotal,
    exactCount,
    aliasCount,
    unmatchedCount,
    matchedEntries,
    unmatchedEntries,
    byModelIndex,
  };
}

interface Props {
  projectId: string;
  summary: ClassMappingSummary | null;
}

export function PreannotateClassMappingSummary({ projectId, summary }: Props) {
  if (!summary) return null;

  const matchedTotal = summary.exactCount + summary.aliasCount;
  const previewRows = summary.matchedEntries.slice(0, 6);

  return (
    <div className="flex flex-col gap-2" data-testid="preannotate-class-mapping-summary">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">类别命中对照</span>
        <span className="text-xs text-muted-foreground tabular-nums">
          命中 {matchedTotal} / {summary.total} 类
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={summary.exactCount > 0 ? "success" : "outline"}>
          同名 {summary.exactCount}
        </Badge>
        <Badge variant={summary.aliasCount > 0 ? "accent" : "outline"}>
          别名 {summary.aliasCount}
        </Badge>
        <Badge variant={matchedTotal === 0 ? "warning" : "outline"}>
          未匹配 {summary.unmatchedCount}
        </Badge>
      </div>

      {matchedTotal === 0 ? (
        <div
          role="status"
          className="flex items-start gap-2 rounded-md border border-status-caution/40 bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution"
        >
          <Icon name="warning" size={14} className="mt-0.5 shrink-0" />
          <div className="flex min-w-0 flex-col gap-1">
            <span>
              当前候选类别与项目配置的 {summary.projectTotal}{" "}
              个类别无同名或别名匹配，入库后需手动改类。
            </span>
            <Link
              to={`/projects/${encodeURIComponent(projectId)}/settings/classes`}
              className="w-fit font-medium underline underline-offset-2"
            >
              前往项目类别设置配置别名
            </Link>
          </div>
        </div>
      ) : (
        previewRows.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {previewRows.map((entry) => (
              <span
                key={entry.index}
                className="inline-flex h-(--sc-ctrl-h-xs) items-center gap-1 rounded-full border border-border bg-muted px-2 text-xs leading-none text-foreground"
                title={
                  entry.kind === "alias"
                    ? `模型输出 ${entry.modelClassName} 通过别名映射到项目类 ${entry.projectClassName}`
                    : `与项目类 ${entry.projectClassName} 同名匹配`
                }
              >
                <span>{entry.modelClassName}</span>
                {entry.kind === "alias" && entry.projectClassName && (
                  <span className="text-muted-foreground">→ {entry.projectClassName}</span>
                )}
              </span>
            ))}
            {summary.matchedEntries.length > previewRows.length && (
              <span className="inline-flex h-(--sc-ctrl-h-xs) items-center text-xs leading-none text-muted-foreground tabular-nums">
                +{summary.matchedEntries.length - previewRows.length} 项
              </span>
            )}
          </div>
        )
      )}
    </div>
  );
}
