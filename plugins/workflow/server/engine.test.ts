import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { workflowSettings, type WorkflowSettings } from "../shared/contracts.ts";
import { Engine } from "./engine.ts";
import { continuePrompt, resumePrompt } from "./prompts.ts";
import { Store, toView } from "./store.ts";

type PaseoApi = Parameters<Engine["attach"]>[0];

interface FakeAgent {
  id: string;
  provider: string;
  prompt: string;
  busy: boolean;
  sent: string[];
  archived: boolean;
  // The text of the agent's last turn. Without it, the turn has no block.
  reply?: string;
}

// A daemon with no real agents. Each agent turn runs until the test ends it.
function fakeDaemon(agents: FakeAgent[] = []) {
  const create = async (input: { config: { provider: string }; prompt: string }) => {
    const agent: FakeAgent = {
      id: `agent-${agents.length + 1}`,
      provider: input.config.provider,
      prompt: input.prompt,
      busy: true,
      sent: [],
      archived: false,
    };
    agents.push(agent);
    return { id: agent.id };
  };
  const find = (id: string) => agents.find((a) => a.id === id)!;
  const api = {
    config: {
      get: async () => ({
        config: {
          agentProfiles: [
            { id: "sonnet-medium", provider: "claude", model: "claude-sonnet-5-5" },
            { id: "flint-local", provider: "local", model: "flint" },
          ],
        },
      }),
    },
    agents: {
      create,
      ref: (id: string) => ({
        get activeTurn() {
          return find(id).busy ? { id: "turn" } : null;
        },
        pendingPermissions: [],
        lastUsage: undefined,
        current: () => null,
        refresh: async () => null,
        send: async (text: string) => {
          find(id).sent.push(text);
          find(id).busy = true;
        },
        archive: async () => {
          find(id).archived = true;
        },
        // No workflow block, so each ended turn leaves the task waiting for you.
        timeline: {
          refetch: async () => ({
            entries: [{ item: { type: "assistant_message", text: find(id).reply ?? "?" } }],
          }),
        },
      }),
    },
    workspaces: {
      ref: () => ({ agents: { create } }),
      archive: async () => {},
    },
  };
  return { api: api as unknown as PaseoApi, agents };
}

// Lets the engine's chained work run to its end.
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// A new engine on a new tasks.json, or on the given one after a restart.
function setup(
  change: Partial<WorkflowSettings> = {},
  restart?: { file: string; agents: FakeAgent[] },
) {
  const file = restart?.file ?? join(mkdtempSync(join(tmpdir(), "workflow-engine-")), "tasks.json");
  const store = new Store(file);
  const settings: WorkflowSettings = {
    ...workflowSettings.schema.parse({ workspaceRoot: dirname(file), roadmapDataSource: "none" }),
    ...change,
  };
  const engine = new Engine(store, async () => settings);
  const daemon = fakeDaemon(restart?.agents);
  engine.attach(daemon.api);
  // Ends the agent's turn, as the agent.turn_ended hook does.
  const end = async (agentId: string) => {
    daemon.agents.find((a) => a.id === agentId)!.busy = false;
    engine.onTurnEnded(agentId, { kind: "completed" });
    await settle();
  };
  return { file, store, settings, engine, daemon, end };
}

test("5 starts run one paid intake and queue 4, which start in order", async () => {
  const { store, engine, daemon, end } = setup();
  const started = [];
  for (const n of [1, 2, 3, 4, 5]) started.push(await engine.start(`request ${n}`));
  await settle();
  assert.equal(daemon.agents.length, 1);
  assert.equal(started[0].agentId, "agent-1");
  assert.deepEqual(
    started.slice(1).map((s) => s.agentId),
    [null, null, null, null],
  );
  const all = store.all();
  assert.deepEqual(
    started.slice(1).map((s) => toView(store.get(s.taskId)!, all).queued),
    [1, 2, 3, 4].map((position) => ({ lane: "paid", position, stage: "intake", until: null })),
  );

  for (let n = 1; n < 5; n += 1) {
    await end(`agent-${n}`);
    assert.equal(daemon.agents.length, n + 1);
  }
  assert.deepEqual(
    started.map((s) => store.get(s.taskId)!.agents.intake),
    ["agent-1", "agent-2", "agent-3", "agent-4", "agent-5"],
  );
});

