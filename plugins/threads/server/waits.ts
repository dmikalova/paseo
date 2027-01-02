import { randomUUID } from "node:crypto";
import { tail, type RunResult, type Runner } from "./exec.ts";
import type { Store, Wait } from "./state.ts";

export interface WaitInput {
  reason: string;
  command: string;
  everySeconds: number;
  deadlineMinutes: number;
}

interface WaitsOptions {
  store: Store;
  run: Runner;
  folder: (thread: string) => string;
  send: (thread: string, text: string, messageId: string) => Promise<void>;
}

const CHECK_LIMIT_MS = 60_000;
const OUTPUT_LINES = 40;
const MAX_WAITS = 5;
// The shell cannot start the command. A grep of a missing file also exits with 2.
const broken = ({ code, output }: RunResult) =>
  code === 126 || code === 127 || (code === 2 && /syntax error|unexpected EOF/.test(output));

/** The waits of the threads. The plugin runs the checks, so a restart loses nothing. */
export class Waits {
  private readonly o: WaitsOptions;
  private readonly nextAt = new Map<string, number>();
  private readonly busy = new Set<string>();

  constructor(options: WaitsOptions) {
    this.o = options;
  }

  of(thread: string): Wait[] {
    return Object.values(this.o.store.state.waits).filter((wait) => wait.thread === thread);
  }

  /** Runs the check one time, and starts the wait if the event did not happen yet. */
  async start(thread: string, input: WaitInput, now = Date.now()): Promise<string> {
    if (this.of(thread).length >= MAX_WAITS)
      throw new Error(`This thread already has ${MAX_WAITS} waits:\n${this.describe(thread)}`);
    const first = await this.check(thread, input.command);
    const output = shown(first);
    if (first.code === 0)
      return `The check passes now, so there is no wait. Continue.\n\n${output}`;
    if (broken(first))
      throw new Error(`The check does not work, exit code ${first.code}:\n\n${output}`);
    const { store } = this.o;
    // The thread can end during the first check.
    if (!store.state.threads[thread]) throw new Error("This agent is not an open thread");
    const wait: Wait = {
      id: randomUUID().slice(0, 8),
      thread,
      reason: input.reason,
      command: input.command,
      everySeconds: input.everySeconds,
      deadline: new Date(now + input.deadlineMinutes * 60_000).toISOString(),
      outcome: null,
    };
    store.state.waits[wait.id] = wait;
    this.nextAt.set(wait.id, now + wait.everySeconds * 1000);
    store.save();
    return `Wait ${wait.id} runs until ${wait.deadline}. End your turn now. The result comes as a message, also after a restart. The first check ended with exit code ${first.code}:\n\n${output}`;
  }

  cancel(thread: string, id: string): void {
    const { store } = this.o;
    if (store.state.waits[id]?.thread !== thread)
      throw new Error(`This thread has no wait "${id}".\n${this.describe(thread)}`);
    delete store.state.waits[id];
    this.nextAt.delete(id);
    store.save();
  }

  /** Runs each check that is due, and sends each result that the thread does not have. */
  async tick(now = Date.now()): Promise<void> {
    const due = Object.values(this.o.store.state.waits).filter(
      ({ id, outcome }) =>
        !this.busy.has(id) && (outcome !== null || (this.nextAt.get(id) ?? 0) <= now),
    );
    await Promise.all(due.map((wait) => this.advance(wait, now)));
  }

  private async advance(wait: Wait, now: number): Promise<void> {
    const { store, send } = this.o;
    const live = () => store.state.waits[wait.id] === wait;
    this.busy.add(wait.id);
    try {
      if (wait.outcome === null) {
        const result = await this.check(wait.thread, wait.command);
        this.nextAt.set(wait.id, now + wait.everySeconds * 1000);
        const late = Date.parse(wait.deadline) <= now;
        if (!live() || (result.code !== 0 && !late)) return;
        const title =
          result.code === 0
            ? "The wait ended, because the check passed"
            : `The wait ended at its deadline, and the check still fails with exit code ${result.code}`;
        wait.outcome = `${title}: ${wait.reason}\n\n${shown(result)}`;
        store.save();
      }
      // A turn now would hit the usage limit again.
      if (store.state.paused[wait.thread]) return;
      await send(wait.thread, wait.outcome, `wait-${wait.id}`);
      if (!live()) return;
      delete store.state.waits[wait.id];
      this.nextAt.delete(wait.id);
      store.save();
    } catch (error) {
      console.error("[threads] wait continues:", error);
    } finally {
      this.busy.delete(wait.id);
    }
  }

  private check(thread: string, command: string): Promise<RunResult> {
    return this.o.run("bash", ["-c", command], {
      cwd: this.o.folder(thread),
      timeoutMs: CHECK_LIMIT_MS,
    });
  }

  private describe(thread: string): string {
    return this.of(thread)
      .map(({ id, reason }) => `- ${id}: ${reason}`)
      .join("\n");
  }
}

function shown({ output }: RunResult): string {
  const text = tail(output, OUTPUT_LINES).slice(-4000).trim();
  return text ? `\`\`\`\n${text}\n\`\`\`` : "The check wrote no output.";
}
