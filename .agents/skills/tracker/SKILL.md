---
name: tracker
description: Reads and updates the user's tracker of projects, milestones and items with the `tasks` command. Use it when the user mentions a backlog, an item such as T-12, a milestone, what is next, or doing something later, and when a thread starts or finishes an item.
---

# Tracker

`tasks` is the one place for work that is planned, active or done. Each command has `--help` with an example. Add `--json` for data.

## Model

- **Project**: a path such as `keyforge/amasser`. A project can hold projects.
- **Milestone**: a number in a project. Milestone 1 comes before milestone 2. The same number in a child project belongs to the same milestone of its parent.
- **Item**: `T-12`. It has a title, a long Markdown body, a status, a priority from 1 (highest) to 4, and blockers.
- **Status**: `idea` (needs questions first), `ready` (clear enough to start), `active`, `waiting` (needs the user), `in_review`, `done`, `dropped`.

## Read

```sh
tasks next keyforge      # what waits for the user, what is active, and what is next
tasks list -p keyforge   # open items
tasks show T-12          # one item, with notes, links, blockers and cost
tasks projects
```

## Write

```sh
tasks add "Short title" -p keyforge/amasser --source user --body - <<'EOF'
Why it matters, what is known, what is open. Use the words of the user.
EOF
tasks status T-12 active --if ready
tasks note T-12 --kind spec - < spec.md
tasks block T-12 --by T-9
```

## Rules

- Search before you add: `tasks list` with the project. Add a note to an item that exists.
- Use `--source user` for a thing that the user asked for, and `--source agent` for a thing that you found.
- Use `idea` unless the item says what done means. Most new items are ideas.
- Write the body for a reader with no context. Include links, file names and the reason.
- You cannot change the title or the body of an item from the user. Add a note.
- Claim an item with `--if`, so that two threads do not take the same item.
- A 404 can mean that the item is private. Do not look for another way to read it. Ask the user.
