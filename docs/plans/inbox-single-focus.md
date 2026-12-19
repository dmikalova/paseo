# Inbox focus queue: one Needs-you task at a time

Roadmap row: [Show one Needs-you task at a time in workflow inbox][roadmap]

[roadmap]: https://app.notion.com/p/Show-one-Needs-you-task-at-a-time-in-workflow-inbox-43b2f0924cdd81c59984ee77253c8e2f

## Spec

### Objective

The workflow Inbox shows every waiting task as a full card. A list that reshuffles is hard to work
through. The user wants a focus queue. The Inbox shows one task that needs them, the highest
priority one. When they act on it, the next task takes its place. They can also put the shown task
off until later.

The cause of the reshuffle: `Store.all()` sorts by `updatedAt`, newest first. Each log line, cost
update or new wait changes `updatedAt`, so cards and rows move on each 5 second refetch.

User stories:

- I see one Needs-you card at the top, and I know what to do next.
- A new waiting task does not replace or move the card that I read now.
- When I act on the card, the next task comes in.
- **Later** puts the shown task at the back of the queue, and the next task comes in.
- The other tasks show as short status rows under the card, in a stable order.

### Decisions

**Priority.** The queue sorts the waiting tasks by these keys, in this order:

1. The focused task is first. It stays pinned until it stops waiting or the user chooses Later.
2. Tasks that the user did not put off come before skipped tasks.
3. Bucket by wait kind:
   - **Blocked** (`question`, `error`): an agent or the pipeline is stuck.
   - **Finish** (`pr`, `review`, `check`, `research`): the work is close to done.
   - **Start** (`tier`, `plan`): new work.

   This is "finish before you start". A stuck agent comes first, then work that is close to done,
   then new work.
4. In a bucket, the task that waited longest comes first (`waitingSince`).
5. Skipped tasks come back in the order they were skipped, the oldest skip first.
6. The task id breaks a tie, so the order is always the same.

Another option is plain first-in, first-out on `waitingSince`. It needs no pin, because a new task
can never move ahead. But then it ignores priority, and a blocked agent waits behind every older
task. The buckets are one small table in `server/queue.ts`, so they are easy to change after use.

**The pin is stored on the server.** `Task.focused` is stored in `tasks.json`. The server picks
the focus when a client lists the tasks and no task is focused. So every client (web, desktop,
phone) shows the same card, and the card stays after a reload or a daemon restart. If the pin
lived only in the client, two devices could show different cards, and a reload would lose the
skip order.

**"Dialog" means a card, not a modal.** The focused task is a highlighted card at the top of the
page, with the same actions as today. The plugin UI kit has a `Modal`, but a modal would cover the
status rows that the user wants to see under the card, and the New task form.

**Later is not a workflow action.** It does not clear the wait or tell an agent anything. So it is
a new `workflow.skip` RPC and not a fifth value in `actions`. A skipped task still waits, and it
still counts in the sidebar.

**The task list has a stable order.** `Store.all()` sorts by `createdAt`, newest first. The Up
next rows follow the queue order. The Running and Finished rows follow `createdAt`.

### Behaviour

- `waitingSince` is set when a task starts to wait. A new wait on a task that already waits keeps
  the time. It is cleared when the wait clears. `Store.update` handles this, so every path counts:
  actions, permission resolved, stop and errors.
- When the wait clears, `focused` and `skippedAt` are cleared too. If the task waits again later,
  it joins the queue again by priority.
- `workflow.skip { taskId }` sets `skippedAt` to now and `focused` to false, and logs "Put off
  until later". A task that does not wait gets `{ ok: false }`.
- `workflow.list` returns `queue: string[]`, the ids of the waiting tasks in order. `queue[0]` is
  the focus. The handler pins `queue[0]` if it is not pinned yet.
- If only one task waits, the **Later** button is hidden.
- The sidebar count does not change. It is the number of waiting tasks, skipped tasks included.

### Layout

From top to bottom:

1. **Needs you**: a heading with the position ("Needs you · 1 of 3") and one focus card. The card
   is the current `WaitCard` with an accent border, plus a **Later** button. It has
   `key={task.id}`, so the note field clears when the task changes. When nothing waits, the page
   shows "Nothing waits for you."
2. **New task**: the form, as today.
3. **Up next (n)**: one status row per other waiting task, in queue order. A row shows the title,
   the meta chips, the wait message on one line, a "Later" chip for a skipped task, and **Open
   agent**. A row has no action buttons. You act on a task when it is the card.
4. **Running (n)**, then **Show finished**, as today.

Accessibility: the Needs you heading is a polite live region, so a screen reader announces the
next task. The focus card has `role="region"` with the label "Needs you". Every button keeps its
`accessibilityLabel`. The page does not move keyboard focus when the card changes, because the
user may be typing in New task.

While an action runs, only that task's buttons are disabled (`mutation.variables.taskId`). So the
next card can be used at once, even while a slow action, such as making a workspace, still runs.

