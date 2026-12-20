// The Inbox renders agent text with Paseo's Markdown, which autolinks bare
// names such as "plan.md" (.md is a country domain) and resolves relative
// links against the Paseo page. Neither target exists, so the links break.
// Agents also often write a whole summary as one paragraph.

const PROTECTED = /(```[\s\S]*?```|`[^`\n]*`|<https?:\/\/[^>\s]+>|https?:\/\/[^\s)>\]]+)/g;
const RELATIVE_LINK = /\[([^\]\n]+)\]\((?!https?:|mailto:|#)([^)\s]+)\)/g;
const FILE_EXTENSIONS =
  "md|mdx|ts|tsx|js|mjs|cjs|jsx|go|json|jsonc|yaml|yml|toml|sh|mcl|tf|hcl|css|html|py|sql|txt|lock";
const PATH = new RegExp(
  `(^|[\\s(\\[,;:"'])((?:[\\w.@-]+/)*[\\w.@-]+\\.(?:${FILE_EXTENSIONS}))(?=$|[\\s),\\];:"'!?]|\\.(?:\\s|$))`,
  "gm",
);

// Leave product names such as "Node.js" alone: a bare name needs a slash or
// a file extension that no product name uses.
function quotePath(match: string, lead: string, path: string): string {
  if (!path.includes("/") && /\.(?:m|c)?jsx?$/.test(path)) return match;
  return `${lead}\`${path}\``;
}

/** Make agent text safe and readable in the Inbox. */
export function inboxMarkdown(text: string): string {
  return text
    .split(PROTECTED)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      return part
        .replace(RELATIVE_LINK, (_, label: string, target: string) =>
          label === target ? `\`${target}\`` : `${label} (\`${target}\`)`,
        )
        .split(PROTECTED)
        .map((piece, j) => (j % 2 === 1 ? piece : piece.replace(PATH, quotePath)))
        .join("");
    })
    .join("");
}
