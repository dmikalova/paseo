import { strict as assert } from "node:assert";
import { test } from "node:test";
import { taskFile } from "./prompts.ts";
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
