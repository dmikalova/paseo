import { randomUUID } from "node:crypto";
import { tail, type RunResult, type Runner } from "./exec.ts";
import type { CiState } from "./repos.ts";
import type { Deploy, Store, Wait } from "./state.ts";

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
  ci: (thread: string, deploy: Deploy) => Promise<CiState>;
  send: (thread: string, text: string, messageId: string) => Promise<void>;
}

interface Reading {
  ended: boolean;
  title: string;
  text: string;
}

const CHECK_LIMIT_MS = 60_000;
const OUTPUT_LINES = 40;
const MAX_WAITS = 5;
const DEPLOY_SECONDS = 30;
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

  /** Follows a commit that landed: first its CI, and then the live check, if there is one. */
  follow(
    thread: string,
    deploy: Deploy,
    { command, deadlineMinutes }: { command: string; deadlineMinutes: number },
  ): void {
    const { store } = this.o;
    const older = this.of(thread).find((wait) => wait.deploy?.repo === deploy.repo);
    // The new commit contains the older one, so one result is enough.
    if (older?.deploy) {
      deploy.intro = `${older.deploy.intro}\n\n${deploy.intro}`;
      delete store.state.waits[older.id];
    }
    const id = randomUUID().slice(0, 8);
    store.state.waits[id] = {
      id,
      thread,
      reason: `${command ? "CI and the live check" : "CI"} of ${deploy.repo}`,
      command,
      everySeconds: DEPLOY_SECONDS,
      deadline: new Date(Date.parse(deploy.landedAt) + deadlineMinutes * 60_000).toISOString(),
      deploy,
      outcome: null,
    };
    store.save();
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
        const { ended, title, text } = await (wait.deploy
          ? this.readDeploy(wait, wait.deploy)
          : this.readCheck(wait));
        this.nextAt.set(wait.id, now + wait.everySeconds * 1000);
        if (!live() || (!ended && Date.parse(wait.deadline) > now)) return;
        wait.outcome = `${title}\n\n${text}`;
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

  private async readCheck(wait: Wait): Promise<Reading> {
    const result = await this.check(wait.thread, wait.command);
    const title =
      result.code === 0
        ? "The wait ended, because the check passed"
        : `The wait ended at its deadline, and the check still fails with exit code ${result.code}`;
    return { ended: result.code === 0, title: `${title}: ${wait.reason}`, text: shown(result) };
  }

  private async readDeploy(wait: Wait, deploy: Deploy): Promise<Reading> {
    const say = (ended: boolean, title: string, text: string) => ({
      ended,
      title: `${deploy.intro}\n\n${title}`,
      text,
    });
    const ci = await this.o
      .ci(wait.thread, deploy)
      // GitHub can be down for a time. The deadline still ends the wait.
      .catch((error: unknown): CiState => ({ state: "running", text: String(error) }));
    if (ci.state === "failed")
      return say(true, "CI failed, so the change is not live. Repair it now.", ci.text);
    if (ci.state === "running")
      return say(false, "CI did not end before the deadline. Find out why.", ci.text);
    if (!wait.command)
      return say(
        true,
        "CI ended well. Now prove that the change works in the live system.",
        ci.text,
      );
    const result = await this.check(wait.thread, wait.command);
    const text = `${ci.text}\n\n${shown(result)}`;
    if (result.code === 0) return say(true, "CI ended well, and the live check passes.", text);
    if (broken(result))
      return say(
        true,
        `CI ended well, but the live check does not work, exit code ${result.code}.`,
        text,
      );
    return say(
      false,
      `CI ended well, but the live check still fails at the deadline, exit code ${result.code}.`,
      text,
    );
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
