import type { BookmarkNode } from "./bookmarks.js";
import type { LiveTab } from "./live.js";

function escapeMd(text: string): string {
  return text.replace(/([\[\]])/g, "\\$1").replace(/\n+/g, " ").trim();
}

function renderBookmark(node: BookmarkNode, depth: number, lines: string[]): void {
  const indent = "  ".repeat(depth);
  if (node.kind === "url" && node.url) {
    lines.push(`${indent}- [${escapeMd(node.name)}](${node.url})`);
    return;
  }
  lines.push(`${indent}- **${escapeMd(node.name)}**`);
  for (const child of node.children ?? []) {
    renderBookmark(child, depth + 1, lines);
  }
}

export function exportMarkdown(opts: {
  title: string;
  tabs: LiveTab[];
  bookmarks?: BookmarkNode[];
}): string {
  const lines: string[] = [`# ${escapeMd(opts.title)}`, ""];
  const pinned = opts.tabs.filter((t) => t.isPinned);
  const unpinned = opts.tabs.filter((t) => !t.isPinned);

  if (pinned.length > 0) {
    lines.push("## Pinned", "");
    for (const t of pinned) {
      lines.push(`- [${escapeMd(t.title || t.url)}](${t.url})`);
    }
    lines.push("");
  }

  if (unpinned.length > 0) {
    lines.push("## Unpinned", "");
    for (const t of unpinned) {
      lines.push(`- [${escapeMd(t.title || t.url)}](${t.url})`);
    }
    lines.push("");
  }

  if (pinned.length === 0 && unpinned.length === 0) {
    lines.push("_No open tabs._", "");
  }

  if (opts.bookmarks && opts.bookmarks.length > 0) {
    lines.push("## Bookmarks", "");
    for (const node of opts.bookmarks) {
      renderBookmark(node, 0, lines);
    }
    lines.push("");
  }

  lines.push(`_Exported ${new Date().toISOString().slice(0, 10)} from Dia._`);
  return lines.join("\n");
}
