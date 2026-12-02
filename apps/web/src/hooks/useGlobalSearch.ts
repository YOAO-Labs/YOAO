import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { searchApi, type SearchResponse } from "@/api/search";

const EMPTY: SearchResponse = { projects: [], tasks: [], datasets: [], members: [] };

export function useGlobalSearch(input: string, limit = 5) {
  const term = input.trim();
  const [debounced, setDebounced] = useState(term);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(term), 200);
    return () => clearTimeout(t);
  }, [term]);

  const query = useQuery({
    queryKey: ["global-search", debounced, limit],
    queryFn: ({ signal }) => searchApi.query(debounced, limit, { signal }),
    enabled: debounced.length > 0,
    staleTime: 30 * 1000,
  });

  const current = term === debounced;
  return {
    data: current ? (query.data ?? EMPTY) : EMPTY,
    isLoading: term.length > 0 && (!current || query.isFetching),
  };
}
