import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { mustRun, run as defaultRun, type Runner } from "./exec.ts";

const SETTINGS = ".claude";

export interface RepoState {
  repo: string;
  commits: string[];
  problems: string[];
}

interface CiRun {
  status: string;
  conclusion: string;
  workflowName: string;
  url: string;
  headSha: string;
}

interface Pull {
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { sha: string };
  base: { ref: string };
}

const NAME = /^(?:([A-Za-z0-9][\w-]*)\/)?([A-Za-z0-9_.-]+)$/;
// Tools make these again. Any other ignored file can be the only copy.
const BUILD_OUTPUT =
  /(?:^|\/)(?:node_modules|dist|dist-ssr|build|out|target|bin|coverage|tmp|vendor|\.terraform|\.terragrunt-cache|\.cache|\.vite|\.next|\.turbo|\.deno|__pycache__|\.pytest_cache|\.venv)\/|\.(?:log|out|test|tsbuildinfo|coverprofile|pyc)$|(?:^|\/)\.DS_Store$/;
const CI_PASSED = new Set(["success", "skipped", "neutral"]);

/** The worktrees of the threads. The shared clones are only a source for them. */
export class Repos {
  readonly clones: string;
  readonly threads: string;
  private readonly run: Runner;
  private locks = new Map<string, Promise<unknown>>();

  constructor(options: { clones: string; threads: string; run?: Runner }) {
    this.clones = options.clones;
    this.threads = options.threads;
    this.run = options.run ?? defaultRun;
  }

  folder(slug: string): string {
    return join(this.threads, slug);
  }

  taken(slug: string): boolean {
    return existsSync(this.folder(slug));
  }

  async makeFolder(slug: string): Promise<string> {
    const folder = this.folder(slug);
    await mkdir(folder, { recursive: true });
    await this.trust(folder);
    return folder;
  }

  /** Turns off the subagent tools of Claude Code. Paseo and the thread cannot see such an agent. */
  async guard(slug: string): Promise<void> {
    const dir = join(this.folder(slug), SETTINGS);
    await mkdir(dir, { recursive: true });
    const deny = ["Agent", "Task", "Workflow", "SendMessage", "ListAgents"];
    await writeFile(join(dir, "settings.json"), JSON.stringify({ permissions: { deny } }));
  }

  /** The findings file of a research thread, if it wrote one. */
  findings(slug: string): string | null {
    const file = join(this.folder(slug), "findings.md");
    return existsSync(file) ? readFileSync(file, "utf8").trim() || null : null;
  }

  /** The repos that the thread has a worktree of. */
  of(slug: string): string[] {
    const folder = this.folder(slug);
    if (!existsSync(folder)) return [];
    return readdirSync(folder)
      .filter((name) => existsSync(join(folder, name, ".git")))
      .sort();
  }

  /** Makes the worktree of a repo, or returns the one that exists. */
  async add(slug: string, input: string): Promise<{ path: string; created: boolean }> {
    const match = NAME.exec(input);
    if (!match || match[2] === "." || match[2] === "..")
      throw new Error(`"${input}" is not a repo. Use a name such as "den" or "owner/den".`);
    const [, owner, name] = match;
    const path = join(this.folder(slug), name);
    // Two threads must not change the refs of one clone at the same time.
    return this.exclusive(name, async () => {
      if (existsSync(join(path, ".git"))) return { path, created: false };
      const clone = join(this.clones, name);
      if (!existsSync(join(clone, ".git"))) {
        if (!owner)
          throw new Error(
            `There is no clone at ${clone}. Use "owner/${name}" to clone it from GitHub.`,
          );
        await mustRun(this.run, "gh", ["repo", "clone", `${owner}/${name}`, clone], this.clones);
      }
      await this.git(clone, "fetch", "--quiet", "origin");
      const branch = branchOf(slug);
      const exists = await this.run(
        "git",
        ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
        { cwd: clone },
      );
      if (exists.code === 0) {
        await this.git(clone, "worktree", "add", path, branch);
        const start = await this.git(
          path,
          "merge-base",
          "HEAD",
          `origin/${await this.base(clone)}`,
        );
        await this.git(clone, "update-ref", startRef(slug), start);
      } else {
        const base = await this.base(clone);
        await this.git(
          clone,
          "worktree",
          "add",
          "--no-track",
          "-b",
          branch,
          path,
          `origin/${base}`,
        );
        await this.git(clone, "update-ref", startRef(slug), `origin/${base}`);
      }
      await this.trust(path);
      return { path, created: true };
    });
  }

