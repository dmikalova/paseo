import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Browser, type Device, type Shot } from "./browser.ts";
import { TMP } from "./repos.ts";

export interface ShotsInput {
  stage: "check" | "before" | "after";
  // A page that sets the session of a test user, such as /dev/sign-in of a local server.
  signIn?: string;
  urls: string[];
  dark: boolean;
  fullPage: boolean;
}

export const DEVICES: Device[] = [
  { name: "phone", width: 390, height: 844, scale: 2, mobile: true },
  { name: "desktop", width: 1280, height: 800, scale: 1, mobile: false },
];

const DIR = `${TMP}/screenshots`;

/** Names a page without its host, so a local server matches the live site. */
export function pageKey(url: string, dark: boolean): string {
  const { pathname, search } = new URL(url);
  const page = `${pathname}${search}`;
  const words = page.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  // Two different queries can have the same words.
  const hash = createHash("sha256").update(page).digest("hex").slice(0, 6);
  return `${words.slice(0, 60) || "home"}-${hash}${dark ? "-dark" : ""}`;
}

/** Takes pictures of pages. The second stage puts them next to the first. */
export async function takeShots(
  folder: string,
  { stage, urls, dark, fullPage, signIn }: ShotsInput,
  open: () => Promise<Browser> = () => Browser.open(),
): Promise<string> {
  const dir = join(folder, DIR);
  await mkdir(dir, { recursive: true });
  const browser = await open();
  try {
    // The pages share the cookies of this browser.
    if (signIn) {
      const { url, problems } = await browser.shoot(signIn, DEVICES[1], { dark, fullPage: false });
      const refused = problems.find((problem) => problem.includes(`GET ${signIn}: HTTP`));
      if (refused) throw new Error(`The sign-in failed. ${refused}, at ${url}`);
    }
    const jobs = urls.flatMap((url) => DEVICES.map((device) => ({ url, device })));
    const done = await Promise.allSettled(
      jobs.map(async ({ url, device }) => {
        const shot = await browser.shoot(url, device, { dark, fullPage });
        const key = `${pageKey(url, dark)}-${device.name}`;
        const before = join(dir, `${key}-before.png`);
        if (stage === "check") return `- ${describe(url, device, shot)}`;
        if (stage === "before") {
          await writeFile(before, shot.png);
          return `- ${describe(url, device, shot)}`;
        }
        const old = existsSync(before) ? await readFile(before) : null;
        if (old?.equals(shot.png)) return `${describe(url, device, shot)}\nNo visible change.`;
        const sheet = await browser.draw(
          sheetHtml(old, shot.png, device),
          sheetWidth(old, device),
          device.scale,
        );
        // The app keeps a picture by its path, so a new picture needs a new name.
        const hash = createHash("sha256").update(sheet).digest("hex").slice(0, 8);
        const name = `${key}-${hash}.png`;
        await writeFile(join(dir, name), sheet);
        const label = `${new URL(url).pathname}, ${device.name}${old ? "" : ", no picture from before"}`;
        return `${describe(url, device, shot)}\n![${label}](${DIR}/${name})`;
      }),
    );
    const failed = done.every(({ status }) => status === "rejected");
    const lines = done.map((result, index) =>
      result.status === "fulfilled"
        ? result.value
        : `- ${jobs[index].url}, ${jobs[index].device.name}: ${message(result.reason)}`,
    );
    if (failed) throw new Error(lines.join("\n"));
    if (stage === "check") return lines.join("\n");
    return stage === "before"
      ? `${lines.join("\n")}\n\nThe pictures are saved. Make the change. Then call this tool with the stage "after" and the same paths.`
      : `Look at each picture with your file tool first. Then put the picture lines in your message to the user as they are. Left is before, right is after.\n\n${lines.join("\n\n")}`;
  } finally {
    await browser.close();
  }
}

// A redirect to a login page gives a good picture of the wrong page.
function describe(url: string, device: Device, { url: final, title, problems }: Shot): string {
  const moved = new URL(url).href === final ? "" : ` (redirected to ${final})`;
  const state =
    problems.length > 0
      ? `:\n${problems.map((text) => `  - ${text}`).join("\n")}`
      : ": no problems";
  return `${url}${moved}, "${title}", ${device.name}${state}`;
}

const GAP = 16;

function sheetWidth(old: Buffer | null, { width }: Device): number {
  return GAP + (width + GAP) * (old ? 2 : 1);
}

function sheetHtml(old: Buffer | null, now: Buffer, { width }: Device): string {
  const figure = (label: string, png: Buffer) =>
    `<figure><figcaption>${label}</figcaption><img width="${width}" src="data:image/png;base64,${png.toString("base64")}"></figure>`;
  return `<!doctype html><style>
body { margin: 0; padding: ${GAP}px; display: flex; align-items: start; gap: ${GAP}px; background: #888; }
figure { margin: 0; width: ${width}px; }
figcaption { font: 600 20px sans-serif; color: #fff; padding-bottom: 8px; }
img { display: block; }
</style>${old ? figure("Before", old) : ""}${figure("After", now)}`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
