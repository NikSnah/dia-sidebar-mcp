import { chromeStringToIso } from "./history.js";
import { BOOKMARKS_FILE, createJsonFileCache, matchesTerms, SUPPORTED_BOOKMARKS_VERSIONS } from "./paths.js";

interface RawBookmarkNode {
  id?: string;
  name?: string;
  type?: string;
  url?: string;
  date_added?: string;
  date_last_used?: string;
  children?: RawBookmarkNode[];
}

interface RawBookmarksFile {
  version?: number;
  roots?: Record<string, RawBookmarkNode>;
}

export interface BookmarkNode {
  id: string;
  name: string;
  kind: "folder" | "url";
  url?: string;
  path: string;
  dateAdded?: string;
  dateLastUsed?: string;
  children?: BookmarkNode[];
}

export interface FlatBookmark {
  id: string;
  name: string;
  url: string;
  folderPath: string;
  dateAdded?: string;
  dateLastUsed?: string;
}

function walkNode(raw: RawBookmarkNode, parentPath: string): BookmarkNode | null {
  const name = raw.name ?? (raw.type === "folder" ? "Untitled" : raw.url ?? "");
  const path = parentPath ? `${parentPath}/${name}` : name;

  if (raw.type === "url") {
    if (!raw.url) return null;
    return {
      id: raw.id ?? "",
      name,
      kind: "url",
      url: raw.url,
      path,
      dateAdded: chromeStringToIso(raw.date_added),
      dateLastUsed: chromeStringToIso(raw.date_last_used),
    };
  }

  if (raw.type === "folder") {
    const children = (raw.children ?? [])
      .map((child) => walkNode(child, path))
      .filter((n): n is BookmarkNode => n !== null);
    return {
      id: raw.id ?? "",
      name,
      kind: "folder",
      path,
      dateAdded: chromeStringToIso(raw.date_added),
      dateLastUsed: chromeStringToIso(raw.date_last_used),
      children,
    };
  }

  return null;
}

export function parseBookmarksJson(raw: unknown): BookmarkNode[] {
  const data = raw as RawBookmarksFile;
  if (typeof data?.version !== "number" || !SUPPORTED_BOOKMARKS_VERSIONS.includes(data.version)) {
    throw new Error(
      `Unsupported Dia Bookmarks schema version "${String(data?.version)}". ` +
        `Expected: ${SUPPORTED_BOOKMARKS_VERSIONS.join(", ")}.`,
    );
  }
  const roots = data.roots ?? {};
  const nodes: BookmarkNode[] = [];
  for (const key of ["bookmark_bar", "other", "synced"]) {
    const root = roots[key];
    if (!root) continue;
    const parsed = walkNode(root, "");
    if (parsed) nodes.push(parsed);
  }
  return nodes;
}

export function flattenBookmarks(nodes: BookmarkNode[]): FlatBookmark[] {
  const out: FlatBookmark[] = [];
  function visit(node: BookmarkNode, folderPath: string): void {
    if (node.kind === "url" && node.url) {
      out.push({
        id: node.id,
        name: node.name,
        url: node.url,
        folderPath,
        dateAdded: node.dateAdded,
        dateLastUsed: node.dateLastUsed,
      });
      return;
    }
    const nextPath = folderPath ? `${folderPath}/${node.name}` : node.name;
    for (const child of node.children ?? []) {
      visit(child, nextPath);
    }
  }
  for (const n of nodes) visit(n, "");
  return out;
}

export const loadBookmarks = createJsonFileCache(BOOKMARKS_FILE, parseBookmarksJson, []);

export function searchBookmarks(query: string, limit = 50): FlatBookmark[] {
  const flat = flattenBookmarks(loadBookmarks());
  return flat
    .filter((b) => matchesTerms(`${b.name} ${b.url} ${b.folderPath}`, query))
    .slice(0, limit);
}