  /**
   * Says what keeps the thread from closing, for each repo that it uses.
   * A repo in noCi can have a commit that starts no CI run.
   */
  async inspect(slug: string, noCi: string[] = []): Promise<RepoState[]> {
    return Promise.all(
      this.of(slug).map((repo) => this.inspectRepo(slug, repo, noCi.includes(repo))),
    );
  }

  /** Reports only work that exists nowhere else. */
  async unsaved(slug: string): Promise<string[]> {
    const lists = await Promise.all(
      this.of(slug).map(async (repo) => {
        const dir = join(this.folder(slug), repo);
        return (await this.localProblems(slug, dir)).map((problem) => `${repo}: ${problem}`);
      }),
    );
    return lists.flat();
  }

  /** Removes the worktrees with no unsaved work, and then the empty folder. */
  async remove(slug: string, options: { scratch: boolean }): Promise<string[]> {
    const kept: string[] = [];
    for (const repo of this.of(slug)) {
      await this.exclusive(repo, async () => {
        const dir = join(this.folder(slug), repo);
        const clone = join(this.clones, repo);
        const problems = await this.localProblems(slug, dir);
        // Without --force, git also refuses a worktree with changes.
        const removed =
          problems.length === 0 &&
          (await this.run("git", ["worktree", "remove", dir], { cwd: clone })).code === 0;
        if (!removed) return void kept.push(repo);
        await this.run("git", ["branch", "-D", branchOf(slug)], { cwd: clone });
        await this.run("git", ["update-ref", "-d", startRef(slug)], { cwd: clone });
      });
    }
    const folder = resolve(this.folder(slug));
    const inside = relative(resolve(this.threads), folder);
    if (kept.length === 0 && inside && !inside.startsWith("..") && existsSync(folder)) {
      if (options.scratch || readdirSync(folder).every((name) => name === SETTINGS))
        await rm(folder, { recursive: true, force: true });
    }
    return kept;
  }

  private async inspectRepo(slug: string, repo: string, noCi: boolean): Promise<RepoState> {
    const dir = join(this.folder(slug), repo);
    try {
      await this.git(dir, "fetch", "--quiet", "origin");
      const problems = await this.localProblems(slug, dir);
      const head = await this.git(dir, "rev-parse", "HEAD");
      const start = await this.run("git", ["rev-parse", "--verify", "--quiet", startRef(slug)], {
        cwd: dir,
      });
      const from = start.output.trim();
      // Without its start, the thread cannot tell which commits it made.
      if (start.code !== 0)
        return { repo, commits: [], problems: [...problems, "it does not come from add_repo"] };
      if (from === head) return { repo, commits: [], problems };

      const base = await this.base(dir);
      const merged = await this.mergedPull(dir, head, base);
      const ahead = await this.count(dir, `origin/${base}..HEAD`);
      if (ahead > 0 && !merged && problems.length === 0)
        problems.push(`${ahead} commits are not on ${base} yet (no merged pull request)`);
      // The CI of the default branch runs on the merge commit, not on the branch.
      const landed = merged ?? head;
      if (problems.length === 0) problems.push(...(await this.ciProblems(dir, landed, base, noCi)));
      return { repo, commits: merged ? [merged] : await this.ownCommits(dir, from), problems };
    } catch (error) {
      return { repo, commits: [], problems: [error instanceof Error ? error.message : `${error}`] };
    }
  }

  // A rebase brings the commits of others into the range, so match the committer.
  private async ownCommits(dir: string, from: string): Promise<string[]> {
    const email = (await this.run("git", ["config", "user.email"], { cwd: dir })).output.trim();
    const log = await this.git(dir, "log", "--format=%H%x09%ce", `${from}..HEAD`);
    return log
      .split("\n")
      .map((line) => line.split("\t"))
      .filter(([sha, committer]) => sha && (!email || committer === email))
      .map(([sha]) => sha);
  }

