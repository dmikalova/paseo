import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { mustRun, run as defaultRun, tail, type Runner } from "./exec.ts";
import type { MergePolicy } from "./prompts.ts";

const SETTINGS = ".claude";
/** The folder for temporary files in a thread folder. Paseo cannot open a file in `/tmp`. */
export const TMP = "tmp";
const HOOK_LIMIT_MS = 30 * 60_000;
const HOOK_CONFIG = /^\.?lefthook\.(?:ya?ml|jsonc?|toml)$/;
// Git shows this name in the error of a push.
const NO_PUSH = "use-the-land-tool::";
// Claude Code obeys these also in the bypass mode. The push URL stops the rest.
const DENY_PUSH = [
  "Bash(git push:*)",
  "Bash(git send-pack:*)",
  "Bash(git remote set-url:*)",
  "Bash(git config *pushurl*)",
  "Bash(gh repo sync:*)",
  "Bash(gh repo create *--push*)",
  "Bash(gh api *git/refs*)",
  "Bash(gh api *PUT*contents*)",
  "Bash(gh api *contents*PUT*)",
  "Bash(gh api *DELETE*contents*)",
  "Bash(gh api *contents*DELETE*)",
  "Bash(gh api *createCommitOnBranch*)",
];
// Claude Code continues if the command is missing, such as outside the image.
const NO_POLLING = {
  matcher: "Bash",
  hooks: [{ type: "command", command: "paseo-no-polling", timeout: 10 }],
};
// A repair that touches one of these can make a check weaker.
const CHECK_FILE =
  /_test\.|\.(?:test|spec)\.|(?:^|\/)(?:testdata|__tests__|tests?|magefiles|\.github)\/|golangci|lefthook|mklv\.config|eslint|oxlint|oxfmt|vite\.config|vitest|tsconfig|gitleaks|commitlint|markdownlint|ruleguard/i;
const CHECK_OFF =
  /nolint|(?:eslint|oxlint|markdownlint)-disable|@ts-(?:ignore|expect-error|nocheck)|deno-lint-ignore|gitleaks:allow/;

const RERUN = "A run passed only after it ran again on the same commit.";
const FLAKY =
  "If a test failed and then passes on the same code, it is flaky. Find the cause and repair it. Do not run it again and go on.";

/** The result of one step of a landing. `sha` is the commit that passed. */
export type LandStep =
  | { kind: "ok"; sha: string }
  | { kind: "conflict" | "check" | "moved" | "stop"; text: string };

export interface RepoState {
  repo: string;
  commits: string[];
  problems: string[];
}

/** The CI of a commit. `text` says what ran, or what went wrong. */
export interface CiState {
  state: "running" | "failed" | "passed";
  text: string;
}

