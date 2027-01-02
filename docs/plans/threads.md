# Threads: one agent for one project, across all repos

This plan replaces the staged workflow plugin with threads. The user approved it on 2026-12-28.
The reasons for the thread shape are in [ADR 0001](../adr/0001-a-thread-is-one-agent-across-repos.md).
The tracker is the `tasks` repo.

## Objective

The user starts a thread on a project or a task. The user prompts it until the work is merged and
deployed. Then the thread closes. One thread can change many repos.

User stories:

- I start "move keyforge.cards to Cloudflare". The thread finds the repos that it must change.
- I ask a parent thread "what is next for staging". It checks its child threads and the tracker, and
  it gives me the next options. I pick one, and it opens a child thread.
- I say "put that in the backlog". The thread adds a task to the tracker and continues.
- I say "start a thread with Gemini to look into torrent clients". I talk to that thread. Its result
  goes back to the thread that started it.
- den restarts, or a usage limit stops a turn. The thread continues without me.

## Terms

| Term          | Meaning                                                                    |
| ------------- | -------------------------------------------------------------------------- |
| Thread        | One long-lived agent in one workspace, for one task, initiative or project |
| Parent thread | A thread that owns a project or an initiative and opens child threads      |
| Child thread  | A thread that a parent opened. The user can talk to it                     |
| Helper        | A background agent of a thread. The user does not talk to it               |
| Task          | One unit of work in the tracker                                            |

## Behavior

### Start

1. The thread reads its item from the tracker, if it has one.
2. The thread does the **understanding check**. It says if the request is a directive or an idea.
   - A directive is clear and complete. The thread starts the work.
   - An idea is a reminder. The thread asks the user a round of questions first, on a question card.
3. The thread says how large the work is. Large work gets a plan that the user approves. Work is
   large if it spans repos in a risky way, touches the ask-first list, or costs a lot.

A backlog task is usually an idea.

### Workspace

- The thread folder is `~/.paseo/worktrees/threads/<slug>`. It starts empty.
- `/workspace/<repo>` holds one shared clone of each repo. Threads read the clones. They never
  change them.
- The first change to a repo adds a git worktree at `<thread folder>/<repo>`, on the branch
  `thread/<slug>`. A worktree shares the history of the clone, so it is not a second copy.
- Two threads can change the same repo. The `land` tool rebases before it pushes.

### Models

The defaults are settings of each instance.

| Work                            | Personal     | Work   |
| ------------------------------- | ------------ | ------ |
| Item thread                     | Sonnet       | Sonnet |
| Parent thread, heavy planning   | Opus, medium | Opus   |
| Scoped build, chores            | Local model  | Sonnet |
| Code review                     | Opus         | Opus   |
| Final checks, close check       | Sonnet       | Sonnet |
| Repair of a conflict or a hook  | Sonnet       | Sonnet |
| Research that the user asks for | Gemini       | Sonnet |

A native subagent stays on the model provider of its thread. A helper on the local model or on
Gemini is therefore a Paseo agent. One thread runs one local helper at a time.

### Policy

| Rule                | Personal                                             | Work                         |
| ------------------- | ---------------------------------------------------- | ---------------------------- |
| Merge               | Push to the default branch after review and checks   | Pull request, human review   |
| Review before merge | A new agent looks for bugs and security problems     | The same, then a person      |
| Done                | Merged, CI is green, the deploy works                | The same                     |

The thread asks first for these actions on each instance:

- DNS and registrar changes.
- Secrets and permissions.
- Deletion of data.
- A new recurring cost.
- Creation or archive of a repo.

The thread asks for access that it does not have. It does not work around the limit.

### Close

The user or the thread closes the thread. The close check runs first:

1. No worktree has uncommitted or unpushed work.
2. CI is green for each pushed commit.
3. A Sonnet helper looks for work that is not done.
4. The tracker item has its result, its commits and its cost.

If a check fails, the thread stays open and says what is left. If all pass, the plugin removes the
worktrees and archives the workspace.

### Restart and limits

An interrupted turn continues by itself after a restart or a usage limit. The thread first checks
the state of its repos and its deploys.

## Order of work

1. Upgrade Paseo to 0.23.0. Prove that one thread can work across repos.
2. Rebuild `tasks` in Go: database, API, token, CLI and one page.
3. Build the thread plugin beside the workflow plugin.
4. Do the Cloudflare migration as the first project.
5. Build the nested sidebar and the question cards. Each one can be turned off.
6. Remove the workflow plugin, and import the Notion Roadmap once.

All the steps are complete, except the Cloudflare migration. It is task T-36 in the tracker.
The diatom repo stays open until its migration is complete.

The alert triage (T-29), the docket order (T-30) and the GPU gate (T-31) are ideas in the tracker.

## Open points

- Does Paseo work well with a workspace that holds many worktrees?

## Closed points

- A helper is a child agent of its thread. Paseo lists it in the subagents of the thread and does not
  open a tab for it. The `background` flag of Paseo also hides it from that list, so the plugin does
  not set it.
- A plugin tool does not wait for the answers of a question card. A wait of hours does not survive a
  restart of the daemon. The tool returns at once, and the answers come as a message of the user.
