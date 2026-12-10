import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/Button";
import { SearchInput } from "@/components/ui/SearchInput";

export function matchesBatch(
  batch: { batch_name: string; batch_display_id: string; project_name: string },
  search: string,
) {
  const needle = search.trim().toLocaleLowerCase();
  return [batch.batch_name, batch.batch_display_id, batch.project_name].some((value) =>
    value.toLocaleLowerCase().includes(needle),
  );
}

export function QueueSearch({ by }: { by: "batchSearch" | "class" }) {
  const [params, setParams] = useSearchParams();
  const value = params.get(by) ?? "";
  return (
    <SearchForm
      key={JSON.stringify([by, value])}
      value={value}
      label={by === "class" ? "精确搜索标注类别" : "搜索批次名、编号或项目"}
      onSearch={(text) =>
        setParams((previous) => {
          const next = new URLSearchParams(previous);
          if (text) next.set(by, text);
          else next.delete(by);
          return next;
        })
      }
    />
  );
}

function SearchForm({
  value,
  label,
  onSearch,
}: {
  value: string;
  label: string;
  onSearch: (text: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  return (
    <form
      role="search"
      aria-label={label}
      className="flex min-w-0 items-center gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        onSearch(draft.trim());
      }}
    >
      <SearchInput
        type="search"
        ariaLabel={label}
        placeholder={label}
        value={draft}
        width="12rem"
        className="min-w-0 max-w-full"
        onChange={(text) => {
          setDraft(text);
          if (!text && value) onSearch("");
        }}
      />
      <Button type="submit" size="sm">
        搜索
      </Button>
    </form>
  );
}
