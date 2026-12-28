import { focusSkills, type FocusSkill } from "../shared/contracts.ts";
import type { SplitTaskRef } from "./split.ts";
import type { Task } from "./store.ts";

const BLOCK_RULE = `End your last message with one fenced code block with the language "workflow" that holds one JSON object. The workflow reads only that block. If you need an answer from the user first, ask the question and do not add the block.`;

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

export function intakePrompt(
  request: string,
  repos: string[],
  roadmapText: string | null,
  openTasks: SplitTaskRef[] = [],
): string {
  const skills = (Object.entries(focusSkills) as [FocusSkill, string][])
    .map(([name, cue]) => `- ${name}: ${cue}`)
    .join("\n");
  const openTasksText = openTasks.length
    ? `Open tasks in this workflow that are still in progress:\n${openTasks.map((t) => `- ${t.id.slice(0, 6)} · ${t.tier ?? "?"} · ${t.repo ?? "?"} · ${t.phase} · ${t.title}`).join("\n")}\n`
    : "";
  return `You are the intake stage of the workflow. You only sort the task. You do not plan it or build it.

Rules:
- Do not create, change or delete any file. Do not run commands that change anything.
- Do not load or follow the skills that you list in the block. The later stages use them.
- Your answer is only the block below, or a short question to the user.

Read the task below. Pick the one repo it belongs to and the tier. Look at the repo (README, AGENTS.md, recent commits) only as much as you need to decide. If the task is not clear enough to start, ask the user short questions, one message at a time.

Tiers:
- fix: a small, clear change. It goes straight to build, check, review and a PR.
- feature: a new behavior that needs a short spec and plan before the build.
- project: work that needs a plan that the user approves before any build.
- debug: a bug with an unknown cause. Find the root cause first, then fix it.
- research: questions only. No code change and no PR.

Repos (folders in /workspace):
${repos.map((r) => `- ${r}`).join("\n")}
${openTasksText}
Task:
${request}
${roadmapText ? `\nRoadmap row:\n${roadmapText}\n` : ""}
${BLOCK_RULE}

Block fields:
- "status": "ready"
- "repo": the folder name from the list
- "tier": one of fix, feature, project, debug, research
- "title": a short title in the imperative, under 70 characters
- "branch": a branch name such as "fix/short-name" or "feat/short-name", lowercase
- "summary": what to do and why, in 2 to 5 sentences
- "acceptance": a list of checks that show the task is done
- "skills": the skills from this list that the later stages need, or []:
${skills}

If the user later changes the tier or the repo, send a new block.`;
}

export function taskFile(task: Task): string {
  const steering = task.steering ?? [];
  const added = steering
    .filter((item) => item.mode === "add")
    .flatMap((item) => item.text.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => `- ${line}`));
  const steeringLines = steering
    .filter((item) => item.mode === "steer")
    .map((item) => `- ${item.text}`);
  const queued = steering.length
    ? `

## Added

${added.join("\n") || "- None."}

## Steering

${steeringLines.join("\n") || "- None."}
`
    : "";
  return `# ${task.title}

Tier: ${task.tier}
${task.notionUrl ? `Roadmap: <${task.notionUrl}>\n` : ""}
## Request

${task.request}

## Summary

${task.summary ?? ""}

## Acceptance

${task.acceptance.map((a) => `- ${a}`).join("\n") || "- See the summary."}
${queued}`;
}

export function planPrompt(task: Task, note: string | null): string {
  return `You are the spec and plan stage of the workflow. TASK.md in this folder holds the task.
${noteLine(note)}${skillLine(task)}
Use the spec-driven-development and planning-and-task-breakdown skills. Write the spec and the plan to docs/plans/${slug(task)}.md. Commit the plan file on this branch. Do not push. Do not write the code yet.

${BLOCK_RULE}

Block fields:
- "status": "done"
- "summary": the plan in short, with the file path`;
}

export function buildPrompt(task: Task, note: string | null): string {
  const debug =
    task.tier === "debug"
      ? "Use the debugging-and-error-recovery skill. Find the root cause and prove it with a failing test before you fix it.\n"
      : "";
  const plan =
    task.tier === "feature" || task.tier === "project"
      ? `Follow the plan in docs/plans/${slug(task)}.md.\n`
      : "";
  return `You are the build stage of the workflow. TASK.md in this folder holds the task.
${noteLine(note)}${skillLine(task)}
${debug}${plan}Use the incremental-implementation and test-driven-development skills. Run the check of the repo before each commit. Commit your work on this branch with conventional-commit messages.

Do not push. Do not open a PR. Do not merge. After your turn, the workflow runs the check command, then a review, then pushes and opens the PR.

${BLOCK_RULE}

Block fields:
- "status": "done", or "blocked" if you cannot finish without the user
- "summary": what you changed, in short
- "pr_title": a conventional-commit title, under 70 characters
- "pr_body": the PR description in Markdown: what changed and why, and how you tested it`;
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
  return `You are the review stage of the workflow. TASK.md in this folder holds the task. Do not change any files.

${skillLine(task)}
Use the code-review-and-quality skill. Review the commits on this branch against origin/${task.defaultBranch}: run \`git diff origin/${task.defaultBranch}...HEAD\`. Check correctness against TASK.md, tests, security, and simplicity. The check command already passed.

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

Fix each finding, or explain in the summary why a finding is wrong. Commit the changes. Then end with the workflow block again.`;
}

export function mergeConflictPrompt(base: string, error: string): string {
  return `The merge failed: ${error}

Rebase this branch onto origin/${base} and resolve the conflicts. Run the check. Commit. Do not push. Then end with the workflow block again.`;
}

export function researchPrompt(task: Task, note: string | null): string {
  return `You are the research stage of the workflow. Do not change any files. The task:

${task.request}

${task.summary ?? ""}
${noteLine(note)}
Research the question. Use the source-driven-development skill: cite the sources. Then write the findings for the user in short.

${BLOCK_RULE}

Block fields:
- "status": "done"
- "summary": the findings in Markdown, with the sources`;
}

function slug(task: Task): string {
  return (task.branch ?? task.id).replace(/^[a-z]+\//, "").replace(/[^a-z0-9-]+/g, "-");
}

export function resumePrompt(): string {
  return `The workflow restarted while you worked, and your last turn stopped. Check the state of the files and git, then continue the same stage where you left off. End with the workflow block as before.`;
}
