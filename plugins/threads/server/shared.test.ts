import { strict as assert } from "node:assert";
import { test } from "node:test";
import { answerOf, answerText, marked, matchChoice, options } from "../shared/answers.ts";
import { questionSchema, threadSettings } from "../shared/contracts.ts";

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

test("settings from before the switch turn it on", () => {
  const values = threadSettings.schema.parse({ fallback: "opus-medium", localHelpers: 2 });
  assert.equal(values.questionCards, true);
});
