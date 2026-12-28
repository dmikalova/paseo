import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type AttachItem, type NewWorkstream, intakeBlock, parseBlock, splitResult } from "./result.ts";
import { deliveryPoint, splitDetail, startDelivery, validateSplit, type SplitContext } from "./split.ts";
import { type Task, Store } from "./store.ts";

const fence = "```";

const context: SplitContext = {
  repos: ["paseo", "decks"],
  tasks: [
    {
      id: "e4600147-0b02-4bb1-a53c-e147f860ca21",
      title: "Add dark mode",
      tier: "project",
      repo: "paseo",
      phase: "intake",
    },
    {
      id: "0b02fix0000000000000000000000abcd",
      title: "Fix login",
      tier: "fix",
      repo: "paseo",
      phase: "build",
    },
    {
      id: "11111111-2222-3333-4444-555555555555",
      title: "Old task",
      tier: "fix",
      repo: "paseo",
      phase: "done",
    },
  ],
};

function splitBlock(value: unknown): string {
  return `${fence}workflow\n${JSON.stringify(value)}\n${fence}`;
}

function newWorkstream(over: Partial<NewWorkstream> = {}): NewWorkstream {
  return {
    kind: "new",
    key: "dark-mode",
    repo: "paseo",
    tier: "project",
    title: "Add dark mode",
    branch: "feat/dark-mode",
    summary: "Ship a dark theme.",
    acceptance: [],
    skills: [],
    items: ["Add a dark mode toggle"],
    after: [],
    ...over,
  };
}

function attach(task: string, mode: "add" | "steer", items: string[], note = "from the list"): AttachItem {
  return { kind: "attach", task, mode, items, note };
}

test("intakeBlock accepts the single task block", () => {
  const parsed = parseBlock(
    splitBlock({
      status: "ready",
      repo: "paseo",
      tier: "feature",
      title: "Add dark mode",
      branch: "feat/dark-mode",
      summary: "Ship a dark theme.",
    }),
    intakeBlock,
  );
  assert.equal(parsed.kind, "ok");
  if (parsed.kind === "ok") assert.equal(parsed.value.status, "ready");
});

test("intakeBlock accepts a split into new workstreams and one attach", () => {
  const parsed = parseBlock(
    splitBlock({
      status: "split",
      workstreams: [newWorkstream(), attach("e4600147-0b02-4bb1-a53c-e147f860ca21", "add", ["Add a toggle"])],
    }),
    intakeBlock,
  );
  assert.equal(parsed.kind, "ok");
  if (parsed.kind === "ok") assert.equal(parsed.value.status, "split");
});

test("intakeBlock rejects a block without a status", () => {
  const parsed = parseBlock(splitBlock({ workstreams: [newWorkstream()] }), splitResult);
  assert.equal(parsed.kind, "invalid");
});

test("validateSplit rejects a split that is just the single task block", () => {
  const split = parseBlock(splitBlock(newWorkstream()), splitResult);
  if (split.kind !== "ok") return;
  const result = validateSplit(split.value, context);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /single-task block/);
});

test("validateSplit rejects a repo outside the workspace", () => {
  const split = parseBlock(splitBlock(newWorkstream({ repo: "elsewhere" })), splitResult);
  if (split.kind !== "ok") return;
  const result = validateSplit(split.value, context);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /not in the workspace/);
});

test("validateSplit rejects duplicate keys and branches within a split", () => {
  const split = parseBlock(
    splitBlock({
      status: "split",
      workstreams: [newWorkstream(), newWorkstream({ key: "dark-mode", branch: "feat/other" })],
    }),
    splitResult,
  );
  if (split.kind === "ok") assert.equal(validateSplit(split.value, context).ok, false);

  const clash = parseBlock(
    splitBlock({
      status: "split",
      workstreams: [newWorkstream(), newWorkstream({ key: "other", branch: "feat/dark-mode" })],
    }),
    splitResult,
  );
  if (clash.kind === "ok") assert.equal(validateSplit(clash.value, context).ok, false);
});

test("validateSplit rejects an after edge outside the split or a cycle", () => {
  const outside = parseBlock(
    splitBlock({ status: "split", workstreams: [newWorkstream({ after: ["missing-key"] })] }),
    splitResult,
  );
  if (outside.kind === "ok") assert.equal(validateSplit(outside.value, context).ok, false);

  const cycle = parseBlock(
    splitBlock({
      status: "split",
      workstreams: [
        newWorkstream({ key: "aaa", branch: "feat/aaa", after: ["bbb"] }),
        newWorkstream({ key: "bbb", branch: "feat/bbb", after: ["aaa"] }),
      ],
    }),
    splitResult,
  );
  if (cycle.kind === "ok") assert.equal(validateSplit(cycle.value, context).ok, false);
});

test("validateSplit rejects an attach that names no open task or a closed phase", () => {
  const unknown = parseBlock(
    splitBlock({
      status: "split",
      workstreams: [newWorkstream(), attach("no-such-task", "add", ["x"])],
    }),
    splitResult,
  );
  if (unknown.kind === "ok") assert.equal(validateSplit(unknown.value, context).ok, false);

  const closed = parseBlock(
    splitBlock({
      status: "split",
      workstreams: [
        newWorkstream({ key: "aaa", branch: "feat/aaa" }),
        attach("11111111-2222-3333-4444-555555555555", "steer", ["x"]),
      ],
    }),
    splitResult,
  );
  if (closed.kind === "ok") assert.equal(validateSplit(closed.value, context).ok, false);
});

