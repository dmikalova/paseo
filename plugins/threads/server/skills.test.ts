import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { search, sections, startWith, type Command } from "../shared/skills.ts";

const command = (name: string, description = ""): Command => ({ name, description });
const names = (commands: Command[]) => commands.map(({ name }) => name);

test("each skill of the image has a group", () => {
  const skills = readdirSync(join(import.meta.dirname, "../../../.agents/skills"));
  const groups = sections(skills.map((name) => command(name)));
  const other = groups.find(({ title }) => title.startsWith("Other"));
  assert.deepEqual(other?.commands ?? [], []);
});

test("an unknown command goes to the last section, and an empty section does not show", () => {
  const groups = sections([command("compact"), command("idea-refine"), command("interview-me")]);
  assert.deepEqual(
    groups.map(({ title, commands }) => [title, names(commands)]),
    [
      ["Understand", ["interview-me", "idea-refine"]],
      ["Other skills and commands", ["compact"]],
    ],
  );
});

test("the search puts a match in the name before a match in the description", () => {
  const all = [
    command("code-review-and-quality", "Finds a bug"),
    command("debugging-and-error-recovery", "Root cause"),
    command("idea-refine", "Stress-test a plan"),
  ];
  assert.deepEqual(names(search(all, "bug")), [
    "debugging-and-error-recovery",
    "code-review-and-quality",
  ]);
  assert.deepEqual(names(search(all, "stress plan")), ["idea-refine"]);
  assert.deepEqual(names(search(all, "/iref")), ["idea-refine"]);
  assert.deepEqual(names(search(all, "code review")), ["code-review-and-quality"]);
  assert.deepEqual(search(all, "zzz"), []);
  assert.equal(search(all, "  ").length, 3);
});

test("a pick goes before the text, and replaces only a known command", () => {
  const known = [command("idea-refine"), command("interview-me")];
  assert.equal(startWith("", "idea-refine", known), "/idea-refine ");
  assert.equal(startWith("my plan", "idea-refine", known), "/idea-refine my plan");
  assert.equal(startWith("/idea-refine my plan", "interview-me", known), "/interview-me my plan");
  assert.equal(
    startWith("/etc/hosts is wrong", "idea-refine", known),
    "/idea-refine /etc/hosts is wrong",
  );
});
