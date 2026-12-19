# Spec and plan: split a task list into workstreams

Status: proposed. You choose the options in [Decisions](#decisions) before any build.

## Objective

You paste a list of tasks into the Inbox. The workflow sorts the list into workstreams that make
sense, shows you the split, and starts the work after you approve it. A list item can also go to a
task that is already open, as more work or as steering for that task.

Success looks like this: you paste six loose items, you get one card that says "3 new workstreams,
2 items added to open tasks, 1 item needs a question", you change the split with a note if you
want, and one click starts all of it.

## Feasibility with the current plugin

You cannot do this today. The parts to build it are there, and Paseo itself needs no change.

What happens to a list today:

- `startTask` in [`shared/contracts.ts`](../../plugins/workflow/shared/contracts.ts) takes one
  `request` string. `Engine.start` in [`server/engine.ts`](../../plugins/workflow/server/engine.ts)
  makes one task and one intake agent for it.
- The intake block (`intakeResult` in [`server/result.ts`](../../plugins/workflow/server/result.ts))
  has exactly one `repo`, `tier` and `branch`. So a list becomes one task, one branch and one PR,
  or the intake agent asks you to split it yourself.
- The intake prompt (`intakePrompt` in [`server/prompts.ts`](../../plugins/workflow/server/prompts.ts))
  does not see the open tasks, so it cannot route an item to one of them.

What we can build on:

- Each task is independent. It has its own worktree from `workspaces.create`, its own agents and
  its own state in `~/.paseo/workflow/tasks.json` ([`server/store.ts`](../../plugins/workflow/server/store.ts)).
  Many tasks already run in parallel. So "one workstream = one task" needs no new runtime.
- `Store.create` plus the fields that `afterIntake` sets is everything a sorted task needs. A
  split can make tasks that skip their own intake.
- The `wait` cards and `cardActions` already give approve, note, deny and escalate. A plan card
  already works as "approve, or do it again with a note". A split card can work the same way.
- A note already reaches a running agent with `agents.ref(id).send(...)`, and `pendingNote`
  carries a note to the next stage prompt. `TASK.md` is written by the plugin, is not committed,
  and every stage reads it. So steering an open task is a matter of when to deliver the text.
- The client ([`client/inbox.tsx`](../../plugins/workflow/client/inbox.tsx)) renders any wait
  kind generically from `cardActions`, with the detail as Markdown.

One unknown: what `agents.ref(id).send` does while the agent is in a turn (queue, interrupt or
fail). The plugin never does that today. The recommended design below does not depend on it.

## Decisions

Each decision lists the options, the trade-offs and a recommendation. Pick one per decision.

### D1. How the grouping is decided

| Option | How | For | Against |
| --- | --- | --- | --- |
| **A. Intake splits (recommended)** | The intake agent sees the list, the repos and the open tasks. When the request holds more than one piece of work, it returns a `split` block in place of the single-task block. | Understands meaning, not only lines. Groups items that touch the same code, so sibling branches do not conflict. Can route items to open tasks. Can ask you a question first. One agent, no new stage. A single request that is really steering for an open task works the same way. | Larger intake prompt for every task. The grouping is a judgement, so it can be wrong; the review step (D3) covers that. |
| B. One item, one task | The plugin splits the text on lines or bullets and runs the normal intake once per item. No grouping. | Simple and predictable. No new block. | No grouping at all: related items become separate branches that conflict. N intake agents for N items. Cannot route to open tasks without more work. Not "workstreams that make sense". |
| C. You mark the groups | Blank lines or headings in the list are the workstreams. Intake runs once per group. | You are in full control. Cheap. | You do the grouping, which is the work the request wants to remove. |
| D. Intake per item, then a merge pass | Run intake for each item in parallel, then one cheap agent merges items with the same repo and close summaries. | Per-item intake quality. | Most agents and most cost. Two stages to debug. The merge pass still needs judgement. |

Recommendation: **A**. It is the only option that groups by meaning and also handles the
"add to an open task" case, and it reuses the intake agent, its conversation and its card.

### D2. How workstreams run

| Option | How | For | Against |
| --- | --- | --- | --- |
| **E1. One task per workstream (recommended)** | Each new workstream becomes a normal workflow task with its own worktree, branch, agents and PR. The tasks share a `batchId` so the Inbox can show them together. | No new runtime. Every existing stage, card and action works. Parallel. Small PRs. | Many agents at once (cost, rate limits). Two workstreams in one repo can still conflict at merge; the existing merge-conflict path sends that back to the build agent. |
| E2. E1 plus order | Like E1, and a workstream can name other workstreams it must wait for (`after`). It starts when those are merged, so it branches off a main that already has them. | Handles "do X, then Y on top of X". Fewer merge conflicts. | A new `queued` phase and a start hook when a task finishes. More states to recover after a restart. |
| E3. One task, one PR | The whole list becomes one project-tier task. The plan lists the workstreams as phases. | Almost no engine change: only the prompt. | No parallelism, one big PR, one review for unrelated changes. Not really workstreams. |
| E4. Parent task with children | A new "batch" entity owns child tasks, with its own card, status and roll-up of cost and PRs. | A clear overview. | A second entity in the store, the API and the UI, for a view that a chip and a filter can give. |

Recommendation: **E1 now, E2 as a later phase**. E1 gives working workstreams with the least new
state. Intake already groups items that touch the same code (D1-A), which removes most of the need
for order. Build E2 only if you see real conflicts or real "then" chains. The plan keeps E2 as
Phase 4, which you can cut.

### D3. How you review and edit the split

| Option | How | For | Against |
| --- | --- | --- | --- |
| **R1. Split card with a note (recommended)** | A new `split` wait card shows each workstream as Markdown: new or added, repo, tier, title and the list items it covers. Actions: **Start all**, **Split again with note**, **Close**, **Split again, stronger**, and **Talk**. A note goes back to the same intake agent, which sends a new split. | Same pattern as the plan card. No new UI components. You edit in plain words ("move 3 into the first one", "drop 5", "make 2 a fix"). | One more agent turn per edit. No direct field edits. |
| R2. Structured editor | The card has a row per workstream with an include toggle, editable title, tier and repo pickers, and a move-to control per item. | Exact edits with no agent turn. | Much React Native UI code (pickers, drag or move) for a screen you use now and then. The contract for edits from the client is larger. |
| R3. R1 plus include toggles | R1, plus one toggle per workstream so you can start only some of them. | Covers the most common edit ("not this one yet") with one control. | A little more client code, and `approve` needs a list of the chosen workstreams. |

Recommendation: **R1**, and add the toggles of R3 later only if you miss them. A note already
covers dropping a workstream.

### D4. What "Start all" approves

| Option | Effect |
| --- | --- |
| **Split approval is tier approval (recommended)** | The card already shows the tier and repo of each workstream, so approving the split starts every workstream at once. A project still stops at "you approve the plan". |
| Each workstream waits again | Each new task gets its own `tier` card. Safer, but you approve the same thing twice. |

### D5. How an item reaches an open task

The split can name an open task as the target, with a mode: `add` (more scope: the item joins the
acceptance list of that task) or `steer` (guidance only, the scope stays the same).

| Option | How | For | Against |
| --- | --- | --- | --- |
| **Queue, then deliver at the next boundary (recommended)** | The plugin adds the text to a `steering` queue on the task, rewrites `TASK.md` in its worktree, and logs it. It sends the queue to the stage agent at the next point where the plugin talks to that agent anyway (see the table below). | Never sends into a running turn, so it does not depend on the unknown `send` behavior. Works for every phase. The review agent sees the new scope in `TASK.md`. | The agent sees the item only when its turn ends, not at once. |
| Send at once | Send the text to the active agent now. | Fastest. | Depends on what Paseo does with a message during a turn. A review in progress does not know about new scope. |
| Waiting tasks only | Allow targets only when the task waits for you (tier or plan card). | Trivial. | Most open tasks are running, so most items could not be routed. |

Delivery points for the queue:

| Phase of the target task | When the queue is delivered |
| --- | --- |
| Waits at `tier` | Nothing to send. `TASK.md` and the stage prompts get the items when you start it. |
| `plan` running | When the plan turn ends: the plan agent gets the items and revises the plan before the task moves on. |
| Waits at `plan` | **Build it** passes the items to the build prompt. **Plan again** passes them to the plan prompt. |
| `build` running | When the build turn ends with `done`: the build agent gets the items before the check runs. |
| `check` or `review` running, or waits at `check` or `review` | With the next message to the build agent. If the review approves while items wait, the task goes back to build in place of shipping. |
| `research` running or waiting | With the next message to the research agent. |
| `intake`, `ship`, `merge`, `done`, `closed` | Not a valid target. The split agent must make a new workstream. A PR that waits for merge stays as it is; new work on it is a new task. |

## Interface

### Intake block

The intake block becomes one of two shapes. The single-task shape is unchanged, so old intake
conversations still parse.

```ts
// server/result.ts
const newWorkstream = z.object({
  kind: z.literal("new"),
  key: z.string().regex(/^[a-z0-9-]+$/), // local name, unique in the split, for `after`
  repo: z.string().min(1),
  tier: z.enum(tiers),
  title: z.string().min(1),
  branch: z.string().regex(/^[a-z0-9][a-z0-9._/-]*$/),
  summary: z.string().min(1),
  acceptance: z.array(z.string()).default([]),
  skills: z.array(z.string()).default([]),
  items: z.array(z.string()).min(1), // the list items this workstream covers, as written
  after: z.array(z.string()).default([]), // keys of other new workstreams (Phase 4 only)
});

const attachItems = z.object({
  kind: z.literal("attach"),
  task: z.string().min(6), // the short id of an open task, from the prompt
  mode: z.enum(["add", "steer"]),
  items: z.array(z.string()).min(1),
  note: z.string().min(1), // the text for the agent of that task
});

export const splitResult = z.object({
  status: z.literal("split"),
  workstreams: z.array(z.discriminatedUnion("kind", [newWorkstream, attachItems])).min(1),
});

export const intakeBlock = z.union([intakeResult, splitResult]);
```

The plugin checks what the schema cannot, in one pure function `validateSplit(split, context)` in
a new `server/split.ts`. An error goes back to the intake agent with the existing retry rule
(`BLOCK_RETRIES`):

- each `repo` is a folder in the workspace root;
- each `key` is unique, and each `branch` is unique within the split;
- each `task` resolves to exactly one open task by id prefix, in a phase that D5 allows;
- each `after` names a key in the same split, and the keys have no cycle (Phase 4);
- a split with one `new` workstream and no `attach` is sent back: use the single-task block.

The plugin does not check that every list item is covered. That is a judgement, and the card
shows the items of each workstream so you can see a gap.

### Intake prompt

`intakePrompt` gets a list of the open tasks that D5 allows as targets, one line each:

```
- 3f9a2c1d · feature · den · build · Add rate limits to the login form
```

It gets these rules: when the request holds more than one piece of work, return a `split` block.
Put items that touch the same code or depend on each other in one workstream. Send an item to an
open task only when it is clearly part of that task, with `add` for new scope and `steer` for
guidance. When it is not clear, ask.

### Store and view

New `Task` fields, with defaults for rows from older versions in the `Store` constructor:

| Field | Type | Meaning |
| --- | --- | --- |
| `batchId` | `string \| null` | The id of the task whose intake made the split. Null for a normal task. |
| `split` | `SplitResult \| null` | The proposal while the `split` card waits. Only on the intake task. |
| `steering` | `{ at: string; mode: "add" \| "steer"; text: string }[]` | Queued items for the next delivery point (D5). |
| `after` | `string[]` | Ids of tasks that must merge first (Phase 4 only). |

`TaskView` gets `batchId` and `steeringCount`. Both are additive and optional for the client.

The intake task that made the split ends as `done` with the log line "Split into N workstreams".
It stays in the finished list as the record of the split. Its children have its id as `batchId`.

### Wait kind and actions

```ts
split: [
  { action: "approve", label: "Start all" },
  { action: "note", label: "Split again with note", needsNote: true },
  { action: "deny", label: "Close" },
  { action: "escalate", label: "Split again, stronger" },
],
```

- **Start all**: for each `new` workstream, create a task with the fields that `afterIntake` sets
  today plus `batchId`, sync its Roadmap row, and call `startWork`. For each `attach`, queue the
  items on the target (D5). Then end the intake task as `done`.
- **Split again with note**: send the note to the intake agent. It returns a new block.
- **Split again, stronger**: start a new intake agent on the next profile in `escalation`, with
  the request and the note.
- **Close**: close the intake task. Nothing starts.

Each `new` task starts after the one before it has its worktree, in the same `exclusive` chain,
so two `startWork` calls never race on `uniqueBranch` in one repo.

## Commands

```sh
cd plugins/workflow
npm install
npm run typecheck
npm test                          # node --test on server/*.test.ts
cd ../..
project-standards check           # the repo check (no magefile here)
podman build -t paseo .           # the image, before review
```

## Project structure

- `plugins/workflow/shared/contracts.ts`: wait kinds, card actions, RPC and view types.
- `plugins/workflow/server/result.ts`: block schemas.
- `plugins/workflow/server/split.ts` (new): `validateSplit`, `splitDetail` (the card Markdown),
  `deliveryPoint` (the D5 table as a pure function), and the helpers that build child tasks.
- `plugins/workflow/server/prompts.ts`: intake prompt, `taskFile` with added items.
- `plugins/workflow/server/engine.ts`: wiring only. It calls the pure functions above.
- `plugins/workflow/server/store.ts`: new fields and their defaults.
- `plugins/workflow/client/inbox.tsx`: batch chip, steering count.
- Tests next to the code as `server/*.test.ts`.

## Code style

Match the plugin: small pure functions with a one-line comment that says why, plain English in
prompts and labels, and `oxfmt` formatting from the repo check. The engine has no unit tests
today, so the logic goes into pure functions in `server/split.ts` that `node --test` can reach,
and `engine.ts` only wires them.

## Testing strategy

- Unit tests with `node:test` for: `splitResult` and the union parse (both shapes, bad shapes),
  `validateSplit` (each rule above), `splitDetail` (stable Markdown), `deliveryPoint` (every row of
  the D5 table), `taskFile` with added items, the store defaults for old rows, and the intake
  prompt (it lists the open tasks and only the allowed ones).
- A manual end-to-end check in a running Paseo after Phase 2 and after Phase 3: paste a list, see
  the card, use each action, and see the right tasks and worktrees. The UI part is checked in
  Chromium with the chrome-devtools MCP server.

## Boundaries

- Always: keep the single-task path and its block unchanged; run `npm run typecheck`, `npm test`
  and `project-standards check` before each commit; update the README Workflow section in the
  same PR as the behavior.
- Ask first: a new Paseo API, a new dependency, a new setting (for example a cap on running
  workstreams), or any change to how a PR merges.
- Never: send a message into an agent turn that is still running; change a task in `ship` or
  `merge`; start a workstream that you did not approve.

## Success criteria

- A request with one piece of work behaves exactly as today.
- A pasted list with several pieces of work produces one `split` card that lists each workstream
  with its repo, tier, title and items, and each item that goes to an open task with its mode.
- **Start all** creates one task per new workstream, each with its own worktree and branch, and
  with no second `tier` card (D4). The Inbox shows them as one batch.
- An item added to an open task shows in its `TASK.md` and reaches its agent at the delivery
  point of D5, never during a turn. The card of that task shows the queued count until then.
- A note on the card produces a revised split from the same intake agent.
- After a restart, a waiting split card and queued steering are still there.

## Implementation plan

The tasks assume the recommended options: D1-A, D2-E1 (E2 in Phase 4), D3-R1, D4 as recommended,
and D5 queue. If you choose other options, this section changes before the build.

### Phase 1: contract

- [ ] **Task 1: split block and validation.**
  Add `splitResult`, `intakeBlock`, the new `Task` fields with defaults, and `server/split.ts`
  with `validateSplit` and `splitDetail`. Add the `split` wait kind and its card actions.
  - Acceptance: both block shapes parse; each validation rule has a failing and a passing test;
    old rows in `tasks.json` load with the new defaults.
  - Verify: `npm run typecheck && npm test`.
  - Files: `server/result.ts`, `server/split.ts`, `server/store.ts`, `shared/contracts.ts`,
    `server/split.test.ts`. Size: M.
- [ ] **Task 2: intake prompt sees the list rules and the open tasks.**
  `intakePrompt` takes the open tasks (only the phases that D5 allows) and the split rules and
  block fields. `Engine.start` passes them.
  - Acceptance: a prompt test shows the open-task lines and leaves out tasks in `ship`, `merge`,
    `done` and `closed`; the single-task block text is unchanged.
  - Verify: `npm test`.
  - Files: `server/prompts.ts`, `server/prompts.test.ts`, `server/engine.ts`. Size: S.

Checkpoint: typecheck and tests pass. No behavior change yet, because the engine does not accept
the split block.

### Phase 2: new workstreams, end to end

- [ ] **Task 3: the split card and Start all for new workstreams.**
  `afterIntake` parses `intakeBlock`. A split is validated, stored in `task.split`, and waits as a
  `split` card with `splitDetail`. **Start all** creates the child tasks with `batchId` and starts
  each one in order; note, escalate and close work as above. `attach` entries are refused with a
  clear message until Task 5.
  - Acceptance: a list with two repos gives one card; **Start all** gives two running tasks with
    their own worktrees and no `tier` card; the intake task ends as `done` with "Split into 2
    workstreams"; a single request still gives a normal `tier` card.
  - Verify: `npm test`; manual check in Paseo.
  - Files: `server/engine.ts`, `server/split.ts`, `server/split.test.ts`. Size: M.
- [ ] **Task 4: show the batch in the Inbox.**
  Add `batchId` to `TaskView` and a chip on each card of a batch (for example "batch 3f9a2c").
  - Acceptance: the tasks of one split show the same chip; other tasks show none.
  - Verify: `npm run typecheck`; check the Inbox in Chromium.
  - Files: `shared/contracts.ts`, `server/store.ts`, `client/inbox.tsx`. Size: S.

Checkpoint: paste a four-item list in a running Paseo. Check the card, a revision with a note, and
**Start all**. Review with you before Phase 3.

### Phase 3: items for open tasks

- [ ] **Task 5: the steering queue.**
  **Start all** queues `attach` items on the target task and rewrites its `TASK.md`
  (`taskFile` gets an "Added" section for `add` and a "Steering" section for `steer`). Add
  `deliveryPoint(phase, waitKind)` and call it at the points in the D5 table. Delivery empties the
  queue and logs it.
  - Acceptance: each row of the D5 table has a test of `deliveryPoint`; a running build that gets
    an item receives it after its turn and before the check; a review that approves with items in
    the queue goes back to build, not to ship; `TASK.md` shows the items.
  - Verify: `npm test`; manual check with one running task as the target.
  - Files: `server/split.ts`, `server/engine.ts`, `server/prompts.ts`, `server/split.test.ts`,
    `server/prompts.test.ts`. Size: M.
- [ ] **Task 6: show queued steering, and document the feature.**
  Add `steeringCount` to `TaskView` and show "n added items wait" on the card. Update the README
  Workflow section: the split, the card actions, the delivery rules.
  - Acceptance: the count shows while items wait and goes away after delivery; the README
    describes what a list does.
  - Verify: `npm run typecheck`; `project-standards check`; check in Chromium.
  - Files: `shared/contracts.ts`, `server/store.ts`, `client/inbox.tsx`, `README.md`. Size: S.

Checkpoint: all tests, `project-standards check` and `podman build -t paseo .` pass. A list with a
mix of new and added items works end to end. This is the release point for D2-E1.

### Phase 4 (optional): order between workstreams (D2-E2)

- [ ] **Task 7: start a workstream after the ones it needs.**
  A `new` workstream with `after` becomes a task in a new `queued` phase with `after` set to the
  child task ids. When a task ends as `done`, start each queued task whose `after` tasks are all
  done. When one of them closes, the queued task waits with a question. `recover` handles queued
  tasks.
  - Acceptance: B after A starts only when A merges, and branches off the main that has A; a
    closed A leaves B waiting with a clear message; a cycle is refused at validation.
  - Verify: `npm test`; manual check with two small workstreams in one repo.
  - Files: `shared/contracts.ts`, `server/store.ts`, `server/engine.ts`, `server/split.ts`,
    `server/split.test.ts`. Size: M.

Checkpoint: same as Phase 3, plus the order check.

## Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| The split groups badly. | Med | You see the split before anything starts (D3) and fix it with a note. Escalate runs it on a stronger profile. |
| A long list starts many agents at once. | Med | Each workstream is one task, so **Stop** works per task. If it hurts, add a setting that caps running tasks (ask first). |
| Two workstreams in one repo conflict at merge. | Low | Intake groups items that touch the same code. The existing merge path sends a conflict to the build agent. Phase 4 adds order. |
| The intake prompt grows for every task. | Low | The open-task list is one short line per task, and only the phases that D5 allows. |
| An item lands in the wrong open task. | Med | The card shows the target and mode of each item before you approve, and the rule says "ask when not clear". |
| `send` during a turn behaves in an unknown way. | Low | The design never does it (D5). |

## Open questions

1. Do you approve D1-A, D2-E1 (with E2 as an optional Phase 4), D3-R1, D4 "split approval is tier
   approval" and D5 "queue"? Or which other options?
2. Should the split run on the intake profile (`sonnet-medium`), or get its own profile setting?
   The plan assumes the intake profile, with **Split again, stronger** to escalate.
3. Do you want a cap on running tasks now, or only if many parallel agents become a problem?
4. Should a task whose PR waits for merge accept steering by sending the PR back, or always get a
   new task as the plan says?

The decision record is this file. The repo has no ADR folder, so the plan does not add one.
