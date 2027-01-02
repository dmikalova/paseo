import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { threadSettings } from "../shared/contracts.ts";
import { nest } from "../shared/nest.ts";
import { Engine, finalText, type EngineOptions } from "./engine.ts";
import type { RunResult } from "./exec.ts";
import type { CiState, LandStep, RepoState } from "./repos.ts";
import { fixVerdict, helperPrompt, mayClose, threadPrompt } from "./prompts.ts";
import { addUsage, Store } from "./state.ts";
import { threadTools } from "./tools.ts";

const PROFILES = [
  { id: "gemini-flash", provider: "antigravity", model: "gemini" },
  { id: "sonnet-medium", provider: "claude", model: "sonnet" },
  { id: "opus-medium", provider: "claude", model: "opus", thinkingOptionId: "medium" },
  { id: "flint-local", provider: "local", model: "flint" },
];

interface FakeAgent {
  options: Record<string, unknown> & { agentId: string; prompt: string };
  status: string;
  text: string;
  sent: string[];
  messageIds: (string | undefined)[];
  background: number;
  prompts: string[];
  archived: boolean;
}

function setup(profiles = PROFILES) {
  const file = join(mkdtempSync(join(tmpdir(), "threads-engine-")), "threads.json");
  const agents = new Map<string, FakeAgent>();
  const archivedWorkspaces: string[] = [];
  const notes: string[] = [];
  const tracked: string[] = [];
  const removed: string[] = [];
  const titles: string[] = [];
  const world = {
    states: [] as RepoState[],
    unsaved: [] as string[],
    repos: ["alpha"],
    trackerFails: false,
    trackerOn: false,
    closedItems: [] as string[],
    subtasks: [] as { id: string; title: string; status: string }[],
    sendFails: false,
    findings: null as string | null,
    settings: {},
    // The results of the next steps of a landing. An empty list means that each step is good.
    steps: [] as LandStep[],
    landed: [] as string[],
    landProblem: null as string | null,
    ci: { state: "passed", text: "- CI: success" } as CiState,
    weakened: [] as string[],
    check: { code: 1, output: "not yet" } as RunResult,
    checks: [] as string[],
  };
  const good: LandStep = { kind: "ok", sha: "abcdef1234567890" };
  let workspaces = 0;
  const create = async (options: FakeAgent["options"]) => {
    agents.set(options.agentId, {
      ...{
        options,
        status: "running",
        text: "",
        sent: [],
        messageIds: [],
        background: 0,
        archived: false,
      },
      prompts: ["first", "also fix the docs"],
    });
  };
  const paseo = {
    config: { get: async () => ({ config: { agentProfiles: profiles } }) },
    projects: { add: async () => ({ projectId: "threads" }) },
    workspaces: {
      create: async () => ({ id: `w${(workspaces += 1)}`, agents: { create } }),
      ref: (id: string) => ({
        agents: { create },
        setTitle: async (title: string) => void titles.push(`${id} ${title}`),
      }),
      archive: async (id: string) => {
        archivedWorkspaces.push(id);
        return { archivedAt: "now" };
      },
    },
    agents: {
      ref: (id: string) => {
        const agent = agents.get(id)!;
        return {
          provider: "claude",
          model: "sonnet",
          lastUsage: { totalCostUsd: 0.5, inputTokens: 10, outputTokens: 5 },
          get status() {
            return agent.status;
          },
          refresh: async () => ({}),
          current: () => ({ backgroundWork: { count: agent.background } }),
          send: async (text: string, { messageId }: { messageId?: string } = {}) => {
            if (world.sendFails) throw new Error("the daemon is busy");
            agent.sent.push(text);
            agent.messageIds.push(messageId);
          },
          update: async ({ title }: { title: string }) => void titles.push(`agent ${title}`),
          archive: async () => void (agent.archived = true),
          timeline: {
            refetch: async () => ({
              entries: [{ item: { type: "assistant_message", text: agent.text } }],
            }),
            listPrompts: async () => ({
              prompts: agent.prompts.map((preview) => ({ preview })),
            }),
          },
        };
      },
    },
  };
  const options = {
    paseo,
    notify: async ({ title }: { title: string }) => void notes.push(title),
    store: new Store(file),
    repos: {
      makeFolder: async (slug: string) => `/threads/${slug}`,
      folder: (slug: string) => `/threads/${slug}`,
      taken: () => false,
      of: () => world.repos,
      findings: () => world.findings,
      inspect: async () => world.states,
      unsaved: async () => world.unsaved,
      landProblem: async () => world.landProblem,
      update: async () => (world.steps[0]?.kind === "conflict" ? world.steps.shift()! : good),
      check: async () => (world.steps[0]?.kind === "check" ? world.steps.shift()! : good),
      publish: async (_slug: string, repo: string) => {
        const step = world.steps.shift() ?? good;
        if (step.kind === "ok") world.landed.push(repo);
        return step;
      },
      ciState: async () => world.ci,
      head: async () => "before",
      weakened: async () => world.weakened,
      remove: async (slug: string, { scratch }: { scratch: boolean }) =>
        void removed.push(scratch ? slug : `${slug} but notes`),
    },
    tracker: {
      get enabled() {
        return world.trackerOn;
      },
      open: async (item: string) => {
        if (world.closedItems.includes(item)) throw new Error(`${item} is already done`);
        return { title: `Title of ${item}` };
      },
      cost: async (item: string) => void tracked.push(`cost ${item}`),
      openSubtasks: async () => world.subtasks,
      finish: async (item: string, _result: string, _commits: unknown, status: string) => {
        if (world.trackerFails) throw new Error("the tracker is down");
        tracked.push(`${status} ${item}`);
      },
    },
    settings: async () => threadSettings.schema.parse(world.settings),
    merge: "push",
    run: async (_command: string, args: string[], { cwd }: { cwd: string }) => {
      world.checks.push(`${cwd}: ${args[1]}`);
      return world.check;
    },
  } as unknown as EngineOptions;
  const engine = new Engine(options);
  const finish = async (agentId: string, text: string) => {
    Object.assign(agents.get(agentId)!, { text, status: "idle" });
    await engine.turnEnded(agentId, { kind: "completed" });
  };
  const running = (thread: string) =>
    options.store.helpers(thread).filter((helper) => helper.state === "running");
  return {
    ...{ engine, agents, world, finish, running, options, file },
    ...{ archivedWorkspaces, notes, tracked, removed, titles },
  };
}

