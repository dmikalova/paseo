import { strict as assert } from "node:assert";
import { test } from "node:test";
import { intakePrompt, taskFile } from "./prompts.ts";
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

test("intakePrompt lists the open tasks with tier and phase", () => {
  const text = intakePrompt("Add dark mode", ["paseo"], null, [
    {
      id: "e4600147-0b02-4bb1-a53c-e147f860ca21",
      title: "Add dark mode",
      tier: "project",
      repo: "paseo",
      phase: "intake",
    },
  ]);
  assert.match(text, /- e46001 · project · paseo · intake · Add dark mode/);
});

test("intakePrompt omits the open tasks section for a fresh task", () => {
  const text = intakePrompt("Add dark mode", ["paseo"], null);
  assert.doesNotMatch(text, /Open tasks in this workflow/);
  assert.match(text, /"status": "ready"/);
});

test("taskFile writes the added and steering items", () => {
  const task = {
    title: "Add dark mode",
    tier: "project",
    notionUrl: null,
    request: "Add dark mode",
    summary: "Ship a dark theme.",
    acceptance: ["Toggle works"],
    steering: [
      { at: "2026-12-28T00:00:00.000Z", mode: "add", text: "Add a dark mode toggle" },
      { at: "2026-12-28T00:00:00.000Z", mode: "steer", text: "Keep it keyboard accessible" },
    ],
  } as unknown as Task;
  const text = taskFile(task);
  assert.match(text, /## Added/);
  assert.match(text, /- Add a dark mode toggle/);
  assert.match(text, /## Steering/);
  assert.match(text, /- Keep it keyboard accessible/);
});
