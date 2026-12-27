import { focusSkills, type FocusSkill, type Stage } from "../shared/contracts.ts";
import type { ChildSpec } from "./result.ts";
import type { Task } from "./store.ts";

const TASK_FILE =
  'The task is in TASK.md in the git folder of this worktree: run `cat "$(git rev-parse --absolute-git-dir)/TASK.md"`.';

const USER_TEXT = `The Paseo Inbox shows your last message to the user as you write it, like a chat reply, without the workflow block. The user does not open the repo or the plan file, so put everything that they need in the message itself. Write Markdown: short "###" sections, short bullet lists, and blank lines between blocks. Put file paths in backticks. Do not link to files.`;

const BLOCK_RULE = `End your last message with one fenced code block with the language "workflow" that holds one JSON object. The workflow reads only that block, and the user does not see it. If you need an answer from the user first, ask and do not add the block. For each question, give the context that the user needs to answer it without other reading, the options with the trade-off of each, and your recommendation.

${USER_TEXT}`;

const CHILD_FIELDS = `Each child task is an object with these fields:
- "repo": a folder name in /workspace
- "tier": "fix" or "feature"
- "title": a short title in the imperative
- "branch": a lowercase branch name such as "fix/short-name"
- "summary": what to do and why, so that an agent with no other context can do it
- "acceptance": a list of checks that show the child task is done
- "skills": focus skills, or []
- "from_branch": optional, a local branch in that repo that already has part of the work`;

// Names the skills that intake picked for this task, and the browser setup
// when one of them needs a browser.
function skillLine(task: Task): string {
  if (!task.skills.length) return "";
  const browser = task.skills.some(
    (s) => s === "browser-testing-with-devtools" || s === "frontend-ui-engineering",
  )
    ? " Chromium is at /usr/bin/chromium, and the chrome-devtools MCP server drives it headless. Run the site locally and check the changed pages in it. Run the repo's UI check (for example a uicheck mage target) if it has one."
    : "";
  return `\nAlso use these skills: ${task.skills.join(", ")}.${browser}\n`;
}

function noteLine(note: string | null): string {
  return note ? `\nNote from the user: ${note}\n` : "";
}

export function intakePrompt(request: string, repos: string[], roadmapText: string | null): string {
  const skills = (Object.entries(focusSkills) as [FocusSkill, string][])
    .map(([name, cue]) => `- ${name}: ${cue}`)
    .join("\n");
  return `You are the intake stage of the workflow. You only sort the task. You do not plan it or build it.

Rules:
- Do not create, change or delete any file. Do not run commands that change anything.
- Do not load or follow the skills that you list in the block. The later stages use them.
- Your answer is a short reply and the block below, or a short question to the user.

Read the task below. Pick the one repo it belongs to and the tier. Look at the repo (README, AGENTS.md, recent commits) only as much as you need to decide. If the task is not clear enough to start, ask the user short questions, one message at a time.

Tiers:
- fix: a small, clear change. It goes straight to build, check, review and a PR.
- feature: a new behavior that needs a short spec and plan before the build.
- project: work that needs a plan that the user approves before any build.
- debug: a bug with an unknown cause. Find the root cause first, then fix it.
- research: questions only. No code change and no PR.

Repos (folders in /workspace):
${repos.map((r) => `- ${r}`).join("\n")}

Task:
${request}
${roadmapText ? `\nRoadmap row:\n${roadmapText}\n` : ""}
Your reply to the user is short: the repo and the tier that you picked, and why, in 2 to 4 sentences, then your questions if you have any. Do not plan the work, list steps or write acceptance criteria. The plan stage reads the code and the docs and does that.

${BLOCK_RULE}

Block fields:
- "status": "ready"
- "repo": the folder name from the list, or the name of a new repo
- "new_repo": true only if the task needs a repo that does not exist yet, else false
- "repo_description": for a new repo, one sentence for its GitHub description
- "tier": one of fix, feature, project, debug, research
- "title": a short title in the imperative, under 70 characters
- "branch": a branch name such as "fix/short-name" or "feat/short-name", lowercase
- "skills": the skills from this list that the later stages need, or []:
${skills}

If the user later changes the tier or the repo, send a new block.`;
}

export function taskFile(task: Task): string {
  return `# ${task.title}

Tier: ${task.tier}
${task.notionUrl ? `Roadmap: <${task.notionUrl}>\n` : ""}
## Request

${task.request}

## Intake notes

${task.summary ?? ""}

## Acceptance

${task.acceptance.map((a) => `- ${a}`).join("\n") || defaultAcceptance(task)}
`;
}

// Intake writes no acceptance criteria: it reads too little to know them. The
// plan stage writes them after it reads the code and the docs.
function defaultAcceptance(task: Task): string {
  return task.tier === "feature" || task.tier === "project"
    ? `- The criteria in the plan file docs/plans/${slug(task)}.md are met. The plan stage writes them.`
    : "- The request is done, a test shows it, and the check of the repo passes.";
}