test("a paid turn and a local turn run together, and a second local turn queues", async () => {
  const { engine, daemon, settings, end } = setup();
  await engine.start("paid");
  settings.profiles.intake = "flint-local";
  await engine.start("local 1");
  const third = await engine.start("local 2");
  await settle();
  assert.deepEqual(
    daemon.agents.map((a) => a.provider),
    ["claude/claude-sonnet-5-5", "local/flint"],
  );
  assert.equal(third.agentId, null);

  await end("agent-2");
  assert.equal(daemon.agents.length, 3);
  assert.equal(daemon.agents[2].provider, "local/flint");
});

test("stop on a queued task closes it without an agent, and stop on a running task starts the next", async () => {
  const { store, engine, daemon } = setup();
  const first = await engine.start("first");
  const second = await engine.start("second");
  const third = await engine.start("third");
  await settle();

  await engine.act(second.taskId, "deny");
  await settle();
  assert.equal(store.get(second.taskId)!.phase, "closed");
  assert.equal(store.get(second.taskId)!.queuedTurn, null);
  assert.equal(daemon.agents.length, 1);

  await engine.act(first.taskId, "deny");
  await settle();
  assert.equal(daemon.agents.length, 2);
  assert.equal(store.get(third.taskId)!.agents.intake, "agent-2");
});

test("an answer to a waiting agent goes ahead of the new intakes", async () => {
  const { store, engine, daemon, end } = setup();
  const first = await engine.start("first");
  await engine.start("second");
  const third = await engine.start("third");
  await settle();

  // The first intake asks a question, and the second intake starts.
  await end("agent-1");
  assert.equal(store.get(first.taskId)!.wait?.kind, "question");
  await engine.act(first.taskId, "approve", "Use the paseo repo.");
  await settle();
  assert.deepEqual(daemon.agents[0].sent, []);
  assert.equal(toView(store.get(first.taskId)!, store.all()).queued?.position, 1);

  await end("agent-2");
  assert.deepEqual(daemon.agents[0].sent, [continuePrompt("intake", "Use the paseo repo.")]);
  assert.equal(store.get(third.taskId)!.agents.intake, undefined);
});

test("with no paid limit, 5 starts create 5 agents", async () => {
  const { engine, daemon } = setup({ lanes: { paid: 0, local: 1 } });
  for (const n of [1, 2, 3, 4, 5]) await engine.start(`request ${n}`);
  await settle();
  assert.equal(daemon.agents.length, 5);
});

// Moves the start of the task's running turn an hour back.
function backdate(store: Store, taskId: string): void {
  const task = store.get(taskId)!;
  const startedAt = new Date(Date.now() - 3_600_000).toISOString();
  store.update(task, { runningTurn: { ...task.runningTurn!, startedAt } });
}

test("after a restart the queue order stays, and the slot of an ended turn frees", async () => {
  const first = setup();
  const a = await first.engine.start("a");
  const b = await first.engine.start("b");
  const c = await first.engine.start("c");
  await settle();
  backdate(first.store, a.taskId);
  // The turn ends while the daemon is down, so no hook fires.
  first.daemon.agents[0].busy = false;

  const { store, daemon, end } = setup({}, { file: first.file, agents: first.daemon.agents });
  await settle();
  // The cut-off intake resumes first: it has work in hand.
  assert.deepEqual(daemon.agents[0].sent, [resumePrompt()]);
  assert.equal(store.get(a.taskId)!.runningTurn?.agentId, "agent-1");
  const all = store.all();
  assert.deepEqual(
    [b, c].map((s) => toView(store.get(s.taskId)!, all).queued?.position),
    [1, 2],
  );

  await end("agent-1");
  assert.equal(store.get(b.taskId)!.agents.intake, "agent-2");
});

test("after a restart a turn that was cut off while it started starts again", async () => {
  const first = setup();
  const a = await first.engine.start("a");
  const b = await first.engine.start("b");
  await settle();
  const before = first.store.get(a.taskId)!;
  first.store.update(before, {
    runningTurn: null,
    wait: { kind: "question", message: "?", detail: null, agentId: "agent-1" },
  });
  const starting = first.store.get(b.taskId)!;
  first.store.update(starting, { runningTurn: { lane: "paid", agentId: null, startedAt: null } });
  first.daemon.agents[0].busy = false;

  const { store, daemon } = setup({}, { file: first.file, agents: first.daemon.agents });
  await settle();
  assert.equal(daemon.agents.length, 2);
  assert.equal(store.get(b.taskId)!.agents.intake, "agent-2");
});

