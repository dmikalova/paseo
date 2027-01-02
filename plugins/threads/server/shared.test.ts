import { strict as assert } from "node:assert";
import { test } from "node:test";
import { answerOf, answerText, marked, matchChoice, options } from "../shared/answers.ts";
import { questionSchema, threadSettings } from "../shared/contracts.ts";
import { nest } from "../shared/nest.ts";
import { freeAddressBar } from "../client/page.ts";
import { childrenText, resolveIdle, threadStatus } from "../shared/status.ts";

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
  const thread = { closing: false, pausedUntil: null, round: null, helpers: [], waits: [] };
  const agent = { status: "idle", backgroundWork: { count: 0 }, pendingPermissions: [] };
  const running = { ...agent, status: "running" };
  assert.equal(threadStatus(thread, agent), "idle");
  assert.equal(threadStatus(thread, running), "working");
  assert.equal(threadStatus(thread, { ...agent, backgroundWork: { count: 1 } }), "waiting");
  assert.equal(threadStatus(thread, { ...running, backgroundWork: { count: 1 } }), "working");
  const waits = [{ reason: "CI", deadline: "soon" }];
  assert.equal(threadStatus({ ...thread, waits }, agent), "waiting");
  assert.equal(threadStatus({ ...thread, waits }, running), "working");
  const heartbeat = { count: 1, runningCount: 0 };
  assert.equal(threadStatus(thread, { ...agent, backgroundWork: heartbeat }), "idle");
  assert.equal(threadStatus(thread, { ...running, pendingPermissions: [{}] }), "needs you");
  const helpers = [{ title: "h", kind: "build", state: "queued" }];
  assert.equal(threadStatus({ ...thread, helpers }, agent), "working");
  assert.equal(threadStatus({ ...thread, helpers, closing: true }, agent), "closing");
  assert.equal(threadStatus({ ...thread, pausedUntil: "soon" }, agent), "paused");
  const round = { id: "r", questions: [question({})] };
  assert.equal(threadStatus({ ...thread, round }, running), "needs you");
});

test("a failed turn shows as failed, unless the thread waits for a limit", () => {
  const thread = { closing: false, pausedUntil: null, round: null, helpers: [], waits: [] };
  const agent = { status: "error", backgroundWork: { count: 0 }, pendingPermissions: [] };
  assert.equal(threadStatus(thread, agent), "failed");
  assert.equal(threadStatus({ ...thread, pausedUntil: "soon" }, agent), "paused");
});

test("the thread that the user wrote to last comes first, with its family", () => {
  const thread = (agentId: string, parentAgentId: string | null, day: number) => ({
    agentId,
    parentAgentId,
    lastUserAt: `2026-12-0${day}T00:00:00.000Z`,
  });
  const order = nest([
    thread("old", null, 1),
    thread("parent", null, 2),
    thread("mid", null, 4),
    thread("child1", "parent", 3),
    thread("child2", "parent", 5),
  ]).map(({ thread, depth }) => `${thread.agentId}${depth}`);
  assert.deepEqual(order, ["parent0", "child21", "child11", "mid0", "old0"]);
});

test("an idle parent waits for its open children, and else for the user", () => {
  const threads = [
    { agentId: "p", parentAgentId: null },
    { agentId: "c", parentAgentId: "p" },
  ];
  const parent = (own: "idle" | "needs you", child: "working" | "failed" | "idle") =>
    resolveIdle(
      threads,
      new Map([
        ["p", own],
        ["c", child],
      ]),
    ).get("p");
  assert.equal(parent("idle", "working"), "waiting");
  assert.equal(parent("idle", "failed"), "waiting");
  assert.equal(parent("idle", "idle"), "waiting");
  assert.equal(parent("needs you", "working"), "needs you");
  const alone = resolveIdle(threads.slice(0, 1), new Map([["p", "idle"]]));
  assert.equal(alone.get("p"), "needs you");
});

test("a parent names its open children with their status", () => {
  const thread = (agentId: string, parentAgentId: string | null) => ({
    ...{ agentId, parentAgentId },
    title: `Title ${agentId}`,
  });
  const threads = [thread("p", null), thread("a", "p"), thread("b", "p"), thread("x", null)];
  const statuses = new Map([["a", "needs you" as const]]);
  assert.equal(childrenText("p", threads, statuses), "Title a (needs you), Title b");
  assert.equal(childrenText("x", threads, statuses), "");
});

test("Cmd+L goes back to the browser, and a key that the user chose stays", () => {
  const key = "@paseo:keyboard-shortcut-overrides";
  const free = (saved: string | null) => {
    const data = new Map(saved === null ? [] : [[key, saved]]);
    freeAddressBar({
      getItem: (name) => data.get(name) ?? null,
      setItem: (name, value) => void data.set(name, value),
    });
    return JSON.parse(data.get(key)!) as unknown;
  };
  const off = { "message-input-focus-cmd-l-mac": null, "message-input-focus-ctrl-l-non-mac": null };
  assert.deepEqual(free(null), off);
  assert.deepEqual(free('{"other":"Cmd+J"}'), { other: "Cmd+J", ...off });
  const own = { ...off, "message-input-focus-cmd-l-mac": "Cmd+I" };
  assert.deepEqual(free(JSON.stringify(own)), own);
  freeAddressBar(undefined);
});

test("settings from before the switches turn both on", () => {
  const values = threadSettings.schema.parse({ fallback: "opus-medium", localHelpers: 2 });
  assert.deepEqual([values.sidebarThreads, values.questionCards], [true, true]);
});
