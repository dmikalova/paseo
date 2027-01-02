import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { answerText, matchChoice } from "../shared/answers.ts";
import type {
  HelperKind,
  Question,
  Role,
  RoundView,
  ThreadSettings,
  ThreadView,
  Work,
} from "../shared/contracts.ts";
import { run as defaultRun, type Runner } from "./exec.ts";
import { limitResume } from "./limits.ts";
import * as prompts from "./prompts.ts";
import type { RepoState, Repos } from "./repos.ts";
import {
  addUsage,
  type Closing,
  type Helper,
  type Landing,
  type Store,
  type Thread,
} from "./state.ts";
import type { Tracker } from "./tracker.ts";
import { Waits, type WaitInput } from "./waits.ts";

type Paseo = PluginServerContext["paseo"];
type Notify = PluginServerContext["notifications"]["send"];

export type Outcome =
  | { kind: "completed" }
  | { kind: "failed"; error: { message: string } }
  | { kind: "canceled"; reason?: string };

interface Profile {
  id: string;
  provider: string;
  model: string;
  thinkingOptionId?: string;
}

export interface EngineOptions {
  paseo: Paseo;
  notify: Notify;
  store: Store;
  repos: Repos;
  tracker: Tracker;
  settings: () => Promise<ThreadSettings>;
  merge: prompts.MergePolicy;
  run?: Runner;
}

export interface OpenThread {
  request: string;
  role: Role;
  title?: string;
  item?: string;
  parentAgentId?: string;
}

// A turn that ended while the plugin was off is found after two idle readings.
const IDLE_READINGS = 2;
// A background command that never ends must not hold a slot forever.
const HELPER_LIMIT_MS = 3 * 60 * 60_000;
// More repairs than this mean that the user must decide.
const FIX_TRIES = 3;
// How often another push can come first before the landing gives up.
const MOVES = 5;

/** Opens, helps, pauses and closes the threads. */
export class Engine {
  readonly waits: Waits;
  private readonly o: EngineOptions;
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly starting = new Set<string>();
  private readonly landing = new Set<string>();

  constructor(options: EngineOptions) {
    this.o = options;
    const { store, repos, paseo, run = defaultRun } = options;
    this.waits = new Waits({
      store,
      run,
      folder: (agentId) => repos.folder(this.thread(agentId).slug),
      ci: (agentId, deploy) => repos.ciState(this.thread(agentId).slug, deploy.repo, deploy),
      send: async (agentId, text, messageId) => {
        await paseo.agents.ref(agentId).send(text, { activeTurnBehavior: "queue", messageId });
      },
    });
  }

  thread(agentId: string): Thread {
    const thread = this.o.store.state.threads[agentId];
    if (!thread) throw new Error("This agent is not an open thread");
    return thread;
  }

  // ---- Threads --------------------------------------------------------------

  async open(input: OpenThread): Promise<Thread> {
    const { paseo, repos, store } = this.o;
    const item = input.item?.toUpperCase() || null;
    const holder = item && store.threads().find((thread) => thread.item === item);
    if (holder) throw new Error(`The thread "${holder.title}" already works on ${item}`);

    const title = (input.title?.trim() || input.request.split("\n")[0]).slice(0, 70);
    const slug = this.freeSlug(title);
    const folder = await repos.makeFolder(slug);
    const profile = await this.profile(input.role);
    const agentId = randomUUID();
    // Without a shared project, each thread folder becomes a project of its own.
    const project = await paseo.projects.add(repos.threads);
    const workspace = await paseo.workspaces.create({
      title,
      source: { kind: "directory", path: folder, projectId: project.projectId },
      metadata: { "threads.slug": slug },
    });
    // The record comes first, because the agent can call a tool at once.
    const thread: Thread = {
      agentId,
      workspaceId: workspace.id,
      slug,
      title,
      named: Boolean(input.title?.trim()),
      role: input.role,
      request: input.request,
      item,
      parentAgentId: input.parentAgentId ?? null,
      startedAt: new Date().toISOString(),
      closing: null,
    };
    store.state.threads[agentId] = thread;
    store.save();
    try {
      await workspace.agents.create({
        agentId,
        config: agentConfig(profile),
        title,
        prompt: prompts.firstPrompt(thread, folder),
        labels: { "thread-role": input.role, "thread-slug": slug },
        metadata: { "threads.parent": input.parentAgentId ?? null },
      });
    } catch (error) {
      store.forget(agentId);
      await paseo.workspaces.archive(workspace.id, { force: true }).catch(() => {});
      await repos.remove(slug, { scratch: true });
      throw error;
    }
    return thread;
  }

  /** Links a thread to its tracker item. "none" removes the link, or records that no item matches. */
  async link(agentId: string, wanted: string): Promise<string> {
    const { store, tracker } = this.o;
    const thread = this.thread(agentId);
    const word = wanted.trim().toUpperCase();
    // Agents also send an empty value as the word "null".
    const item = ["NONE", "NULL", ""].includes(word) ? null : word;
    if (item && !/^T-\d+$/.test(item))
      throw new Error(`"${wanted}" is not an item such as T-12, or none`);
    const title = item ? (await tracker.open(item)).title : null;
    // This comes after the read, because another thread can link in that time.
    const holder =
      item && store.threads().find((other) => other.item === item && other.agentId !== agentId);
    if (holder) throw new Error(`The thread "${holder.title}" already works on ${item}`);
    if (thread.closing) throw new Error("The close runs. Wait for its result before you link");
    thread.item = item;
    thread.itemChecked = true;
    store.save();
    return item
      ? `This thread is linked to ${item}, "${title}". The close sets it to done when it has no open subtask.`
      : "This thread has no tracker item.";
  }

