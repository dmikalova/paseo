# Park, restart and resume tasks around a Paseo deploy

Status: plan for approval. Write no code until the user approves this plan.

"Tasks" here means the work in Paseo: the agents of each Paseo instance and the workflow plugin
tasks that drive them. It does not mean the separate `tasks` repo. The user confirmed this.

## Spec

### Objective

A deploy of a new paseo image restarts the `paseo` and `paseo-work` containers on den. Today the
restart kills each agent turn in the middle of its work. The workflow plugin then resumes only its
own tasks, and only when a hook or the Inbox wakes it. Agents that you started by hand stay stopped.

After this change, a deploy does three steps:

1. **Park.** Record each agent that has a turn in progress, then interrupt those turns cleanly.
2. **Restart.** Restart the container on the new image, as today.
3. **Resume.** At start-up, send each parked agent a prompt to continue where it stopped.

Success: you deploy while agents work, and each agent continues by itself after the restart. No
workflow task waits for you only because of the deploy.

### How a deploy works today

- The paseo repo releases `ghcr.io/dmikalova/paseo:<version>` from main.
- In the den repo, Renovate bumps `Image=` in `mgmt/user/files/containers/systemd/paseo.container`
  and `paseo-work.container`. A bump of the `quadlets` version makes mgmt run
  `mgmt/user/files/scripts/quadlets.sh`, which runs `systemctl --user restart paseo.service` and
  `paseo-work.service`.
- A token rotation also runs `systemctl --user restart paseo.service` by hand (`docs/paseo.md`).
- The quadlets set `TimeoutStopSec=60`. Podman stops the container with SIGTERM and then SIGKILL.
- In the container, `paseo-setup` runs first and then execs the upstream entrypoint. A background
  job waits for `/api/health` and then syncs the repos.
- The workflow plugin keeps its tasks in `~/.paseo/workflow/tasks.json`. On the first hook or RPC
  after a start, `Engine.recover()` continues each task: it reruns a cut-off check or ship, and
  sends `resumePrompt()` to an idle stage agent with no result block.
- A cancelled turn (`outcome.kind === "canceled"`) puts a workflow task in the wait "You stopped the
  agent." So a plain `paseo stop` before a deploy would stop every task for you. The plan must
  handle this.

### What parking means

To park an agent:

1. Write the agent to the park record **before** you interrupt it.
2. Interrupt its turn with `paseo stop <id>`. Claude Code keeps the session up to the last finished
   step, and the files stay in the worktree on `/srv/cache`.

Park does not wait for turns to finish. A build turn can run for 30 minutes or more, and a deploy
must not wait that long. The cost of an interrupt is the tool call in progress, which the agent runs
again.

Park touches only agents with a turn in progress. An idle agent, an agent that waits for your answer,
and an archived agent stay as they are.

**What is saved.** The park record is `~/.paseo/park.json`. The home is on `/srv/appdata`, so the
record survives the restart and the image change. It holds no secrets.

```json
{
  "version": 1,
  "state": "parked",
  "parkedAt": "2026-12-19T10:00:00.000Z",
  "reason": "deploy",
  "agents": [
    {
      "id": "c8b7c85a-4be8-473b-a7ca-e83379499da6",
      "name": "Plan: Park tasks around deploys",
      "cwd": "~/.paseo/worktrees/16gc9m6x/feat-deploy-park-tasks",
      "state": "pending",
      "error": null
    }
  ]
}
```

- `state` of the record: `parking`, `parked` or `resuming`.
- `state` of an agent: `pending`, `resumed`, `skipped` or `failed`.
- The rest of the state is already saved: the agent sessions by Paseo, the workflow tasks in
  `tasks.json`, and the files in the worktrees.

**What is restored.** At start-up, each `pending` agent gets this prompt with
`paseo send <id> --no-wait --prompt-file <file>`:

> Paseo restarted for a deploy while you worked, and your last turn stopped. Check the state of the
> files and git, then continue where you left off. If your instructions say how to end your turn,
> end it the same way.

The last sentence makes a workflow stage agent end with its `workflow` block again. So one prompt
serves the workflow agents and the agents that you started by hand.

