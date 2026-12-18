import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { mustRun, run } from "./exec.ts";

export async function defaultBranch(repo: string): Promise<string> {
  const head = await run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
    cwd: repo,
  });
  if (head.code === 0) return head.output.trim().replace(/^origin\//, "");
  const remote = await mustRun(
    "gh",
    ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"],
    repo,
  );
  return remote || "main";
}

export async function fetchOrigin(repo: string): Promise<void> {
  await mustRun("git", ["fetch", "--quiet", "origin"], repo);
}

export async function isDirty(dir: string): Promise<boolean> {
  return (await mustRun("git", ["status", "--porcelain"], dir)).length > 0;
}

export async function commitsAhead(dir: string, base: string): Promise<number> {
  const count = await mustRun("git", ["rev-list", "--count", `origin/${base}..HEAD`], dir);
  return Number.parseInt(count, 10) || 0;
}

export async function push(dir: string, branch: string): Promise<void> {
  await mustRun(
    "git",
    ["push", "--quiet", "--set-upstream", "origin", `HEAD:refs/heads/${branch}`],
    dir,
  );
}

export async function findPr(dir: string, branch: string): Promise<string | null> {
  const result = await run(
    "gh",
    ["pr", "view", branch, "--json", "url,state", "--jq", 'select(.state == "OPEN") | .url'],
    { cwd: dir },
  );
  return result.code === 0 && result.output.trim() ? result.output.trim() : null;
}

export async function createPr(
  dir: string,
  options: { base: string; branch: string; title: string; body: string },
): Promise<string> {
  const existing = await findPr(dir, options.branch);
  if (existing) return existing;
  const output = await mustRun(
    "gh",
    [
      "pr",
      "create",
      "--base",
      options.base,
      "--head",
      options.branch,
      "--title",
      options.title,
      "--body",
      options.body,
      "--assignee",
      "@me",
    ],
    dir,
  );
  return (
    output
      .split("\n")
      .filter((line) => line.startsWith("https://"))
      .pop() ?? output
  );
}

export async function mergePr(dir: string, url: string): Promise<void> {
  await mustRun("gh", ["pr", "merge", url, "--squash", "--delete-branch"], dir);
}

export async function closePr(dir: string, url: string): Promise<void> {
  await mustRun("gh", ["pr", "close", url, "--delete-branch"], dir);
}

export async function prState(
  dir: string,
  url: string,
): Promise<"OPEN" | "MERGED" | "CLOSED" | null> {
  const result = await run("gh", ["pr", "view", url, "--json", "state", "--jq", ".state"], {
    cwd: dir,
  });
  if (result.code !== 0) return null;
  const state = result.output.trim();
  return state === "OPEN" || state === "MERGED" || state === "CLOSED" ? state : null;
}

// TASK.md holds the task for the agents. It must never be committed, so the
// worktree's exclude file lists it.
export async function writeTaskFile(worktree: string, text: string): Promise<void> {
  writeFileSync(join(worktree, "TASK.md"), text);
  let gitDir = await mustRun("git", ["rev-parse", "--git-common-dir"], worktree);
  if (!isAbsolute(gitDir)) gitDir = join(worktree, gitDir);
  const exclude = join(gitDir, "info", "exclude");
  let current = "";
  try {
    current = readFileSync(exclude, "utf8");
  } catch {
    // No exclude file yet.
  }
  if (!current.split("\n").includes("/TASK.md")) {
    appendFileSync(exclude, `${current.endsWith("\n") || current === "" ? "" : "\n"}/TASK.md\n`);
  }
}
