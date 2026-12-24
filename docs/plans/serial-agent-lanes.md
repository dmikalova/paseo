# Serial agent lanes: one paid agent and one local agent at a time

Roadmap row: [Run Claude agents in serial with a separate local lane][roadmap]

[roadmap]: https://app.notion.com/p/Run-Claude-agents-in-serial-with-a-separate-local-lane-43f2f0924cdd812eb528e9e4f069179c

## Spec

### Objective

The workflow engine starts an agent turn as soon as a task needs one. Five new tasks start five
Claude intake agents at once, and that costs more than the user wants. The local model on the den
GPU costs nothing, but the GPU can serve one agent at a time.

The engine gets two lanes:

- **Paid lane**: agents on a paid provider (Claude, and Antigravity). At most `N` turns run at
  once. The default is 1.
- **Local lane**: agents on the `local` provider (Claude Code against the den model server). At
  most `M` turns run at once. The default is 1.

A turn that cannot start waits in its lane queue. It starts when a slot frees. One paid turn and
one local turn can run at the same time.

The limits are settings, because the instances differ. The personal instance (`paseo`) runs one
paid agent at a time. The work instance (`paseo-work`) has no paid limit, so its agents run in
parallel as today.

User stories:

- I submit 5 intake tasks. One Claude agent runs. The other 4 show as queued, and they start one
  by one.
- A build on `qwen-local` runs while a Claude agent works on another task.
- I stop a queued task. It closes, and no agent starts for it.
- On the work instance, I set the paid limit to "No limit", and tasks run in parallel.

### What holds a slot

A slot is held by an **agent turn**, not by an agent. Workflow agents stay idle between turns,
and the engine wakes them with `send` (a check failure, review findings, an Inbox note, a resume
after a restart). So:

- A slot is taken when the engine creates an agent with a prompt, or sends a prompt to an idle
  agent.
- A slot is freed when the `agent.turn_ended` hook fires for that agent (completed, failed or
  canceled), when the task ends, or when the reconcile step finds no active turn.
- A task that waits for the user (`task.wait`) holds no slot, because its turn has ended. An agent
  that waits on a permission prompt still has an active turn, so it keeps its slot. With
  `bypassPermissions` this is rare.
- The check command (`runCheck`), git work, ship and merge use no agent, so they use no slot.
- Agent chats that the user starts outside the workflow are not counted. Turns that the user
  starts with **Open agent** and typing in a workflow agent are not counted either: the engine
  does not see them start.

### Lane of a turn

The lane comes from the provider of the agent profile, which `createAgent` already reads:
`local` goes to the local lane, every other provider goes to the paid lane. One function,
`laneOf(provider)`, holds this rule. PR #5 (`feat/workflow-usage-split`) uses the same rule for
cost ("a local agent costs nothing"). This work does not need PR #5 to merge first. If PR #5
merges first, its check can call `laneOf`.

A send goes to the lane of the agent's profile (`task.profiles[stage]`).

### Queue order

Recommended default, open for the user (see Open questions): **finish before you start**, as in
the Inbox queue.

1. Follow-ups to an existing agent (a send) and the build, review and conflicts stages first.
2. Then plan and research.
3. Then intake.
4. In a bucket, the turn that queued first starts first (`queuedAt`), then the task id.

With 5 intakes, intake 1 runs, and 2 to 5 wait in order. When the user approves task 1, its plan
goes ahead of intakes 3 to 5. The other option is plain first-in, first-out, where task 1's plan
waits for all the intakes.

### Data

`Task` gets two fields in `tasks.json`, so the queue and the slots survive a daemon restart:

```ts
// A turn that waits for a lane slot. The engine starts it when the lane has room.
queuedTurn: {
  lane: Lane;
  stage: Stage;
  // "create" makes a new agent; "send" wakes the stage's idle agent.
  kind: "create" | "send";
  agentId: string | null;
  prompt: string;
  profile: string;
  cwd: string | null;
  workspaceId: string | null;
  background: boolean;
  queuedAt: string;
} | null;
// The turn that holds a lane slot now.
runningTurn: { lane: Lane; agentId: string; startedAt: string } | null;
```

A task has at most one turn in flight, because `Engine.exclusive` runs a task's work in order and
each stage hands over to the next. Older rows load with both fields `null`.

### Settings

`workflowSettings` gets a `lanes` object. `0` means no limit.

```ts
lanes: z
  .object({ paid: z.number().int().min(0).max(10).default(1), local: z.number().int().min(0).max(4).default(1) })
  .default({ paid: 1, local: 1 }),
```

The settings screen gets two selects under **Limits**: "Paid agents at once" and "Local agents at
once", with the options 1, 2, 3, 4 and "No limit". The work instance sets "Paid agents at once"
to "No limit" once. Plugin settings live in the host settings, which last across restarts.

The settings `version` stays 1: the new key has a default, so old settings parse.

### UI

`TaskView` gets `queued: { lane: "paid" | "local"; position: number; stage: string } | null`.
The Running list shows a queued task with a `queued · paid #2` chip in place of the profile chip,
and the last log line says `Queued for the paid lane (intake)`. A queued task keeps its Stop
button.

