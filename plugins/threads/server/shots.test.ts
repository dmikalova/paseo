import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Problems, type Browser, type Device } from "./browser.ts";
import { pageKey, takeShots, type ShotsInput } from "./shots.ts";

function setup() {
  const folder = mkdtempSync(join(tmpdir(), "threads-shots-"));
  const world = { look: "old", fails: "", sheets: [] as string[], closed: 0, moved: "" };
  const opened: string[] = [];
  const problems: string[] = [];
  const browser = {
    shoot: async (url: string, { name }: Device) => {
      if (world.fails === name || world.fails === "all") throw new Error("no answer");
      opened.push(url);
      const png = Buffer.from(`${world.look} ${name}`);
      return { png, url: world.moved || url, title: "Home", problems };
    },
    draw: async (html: string) => {
      world.sheets.push(html);
      return Buffer.from(html);
    },
    close: async () => void (world.closed += 1),
  } as unknown as Browser;
  const take = (stage: ShotsInput["stage"], url: string, signIn?: string) =>
    takeShots(
      folder,
      { stage, urls: [url], dark: false, fullPage: false, signIn },
      async () => browser,
    );
  return { folder, world, take, opened, problems };
}

test("the after stage puts a local page next to the live page with the same path", async () => {
  const { folder, world, take } = setup();
  assert.match(await take("before", "https://example.com/decks?q=1"), /saved/);
  world.look = "new";
  const text = await take("after", "http://localhost:8080/decks?q=1");
  const paths = [...text.matchAll(/!\[[^\]]*\]\((tmp\/screenshots\/[^)]+)\)/g)].map(
    (match) => match[1],
  );
  assert.equal(paths.length, 2);
  for (const path of paths) assert.ok(existsSync(join(folder, path)));
  for (const sheet of world.sheets) assert.match(sheet, /Before[\s\S]*After/);
  assert.equal(world.closed, 2);
});

test("an equal page gives no picture, and a page without a before gives one", async () => {
  const { folder, world, take } = setup();
  await take("before", "http://localhost/a");
  assert.match(await take("after", "http://localhost/a"), /No visible change/);
  assert.deepEqual(world.sheets, []);
  assert.match(await take("after", "http://localhost/b"), /no picture from before/);
  assert.doesNotMatch(world.sheets[0], /Before/);
  assert.equal(readdirSync(join(folder, "tmp", "screenshots")).length, 4);
});

test("a redirect and a failed page show in the text, and the browser always closes", async () => {
  const { world, take } = setup();
  world.moved = "http://localhost/login";
  world.fails = "phone";
  const text = await take("before", "http://localhost/a");
  assert.match(text, /a, phone: no answer/);
  assert.match(text, /redirected to http:\/\/localhost\/login/);
  world.fails = "all";
  await assert.rejects(take("before", "http://localhost/a"), /no answer/);
  assert.equal(world.closed, 2);
});

test("pages with other queries have other names", () => {
  const key = (path: string) => pageKey(`http://h${path}`, false);
  assert.match(key("/"), /^home-/);
  assert.notEqual(key("/a?b"), key("/a/b"));
  assert.equal(key("/a?b"), pageKey("https://other:1/a?b", false));
});

test("the check stage reports the problems and keeps no picture", async () => {
  const { folder, take, problems } = setup();
  assert.match(await take("check", "http://localhost/a"), /phone: no problems/);
  problems.push("GET http://localhost/x.js: HTTP 404");
  assert.match(await take("check", "http://localhost/a"), /desktop:\n {2}- GET .*HTTP 404/);
  assert.deepEqual(readdirSync(join(folder, "tmp", "screenshots")), []);
});

test("the sign-in page opens first, and its failure stops the check", async () => {
  const { take, opened, problems, world } = setup();
  const signIn = "http://localhost/dev/sign-in";
  await take("check", "http://localhost/a", signIn);
  assert.equal(opened[0], signIn);
  assert.equal(opened.length, 3);
  problems.push(`GET ${signIn}: HTTP 404`);
  await assert.rejects(take("check", "http://localhost/a", signIn), /sign-in failed.*404/);
  assert.equal(world.closed, 2);
});

test("the events of a page give each problem one time", () => {
  const problems = new Problems();
  const request = (requestId: string, url: string) =>
    problems.read("Network.requestWillBeSent", { requestId, request: { url, method: "GET" } });
  request("1", "http://h/a");
  problems.read("Network.responseReceived", { requestId: "1", response: { url: "", status: 200 } });
  assert.deepEqual(problems.list(), []);
  request("2", "http://h/favicon.ico");
  problems.read("Network.responseReceived", { requestId: "2", response: { url: "", status: 404 } });
  request("3", "http://h/b");
  problems.read("Network.responseReceived", { requestId: "3", response: { url: "", status: 500 } });
  problems.read("Network.loadingFailed", { requestId: "3", canceled: true });
  problems.read("Network.loadingFailed", { requestId: "1", errorText: "net::ERR_FAILED" });
  const error = { type: "error", args: [{ value: "bad" }, { description: "Error: x" }] };
  problems.read("Runtime.consoleAPICalled", error);
  problems.read("Runtime.consoleAPICalled", error);
  problems.read("Runtime.consoleAPICalled", { type: "log", args: [{ value: "fine" }] });
  problems.read("Log.entryAdded", { entry: { source: "network", level: "error", text: "404" } });
  assert.deepEqual(problems.list(), [
    "GET http://h/b: HTTP 500",
    "GET http://h/a: net::ERR_FAILED",
    "console error: bad Error: x",
  ]);
  for (let n = 0; n < 12; n += 1) problems.add(`p${n}`);
  assert.equal(problems.list().at(-1), "5 more");
});
