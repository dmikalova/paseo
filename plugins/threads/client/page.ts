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

interface Storage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const SHORTCUTS = "@paseo:keyboard-shortcut-overrides";
const ADDRESS_BAR = ["message-input-focus-cmd-l-mac", "message-input-focus-ctrl-l-non-mac"];

/** Unassign the shortcut that hides Cmd+L of the browser. Paseo reads this at its next load. */
export function freeAddressBar(storage: Storage | undefined): void {
  try {
    const saved = JSON.parse(storage?.getItem(SHORTCUTS) ?? "{}") as Record<string, unknown>;
    // A key that the user chose for this action stays.
    const taken = ADDRESS_BAR.filter((id) => !(id in saved));
    if (!storage || taken.length === 0) return;
    const free = Object.fromEntries(taken.map((id) => [id, null]));
    storage.setItem(SHORTCUTS, JSON.stringify({ ...saved, ...free }));
  } catch (error) {
    console.error("[threads] the Cmd+L shortcut stays:", error);
  }
}

/** Hide the voice buttons of Paseo, and change its blue to purple. */
export function stylePage(): () => void {
  // Paseo has no setting for these. The native phone app has no document.
  const page = (globalThis as { document?: Page }).document;
  if (!page) return () => {};
  freeAddressBar((globalThis as { localStorage?: Storage }).localStorage);
  const style = page.createElement("style");
  style.textContent = CSS;
  page.head.append(style);
  return () => style.remove();
}
