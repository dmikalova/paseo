import { strict as assert } from "node:assert";
import { test } from "node:test";
import { buildPrompt, conflictsPrompt, planPrompt, taskFile } from "./prompts.ts";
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

test("conflictsPrompt merges and never rebases or pushes", () => {
  const task = { title: "Fix it", tier: "fix", skills: [] } as unknown as Task;
  const prompt = conflictsPrompt(task, "origin/main", "not mergeable");
  assert.match(prompt, /git merge --no-edit origin\/main/);
  assert.match(prompt, /Do not rebase/);
  assert.match(prompt, /Do not push/);
});

test("buildPrompt names one slice of the plan and asks for a PR text for the whole task", () => {
  const task = {
    title: "Build it",
    tier: "feature",
    branch: "feat/build-it",
    skills: [],
    slices: ["Task 1: Queue", "Task 2: Later", "Task 3: Docs"],
    slice: 1,
  } as unknown as Task;
  const prompt = buildPrompt(task, null);
  assert.match(
    prompt,
    /Build only slice 2 of 3: "Task 2: Later"\. The slices before it are committed/,
  );
  assert.match(prompt, /for the whole task, not only this slice/);
  assert.match(prompt, /Read large files in parts/);
});

test("buildPrompt has no slice line for a plan with one slice", () => {
  const task = {
    title: "Build it",
    tier: "feature",
    branch: "feat/build-it",
    skills: [],
    slices: [],
    slice: 0,
  } as unknown as Task;
  assert.doesNotMatch(buildPrompt(task, null), /Build only slice/);
});

test("planPrompt asks a feature for its slices and a Project for none", () => {
  const feature = { title: "F", tier: "feature", branch: "feat/f", skills: [] } as unknown as Task;
  const project = { title: "P", tier: "project", branch: "feat/p", skills: [] } as unknown as Task;
  assert.match(planPrompt(feature, null), /"slices": the build tasks of the plan in order/);
  assert.match(planPrompt(project, null), /"slices": \[\] \(the child tasks hold the code\)/);
});
