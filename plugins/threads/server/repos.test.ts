import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { run, type Runner, type RunResult } from "./exec.ts";
import { Repos } from "./repos.ts";

// The identity comes from the config of each test repo, not from the environment of the developer.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^GIT_(AUTHOR|COMMITTER)_/.test(name)),
);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", env }).trim();
}

function identity(dir: string, email = "thread@example.com"): void {
  git(dir, "config", "user.email", email);
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "commit.gpgsign", "false");
}

function commit(dir: string, file: string, text = file): string {
  writeFileSync(join(dir, file), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", file);
  return git(dir, "rev-parse", "HEAD");
}

// A worktree of a thread cannot push to origin, so this pushes as a landing does.
function push(dir: string, spec: string): void {
  git(dir, "push", "-q", git(dir, "remote", "get-url", "origin"), spec);
  git(dir, "fetch", "-q", "origin");
}

interface Gh {
  runs: unknown[];
  // The green runs of the default branch.
  later: unknown[];
  // The newest runs of the default branch, in all states.
  newest: unknown[];
  pulls: { head: { sha: string }; base: { ref: string }; [key: string]: unknown }[];
}

function pull(head: string, merge: string, base = "main") {
  return { merged_at: "now", merge_commit_sha: merge, head: { sha: head }, base: { ref: base } };
}

// Git is real. GitHub is a fake, so a test sets what it answers.
function setup(repoNames = ["alpha"]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "threads-repos-")));
  const clones = join(root, "workspace");
  mkdirSync(clones);
  for (const name of repoNames) {
    const seed = join(root, `${name}-seed`);
    git(root, "init", "-q", "-b", "main", seed);
    identity(seed, "other@example.com");
    commit(seed, "README.md");
    git(root, "clone", "-q", "--bare", seed, join(root, `${name}.git`));
    git(clones, "clone", "-q", join(root, `${name}.git`), name);
    identity(join(clones, name));
  }
  const gh: Gh = {
    runs: [{ conclusion: "success", status: "completed" }],
    ...{ later: [], newest: [], pulls: [] },
  };
  const hook = {
    calls: [] as string[],
    run: async (_dir: string): Promise<RunResult> => ({ code: 0, output: "" }),
  };
  const fake: Runner = async (command, args, options) => {
    if (command === "paseo-trust") return { code: 0, output: "" };
    if (command === "gh") {
      const branch = args.includes("--status") ? gh.later : gh.newest;
      const answer = args[0] === "api" ? gh.pulls : args.includes("--branch") ? branch : gh.runs;
      return { code: 0, output: JSON.stringify(answer) };
    }
    if (command === "lefthook") {
      hook.calls.push(args.join(" "));
      return args[0] === "run" ? await hook.run(options.cwd) : { code: 0, output: "" };
    }
    return run(command, args, options);
  };
  const repos = new Repos({ clones, threads: join(root, "threads"), run: fake });
  return { root, clones, gh, hook, repos, remote: (name: string) => join(root, `${name}.git`) };
}

