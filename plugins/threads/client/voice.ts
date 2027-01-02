interface StyleElement {
  textContent: string | null;
  remove(): void;
}

interface Page {
  head: { append(element: StyleElement): void };
  createElement(tag: "style"): StyleElement;
}

const LABELS = ["Start dictation", "Enable Voice mode"];

/** Hide the dictation and voice mode buttons of the message box. */
export function hideVoiceButtons(): () => void {
  // Paseo has no setting for this. The native phone app has no document.
  const page = (globalThis as { document?: Page }).document;
  if (!page) return () => {};
  const style = page.createElement("style");
  const selector = LABELS.map((label) => `[aria-label="${label}"]`).join(", ");
  style.textContent = `${selector} { display: none !important; }`;
  page.head.append(style);
  return () => style.remove();
}