### Commands

```sh
# In plugins/workflow
npm ci
npm run typecheck
npm test            # node --test --experimental-strip-types server/*.test.ts
# At the repo root
project-standards check
```

The repo has no magefile and no UI check target. The UI check is the manual browser run in
[Browser verification](#browser-verification).

### Project structure

```text
plugins/workflow/
  shared/contracts.ts    RPC contracts and TaskView (add skipTask, queue, skipped)
  server/store.ts        Task fields, Store (waitingSince, skippedAt, focused; createdAt order)
  server/queue.ts        new: bucket table, queue order, pin, skip
  server/queue.test.ts   new: node --test unit tests
  index.server.ts        RPC handlers (list returns queue and pins; skip handler)
  client/inbox.tsx       Inbox screen (focus card, Up next rows, Later)
README.md                "The Inbox" section
```

### Code style

Follow the plugin: small pure functions, one comment line that says why, `node:test` with
`assert`, and `.ts` import extensions on the server side. For example:

```ts
// Finish before you start: a stuck agent first, then work that is close to
// done, then new work.
const bucket: Record<WaitKind, number> = {
  question: 0,
  error: 0,
  pr: 1,
  review: 1,
  check: 1,
  research: 1,
  tier: 2,
  plan: 2,
};
```

### Testing strategy

- Unit tests (`server/queue.test.ts`, `node --test`) cover the queue rules with plain `Task`
  objects, and cover `Store` with a temporary file. `Store` takes the file path in its
  constructor.
- No client unit tests. The test script runs only `server/*.test.ts`, and the client logic only
  reads `queue`. The browser run checks the client.
- Browser run with Chromium and the chrome-devtools MCP server, against a dev daemon with seeded
  tasks. See below.

### Boundaries

- Always: run the typecheck, the tests and `project-standards check` before each commit, keep
  older `tasks.json` rows loading, and keep the existing card actions.
- Ask first: adding dependencies, changing the `actions` enum or the agent prompts, and adding a
  "bring this task forward" action to the Up next rows.
- Never: use the live daemon (`~/.paseo`, port 6767) or its tasks for tests, push, or commit
  `TASK.md`.

### Success criteria

- [ ] Only one Needs-you card shows, at the top of the Inbox.
- [ ] The other waiting tasks show as Up next status rows with no action buttons.
- [ ] A new waiting task, even one in the Blocked bucket, does not replace or move the card.
- [ ] An action that clears the wait brings in the next task by priority.
- [ ] **Later** brings in the next task. A skipped task comes back only after the tasks that were
      not put off, new arrivals included.
- [ ] Rows do not move between refetches when nothing changes in the queue.
- [ ] The card and the skip order stay after a reload and after a daemon restart.
- [ ] Older `tasks.json` rows load, and a task that already waits gets `waitingSince =
      updatedAt`.
- [ ] Typecheck, tests and `project-standards check` pass, and
      the browser run passes.

### Open questions

These have defaults. The build uses the default unless the user says otherwise.

1. Are the priority buckets right? The default is Blocked, then Finish, then Start. The other
   option is plain first-in, first-out.
2. Where does New task go? The default puts it under the focus card. It could also go below the
   status rows.
3. Should an Up next row get a "Do now" button that brings the task to the card? The default is
   no, because it was not asked for. Later covers the common case.

## Plan

### Dependency graph

```text
store fields (waitingSince, skippedAt, focused) + createdAt order
  └── queue.ts (order, pin, skip) + tests
        └── contracts (queue, skipped, skipTask) + handlers
              └── inbox.tsx (focus card, Up next rows, Later)
                    └── README + browser run
```

Each task below is a vertical slice: server, contract and UI together. The system works after
each one.

### Task 1: Focus card with a pinned queue

**Description:** Add `waitingSince` and `focused` to `Task`, with the backfill in the `Store`
constructor and the update rules in `Store.update`. Add `server/queue.ts` with the bucket table,
`order(tasks)` and `pin(store)`. `workflow.list` returns `queue` and pins `queue[0]`. The Inbox
shows the focus card and the Up next rows.

**Acceptance criteria:**

- [ ] `order()` sorts the waiting tasks: the pinned task, then bucket, then `waitingSince`, then
      id.
- [ ] A new Blocked task does not move the pinned task. When the pinned task's wait clears, the
      next task in order is pinned.
- [ ] The Inbox shows one card and the other waiting tasks as Up next rows.

**Verification:**

- [ ] `npm test`: new tests for order, pin, the wait time and the old-row backfill
- [ ] `npm run typecheck`
- [ ] Browser: steps 1, 3 and 4 below

**Dependencies:** None

**Files:** `server/store.ts`, `server/queue.ts`, `server/queue.test.ts`, `shared/contracts.ts`,
`index.server.ts`, `client/inbox.tsx` (6 files, but the contract and handler changes are a few
lines)

**Scope:** M

### Task 2: Later

**Description:** Add `skippedAt` to `Task`, `skip(store, id)` to `queue.ts`, the skipped tier to
`order()`, the `skipTask` RPC (`workflow.skip`) and its handler, and `skipped` to `TaskView`. Add
the **Later** button to the focus card, hidden when only one task waits, and the "Later" chip to
the Up next rows.

**Acceptance criteria:**

- [ ] Later moves the task behind every task that was not put off, new arrivals included.
      Skipped tasks come back in the order they were skipped. A second skip moves the task to the
      back again.
- [ ] Skip on a task that does not wait returns `{ ok: false }` and changes nothing.
- [ ] A wait that clears also clears `skippedAt`.

**Verification:**

- [ ] `npm test`: skip order, a second skip, a skip with no wait, the clear
- [ ] `npm run typecheck`
- [ ] Browser: step 2 below

**Dependencies:** Task 1

**Files:** `server/store.ts`, `server/queue.ts`, `server/queue.test.ts`, `shared/contracts.ts`,
`index.server.ts`, `client/inbox.tsx`

**Scope:** S

### Checkpoint: the queue works

- [ ] Tests and typecheck pass.
- [ ] Browser steps 1 to 4 pass with seeded tasks.

### Task 3: Stable rows, busy state, accessibility and docs

**Description:** Sort `Store.all()` by `createdAt`. Disable only the buttons of the task whose
action runs. Add the live region and the region label. Update "The Inbox" in `README.md`: the
card, the priority buckets, Later, Up next.

**Acceptance criteria:**

- [ ] Running rows keep their order when a task logs a line.
- [ ] While an action runs on task A, the next card's buttons can be used.
- [ ] The a11y snapshot shows the "Needs you" region and the live heading. Every button has a
      label.
- [ ] The README describes the queue and the priority.

**Verification:**

- [ ] `npm test` (a store order test), `npm run typecheck`, `project-standards check`
- [ ] Browser: steps 5 to 7 below

**Dependencies:** Task 2

**Files:** `server/store.ts`, `server/queue.test.ts`, `client/inbox.tsx`, `README.md`

**Scope:** S

### Checkpoint: done

- [ ] All success criteria are met, and the browser run passes in full.
- [ ] One PR with a conventional-commit title, for example
      `feat: show one Needs-you task at a time in the workflow inbox`.

### Browser verification

A second daemon runs the plugin from the worktree, with its own home and seeded tasks. Do not
touch the live daemon. The daemon compiles the plugin when it starts, so restart it after each
code change. It also reads `tasks.json` only at start and writes the whole file on each change.
So stop it before you edit the seed.

```sh
H=/tmp/inbox-dev; W=$PWD/plugins/workflow; mkdir -p $H/workflow
cat > $H/config.json <<EOF
{"version":1,"daemon":{"listen":"127.0.0.1:6790","relay":{"enabled":false},"mcp":{"enabled":false}},
 "pluginsEnabled":true,"plugins":{"workflow":{"source":"directory","path":"$W","enabled":true}}}
EOF
# Seed $H/workflow/tasks.json with full Task rows (see Store.create for the fields):
#   A tier,  waits for 30 min      B plan, waits for 20 min
#   C pr,    waits for 10 min      D build, no wait (running)
env -u PASEO_PASSWORD PASEO_HOME=$H PASEO_LISTEN=127.0.0.1:6790 paseo daemon run --home $H
```

`PASEO_LISTEN` is set in the container, so it must be overridden, or the daemon tries port 6767.
Open `http://127.0.0.1:6790/` in an isolated context, then open **Inbox** in the sidebar.

1. The card is C (Finish bucket). Up next lists A, then B (Start bucket, the oldest first).
   Running lists D.
2. **Later** on C: the card is A. Up next lists B, then C with the "Later" chip.
3. Stop the daemon. Add E with a `question` wait that started now, then start the daemon and
   reload. The card is still A. Up next lists E, B, then C.
4. **Close** on A. The card is E. (When the seed has no PR, no Notion page and no workspace,
   Close calls no outside service.)
5. Console: no errors. The only expected warning is React Native's `useNativeDriver` warning.
6. Widths 320, 768 and 1440: the card and the rows wrap, with no horizontal scroll.
7. Accessibility snapshot: the "Needs you" region, the live heading, and labels on every button.

The baseline was taken on 2026-12-19 with this setup. All three waiting tasks showed as full
cards, newest first: C, B, then A.

## Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| `listTasks` now writes state (the pin) | Low | It writes only when no task is pinned, which happens once per promotion. The write is the same atomic rename. |
| Older `tasks.json` rows have no new fields | Med | Backfill in the `Store` constructor (`waitingSince ?? updatedAt` for waiting rows). Covered by a test. |
| The focus changes while the user types a note (the wait clears in the agent view) | Low | The card is keyed by task id, so the stale note goes. That is right, because the old task no longer waits. |
| Someone acts on a task that is not focused (a stale client) | Low | The server still accepts any valid action, as today. The queue picks the next task. |
