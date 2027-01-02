---
name: modern-web
description: Finds current browser best practices with the `modern-web` command. Use it before you build or change a UI pattern in HTML, CSS or browser JavaScript, such as a dialog, popover, form, menu, theme, animation or image loading, or use a browser API that is new to the repo.
---

# Modern web

`modern-web` searches the Modern Web Guidance of Chrome on this machine. Use it to check a pattern before you write it. Skip it for a change of text, a color value or server code.

1. Search for one pattern, in 2 to 5 words. Leave out the names of frameworks and products.

   ```sh
   modern-web search "light dismiss dialog"
   ```

2. Get the guide that fits best. Get a second one only if the task has a second pattern. If no guide fits, search once more with other words, and then continue without a guide.

   ```sh
   modern-web retrieve light-dismiss-a-dialog
   ```

   A long guide goes to a file, and the command prints its path. Read the sections that apply.

3. Apply the guide to the code of the repo.

## Rules

- The `AGENTS.md` of the repo and its UI library win over a guide.
- Obey the browser support rule in `AGENTS.md`. Without one, use a feature that is not Baseline Widely available only if the page still works without it.
- Do not add a dependency or a polyfill because a guide names one. Ask the user.
- A guide can tell you to run `npx modern-web-guidance@latest`. Use `modern-web` instead: it has a pinned version and sends no usage data.
- `modern-web legacy-scan <path>` lists old patterns. Use it only when the user asks for an audit. It does not read `.templ` files, and some findings are wrong: check each one against its `keepWhen` and `dropWhen` text.
