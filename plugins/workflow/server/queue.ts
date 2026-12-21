import type { WaitKind } from "../shared/contracts.ts";
import type { Store, Task } from "./store.ts";

// Finish before you start: a stuck agent or task first, then work that is
// close to done, then new work.
const bucket: Record<WaitKind, number> = {
  question: 0,
  error: 0,
  children: 0,
  pr: 1,
  review: 1,
  check: 1,
  research: 1,
  tier: 2,
  plan: 2,
};

// The card stays first. Skipped tasks come back after the others, the oldest
// skip first.
function compare(a: Task, b: Task): number {
  return (
    Number(b.focused) - Number(a.focused) ||
    Number(!!a.skippedAt) - Number(!!b.skippedAt) ||
    (a.skippedAt ?? "").localeCompare(b.skippedAt ?? "") ||
    bucket[a.wait!.kind] - bucket[b.wait!.kind] ||
    (a.waitingSince ?? "").localeCompare(b.waitingSince ?? "") ||
    a.id.localeCompare(b.id)
  );
}

// The open waiting tasks in the order the Inbox shows them. The first is the
// card.
export function order(tasks: Task[]): Task[] {
  return tasks
    .filter((task) => task.wait && task.phase !== "done" && task.phase !== "closed")
    .sort(compare);
}

// Pins the first task of the queue, so a new arrival cannot take its place,
// and returns the queue ids.
export function pin(store: Store): string[] {
  const queue = order(store.all());
  if (queue[0] && !queue[0].focused) store.update(queue[0], { focused: true });
  return queue.map((task) => task.id);
}

// Later puts the task at the back of the queue. The task still waits, and
// no agent hears of it.
export function skip(store: Store, id: string): boolean {
  const task = store.get(id);
  if (!task?.wait) return false;
  store.update(
    task,
    { skippedAt: new Date().toISOString(), focused: false },
    "Put off until later",
  );
  return true;
}