test("each role starts on its model, and a missing profile uses the fallback", async () => {
  const { engine, agents } = setup();
  const provider = async (role: "item" | "parent" | "research") => {
    const { agentId } = await engine.open({ request: `do ${role}`, role });
    return (agents.get(agentId)!.options.config as { provider: string }).provider;
  };
  assert.equal(await provider("item"), "claude/sonnet");
  assert.equal(await provider("parent"), "claude/opus");
  assert.equal(await provider("research"), "antigravity/gemini");

  const work = setup(PROFILES.slice(1));
  const { agentId } = await work.engine.open({ request: "x", role: "research" });
  const config = work.agents.get(agentId)!.options.config as Record<string, string>;
  assert.deepEqual([config.provider, config.modeId], ["claude/sonnet", "bypassPermissions"]);
});

test("one item has one thread, and slugs are unique", async () => {
  const { engine } = setup();
  const one = await engine.open({ request: "Fix it!", role: "item", item: "t-1" });
  await assert.rejects(engine.open({ request: "x", role: "item", item: "T-1" }), /already works/);
  const two = await engine.open({ request: "Fix it!", role: "item" });
  assert.deepEqual([one.slug, two.slug], ["fix-it", "fix-it-2"]);
});

test("a thread gets a short title in the sidebar, the workspace and the agent", async () => {
  const { engine, titles, file } = setup();
  const request = "I have a bot that is constantly pinging keyforge.cards - as such it is";
  const { agentId, slug } = await engine.open({ request, role: "item" });
  assert.equal(await engine.name(agentId, "  Cloudflare\n migration "), "Cloudflare migration");
  assert.deepEqual(titles, ["w1 Cloudflare migration", "agent Cloudflare migration"]);
  const [saved] = new Store(file).threads();
  assert.deepEqual([saved.title, saved.slug], ["Cloudflare migration", slug]);

  const long = await engine.name(agentId, "Move every site of keyforge.cards to Cloudflare");
  assert.equal(long, "Move every site of keyforge.cards to");
  assert.equal((await engine.name(agentId, "x".repeat(60))).length, 40);
  await assert.rejects(engine.name(agentId, "  "), /empty/);
  await assert.rejects(engine.name("other", "Name"), /not an open thread/);
});

test("the findings name a research thread that has no title", async () => {
  const { engine, world, finish, titles } = setup();
  world.findings = "# Torrent clients on den\n\nUse rqbit.";
  const { agentId } = await engine.open({ request: "which client?", role: "research" });
  await finish(agentId, "done");
  assert.equal(engine.thread(agentId).title, "Torrent clients on den");
  await engine.name(agentId, "Torrents");
  await finish(agentId, "more");
  assert.equal(engine.thread(agentId).title, "Torrents");

  const given = await engine.open({ request: "x", role: "research", title: "Given name" });
  await finish(given.agentId, "done");
  assert.equal(engine.thread(given.agentId).title, "Given name");
  assert.equal(titles.length, 4);
});

test("local helpers run one at a time across threads, paid helpers do not wait", async () => {
  const { engine, running, finish, options } = setup();
  const a = await engine.open({ request: "a", role: "item" });
  const b = await engine.open({ request: "b", role: "item" });
  await engine.help(a.agentId, { kind: "build", title: "one", prompt: "p" });
  await Promise.all([
    engine.help(b.agentId, { kind: "build", title: "two", prompt: "p" }),
    engine.help(b.agentId, { kind: "review", title: "three", prompt: "p" }),
  ]);
  assert.deepEqual(
    running(a.agentId).map((h) => h.title),
    ["one"],
  );
  assert.deepEqual(
    running(b.agentId).map((h) => h.title),
    ["three"],
  );

  await finish(running(a.agentId)[0].agentId, "built");
  assert.deepEqual(
    running(b.agentId)
      .map((h) => h.title)
      .sort(),
    ["three", "two"],
  );
  assert.equal(options.store.helpers(a.agentId).length, 0);
});

test("a helper report goes to its thread once", async () => {
  const { engine, agents, running, finish } = setup();
  const thread = await engine.open({ request: "a", role: "item" });
  await engine.help(thread.agentId, { kind: "review", title: "r", prompt: "p", repo: "alpha" });
  const helper = running(thread.agentId)[0];
  assert.match(agents.get(helper.agentId)!.options.prompt, /Work in \/threads\/a\/alpha/);
  // Paseo leaves a background agent out of the subagents of its parent.
  assert.equal(agents.get(helper.agentId)!.options.parent, thread.agentId);
  assert.notEqual(agents.get(helper.agentId)!.options.background, true);
  await finish(helper.agentId, "one bug");
  await engine.turnEnded(helper.agentId, { kind: "completed" });
  const sent = agents.get(thread.agentId)!.sent;
  assert.equal(sent.length, 1);
  assert.match(sent[0], /one bug/);
  assert.equal(agents.get(helper.agentId)!.archived, true);
});

test("a usage limit pauses the turn, and a tick after the reset continues it", async () => {
  const { engine, agents, finish, options } = setup();
  const thread = await engine.open({ request: "a", role: "item" });
  await finish(thread.agentId, "You've hit your session limit · resets 3pm (UTC)");
  const until = new Date(options.store.state.paused[thread.agentId]);
  await engine.tick(new Date(until.getTime() - 1000));
  assert.equal(agents.get(thread.agentId)!.sent.length, 0);
  await engine.tick(new Date(until.getTime() + 1000));
  assert.match(agents.get(thread.agentId)!.sent[0], /limit is over/);
});

test("a helper that hits a limit does not report", async () => {
  const { engine, agents, running, finish } = setup();
  const thread = await engine.open({ request: "a", role: "item" });
  await engine.help(thread.agentId, { kind: "check", title: "c", prompt: "p" });
  await finish(running(thread.agentId)[0].agentId, "5-hour limit reached ∙ resets 3pm");
  assert.equal(running(thread.agentId).length, 1);
  assert.equal(agents.get(thread.agentId)!.sent.length, 0);
});