test("validateSplit accepts a split into ordered workstreams", () => {
  const split = parseBlock(
    splitBlock({
      status: "split",
      workstreams: [newWorkstream({ key: "aaa", branch: "feat/aaa" }), newWorkstream({ key: "bbb", branch: "feat/bbb", after: ["aaa"] })],
    }),
    splitResult,
  );
  if (split.kind === "ok") assert.equal(validateSplit(split.value, context).ok, true);
});

test("splitDetail renders one block per workstream with its items", () => {
  const detail = splitDetail(
    {
      status: "split",
      workstreams: [newWorkstream(), attach("e4600147-0b02-4bb1-a53c-e147f860ca21", "add", ["Add a toggle"])],
    },
    context,
  );
  assert.match(detail, /\*\*New workstream: Add dark mode\*\*/);
  assert.match(detail, /feat\/dark-mode/);
  assert.match(detail, /- Add a toggle/);
  assert.match(detail, /\*\*Added to the task: Add dark mode\*\*/);
  assert.match(detail, /from the list/);
});

test("Store gives old rows the split defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-"));
  const file = join(dir, "tasks.json");
  const store = new Store(file);
  const task = store.create({ id: "t1", request: "r", title: "t" });
  assert.equal(task.split, null);
  assert.deepEqual(task.steering, []);
  assert.deepEqual(task.after, []);
});

function taskOf(over: Record<string, unknown>): Task {
  return {
    id: "t1",
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
    request: "r",
    title: "t",
    tier: "fix",
    repo: "paseo",
    defaultBranch: "main",
    branch: "feat/t",
    summary: "s",
    acceptance: [],
    skills: [],
    phase: "intake",
    wait: null,
    pendingNote: null,
    workspaceId: null,
    worktree: null,
    agents: {},
    profiles: {},
    checkAttempts: 0,
    reviewAttempts: 0,
    lastCheck: null,
    prTitle: null,
    prBody: null,
    prUrl: null,
    researchSummary: null,
    notionPageId: null,
    notionUrl: null,
    batchId: null,
    split: null,
    steering: [],
    after: [],
    cost: {},
    log: [],
    ...over,
  } as Task;
}

test("deliveryPoint maps every row of the D5 table", () => {
  assert.deepEqual(deliveryPoint(taskOf({ phase: "intake", wait: { kind: "tier", message: "", detail: null, agentId: null }, tier: "fix" })), {
    agent: "build",
    when: "start",
  });
  assert.deepEqual(deliveryPoint(taskOf({ phase: "intake", wait: { kind: "tier", message: "", detail: null, agentId: null }, tier: "feature" })), {
    agent: "plan",
    when: "start",
  });
  assert.equal(deliveryPoint(taskOf({ phase: "intake", wait: { kind: "tier", message: "", detail: null, agentId: null }, tier: "research" }))?.agent, "research");
  assert.equal(deliveryPoint(taskOf({ phase: "intake" })), null);
  assert.deepEqual(deliveryPoint(taskOf({ phase: "plan", wait: null })), { agent: "plan", when: "turn-end" });
  assert.deepEqual(deliveryPoint(taskOf({ phase: "plan", wait: { kind: "plan", message: "", detail: null, agentId: null } })), {
    agent: "plan",
    when: "next-message",
  });
  assert.deepEqual(deliveryPoint(taskOf({ phase: "build", wait: null })), { agent: "build", when: "turn-end" });
  assert.deepEqual(
    deliveryPoint(taskOf({ phase: "build", wait: { kind: "check", message: "", detail: null, agentId: null } })),
    { agent: "build", when: "next-message" },
  );
  assert.deepEqual(deliveryPoint(taskOf({ phase: "check", wait: { kind: "check", message: "", detail: null, agentId: null } })), {
    agent: "build",
    when: "next-message",
  });
  assert.deepEqual(deliveryPoint(taskOf({ phase: "review", wait: null })), { agent: "build", when: "next-message" });
  assert.deepEqual(deliveryPoint(taskOf({ phase: "research", wait: null })), { agent: "research", when: "turn-end" });
  assert.deepEqual(
    deliveryPoint(taskOf({ phase: "research", wait: { kind: "research", message: "", detail: null, agentId: null } })),
    { agent: "research", when: "next-message" },
  );
  assert.equal(deliveryPoint(taskOf({ phase: "done" })), null);
  assert.equal(deliveryPoint(taskOf({ phase: "closed" })), null);
});

test("startDelivery delivers the queued items when a task starts", () => {
  const task = taskOf({
    phase: "intake",
    wait: { kind: "tier", message: "", detail: null, agentId: null },
    tier: "fix",
    steering: [{ at: "2026-12-28T00:00:00.000Z", mode: "add", text: "Add a toggle" }],
  });
  assert.deepEqual(deliveryPoint(task), { agent: "build", when: "start" });
  assert.deepEqual(startDelivery(task, "build"), { agent: "build", when: "start" });
  assert.deepEqual(startDelivery(task, "plan"), { agent: "plan", when: "start" });
  assert.equal(startDelivery(taskOf({ phase: "build" }), "build"), null);
});
