import { strict as assert } from "node:assert";
import { test } from "node:test";
import { workflowSettings } from "../shared/contracts.ts";

test("every stage but intake defaults to Opus medium", () => {
  const expected = {
    intake: "sonnet-medium",
    plan: "opus-medium",
    build: "opus-medium",
    review: "opus-medium",
    research: "opus-medium",
  };
  assert.deepEqual(workflowSettings.schema.parse({}).profiles, expected);
  assert.deepEqual(workflowSettings.schema.parse({ profiles: {} }).profiles, expected);
});
