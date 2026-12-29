import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listThreads, threadsChanged, type ThreadView } from "../shared/contracts";

export const THREADS_KEY = ["threads"];

/** Reads the open threads after each change. The timer covers a lost connection. */
export function useThreads(): { threads: ThreadView[]; error: Error | null } {
  const list = useRpc(listThreads);
  const client = useQueryClient();
  const query = useQuery({
    queryKey: THREADS_KEY,
    queryFn: () => list({}),
    refetchInterval: 10_000,
  });
  useSubscription(
    threadsChanged,
    {},
    () => void client.invalidateQueries({ queryKey: THREADS_KEY }),
  );
  return { threads: query.data?.threads ?? [], error: query.error };
}
