import { z } from "zod";
import { tiers } from "../shared/contracts.ts";

// Each stage agent ends its last message with one fenced block:
//
//   ```workflow
//   {"status": "done", ...}
//   ```
//
// A turn that ends without the block is a question for the user.
const BLOCK = /```workflow[^\n]*\n([\s\S]*?)```/g;

export function lastBlock(text: string): unknown | undefined {
  let found: string | undefined;
  for (const match of text.matchAll(BLOCK)) found = match[1];
  if (found === undefined) return undefined;
  try {
    return JSON.parse(found);
  } catch {
    return { parseError: found.slice(0, 500) };
  }
}

export const intakeResult = z.object({
  status: z.literal("ready"),
  repo: z.string().min(1),
  tier: z.enum(tiers),
  title: z.string().min(1),
  branch: z.string().regex(/^[a-z0-9][a-z0-9._/-]*$/),
  summary: z.string().min(1),
  acceptance: z.array(z.string()).default([]),
  skills: z.array(z.string()).default([]),
});

export const planResult = z.object({
  status: z.literal("done"),
  summary: z.string().min(1),
});

export const buildResult = z.object({
  status: z.enum(["done", "blocked"]),
  summary: z.string().min(1),
  pr_title: z.string().optional(),
  pr_body: z.string().optional(),
});

export const reviewResult = z.object({
  status: z.literal("done"),
  verdict: z.enum(["approve", "changes"]),
  findings: z.array(z.string()).default([]),
});

export const researchResult = z.object({
  status: z.literal("done"),
  summary: z.string().min(1),
});

// One workstream of a split. `new` starts a task of its own; `attach` sends
// list items to an already open task.
export const newWorkstream = z.object({
  kind: z.literal("new"),
  key: z.string().regex(/^[a-z0-9-]+$/),
  repo: z.string().min(1),
  tier: z.enum(tiers),
  title: z.string().min(1),
  branch: z.string().regex(/^[a-z0-9][a-z0-9._/-]*$/),
  summary: z.string().min(1),
  acceptance: z.array(z.string()).default([]),
  skills: z.array(z.string()).default([]),
  items: z.array(z.string()).min(1),
  after: z.array(z.string()).default([]),
});

export const attachItems = z.object({
  kind: z.literal("attach"),
  task: z.string().min(6),
  mode: z.enum(["add", "steer"]),
  items: z.array(z.string()).min(1),
  note: z.string().min(1),
});

export const splitResult = z.object({
  status: z.literal("split"),
  workstreams: z.array(z.discriminatedUnion("kind", [newWorkstream, attachItems])).min(1),
});

export const intakeBlock = z.union([intakeResult, splitResult]);

export type NewWorkstream = z.output<typeof newWorkstream>;
export type AttachItem = z.output<typeof attachItems>;
export type SplitResult = z.output<typeof splitResult>;
export type IntakeBlock = z.output<typeof intakeBlock>;

export type Parsed<T> =
  | { kind: "ok"; value: T }
  | { kind: "missing" }
  | { kind: "invalid"; error: string };

export function parseBlock<T>(text: string, schema: z.ZodType<T>): Parsed<T> {
  const raw = lastBlock(text);
  if (raw === undefined) return { kind: "missing" };
  const result = schema.safeParse(raw);
  if (result.success) return { kind: "ok", value: result.data };
  return {
    kind: "invalid",
    error: result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
  };
}

interface TimelineItem {
  type: string;
  text?: unknown;
}

// The assistant text after the last user message.
export function latestAssistantText(items: readonly TimelineItem[]): string {
  let output = "";
  for (const item of items) {
    if (item.type === "user_message") output = "";
    else if (item.type === "assistant_message" && typeof item.text === "string")
      output += item.text;
  }
  return output;
}
