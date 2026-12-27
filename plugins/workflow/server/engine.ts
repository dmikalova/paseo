import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  cardActions,
  escalation,
  focusSkills,
  type FocusSkill,
  type Action,
  type Stage,
  type WaitKind,
  type Lane,
  type WorkflowSettings,
} from "../shared/contracts.ts";
import { checkCommand, run, tail } from "./exec.ts";
import * as git from "./git.ts";
import { pageIdFromUrl, Roadmap, type RowValues } from "./notion.ts";
import * as prompts from "./prompts.ts";
import {
  buildResult,
  type ChildSpec,
  intakeResult,
  lastBlock,
  latestAssistantText,
  reply,
  parseBlock,
  planResult,
  researchResult,
  reviewResult,
  type Parsed,
} from "./result.ts";
import { laneOf, pick } from "./lanes.ts";
import { limitResume } from "./limits.ts";
import { afterFailedCheck, afterGreenCheck } from "./slices.ts";
import {
  activeStage,
  addUsage,
  Store,
  totalCost,
  type QueuedTurn,
  type RunningTurn,
  type Task,
  type Wait,
} from "./store.ts";

// The prefix of the profiles that spend the monthly API credit.
const CREDIT = "credit-";

type Outcome =
  | { kind: "completed" }
  | { kind: "failed"; error: { message: string } }
  | { kind: "canceled" };

type PaseoApi = PluginHandlerContext["paseo"];

const CHECK_TIMEOUT_MS = 30 * 60_000;
const OUTPUT_LINES = 100;
// A stage agent gets two chances to send a valid block before the task waits.
const BLOCK_RETRIES = 2;
const SETTLE_MS = 30_000;

interface Profile {
  provider: string;
  model: string;
  thinkingOptionId?: string;
}

export class Engine {
  private paseo: PaseoApi | null = null;
  private chains = new Map<string, Promise<void>>();
  private blockErrors = new Map<string, number>();
  private recovered = false;
  private lastQueued = 0;

  private readonly store: Store;
  private readonly settings: () => Promise<WorkflowSettings>;

  constructor(store: Store, settings: () => Promise<WorkflowSettings>) {
    this.store = store;
    this.settings = settings;
  }

  // The plugin gets the daemon API only inside a hook or an RPC handler. The
  // first one is kept for the work that runs after the hook returns.
  attach(paseo: PaseoApi): void {
    if (this.paseo) return;
    this.paseo = paseo;
    if (!this.recovered) {
      this.recovered = true;
      void this.recover();
    }
  }

  private api(): PaseoApi {
    if (!this.paseo) throw new Error("The workflow has no daemon connection yet");
    return this.paseo;
  }

  // Work on one task runs in order, so two turn events never race.
  private exclusive(taskId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.chains.get(taskId) ?? Promise.resolve();
    const next = previous.then(work).catch((error) => this.fail(taskId, error));
    this.chains.set(taskId, next);
    return next;
  }