test("a helper whose end was missed is found after two idle readings", async () => {
  const { engine, agents, running } = setup();
  const thread = await engine.open({ request: "a", role: "item" });
  await engine.help(thread.agentId, { kind: "check", title: "c", prompt: "p" });
  Object.assign(agents.get(running(thread.agentId)[0].agentId)!, { status: "idle", text: "ok" });
  await engine.tick();
  assert.equal(running(thread.agentId).length, 1);
  await engine.tick();
  assert.equal(running(thread.agentId).length, 0);
  assert.match(agents.get(thread.agentId)!.sent[0], /ok/);
});

test("close refuses while work or a helper is left", async () => {
  const { engine, world, archivedWorkspaces } = setup();
  const thread = await engine.open({ request: "a", role: "item" });
  world.states = [{ repo: "alpha", commits: [], problems: ["2 commits are not pushed"] }];
  await engine.help(thread.agentId, { kind: "build", title: "b", prompt: "p" });
  const answer = await engine.close(thread.agentId, "done");
  assert.match(answer, /alpha: 2 commits are not pushed/);
  assert.match(answer, /Helper "b" is running/);
  assert.equal(archivedWorkspaces.length, 0);
});

test("a clear close check finishes the item, tells the parent and archives", async () => {
  const t = setup();
  const parent = await t.engine.open({ request: "own it", role: "parent" });
  const child = await t.engine.open({
    ...{ request: "a", role: "item", item: "T-4", parentAgentId: parent.agentId },
  });
  t.world.states = [{ repo: "alpha", commits: ["abc"], problems: [] }];
  assert.match(await t.engine.close(child.agentId, "It works"), /close check now/);
  assert.match(await t.engine.close(child.agentId, "It works"), /already runs/);
  await t.finish(child.agentId, "Closing");
  const helper = t.running(child.agentId)[0];
  assert.match(t.agents.get(helper.agentId)!.options.prompt, /also fix the docs/);
  await t.finish(helper.agentId, "All done.\nCLOSE: YES");
  assert.deepEqual(t.tracked, ["cost T-4", "done T-4"]);
  assert.deepEqual(t.archivedWorkspaces, [child.workspaceId]);
  assert.deepEqual(t.removed, ["a"]);
  assert.match(t.agents.get(parent.agentId)!.sent[0], /T-4.*closed[\s\S]*It works/);
  assert.deepEqual(
    t.engine.list().map((thread) => thread.slug),
    ["own-it"],
  );
  assert.deepEqual(t.notes, ["Closed: a"]);
});

test("a close stops if the check finds work, new work appears or the tracker fails", async () => {
  const t = setup();
  const thread = await t.engine.open({ request: "a", role: "item", item: "T-4" });
  const attempt = async (verdict: string) => {
    await t.engine.close(thread.agentId, "done");
    await t.finish(thread.agentId, "Closing");
    await t.finish(t.running(thread.agentId)[0].agentId, verdict);
    return t.agents.get(thread.agentId)!.sent.at(-1)!;
  };
  assert.match(await attempt("- docs\nCLOSE: NO"), /stays open[\s\S]*docs/);
  t.world.unsaved = ["alpha: 1 files are not committed"];
  assert.match(await attempt("CLOSE: YES"), /not saved/);
  t.world.unsaved = [];
  t.world.trackerFails = true;
  assert.match(await attempt("CLOSE: YES"), /tracker is down/);
  assert.equal(t.archivedWorkspaces.length, 0);
  assert.equal(t.engine.list()[0].closing, false);
});

test("the records survive a restart", async () => {
  const { engine, file } = setup();
  const thread = await engine.open({ request: "a", role: "item" });
  assert.equal(new Store(file).state.threads[thread.agentId].slug, "a");
});

test("only the last clear verdict closes a thread", () => {
  assert.equal(mayClose("CLOSE: YES"), true);
  assert.equal(mayClose("fine\n**CLOSE: YES**\n"), true);
  assert.equal(mayClose("CLOSE: YES\nCLOSE: NO"), false);
  assert.equal(mayClose("I would say CLOSE: YES or not"), false);
  assert.equal(mayClose(""), false);
});

test("the prompt follows the merge policy", () => {
  const base = { role: "item", folder: "/f", clones: "/c", cards: true } as const;
  assert.match(threadPrompt({ ...base, merge: "push" }), /No person reviews it/);
  assert.match(threadPrompt({ ...base, merge: "pull_request" }), /do not merge/);
  assert.doesNotMatch(threadPrompt({ ...base, merge: "pull_request" }), /No person reviews/);
});

test("a thread builds and commits all the pieces before the review", () => {
  const base = { role: "item", folder: "/f", clones: "/c", cards: true } as const;
  for (const merge of ["push", "pull_request"] as const) {
    const prompt = threadPrompt({ ...base, merge });
    const steps = [
      "commit the piece",
      "When all the pieces are built",
      "Do not review again if all the findings are `minor`",
      "call `land`",
    ].map((step) => prompt.indexOf(step));
    assert.ok(!steps.includes(-1));
    assert.deepEqual(
      steps,
      steps.toSorted((a, b) => a - b),
    );
  }
});

test("threads and helpers keep their files where the user can open them", () => {
  const base = { folder: "/f", clones: "/c", merge: "push", cards: true } as const;
  const rule = /in `\/f\/tmp`, not in `\/tmp`[\s\S]*!\[label\]\(\/f\/tmp\/name\.png\)/;
  for (const role of ["item", "parent", "research"] as const)
    assert.match(threadPrompt({ ...base, role }), rule);
  assert.match(helperPrompt("worker", "p", "/f"), rule);
});

test("the prompt names the question tool only when the agent has it", () => {
  const base = { folder: "/f", clones: "/c", merge: "push" } as const;
  for (const role of ["item", "parent", "research"] as const) {
    assert.match(threadPrompt({ ...base, role, cards: true }), /ask_user/);
    assert.doesNotMatch(threadPrompt({ ...base, role, cards: false }), /ask_user|card/);
  }
});

