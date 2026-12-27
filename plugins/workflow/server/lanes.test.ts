import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { workflowSettings, type Lane, type Stage } from "../shared/contracts.ts";
import { laneOf, pick, position } from "./lanes.ts";
import { Store, toView, type Task } from "./store.ts";

function tempFile(): string {
  return join(mkdtempSync(join(tmpdir(), "workflow-lanes-")), "tasks.json");
}

function at(second: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
}

// Adds a task with a turn that waits in the given lane since the given second.
function queued(
  store: Store,
  id: string,
  lane: Lane,
  stage: Stage,
  second: number,
  kind: "create" | "send" = "create",
): Task {
  const task = store.create({ id, request: id, title: id });
  return store.update(task, {
    queuedTurn: {
      lane,
      stage,
      kind,
      agentId: kind === "send" ? `agent-${id}` : null,
      prompt: id,
      profile: lane === "local" ? "flint-local" : "sonnet-medium",
      provider: lane === "local" ? "local" : "claude",
      cwd: null,
      workspaceId: null,
      background: false,
      queuedAt: at(second),
    },
  });
}

function running(store: Store, id: string, lane: Lane): Task {
  const task = store.create({ id, request: id, title: id });
  return store.update(task, {
    runningTurn: { lane, agentId: `agent-${id}`, startedAt: at(0) },
  });
}

function ids(tasks: Task[]): string[] {
  return tasks.map((task) => task.id);
}

test("laneOf puts the local provider in the local lane and the rest in the paid lane", () => {
  assert.equal(laneOf("local"), "local");
  assert.equal(laneOf("claude"), "paid");
  assert.equal(laneOf("antigravity"), "paid");
});

test("pick starts one paid turn at a time, the first queued first", () => {
  const store = new Store(tempFile());
  for (const [i, id] of ["a", "b", "c", "d", "e"].entries()) queued(store, id, "paid", "intake", i);
  assert.deepEqual(ids(pick(store.all(), { paid: 1, local: 1 })), ["a"]);
});

test("pick starts nothing in a lane that is full", () => {
  const store = new Store(tempFile());
  running(store, "r", "paid");
  queued(store, "a", "paid", "intake", 1);
  assert.deepEqual(ids(pick(store.all(), { paid: 1, local: 1 })), []);
});

test("pick fills a limit of 2 and treats 0 as no limit", () => {
  const store = new Store(tempFile());
  for (const [i, id] of ["a", "b", "c"].entries()) queued(store, id, "paid", "intake", i);
  assert.deepEqual(ids(pick(store.all(), { paid: 2, local: 1 })), ["a", "b"]);
  assert.deepEqual(ids(pick(store.all(), { paid: 0, local: 1 })), ["a", "b", "c"]);
});

test("pick runs a paid turn and a local turn together, and queues a second local turn", () => {
  const store = new Store(tempFile());
  queued(store, "p", "paid", "build", 1);
  queued(store, "l1", "local", "build", 2);
  queued(store, "l2", "local", "build", 3);
  assert.deepEqual(ids(pick(store.all(), { paid: 1, local: 1 })).sort(), ["l1", "p"]);
});

test("pick finishes before it starts: a send, then build, then plan, then intake", () => {
  const store = new Store(tempFile());
  queued(store, "intake", "paid", "intake", 1);
  queued(store, "plan", "paid", "plan", 2);
  queued(store, "build", "paid", "build", 3);
  queued(store, "send", "paid", "intake", 4, "send");
  const order: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const [next] = pick(store.all(), { paid: 1, local: 1 });
    order.push(next.id);
    store.update(next, { queuedTurn: null });
  }
  // A send and a build share the first bucket, so the one that queued first goes first.
  assert.deepEqual(order, ["build", "send", "plan", "intake"]);
});

test("pick skips a task whose turn already holds a slot while it starts", () => {
  const store = new Store(tempFile());
  const a = queued(store, "a", "paid", "intake", 1);
  store.update(a, { runningTurn: { lane: "paid", agentId: null, startedAt: null } });
  queued(store, "b", "paid", "intake", 2);
  assert.deepEqual(ids(pick(store.all(), { paid: 2, local: 1 })), ["b"]);
});

test("position counts from 1 in the lane order", () => {
  const store = new Store(tempFile());
  queued(store, "a", "paid", "intake", 1);
  const b = queued(store, "b", "paid", "intake", 2);
  const l = queued(store, "l", "local", "build", 3);
  assert.equal(position(store.all(), b), 2);
  assert.equal(position(store.all(), l), 1);
});

test("toView shows a queued task with its lane, position and stage", () => {
  const store = new Store(tempFile());
  queued(store, "a", "paid", "intake", 1);
  const b = queued(store, "b", "paid", "intake", 2);
  assert.deepEqual(toView(b, store.all()).queued, {
    lane: "paid",
    position: 2,
    stage: "intake",
    until: null,
  });
  const r = running(store, "r", "paid");
  assert.equal(toView(r, store.all()).queued, null);
});

test("older rows load with no queued or running turn", () => {
  const file = tempFile();
  const store = new Store(file);
  store.create({ id: "old", request: "old", title: "old" });
  const rows = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
  for (const row of rows) {
    delete row.queuedTurn;
    delete row.runningTurn;
  }
  writeFileSync(file, JSON.stringify(rows));
  const task = new Store(file).get("old")!;
  assert.equal(task.queuedTurn, null);
  assert.equal(task.runningTurn, null);
});

test("older settings get one paid and one local agent at a time", () => {
  assert.deepEqual(workflowSettings.schema.parse({}).lanes, { paid: 1, local: 1 });
  assert.deepEqual(workflowSettings.schema.parse({ lanes: { paid: 0 } }).lanes, {
    paid: 0,
    local: 1,
  });
});