When the resume is over, the record moves to `~/.paseo/park.last.json`, for debugging. The move is
the cleanup of a resume that finished: it happens when no agent is pending and none failed. A failed
agent stays in the record with its error, so the task shows the Inbox error wait and can answer
**Try again**.

### The sequence

```text
den: quadlets.sh (per instance)
  │
  ├─ podman exec <instance> paseo-park --timeout 60      ← park
  │     write record (state=parking)
  │     loop: list running agents → add to record → paseo stop
  │           until no agent runs, or the timeout
  │     record state=parked
  │
  ├─ systemctl --user restart <instance>.service         ← restart (as today)
  │     on failure: podman exec <instance> paseo-park resume
  │
container start: paseo-setup background job
  ├─ wait for /api/health (as today)
  ├─ paseo-park resume                                   ← resume
  │     record state=resuming
  │     each pending agent: skip if it runs already, else paseo send (3 tries)
  │     move record to park.last.json when no agent is pending and none failed
  └─ repo sync (as today)
```

The park step runs just before each restart, not at the top of `quadlets.sh`. The other units in
that script take minutes, and agents would start new turns in that time.

The loop in park catches new turns. For example, a plan turn ends, and the plugin starts the build
agent. The loop sees the new agent, writes it to the record and interrupts it.

### Changes to the workflow plugin

- A `canceled` turn of an agent in the park record is not a stop by you. The plugin logs "Parked for
  a deploy" and sets no wait.
- `recover()` skips each agent that the park record lists as `pending`, because `paseo-park resume`
  owns it. This stops a double resume when the Inbox opens during the resume. The skip holds only
  while the record state is `resuming`; a record that is still `parked` past the staleness timeout on
  `parkedAt` makes the plugin resume the pending agents itself, so no workflow task is stuck with no
  wait.
- `recover()` puts a task whose agent is `failed` in the record in an `error` wait: "The resume after
  the deploy failed: <error>". You see it in the Inbox and can choose **Try again**. **Try again**
  re-sends the resume prompt to that failed agent, and `recover()` leaves an agent that is `failed`
  and waiting for **Try again** alone, so it does not re-raise the error.
- The plugin also attaches on `agent.turn_started`. The first resumed turn then wakes `recover()`,
  which reruns a cut-off check or ship. Today that waits until a turn ends or the Inbox opens.

### Failure cases

| Case | What happens |
| --- | --- |
| Park cannot reach the daemon | `paseo-park` exits 2. The deploy logs a warning and restarts anyway. There is no record, so the plugin's crash recovery is the fallback, as today. |
| An agent does not stop before the timeout | `paseo-park` exits 1. The agent is in the record already, so the restart kills it and the resume continues it. The deploy restarts anyway. |
| The image has no `paseo-park` yet | The first deploy of this feature runs on the old container. `quadlets.sh` checks `command -v paseo-park` in the container and skips park with a warning. |
| The restart fails, the old container still runs | `quadlets.sh` runs `paseo-park resume` in the old container, so the parked agents continue there. |
| The new container does not start | systemd restarts it (`Restart=always`). The record waits in the home. Roll back: revert the `Image=` bump in den and bump the `quadlets` version. The previous image resumes the agents at start-up, if it has this feature. |
| The record has an unknown `version` | `paseo-park` and the plugin leave the record alone and log an error. A rollback to an image with an older format does not break the record. |
| Resume of one agent fails | Three tries, with 2, 4 and 8 seconds between them. Then the agent is `failed` with the error, and the record stays, because a failed agent is not pending. A workflow task shows the error in the Inbox and waits there for **Try again**. For an agent that you started, the error is in `podman logs <instance>` and in the record. |
| An agent runs already at resume | You or the plugin started it. Resume marks it `skipped` and does not send. |
| A second park before the resume ends | Park adds to the record. Agents that are still `pending` stay in it. |
| A stale record, the restart never came | Any later start of the container resumes it. Run `podman exec <instance> paseo-park resume` to resume at once. |

### Out of scope

- Terminals and workspace scripts, for example dev servers. A restart stops them, as today.
- A drain that waits for turns to finish. See the open questions.
- Parking on every container stop, for example a reboot. The plugin's crash recovery stays the
  fallback for an unplanned stop.

