---
name: tracker
description: Reads and updates the user's tracker of projects, dockets, initiatives and tasks with the `tasks` command. Use it when the user mentions a backlog, a task such as T-12, a docket, a tier, an initiative, what is next, or doing something later, and when a thread starts or finishes a task.
---

# Tracker

`tasks` is the one place for work that is planned, active or done. Each command has `--help` with an example. Add `--json` for data.

## Model

- **Docket**: a named ordered list of commitments, such as Code, Life or Work. A project is in one docket.
- **Tier**: a level of a docket: A, B, C and so on. The last tier is the Reserve. Tier A comes before tier B, and inside a tier the order is the priority. There is no priority number and no milestone.
- **Project**: a path such as `keyforge/amasser`. A place where work is. A project can hold projects.
- **Initiative**: `I-3`. One outcome that can use more than one project of a docket. It has a tier and a focus project.
- **Task**: `T-12`. It has a title, a Markdown body, a status, a source, an optional tier and initiative, and blockers. Tier, order and initiative are the user's: set them only when the user asks.
- **Subtask**: a task with a parent task. It is in the project of its parent. Subtasks go to any depth. A parent closes after all its subtasks are done or dropped.
- **Idea**: a task with the status `idea`. It has a docket and needs no project.
- **Status**: `idea` (ask the user what it means first), `ready` (clear enough to start), `active`, `waiting` (needs the user), `in_review`, `done`, `dropped`.

## Read

```sh
tasks next keyforge                 # what waits for the user, what is active, and what is next
tasks next --docket Code            # the order of a docket: tier, then order
tasks list -p keyforge              # open tasks of a project
tasks list --docket Code --tier A   # also --initiative I-3, --status, --query
tasks show T-12                     # one task, with subtasks, notes, refs, blockers and cost
tasks projects
tasks dockets
tasks initiatives --docket Code
```

## Write

```sh
tasks add "Short title" -p keyforge/amasser --source user --body - <<'EOF'
## Goal

What changes, and why.

## Done when

- A condition that a person can check.

## Notes

Links, file names, limits and facts.
EOF
tasks add "A part of T-12" --parent T-12   # no project: it is the one of T-12
tasks add "A loose idea" --docket Life     # an idea needs no project
tasks edit T-15 --parent T-12              # a task becomes a subtask; none takes it out
tasks status T-12 active --if ready
tasks note T-12 --kind spec - < spec.md
tasks block T-12 --by T-9
```

## Rules

- Write a body in this form: `## Goal`, `## Done when` (a list of conditions that a person can check), `## Notes`. A short task can have only the Goal. Use the words of the user. Write for a reader with no context. Include links, file names and the reason.
- Search before you add: `tasks list` with the project and `--query`. Add a note to a task that exists.
- Use `--source user` for a thing that the user asked for, and `--source agent` for a thing that you found.
- Use `idea` unless the task says what done means. Most new tasks are ideas.
- You cannot change the title or the body of a task from the user. Add a note.
- The user starts each thread, and the docket does not start work: do not take a task from `tasks next` on your own. Suggest it and wait. When the user tells you to pick up a task, it is yours: read it, claim it with `--if ready`, set `waiting` when you need the user, and set `done` when it is live and proved. Ask first if it is an `idea`.
- You cannot close a tier (`tier close`) or edit a docket. The user does that.
- Split a task with more than one deliverable into subtasks. Each one can go live alone. Set the status of each one when it changes.
- `tasks next` shows the top task, not its subtasks. Look in `tasks show` for the next one.
- Claim a task with `--if`, so that two threads do not take the same task.
- A 404 can mean that the task is private. Do not look for another way to read it. Ask the user.
