import { strict as assert } from "node:assert";
import { test } from "node:test";
import { planPrompt, taskFile } from "./prompts.ts";
import type { Task } from "./store.ts";

test("taskFile writes the roadmap link as an autolink, not a bare URL", () => {
  const task = {
    title: "Fix it",
    tier: "fix",
    notionUrl: "https://app.notion.com/p/Fix-it-123",
    request: "Fix it.",
    summary: "Fix it.",
    acceptance: ["It works"],
  } as unknown as Task;
  assert.match(taskFile(task), /^Roadmap: <https:\/\/app\.notion\.com\/p\/Fix-it-123>$/m);
});

test("planPrompt asks for a brief with context for each open question", () => {
  const task = {
    title: "Plan it",
    tier: "project",
    branch: "feat/plan-it",
    skills: [],
  } as unknown as Task;
  const prompt = planPrompt(task, null);
  assert.match(prompt, /### Decisions for you/);
  assert.match(prompt, /the options with the trade-off of each, and your recommendation/);
  assert.match(prompt, /Do not send the user to the plan file/);
});
