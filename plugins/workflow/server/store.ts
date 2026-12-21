import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { Phase, Stage, Tier, TaskView, UsageSummary, WaitKind } from "../shared/contracts.ts";
import { inboxMarkdown } from "./markdown.ts";
import type { ChildSpec } from "./result.ts";

export interface Wait {
  kind: WaitKind;
  message: string;
  detail: string | null;
  agentId: string | null;
}

export interface CheckResult {
  command: string;
  ok: boolean;
  tail: string;
  at: string;
}

// The work of one agent. A "local" agent runs Claude Code against the model
// server on the den GPU, so it costs nothing.
export interface AgentUsage {
  provider: string;
  model: string | null;
  costUsd: number;
  // The last reported cost finds a cumulative report.
  lastCostUsd: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  // The counts of the last turn. A turn with no usage leaves the old counts
  // in place, so the same counts again are not added twice.
  lastTurn: string | null;
}

export interface Task {
  id: string;
  createdAt: string;
  updatedAt: string;
  request: string;
  title: string;
  tier: Tier | null;
  repo: string | null;
  defaultBranch: string | null;
  branch: string | null;
  summary: string | null;
  acceptance: string[];
  skills: string[];
  // Child tasks run first. The parent sits in the blocked phase until they
  // end, then goes on as resumeAfter says.
  parentId: string | null;
  childIds: string[];
  // A queued child starts when this sibling ends.
  after: string | null;
  resumeAfter: "build" | "finish" | "new-repo" | null;
  newRepo: { name: string; description: string } | null;
  // The child tasks of a Project plan, kept until you approve the plan.
  planChildren: ChildSpec[];
  phase: Phase;
  wait: Wait | null;
  // The note from the last Inbox action, for the next stage prompt.
  pendingNote: string | null;
  workspaceId: string | null;
  worktree: string | null;
  agents: Partial<Record<Stage, string>>;
  profiles: Partial<Record<Stage, string>>;
  checkAttempts: number;
  reviewAttempts: number;
  lastCheck: CheckResult | null;
  prTitle: string | null;
  prBody: string | null;
  prUrl: string | null;
  researchSummary: string | null;
  notionPageId: string | null;
  notionUrl: string | null;
  usage: Record<string, AgentUsage>;
  log: { at: string; text: string }[];
}

const LOG_LIMIT = 50;

export function stateFile(): string {
  const home = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  return join(home, "workflow", "tasks.json");
}

export class Store {
  private tasks = new Map<string, Task>();
  private readonly file: string;

