import assert from "node:assert/strict";
import { test } from "node:test";
import { limitResume } from "./limits.ts";

// 12:00 on 26 December in Los Angeles.
const now = new Date("2026-12-26T20:00:00Z");
const resume = (text: string) => limitResume(text, now)?.toISOString() ?? null;

test("a session limit resumes just after its reset in the named zone", () => {
  const text = "You've hit your session limit · resets 5:50pm (America/Los_Angeles)";
  assert.equal(resume(text), "2026-12-27T01:52:00.000Z");
});

test("a reset time that already passed today is tomorrow", () => {
  assert.equal(resume("You've hit your limit · resets 9am (UTC)"), "2026-12-27T09:02:00.000Z");
});

test("a weekly limit resumes on its date, also over the year end", () => {
  const text = "You've hit your weekly limit · resets Jan 2, 9am (America/Los_Angeles)";
  assert.equal(resume(text), "2027-01-02T17:02:00.000Z");
});

test("a notice with an epoch time uses it", () => {
  assert.equal(resume("Claude AI usage limit reached|1798340400"), "2026-12-27T03:02:00.000Z");
});

test("a notice with no readable time tries again in 30 minutes", () => {
  assert.equal(resume("5-hour limit reached"), "2026-12-26T20:30:00.000Z");
});

test("a spend limit and a quoted notice do not pause", () => {
  assert.equal(resume("You've hit your monthly spend limit"), null);
  assert.equal(resume("You've hit your session limit · resets 5pm\nI fixed the parser."), null);
  assert.equal(resume("All checks passed."), null);
});
