import type { PluginServerContext } from "@getpaseo/plugin/server";
import { actOnTask, listTasks, skipTask, startTask, workflowSettings } from "./shared/contracts.ts";
import { Engine } from "./server/engine.ts";
import { pin, skip } from "./server/queue.ts";
import { Store, toView, usageSummary } from "./server/store.ts";

const POLL_MS = 10 * 60_000;
// A lane slot whose turn_ended hook got lost frees within about a minute.
const RECONCILE_MS = 60_000;

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(workflowSettings);
  const store = new Store();
  const engine = new Engine(store, async () => {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error("The workflow settings are not valid");
    return state.values;
  });

  server.handle(listTasks, ({ includeFinished }, { paseo }) => {
    engine.attach(paseo);
    const queue = pin(store);
    const all = store.all();
    const tasks = all.filter(
      (task) => includeFinished || (task.phase !== "done" && task.phase !== "closed"),
    );
    return { tasks: tasks.map((task) => toView(task, all)), queue, totals: usageSummary(all) };
  });

  server.handle(skipTask, ({ taskId }) => ({ ok: skip(store, taskId) }));

  server.handle(startTask, ({ request, notionUrl }, { paseo }) => {
    engine.attach(paseo);
    return engine.start(request, notionUrl);
  });

  server.handle(actOnTask, ({ taskId, action, note }, { paseo }) => {
    engine.attach(paseo);
    return engine.act(taskId, action, note);
  });

  // Hooks time out after 30 seconds, so the work runs after they return.
  server.on("agent.turn_ended", (event, { paseo }) => {
    engine.attach(paseo);
    engine.onTurnEnded(event.agent.id, event.outcome);
  });

  server.on("agent.permission_requested", (event, { paseo }) => {
    engine.attach(paseo);
    const request = event.request as { kind?: string; title?: string; name?: string };
    engine.onPermission(event.agent.id, request.title ?? request.name ?? request.kind ?? "tool");
  });

  server.on("agent.permission_resolved", (event, { paseo }) => {
    engine.attach(paseo);
    engine.onPermissionResolved(event.agent.id);
  });

  const timer = setInterval(() => {
    engine.poll().catch((error) => console.error("[workflow] poll failed:", error));
  }, POLL_MS);
  const lanes = setInterval(() => {
    engine.reconcile().catch((error) => console.error("[workflow] reconcile failed:", error));
  }, RECONCILE_MS);

  return () => {
    clearInterval(timer);
    clearInterval(lanes);
  };
}
