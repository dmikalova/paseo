import { strict as assert } from "node:assert";
import { test } from "node:test";
import { afterFailedCheck, afterGreenCheck } from "./slices.ts";

test("a green check starts the next slice, and after the last slice the review", () => {
  const slices = ["Task 1: Queue", "Task 2: Later", "Task 3: Docs"];
  assert.deepEqual(afterGreenCheck({ slices, slice: 0 }), { kind: "slice", index: 1 });
  assert.deepEqual(afterGreenCheck({ slices, slice: 1 }), { kind: "slice", index: 2 });
  assert.deepEqual(afterGreenCheck({ slices, slice: 2 }), { kind: "review" });
});

test("a task with no slices goes to the review after a green check", () => {
  assert.deepEqual(afterGreenCheck({ slices: [], slice: 0 }), { kind: "review" });
});

test("a local build escalates at the second failed check", () => {
  assert.equal(afterFailedCheck(1, 3, "local"), "retry");
  assert.equal(afterFailedCheck(2, 3, "local"), "escalate");
  assert.equal(afterFailedCheck(2, 2, "local"), "escalate");
});

test("a paid build retries until the attempts run out, then waits for you", () => {
  assert.equal(afterFailedCheck(1, 3, "paid"), "retry");
  assert.equal(afterFailedCheck(2, 3, "paid"), "retry");
  assert.equal(afterFailedCheck(3, 3, "paid"), "wait");
});
