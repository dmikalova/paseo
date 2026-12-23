import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { workflowSettings, type WorkflowSettings } from "../shared/contracts.ts";
import { Engine } from "./engine.ts";
import { Store, toView } from "./store.ts";

type PaseoApi = Parameters<Engine["attach"]>[0];

interface FakeAgent {
  id: string;
  provider: string;
  prompt: string;
  busy: boolean;
  sent: string[];
  archived: boolean;
}

// A daemon with no real agents. Each agent turn runs until the test ends it.
function fakeDaemon() {
  const agents: FakeAgent[] = [];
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
            { id: "qwen-local", provider: "local", model: "qwen3:14b" },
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
          refetch: async () => ({ entries: [{ item: { type: "assistant_message", text: "?" } }] }),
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

function setup(change: Partial<WorkflowSettings> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-engine-"));
  const file = join(dir, "tasks.json");
  const store = new Store(file);
  const settings: WorkflowSettings = {
    ...workflowSettings.schema.parse({ workspaceRoot: dir, roadmapDataSource: "none" }),
    ...change,
  };
  const engine = new Engine(store, async () => settings);
  const daemon = fakeDaemon();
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
    [1, 2, 3, 4].map((position) => ({ lane: "paid", position, stage: "intake" })),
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
  settings.profiles.intake = "qwen-local";
  await engine.start("local 1");
  const third = await engine.start("local 2");
  await settle();
  assert.deepEqual(
    daemon.agents.map((a) => a.provider),
    ["claude/claude-sonnet-5-5", "local/qwen3:14b"],
  );
  assert.equal(third.agentId, null);

  await end("agent-2");
  assert.equal(daemon.agents.length, 3);
  assert.equal(daemon.agents[2].provider, "local/qwen3:14b");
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
  assert.deepEqual(daemon.agents[0].sent, ["Use the paseo repo."]);
  assert.equal(store.get(third.taskId)!.agents.intake, undefined);
});

test("with no paid limit, 5 starts create 5 agents", async () => {
  const { engine, daemon } = setup({ lanes: { paid: 0, local: 1 } });
  for (const n of [1, 2, 3, 4, 5]) await engine.start(`request ${n}`);
  await settle();
  assert.equal(daemon.agents.length, 5);
});
