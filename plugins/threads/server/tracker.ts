import { run as defaultRun, type Runner } from "./exec.ts";
import type { Usage } from "./state.ts";

/** Writes the outcome of a thread to its item, through the tasks command. */
export class Tracker {
  private readonly run: Runner;

  constructor(run: Runner = defaultRun) {
    this.run = run;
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

  async finish(item: string, result: string, commits: Record<string, string[]>): Promise<void> {
    for (const [repo, shas] of Object.entries(commits))
      for (const sha of shas)
        await this.tasks(["ref", item, "--kind", "commit", "--repo", repo, "--ref", sha]);
    await this.tasks(["note", item, "--kind", "result", "-"], result);
    await this.tasks(["status", item, "done"]);
  }

  private async tasks(args: string[], input?: string): Promise<void> {
    const result = await this.run("tasks", args, { cwd: "/", input, timeoutMs: 30_000 });
    if (result.code !== 0)
      throw new Error(`tasks ${args[0]} failed: ${result.output.trim().slice(-500)}`);
  }
}