interface CiRun {
  databaseId: number;
  attempt: number;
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
const CI_FIELDS = "databaseId,attempt,status,conclusion,workflowName,url,headSha";
// After this time without a run, no workflow applies to the commit.
const CI_START_MS = 3 * 60_000;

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
    await mkdir(join(folder, TMP), { recursive: true });
    await this.trust(folder);
    return folder;
  }

  /**
   * Turns off the subagent tools of Claude Code, because Paseo and the thread
   * cannot see such an agent. Turns off its question tool, because a restart
   * loses an open question. Also turns off each push that is not a landing.
   */
  async guard(slug: string): Promise<void> {
    const dir = join(this.folder(slug), SETTINGS);
    await mkdir(dir, { recursive: true });
    const subagents = ["Agent", "Task", "Workflow", "SendMessage", "ListAgents"];
    const deny = [...subagents, "AskUserQuestion", ...DENY_PUSH];
    await writeFile(
      join(dir, "settings.json"),
      JSON.stringify({ permissions: { deny }, hooks: { PreToolUse: [NO_POLLING] } }),
    );
    // A worktree from an older version of the plugin can still push.
    for (const repo of this.of(slug))
      await this.exclusive(repo, () => this.blockPush(join(this.folder(slug), repo)));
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
  async add(
    slug: string,
    input: string,
  ): Promise<{ path: string; created: boolean; problem?: string }> {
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
      await this.blockPush(path);
      await this.trust(path);
      const problem = await this.installHooks(path);
      return { path, created: true, ...(problem ? { problem } : {}) };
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
        await this.run("git", ["update-ref", "-d", landedRef(slug)], { cwd: clone });
      });
    }
    const folder = resolve(this.folder(slug));
    const inside = relative(resolve(this.threads), folder);
    if (kept.length === 0 && inside && !inside.startsWith("..") && existsSync(folder)) {
      if (options.scratch || readdirSync(folder).every((name) => name === SETTINGS || name === TMP))
        await rm(folder, { recursive: true, force: true });
    }
    return kept;
  }

  // ---- Landing --------------------------------------------------------------

  /** Says why a landing cannot start, or returns null. */
  async landProblem(slug: string, repo: string): Promise<string | null> {
    const dir = join(this.folder(slug), repo);
    if (await this.rebasing(dir)) return "A rebase is open. Finish it or abort it first";
    if (await this.git(dir, "status", "--porcelain")) return "Commit all changes first";
    await this.git(dir, "fetch", "--quiet", "origin");
    const base = await this.base(dir);
    if ((await this.count(dir, `origin/${base}..HEAD`)) === 0)
      return `There is no commit that ${base} does not have`;
    return null;
  }

  /** Rebases the work on the newest default branch. */
  async update(slug: string, repo: string, merge: MergePolicy): Promise<LandStep> {
    const dir = join(this.folder(slug), repo);
    await this.git(dir, "fetch", "--quiet", "origin");
    if (await this.rebasing(dir)) return this.conflict(dir);
    const dirty = await this.git(dir, "status", "--porcelain");
    if (dirty) return { kind: "check", text: `These files are not committed:\n${dirty}` };
    if (merge === "pull_request") {
      const strange = await this.strangeCommits(slug, dir);
      if (strange) return { kind: "stop", text: strange };
    }
    const base = await this.base(dir);
    const rebase = await this.run("git", ["rebase", `origin/${base}`], { cwd: dir });
    if (rebase.code !== 0)
      return (await this.rebasing(dir))
        ? this.conflict(dir)
        : { kind: "stop", text: `The rebase failed: ${tail(rebase.output, 20)}` };
    return { kind: "ok", sha: await this.git(dir, "rev-parse", "HEAD") };
  }

  /** Runs the full pre-commit hook on the commit that the push will send. */
  async check(slug: string, repo: string): Promise<LandStep> {
    const dir = join(this.folder(slug), repo);
    const sha = await this.git(dir, "rev-parse", "HEAD");
    if (hasHooks(dir)) {
      // Nothing is staged now, and without --all-files the hook skips its commands.
      const hook = await this.run(
        "lefthook",
        ["run", "pre-commit", "--all-files", "--no-auto-install"],
        { cwd: dir, timeoutMs: HOOK_LIMIT_MS },
      );
      if (hook.code !== 0) return { kind: "check", text: tail(plain(hook.output), 150) };
    }
    const dirty = await this.git(dir, "status", "--porcelain");
    if (dirty)
      return {
        kind: "check",
        text: `The hook passed, but these files are not committed. A formatter of the hook can have changed them:\n${dirty}`,
      };
    if ((await this.git(dir, "rev-parse", "HEAD")) !== sha)
      return { kind: "moved", text: "The worktree got a new commit during the check" };
    return { kind: "ok", sha };
  }

  /** Pushes the checked commit: to the default branch, or to the branch of the thread. */
  async publish(slug: string, repo: string, merge: MergePolicy, sha: string): Promise<LandStep> {
    const dir = join(this.folder(slug), repo);
    const url = await this.git(dir, "remote", "get-url", "origin");
    const own = `refs/heads/${branchOf(slug)}`;
    const args =
      merge === "push"
        ? [url, `${sha}:refs/heads/${await this.base(dir)}`]
        : [
            // A rebase changes the commits of the branch, so its push needs force.
            `--force-with-lease=${own}:${await this.remoteSha(dir, own)}`,
            url,
            `${sha}:${own}`,
          ];
    const push = await this.run("git", ["push", ...args], { cwd: dir });
    if (push.code !== 0) {
      const text = tail(push.output, 20);
      // "[remote rejected]" is a rule of the server, and a retry does not help.
      return { kind: /\[rejected\]/.test(push.output) ? "moved" : "stop", text };
    }
    if (merge === "pull_request") await this.git(dir, "update-ref", landedRef(slug), sha);
    // A push to a URL does not move the remote refs that the close reads.
    await this.run("git", ["fetch", "--quiet", "origin"], { cwd: dir });
    return { kind: "ok", sha };
  }

  /** Reads the CI of a commit on the default branch. */
  async ciState(
    slug: string,
    repo: string,
    { sha, landedAt }: { sha: string; landedAt: string },
    now = Date.now(),
  ): Promise<CiState> {
    const dir = join(this.folder(slug), repo);
    if (!existsSync(join(dir, ".github", "workflows")))
      return { state: "passed", text: "The repo has no CI workflow." };
    const runs = await this.ciRuns(dir, "--commit", sha);
    if (runs.length === 0)
      return now - Date.parse(landedAt) < CI_START_MS
        ? { state: "running", text: "CI has no run for the commit yet." }
        : { state: "passed", text: "No CI workflow ran for the commit." };
    const base = await this.base(dir);
    // The newer runs can be of a commit that this clone does not have yet.
    await this.git(dir, "fetch", "--quiet", "origin");
    const bad: CiRun[] = [];
    let running = runs.some(({ status }) => status !== "completed");
    for (const ci of runs) {
      if (ci.status !== "completed" || CI_PASSED.has(ci.conclusion)) continue;
      if (await this.repaired(dir, ci, sha, base)) continue;
      if (ci.conclusion === "cancelled" && (await this.replaced(dir, ci, sha, base)))
        running = true;
      else bad.push(ci);
    }
    const list = (shown: CiRun[]) =>
      shown
        .map((ci) => `- ${ci.workflowName}: ${ci.conclusion || ci.status}, ${ci.url}`)
        .join("\n");
    if (bad.length > 0) {
      const log = await this.run("gh", ["run", "view", `${bad[0].databaseId}`, "--log-failed"], {
        cwd: dir,
      });
      const lines = tail(plain(log.output), 60).slice(-6000);
      return { state: "failed", text: `${list(bad)}\n\n\`\`\`\n${lines}\n\`\`\`\n\n${FLAKY}` };
    }
    if (running) return { state: "running", text: list(runs) };
    const again = runs.filter(({ attempt, conclusion }) => attempt > 1 && conclusion === "success");
    return {
      state: "passed",
      text: [list(runs), ...(again.length > 0 ? [`${RERUN} ${FLAKY}`] : [])].join("\n\n"),
    };
  }

  /** Names what a repair changed that can make a check weaker. */
  async weakened(slug: string, repo: string, from: string): Promise<string[]> {
    const dir = join(this.folder(slug), repo);
    const files = (await this.git(dir, "diff", "--name-only", from, "HEAD")).split("\n");
    const added = (await this.git(dir, "diff", "--unified=0", from, "HEAD"))
      .split("\n")
      .filter((line) => line.startsWith("+") && !line.startsWith("+++") && CHECK_OFF.test(line));
    return [...files.filter((file) => CHECK_FILE.test(file)), ...added.map((line) => line.trim())];
  }

  head(slug: string, repo: string): Promise<string> {
    return this.git(join(this.folder(slug), repo), "rev-parse", "HEAD");
  }

  private async conflict(dir: string): Promise<LandStep> {
    return { kind: "conflict", text: await this.git(dir, "status") };
  }

  private async rebasing(dir: string): Promise<boolean> {
    for (const name of ["rebase-merge", "rebase-apply"])
      if (existsSync(resolve(dir, await this.git(dir, "rev-parse", "--git-path", name))))
        return true;
    return false;
  }

  private async remoteSha(dir: string, ref: string): Promise<string> {
    return (await this.git(dir, "ls-remote", "origin", ref)).split("\t")[0];
  }

  // A forced push must not remove commits that somebody added to the pull request.
  private async strangeCommits(slug: string, dir: string): Promise<string | null> {
    const branch = branchOf(slug);
    const remote = await this.remoteSha(dir, `refs/heads/${branch}`);
    if (!remote) return null;
    const known = await this.run("git", ["rev-parse", "--verify", "--quiet", landedRef(slug)], {
      cwd: dir,
    });
    if (known.output.trim() === remote) return null;
    const contains = await this.run("git", ["merge-base", "--is-ancestor", remote, "HEAD"], {
      cwd: dir,
    });
    if (contains.code !== 0)
      return `The remote branch ${branch} has commits that this worktree does not have. Look at them with \`git log HEAD..origin/${branch}\`, bring them in, and land again.`;
    // After the rebase, HEAD does not contain these commits any more.
    await this.git(dir, "update-ref", landedRef(slug), remote);
    return null;
  }

  // The config of the worktree leaves the shared clone and the other threads alone.
  private async blockPush(dir: string): Promise<void> {
    await this.git(dir, "config", "extensions.worktreeConfig", "true");
    await this.git(dir, "config", "--worktree", "remote.origin.pushurl", NO_PUSH);
  }

  // The hooks are in the shared clone, so one install is for all its worktrees.
  private async installHooks(dir: string): Promise<string | null> {
    if (!hasHooks(dir)) return null;
    const install = await this.run("lefthook", ["install"], { cwd: dir });
    return install.code === 0
      ? null
      : `The git hooks are not installed: ${tail(plain(install.output), 5)}`;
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
    const short = sha.slice(0, 8);
    const runs = await this.ciRuns(dir, "--commit", sha);
    // GitHub needs some seconds to start the runs of a new commit.
    if (runs.length === 0 && !noCi && existsSync(join(dir, ".github", "workflows")))
      return [`CI has no run for ${short} yet. If no workflow applies, name the repo in no_ci`];
    const problems: string[] = [];
    for (const ci of runs) {
      if (CI_PASSED.has(ci.conclusion)) continue;
      if (ci.status === "completed" && (await this.repaired(dir, ci, sha, base))) continue;
      problems.push(
        `CI "${ci.workflowName}" is ${ci.conclusion || ci.status} for ${short}: ${ci.url}`,
      );
    }
    return problems;
  }

  private async ciRuns(dir: string, ...filter: string[]): Promise<CiRun[]> {
    const args = ["run", "list", ...filter, "--json", CI_FIELDS];
    return JSON.parse(await mustRun(this.run, "gh", args, dir)) as CiRun[];
  }

  // A newer push can cancel a run or repair it. Its green run then counts.
  private async repaired(dir: string, ci: CiRun, sha: string, base: string): Promise<boolean> {
    const filter = ["--branch", base, "--workflow", ci.workflowName, "--limit", "20"];
    return this.anyContains(dir, await this.ciRuns(dir, ...filter, "--status", "success"), sha);
  }

  private async replaced(dir: string, ci: CiRun, sha: string, base: string): Promise<boolean> {
    const filter = ["--branch", base, "--workflow", ci.workflowName, "--limit", "20"];
    const newer = (await this.ciRuns(dir, ...filter)).filter(
      ({ status }) => status !== "completed",
    );
    return this.anyContains(dir, newer, sha);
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

// The last commit that a landing pushed to the branch of the thread.
function landedRef(slug: string): string {
  return `refs/landed/${slug}`;
}

function hasHooks(dir: string): boolean {
  return readdirSync(dir).some((name) => HOOK_CONFIG.test(name));
}

function plain(text: string): string {
  return stripVTControlCharacters(text);
}

export function branchOf(slug: string): string {
  return `thread/${slug}`;
}
