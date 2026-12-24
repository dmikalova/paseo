import type { Lane } from "../shared/contracts.ts";
import type { Task } from "./store.ts";

// A local build gets this many failed checks before a paid agent takes over.
export const LOCAL_CHECK_ATTEMPTS = 2;

export type AfterGreenCheck = { kind: "slice"; index: number } | { kind: "review" };

// A green check starts a fresh agent on the next slice of the plan. After the
// last slice, the review starts.
export function afterGreenCheck(task: Pick<Task, "slices" | "slice">): AfterGreenCheck {
  const next = task.slice + 1;
  return next < task.slices.length ? { kind: "slice", index: next } : { kind: "review" };
}

export type AfterFailedCheck = "retry" | "escalate" | "wait";

// A local model that fails the check twice rarely fixes it on a third try, so
// a paid agent takes over the branch instead.
export function afterFailedCheck(
  attempt: number,
  maxAttempts: number,
  lane: Lane,
): AfterFailedCheck {
  if (lane === "local" && attempt >= LOCAL_CHECK_ATTEMPTS) return "escalate";
  if (attempt >= maxAttempts) return "wait";
  return "retry";
}
