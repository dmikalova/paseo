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
  "error",
  "split",
] as const;
export type WaitKind = (typeof waitKinds)[number];

export const actions = ["approve", "note", "deny", "escalate"] as const;
export type Action = (typeof actions)[number];

export interface ActionLabel {
  action: Action;
  label: string;
  // The note action needs text. The other actions take an optional note.
  needsNote?: boolean;
}

// The buttons of each Inbox card. Talk is a client action: it opens the agent.
export const cardActions: Record<WaitKind, ActionLabel[]> = {
  tier: [
    { action: "approve", label: "Start" },
    { action: "note", label: "Start with note", needsNote: true },
    { action: "deny", label: "Close" },
  ],
  plan: [
    { action: "approve", label: "Build it" },
    { action: "note", label: "Build with note", needsNote: true },
    { action: "deny", label: "Close" },
    { action: "escalate", label: "Plan again, stronger" },
  ],
  question: [
    { action: "note", label: "Answer", needsNote: true },
    { action: "approve", label: "Continue" },
    { action: "deny", label: "Close" },
  ],
  check: [
    { action: "approve", label: "Try again" },
    { action: "note", label: "Try again with note", needsNote: true },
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
  error: [
    { action: "approve", label: "Retry" },
    { action: "deny", label: "Close" },
  ],
  split: [
    { action: "approve", label: "Start all" },
    { action: "note", label: "Split again with note", needsNote: true },
    { action: "deny", label: "Close" },
    { action: "escalate", label: "Split again, stronger" },
  ],
};

export const profileIds = [
  "qwen-local",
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

// Escalate moves one step up this list.
export const escalation = ["qwen-local", "sonnet-medium", "opus-medium", "opus-high", "fable-high"];

export const workflowSettings = defineSettings({
  id: "workflow",
  scope: "host",
  version: 1,
  schema: z.object({
    instance: z.enum(["personal", "work"]).default("personal"),
    workspaceRoot: z.string().default("/workspace"),
    roadmapDataSource: z.string().default("ab51f342-2ac5-468b-92c5-0c4047325e03"),
    maxAttempts: z.number().int().min(1).max(10).default(3),
    profiles: z
      .object({
        intake: z.string().default("sonnet-medium"),
        plan: z.string().default("opus-medium"),
        build: z.string().default("opus-medium"),
        review: z.string().default("opus-medium"),
        research: z.string().default("opus-medium"),
      })
      .default({
        intake: "sonnet-medium",
        plan: "opus-medium",
        build: "opus-medium",
        review: "opus-medium",
        research: "opus-medium",
      }),
  }),
});
export type WorkflowSettings = z.output<typeof workflowSettings.schema>;
export type Stage = keyof WorkflowSettings["profiles"];

const taskView = z.object({
  id: z.string(),
  title: z.string(),
  request: z.string(),
  tier: z.enum(tiers).nullable(),
  repo: z.string().nullable(),
  branch: z.string().nullable(),
  phase: z.enum(phases),
  skills: z.array(z.string()),
  batchId: z.string().nullable(),
  steeringCount: z.number().optional(),
  wait: z
    .object({
      kind: z.enum(waitKinds),
      message: z.string(),
      detail: z.string().nullable(),
      agentId: z.string().nullable(),
    })
    .nullable(),
  activeAgentId: z.string().nullable(),
  activeProfile: z.string().nullable(),
  workspaceId: z.string().nullable(),
  costUsd: z.number(),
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
  output: z.object({ tasks: z.array(taskView) }),
});

export const startTask = defineRpc({
  name: "workflow.start",
  input: z.object({
    request: z.string().min(1),
    notionUrl: z.string().optional(),
  }),
  output: z.object({ taskId: z.string(), agentId: z.string() }),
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
