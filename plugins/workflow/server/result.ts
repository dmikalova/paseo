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

// The message as the user reads it: the agent's text without its workflow
// blocks, which only the workflow reads.
export function reply(text: string): string {
  return text.replace(BLOCK, "").trim();
}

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

// A task that the workflow runs before its parent can go on: work in
// another repo, a new repo, or one part of a Project plan.
export const childSpec = z.object({
  repo: z.string().min(1),
  tier: z.enum(["fix", "feature"]).default("fix"),
  title: z.string().min(1),
  branch: z.string().regex(/^[a-z0-9][a-z0-9._/-]*$/),
  summary: z.string().min(1),
  acceptance: z.array(z.string()).default([]),
  skills: z.array(z.string()).default([]),
  // A local branch in the repo that already has part of the work.
  from_branch: z.string().optional(),
});
export type ChildSpec = z.output<typeof childSpec>;

export const intakeResult = z.object({
  status: z.literal("ready"),
  repo: z.string().min(1),
  tier: z.enum(tiers),
  title: z.string().min(1),
  branch: z.string().regex(/^[a-z0-9][a-z0-9._/-]*$/),
  skills: z.array(z.string()).default([]),
  new_repo: z.boolean().default(false),
  repo_description: z.string().optional(),
});

export const planResult = z.object({
  status: z.literal("done"),
  children: z.array(childSpec).default([]),
  slices: z.array(z.string().min(1)).default([]),
});

export const buildResult = z.object({
  status: z.enum(["done", "blocked", "needs_children"]),
  children: z.array(childSpec).default([]),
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
});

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