export function planPrompt(task: Task, note: string | null): string {
  return `You are the spec and plan stage of the workflow. ${TASK_FILE}
${noteLine(note)}${skillLine(task)}
Use the spec-driven-development and planning-and-task-breakdown skills. Write the spec and the plan to docs/plans/${slug(task)}.md, with the acceptance criteria of each task: TASK.md has none. Commit the plan file on this branch. Do not push. Do not write the code yet.
${task.tier === "project" ? `\nThis is a Project. Split the plan into child tasks that each make one PR, in the order that they must merge. A child task can be in another repo, for example a shared library before the repo that uses it. The workflow runs them one after another after the user approves the plan. The plan file ships with the first child task in this repo; put the code in the child tasks.\n` : ""}

${BLOCK_RULE}

Your reply to the user is the plan, in Markdown, with these sections:
- "### What changes": 3 to 6 bullets.
- "### How": the main steps, one line each.${task.tier === "project" ? '\n- "### Child tasks, in order": one line for each child task, with its tier, repo and title, in the order of the "children" field. The workflow starts these when the user approves.' : ""}
- "### Decisions for you": one bullet per open question. Give the question in bold, one or two sentences of context, the options with the trade-off of each, and your recommendation. The user answers in a note when they approve the plan, and your recommendation stands if they do not. Write "None." if there are no open questions.
- "### Risks": only real risks, or leave the section out.
Do not send the user to the plan file.

Block fields:
- "status": "done"
- "children": the child tasks in order${task.tier === "project" ? "" : ", or [] (only a Project has child tasks)"}
- "slices": ${task.tier === "project" ? "[] (the child tasks hold the code)" : 'the build tasks of the plan in order, one title each, such as "Task 1: Add the queue". A fresh agent builds each slice with only TASK.md, the plan file and the code, so each slice must make sense alone and end in a green check and a commit. Give [] for a change that one agent builds in one go'}

${CHILD_FIELDS}`;
}

export function buildPrompt(task: Task, note: string | null): string {
  const debug =
    task.tier === "debug"
      ? "Use the debugging-and-error-recovery skill. Find the root cause and prove it with a failing test before you fix it.\n"
      : "";
  const plan =
    task.tier === "feature" || task.tier === "project"
      ? `Follow the plan in docs/plans/${slug(task)}.md.\n${sliceLine(task)}`
      : "";
  return `You are the build stage of the workflow. ${TASK_FILE}
${noteLine(note)}${skillLine(task)}
${debug}${plan}${READ_RULE}
Use the incremental-implementation and test-driven-development skills. Run the check of the repo before each commit. Commit your work on this branch with conventional-commit messages.

Do not push. Do not open a PR. Do not merge. After your turn, the workflow runs the check command, then a review, then pushes and opens the PR.

If the task needs a change in another repo first, for example a release of a shared library, do not ask the user and do not push it. End with the status "needs_children" and list that work in "children". You can commit a start of the work on a new local branch in that repo and give it as "from_branch". The workflow runs each child task through its own build, check, review and PR. After the user merges them, it sends you back here to finish.

${BLOCK_RULE}

Your reply to the user says what you changed, in short. If you are blocked, it says what blocks you and gives your questions, with the context, the options and your recommendation for each.

Block fields:
- "status": "done"; "needs_children" if work in another repo must merge first; or "blocked" if you cannot finish without the user
- "children": for "needs_children", the child tasks in order, else []
- "pr_title": a conventional-commit title, under 70 characters${task.slices.length > 1 ? ", for the whole task, not only this slice" : ""}
- "pr_body": the PR description in Markdown: what changed and why, and how you tested it${task.slices.length > 1 ? ". Cover the whole task: the slices before this one are in `git log`" : ""}

${CHILD_FIELDS}`;
}

// Large reads fill the context, and a local model compacts and loses its
// place when it fills.
const READ_RULE =
  "Read large files in parts: grep for the lines you need, then read only that line range. Do not read a whole file of more than 300 lines.";

function sliceLine(task: Task): string {
  if (task.slices.length < 2) return "";
  const n = task.slice + 1;
  const earlier = n > 1 ? " The slices before it are committed on this branch." : "";
  return `Build only slice ${n} of ${task.slices.length}: "${task.slices[task.slice]}".${earlier} Do not start a later slice: after your commit and a green check, the workflow starts a fresh agent on the next one.\n`;
}

export function checkFailedPrompt(
  command: string,
  output: string,
  attempt: number,
  max: number,
): string {
  return `The check failed (attempt ${attempt} of ${max}). Command: \`${command}\`

Last lines of the output:

\`\`\`
${output}
\`\`\`

Find the cause and fix it. Do not weaken the check, a test or a lint rule. Commit the fix. Then end with the workflow block again.`;
}

