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
  type WorkflowSettings,
} from "../shared/contracts.ts";
import { checkCommand, run, tail } from "./exec.ts";
import * as git from "./git.ts";
import { pageIdFromUrl, Roadmap, type RowValues } from "./notion.ts";
import * as prompts from "./prompts.ts";
import {
  buildResult,
  intakeBlock,
  lastBlock,
  latestAssistantText,
  parseBlock,
  planResult,
  researchResult,
  reviewResult,
  type AttachItem,
  type NewWorkstream,
  type Parsed,
  type SplitResult,
} from "./result.ts";
import { deliveryPoint, startDelivery, steerPhases, splitDetail, validateSplit, type DeliveryPoint, type SplitContext } from "./split.ts";
import { activeStage, addCost, Store, totalCost, type Task, type Wait } from "./store.ts";

type Outcome =
  | { kind: "completed" }
  | { kind: "failed"; error: { message: string } }
  | { kind: "canceled" };

type PaseoApi = PluginHandlerContext["paseo"];

const CHECK_TIMEOUT_MS = 30 * 60_000;
const OUTPUT_LINES = 100;
// A stage agent gets two chances to send a valid block before the task waits.
const BLOCK_RETRIES = 2;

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

  async start(request: string, notionUrl?: string): Promise<{ taskId: string; agentId: string }> {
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
    const context = await this.splitContext();
    const agentId = await this.createAgent(task, "intake", {
      cwd: settings.workspaceRoot,
      prompt: prompts.intakePrompt(request, repos, roadmapText, context.tasks),
      background: true,
    });
    return { taskId: task.id, agentId };
  }

  onTurnEnded(agentId: string, outcome: Outcome): void {
    const hit = this.store.byAgent(agentId);
    if (!hit) return;
    void this.exclusive(hit.task.id, () => this.handleTurn(hit.task, hit.stage, agentId, outcome));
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
    for (const task of this.store.all()) {
      if (task.phase === "done" || task.phase === "closed" || task.wait) continue;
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
        if (handle.activeTurn || handle.pendingPermissions?.length) continue;
        // A restart kills a turn in progress. A task with no wait asked no
        // question, so a missing block means that the turn was cut off.
        if (lastBlock(await this.lastText(agentId)) === undefined) {
          await handle.send(prompts.resumePrompt());
          this.store.update(task, {}, "Resumed after a restart");
        } else {
          this.onTurnEnded(agentId, { kind: "completed" });
        }
      } catch (error) {
        this.fail(task.id, error);
      }
    }
  }

  // ---- Turn handling ------------------------------------------------------

  private async handleTurn(
    task: Task,
    stage: Stage,
    agentId: string,
    outcome: Outcome,
  ): Promise<void> {
    await this.recordCost(task, agentId);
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
        return this.afterBuild(task, agentId, text);
      case "review":
        return this.afterReview(task, agentId, text);
      case "research":
        return this.afterResearch(task, agentId, text);
    }
  }

  private async afterIntake(task: Task, agentId: string, text: string): Promise<void> {
    const parsed = await this.expect(task, agentId, text, intakeBlock);
    if (!parsed) return;
    const block = parsed;
    if (block.status === "split") {
      const context = await this.splitContext();
      const validation = validateSplit(block, context);
      if (!validation.ok) {
        await this.sendInvalid(task, agentId, validation.error);
        return;
      }
      this.blockErrors.delete(agentId);
      this.store.update(
        task,
        { split: block, batchId: task.id },
        `Split into ${block.workstreams.length} workstreams`,
      );
      this.wait(task, {
        kind: "split",
        message: `Split into ${block.workstreams.length} workstreams`,
        detail: splitDetail(block, context),
        agentId,
      });
      return;
    }
    const settings = await this.settings();
    if (!existsSync(join(settings.workspaceRoot, block.repo))) {
      await this.api()
        .agents.ref(agentId)
        .send(
          `There is no repo "${block.repo}" in ${settings.workspaceRoot}. Pick one from the list and send the block again.`,
        );
      return;
    }
    this.store.update(
      task,
      {
        repo: block.repo,
        tier: block.tier,
        title: block.title,
        branch: block.branch,
        summary: block.summary,
        acceptance: block.acceptance,
        skills: block.skills.filter((s): s is FocusSkill => s in focusSkills),
      },
      `Intake: ${block.tier} in ${block.repo}`,
    );
    await this.syncRoadmapRow(task);
    // Fix tasks need no approval at intake. They first reach you at the PR.
    if (block.tier === "fix") return this.startWork(task, null);
    this.wait(task, {
      kind: "tier",
      message: `${capitalize(block.tier)} in ${block.repo}: ${block.title}`,
      detail: [
        block.summary,
        block.acceptance.map((a) => `- ${a}`).join("\n"),
        task.skills.length ? `Skills: ${task.skills.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
      agentId,
    });
  }

  // Sends a split that failed validation back to the intake agent, with the
  // same retry rule as a block that does not parse.
  private async sendInvalid(task: Task, agentId: string, error: string): Promise<void> {
    const errors = (this.blockErrors.get(agentId) ?? 0) + 1;
    this.blockErrors.set(agentId, errors);
    if (errors > BLOCK_RETRIES) {
      this.wait(task, { kind: "error", message: "The split was not valid.", detail: error, agentId });
      return;
    }
    await this.api()
      .agents.ref(agentId)
      .send(`The split is not valid: ${error}. Send the block again.`);
  }

  private async afterPlan(task: Task, agentId: string, text: string): Promise<void> {
    const parsed = await this.expect(task, agentId, text, planResult);
    if (!parsed) return;
    this.store.update(task, {}, "Plan done");
    await this.deliver(task, deliveryPoint(task));
    if (task.tier === "project") {
      this.wait(task, {
        kind: "plan",
        message: `Plan ready: ${task.title}`,
        detail: parsed.summary,
        agentId,
      });
      return;
    }
    await this.startBuild(task, null);
  }

  private async afterBuild(task: Task, agentId: string, text: string): Promise<void> {
    const parsed = await this.expect(task, agentId, text, buildResult);
    if (!parsed) return;
    if (parsed.status === "blocked") {
      this.wait(task, {
        kind: "question",
        message: "The build is blocked.",
        detail: parsed.summary,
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
      `Build done: ${parsed.summary.split("\n")[0]}`,
    );
    if (task.steering.length) await this.deliver(task, deliveryPoint(task));
    await this.runCheck(task);
  }

  private async afterReview(task: Task, agentId: string, text: string): Promise<void> {
    const parsed = await this.expect(task, agentId, text, reviewResult);
    if (!parsed) return;
    const settings = await this.settings();
    if (parsed.verdict === "approve") {
      this.store.update(task, {}, "Review approved");
      // Items that were queued while the review ran go back to the build, in
      // place of shipping.
      if (task.steering.length) {
        await this.deliver(task, deliveryPoint(task));
        this.store.update(task, { phase: "build" });
        return;
      }
      return this.ship(task);
    }
    const attempt = task.reviewAttempts + 1;
    this.store.update(task, { reviewAttempts: attempt }, `Review asks for changes (${attempt})`);
    if (attempt >= settings.maxAttempts) {
      this.wait(task, {
        kind: "review",
        message: `The review rejected the work ${attempt} times.`,
        detail: parsed.findings.map((f) => `- ${f}`).join("\n"),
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
    this.store.update(task, { researchSummary: parsed.summary }, "Research done");
    await this.deliver(task, deliveryPoint(task));
    this.wait(task, {
      kind: "research",
      message: `Findings: ${task.title}`,
      detail: parsed.summary,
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
        detail: text.slice(-4000) || null,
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
    await this.api()
      .agents.ref(agentId)
      .send(
        `The workflow block is not valid: ${parsed.error}. Send the block again with all the fields.`,
      );
    return null;
  }

  // The tasks that can still take steering items, with the repos of the
  // workspace. Used by the split card and the intake prompt.
  private async splitContext(): Promise<SplitContext> {
    const settings = await this.settings();
    const tasks = this.store
      .all()
      .filter((t) => steerPhases.includes(t.phase))
      .map((t) => ({
        id: t.id,
        title: t.title,
        tier: t.tier,
        repo: t.repo,
        phase: t.phase,
      }));
    return { repos: listRepos(settings.workspaceRoot), tasks };
  }

  // Starts every workstream of the split, in the order of the after edges, and
  // closes the task that proposed the split.
  private async startAll(task: Task, note: string | null): Promise<string> {
    const split = task.split;
    if (!split) return "The task has no split";
    const news = split.workstreams.filter((w): w is NewWorkstream => w.kind === "new");
    const byKey = new Map<string, NewWorkstream>(news.map((w) => [w.key, w] as const));
    const ordered: NewWorkstream[] = [];
    const visited = new Set<string>();
    const visit = (key: string): void => {
      if (visited.has(key)) return;
      visited.add(key);
      for (const next of byKey.get(key)?.after ?? []) visit(next);
      const workstream = byKey.get(key);
      if (workstream) ordered.push(workstream);
    };
    for (const w of news) visit(w.key);
    const context = await this.splitContext();
    const startedWorkstreams: NewWorkstream[] = [];
    let skippedItems = 0;
    try {
      for (const w of ordered) {
        // A child of this batch that already has a stage agent started; a
        // child whose start failed has no agent yet and gets started again.
        const existing = this.store
          .all()
          .find((t) => t.batchId === task.id && t.branch === w.branch);
        if (existing && (existing.agents.plan || existing.agents.build || existing.agents.research)) continue;
        const child = this.store.create({
          id: randomUUID(),
          request: w.items.join("\n"),
          title: w.title,
        });
        this.store.update(
          child,
          {
            batchId: task.id,
            tier: w.tier,
            repo: w.repo,
            branch: w.branch,
            summary: w.summary,
            acceptance: w.acceptance,
            skills: w.skills,
            phase:
              w.tier === "fix" || w.tier === "debug"
                ? "build"
                : w.tier === "research"
                  ? "research"
                  : "plan",
          },
          `Split: ${w.key}`,
        );
        await this.syncRoadmapRow(child);
        await this.exclusive(child.id, async () => this.startWork(child, null));
        startedWorkstreams.push(w);
      }
      for (const w of split.workstreams) {
        if (w.kind !== "attach") continue;
        const target = this.store.all().find((t) => t.id.startsWith(w.task));
        // A target that finished since the split was validated cannot take
        // items, so the split sends its new workstreams instead.
        if (!target || !steerPhases.includes(target.phase)) {
          // The target finished since the split was validated; the new
          // workstreams start without the item instead of queueing it.
          skippedItems += 1;
          continue;
        }
        this.store.update(
          target,
          {
            steering: [
              ...target.steering,
              { at: new Date().toISOString(), mode: w.mode, text: w.items.join("\n") },
            ],
          },
          `Split: added ${w.items.length} items`,
        );
      }
      await this.end(task, "done", `Split into ${split.workstreams.length} workstreams`);
      const startedCount = startedWorkstreams.length;
      const plural = startedCount === 1 ? "" : "s";
      const skipped = skippedItems ? ` Skipped ${skippedItems} item${skippedItems === 1 ? "" : "s"} for finished tasks.` : "";
      return `Started ${startedCount} workstream${plural}${skipped}`;
    } catch (error) {
      // The split card stays on the task so the user can start the workstreams
      // again after a failure, without creating the same children twice.
      await this.wait(task, {
        kind: "split",
        message: `Split into ${split.workstreams.length} workstreams`,
        detail: splitDetail(split, context),
        agentId: task.agents.intake ?? null,
      });
      return `The split could not start: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  // Starts a new intake agent for a split that the user wants to try again.
  private async resplit(task: Task, note: string | null): Promise<string> {
    const profile = await this.stronger(task, "intake");
    this.store.update(task, { phase: "intake" });
    const settings = await this.settings();
    const context = await this.splitContext();
    await this.createAgent(task, "intake", {
      cwd: settings.workspaceRoot,
      prompt: prompts.intakePrompt(task.request, context.repos, null, context.tasks),
      profile,
    });
    return `Splitting again on ${profile}`;
  }

  // Delivers the queued steering items of a task to the agent of its delivery
  // point, then empties the queue and logs it.
  private async deliver(task: Task, delivery: DeliveryPoint | null): Promise<void> {
    if (!delivery) return;
    if (!task.steering.length) return;
    const queued = [...task.steering];
    const content = queued.map((item) => item.text).join("\n\n");
    const dir = task.worktree;
    if (dir) await git.writeTaskFile(dir, prompts.taskFile(task));
    this.store.update(task, { steering: [] }, `Delivered steering to the ${delivery.agent} agent`);
    const agentId = task.agents[delivery.agent];
    if (agentId) await this.api().agents.ref(agentId).send(content);
  }

  // ---- Stages -------------------------------------------------------------

  private async startWork(task: Task, note: string | null): Promise<void> {
    const settings = await this.settings();
    const repo = this.repoPath(task, settings);
    if (task.tier === "research") {
      this.store.update(task, { phase: "research" }, "Research started");
      await this.notion(task, { Status: "Active" });
      await this.createAgent(task, "research", {
        cwd: repo,
        prompt: prompts.researchPrompt(task, note),
        background: true,
      });
      await this.deliver(task, startDelivery(task, "research"));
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
      await this.deliver(task, startDelivery(task, "plan"));
      return;
    }
    await this.startBuild(task, note);
  }

  private async startBuild(task: Task, note: string | null, profile?: string): Promise<void> {
    this.store.update(
      task,
      { phase: "build", checkAttempts: 0, reviewAttempts: 0 },
      "Build started",
    );
    await this.createAgent(task, "build", {
      workspaceId: task.workspaceId!,
      prompt: prompts.buildPrompt(task, note),
      profile,
    });
    await this.deliver(task, startDelivery(task, "build"));
  }

  private async sendToBuild(task: Task, text: string): Promise<void> {
    this.store.update(task, { phase: "build" });
    await this.api().agents.ref(task.agents.build!).send(text);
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
    if (ok) return this.startReview(task);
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
    if (attempt >= settings.maxAttempts) {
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

  private async startReview(task: Task): Promise<void> {
    this.store.update(task, { phase: "review" }, "Review started");
    if (task.agents.review) {
      await this.api().agents.ref(task.agents.review).send(prompts.rereviewPrompt());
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
    await git.push(dir, task.branch!);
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
      if (!task.agents.build) throw error;
      this.store.update(
        task,
        { reviewAttempts: 0, checkAttempts: 0 },
        "Merge failed; the build agent rebases",
      );
      await this.sendToBuild(
        task,
        prompts.mergeConflictPrompt(task.defaultBranch!, tail(message, 10)),
      );
      return "The merge failed. The build agent rebases the branch.";
    }
    await this.finish(task, "Merged");
    return "Merged";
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
        await this.startBuild(task, note);
        return "Build started";
      case "question":
        await this.api()
          .agents.ref(wait.agentId!)
          .send(note ?? "Continue.");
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
        await this.api()
          .agents.ref(task.agents.research!)
          .send(note ?? "Continue.");
        return "Sent";
      case "split": {
        if (action === "approve") return this.startAll(task, note);
        if (action === "note") {
          await this.api().agents.ref(task.agents.intake!).send(note ?? "Continue.");
          return "Sent";
        }
        if (action === "escalate") return this.resplit(task, note);
        await this.close(task, "split");
        return "Closed";
      }
      case "error":
        await this.resume(task);
        return "Retrying";
    }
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
          await this.api()
            .agents.ref(task.agents.intake!)
            .send("Continue. End with the workflow block.");
          return;
        }
        return this.startWork(task, null);
      default: {
        const stage = activeStage(task);
        const agentId = stage ? task.agents[stage] : undefined;
        if (agentId)
          await this.api().agents.ref(agentId).send("Continue. End with the workflow block.");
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
    this.store.update(task, { phase, wait: null }, text);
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
  ): Promise<string> {
    const settings = await this.settings();
    const profileId = options.profile ?? settings.profiles[stage];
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
      prompt: options.prompt,
      labels: { "workflow-task": task.id, "workflow-stage": stage },
    };
    const handle = options.workspaceId
      ? await this.api().workspaces.ref(options.workspaceId).agents.create(common)
      : await this.api().agents.create({
          ...common,
          cwd: options.cwd!,
          background: options.background,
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
    const index = escalation.indexOf(current);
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

  private async recordCost(task: Task, agentId: string): Promise<void> {
    try {
      const handle = this.api().agents.ref(agentId);
      await handle.refresh();
      const cost = handle.lastUsage?.totalCostUsd;
      if (typeof cost === "number") {
        addCost(task, agentId, cost);
        this.store.update(task, {});
      }
    } catch (error) {
      console.error("[workflow] cost read failed:", error);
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
