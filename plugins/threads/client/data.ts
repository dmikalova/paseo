import { useAgents, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listThreads, threadsChanged, type ThreadView } from "../shared/contracts";
import { resolveIdle, threadStatus, type ThreadStatus } from "../shared/status";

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

/** The status of each thread, live from its agent. */
export function useStatuses(threads: ThreadView[]): Map<string, ThreadStatus> {
  const byId = new Map(threads.map((thread) => [thread.agentId, thread]));
  const groups = useAgents({
    where: ({ id }) => byId.has(id),
    groupBy: (agent) => threadStatus(byId.get(agent.id)!, agent),
  });
  const statuses = groups.flatMap(({ key, items }) =>
    items.map(({ id }) => [id, key as ThreadStatus | "idle"] as const),
  );
  return resolveIdle(threads, new Map(statuses));
}

/** The threads that stopped after the user last opened them. Paseo keeps this for all devices. */
export function useUnread(threads: ThreadView[]): Set<string> {
  const ids = new Set(threads.map((thread) => thread.agentId));
  const groups = useAgents({
    where: ({ id, requiresAttention }) => ids.has(id) && requiresAttention,
    groupBy: () => "unread",
  });
  return new Set(groups.flatMap(({ items }) => items.map(({ id }) => id)));
}
