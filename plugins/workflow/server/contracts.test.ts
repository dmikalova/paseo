import { strict as assert } from "node:assert";
import { test } from "node:test";
import { cardActions, workflowSettings } from "../shared/contracts.ts";

test("build defaults to Flint, plan and research to Opus medium, the rest to Sonnet", () => {
  const expected = {
    intake: "sonnet-medium",
    plan: "opus-medium",
    build: "flint-local",
    review: "sonnet-medium",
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