const QUESTIONS = [
  { title: "Store", body: "", choices: ["A. SQLite", "B. Files"], recommended: "A", reason: "" },
  { title: "Name", body: "", choices: [], recommended: "den", reason: "" },
];

async function asked() {
  const t = setup();
  const { agentId } = await t.engine.open({ request: "a", role: "item" });
  await t.engine.ask(agentId, QUESTIONS);
  return { ...t, agentId, round: t.engine.list()[0].round!, agent: t.agents.get(agentId)! };
}

test("a round survives a restart, and its answers arrive once", async () => {
  const t = await asked();
  const restarted = new Engine({ ...t.options, store: new Store(t.file) });
  assert.deepEqual(restarted.list()[0].round, t.round);
  const send = () => restarted.answer(t.agentId, t.round.id, [null, "home"]);
  const results = await Promise.allSettled([send(), send()]);
  assert.deepEqual(
    results.map(({ status }) => status),
    ["fulfilled", "rejected"],
  );
  assert.equal(t.agent.sent.length, 1);
  assert.match(t.agent.sent[0], /Store: A\. SQLite \(your recommendation\)\n.*: home$/);
  assert.equal(restarted.list()[0].round, null);
  assert.deepEqual(new Store(t.file).state.rounds, {});
});

test("answers that fail to arrive go again with the same id", async () => {
  const t = await asked();
  t.world.sendFails = true;
  await t.engine.answer(t.agentId, t.round.id, [null, null]);
  assert.equal(t.engine.list()[0].round, null);
  await assert.rejects(t.engine.ask(t.agentId, QUESTIONS), /End your turn/);
  t.engine.dropRound(t.agentId);
  t.world.sendFails = false;
  await new Engine({ ...t.options, store: new Store(t.file) }).tick();
  assert.deepEqual(t.agent.messageIds, [`round-${t.round.id}`]);
});

test("a message or an answer of the user moves the thread up", async () => {
  const t = await asked();
  const last = () => t.engine.list()[0].lastUserAt;
  assert.equal(last(), t.engine.thread(t.agentId).startedAt);
  t.engine.userWrote(t.agentId, new Date("2030-01-01T00:00:00Z"));
  assert.equal(last(), "2030-01-01T00:00:00.000Z");
  assert.equal(t.engine.list()[0].round, null);
  t.engine.userWrote("not a thread");

  await t.engine.ask(t.agentId, QUESTIONS);
  await t.engine.answer(t.agentId, t.engine.list()[0].round!.id, [null, null]);
  assert.notEqual(last(), "2030-01-01T00:00:00.000Z");
});

test("a chat answer, a new round and a close remove the old round", async () => {
  const t = await asked();
  t.engine.dropRound(t.agentId);
  assert.equal(t.engine.list()[0].round, null);
  await assert.rejects(t.engine.answer(t.agentId, t.round.id, [null, null]), /already/);

  await t.engine.ask(t.agentId, QUESTIONS);
  assert.match(await t.engine.ask(t.agentId, QUESTIONS.slice(1)), /replaced your card with 2/);
  assert.equal(t.engine.list()[0].round!.questions.length, 1);

  assert.match(await t.engine.close(t.agentId, "done"), /did not answer your questions/);
  await t.engine.archived("w1");
  assert.deepEqual(new Store(t.file).state.rounds, {});
});

test("a wrong number of answers leaves the round open", async () => {
  const t = await asked();
  await assert.rejects(t.engine.answer(t.agentId, t.round.id, [null]), /Each question/);
  assert.equal(t.engine.list()[0].round!.id, t.round.id);
});

test("with the cards off, the agent asks in the chat", async () => {
  const t = setup();
  t.world.settings = { questionCards: false };
  const { agentId } = await t.engine.open({ request: "a", role: "item" });
  assert.match(await t.engine.ask(agentId, QUESTIONS), /cards are off/);
  assert.equal(t.engine.list()[0].round, null);
  const names = (cards: boolean) =>
    threadTools(t.engine, t.options.repos, { role: "item", cards }).map(({ name }) => name);
  assert.deepEqual(
    names(true).filter((name) => !names(false).includes(name)),
    ["ask_user"],
  );
});

test("the final text starts after the last tool call", () => {
  const say = (text: string) => ({ type: "assistant_message", text });
  assert.equal(finalText([say("a"), { type: "tool_call" }, say("b"), say("c")]), "bc");
  assert.equal(finalText([say("old"), { type: "user_message", text: "hi" }]), "");
});

test("a session cost is counted once, and a local model is free", () => {
  const store = new Store(join(tmpdir(), "does-not-exist", "x.json"));
  const report = { provider: "claude", model: "m", inputTokens: 1, outputTokens: 1 };
  addUsage(store.state, "t", "a", { ...report, totalCostUsd: 1 });
  addUsage(store.state, "t", "a", { ...report, totalCostUsd: 3 });
  addUsage(store.state, "t", "a", { ...report, totalCostUsd: 1 });
  addUsage(store.state, "t", "b", { ...report, provider: "local", totalCostUsd: 9 });
  assert.equal(
    store.usage("t").reduce((sum, usage) => sum + usage.costUsd, 0),
    4,
  );
});

test("nest puts children under open parents", () => {
  const list = [
    { agentId: "c", parentAgentId: "p", lastUserAt: "2026-12-01T00:00:00Z" },
    { agentId: "p", parentAgentId: null, lastUserAt: "2026-12-01T00:00:00Z" },
    { agentId: "x", parentAgentId: "gone", lastUserAt: "2026-12-01T00:00:00Z" },
  ];
  assert.deepEqual(
    nest(list).map(({ thread, depth }) => `${thread.agentId}${depth}`),
    ["p0", "c1", "x0"],
  );
});

async function closing(t: ReturnType<typeof setup>, role: "item" | "research" = "item") {
  const thread = await t.engine.open({ request: "a", role, item: "T-4" });
  await t.engine.close(thread.agentId, "done");
  return thread;
}

