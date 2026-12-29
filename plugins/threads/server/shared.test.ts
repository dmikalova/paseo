import { strict as assert } from "node:assert";
import { test } from "node:test";
import { answerOf, answerText, marked, matchChoice, options } from "../shared/answers.ts";
import { questionSchema, threadSettings } from "../shared/contracts.ts";
import { resolveIdle, threadStatus } from "../shared/status.ts";

const question = (input: object) =>
  questionSchema.parse({ title: "Store", recommended: "SQLite", ...input });

test("the card marks the recommendation until the user decides", () => {
  const q = question({ choices: ["SQLite", "Files"] });
  assert.equal(marked(q), "SQLite");
  assert.equal(answerOf(q), null);
  assert.equal(answerOf(q, { pick: "SQLite" }), null);
  assert.equal(answerOf(q, { pick: "Files" }), "Files");
  assert.equal(answerOf(q, { note: "  " }), null);
  assert.equal(marked(q, { note: "Postgres" }), null);
  assert.equal(answerOf(q, { note: "Postgres" }), "Postgres");
  assert.equal(answerOf(q, { pick: "SQLite", note: "with WAL" }), "SQLite (note: with WAL)");
});

test("a recommendation that is not a choice is an option too", () => {
  assert.deepEqual(options(question({ choices: ["Files"] })), ["SQLite", "Files"]);
  assert.deepEqual(options(question({})), ["SQLite"]);
});

test("a letter finds its choice, and a part of a word does not", () => {
  const recommended = (value: string, choices: string[]) =>
    matchChoice(question({ recommended: value, choices })).recommended;
  assert.equal(recommended("b", ["A. Files", "B. SQLite"]), "B. SQLite");
  assert.equal(recommended("sqlite", ["SQLite"]), "SQLite");
  assert.equal(recommended("A", ["All of them", "None"]), "A");
});

test("the message shows each answer with its question", () => {
  assert.equal(
    answerText([question({}), question({ title: "Name" })], [null, "den"]),
    "My answers to your questions:\n\n1. Store: SQLite (your recommendation)\n2. Name: den",
  );
});

test("the status of a thread comes from its agent, helpers and questions", () => {
  const thread = { closing: false, pausedUntil: null, round: null, helpers: [] };
  const agent = { status: "idle", backgroundWork: { count: 0 }, pendingPermissions: [] };
  const running = { ...agent, status: "running" };
  assert.equal(threadStatus(thread, agent), "idle");
  assert.equal(threadStatus(thread, running), "working");
  assert.equal(threadStatus(thread, { ...agent, backgroundWork: { count: 1 } }), "working");
  assert.equal(threadStatus(thread, { ...running, pendingPermissions: [{}] }), "needs you");
  const helpers = [{ title: "h", kind: "build", state: "queued" }];
  assert.equal(threadStatus({ ...thread, helpers }, agent), "working");
  assert.equal(threadStatus({ ...thread, helpers, closing: true }, agent), "closing");
  assert.equal(threadStatus({ ...thread, pausedUntil: "soon" }, agent), "paused");
  const round = { id: "r", questions: [question({})] };
  assert.equal(threadStatus({ ...thread, round }, running), "needs you");
});

test("an idle parent waits for a child that works, and else for the user", () => {
  const threads = [
    { agentId: "p", parentAgentId: null },
    { agentId: "c", parentAgentId: "p" },
  ];
  const parent = (own: "idle" | "needs you", child: "working" | "closing" | "idle") =>
    resolveIdle(
      threads,
      new Map([
        ["p", own],
        ["c", child],
      ]),
    ).get("p");
  assert.equal(parent("idle", "working"), "waiting");
  assert.equal(parent("idle", "closing"), "waiting");
  assert.equal(parent("idle", "idle"), "needs you");
  assert.equal(parent("needs you", "working"), "needs you");
});

test("settings from before the switches turn both on", () => {
  const values = threadSettings.schema.parse({ fallback: "opus-medium", localHelpers: 2 });
  assert.deepEqual([values.sidebarThreads, values.questionCards], [true, true]);
});
