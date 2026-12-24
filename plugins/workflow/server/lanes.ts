import { lanes, type Lane, type Stage, type WorkflowSettings } from "../shared/contracts.ts";
import type { Task } from "./store.ts";

export type Limits = WorkflowSettings["lanes"];

// The den model server costs nothing. Every other provider is paid.
export function laneOf(provider: string): Lane {
  return provider === "local" ? "local" : "paid";
}

// Finish before you start: wake an agent that has work in hand before a new one.
const bucket: Record<Stage | "send", number> = {
  send: 0,
  build: 0,
  review: 0,
  conflicts: 0,
  plan: 1,
  research: 1,
  intake: 2,
};

function rank(task: Task): number {
  const turn = task.queuedTurn!;
  return bucket[turn.kind === "send" ? "send" : turn.stage];
}

// The turns that wait in the lane, the next one first. A turn that holds a
// slot while it starts no longer waits.
function waiting(tasks: Task[], lane: Lane): Task[] {
  return tasks
    .filter((task) => task.queuedTurn?.lane === lane && !task.runningTurn)
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        a.queuedTurn!.queuedAt.localeCompare(b.queuedTurn!.queuedAt) ||
        a.id.localeCompare(b.id),
    );
}

// The queued turns that may start now.
export function pick(tasks: Task[], limits: Limits): Task[] {
  return lanes.flatMap((lane) => {
    const queue = waiting(tasks, lane);
    if (limits[lane] === 0) return queue;
    const busy = tasks.filter((task) => task.runningTurn?.lane === lane).length;
    return queue.slice(0, Math.max(0, limits[lane] - busy));
  });
}

// The place of the task in its lane queue, from 1.
export function position(tasks: Task[], task: Task): number {
  if (!task.queuedTurn) return 0;
  return waiting(tasks, task.queuedTurn.lane).findIndex((t) => t.id === task.id) + 1;
}