test("a thread links the item that it finds, and the close finishes it", async () => {
  const t = setup();
  t.world.trackerOn = true;
  t.world.closedItems = ["T-9"];
  const other = await t.engine.open({ request: "b", role: "item", item: "T-5" });
  const { agentId } = await t.engine.open({ request: "a", role: "item" });
  assert.match(await t.engine.close(agentId, "done"), /call `link_item`/);

  await assert.rejects(t.engine.link(agentId, "T-5"), /already works on T-5/);
  await assert.rejects(t.engine.link(agentId, "T-9"), /already done/);
  await assert.rejects(t.engine.link(agentId, "the bug"), /not an item/);
  assert.equal(t.engine.thread(agentId).item, null);
  assert.match(await t.engine.link(agentId, "t-4"), /linked to T-4, "Title of T-4"/);
  assert.equal(new Store(t.file).state.threads[agentId].item, "T-4");
  // The holder of an item can link it again.
  await t.engine.link(other.agentId, "T-5");

  assert.match(await t.engine.close(agentId, "done"), /close check now looks/);
  await assert.rejects(t.engine.link(agentId, "none"), /close runs/);
  await t.finish(agentId, "Closing");
  await t.finish(t.running(agentId)[0].agentId, "CLOSE: YES");
  assert.deepEqual(t.tracked, ["cost T-4", "done T-4"]);
});

test("an open subtask keeps the thread open until the user stops", async () => {
  const t = setup();
  t.world.trackerOn = true;
  t.world.subtasks = [{ id: "T-7", title: "Android", status: "ready" }];
  const { agentId } = await t.engine.open({ request: "a", role: "item", item: "T-4" });
  assert.match(
    await t.engine.close(agentId, "done"),
    /Subtask T-7 is ready: Android[\s\S]*Suggest the others[\s\S]*keep_item_open/,
  );
  assert.equal(t.engine.thread(agentId).closing, null);

  await t.engine.close(agentId, "done", { keepItemOpen: true });
  await t.finish(agentId, "Closing");
  const helper = t.running(agentId)[0].agentId;
  assert.match(t.agents.get(helper)!.options.prompt, /back to ready/);
  await t.finish(helper, "CLOSE: YES");
  assert.deepEqual(t.tracked, ["cost T-4", "ready T-4"]);
});

test("a thread with no item closes after it looked", async () => {
  const t = setup();
  t.world.trackerOn = true;
  const { agentId } = await t.engine.open({ request: "a", role: "item" });
  await t.engine.link(agentId, "T-4");
  for (const word of ["none", "null", " "]) {
    assert.match(await t.engine.link(agentId, word), /has no tracker item/);
    assert.equal(t.engine.thread(agentId).item, null);
  }
  assert.match(await t.engine.close(agentId, "done"), /close check now looks/);
  const names = (role: "item" | "parent" | "research") =>
    threadTools(t.engine, t.options.repos, { role, cards: true }).map(({ name }) => name);
  assert.deepEqual(
    (["item", "parent", "research"] as const).map((role) => names(role).includes("link_item")),
    [true, false, false],
  );
});

test("a request during the close check keeps the thread open", async () => {
  const t = setup();
  const thread = await closing(t);
  await t.finish(thread.agentId, "Closing");
  t.agents.get(thread.agentId)!.prompts.push("one more thing");
  await t.finish(t.running(thread.agentId)[0].agentId, "CLOSE: YES");
  assert.match(t.agents.get(thread.agentId)!.sent[0], /new message came/);
  assert.deepEqual([t.archivedWorkspaces, t.tracked], [[], []]);
});

test("a close waits for the running turn of the thread", async () => {
  const t = setup();
  const thread = await closing(t);
  await t.finish(t.running(thread.agentId)[0].agentId, "CLOSE: YES");
  assert.equal(t.archivedWorkspaces.length, 0);
  await t.finish(thread.agentId, "Closing");
  assert.deepEqual(t.archivedWorkspaces, [thread.workspaceId]);
});

test("a tick never closes a thread without its check", async () => {
  const t = setup();
  const thread = await closing(t);
  t.agents.get(thread.agentId)!.status = "idle";
  await t.engine.tick();
  assert.equal(t.archivedWorkspaces.length, 0);
  // A restart can lose the helper of the check.
  for (const helper of t.options.store.helpers())
    delete t.options.store.state.helpers[helper.agentId];
  await t.engine.tick();
  assert.match(t.agents.get(thread.agentId)!.sent[0], /interrupted/);
  assert.equal(t.engine.list()[0].closing, false);
});

test("a tick continues a close that stopped, without a second result", async () => {
  const t = setup();
  const thread = await closing(t);
  Object.assign(t.options.store.state.threads[thread.agentId].closing!, {
    ...{ phase: "finishing", tracked: true },
  });
  t.agents.get(thread.agentId)!.status = "idle";
  await t.engine.tick();
  assert.deepEqual(t.tracked, []);
  assert.deepEqual(t.archivedWorkspaces, [thread.workspaceId]);
});

test("a research close keeps its findings file and sends its text", async () => {
  const t = setup();
  t.world.findings = "Use rqbit";
  const parent = await t.engine.open({ request: "own it", role: "parent" });
  const thread = await t.engine.open({
    ...{ request: "clients", role: "research", parentAgentId: parent.agentId },
  });
  await t.engine.close(thread.agentId, "You're welcome");
  await t.finish(thread.agentId, "You're welcome");
  assert.match(t.agents.get(parent.agentId)!.sent[0], /Use rqbit/);
  assert.deepEqual(t.removed, ["clients but notes"]);
});

