/** A skill or a command that the picker offers. */
export interface Command {
  name: string;
  description: string;
}

export interface Section {
  title: string;
  commands: Command[];
}

// The skills of the image, in the order of a piece of work.
const GROUPS: [title: string, names: string[]][] = [
  ["Understand", ["interview-me", "grilling", "idea-refine", "spec-driven-development"]],
  ["Plan", ["planning-and-task-breakdown", "context-engineering", "constraint-driven-development"]],
  [
    "Build",
    [
      "incremental-implementation",
      "test-driven-development",
      "source-driven-development",
      "api-and-interface-design",
      "frontend-ui-engineering",
      "modern-web",
      "observability-and-instrumentation",
    ],
  ],
  [
    "Check",
    [
      "doubt-driven-development",
      "debugging-and-error-recovery",
      "browser-testing-with-devtools",
      "code-review-and-quality",
      "code-simplification",
      "security-and-hardening",
      "performance-optimization",
      "accessibility-engineering",
    ],
  ],
  [
    "Ship",
    [
      "git-workflow-and-versioning",
      "ci-cd-and-automation",
      "documentation-and-adrs",
      "deprecation-and-migration",
      "shipping-and-launch",
      "tracker",
    ],
  ],
];

/** Groups the commands of an agent. A name without a group goes to the last section. */
export function sections(commands: readonly Command[]): Section[] {
  const left = new Map(commands.map((command) => [command.name, command]));
  const grouped = GROUPS.map(([title, names]) => ({
    title,
    commands: names.flatMap((name) => {
      const command = left.get(name);
      left.delete(name);
      return command ? [command] : [];
    }),
  }));
  return [...grouped, { title: "Other skills and commands", commands: [...left.values()] }].filter(
    (section) => section.commands.length > 0,
  );
}

function inOrder(text: string, query: string): boolean {
  let at = 0;
  for (const char of query) {
    at = text.indexOf(char, at) + 1;
    if (at === 0) return false;
  }
  return true;
}

// A lower rank is a better match. Null is no match.
function rank({ name, description }: Command, query: string): number | null {
  const words = query.split(/\s+/);
  const title = name.toLowerCase();
  if (title.startsWith(words.join("-"))) return 0;
  if (words.every((word) => title.includes(word))) return 1;
  const text = `${title} ${description.toLowerCase()}`;
  if (words.every((word) => text.includes(word))) return 2;
  return inOrder(title, words.join("")) ? 3 : null;
}

/** The commands that match the query, the best first. */
export function search(commands: readonly Command[], query: string): Command[] {
  const wanted = query.trim().toLowerCase().replace(/^\//, "");
  if (!wanted) return [...commands];
  return commands
    .flatMap((command) => {
      const score = rank(command, wanted);
      return score === null ? [] : [{ command, score }];
    })
    .sort((a, b) => a.score - b.score)
    .map(({ command }) => command);
}

/** Starts the prompt with the command. It replaces a known command that is there. */
export function startWith(prompt: string, name: string, known: readonly Command[]): string {
  const first = /^\s*\/(\S+)\s*/.exec(prompt);
  const rest =
    first && known.some((command) => command.name === first[1])
      ? prompt.slice(first[0].length)
      : prompt.trimStart();
  return `/${name} ${rest}`;
}
