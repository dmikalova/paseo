import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Tracker } from "./tracker.ts";

test("the tracker reads open items only, and is off without a token", async () => {
  const items: Record<string, string> = { "T-1": "ready", "T-2": "done" };
  const tracker = new Tracker(
    async (_command, [, item]) =>
      items[item]
        ? { code: 0, output: JSON.stringify({ title: "Scan", status: items[item] }) }
        : { code: 1, output: "tasks: it does not exist" },
    { TASKS_TOKEN: "x" },
  );
  assert.equal(tracker.enabled, true);
  assert.deepEqual(await tracker.open("T-1"), { title: "Scan" });
  await assert.rejects(tracker.open("T-2"), /already done/);
  await assert.rejects(tracker.open("T-3"), /does not exist/);
  assert.equal(new Tracker(undefined, {}).enabled, false);
});

test("the tracker finishes an item only when no subtask is open", async () => {
  const calls: string[] = [];
  let status = "ready";
  const tracker = new Tracker(async (_command, args) => {
    calls.push(args.join(" "));
    const subtasks = [
      { id: "T-2", title: "Android", status },
      { id: "T-3", title: "Desktop", status: "done" },
      { id: "T-4", title: "Watch", status: "dropped" },
    ];
    return { code: 0, output: JSON.stringify({ title: "Scan", status: "active", subtasks }) };
  });
  assert.deepEqual(
    (await tracker.openSubtasks("T-1")).map(({ id }) => id),
    ["T-2"],
  );
  await assert.rejects(tracker.finish("T-1", "ok", {}, "done"), /still open/);
  assert.ok(calls.every((call) => call.startsWith("show")));

  await tracker.finish("T-1", "ok", {}, "ready");
  assert.equal(calls.at(-1), "status T-1 ready");
  status = "done";
  await tracker.finish("T-1", "ok", { alpha: ["abc"] }, "done");
  assert.deepEqual(calls.slice(-3), [
    "ref T-1 --kind commit --repo alpha --ref abc",
    "note T-1 --kind result -",
    "status T-1 done",
  ]);
});