test("a worker keeps its context, takes messages and reports again", async () => {
  const t = setup();
  t.world.repos = ["alpha", "beta"];
  const { agentId } = await t.engine.open({ request: "a", role: "item" });
  const work = { kind: "worker", title: "Routes", prompt: "build it" } as const;
  await assert.rejects(t.engine.help(agentId, work), /needs the repo/);
  const { agentId: id } = await t.engine.help(agentId, { ...work, repo: "alpha" });
  await assert.rejects(t.engine.help(agentId, { ...work, repo: "alpha" }), /already has alpha/);
  await t.engine.help(agentId, { ...work, repo: "beta" });

  await t.finish(id, "committed abc");
  const worker = t.agents.get(id)!;
  assert.equal(worker.archived, false);
  assert.match(t.agents.get(agentId)!.sent[0], new RegExp(`${id}[\\s\\S]*committed abc`));
  assert.equal((await t.engine.helpers(agentId)).find((h) => h.id === id)!.state, "idle");

  await t.engine.tellHelper(agentId, id, "fix one");
  assert.deepEqual(worker.sent, ["fix one"]);
  // A message during the turn goes out after it, and only the last turn reports.
  worker.status = "running";
  await t.engine.tellHelper(agentId, id, "fix two");
  await t.finish(id, "one is fixed");
  assert.deepEqual(worker.sent, ["fix one", "fix two"]);
  assert.equal(t.agents.get(agentId)!.sent.length, 1);
  await t.finish(id, "all fixed");
  assert.match(t.agents.get(agentId)!.sent[1], /all fixed/);

  const restarted = new Store(t.file).helpers(agentId).find((h) => h.agentId === id)!;
  assert.deepEqual([restarted.state, restarted.begun], ["idle", true]);

  const other = await t.engine.open({ request: "b", role: "item" });
  await assert.rejects(t.engine.tellHelper(other.agentId, id, "x"), /no such helper/);
  const beta = t.running(agentId)[0].agentId;
  assert.match(await t.engine.close(agentId, "done"), /"Routes" is running/);
  await t.engine.stopHelper(agentId, beta);
  assert.equal(t.agents.get(beta)!.archived, true);
  assert.match(await t.engine.close(agentId, "done"), /close check now looks/);
});

test("only a worker takes messages, and a restarted worker still does", async () => {
  const t = setup();
  const { agentId } = await t.engine.open({ request: "a", role: "item" });
  const review = await t.engine.help(agentId, { kind: "review", title: "r", prompt: "look" });
  await assert.rejects(t.engine.tellHelper(agentId, review.agentId, "x"), /Only a worker/);
  await t.finish(review.agentId, "fine");

  const worker = await t.engine.help(agentId, {
    ...{ kind: "worker", title: "w", prompt: "build", repo: "alpha" },
  } as const);
  // A restart ends the turn, and nobody reports it.
  t.agents.get(worker.agentId)!.status = "closed";
  await t.engine.tick();
  await t.engine.tick();
  assert.match(t.agents.get(agentId)!.sent.at(-1)!, /ended without a report/);
  await t.engine.tellHelper(agentId, worker.agentId, "continue");
  assert.deepEqual(t.agents.get(worker.agentId)!.sent, ["continue"]);
});

test("a helper with background commands is not done", async () => {
  const t = setup();
  const thread = await t.engine.open({ request: "a", role: "item" });
  await t.engine.help(thread.agentId, { kind: "check", title: "c", prompt: "p" });
  const { agentId } = t.running(thread.agentId)[0];
  t.agents.get(agentId)!.background = 1;
  await t.finish(agentId, "I wait for the tests");
  await t.engine.tick();
  await t.engine.tick();
  assert.equal(t.agents.get(thread.agentId)!.sent.length, 0);
  t.agents.get(agentId)!.background = 0;
  await t.finish(agentId, "The tests pass");
  assert.match(t.agents.get(thread.agentId)!.sent[0], /tests pass/);
});

test("a report that fails to arrive is sent again", async () => {
  const t = setup();
  const thread = await t.engine.open({ request: "a", role: "item" });
  await t.engine.help(thread.agentId, { kind: "check", title: "c", prompt: "p" });
  t.world.sendFails = true;
  await t.finish(t.running(thread.agentId)[0].agentId, "one bug");
  assert.equal(new Store(t.file).helpers()[0].report!.text, "one bug");
  t.world.sendFails = false;
  await t.engine.tick();
  assert.match(t.agents.get(thread.agentId)!.sent[0], /one bug/);
  assert.equal(t.options.store.helpers().length, 0);
});

const MINUTE = 60_000;

// The steps of a landing run after the tool returned.
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

async function landing(steps: LandStep[], options = {}) {
  const t = setup();
  t.world.steps = steps;
  const { agentId } = await t.engine.open({ request: "a", role: "item" });
  assert.match(await t.engine.land(agentId, "alpha", options), /End your turn/);
  await settle();
  const fixer = () => t.running(agentId).find(({ kind }) => kind === "fix")!;
  const repair = async (report: string) => {
    await t.finish(fixer().agentId, report);
    await settle();
  };
  return { ...t, agentId, fixer, repair, sent: t.agents.get(agentId)!.sent };
}

const FAILED: LandStep = { kind: "check", text: "lint failed" };

test("a good landing pushes, follows CI, and tells the thread one time", async () => {
  const t = await landing([]);
  assert.deepEqual(t.world.landed, ["alpha"]);
  t.world.ci = { state: "running", text: "- CI: in_progress" };
  await t.engine.waits.tick();
  assert.equal(t.sent.length, 0);
  assert.equal(t.engine.list()[0].waits[0].reason, "CI of alpha");
  assert.match(await t.engine.close(t.agentId, "done"), /Wait \w+ runs: CI of alpha/);
  t.world.ci = { state: "passed", text: "- CI: success" };
  await t.engine.waits.tick(Date.now() + MINUTE);
  assert.equal(t.sent.length, 1);
  assert.match(t.sent[0], /alpha landed at abcdef1234\. It is on the default branch/);
  assert.match(t.sent[0], /CI ended well[\s\S]*CI: success/);
  assert.deepEqual(t.options.store.state.waits, {});
  assert.deepEqual(t.options.store.state.landings, {});
});