### Tech stack

- TypeScript on Node 22 with `--experimental-strip-types`, like the plugin tests. No new
  dependencies. The lefthook rule `no-shell-scripts` asks for TypeScript in place of shell.
- The `paseo` CLI 0.13.0: `paseo ls --json`, `paseo stop <id>`, `paseo send <id> --no-wait
  --prompt-file <file>`.
- Bash only for the thin wrapper in `usr/local/bin` and the existing `paseo-setup`.

### Commands

```sh
# The repo check (the workflow plugin runs this, as the repo has no magefiles)
project-standards check

# The plugin
cd plugins/workflow && npm install && npm run typecheck && npm test

# The image
podman build -t paseo .
```

### Project structure

```text
plugins/workflow/shared/park.ts        → park record: type, read, write, pure decisions
plugins/workflow/server/park.test.ts   → tests for the record and the decisions
plugins/workflow/bin/paseo-park.ts     → the CLI: park and resume
plugins/workflow/bin/paseo-park.test.ts → CLI tests with a fake paseo runner
plugins/workflow/server/engine.ts      → canceled turn, recover, as above
plugins/workflow/index.server.ts       → attach on agent.turn_started
usr/local/bin/paseo-park               → wrapper: exec node .../bin/paseo-park.ts "$@"
usr/local/bin/paseo-setup              → run paseo-park resume after the health check
README.md                              → a Deploy section
```

The park code lives in the plugin folder, though it parks every agent. The plugin and the CLI share
the record format, and the folder already has the TypeScript setup and the tests. The Dockerfile
copies the folder into the image already.

### Code style

Match the plugin: small functions, a comment that says why, and plain English in the README.

```ts
// Agents with a turn in progress. An idle agent, or one that waits for you,
// stays as it is.
export function toPark(rows: AgentRow[]): AgentRow[] {
  return rows.filter((row) => row.status === "running");
}
```

### Testing strategy

- Unit tests with `node --test`, next to the code, as `server/result.test.ts` does:
  - the record: read, atomic write, merge of a second park, an unknown version, the move to
    `park.last.json`;
  - the decisions: which agents to park, what to do at resume (send, skip, fail after three tries);
  - the CLI, with a fake `paseo` runner: the park loop catches a new turn, the timeout gives exit 1,
    no daemon gives exit 2, resume marks each agent;
  - the plugin rules as pure functions: a cancelled turn of a parked agent, and what `recover()` does
    with a `pending` or `failed` agent.
- The image: `podman build -t paseo .` passes.
- End to end in a local container from that image, before the review: start an agent on a long
  turn, run `paseo-park`, run `podman restart`, and see that the agent continues with the resume
  prompt.
- After the release, the same check on den during the real deploy.

### Boundaries

- Always: run `project-standards check` and the plugin tests before each commit; write the agent to
  the record before you stop it; keep a deploy going when park fails.
- Ask first: a change in the den repo (a separate PR there); a change of the stop timeout; a drain
  window.
- Never: delete or archive an agent; touch an idle agent or one that waits for you; put secrets in
  the record.

### Success criteria

- [ ] `paseo-park` stops every running agent and writes it to `~/.paseo/park.json` first.
- [ ] After a restart, each parked agent gets one resume prompt, without a click.
- [ ] A workflow task parked by a deploy does not wait for you and ends its stage as usual.
- [ ] Each failure case in the table behaves as written, and the unit tests cover them.
- [ ] A failed resume of a workflow task shows in the Inbox with the error.
- [ ] The image builds, and the local end-to-end check passes.
- [ ] The README has a Deploy section with the sequence, the failure handling and the manual
      commands.

### Assumptions to check first (task 1)

1. `paseo ls --json` lists all agents of the instance, and `status` is `running` for a turn in
   progress, also for a turn that waits for a permission.
2. `paseo stop <id>` ends the turn with a `canceled` outcome and keeps the session, so a later
   `paseo send` continues the same conversation.
3. After a container restart, Paseo loads the old agents, and `paseo send` works on them.
4. Podman on den gives the container 10 seconds after SIGTERM (the podman default), not 60. Park
   makes the stop fast, so this is not a problem, but the plan notes it.

