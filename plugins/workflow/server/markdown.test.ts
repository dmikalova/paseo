import { strict as assert } from "node:assert";
import { test } from "node:test";
import { inboxMarkdown } from "./markdown.ts";

test("inboxMarkdown quotes file paths so they do not become links", () => {
  assert.equal(
    inboxMarkdown("Plan in docs/plans/deploy-park-tasks.md. See plan.md, then go."),
    "Plan in `docs/plans/deploy-park-tasks.md`. See `plan.md`, then go.",
  );
});

test("inboxMarkdown turns relative links into quoted paths", () => {
  assert.equal(
    inboxMarkdown("Read [the plan](docs/plans/x.md) and [a.md](a.md)."),
    "Read the plan (`docs/plans/x.md`) and `a.md`.",
  );
});

test("inboxMarkdown keeps URLs, code and product names", () => {
  const text =
    "See https://github.com/a/b/blob/main/README.md and <https://x.dev/y.md>.\n`server/engine.ts` stays. Node.js too.\n```\nrun x.sh\n```";
  assert.equal(inboxMarkdown(text), text);
});
