import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { WaitKind } from "../shared/contracts.ts";
import { order, pin } from "./queue.ts";
import { Store, type Task } from "./store.ts";

function tempFile(): string {
  return join(mkdtempSync(join(tmpdir(), "workflow-queue-")), "tasks.json");
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

// Adds a task that waits for the given kind since the given time.
function waiting(store: Store, id: string, kind: WaitKind, since: string): Task {
  const task = store.create({ id, request: id, title: id });
  return store.update(task, {
    wait: { kind, message: id, detail: null, agentId: null },
    waitingSince: since,
  });
}

function ids(tasks: Task[]): string[] {
  return tasks.map((task) => task.id);
}

test("order puts blocked, then finish, then start, and the longest wait first", () => {
  const store = new Store(tempFile());
  waiting(store, "a", "tier", minutesAgo(30));
  waiting(store, "b", "plan", minutesAgo(20));
  waiting(store, "c", "pr", minutesAgo(10));
  waiting(store, "e", "question", minutesAgo(1));
  waiting(store, "f", "review", minutesAgo(40));
  store.create({ id: "d", request: "d", title: "d" });
  assert.deepEqual(ids(order(store.all())), ["e", "f", "c", "a", "b"]);
});

test("order breaks a tie by id", () => {
  const store = new Store(tempFile());
  const since = minutesAgo(5);
  waiting(store, "y", "pr", since);
  waiting(store, "x", "pr", since);
  assert.deepEqual(ids(order(store.all())), ["x", "y"]);
});

test("pin focuses the first task, and a new blocked task does not move it", () => {
  const store = new Store(tempFile());
  waiting(store, "a", "tier", minutesAgo(30));
  waiting(store, "c", "pr", minutesAgo(10));
  assert.deepEqual(pin(store), ["c", "a"]);
  assert.equal(store.get("c")!.focused, true);

  waiting(store, "e", "question", minutesAgo(0));
  assert.deepEqual(pin(store), ["c", "e", "a"]);
  assert.equal(store.get("e")!.focused, false);
});

test("when the focused wait clears, the next task is pinned", () => {
  const store = new Store(tempFile());
  waiting(store, "a", "tier", minutesAgo(30));
  waiting(store, "c", "pr", minutesAgo(10));
  pin(store);
  waiting(store, "e", "question", minutesAgo(0));
  store.update(store.get("c")!, { wait: null });
  assert.equal(store.get("c")!.focused, false);
  assert.deepEqual(pin(store), ["e", "a"]);
  assert.equal(store.get("e")!.focused, true);
});

test("pin returns an empty queue when nothing waits", () => {
  const store = new Store(tempFile());
  store.create({ id: "d", request: "d", title: "d" });
  assert.deepEqual(pin(store), []);
});

test("a new wait on a waiting task keeps the wait time, and a clear resets it", () => {
  const store = new Store(tempFile());
  const task = store.create({ id: "a", request: "a", title: "a" });
  assert.equal(task.waitingSince, null);
  store.update(task, { wait: { kind: "check", message: "m", detail: null, agentId: null } });
  const since = task.waitingSince;
  assert.ok(since);
  store.update(task, { wait: { kind: "error", message: "n", detail: null, agentId: null } });
  assert.equal(task.waitingSince, since);
  store.update(task, { wait: null });
  assert.equal(task.waitingSince, null);
});

test("the pin stays after a restart", () => {
  const file = tempFile();
  const store = new Store(file);
  waiting(store, "a", "tier", minutesAgo(30));
  waiting(store, "c", "pr", minutesAgo(10));
  pin(store);
  const again = new Store(file);
  waiting(again, "e", "question", minutesAgo(0));
  assert.deepEqual(pin(again), ["c", "e", "a"]);
});

test("older rows load, and a waiting row gets its wait time from updatedAt", () => {
  const file = tempFile();
  const store = new Store(file);
  waiting(store, "a", "tier", minutesAgo(30));
  store.create({ id: "d", request: "d", title: "d" });
  const rows = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
  for (const row of rows) {
    delete row.waitingSince;
    delete row.focused;
  }
  writeFileSync(file, JSON.stringify(rows));
  const old = new Store(file);
  const a = old.get("a")!;
  assert.equal(a.waitingSince, a.updatedAt);
  assert.equal(a.focused, false);
  assert.equal(old.get("d")!.waitingSince, null);
});
