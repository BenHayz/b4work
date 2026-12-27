import { MutationCache, QueryClient } from "@tanstack/react-query";
import { ApiError, explainError } from "./api.ts";
import { watchLoads } from "./latestChange.ts";
import { pushToast } from "./toast.tsx";

/** Keeps what the server has said, and tells about every change that didn't work. */
export function createQueryClient(): QueryClient {
  const queryClient = new QueryClient({
    mutationCache: new MutationCache({
      onError: (error, _variables, _context, mutation) => {
        if (mutation.meta?.showsOwnError) return;
        pushToast({ tone: "error", message: explainError(error) });
      },
    }),
    defaultOptions: {
      mutations: { networkMode: "always" },
      queries: {
        networkMode: "always", // B4Work is on this computer, so nothing has to wait for the internet
        staleTime: 10_000,
        refetchOnWindowFocus: true,
        // Asking again changes nothing about a 4xx answer, and network reads already waited in api.ts
        retry: (failures, error) =>
          failures < 1 &&
          error instanceof ApiError &&
          error.status >= 500 &&
          error.code !== "DATABASE_CORRUPT" &&
          error.code !== "DISK_FULL",
      },
    },
  });
  watchLoads(queryClient);
  return queryClient;
}
