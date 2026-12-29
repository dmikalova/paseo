import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { Engine } from "./server/engine.ts";
import { threadPrompt, type MergePolicy } from "./server/prompts.ts";
import { Repos } from "./server/repos.ts";
import { Store } from "./server/state.ts";
import { threadTools } from "./server/tools.ts";
import { Tracker } from "./server/tracker.ts";
import {
  closeThread,
  listThreads,
  roles,
  startThread,
  threadSettings,
  type Role,
} from "./shared/contracts.ts";

const TICK_MS = 60_000;

// An unknown value gets the policy that lets a person decide.
const merge: MergePolicy =
  process.env.PASEO_THREADS_MERGE === "push" ? "push" : "pull_request";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(threadSettings);
  const home = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  const repos = new Repos({
    clones: process.env.PASEO_THREADS_CLONES ?? "/workspace",
    threads: join(home, "worktrees", "threads"),
  });
  const engine = new Engine({
    paseo: server.paseo,
    notify: (input) => server.notifications.send(input),
    store: new Store(join(server.dataDir, "threads.json")),
    repos,
    tracker: new Tracker(),
    merge,
    settings: async () => {
      const state = await settings.read();
      if (state.status !== "ready") throw new Error("The thread settings are not valid");
      return state.values;
    },
  });
  const report = (what: string) => (error: unknown) =>
    console.error(`[threads] ${what} failed:`, error);

  server.handle(listThreads, () => ({ threads: engine.list() }));
  server.handle(startThread, async (input) => {
    const { agentId, workspaceId } = await engine.open(input);
    return { agentId, workspaceId };
  });
  server.handle(closeThread, async ({ agentId }) => {
    const thread = engine.thread(agentId);
    if (thread.role !== "research") {
      await engine.tell(agentId, "The user wants to close this thread. Call `close_thread` now.");
      return { message: "The thread starts its close check" };
    }
    // A research provider can have no tools, so its last answer is the result.
    return { message: await engine.closeWithLastAnswer(agentId) };
  });

  server.addHook("agent.open.before", async ({ request }) => {
    const role = roles.find((known) => known === request.labels["thread-role"]) as Role | undefined;
    const slug = request.labels["thread-slug"];
    if (!role || !slug || request.background || request.purpose === "history") return;
    return {
      ...request,
      tools: [...request.tools, ...threadTools(engine, repos, role)],
      appendSystemPrompt: [
        ...(request.appendSystemPrompt ?? []),
        threadPrompt({ role, folder: repos.folder(slug), clones: repos.clones, merge }),
      ],
    };
  });

  // Hooks time out after 30 seconds, so the work runs after they return.
  server.addHook("agent.turn.after", async ({ agent, outcome }) => {
    engine.turnEnded(agent.id, outcome).catch(report("turn end"));
  });
  server.addHook("workspace.archive.before", async ({ workspace }) => {
    const unsaved = await engine.archiveWarnings(workspace.id);
    return { warnings: unsaved.map((message) => ({ code: "threads.unsaved", message })) };
  });
  server.addHook("workspace.archive.after", async ({ workspace }) => {
    engine.archived(workspace.id).catch(report("cleanup"));
  });

  const timer = setInterval(() => engine.tick().catch(report("tick")), TICK_MS);
  return () => clearInterval(timer);
}
