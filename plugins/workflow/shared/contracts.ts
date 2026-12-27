import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const tiers = ["fix", "feature", "project", "debug", "research"] as const;
export type Tier = (typeof tiers)[number];

export const phases = [
  "intake",
  "plan",
  "build",
  "check",
  "review",
  "ship",
  "merge",
  "research",
  "blocked",
  "conflicts",
  "done",
  "closed",
] as const;
export type Phase = (typeof phases)[number];

// What the task waits for. A task with no wait runs on its own.
export const waitKinds = [
  "tier",
  "plan",
  "question",
  "check",
  "review",
  "pr",
  "research",
  "children",
  "error",
] as const;
export type WaitKind = (typeof waitKinds)[number];

export const actions = ["approve", "note", "deny", "escalate"] as const;
export type Action = (typeof actions)[number];

export interface ActionLabel {
  action: Action;
  label: string;
  // The note action needs text. The other actions take an optional note.
  needsNote?: boolean;
  // The label when the note box has text: the same action sends the note.
  noteLabel?: string;
}

// The buttons of each Inbox card. Open agent is a client action, not one of these.
export const cardActions: Record<WaitKind, ActionLabel[]> = {
  tier: [
    { action: "approve", label: "Start", noteLabel: "Start with note" },
    { action: "deny", label: "Close" },
  ],
  plan: [
    { action: "approve", label: "Build it", noteLabel: "Build it with note" },
    { action: "deny", label: "Close" },
    { action: "escalate", label: "Plan again, stronger" },
  ],
  question: [
    { action: "approve", label: "Continue", noteLabel: "Answer" },
    { action: "deny", label: "Close" },
  ],
  check: [
    { action: "approve", label: "Try again", noteLabel: "Try again with note" },
    { action: "escalate", label: "Escalate build" },
    { action: "deny", label: "Close" },
  ],
  review: [
    { action: "approve", label: "Ship anyway" },
    { action: "note", label: "Fix with note", needsNote: true },
    { action: "escalate", label: "Escalate build" },
    { action: "deny", label: "Close" },
  ],
  pr: [
    { action: "approve", label: "Merge" },
    { action: "note", label: "Send back", needsNote: true },
    { action: "deny", label: "Close PR" },
  ],
  research: [
    { action: "approve", label: "Save note" },
    { action: "note", label: "Ask more", needsNote: true },
    { action: "deny", label: "Close" },
  ],
  children: [
    { action: "approve", label: "Go on anyway" },
    { action: "deny", label: "Close" },
  ],
  error: [
    { action: "approve", label: "Retry" },
    { action: "deny", label: "Close" },
  ],
};

export const profileIds = [
  "flint-local",
  "sonnet-medium",
  "opus-medium",
  "opus-high",
  "fable-high",
  "gemini-flash",
] as const;

// The Addy skills that intake can add to the plan, build and review stages,
// with the cue that selects each one.
export const focusSkills = {
  "frontend-ui-engineering": "the task changes pages, templates, CSS or client scripts",
  "browser-testing-with-devtools": "the result must be checked in a browser",
  "performance-optimization": "the task is about speed, load time or memory",
  "security-and-hardening": "the task touches auth, user input, secrets or external calls",
  "api-and-interface-design": "the task adds or changes an API, a schema or a module boundary",
  "observability-and-instrumentation": "the task adds logs, metrics, traces or alerts",
  "deprecation-and-migration": "the task removes or migrates a feature, an API or data",
  "documentation-and-adrs": "the task records a decision or changes public docs",
  "ci-cd-and-automation": "the task changes CI, builds or deploys",
} as const;
export type FocusSkill = keyof typeof focusSkills;

// A paid agent costs money. A local agent runs on the den GPU, which serves one at a time.
export const lanes = ["paid", "local"] as const;
export type Lane = (typeof lanes)[number];

// Escalate moves one step up this list.
export const escalation = [
  "flint-local",
  "sonnet-medium",
  "opus-medium",
  "opus-high",
  "fable-high",
];

