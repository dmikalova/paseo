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
