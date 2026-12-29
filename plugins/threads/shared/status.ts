import type { ThreadView } from "./contracts.ts";

export type ThreadStatus = "working" | "needs you" | "closing" | "paused";

interface AgentState {
  readonly status: string;
  readonly backgroundWork: { readonly count: number };
  readonly pendingPermissions: readonly unknown[];
}

/** What a thread does now. A thread that does nothing waits for the user. */
export function threadStatus(
  thread: Pick<ThreadView, "closing" | "pausedUntil" | "round" | "helpers">,
  agent: AgentState,
): ThreadStatus {
  if (thread.round || agent.pendingPermissions.length > 0) return "needs you";
  if (thread.closing) return "closing";
  if (thread.pausedUntil) return "paused";
  const active =
    agent.status === "running" ||
    agent.status === "initializing" ||
    agent.backgroundWork.count > 0 ||
    thread.helpers.some((helper) => helper.state !== "done");
  return active ? "working" : "needs you";
}
