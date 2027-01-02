import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { HelperKind, Question, Role } from "../shared/contracts.ts";

export interface Usage {
  thread: string;
  provider: string;
  model: string;
  costUsd: number;
  // The last reported cost finds a cumulative report.
  lastCostUsd: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  // A turn with no usage leaves the old counts in place.
  lastTurn: string | null;
}

export interface Thread {
  agentId: string;
  workspaceId: string;
  slug: string;
  title: string;
  // Somebody chose the title. Without it, the title is the start of the request.
  named?: boolean;
  role: Role;
  request: string;
  item: string | null;
  // The agent looked in the tracker for an item of this work.
  itemChecked?: boolean;
  parentAgentId: string | null;
  startedAt: string;
  // The last message or answer of the user. A new thread has none.
  lastUserAt?: string;
  closing: Closing | null;
}

/** A close in progress. Each step is saved, so a restart continues it. */
export interface Closing {
  phase: "checking" | "finishing";
  result: string;
  commits: Record<string, string[]>;
  helperId: string | null;
  // More prompts than this mean that a new request came during the check.
  prompts: number;
  // The user stops here, and the item stays open for the rest.
  keepItemOpen?: boolean;
  tracked: boolean;
  told: boolean;
}

export interface Helper {
  agentId: string;
  thread: string;
  kind: HelperKind;
  title: string;
  prompt: string;
  cwd: string;
  profile: string;
  provider: string;
  // A worker is idle after its report. It keeps its context for a next message.
  state: "queued" | "running" | "done" | "idle";
  // The agent exists, so the next start sends the messages.
  begun?: boolean;
  messages?: string[];
  // Kept until the thread has it, because a delivery can fail.
  report: { text: string; failure: string | null } | null;
  queuedAt: number;
  startedAt?: number;
  // One idle reading can come before a resumed turn starts.
  idleSeen: number;
}

/** A push in progress. Each step is saved, so a restart continues it. */
export interface Landing {
  id: string;
  thread: string;
  repo: string;
  phase: "running" | "fixing";
  helperId: string | null;
  // The commit before a repair of the hook. A conflict has none.
  head: string | null;
  tries: number;
  // How often another push came first.
  moves: number;
  fixes: string[];
  // A landing from before these fields has none.
  liveCheck?: string;
  deadlineMinutes?: number;
  // Saved before the delivery, so a restart sends the same message again.
  outcome: string | null;
}

/** A round of questions that waits for the user. */
export interface Round {
  id: string;
  questions: Question[];
  // Saved before the delivery, so a restart sends the same message again.
  answer: string | null;
}

/** A commit that landed, until its CI ends. */
export interface Deploy {
  repo: string;
  sha: string;
  landedAt: string;
  // What the thread must know about the landing, before the result.
  intro: string;
}

/** An event that a thread waits for. */
export interface Wait {
  id: string;
  thread: string;
  reason: string;
  // The event happened when this shell command exits 0.
  command: string;
  everySeconds: number;
  deadline: string;
  // The wait follows a commit that landed. The command is then its live check, or empty.
  deploy?: Deploy;
  // Saved before the delivery, so a restart sends the same message again.
  outcome: string | null;
}

export interface State {
  threads: Record<string, Thread>;
  helpers: Record<string, Helper>;
  // The agents that wait for a usage limit, with the time to continue.
  paused: Record<string, string>;
  usage: Record<string, Usage>;
  // The open round of each thread.
  rounds: Record<string, Round>;
  landings: Record<string, Landing>;
  waits: Record<string, Wait>;
}

/** The records of the open threads. They survive a restart of the daemon. */
export class Store {
  readonly state: State;
  private readonly file: string;
  private readonly listeners = new Set<() => void>();

  constructor(file: string) {
    this.file = file;
    const empty: State = {
      threads: {},
      helpers: {},
      paused: {},
      usage: {},
      rounds: {},
      landings: {},
      waits: {},
    };
    try {
      this.state = { ...empty, ...(JSON.parse(readFileSync(file, "utf8")) as Partial<State>) };
    } catch (error) {
      // A damaged file must stop the plugin, or the next save loses all threads.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.state = empty;
    }
  }

  save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(this.state, null, 2));
    renameSync(temp, this.file);
    for (const listener of this.listeners) listener();
  }

  /** Calls the listener after each save. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  threads(): Thread[] {
    return Object.values(this.state.threads);
  }

  helpers(thread?: string): Helper[] {
    const all = Object.values(this.state.helpers);
    return thread ? all.filter((helper) => helper.thread === thread) : all;
  }

  usage(thread: string): Usage[] {
    return Object.values(this.state.usage).filter((usage) => usage.thread === thread);
  }

  forget(agentId: string): void {
    delete this.state.threads[agentId];
    delete this.state.paused[agentId];
    delete this.state.rounds[agentId];
    for (const helper of this.helpers(agentId)) {
      delete this.state.helpers[helper.agentId];
      delete this.state.paused[helper.agentId];
    }
    for (const [key, landing] of Object.entries(this.state.landings))
      if (landing.thread === agentId) delete this.state.landings[key];
    for (const [id, wait] of Object.entries(this.state.waits))
      if (wait.thread === agentId) delete this.state.waits[id];
    for (const [id, usage] of Object.entries(this.state.usage))
      if (usage.thread === agentId) delete this.state.usage[id];
    this.save();
  }
}

export interface UsageReport {
  provider: string;
  model: string | null;
  totalCostUsd?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
}

/**
 * Adds the usage of an ended turn. Tokens are for the last turn, and the cost
 * is the total of the session. A cost that falls means a new session.
 */
export function addUsage(state: State, thread: string, agentId: string, report: UsageReport): void {
  const entry = (state.usage[agentId] ??= {
    thread,
    provider: report.provider,
    model: report.model ?? "unknown",
    costUsd: 0,
    lastCostUsd: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    lastTurn: null,
  });
  entry.model = report.model ?? entry.model;
  const reported = report.totalCostUsd;
  // Claude Code reports a price for a local model, but the model is free.
  if (reported !== undefined && report.provider !== "local") {
    entry.costUsd += reported >= entry.lastCostUsd ? reported - entry.lastCostUsd : reported;
    entry.lastCostUsd = reported;
  }
  const input = report.inputTokens ?? 0;
  const cached = report.cachedInputTokens ?? 0;
  const output = report.outputTokens ?? 0;
  const turn = `${input}/${cached}/${output}`;
  if (input + cached + output > 0 && turn !== entry.lastTurn) {
    entry.inputTokens += input;
    entry.cachedInputTokens += cached;
    entry.outputTokens += output;
    entry.lastTurn = turn;
  }
}