  private fail(taskId: string, error: unknown): void {
    const task = this.store.get(taskId);
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[workflow] task ${taskId}:`, message);
    if (task)
      this.wait(task, { kind: "error", message: tail(message, 3), detail: message, agentId: null });
  }

  // ---- Inputs -------------------------------------------------------------

  async start(
    request: string,
    notionUrl?: string,
  ): Promise<{ taskId: string; agentId: string | null }> {
    const settings = await this.settings();
    const roadmap = new Roadmap(settings.roadmapDataSource);
    let roadmapText: string | null = null;
    let notionPageId: string | null = null;
    let title = request.split("\n")[0].slice(0, 70);
    if (notionUrl) {
      notionPageId = pageIdFromUrl(notionUrl);
      if (notionPageId && roadmap.enabled()) {
        const row = await roadmap.read(notionPageId);
        roadmapText = `${row.title}\n${row.text}`.trim();
        title = row.title || title;
      }
    }
    const task = this.store.create({ id: randomUUID(), request, title });
    this.store.update(task, { notionPageId, notionUrl: notionUrl ?? null }, "Intake started");

    const repos = listRepos(settings.workspaceRoot);
    await this.createAgent(task, "intake", {
      cwd: settings.workspaceRoot,
      prompt: prompts.intakePrompt(request, repos, roadmapText),
      background: true,
    });
    // The intake starts now if the paid lane has room.
    await this.dispatch();
    await this.chains.get(task.id);
    return { taskId: task.id, agentId: task.agents.intake ?? null };
  }

  onTurnEnded(agentId: string, outcome: Outcome): void {
    const hit = this.store.byAgent(agentId);
    if (!hit) return this.release(agentId);
    const { task, stage } = hit;
    void this.exclusive(task.id, async () => {
      // The pause goes in before the slot frees, so no other turn starts into the limit.
      const until = await this.limitHit(task, stage, agentId, outcome);
      if (until) return this.pause(task, stage, agentId, until);
      // The slot frees first, so the task's next turn queues behind the ones that wait.
      this.release(agentId);
      await this.handleTurn(task, stage, agentId, outcome);
    });
  }

  private async limitHit(
    task: Task,
    stage: Stage,
    agentId: string,
    outcome: Outcome,
  ): Promise<Date | null> {
    if (outcome.kind === "canceled") return null;
    if (task.phase === "done" || task.phase === "closed" || task.phase === "check") return null;
    if (activeStage(task) !== stage || task.agents[stage] !== agentId) return null;
    if ((await this.providerFor(task.profiles[stage] ?? "")) === "local") return null;
    const now = new Date();
    if (outcome.kind === "failed") {
      const until = limitResume(outcome.error.message, now);
      if (until) return until;
    }
    const text = await this.lastText(agentId);
    return lastBlock(text) === undefined ? limitResume(text, now) : null;
  }

  private async pause(task: Task, stage: Stage, agentId: string, until: Date): Promise<void> {
    await this.recordUsage(task, agentId);
    const profile = task.profiles[stage]!;
    const provider = await this.providerFor(profile);
    this.store.update(
      task,
      {
        wait: null,
        runningTurn: null,
        queuedTurn: {
          lane: laneOf(provider),
          stage,
          kind: "send",
          agentId,
          prompt: prompts.limitPrompt(),
          profile,
          provider,
          notBefore: until.toISOString(),
          cwd: null,
          workspaceId: null,
          background: false,
          queuedAt: new Date().toISOString(),
        },
      },
      `Usage limit: paused until ${until.toISOString()}`,
    );
    this.kick();
  }

  onPermission(agentId: string, summary: string): void {
    const hit = this.store.byAgent(agentId);
    if (!hit || hit.task.wait) return;
    this.wait(hit.task, {
      kind: "question",
      message: `Permission request: ${summary}`,
      detail: null,
      agentId,
    });
  }

  onPermissionResolved(agentId: string): void {
    const hit = this.store.byAgent(agentId);
    if (
      hit?.task.wait?.kind === "question" &&
      hit.task.wait.message.startsWith("Permission request")
    ) {
      this.store.update(hit.task, { wait: null });
    }
  }

  act(taskId: string, action: Action, note?: string): Promise<{ ok: boolean; message: string }> {
    const task = this.store.get(taskId);
    if (!task) return Promise.resolve({ ok: false, message: "No such task" });
    const wait = task.wait;
    if (!wait && action === "deny") return this.stop(task);
    if (!wait) return Promise.resolve({ ok: false, message: "The task does not wait for you" });
    if (!cardActions[wait.kind].some((a) => a.action === action)) {
      return Promise.resolve({ ok: false, message: `${action} does not apply here` });
    }
    const text = note?.trim() || null;
    let result = { ok: true, message: "Done" };
    return this.exclusive(taskId, async () => {
      this.store.update(
        task,
        { wait: null, pendingNote: text },
        `You chose ${action}${text ? `: ${text}` : ""}`,
      );
      if (action === "deny") return this.close(task, wait.kind);
      result = { ok: true, message: await this.apply(task, wait, action, text) };
    }).then(() => result);
  }

  // Checks the open PRs, for merges and closes outside the Inbox.
  async poll(): Promise<void> {
    if (!this.paseo) return;
    for (const task of this.store.all()) {
      if (task.phase !== "merge" || !task.prUrl || !task.repo) continue;
      await this.exclusive(task.id, async () => {
        const state = await git.prState(this.repoPath(task, await this.settings()), task.prUrl!);
        if (state === "MERGED") await this.finish(task, "Merged on GitHub");
        if (state === "CLOSED") {
          await this.notion(task, { Flagged: true, Summary: "The PR closed without a merge." });
          await this.end(task, "closed", "The PR closed on GitHub");
        }
      });
    }
  }

  // After a restart, the hooks for turns that ended while the plugin was down
  // are lost. Each task that waits for an idle agent continues here.
  private async recover(): Promise<void> {
    // A start that the restart cut off runs again from its queued turn.
    for (const task of this.store.all()) {
      if (task.runningTurn && !task.runningTurn.startedAt)
        this.store.update(task, { runningTurn: null });
    }
    // The resumes below queue first, so they go ahead of the waiting turns.
    await this.freeIdleSlots();
    for (const task of this.store.all()) {
      if (task.phase === "done" || task.phase === "closed" || task.wait) continue;
      // A queued turn starts when its lane has room.
      if (task.queuedTurn) continue;
      if (task.phase === "blocked") {
        this.recoverBlocked(task);
        continue;
      }
      if (task.phase === "check") {
        void this.exclusive(task.id, () => this.runCheck(task));
        continue;
      }
      if (task.phase === "ship") {
        void this.exclusive(task.id, () => this.ship(task));
        continue;
      }
      const stage = activeStage(task);
      const agentId = stage ? task.agents[stage] : undefined;
      if (!stage || !agentId) continue;
      try {
        const handle = this.api().agents.ref(agentId);
        await handle.refresh();
        if (handle.activeTurn || handle.pendingPermissions?.length) {
          // A row from before the lanes has no slot for its running turn.
          if (!task.runningTurn) {
            const lane = laneOf(await this.providerFor(task.profiles[stage] ?? ""));
            const startedAt = new Date().toISOString();
            this.store.update(task, { runningTurn: { lane, agentId, startedAt } });
          }
          continue;
        }
        // A restart kills a turn in progress. A task with no wait asked no
        // question, so a missing block means that the turn was cut off.
        if (lastBlock(await this.lastText(agentId)) === undefined) {
          await this.send(task, agentId, prompts.resumePrompt());
          this.store.update(task, {}, "Resumed after a restart");
        } else {
          this.onTurnEnded(agentId, { kind: "completed" });
        }
      } catch (error) {
        this.fail(task.id, error);
      }
    }
    this.kick();
  }

  // A lost turn_ended hook would hold a slot for ever.
  async reconcile(): Promise<void> {
    await this.freeIdleSlots();
    this.kick();
  }

  // Frees the slot of each agent that has no active turn. Says if one freed.
  private async freeIdleSlots(): Promise<boolean> {
    if (!this.paseo) return false;
    let freed = false;
    for (const task of this.store.all()) {
      const slot = task.runningTurn;
      if (!slot?.agentId || !slot.startedAt) continue;
      // The daemon may not show a turn as active the moment it starts.
      if (Date.now() - Date.parse(slot.startedAt) < SETTLE_MS) continue;
      try {
        const handle = this.api().agents.ref(slot.agentId);
        await handle.refresh();
        if (handle.activeTurn || handle.pendingPermissions?.length) continue;
        if (task.runningTurn !== slot) continue;
        this.store.update(task, { runningTurn: null });
        freed = true;
      } catch (error) {
        console.error("[workflow] reconcile failed:", error);
      }
    }
    return freed;
  }

  // ---- Turn handling ------------------------------------------------------

  private async handleTurn(
    task: Task,
    stage: Stage,
    agentId: string,
    outcome: Outcome,
  ): Promise<void> {
    await this.recordUsage(task, agentId);
    if (task.phase === "done" || task.phase === "closed") return;
    if (activeStage(task) !== stage || task.agents[stage] !== agentId) return;
    if (task.phase === "check") return;
    if (outcome.kind === "canceled") {
      this.wait(task, {
        kind: "question",
        message: "You stopped the agent.",
        detail: null,
        agentId,
      });
      return;
    }
    if (outcome.kind === "failed") {
      this.wait(task, { kind: "error", message: outcome.error.message, detail: null, agentId });
      return;
    }
    if (task.wait?.kind === "question") this.store.update(task, { wait: null });

    const text = await this.lastText(agentId);
    switch (stage) {
      case "intake":
        return this.afterIntake(task, agentId, text);
      case "plan":
        return this.afterPlan(task, agentId, text);
      case "build":
      case "conflicts":
        return this.afterBuild(task, agentId, text);
      case "review":
        return this.afterReview(task, agentId, text);
      case "research":
        return this.afterResearch(task, agentId, text);
    }
  }

  private async afterIntake(task: Task, agentId: string, text: string): Promise<void> {
    const parsed = await this.expect(task, agentId, text, intakeResult);
    if (!parsed) return;
    const settings = await this.settings();
    if (!parsed.new_repo && !existsSync(join(settings.workspaceRoot, parsed.repo))) {
      await this.send(
        task,
        agentId,
        `There is no repo "${parsed.repo}" in ${settings.workspaceRoot}. Pick one from the list and send the block again.`,
      );
      return;
    }
    this.store.update(
      task,
      {
        repo: parsed.repo,
        tier: parsed.tier,
        title: parsed.title,
        branch: parsed.branch,
        summary: reply(text),
        acceptance: [],
        skills: parsed.skills.filter((s): s is FocusSkill => s in focusSkills),
        newRepo: parsed.new_repo
          ? { name: parsed.repo, description: parsed.repo_description ?? parsed.title }
          : null,
      },
      `Intake: ${parsed.tier} in ${parsed.new_repo ? "the new repo " : ""}${parsed.repo}`,
    );
    await this.syncRoadmapRow(task);
    // Fix tasks need no approval at intake. They first reach you at the PR.
    if (parsed.tier === "fix") return this.startWork(task, null);
    this.wait(task, {
      kind: "tier",
      message: `${capitalize(parsed.tier)} in ${parsed.new_repo ? "new repo " : ""}${parsed.repo}: ${parsed.title}`,
      detail: reply(text) || null,
      reply: true,
      agentId,
    });
  }

  private async afterPlan(task: Task, agentId: string, text: string): Promise<void> {
    const parsed = await this.expect(task, agentId, text, planResult);
    if (!parsed) return;
    this.store.update(task, {}, "Plan done");
    if (task.tier === "project") {
      this.store.update(task, { planChildren: parsed.children });
      this.wait(task, {
        kind: "plan",
        message: `Plan ready: ${task.title}`,
        detail: reply(text) || null,
        reply: true,
        agentId,
      });
      return;
    }
    this.store.update(task, { slices: parsed.slices, slice: 0 });
    await this.startBuild(task, null);
  }

  private async afterBuild(task: Task, agentId: string, text: string): Promise<void> {
    const parsed = await this.expect(task, agentId, text, buildResult);
    if (!parsed) return;
    if (parsed.status === "needs_children" && parsed.children.length) {
      this.store.update(
        task,
        {},
        `Build needs work in ${parsed.children.map((c) => c.repo).join(", ")}`,
      );
      return this.startChildren(task, parsed.children, "build");
    }
    if (parsed.status !== "done") {
      this.wait(task, {
        kind: "question",
        message: "The build is blocked.",
        detail: reply(text) || null,
        reply: true,
        agentId,
      });
      return;
    }
    this.store.update(
      task,
      {
        phase: "check",
        prTitle: parsed.pr_title ?? task.prTitle,
        prBody: parsed.pr_body ?? task.prBody,
      },
      `Build done: ${firstLine(reply(text)) || "no reply"}`,
    );
    await this.runCheck(task);
  }

  private async afterReview(task: Task, agentId: string, text: string): Promise<void> {
    const parsed = await this.expect(task, agentId, text, reviewResult);
    if (!parsed) return;
    const settings = await this.settings();
    if (parsed.verdict === "approve") {
      this.store.update(task, {}, "Review approved");
      return this.ship(task);
    }
    const attempt = task.reviewAttempts + 1;
    this.store.update(task, { reviewAttempts: attempt }, `Review asks for changes (${attempt})`);
    if (attempt >= settings.maxAttempts) {
      this.wait(task, {
        kind: "review",
        message: `The review rejected the work ${attempt} times.`,
        detail: reply(text) || parsed.findings.map((f) => `- ${f}`).join("\n"),
        reply: Boolean(reply(text)),
        agentId,
      });
      return;
    }
    await this.sendToBuild(
      task,
      prompts.reviewFindingsPrompt(parsed.findings, attempt, settings.maxAttempts),
    );
  }

  private async afterResearch(task: Task, agentId: string, text: string): Promise<void> {
    const parsed = await this.expect(task, agentId, text, researchResult);
    if (!parsed) return;
    this.store.update(task, { researchSummary: reply(text) }, "Research done");
    this.wait(task, {
      kind: "research",
      message: `Findings: ${task.title}`,
      detail: reply(text) || null,
      reply: true,
      agentId,
    });
  }

  // Parses the stage block. A missing block is a question for the user. An
  // invalid block goes back to the agent, then to the user.
  private async expect<T>(
    task: Task,
    agentId: string,
    text: string,
    schema: Parameters<typeof parseBlock<T>>[1],
  ): Promise<T | null> {
    const parsed: Parsed<T> = parseBlock(text, schema);
    if (parsed.kind === "ok") {
      this.blockErrors.delete(agentId);
      return parsed.value;
    }
    if (parsed.kind === "missing") {
      this.wait(task, {
        kind: "question",
        message: firstLine(text) || "The agent waits for you.",
        detail: reply(text) || null,
        reply: true,
        agentId,
      });
      return null;
    }
    const errors = (this.blockErrors.get(agentId) ?? 0) + 1;
    this.blockErrors.set(agentId, errors);
    if (errors > BLOCK_RETRIES) {
      this.wait(task, {
        kind: "error",
        message: "The agent sent an invalid workflow block.",
        detail: parsed.error,
        agentId,
      });
      return null;
    }
    await this.send(
      task,
      agentId,
      `The workflow block is not valid: ${parsed.error}. Send the block again with all the fields.`,
    );
    return null;
  }

  // ---- Stages -------------------------------------------------------------

  private async startWork(task: Task, note: string | null): Promise<void> {
    const settings = await this.settings();
    if (task.newRepo && !existsSync(this.repoPath(task, settings))) {
      if (note) this.store.update(task, { pendingNote: note });
      return this.startChildren(
        task,
        [
          {
            repo: settings.reposRepo,
            tier: "fix",
            title: `Add the ${task.newRepo.name} repo`,
            branch: `feat/repo-${task.newRepo.name}`.toLowerCase(),
            summary: prompts.newRepoRequest(
              task.newRepo.name,
              task.newRepo.description,
              settings.githubOwner,
            ),
            acceptance: [
              `The ${task.newRepo.name} repo is in the GitHub config of the repo, with the same settings as the other repos`,
            ],
            skills: [],
          },
        ],
        "new-repo",
      );
    }
    const repo = this.repoPath(task, settings);
    if (task.tier === "research") {
      this.store.update(task, { phase: "research" }, "Research started");
      await this.notion(task, { Status: "Active" });
      await this.createAgent(task, "research", {
        cwd: repo,
        prompt: prompts.researchPrompt(task, note),
        background: true,
      });
      return;
    }

    await git.fetchOrigin(repo);
    const base = await git.defaultBranch(repo);
    const branch = await uniqueBranch(repo, task.branch ?? `task/${task.id.slice(0, 8)}`, task.id);
    const workspace = await this.api().workspaces.create({
      source: {
        kind: "worktree",
        cwd: repo,
        action: "branch-off",
        refName: `origin/${base}`,
        branchName: branch,
      },
      title: task.title,
    });
    const worktree = workspace.directory ?? (await workspace.refresh())?.workspaceDirectory;
    if (!worktree) throw new Error("The new workspace has no directory");
    this.store.update(
      task,
      { defaultBranch: base, branch, workspaceId: workspace.id, worktree },
      `Worktree on ${branch}`,
    );
    await git.writeTaskFile(worktree, prompts.taskFile(task));
    await this.notion(task, { Status: "Active", Branch: branch });

    if (task.tier === "feature" || task.tier === "project") {
      this.store.update(task, { phase: "plan" });
      await this.createAgent(task, "plan", {
        workspaceId: workspace.id,
        prompt: prompts.planPrompt(task, note),
      });
      return;
    }
    await this.startBuild(task, note);
  }

  private async startBuild(task: Task, note: string | null, profile?: string): Promise<void> {
    const slice = task.slices.length > 1 ? `: ${task.slices[task.slice]}` : "";
    this.store.update(
      task,
      { phase: "build", checkAttempts: 0, reviewAttempts: 0 },
      `Build started${slice}`,
    );
    await this.createAgent(task, "build", {
      workspaceId: task.workspaceId!,
      prompt: prompts.buildPrompt(task, note),
      profile,
    });
  }

  private async sendToBuild(task: Task, text: string): Promise<void> {
    this.store.update(task, { phase: "build" });
    await this.send(task, task.agents.build!, text);
  }

  private async runCheck(task: Task): Promise<void> {
    const settings = await this.settings();
    const dir = task.worktree!;
    this.store.update(task, { phase: "check" });

    if ((await git.isDirty(dir)) || (await git.commitsAhead(dir, task.defaultBranch!)) === 0) {
      return this.checkFailed(
        task,
        "git status",
        prompts.uncommittedPrompt(),
        "The work is not committed.",
      );
    }
    const command = checkCommand(dir);
    if (!command) {
      this.store.update(task, {}, "No check command found; the check is skipped");
      return this.startReview(task);
    }
    const display = `${command.command} ${command.args.join(" ")}`;
    this.store.update(task, {}, `Check: ${display}`);
    const result = await run(command.command, command.args, {
      cwd: dir,
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    const output = tail(result.output, OUTPUT_LINES);
    const ok = result.code === 0;
    this.store.update(
      task,
      { lastCheck: { command: display, ok, tail: output, at: new Date().toISOString() } },
      ok ? "Check passed" : `Check failed (${result.code})`,
    );
    if (ok) return this.afterGreenCheck(task);
    const attempt = task.checkAttempts + 1;
    return this.checkFailed(
      task,
      display,
      prompts.checkFailedPrompt(display, output, attempt, settings.maxAttempts),
      output,
    );
  }

  private async checkFailed(
    task: Task,
    command: string,
    prompt: string,
    detail: string,
  ): Promise<void> {
    const settings = await this.settings();
    const attempt = task.checkAttempts + 1;
    this.store.update(task, { checkAttempts: attempt });
    const profile = task.profiles.build ?? settings.profiles.build;
    const next = afterFailedCheck(
      attempt,
      settings.maxAttempts,
      laneOf(await this.providerFor(profile)),
    );
    if (next === "escalate") {
      await this.escalateBuild(
        task,
        `The local agent failed the check ${attempt} times. Fix it and finish the work. Command: \`${command}\`\n\n\`\`\`\n${tail(detail, 40)}\n\`\`\``,
        null,
      );
      return;
    }
    if (next === "wait") {
      this.wait(task, {
        kind: "check",
        message: `The check failed ${attempt} times: ${command}`,
        detail: "```\n" + tail(detail, 40) + "\n```",
        agentId: task.agents.build ?? null,
      });
      return;
    }
    await this.sendToBuild(task, prompt);
  }

  private async afterGreenCheck(task: Task): Promise<void> {
    const next = afterGreenCheck(task);
    if (next.kind === "review") return this.startReview(task);
    this.store.update(task, { slice: next.index });
    await this.startBuild(task, null);
  }

  private async startReview(task: Task): Promise<void> {
    this.store.update(task, { phase: "review" }, "Review started");
    if (task.agents.review) {
      await this.send(task, task.agents.review, prompts.rereviewPrompt());
      return;
    }
    await this.createAgent(task, "review", {
      workspaceId: task.workspaceId!,
      prompt: prompts.reviewPrompt(task),
    });
  }

  private async ship(task: Task): Promise<void> {
    this.store.update(task, { phase: "ship" });
    const dir = task.worktree!;
    try {
      await git.push(dir, task.branch!);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/non-fast-forward|fetch first|\[rejected\]/.test(message)) throw error;
      return this.resolveConflicts(task, `origin/${task.branch}`, message);
    }
    const body = [
      task.prBody ?? task.summary ?? "",
      task.notionUrl ? `Roadmap: ${task.notionUrl}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const url =
      task.prUrl ??
      (await git.createPr(dir, {
        base: task.defaultBranch!,
        branch: task.branch!,
        title: task.prTitle ?? task.title,
        body,
      }));
    this.store.update(
      task,
      { phase: "merge", prUrl: url },
      `PR ${task.prUrl ? "updated" : "opened"}: ${url}`,
    );
    await this.notion(task, {
      Status: "In review",
      PRs: url,
      Branch: task.branch,
      Cost: round(totalCost(task)),
    });
    this.wait(task, {
      kind: "pr",
      message: `PR ready: ${task.prTitle ?? task.title}`,
      detail: [
        url,
        "",
        task.prBody ?? "",
        "",
        task.lastCheck ? `Check: ${task.lastCheck.command} passed` : "",
      ]
        .join("\n")
        .trim(),
      agentId: task.agents.build ?? null,
    });
  }

  private async merge(task: Task): Promise<string> {
    const dir = task.worktree ?? this.repoPath(task, await this.settings());
    try {
      await git.mergePr(dir, task.prUrl!);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.resolveConflicts(task, `origin/${task.defaultBranch}`, message);
      return "The merge failed. The conflicts agent merges the default branch into the PR branch.";
    }
    await this.finish(task, "Merged");
    return "Merged";
  }

  // GitHub refuses the merge or the push. A fresh agent on the cheap
  // conflicts profile merges the other side in; a merge needs no force push.
  private async resolveConflicts(task: Task, into: string, error: string): Promise<void> {
    this.store.update(
      task,
      { phase: "conflicts", reviewAttempts: 0, checkAttempts: 0 },
      `GitHub refused the change; the conflicts agent merges ${into}`,
    );
    await this.createAgent(task, "conflicts", {
      workspaceId: task.workspaceId!,
      prompt: prompts.conflictsPrompt(task, into, tail(error, 10)),
    });
  }

  // ---- Inbox actions ------------------------------------------------------

  private async apply(
    task: Task,
    wait: Wait,
    action: Action,
    note: string | null,
  ): Promise<string> {
    switch (wait.kind) {
      case "tier":
        await this.startWork(task, note);
        return "Started";
      case "plan":
        if (action === "escalate") {
          const profile = await this.stronger(task, "plan");
          this.store.update(task, { phase: "plan" });
          await this.createAgent(task, "plan", {
            workspaceId: task.workspaceId!,
            prompt: prompts.planPrompt(task, note),
            profile,
          });
          return `Planning again on ${profile}`;
        }
        {
          const children = task.planChildren;
          this.store.update(task, { planChildren: [] });
          if (children.length) {
            await this.startChildren(task, children, "finish");
            return `Started ${children.length} child tasks`;
          }
        }
        await this.startBuild(task, note);
        return "Build started";
      case "question":
        await this.send(task, wait.agentId!, prompts.continuePrompt(activeStage(task), note));
        return "Sent";
      case "check":
        if (action === "escalate")
          return this.escalateBuild(
            task,
            `The previous build agent failed the check ${task.checkAttempts} times. Last output:\n\n${task.lastCheck?.tail ?? ""}`,
            note,
          );
        this.store.update(task, { checkAttempts: 0 });
        await this.sendToBuild(
          task,
          `${prompts.checkFailedPrompt(task.lastCheck?.command ?? "check", task.lastCheck?.tail ?? "", 1, (await this.settings()).maxAttempts)}${note ? `\n\nNote from the user: ${note}` : ""}`,
        );
        return "Sent back to the build agent";
      case "review":
        if (action === "approve") {
          await this.ship(task);
          return "Shipping";
        }
        if (action === "escalate")
          return this.escalateBuild(
            task,
            `The review rejected the previous build. Findings:\n\n${wait.detail ?? ""}`,
            note,
          );
        this.store.update(task, { reviewAttempts: 0 });
        await this.sendToBuild(
          task,
          prompts.reviewFindingsPrompt(
            [note ?? "Fix the review findings."],
            1,
            (await this.settings()).maxAttempts,
          ),
        );
        return "Sent back to the build agent";
      case "pr":
        if (action === "approve") return this.merge(task);
        this.store.update(task, { checkAttempts: 0, reviewAttempts: 0 });
        await this.sendToBuild(
          task,
          `The user asks for changes to the PR: ${note}\n\nMake the changes and commit them. Then end with the workflow block again.`,
        );
        return "Sent back to the build agent";
      case "research":
        if (action === "approve") {
          if (task.notionPageId)
            await this.notionAppend(task, "Research findings", task.researchSummary ?? "");
          await this.finish(task, "Findings saved");
          return "Saved";
        }
        this.store.update(task, { phase: "research" });
        await this.send(task, task.agents.research!, note ?? "Continue.");
        return "Sent";
      case "children":
        await this.resumeParent(task);
        return "Going on";
      case "error":
        await this.resume(task);
        return "Retrying";
    }
  }

  // ---- Child tasks --------------------------------------------------------

  // Makes the child tasks, runs them one after another, and blocks the parent.
  private async startChildren(
    parent: Task,
    specs: ChildSpec[],
    resumeAfter: NonNullable<Task["resumeAfter"]>,
  ): Promise<void> {
    const settings = await this.settings();
    const children: Task[] = [];
    // The plan of a Project ships with its first child task in the same repo.
    const planCarrier =
      resumeAfter === "finish"
        ? specs.find((s) => s.repo === parent.repo && !s.from_branch)
        : undefined;
    if (planCarrier && parent.branch) planCarrier.from_branch = parent.branch;
    for (const spec of specs) {
      if (!existsSync(join(settings.workspaceRoot, spec.repo))) {
        throw new Error(
          `Child task "${spec.title}": there is no repo ${spec.repo} in ${settings.workspaceRoot}`,
        );
      }
      const child = this.store.create({
        id: randomUUID(),
        request: prompts.childRequest(parent, spec),
        title: spec.title,
      });
      this.store.update(
        child,
        {
          tier: spec.tier,
          repo: spec.repo,
          branch: spec.branch,
          summary: spec.summary,
          acceptance: spec.acceptance,
          skills: spec.skills.filter((s): s is FocusSkill => s in focusSkills),
          parentId: parent.id,
          after: children.at(-1)?.id ?? null,
          phase: "blocked",
        },
        `Child task of: ${parent.title}`,
      );
      children.push(child);
    }
    this.store.update(
      parent,
      {
        phase: "blocked",
        resumeAfter,
        childIds: [...parent.childIds, ...children.map((c) => c.id)],
      },
      `Waits for ${children.length} child task${children.length === 1 ? "" : "s"}: ${children.map((c) => `${c.repo}: ${c.title}`).join("; ")}`,
    );
    const first = children[0];
    void this.exclusive(first.id, () => this.startChild(first));
  }

  private async startChild(child: Task): Promise<void> {
    this.store.update(child, { phase: "intake" }, "Child task started");
    await this.syncRoadmapRow(child);
    await this.startWork(child, null);
  }

  // A restart can miss a child's end. Redo what that end would have done.
  private recoverBlocked(task: Task): void {
    if (task.after) {
      const before = this.store.get(task.after);
      if (before && (before.phase === "done" || before.phase === "closed"))
        this.onChildEnded(before);
      return;
    }
    if (task.childIds.length === 0) return;
    const ended = task.childIds
      .map((id) => this.store.get(id))
      .filter((t): t is Task => !!t && (t.phase === "done" || t.phase === "closed"));
    const last = ended.at(-1);
    if (ended.length === task.childIds.length && last) this.onChildEnded(last);
  }

  // Runs after a child ends: starts the next sibling, or goes on with the
  // parent when all children are done.
  private onChildEnded(child: Task): void {
    const parent = child.parentId ? this.store.get(child.parentId) : undefined;
    if (!parent || parent.phase !== "blocked") return;
    if (child.phase === "closed") {
      void this.exclusive(parent.id, async () =>
        this.wait(parent, {
          kind: "children",
          message: `The child task closed without a merge: ${child.repo}: ${child.title}`,
          detail: "Go on anyway, or close this task.",
          agentId: null,
        }),
      );
      return;
    }
    const next = this.store.all().find((t) => t.after === child.id && t.phase === "blocked");
    if (next) {
      void this.exclusive(next.id, () => this.startChild(next));
      return;
    }
    const open = parent.childIds
      .map((id) => this.store.get(id))
      .filter((t) => t && t.phase !== "done" && t.phase !== "closed");
    if (open.length === 0) void this.exclusive(parent.id, () => this.resumeParent(parent));
  }

  private async resumeParent(parent: Task): Promise<void> {
    const children = parent.childIds.map((id) => this.store.get(id)).filter((t): t is Task => !!t);
    const summary = children
      .map((c) => `- ${c.repo}: ${c.title} (${c.phase}${c.prUrl ? `, ${c.prUrl}` : ""})`)
      .join("\n");
    switch (parent.resumeAfter) {
      case "build":
        this.store.update(parent, { resumeAfter: null }, "Child tasks done; back to the build");
        await this.sendToBuild(parent, prompts.childrenDonePrompt(summary));
        return;
      case "finish":
        this.store.update(parent, { resumeAfter: null });
        await this.finish(parent, "All child tasks done");
        return;
      case "new-repo":
        this.store.update(
          parent,
          { resumeAfter: null, phase: "intake" },
          "Repo PR merged; waits for the repo",
        );
        await this.cloneNewRepo(parent);
        return;
      default:
        return;
    }
  }

  // CI creates the repo after the infrastructure PR merges. Waits for it,
  // clones it into the workspace root, then starts the parent's work.
  private async cloneNewRepo(task: Task): Promise<void> {
    const settings = await this.settings();
    const name = task.newRepo!.name;
    const slug = `${settings.githubOwner}/${name}`;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const view = await run("gh", ["repo", "view", slug, "--json", "name"], {
        cwd: settings.workspaceRoot,
        timeoutMs: 30_000,
      });
      if (view.code === 0) {
        await run("gh", ["repo", "clone", slug, this.repoPath(task, settings)], {
          cwd: settings.workspaceRoot,
          timeoutMs: 300_000,
        });
        this.store.update(task, {}, `Cloned ${slug}`);
        return this.startWork(task, task.pendingNote);
      }
      await new Promise((resolve) => setTimeout(resolve, 30_000));
    }
    this.wait(task, {
      kind: "error",
      message: `GitHub has no repo ${slug} after 20 minutes. Check the CI of the repo PR.`,
      detail: null,
      agentId: null,
    });
  }

  private async escalateBuild(task: Task, context: string, note: string | null): Promise<string> {
    const profile = await this.stronger(task, "build");
    this.store.update(
      task,
      { phase: "build", checkAttempts: 0, reviewAttempts: 0 },
      `Build escalated to ${profile}`,
    );
    const prompt = `${prompts.buildPrompt(task, note)}\n\nThe branch already has work from an earlier agent. ${context}`;
    await this.createAgent(task, "build", { workspaceId: task.workspaceId!, prompt, profile });
    return `Build escalated to ${profile}`;
  }

  private async resume(task: Task): Promise<void> {
    switch (task.phase) {
      case "check":
        return this.runCheck(task);
      case "ship":
        return this.ship(task);
      case "merge":
        return this.merge(task).then(() => undefined);
      case "intake":
        if (!task.repo) {
          await this.send(task, task.agents.intake!, "Continue. End with the workflow block.");
          return;
        }
        return this.startWork(task, null);
      default: {
        const stage = activeStage(task);
        const agentId = stage ? task.agents[stage] : undefined;
        if (agentId) await this.send(task, agentId, "Continue. End with the workflow block.");
      }
    }
  }

  // Stops a running task: archives its agents, then closes it like Deny.
  private stop(task: Task): Promise<{ ok: boolean; message: string }> {
    if (task.phase === "done" || task.phase === "closed") {
      return Promise.resolve({ ok: false, message: "The task already ended" });
    }
    return this.exclusive(task.id, async () => {
      for (const agentId of new Set(Object.values(task.agents))) {
        if (!agentId) continue;
        await this.api()
          .agents.ref(agentId)
          .archive()
          .catch((error: unknown) => console.error("[workflow] agent archive failed:", error));
      }
      this.store.update(task, { wait: null }, "You stopped the task");
      await this.close(task, task.prUrl ? "pr" : "tier");
    }).then(() => ({ ok: true, message: "Stopped" }));
  }

  private async close(task: Task, kind: WaitKind): Promise<void> {
    if (kind === "pr" && task.prUrl) {
      await git.closePr(task.worktree ?? this.repoPath(task, await this.settings()), task.prUrl);
    }
    await this.notion(task, { Summary: "Closed in the Inbox without a change." });
    await this.end(task, "closed", "Closed");
  }

  private async finish(task: Task, text: string): Promise<void> {
    await this.notion(task, { Status: "Done", Cost: round(totalCost(task)) });
    await this.end(task, "done", text);
  }

  private async end(task: Task, phase: "done" | "closed", text: string): Promise<void> {
    // A queued turn of an ended task never starts, and its slot goes to the next turn.
    this.store.update(task, { phase, wait: null, queuedTurn: null, runningTurn: null }, text);
    this.kick();
    if (task.parentId) this.onChildEnded(task);
    // Queued children of a closed task never start.
    if (phase === "closed") {
      for (const id of task.childIds) {
        const child = this.store.get(id);
        if (child?.phase === "blocked")
          this.store.update(child, { phase: "closed" }, "Parent closed");
      }
    }
    if (task.workspaceId) {
      await this.api()
        .workspaces.archive(task.workspaceId)
        .catch((error: unknown) => {
          console.error("[workflow] archive failed:", error);
        });
    }
  }

  // ---- Helpers ------------------------------------------------------------

  private wait(task: Task, wait: Wait): void {
    this.store.update(task, { wait }, `Waits for you: ${wait.message}`);
  }

  private repoPath(task: Task, settings: WorkflowSettings): string {
    return join(settings.workspaceRoot, task.repo!);
  }

  // ---- Lanes --------------------------------------------------------------

  // Queues a new agent for the stage. It starts when its lane has room.
  private async createAgent(
    task: Task,
    stage: Stage,
    options: {
      prompt: string;
      cwd?: string;
      workspaceId?: string;
      background?: boolean;
      profile?: string;
    },
  ): Promise<void> {
    const settings = await this.settings();
    await this.launch(task, {
      stage,
      kind: "create",
      agentId: null,
      prompt: options.prompt,
      profile: await this.available(options.profile ?? settings.profiles[stage]),
      cwd: options.cwd ?? null,
      workspaceId: options.workspaceId ?? null,
      background: options.background ?? false,
    });
  }

  // Queues a prompt to an idle agent of the task.
  private async send(task: Task, agentId: string, prompt: string): Promise<void> {
    const stage = this.store.byAgent(agentId)?.stage ?? activeStage(task)!;
    const profile = task.profiles[stage] ?? (await this.settings()).profiles[stage];
    await this.launch(task, {
      stage,
      kind: "send",
      agentId,
      prompt,
      profile,
      cwd: null,
      workspaceId: null,
      background: false,
    });
  }

  // Every agent turn of the workflow comes through here, so the lane limits hold.
  private async launch(
    task: Task,
    turn: Omit<QueuedTurn, "lane" | "provider" | "queuedAt">,
  ): Promise<void> {
    const settings = await this.settings();
    const provider = await this.providerFor(turn.profile);
    const lane = laneOf(provider);
    // Turns that queue in the same millisecond keep their order.
    this.lastQueued = Math.max(Date.now(), this.lastQueued + 1);
    this.store.update(task, {
      queuedTurn: { ...turn, lane, provider, queuedAt: new Date(this.lastQueued).toISOString() },
    });
    if (!pick(this.store.all(), settings.lanes).includes(task))
      this.store.update(task, {}, `Queued for the ${lane} lane (${turn.stage})`);
    this.kick();
  }

  private kick(): void {
    this.dispatch().catch((error) => console.error("[workflow] dispatch failed:", error));
  }

  // Starts the queued turns that fit in their lanes. A turn takes its slot
  // before the first await, so two dispatches never start the same turn.
  private async dispatch(): Promise<void> {
    if (!this.paseo) return;
    const { lanes } = await this.settings();
    for (const task of pick(this.store.all(), lanes)) {
      const turn = task.queuedTurn!;
      const slot: RunningTurn = { lane: turn.lane, agentId: turn.agentId, startedAt: null };
      this.store.update(task, { runningTurn: slot });
      void this.exclusive(task.id, () => this.startTurn(task, turn, slot));
    }
  }

  private async startTurn(task: Task, turn: QueuedTurn, slot: RunningTurn): Promise<void> {
    // The task ended, or you stopped it, while the turn waited for this chain.
    if (task.runningTurn !== slot || task.queuedTurn !== turn) return;
    try {
      if (turn.kind === "send") await this.api().agents.ref(turn.agentId!).send(turn.prompt);
      const agentId = turn.kind === "send" ? turn.agentId! : await this.spawn(task, turn);
      Object.assign(slot, { agentId, startedAt: new Date().toISOString() });
      this.store.update(task, { queuedTurn: null });
    } catch (error) {
      if (task.runningTurn === slot)
        this.store.update(task, { queuedTurn: null, runningTurn: null });
      this.kick();
      throw error;
    }
  }

  // Frees the slot of an agent whose turn ended.
  private release(agentId: string): void {
    const task = this.store.all().find((t) => t.runningTurn?.agentId === agentId);
    if (!task) return;
    this.store.update(task, { runningTurn: null });
    this.kick();
  }

  // A profile that is gone counts as paid, so it never runs past the paid limit.
  private async providerFor(profileId: string): Promise<string> {
    try {
      return (await this.profile(profileId)).provider;
    } catch {
      return "claude";
    }
  }

  // A credit profile exists only with an API key. Without one, use the plan.
  private async available(profileId: string): Promise<string> {
    if (!profileId.startsWith(CREDIT)) return profileId;
    try {
      await this.profile(profileId);
      return profileId;
    } catch {
      return profileId.slice(CREDIT.length);
    }
  }

  private async spawn(task: Task, turn: QueuedTurn): Promise<string> {
    const { stage } = turn;
    const profileId = turn.profile;
    const profile = await this.profile(profileId);
    const config = {
      provider: `${profile.provider}/${profile.model}`,
      ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
      // The agents run in the den container with no production access, so
      // they do not stop to ask for each tool call.
      modeId: "bypassPermissions",
    };
    const common = {
      config,
      title: `${capitalize(stage)}: ${task.title}`.slice(0, 80),
      prompt: turn.prompt,
      labels: { "workflow-task": task.id, "workflow-stage": stage },
    };
    const handle = turn.workspaceId
      ? await this.api().workspaces.ref(turn.workspaceId).agents.create(common)
      : await this.api().agents.create({
          ...common,
          cwd: turn.cwd!,
          background: turn.background,
        });
    this.store.update(
      task,
      {
        agents: { ...task.agents, [stage]: handle.id },
        profiles: { ...task.profiles, [stage]: profileId },
      },
      `${capitalize(stage)} agent on ${profileId}`,
    );
    return handle.id;
  }

  private async profile(id: string): Promise<Profile> {
    // The config RPC returns the daemon section of config.json.
    const { config } = await this.api().config.get();
    const found = config.agentProfiles?.find((p) => p.id === id);
    if (!found?.model)
      throw new Error(
        `No agent profile "${id}" with a model. Check etc/paseo/agent-profiles.json.`,
      );
    return {
      provider: found.provider,
      model: found.model,
      thinkingOptionId: found.thinkingOptionId,
    };
  }

  private async stronger(task: Task, stage: Stage): Promise<string> {
    const current = task.profiles[stage] ?? (await this.settings()).profiles[stage];
    const index = escalation.indexOf(current.replace(CREDIT, ""));
    return escalation[Math.min(index + 1, escalation.length - 1)] ?? "opus-high";
  }

  private async lastText(agentId: string): Promise<string> {
    const page = await this.api()
      .agents.ref(agentId)
      .timeline.refetch({ direction: "tail", limit: 60 });
    const entries =
      (page as unknown as { entries?: { item: { type: string; text?: unknown } }[] })?.entries ??
      [];
    return latestAssistantText(entries.map((entry) => entry.item));
  }

  private async recordUsage(task: Task, agentId: string): Promise<void> {
    try {
      const handle = this.api().agents.ref(agentId);
      await handle.refresh();
      const agent = handle.current();
      if (agent && handle.lastUsage) {
        addUsage(task, agentId, {
          provider: agent.provider,
          model: agent.model,
          ...handle.lastUsage,
        });
        this.store.update(task, {});
      }
    } catch (error) {
      console.error("[workflow] usage read failed:", error);
    }
  }

  private async syncRoadmapRow(task: Task): Promise<void> {
    const settings = await this.settings();
    const roadmap = new Roadmap(settings.roadmapDataSource);
    if (!roadmap.enabled()) return;
    const values: RowValues = {
      Name: task.title,
      Tier: capitalize(task.tier!),
      Instance: settings.instance,
      Project: task.repo,
      Class: "Roadmap",
      Status: task.tier === "fix" ? "Active" : "Next",
    };
    try {
      if (task.notionPageId) {
        await roadmap.update(task.notionPageId, values);
      } else {
        const page = await roadmap.create(values, `${task.request}\n\n${task.summary ?? ""}`);
        this.store.update(
          task,
          { notionPageId: page.id, notionUrl: page.url },
          "Roadmap row created",
        );
      }
    } catch (error) {
      this.store.update(task, {}, `Roadmap sync failed: ${String(error).slice(0, 200)}`);
    }
  }

  private async notion(task: Task, values: RowValues): Promise<void> {
    if (!task.notionPageId) return;
    const roadmap = new Roadmap((await this.settings()).roadmapDataSource);
    if (!roadmap.enabled()) return;
    try {
      await roadmap.update(task.notionPageId, values);
    } catch (error) {
      this.store.update(task, {}, `Roadmap update failed: ${String(error).slice(0, 200)}`);
    }
  }

  private async notionAppend(task: Task, heading: string, body: string): Promise<void> {
    const roadmap = new Roadmap((await this.settings()).roadmapDataSource);
    try {
      await roadmap.append(task.notionPageId!, heading, body);
    } catch (error) {
      this.store.update(task, {}, `Roadmap note failed: ${String(error).slice(0, 200)}`);
    }
  }
}

function listRepos(root: string): string[] {
  try {
    return readdirSync(root)
      .filter((name) => !name.startsWith(".") && statSync(join(root, name)).isDirectory())
      .sort();
  } catch {
    return [];
  }
}

async function uniqueBranch(repo: string, branch: string, taskId: string): Promise<string> {
  const local = await run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: repo,
  });
  const remote = await run(
    "git",
    ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`],
    { cwd: repo },
  );
  return local.code === 0 || remote.code === 0 ? `${branch}-${taskId.slice(0, 6)}` : branch;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function firstLine(text: string): string {
  return (
    text
      .trim()
      .split("\n")
      .find((line) => line.trim())
      ?.slice(0, 200) ?? ""
  );
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
