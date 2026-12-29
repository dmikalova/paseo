# 0001: A thread is one agent across repos

Status: accepted (2026-12-28).

## Context

The workflow plugin runs a task as stages: intake, plan, build, check, review and pull request.

- Each stage is a new agent, so the user cannot continue one conversation to the end.
- A task has one repo, one worktree and one pull request.
- Cross-repo work is a list of child tasks. Each waits until the user merges the one before it.
- A merged pull request ends the task, before the deploy is checked.

The user works on projects that span repos. In a local Claude Code session on the parent folder, one
conversation goes from the idea to the deployed result.

## Decision

**A thread is one long-lived agent in one workspace. It makes a worktree in each repo that it
changes. It ends when the work is merged and deployed.**

- The workspace is a folder that holds the worktrees of the thread. It is not a git repo.
- The agent gets all the skills and decides when to use them. There are no role stages.
- Parent and child threads use the parent link of Paseo.
- The merge policy and the models are settings of the instance. One plugin serves both instances.

## Alternatives

| Alternative                                      | Why not                                                    |
| ------------------------------------------------ | ---------------------------------------------------------- |
| Extend the workflow plugin                       | One repo is in its data model, its review and its PR step  |
| One Paseo workspace for each repo worktree       | A thread on four repos becomes four rows in the sidebar    |
| Open the thread on `/workspace`                  | Two threads would change the same clone                    |
| A full clone of each repo in each thread         | It costs disk and time, and a worktree gives the same      |

## Consequences

- Paseo does not remove a worktree that it did not make. The plugin removes them at close.
- Nobody approves each merge on the personal instance. The review agent, the checks of the repo and
  the check of the deploy must find the problems.