  private async localProblems(slug: string, dir: string): Promise<string[]> {
    const problems: string[] = [];
    const status = await this.git(dir, "status", "--porcelain", "--ignored=traditional");
    const lines = status.split("\n").filter(Boolean);
    const changed = lines.filter((line) => !line.startsWith("!!"));
    if (changed.length > 0) problems.push(`${changed.length} files are not committed`);
    // Git removes ignored files with the worktree, and some exist only here.
    const ignored = lines
      .filter((line) => line.startsWith("!!"))
      .map((line) => line.slice(3))
      .filter((path) => !BUILD_OUTPUT.test(path));
    if (ignored.length > 0)
      problems.push(
        `ignored files exist only here (${ignored.slice(0, 5).join(", ")}). Move what is needed and delete the rest`,
      );

    // HEAD can be detached, for example in a rebase, while the branch has more.
    const branch = await this.run(
      "git",
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branchOf(slug)}`],
      { cwd: dir },
    );
    const tips = new Set([await this.git(dir, "rev-parse", "HEAD")]);
    if (branch.code === 0) tips.add(branch.output.trim());
    let unpushed = 0;
    for (const tip of tips) {
      const count = await this.count(dir, tip, "--not", "--remotes=origin");
      // A merge can delete the remote branch, and then no remote has the commits.
      if (count > 0 && !(await this.mergedPull(dir, tip, await this.base(dir))))
        unpushed = Math.max(unpushed, count);
    }
    if (unpushed > 0) problems.push(`${unpushed} commits are not pushed`);

    const stash = await this.git(dir, "stash", "list");
    const mine = stash.split("\n").filter((line) => line.includes(`n ${branchOf(slug)}:`));
    if (mine.length > 0) problems.push(`${mine.length} stashes are left`);
    return problems;
  }

  /** Finds the commit that a merged pull request made of this head. */
  private async mergedPull(dir: string, head: string, base: string): Promise<string | null> {
    const result = await this.run("gh", ["api", `repos/{owner}/{repo}/commits/${head}/pulls`], {
      cwd: dir,
    });
    // GitHub answers with an error for a commit that it does not have.
    if (result.code !== 0) return null;
    const pulls = JSON.parse(result.output) as Pull[];
    const pull = pulls.find((p) => p.merged_at && p.head.sha === head && p.base.ref === base);
    return pull?.merge_commit_sha ?? null;
  }

  private async ciProblems(
    dir: string,
    sha: string,
    base: string,
    noCi: boolean,
  ): Promise<string[]> {
    const fields = "status,conclusion,workflowName,url,headSha";
    const list = async (...filter: string[]) =>
      JSON.parse(
        await mustRun(this.run, "gh", ["run", "list", ...filter, "--json", fields], dir),
      ) as CiRun[];
    const short = sha.slice(0, 8);
    const runs = await list("--commit", sha);
    // GitHub needs some seconds to start the runs of a new commit.
    if (runs.length === 0 && !noCi && existsSync(join(dir, ".github", "workflows")))
      return [`CI has no run for ${short} yet. If no workflow applies, name the repo in no_ci`];
    const problems: string[] = [];
    for (const ci of runs) {
      if (CI_PASSED.has(ci.conclusion)) continue;
      // A newer push can cancel this run or repair it. Its green run then counts.
      if (ci.status === "completed") {
        const later = await list(
          ...["--branch", base, "--workflow", ci.workflowName],
          ...["--status", "success", "--limit", "20"],
        );
        if (await this.anyContains(dir, later, sha)) continue;
      }
      problems.push(
        `CI "${ci.workflowName}" is ${ci.conclusion || ci.status} for ${short}: ${ci.url}`,
      );
    }
    return problems;
  }

  private async anyContains(dir: string, runs: CiRun[], sha: string): Promise<boolean> {
    for (const { headSha } of runs) {
      const contains = await this.run("git", ["merge-base", "--is-ancestor", sha, headSha], {
        cwd: dir,
      });
      if (contains.code === 0) return true;
    }
    return false;
  }

  private async base(dir: string): Promise<string> {
    const head = await this.run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
      cwd: dir,
    });
    if (head.code === 0) return head.output.trim().replace(/^origin\//, "");
    return mustRun(
      this.run,
      "gh",
      ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"],
      dir,
    );
  }

  private async count(dir: string, ...range: string[]): Promise<number> {
    return Number(await this.git(dir, "rev-list", "--count", ...range));
  }

  private git(cwd: string, ...args: string[]): Promise<string> {
    return mustRun(this.run, "git", args, cwd);
  }

  // Claude Code keeps trust per path. Outside the den image there is no
  // paseo-trust, and Claude Code asks instead.
  private async trust(dir: string): Promise<void> {
    await this.run("paseo-trust", [dir], { cwd: "/" });
  }

  private exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.locks.get(key) ?? Promise.resolve()).then(work, work);
    this.locks.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }
}

// A ref survives a rename of the branch, which moves the branch config.
function startRef(slug: string): string {
  return `refs/threads/${slug}`;
}

export function branchOf(slug: string): string {
  return `thread/${slug}`;
}