  constructor(file = stateFile()) {
    this.file = file;
    try {
      const rows = JSON.parse(readFileSync(file, "utf8")) as (Task & { cost?: OldCost })[];
      // Rows from older versions lack the newer fields.
      for (const row of rows) {
        this.tasks.set(row.id, {
          ...row,
          skills: row.skills ?? [],
          parentId: row.parentId ?? null,
          childIds: row.childIds ?? [],
          after: row.after ?? null,
          resumeAfter: row.resumeAfter ?? null,
          newRepo: row.newRepo ?? null,
          planChildren: row.planChildren ?? [],
          usage: row.usage ?? usageFromCost(row),
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  all(): Task[] {
    return [...this.tasks.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  byAgent(agentId: string): { task: Task; stage: Stage } | undefined {
    for (const task of this.tasks.values()) {
      for (const [stage, id] of Object.entries(task.agents)) {
        if (id === agentId) return { task, stage: stage as Stage };
      }
    }
    return undefined;
  }

  create(fields: Pick<Task, "id" | "request" | "title">): Task {
    const now = new Date().toISOString();
    const task: Task = {
      ...fields,
      createdAt: now,
      updatedAt: now,
      tier: null,
      repo: null,
      defaultBranch: null,
      branch: null,
      summary: null,
      acceptance: [],
      skills: [],
      parentId: null,
      childIds: [],
      after: null,
      resumeAfter: null,
      newRepo: null,
      planChildren: [],
      phase: "intake",
      wait: null,
      pendingNote: null,
      workspaceId: null,
      worktree: null,
      agents: {},
      profiles: {},
      checkAttempts: 0,
      reviewAttempts: 0,
      lastCheck: null,
      prTitle: null,
      prBody: null,
      prUrl: null,
      researchSummary: null,
      notionPageId: null,
      notionUrl: null,
      usage: {},
      log: [],
    };
    this.tasks.set(task.id, task);
    this.save();
    return task;
  }

  update(task: Task, change: Partial<Task>, logText?: string): Task {
    Object.assign(task, change, { updatedAt: new Date().toISOString() });
    if (logText) {
      task.log.push({ at: task.updatedAt, text: logText });
      if (task.log.length > LOG_LIMIT) task.log.splice(0, task.log.length - LOG_LIMIT);
    }
    this.save();
    return task;
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.all(), null, 2) + "\n");
    renameSync(tmp, this.file);
  }
}

function emptyUsage(provider: string, model: string | null): AgentUsage {
  return {
    provider,
    model,
    costUsd: 0,
    lastCostUsd: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    lastTurn: null,
  };
}

type OldCost = Record<string, { total: number; last: number }>;

// Older rows kept only the cost of each agent, and all of it was Claude cost.
function usageFromCost(row: { cost?: OldCost }) {
  const usage: Record<string, AgentUsage> = {};
  for (const [agentId, cost] of Object.entries(row.cost ?? {})) {
    usage[agentId] = { ...emptyUsage("claude", null), costUsd: cost.total, lastCostUsd: cost.last };
  }
  return usage;
}

export interface UsageReport {
  provider: string;
  model: string | null;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
}

// Claude reports total_cost_usd for the session so far, and token counts for
// the last turn only. A cost that does not grow means a new session, so it
// counts in full. A local agent costs nothing, whatever Claude Code reports.
export function addUsage(task: Task, agentId: string, report: UsageReport): void {
  const entry = task.usage[agentId] ?? emptyUsage(report.provider, report.model);
  entry.provider = report.provider;
  entry.model = report.model ?? entry.model;
  const reported = report.totalCostUsd;
  if (typeof reported === "number" && report.provider !== "local") {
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
  task.usage[agentId] = entry;
}

// A local turn is priced as if it ran on Claude Sonnet 5.5, the next profile
// up the escalation list. USD per million tokens, from
// https://platform.claude.com/docs/en/about-claude/pricing
const LOCAL_PRICE = { input: 2, cachedInput: 0.2, output: 10 };

export function usageSummary(tasks: Task[]): UsageSummary {
  const sum: UsageSummary = { paidUsd: 0, paidTokens: 0, localTokens: 0, localSavedUsd: 0 };
  for (const entry of tasks.flatMap((task) => Object.values(task.usage))) {
    const tokens = entry.inputTokens + entry.cachedInputTokens + entry.outputTokens;
    if (entry.provider === "local") {
      sum.localTokens += tokens;
      sum.localSavedUsd +=
        (entry.inputTokens * LOCAL_PRICE.input +
          entry.cachedInputTokens * LOCAL_PRICE.cachedInput +
          entry.outputTokens * LOCAL_PRICE.output) /
        1_000_000;
    } else {
      sum.paidUsd += entry.costUsd;
      sum.paidTokens += tokens;
    }
  }
  return sum;
}

export function totalCost(task: Task): number {
  return usageSummary([task]).paidUsd;
}

export function activeStage(task: Task): Stage | null {
  switch (task.phase) {
    case "intake":
      return "intake";
    case "plan":
      return "plan";
    case "build":
    case "check":
      return "build";
    case "review":
      return "review";
    case "conflicts":
      return "conflicts";
    case "research":
      return "research";
    default:
      return null;
  }
}

export function toView(task: Task): TaskView {
  const stage = activeStage(task);
  return {
    id: task.id,
    title: task.title,
    request: task.request,
    tier: task.tier,
    repo: task.repo,
    branch: task.branch,
    phase: task.phase,
    skills: task.skills,
    parentId: task.parentId,
    childIds: task.childIds,
    wait: task.wait?.detail ? { ...task.wait, detail: inboxMarkdown(task.wait.detail) } : task.wait,
    activeAgentId: stage ? (task.agents[stage] ?? null) : null,
    activeProfile: stage ? (task.profiles[stage] ?? null) : null,
    workspaceId: task.workspaceId,
    usage: usageSummary([task]),
    checkAttempts: task.checkAttempts,
    reviewAttempts: task.reviewAttempts,
    lastCheck: task.lastCheck,
    prUrl: task.prUrl,
    notionUrl: task.notionUrl,
    updatedAt: task.updatedAt,
    log: task.log.slice(-10),
  };
}
