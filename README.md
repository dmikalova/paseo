# paseo

The [Paseo](https://paseo.sh) image that den runs, with the threads plugin, the agent profiles and the shared skills.

## Image

The image starts from `ghcr.io/getpaseo/paseo` and adds these tools:

- Claude Code, the agent CLI. `paseo-setup` installs the Antigravity CLI (`agy`) in the home at start-up, because it updates itself.
- `gh`, Go, `mage`, `lefthook` and `project-standards`, for the standard project check.
- `vp` (Vite+), `pnpm`, `deno`, `tofu` and `terramate`, for the shared lefthook hooks of project-standards, and `sops` for the infrastructure stacks. `vp` is a wrapper: it runs the Vite+ that the project installed, and the version in the image only when there is none. Run `vp install` first in a new clone or worktree. OpenTofu keeps its providers in `~/.cache/tofu-plugins` (`TF_PLUGIN_CACHE_DIR`), so all stacks share them. The image has no credentials, so `tofu validate` still needs access to the key of the SOPS files.
- Headless Chromium (`/usr/bin/chromium`), for the UI checks of the repos, and `chrome-devtools-mcp`. `paseo-setup` adds the `chrome-devtools` MCP server to Claude Code. Its command is `chrome-devtools-mcp-den`, a wrapper that starts the server headless, with a temporary profile, with no Chromium sandbox, and with no usage statistics.
- The [Modern Web Guidance](https://developer.chrome.com/docs/modern-web-guidance) CLI, for the `modern-web` skill. Use the `modern-web` command, a wrapper that turns off the usage data.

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
| `PASEO_SETUP_ANTHROPIC_API_KEY` | A Claude Console API key. The script writes it to `/tmp/paseo-secrets` and adds the `credit` provider: Claude Code through the `claude-credit` wrapper, which spends the monthly API credit of the plan. Without the key, the script removes the provider and drops its profile. |
| `PASEO_SETUP_SIGNING_KEY` | Base64 of an OpenSSH private key that has a passphrase. The script decodes it into `/tmp` with mode `0600`, removes the passphrase from that copy, and sets `gpg.format=ssh`, `user.signingkey`, `commit.gpgsign` and `tag.gpgsign` in the global git config. The key is never written to `/home` or `/workspace`. It also writes an allowed signers file next to the key, with the committer email, so `git log --show-signature` works. If the key or the passphrase is wrong, the script logs the error and leaves signing off, so the container still starts. |
| `PASEO_SETUP_SIGNING_KEY_PASSPHRASE` | The passphrase of that key. |
| `PASEO_SETUP_GCP_KEY` | The key of a Google service account, as one line of JSON. The script writes it to `/tmp/paseo-secrets/gcp-key.json` with mode `0600`, points `gcloud` and `bq` at it, sets the project, and then removes the variable from the environment. Other Google tools do not use the key. |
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
| Agent profiles (`daemon.agentProfiles`) | One profile for each model and thinking level. The Threads settings map each kind of work to a profile. The script drops a profile if its provider is not enabled. | [`etc/paseo/agent-profiles.json`](etc/paseo/agent-profiles.json) |
| System prompt (`daemon.appendSystemPrompt`) | The rules that every agent gets. | [`etc/paseo/system-prompt.md`](etc/paseo/system-prompt.md) |
| Paseo tools (`daemon.mcp`) | On. `ENABLE_TOOL_SEARCH=true` makes Claude Code load a tool schema only when it needs the tool. | `paseo-setup` |
| Browser tools (`daemon.browserTools`) | Off. These tools control the browser pane in the Paseo app, not a headless browser. Use Playwright in the container instead. | `paseo-setup` |
| Dictation and voice mode (`features.dictation`, `features.voiceMode`) | Off. Paseo shows their buttons even if they are off, so the `threads` plugin hides the buttons. The native phone app continues to show them. | `paseo-setup`, `plugins/threads/client/page.ts` |
| Orchestration skills (`agents.skills.selection`) | None. This repo installs all skills, so only one tool writes to `~/.claude/skills` and `~/.agents/skills`. | `paseo-setup` |

### Agent skills

The image has the skills from [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills). `paseo-setup` links each skill into `~/.agents/skills`, `~/.claude/skills` and `~/.gemini/config/skills` at each start. It removes the links to skills that the image no longer has. A skill that the user adds to these folders stays. This repo adds two more skills: `tracker`, for the `tasks` command, and `modern-web`, for the browser best practices. `modern-web` replaces the upstream skill of Modern Web Guidance, which is longer and runs the latest version with `npx`. Each folder also gets a `references` link, because a skill can cite `../../references/`. The system prompt tells each agent to look at the list of skills before each task. This repo leaves out the upstream `using-agent-skills` skill: it repeats the list that the agent already has, and it costs about 2,600 tokens for each task.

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

`paseo-setup` turns on plugins (`pluginsEnabled`) and installs the plugin as a directory source from `/usr/share/paseo/plugins/threads` at each start. The daemon compiles the plugin when it starts, so an image update brings the new code.

`paseo-setup` also removes the workflow plugin of older images from `~/.paseo/config.json`. It keeps the old tasks in `~/.paseo/workflow/tasks.json`, and it does not change the worktrees and branches of those tasks.

There are three kinds of threads:

| Kind | Use | Default profile |
| --- | --- | --- |
| Work | One piece of work or one tracker task. | `sonnet-medium` |
| Project | Owns a project or an initiative. It proposes what is next, and it opens a work thread for the task that you pick. | `opus-medium` |
| Research | One question. The result goes to the thread that asked. | `gemini-flash` |

A work thread looks in the tracker for its task when it starts, and links it. The thread splits a large task into subtasks and sets the status of each one. The close sets the task to done. An open subtask keeps the thread open: the thread does it or suggests it. If the user wants to stop, the task goes back to ready. Two threads cannot link the same task. A work thread cannot close before it looked for a task.

Plugins → **Threads** changes the profile of each kind of thread and of each kind of helper. If an instance does not have the profile, it uses the fallback profile.

### Threads in the sidebar

The sidebar shows the open threads under the **Threads** row. A child thread is indented under its parent. Tap a thread to open its agent. The agent gives its thread a title of a few words when it starts. Each thread shows its state:

| State | Meaning |
| --- | --- |
| `working` | The agent or a helper runs. |
| `waiting` | The turn of the thread ended, and it waits for an event, a background command or its open child threads. The mark is a gray clock. A long build and a wait for a scheduled job both show this state. The **Threads** screen names what it waits for, and the state of each child. |
| `needs you` | The thread has a question or a permission request, or its turn ended, nothing runs for it, and it has no open child. |
| `failed` | The last turn stopped with an error. |
| `closing` | The close check runs. |
| `paused` | The thread waits for the reset of a usage limit. |

The marks are the same as for a workspace in Paseo, except the clock. Amber needs you, red failed, purple works, and gray waits. The plugin changes the blue of Paseo to purple, in the web and desktop apps (`plugins/threads/client/page.ts`). A thread that needs you has an exclamation mark until you open it, and then a dot. The **Threads** screen gives each card the color of its status. In both places, the thread that you wrote to last comes first, together with its parent and children.

The plugin also gives Cmd+L (Ctrl+L on other systems) back to the browser. It unassigns the shortcut of Paseo in the storage of each browser, and Paseo reads that at the next load of the page. To use another key for the message box, set it in Settings → Shortcuts.

The arrow on the **Threads** row hides or shows the list. The device keeps your choice. If you made no choice, the list is open while it has 8 threads or less. To turn the list off, use the **Threads in the sidebar** switch in Plugins → **Threads**.

### Question cards

A thread asks a round of questions with the `ask_user` tool. The questions show on a card at the end of its chat, and at the top of the **Threads** screen. The recommended answers are already marked.

- To accept all recommendations, tap the button once.
- To decide something else, select a choice, write your own answer, or do both. Then send the answers.
- You can also answer in the chat. The card then goes away.

The tool does not wait for you. The agent ends its turn, and your answers come to it as your next message. The plugin keeps the open round in `threads.json`, so a card stays after a restart. A round accepts one set of answers. A new round replaces an open round, and the close of a thread removes it.

Claude Code has its own question tool, `AskUserQuestion`. It keeps the turn open, and a restart loses the question. The plugin turns it off in the folder of each thread.

To turn the cards off, use the **Question cards** switch. A thread then asks in the chat. A card that is already open stays until you answer it. An agent of a provider without plugin tools always asks in the chat.

### Skills button

The **Skills** button over the message box of each agent lists its skills and commands. The skills of this image are grouped by the phase of the work. The search looks in the names and the descriptions. A tap puts the command at the start of your message, and it does not send the message. The list is only in the app, so it adds nothing to the context of the agent.

If you add a skill to the image, add its name to a group in `plugins/threads/shared/skills.ts`. A test fails if a skill has no group.

### Thread tools

| Tool | What it does |
| --- | --- |
| `add_repo` | Makes a git worktree of a repo in the folder of the thread, on the branch `thread/<slug>`. |
| `run_helper` | Starts a helper: `worker`, `build`, `review`, `check` or `research`. Its report comes back as a message. The helper shows in the **Subagents** list of the thread, and it does not open a tab. A `research` helper reads pages with `curl`, because `agy` has a web search but no tool that reads a URL. |
| `wait_for`, `cancel_wait` | Wait for an event outside the thread. See below. |
| `land` | Pushes the commits of a repo after a rebase and the full pre-commit hook, and follows CI. The result comes back as a message. |
| `screenshots` | Takes pictures of pages on a phone and on a desktop, before and after a change. The thread shows them side by side in the chat. |
| `list_helpers`, `tell_helper`, `stop_helper` | Show the helpers of the thread, send a worker its next message, and end a helper. |
| `name_thread` | Sets the short title of the thread. |
| `link_item` | Links a work thread to the tracker item that it works on. |
| `ask_user` | Shows a round of questions on a card. |
| `open_thread`, `list_threads`, `tell_thread`, `tell_parent` | Work with other threads. |
| `close_thread` | Runs the close check. |

A thread folder is `~/.paseo/worktrees/threads/<slug>`. It starts empty. The clones in `/workspace` are shared, and threads only read them. A worktree uses the git history of the clone, so it is not a second copy.

A `worker` does one part of the work in one repo. It commits, but it does not push. After its report it is idle and keeps its context, so the thread can send it the findings of a review. The other helpers end after their report. An idle worker does not stop a close.

Claude Code has its own tools for subagents. The plugin turns them off in the folder of each thread, in `.claude/settings.json`. Paseo does not see such a subagent, a restart ends it, and the report of a helper that it starts goes to the thread and not to the subagent.

One local helper runs at a time on the instance, because the model server answers one request at a time. The other local helpers wait in a queue.

### Wait for an event

`wait_for` waits for something outside the thread, such as CI, a deploy, a scheduled job or a log line. The agent gives a reason, a check command, an interval and a deadline. Then it ends its turn.

- The plugin runs the check every 60 seconds, or at the interval of the agent. The wait uses no tokens.
- Exit code 0 means that the event happened. The output goes to the thread as a message. At the deadline, the thread gets the last output.
- The plugin keeps the waits in `threads.json`, so they continue after a restart. The agent is idle while it waits, so a wait does not hold back an update of the image.
- The **Threads** screen shows the reason. An open wait keeps the thread open.

The `paseo-no-polling` hook refuses `gh run watch`, a loop with a `sleep` of 1 minute or more, and any `sleep` of 5 minutes or more. It tells the agent to use `wait_for`. The plugin adds the hook in the folder of each thread, for Claude Code only. A helper that starts in a worktree does not get the hook.

### Review the work

A thread builds the full request before it starts a review:

1. It builds one feature or piece at a time. It commits each piece after the check command and the pre-commit hook pass.
2. When all the pieces are built, one `review` helper looks at all the commits that are not pushed, in all the repos of the thread.
3. The thread fixes the real problems and reviews the fixes again, as often as it is necessary. The reviewer marks each finding as `major` or `minor`. If all the findings are minor, the fixes do not get a new review.
4. It lands each repo.

If a piece needs the release of another repo first, the thread reviews and lands that repo first.

### Land a repo

`land` is the only way for a thread to push. The plugin does these steps:

1. It rebases on the remote default branch.
2. It runs the full pre-commit hook on the result (`lefthook run pre-commit --all-files`). A repo without a lefthook config has no hook to run.
3. It pushes the commit that passed. If another push came first, it starts again.
4. If it pushed to the default branch, it follows the CI of the commit, which includes the deploy jobs. A failed run goes to the thread with the end of its log.
5. If the thread gave a live check, it runs the check after CI ends well, until the check passes or the deadline comes.

The thread gets one message at the end. Steps 4 and 5 are a wait, so they show on the **Threads** screen and continue after a restart. If CI passed only after it ran again on the same commit, the message says so, and the thread must find the cause of the flaky test.

If the rebase has a conflict or the hook fails, a `fix` helper repairs it, and the landing starts again. The default profile of the helper is `sonnet-medium`. After 3 repairs, or if the repair is not clear, the thread asks you. If a repair changes logic, tests or the config of a check, the thread must review it before the next landing.

Two parts block all other pushes:

- The push URL of each worktree is not valid. This also stops a script, and a push that `gh` makes with git.
- `.claude/settings.json` in the thread folder denies `git push` and the `gh` commands that write to a branch. Claude Code obeys it also in the bypass mode.

`gh pr create` and `gh pr merge` still work. The block stops the habit of an agent, not an attack: an agent can change the config of its worktree.

`add_repo` installs the git hooks of the repo, so a commit runs them too.

### Temporary files

Each thread folder has a `tmp/` folder. Threads and helpers put pictures, logs and test builds there, not in `/tmp`:

- Paseo opens only files in the workspace. It refuses a link to `/tmp`.
- A restart of the container clears `/tmp`.
- `tmp/` is next to the worktrees, so git does not see it.

The thread shows a picture in the chat and links other files. The close removes the folder.

### Screenshots

`screenshots` opens the pages in the headless Chromium of the image. It reports HTTP errors, failed requests, script and console errors, and a page that is wider than the screen. The stage `check` gives only this report.

The stages `before` and `after` also take pictures. It matches the pages by their path, so the first pictures can come from the live site and the second from a local server. The pictures are in `tmp/screenshots/` in the thread folder, and the close removes them.

The browser is not signed in. For a private page, the thread gives the test sign-in of a local server, such as `/dev/sign-in` of keyforge-decks. The tool refuses a sign-in page that is not local.

### Close a thread

The agent closes the thread when the work is live, or you type `/close-thread`. The plugin checks these points in order:

1. No helper runs, and no question card is open.
2. No worktree has uncommitted, unpushed or stashed work, and all commits are on the default branch.
3. CI is green for the last commit of each repo.
4. A `check` helper compares your requests with the result and finds nothing left.

If all points pass, the plugin writes the result, the commits and the cost to the tracker item, sets the item to done (or to ready, if the user stops before the item is complete), removes the worktrees and archives the workspace. If one point fails, the thread stays open and gets the list of what is left.

If you archive the workspace in the app instead, Paseo warns you about unsaved work. A worktree with unsaved work stays on the disk.

### Limits and restarts

If a usage limit stops a turn, the plugin continues it after the limit resets. If the container restarts, Paseo continues the turns that ran (`agents.resumeOnStartup`). It tells each agent to ask an open question or permission request again. The plugin keeps its records in `~/.paseo/plugin-data/threads/threads.json`.

### Thread variables

| Variable | Meaning |
| --- | --- |
| `PASEO_THREADS_MERGE` | `push`: `land` pushes to the default branch. Any other value: `land` pushes the branch of the thread, the thread opens a pull request, and a person merges it. |
| `PASEO_THREADS_CLONES` | The folder of the shared clones. The default is `/workspace`. |
| `TASKS_TOKEN` | A personal token of `login.mklv.tech` with the scope `tasks:agents`. The `tasks` command reads it. |

### Develop

```sh
cd plugins/threads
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

CI/CD comes from [project-standards](https://github.com/dmikalova/project-standards). The kind is `image`. Each release on main pushes `ghcr.io/dmikalova/paseo:<version>` and `:latest`. den pins the version tag. After a bump there, den restarts each instance by itself when no agent of it works: merge a bump at any time. See `docs/paseo.md` in the den repo.

## Build locally

```sh
podman build -t paseo .
```
