import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** The kinds of work that each have their own model. */
export const works = ["item", "parent", "research", "build", "review", "check"] as const;
export type Work = (typeof works)[number];

/** A thread is one of these. The other kinds of work are helpers. */
export const roles = ["item", "parent", "research"] as const;
export type Role = (typeof roles)[number];

/** A helper is a background agent that reports to its thread. */
export const helperKinds = ["build", "review", "check", "research"] as const;
export type HelperKind = (typeof helperKinds)[number];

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
        build: z.string().default("flint-local"),
        review: z.string().default("opus-medium"),
        check: z.string().default("sonnet-medium"),
      })
      .prefault({}),
    // An instance without the profile above uses this one.
    fallback: z.string().default("sonnet-medium"),
    // The local model server answers one request at a time.
    localHelpers: z.number().int().min(1).max(8).default(1),
    paidHelpers: z.number().int().min(1).max(16).default(4),
  }),
});
export type ThreadSettings = z.output<typeof threadSettings.schema>;

const threadView = z.object({
  agentId: z.string(),
  workspaceId: z.string(),
  slug: z.string(),
  title: z.string(),
  role: z.enum(roles),
  item: z.string().nullable(),
  parentAgentId: z.string().nullable(),
  startedAt: z.string(),
  repos: z.array(z.string()),
  helpers: z.array(z.object({ title: z.string(), kind: z.string(), state: z.string() })),
  pausedUntil: z.string().nullable(),
  closing: z.boolean(),
  costUsd: z.number(),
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