  /** Gives a thread a short title in the sidebar, its workspace and its agent. */
  async name(agentId: string, title: string): Promise<string> {
    const { store, paseo } = this.o;
    const thread = this.thread(agentId);
    const short = shortTitle(title);
    if (!short) throw new Error("The title is empty");
    await paseo.workspaces.ref(thread.workspaceId).setTitle(short);
    await paseo.agents.ref(agentId).update({ title: short });
    thread.title = short;
    thread.named = true;
    store.save();
    return short;
  }

  // A research provider can have no tools, so its findings file gives the title.
  private async nameFromFindings(thread: Thread): Promise<void> {
    if (thread.named || thread.role !== "research") return;
    const heading = this.o.repos.findings(thread.slug)?.match(/^# (.+)/)?.[1];
    if (!heading) return;
    await this.name(thread.agentId, heading).catch((error) =>
      console.error("[threads] title from the findings failed:", message(error)),
    );
  }

  list(): ThreadView[] {
    const { store, repos } = this.o;
    return store.threads().map((thread) => ({
      agentId: thread.agentId,
      workspaceId: thread.workspaceId,
      slug: thread.slug,
      title: thread.title,
      role: thread.role,
      item: thread.item,
      parentAgentId: thread.parentAgentId,
      startedAt: thread.startedAt,
      lastUserAt: thread.lastUserAt ?? thread.startedAt,
      repos: repos.of(thread.slug),
      helpers: store
        .helpers(thread.agentId)
        .map(({ title, kind, state }) => ({ title, kind, state })),
      waits: this.waits.of(thread.agentId).map(({ reason, deadline }) => ({ reason, deadline })),
      pausedUntil: store.state.paused[thread.agentId] ?? null,
      closing: thread.closing !== null,
      costUsd: store.usage(thread.agentId).reduce((sum, usage) => sum + usage.costUsd, 0),
      round: this.openRound(thread.agentId),
    }));
  }

  /** Sends a message to an open thread without an interruption of its turn. */
  async tell(agentId: string, text: string): Promise<void> {
    await this.o.paseo.agents.ref(agentId).send(text, { activeTurnBehavior: "queue" });
  }

  // ---- Questions ------------------------------------------------------------

  /** Shows a round of questions to the user. The answers come later as a message. */
  async ask(agentId: string, questions: Question[]): Promise<string> {
    const { store } = this.o;
    if (this.thread(agentId).closing)
      throw new Error("The close check runs. Wait for its result before you ask");
    if (!(await this.o.settings()).questionCards)
      return "Question cards are off. Write the questions in your last message, and end your turn.";
    if (store.state.rounds[agentId]?.answer)
      throw new Error("The user answered your last questions. End your turn to get the answers");
    const replaced = this.openRound(agentId)?.questions.length ?? 0;
    store.state.rounds[agentId] = {
      id: randomUUID(),
      questions: questions.map(matchChoice),
      answer: null,
    };
    store.save();
    return [
      "The user sees the questions on a card. End your turn now, and do not repeat the questions.",
      "The answers come as the next message of the user.",
      ...(replaced > 0
        ? [`This card replaced your card with ${replaced} open question(s). They have no answer.`]
        : []),
    ].join(" ");
  }

  /** Sends the answers of the card. The first answer to a round is the only one. */
  async answer(agentId: string, roundId: string, answers: (string | null)[]): Promise<void> {
    const { store } = this.o;
    const round = store.state.rounds[agentId];
    if (round?.id !== roundId || round.answer !== null)
      throw new Error("These questions already have an answer");
    round.answer = answerText(round.questions, answers);
    this.thread(agentId).lastUserAt = new Date().toISOString();
    store.save();
    await this.sendAnswer(agentId);
  }

  /** Records that the user wrote in the chat. That also answers an open card. */
  userWrote(agentId: string, now = new Date()): void {
    const thread = this.o.store.state.threads[agentId];
    if (!thread) return;
    thread.lastUserAt = now.toISOString();
    this.o.store.save();
    this.dropRound(agentId);
  }

  /** Removes the card, because the user answers in the chat or closes the thread. */
  dropRound(agentId: string): void {
    if (!this.openRound(agentId)) return;
    delete this.o.store.state.rounds[agentId];
    this.o.store.save();
  }

  private openRound(agentId: string): RoundView | null {
    const round = this.o.store.state.rounds[agentId];
    return round && round.answer === null ? { id: round.id, questions: round.questions } : null;
  }

  // The daemon drops a second message with the same id, so a retry is safe.
  private sendAnswer(agentId: string): Promise<void> {
    return this.exclusive(`round:${agentId}`, async () => {
      const { store, paseo } = this.o;
      const round = store.state.rounds[agentId];
      if (!round || round.answer === null) return;
      await paseo.agents
        .ref(agentId)
        .send(round.answer, { activeTurnBehavior: "queue", messageId: `round-${round.id}` });
      if (store.state.rounds[agentId] === round) delete store.state.rounds[agentId];
      store.save();
    }).catch((error) => console.error("[threads] answers wait:", message(error)));
  }

  /** Waits for an event outside the thread. Its result comes later as a message. */
  async waitFor(agentId: string, input: WaitInput): Promise<string> {
    if (this.thread(agentId).closing)
      throw new Error("The close check runs. Wait for its result before you start a wait");
    return this.waits.start(agentId, input);
  }

  // ---- Close ----------------------------------------------------------------

  /** Checks the repos, and then starts the check for work that is left. */
  close(
    agentId: string,
    result: string,
    { noCi = [], keepItemOpen = false }: { noCi?: string[]; keepItemOpen?: boolean } = {},
  ): Promise<string> {
    return this.exclusive(agentId, async () => {
      const thread = this.thread(agentId);
      const { store, repos, tracker } = this.o;
      if (thread.closing) return "The close check already runs. Its result comes as a message.";
      const states = await repos.inspect(thread.slug, noCi);
      const subtasks =
        thread.item && tracker.enabled && !keepItemOpen
          ? await tracker.openSubtasks(thread.item)
          : [];
      const left = [
        ...(this.openRound(agentId) ? ["The user did not answer your questions"] : []),
        ...(thread.role === "item" && tracker.enabled && !thread.item && !thread.itemChecked
          ? ["Look in the tracker for the item of this work, and call `link_item`"]
          : []),
        ...subtasks.map(({ id, title, status }) => `Subtask ${id} is ${status}: ${title}`),
        ...store
          .helpers(agentId)
          .filter((helper) => helper.state !== "idle")
          .map((helper) => `Helper "${helper.title}" is ${helper.state}`),
        ...this.waits.of(agentId).map(({ id, reason }) => `Wait ${id} runs: ${reason}`),
        ...this.landings(agentId).map(({ repo }) => `The landing of ${repo} runs`),
        ...states.flatMap(({ repo, problems }) => problems.map((text) => `${repo}: ${text}`)),
      ];
      if (left.length > 0)
        return `The thread stays open. This is left:\n${left.map((line) => `- ${line}`).join("\n")}${subtasks.length > 0 ? `\n\n${prompts.SUBTASKS_LEFT}` : ""}`;

      const asks = await this.prompts(agentId);
      const closing: Closing = {
        phase: "checking",
        result,
        commits: commitMap(states),
        helperId: null,
        prompts: asks.length,
        keepItemOpen,
        tracked: false,
        told: false,
      };
      if (thread.role === "research") {
        const findings = repos.findings(thread.slug);
        if (findings) closing.result = `${findings}\n\n---\n\n${result}`;
        closing.phase = "finishing";
        thread.closing = closing;
        store.save();
        void this.finish(agentId);
        return "The thread closes when this turn ends.";
      }
      const prompt = prompts.closeCheckPrompt({
        thread,
        result,
        asks: asks.slice(1).slice(-60),
        commits: closing.commits,
        keepItemOpen,
      });
      try {
        await this.help(agentId, { kind: "check", title: "Close check", prompt }, (helper) => {
          thread.closing = { ...closing, helperId: helper.agentId };
        });
      } catch (error) {
        this.reopen(thread);
        throw error;
      }
      return "The repos and CI are good. The close check now looks for work that is left. End your turn. If all is done, the thread closes. If not, you get a message.";
    });
  }

  async closeWithLastAnswer(agentId: string): Promise<string> {
    return this.close(agentId, (await this.lastText(agentId)) || "No findings");
  }

  private async prompts(agentId: string): Promise<string[]> {
    const listed = await this.o.paseo.agents.ref(agentId).timeline.listPrompts();
    return listed.prompts.map((prompt) => prompt.preview);
  }

  private reopen(thread: Thread): void {
    thread.closing = null;
    this.o.store.save();
  }

  private async stayOpen(thread: Thread, reason: string): Promise<void> {
    this.reopen(thread);
    await this.tell(thread.agentId, `The thread stays open. ${reason}`);
  }

  private async afterCloseCheck(thread: Thread, report: string, failed: boolean): Promise<void> {
    if (failed || !prompts.mayClose(report))
      return this.stayOpen(
        thread,
        `The close check says:\n\n${report || "The check failed. Try again."}\n\nDo what is left, or ask the user. Then close again.`,
      );
    thread.closing!.phase = "finishing";
    this.o.store.save();
    await this.finish(thread.agentId);
  }

  // Each step can fail or stop with the daemon. The next tick then continues it.
  private finish(agentId: string): Promise<void> {
    return this.exclusive(`finish:${agentId}`, async () => {
      const { store, repos, tracker, paseo, notify } = this.o;
      const thread = store.state.threads[agentId];
      const closing = thread?.closing;
      if (!thread || closing?.phase !== "finishing") return;
      const agent = paseo.agents.ref(agentId);
      await agent.refresh();
      // The turn that asked for the close, or a new request, still runs.
      if (agent.status === "running" || agent.status === "initializing") return;
      if ((await this.prompts(agentId)).length > closing.prompts)
        return this.stayOpen(
          thread,
          "A new message came during the close check. Handle it, and then close again.",
        );
      // The work can have changed while the check ran.
      const unsaved = await repos.unsaved(thread.slug);
      if (unsaved.length > 0)
        return this.stayOpen(thread, `New work is not saved: ${unsaved.join("; ")}`);
      if (thread.item && !closing.tracked) {
        try {
          await tracker.cost(thread.item, thread.slug, store.usage(agentId));
          await tracker.finish(
            thread.item,
            closing.result,
            closing.commits,
            closing.keepItemOpen ? "ready" : "done",
          );
        } catch (error) {
          return this.stayOpen(thread, message(error));
        }
        closing.tracked = true;
        store.save();
      }
      const parent = store.state.threads[thread.parentAgentId ?? ""];
      if (parent && !closing.told) {
        await this.tell(
          parent.agentId,
          `The thread "${thread.title}"${thread.item ? ` (${thread.item})` : ""} closed. Its result:\n\n${closing.result}`,
        );
        closing.told = true;
        store.save();
      }
      const archived = await paseo.workspaces.archive(thread.workspaceId, { force: true });
      if (!archived.archivedAt)
        throw new Error(`Archive of ${thread.slug} failed: ${archived.error}`);
      // The findings of a research thread can be the only copy.
      await repos.remove(thread.slug, { scratch: thread.role !== "research" });
      store.forget(agentId);
      await notify({
        title: `Closed: ${thread.title}`,
        body: prompts.clip(closing.result, 300) || "Done",
      });
    }).catch((error) => console.error(`[threads] close of ${agentId} waits:`, message(error)));
  }

  /** The user can archive a thread in the app. This says what they would lose. */
  async archiveWarnings(workspaceId: string): Promise<string[]> {
    const thread = this.byWorkspace(workspaceId);
    return thread ? this.o.repos.unsaved(thread.slug) : [];
  }

  /** Cleans up after an archive in the app. Unsaved work stays on the disk. */
  async archived(workspaceId: string): Promise<void> {
    const thread = this.byWorkspace(workspaceId);
    // A normal close does its own cleanup.
    if (!thread || thread.closing?.phase === "finishing") return;
    for (const helper of this.o.store.helpers(thread.agentId))
      if (helper.begun || helper.state === "running")
        await this.o.paseo.agents
          .ref(helper.agentId)
          .archive()
          .catch(() => {});
    this.o.store.forget(thread.agentId);
    await this.o.repos.remove(thread.slug, { scratch: false });
    await this.dispatch();
  }

  // ---- Landing --------------------------------------------------------------

  /** Starts the push of a repo. The result comes to the thread as a message. */
  async land(
    agentId: string,
    repo: string,
    { liveCheck = "", deadlineMinutes = 60 }: { liveCheck?: string; deadlineMinutes?: number } = {},
  ): Promise<string> {
    const { store, repos, merge } = this.o;
    if (liveCheck && merge !== "push")
      throw new Error("A live check needs the merge. Land without it, and use wait_for later");
    const thread = this.thread(agentId);
    const key = `${agentId}/${repo}`;
    const check = () => {
      if (thread.closing) throw new Error("The close check runs. Wait for its result");
      if (store.state.landings[key])
        throw new Error(`The landing of ${repo} already runs. Its result comes as a message`);
      const cwd = `${repos.folder(thread.slug)}/${repo}`;
      const busy = store
        .helpers(agentId)
        .find(
          ({ kind, cwd: at, state }) =>
            (kind === "worker" || kind === "build") && at === cwd && state !== "idle",
        );
      if (busy) throw new Error(`The helper "${busy.title}" still changes ${repo}`);
    };
    if (!repos.of(thread.slug).includes(repo))
      throw new Error(`This thread has no worktree of "${repo}". Call add_repo first.`);
    check();
    const problem = await repos.landProblem(thread.slug, repo);
    if (problem) throw new Error(problem);
    // A second call can come while the first one reads the repo.
    check();
    store.state.landings[key] = {
      id: randomUUID(),
      thread: agentId,
      repo,
      phase: "running",
      helperId: null,
      head: null,
      tries: 0,
      moves: 0,
      fixes: [],
      liveCheck,
      deadlineMinutes,
      outcome: null,
    };
    store.save();
    void this.advance(key);
    return `The landing of ${repo} runs. End your turn, and do not change the worktree. ${merge === "push" ? "The result comes as one message, after the push and the end of CI." : "The result comes as a message."}`;
  }

  private landings(agentId: string): Landing[] {
    return Object.values(this.o.store.state.landings).filter(({ thread }) => thread === agentId);
  }

  // A daemon stop can end this at each step. The next tick then starts it again.
  private async advance(key: string): Promise<void> {
    const landing = this.o.store.state.landings[key];
    if (!landing || this.landing.has(key)) return;
    this.landing.add(key);
    try {
      // Two threads that land the same repo would make each other start again.
      await this.exclusive(`land:${landing.repo}`, () => this.landSteps(key, landing));
    } catch (error) {
      await this.endLanding(
        key,
        landing,
        `The landing of ${landing.repo} failed: ${message(error)}`,
      );
    } finally {
      this.landing.delete(key);
    }
  }

  private async landSteps(key: string, landing: Landing): Promise<void> {
    const { store, repos, merge } = this.o;
    const { repo } = landing;
    // An archive or a stop removes the record, and then nothing may be pushed.
    const live = () => store.state.landings[key] === landing && landing.phase === "running";
    while (live() && !landing.outcome) {
      const { slug, request } = this.thread(landing.thread);
      let step = await repos.update(slug, repo, merge);
      if (step.kind === "ok" && live()) step = await repos.check(slug, repo);
      if (!live()) return;
      if (step.kind === "ok") {
        step = await repos.publish(slug, repo, merge, step.sha);
        if (step.kind === "ok") {
          const text = landedText(landing, merge, step.sha);
          if (merge !== "push") return this.endLanding(key, landing, text);
          return this.followLanding(key, landing, step.sha, text);
        }
      }
      if (step.kind === "stop")
        return this.endLanding(
          key,
          landing,
          `The landing of ${repo} stopped, and nothing was pushed. ${step.text}`,
        );
      if (step.kind === "moved") {
        landing.moves += 1;
        store.save();
        if (landing.moves <= MOVES) continue;
        return this.endLanding(
          key,
          landing,
          `The landing of ${repo} stopped, because the branch moved ${landing.moves} times. Nothing was pushed. Try again later.\n\n${step.text}`,
        );
      }
      if (landing.tries >= FIX_TRIES)
        return this.endLanding(
          key,
          landing,
          `The landing of ${repo} stopped after ${FIX_TRIES} repairs, and nothing was pushed. ${this.askUser()}\n\nWhat is still wrong:\n\n${step.text}\n\nThe repairs:\n\n${landing.fixes.join("\n\n---\n\n")}`,
        );
      const { kind, text } = step;
      const prompt = prompts.fixPrompt({ kind, text, request, fixes: landing.fixes });
      const title = kind === "conflict" ? `Conflict in ${repo}` : `Hook of ${repo}`;
      const head = kind === "check" ? await repos.head(slug, repo) : null;
      if (!live()) return;
      await this.help(landing.thread, { kind: "fix", title, prompt, repo }, (helper) => {
        Object.assign(landing, { phase: "fixing", helperId: helper.agentId, head });
        landing.tries += 1;
      });
      return;
    }
  }

  // One save moves the record, so a restart has the landing or its wait.
  private followLanding(key: string, landing: Landing, sha: string, intro: string): void {
    const { store } = this.o;
    if (store.state.landings[key] !== landing) return;
    const { repo, thread, liveCheck: command = "", deadlineMinutes = 60 } = landing;
    delete store.state.landings[key];
    this.waits.follow(
      thread,
      { repo, sha, intro, landedAt: new Date().toISOString() },
      { command, deadlineMinutes },
    );
  }

  private async afterFix(
    key: string,
    landing: Landing,
    report: string,
    failure: string | null,
  ): Promise<void> {
    const { store, repos } = this.o;
    const { repo } = landing;
    const { slug } = this.thread(landing.thread);
    // A repair that broke off can still be complete. The next check shows it.
    const verdict = failure === null ? prompts.fixVerdict(report) : "DONE";
    const text = report || (failure ?? "");
    if (verdict === "ASK")
      return this.endLanding(
        key,
        landing,
        `The landing of ${repo} needs a decision, and nothing was pushed. ${this.askUser()}\n\n${text}`,
      );
    const weak = landing.head ? await repos.weakened(slug, repo, landing.head) : [];
    if (verdict === "REVIEW" || weak.length > 0)
      return this.endLanding(
        key,
        landing,
        `A repair changed the work in ${repo}, and nothing was pushed. Start a \`review\` helper on the repair. If it is good, call \`land\` again.${weak.length > 0 ? `\n\nThe repair changed tests or checks. Make sure that it did not make them weaker:\n${weak.map((line) => `- ${line}`).join("\n")}` : ""}\n\n${text}`,
      );
    landing.fixes.push(prompts.clip(text, 1500));
    Object.assign(landing, { phase: "running", helperId: null, head: null });
    store.save();
    void this.advance(key);
  }

  private askUser(): string {
    return "Ask the user what to do, with the options and your recommendation. Use `ask_user` if you have it. Then do what they say, and call `land` again.";
  }

  private async endLanding(key: string, landing: Landing, outcome: string): Promise<void> {
    if (this.o.store.state.landings[key] !== landing) return;
    landing.outcome = outcome;
    this.o.store.save();
    await this.sendLanding(key);
  }

  // The daemon drops a second message with the same id, so a retry is safe.
  private sendLanding(key: string): Promise<void> {
    return this.exclusive(`landed:${key}`, async () => {
      const { store, paseo } = this.o;
      const landing = store.state.landings[key];
      if (!landing?.outcome) return;
      await paseo.agents
        .ref(landing.thread)
        .send(landing.outcome, { activeTurnBehavior: "queue", messageId: `land-${landing.id}` });
      if (store.state.landings[key] === landing) delete store.state.landings[key];
      store.save();
    }).catch((error) => console.error("[threads] landing result waits:", message(error)));
  }

  private async resumeLandings(): Promise<void> {
    const { store } = this.o;
    for (const [key, landing] of Object.entries(store.state.landings)) {
      if (landing.outcome) {
        await this.sendLanding(key);
        continue;
      }
      if (landing.phase === "fixing" && !store.state.helpers[landing.helperId ?? ""]) {
        landing.phase = "running";
        store.save();
      }
      // A check can take many minutes, so the tick does not wait for it.
      if (landing.phase === "running") void this.advance(key);
    }
  }

  // ---- Helpers --------------------------------------------------------------

  /** Queues a subagent of the thread. Its report comes to the thread as a message. */
  async help(
    threadId: string,
    input: { kind: HelperKind; title: string; prompt: string; repo?: string; profile?: string },
    beforeStart?: (helper: Helper) => void,
  ): Promise<Helper> {
    const thread = this.thread(threadId);
    const { store, repos } = this.o;
    if (input.repo && !repos.of(thread.slug).includes(input.repo))
      throw new Error(`This thread has no worktree of "${input.repo}". Call add_repo first.`);
    if (input.kind === "worker") {
      if (!input.repo) throw new Error("A worker needs the repo that it changes");
      const cwd = `${repos.folder(thread.slug)}/${input.repo}`;
      const other = store
        .helpers(threadId)
        .find((helper) => helper.kind === "worker" && helper.cwd === cwd);
      if (other)
        throw new Error(
          `The worker "${other.title}" (${other.agentId}) already has ${input.repo}. Use tell_helper, or stop_helper first.`,
        );
    }
    const profile = await this.profile(input.kind, input.profile);
    const folder = repos.folder(thread.slug);
    const helper: Helper = {
      agentId: randomUUID(),
      thread: threadId,
      kind: input.kind,
      title: input.title.slice(0, 70),
      prompt: prompts.helperPrompt(input.kind, input.prompt, folder),
      cwd: input.repo ? `${folder}/${input.repo}` : folder,
      profile: profile.id,
      provider: profile.provider,
      state: "queued",
      queuedAt: Date.now(),
      idleSeen: 0,
      report: null,
    };
    store.state.helpers[helper.agentId] = helper;
    beforeStart?.(helper);
    store.save();
    await this.dispatch();
    return helper;
  }

  /** Shows what each helper of the thread does now. */
  async helpers(threadId: string) {
    this.thread(threadId);
    const { store } = this.o;
    return Promise.all(
      store.helpers(threadId).map(async (helper) => ({
        id: helper.agentId,
        title: helper.title,
        kind: helper.kind,
        state: store.state.paused[helper.agentId] ? "paused" : helper.state,
        folder: helper.cwd,
        minutes: Math.round((Date.now() - (helper.startedAt ?? helper.queuedAt)) / 60_000),
        waitingMessages: helper.messages?.length ?? 0,
        lastText: helper.begun
          ? prompts.clip(await this.lastText(helper.agentId).catch(() => ""), 600)
          : "",
      })),
    );
  }

  private helper(threadId: string, id: string): Helper {
    const helper = this.o.store.state.helpers[id];
    if (helper?.thread !== threadId)
      throw new Error("This thread has no such helper. See list_helpers.");
    return helper;
  }

  /** Gives a worker its next message. A worker that runs gets it after its turn. */
  async tellHelper(threadId: string, id: string, text: string): Promise<string> {
    const helper = this.helper(threadId, id);
    if (helper.kind !== "worker")
      throw new Error("Only a worker takes messages. Another helper reports one time and ends.");
    (helper.messages ??= []).push(text);
    if (helper.state === "idle") this.queue(helper);
    this.o.store.save();
    await this.dispatch();
    return helper.state === "running"
      ? "The worker has the message, or gets it when its turn ends. Its report comes as a message."
      : "The worker waits for a free place. Its report comes as a message.";
  }

  async stopHelper(threadId: string, id: string): Promise<void> {
    const helper = this.helper(threadId, id);
    if (this.thread(threadId).closing?.helperId === id)
      throw new Error("The close check runs. Wait for its result");
    const { store, paseo } = this.o;
    for (const [key, landing] of Object.entries(store.state.landings))
      if (landing.helperId === id) delete store.state.landings[key];
    delete store.state.helpers[id];
    delete store.state.paused[id];
    store.save();
    if (helper.begun) await paseo.agents.ref(id).archive();
    await this.dispatch();
  }

  private queue(helper: Helper): void {
    helper.state = "queued";
    helper.queuedAt = Date.now();
    helper.idleSeen = 0;
  }

  /** Starts the queued helpers that have room, the oldest first. */
  async dispatch(): Promise<void> {
    const { store } = this.o;
    const settings = await this.o.settings();
    const now = Date.now();
    const lane = (helper: Helper) => (helper.provider === "local" ? "local" : "paid");
    const room = { local: settings.localHelpers, paid: settings.paidHelpers };
    for (const helper of store.helpers()) if (helper.state === "running") room[lane(helper)] -= 1;
    const queued = store
      .helpers()
      .filter((helper) => helper.state === "queued" && !this.starting.has(helper.agentId))
      .filter((helper) => !(Date.parse(store.state.paused[helper.agentId] ?? "") > now))
      .sort((a, b) => a.queuedAt - b.queuedAt);
    const starts: Promise<void>[] = [];
    for (const helper of queued) {
      if (room[lane(helper)] <= 0) continue;
      room[lane(helper)] -= 1;
      // The slot is taken before the first await, so no other pass takes it too.
      helper.state = "running";
      helper.startedAt = now;
      this.starting.add(helper.agentId);
      starts.push(this.start(helper).finally(() => this.starting.delete(helper.agentId)));
    }
    store.save();
    await Promise.all(starts);
  }

  private async start(helper: Helper): Promise<void> {
    const thread = this.o.store.state.threads[helper.thread];
    if (!thread) return;
    const messages = helper.messages ?? [];
    helper.messages = [];
    try {
      if (helper.begun) {
        this.o.store.save();
        return await this.tell(helper.agentId, messages.join("\n\n---\n\n"));
      }
      const profile = await this.profile(helper.kind, helper.profile);
      await this.o.paseo.workspaces.ref(thread.workspaceId).agents.create({
        agentId: helper.agentId,
        config: agentConfig(profile),
        title: helper.title,
        prompt: [`Work in ${helper.cwd}.`, helper.prompt, ...messages].join("\n\n"),
        // The parent lists it as a subagent. The background flag would hide it there.
        parent: helper.thread,
        labels: { "thread-helper": helper.kind },
      });
      helper.begun = true;
      this.o.store.save();
      // A stop during the start found no agent to end.
      if (!this.o.store.state.helpers[helper.agentId])
        await this.o.paseo.agents.ref(helper.agentId).archive();
    } catch (error) {
      await this.helperDone(helper, "", message(error));
    }
  }

  private async helperDone(helper: Helper, text: string, failure: string | null): Promise<void> {
    if (helper.state === "done") return;
    // A new message to a worker replaces the report of the turn before it.
    if (helper.messages?.length && failure === null) {
      this.queue(helper);
      this.o.store.save();
      return this.dispatch();
    }
    helper.state = "done";
    helper.report = { text, failure };
    delete this.o.store.state.paused[helper.agentId];
    this.o.store.save();
    await this.deliver(helper);
    await this.dispatch();
  }

  // The record goes only after the thread has the report.
  private deliver(helper: Helper): Promise<void> {
    return this.exclusive(`report:${helper.agentId}`, async () => {
      const { store, paseo } = this.o;
      const thread = store.state.threads[helper.thread];
      if (!store.state.helpers[helper.agentId] || !helper.report) return;
      const { text, failure } = helper.report;
      const [key, landing] =
        Object.entries(store.state.landings).find(
          ([, { helperId }]) => helperId === helper.agentId,
        ) ?? [];
      if (key && landing) await this.afterFix(key, landing, text, failure);
      else if (thread?.closing?.helperId === helper.agentId)
        await this.afterCloseCheck(thread, text || (failure ?? ""), failure !== null);
      else if (thread) await this.tell(thread.agentId, prompts.helperReport(helper, text, failure));
      if (helper.kind === "worker") {
        helper.report = null;
        helper.state = "idle";
        if (helper.messages?.length) this.queue(helper);
        return store.save();
      }
      delete store.state.helpers[helper.agentId];
      store.save();
      await paseo.agents
        .ref(helper.agentId)
        .archive()
        .catch(() => {});
    }).catch((error) => console.error("[threads] report waits:", message(error)));
  }

  // ---- Turns, limits and restarts -------------------------------------------

  /** Handles the end of a turn of a thread or a helper. Ignores other agents. */
  turnEnded(agentId: string, outcome: Outcome): Promise<void> {
    const { store } = this.o;
    const helper = store.state.helpers[agentId];
    const thread = store.state.threads[agentId];
    if (!helper && !thread) return Promise.resolve();
    return this.exclusive(`turn:${agentId}`, async () => {
      await this.recordUsage(thread?.agentId ?? helper.thread, agentId);
      const text = await this.lastText(agentId);
      const until = this.limit(text, outcome, helper?.provider);
      if (until) {
        store.state.paused[agentId] = until.toISOString();
        store.save();
        return;
      }
      if (store.state.paused[agentId]) {
        delete store.state.paused[agentId];
        store.save();
      }
      if (thread) {
        await this.nameFromFindings(thread);
        return this.finish(agentId);
      }
      // Claude Code starts a new turn when its background commands end.
      if (outcome.kind === "completed" && (await this.busy(agentId))) return;
      const failure =
        outcome.kind === "failed"
          ? outcome.error.message
          : outcome.kind === "canceled"
            ? "It was stopped"
            : null;
      await this.helperDone(helper, text, failure);
    });
  }

  /** Continues what waited for a limit, and finds helpers whose end was missed. */
  async tick(now = new Date()): Promise<void> {
    const { store, paseo } = this.o;
    for (const [agentId, until] of Object.entries(store.state.paused)) {
      if (Date.parse(until) > now.getTime()) continue;
      delete store.state.paused[agentId];
      const waiting = store.state.helpers[agentId];
      // The time in the pause does not count against the limit of a helper.
      if (waiting) waiting.startedAt = now.getTime();
      store.save();
      try {
        await this.tell(agentId, prompts.LIMIT_PROMPT);
      } catch (error) {
        console.error("[threads] resume failed:", error);
        store.state.paused[agentId] = new Date(now.getTime() + 5 * 60_000).toISOString();
        store.save();
      }
    }
    for (const agentId of Object.keys(store.state.rounds)) await this.sendAnswer(agentId);
    await this.resumeLandings();
    for (const helper of store.helpers()) {
      if (helper.state === "done") {
        await this.deliver(helper);
        continue;
      }
      if (helper.state !== "running" || this.starting.has(helper.agentId)) continue;
      if (store.state.paused[helper.agentId]) continue;
      const found = await paseo.agents
        .ref(helper.agentId)
        .refresh()
        .catch(() => null);
      const expired = now.getTime() - (helper.startedAt ?? helper.queuedAt) > HELPER_LIMIT_MS;
      const active = found && (await this.busy(helper.agentId));
      helper.idleSeen = active && !expired ? 0 : helper.idleSeen + 1;
      if (helper.idleSeen < IDLE_READINGS) continue;
      const text = found ? await this.lastText(helper.agentId) : "";
      await this.helperDone(helper, text, text ? null : "It ended without a report");
    }
    for (const thread of store.threads()) {
      if (!thread.closing) continue;
      if (thread.closing.phase === "finishing") await this.finish(thread.agentId);
      else if (!store.state.helpers[thread.closing.helperId ?? ""])
        await this.stayOpen(thread, "The close check was interrupted. Close again.");
    }
    await this.dispatch();
  }

  private async busy(agentId: string): Promise<boolean> {
    const agent = this.o.paseo.agents.ref(agentId);
    await agent.refresh();
    const work = agent.current()?.backgroundWork;
    return (
      agent.status === "running" ||
      agent.status === "initializing" ||
      (work?.runningCount ?? work?.count ?? 0) > 0
    );
  }

  private limit(text: string, outcome: Outcome, provider?: string): Date | null {
    if (outcome.kind === "canceled" || provider === "local") return null;
    const now = new Date();
    const failure = outcome.kind === "failed" ? limitResume(outcome.error.message, now) : null;
    return failure ?? limitResume(text, now);
  }

  private async recordUsage(threadId: string, agentId: string): Promise<void> {
    const { store, paseo } = this.o;
    try {
      const agent = paseo.agents.ref(agentId);
      await agent.refresh();
      if (!agent.provider || !agent.lastUsage) return;
      addUsage(store.state, threadId, agentId, {
        provider: agent.provider,
        model: agent.model,
        ...agent.lastUsage,
      });
      store.save();
    } catch (error) {
      console.error("[threads] usage read failed:", error);
    }
  }

  private async lastText(agentId: string): Promise<string> {
    const page = await this.o.paseo.agents
      .ref(agentId)
      .timeline.refetch({ direction: "tail", limit: 60 });
    const entries = page.entries as { item: { type: string; text?: unknown } }[];
    return finalText(entries.map((entry) => entry.item));
  }

  // ---- Parts ----------------------------------------------------------------

  private byWorkspace(workspaceId: string): Thread | undefined {
    return this.o.store.threads().find((thread) => thread.workspaceId === workspaceId);
  }

  private freeSlug(title: string): string {
    const base =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .slice(0, 40)
        .replace(/^-+|-+$/g, "") || "thread";
    const used = new Set(this.o.store.threads().map((thread) => thread.slug));
    let slug = base;
    for (let n = 2; used.has(slug) || this.o.repos.taken(slug); n += 1) slug = `${base}-${n}`;
    return slug;
  }

  // An instance keeps only the profiles of the providers that it has.
  private async profile(work: Work, wanted?: string): Promise<Profile> {
    const settings = await this.o.settings();
    const { config } = await this.o.paseo.config.get();
    const profiles = config.agentProfiles ?? [];
    const find = (id: string) => profiles.find((profile) => profile.id === id && profile.model);
    if (wanted && !find(wanted))
      throw new Error(
        `There is no profile "${wanted}". Use one of: ${profiles.map((p) => p.id).join(", ")}`,
      );
    const found = find(wanted ?? settings.models[work]) ?? find(settings.fallback);
    if (!found?.model)
      throw new Error(`No agent profile "${settings.models[work]}" or "${settings.fallback}"`);
    return {
      id: found.id,
      provider: found.provider,
      model: found.model,
      thinkingOptionId: found.thinkingOptionId,
    };
  }

  private exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(key) ?? Promise.resolve()).then(work, work);
    this.chains.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }
}