If an assumption is false, update this plan before task 2.

## Plan

### Architecture decisions

- **Interrupt, do not drain.** Turns are long, and an interrupt loses only the tool call in
  progress. A drain window is an open question.
- **The deploy parks, the start-up resumes.** Park needs a choice of time, so den's deploy script
  calls it. Resume at each start-up also covers a restart that you run by hand after a park, and a
  rollback.
- **`paseo-park resume` owns the resume of parked agents.** The plugin has no start-up hook and
  wakes only on a hook or an RPC. The CLI runs at a known time. The plugin skips agents that the
  record lists, so nothing resumes twice.
- **One resume prompt for all agents.** "End your turn the same way" keeps the workflow block
  without a link from the CLI to the plugin tasks.
- **This PR is the paseo repo only.** The den wiring is a follow-up PR in den, after the release.
  It must work with an old image that has no `paseo-park`.

### Dependency graph

```text
1 spike ──► 2 record ──► 3 CLI ──► 4 start-up resume ──► 7 image + e2e ──► 8 den PR
                 └─────► 5 plugin ─────────────────────────┘
                                   6 README ───────────────┘
```

Tasks 3 and 5 can run in parallel after task 2.

### Task list

#### Task 1: Check the assumptions (spike)

**Description:** In a throwaway container from the current image, check the four assumptions above.
Write the results into this plan. No code.

**Acceptance criteria:**

- [ ] Each assumption is marked true or false, with the command and its output.
- [ ] The plan is updated where an assumption is false.

**Verification:** Read the updated plan.

**Dependencies:** None. **Files:** `docs/plans/deploy-park-tasks.md`. **Scope:** XS.

#### Task 2: The park record

**Description:** `shared/park.ts` with the record type, the path (`PASEO_HOME` or `~/.paseo`),
read, atomic write (tmp file and rename, as `Store.save` does), merge, finish (move to
`park.last.json`), and the pure decisions `toPark(rows)` and `resumeAction(entry, status, tries)`.

**Acceptance criteria:**

- [ ] A missing record reads as none. An unknown version is an error that names the version.
- [ ] A second park keeps the `pending` agents and adds the new ones once.
- [ ] `resumeAction` gives send, skip or fail, as in the failure table.

**Verification:** `cd plugins/workflow && npm run typecheck && npm test`.

**Dependencies:** 1. **Files:** `shared/park.ts`, `server/park.test.ts`. **Scope:** S.

#### Task 3: The `paseo-park` CLI

**Description:** `bin/paseo-park.ts` with two commands. `paseo-park [--timeout <s>]` runs the park
loop. `paseo-park resume` resumes the record. The `paseo` calls go through a runner, so the tests
can fake it. Add the wrapper `usr/local/bin/paseo-park`. Log lines start with `paseo-park:`.

**Acceptance criteria:**

- [ ] Park writes each agent before it stops it, loops until no agent runs, and exits 0, 1 (timeout)
      or 2 (no daemon).
- [ ] Resume sends the prompt to each `pending` agent with three tries, marks each agent, and moves
      the record when no agent is `pending`.
- [ ] With no record, resume exits 0 and does nothing.

**Verification:** `npm run typecheck && npm test` in `plugins/workflow`, and
`project-standards check`.

**Dependencies:** 2. **Files:** `bin/paseo-park.ts`, `bin/paseo-park.test.ts`,
`usr/local/bin/paseo-park`, `tsconfig.json` and `package.json` if they must include `bin/`.
**Scope:** M.

#### Task 4: Resume at start-up

**Description:** In `paseo-setup`, the background job runs `paseo-park resume` after the health
check and before the repo sync. It runs also when `PASEO_SETUP_OWNERS` is empty. A failure is logged
and does not stop the start.

**Acceptance criteria:**

- [ ] The resume runs once per start, after `/api/health` answers.
- [ ] A failed resume logs `paseo-park resume failed` and the repo sync still runs.

**Verification:** `project-standards check`; the end-to-end check in task 7.

**Dependencies:** 3. **Files:** `usr/local/bin/paseo-setup`. **Scope:** XS.

