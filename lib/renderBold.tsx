import type { ReactNode } from "react";

/** Renders `**bold**` markers in CMS copy. Text nodes only, no HTML is interpreted. */
export function renderBold(text: string): ReactNode[] {
  return text.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part));
}
