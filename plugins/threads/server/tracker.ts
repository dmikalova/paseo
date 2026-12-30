import { run as defaultRun, type Runner } from "./exec.ts";
import type { Usage } from "./state.ts";

/** An item in a list of another item. */
export interface Subtask {
  id: string;
  title: string;
  status: string;
}

const isClosed = (status: string) => status === "done" || status === "dropped";

/** Writes the outcome of a thread to its item, through the tasks command. */
export class Tracker {
  // An instance without a token has no tracker.
  readonly enabled: boolean;
  private readonly run: Runner;

  constructor(run: Runner = defaultRun, env: NodeJS.ProcessEnv = process.env) {
    this.run = run;
    this.enabled = Boolean(env.TASKS_TOKEN || env.TASKS_TOKEN_FILE);
  }

  /** Reads an open item. Throws if it does not exist or is closed. */
  async open(item: string): Promise<{ title: string }> {
    const { title, status } = await this.show(item);
    if (isClosed(status)) throw new Error(`${item} is already ${status}`);
    return { title };
  }

  async openSubtasks(item: string): Promise<Subtask[]> {
    return (await this.show(item)).subtasks.filter(({ status }) => !isClosed(status));
  }

  async cost(item: string, thread: string, usage: Usage[]): Promise<void> {
    const totals = new Map<string, Usage>();
    for (const entry of usage) {
      const key = `${entry.provider}/${entry.model}`;
      const total = totals.get(key);
      if (!total) {
        totals.set(key, { ...entry });
        continue;
      }
      total.costUsd += entry.costUsd;
      total.inputTokens += entry.inputTokens;
      total.cachedInputTokens += entry.cachedInputTokens;
      total.outputTokens += entry.outputTokens;
    }
    for (const total of totals.values())
      await this.tasks([
        "cost",
        item,
        ...["--thread", thread, "--provider", total.provider, "--model", total.model],
        ...["--input", `${total.inputTokens}`, "--output", `${total.outputTokens}`],
        ...["--cached", `${total.cachedInputTokens}`, "--usd", total.costUsd.toFixed(4)],
      ]);
  }

  /** Adds the result and the commits, and sets the item to the status. */
  async finish(
    item: string,
    result: string,
    commits: Record<string, string[]>,
    status: "done" | "ready",
  ): Promise<void> {
    // The tracker refuses this too, but only after the result note is there.
    if (status === "done" && (await this.openSubtasks(item)).length > 0)
      throw new Error(`${item} got a new subtask that is still open`);
    for (const [repo, shas] of Object.entries(commits))
      for (const sha of shas)
        await this.tasks(["ref", item, "--kind", "commit", "--repo", repo, "--ref", sha]);
    await this.tasks(["note", item, "--kind", "result", "-"], result);
    await this.tasks(["status", item, status]);
  }

  private async show(item: string): Promise<Subtask & { subtasks: Subtask[] }> {
    return JSON.parse(await this.tasks(["show", item, "--json"]));
  }

  private async tasks(args: string[], input?: string): Promise<string> {
    const result = await this.run("tasks", args, { cwd: "/", input, timeoutMs: 30_000 });
    if (result.code !== 0)
      throw new Error(`tasks ${args[0]} failed: ${result.output.trim().slice(-500)}`);
    return result.output;
  }
}