export const workflowSettings = defineSettings({
  id: "workflow",
  scope: "host",
  version: 1,
  schema: z.object({
    instance: z.enum(["personal", "work"]).default("personal"),
    workspaceRoot: z.string().default("/workspace"),
    roadmapDataSource: z.string().default("ab51f342-2ac5-468b-92c5-0c4047325e03"),
    maxAttempts: z.number().int().min(1).max(10).default(3),
    // Agent turns at once in each lane. 0 means no limit.
    lanes: z
      .object({
        paid: z.number().int().min(0).max(10).default(1),
        local: z.number().int().min(0).max(4).default(1),
      })
      .default({ paid: 1, local: 1 }),
    // New repos are a change in this repo, and CI makes them in this owner.
    reposRepo: z.string().default("infrastructure"),
    githubOwner: z.string().default("dmikalova"),
    profiles: z
      .object({
        intake: z.string().default("credit-sonnet-medium"),
        plan: z.string().default("opus-medium"),
        build: z.string().default("flint-local"),
        review: z.string().default("credit-sonnet-medium"),
        research: z.string().default("opus-medium"),
        conflicts: z.string().default("credit-sonnet-medium"),
      })
      .default({
        intake: "credit-sonnet-medium",
        plan: "opus-medium",
        build: "flint-local",
        review: "credit-sonnet-medium",
        research: "opus-medium",
        conflicts: "credit-sonnet-medium",
      }),
  }),
});
export type WorkflowSettings = z.output<typeof workflowSettings.schema>;
export type Stage = keyof WorkflowSettings["profiles"];

// Paid is Claude, and Gemini when a profile uses it. Local is the den GPU, and
// the saved cost prices its tokens as Claude Sonnet 5.5.
const usageSummary = z.object({
  paidUsd: z.number(),
  paidTokens: z.number(),
  localTokens: z.number(),
  localSavedUsd: z.number(),
});
export type UsageSummary = z.output<typeof usageSummary>;

const taskView = z.object({
  id: z.string(),
  title: z.string(),
  request: z.string(),
  tier: z.enum(tiers).nullable(),
  repo: z.string().nullable(),
  branch: z.string().nullable(),
  phase: z.enum(phases),
  skills: z.array(z.string()),
  parentId: z.string().nullable(),
  childIds: z.array(z.string()),
  wait: z
    .object({
      kind: z.enum(waitKinds),
      message: z.string(),
      detail: z.string().nullable(),
      agentId: z.string().nullable(),
      // The detail is the agent's own last message, shown as is.
      reply: z.boolean(),
    })
    .nullable(),
  skipped: z.boolean(),
  activeAgentId: z.string().nullable(),
  activeProfile: z.string().nullable(),
  // The turn waits for a slot in its lane. position counts from 1.
  queued: z
    .object({
      lane: z.enum(lanes),
      position: z.number(),
      stage: z.string(),
      // Set while a usage limit holds the turn.
      until: z.string().nullable(),
    })
    .nullable(),
  workspaceId: z.string().nullable(),
  usage: usageSummary,
  checkAttempts: z.number(),
  reviewAttempts: z.number(),
  lastCheck: z
    .object({ command: z.string(), ok: z.boolean(), tail: z.string(), at: z.string() })
    .nullable(),
  prUrl: z.string().nullable(),
  notionUrl: z.string().nullable(),
  updatedAt: z.string(),
  log: z.array(z.object({ at: z.string(), text: z.string() })),
});
export type TaskView = z.output<typeof taskView>;

export const listTasks = defineRpc({
  name: "workflow.list",
  input: z.object({ includeFinished: z.boolean().default(false) }),
  // queue holds the ids of the waiting tasks in order. The first is the card.
  output: z.object({ tasks: z.array(taskView), queue: z.array(z.string()), totals: usageSummary }),
});

export const startTask = defineRpc({
  name: "workflow.start",
  input: z.object({
    request: z.string().min(1),
    notionUrl: z.string().optional(),
  }),
  // agentId is null when the intake waits in the paid lane.
  output: z.object({ taskId: z.string(), agentId: z.string().nullable() }),
});

export const actOnTask = defineRpc({
  name: "workflow.act",
  input: z.object({
    taskId: z.string(),
    action: z.enum(actions),
    note: z.string().optional(),
  }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

// Later puts the waiting task at the back of the Inbox queue. It is not a
// workflow action: the task still waits, and no agent hears of it.
export const skipTask = defineRpc({
  name: "workflow.skip",
  input: z.object({ taskId: z.string() }),
  output: z.object({ ok: z.boolean() }),
});