// The agents run in a container and in worktrees, so tools need no approval.
function agentConfig(profile: Profile) {
  return {
    provider: `${profile.provider}/${profile.model}`,
    // Antigravity has other modes, and its default already has full access.
    ...(profile.provider === "antigravity" ? {} : { modeId: "bypassPermissions" }),
    ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
  };
}

const TITLE_LENGTH = 40;

// The sidebar cuts a longer title, so drop whole words here.
function shortTitle(title: string): string {
  const clean = title.replace(/\s+/g, " ").trim();
  if (clean.length <= TITLE_LENGTH) return clean;
  const cut = clean.slice(0, TITLE_LENGTH + 1);
  return cut.slice(0, cut.lastIndexOf(" ") > 0 ? cut.lastIndexOf(" ") : TITLE_LENGTH);
}

function landedText(landing: Landing, merge: prompts.MergePolicy, sha: string): string {
  const { repo, fixes } = landing;
  const next =
    merge === "push"
      ? "It is on the default branch."
      : "The branch of the thread is pushed. Open a pull request, if there is none.";
  return `${repo} landed at ${sha.slice(0, 10)}. ${next}${fixes.length > 0 ? `\n\nThe landing made these repairs:\n\n${fixes.join("\n\n---\n\n")}` : ""}`;
}

function commitMap(states: RepoState[]): Record<string, string[]> {
  return Object.fromEntries(states.map(({ repo, commits }) => [repo, commits]));
}

/** Joins the text that the agent wrote after its last tool call. */
export function finalText(items: { type: string; text?: unknown }[]): string {
  const parts: string[] = [];
  for (const item of items.toReversed()) {
    if (item.type === "assistant_message") parts.unshift(String(item.text ?? ""));
    else if (parts.length > 0 || item.type === "user_message") break;
  }
  return parts.join("").trim();
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
