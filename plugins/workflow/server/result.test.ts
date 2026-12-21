import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkCommand } from "./exec.ts";
import { buildResult, intakeResult, latestAssistantText, parseBlock, reply } from "./result.ts";
import { addUsage, Store, totalCost, usageSummary } from "./store.ts";

const fence = "```";

test("parseBlock takes the last workflow block", () => {
  const text = `First try:\n${fence}workflow\n{"status":"blocked","summary":"x"}\n${fence}\nThen:\n${fence}workflow\n{"status":"done","summary":"Added the flag","pr_title":"feat: add flag"}\n${fence}\n`;
  const parsed = parseBlock(text, buildResult);
  assert.equal(parsed.kind, "ok");
  if (parsed.kind === "ok") assert.equal(parsed.value.pr_title, "feat: add flag");
});

test("parseBlock reports a missing block as a question", () => {
  assert.deepEqual(parseBlock("Which repo do you mean?", intakeResult), { kind: "missing" });
});

test("parseBlock reports bad JSON and bad fields as invalid", () => {
  assert.equal(parseBlock(`${fence}workflow\n{nope}\n${fence}`, buildResult).kind, "invalid");
  const parsed = parseBlock(
    `${fence}workflow\n{"status":"ready","repo":"den","tier":"huge"}\n${fence}`,
    intakeResult,
  );
  assert.equal(parsed.kind, "invalid");
});

test("latestAssistantText keeps only the text after the last user message", () => {
  const text = latestAssistantText([
    { type: "assistant_message", text: "old" },
    { type: "user_message", text: "again" },
    { type: "reasoning", text: "thinking" },
    { type: "assistant_message", text: "new " },
    { type: "tool_call" },
    { type: "assistant_message", text: "answer" },
  ]);
  assert.equal(text, "new answer");
});

test("addUsage counts a cumulative cost once and a reset in full", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-"));
  const store = new Store(join(dir, "tasks.json"));
  const task = store.create({ id: "t1", request: "r", title: "t" });
  const claude = { provider: "claude", model: "claude-opus-5-5" };
  addUsage(task, "a", { ...claude, totalCostUsd: 1.0 });
  addUsage(task, "a", { ...claude, totalCostUsd: 1.5 });
  addUsage(task, "a", { ...claude, totalCostUsd: 0.25 });
  addUsage(task, "b", { ...claude, totalCostUsd: 2.0 });
  assert.equal(totalCost(task), 3.75);
});

test("usageSummary splits paid and local work and prices local tokens as Sonnet", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-"));
  const store = new Store(join(dir, "tasks.json"));
  const task = store.create({ id: "t1", request: "r", title: "t" });
  const turn = { inputTokens: 1000, cachedInputTokens: 10_000, outputTokens: 500 };
  addUsage(task, "a", { provider: "claude", model: "claude-opus-5-5", ...turn, totalCostUsd: 0.5 });
  // A turn with no usage keeps the last counts, so they count once.
  addUsage(task, "a", { provider: "claude", model: "claude-opus-5-5", ...turn, totalCostUsd: 0.5 });
  addUsage(task, "q", { provider: "local", model: "qwen3:14b", ...turn, totalCostUsd: 9 });
  addUsage(task, "q", { provider: "local", model: "qwen3:14b", outputTokens: 100 });
  const summary = usageSummary([task]);
  assert.equal(summary.paidUsd, 0.5);
  assert.equal(summary.paidTokens, 11_500);
  assert.equal(summary.localTokens, 11_600);
  // 1000 * $2 + 10000 * $0.20 + 600 * $10, per million tokens.
  assert.equal(summary.localSavedUsd.toFixed(4), "0.0100");
});

test("Store reads the cost of older rows as Claude cost", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-"));
  const file = join(dir, "tasks.json");
  const store = new Store(file);
  store.create({ id: "t3", request: "r", title: "t" });
  const rows = JSON.parse(readFileSync(file, "utf8"));
  delete rows[0].usage;
  rows[0].cost = { a: { total: 1.25, last: 1.25 } };
  writeFileSync(file, JSON.stringify(rows));
  assert.equal(usageSummary([new Store(file).get("t3")!]).paidUsd, 1.25);
});

test("Store keeps tasks across a reload", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-"));
  const file = join(dir, "tasks.json");
  const store = new Store(file);
  const task = store.create({ id: "t2", request: "r", title: "t" });
  store.update(task, { agents: { build: "agent-1" } }, "Build started");
  const again = new Store(file);
  assert.equal(again.byAgent("agent-1")?.stage, "build");
  assert.equal(again.get("t2")?.log.at(-1)?.text, "Build started");
});

test("checkCommand prefers mage, then project-standards", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-"));
  assert.equal(checkCommand(dir), null);
  writeFileSync(join(dir, "mklv.config.json"), "{}");
  assert.deepEqual(checkCommand(dir), { command: "project-standards", args: ["check"] });
  mkdirSync(join(dir, "magefiles"));
  assert.deepEqual(checkCommand(dir), { command: "mage", args: ["ci:check"] });
});

test("intakeResult keeps the picked skills and defaults to none", () => {
  const base = `"status":"ready","repo":"decks","tier":"feature","title":"t","branch":"feat/t","summary":"s"`;
  const picked = parseBlock(
    `${fence}workflow\n{${base},"skills":["performance-optimization"]}\n${fence}`,
    intakeResult,
  );
  assert.equal(picked.kind, "ok");
  if (picked.kind === "ok") assert.deepEqual(picked.value.skills, ["performance-optimization"]);
  const none = parseBlock(`${fence}workflow\n{${base}}\n${fence}`, intakeResult);
  if (none.kind === "ok") assert.deepEqual(none.value.skills, []);
});

test("Store gives old rows an empty skill list", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-"));
  const file = join(dir, "tasks.json");
  const store = new Store(file);
  store.create({ id: "t3", request: "r", title: "t" });
  const rows = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
  delete rows[0].skills;
  writeFileSync(file, JSON.stringify(rows));
  assert.deepEqual(new Store(file).get("t3")?.skills, []);
});

test("reply drops the workflow blocks and keeps the rest of the message", () => {
  const text =
    '### Plan\n\n- One\n\n```ts\nconst a = 1;\n```\n\n```workflow\n{"status": "done"}\n```\n';
  assert.equal(reply(text), "### Plan\n\n- One\n\n```ts\nconst a = 1;\n```");
});
