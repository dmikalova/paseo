import type { Phase, Stage } from "../shared/contracts.ts";
import type { AttachItem, NewWorkstream, SplitResult } from "./result.ts";
import type { Task } from "./store.ts";

// Phases in which an open task can take steering items from a split. A task
// that waits at the tier is in intake and gets the items when it starts.
export const steerPhases: Phase[] = ["intake", "plan", "build", "check", "review", "research"];

export interface SplitTaskRef {
  id: string;
  title: string;
  tier: string | null;
  repo: string | null;
  phase: Phase;
}

export interface SplitContext {
  repos: string[];
  tasks: SplitTaskRef[];
}

export type SplitValidation = { ok: true } | { ok: false; error: string };

// The checks that the block schema cannot express: a repo that is not in the
// workspace, keys and branches that repeat within a split, items that point at
// an open task in a phase that cannot take them, and after edges that leave the
// split or cycle. An error goes back to the intake agent with the retry rule.
export function validateSplit(split: SplitResult, context: SplitContext): SplitValidation {
  const workstreams = split.workstreams;
  const newKeys = new Set<string>();
  const branches = new Set<string>();
  const news: NewWorkstream[] = [];
  const attaches: AttachItem[] = [];
  for (const w of workstreams) {
    if (w.kind === "new") {
      if (!context.repos.includes(w.repo))
        return { ok: false, error: `The repo "${w.repo}" is not in the workspace.` };
      if (newKeys.has(w.key)) return { ok: false, error: `The key "${w.key}" is used twice in the split.` };
      newKeys.add(w.key);
      if (branches.has(w.branch)) return { ok: false, error: `The branch "${w.branch}" is used twice in the split.` };
      branches.add(w.branch);
      news.push(w);
      continue;
    }
    attaches.push(w);
  }
  const after = new Map<string, string[]>();
  for (const w of news) {
    const edges = w.after.filter((key) => newKeys.has(key)).map((key) => key);
    if (w.after.some((key) => !newKeys.has(key)))
      return { ok: false, error: `The workstream "${w.key}" names a key outside the split.` };
    after.set(w.key, edges);
  }
  if (hasCycle(newKeys, after)) return { ok: false, error: "The workstream order has a cycle." };
  if (news.length === 1 && attaches.length === 0)
    return { ok: false, error: "A split with one workstream is the single-task block. Send the single-task block instead." };

  for (const a of attaches) {
    const matches = context.tasks.filter((t) => t.id.startsWith(a.task));
    if (matches.length !== 1)
      return { ok: false, error: `No open task matches "${a.task}".` };
    const target = matches[0];
    if (!steerPhases.includes(target.phase))
      return { ok: false, error: `The task ${target.id} is in phase "${target.phase}", which cannot take items.` };
  }

  return { ok: true };
}

function hasCycle(keys: Set<string>, after: Map<string, string[]>): boolean {
  const state = new Map<string, number>();
  const visit = (key: string): boolean => {
    const seen = state.get(key) ?? 0;
    if (seen === 1) return true;
    if (seen === 2) return false;
    state.set(key, 1);
    for (const next of after.get(key) ?? []) if (visit(next)) return true;
    state.set(key, 2);
    return false;
  };
  for (const key of keys) if (visit(key)) return true;
  return false;
}

// Where a queued steering item is delivered for a task. Null when the task
// cannot take steering at all.
export type DeliveryPoint =
  | { agent: Stage; when: "start" }
  | { agent: Stage; when: "turn-end" }
  | { agent: Stage; when: "next-message" };

// The D5 delivery table as a pure function of the task state: when the queued
// items are delivered and to which stage agent.
export function deliveryPoint(task: Task): DeliveryPoint | null {
  switch (task.phase) {
    case "intake":
      // An item waits for a task that waits at the tier; it goes to the stage
      // when the task starts. An intake that is working does not take steering.
      if (task.wait?.kind !== "tier") return null;
      return {
        agent:
          task.tier === "fix" || task.tier === "debug"
            ? "build"
            : task.tier === "research"
              ? "research"
              : "plan",
        when: "start",
      };
    case "plan":
      return task.wait?.kind === "plan"
        ? { agent: "plan", when: "next-message" }
        : { agent: "plan", when: "turn-end" };
    case "build":
      return task.wait?.kind === "check"
        ? { agent: "build", when: "next-message" }
        : { agent: "build", when: "turn-end" };
    case "check":
    case "review":
      return { agent: "build", when: "next-message" };
    case "research":
      return task.wait ? { agent: "research", when: "next-message" } : { agent: "research", when: "turn-end" };
    default:
      return null;
  }
}

// The delivery for a task that starts, taken from its queued steering and the
// stage it starts on. The wait that marked a task as waiting at the tier is
// cleared before the start runs, so the start delivery is picked here.
export function startDelivery(task: Task, stage: Stage): DeliveryPoint | null {
  return task.steering.length ? { agent: stage, when: "start" } : null;
}

// The Markdown of the split card: one block per workstream, new or added, with
// the items it covers.
export function splitDetail(split: SplitResult, context: SplitContext): string {
  const parts: string[] = [];
  for (const w of split.workstreams) {
    const items = w.items.map((item) => `- ${item}`).join("\n");
    if (w.kind === "new") {
      parts.push(
        `**New workstream: ${w.title}**\n${w.repo} · ${w.tier}\nBranch: ${w.branch}\n${w.summary}\n\nItems:\n${items}`,
      );
    } else {
      const target = context.tasks.find((t) => t.id.startsWith(w.task));
      parts.push(
        `**Added to the task: ${target?.title ?? w.task}** (${w.mode})\n${w.note}\n\nItems:\n${items}`,
      );
    }
  }
  return parts.join("\n\n");
}
