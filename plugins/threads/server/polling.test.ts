import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

const HOOK = join(import.meta.dirname, "../../../usr/local/bin/paseo-no-polling");

function refuses(command: string): boolean {
  const input = JSON.stringify({ tool_name: "Bash", tool_input: { command } });
  const { status, stdout } = spawnSync(process.execPath, [HOOK], { input, encoding: "utf8" });
  assert.equal(status, 0);
  if (!stdout) return false;
  const { permissionDecision, permissionDecisionReason } = JSON.parse(stdout).hookSpecificOutput;
  assert.match(permissionDecisionReason, /wait_for/);
  return permissionDecision === "deny";
}

test("the hook refuses a command that waits a long time", () => {
  for (const command of [
    'until grep -q "04:0" ~/tidy.log; do sleep 120; done; grep "04:0" ~/tidy.log',
    "while true; do gh run list; sleep 1m; done",
    "for i in $(seq 90); do\n  curl -sf https://x && break\n  sleep 60\ndone",
    "cd /workspace/den && gh run watch 53237769163 --exit-status >/dev/null",
    "gh pr checks 12 --watch",
    "sleep 1h && gh run view 1",
    "bash -c 'while :; do date; sleep 90; done'",
  ])
    assert.equal(refuses(command), true, command);
});

test("the hook lets a short wait and a written file pass", () => {
  for (const command of [
    'until grep -q "^rc=" /tmp/ui.log; do sleep 10; done',
    "sleep 30; curl -sf localhost:8080",
    "gh run view 1 --json status",
    "gh pr checks 12",
    "for f in *.go; do gofmt -l $f; done",
    "cat > poll.sh <<'EOF'\nwhile true; do check; sleep 600; done\nEOF\nchmod +x poll.sh",
    'grep -rn "sleepy 900" .',
  ])
    assert.equal(refuses(command), false, command);
});