test("a thread gets a worktree of each repo, and the clones do not change", async () => {
  const { repos, clones } = setup(["alpha", "beta"]);
  await repos.makeFolder("move");
  const alpha = await repos.add("move", "alpha");
  await repos.add("move", "beta");
  assert.equal(alpha.created, true);
  assert.deepEqual(repos.of("move"), ["alpha", "beta"]);
  assert.equal(git(alpha.path, "branch", "--show-current"), "thread/move");
  // A worktree has a .git file. A second clone would have a .git folder.
  assert.equal(
    git(alpha.path, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    join(clones, "alpha", ".git"),
  );
  assert.equal(git(join(clones, "alpha"), "branch", "--show-current"), "main");
  assert.equal((await repos.add("move", "alpha")).created, false);
});

test("a worktree starts from the remote, not from the state of the clone", async () => {
  const { repos, remote, root } = setup();
  const other = join(root, "other");
  git(root, "clone", "-q", remote("alpha"), other);
  identity(other, "other@example.com");
  const latest = commit(other, "new.txt");
  git(other, "push", "-q", "origin", "main");
  const { path } = await repos.add("t", "alpha");
  assert.equal(git(path, "rev-parse", "HEAD"), latest);
});

test("two threads can use one repo at the same time", async () => {
  const { repos } = setup();
  const [one, two] = await Promise.all([repos.add("one", "alpha"), repos.add("two", "alpha")]);
  assert.notEqual(one.path, two.path);
});

test("a repo name cannot leave the workspace", async () => {
  const { repos } = setup();
  for (const name of ["..", "../alpha", "a/b/c", "", "-x/../y", "."])
    await assert.rejects(repos.add("t", name), /is not a repo/);
  await assert.rejects(repos.add("t", "missing"), /There is no clone/);
});

test("inspect names uncommitted, unpushed and stashed work", async () => {
  const { repos } = setup();
  const { path } = await repos.add("t", "alpha");
  assert.deepEqual(await repos.inspect("t"), [{ repo: "alpha", commits: [], problems: [] }]);

  writeFileSync(join(path, "draft.txt"), "x");
  assert.match((await repos.inspect("t"))[0].problems[0], /1 files are not committed/);
  git(path, "add", "-A");
  git(path, "stash", "-q");
  assert.match((await repos.inspect("t"))[0].problems[0], /1 stashes are left/);
  git(path, "stash", "drop", "-q");
  commit(path, "a.txt");
  assert.match((await repos.inspect("t"))[0].problems[0], /1 commits are not pushed/);
  assert.deepEqual(await repos.unsaved("t"), ["alpha: 1 commits are not pushed"]);
});

test("a pushed commit needs green CI, and only the commits of the thread count", async () => {
  const { repos, remote, root, gh } = setup();
  const { path } = await repos.add("t", "alpha");
  const other = join(root, "other");
  git(root, "clone", "-q", remote("alpha"), other);
  identity(other, "other@example.com");
  commit(other, "theirs.txt");
  git(other, "push", "-q", "origin", "main");
  commit(path, "mine.txt");
  git(path, "fetch", "-q");
  git(path, "rebase", "-q", "origin/main");
  push(path, "HEAD:main");
  const head = git(path, "rev-parse", "HEAD");

  gh.runs = [{ workflowName: "CI", status: "in_progress", conclusion: "", url: "u" }];
  assert.match((await repos.inspect("t"))[0].problems[0], /CI "CI" is in_progress/);
  gh.runs = [{ workflowName: "CI", status: "completed", conclusion: "failure", url: "u" }];
  assert.match((await repos.inspect("t"))[0].problems[0], /is failure/);
  gh.runs = [{ workflowName: "CI", status: "completed", conclusion: "success", url: "u" }];
  assert.deepEqual(await repos.inspect("t"), [{ repo: "alpha", commits: [head], problems: [] }]);
});

test("a commit with no CI run blocks only a repo with workflows", async () => {
  const { repos, gh } = setup();
  const { path } = await repos.add("t", "alpha");
  mkdirSync(join(path, ".github", "workflows"), { recursive: true });
  commit(path, ".github/workflows/ci.yaml");
  push(path, "HEAD:main");
  gh.runs = [];
  assert.match((await repos.inspect("t"))[0].problems[0], /CI has no run/);
  assert.deepEqual((await repos.inspect("t", ["alpha"]))[0].problems, []);
});

test("work on a branch is not done until its pull request is merged", async () => {
  const { repos, gh } = setup();
  const { path } = await repos.add("t", "alpha");
  const head = commit(path, "a.txt");
  push(path, "HEAD:thread/t");
  assert.match((await repos.inspect("t"))[0].problems[0], /not on main yet/);

  gh.pulls = [pull(head, "squash", "release")];
  assert.match((await repos.inspect("t"))[0].problems[0], /not on main yet/);
  gh.pulls = [pull(head, "squash")];
  assert.deepEqual(await repos.inspect("t"), [
    { repo: "alpha", commits: ["squash"], problems: [] },
  ]);
  // The merge can also delete the branch on the remote.
  push(path, ":thread/t");
  assert.deepEqual(await repos.unsaved("t"), []);
});

test("remove keeps unsaved work and deletes the rest", async () => {
  const { repos, clones } = setup(["alpha", "beta"]);
  const { path } = await repos.add("t", "alpha");
  await repos.add("t", "beta");
  writeFileSync(join(path, "draft.txt"), "x");
  assert.deepEqual(await repos.remove("t", { scratch: true }), ["alpha"]);
  assert.deepEqual(repos.of("t"), ["alpha"]);
  assert.equal(existsSync(join(path, "draft.txt")), true);

  git(path, "clean", "-fdq");
  assert.deepEqual(await repos.remove("t", { scratch: true }), []);
  assert.equal(existsSync(repos.folder("t")), false);
  assert.equal(git(join(clones, "alpha"), "branch", "--list", "thread/*"), "");
});

test("a folder with notes stays when the user archives the thread", async () => {
  const { repos } = setup();
  await repos.add("t", "alpha");
  writeFileSync(join(repos.folder("t"), "findings.md"), "x");
  await repos.remove("t", { scratch: false });
  assert.equal(existsSync(join(repos.folder("t"), "findings.md")), true);
});

test("the guard turns off subagents and the question tool, and its file does not keep an empty folder", async () => {
  const { repos } = setup();
  const folder = await repos.makeFolder("t");
  assert.ok(existsSync(join(folder, "tmp")));
  await repos.guard("t");
  const settings = JSON.parse(readFileSync(join(folder, ".claude", "settings.json"), "utf8"));
  assert.ok(settings.permissions.deny.includes("Agent"));
  assert.ok(settings.permissions.deny.includes("AskUserQuestion"));
  await repos.remove("t", { scratch: false });
  assert.equal(existsSync(folder), false);
});

test("commits that HEAD does not have are still unsaved work", async () => {
  const { repos, clones } = setup();
  const { path } = await repos.add("t", "alpha");
  const lost = commit(path, "a.txt");
  git(path, "checkout", "-q", "--detach", "origin/main");
  assert.deepEqual(await repos.unsaved("t"), ["alpha: 1 commits are not pushed"]);
  assert.deepEqual(await repos.remove("t", { scratch: true }), ["alpha"]);
  assert.equal(git(join(clones, "alpha"), "rev-parse", "thread/t"), lost);
});

test("an ignored file that is not build output keeps the worktree", async () => {
  const { repos } = setup();
  const { path } = await repos.add("t", "alpha");
  commit(path, ".gitignore", ".env\nnode_modules\n");
  push(path, "HEAD:main");
  mkdirSync(join(path, "node_modules"));
  writeFileSync(join(path, "node_modules", "x.js"), "x");
  assert.deepEqual(await repos.unsaved("t"), []);
  writeFileSync(join(path, ".env"), "x");
  assert.match((await repos.unsaved("t"))[0], /exist only here \(\.env\)/);
  assert.deepEqual(await repos.remove("t", { scratch: true }), ["alpha"]);
});

test("a renamed branch still needs a merge, and a stray clone is a problem", async () => {
  const { repos, root } = setup();
  const { path } = await repos.add("t", "alpha");
  commit(path, "a.txt");
  git(path, "branch", "-m", "feat/x");
  push(path, "HEAD:feat/x");
  assert.match((await repos.inspect("t"))[0].problems[0], /not on main yet/);

  await repos.makeFolder("u");
  git(repos.folder("u"), "clone", "-q", join(root, "alpha.git"), "alpha");
  assert.match((await repos.inspect("u"))[0].problems[0], /not come from add_repo/);
});

test("a merge commit is the commit that CI must pass on", async () => {
  const { repos, gh } = setup();
  const { path } = await repos.add("t", "alpha");
  const head = commit(path, "a.txt");
  push(path, "HEAD:main");
  gh.pulls = [pull(head, "merge")];
  assert.deepEqual((await repos.inspect("t"))[0].commits, ["merge"]);
});

test("a cancelled run counts as green after a later green run with the commit", async () => {
  const { repos, gh } = setup();
  const { path } = await repos.add("t", "alpha");
  const start = git(path, "rev-parse", "HEAD");
  commit(path, "a.txt");
  push(path, "HEAD:main");
  const head = git(path, "rev-parse", "HEAD");
  gh.runs = [{ workflowName: "CI", status: "completed", conclusion: "cancelled", url: "u" }];
  gh.later = [{ headSha: start }];
  assert.match((await repos.inspect("t"))[0].problems[0], /is cancelled/);
  gh.later = [{ headSha: head }];
  assert.deepEqual((await repos.inspect("t"))[0].problems, []);
});

test("the state of CI says if the commit is live", async () => {
  const { repos, gh } = setup();
  const { path } = await repos.add("t", "alpha");
  mkdirSync(join(path, ".github", "workflows"), { recursive: true });
  const before = git(path, "rev-parse", "HEAD");
  commit(path, ".github/workflows/ci.yaml");
  push(path, "HEAD:main");
  const sha = git(path, "rev-parse", "HEAD");
  const landedAt = new Date().toISOString();
  const read = (minutes = 0) =>
    repos.ciState("t", "alpha", { sha, landedAt }, Date.now() + minutes * 60_000);
  const ci = { databaseId: 1, attempt: 1, workflowName: "CI", url: "u" };

  gh.runs = [];
  assert.equal((await read()).state, "running");
  assert.deepEqual(await read(4), { state: "passed", text: "No CI workflow ran for the commit." });
  gh.runs = [{ ...ci, status: "in_progress", conclusion: "" }];
  assert.equal((await read()).state, "running");
  gh.runs = [{ ...ci, status: "completed", conclusion: "success" }];
  assert.deepEqual(await read(), { state: "passed", text: "- CI: success, u" });
  gh.runs = [{ ...ci, attempt: 2, status: "completed", conclusion: "success" }];
  assert.match((await read()).text, /ran again on the same commit[\s\S]*flaky/);
  gh.runs = [{ ...ci, status: "completed", conclusion: "failure" }];
  const failed = await read();
  assert.equal(failed.state, "failed");
  assert.match(failed.text, /CI: failure, u[\s\S]*flaky/);

  // A newer push cancelled the run, and its own run did not end yet.
  gh.runs = [{ ...ci, status: "completed", conclusion: "cancelled" }];
  gh.newest = [{ status: "in_progress", headSha: before }];
  assert.equal((await read()).state, "failed");
  gh.newest = [{ status: "in_progress", headSha: sha }];
  assert.equal((await read()).state, "running");
});

// Another person pushes to the default branch.
function elsewhere(root: string, url: string, file: string, text: string): string {
  const dir = mkdtempSync(join(root, "other-"));
  git(root, "clone", "-q", url, dir);
  identity(dir, "other@example.com");
  const sha = commit(dir, file, text);
  git(dir, "push", "-q", "origin", "main");
  return sha;
}

test("a worktree cannot push, and the clone still can", async () => {
  const { repos, clones, remote } = setup();
  const { path } = await repos.add("t", "alpha");
  commit(path, "a.txt");
  for (const args of [["origin", "HEAD:main"], ["origin", "thread/t"], ["--all"]])
    assert.throws(() => git(path, "push", ...args), /use-the-land-tool/);
  const clone = join(clones, "alpha");
  assert.equal(git(clone, "remote", "get-url", "--push", "origin"), remote("alpha"));
});

test("the guard blocks the push of a worktree that an older version made", async () => {
  const { repos } = setup();
  const { path } = await repos.add("t", "alpha");
  git(path, "config", "--worktree", "--unset", "remote.origin.pushurl");
  await repos.guard("t");
  assert.throws(() => git(path, "push", "origin", "HEAD:main"), /use-the-land-tool/);
  const file = join(repos.folder("t"), ".claude", "settings.json");
  assert.match(readFileSync(file, "utf8"), /Bash\(git push:\*\)[\s\S]*Bash\(gh repo sync:\*\)/);
  assert.match(readFileSync(file, "utf8"), /"PreToolUse".*"paseo-no-polling"/);
});

test("a new worktree gets the hooks if the repo has them", async () => {
  const { repos, hook, root, remote } = setup(["alpha", "beta"]);
  elsewhere(root, remote("alpha"), "lefthook.jsonc", "{}");
  await repos.add("t", "alpha");
  await repos.add("t", "beta");
  assert.deepEqual(hook.calls, ["install"]);
});

test("a landing rebases, runs the full hook and pushes the checked commit", async () => {
  const { repos, hook, root, remote } = setup();
  elsewhere(root, remote("alpha"), "lefthook.jsonc", "{}");
  const { path } = await repos.add("t", "alpha");
  assert.match((await repos.landProblem("t", "alpha"))!, /no commit/);
  writeFileSync(join(path, "a.txt"), "x");
  assert.match((await repos.landProblem("t", "alpha"))!, /Commit all changes/);
  commit(path, "a.txt");
  assert.equal(await repos.landProblem("t", "alpha"), null);

  const theirs = elsewhere(root, remote("alpha"), "b.txt", "b");
  assert.equal((await repos.update("t", "alpha", "push")).kind, "ok");
  assert.equal(git(path, "rev-parse", "HEAD~1"), theirs);
  const checked = await repos.check("t", "alpha");
  assert.ok(checked.kind === "ok");
  assert.equal(hook.calls.at(-1), "run pre-commit --all-files --no-auto-install");
  assert.equal((await repos.publish("t", "alpha", "push", checked.sha)).kind, "ok");
  assert.equal(git(remote("alpha"), "rev-parse", "main"), checked.sha);
  assert.deepEqual((await repos.inspect("t"))[0].problems, []);
});

test("a check fails on the hook, on files that it changed, and on a new commit", async () => {
  const { repos, hook, root, remote } = setup();
  elsewhere(root, remote("alpha"), "lefthook.yml", "x");
  const { path } = await repos.add("t", "alpha");
  commit(path, "a.txt");
  hook.run = async () => ({ code: 1, output: "\u001b[31mlint failed\u001b[0m" });
  assert.deepEqual(await repos.check("t", "alpha"), { kind: "check", text: "lint failed" });
  hook.run = async (dir) => {
    writeFileSync(join(dir, "a.txt"), "formatted");
    return { code: 0, output: "" };
  };
  const dirty = await repos.check("t", "alpha");
  assert.ok(dirty.kind === "check" && /not committed[\s\S]*a\.txt/.test(dirty.text));
  git(path, "checkout", "-q", ".");
  hook.run = async (dir) => {
    commit(dir, "late.txt");
    return { code: 0, output: "" };
  };
  assert.equal((await repos.check("t", "alpha")).kind, "moved");
});

test("a conflict stays open for the repair, and a push that lost the race is moved", async () => {
  const { repos, root, remote } = setup();
  const { path } = await repos.add("t", "alpha");
  commit(path, "README.md", "mine");
  elsewhere(root, remote("alpha"), "README.md", "theirs");
  const step = await repos.update("t", "alpha", "push");
  assert.ok(step.kind === "conflict" && /README\.md/.test(step.text));
  assert.match((await repos.landProblem("t", "alpha"))!, /rebase is open/);
  assert.equal((await repos.update("t", "alpha", "push")).kind, "conflict");

  writeFileSync(join(path, "README.md"), "both");
  git(path, "add", "-A");
  git(path, "-c", "core.editor=true", "rebase", "--continue");
  assert.equal((await repos.update("t", "alpha", "push")).kind, "ok");
  elsewhere(root, remote("alpha"), "c.txt", "c");
  const lost = await repos.publish("t", "alpha", "push", git(path, "rev-parse", "HEAD"));
  assert.equal(lost.kind, "moved");
});

test("a pull request branch takes a rebase, but not over the commits of others", async () => {
  const { repos, root, remote } = setup();
  const { path } = await repos.add("t", "alpha");
  const land = async () => {
    const step = await repos.update("t", "alpha", "pull_request");
    return step.kind === "ok" ? repos.publish("t", "alpha", "pull_request", step.sha) : step;
  };
  commit(path, "a.txt");
  assert.equal((await land()).kind, "ok");
  const main = elsewhere(root, remote("alpha"), "b.txt", "b");
  assert.equal((await land()).kind, "ok");
  const tip = git(path, "rev-parse", "HEAD");
  assert.equal(git(remote("alpha"), "rev-parse", "thread/t"), tip);
  assert.equal(git(remote("alpha"), "rev-parse", "main"), main);

  const other = join(root, "reviewer");
  git(root, "clone", "-q", "-b", "thread/t", remote("alpha"), other);
  identity(other, "other@example.com");
  const theirs = commit(other, "review.txt");
  git(other, "push", "-q", "origin", "thread/t");
  const refused = await land();
  assert.ok(refused.kind === "stop" && /does not have/.test(refused.text));
  assert.equal(git(remote("alpha"), "rev-parse", "thread/t"), theirs);
});

test("a repair that touches tests, checks or lint rules is named", async () => {
  const { repos } = setup();
  const { path } = await repos.add("t", "alpha");
  const start = git(path, "rev-parse", "HEAD");
  commit(path, "main.go", "package main\n");
  assert.deepEqual(await repos.weakened("t", "alpha", start), []);
  commit(path, "main_test.go", "package main\n");
  commit(path, "main.go", "package main //nolint\n");
  assert.deepEqual(await repos.weakened("t", "alpha", start), [
    "main_test.go",
    "+package main //nolint",
  ]);
});