`workflow.start` returns `agentId: string | null`. It is `null` when the intake queued.

### Behaviour

- `Engine.createAgent` and every `agents.ref(id).send(...)` in the engine go through one entry,
  `Engine.launch(task, turn)`. It saves `queuedTurn` and calls `dispatch()`.
- `dispatch()` counts `runningTurn` per lane, picks the queued turns that fit with
  `lanes.ts:pick()`, and starts each one inside `exclusive(task.id)`. Starting clears
  `queuedTurn`, sets `runningTurn`, creates the agent or sends the prompt, and logs it. If the
  start throws, the slot frees and the task gets an `error` wait, as today.
- `onTurnEnded(agentId)` frees the slot of that agent first, then runs `dispatch()`, then handles
  the turn. So a task's next stage queues behind the turns that already wait, by the order above.
- `end()` (done or closed) and `stop()` clear `queuedTurn`, free `runningTurn`, and run
  `dispatch()`. A queued task that you stop never creates an agent.
- **Recover after a restart**: for each `runningTurn`, refresh the agent. If it has no active turn
  and no pending permission, free the slot. The existing resume logic then queues its resume
  prompt as a send. Then run `dispatch()`.
- **Reconcile**: a lost `turn_ended` hook would hold a slot for ever. A 60 second timer runs the
  same check as recover on the running turns, and frees a slot whose agent has no active turn.
  The existing 10 minute PR poll stays as it is.
- A lower limit in the settings does not stop running turns. New turns wait until the count is
  under the limit.

### Commands

```sh
# In plugins/workflow
npm ci
npm run typecheck
npm test            # node --test --experimental-strip-types server/*.test.ts
# At the repo root
project-standards check
podman build -t paseo:lanes .   # the image copies the plugin
```

### Project structure

```text
plugins/workflow/
  shared/contracts.ts    lanes setting, TaskView.queued, start output agentId nullable
  server/lanes.ts        new: Lane, laneOf, limit, the order table, pick, position
  server/lanes.test.ts   new: node --test unit tests
  server/store.ts        Task.queuedTurn and runningTurn, old-row backfill, toView.queued
  server/engine.ts       launch, dispatch, slot release, stop/end/recover/reconcile
  index.server.ts        the reconcile timer
  client/inbox.tsx       queued chip on Running rows
  client/settings.tsx    the two lane selects
README.md                workflow section: lanes and the work-instance setting
```

`server/queue.ts` is the Inbox queue, so the new module is `lanes.ts`, not a second `queue.ts`.

### Code style

Follow the plugin: small pure functions in their own module, one comment line that says why,
`node:test` with `assert`, `.ts` import extensions on the server. For example:

```ts
// Finish before you start: wake an agent that has work in hand before a new one.
const bucket: Record<Stage | "send", number> = {
  send: 0,
  build: 0,
  review: 0,
  conflicts: 0,
  plan: 1,
  research: 1,
  intake: 2,
};

export function laneOf(provider: string): Lane {
  return provider === "local" ? "local" : "paid";
}
```

### Testing strategy

- `server/lanes.test.ts` tests the pure rules with plain `Task` objects: `laneOf`, the order,
  `pick` with limits 1, 2 and 0 (no limit), both lanes at once, and `position`.
- An engine test with a fake `PaseoApi` (an object with `agents.create`, `agents.ref().send`,
  `refresh`, `archive`, `config.get` and `workspaces`) and a `Store` on a temporary file:
  - 5 `start()` calls create 1 agent and queue 4. Each `onTurnEnded` starts the next, in order.
  - A paid turn and a local turn run together. A second local turn queues.
  - `stop()` on a queued task closes it, and the fake never sees a create for it.
  - With `lanes.paid = 0`, 5 starts create 5 agents.
  - A store reload keeps `queuedTurn` and `runningTurn`, and recover frees a slot whose agent has
    no active turn.
- The browser run checks the queued chip and the settings selects against a dev daemon.

### Boundaries

- Always: run the typecheck, the tests and `project-standards check` before each commit, keep
  older `tasks.json` rows and older settings loading, and route every engine agent turn through
  `launch`.
- Ask first: adding dependencies, changing the agent prompts, counting agents that the user
  starts outside the workflow, or a "start now" button that skips the queue.
- Never: use the live daemon (`~/.paseo`, port 6767) or its tasks for tests, push to `main`, or
  commit `TASK.md`.

### Success criteria

- [ ] 5 new tasks start 1 Claude intake agent. The other 4 show as queued and start in order as
      each turn ends.
- [ ] At most `lanes.paid` paid turns run at any moment, and at most `lanes.local` local turns.
- [ ] One paid turn and one local turn run at the same time.
- [ ] Queued tasks show a `queued · <lane> #<n>` chip in Running, not an error and not a stuck row.
- [ ] Stopping a queued task closes it without creating an agent, and the next turn starts.
- [ ] With "No limit", turns start at once, as today.
- [ ] After a daemon restart the queue order stays, and a slot of a turn that ended frees.
- [ ] Tests cover the order, both lanes, the limits and stop. Typecheck, tests,
      `project-standards check` and the image build pass, and a PR is open.

