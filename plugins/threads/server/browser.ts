import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Device {
  name: string;
  width: number;
  height: number;
  scale: number;
  mobile: boolean;
}

export interface Shot {
  png: Buffer;
  // The page after all redirects, such as a login page.
  url: string;
  title: string;
}

interface Reply {
  id?: number;
  sessionId?: string;
  method?: string;
  result?: Record<string, unknown>;
  error?: { message: string };
}

const START_LIMIT_MS = 20_000;
const LOAD_LIMIT_MS = 15_000;
const CALL_LIMIT_MS = 30_000;
// Scripts draw after the load event, and fonts and images fade in.
const SETTLE_MS = 1_500;
const MAX_HEIGHT = 6_000;
// A hidden window never draws, so the wait for a frame has a limit.
const FRAME =
  "new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); setTimeout(done, 500); })";

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A headless Chromium for pictures of pages. Each one has its own empty profile. */
export class Browser {
  private readonly child: ChildProcess;
  private readonly socket: WebSocket;
  private readonly profile: string;
  private readonly calls = new Map<number, (reply: Reply) => void>();
  private readonly loaded = new Map<string, () => void>();
  private last = 0;
  private turn: Promise<unknown> = Promise.resolve();

  private constructor(child: ChildProcess, socket: WebSocket, profile: string) {
    this.child = child;
    this.socket = socket;
    this.profile = profile;
    socket.addEventListener("message", ({ data }) => this.receive(JSON.parse(String(data))));
  }

  static async open(path = process.env.CHROMIUM_PATH ?? "chromium"): Promise<Browser> {
    const profile = await mkdtemp(join(tmpdir(), "threads-browser-"));
    // The container has no user namespaces, so the sandbox of Chromium cannot start.
    const child = spawn(
      path,
      [
        ...["--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--hide-scrollbars"],
        ...["--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${profile}`],
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    try {
      const socket = new WebSocket(await endpoint(child));
      await opened(socket);
      return new Browser(child, socket, profile);
    } catch (error) {
      await stop(child, profile);
      throw error;
    }
  }

  async close(): Promise<void> {
    this.socket.close();
    await stop(this.child, this.profile);
  }

  /** Takes a picture of a page on a device. */
  shoot(
    url: string,
    device: Device,
    { dark, fullPage }: { dark: boolean; fullPage: boolean },
  ): Promise<Shot> {
    return this.page(device, dark, async (send, load) => {
      const opened = await send("Page.navigate", { url });
      if (opened.errorText) throw new Error(`${url} did not open: ${String(opened.errorText)}`);
      await Promise.race([load, pause(LOAD_LIMIT_MS)]);
      await pause(SETTLE_MS);
      const read = await send("Runtime.evaluate", {
        expression: "({ url: location.href, title: document.title })",
        returnByValue: true,
      });
      const { value } = read.result as { value: { url: string; title: string } };
      return { png: await this.capture(send, device, fullPage), ...value };
    });
  }

  /** Draws HTML of this program as a picture. */
  draw(html: string, width: number, scale: number): Promise<Buffer> {
    const device = { name: "sheet", width, height: 100, scale, mobile: false };
    return this.page(device, false, async (send) => {
      const { frameTree } = (await send("Page.getFrameTree")) as {
        frameTree: { frame: { id: string } };
      };
      await send("Page.setDocumentContent", { frameId: frameTree.frame.id, html });
      await send("Runtime.evaluate", {
        expression: "Promise.all([...document.images].map((image) => image.decode()))",
        awaitPromise: true,
      });
      return this.capture(send, device, true);
    });
  }

  private async page<T>(
    device: Device,
    dark: boolean,
    work: (send: Send, load: Promise<void>) => Promise<T>,
  ): Promise<T> {
    // A tab behind another one draws no frames, so each page has its own window.
    const { targetId } = await this.send("Target.createTarget", {
      url: "about:blank",
      newWindow: true,
    });
    try {
      const attached = await this.send("Target.attachToTarget", { targetId, flatten: true });
      const session = String(attached.sessionId);
      const send: Send = (method, params) => this.send(method, params, session);
      await send("Emulation.setDeviceMetricsOverride", {
        width: device.width,
        height: device.height,
        deviceScaleFactor: device.scale,
        mobile: device.mobile,
      });
      await send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: dark ? "dark" : "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      // The blank page can still send its own load event before this point.
      await send("Page.enable");
      const load = new Promise<void>((resolve) => this.loaded.set(session, resolve));
      return await work(send, load).finally(() => this.loaded.delete(session));
    } finally {
      await this.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }

  // Captures at the same time can give a picture that repeats a part of the page.
  private capture(send: Send, device: Device, fullPage: boolean): Promise<Buffer> {
    const next = this.turn.then(async () => {
      await send("Runtime.evaluate", {
        expression: FRAME,
        awaitPromise: true,
      });
      return picture(send, device, fullPage);
    });
    this.turn = next.catch(() => {});
    return next;
  }

  private send(
    method: string,
    params: object = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    const id = (this.last += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new Error(`The browser did not answer ${method}`));
      }, CALL_LIMIT_MS);
      this.calls.set(id, ({ result, error }) => {
        clearTimeout(timer);
        if (error) reject(new Error(`${method}: ${error.message}`));
        else resolve(result ?? {});
      });
      this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  private receive(reply: Reply): void {
    if (reply.method === "Page.loadEventFired") this.loaded.get(reply.sessionId ?? "")?.();
    if (reply.id === undefined) return;
    this.calls.get(reply.id)?.(reply);
    this.calls.delete(reply.id);
  }
}

type Send = (method: string, params?: object) => Promise<Record<string, unknown>>;

async function picture(send: Send, device: Device, fullPage: boolean): Promise<Buffer> {
  const { cssContentSize } = (await send("Page.getLayoutMetrics")) as {
    cssContentSize: { height: number };
  };
  const height = Math.min(Math.ceil(cssContentSize.height), MAX_HEIGHT);
  const { data } = await send("Page.captureScreenshot", {
    format: "png",
    ...(fullPage
      ? {
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: device.width, height, scale: 1 },
        }
      : {}),
  });
  return Buffer.from(String(data), "base64");
}

function opened(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error("The connection to Chromium did not open"));
    const timer = setTimeout(fail, START_LIMIT_MS);
    const end = (done: () => void) => () => {
      clearTimeout(timer);
      done();
    };
    socket.addEventListener("open", end(resolve));
    socket.addEventListener("error", end(fail));
  });
}

function endpoint(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let log = "";
    const fail = (reason: string) =>
      reject(new Error(`Chromium did not start: ${reason}\n${log.slice(-1000)}`));
    const timer = setTimeout(() => fail("no answer"), START_LIMIT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      fail(error.message);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      fail(`exit code ${code}`);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      log = (log + chunk.toString("utf8")).slice(-10_000);
      const url = /DevTools listening on (ws:\/\/\S+)/.exec(log)?.[1];
      if (!url) return;
      clearTimeout(timer);
      resolve(url);
    });
  });
}

async function stop(child: ChildProcess, profile: string): Promise<void> {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const gone = once(child, "exit");
    child.kill("SIGKILL");
    await gone;
  }
  // The child processes of Chromium can still write for a moment.
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
