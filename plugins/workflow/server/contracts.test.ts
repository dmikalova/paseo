import { strict as assert } from "node:assert";
import { test } from "node:test";
import { cardActions, workflowSettings } from "../shared/contracts.ts";

test("intake and conflicts default to Sonnet, the other stages to Opus medium", () => {
  const expected = {
    intake: "sonnet-medium",
    plan: "opus-medium",
    build: "opus-medium",
    review: "opus-medium",
    research: "opus-medium",
    conflicts: "sonnet-medium",
  };
  assert.deepEqual(workflowSettings.schema.parse({}).profiles, expected);
  assert.deepEqual(workflowSettings.schema.parse({ profiles: {} }).profiles, expected);
});

test("a card has no separate note button for an action that takes a note", () => {
  for (const kind of ["tier", "plan", "question", "check"] as const) {
    const buttons = cardActions[kind];
    assert.ok(!buttons.some((b) => b.action === "note"), kind);
    assert.ok(buttons[0].noteLabel, kind);
  }
});
