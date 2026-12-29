# paseo

The [Paseo](https://paseo.sh) image that den runs, with the threads and workflow plugins, the agent profiles and the shared skills.

## Image

The image starts from `ghcr.io/getpaseo/paseo` and adds these tools:

- Claude Code, the agent CLI. `paseo-setup` installs the Antigravity CLI (`agy`) in the home at start-up, because it updates itself.
- `gh`, Go, `mage`, `lefthook` and `project-standards`, for the standard project check.
- `vp` (Vite+), `pnpm`, `deno`, `tofu` and `terramate`, for the shared lefthook hooks of project-standards, and `sops` for the infrastructure stacks. `vp` is a wrapper: it runs the Vite+ that the project installed, and the version in the image only when there is none. Run `vp install` first in a new clone or worktree. OpenTofu keeps its providers in `~/.cache/tofu-plugins` (`TF_PLUGIN_CACHE_DIR`), so all stacks share them. The image has no credentials, so `tofu validate` still needs access to the key of the SOPS files.
- Headless Chromium (`/usr/bin/chromium`), for the UI checks of the repos, and `chrome-devtools-mcp`. `paseo-setup` adds the `chrome-devtools` MCP server to Claude Code. Its command is `chrome-devtools-mcp-den`, a wrapper that starts the server headless, with a temporary profile, with no Chromium sandbox, and with no usage statistics.

- Rootless podman with the `docker` command, so that agents can build and run containers. See [Containers](#containers).

The image also has `/etc/claude-code/managed-settings.json`. This file turns off the Claude attribution in commits and pull requests. It also stops agents from running Python in the shell, because the image has no Python. An agent or a project cannot override a managed setting.

All versions are pinned in the `Dockerfile`. Renovate reads the `# renovate:` comments and updates the versions.

## Start-up setup

`/usr/local/bin/paseo-setup` runs before the upstream entrypoint and then execs it. den sets the variables below. Each one is optional, and its step is skipped when it is empty. `GIT_AUTHOR_*` and `GIT_COMMITTER_*` set the git identity, so the script does not set `user.name` or `user.email`.

| Variable | Meaning |
| --- | --- |
| `PASEO_SETUP_OWNERS` | GitHub owners, comma-separated, such as `dmikalova,goodship-io`. Once the daemon is healthy, the script runs `paseo clone <owner/repo> --protocol https --dir /workspace` for each repo of each owner that is not in `/workspace` yet. A repo that is already in `/workspace` but not listed by `paseo project ls` is registered with `paseo project create`. A clone that is already there and has no changes is updated with `git pull --ff-only`. Archived repos and forks are skipped. |
| `PASEO_SETUP_PROVIDERS` | Agent providers to keep, comma-separated, such as `claude,antigravity`. The script disables every other built-in provider (`claude`, `codex`, `copilot`, `opencode`, `pi`, `omp`, `antigravity`, `muse`, `mistral-vibe`) in `~/.paseo/config.json` and keeps the other keys. If `antigravity` is kept, the script installs `agy` in `~/.local/bin` when it is not there (see [Antigravity login](#antigravity-login)). The terminal profiles in the UI are set to the same CLIs, in the same order. |
| `PASEO_SETUP_LOCAL_URL` | The URL of a local model server with the Anthropic Messages API, such as `http://127.0.0.1:11434` for llama-swap on den. With `PASEO_SETUP_LOCAL_MODELS`, the script adds the `local` provider: Claude Code against that server. `WebSearch` and `WebFetch` are off for it. |
| `PASEO_SETUP_LOCAL_MODELS` | The local model names, comma-separated. The first one is the default and is used for every Claude model tier. |
| `PASEO_SETUP_LOCAL_CONTEXT` | The context window of the local models, in tokens. The default is `32768`. Claude Code compacts the conversation at this size. Set the same size on the model server. |
| `PASEO_SETUP_ANTHROPIC_API_KEY` | A Claude Console API key. The script writes it to `/tmp/paseo-secrets` and adds the `credit` provider: Claude Code through the `claude-credit` wrapper, which spends the monthly API credit of the plan. Without the key, a `credit-` profile of the workflow uses the profile without the prefix. |
| `PASEO_SETUP_SIGNING_KEY` | Base64 of an OpenSSH private key that has a passphrase. The script decodes it into `/tmp` with mode `0600`, removes the passphrase from that copy, and sets `gpg.format=ssh`, `user.signingkey`, `commit.gpgsign` and `tag.gpgsign` in the global git config. The key is never written to `/home` or `/workspace`. It also writes an allowed signers file next to the key, with the committer email, so `git log --show-signature` works. If the key or the passphrase is wrong, the script logs the error and leaves signing off, so the container still starts. |
| `PASEO_SETUP_SIGNING_KEY_PASSPHRASE` | The passphrase of that key. |
| `NOTION_TOKEN` | A Notion internal integration token. The script writes it to `/tmp/paseo-secrets/notion-token` with mode `0600`, adds the `notion` MCP server to Claude Code (user scope), and then removes the variable from the environment. The server command is `notion-mcp`, a wrapper that reads the token file and starts `notion-mcp-server`, so no config file holds the token. If the variable is empty, the script removes the server. The script does not add the server to `agy`, because `agy` has no tool search and loads all tool definitions at the start. It removes a `notion` server from `agy` if the image added it before. Share each Notion page that agents need with the integration. The script changes or removes the server only if its command is `notion-mcp`. A `notion` server that you add yourself is kept (see [MCP servers that you add](#mcp-servers-that-you-add)). |

### MCP servers that you add

The script manages only the MCP servers in the `MCP_SERVERS` and `STATIC_MCP_SERVERS` lists of `paseo-setup`. It owns a server only while the server command is the image wrapper. It never changes or removes a server that you add with `claude mcp add` or `agy mcp add`, also if the name is the same. Claude Code keeps the server config and the OAuth credentials in the home volume, so they stay after a restart.

Use this for a hosted server with OAuth, for example Notion in a workspace that blocks integration tokens. Leave `NOTION_TOKEN` empty for that instance, and then run:

```sh
ssh -t den podman exec -it paseo-work claude mcp add --transport http --scope user --callback-port 53682 notion https://mcp.notion.com/mcp
ssh -t den podman exec -it paseo-work claude
```

In Claude Code, run `/mcp`, select `notion`, and open the sign-in URL in a browser. The browser then fails to load `localhost:53682`. Copy that URL from the address bar and paste it into the Claude Code prompt.

### Antigravity login

Google AI Pro and Ultra plans work only in the Antigravity CLI. Gemini CLI stopped serving these plans on 2026-06-18, so the image does not have it. The login cannot be automated. Run `agy` once in each instance, choose **Google OAuth**, open the URL, and paste the code back:

```sh
ssh -t den podman exec -it paseo /home/paseo/.local/bin/agy
```

Use `paseo-work` for the work instance. `agy` keeps the login in `~/.gemini/oauth_creds.json`, in the home that is backed up, so it lasts across restarts and image updates. Press Ctrl+C twice after the login.

### Agents settings

The image owns the values of the **Agents** tab in the Paseo settings. `paseo-setup` writes them to `~/.paseo/config.json` at each start, so a change in the UI lasts only until the next start. Change them in this repo:

| Setting | Value | Source |
| --- | --- | --- |
| Agent profiles (`daemon.agentProfiles`) | One profile for each model and thinking level. The workflow plugin maps each stage to a profile. The script drops a profile if its provider is not enabled. | [`etc/paseo/agent-profiles.json`](etc/paseo/agent-profiles.json) |
| System prompt (`daemon.appendSystemPrompt`) | The rules that every agent gets. | [`etc/paseo/system-prompt.md`](etc/paseo/system-prompt.md) |
| Paseo tools (`daemon.mcp`) | On. `ENABLE_TOOL_SEARCH=true` makes Claude Code load a tool schema only when it needs the tool. | `paseo-setup` |
| Browser tools (`daemon.browserTools`) | Off. These tools control the browser pane in the Paseo app, not a headless browser. Use Playwright in the container instead. | `paseo-setup` |
| Orchestration skills (`agents.skills.selection`) | None. This repo installs all skills, so only one tool writes to `~/.claude/skills` and `~/.agents/skills`. | `paseo-setup` |

### Agent skills

The image has the skills from [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills). `paseo-setup` links each skill into `~/.agents/skills`, `~/.claude/skills` and `~/.gemini/config/skills` at each start. It removes the links to skills that the image no longer has. A skill that the user adds to these folders stays. This repo adds two skills of its own: `grilling`, for the questions before a task, and `tracker`, for the `tasks` command. The skills cite `../../references/`, so each folder also gets a `references` link. The system prompt tells each agent to start with the `using-agent-skills` skill.

The skills are in `.agents/skills`, and `skills-lock.json` records their hashes. The `.claude/skills` links let agents that work on this repo use them too. To update the skills, run this command and commit the changes:

```sh
npx skills update -y
```

The CLI does not copy the shared `references` folder. Copy it from the same commit of the upstream repo to `.agents/references`. Do not edit the upstream files.

### Folder trust

Claude Code asks to trust each folder, and it keeps the answer per path in `~/.claude/.claude.json` (`projects["<path>"].hasTrustDialogAccepted`). Trust does not pass from a folder to its subfolders, and every Paseo worktree gets a new random path. So trust has two parts, and both use `paseo-trust <dir>...`:

- `paseo-setup` trusts each repo in `/workspace` when it clones the repo or finds it.
- A worktree setup hook in `paseo.json` trusts each new worktree: `{"worktree": {"setup": "paseo-trust \"$PASEO_WORKTREE_PATH\""}}`. Paseo reads `paseo.json` from each project, so a repo needs this hook in its own `paseo.json`. This repo has it.

## Threads plugin

[`plugins/threads`](plugins/threads) is a Paseo plugin. A thread is one agent that takes one piece of work to the end, across as many repos as it needs. Open the **Threads** screen from the sidebar or from the Command Center (⌘K, "thread"). The design is in [`docs/plans/threads.md`](docs/plans/threads.md).

There are three kinds of threads:

| Kind | Use | Default profile |
| --- | --- | --- |
| Work | One piece of work or one tracker item. | `sonnet-medium` |
| Project | Owns a project or a milestone. It proposes what is next, and it opens a work thread for the item that you pick. | `opus-medium` |
| Research | One question. The result goes to the thread that asked. | `gemini-flash` |

Settings → **Threads** changes the profile of each kind of thread and of each kind of helper. If an instance does not have the profile, it uses the fallback profile.

### Thread tools

| Tool | What it does |
| --- | --- |
| `add_repo` | Makes a git worktree of a repo in the folder of the thread, on the branch `thread/<slug>`. |
| `run_helper` | Starts a background agent: `build`, `review`, `check` or `research`. Its report comes back as a message. |
| `open_thread`, `list_threads`, `tell_thread`, `tell_parent` | Work with other threads. |
| `close_thread` | Runs the close check. |

A thread folder is `~/.paseo/worktrees/threads/<slug>`. It starts empty. The clones in `/workspace` are shared, and threads only read them. A worktree uses the git history of the clone, so it is not a second copy.

One local helper runs at a time on the instance, because the model server answers one request at a time. The other local helpers wait in a queue.

### Close a thread

The agent closes the thread when the work is live, or you type `/close-thread`. The plugin checks these points in order:

1. No helper runs.
2. No worktree has uncommitted, unpushed or stashed work, and all commits are on the default branch.
3. CI is green for the last commit of each repo.
4. A `check` helper compares your requests with the result and finds nothing left.

If all points pass, the plugin writes the result, the commits and the cost to the tracker item, sets the item to done, removes the worktrees and archives the workspace. If one point fails, the thread stays open and gets the list of what is left.

If you archive the workspace in the app instead, Paseo warns you about unsaved work. A worktree with unsaved work stays on the disk.

### Limits and restarts

If a usage limit stops a turn, the plugin continues it after the limit resets. If the container restarts, Paseo continues the turns that ran (`agents.resumeOnStartup`). The plugin keeps its records in `~/.paseo/plugin-data/threads/threads.json`.

### Thread variables

| Variable | Meaning |
| --- | --- |
| `PASEO_THREADS_MERGE` | `push`: the thread pushes to the default branch after its review and checks. Any other value: the thread opens a pull request, and a person merges it. |
| `PASEO_THREADS_CLONES` | The folder of the shared clones. The default is `/workspace`. |
| `TASKS_TOKEN` | The agent token of the tracker. The `tasks` command reads it. |

## Workflow plugin

[`plugins/workflow`](plugins/workflow) is a Paseo plugin. It runs each task through fixed stages and shows the work that needs you in one **Inbox** screen. Open it from the sidebar or from the Command Center (⌘K, "workflow").

`paseo-setup` turns on plugins (`pluginsEnabled`) and installs the plugin as a directory source from `/usr/share/paseo/plugins/workflow` at each start. The daemon compiles the plugin when it starts, so an image update brings the new code.

### Stages

| Tier | Stages |
| --- | --- |
| Fix | intake → build → check → review → PR |
| Debug | intake → you approve → build (root cause first) → check → review → PR |
| Feature | intake → you approve → spec and plan → build → check → review → PR |
| Project | intake → you approve → spec and plan → you approve the plan → build → check → review → PR |
| Research | intake → you approve → research → you save or close the findings |

- **Intake:** start a task in the Inbox. The intake agent picks the repo, the tier and the skills, and can ask you questions first. Its reply gives only the repo, the tier and why: it does not plan the work or write acceptance criteria. The plan stage writes those after it reads the code and the docs. It changes no files. A Fix task starts at once. The other tiers wait for your approval.
- **Skills:** each stage prompt names the Addy skills of its stage. Intake also picks focus skills for the task, for example `frontend-ui-engineering`, `browser-testing-with-devtools` or `performance-optimization`. The plan, build and review prompts name them. A UI skill also tells the agent to check the pages in Chromium. The list is `focusSkills` in [`shared/contracts.ts`](plugins/workflow/shared/contracts.ts).
- **Spec and plan:** one session writes the spec and the plan to `docs/plans/<branch>.md` and commits it.
- **Build:** an agent writes and commits the code in a new worktree. It does not push. When the plan of a feature lists build slices, a fresh agent builds each slice, and the check runs after each one. A fresh agent per slice keeps the context small, so a local model does not fill its context and compact.
- **Check:** the plugin runs the check, not an agent: `mage ci:check` when the repo has magefiles, else `project-standards check`. A failure goes back to the build agent with the last 100 lines of output. When a local agent fails the check twice, a new agent on the next profile in the escalation list takes over the branch.
- **Review:** a separate session reviews `git diff origin/<default>...HEAD`. A rejection goes back to the build agent. After a later build, the same review session reviews again.
- **Ship:** the plugin pushes the branch and opens the PR with `gh`, assigned to you. You merge from the Inbox (`gh pr merge --squash --delete-branch`). If GitHub refuses the merge or the push, a new agent on the `conflicts` profile merges the other side into the branch (`git merge`, never a rebase or a force push). Then the check and the review run again, and the plugin pushes. The plugin also checks the open PRs every 10 minutes, so a merge or a close on GitHub ends the task.

After 3 failed checks or 3 rejected reviews, the task waits for you. Change the limit in **Settings → Plugins → Workflow**.

### Child tasks

A task can wait for child tasks. Each child task runs through its own build, check, review and PR. The parent shows as `blocked` until its children end. Children run one after another.

- **Work in another repo:** a build agent that needs a change in another repo first, such as a shared library release, ends with `needs_children` and the child tasks. After you merge them, the build agent continues and updates the repo to the new versions.
- **A Project plan:** the plan lists its child tasks in order. **Build it** starts them. The plan file ships with the first child task in the same repo. The Project is done when all children are done.
- **A new repo:** intake can name a repo that does not exist. The first child task adds it to the `reposRepo` (default `infrastructure`), which manages the GitHub repos. After you merge that PR and CI makes the repo, the plugin clones it into `/workspace` and starts the task there.

If a child task closes without a merge, the parent waits for you: **Go on anyway** or **Close**. Close on a parent also closes its children that did not start.

### Stage results

Each stage agent ends its last message with a fenced `workflow` block that holds one JSON object. The plugin reads only that block. A turn that ends without the block is a question: the task waits for you, and you answer in the Inbox or with **Open agent**. **Continue** also reminds the agent of the block, so an agent that is done but forgot the block does not ask again. An invalid block goes back to the agent two times, then to you.

### The Inbox

The Inbox shows one task that needs you at a time, as a card at the top: **Needs you · 1 of n**. When you act on it, the next task comes in. A new task that starts to wait never takes the place of the card. The other waiting tasks show under the New task form as **Up next** rows, with no action buttons. You act on a task when it is the card. Running tasks follow, newest first, and then **Show finished**.

The queue puts work that is close to done before new work:

1. **Blocked:** a question from an agent, an error, or a child task that closed without a merge.
2. **Finish:** a PR, a review, a failed check or research findings.
3. **Start:** a tier or a plan to approve.

In each group, the task that waited longest comes first. **Later** puts the card at the back of the queue, behind every task that you did not put off, and the next task comes in. Tasks that you put off come back in the order you put them off, and show a **Later** chip in Up next. Later does not tell the agent anything, and the task still counts as waiting. The server keeps the card and the queue in `tasks.json`, so every device shows the same card, after a reload and after a restart.

Each card shows the task, the tier, the repo, the stage, the profile, the cost so far, and the last check result. Under them is the last message of the agent, as the agent wrote it, without its `workflow` block: the same text that **Talk** shows at the end of the agent. The agents write that message for you, so no summary stands between you and the agent. A card that the workflow writes itself, such as a failed check, shows its own message. The actions depend on what the task waits for: for example **Start**, **Build it**, **Try again**, **Merge**, **Send back** or **Close**. Text in the note box goes with the action that you choose, and the main button shows it, for example **Build it with note**. **Send back**, **Fix with note** and **Ask more** need a note. **Stop** on a running task asks first, then archives its agents and closes it. **Start over** on an intake card, and **Start again** on a closed task, start a new task with the same request. **Escalate** runs the stage again on the next profile in this list: `flint-local`, `sonnet-medium`, `opus-medium`, `opus-high`, `fable-high`. **Talk** opens the agent.

The **Inbox** row in the sidebar shows the number of tasks that wait for you, and `▶ n` for the running tasks.

The usage on a card reads like `$1.20 · 450k tokens | −$0.40 local · 120k tokens`. The first part is the paid work: the `total_cost_usd` that Claude reports, and the tokens. With the subscription token, it is the API price of the work, not a charge. The second part shows only when a `local` agent ran on the den GPU: what its tokens would cost on Claude Sonnet 5.5, and the tokens. The line next to **Show finished** adds up all tasks. Tasks from before the split show their old cost as paid, with no tokens.

### Agents

- Each stage uses a profile from [`etc/paseo/agent-profiles.json`](etc/paseo/agent-profiles.json). The defaults: intake `credit-sonnet-medium`, plan `opus-medium`, build `flint-local`, review `credit-sonnet-medium`, research `opus-medium`, conflicts `credit-sonnet-medium`. `flint-local` is Flint on den, the free local model. Change them in **Settings → Plugins → Workflow**.
- The plugin starts its agents in the `bypassPermissions` mode, so a build does not stop for each tool call. A permission request still shows in the Inbox.
- The intake and research agents run in background workspaces. Open them with **Talk**.

### Lanes

The plugin runs its agent turns in two lanes, so paid agents do not run in parallel:

- **Paid:** agents on Claude or Antigravity. One turn at a time by default.
- **Local:** agents on the `local` provider, the den model server. The GPU serves one agent at a time, so one turn at a time by default.

One paid turn and one local turn can run at the same time. A turn that has no room waits in its lane queue, and the Running list shows it with a `queued · paid #2` chip. A turn holds its slot from the prompt to the end of the turn. A task that waits for you holds no slot. The check, the push and the merge use no agent, so they use no slot. Agents that you start outside the workflow do not count.

The queue starts work that is close to done first: a prompt to an agent that already runs a task, and the build, review and conflicts stages. Then plan and research, then intake. In each group, the turn that queued first starts first. **Stop** on a queued task closes it, and no agent starts for it.
- **Usage limits:** when a turn ends at a usage limit, the task does not go to Needs you. The same agent's turn goes back in the queue until the reset time in the notice, or for 30 minutes if there is none. No other turn of that provider starts until then. The card shows `paused until`. A spend limit has no reset time, so it still goes to Needs you.

Change the limits in **Settings → Plugins → Workflow → Limits**: **Paid agents at once** and **Local agents at once**, from 1 to 4 or **No limit**. Set **Paid agents at once** to **No limit** on the work instance (`paseo-work`), so its agents run in parallel. A lower limit does not stop the running turns.

### Roadmap

The stage agents write their summaries and questions for the Inbox, like a chat reply: Markdown sections, with the context, options and a recommendation for each question. A plan card has a "Decisions for you" section; answer it in the note when you approve the plan. The Inbox puts file paths in code format, because Paseo otherwise links names such as `plan.md` to pages that do not exist.

The plugin uses the Notion API with the token that `paseo-setup` writes to `/tmp/paseo-secrets/notion-token`. The stage agents get the task in `TASK.md` in the git folder of the worktree (`git rev-parse --absolute-git-dir`), not through Notion MCP. That folder is outside the working tree, so the file is never committed and the repo's linters do not read it.

- Give a Roadmap row URL when you start a task, or the plugin makes a row after intake.
- The plugin sets **Status** (Active, In review, Done), **Tier**, **Branch**, **PRs** and **Cost**.
- A Research result goes to the row when you choose **Save note**.

### State

The plugin keeps its tasks in `~/.paseo/workflow/tasks.json`. After a restart, the plugin continues each task whose agent finished while the plugin was down. The lane queues and slots are in the same file. After a restart, and every minute, the plugin frees the slot of an agent that has no active turn.

### Develop

```sh
cd plugins/workflow # or plugins/threads
npm install
npm run typecheck
npm test
```

## Containers

Agents run `docker` or `podman` in the container. This is rootless podman in a rootless podman container. The image has these parts:

- `newuidmap` and `newgidmap` have file capabilities in place of the setuid bit. In the den container, the setuid helpers cannot write the ID map of the inner user namespace.
- `/etc/subuid` and `/etc/subgid` give `paseo` every other ID of the outer namespace.
- `/etc/containers/containers.conf` has the settings of `quay.io/podman/stable`. The inner containers share the network, IPC and UTS namespaces of the outer container.
- Storage is overlay through `fuse-overlayfs`, in `~/.cache/containers/storage`. den mounts `~/.cache` from its cache area, so the images stay out of the home backup. Short image names resolve on Docker Hub.
- The entrypoint clears the ambient capabilities with `setpriv`, so Paseo and the agents have no effective capabilities.

den must run the container with these settings. den has them in `paseo.container.d/`:

- `/dev/fuse`.
- The capabilities `CHOWN DAC_OVERRIDE FOWNER FSETID KILL SETFCAP SETGID SETPCAP SETUID SYS_CHROOT` in the bounding set. Root in the inner user namespace cannot use a capability that is not in this set.
- `NoNewPrivileges=false`. With it on, `newuidmap` does not get its file capabilities.
- `--security-opt unmask=/proc/*`. Debian 12 has podman 4.3, which cannot mount `/proc` for an inner container while paths in the outer `/proc` are masked.
- `--security-opt label=disable`.

## Release

CI/CD comes from [project-standards](https://github.com/dmikalova/project-standards). The kind is `image`. Each release on main pushes `ghcr.io/dmikalova/paseo:<version>` and `:latest`. den pins the version tag.

## Build locally

```sh
podman build -t paseo .
```