test("a failed hook goes to a Sonnet helper, and its repair lands", async () => {
  const t = await landing([FAILED]);
  assert.deepEqual(t.world.landed, []);
  const { options } = t.agents.get(t.fixer().agentId)!;
  assert.equal((options.config as { provider: string }).provider, "claude/sonnet");
  assert.match(options.prompt, /Work in \/threads\/a\/alpha[\s\S]*Do not weaken[\s\S]*lint failed/);
  assert.match(await t.engine.close(t.agentId, "done"), /The landing of alpha runs/);
  await assert.rejects(t.engine.land(t.agentId, "alpha"), /already runs/);
  await t.repair("Fixed the import.\nFIX: DONE");
  assert.deepEqual(t.world.landed, ["alpha"]);
  await t.engine.waits.tick();
  assert.match(t.sent.at(-1)!, /made these repairs[\s\S]*Fixed the import/);
});

test("a conflict goes to a helper too", async () => {
  const t = await landing([{ kind: "conflict", text: "both modified: x" }]);
  assert.match(t.agents.get(t.fixer().agentId)!.options.prompt, /rebase --continue/);
  await t.repair("FIX: DONE");
  assert.deepEqual(t.world.landed, ["alpha"]);
});

test("the user decides after 3 repairs, or when the repair is not clear", async () => {
  const many = await landing([FAILED, FAILED, FAILED, FAILED]);
  for (const n of [1, 2, 3]) await many.repair(`try ${n}\nFIX: DONE`);
  assert.equal(many.fixer(), undefined);
  assert.match(many.sent.at(-1)!, /after 3 repairs[\s\S]*Ask the user[\s\S]*try 1[\s\S]*try 3/);
  const unclear = await landing([FAILED]);
  await unclear.repair("Keep the old price?\nFIX: ASK");
  assert.match(unclear.sent.at(-1)!, /needs a decision[\s\S]*Keep the old price/);
  for (const t of [many, unclear]) assert.deepEqual(t.world.landed, []);
});

test("a repair that changes logic or tests needs a review before the push", async () => {
  const logic = await landing([FAILED]);
  await logic.repair("FIX: REVIEW");
  const tests = await landing([FAILED]);
  tests.world.weakened = ["a_test.go"];
  await tests.repair("FIX: DONE");
  assert.match(tests.sent.at(-1)!, /a_test\.go/);
  for (const t of [logic, tests]) {
    assert.match(t.sent.at(-1)!, /Start a `review` helper/);
    assert.deepEqual(t.world.landed, []);
  }
});

test("a lost race starts again without a repair, and a refusal of the server stops", async () => {
  const moved: LandStep = { kind: "moved", text: "[rejected]" };
  const raced = await landing([moved, moved]);
  assert.deepEqual(raced.world.landed, ["alpha"]);
  const endless = await landing(Array.from({ length: 9 }, () => moved));
  assert.match(endless.sent[0], /moved 6 times/);
  const refused = await landing([{ kind: "stop", text: "protected branch" }]);
  assert.match(refused.sent[0], /nothing was pushed\. protected branch/);
});

test("a landing needs committed work and no helper that still changes the repo", async () => {
  const { engine, world } = setup();
  const { agentId } = await engine.open({ request: "a", role: "item" });
  await assert.rejects(engine.land(agentId, "beta"), /add_repo/);
  world.landProblem = "Commit all changes first";
  await assert.rejects(engine.land(agentId, "alpha"), /Commit all changes/);
  world.landProblem = null;
  await engine.help(agentId, { kind: "worker", title: "w", prompt: "p", repo: "alpha" });
  await assert.rejects(engine.land(agentId, "alpha"), /still changes alpha/);
});

test("a stop of the fix helper stops the landing", async () => {
  const t = await landing([FAILED]);
  await t.engine.stopHelper(t.agentId, t.fixer().agentId);
  await t.engine.tick();
  await settle();
  assert.deepEqual(t.options.store.state.landings, {});
  assert.deepEqual(t.world.landed, []);
});

test("a landing continues after a restart, and its result is not lost", async () => {
  const t = await landing([FAILED]);
  t.world.sendFails = true;
  // The daemon stopped, and the helper is gone.
  delete t.options.store.state.helpers[t.fixer().agentId];
  t.options.store.save();
  const store = new Store(t.file);
  const engine = new Engine({ ...t.options, store });
  await engine.tick();
  await settle();
  assert.deepEqual(t.world.landed, ["alpha"]);
  assert.equal(t.sent.length, 0);
  assert.deepEqual(store.state.landings, {});
  await engine.waits.tick();
  assert.equal(t.sent.length, 0);
  t.world.sendFails = false;
  const again = new Engine({ ...t.options, store: new Store(t.file) });
  await again.waits.tick();
  assert.match(t.sent[0], /alpha landed/);
  assert.deepEqual(t.world.landed, ["alpha"]);
  assert.deepEqual(store.state.landings, {});
});

test("a failed CI run ends the landing before its live check", async () => {
  const t = await landing([], { liveCheck: "curl" });
  t.world.ci = { state: "failed", text: "- CI: failure" };
  await t.engine.waits.tick();
  assert.match(t.sent[0], /alpha landed[\s\S]*CI failed, so the change is not live[\s\S]*failure/);
  assert.deepEqual(t.world.checks, []);
});

test("a live check runs after CI, until it passes or the deadline comes", async () => {
  const live = { liveCheck: "curl", deadlineMinutes: 30 };
  const good = await landing([], live);
  assert.equal(good.engine.list()[0].waits[0].reason, "CI and the live check of alpha");
  await good.engine.waits.tick();
  assert.equal(good.sent.length, 0);
  good.world.check = { code: 0, output: "v2" };
  await good.engine.waits.tick(Date.now() + MINUTE);
  assert.match(good.sent[0], /the live check passes[\s\S]*v2/);

  const late = await landing([], live);
  await late.engine.waits.tick(Date.now() + 31 * MINUTE);
  assert.match(late.sent[0], /still fails at the deadline, exit code 1[\s\S]*not yet/);

  const wrong = await landing([], live);
  wrong.world.check = { code: 127, output: "crl: not found" };
  await wrong.engine.waits.tick();
  assert.match(wrong.sent[0], /does not work, exit code 127/);
});

test("the deadline ends a deploy also when GitHub does not answer", async () => {
  const t = await landing([]);
  t.options.repos.ciState = async () => {
    throw new Error("GitHub is down");
  };
  await t.engine.waits.tick();
  assert.equal(t.sent.length, 0);
  await t.engine.waits.tick(Date.now() + 61 * MINUTE);
  assert.match(t.sent[0], /did not end before the deadline[\s\S]*GitHub is down/);
});