#### Task 5: The plugin knows about parked agents

**Description:** In `engine.ts`, a cancelled turn of an agent in the record logs "Parked for a
deploy" and sets no wait. `recover()` skips `pending` agents and puts a task with a `failed` agent
in an `error` wait. `index.server.ts` attaches on `agent.turn_started`. Keep the rules in small pure
functions, so they have tests.

**Acceptance criteria:**

- [ ] A park does not put any workflow task in a wait.
- [ ] `recover()` sends no resume prompt to a `pending` agent.
- [ ] A `failed` agent gives an `error` wait with the error text, and **Try again** works on it.

**Verification:** `npm run typecheck && npm test` in `plugins/workflow`.

**Dependencies:** 2. **Files:** `server/engine.ts`, `index.server.ts`, `server/park.test.ts` or a new
test file. **Scope:** S.

#### Checkpoint: after tasks 2 to 5

- [ ] `project-standards check`, the typecheck and the tests pass.
- [ ] Each task is a separate commit.

#### Task 6: Document the deploy

**Description:** A Deploy section in `README.md`: the sequence, the record, the failure table in
short, and the manual commands, for example a restart by hand:
`podman exec paseo paseo-park && systemctl --user restart paseo.service`.

**Acceptance criteria:**

- [ ] The section matches the code and the style of the README.

**Verification:** `project-standards check` (markdownlint).

**Dependencies:** 3, 4, 5. **Files:** `README.md`. **Scope:** XS.

#### Task 7: Build the image and check end to end

**Description:** Build the image. In a local container from it, with a test token, start an agent on
a long turn (for example "run `sleep 90`, then say done"). Run `paseo-park`, `podman restart`, and
watch the agent continue.

**Acceptance criteria:**

- [ ] `podman build -t paseo .` passes.
- [ ] The agent is in `park.json` after park, gets the resume prompt after the restart, and the
      record is in `park.last.json` at the end.

**Verification:** The commands and their output in the PR body.

**Dependencies:** 4, 5, 6. **Files:** none. **Scope:** S.

#### Checkpoint: ready for review

- [ ] All success criteria above are met, except the den wiring.
- [ ] The user reviews the PR.

#### Task 8: Wire the deploy in den (follow-up PR in the den repo)

**Description:** After the paseo release, change `mgmt/user/files/scripts/quadlets.sh`: before each
Paseo restart, run `paseo-park` in the container if it has the command; on a failed restart, run
`paseo-park resume`. Bump the `quadlets` version. Update "Update the image" and "Rotate a token" in
`docs/paseo.md`.

**Acceptance criteria:**

- [ ] A deploy to an image without `paseo-park` still restarts, with a warning.
- [ ] A deploy to an image with it parks first, and the agents continue after the restart.

**Verification:** The den repo check (`mage ci:check`), then a real deploy with a running test
agent on the personal instance.

**Dependencies:** 7 and a paseo release. **Files:** `quadlets.sh`, `mgmt/user/main.mcl`,
`docs/paseo.md`. **Scope:** S.

### Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| `paseo stop` does not keep a resumable session | High | Task 1 checks it first. If false, park must wait for turns instead (drain), and the plan changes. |
| The plugin starts new turns during the park | Medium | The park loop catches them until the timeout. Any later turn falls back to the plugin's crash recovery. |
| The resume prompt makes an agent repeat a step with side effects, for example a push | Medium | The prompt asks the agent to check git first. The plugin reruns ship itself, and `gh pr create` fails on a second PR for a branch. |
| A double resume from the plugin and the CLI | Medium | The plugin skips agents that the record lists as `pending`. |
| The record format changes later | Low | The `version` field. An unknown version is left alone and logged. |

### Open questions

1. **Drain window.** The plan interrupts at once. Do you want park to wait up to N minutes for
   turns to end first, so short turns finish? This makes each deploy slower.
2. **Agents that you started by hand.** The plan resumes them too. Do you want only the workflow
   tasks to resume?
3. **Manual restarts.** The plan parks only in the deploy script, and documents the command for a
   restart by hand. Do you want every stop of the container to park, through a stop hook in the den
   quadlet? This also slows a reboot.
