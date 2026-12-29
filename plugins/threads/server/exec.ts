import { spawn } from "node:child_process";

export interface RunResult {
  code: number;
  output: string;
}

export interface RunOptions {
  cwd: string;
  input?: string;
  timeoutMs?: number;
}

export type Runner = (command: string, args: string[], options: RunOptions) => Promise<RunResult>;

const OUTPUT_LIMIT = 200_000;

/** Runs a command without a shell. The output of a failure includes stderr. */
export const run: Runner = (command, args, options) =>
  new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    let out = "";
    let err = "";
    const keep = (text: string, chunk: Buffer) =>
      (text + chunk.toString("utf8")).slice(-OUTPUT_LIMIT);
    child.stdout.on("data", (chunk: Buffer) => (out = keep(out, chunk)));
    child.stderr.on("data", (chunk: Buffer) => (err = keep(err, chunk)));
    // A command that does not read its input closes the pipe early.
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
    const timer = setTimeout(() => {
      err += "\ntimed out";
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The process has already exited.
      }
    }, options.timeoutMs ?? 120_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, output: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // Warnings on stderr must not mix into output that the caller parses.
      resolve(code === 0 ? { code, output: out } : { code: code ?? 1, output: out + err });
    });
  });

/** Runs a command and throws its last lines if it fails. */
export async function mustRun(
  runner: Runner,
  command: string,
  args: string[],
  cwd: string,
): Promise<string> {
  const result = await runner(command, args, { cwd });
  if (result.code !== 0)
    throw new Error(`${command} ${args.join(" ")} failed: ${tail(result.output, 20)}`);
  return result.output.trim();
}

export function tail(text: string, lines: number): string {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}