test("a second landing of a repo replaces the wait of the first", async () => {
  const t = await landing([]);
  await t.engine.land(t.agentId, "alpha");
  await settle();
  assert.equal(t.engine.list()[0].waits.length, 1);
  await t.engine.waits.tick();
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].match(/alpha landed/g)?.length, 2);
});

test("an archive during the check stops the push", async () => {
  const t = setup();
  const thread = await t.engine.open({ request: "a", role: "item" });
  let checked = () => {};
  t.options.repos.check = () =>
    new Promise((resolve) => (checked = () => resolve({ kind: "ok", sha: "abc" })));
  await t.engine.land(thread.agentId, "alpha");
  await settle();
  await t.engine.archived(thread.workspaceId);
  checked();
  await settle();
  assert.deepEqual(t.world.landed, []);
});

test("no clear repair verdict means a review", () => {
  assert.equal(fixVerdict("ok\n**FIX: DONE**"), "DONE");
  assert.equal(fixVerdict("FIX: DONE\nFIX: ASK (which?)"), "ASK");
  assert.equal(fixVerdict("all good"), "REVIEW");
});

const ci = { reason: "CI of alpha", command: "check", everySeconds: 60, deadlineMinutes: 30 };

test("a wait checks at its interval, and its result arrives once", async () => {
  const { engine, agents, world, options } = setup();
  const { agentId } = await engine.open({ request: "x", role: "item" });
  assert.match(await engine.waitFor(agentId, ci), /End your turn now[\s\S]*not yet/);
  assert.deepEqual(
    engine.list()[0].waits.map(({ reason }) => reason),
    ["CI of alpha"],
  );
  const start = Date.now();
  await engine.waits.tick(start + 30_000);
  assert.deepEqual(world.checks, ["/threads/x: check"]);
  await engine.waits.tick(start + 2 * MINUTE);
  assert.equal(world.checks.length, 2);
  assert.deepEqual(agents.get(agentId)!.sent, []);

  world.check = { code: 0, output: "completed failure" };
  await engine.waits.tick(start + 4 * MINUTE);
  await engine.waits.tick(start + 6 * MINUTE);
  const { sent } = agents.get(agentId)!;
  assert.equal(sent.length, 1);
  assert.match(sent[0], /check passed: CI of alpha[\s\S]*completed failure/);
  assert.deepEqual(options.store.state.waits, {});
});

test("a check that passes at once does not wait, and a broken one fails", async () => {
  const { engine, world, options } = setup();
  const { agentId } = await engine.open({ request: "x", role: "item" });
  world.check = { code: 0, output: "done" };
  assert.match(await engine.waitFor(agentId, ci), /no wait[\s\S]*done/);
  world.check = { code: 127, output: "gh: command not found" };
  await assert.rejects(engine.waitFor(agentId, ci), /does not work[\s\S]*not found/);
  world.check = { code: 2, output: "bash: -c: line 1: syntax error" };
  await assert.rejects(engine.waitFor(agentId, ci), /does not work/);
  assert.deepEqual(options.store.state.waits, {});
  world.check = { code: 2, output: "grep: a.log: No such file or directory" };
  assert.match(await engine.waitFor(agentId, ci), /End your turn/);
});

test("a wait continues after a restart, and a deadline in the past gets one more check", async () => {
  const { engine, agents, world, options, file } = setup();
  const { agentId } = await engine.open({ request: "x", role: "item" });
  await engine.waitFor(agentId, ci);
  await engine.waitFor(agentId, { ...ci, reason: "the deploy", deadlineMinutes: 600 });
  const restarted = new Engine({ ...options, store: new Store(file) });
  await restarted.waits.tick(Date.now() + 60 * MINUTE);
  assert.equal(world.checks.length, 4);
  const { sent } = agents.get(agentId)!;
  assert.equal(sent.length, 1);
  assert.match(sent[0], /deadline[\s\S]*exit code 1: CI of alpha[\s\S]*not yet/);
  assert.deepEqual(
    restarted.list()[0].waits.map(({ reason }) => reason),
    ["the deploy"],
  );
});

test("a wait result that fails to arrive goes again with the same id", async () => {
  const { engine, agents, world, options, file } = setup();
  const { agentId } = await engine.open({ request: "x", role: "item" });
  await engine.waitFor(agentId, ci);
  Object.assign(world, { sendFails: true, check: { code: 0, output: "done" } });
  await engine.waits.tick(Date.now() + 2 * MINUTE);
  const [{ id }] = Object.values(new Store(file).state.waits);
  world.sendFails = false;
  options.store.state.paused[agentId] = new Date(Date.now() + MINUTE).toISOString();
  await engine.waits.tick();
  assert.equal(agents.get(agentId)!.sent.length, 0);
  delete options.store.state.paused[agentId];
  await engine.waits.tick();
  assert.deepEqual(agents.get(agentId)!.messageIds, [`wait-${id}`]);
  assert.equal(world.checks.length, 2);
});

test("a wait keeps the thread open until it ends or the thread cancels it", async () => {
  const { engine, options } = setup();
  const { agentId } = await engine.open({ request: "x", role: "item" });
  const other = await engine.open({ request: "y", role: "item" });
  await engine.waitFor(agentId, ci);
  const [{ id }] = Object.values(options.store.state.waits);
  assert.match(await engine.close(agentId, "done"), new RegExp(`Wait ${id} runs: CI of alpha`));
  assert.throws(() => engine.waits.cancel(other.agentId, id), /no wait/);
  assert.throws(() => engine.waits.cancel(agentId, "nope"), /CI of alpha/);
  engine.waits.cancel(agentId, id);
  assert.match(await engine.close(agentId, "done"), /close check/);
  for (let n = 0; n < 5; n += 1) await engine.waitFor(other.agentId, ci);
  await assert.rejects(engine.waitFor(other.agentId, ci), /already has 5 waits/);
  options.store.forget(other.agentId);
  assert.deepEqual(options.store.state.waits, {});
});
