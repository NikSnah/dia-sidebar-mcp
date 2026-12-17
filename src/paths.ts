import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const DIA_DIR = join(homedir(), "Library", "Application Support", "Dia");
export const USER_DATA_DIR = join(DIA_DIR, "User Data", "Default");
export const HISTORY_DB = join(USER_DATA_DIR, "History");
export const BOOKMARKS_FILE = join(USER_DATA_DIR, "Bookmarks");
export const ARCHIVE_FILE = join(DIA_DIR, "StorableAutoArchive.json");

export const STATE_DIR = join(homedir(), ".dia-sidebar-mcp");
export const SNAPSHOT_DIR = join(STATE_DIR, "snapshots");
export const AUDIT_LOG = join(STATE_DIR, "audit.log");
export const TMP_DIR = tmpdir();

export const SUPPORTED_ARCHIVE_VERSIONS = [2];
export const SUPPORTED_BOOKMARKS_VERSIONS = [1];

export const READONLY = process.env.DIA_MCP_READONLY === "1";
export const ALLOW_JS = process.env.DIA_MCP_ALLOW_JS === "1";

/** Appends a timestamped mutation or snapshot entry to the local audit log. */
export function audit(line: string): void {
  // shortcut: append-only log with no rotation; truncate ~/.dia-sidebar-mcp/audit.log manually if it grows large
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  appendFileSync(AUDIT_LOG, `${new Date().toISOString()}  ${line}\n`, { encoding: "utf-8", mode: 0o600 });
}

export function matchesTerms(haystack: string, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const lower = haystack.toLowerCase();
  return terms.every((t) => lower.includes(t));
}

export function createJsonFileCache<T>(
  filePath: string,
  parse: (raw: unknown) => T,
  empty: T,
): (force?: boolean) => T {
  let cache: { mtimeMs: number; data: T } | null = null;
  return (force = false): T => {
    if (!existsSync(filePath)) return empty;
    const mtimeMs = statSync(filePath).mtimeMs;
    if (!force && cache && cache.mtimeMs === mtimeMs) return cache.data;
    const raw = JSON.parse(readFileSync(filePath, "utf-8")) as unknown;
    const data = parse(raw);
    cache = { mtimeMs, data };
    return data;
  };
}
