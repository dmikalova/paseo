import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export interface RunResult {
  code: number;
  output: string;
}

const OUTPUT_LIMIT = 200_000;

// Runs a command without a shell and returns its exit code and its stdout and
// stderr together. A timeout kills the process group.
export function run(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs?: number; signal?: AbortSignal } = { cwd: "/" },
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", CI: "true" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let output = "";
    const append = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > OUTPUT_LIMIT) output = output.slice(-OUTPUT_LIMIT);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const kill = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The process has already exited.
        }
      }
    };
    const timer = setTimeout(() => {
      output += `\n[workflow] timed out after ${options.timeoutMs} ms`;
      kill();
    }, options.timeoutMs ?? 120_000);
    options.signal?.addEventListener("abort", kill, { once: true });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, output: `${output}\n${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, output });
    });
  });
}

export async function mustRun(command: string, args: string[], cwd: string): Promise<string> {
  const result = await run(command, args, { cwd });
  if (result.code !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.code}): ${tail(result.output, 20)}`,
    );
  }
  return result.output.trim();
}

export function tail(text: string, lines: number): string {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

// The check gate of a repo: the project-standards check through mage when the
// repo has magefiles, else the project-standards binary.
export function checkCommand(dir: string): { command: string; args: string[] } | null {
  if (existsSync(join(dir, "magefiles")) || existsSync(join(dir, "magefile.go"))) {
    return { command: "mage", args: ["ci:check"] };
  }
  if (existsSync(join(dir, "mklv.config.json"))) {
    return { command: "project-standards", args: ["check"] };
  }
  return null;
}
