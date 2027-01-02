import type { ThreadView } from "./contracts.ts";

export type ThreadStatus = "working" | "waiting" | "needs you" | "failed" | "closing" | "paused";

interface AgentState {
  readonly status: string;
  readonly backgroundWork: { readonly count: number; readonly runningCount?: number };
  readonly pendingPermissions: readonly unknown[];
}

/** What a thread does now, without its children. */
export function threadStatus(
  thread: Pick<ThreadView, "closing" | "pausedUntil" | "round" | "helpers" | "waits">,
  agent: AgentState,
): ThreadStatus | "idle" {
  if (thread.round || agent.pendingPermissions.length > 0) return "needs you";
  if (thread.closing) return "closing";
  if (thread.pausedUntil) return "paused";
  if (agent.status === "error") return "failed";
  const active =
    agent.status === "running" ||
    agent.status === "initializing" ||
    thread.helpers.some(({ state }) => state === "queued" || state === "running");
  if (active) return "working";
  // Paseo leaves the heartbeats of an agent out of the running count.
  const { count, runningCount = count } = agent.backgroundWork;
  return runningCount > 0 || thread.waits.length > 0 ? "waiting" : "idle";
}

/** An idle thread waits for a child that is not idle itself, or else for the user. */
export function resolveIdle(
  threads: Pick<ThreadView, "agentId" | "parentAgentId">[],
  statuses: ReadonlyMap<string, ThreadStatus | "idle">,
): Map<string, ThreadStatus> {
  const waitsFor = new Set(
    threads
      .filter(({ agentId }) =>
        ["working", "waiting", "closing"].includes(statuses.get(agentId) ?? ""),
      )
      .map(({ parentAgentId }) => parentAgentId),
  );
  return new Map(
    [...statuses].map(([id, status]) => [
      id,
      status !== "idle" ? status : waitsFor.has(id) ? "waiting" : "needs you",
    ]),
  );
}
