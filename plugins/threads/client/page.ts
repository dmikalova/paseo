interface StyleElement {
  textContent: string | null;
  remove(): void;
}

interface Page {
  head: { append(element: StyleElement): void };
  createElement(tag: "style"): StyleElement;
}

/** The purple of Monokai Pro, which the Flood page on den also uses. */
export const PURPLE = { light: "#7058be", dark: "#ab9df2" };

const VOICE_BUTTONS = ["Start dictation", "Enable Voice mode"];
const BLUES = ["status-dot-running", "palette-blue-300", "palette-blue-400", "palette-blue-500"];

function purple(color: string): string {
  return BLUES.map((name) => `--colors-${name}: ${color} !important;`).join(" ");
}

// The system theme sets no class on the root. A chosen theme sets one.
const CSS = `
${VOICE_BUTTONS.map((label) => `[aria-label="${label}"]`).join(", ")} { display: none !important; }
:root, :root[class*="dark"], :root.pluginDark { ${purple(PURPLE.dark)} }
@media (prefers-color-scheme: light) { :root { ${purple(PURPLE.light)} } }
:root.light, :root.pluginLight { ${purple(PURPLE.light)} }
`;

/** Hide the voice buttons of Paseo, and change its blue to purple. */
export function stylePage(): () => void {
  // Paseo has no setting for these. The native phone app has no document.
  const page = (globalThis as { document?: Page }).document;
  if (!page) return () => {};
  const style = page.createElement("style");
  style.textContent = CSS;
  page.head.append(style);
  return () => style.remove();
}