### Open questions

These have defaults. The build uses the default unless the user says otherwise.

1. Queue order: finish before you start (default), or plain first-in, first-out.
2. How the work instance gets parallel runs: an explicit "Paid agents at once" setting, set once
   to "No limit" (default), or a rule that the `work` instance has no limit.
3. Antigravity (Gemini) agents: in the paid lane (default), or a lane of their own.

## Plan

### Dependency graph

```text
lanes.ts (Lane, laneOf, order, pick, position)  +  contracts (lanes setting, TaskView.queued)
   │
   ├── store.ts (queuedTurn, runningTurn, backfill, toView.queued)
   │      │
   │      └── engine.ts (launch, dispatch, release, stop/end, recover, reconcile)
   │             │
   │             └── index.server.ts (reconcile timer)
   │
   └── client (settings selects, queued chip) ── README
```

### Task 1: Lane rules and data model

**Description:** Add `server/lanes.ts` with `Lane`, `laneOf`, the bucket table, `pick(tasks,
limits)` (the queued tasks that may start now) and `position(tasks, task)`. Add the `lanes`
setting and `TaskView.queued` to `shared/contracts.ts`. Add `queuedTurn` and `runningTurn` to
`Task`, the old-row backfill, and `toView.queued`.

**Acceptance criteria:**

- [ ] `pick` respects each lane's limit, treats 0 as no limit, and follows the order.
- [ ] Older `tasks.json` rows and older settings load.

**Verification:** `npm test` (new `lanes.test.ts`), `npm run typecheck`.

**Dependencies:** None. **Files:** `server/lanes.ts`, `server/lanes.test.ts`,
`shared/contracts.ts`, `server/store.ts`. **Scope:** M.

### Task 2: Route agent turns through the lanes

**Description:** Add `Engine.launch` and `Engine.dispatch`. Change `createAgent` and every
`send` in the engine (intake, plan, build, review, research, conflicts, escalate, Inbox notes,
block retries, resume) to call `launch`. Free the slot in `onTurnEnded` before the turn is
handled, and in `end` and `stop`. `start()` returns `agentId: null` when the intake queues.

**Acceptance criteria:**

- [ ] 5 starts create 1 agent; the rest start in order as turns end.
- [ ] A paid and a local turn run together; a second local turn queues.
- [ ] Stop on a queued task creates no agent and starts the next turn.

**Verification:** `npm test` (engine test with a fake `PaseoApi`), `npm run typecheck`.

**Dependencies:** Task 1. **Files:** `server/engine.ts`, `server/engine.test.ts`,
`shared/contracts.ts`. **Scope:** M.

### Checkpoint: the lanes work

- [ ] Tests and typecheck pass. `grep -n "\.send(\|agents.create" server/engine.ts` shows calls
      only inside `launch`'s start path.

### Task 3: Restart and reconcile

**Description:** In `recover()`, free each `runningTurn` whose agent has no active turn, then
`dispatch()`. Add a 60 second reconcile timer in `index.server.ts` that runs the same check.

**Acceptance criteria:**

- [ ] After a store reload, the queue order stays and a dead slot frees.
- [ ] A lost `turn_ended` frees its slot within about a minute.

**Verification:** `npm test`, `npm run typecheck`.

**Dependencies:** Task 2. **Files:** `server/engine.ts`, `index.server.ts`,
`server/engine.test.ts`. **Scope:** S.

### Task 4: Settings, queued chip and docs

**Description:** Add the two lane selects to `client/settings.tsx`. Show the queued chip on
Running rows in `client/inbox.tsx`. Describe the lanes and the work-instance setting in the
README workflow section.

**Acceptance criteria:**

- [ ] The settings save and reload the limits, "No limit" included.
- [ ] A queued task shows `queued · paid #2` in a browser run against a dev daemon.

**Verification:** `npm run typecheck`, `project-standards check`, browser run with the
chrome-devtools MCP server, image build.

**Dependencies:** Task 1 (UI can start after it; final check after Task 3). **Files:**
`client/settings.tsx`, `client/inbox.tsx`, `README.md`. **Scope:** S.

### Checkpoint: done

- [ ] All success criteria above hold.
- [ ] Image builds. PR open with a conventional-commit title, for example
      `feat: run workflow agents in paid and local lanes`.

## Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| A send that bypasses `launch` runs outside the lanes | Med | One entry point; the grep check at the checkpoint; the engine test counts creates and sends |
| A lost `turn_ended` hook holds a slot, and the lane stalls | High | Free on recover and on a 60 s reconcile when the agent has no active turn |
| Merge conflicts with open PR #5, which also edits `store.ts`, `engine.ts` and `inbox.tsx` | Low | Small, separate hunks; rebase on `main` after PR #5 merges |
| A permission prompt holds a paid slot while the user is away | Low | Rare with `bypassPermissions`; the task shows a Needs-you card |
| Serial runs make tasks slower to finish | Expected | That is the trade for cost; the work instance sets no limit |
