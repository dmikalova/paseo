import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { helperKinds, questionSchema, roles, type Role } from "../shared/contracts.ts";
import type { Engine } from "./engine.ts";
import type { Repos } from "./repos.ts";
import { takeShots } from "./shots.ts";

/** The tools of a thread. A research thread cannot change repos or start work. */
export function threadTools(
  engine: Engine,
  repos: Repos,
  { role, cards }: { role: Role; cards: boolean },
): AgentToolDefinition[] {
  const ask = defineAgentTool({
    name: "ask_user",
    title: "Ask the user",
    description:
      "Ask the user a round of questions on a card, each with your recommended answer. It returns at once: end your turn after it. The answers come as the next message of the user. If the user writes in the chat instead, the card goes away. A round can be one question. A new round replaces an open one, so put all the questions of a round in one call.",
    input: z.object({ questions: z.array(questionSchema).min(1).max(12) }),
    execute: async ({ questions }, { agent }) => ({ text: await engine.ask(agent.id, questions) }),
  });
  const name = defineAgentTool({
    name: "name_thread",
    title: "Name this thread",
    description:
      "Set the title of this thread in the sidebar, so that the user sees at a glance what it is for. Call it at the start, and again only if the purpose of the thread changes.",
    input: z.object({
      title: z
        .string()
        .trim()
        .min(1)
        .describe(
          'The subject in 2 to 5 words, at most 40 characters, such as "Cloudflare migration" or "Faster deck search". No full sentence, and no item number.',
        ),
    }),
    execute: async ({ title }, { agent }) => ({
      text: `The title is "${await engine.name(agent.id, title)}".`,
    }),
  });
  const close = defineAgentTool({
    name: "close_thread",
    title: "Close this thread",
    description:
      "Close this thread when all its work is merged, live and proved. It checks the repos, CI and the open requests first, and says what is left. After it says that the check runs, end your turn.",
    input: z.object({
      result: z
        .string()
        .min(1)
        .describe("What changed, how it was proved, and what the reader must know. Markdown."),
      no_ci: z
        .array(z.string())
        .default([])
        .describe("Repos where no CI workflow applies to the last commit"),
      keep_item_open: z
        .boolean()
        .default(false)
        .describe(
          "Set the item back to ready, for a later thread. Only if the user said to stop before the item is complete",
        ),
    }),
    execute: async ({ result, no_ci, keep_item_open }, { agent }) => ({
      text: await engine.close(agent.id, result, { noCi: no_ci, keepItemOpen: keep_item_open }),
    }),
  });
  const tellParent = defineAgentTool({
    name: "tell_parent",
    title: "Tell the parent thread",
    description:
      "Send a message to the thread that opened this one. Use it for findings that change the plan of the parent. The close result goes to the parent without this tool.",
    input: z.object({ message: z.string().min(1) }),
    async execute({ message }, { agent }) {
      const thread = engine.thread(agent.id);
      if (!thread.parentAgentId) return { text: "This thread has no parent.", isError: true };
      await engine.tell(thread.parentAgentId, `Message from "${thread.title}":\n\n${message}`);
      return { text: "Sent." };
    },
  });
  const shared = [name, ...(cards ? [ask] : []), tellParent, close];
  if (role === "research") return shared;
  const link = defineAgentTool({
    name: "link_item",
    title: "Link the tracker item",
    description:
      "Link this thread to the tracker item that it works on. The close then adds the result, the commits and the cost, and sets the item to done if no subtask is open. If the thread does only a part of the item, link it and split the item into subtasks. A second call replaces the link, and `none` removes it.",
    input: z.object({
      item: z
        .string()
        .describe('The item, such as "T-12", or "none" if you looked and no item matches'),
    }),
    execute: async ({ item }, { agent }) => ({ text: await engine.link(agent.id, item) }),
  });

  return [
    defineAgentTool({
      name: "add_repo",
      title: "Add a repo",
      description:
        "Get a git worktree of a repo in this thread's folder. Call it before the first change to a repo. A second call returns the same worktree.",
      input: z.object({
        repo: z
          .string()
          .describe('The repo name, such as "den", or "owner/repo" if it has no clone'),
      }),
      async execute({ repo }, { agent }) {
        const thread = engine.thread(agent.id);
        const { path, created, problem } = await repos.add(thread.slug, repo);
        return {
          text: created
            ? `Made ${path} from the remote default branch, on the branch thread/${thread.slug}.${problem ? `\n${problem}` : ""}`
            : `The worktree is already at ${path}.`,
        };
      },
    }),
    defineAgentTool({
      name: "land",
      title: "Land a repo",
      description:
        "Push the commits of a repo. It rebases on the remote default branch, runs the full pre-commit hook, and pushes. A helper repairs a conflict or a failed hook, up to 3 times. Build and commit all the pieces of the request, and review them together, before the first call. On an instance that pushes to the default branch, it then follows CI with its deploy jobs, and the live check if you give one. It returns at once: end your turn, and do not change the worktree until the result comes as a message. It is the only way to push.",
      input: z.object({
        repo: z.string().describe("The worktree to push, such as den"),
        live_check: z
          .string()
          .trim()
          .default("")
          .describe(
            "A bash command that proves that the new version is live, such as a curl of the page with a grep for the new text. It runs after CI ends well, until it exits 0 or the deadline comes. It only reads, ends in less than 60 seconds, and must fail on the old version. Give one if the deploy continues after CI, such as on den. Without it, you get the message when CI ends.",
          ),
        deadline_minutes: z
          .number()
          .int()
          .min(5)
          .max(20_160)
          .default(60)
          .describe("When to stop and tell you, from the push. CI and the live check share it"),
      }),
      execute: async ({ repo, live_check, deadline_minutes }, { agent }) => ({
        text: await engine.land(agent.id, repo, {
          liveCheck: live_check,
          deadlineMinutes: deadline_minutes,
        }),
      }),
    }),
    defineAgentTool({
      name: "screenshots",
      title: "Check and show pages",
      description:
        "Open pages on a phone and on a desktop. Each stage reports HTTP errors, failed requests, script and console errors, and a page that is wider than the screen. check: only the report, such as after a deploy. before and after: also show the user how a change looks. Call before, change the page, and call after. It returns Markdown pictures with both versions side by side, for your message to the user. It matches pages by their path, so before can be the live site and after a local server.",
      input: z.object({
        stage: z.enum(["check", "before", "after"]),
        urls: z
          .array(z.url({ protocol: /^https?$/ }))
          .min(1)
          .max(6),
        sign_in: z
          .url({ protocol: /^https?$/, hostname: /^(?:[a-z0-9-]+\.)*localhost$|^127\.0\.0\.1$/ })
          .optional()
          .describe(
            "The page of a local server that signs a test user in, such as http://localhost:8080/dev/sign-in. It opens first, and the other pages keep its session",
          ),
        dark: z.boolean().default(false).describe("Use the dark color scheme"),
        full_page: z
          .boolean()
          .default(false)
          .describe("Take the whole page, not only the first screen"),
      }),
      execute: async ({ stage, urls, sign_in, dark, full_page }, { agent }) => ({
        text: await takeShots(repos.folder(engine.thread(agent.id).slug), {
          stage,
          urls,
          signIn: sign_in,
          dark,
          fullPage: full_page,
        }),
      }),
    }),
    defineAgentTool({
      name: "wait_for",
      title: "Wait for an event",
      description:
        "Wait for something outside this thread: CI, a deploy, a scheduled job, a log line or a review. Paseo runs your check command on a schedule and sends you its output as a message when it exits 0, or at the deadline. It uses no tokens while it waits, and it survives a restart. It runs the check one time now: if that passes, it returns the output and does not wait. End your turn after the call. A thread can have up to 5 waits.",
      input: z.object({
        reason: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe('What you wait for, for the user, such as "the tidy run of 04:00 UTC"'),
        command: z
          .string()
          .trim()
          .min(1)
          .describe(
            "A bash command that only reads. It must end in less than 60 seconds. Exit 0 means that the event happened, also if its result is bad. Any other code means not yet. Print what you need to continue. It starts in the folder of this thread. For CI: gh run view ID -R owner/repo --json status,conclusion --jq '.status + \" \" + .conclusion' | grep ^completed",
          ),
        every_seconds: z.number().int().min(30).max(3600).default(60),
        deadline_minutes: z
          .number()
          .int()
          .min(1)
          .max(20_160)
          .describe("When to stop and tell you. Use the expected time and a margin"),
      }),
      execute: async ({ reason, command, every_seconds, deadline_minutes }, { agent }) => ({
        text: await engine.waitFor(agent.id, {
          reason,
          command,
          everySeconds: every_seconds,
          deadlineMinutes: deadline_minutes,
        }),
      }),
    }),
    defineAgentTool({
      name: "cancel_wait",
      title: "Cancel a wait",
      description: "End a wait of this thread. It sends no message.",
      input: z.object({ id: z.string().describe("The ID that wait_for returned") }),
      async execute({ id }, { agent }) {
        engine.waits.cancel(agent.id, id);
        return { text: "Canceled." };
      },
    }),
    defineAgentTool({
      name: "run_helper",
      title: "Run a helper",
      description:
        "Give scoped work to a background agent with its own context. Its report comes to you later as a message, so do not poll. worker: one part of the work in one repo, on a strong model. It commits, and it stays for more messages after its report. build: one narrow change on a small model. review: an adversarial bug and security review of all the finished pieces together. Leave out repo if it covers more than one. check: run and verify something. research: answer a question from the web. Do not limit the tools that it can use.",
      input: z.object({
        kind: z.enum(helperKinds),
        title: z.string().min(1).describe("A few words"),
        prompt: z
          .string()
          .min(1)
          .describe("The complete task. The helper sees nothing of this conversation."),
        repo: z.string().optional().describe("The worktree that the helper starts in"),
        profile: z
          .string()
          .optional()
          .describe("Another model profile, only if the default model failed or the user asks"),
      }),
      async execute(input, { agent }) {
        const helper = await engine.help(agent.id, input);
        return {
          text: `The helper is ${helper.state} on ${helper.profile}. Its ID is ${helper.agentId}. Its report comes as a message.`,
        };
      },
    }),
    defineAgentTool({
      name: "list_helpers",
      title: "List your helpers",
      description:
        "Show the helpers of this thread: ID, state, run time and the last text. idle means that a worker reported and waits for a message. Use it when the user asks for the status, or when a report does not come.",
      input: z.object({}),
      execute: async (_input, { agent }) => ({
        structuredContent: { helpers: await engine.helpers(agent.id) },
      }),
    }),
    defineAgentTool({
      name: "tell_helper",
      title: "Tell a worker",
      description:
        "Send a message to a worker of this thread, such as the findings of a review. It continues with its full context, and reports again.",
      input: z.object({ id: z.string(), message: z.string().min(1) }),
      execute: async ({ id, message }, { agent }) => ({
        text: await engine.tellHelper(agent.id, id, message),
      }),
    }),
    defineAgentTool({
      name: "stop_helper",
      title: "Stop a helper",
      description:
        "End a helper of this thread. Its commits and files stay. A stopped helper sends no report. A stop of a fix helper also stops its landing.",
      input: z.object({ id: z.string() }),
      async execute({ id }, { agent }) {
        await engine.stopHelper(agent.id, id);
        return { text: "Stopped." };
      },
    }),
    defineAgentTool({
      name: "open_thread",
      title: "Open a thread",
      description:
        "Open a thread that the user can talk to. Only do it when the user asked for it or picked the item. Its result comes back to you when it closes. item: one piece of work. parent: a project or an initiative. research: one question, on the research model.",
      input: z.object({
        title: z.string().min(1).describe("A few words"),
        request: z
          .string()
          .min(1)
          .describe("What the user wants, with all the context that the new thread needs"),
        role: z.enum(roles).default("item"),
        item: z.string().optional().describe("The tracker item, such as T-12"),
      }),
      async execute(input, { agent }) {
        const thread = await engine.open({ ...input, parentAgentId: agent.id });
        return { text: `Opened the thread "${thread.title}" (${thread.slug}).` };
      },
    }),
    defineAgentTool({
      name: "list_threads",
      title: "List the open threads",
      description: "List all open threads with their items, repos, helpers and cost.",
      input: z.object({}),
      execute: (_input, { agent }) => ({
        structuredContent: engine.list().map((thread) => ({
          ...thread,
          relation:
            thread.agentId === agent.id
              ? "this thread"
              : thread.parentAgentId === agent.id
                ? "child"
                : "other",
        })),
      }),
    }),
    defineAgentTool({
      name: "tell_thread",
      title: "Tell a thread",
      description:
        "Send a message to another open thread, such as a child, or a thread that changes the same repo.",
      input: z.object({ slug: z.string(), message: z.string().min(1) }),
      async execute({ slug, message }, { agent }) {
        const target = engine.list().find((thread) => thread.slug === slug);
        if (!target) return { text: `There is no open thread "${slug}".`, isError: true };
        await engine.tell(
          target.agentId,
          `Message from the thread "${engine.thread(agent.id).title}":\n\n${message}`,
        );
        return { text: "Sent." };
      },
    }),
    // A project thread owns many items, and a close must not finish one of them.
    ...(role === "item" ? [link] : []),
    ...shared,
  ];
}
