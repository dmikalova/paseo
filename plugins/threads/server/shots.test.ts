import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Browser, Device } from "./browser.ts";
import { pageKey, takeShots } from "./shots.ts";

function setup() {
  const folder = mkdtempSync(join(tmpdir(), "threads-shots-"));
  const world = { look: "old", fails: "", sheets: [] as string[], closed: 0, moved: "" };
  const browser = {
    shoot: async (url: string, { name }: Device) => {
      if (world.fails === name || world.fails === "all") throw new Error("no answer");
      return { png: Buffer.from(`${world.look} ${name}`), url: world.moved || url, title: "Home" };
    },
    draw: async (html: string) => {
      world.sheets.push(html);
      return Buffer.from(html);
    },
    close: async () => void (world.closed += 1),
  } as unknown as Browser;
  const take = (stage: "before" | "after", url: string) =>
    takeShots(folder, { stage, urls: [url], dark: false, fullPage: false }, async () => browser);
  return { folder, world, take };
}

test("the after stage puts a local page next to the live page with the same path", async () => {
  const { folder, world, take } = setup();
  assert.match(await take("before", "https://example.com/decks?q=1"), /saved/);
  world.look = "new";
  const text = await take("after", "http://localhost:8080/decks?q=1");
  const paths = [...text.matchAll(/!\[[^\]]*\]\((screenshots\/[^)]+)\)/g)].map((match) => match[1]);
  assert.equal(paths.length, 2);
  for (const path of paths) assert.ok(existsSync(join(folder, path)));
  for (const sheet of world.sheets) assert.match(sheet, /Before[\s\S]*After/);
  assert.equal(world.closed, 2);
});

test("an equal page gives no picture, and a page without a before gives one", async () => {
  const { folder, world, take } = setup();
  await take("before", "http://localhost/a");
  assert.match(await take("after", "http://localhost/a"), /no visible change/);
  assert.deepEqual(world.sheets, []);
  assert.match(await take("after", "http://localhost/b"), /no picture from before/);
  assert.doesNotMatch(world.sheets[0], /Before/);
  assert.equal(readdirSync(join(folder, "screenshots")).length, 4);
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
