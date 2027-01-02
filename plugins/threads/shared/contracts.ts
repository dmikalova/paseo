import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/** The kinds of work that each have their own model. */
export const works = [
  "item",
  "parent",
  "research",
  "worker",
  "build",
  "review",
  "check",
  "fix",
] as const;
export type Work = (typeof works)[number];

/** A thread is one of these. The other kinds of work are helpers. */
export const roles = ["item", "parent", "research"] as const;
export type Role = (typeof roles)[number];

/** A helper is a background agent that reports to its thread. */
export const helperKinds = ["worker", "build", "review", "check", "research"] as const;
/** Only a landing starts a `fix` helper. */
export type HelperKind = (typeof helperKinds)[number] | "fix";

export const threadSettings = defineSettings({
  id: "threads",
  scope: "host",
  version: 1,
  schema: z.object({
    // The agent profile of each kind of work, from agent-profiles.json.
    models: z
      .object({
        item: z.string().default("sonnet-medium"),
        parent: z.string().default("opus-medium"),
        research: z.string().default("gemini-flash"),
        worker: z.string().default("sonnet-medium"),
        build: z.string().default("flint-local"),
        review: z.string().default("opus-medium"),
        check: z.string().default("sonnet-medium"),
        fix: z.string().default("sonnet-medium"),
      })
      .prefault({}),
    // An instance without the profile above uses this one.
    fallback: z.string().default("sonnet-medium"),
    // The local model server answers one request at a time.
    localHelpers: z.number().int().min(1).max(8).default(1),
    paidHelpers: z.number().int().min(1).max(16).default(4),
    questionCards: z.boolean().default(true),
    sidebarThreads: z.boolean().default(true),
  }),
});
export type ThreadSettings = z.output<typeof threadSettings.schema>;

/** Null opens the list only while it is short. */
export const sidebarState = defineSettings({
  id: "sidebar",
  scope: "device",
  version: 1,
  schema: z.object({ open: z.boolean().nullable().default(null) }),
});

export const questionSchema = z.object({
  title: z.string().trim().min(1).describe("A few words"),
  body: z.string().default("").describe("What the user must know to decide. Markdown."),
  choices: z.array(z.string().trim().min(1)).max(8).default([]).describe("The options, if any"),
  recommended: z
    .string()
    .trim()
    .min(1)
    .describe("Your recommended answer: the exact text of one choice, or your own text"),
  reason: z.string().default("").describe("Why you recommend it, in one sentence"),
});
export type Question = z.output<typeof questionSchema>;

const roundView = z.object({ id: z.string(), questions: z.array(questionSchema) });
export type RoundView = z.output<typeof roundView>;

const threadView = z.object({
  agentId: z.string(),
  workspaceId: z.string(),
  slug: z.string(),
  title: z.string(),
  role: z.enum(roles),
  item: z.string().nullable(),
  parentAgentId: z.string().nullable(),
  startedAt: z.string(),
  // The last message or answer of the user.
  lastUserAt: z.string(),
  repos: z.array(z.string()),
  helpers: z.array(z.object({ title: z.string(), kind: z.string(), state: z.string() })),
  // The events that the thread waits for.
  waits: z.array(z.object({ reason: z.string(), deadline: z.string() })),
  pausedUntil: z.string().nullable(),
  closing: z.boolean(),
  costUsd: z.number(),
  // The questions that wait for an answer of the user.
  round: roundView.nullable(),
});
export type ThreadView = z.output<typeof threadView>;

export const listThreads = defineRpc({
  name: "threads.list",
  permissions: ["workspace.read"],
  input: z.object({}),
  output: z.object({ threads: z.array(threadView) }),
});

export const startThread = defineRpc({
  name: "threads.start",
  permissions: ["workspace.write"],
  input: z.object({
    request: z.string().trim().min(1),
    role: z.enum(roles).default("item"),
    item: z.string().trim().optional(),
  }),
  output: z.object({ agentId: z.string(), workspaceId: z.string() }),
});

export const closeThread = defineRpc({
  name: "threads.close",
  permissions: ["workspace.write"],
  input: z.object({ agentId: z.string() }),
  output: z.object({ message: z.string() }),
});

export const answerRound = defineRpc({
  name: "threads.answer",
  permissions: ["workspace.write"],
  input: z.object({
    agentId: z.string(),
    roundId: z.string(),
    // One for each question. Null accepts the recommendation.
    answers: z.array(z.string().trim().min(1).nullable()),
  }),
  output: z.object({}),
});

/** Sends an empty event after each change of the threads. */
export const threadsChanged = defineSubscription({
  name: "threads.changed",
  permissions: ["workspace.read"],
  input: z.object({}),
  event: z.object({}),
});
