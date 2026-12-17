import { useMemo } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { getDecks, type GetDecksResponse } from "../api/deckApi";
import { useDebouncedValue } from "../../../components/common/useDebouncedValue";

export function useDecksInfinite(
  search: string,
  options?: { enabled?: boolean; limit?: number; delay?: number },
) {
  const { enabled = true, limit = 10, delay = 300 } = options ?? {};
  const debouncedSearch = useDebouncedValue(search.trim(), delay);

  const query = useInfiniteQuery<GetDecksResponse>({
    queryKey: ["decks", { q: debouncedSearch, limit }],
    initialPageParam: null as string | null,
    enabled,
    staleTime: 1000 * 60 * 2,
    queryFn: ({ pageParam }) =>
      getDecks({
        q: debouncedSearch || undefined,
        cursor: pageParam as string | null,
        limit,
      }),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });

  const decks = useMemo(
    () => query.data?.pages.flatMap((page) => page.decks) ?? [],
    [query.data],
  );

  return {
    ...query,
    decks,
    debouncedSearch,
  };
}