export function uncommittedPrompt(): string {
  return `The worktree has changes that are not committed, or the branch has no new commits. Commit the work on this branch, then end with the workflow block again.`;
}

export function reviewPrompt(task: Task): string {
  return `You are the review stage of the workflow. ${TASK_FILE} Do not change any files.

${skillLine(task)}
Use the code-review-and-quality skill. Review the commits on this branch against origin/${task.defaultBranch}: run \`git diff origin/${task.defaultBranch}...HEAD\`. Check correctness against the task, tests, security, and simplicity. The check command already passed.

Ask for changes only for real problems, not for style that the formatter owns.

${BLOCK_RULE}

Block fields:
- "status": "done"
- "verdict": "approve" or "changes"
- "findings": a list of the problems to fix, each with the file and line`;
}

export function rereviewPrompt(): string {
  return `The build stage changed the branch after your review. Review the new commits the same way. End with the workflow block again.`;
}

export function reviewFindingsPrompt(findings: string[], attempt: number, max: number): string {
  return `The review asks for changes (round ${attempt} of ${max}):

${findings.map((f) => `- ${f}`).join("\n")}

Fix each finding, or explain in your reply why a finding is wrong. Commit the changes. Then end with the workflow block again.`;
}

export function conflictsPrompt(task: Task, into: string, error: string): string {
  return `You are the conflicts stage of the workflow. ${TASK_FILE}

This failed: ${error}

Run \`git fetch origin\`, then \`git merge --no-edit ${into}\`. Do not rebase, and do not rewrite commits that are already pushed. Resolve each conflict so that both sides keep their intent: read TASK.md and the commits on each side to learn it. Run the check of the repo. Commit the merge. Do not push: the workflow pushes after its check and review.

If a conflict needs a choice that only the user can make, ask and do not add the block.

${BLOCK_RULE}

Your reply to the user lists the conflicts and how you resolved each one, in short.

Block fields:
- "status": "done", or "blocked" if you cannot finish without the user`;
}

export function researchPrompt(task: Task, note: string | null): string {
  return `You are the research stage of the workflow. Do not change any files. The task:

${task.request}

${task.summary ?? ""}
${noteLine(note)}
Research the question. Use the source-driven-development skill: cite the sources. Your reply to the user is the findings, in Markdown, with the sources.

${BLOCK_RULE}

Block fields:
- "status": "done"`;
}

function slug(task: Task): string {
  return (task.branch ?? task.id).replace(/^[a-z]+\//, "").replace(/[^a-z0-9-]+/g, "-");
}

export function limitPrompt(): string {
  return `A usage limit stopped your last turn, and it has reset. Check the state of the files and git, then continue the same stage where you left off. End with the workflow block as before.`;
}

// The answer to a turn that ended without a block. An agent that is done but
// forgot the block replies to a bare "Continue." the same way each time, so
// this asks for the block by its fields.
export function continuePrompt(stage: Stage | null, note: string | null): string {
  const fields =
    stage === "build"
      ? ' For this stage, the object has "status", "pr_title" and "pr_body", as in your first instructions: {"status": "done", "pr_title": "fix: ...", "pr_body": "..."}.'
      : "";
  return `${note ?? "Continue."}

The workflow goes on only after a message that ends with the workflow block. If the work of this stage is done, do not only say so: end your reply with the fenced "workflow" block.${fields} If work is left, do it first, then end with the block. Leave the block out only if you need an answer from the user.`;
}

export function resumePrompt(): string {
  return `The workflow restarted while you worked, and your last turn stopped. Check the state of the files and git, then continue the same stage where you left off. End with the workflow block as before.`;
}

export function childRequest(parent: Task, spec: ChildSpec): string {
  const from = spec.from_branch
    ? `\n\nThe local branch ${spec.from_branch} in this repo already has part of the work. Start by merging it into your branch.`
    : "";
  return `${spec.summary}${from}\n\nThis is a child task of "${parent.title}" in ${parent.repo ?? parent.newRepo?.name ?? "another repo"}. That task goes on after this one merges.`;
}

export function childrenDonePrompt(summary: string): string {
  return `The child tasks ended:\n${summary}\n\nA merge to the default branch starts a release in most repos. Check for the new versions (for example with \`gh release list\`), update this repo to use them, and finish the task. Then end with the workflow block as before.`;
}

export function newRepoRequest(name: string, description: string, owner: string): string {
  return `Add a new GitHub repo ${owner}/${name} with the description "${description}". Add it where this repo manages the other GitHub repos (for example the repositories map in github/${owner}/main.tf), with the same settings and topics as similar repos. Do not create the repo with gh. CI applies the change after the merge.`;
}