test("after a restart a running agent with no slot takes one", async () => {
  const first = setup();
  const a = await first.engine.start("a");
  await settle();
  // A row from before the lanes has no running turn.
  first.store.update(first.store.get(a.taskId)!, { runningTurn: null });

  const { engine, store, daemon } = setup({}, { file: first.file, agents: first.daemon.agents });
  await settle();
  assert.equal(store.get(a.taskId)!.runningTurn?.agentId, "agent-1");
  const b = await engine.start("b");
  assert.equal(b.agentId, null);
  assert.equal(daemon.agents.length, 1);
});

test("reconcile frees the slot of an agent whose turn ended with no hook", async () => {
  const { store, engine, daemon } = setup();
  const a = await engine.start("a");
  const b = await engine.start("b");
  await settle();
  daemon.agents[0].busy = false;

  // A turn that just started may not show as active yet, so it keeps its slot.
  await engine.reconcile();
  await settle();
  assert.equal(daemon.agents.length, 1);

  backdate(store, a.taskId);
  await engine.reconcile();
  await settle();
  assert.equal(store.get(b.taskId)!.agents.intake, "agent-2");
});

test("the intake card is the agent's reply without its workflow block", async () => {
  const { file, store, engine, daemon, end } = setup();
  mkdirSync(join(dirname(file), "keyforge-amasser"));
  const { taskId } = await engine.start("Review the amasser plan");
  await settle();
  const text = [
    "### Repo and tier",
    "",
    "`keyforge-amasser`, a project: the work spans the scan queue and the Android app.",
  ].join("\n");
  const block = {
    status: "ready",
    repo: "keyforge-amasser",
    tier: "project",
    title: "Plan the Amasser scan work",
    branch: "feat/amasser-scan",
    summary: "An old field that the workflow now ignores.",
    acceptance: ["An old criterion"],
    skills: [],
  };
  daemon.agents[0].reply = `${text}\n\n\`\`\`workflow\n${JSON.stringify(block)}\n\`\`\``;
  await end("agent-1");
  const task = store.get(taskId)!;
  assert.equal(task.wait?.kind, "tier");
  assert.equal(task.wait?.detail, text);
  assert.equal(task.wait?.reply, true);
  assert.equal(task.summary, text);
  assert.deepEqual(task.acceptance, []);
});

test("Continue asks an agent that forgot its block for the block", async () => {
  const { store, engine, daemon, end } = setup();
  const { taskId } = await engine.start("first");
  await settle();
  daemon.agents[0].reply = "The work is complete.";
  await end("agent-1");
  assert.equal(store.get(taskId)!.wait?.kind, "question");
  await engine.act(taskId, "approve");
  await settle();
  assert.deepEqual(daemon.agents[0].sent, [continuePrompt("intake", null)]);
  assert.match(daemon.agents[0].sent[0], /^Continue\.\n[^]*"workflow" block/);

  await end("agent-1");
  await engine.act(taskId, "approve", "Use the first option");
  await settle();
  assert.match(daemon.agents[0].sent[1], /^Use the first option\n[^]*"workflow" block/);
});

test("the build stage gets the fields of its block", () => {
  assert.match(continuePrompt("build", null), /"pr_title"/);
  assert.doesNotMatch(continuePrompt("review", null), /"pr_title"/);
});

test("a usage limit pauses the paid lane and resumes the same agent", async () => {
  const { store, engine, daemon } = setup();
  const first = await engine.start("first");
  const second = await engine.start("second");
  await settle();

  daemon.agents[0].busy = false;
  engine.onTurnEnded("agent-1", {
    kind: "failed",
    error: { message: "You've hit your session limit · resets 5pm (UTC)" },
  });
  await settle();

  const paused = store.get(first.taskId)!;
  assert.equal(paused.wait, null);
  assert.equal(paused.queuedTurn?.agentId, "agent-1");
  assert.ok(new Date(paused.queuedTurn!.notBefore!) > new Date());
  assert.equal(daemon.agents.length, 1);
  assert.equal(store.get(second.taskId)!.agents.intake, undefined);

  store.update(paused, {
    queuedTurn: { ...paused.queuedTurn!, notBefore: new Date(0).toISOString() },
  });
  await engine.reconcile();
  await settle();
  assert.equal(daemon.agents[0].sent.length, 1);
  assert.equal(daemon.agents.length, 1);
});
